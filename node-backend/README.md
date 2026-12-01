# Node WebRTC transport

The native HTTP service exposes `POST /api/webrtc/sessions` for complete SDP offers and `DELETE /api/webrtc/sessions/{sessionId}` for owner cleanup. Send offers after ICE gathering completes; candidate lines are required, but the optional `a=end-of-candidates` attribute is not. Signaling requires a Java access token; Node asks Java for the authoritative identity and permits only `ADMIN` sessions. It does not decode JWTs or receive the signing secret. Identities are revalidated every 30 seconds and before privileged operations and student-event notifications. Sessions expire after 15 minutes without client activity.

The browser creates an ordered, reliable `lab6` RTCDataChannel. Its JSON messages support bounded audit queries, sequential CSV import, cancellation, and staged CSV export. Import and export are limited to 10,000 rows and 32 MiB. CSV payloads use 6 KiB base64 chunks; the client acknowledges each import chunk, while the server applies DataChannel `bufferedAmount` backpressure for outgoing messages. Only one CSV operation may run per session. Persistent audit records remain inaccessible over public HTTP.

## ICE and Docker networking

The default ICE UDP range is `56000-56010`; `WEBRTC_MAX_SESSIONS` defaults to 8 and cannot exceed the configured range capacity (11 ports by default). Data-channel-only peers use a bundled ICE transport. Compose publishes only this UDP range; it does not publish Node's HTTP port. HTTP signaling must be routed to Node by the later reverse-proxy integration.

Set `WEBRTC_CANDIDATE_ADDRESS` to an IPv4 address reachable by browsers. For a browser on the Docker host's LAN, this is typically the host's LAN address. Node binds to `0.0.0.0` in the container and gathers that advertised address through the published UDP range. The default configuration has no STUN or TURN service; Docker bridge candidates alone are not reachable from browsers outside the bridge. Nginx HTTP proxying does not forward ICE, DTLS, or SCTP traffic. Networks behind NAT or restrictive firewalls require a separately configured TURN service.

## Verification

`npm test` includes real Werift peer-to-peer tests for authorization, DataChannel operations, notifications, cleanup, and capacity. `npm run test:webrtc:browser` starts a loopback-only browser harness for an isolated Java/Node deployment. Supply temporary isolated test credentials and service configuration through environment variables; never point the harness at the persistent application database or audit volume.
