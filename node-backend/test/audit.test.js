import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { AuditJournal, queryAuditEvents } from '../src/audit/journal.js';
import { validateAuditEvent } from '../src/audit/event.js';

let dataDirectory;

function snapshot(isuId, overrides = {}) {
	return {
		isuId,
		fullName: 'Test Student',
		groupName: 'A-1',
		dormitoryNumber: 2,
		roomNumber: '101',
		settlementTerm: '2026-09-01',
		foreigner: false,
		...overrides,
	};
}

function createdEvent(eventId, studentId, occurredAt) {
	return {
		eventId,
		occurredAt,
		actor: 'audit-admin',
		eventType: 'STUDENT_CREATED',
		studentId,
		details: { after: snapshot(studentId) },
	};
}

before(async () => {
	dataDirectory = await mkdtemp(join(tmpdir(), 'lab6-audit-query-test-'));
});

after(async () => {
	await rm(dataDirectory, { recursive: true, force: true });
});

test('validates strict event fields and supported mutation details', () => {
	const event = createdEvent('00000000-0000-4000-8000-000000000001', '12345', '2026-01-02T03:04:05Z');
	assert.equal(validateAuditEvent(event), event);
	assert.throws(() => validateAuditEvent({
		...event,
		studentId: '9223372036854775808',
	}), {
		message: 'Audit event student ID is invalid',
	});
	assert.throws(() => validateAuditEvent({
		...event,
		occurredAt: '2026-02-31T03:04:05Z',
	}), {
		message: 'Audit event timestamp must be a valid UTC ISO-8601 value',
	});
	assert.throws(() => validateAuditEvent({ ...event, token: 'not-allowed' }), {
		message: 'Audit event has an invalid shape',
	});
	assert.throws(() => validateAuditEvent({
		...event,
		details: { after: { ...event.details.after, notes: 'unnecessary personal data' } },
	}), {
		message: 'Audit event contains an invalid student snapshot',
	});
});

test('audit queries filter by event type and either side of a changed student ID', () => {
	const created = createdEvent(
		'00000000-0000-4000-8000-000000000001',
		'12345',
		'2026-01-02T03:04:05Z',
	);
	const updated = {
		eventId: '00000000-0000-4000-8000-000000000002',
		occurredAt: '2026-01-02T03:05:05Z',
		actor: 'audit-admin',
		eventType: 'STUDENT_UPDATED',
		studentId: '54321',
		details: {
			before: snapshot('12345'),
			after: snapshot('54321', { fullName: 'Updated Student' }),
		},
	};
	const deleted = {
		eventId: '00000000-0000-4000-8000-000000000003',
		occurredAt: '2026-01-02T03:06:05Z',
		actor: 'audit-admin',
		eventType: 'STUDENT_DELETED',
		studentId: '54321',
		details: { before: snapshot('54321', { fullName: 'Updated Student' }) },
	};
	const events = [created, updated, deleted];

	assert.deepEqual(queryAuditEvents(events, { eventType: 'STUDENT_UPDATED' }).items, [updated]);
	assert.deepEqual(queryAuditEvents(events, { studentId: '12345' }).items, [updated, created]);
	assert.deepEqual(queryAuditEvents(events, { studentId: '54321', limit: 1, offset: 1 }), {
		items: [updated],
		total: 2,
		limit: 1,
		offset: 1,
	});
	assert.throws(() => queryAuditEvents(events, { limit: 101 }), RangeError);
});

test('journal preserves a valid final record without a newline', async () => {
	const path = join(dataDirectory, 'unterminated.ndjson');
	const event = createdEvent(
		'00000000-0000-4000-8000-000000000004',
		'12345',
		'2026-01-02T03:04:05Z',
	);
	await writeFile(path, JSON.stringify(event));

	const journal = await AuditJournal.open(path);
	assert.deepEqual(journal.query().items, [event]);
	await journal.close();
	assert.equal((await readFile(path, 'utf8')).endsWith('\n'), true);
});

test('journal startup fails closed without truncating malformed records', async () => {
	const path = join(dataDirectory, 'corrupted.ndjson');
	const valid = JSON.stringify(createdEvent(
		'00000000-0000-4000-8000-000000000005',
		'12345',
		'2026-01-02T03:04:05Z',
	));
	const contents = `${valid}\n{"incomplete":`;
	await writeFile(path, contents);

	await assert.rejects(AuditJournal.open(path), {
		message: 'Audit journal record 2 is malformed; refusing to discard records',
	});
	assert.equal(await readFile(path, 'utf8'), contents);
});
