import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { RTCPeerConnection } from 'werift';
import { loadConfig } from '../src/config.js';
import { JavaApiError } from '../src/csv/java-api-client.js';
import { STUDENT_CSV_COLUMNS, encodeCsvRow } from '../src/csv/csv-format.js';
import { WebRtcSessionManager } from '../src/webrtc/session-manager.js';

const serviceToken = 'webrtc-test-service-token'.padEnd(43, 'x');
const adminToken = 'webrtc-test-admin-token';
const peers = [];
let manager;
let createdStudents = [];
let stalledImportStarted;

after(() => {
	manager?.closeAll();
	for (const peer of peers) peer.close();
});

function createConfig(overrides = {}) {
	return loadConfig({
		LAB6_INTERNAL_TOKEN: serviceToken,
		WEBRTC_BIND_HOST: '127.0.0.1',
		WEBRTC_UDP_PORT_MIN: '56000',
		WEBRTC_UDP_PORT_MAX: '56010',
		WEBRTC_MAX_SESSIONS: '2',
		WEBRTC_SESSION_IDLE_TIMEOUT_MS: '60000',
		WEBRTC_IDENTITY_REVALIDATION_MS: '50000',
		...overrides,
	});
}

function createApiClient() {
	return {
		async requireAdmin() {
			return { username: 'test-admin', role: 'ADMIN' };
		},
		async createStudent(student, { signal } = {}) {
			if (student.isuId === '88') {
				stalledImportStarted?.();
				return new Promise((resolve, reject) => {
					if (signal.aborted) {
						reject(signal.reason);
						return;
					}
					signal.addEventListener('abort', () => reject(signal.reason), { once: true });
				});
			}
			createdStudents.push(student);
			return { student };
		},
		async getAuditRevision() {
			return { revision: 1 };
		},
		async searchStudents({ page }) {
			return {
				page,
				totalPages: 1,
				content: [{
					fullName: 'Ada Student',
					groupName: 'A-1',
					isuId: '12345',
					dormitoryNumber: 2,
					roomNumber: '101',
					settlementTerm: '2026-09-01',
					foreigner: false,
					notes: 'A streamed export row',
				}],
			};
		},
	};
}

function createClientPeer() {
	const peer = new RTCPeerConnection({
		iceServers: [],
		iceUseDefaultStunServer: false,
		icePortRange: [56_020, 56_030],
		iceInterfaceAddresses: { udp4: '127.0.0.1' },
		iceUseIpv4: true,
		iceUseIpv6: false,
		iceUseTcp: false,
	});
	peers.push(peer);
	return peer;
}

async function connectAdminPeer(token = adminToken) {
	const peer = createClientPeer();
	const channel = peer.createDataChannel('lab6', { ordered: true });
	await peer.setLocalDescription(await peer.createOffer());
	const answer = await manager.createSession(peer.localDescription, token);
	await peer.setRemoteDescription(answer);
	await waitForEvent(channel, 'open');
	return { peer, channel, sessionId: answer.sessionId };
}

function waitForEvent(target, eventName, timeoutMs = 15_000) {
	if (eventName === 'open' && target.readyState === 'open') return Promise.resolve();
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			target.removeEventListener(eventName, onEvent);
			reject(new Error(`Timed out waiting for ${eventName}`));
		}, timeoutMs);
		const onEvent = () => {
			clearTimeout(timer);
			target.removeEventListener(eventName, onEvent);
			resolve();
		};
		target.addEventListener(eventName, onEvent);
	});
}

function waitForMessage(channel, predicate, timeoutMs = 15_000) {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			channel.removeEventListener('message', onMessage);
			reject(new Error('Timed out waiting for a DataChannel response'));
		}, timeoutMs);
		const onMessage = (event) => {
			const message = JSON.parse(event.data);
			if (!predicate(message)) return;
			clearTimeout(timer);
			channel.removeEventListener('message', onMessage);
			resolve(message);
		};
		channel.addEventListener('message', onMessage);
	});
}

function send(channel, request) {
	channel.send(JSON.stringify(request));
}

function sampleEvent() {
	return {
		eventId: '00000000-0000-4000-8000-000000000101',
		occurredAt: '2026-01-02T03:04:05.000Z',
		actor: 'test-admin',
		eventType: 'STUDENT_CREATED',
		studentId: '12345',
		details: {},
	};
}

