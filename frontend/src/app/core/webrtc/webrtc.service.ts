import { isPlatformBrowser } from '@angular/common';
import { DestroyRef, Injectable, PLATFORM_ID, effect, inject, signal } from '@angular/core';
import { Subject, firstValueFrom } from 'rxjs';
import { AuthService } from '../auth/auth.service';
import { isAccessTokenExpired } from '../auth/session';
import { DataCache } from '../cache/data-cache';
import { StorageManager } from '../storage/storage-manager';
import { AlertService } from '../../shared/ui/alert/alert.service';

export type WeRtcState = 'disconnected' | 'connecting' | 'connected' | 'reconnecting';

export interface AuditEvent {
	eventId: string;
	occurredAt: string;
	actor: string;
	eventType: 'STUDENT_CREATED' | 'STUDENT_UPDATED' | 'STUDENT_DELETED';
	studentId: string;
	details: Record<string, unknown>;
}

export interface AuditQueryResult {
	items: AuditEvent[];
	total: number;
	limit: number;
	offset: number;
}

export interface CsvImportResult {
	created: number;
	failed: number;
	errors: { rowNumber: number; code?: string; message: string; statusCode?: number }[];
	errorsTruncated: boolean;
	cancelled: boolean;
	fatalError: { rowNumber: number; message: string } | null;
}

interface PendingRequest {
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
	timeout: ReturnType<typeof setTimeout>;
}

interface DataChannelMessage {
	type?: string;
	id?: string;
	event?: AuditEvent;
	code?: string;
	message?: string;
	sequence?: number;
	chunks?: number;
	[key: string]: unknown;
}

@Injectable({ providedIn: 'root' })
export class WebRtcService {
	private readonly platformId = inject(PLATFORM_ID);
	private readonly browser = isPlatformBrowser(this.platformId);
	private readonly auth = inject(AuthService);
	private readonly storage = inject(StorageManager);
	private readonly cache = inject(DataCache);
	private readonly alert = inject(AlertService);
	private readonly destroyRef = inject(DestroyRef);

	readonly state = signal<WeRtcState>('disconnected');
	readonly studentEvents = new Subject<AuditEvent>();

	private peer: RTCPeerConnection | null = null;
	private channel: RTCDataChannel | null = null;
	private sessionId: string | null = null;
	private accessToken: string | null = null;
	private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
	private reconnectAttempt = 0;
	private reconnectWanted = true;
	private opening = false;
	private connectGeneration = 0;
	private connectionAbort: AbortController | null = null;
	private peerConnectionListener: (() => void) | null = null;
	private channelMessageListener: ((event: MessageEvent<string>) => void) | null = null;
	private activeCsvOperation: 'import' | 'export' | null = null;
	private activeOperationId: string | null = null;
	private pending = new Map<string, PendingRequest>();
	private readonly seenEvents = new Set<string>();
	private readonly seenEventQueue: string[] = [];

	constructor() {
		if (!this.browser) return;

		effect(() => {
			const role = this.auth.role();
			const token = this.storage.getAccessToken();
			if (role !== 'ADMIN' || !token) {
				this.reconnectWanted = false;
				this.closeSession();
				return;
			}
			this.reconnectWanted = true;
			if (this.accessToken !== token) {
				this.accessToken = token;
				void this.connect();
			}
		});

		this.destroyRef.onDestroy(() => this.closeSession(false));
	}

	isConnected(): boolean {
		return this.state() === 'connected';
	}

	async queryAudit(options: {
		limit?: number;
		offset?: number;
		eventType?: AuditEvent['eventType'];
		studentId?: string;
	} = {}): Promise<AuditQueryResult> {
		const result = await this.send({
			type: 'audit.query',
			id: this.uuid(),
			limit: Math.min(Math.max(options.limit ?? 20, 1), 25),
			offset: Math.max(options.offset ?? 0, 0),
			eventType: options.eventType,
			studentId: options.studentId,
		});
		return result as AuditQueryResult;
	}

