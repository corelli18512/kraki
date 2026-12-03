<p align="center">
  <a href="https://github.com/corelli18512/kraki">
    <img src="https://raw.githubusercontent.com/corelli18512/kraki/main/logo.png" alt="Kraki" width="140">
  </a>
</p>

<p align="center">
  <a href="https://github.com/corelli18512/kraki">GitHub repository</a>
</p>

# Kraki

CLI bridge that connects your coding machine to Kraki.

> Preview: Kraki is still early-stage. Expect breaking changes while the core flows stabilize.

Kraki runs next to your coding agent, connects to a relay, and lets you watch and steer sessions from your phone or another device.

It works with Claude Code, Codex, GitHub Copilot and Pi.

## Install

```bash
# macOS / Linux
curl -fsSL https://app.kraki.chat/install.sh | bash

# Windows (PowerShell)
irm https://app.kraki.chat/install.ps1 | iex

# or with npm (all platforms; needs Node.js 22.13+ or 20.19+)
npm i -g @kraki/tentacle
kraki
```

On a Linux server: [Keep Kraki running on a Linux server](https://github.com/corelli18512/kraki/blob/main/docs/linux-server.md).

Or [download the binary manually](https://github.com/corelli18512/kraki/releases/latest).

## Requirements

- At least one supported coding agent on the coding machine: Claude Code, Codex, GitHub Copilot CLI or Pi
  (`kraki agents` checks them)
- For the npm install: Node.js 22.13+ or 20.19+
- A phone, Mac or browser to use Kraki from: the iPhone app, Kraki for Mac, or the web app

## Quick start

1. Download and run the binary
2. Follow the setup prompts in the terminal
3. By default it connects to the hosted relay
4. Scan the QR code or open the web app to connect your browser or phone

The hosted web app lives at:

- `https://app.kraki.chat`

## What tentacle handles

Beyond bridging agent events, tentacle is responsible for several things that used to live on the relay:

- **Sequence numbers and timestamps** — assigned locally by tentacle, not by the relay
- **Message buffering** — tentacle buffers messages and handles replay when devices reconnect
- **Session lifecycle** — session create, update, and close are managed here
- **Auto-approval** — tools on a local allowed list are approved automatically without user interaction
- **Encryption** — all outgoing messages are encrypted before leaving the machine
- **Attachment storage** — image bytes produced by the agent are stored content-addressed on disk and streamed to receivers in chunks, not embedded inline in messages
- **Kraki MCP server** — a loopback HTTP server exposing tools the agent can call to surface images (`kraki-show_image`) and similar artifacts to user-facing devices

The relay is a thin forwarder. Tentacle and the frontend own the application logic.

## Useful commands

```bash
kraki          # start the tentacle / setup flow
kraki status   # show daemon + relay status
kraki connect  # generate a fresh QR code / pairing link
kraki stop     # stop the local daemon
```

## Use your own relay

Start a relay with `@kraki/head` (needs Node.js 22.14 or newer):

```bash
npx @kraki/head

# or
npm i -g @kraki/head
kraki-relay
```

Then point `kraki` at it during setup. There is no `--relay` option on plain `kraki`; use the setup wizard:

```bash
KRAKI_RELAY_URL=ws://127.0.0.1:4000 kraki
```

```powershell
# Windows PowerShell
$env:KRAKI_RELAY_URL = "ws://127.0.0.1:4000"; kraki
```

or set it up without prompts, then start it:

```bash
kraki setup --headless --relay wss://relay.example.com --auth open      # shared key in ~/.kraki/channel.key
kraki setup --headless --relay wss://relay.example.com --auth apikey --api-key '<API_KEY of the relay>'
kraki start
```

`--auth` must match the relay: `open` (with `OPEN_SHARED_KEY` on the relay, put the same key in
`~/.kraki/channel.key` first), `apikey` or `github` (use the wizard for GitHub sign-in). The relay URL is
saved in `~/.kraki/config.json`; to move a computer that's already set up, run `kraki stop` first, and
`kraki setup` instead of `kraki` for the wizard. See the [self-hosting guide](https://github.com/corelli18512/kraki/blob/main/docs/self-hosting.md#connect-your-computers)
for sign-in modes, TLS (the web app needs `wss://` for a relay on another machine) and phones.

## Links

- Main docs: `https://github.com/corelli18512/kraki/blob/main/README.md`
- Security model: `https://github.com/corelli18512/kraki/blob/main/SECURITY.md`