test('real Werift peers authenticate ADMIN sessions and reject non-ADMIN identities', async () => {
	createdStudents = [];
	manager = new WebRtcSessionManager({
		config: createConfig(),
		auditJournal: {
			query(options) {
				return { items: [], total: 0, limit: options.limit, offset: options.offset };
			},
		},
		apiClientFactory(token) {
			if (token === 'webrtc-test-user-token') {
				return {
					async requireAdmin() {
						throw new JavaApiError('Administrator access is required', { statusCode: 403 });
					},
				};
			}
			return createApiClient();
		},
	});

	const rejectedPeer = createClientPeer();
	rejectedPeer.createDataChannel('lab6', { ordered: true });
	await rejectedPeer.setLocalDescription(await rejectedPeer.createOffer());
	const gatheredOffer = rejectedPeer.localDescription;
	assert.match(gatheredOffer.sdp, /a=end-of-candidates/);
	const browserStyleOffer = {
		type: gatheredOffer.type,
		sdp: gatheredOffer.sdp.replace(/^a=end-of-candidates\r?$/gm, ''),
	};
	assert.doesNotMatch(browserStyleOffer.sdp, /a=end-of-candidates/);
	assert.match(browserStyleOffer.sdp, /^a=candidate:/m);
	await assert.rejects(manager.createSession(browserStyleOffer, 'webrtc-test-user-token'), {
		statusCode: 403,
	});
	assert.equal(manager.activeSessionCount, 0);
	rejectedPeer.close();

	const first = await connectAdminPeer();
	const second = await connectAdminPeer();
	assert.equal(manager.activeSessionCount, 2);

	const overCapacityPeer = createClientPeer();
	overCapacityPeer.createDataChannel('lab6', { ordered: true });
	await overCapacityPeer.setLocalDescription(await overCapacityPeer.createOffer());
	await assert.rejects(manager.createSession(overCapacityPeer.localDescription, adminToken), {
		statusCode: 503,
	});
	overCapacityPeer.close();

	const queryId = randomUUID();
	const queryResponse = waitForMessage(first.channel, (message) => message.id === queryId);
	send(first.channel, { type: 'audit.query', id: queryId, limit: 5, offset: 0 });
	assert.equal((await queryResponse).type, 'audit.result');

	const event = sampleEvent();
	const firstNotification = waitForMessage(first.channel, (message) => message.type === 'student.event');
	const secondNotification = waitForMessage(second.channel, (message) => message.type === 'student.event');
	await manager.publishStudentEvent(event);
	assert.deepEqual((await firstNotification).event, {
		eventId: event.eventId,
		occurredAt: event.occurredAt,
		actor: event.actor,
		eventType: event.eventType,
		studentId: event.studentId,
	});
	assert.equal((await secondNotification).event.eventId, event.eventId);

	let duplicateNotification = false;
	first.channel.addEventListener('message', (message) => {
		if (JSON.parse(message.data).type === 'student.event') duplicateNotification = true;
	});
	await manager.publishStudentEvent(event);
	await new Promise((resolve) => setTimeout(resolve, 200));
	assert.equal(duplicateNotification, false);

	assert.equal(manager.closeSession(first.sessionId, 'another-admin-token'), false);
	assert.equal(manager.closeSession(first.sessionId, adminToken), true);
	assert.equal(manager.activeSessionCount, 1);
	const reconnected = await connectAdminPeer();
	assert.equal(manager.activeSessionCount, 2);
	assert.equal(manager.closeSession(second.sessionId, adminToken), true);
	assert.equal(manager.closeSession(reconnected.sessionId, adminToken), true);
	assert.equal(manager.activeSessionCount, 0);
	first.peer.close();
	second.peer.close();
	reconnected.peer.close();
});

