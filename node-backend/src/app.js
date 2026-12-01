import { timingSafeEqual } from 'node:crypto';
import { validateAuditEvent } from './audit/event.js';
import { loadConfig } from './config.js';

const MAX_REQUEST_TARGET_BYTES = 2_048;
const MAX_REQUEST_BODY_BYTES = 32 * 1_024;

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

function isAuthorized(request, expectedToken) {
	const authorization = request.headers.authorization;
	if (typeof authorization !== 'string' || !authorization.startsWith('Bearer ')) return false;
	const providedToken = Buffer.from(authorization.slice(7), 'utf8');
	const expected = Buffer.from(expectedToken, 'utf8');
	return providedToken.byteLength === expected.byteLength && timingSafeEqual(providedToken, expected);
}

async function readJsonBody(request) {
	const contentLengthHeader = request.headers['content-length'];
	if (contentLengthHeader !== undefined) {
		const contentLength = Number(contentLengthHeader);
		if (!Number.isSafeInteger(contentLength) || contentLength < 0) {
			throw Object.assign(new Error('Invalid Content-Length'), { statusCode: 400 });
		}
		if (contentLength > MAX_REQUEST_BODY_BYTES) {
			throw Object.assign(new Error('Request body exceeds the allowed size'), { statusCode: 413 });
		}
	}

	const chunks = [];
	let size = 0;
	for await (const chunk of request) {
		size += chunk.byteLength;
		if (size > MAX_REQUEST_BODY_BYTES) {
			throw Object.assign(new Error('Request body exceeds the allowed size'), { statusCode: 413 });
		}
		chunks.push(chunk);
	}

	try {
		return JSON.parse(Buffer.concat(chunks).toString('utf8'));
	} catch {
		throw Object.assign(new Error('Request body must contain valid JSON'), { statusCode: 400 });
	}
}

export function createApp({ config = loadConfig(), auditJournal } = {}) {
	return async (request, response) => {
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

		if (pathname === '/internal/audit/events') {
			if (!isAuthorized(request, config.internalToken)) {
				sendJson(response, 401, { error: 'Unauthorized' }, { closeConnection: true });
				return;
			}
			if (request.method !== 'POST') {
				sendJson(response, 405, { error: 'Method Not Allowed' }, { allow: 'POST' });
				return;
			}
			if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] ?? '')) {
				sendJson(response, 415, { error: 'Content-Type must be application/json' }, { closeConnection: true });
				return;
			}

			try {
				const event = validateAuditEvent(await readJsonBody(request));
				const acknowledgement = await auditJournal.append(event);
				sendJson(response, acknowledgement.duplicate ? 200 : 201, {
					status: 'accepted',
					eventId: acknowledgement.eventId,
					duplicate: acknowledgement.duplicate,
				});
			} catch (error) {
				const statusCode = error.statusCode ?? (error instanceof TypeError ? 400 : 500);
				if (statusCode >= 500) {
					console.error(`Audit event persistence failed: ${error.message}`);
				}
				sendJson(response, statusCode, {
					error: statusCode >= 500 ? 'Audit event could not be persisted' : error.message,
				}, {
					closeConnection: statusCode === 413,
				});
			}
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

		if (request.headers['content-length'] !== undefined && Number(request.headers['content-length']) > 0) {
			sendJson(response, 400, { error: 'Request bodies are not supported' }, { closeConnection: true });
			return;
		}
		if (request.headers['transfer-encoding'] !== undefined) {
			sendJson(response, 400, { error: 'Request bodies are not supported' }, { closeConnection: true });
			return;
		}

		sendJson(response, 200, { status: 'ok' });
	};
}
