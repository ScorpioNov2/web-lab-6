# Native Node.js service

This service is the native Node.js component of Lab 6. It provides WebRTC signaling and DataChannel operations through Werift, internal audit ingestion and a persistent append-only NDJSON journal.

## Nginx integration

The Node.js HTTP process listens on port `3001` inside the Docker network. Nginx is the public HTTP gateway:

* `POST /api/webrtc/sessions` is proxied to `node-backend:3001`;
* `DELETE /api/webrtc/sessions/{sessionId}` is proxied to the same private service;
* ordinary `/api/` requests are proxied to Java;
* `/` is proxied to the Angular/AnalogJS SSR service.

Node.js HTTP is not published to the host. Nginx does not proxy WebRTC ICE, DTLS or SCTP UDP traffic.

The browser creates an ordered, reliable `lab6` RTCDataChannel after authenticated SDP signaling. Signaling requires a Java access token; Node.js asks Java for the authoritative identity and permits only `ADMIN` sessions. It does not decode JWTs or receive the JWT signing secret.

Identity is revalidated periodically and before privileged operations and notifications. Sessions expire after 15 minutes without client activity.

The DataChannel protocol supports bounded audit pagination and filtering, sequential CSV import with cancellation and staged CSV export with revision consistency. Import and export are limited to 10,000 rows and 32 MiB. CSV payloads use 6 KiB base64 chunks. The client acknowledges each import chunk, and the server applies DataChannel `bufferedAmount` backpressure for outgoing messages. Only one CSV operation may run per session.

## Audit journal

Java writes student mutation events to a transactional SQLite outbox and delivers them to `POST /internal/audit/events`. The Node.js endpoint:

* authenticates the dedicated internal token;
* validates event schema and supported event types;
* appends accepted events asynchronously to `AUDIT_JOURNAL_PATH`;
* acknowledges persistence only after a durable append;
* deduplicates events by event ID;
* reconstructs deduplication state after restart.

Malformed or incomplete journal records are handled safely without truncating existing data during normal startup. Audit records remain inaccessible over the public HTTP API.

## ICE and Docker networking

The default ICE UDP range is `56000-56010`. `WEBRTC_MAX_SESSIONS` defaults to 8 and cannot exceed the configured UDP range capacity.

Set `WEBRTC_CANDIDATE_ADDRESS` to an IPv4 address reachable by browsers. For a browser on the Docker host LAN, this is typically the host LAN address. On Windows, obtain it with `ipconfig`, update `.env`, and recreate only Node.js:

```powershell
docker compose up -d --force-recreate node-backend
```

Node.js binds to `0.0.0.0` and advertises the configured host address through the published UDP range. The default configuration has no STUN or TURN service. Docker bridge candidates are not necessarily reachable outside the bridge, and networks behind NAT or restrictive firewalls require separately configured TURN infrastructure.

## Docker integration

Compose publishes only UDP ports `56000-56010` for WebRTC. It does not publish Node.js port `3001` or expose `/internal/audit/events` to the host.

The Node.js audit journal is stored in the dedicated `node-audit-data` volume at `AUDIT_JOURNAL_PATH=/app/data/audit-events.ndjson`.

## Verification

Use isolated test credentials and temporary volumes for Node.js tests. Do not target the persistent application SQLite database or audit journal. Local Werift peer-to-peer and Docker browser workflows have verified DataChannel transport and application operations.
