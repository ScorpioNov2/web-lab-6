import { createServer } from 'node:http';
const MAX_BODY_BYTES = 256 * 1_024;
const host = process.env.WEBRTC_TEST_HOST ?? '127.0.0.1';
const port = readPort(process.env.WEBRTC_TEST_PORT ?? '3107');
const javaApiUrl = requiredUrl('WEBRTC_TEST_JAVA_URL', 'http://127.0.0.1:18081');
const nodeApiUrl = requiredUrl('WEBRTC_TEST_NODE_URL', 'http://127.0.0.1:13001');
const adminUsername = requiredValue('WEBRTC_TEST_ADMIN_USERNAME');
const adminPassword = requiredValue('WEBRTC_TEST_ADMIN_PASSWORD');
const userUsername = requiredValue('WEBRTC_TEST_USER_USERNAME');
const userPassword = requiredValue('WEBRTC_TEST_USER_PASSWORD');
const internalToken = requiredValue('LAB6_INTERNAL_TOKEN');
const studentIdBase = String(BigInt(Date.now()) * 10n);

let resolveResult;
let settled = false;
const resultPromise = new Promise((resolve) => {
	resolveResult = resolve;
});

function requiredValue(name) {
	const value = process.env[name];
	if (typeof value !== 'string' || value.length === 0) {
		throw new Error(`${name} must be set for the isolated browser integration check`);
	}
	return value;
}

function requiredUrl(name, fallback) {
	const rawValue = process.env[name] ?? fallback;
	const url = new URL(rawValue);
	if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
		throw new Error(`${name} must be an HTTP(S) URL without credentials`);
	}
	return url;
}

function readPort(value) {
	if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 65_535) {
		throw new Error('WEBRTC_TEST_PORT must be an integer between 1 and 65535');
	}
	return Number(value);
}

function sendJson(response, statusCode, value) {
	const payload = Buffer.from(JSON.stringify(value));
	response.writeHead(statusCode, {
		'Cache-Control': 'no-store',
		'Content-Length': payload.byteLength,
		'Content-Type': 'application/json; charset=utf-8',
		'X-Content-Type-Options': 'nosniff',
	});
	response.end(payload);
}

async function readBody(request, maximumBytes = MAX_BODY_BYTES) {
	const chunks = [];
	let bytesRead = 0;
	for await (const chunk of request) {
		bytesRead += chunk.byteLength;
		if (bytesRead > maximumBytes) {
			throw Object.assign(new Error('Request body exceeds the allowed size'), { statusCode: 413 });
		}
		chunks.push(chunk);
	}
	return Buffer.concat(chunks);
}

async function readUpstreamBody(response, maximumBytes = MAX_BODY_BYTES) {
	const chunks = [];
	let bytesRead = 0;
	for await (const chunk of response.body ?? []) {
		bytesRead += chunk.byteLength;
		if (bytesRead > maximumBytes) throw new Error('Upstream response exceeds the allowed size');
		chunks.push(Buffer.from(chunk));
	}
	return Buffer.concat(chunks);
}

async function forward(request, response, baseUrl, pathname, maximumBody = MAX_BODY_BYTES, extraHeaders = {}) {
	const body = ['GET', 'HEAD', 'DELETE'].includes(request.method)
		? undefined
		: await readBody(request, maximumBody);
	const headers = new Headers();
	for (const headerName of ['authorization', 'content-type', 'accept']) {
		const headerValue = request.headers[headerName];
		if (typeof headerValue === 'string') headers.set(headerName, headerValue);
	}
	for (const [headerName, headerValue] of Object.entries(extraHeaders)) {
		headers.set(headerName, headerValue);
	}
	const upstream = await fetch(new URL(pathname, baseUrl), {
		method: request.method,
		headers,
		body,
		redirect: 'manual',
		signal: AbortSignal.timeout(30_000),
	});
	const payload = await readUpstreamBody(upstream, MAX_BODY_BYTES * 2);
	response.writeHead(upstream.status, {
		'Cache-Control': 'no-store',
		'Content-Length': payload.byteLength,
		'Content-Type': upstream.headers.get('content-type') ?? 'application/octet-stream',
	});
	response.end(payload);
}

