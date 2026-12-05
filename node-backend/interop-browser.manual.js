import { createServer } from 'node:http';
import { RTCPeerConnection } from 'werift';

const MAX_SIGNALING_BODY_BYTES = 256 * 1_024;
const ICE_PORT_RANGE = [56_000, 56_010];
const bindHost = process.env.INTEROP_BIND_HOST ?? '127.0.0.1';
const browserHost = process.env.INTEROP_BROWSER_HOST ?? '127.0.0.1';
const candidateAddress = process.env.INTEROP_CANDIDATE_ADDRESS;
const signalingPort = Number(process.env.INTEROP_PORT ?? '0');

const page = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>WebRTC interoperability check</title></head>
<body>
<pre id="result">Starting browser peer...</pre>
<script type="module">
const output = document.querySelector('#result');
const pc = new RTCPeerConnection({ iceServers: [] });
const channel = pc.createDataChannel('interop', { ordered: true });

function waitForIceGathering() {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Browser ICE gathering timed out')), 15000);
    pc.addEventListener('icegatheringstatechange', () => {
      if (pc.iceGatheringState === 'complete') {
        clearTimeout(timer);
        resolve();
      }
    });
  });
}

async function report(result) {
  output.textContent = JSON.stringify(result, null, 2);
  const response = await fetch('/result', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(result),
  });
  if (!response.ok) throw new Error('Node signaling server did not accept the test result');
  await response.json();
}

async function run() {
  try {
    const opened = new Promise((resolve, reject) => {
      channel.addEventListener('open', resolve, { once: true });
      setTimeout(() => reject(new Error('Browser DataChannel open timed out')), 30000);
    });
    const received = new Promise((resolve, reject) => {
      channel.addEventListener('message', (event) => resolve(event.data), { once: true });
      setTimeout(() => reject(new Error('Browser DataChannel message timed out')), 30000);
    });
    channel.addEventListener('open', () => channel.send('browser-to-werift'), { once: true });

    await pc.setLocalDescription(await pc.createOffer());
    await waitForIceGathering();
    const answerResponse = await fetch('/offer', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(pc.localDescription),
    });
    if (!answerResponse.ok) throw new Error('Node peer rejected the SDP offer');
    await pc.setRemoteDescription(await answerResponse.json());

    await opened;
    const message = await received;
    if (message !== 'werift-to-browser') {
      throw new Error('Unexpected message from the Node peer');
    }

    const stats = await pc.getStats();
    const selectedPair = [...stats.values()].find((stat) =>
      stat.type === 'candidate-pair' &&
      stat.state === 'succeeded' &&
      (stat.selected || stat.nominated),
    );
    const remoteCandidate = selectedPair && stats.get(selectedPair.remoteCandidateId);
    await report({
      status: 'passed',
      browserIceConnectionState: pc.iceConnectionState,
      browserDataChannelState: channel.readyState,
      browserReceived: message,
      browserIceCandidates: pc.localDescription.sdp.split(/\\r?\\n/).filter((line) => line.startsWith('a=candidate:')),
      selectedWeriftCandidate: remoteCandidate ? {
        address: remoteCandidate.address,
        port: remoteCandidate.port,
        type: remoteCandidate.candidateType,
      } : null,
    });
    pc.close();
  } catch (error) {
    await report({ status: 'failed', error: error.message });
    pc.close();
  }
}

