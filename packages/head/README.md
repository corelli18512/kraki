<p align="center">
  <a href="https://github.com/corelli18512/kraki">
    <img src="https://raw.githubusercontent.com/corelli18512/kraki/main/logo.png" alt="Kraki" width="140">
  </a>
</p>

<p align="center">
  <a href="https://github.com/corelli18512/kraki">GitHub repository</a>
</p>

# @kraki/head

Thin encrypted relay that forwards messages between tentacles and apps.

> Preview: `@kraki/head` is still early-stage. Expect breaking changes while the hosted and self-hosted flows stabilize.

Use `@kraki/head` when you want to self-host the Kraki relay instead of using the hosted default. The
[self-hosting guide](https://github.com/corelli18512/kraki/blob/main/docs/self-hosting.md) covers the whole setup: connecting your computers, sign-in modes, TLS and a
reverse proxy, and running it as a systemd service.

## Requirements

- **Node.js 22.14 or newer** (22 LTS or 24 LTS). The database driver (`better-sqlite3` 13) needs
  Node-API 10: on Node 18 (Ubuntu's and Debian's own `nodejs` package), Node 20 or 22.0–22.13 the relay
  crashes with `Segmentation fault` right after `Kraki Head starting...`.
- `sqlite3` (the command-line tool) for backups and for the update script.

## Install

Run it once with `npx`:

```bash
npx @kraki/head
```

Or install it globally:

```bash
npm i -g @kraki/head
kraki-relay
```

With Node from your OS or NodeSource, `npm i -g` needs `sudo` (otherwise it fails with `EACCES`). To
install without root, use nvm, or set a user prefix first: `npm config set prefix ~/.npm-global`, then add
`~/.npm-global/bin` to your `PATH`.

## Quick start

Start a local relay:

```bash
npx @kraki/head
```

By default the relay uses `open` auth, listens on `ws://127.0.0.1:4000` (this machine only) and stores user, device and push-token data in `kraki-head.db` in the current directory. For anything longer than a test, put the database in a private directory that already exists: `--db /path/to/private-dir/kraki-head.db`.

`open` auth without a shared key refuses to listen on a non-loopback `KRAKI_HOST` / `--host`, because anyone who reached it could drive your computers. It also refuses `open` sign-ins and pairing requests that came through a reverse proxy. To accept other machines, or to run behind a proxy, set `OPEN_SHARED_KEY` (computers send it from `~/.kraki/channel.key`) or use `--auth github` / `--auth apikey` (with the key in `API_KEY`). See the [self-hosting guide](https://github.com/corelli18512/kraki/blob/main/docs/self-hosting.md#reaching-the-relay-from-other-machines).

For one person, a shared key is the simplest choice:

```bash
openssl rand -hex 32                     # prints the key: copy it
OPEN_SHARED_KEY=<the key> kraki-relay    # listens on all interfaces once a key is set
```

On each computer, put the same key in `~/.kraki/channel.key` (`chmod 600`), then point `kraki` at the relay:

```bash
KRAKI_RELAY_URL=ws://<relay host>:4000 kraki
# or without prompts:
kraki setup --headless --relay ws://<relay host>:4000 --auth open
kraki start
```

Then `kraki connect` shows a QR code for your phone or browser. The web app (`https://app.kraki.chat`) can
only reach a relay on another machine over `wss://`, so for phones and browsers put the relay behind a
TLS reverse proxy and use `wss://relay.example.com`. The iPhone app works with your relay, but its push
notifications don't: they need Kraki's APNs key. See the [self-hosting guide](https://github.com/corelli18512/kraki/blob/main/docs/self-hosting.md#connect-your-phone-and-browsers).

Enable GitHub login for the web app:

```bash
GITHUB_CLIENT_ID=your_client_id \
GITHUB_CLIENT_SECRET=your_client_secret \
npx @kraki/head --auth github
```

## What the relay does

The relay has three jobs:

1. **Authenticate** — verify device identity on connect
2. **Forward blobs** — route unicast and broadcast envelopes to the right WebSocket connections
3. **Track identity** — maintain users and devices tables

It stores no messages, no sessions, and no content. All message bodies are encrypted blobs that the relay cannot read.

## Diagnostic log collection is a separate service

Client diagnostic metadata is collected by [`@kraki/monitor`](https://github.com/corelli18512/kraki/blob/main/packages/monitor/README.md),
not this relay. Route `/api/diag/v1/*` to the independent collector (default
loopback port 4011). Head returns 404 for these paths and no longer embeds a
collector when `KRAKI_DIAG_DIR` is set. Existing embedded-mode deployments must
move that route to Monitor before upgrading Head; independent `kraki-diag`
deployments do not require a Head restart. See Monitor's migration instructions.

## Health and metrics

- `GET /` — liveness: `{"name":"@kraki/head","version":…,"status":"ok"}` while the process runs.
- `GET /health/ready` — readiness: `200 {"status":"ready"}` only when the database
  answers a query, the 30 s health tick is running (event loop not stuck) and every
  push provider in `PUSH_PROVIDERS` loaded; otherwise `503 {"status":"not_ready","checks":…}`
  naming the failed check. Point uptime monitors here.
- `GET /internal/metrics` — counters and timings for independently managed
  host monitoring: connections, auth ok/failed by code,
  pulse frames and bytes in/out, forwarded messages, push sent/failed, account API
  requests, and how long the relay takes to handle one frame (histogram). Counts only: no device, user, IP
  or payload data. Answers **direct loopback requests only**; anything that came
  through a reverse proxy (any forwarding header) or from another address gets 404.
- The log carries a `health` line (connections, memory, durable rows, event-loop
  delay `evlLagMs` p99 / `evlMaxMs` beyond the 20 ms sampling interval, `upSec`, and
  on the account service `apiReq` / `apiErr` since the previous line). It is sampled
  every 30 s and logged when connections, endpoints, durable rows or RSS (±10 MB)
  change or the loop stalled ≥ 100 ms, otherwise every 5 minutes.
- The account service logs one `Account API request` line per request (status,
  `ms`, caller, device) under the `X-Kraki-Request-Id` an edge sends and logs with
  its own outcome.

## Useful options

```bash
kraki-relay --port 8080
OPEN_SHARED_KEY=<secret> kraki-relay --host 0.0.0.0
kraki-relay --db /path/to/kraki-head.db
kraki-relay --auth open
kraki-relay --auth github
API_KEY=<secret> kraki-relay --auth apikey
kraki-relay --log debug
```

Every option also has an environment variable (`PORT`, `KRAKI_HOST`, `DB_PATH`, `AUTH_MODE`,
`OPEN_SHARED_KEY`; `API_KEY` is environment-only). `kraki-relay --help` lists them all.

## Auth methods

The relay supports multiple authentication methods as a discriminated union: `github_token`, `github_oauth`, `pairing`, `challenge`, `apikey`, and `open`.

## Package naming

- `@kraki/head` installs the `kraki-relay` CLI
- `@kraki/tentacle` installs the `kraki` CLI

## Links

- Main docs: `https://github.com/corelli18512/kraki/blob/main/README.md`
- Security model: `https://github.com/corelli18512/kraki/blob/main/SECURITY.md`