function browserPage() {
	const pageConfig = JSON.stringify({ studentIdBase });
	return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>WebRTC integration verification</title></head>
<body>
<pre id="result">Starting real browser WebRTC integration checks...</pre>
<script type="module">
const config = ${pageConfig};
const output = document.querySelector('#result');

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function readJson(response, label) {
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(label + ' returned HTTP ' + response.status);
  return body;
}

async function login(account) {
  const response = await fetch('/test/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ account }),
  });
  return readJson(response, 'Java login');
}

async function registerUser() {
  const response = await fetch('/test/register-user', { method: 'POST' });
  if (!response.ok && response.status !== 409) {
    throw new Error('Isolated USER registration returned HTTP ' + response.status);
  }
}

async function waitIceGathering(peer) {
  if (peer.iceGatheringState === 'complete') return;
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Browser ICE gathering timed out')), 15_000);
    const onStateChange = () => {
      if (peer.iceGatheringState !== 'complete') return;
      clearTimeout(timer);
      peer.removeEventListener('icegatheringstatechange', onStateChange);
      resolve();
    };
    peer.addEventListener('icegatheringstatechange', onStateChange);
  });
}

function createPeer() {
  const peer = new RTCPeerConnection({ iceServers: [] });
  const channel = peer.createDataChannel('lab6', { ordered: true });
  const messages = [];
  const waiters = new Set();
  channel.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    messages.push(message);
    for (const waiter of waiters) {
      if (!waiter.predicate(message)) continue;
      waiters.delete(waiter);
      clearTimeout(waiter.timer);
      waiter.resolve(message);
    }
  });
  return {
    peer,
    channel,
    messages,
    waitForMessage(predicate, timeoutMs = 30_000) {
      const previous = messages.find(predicate);
      if (previous) return Promise.resolve(previous);
      return new Promise((resolve, reject) => {
        const waiter = {
          predicate,
          resolve,
          timer: setTimeout(() => {
            waiters.delete(waiter);
            reject(new Error('Timed out waiting for a WebRTC application message'));
          }, timeoutMs),
        };
        waiters.add(waiter);
      });
    },
  };
}

async function openSession(token) {
  const session = createPeer();
  const channelOpen = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('DataChannel open timed out')), 30_000);
    session.channel.addEventListener('open', () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
  await session.peer.setLocalDescription(await session.peer.createOffer());
  await waitIceGathering(session.peer);
  const response = await fetch('/api/webrtc/sessions', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + token,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(session.peer.localDescription),
  });
  const answer = await readJson(response, 'WebRTC signaling');
  session.sessionId = answer.sessionId;
  await session.peer.setRemoteDescription(answer);
  await channelOpen;
  return session;
}

async function expectUserRejected(token) {
  const peer = new RTCPeerConnection({ iceServers: [] });
  peer.createDataChannel('lab6', { ordered: true });
  await peer.setLocalDescription(await peer.createOffer());
  await waitIceGathering(peer);
  const offer = peer.localDescription;
  const response = await fetch('/api/webrtc/sessions', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + token,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(offer),
  });
  peer.close();
  assert(response.status === 403,
    'Java-authorized USER was not rejected by signaling (HTTP ' + response.status
    + ': ' + await response.clone().text() + ')');
  return response.status;
}

function send(channel, message) {
  channel.send(JSON.stringify(message));
}

