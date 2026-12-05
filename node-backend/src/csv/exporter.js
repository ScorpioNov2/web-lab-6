import { createWriteStream } from 'node:fs';
import { mkdtemp, rename, rm } from 'node:fs/promises';
import { dirname, resolve, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { encodeCsvRow, STUDENT_CSV_COLUMNS } from './csv-format.js';

const PAGE_SIZE = 100;
const MAX_EXPORT_ROWS = 100_000;
const MAX_EXPORT_BYTES = 64 * 1_024 * 1_024;

export class ExportRevisionConflictError extends Error {
	constructor(before, after) {
		super('Student data changed during export; no CSV file was written');
		this.name = 'ExportRevisionConflictError';
		this.statusCode = 409;
		this.before = before;
		this.after = after;
	}
}

export async function exportStudents({
	apiClient,
	destination,
	signal,
	onProgress,
	pageSize = PAGE_SIZE,
	maxRows = MAX_EXPORT_ROWS,
	maxBytes = MAX_EXPORT_BYTES,
}) {
	if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > PAGE_SIZE) {
		throw new TypeError(`pageSize must be between 1 and ${PAGE_SIZE}`);
	}
	if (!Number.isSafeInteger(maxRows) || maxRows < 0 || maxRows > MAX_EXPORT_ROWS) {
		throw new TypeError(`maxRows must be an integer between 0 and ${MAX_EXPORT_ROWS}`);
	}
	if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_EXPORT_BYTES) {
		throw new TypeError(`maxBytes must be an integer between 1 and ${MAX_EXPORT_BYTES}`);
	}

	await apiClient.requireAdmin({ signal });
	const before = await readRevision(apiClient, signal);
	const target = resolve(destination);
	const stageDirectory = await mkdtemp(join(dirname(target), '.lab6-csv-stage-'));
	const stageFile = join(stageDirectory, 'export.csv');
	let rowCount = 0;
	let outputBytes = 0;
	let expectedTotalPages;

	async function* rows() {
		const header = Buffer.from(encodeCsvRow(STUDENT_CSV_COLUMNS));
		outputBytes += header.byteLength;
		if (outputBytes > maxBytes) throw new RangeError(`CSV export exceeds ${maxBytes} bytes`);
		yield header;

		for (let pageNumber = 0; ; pageNumber += 1) {
			signal?.throwIfAborted();
			const page = await apiClient.searchStudents({
				page: pageNumber,
				size: pageSize,
				signal,
			});
			if (!Array.isArray(page.content)
				|| !Number.isSafeInteger(page.totalPages)
				|| page.totalPages < 0
				|| page.page !== pageNumber
				|| page.content.length > pageSize
				|| (page.totalPages === 0 && page.content.length > 0)
				|| (expectedTotalPages !== undefined && page.totalPages !== expectedTotalPages)) {
				throw new TypeError('Java API returned an invalid student page');
			}
			expectedTotalPages = page.totalPages;

			for (const student of page.content) {
				signal?.throwIfAborted();
				rowCount += 1;
				if (rowCount > maxRows) throw new RangeError(`Student export exceeds ${maxRows} rows`);
				const record = encodeCsvRow([
					student.fullName,
					student.groupName,
					student.isuId,
					student.dormitoryNumber,
					student.roomNumber,
					student.settlementTerm,
					student.foreigner,
					student.notes,
				]);
				const encoded = Buffer.from(record);
				outputBytes += encoded.byteLength;
				if (outputBytes > maxBytes) throw new RangeError(`CSV export exceeds ${maxBytes} bytes`);
				yield encoded;
				if (onProgress) await onProgress({ rowsExported: rowCount });
			}

			if (pageNumber + 1 >= page.totalPages) break;
			if (page.content.length === 0) {
				throw new TypeError('Java API returned an empty page before the final page');
			}
		}
	}

	try {
		await pipeline(Readable.from(rows()), createWriteStream(stageFile, { flags: 'wx' }), { signal });
		const after = await readRevision(apiClient, signal);
		if (before !== after) throw new ExportRevisionConflictError(before, after);
		await rename(stageFile, target);
		return { rowsExported: rowCount, bytesWritten: outputBytes, revision: after };
	} finally {
		await rm(stageDirectory, { recursive: true, force: true });
	}
}

async function readRevision(apiClient, signal) {
	const response = await apiClient.getAuditRevision({ signal });
	if (!Number.isSafeInteger(response.revision) || response.revision < 0) {
		throw new TypeError('Java API returned an invalid audit revision');
	}
	return response.revision;
}
