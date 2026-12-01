import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { AuditJournal } from '../src/audit/journal.js';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';

const serviceToken = 'audit-test-token'.padEnd(43, 'x');
let dataDirectory;
let journalPath;
let auditJournal;
let server;
let baseUrl;
let nextEventNumber = 1;
const signalingToken = 'verified-admin-access-token';
const sessionId = '00000000-0000-4000-8000-000000000099';
const publishedEventIds = [];
const sessionRequests = [];

const realtimeSessions = {
	async createSession(offer, token) {
		sessionRequests.push({ offer, token });
		return { sessionId, type: 'answer', sdp: 'test-answer' };
	},
	closeSession(id, token) {
		return id === sessionId && token === signalingToken;
	},
	async publishStudentEvent(event) {
		publishedEventIds.push(event.eventId);
	},
};

function createEvent(overrides = {}) {
	const eventNumber = String(nextEventNumber++).padStart(12, '0');
	return {
		eventId: `00000000-0000-4000-8000-${eventNumber}`,
		occurredAt: '2026-01-02T03:04:05.000Z',
		actor: 'audit-admin',
		eventType: 'STUDENT_CREATED',
		studentId: '12345',
		details: {
			after: {
				isuId: '12345',
				fullName: 'Test Student',
				groupName: 'A-1',
				dormitoryNumber: 2,
				roomNumber: '101',
				settlementTerm: '2026-09-01',
				foreigner: false,
			},
		},
		...overrides,
	};
}

async function startServer() {
	auditJournal = await AuditJournal.open(journalPath);
	const config = loadConfig({
		LAB6_INTERNAL_TOKEN: serviceToken,
		AUDIT_JOURNAL_PATH: journalPath,
	});
	server = createServer(createApp({ config, auditJournal, realtimeSessions }));
	await new Promise((resolve, reject) => {
		server.once('error', reject);
		server.listen(0, '127.0.0.1', resolve);
	});
	baseUrl = `http://127.0.0.1:${server.address().port}`;
}

async function stopServer() {
	if (!server) return;
	await new Promise((resolve, reject) => {
		server.close((error) => (error ? reject(error) : resolve()));
	});
	server = undefined;
	await auditJournal.close();
	auditJournal = undefined;
}

async function postEvent(event, token = serviceToken) {
	return fetch(`${baseUrl}/internal/audit/events`, {
		method: 'POST',
		headers: {
			Authorization: `Bearer ${token}`,
			'Content-Type': 'application/json',
		},
		body: JSON.stringify(event),
	});
}

before(async () => {
	dataDirectory = await mkdtemp(join(tmpdir(), 'lab6-audit-test-'));
	journalPath = join(dataDirectory, 'audit-events.ndjson');
	await startServer();
});

after(async () => {
	await stopServer();
	await rm(dataDirectory, { recursive: true, force: true });
});

test('GET /health returns a cache-disabled JSON health response', async () => {
	const response = await fetch(`${baseUrl}/health`);

	assert.equal(response.status, 200);
	assert.match(response.headers.get('content-type'), /^application\/json/);
	assert.equal(response.headers.get('cache-control'), 'no-store');
	assert.deepEqual(await response.json(), { status: 'ok' });
});

test('unsupported health methods return 405 and advertise GET', async () => {
	const response = await fetch(`${baseUrl}/health`, { method: 'POST' });

	assert.equal(response.status, 405);
	assert.equal(response.headers.get('allow'), 'GET');
	assert.deepEqual(await response.json(), { error: 'Method Not Allowed' });
});

test('unknown routes return JSON 404 responses', async () => {
	const response = await fetch(`${baseUrl}/missing`);

	assert.equal(response.status, 404);
	assert.deepEqual(await response.json(), { error: 'Not Found' });
});

test('public audit access is not exposed', async () => {
	const response = await fetch(`${baseUrl}/audit/events`);

	assert.equal(response.status, 404);
});

