# Kraki Architecture

Kraki is a small distributed system for seeing and controlling AI coding sessions from another device. It separates the problem into three main responsibilities:

- `tentacle` runs beside the agent on the machine doing the work
- `head` is a thin encrypted relay that forwards messages
- `arm` gives you a UI: native iOS and macOS apps (the primary clients) and a web app

The relay is deliberately minimal: it authenticates devices, forwards encrypted payloads over a reliable transport, and tracks device presence. Everything else — session management, message buffering, sequencing — lives at the edges.

## System at a glance

```text
Agent <-> tentacle == pulse/WSS ==> head (relay) == pulse/WSS ==> arm
```

`tentacle` and `arm` handle encryption and decryption. `head` forwards opaque encrypted payloads without being able to read their contents. The relay sees pulse frame headers (seq/ack/durable flags) and destination device IDs, nothing more.

## Pulse reliable transport

All application and control messages ride [`@kraki/pulse`](../packages/pulse/README.md) — a resumable, reliable byte-channel that replaces raw WebSocket fire-and-forget. Only the auth handshake, keepalive pings, and the pulse-envelope carrier remain on bare WebSocket.

**Per-hop model**: arm ⇄ head ⇄ tentacle each run a pulse `Endpoint`. The head is a multi-connection hub with SQLite-backed durable store-and-forward. Every device gets its own endpoint on the head.

- **Reliable delivery**: pulse handles seq/ack, resend on loss, gap detection, and epoch-based resume across reconnects. Messages are delivered in-order, exactly-once to the application layer.
- **Durable messages**: a message can be marked `durable: true` — the head persists it to SQLite so it survives both the receiver being offline AND a head restart. Currently only `delete_session` is durable; all streaming/event messages are non-durable and self-heal via session replay on reconnect.
- **Send-time coalescing** (`coalesceKey`, pulse §12): state-covering messages (`card_action` and `compacting`, per session) declare a coalesce key; `agent_message_delta` does not, since its chunks append. On the relay path the tentacle sends the key as an HMAC (`wireCoalesceKey`), so the head can compare keys without learning the session. A new send with the same key drops earlier unacked entries from the outbox — a peer that was offline receives one current snapshot per key on reconnect instead of a burst of stale frames.
- **Host-driven GC** (pulse §11): the head runs a periodic GC scan. L1: after 5 min disconnected, a device's non-durable outbox is purged. L2: after 24 h disconnected, the in-memory endpoint is evicted entirely (durable state survives in SQLite for the next reconnect).
- **App process-generation fence**: after App authentication, Head records per-stream send-sequence boundaries and holds DATA until the first Pulse HELLO. Only a positively matched previous epoch keeps ordinary same-process resume. A changed **or unknown** epoch drops non-durable entries at/below those boundaries; unknown also covers a preceding socket that died after auth but before HELLO. Durable entries and fresh authorities queued after authentication survive. Fresh `session_list`, subscription snapshots, and history ranges rebuild current UI state without replaying historical Session-preview intermediates. Tentacle command downlinks keep their existing resume semantics. Socket replacement explicitly retires the previous Pulse connection.

## Core concepts

### Device

Every participant is a device. Some devices produce agent events, some consume them, and some can do both.

### User

A user owns one or more devices. Routing is by `user_id` — the relay knows which devices belong to which user.

### Envelope

Messages travel in one of two envelope types:

- **Unicast** — sent from an app to a specific tentacle. Has a `to` field identifying the target device.
- **Broadcast** — sent from a tentacle to all of a user's connected devices.

Both envelope types carry a `pulse` field (base64-encoded pulse frame) whose payload segment is the opaque E2E ciphertext `{blob, keys}` JSON. The relay forwards the pulse frame without inspecting the payload.

### Session

A session represents one agent conversation or run. Sessions are identified by `sessionId` and owned by the device running the agent. Session state is managed entirely by tentacle and arm from the decrypted message stream — the relay knows nothing about sessions.

## Main components

### Head (relay)

`head` is a thin encrypted forwarder. It has exactly three jobs:

1. **Authenticate** — verify device identity on connect
2. **Forward pulse frames** — route unicast and broadcast envelopes to the right WebSocket connections via the per-device pulse hub
3. **Track identity** — maintain users, devices and push token registration

`head` stores its state in SQLite: `users` (including preferences and Custom Words), `devices`, `push_tokens`, `deleted_devices` (tombstones of deleted accounts), the voice lease and usage tables, the region/edge tables in multi-region deployments, and the pulse tables (`pulse_meta` for durable snapshots, `pulse_outbox` for durable encrypted outbox rows, `pulse_capabilities`). It has zero visibility into message content.

When a device connects or disconnects, the relay sends `device_joined` / `device_left` control messages so other devices can update their presence view. The relay pings all connected devices every 30 seconds as a heartbeat.

### Tentacle

`tentacle` lives on the machine where the agent runs.

Its job is to:

- translate agent-specific events into Kraki protocol messages
- receive user actions from the relay and pass them back to the agent
- manage local device identity and connection state
- encrypt all outgoing messages and decrypt incoming ones
- assign per-session sequence numbers and timestamps
- handle session replay via `request_session_messages_range` (file-backed, not relayed)
- manage session lifecycle (create, update, close)
- apply the session's permission mode (safe asks before side effects; auto and delegate don't)
- store image attachments and serve them on demand
- expose a local MCP server (`kraki-show_image`)

The repository includes adapters for **GitHub Copilot**, **Claude Code**, **Codex** and **pi**. The adapter boundary is intentionally separated so more agents can be added. The rules every adapter shares for one turn (reply vs narration, stop, idle once) live in `adapters/turn-tracker.ts`.

The daemon is a worker process under a small supervisor (`daemon-supervisor.ts`) that restarts it after a crash, backing off from 1s to 60s; a clean exit (stop, update) ends both. Which process supervises the worker:

- `kraki start` on Linux, Windows and npm installs: the supervisor it starts, recorded in `daemon-supervisor.pid`. Stopping it ends the supervisor first, so the worker is not restarted.
- Kraki for Mac and Kraki for Windows: their app's job.
- The standalone macOS binary: launchd.

A worker that cannot run at all (no config) exits with code 78, and its supervisor stops instead of retrying.

### Arm

`arm` is the receiving client: the native **iOS app** and **Kraki for Mac** (SwiftUI, `packages/arm/ios`, the primary clients) and the **web app / PWA** (`packages/arm/web`). Kraki for Mac can also run a built-in tentacle for the Mac itself.

Its job is to:

- decrypt incoming payloads and build session state from the message stream
- show session history and current state
- surface permissions, questions, and errors
- send user actions back to the correct session
- maintain UI state: read tracking, unread counts, active session
- register push notification tokens (APNs on iOS/macOS, Web Push in the browser) and display notifications

## Message flows

### 1. Device connect and authentication

1. A device opens a WebSocket connection to `head`.
2. It sends an auth message (`github_token`, `github_oauth`, `pairing`, `challenge`, `apikey`, or `open`).
3. `head` validates identity, registers the device, and confirms the connection.
   For `challenge`, the nonce is issued by whichever `head` holds the account (an edge asks the account service through `/api/auth/challenge`). That `head` accepts a signature only over a nonce it issued for that device in the last 60 s, once; any other nonce is answered with the retryable `service_unavailable`.
4. `head` sends `device_joined` to the user's other connected devices.

### 2. Session activity (tentacle → arm)

1. The agent produces an event.
2. `tentacle` converts it into a protocol message, encrypts it to online consumers, and sends via pulse broadcast.
3. `head`'s pulse hub fans the frame out to each online arm's endpoint, which delivers it reliably.
4. `arm` decrypts and updates the UI.

### 3. User actions (arm → tentacle)

1. The user approves a permission, answers a question, or sends input from `arm`.
2. `arm` encrypts the action and sends via pulse unicast addressed to the target tentacle.
3. `head`'s pulse hub forwards the frame to that tentacle's endpoint.
4. `tentacle` decrypts and hands the action to the agent runtime.

### 4. Replay after reconnect

