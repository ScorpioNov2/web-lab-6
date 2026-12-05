import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { after, test } from 'node:test';
import { exportStudents, ExportRevisionConflictError } from '../src/csv/exporter.js';
import { importStudents } from '../src/csv/importer.js';
import { JavaApiClient, JavaApiError } from '../src/csv/java-api-client.js';
import { parseCsvRows, STUDENT_CSV_COLUMNS } from '../src/csv/csv-format.js';

const directories = [];

after(async () => {
	await Promise.all(directories.map((directory) => rm(directory, { recursive: true, force: true })));
});

function csvRow(overrides = {}) {
	const values = {
		fullName: 'Ada Student',
		groupName: 'A-1',
		isuId: '9223372036854775807',
		dormitoryNumber: '2',
		roomNumber: '101',
		settlementTerm: '2026-09-01',
		foreigner: 'false',
		notes: 'A note, with "quotes"',
		...overrides,
	};
	return STUDENT_CSV_COLUMNS.map((column) => escapeField(values[column])).join(',');
}

function escapeField(value) {
	const text = String(value ?? '');
	return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

async function temporaryDirectory() {
	const directory = await mkdtemp(join(tmpdir(), 'lab6-csv-test-'));
	directories.push(directory);
	return directory;
}

test('CSV parser handles chunk boundaries, quoted commas, quotes, and embedded newlines', async () => {
	const source = Readable.from([
		'\uFEFFfullName,groupName,isuId,dormitoryNumber,roomNumber,settlementTerm,foreigner,notes\r',
		'\n"Ada, Student",A-1,12,2,101,2026-09-01,false,"line one\r\n',
		'line ""two"""',
	]);
	const rows = [];
	for await (const row of parseCsvRows(source)) rows.push(row);

	assert.equal(rows.length, 2);
	assert.equal(rows[1][0], 'Ada, Student');
	assert.equal(rows[1][7], 'line one\r\nline "two"');
});

test('CSV parser rejects malformed quoting and bounded input overflow', async () => {
	await assert.rejects(
		async () => {
			for await (const _row of parseCsvRows(Readable.from(['name,group\n"broken,value']))) {
				void _row;
			}
		},
		{ name: 'CsvFormatError', message: 'CSV input ends inside a quoted field' },
	);
	await assert.rejects(
		async () => {
			for await (const _row of parseCsvRows(Readable.from(['12345']), { maxBytes: 4 })) {
				void _row;
			}
		},
		{ name: 'CsvFormatError', message: 'CSV input exceeds 4 bytes' },
	);
	await assert.rejects(
		async () => {
			for await (const _row of parseCsvRows(Readable.from(['abc']), { maxRecordBytes: 2 })) {
				void _row;
			}
		},
		{ name: 'CsvFormatError', message: 'CSV record exceeds 2 bytes' },
	);
});

test('CSV import requires an administrator and reports conflicts and invalid rows', async () => {
	const requests = [];
	const apiClient = {
		async requireAdmin() {},
		async createStudent(student) {
			requests.push(student);
			if (student.isuId === '12') {
				throw new JavaApiError('Student already exists', { statusCode: 409 });
			}
		},
	};
	const input = Readable.from([
		`${STUDENT_CSV_COLUMNS.join(',')}\r\n`,
		`${csvRow({ isuId: '11' })}\r\n`,
		`${csvRow({ isuId: '12' })}\r\n`,
		`${csvRow({ isuId: 'not-an-id' })}\r\n`,
	]);
	const progress = [];
	const result = await importStudents({
		input,
		apiClient,
		onProgress: (entry) => progress.push(entry),
	});

	assert.equal(requests.length, 2);
	assert.equal(requests[0].isuId, '11');
	assert.equal(requests[0].notes, 'A note, with "quotes"');
	assert.equal(result.created, 1);
	assert.equal(result.failed, 2);
	assert.equal(result.errors[0].code, 'STUDENT_CONFLICT');
	assert.equal(result.errors[1].code, 'INVALID_ROW');
	assert.equal(progress.length, 3);

	await assert.rejects(importStudents({
		input: Readable.from([]),
		apiClient: { async requireAdmin() { throw new JavaApiError('Administrator access is required', { statusCode: 403 }); } },
	}), (error) => error.statusCode === 403);
});

test('CSV import preserves completed results when cancelled between rows', async () => {
	const controller = new AbortController();
	let created = 0;
	const input = Readable.from([
		`${STUDENT_CSV_COLUMNS.join(',')}\n`,
		`${csvRow({ isuId: '11' })}\n`,
		`${csvRow({ isuId: '12' })}\n`,
	]);
	const result = await importStudents({
		input,
		apiClient: {
			async requireAdmin() {},
			async createStudent() { created += 1; },
		},
		signal: controller.signal,
		onProgress() { controller.abort(); },
	});

	assert.equal(created, 1);
	assert.equal(result.cancelled, true);
	assert.equal(result.created, 1);
});

test('CSV import cancellation interrupts a stalled input stream', async () => {
	const controller = new AbortController();
	const input = new Readable({ read() {} });
	const timer = setTimeout(() => controller.abort(), 10);
	const result = await importStudents({
		input,
		apiClient: { async requireAdmin() {} },
		signal: controller.signal,
	});

	clearTimeout(timer);
	assert.equal(result.cancelled, true);
	assert.equal(result.created, 0);
});

test('Java API client forwards bearer credentials and preserves large ISU IDs', async (context) => {
	const server = createServer((request, response) => {
		assert.equal(request.headers.authorization, 'Bearer access-token');
		response.writeHead(200, { 'Content-Type': 'application/json' });
		response.end('{"content":[{"isuId":9223372036854775807}],"page":0,"totalPages":1}');
	});
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	context.after(() => new Promise((resolve, reject) => {
		server.close((error) => (error ? reject(error) : resolve()));
	}));
	const client = new JavaApiClient({
		baseUrl: `http://127.0.0.1:${server.address().port}`,
		accessToken: 'access-token',
	});

	const page = await client.searchStudents({ page: 0, size: 100 });
	assert.equal(page.content[0].isuId, '9223372036854775807');
});

test('CSV export streams pages and atomically writes escaped rows', async () => {
	const directory = await temporaryDirectory();
	const destination = join(directory, 'students.csv');
	let pageRequests = 0;
	const apiClient = {
		async requireAdmin() {},
		async getAuditRevision() { return { revision: 3 }; },
		async searchStudents({ page, size }) {
			pageRequests += 1;
			assert.equal(size, 1);
			if (page === 0) {
				return {
					page: 0,
					totalPages: 2,
					content: [exportStudent()],
				};
			}
			return { page: 1, totalPages: 2, content: [exportStudent({ isuId: '12' })] };
		},
	};

	const result = await exportStudents({ apiClient, destination, pageSize: 1 });
	const csv = await readFile(destination, 'utf8');

	assert.equal(result.rowsExported, 2);
	assert.equal(result.revision, 3);
	assert.equal(pageRequests, 2);
	assert.match(csv, /"Ada, Student"/);
	assert.match(csv, /"line one\nline ""two"""/);
	assert.match(csv, /9223372036854775807/);
});

test('CSV export preserves the destination when the revision changes', async () => {
	const directory = await temporaryDirectory();
	const destination = join(directory, 'students.csv');
	await writeFile(destination, 'existing file');
	let revision = 5;
	const apiClient = {
		async requireAdmin() {},
		async getAuditRevision() { return { revision: revision++ }; },
		async searchStudents() {
			return { page: 0, totalPages: 1, content: [] };
		},
	};

	await assert.rejects(
		exportStudents({ apiClient, destination }),
		(error) => error instanceof ExportRevisionConflictError
			&& error.before === 5
			&& error.after === 6,
	);
	assert.equal(await readFile(destination, 'utf8'), 'existing file');
});

test('CSV export observes progress-consumer backpressure before requesting another page', async () => {
	const directory = await temporaryDirectory();
	const destination = join(directory, 'students.csv');
	let pageRequests = 0;
	let announceProgress;
	let releaseProgress;
	const progressStarted = new Promise((resolve) => { announceProgress = resolve; });
	const progressGate = new Promise((resolve) => { releaseProgress = resolve; });
	const apiClient = {
		async requireAdmin() {},
		async getAuditRevision() { return { revision: 1 }; },
		async searchStudents({ page }) {
			pageRequests += 1;
			return {
				page,
				totalPages: 2,
				content: [exportStudent({ isuId: String(page + 1) })],
			};
		},
	};
	const exportPromise = exportStudents({
		apiClient,
		destination,
		pageSize: 1,
		onProgress: async ({ rowsExported }) => {
			if (rowsExported === 1) {
				announceProgress();
				await progressGate;
			}
		},
	});
	let timeout;

	try {
		await Promise.race([
			progressStarted,
			new Promise((_, reject) => {
				timeout = setTimeout(() => reject(new Error('Progress callback did not run')), 2_000);
			}),
		]);
		assert.equal(pageRequests, 1);
	} finally {
		clearTimeout(timeout);
		releaseProgress();
	}

	await exportPromise;
	assert.equal(pageRequests, 2);
});

test('CSV export cancellation preserves the destination and removes staged output', async () => {
	const directory = await temporaryDirectory();
	const destination = join(directory, 'students.csv');
	await writeFile(destination, 'existing file');
	const controller = new AbortController();
	const apiClient = {
		async requireAdmin() {},
		async getAuditRevision() { return { revision: 1 }; },
		async searchStudents() {
			return {
				page: 0,
				totalPages: 1,
				content: [exportStudent()],
			};
		},
	};

	await assert.rejects(
		exportStudents({
			apiClient,
			destination,
			signal: controller.signal,
			onProgress() { controller.abort(); },
		}),
		(error) => error.name === 'AbortError',
	);
	assert.equal(await readFile(destination, 'utf8'), 'existing file');
	assert.deepEqual(await readdir(directory), ['students.csv']);
});

test('Java API client does not follow redirects and rejects oversized responses', async () => {
	const redirectClient = new JavaApiClient({
		baseUrl: 'https://java.example.test',
		accessToken: 'access-token',
		fetchImpl: async (_url, options) => {
			assert.equal(options.redirect, 'manual');
			return new Response('', { status: 302, headers: { Location: 'https://other.example.test' } });
		},
	});
	await assert.rejects(redirectClient.getIdentity(), (error) => error.statusCode === 302);

	const boundedClient = new JavaApiClient({
		baseUrl: 'https://java.example.test',
		accessToken: 'access-token',
		maxResponseBytes: 4,
		fetchImpl: async () => new Response('{"ok":true}', {
			status: 200,
			headers: { 'Content-Type': 'application/json' },
		}),
	});
	await assert.rejects(boundedClient.getIdentity(), /exceeds the allowed size/);

	const nonJsonClient = new JavaApiClient({
		baseUrl: 'https://java.example.test',
		accessToken: 'access-token',
		fetchImpl: async () => new Response('ok', {
			status: 200,
			headers: { 'Content-Type': 'text/plain' },
		}),
	});
	await assert.rejects(nonJsonClient.getIdentity(), /non-JSON response/);
});

function exportStudent(overrides = {}) {
	return {
		fullName: 'Ada, Student',
		groupName: 'A-1',
		isuId: '9223372036854775807',
		dormitoryNumber: 2,
		roomNumber: '101',
		settlementTerm: '2026-09-01',
		foreigner: false,
		notes: 'line one\nline "two"',
		...overrides,
	};
}
