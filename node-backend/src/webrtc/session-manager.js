import { randomUUID, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { RTCPeerConnection } from 'werift';
import { ExportRevisionConflictError, exportStudents } from '../csv/exporter.js';
import { importStudents } from '../csv/importer.js';
import { CsvFormatError } from '../csv/csv-format.js';
import { JavaApiClient, JavaApiError } from '../csv/java-api-client.js';

const DATA_CHANNEL_LABEL = 'lab6';
const MAX_SDP_BYTES = 192 * 1_024;
const MAX_MESSAGE_BYTES = 16 * 1_024;
const CSV_CHUNK_BYTES = 6 * 1_024;
const MAX_IMPORT_ROWS = 10_000;
const MAX_CSV_BYTES = 32 * 1_024 * 1_024;
const MAX_AUDIT_PAGE_SIZE = 25;
const MAX_PENDING_NOTIFICATIONS = 100;
const MAX_QUEUED_DATA_CHANNEL_MESSAGES = 32;
const MAX_QUEUED_DATA_CHANNEL_RESPONSES = 128;
const MAX_ACTIVE_OPERATIONS = 1;
const SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isObject(value) {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasExactKeys(value, expected) {
	const keys = Object.keys(value).sort();
	const required = [...expected].sort();
	return keys.length === required.length && keys.every((key, index) => key === required[index]);
}

function validateOffer(value) {
	if (!isObject(value) || !hasExactKeys(value, ['type', 'sdp'])
		|| value.type !== 'offer'
		|| typeof value.sdp !== 'string'
		|| Buffer.byteLength(value.sdp, 'utf8') > MAX_SDP_BYTES
		|| !value.sdp.includes('m=application ')
		|| !value.sdp.includes('a=sctp-port:')
		|| !/^a=candidate:/m.test(value.sdp)) {
		throw Object.assign(new TypeError('A complete WebRTC offer with a data channel is required'), {
			statusCode: 400,
		});
	}
	return value;
}

function createPeerConnection(config) {
	return new RTCPeerConnection({
		iceServers: [],
		iceUseDefaultStunServer: false,
		icePortRange: [config.icePortMin, config.icePortMax],
		iceInterfaceAddresses: { udp4: config.iceBindHost },
		iceAdditionalHostAddresses: config.iceCandidateAddress ? [config.iceCandidateAddress] : [],
		iceUseIpv4: true,
		iceUseIpv6: false,
		iceUseTcp: false,
	});
}

function parseMessage(message) {
	if (typeof message !== 'string' || Buffer.byteLength(message, 'utf8') > MAX_MESSAGE_BYTES) {
		throw new TypeError('DataChannel message is invalid or too large');
	}

	let request;
	try {
		request = JSON.parse(message);
	} catch {
		throw new TypeError('DataChannel message must be valid JSON');
	}
	if (!isObject(request) || typeof request.type !== 'string'
		|| typeof request.id !== 'string' || !SESSION_ID_PATTERN.test(request.id)) {
		throw new TypeError('DataChannel message has an invalid shape');
	}

	const expectedKeys = {
		'audit.query': ['type', 'id', 'limit', 'offset', 'eventType', 'studentId'],
		'csv.import.start': ['type', 'id'],
		'csv.import.chunk': ['type', 'id', 'sequence', 'data'],
		'csv.import.end': ['type', 'id', 'sequence'],
		'csv.import.cancel': ['type', 'id'],
		'csv.export.start': ['type', 'id'],
		'csv.export.cancel': ['type', 'id'],
	}[request.type];
	if (!expectedKeys || Object.keys(request).some((key) => !expectedKeys.includes(key))) {
		throw new TypeError('DataChannel message type or fields are unsupported');
	}
	if (request.type === 'csv.import.chunk') {
		if (!Number.isSafeInteger(request.sequence) || request.sequence < 0
			|| typeof request.data !== 'string') {
			throw new TypeError('CSV import chunk is invalid');
		}
	} else if (request.type === 'csv.import.end') {
		if (!Number.isSafeInteger(request.sequence) || request.sequence < 0) {
			throw new TypeError('CSV import end message is invalid');
		}
	}
	if (!['audit.query', 'csv.import.chunk', 'csv.import.end'].includes(request.type)
		&& !hasExactKeys(request, expectedKeys)) {
		throw new TypeError('DataChannel message has an invalid shape');
	}
	return request;
}

function decodeBase64Chunk(value) {
	if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
		throw new TypeError('CSV chunk must use valid base64 encoding');
	}
	const bytes = Buffer.from(value, 'base64');
	if (bytes.byteLength === 0 || bytes.byteLength > CSV_CHUNK_BYTES) {
		throw new RangeError(`CSV chunks must contain between 1 and ${CSV_CHUNK_BYTES} bytes`);
	}
	return bytes;
}

function classifyOperationError(error) {
	if (error instanceof RangeError || error instanceof TypeError) return 'INVALID_REQUEST';
	if (error instanceof ExportRevisionConflictError) return 'EXPORT_CONFLICT';
	if (error instanceof CsvFormatError) return 'INVALID_CSV';
	if (error instanceof JavaApiError) {
		if (error.statusCode === 401) return 'UNAUTHENTICATED';
		if (error.statusCode === 403) return 'FORBIDDEN';
		if (error.statusCode === 409) return 'CONFLICT';
		return error.statusCode >= 500 ? 'JAVA_API_UNAVAILABLE' : 'JAVA_API_REJECTED';
	}
	if (error?.name === 'AbortError') return 'CANCELLED';
	return 'OPERATION_FAILED';
}

class WebRtcSession {
	#closed = false;
	#channel;
	#inputQueue = Promise.resolve();
	#outputQueue = Promise.resolve();
	#queuedInputMessages = 0;
	#queuedOutputMessages = 0;
	#operations = new Map();
	#pendingNotifications = [];
	#notifiedEventIds = new Set();
	#idleTimer;
	#identityTimer;
	#disconnectTimer;
	#channelSetupTimer;
	#identityCheck;

	constructor({ id, accessToken, apiClient, peer, auditJournal, config, onClosed }) {
		this.id = id;
		this.accessToken = accessToken;
		this.apiClient = apiClient;
		this.peer = peer;
		this.auditJournal = auditJournal;
		this.config = config;
		this.onClosed = onClosed;
		this.#resetIdleTimer();
		this.#channelSetupTimer = setTimeout(() => {
			if (!this.#channel) {
				console.error(`WebRTC session ${this.id} closed because its DataChannel was not established`);
				this.close();
			}
		}, config.dataChannelSetupTimeoutMs);
		this.#channelSetupTimer.unref();

		this.#identityTimer = setInterval(() => {
			if (this.#identityCheck || this.#closed) return;
			this.#identityCheck = this.apiClient.requireAdmin()
				.catch(() => {
					console.error(`WebRTC session ${this.id} closed after Java identity validation failed`);
					this.close();
				})
				.finally(() => {
					this.#identityCheck = undefined;
				});
		}, config.sessionIdentityCheckMs);
		this.#identityTimer.unref();
	}

	attachDataChannel(channel) {
		if (this.#channel || channel.label !== DATA_CHANNEL_LABEL
			|| !channel.ordered
			|| channel.maxRetransmits !== null
			|| channel.maxPacketLifeTime !== null) {
			channel.close();
			this.close();
			return;
		}

		this.#channel = channel;
		clearTimeout(this.#channelSetupTimer);
		channel.bufferedAmountLowThreshold = this.config.dataChannelLowWaterMark;
		channel.onMessage.subscribe((message) => this.#receive(message));
		channel.addEventListener('open', () => {
			void this.#flushPendingNotifications().catch((error) => this.#handleTransportError(error));
		});
		channel.addEventListener('close', () => this.close());
	}

	handleConnectionState(state) {
		if (state === 'connected') {
			clearTimeout(this.#disconnectTimer);
		} else if (state === 'disconnected') {
			clearTimeout(this.#disconnectTimer);
			this.#disconnectTimer = setTimeout(() => this.close(), this.config.peerDisconnectGraceMs);
			this.#disconnectTimer.unref();
		} else if (state === 'failed' || state === 'closed') {
			this.close();
		}
	}

	async notifyStudentEvent(event) {
		if (this.#closed || this.#notifiedEventIds.has(event.eventId)) return;
		this.#notifiedEventIds.add(event.eventId);
		if (this.#notifiedEventIds.size > 1_000) {
			this.#notifiedEventIds.delete(this.#notifiedEventIds.values().next().value);
		}

		try {
			await this.apiClient.requireAdmin();
		} catch {
			console.error(`WebRTC session ${this.id} closed after Java rejected notification authorization`);
			this.close();
			return;
		}

		const notification = {
			type: 'student.event',
			event: {
				eventId: event.eventId,
				occurredAt: event.occurredAt,
				actor: event.actor,
				eventType: event.eventType,
				studentId: event.studentId,
			},
		};
		if (this.#channel?.readyState !== 'open') {
			if (this.#pendingNotifications.length >= MAX_PENDING_NOTIFICATIONS) {
				console.error(`WebRTC session ${this.id} closed because its notification queue is full`);
				this.close();
				return;
			}
			this.#pendingNotifications.push(notification);
			return;
		}
		await this.sendJson(notification);
	}

	close() {
		if (this.#closed) return;
		this.#closed = true;
		clearTimeout(this.#idleTimer);
		clearInterval(this.#identityTimer);
		clearTimeout(this.#disconnectTimer);
		clearTimeout(this.#channelSetupTimer);
		for (const operation of this.#operations.values()) {
			operation.controller.abort();
			operation.input?.destroy();
		}
		this.#operations.clear();
		this.#channel?.close();
		this.peer.close();
		this.onClosed(this.id);
	}

	#resetIdleTimer() {
		clearTimeout(this.#idleTimer);
		this.#idleTimer = setTimeout(() => this.close(), this.config.sessionIdleTimeoutMs);
		this.#idleTimer.unref();
	}

	#receive(message) {
		if (this.#closed) return;
		this.#queuedInputMessages += 1;
		if (this.#queuedInputMessages > MAX_QUEUED_DATA_CHANNEL_MESSAGES) {
			console.error(`WebRTC session ${this.id} closed after exceeding its inbound message queue limit`);
			this.close();
			return;
		}
		this.#resetIdleTimer();
		this.#inputQueue = this.#inputQueue
			.then(() => this.#handleMessage(message))
			.catch((error) => this.#handleProtocolError(error))
			.finally(() => {
				this.#queuedInputMessages -= 1;
			});
	}

	async #handleMessage(message) {
		let request;
		try {
			request = parseMessage(message);
		} catch (error) {
			await this.sendJson({
				type: 'error',
				id: null,
				code: 'INVALID_MESSAGE',
				message: error.message,
			});
			return;
		}

		switch (request.type) {
			case 'audit.query':
				await this.#queryAudit(request);
				break;
			case 'csv.import.start':
				await this.#startImport(request);
				break;
			case 'csv.import.chunk':
				await this.#writeImportChunk(request);
				break;
			case 'csv.import.end':
				this.#finishImport(request);
				break;
			case 'csv.import.cancel':
				this.#cancelOperation(request, 'csv.import');
				break;
			case 'csv.export.start':
				await this.#startExport(request);
				break;
			case 'csv.export.cancel':
				this.#cancelOperation(request, 'csv.export');
				break;
			default:
				throw new TypeError('DataChannel message type is unsupported');
		}
	}

	async #queryAudit(request) {
		try {
			await this.apiClient.requireAdmin();
			const limit = request.limit ?? 20;
			if (limit > MAX_AUDIT_PAGE_SIZE) {
				throw new RangeError(`limit must not exceed ${MAX_AUDIT_PAGE_SIZE}`);
			}
			const result = this.auditJournal.query({
				limit,
				offset: request.offset ?? 0,
				eventType: request.eventType,
				studentId: request.studentId,
			});
			await this.sendJson({ type: 'audit.result', id: request.id, result });
		} catch (error) {
			await this.#sendOperationError(request.id, error);
		}
	}

	async #startImport(request) {
		if (this.#operations.has(request.id)) {
			await this.#sendOperationError(request.id, new TypeError('Operation ID is already active'));
			return;
		}
		if (this.#operations.size >= MAX_ACTIVE_OPERATIONS) {
			await this.#sendOperationError(request.id, new RangeError('Another CSV operation is active'));
			return;
		}
		try {
			await this.apiClient.requireAdmin();
			const operation = {
				type: 'csv.import',
				controller: new AbortController(),
				input: new PassThrough({ highWaterMark: this.config.csvInputBufferBytes }),
				expectedSequence: 0,
				ended: false,
			};
			this.#operations.set(request.id, operation);
			operation.promise = importStudents({
				input: operation.input,
				apiClient: this.apiClient,
				signal: operation.controller.signal,
				maxRows: MAX_IMPORT_ROWS,
				maxFileBytes: MAX_CSV_BYTES,
				onProgress: async (progress) => {
					if (progress.rowsSeen % 10 === 0) {
						await this.sendJson({ type: 'csv.import.progress', id: request.id, progress });
					}
				},
			}).then(async (result) => {
				await this.sendJson({ type: 'csv.import.result', id: request.id, result });
			}).catch(async (error) => {
				await this.#sendOperationError(request.id, error).catch((sendError) => {
					this.#handleTransportError(sendError);
				});
				if (error instanceof JavaApiError && [401, 403].includes(error.statusCode)) this.close();
			}).finally(() => {
				this.#operations.delete(request.id);
			});
			await this.sendJson({
				type: 'csv.import.ready',
				id: request.id,
				chunkBytes: CSV_CHUNK_BYTES,
				flowControl: 'acknowledge-each-chunk',
			});
		} catch (error) {
			await this.#sendOperationError(request.id, error);
		}
	}

	async #writeImportChunk(request) {
		const operation = this.#operations.get(request.id);
		if (!operation || operation.type !== 'csv.import' || operation.ended) {
			await this.#sendOperationError(request.id, new TypeError('CSV import operation is not active'));
			return;
		}
		if (request.sequence !== operation.expectedSequence) {
			await this.#sendOperationError(request.id, new TypeError('CSV import chunk sequence is invalid'));
			return;
		}
		try {
			const bytes = decodeBase64Chunk(request.data);
			if (!operation.input.write(bytes)) {
				await once(operation.input, 'drain', { signal: operation.controller.signal });
			}
			operation.expectedSequence += 1;
			await this.sendJson({
				type: 'csv.import.chunk.ack',
				id: request.id,
				sequence: request.sequence,
			});
		} catch (error) {
			await this.#sendOperationError(request.id, error);
		}
	}

	#finishImport(request) {
		const operation = this.#operations.get(request.id);
		if (!operation || operation.type !== 'csv.import' || operation.ended
			|| request.sequence !== operation.expectedSequence) {
			void this.#sendOperationError(request.id, new TypeError('CSV import end message is invalid'))
				.catch((error) => this.#handleTransportError(error));
			return;
		}
		operation.ended = true;
		operation.input.end();
	}

	async #startExport(request) {
		if (this.#operations.has(request.id)) {
			await this.#sendOperationError(request.id, new TypeError('Operation ID is already active'));
			return;
		}
		if (this.#operations.size >= MAX_ACTIVE_OPERATIONS) {
			await this.#sendOperationError(request.id, new RangeError('Another CSV operation is active'));
			return;
		}
		const operation = {
			type: 'csv.export',
			controller: new AbortController(),
		};
		this.#operations.set(request.id, operation);
		operation.promise = this.#exportCsv(request.id, operation)
			.catch(async (error) => {
				await this.#sendOperationError(request.id, error).catch((sendError) => {
					this.#handleTransportError(sendError);
				});
				if (error instanceof JavaApiError && [401, 403].includes(error.statusCode)) this.close();
			})
			.finally(() => this.#operations.delete(request.id));
		await this.sendJson({ type: 'csv.export.started', id: request.id });
	}

	async #exportCsv(id, operation) {
		const directory = await mkdtemp(join(tmpdir(), 'lab6-webrtc-export-'));
		const destination = join(directory, 'students.csv');
		try {
			const result = await exportStudents({
				apiClient: this.apiClient,
				destination,
				signal: operation.controller.signal,
				maxRows: MAX_IMPORT_ROWS,
				maxBytes: MAX_CSV_BYTES,
				onProgress: async (progress) => {
					if (progress.rowsExported % 10 === 0) {
						await this.sendJson({ type: 'csv.export.progress', id, progress });
					}
				},
			});
			await this.sendJson({
				type: 'csv.export.ready',
				id,
				rowsExported: result.rowsExported,
				bytesWritten: result.bytesWritten,
				revision: result.revision,
				chunkBytes: CSV_CHUNK_BYTES,
			});

			let sequence = 0;
			for await (const chunk of createReadStream(destination, { highWaterMark: CSV_CHUNK_BYTES })) {
				operation.controller.signal.throwIfAborted();
				await this.sendJson({
					type: 'csv.export.chunk',
					id,
					sequence,
					data: Buffer.from(chunk).toString('base64'),
				});
				sequence += 1;
			}
			await this.sendJson({ type: 'csv.export.complete', id, chunks: sequence });
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	}

	#cancelOperation(request, expectedType) {
		const operation = this.#operations.get(request.id);
		if (!operation || operation.type !== expectedType) {
			void this.#sendOperationError(request.id, new TypeError('Operation is not active'))
				.catch((error) => this.#handleTransportError(error));
			return;
		}
		operation.controller.abort();
		operation.input?.destroy();
	}

	async #sendOperationError(id, error) {
		await this.sendJson({
			type: 'operation.error',
			id,
			code: classifyOperationError(error),
			message: error instanceof RangeError || error instanceof TypeError
				? error.message.slice(0, 200)
				: 'The requested operation could not be completed',
		});
	}

	async #flushPendingNotifications() {
		if (this.#closed || this.#channel?.readyState !== 'open') return;
		while (this.#pendingNotifications.length > 0) {
			await this.sendJson(this.#pendingNotifications.shift());
		}
	}

	async #handleProtocolError(error) {
		console.error(`WebRTC session ${this.id} protocol handling failed: ${error.message}`);
		try {
			await this.sendJson({
				type: 'error',
				id: null,
				code: 'PROTOCOL_ERROR',
				message: 'The DataChannel request could not be processed',
			});
		} catch {
			this.close();
		}
	}

	#handleTransportError(error) {
		console.error(`WebRTC session ${this.id} transport failed: ${error.message}`);
		this.close();
	}

	sendJson(value) {
		const payload = JSON.stringify(value);
		if (Buffer.byteLength(payload, 'utf8') > MAX_MESSAGE_BYTES) {
			return Promise.reject(new RangeError('DataChannel response exceeds the allowed size'));
		}
		this.#queuedOutputMessages += 1;
		if (this.#queuedOutputMessages > MAX_QUEUED_DATA_CHANNEL_RESPONSES) {
			this.#queuedOutputMessages -= 1;
			return Promise.reject(new RangeError('DataChannel response queue is full'));
		}
		const operation = this.#outputQueue.then(async () => {
			if (this.#closed || !this.#channel || this.#channel.readyState !== 'open') {
				throw new Error('DataChannel is not open');
			}
			if (this.#channel.bufferedAmount > this.config.dataChannelHighWaterMark) {
				await this.#waitForBufferedAmountLow();
			}
			if (this.#closed || this.#channel.readyState !== 'open') {
				throw new Error('DataChannel closed while waiting for flow control');
			}
			this.#channel.send(payload);
		});
		const settledOperation = operation.finally(() => {
			this.#queuedOutputMessages -= 1;
		});
		this.#outputQueue = settledOperation.catch(() => {});
		return settledOperation;
	}

	#waitForBufferedAmountLow() {
		return new Promise((resolve, reject) => {
			const channel = this.#channel;
			let timer;
			const cleanup = () => {
				clearTimeout(timer);
				channel.removeEventListener('bufferedamountlow', check);
				channel.removeEventListener('close', closed);
			};
			const check = () => {
				if (channel.bufferedAmount <= this.config.dataChannelLowWaterMark) {
					cleanup();
					resolve();
				}
			};
			const closed = () => {
				cleanup();
				reject(new Error('DataChannel closed while waiting for flow control'));
			};
			channel.addEventListener('bufferedamountlow', check);
			channel.addEventListener('close', closed);
			timer = setTimeout(() => {
				cleanup();
				reject(new Error('DataChannel flow-control wait timed out'));
			}, this.config.dataChannelBackpressureTimeoutMs);
			check();
		});
	}
}

