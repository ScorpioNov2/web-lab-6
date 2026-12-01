import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, before, test } from 'node:test';
import { createApp } from '../src/app.js';

let server;
let baseUrl;

before(async () => {
	server = createServer(createApp());
	await new Promise((resolve, reject) => {
		server.once('error', reject);
		server.listen(0, '127.0.0.1', resolve);
	});
	baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
	await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
});

test('GET /health returns a cache-disabled JSON health response', async () => {
	const response = await fetch(`${baseUrl}/health`);

	assert.equal(response.status, 200);
	assert.match(response.headers.get('content-type'), /^application\/json/);
	assert.equal(response.headers.get('cache-control'), 'no-store');
	assert.deepEqual(await response.json(), { status: 'ok' });
});

test('unsupported methods return 405 and advertise GET', async () => {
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

test('oversized request bodies are rejected', async () => {
	const response = await fetch(`${baseUrl}/health`, {
		method: 'POST',
		body: Buffer.alloc(16 * 1_024 + 1),
	});

	assert.equal(response.status, 413);
	assert.deepEqual(await response.json(), { error: 'Request body exceeds the allowed size' });
});

test('request targets over the configured limit are rejected', async () => {
	const response = await fetch(`${baseUrl}/${'a'.repeat(2_049)}`);

	assert.equal(response.status, 414);
	assert.deepEqual(await response.json(), { error: 'Request target is too long' });
});