test('WebRTC signaling requires a bearer token and delegates complete offers', async () => {
	const unauthorized = await fetch(`${baseUrl}/api/webrtc/sessions`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ type: 'offer', sdp: 'complete' }),
	});
	assert.equal(unauthorized.status, 401);

	const offer = { type: 'offer', sdp: 'complete' };
	const response = await fetch(`${baseUrl}/api/webrtc/sessions`, {
		method: 'POST',
		headers: {
			Authorization: `Bearer ${signalingToken}`,
			'Content-Type': 'application/json',
		},
		body: JSON.stringify(offer),
	});
	assert.equal(response.status, 201);
	assert.deepEqual(await response.json(), { sessionId, type: 'answer', sdp: 'test-answer' });
	assert.deepEqual(sessionRequests.at(-1), { offer, token: signalingToken });
});

test('WebRTC session cleanup requires the original bearer token', async () => {
	const unauthorized = await fetch(`${baseUrl}/api/webrtc/sessions/${sessionId}`, {
		method: 'DELETE',
		headers: { Authorization: 'Bearer another-access-token' },
	});
	assert.equal(unauthorized.status, 404);

	const response = await fetch(`${baseUrl}/api/webrtc/sessions/${sessionId}`, {
		method: 'DELETE',
		headers: { Authorization: `Bearer ${signalingToken}` },
	});
	assert.equal(response.status, 200);
	assert.deepEqual(await response.json(), { status: 'closed' });
});

test('unauthorized internal service requests are rejected', async () => {
	const response = await postEvent(createEvent(), 'wrong-service-token'.padEnd(43, 'x'));

	assert.equal(response.status, 401);
	assert.deepEqual(await response.json(), { error: 'Unauthorized' });
	assert.equal(auditJournal.query().total, 0);
});

test('valid events are durably persisted before acknowledgement', async () => {
	const event = createEvent();
	const response = await postEvent(event);

	assert.equal(response.status, 201);
	assert.deepEqual(await response.json(), {
		status: 'accepted',
		eventId: event.eventId,
		duplicate: false,
	});
	assert.deepEqual(auditJournal.query().items, [event]);
	assert.deepEqual(publishedEventIds, [event.eventId]);
});

test('malformed events are rejected without persistence', async () => {
	const response = await postEvent({ ...createEvent(), eventType: 'UNKNOWN' });

	assert.equal(response.status, 400);
	assert.deepEqual(await response.json(), { error: 'Audit event type is unsupported' });
	assert.equal(auditJournal.query().total, 1);
});

test('oversized internal event bodies are rejected', async () => {
	const response = await fetch(`${baseUrl}/internal/audit/events`, {
		method: 'POST',
		headers: {
			Authorization: `Bearer ${serviceToken}`,
			'Content-Type': 'application/json',
		},
		body: Buffer.alloc(32 * 1_024 + 1, 0x20),
	});

	assert.equal(response.status, 413);
	assert.deepEqual(await response.json(), { error: 'Request body exceeds the allowed size' });
	assert.equal(auditJournal.query().total, 1);
});

test('duplicate deliveries are acknowledged without duplicate records', async () => {
	const publishedBefore = publishedEventIds.length;
	const event = createEvent();
	const first = await postEvent(event);
	const duplicate = await postEvent(event);

	assert.equal(first.status, 201);
	assert.equal(duplicate.status, 200);
	assert.deepEqual(await duplicate.json(), {
		status: 'accepted',
		eventId: event.eventId,
		duplicate: true,
	});
	assert.equal(publishedEventIds.length, publishedBefore + 1);
	assert.equal(auditJournal.query().total, 2);
});

test('concurrent event appends do not duplicate or corrupt journal records', async () => {
	const events = Array.from({ length: 20 }, () => createEvent());
	const responses = await Promise.all(events.map((event) => postEvent(event)));

	assert.ok(responses.every((response) => response.status === 201));
	assert.equal(auditJournal.query().total, 22);
});

test('journal records and deduplication state survive a service restart', async () => {
	const event = createEvent();
	const response = await postEvent(event);
	assert.equal(response.status, 201);

	await stopServer();
	await startServer();

	assert.ok(auditJournal.query().items.some((stored) => stored.eventId === event.eventId));
	assert.equal(auditJournal.query().total, 23);
	const retry = await postEvent(event);
	assert.equal(retry.status, 200);
	assert.equal((await retry.json()).duplicate, true);
	assert.equal(auditJournal.query().total, 23);
});

test('request targets over the configured limit are rejected', async () => {
	const response = await fetch(`${baseUrl}/${'a'.repeat(2_049)}`);

	assert.equal(response.status, 414);
	assert.deepEqual(await response.json(), { error: 'Request target is too long' });
});