function encodeBase64(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function csvEscape(value) {
  const text = String(value ?? '');
  return /[",\\r\\n]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
}

function createCsvRows(ids) {
  const columns = ['fullName', 'groupName', 'isuId', 'dormitoryNumber', 'roomNumber', 'settlementTerm', 'foreigner', 'notes'];
  const rows = ids.map((id, index) => [
    'WebRTC Student',
    'LAB6-TEST',
    id,
    2,
    '10' + index,
    '2026-09-01',
    false,
    'Chunked CSV note, with ""quotes"" '.repeat(110),
  ]);
  return columns.join(',') + '\\r\\n' + rows.map((row) => row.map(csvEscape).join(',') + '\\r\\n').join('');
}

async function importCsv(session, csv) {
  const id = crypto.randomUUID();
  const ready = session.waitForMessage((message) => message.id === id && message.type === 'csv.import.ready');
  send(session.channel, { type: 'csv.import.start', id });
  const handshake = await ready;
  const bytes = new TextEncoder().encode(csv);
  let sequence = 0;
  for (let offset = 0; offset < bytes.length; offset += handshake.chunkBytes) {
    const chunk = bytes.subarray(offset, Math.min(offset + handshake.chunkBytes, bytes.length));
    const ack = session.waitForMessage((message) =>
      message.id === id && message.type === 'csv.import.chunk.ack' && message.sequence === sequence);
    send(session.channel, {
      type: 'csv.import.chunk',
      id,
      sequence,
      data: encodeBase64(chunk),
    });
    await ack;
    sequence += 1;
  }
  const resultPromise = session.waitForMessage((message) => message.id === id && message.type === 'csv.import.result');
  send(session.channel, { type: 'csv.import.end', id, sequence });
  return { result: (await resultPromise).result, chunks: sequence, bytes: bytes.byteLength };
}

async function mutateStudent(token, method, studentId, body) {
  const response = await fetch('/test/java/api/students/' + studentId, {
    method,
    headers: {
      Authorization: 'Bearer ' + token,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok && response.status !== 204) {
    throw new Error('Java student ' + method + ' returned HTTP ' + response.status);
  }
  return response.status === 204 ? undefined : response.json();
}

function waitForStudentEvent(session, eventType, studentId) {
  return session.waitForMessage((message) =>
    message.type === 'student.event'
    && message.event.eventType === eventType
    && message.event.studentId === studentId);
}

async function selectedCandidate(peer) {
  const stats = await peer.getStats();
  const transport = [...stats.values()].find((stat) =>
    stat.type === 'transport' && stat.selectedCandidatePairId);
  const pair = transport
    ? stats.get(transport.selectedCandidatePairId)
    : [...stats.values()].find((stat) =>
      stat.type === 'candidate-pair' && stat.state === 'succeeded' && (stat.selected || stat.nominated));
  assert(pair && pair.state === 'succeeded', 'Browser did not select a working ICE candidate pair');
  const remote = stats.get(pair.remoteCandidateId);
  return {
    address: remote?.address ?? remote?.ip ?? null,
    port: remote?.port ?? null,
    candidateType: remote?.candidateType ?? null,
    protocol: remote?.protocol ?? null,
  };
}

async function sendAuditQuery(session, studentId) {
  const id = crypto.randomUUID();
  const response = session.waitForMessage((message) => message.id === id && message.type === 'audit.result');
  send(session.channel, { type: 'audit.query', id, studentId, limit: 25, offset: 0 });
  return (await response).result;
}

async function exportCsv(session) {
  const id = crypto.randomUUID();
  const complete = session.waitForMessage((message) => message.id === id && message.type === 'csv.export.complete');
  send(session.channel, { type: 'csv.export.start', id });
  await complete;
  const messages = session.messages.filter((message) => message.id === id);
  const ready = messages.find((message) => message.type === 'csv.export.ready');
  assert(ready, 'CSV export did not include its verified metadata');
  const chunks = messages.filter((message) => message.type === 'csv.export.chunk')
    .sort((left, right) => left.sequence - right.sequence);
  const csv = chunks.map((message) => atob(message.data)).join('');
  return {
    csv,
    bytes: ready.bytesWritten,
    rows: ready.rowsExported,
    chunks: chunks.length,
    revision: ready.revision,
  };
}

async function run() {
  await registerUser();
  const user = await login('user');
  assert(user.role === 'USER', 'Java did not identify the isolated account as USER');
  const userRejectedStatus = await expectUserRejected(user.accessToken);
  const admin = await login('admin');
  assert(admin.accessToken && admin.role === 'ADMIN', 'Java did not issue an administrator identity');

  const first = await openSession(admin.accessToken);
  const second = await openSession(admin.accessToken);
  const ids = [0n, 1n, 2n].map((offset) => String(BigInt(config.studentIdBase) + offset));
  const createWaiters = [];
  for (const session of [first, second]) {
    for (const studentId of ids) createWaiters.push(waitForStudentEvent(session, 'STUDENT_CREATED', studentId));
  }

  const imported = await importCsv(first, createCsvRows(ids));
  assert(imported.result.created === ids.length && imported.result.failed === 0,
    'Multi-chunk CSV import did not create every isolated student');
  await Promise.all(createWaiters);

  const updateWaiters = [first, second].map((session) =>
    waitForStudentEvent(session, 'STUDENT_UPDATED', ids[0]));
  await mutateStudent(admin.accessToken, 'PATCH', ids[0], { fullName: 'Updated WebRTC Student' });
  await Promise.all(updateWaiters);

  const deleteWaiters = [first, second].map((session) =>
    waitForStudentEvent(session, 'STUDENT_DELETED', ids[2]));
  await mutateStudent(admin.accessToken, 'DELETE', ids[2]);
  await Promise.all(deleteWaiters);

  const audit = await sendAuditQuery(first, ids[0]);
  const auditTypes = audit.items.map((event) => event.eventType);
  assert(auditTypes.includes('STUDENT_CREATED') && auditTypes.includes('STUDENT_UPDATED'),
    'DataChannel audit query did not return the committed student events');

  const duplicateEvent = {
    eventId: crypto.randomUUID(),
    occurredAt: new Date().toISOString(),
    actor: 'isolated-test-admin',
    eventType: 'STUDENT_CREATED',
    studentId: ids[0],
    details: {
      after: {
        isuId: ids[0],
        fullName: 'Duplicate Delivery Test',
        groupName: 'LAB6-TEST',
        dormitoryNumber: 2,
        roomNumber: '101',
        settlementTerm: '2026-09-01',
        foreigner: false,
      },
    },
  };
  const duplicateWaiters = [first, second].map((session) => session.waitForMessage((message) =>
    message.type === 'student.event' && message.event.eventId === duplicateEvent.eventId));
  const firstDelivery = await readJson(await fetch('/test/duplicate-audit-event', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(duplicateEvent),
  }), 'First duplicate-delivery test request');
  await Promise.all(duplicateWaiters);
  const retryDelivery = await readJson(await fetch('/test/duplicate-audit-event', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(duplicateEvent),
  }), 'Audit retry test request');
  await new Promise((resolve) => setTimeout(resolve, 300));
  for (const session of [first, second]) {
    const duplicates = session.messages.filter((message) =>
      message.type === 'student.event' && message.event.eventId === duplicateEvent.eventId);
    assert(duplicates.length === 1, 'Duplicate event delivery produced more than one live notification');
  }
  assert(firstDelivery.duplicate === false && retryDelivery.duplicate === true,
    'Node journal did not acknowledge the retry as a duplicate');

  const exported = await exportCsv(second);
  assert(exported.rows === 2 && exported.chunks >= 2 && exported.bytes === new TextEncoder().encode(exported.csv).byteLength,
    'CSV export was not delivered in bounded multi-chunk form');
  assert(exported.csv.includes(ids[0]) && exported.csv.includes(ids[1])
    && exported.csv.includes('Updated WebRTC Student'), 'CSV export did not contain the committed student data');

  const candidatePairs = await Promise.all([first, second].map((session) => selectedCandidate(session.peer)));
  const closeResponse = await fetch('/api/webrtc/sessions/' + first.sessionId, {
    method: 'DELETE',
    headers: { Authorization: 'Bearer ' + admin.accessToken },
  });
  await readJson(closeResponse, 'WebRTC session cleanup');
  first.peer.close();
  const reconnected = await openSession(admin.accessToken);
  const reconnectQuery = await sendAuditQuery(reconnected, ids[0]);
  assert(reconnectQuery.total >= 2, 'Reconnected administrator could not query the audit journal');

  for (const session of [second, reconnected]) {
    const response = await fetch('/api/webrtc/sessions/' + session.sessionId, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer ' + admin.accessToken },
    });
    await readJson(response, 'WebRTC session cleanup');
    session.peer.close();
  }

  return {
    status: 'passed',
    userSignalingStatus: userRejectedStatus,
    adminSessionsCreated: 2,
    importedRows: imported.result.created,
    importBytes: imported.bytes,
    importChunks: imported.chunks,
    mutations: { created: ids.length, updated: 1, deleted: 1 },
    auditQueryTypes: auditTypes,
    duplicateDeliveryAcknowledged: retryDelivery.duplicate,
    notificationsPerAdmin: { created: ids.length, updated: 1, deleted: 1 },
    exportRows: exported.rows,
    exportBytes: exported.bytes,
    exportChunks: exported.chunks,
    reconnectedSessionQueriedJournal: true,
    selectedWeriftCandidates: candidatePairs,
  };
}

async function report(result) {
  output.textContent = JSON.stringify(result, null, 2);
  await fetch('/test/result', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(result),
  });
}

