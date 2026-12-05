import { createServer } from 'node:http';
import { AuditJournal } from './audit/journal.js';
import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { WebRtcSessionManager } from './webrtc/session-manager.js';

const config = loadConfig();
const auditJournal = await AuditJournal.open(config.auditJournalPath);
const realtimeSessions = new WebRtcSessionManager({ config, auditJournal });
const server = createServer(
	{ maxHeaderSize: 16 * 1_024 },
	createApp({ config, auditJournal, realtimeSessions }),
);
server.headersTimeout = config.headersTimeoutMs;
server.requestTimeout = config.requestTimeoutMs;
server.keepAliveTimeout = 5_000;

server.on('error', (error) => {
	console.error(`HTTP server error: ${error.message}`);
	process.exitCode = 1;
	realtimeSessions.closeAll();
	auditJournal.close().catch((closeError) => {
		console.error(`Audit journal shutdown error: ${closeError.message}`);
		process.exitCode = 1;
	});
});

server.listen(config.port, config.host, () => {
	console.log(`Node backend listening on ${config.host}:${config.port}`);
});

let isShuttingDown = false;
function shutdown(signal) {
	if (isShuttingDown) return;
	isShuttingDown = true;
	console.log(`Received ${signal}; closing the HTTP server`);
	realtimeSessions.closeAll();

	const forceCloseTimer = setTimeout(() => server.closeAllConnections(), 5_000);
	forceCloseTimer.unref();
	server.close(async (error) => {
		clearTimeout(forceCloseTimer);
		if (error) {
			console.error(`HTTP server shutdown error: ${error.message}`);
			process.exitCode = 1;
		}
		try {
			await auditJournal.close();
		} catch (closeError) {
			console.error(`Audit journal shutdown error: ${closeError.message}`);
			process.exitCode = 1;
		}
	});
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
