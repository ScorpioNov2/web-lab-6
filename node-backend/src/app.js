const MAX_REQUEST_TARGET_BYTES = 2_048;
const MAX_REQUEST_BODY_BYTES = 16 * 1_024;

function sendJson(response, statusCode, body, { allow, closeConnection = false } = {}) {
	const payload = Buffer.from(JSON.stringify(body));
	response.statusCode = statusCode;
	response.setHeader('Content-Type', 'application/json; charset=utf-8');
	response.setHeader('Content-Length', payload.byteLength);
	response.setHeader('Cache-Control', 'no-store');
	response.setHeader('X-Content-Type-Options', 'nosniff');
	if (allow) response.setHeader('Allow', allow);
	if (closeConnection) response.setHeader('Connection', 'close');
	response.end(payload);
}

export function createApp() {
	return (request, response) => {
		const target = request.url ?? '/';
		if (Buffer.byteLength(target, 'utf8') > MAX_REQUEST_TARGET_BYTES) {
			sendJson(response, 414, { error: 'Request target is too long' }, { closeConnection: true });
			return;
		}

		let pathname;
		try {
			pathname = new URL(target, 'http://localhost').pathname;
		} catch {
			sendJson(response, 400, { error: 'Invalid request target' }, { closeConnection: true });
			return;
		}

		const contentLengthHeader = request.headers['content-length'];
		if (contentLengthHeader !== undefined) {
			const contentLength = Number(contentLengthHeader);
			if (!Number.isSafeInteger(contentLength) || contentLength < 0) {
				sendJson(response, 400, { error: 'Invalid Content-Length' }, { closeConnection: true });
				return;
			}
			if (contentLength > MAX_REQUEST_BODY_BYTES) {
				sendJson(response, 413, { error: 'Request body exceeds the allowed size' }, { closeConnection: true });
				return;
			}
			if (contentLength > 0) {
				sendJson(response, 400, { error: 'Request bodies are not supported' }, { closeConnection: true });
				return;
			}
		} else if (request.headers['transfer-encoding'] !== undefined) {
			sendJson(response, 400, { error: 'Request bodies are not supported' }, { closeConnection: true });
			return;
		}

		if (pathname !== '/health') {
			sendJson(response, 404, { error: 'Not Found' });
			return;
		}

		if (request.method !== 'GET') {
			sendJson(response, 405, { error: 'Method Not Allowed' }, { allow: 'GET' });
			return;
		}

		sendJson(response, 200, { status: 'ok' });
	};
}
