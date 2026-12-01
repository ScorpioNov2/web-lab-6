import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_PORT, loadConfig } from '../src/config.js';

const serviceToken = 'audit-test-token'.padEnd(43, 'x');

test('defaults to port 3001, all interfaces, and the persistent journal path', () => {
	assert.deepEqual(loadConfig({ LAB6_INTERNAL_TOKEN: serviceToken }), {
		host: '0.0.0.0',
		port: DEFAULT_PORT,
		internalToken: serviceToken,
		auditJournalPath: './data/audit-events.ndjson',
		headersTimeoutMs: 10_000,
		requestTimeoutMs: 15_000,
	});
});

test('accepts a valid configured port and journal path', () => {
	const config = loadConfig({
		PORT: '4567',
		LAB6_INTERNAL_TOKEN: serviceToken,
		AUDIT_JOURNAL_PATH: 'logs/audit.ndjson',
	});
	assert.equal(config.port, 4567);
	assert.equal(config.auditJournalPath, 'logs/audit.ndjson');
});

test('rejects invalid configured ports', () => {
	for (const PORT of ['', '0', '-1', '65536', '3.5', 'not-a-port']) {
		assert.throws(() => loadConfig({ PORT, LAB6_INTERNAL_TOKEN: serviceToken }), {
			message: 'PORT must be an integer between 1 and 65535',
		});
	}
});

test('requires a strong internal service token', () => {
	assert.throws(() => loadConfig({}), {
		message: 'LAB6_INTERNAL_TOKEN must contain at least 32 bytes',
	});
	assert.throws(() => loadConfig({ LAB6_INTERNAL_TOKEN: 'short' }), {
		message: 'LAB6_INTERNAL_TOKEN must contain at least 32 bytes',
	});
});