	async importCsv(file: File, onProgress?: (progress: { bytesRead: number; bytesTotal: number; rowsSeen: number }) => void): Promise<CsvImportResult> {
		if (!this.channel || this.channel.readyState !== 'open') throw new Error('Нет подключения WebRTC');
		if (this.activeCsvOperation) throw new Error('Уже выполняется CSV операция');
		if (file.size > 32 * 1024 * 1024) throw new Error('Файл CSV больше 32 MiB');
		this.activeCsvOperation = 'import';
		try {
			const startId = this.uuid();
			this.activeOperationId = startId;
			const readyPromise = this.waitForResponse<{ chunkBytes: number }>(
				startId,
				(message) => message.type === 'csv.import.ready',
			);
			this.channel.send(JSON.stringify({ type: 'csv.import.start', id: startId }));
			const ready = await readyPromise;

			let sequence = 0;
			let bytesRead = 0;
			for (let offset = 0; offset < file.size; offset += ready.chunkBytes) {
				const chunk = await file.slice(offset, Math.min(offset + ready.chunkBytes, file.size)).arrayBuffer();
				const data = this.bytesToBase64(new Uint8Array(chunk));
				const ackPromise = this.waitForResponse(
					startId,
					(message) => message.type === 'csv.import.chunk.ack' && message.sequence === sequence,
				);
				this.channel.send(JSON.stringify({
					type: 'csv.import.chunk',
					id: startId,
					sequence,
					data,
				}));
				await ackPromise;
				sequence += 1;
				bytesRead = Math.min(offset + ready.chunkBytes, file.size);
				onProgress?.({ bytesRead, bytesTotal: file.size, rowsSeen: sequence });
			}

			const resultPromise = this.waitForResponse<{ result: CsvImportResult }>(
				startId,
				(message) => message.type === 'csv.import.result',
			);
			this.channel.send(JSON.stringify({ type: 'csv.import.end', id: startId, sequence }));
			const result = (await resultPromise).result;
			this.cache.invalidate('students:');
			return result;
		} finally {
			this.activeCsvOperation = null;
			this.activeOperationId = null;
		}
	}

	cancelImport(): void {
		if (this.activeOperationId && this.channel?.readyState === 'open') {
			this.channel.send(JSON.stringify({ type: 'csv.import.cancel', id: this.activeOperationId }));
		}
	}

	async exportCsv(onProgress?: (progress: { rowsExported: number }) => void): Promise<{ bytes: Uint8Array<ArrayBuffer>; fileName: string }> {
		if (!this.channel || this.channel.readyState !== 'open') throw new Error('Нет подключения WebRTC');
		if (this.activeCsvOperation) throw new Error('Уже выполняется CSV операция');
		this.activeCsvOperation = 'export';
		const id = this.uuid();
		this.activeOperationId = id;
		try {
			const started = this.waitForResponse(id, (message) => message.type === 'csv.export.started');
			this.channel.send(JSON.stringify({ type: 'csv.export.start', id }));
			await started;

			const ready = await this.waitForResponse<DataChannelMessage & { bytesWritten: number }>(
				id,
				(message) => message.type === 'csv.export.ready',
			);
			const chunks = new Map<number, Uint8Array>();
			let bytesReceived = 0;
			let receivedChunks: number | null = null;
			const waitForChunks = new Promise<void>((resolve, reject) => {
				let settled = false;
				const cleanup = () => {
					clearTimeout(timeout);
					this.channel?.removeEventListener('message', listener);
				};
				const timeout = setTimeout(() => {
					if (settled) return;
					settled = true;
					cleanup();
					reject(new Error('Превышено время ожидания CSV export'));
				}, 30_000);
				const listener = (event: MessageEvent<string>) => {
					const message = JSON.parse(event.data) as DataChannelMessage & {
						progress?: { rowsExported: number };
						data?: string;
					};
					if (message.id !== id) return;
					if (message.type === 'csv.export.progress' && message.progress) {
						onProgress?.(message.progress);
					}
					if (message.type === 'operation.error') {
						if (settled) return;
						settled = true;
						cleanup();
						reject(new Error(message.message || message.code));
						return;
					}
					if (message.type === 'csv.export.chunk') {
						const sequence = message.sequence;
						if (typeof sequence !== 'number' || !Number.isSafeInteger(sequence) || sequence < 0) {
							if (settled) return;
							settled = true;
							cleanup();
							reject(new Error('Некорректная последовательность CSV chunks'));
							return;
						}
						if (chunks.has(sequence)) {
							if (settled) return;
							settled = true;
							cleanup();
							reject(new Error('Повторяющийся CSV chunk'));
							return;
						}
						if (typeof message.data !== 'string') {
							if (settled) return;
							settled = true;
							cleanup();
							reject(new Error('Некорректные данные CSV chunk'));
							return;
						}
						const bytes = this.base64ToBytes(message.data);
						chunks.set(sequence, bytes);
						bytesReceived += bytes.byteLength;
						if (bytesReceived > 32 * 1024 * 1024) {
							if (settled) return;
							settled = true;
							cleanup();
							reject(new Error('Экспорт CSV превышает 32 MiB'));
						}
					}
					if (message.type === 'csv.export.complete'
						&& typeof message.chunks === 'number'
						&& Number.isSafeInteger(message.chunks)
						&& message.chunks >= 0) {
						settled = true;
						receivedChunks = message.chunks;
						cleanup();
						resolve();
					}
				};
				this.channel?.addEventListener('message', listener);
			});

			await waitForChunks;
			if (bytesReceived !== (ready.bytesWritten as number)) throw new Error('Размер CSV export не совпадает с метаданными');
			if (receivedChunks === null || chunks.size !== receivedChunks) throw new Error('CSV export получен неполностью');

			const ordered: Uint8Array[] = [];
			for (let sequence = 0; sequence < chunks.size; sequence += 1) {
				const chunk = chunks.get(sequence);
				if (!chunk) throw new Error(`Не получен CSV chunk ${sequence}`);
				ordered.push(chunk);
			}
			const total = new Uint8Array(bytesReceived) as Uint8Array<ArrayBuffer>;
			let offset = 0;
			for (const chunk of ordered) {
				total.set(chunk, offset);
				offset += chunk.byteLength;
			}
			return { bytes: total, fileName: `students-${new Date().toISOString().slice(0, 10)}.csv` };
		} finally {
			this.activeCsvOperation = null;
			this.activeOperationId = null;
		}
	}

