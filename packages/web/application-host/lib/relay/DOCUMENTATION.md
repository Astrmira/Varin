# Relay Module Documentation

## Purpose

The private relay lets a Varin client (mobile app, browser, or another desktop) reach a user's
Varin instance when it is not directly reachable (behind NAT, with no public URL or tunnel). The
instance dials **outbound** to the configured relay; nothing needs to be exposed inbound.

Traffic is **end-to-end encrypted between the two endpoints** (client and host instance). The relay infrastructure forwards opaque ciphertext and cannot read application traffic — it is an untrusted transport, not a trusted middlebox.

This module (`packages/web/application-host/lib/relay/`) is the **host side**: it runs inside the Varin Web
server, so it works for Electron desktop, headless server, and CLI installs alike. The **client side**
lives in `packages/ui/src/lib/relay/`. The standalone `varin-relay` process brokers connections. The two endpoints authenticate and encrypt the tunnel regardless of who operates the node.

## The three layers

Traffic is modeled as three stacked layers. The relay understands only Layer 1; Layers 2–3 exist solely between the client and the host.

1. **Relay routing (Layer 1)** — outbound WebSocket connections to the relay, connection brokering, and host authentication to the relay. The relay routes each client to the correct host and forwards frames verbatim.
2. **End-to-end encryption (Layer 2)** — an authenticated encrypted channel established directly between client and host, keyed so the relay cannot participate. Built on standard WebCrypto primitives (ECDH key agreement + AEAD framing). The host's encryption public key is distributed to the client out-of-band via the pairing payload and is the client's trust anchor.
3. **Tunnel multiplexing (Layer 3)** — because a Varin client speaks many concurrent HTTP requests,
   event streams (SSE), and WebSockets to one origin, the encrypted channel carries a small
   multiplexing protocol. It frames HTTP request/response bodies and WebSocket sub-streams so the
   whole app works over one encrypted connection.

## Entrypoints and structure

Host side (`packages/web/application-host/lib/relay/`):
- `endpoint.ts` resolves a self-hosted URL or node directory before the official service. The Host and `varin connect-url` share the endpoint resolver.
- `service.ts` starts relay registration when a pending invitation or device grant needs it. Invitations and devices record the allowed connection scope. The Host owner manages the trusted node list separately. Official registration, directory requests and STUN require consent. The settings UI displays the affected devices before disconnecting the official service.
- `node.ts` pairs sockets by Host identity and connection ID. The Host confirms admission over its authenticated control connection. When the forwarding budget fills, active sockets pause while queued frames drain. The scheduler shares usable throughput by Host and preserves a separate signaling budget.
- `host-session.ts` owns the authenticated encryption handshake and multiplexed session on either a WebSocket or a WebRTC DataChannel. `peer-host.ts` loads the Node WebRTC implementation during authorized negotiation and binds the new channel to the same device and attempt.
- `identity.ts` — the host's stable identity: the long-lived signing keypair (shared with the push relay, defines the routing id) plus a long-lived encryption keypair (the E2EE trust anchor). Reused across restarts; never rotated implicitly.
- `signing-key.ts` — storage/derivation of the signing keypair and the routing id, shared with the notifications runtime.
- `host-client.ts` — the long-lived connection manager: one outbound control connection to the relay, a per-client data connection for each connected device, reconnect/backoff, and the E2EE responder handshake per connection.
- `host-lock.ts` — the per-machine host claim. Every local instance sharing the data dir shares the relay identity (same serverId), so concurrent relay hosts evict each other at the relay worker (`4001: Control replaced`) and paired devices land on whichever local process won last. The claim file (`<data-dir>/relay-host.lock`, `{ pid }`) makes this deterministic: `service.ts` only starts the host when no LIVE process holds the claim (stale claims from dead pids are ignored), goes to `standby` otherwise, and a 30s watcher both takes over when the claimant dies and stands down when another process claims. Explicit user intent — creating a pairing link or hitting `/relay/enable` — force-claims; the previous holder's watcher sees the takeover and backs off instead of fighting. The claim is cooperative (the relay worker still enforces the single host slot); it only decides which process keeps retrying.
- `tunnel-host.ts` — the per-connection dispatcher: decrypts tunnel frames and forwards HTTP/SSE/WS to the local server over loopback, then streams responses back. Enforces a path allowlist and never injects credentials.
- `e2ee.ts`, `tunnel-codec.ts` — host-side TypeScript implementations of the shared crypto and framing (see "Two implementations" below).

