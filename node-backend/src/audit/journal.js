import { mkdir, open, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { TextDecoder } from 'node:util';
import { validateAuditEvent } from './event.js';
import { queryAuditEvents } from './query.js';

const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

export class AuditJournal {
	#fileHandle;
	#events = [];
	#eventIds = new Set();
	#appendQueue = Promise.resolve();
	#failure;
	#closed = false;

	static async open(filePath) {
		await mkdir(dirname(filePath), { recursive: true });
		let contents;
		try {
			contents = await readFile(filePath);
		} catch (error) {
			if (error.code !== 'ENOENT') throw error;
			contents = Buffer.alloc(0);
		}

		let text;
		try {
			text = utf8Decoder.decode(contents);
		} catch {
			throw new Error('Audit journal contains invalid UTF-8 data; refusing to discard records');
		}

		const journal = new AuditJournal();
		const lines = text.split('\n');
		if (lines.at(-1) === '') lines.pop();
		for (let index = 0; index < lines.length; index += 1) {
			const line = lines[index].endsWith('\r') ? lines[index].slice(0, -1) : lines[index];
			let event;
			try {
				event = validateAuditEvent(JSON.parse(line));
			} catch {
				throw new Error(`Audit journal record ${index + 1} is malformed; refusing to discard records`);
			}
			if (journal.#eventIds.has(event.eventId)) {
				throw new Error(`Audit journal contains duplicate event ID at record ${index + 1}`);
			}
			journal.#eventIds.add(event.eventId);
			journal.#events.push(event);
		}

		journal.#fileHandle = await open(filePath, 'a+');
		if (contents.byteLength > 0 && !text.endsWith('\n')) {
			await journal.#fileHandle.writeFile('\n', 'utf8');
			await journal.#fileHandle.sync();
		}
		return journal;
	}

	async append(value) {
		const event = validateAuditEvent(value);
		const operation = this.#appendQueue.then(async () => {
			if (this.#closed) throw new Error('Audit journal is closed');
			if (this.#failure) throw this.#failure;
			if (this.#eventIds.has(event.eventId)) {
				return { eventId: event.eventId, duplicate: true };
			}

			try {
				await this.#fileHandle.writeFile(`${JSON.stringify(event)}\n`, 'utf8');
				await this.#fileHandle.sync();
			} catch (error) {
				this.#failure = new Error('Audit journal write failed; restart is required before accepting events');
				throw this.#failure;
			}

			this.#eventIds.add(event.eventId);
			this.#events.push(event);
			return { eventId: event.eventId, duplicate: false };
		});
		this.#appendQueue = operation.catch(() => {});
		return operation;
	}

	query(options) {
		if (this.#closed) throw new Error('Audit journal is closed');
		if (this.#failure) throw this.#failure;
		return queryAuditEvents(this.#events, options);
	}

	async close() {
		if (this.#closed) return;
		await this.#appendQueue;
		this.#closed = true;
		await this.#fileHandle.close();
	}
}

export { queryAuditEvents };