	cancelExport(): void {
		if (this.activeOperationId && this.channel?.readyState === 'open') {
			this.channel.send(JSON.stringify({ type: 'csv.export.cancel', id: this.activeOperationId }));
		}
	}

	private async connect(): Promise<void> {
		if (!this.browser || this.opening || this.auth.role() !== 'ADMIN') return;
		const token = this.storage.getAccessToken();
		if (!token || isAccessTokenExpired(token)) {
			await firstValueFrom(this.auth.ensureFreshSession(token ?? '')).catch(() => undefined);
			return this.connect();
		}
		this.opening = true;
		const generation = ++this.connectGeneration;
		this.connectionAbort = new AbortController();
		this.clearReconnectTimer();
		this.state.set(this.reconnectAttempt > 0 ? 'reconnecting' : 'connecting');
		let peer: RTCPeerConnection | null = null;
		try {
			peer = new RTCPeerConnection({ iceServers: [] });
			const channel = peer.createDataChannel('lab6', { ordered: true });
			this.peer = peer;
			this.channel = channel;
			this.peerConnectionListener = () => {
				if (peer?.connectionState === 'disconnected' || peer?.connectionState === 'failed'
					|| peer?.connectionState === 'closed') {
					if (this.reconnectWanted && this.auth.role() === 'ADMIN') this.scheduleReconnect();
					this.state.set(this.reconnectWanted ? 'reconnecting' : 'disconnected');
				}
			};
			peer.addEventListener('connectionstatechange', this.peerConnectionListener);
			this.channelMessageListener = (event) => this.receive(event);
			channel.addEventListener('message', this.channelMessageListener);

			await peer.setLocalDescription(await peer.createOffer());
			await this.waitForIceGathering(peer);
			if (generation !== this.connectGeneration) throw new Error('Сигналинг отменён');
			const response = await fetch('/api/webrtc/sessions', {
				method: 'POST',
				headers: {
					Authorization: `Bearer ${token}`,
					'Content-Type': 'application/json',
				},
				body: JSON.stringify(peer.localDescription),
				signal: AbortSignal.any([this.connectionAbort!.signal, AbortSignal.timeout(15_000)]),
			});
			if (generation !== this.connectGeneration) {
				peer.close();
				throw new Error('Сигналинг отменён');
			}
			if (!response.ok) throw new Error(`Сигналинг WebRTC завершился с HTTP ${response.status}`);
			const answer = await response.json() as { sessionId: string; type: RTCSdpType; sdp: string };
			if (generation !== this.connectGeneration) {
				peer.close();
				throw new Error('Сигналинг отменён');
			}
			this.sessionId = answer.sessionId;
			await peer.setRemoteDescription(answer);
			await this.waitForChannelOpen(channel);
			if (generation !== this.connectGeneration) {
				peer.close();
				throw new Error('Сигналинг отменён');
			}
			this.reconnectAttempt = 0;
			this.state.set('connected');
			this.cache.invalidate('students:');
		} catch {
			peer?.close();
			this.peer = null;
			this.channel = null;
			this.state.set(this.reconnectWanted ? 'reconnecting' : 'disconnected');
			if (this.reconnectWanted && generation === this.connectGeneration) this.scheduleReconnect();
		} finally {
			if (generation === this.connectGeneration) this.connectionAbort = null;
			this.opening = false;
		}
	}