Client side (`packages/ui/src/lib/relay/`):
- `protocol.ts` — the shared contract: constants, frame types, message shapes. The normative source both implementations follow.
- `crypto.ts`, `handshake.ts` — the E2EE primitives and handshake state machines (initiator + responder).
- `tunnel-codec.ts` — Layer 3 frame codec, fragmentation, and outbound frame batching.
- `tunnel-client.ts` — the client tunnel: exposes a `fetch()`-compatible and a WebSocket-compatible surface backed by the encrypted tunnel.
- `tunnel-payloads.ts`, `runtime-tunnel.ts`, `runtime-socket.ts` — payload helpers, the active-tunnel singleton, and the shared "open a runtime WebSocket the right way" helper.

Relay is a transport candidate inside the unified **pairing v2** payload (`packages/ui/src/lib/connectionPayload.ts`). The payload carries one Host routing ID and encryption public key, plus ordered entries with the currently registered node addresses. A directory entry also carries the directory URL, preferred region and node IDs. Clients keep one device credential and redeem a pairing secret once on the winning route. They use the pinned Host key to verify each new relay endpoint before sending credentials.

## What travels the tunnel

Everything a client normally sends to the single Varin origin:
- **HTTP** — Varin APIs under `/api/*`, plus `/auth/*` and `/health`.
- **SSE** — long-lived streamed responses (the event stream and notifications). These are just HTTP responses whose body streams; the tunnel needs no special SSE handling.
- **WebSocket** — terminal I/O and dictation endpoints that use a real socket. Native Thread events use authenticated HTTP/SSE.

The host dispatcher restricts tunneled traffic to explicit path allowlists (one for HTTP, one for WS).

## Authentication model

- The tunnel is **transport only**. The Varin server still authenticates every tunneled request
  exactly as it authenticates a direct remote client. The relay path grants reachability, not
  authorization.
- Clients carry their normal credential. HTTP and SSE requests authenticate with the client's bearer token (a header). **WebSocket upgrades cannot send headers**, so they authenticate with a short-lived URL-scoped token minted beforehand and passed as a query parameter. This asymmetry is important when adding new WebSocket features.
- In node protocol v2, each control or data socket receives a fresh challenge and proves ownership of the Host signing key. The signature binds that challenge to the Host, socket role and data connection ID. The node accepts one proof per socket. A deployment with an access code also checks an HMAC over the same challenge. The encrypted endpoint handshake retains its own independent protocol version.
- The official relay requires owner consent before any registration, invitation or STUN request. The self-hosted relay starts on demand when configured. Operators can choose **Relay only** for a device to keep it off direct routes and skip ICE.

## End-to-end flow (overview)

1. **Pairing.** The host issues a pairing-v2 link (QR / deep link) carrying a one-time secret and a list of transport candidates. When nodes are reachable, the payload includes ordered relay entries and one Host encryption public key as the E2EE trust anchor. The client redeems the secret over the first reachable candidate; over the relay candidate it opens the E2EE tunnel first, then redeems through it, and stores the connection.
2. **Presence.** Each active entry maintains one control connection for a single URL or up to two for a directory. An unassigned Host picks the region of the first confirmed registration and stores it. Both clients and Hosts rank nodes using the Host ID and stable node IDs. Nodes with open data streams can finish draining during reassignment.
   The host reports `connected` only after it receives the relay's initial `sync`; a local WebSocket
   `open` event alone does not prove that the relay has registered the control connection.
3. **Connect.** The client connects for a given routing id; the relay notifies the host over the control connection; the host opens a matching per-client data connection.
4. **Handshake.** Over that connection pair, client and host run the E2EE handshake and derive a shared encrypted channel the relay cannot read.
5. **Traffic.** All normal app traffic is multiplexed and encrypted through that channel. On the host, decrypted requests are dispatched to the local server over loopback with the actual loopback origin, so normal origin checks still apply without trusting client-supplied origin metadata; responses stream back encrypted. Reconnects re-establish a fresh channel and the app's existing retry machinery recovers.
6. **Peer route.** A client whose pairing allows it exchanges ICE candidates over the authenticated relay tunnel. A fresh encrypted handshake and device confirmation on the DataChannel precede any route change. New requests use the peer route while in-flight work completes on the old tunnel. Resumable observations reconnect through their existing cursors. A network failure selects a fallback for subsequent requests without replaying outstanding mutations.

## Deploying the relay