export class WebRtcSessionManager {
	#sessions = new Map();
	#pendingSessions = 0;

	constructor({ config, auditJournal, apiClientFactory } = {}) {
		this.config = config;
		this.auditJournal = auditJournal;
		this.apiClientFactory = apiClientFactory ?? ((accessToken) => new JavaApiClient({
			baseUrl: config.javaApiUrl,
			accessToken,
			timeoutMs: config.javaApiTimeoutMs,
		}));
	}

	async createSession(offerValue, accessToken) {
		const offer = validateOffer(offerValue);
		if (this.#sessions.size + this.#pendingSessions >= this.config.webRtcMaxSessions) {
			throw Object.assign(new Error('WebRTC session capacity has been reached'), { statusCode: 503 });
		}
		this.#pendingSessions += 1;
		let peer;
		let session;
		try {
			const apiClient = this.apiClientFactory(accessToken);
			await apiClient.requireAdmin();
			peer = createPeerConnection(this.config);
			const id = randomUUID();
			session = new WebRtcSession({
				id,
				accessToken,
				apiClient,
				peer,
				auditJournal: this.auditJournal,
				config: this.config,
				onClosed: (closedId) => this.#sessions.delete(closedId),
			});
			this.#sessions.set(id, session);
			peer.onDataChannel.subscribe((channel) => session.attachDataChannel(channel));
			peer.connectionStateChange.subscribe((state) => {
				if (state === 'connected') {
					clearTimeout(session.disconnectTimer);
				} else if (state === 'disconnected') {
					session.disconnectTimer = setTimeout(() => session.close(), this.config.peerDisconnectGraceMs);
					session.disconnectTimer.unref();
				} else if (state === 'failed' || state === 'closed') {
					session.close();
				}
			});

			await peer.setRemoteDescription(offer);
			await peer.setLocalDescription(await peer.createAnswer());
			const answer = peer.localDescription;
			if (!answer?.sdp || !answer.sdp.includes('a=end-of-candidates')) {
				throw new Error('Werift did not produce a complete ICE answer');
			}
			return { sessionId: id, type: 'answer', sdp: answer.sdp };
		} catch (error) {
			session?.close();
			if (!session) peer?.close();
			throw error;
		} finally {
			this.#pendingSessions -= 1;
		}
	}

	closeSession(sessionId, accessToken) {
		const session = this.#sessions.get(sessionId);
		if (!session || !this.#sameToken(session.accessToken, accessToken)) return false;
		session.close();
		return true;
	}

	async publishStudentEvent(event) {
		const sessions = [...this.#sessions.values()];
		await Promise.all(sessions.map(async (session) => {
			try {
				await session.notifyStudentEvent(event);
			} catch (error) {
				console.error(`WebRTC notification delivery failed for session ${session.id}: ${error.message}`);
				session.close();
			}
		}));
	}

	closeAll() {
		for (const session of this.#sessions.values()) session.close();
	}

	get activeSessionCount() {
		return this.#sessions.size;
	}

	#sameToken(expectedToken, providedToken) {
		const expected = Buffer.from(expectedToken, 'utf8');
		const provided = Buffer.from(providedToken, 'utf8');
		return expected.byteLength === provided.byteLength && timingSafeEqual(expected, provided);
	}
}

export { DATA_CHANNEL_LABEL, MAX_MESSAGE_BYTES, CSV_CHUNK_BYTES };