	private receive(event: MessageEvent<string>): void {
		let message: DataChannelMessage;
		try {
			message = JSON.parse(event.data);
		} catch {
			return;
		}
		if (message.type === 'student.event') {
			const eventValue = message.event as AuditEvent;
			if (!eventValue?.eventId || this.seenEvents.has(eventValue.eventId)) return;
			this.seenEvents.add(eventValue.eventId);
			this.seenEventQueue.push(eventValue.eventId);
			if (this.seenEventQueue.length > 500) this.seenEvents.delete(this.seenEventQueue.shift()!);
			this.studentEvents.next(eventValue);
			this.cache.invalidate('students:');
			const label = eventValue.eventType === 'STUDENT_CREATED'
				? 'создан'
				: eventValue.eventType === 'STUDENT_UPDATED'
					? 'обновлен'
					: 'удален';
			this.alert.info(`Студент ${eventValue.studentId} ${label}.`);
		}
		for (const [id, pending] of this.pending) {
			if (message.id === id) {
				clearTimeout(pending.timeout);
				this.pending.delete(id);
				if (message.type === 'operation.error') {
					pending.reject(new Error(`${message.code}: ${message.message}`));
				} else {
					pending.resolve(message);
				}
			}
		}
	}

	private send(message: DataChannelMessage): Promise<unknown> {
		if (!this.channel || this.channel.readyState !== 'open') {
			return Promise.reject(new Error('Нет подключения WebRTC'));
		}
		const messageId = message.id;
		if (!messageId) return Promise.reject(new Error('Некорректный идентификатор запроса'));
		return new Promise((resolve, reject) => {
			const timeout = setTimeout(() => {
				this.pending.delete(messageId);
				reject(new Error('Превышено время ожидания ответа WebRTC'));
			}, 15_000);
			this.pending.set(messageId, {
				resolve: (response: unknown) => {
					const result = response as DataChannelMessage;
					resolve(result.type === 'audit.result' ? result['result'] : result);
				},
				reject,
				timeout,
			});
			this.channel!.send(JSON.stringify(message));
		});
	}

	private waitForResponse<T>(id: string, predicate: (message: DataChannelMessage) => boolean): Promise<T> {
		return new Promise((resolve, reject) => {
			const timeout = setTimeout(() => {
				this.channel?.removeEventListener('message', listener);
				reject(new Error('Превышено время ожидания ответа WebRTC'));
			}, 30_000);
			const listener = (event: MessageEvent<string>) => {
				let message: DataChannelMessage;
				try {
					message = JSON.parse(event.data);
				} catch {
					return;
				}
				if (message.id !== id) return;
				if (message.type === 'operation.error') {
					clearTimeout(timeout);
					this.channel?.removeEventListener('message', listener);
					reject(new Error(`${message.code}: ${message.message}`));
					return;
				}
				if (!predicate(message)) return;
				clearTimeout(timeout);
				this.channel?.removeEventListener('message', listener);
				resolve(message as T);
			};
			this.channel?.addEventListener('message', listener);
		});
	}