run();
</script>
</body>
</html>`;

let peer;
let dataChannelMessageReceived = false;
let weriftIceCandidates = [];
let settled = false;
let resolveResult;
let rejectResult;

const resultPromise = new Promise((resolve, reject) => {
	resolveResult = resolve;
	rejectResult = reject;
});

async function readJson(request) {
	const chunks = [];
	let size = 0;
	for await (const chunk of request) {
		size += chunk.byteLength;
		if (size > MAX_SIGNALING_BODY_BYTES) {
			throw Object.assign(new Error('Signaling request is too large'), { statusCode: 413 });
		}
		chunks.push(chunk);
	}
	try {
		return JSON.parse(Buffer.concat(chunks).toString('utf8'));
	} catch {
		throw Object.assign(new Error('Invalid JSON signaling request'), { statusCode: 400 });
	}
}

function sendJson(response, statusCode, body) {
	response.writeHead(statusCode, {
		'Cache-Control': 'no-store',
		'Content-Type': 'application/json; charset=utf-8',
		'X-Content-Type-Options': 'nosniff',
	});
	response.end(JSON.stringify(body));
}

function settle(error, result) {
	if (settled) return;
	settled = true;
	if (error) rejectResult(error);
	else resolveResult(result);
}

const server = createServer(async (request, response) => {
	try {
		if (request.method === 'GET' && request.url === '/') {
			response.writeHead(200, {
				'Cache-Control': 'no-store',
				'Content-Type': 'text/html; charset=utf-8',
				'X-Content-Type-Options': 'nosniff',
			});
			response.end(page);
			return;
		}

		if (request.method === 'POST' && request.url === '/offer') {
			if (peer) {
				sendJson(response, 409, { error: 'An SDP offer was already received' });
				return;
			}
			const offer = await readJson(request);
			if (offer.type !== 'offer' || typeof offer.sdp !== 'string') {
				sendJson(response, 400, { error: 'A complete SDP offer is required' });
				return;
			}

			peer = new RTCPeerConnection({
				iceServers: [],
				iceUseDefaultStunServer: false,
				icePortRange: ICE_PORT_RANGE,
				iceInterfaceAddresses: { udp4: candidateAddress ? '0.0.0.0' : '127.0.0.1' },
				iceAdditionalHostAddresses: candidateAddress ? [candidateAddress] : [],
				iceUseIpv4: true,
				iceUseIpv6: false,
				iceUseTcp: false,
			});
			peer.onDataChannel.subscribe((channel) => {
				channel.onMessage.subscribe((message) => {
					if (String(message) !== 'browser-to-werift') {
						settle(new Error('Werift received an unexpected browser message'));
						return;
					}
					dataChannelMessageReceived = true;
					channel.send('werift-to-browser');
				});
			});

			await peer.setRemoteDescription(offer);
			await peer.setLocalDescription(await peer.createAnswer());
			weriftIceCandidates = peer.localDescription.sdp.split(/\r?\n/).filter((line) => line.startsWith('a=candidate:'));
			sendJson(response, 200, peer.localDescription);
			return;
		}

		if (request.method === 'POST' && request.url === '/result') {
			const result = await readJson(request);
			const error = result.status !== 'passed'
				? new Error(`Browser interoperability failed: ${result.error ?? 'unknown error'}`)
				: !dataChannelMessageReceived
					? new Error('Browser reported success before Werift received its message')
					: undefined;
			const payload = Buffer.from(JSON.stringify({ status: 'accepted' }));
			response.writeHead(200, {
				'Cache-Control': 'no-store',
				'Content-Length': payload.byteLength,
				'Content-Type': 'application/json; charset=utf-8',
			});
			response.end(payload, () => {
				if (error) settle(error);
				else settle(undefined, {
					...result,
					weriftReceived: 'browser-to-werift',
					weriftIceCandidates,
				});
			});
			return;
		}

		sendJson(response, 404, { error: 'Not Found' });
	} catch (error) {
		if (!response.headersSent) {
			sendJson(response, error.statusCode ?? 500, { error: error.message });
		} else {
			response.destroy(error);
		}
		settle(error);
	}
});

const timeout = setTimeout(() => {
	settle(new Error('Timed out waiting for the browser interoperability result'));
}, 90_000);

try {
	server.listen(signalingPort, bindHost, async () => {
		const { port } = server.address();
		console.log(`Open this URL in the integrated browser to run the real WebRTC check: http://${browserHost}:${port}/`);
		try {
			const result = await resultPromise;
			console.log(JSON.stringify(result, null, 2));
		} catch (error) {
			console.error(error.message);
			process.exitCode = 1;
		} finally {
			clearTimeout(timeout);
			peer?.close();
			await new Promise((resolve) => setTimeout(resolve, 200));
			server.close();
		}
	});
} catch (error) {
	clearTimeout(timeout);
	peer?.close();
	server.close();
	throw error;
}