Build an installable package with `bun scripts/build-relay.mjs` or build an image with
`docker build -f Dockerfile.relay -t varin-relay .`. The node listens on
`127.0.0.1:8090` by default outside the image. One public WSS address must route to
one process. Each process owns its live registrations and data connections.

Configure `VARIN_RELAY_ACCESS_CODES` as a comma-separated list. The same list can
cover several nodes and several Hosts. During rotation, first put both codes on
the nodes, then replace the code on each Host, then remove the old code from the
nodes. Roll the nodes separately so another node can carry traffic while one
drains. Set `VARIN_RELAY_OPEN=1` to explicitly run without a code.

Example Compose configuration with TLS terminated by a reverse proxy:

```yaml
services:
  relay:
    image: varin-relay
    restart: unless-stopped
    stop_grace_period: 130s
    ports:
      - "127.0.0.1:8090:8090"
      - "3478:3478/udp"
    environment:
      VARIN_RELAY_ACCESS_CODES: ${RELAY_ACCESS_CODES:?set RELAY_ACCESS_CODES}
      VARIN_RELAY_STUN_PORT: "3478"
      VARIN_RELAY_STUN_URL: stun:relay.example.org:3478
```

STUN is optional. Omit the UDP mapping and both STUN variables for WebSocket-only
operation. To advertise an external STUN service, set only
`VARIN_RELAY_STUN_URL`. The node advertises it in the registration response.
A directory can also publish a STUN address per node. The built-in UDP listener
answers [STUN Binding requests](https://www.rfc-editor.org/rfc/rfc8489.html#section-12).
It uses IPv4 alone when IPv6 is unavailable. If the UDP listener fails, the
node logs the error and continues serving WebSockets without advertising the
built-in STUN service in new registrations.

Caddy upgrades WebSockets through its usual reverse proxy:

```caddy
relay.example.org {
  reverse_proxy /relay 127.0.0.1:8090
}
```

For nginx, forward the upgrade to the same local listener:

```nginx
log_format varin_relay '$remote_addr $request_method $uri $status $bytes_sent';
location = /relay {
    proxy_pass http://127.0.0.1:8090;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_read_timeout 90s;
    access_log /var/log/nginx/varin-relay-access.log varin_relay;
}
```

Use local `GET /health` for aggregate registrations, connections, buffer usage,
forwarded bytes, and refusals. `VARIN_RELAY_BUFFER_BYTES` controls the forwarding
budget. SIGTERM drains current connections for up to `VARIN_RELAY_DRAIN_MS`
(default 120 seconds). A public operator can import `attachRelayNode` from
`@varin/relay` and supply its own rules for Host registration, client connection,
and encrypted frame forwarding.

Under **Settings → Remote access → Relay nodes**, add a WSS address or an HTTPS
directory, with the deployment access code where applicable. A `wss://` node needs
a trusted TLS certificate matching the hostname or public IP in its address. The Host keeps
access codes in its service credential store and excludes them from pairing
links and status responses. Import and export are owner-only. Imports update
an existing entry at the same address and append other entries.

For deployments, `VARIN_RELAY_URL` and `VARIN_RELAY_DIRECTORY_URL` provide
a preset entry, with optional `VARIN_RELAY_ACCESS_CODE`. Alternatively,
`VARIN_RELAY_NODES` is a JSON list of objects with `address` and optional
`name`, `region` and `accessCode`. Set `VARIN_RELAY_NODES_LOCKED=1`
to disable user-managed entries. A deployment policy can also set
`relay.locked` and `relay.nodes`; each entry may reference an access code through
`accessCodeEnv`, using `VARIN_RELAY_ACCESS_CODE` or a suffixed variable such as
`VARIN_RELAY_ACCESS_CODE_HOME`. A release can include an official directory
and fallback snapshot. The Host enables that entry only with owner consent.
Set `relay.official` to `false` to hide the official entry and exclude it from
registrations and pairing candidates. `relay.locked` controls user-managed entries independently.

Serve directories over HTTPS with `Access-Control-Allow-Origin: *` and stable
node IDs. The same device authorization applies after a node address changes.

```json
{
  "version": 1,
  "nodes": [
    { "id": "east-1", "region": "east", "url": "wss://node-one.example.org/relay", "stun": "stun:node-one.example.org:3478" },
    { "id": "east-2", "region": "east", "url": "wss://node-two.example.org/relay" }
  ]
}
```

Run the protocol suite against a node by setting `VARIN_RELAY_TEST_URL`
(and `VARIN_RELAY_TEST_ACCESS_CODE` when required) and running
`bun run --cwd packages/web test application-host/lib/relay/node.test.ts`.
The test uses a temporary Host identity to check absent registrations (`4100`)
and Host-initiated draining (`4101`) while an in-flight response completes.
To also check capacity refusals (`1013`), use a dedicated test node with
`VARIN_RELAY_BUFFER_BYTES=262144` and set `VARIN_RELAY_TEST_CAPACITY=1` in the test environment.

## Candidate refresh (staying off the relay when direct works)

Pairing-payload transport candidates are a snapshot: when DHCP hands the host
machine a new LAN address, a device's saved direct candidate goes stale and the
device silently degrades to relay-only. To recover, an already-paired client can
call `GET /api/client-auth/connection/candidates` (UI session or client bearer;
registered with the auth/access routes) over any live transport — including
through the tunnel — to learn the server's current direct addresses and authorized
relay candidates. App and desktop can separately discover replacement relay nodes
without first reaching the Host. Mobile updates its saved candidates from authenticated
Host responses, and desktop refreshes its current LAN address.

Identity gating: the response carries the stable `serverId` (base64url SHA-256 of
the public signing JWK — the same identity the relay routes by, exposed by the
relay service's `getServerId()` and echoed unauthenticated on `/health` and
`/api/version`). Clients ignore a refresh whose `serverId` does not match their
pinned relay identity, and verify `/health`'s `serverId` on a learned address
**before** sending their bearer token to it — a re-assigned LAN address may now
belong to a different machine.

## Two implementations, kept in sync

HTTP bodies use per-stream byte windows. The request advertises the response window, and the response
confirms flow control before the client sends credit updates. Upload windows are negotiated through
the `httpFlowControl` handshake flag. Consumption replenishes credit; a paused reader blocks its own
stream while other requests continue. Uploads also await the encryption send chain and socket capacity.
The first data frame of each stream is sent immediately. Subsequent frames coalesce within the event
loop by default; WebSocket input never waits for an operator-configured HTTP batching delay.

The E2EE and framing logic exists twice: TypeScript in `packages/ui/src/lib/relay/` (the client and normative reference) and a separate TypeScript implementation in this Host module. They **must stay byte-compatible** — a client encrypted by one must decrypt on the other. A cross-compatibility test (`cross-compat.test.ts`) imports the TS modules directly and exercises a full client ↔ Host exchange. Any change to the wire format, frame codec, handshake, or batching must update both sides and keep that test green.

## Runtime integration (client)

Relay mode plugs into the existing client transport layer rather than a parallel path: `runtime-switch` activates the tunnel singleton, `runtime-fetch` routes runtime requests through it, `runtime-url`/`runtime-socket` yield tunnel-backed URLs and sockets, and `runtime-auth` mints the URL-scoped token through the tunnel. Direct-URL connections and the Electron realtime-proxy path are unaffected.

### Adding a realtime endpoint

Features open runtime sockets through `openRuntimeWebSocket`, not a raw browser `WebSocket` built from a
runtime string. The shared helper resolves direct, Electron-proxied, and relay-backed transports and
uses the runtime auth layer to mint the short-lived URL token.

A new WebSocket path has two independent admission points:

1. `ALLOWED_WS_PATHS` in `tunnel-host.ts` permits it through the encrypted relay dispatcher.
2. `isUrlAuthWebSocketPath` in `../ui-auth/ui-auth.ts` permits the scoped URL token on the real server
   upgrade.

Both gates remain narrow. The dispatcher does not add credentials, and the server still checks its
normal authentication and origin policy. The relay host connects to loopback with the loopback origin;
client-supplied `window.location.origin` is not forwarded because Capacitor custom-scheme pages may
have a null origin.

Wire-format, frame-type, handshake, encryption-counter, fragmentation, or batching changes update the
client and Host implementations together and keep `cross-compat.test.ts` green. Reconnect loops
use failure-aware backoff and respond to online/visibility/abort lifecycle rather than polling forever
at one short interval.

## Design invariants (do not regress)

- The relay never sees plaintext application traffic; it sees only routing metadata (routing id, connection identifiers, timestamps, coarse counts).
- Pairing secrets travel in URL fragments only, never in query strings, never logged.
- The host dispatcher never injects credentials; the server authenticates each tunneled request.
- The tunnel is transparent to the app: adding relay support to a feature should not require the feature to know the relay exists — it goes through the shared runtime transport helpers.
- The two implementations stay byte-compatible and the wire format is versioned/negotiated so mixed client/host app versions degrade gracefully rather than break.