1. A device reconnects to `head`.
2. Pulse resumes the stream, subject to the App process-generation fence above.
3. Fresh `session_list` reconciles Session metadata/previews; the visible Session receives a subscription snapshot. Missing history is fetched in batches/ranges and stored without replaying it into Session previews.
4. Native subscription authority is connection-scoped. A cross-Tentacle switch confirms the old peer's null subscription while that peer is online. `device_left` / `device_removed` retire its barrier and in-flight request so an offline peer cannot block a live one; when it returns, a fresh barrier triggers replacement or null cleanup without clearing the current peer's live state.
5. Native logout is an identity boundary, **not** a network reconnect: it replaces Pulse epochs/outboxes/targets and retires the old decrypt router and subscription controller. Ordinary backgrounding and network reconnect still preserve non-connection-scoped commands. This does not cancel commands already accepted by the remote side.

### 5. Push notifications (offline devices)

1. An agent event occurs (permission, question, or turn completion) while a device is offline.
2. `tentacle` creates a small encrypted preview (`pushPreview`) encrypted to ALL consumer keys (online + offline), attached to the same pulse broadcast envelope.
3. `head` detects `pushPreview` on the broadcast, queries `push_tokens` for offline devices.
4. For each offline device with a registered token and a matching key in the preview, `head` sends the preview via the push service (APNs, FCM, or Web Push/VAPID).
5. The device's service worker receives the push, decrypts the preview, and shows a notification with the actual content.

### 6. Attachments (images, reports, tool arguments/results)

Attachment bytes travel as a separate chunked stream, never inline in activity messages, and only when a device actually needs them.

1. The agent invokes `show_image` / `show_report`, or a tool produces large arguments/results.
2. `tentacle` stores bytes content-addressed under `~/.kraki/sessions/<sid>/attachments/`.
3. The message carries a `ContentRef` (id, size, mime, caption) — never bytes. Nothing is pushed.
4. A device requests bytes only when they are shown (an inline image, after a short on-screen dwell) or opened (a report, an expanded tool step), with `request_attachment {mode: "paced", index}`: one 128 KiB chunk per request, at most one chunk in flight per device, highest priority first (user-opened before merely visible). Transfers pause while the connection is not authenticated and resume at the first missing chunk.
5. Older clients that request whole files are served by a rate-limited queue in `tentacle` (about 160 KiB/s of wire bytes, shared with paced traffic), so attachments cannot saturate the relay link in front of chat traffic and liveness pings.
6. Receivers reassemble and cache bytes locally (native: `<caches>/kraki-attachments`; web: IndexedDB).

`show_report` is a report viewer, not a browser: reports are text-first HTML (prose, tables, inline SVG, Mermaid source rendered by the client), at most 1 MB, without video/audio, external resources or inlined libraries. Native clients offer "Open in Browser" (macOS) / share (iOS) for content that needs a real browser.

## Trust boundaries

| Component | What it sees |
|-----------|-------------|
| Tentacle / agent machine | Everything — plaintext before encryption |
| Head / relay | Pulse frame header (seq/ack/durable), envelope type, `to` device ID, sender device ID, payload size |
| Arm / receiver device | Everything — plaintext after decryption |

This is the central architectural choice in Kraki: the relay is a dumb pipe for encrypted payloads, while the endpoints keep full control of content.

## Repository layout

- `packages/protocol` — shared envelope, message, and auth type definitions
- `packages/crypto` — encryption primitives and blob helpers
- `packages/head` — thin relay server (pulse hub + push + auth)
- `packages/tentacle` — CLI bridge, agent adapters, session management
- `packages/arm/ios` — native iOS app and Kraki for Mac (one Xcode project, `project.yml` → XcodeGen)
- `packages/arm/web` — web receiver / PWA
- `packages/monitor` — client diagnostics collector
- `packages/voice-broker` — voice input lease authorizer and the legacy standalone broker
- `packages/tests` — integration coverage

For the threat model, see [`security.md`](./security.md). For the 2026-07-10 pulse outage post-mortem and debugging tools, see [`pulse-outage-postmortem.md`](./pulse-outage-postmortem.md).