run().then(report).catch((error) => report({ status: 'failed', error: error.message }));
</script>
</body>
</html>`;
}

async function handle(request, response) {
	const target = request.url ?? '/';
	try {
		if (request.method === 'GET' && target === '/') {
			const payload = Buffer.from(browserPage());
			response.writeHead(200, {
				'Cache-Control': 'no-store',
				'Content-Length': payload.byteLength,
				'Content-Type': 'text/html; charset=utf-8',
				'X-Content-Type-Options': 'nosniff',
			});
			response.end(payload);
			return;
		}
		if (request.method === 'POST' && target === '/test/login') {
			const body = JSON.parse((await readBody(request, 2_048)).toString('utf8'));
			if (!['admin', 'user'].includes(body.account)) {
				sendJson(response, 400, { error: 'Test account selection is invalid' });
				return;
			}
			const credentials = body.account === 'admin'
				? { loginIdentifier: adminUsername, password: adminPassword }
				: { loginIdentifier: userUsername, password: userPassword };
			const upstream = await fetch(new URL('/api/auth/login', javaApiUrl), {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
				body: JSON.stringify(credentials),
				redirect: 'manual',
				signal: AbortSignal.timeout(15_000),
			});
			const auth = await readUpstreamBody(upstream);
			if (!upstream.ok) {
				sendJson(response, upstream.status, { error: 'Isolated Java login failed' });
				return;
			}
			const authResponse = JSON.parse(auth.toString('utf8'));
			sendJson(response, 200, {
				accessToken: authResponse.accessToken,
				role: authResponse.user?.role,
			});
			return;
		}
		if (request.method === 'POST' && target === '/test/register-user') {
			const upstream = await fetch(new URL('/api/auth/register', javaApiUrl), {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
				body: JSON.stringify({
					fullName: 'WebRTC Test User',
					username: userUsername,
					email: userUsername + '@example.test',
					password: userPassword,
					passwordConfirm: userPassword,
				}),
				redirect: 'manual',
				signal: AbortSignal.timeout(15_000),
			});
			await readUpstreamBody(upstream);
			sendJson(response, upstream.status, upstream.status === 201 || upstream.status === 409
				? { registered: upstream.status === 201 }
				: { error: 'Isolated Java USER registration failed' });
			return;
		}
		if (request.method === 'POST' && target === '/test/duplicate-audit-event') {
			await forward(request, response, nodeApiUrl, '/internal/audit/events', MAX_BODY_BYTES, {
				Authorization: `Bearer ${internalToken}`,
			});
			return;
		}
		if (request.method === 'POST' && target === '/test/result') {
			const result = JSON.parse((await readBody(request, 32 * 1_024)).toString('utf8'));
			sendJson(response, 200, { status: 'accepted' });
			if (!settled) {
				settled = true;
				resolveResult(result);
			}
			return;
		}
		if (target === '/api/webrtc/sessions'
			|| /^\/api\/webrtc\/sessions\/[0-9a-f-]+$/i.test(new URL(target, 'http://localhost').pathname)) {
			await forward(request, response, nodeApiUrl, new URL(target, 'http://localhost').pathname);
			return;
		}
		if (/^\/test\/java\/api\/students(?:\/[1-9]\d{0,18})?$/.test(new URL(target, 'http://localhost').pathname)) {
			const url = new URL(target, 'http://localhost');
			await forward(request, response, javaApiUrl, url.pathname.replace('/test/java', '') + url.search);
			return;
		}
		sendJson(response, 404, { error: 'Not Found' });
	} catch (error) {
		if (!response.headersSent) {
			sendJson(response, error.statusCode ?? 502, {
				error: error.statusCode === 413 ? error.message : 'Isolated integration request failed',
			});
		} else {
			response.destroy(error);
		}
	}
}

function start() {
	const server = createServer(handle);
	const timeout = setTimeout(() => {
		if (settled) return;
		settled = true;
		resolveResult({ status: 'failed', error: 'Timed out waiting for the browser integration result' });
	}, 180_000);
	timeout.unref();
	server.listen(port, host, async () => {
		console.log(`Open this local page to run the real browser and Docker WebRTC checks: http://${host}:${port}/`);
		const result = await resultPromise;
		console.log(JSON.stringify(result, null, 2));
		clearTimeout(timeout);
		await new Promise((resolve, reject) => {
			server.close((error) => (error ? reject(error) : resolve()));
		});
		if (result.status !== 'passed') process.exitCode = 1;
	});
	server.on('error', (error) => {
		console.error(`Browser integration harness failed: ${error.message}`);
		process.exitCode = 1;
	});
}

start();
