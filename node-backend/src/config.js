import { isIPv4 } from 'node:net';

export const DEFAULT_PORT = 3001;

function readInteger(env, name, defaultValue, minimum, maximum = Number.MAX_SAFE_INTEGER) {
	const rawValue = env[name] ?? String(defaultValue);
	const parsedValue = Number(rawValue);
	if (typeof rawValue !== 'string' || !/^\d+$/.test(rawValue)
		|| !Number.isSafeInteger(parsedValue) || parsedValue < minimum || parsedValue > maximum) {
		throw new Error(`${name} must be an integer between ${minimum} and ${maximum}`);
	}
	return parsedValue;
}

export function loadConfig(env = process.env) {
	const port = readInteger(env, 'PORT', DEFAULT_PORT, 1, 65_535);

	const internalToken = env.LAB6_INTERNAL_TOKEN;
	if (typeof internalToken !== 'string' || Buffer.byteLength(internalToken, 'utf8') < 32) {
		throw new Error('LAB6_INTERNAL_TOKEN must contain at least 32 bytes');
	}

	const auditJournalPath = env.AUDIT_JOURNAL_PATH ?? './data/audit-events.ndjson';
	if (typeof auditJournalPath !== 'string' || auditJournalPath.trim().length === 0) {
		throw new Error('AUDIT_JOURNAL_PATH must not be empty');
	}

	const javaApiUrl = env.JAVA_API_URL ?? 'http://backend:8080';
	let parsedJavaApiUrl;
	try {
		parsedJavaApiUrl = new URL(javaApiUrl);
	} catch {
		throw new Error('JAVA_API_URL must be a valid HTTP(S) URL');
	}
	if (!['http:', 'https:'].includes(parsedJavaApiUrl.protocol)
		|| parsedJavaApiUrl.username
		|| parsedJavaApiUrl.password
		|| parsedJavaApiUrl.search
		|| parsedJavaApiUrl.hash) {
		throw new Error('JAVA_API_URL must be an HTTP(S) URL without credentials or query parameters');
	}

	const icePortMin = readInteger(env, 'WEBRTC_UDP_PORT_MIN', 56_000, 1, 65_534);
	const icePortMax = readInteger(env, 'WEBRTC_UDP_PORT_MAX', 56_010, 2, 65_535);
	if (icePortMin >= icePortMax) {
		throw new Error('WEBRTC_UDP_PORT_MIN must be less than WEBRTC_UDP_PORT_MAX');
	}
	const icePortCapacity = icePortMax - icePortMin + 1;
	const webRtcMaxSessions = readInteger(
		env,
		'WEBRTC_MAX_SESSIONS',
		Math.min(8, icePortCapacity),
		1,
		Math.min(64, icePortCapacity),
	);

	const iceBindHost = env.WEBRTC_BIND_HOST ?? '0.0.0.0';
	if (typeof iceBindHost !== 'string' || !isIPv4(iceBindHost)) {
		throw new Error('WEBRTC_BIND_HOST must be an IPv4 address');
	}
	const candidateAddress = env.WEBRTC_CANDIDATE_ADDRESS?.trim() ?? '';
	if (candidateAddress !== '' && !isIPv4(candidateAddress)) {
		throw new Error('WEBRTC_CANDIDATE_ADDRESS must be an IPv4 address when provided');
	}

	const sessionIdleTimeoutMs = readInteger(env, 'WEBRTC_SESSION_IDLE_TIMEOUT_MS', 900_000, 10_000);
	const sessionIdentityCheckMs = readInteger(env, 'WEBRTC_IDENTITY_REVALIDATION_MS', 30_000, 1_000);
	if (sessionIdentityCheckMs >= sessionIdleTimeoutMs) {
		throw new Error('WEBRTC_IDENTITY_REVALIDATION_MS must be less than the session idle timeout');
	}
	const dataChannelLowWaterMark = readInteger(env, 'WEBRTC_DATA_CHANNEL_LOW_WATER_MARK', 16 * 1_024, 1);
	const dataChannelHighWaterMark = readInteger(env, 'WEBRTC_DATA_CHANNEL_HIGH_WATER_MARK', 64 * 1_024, dataChannelLowWaterMark + 1);

	return Object.freeze({
		host: '0.0.0.0',
		port,
		internalToken,
		auditJournalPath,
		javaApiUrl: parsedJavaApiUrl.toString(),
		javaApiTimeoutMs: readInteger(env, 'JAVA_API_TIMEOUT_MS', 10_000, 100),
		icePortMin,
		icePortMax,
		iceBindHost,
		iceCandidateAddress: candidateAddress || undefined,
		webRtcMaxSessions,
		sessionIdleTimeoutMs,
		sessionIdentityCheckMs,
		dataChannelLowWaterMark,
		dataChannelHighWaterMark,
		dataChannelSetupTimeoutMs: readInteger(env, 'WEBRTC_DATA_CHANNEL_SETUP_TIMEOUT_MS', 30_000, 1_000),
		dataChannelBackpressureTimeoutMs: readInteger(env, 'WEBRTC_DATA_CHANNEL_BACKPRESSURE_TIMEOUT_MS', 30_000, 1_000),
		csvInputBufferBytes: readInteger(env, 'WEBRTC_CSV_INPUT_BUFFER_BYTES', 64 * 1_024, 6 * 1_024, 512 * 1_024),
		peerDisconnectGraceMs: readInteger(env, 'WEBRTC_DISCONNECT_GRACE_MS', 10_000, 1_000),
		headersTimeoutMs: 10_000,
		requestTimeoutMs: 15_000,
	});
}