test('real DataChannel transports bounded CSV import, cancellation, and staged export', async () => {
	manager.closeAll();
	manager = new WebRtcSessionManager({
		config: createConfig(),
		auditJournal: { query: () => ({ items: [], total: 0, limit: 20, offset: 0 }) },
		apiClientFactory: () => createApiClient(),
	});
	const { peer, channel } = await connectAdminPeer();

	const importId = randomUUID();
	const ready = waitForMessage(channel, (message) => message.id === importId && message.type === 'csv.import.ready');
	send(channel, { type: 'csv.import.start', id: importId });
	assert.equal((await ready).flowControl, 'acknowledge-each-chunk');

	const csv = `${STUDENT_CSV_COLUMNS.join(',')}\r\n${encodeCsvRow([
		'Ada Student',
		'A-1',
		'12345',
		2,
		'101',
		'2026-09-01',
		false,
		'Imported over WebRTC',
	])}`;
	const csvBytes = Buffer.from(csv);
	let sequence = 0;
	for (let offset = 0; offset < csvBytes.length; offset += 32) {
		const chunk = csvBytes.subarray(offset, Math.min(offset + 32, csvBytes.length));
		const ack = waitForMessage(channel, (message) =>
			message.id === importId && message.type === 'csv.import.chunk.ack' && message.sequence === sequence);
		send(channel, {
			type: 'csv.import.chunk',
			id: importId,
			sequence,
			data: chunk.toString('base64'),
		});
		await ack;
		sequence += 1;
	}
	const importResult = waitForMessage(channel, (message) => message.id === importId && message.type === 'csv.import.result');
	send(channel, { type: 'csv.import.end', id: importId, sequence });
	assert.equal((await importResult).result.created, 1);
	assert.equal(createdStudents.some((student) => student.isuId === '12345'), true);

	let onStalledImport;
	const stalledImport = new Promise((resolve) => { onStalledImport = resolve; });
	stalledImportStarted = onStalledImport;
	const cancelId = randomUUID();
	const cancelReady = waitForMessage(channel, (message) => message.id === cancelId && message.type === 'csv.import.ready');
	send(channel, { type: 'csv.import.start', id: cancelId });
	await cancelReady;
	const cancelCsv = Buffer.from(`${STUDENT_CSV_COLUMNS.join(',')}\r\n${encodeCsvRow([
		'Ada Student',
		'A-1',
		'88',
		2,
		'102',
		'2026-09-01',
		false,
		'',
	])}`);
	const cancelAck = waitForMessage(channel, (message) => message.id === cancelId && message.type === 'csv.import.chunk.ack');
	send(channel, {
		type: 'csv.import.chunk',
		id: cancelId,
		sequence: 0,
		data: cancelCsv.toString('base64'),
	});
	await cancelAck;
	const cancelResult = waitForMessage(channel, (message) => message.id === cancelId && message.type === 'csv.import.result');
	send(channel, { type: 'csv.import.end', id: cancelId, sequence: 1 });
	await stalledImport;
	send(channel, { type: 'csv.import.cancel', id: cancelId });
	assert.equal((await cancelResult).result.cancelled, true);

	const exportId = randomUUID();
	const exportMessages = [];
	const exportComplete = new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			channel.removeEventListener('message', onMessage);
			reject(new Error('Timed out waiting for CSV export completion'));
		}, 15_000);
		const onMessage = (event) => {
			const message = JSON.parse(event.data);
			if (message.id !== exportId) return;
			exportMessages.push(message);
			if (message.type === 'csv.export.complete') {
				clearTimeout(timer);
				channel.removeEventListener('message', onMessage);
				resolve();
			}
		};
		channel.addEventListener('message', onMessage);
	});
	send(channel, { type: 'csv.export.start', id: exportId });
	await exportComplete;
	const exportedBytes = Buffer.concat(exportMessages
		.filter((message) => message.type === 'csv.export.chunk')
		.sort((left, right) => left.sequence - right.sequence)
		.map((message) => Buffer.from(message.data, 'base64')));
	assert.match(exportedBytes.toString('utf8'), /Ada Student,A-1,12345,2,101,2026-09-01,false,/);
	assert.equal(exportMessages.find((message) => message.type === 'csv.export.ready').rowsExported, 1);
	manager.closeAll();
	peer.close();
});

test('default UDP port range sustains the configured eight concurrent sessions', async () => {
	manager.closeAll();
	manager = new WebRtcSessionManager({
		config: createConfig({ WEBRTC_MAX_SESSIONS: '8' }),
		auditJournal: { query: () => ({ items: [], total: 0, limit: 20, offset: 0 }) },
		apiClientFactory: () => createApiClient(),
	});

	const sessions = [];
	for (let index = 0; index < 8; index += 1) {
		sessions.push(await connectAdminPeer());
	}
	assert.equal(manager.activeSessionCount, 8);

	const overCapacityPeer = createClientPeer();
	overCapacityPeer.createDataChannel('lab6', { ordered: true });
	await overCapacityPeer.setLocalDescription(await overCapacityPeer.createOffer());
	await assert.rejects(manager.createSession(overCapacityPeer.localDescription, adminToken), {
		statusCode: 503,
	});
	overCapacityPeer.close();

	manager.closeAll();
	for (const session of sessions) session.peer.close();
	assert.equal(manager.activeSessionCount, 0);
});
