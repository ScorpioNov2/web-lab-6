import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_PORT, loadConfig } from '../src/config.js';

test('defaults to port 3001 and binds to all interfaces', () => {
	assert.deepEqual(loadConfig({}), {
		host: '0.0.0.0',
		port: DEFAULT_PORT,
		headersTimeoutMs: 10_000,
		requestTimeoutMs: 15_000,
	});
});

test('accepts a valid configured port', () => {
	assert.equal(loadConfig({ PORT: '4567' }).port, 4567);
});

test('rejects invalid configured ports', () => {
	for (const PORT of ['', '0', '-1', '65536', '3.5', 'not-a-port']) {
		assert.throws(() => loadConfig({ PORT }), {
			message: 'PORT must be an integer between 1 and 65535',
		});
	}
});
