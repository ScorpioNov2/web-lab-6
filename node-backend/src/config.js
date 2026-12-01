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

	return Object.freeze({
		host: '0.0.0.0',
		port,
		headersTimeoutMs: 10_000,
		requestTimeoutMs: 15_000,
	});
}
