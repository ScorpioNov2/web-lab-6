export const DEFAULT_PORT = 3001;

export function loadConfig(env = process.env) {
	const rawPort = env.PORT ?? String(DEFAULT_PORT);
	const port = Number(rawPort);

	if (
		typeof rawPort !== 'string' ||
		!/^\d+$/.test(rawPort) ||
		!Number.isSafeInteger(port) ||
		port < 1 ||
		port > 65_535
	) {
		throw new Error('PORT must be an integer between 1 and 65535');
	}

	const internalToken = env.LAB6_INTERNAL_TOKEN;
	if (typeof internalToken !== 'string' || Buffer.byteLength(internalToken, 'utf8') < 32) {
		throw new Error('LAB6_INTERNAL_TOKEN must contain at least 32 bytes');
	}

	const auditJournalPath = env.AUDIT_JOURNAL_PATH ?? './data/audit-events.ndjson';
	if (typeof auditJournalPath !== 'string' || auditJournalPath.trim().length === 0) {
		throw new Error('AUDIT_JOURNAL_PATH must not be empty');
	}

	return Object.freeze({
		host: '0.0.0.0',
		port,
		internalToken,
		auditJournalPath,
		headersTimeoutMs: 10_000,
		requestTimeoutMs: 15_000,
	});
}