	private waitForIceGathering(peer: RTCPeerConnection): Promise<void> {
		if (peer.iceGatheringState === 'complete') return Promise.resolve();
		return new Promise((resolve, reject) => {
			let settled = false;
			const timeout = setTimeout(() => {
				if (settled) return;
				settled = true;
				cleanup();
				reject(new Error('Превышено время сбора ICE-кандидатов'));
			}, 15_000);
			const cleanup = () => {
				clearTimeout(timeout);
				peer.removeEventListener('icegatheringstatechange', listener);
				peer.removeEventListener('connectionstatechange', connectionListener);
			};
			const listener = () => {
				if (settled || peer.iceGatheringState !== 'complete') return;
				settled = true;
				cleanup();
				resolve();
			};
			const connectionListener = () => {
				if (settled || !['failed', 'closed'].includes(peer.connectionState)) return;
				settled = true;
				cleanup();
				reject(new Error('WebRTC-соединение закрыто'));
			};
			peer.addEventListener('icegatheringstatechange', listener);
			peer.addEventListener('connectionstatechange', connectionListener);
		});
	}

	private waitForChannelOpen(channel: RTCDataChannel): Promise<void> {
		if (channel.readyState === 'open') return Promise.resolve();
		return new Promise((resolve, reject) => {
			let settled = false;
			const timeout = setTimeout(() => {
				if (settled) return;
				settled = true;
				cleanup();
				reject(new Error('Превышено время открытия DataChannel'));
			}, 15_000);
			const cleanup = () => {
				clearTimeout(timeout);
				channel.removeEventListener('open', open);
				channel.removeEventListener('close', closed);
			};
			const open = () => {
				if (settled) return;
				settled = true;
				cleanup();
				resolve();
			};
			const closed = () => {
				if (settled) return;
				settled = true;
				cleanup();
				reject(new Error('WebRTC DataChannel закрыт'));
			};
			channel.addEventListener('open', open);
			channel.addEventListener('close', closed);
		});
	}

	private scheduleReconnect(): void {
		this.clearReconnectTimer();
		const delay = Math.min(30_000, 1_000 * 2 ** this.reconnectAttempt);
		this.reconnectAttempt += 1;
		this.reconnectTimer = setTimeout(() => {
			if (this.reconnectWanted) void this.connect();
		}, delay);
	}

	private clearReconnectTimer(): void {
		if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
		this.reconnectTimer = null;
	}

	closeSession(refreshFreeCleanup = true): void {
		this.clearReconnectTimer();
		this.connectGeneration += 1;
		this.connectionAbort?.abort();
		this.connectionAbort = null;
		this.pending.forEach((pending) => {
			clearTimeout(pending.timeout);
			pending.reject(new Error('WebRTC-сессия закрыта'));
		});
		this.pending.clear();
		if (this.peer && this.peerConnectionListener) {
			this.peer.removeEventListener('connectionstatechange', this.peerConnectionListener);
		}
		if (this.channel && this.channelMessageListener) {
			this.channel.removeEventListener('message', this.channelMessageListener);
		}
		this.peerConnectionListener = null;
		this.channelMessageListener = null;
		if (refreshFreeCleanup && this.sessionId) {
			const token = this.accessToken ?? this.storage.getAccessToken();
			if (token) {
				void fetch(`/api/webrtc/sessions/${this.sessionId}`, {
					method: 'DELETE',
					headers: { Authorization: `Bearer ${token}` },
					keepalive: true,
				}).catch(() => undefined);
			}
		}
		this.sessionId = null;
		this.accessToken = null;
		this.channel?.close();
		this.peer?.close();
		this.channel = null;
		this.peer = null;
		this.state.set('disconnected');
	}

	private bytesToBase64(bytes: Uint8Array): string {
		let binary = '';
		const blockSize = 8192;
		for (let offset = 0; offset < bytes.length; offset += blockSize) {
			binary += String.fromCharCode(...bytes.subarray(offset, offset + blockSize));
		}
		return btoa(binary);
	}

	private base64ToBytes(value: string): Uint8Array {
		const binary = atob(value);
		const bytes = new Uint8Array(binary.length);
		for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
		return bytes;
	}

	private uuid(): string {
		return globalThis.crypto?.randomUUID?.()
			?? '00000000-0000-4000-8000-' + Math.random().toString(16).slice(2, 14).padEnd(12, '0');
	}
}
