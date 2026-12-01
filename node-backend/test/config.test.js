import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_PORT, loadConfig } from '../src/config.js';

const serviceToken = 'audit-test-token'.padEnd(43, 'x');

test('defaults to port 3001, all interfaces, and the persistent journal path', () => {
	const config = loadConfig({ LAB6_INTERNAL_TOKEN: serviceToken });
	assert.equal(config.host, '0.0.0.0');
	assert.equal(config.port, DEFAULT_PORT);
	assert.equal(config.internalToken, serviceToken);
	assert.equal(config.auditJournalPath, './data/audit-events.ndjson');
	assert.equal(config.javaApiUrl, 'http://backend:8080/');
	assert.equal(config.icePortMin, 56_000);
	assert.equal(config.icePortMax, 56_010);
	assert.equal(config.webRtcMaxSessions, 8);
	assert.equal(config.iceBindHost, '0.0.0.0');
	assert.equal(config.iceCandidateAddress, undefined);
	assert.equal(config.sessionIdleTimeoutMs, 900_000);
	assert.equal(config.sessionIdentityCheckMs, 30_000);
	assert.equal(config.headersTimeoutMs, 10_000);
	assert.equal(config.requestTimeoutMs, 15_000);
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

test('validates Java URL and ICE session capacity settings', () => {
	assert.throws(() => loadConfig({
		LAB6_INTERNAL_TOKEN: serviceToken,
		JAVA_API_URL: 'https://user:password@example.test',
	}), /JAVA_API_URL must be an HTTP\(S\) URL without credentials/);
	assert.throws(() => loadConfig({
		LAB6_INTERNAL_TOKEN: serviceToken,
		WEBRTC_CANDIDATE_ADDRESS: 'hostname.example.test',
	}), /WEBRTC_CANDIDATE_ADDRESS must be an IPv4 address/);
	assert.throws(() => loadConfig({
		LAB6_INTERNAL_TOKEN: serviceToken,
		WEBRTC_UDP_PORT_MIN: '56000',
		WEBRTC_UDP_PORT_MAX: '56002',
		WEBRTC_MAX_SESSIONS: '4',
	}), /WEBRTC_MAX_SESSIONS must be an integer between 1 and 3/);
});
