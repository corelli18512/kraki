# Self-Hosting Kraki

Run your own relay instead of using the hosted one at `relay.kraki.chat`. The relay is the npm package
`@kraki/head` (command `kraki-relay`). It forwards end-to-end encrypted messages between your computers
and your phone or browser. It stores user, device and delivery data, but never readable messages or
sessions (see [security.md](./security.md#what-the-relay-stores)).

> **Self-hosting is unsupported and at your own risk.** Before you start:
>
> - With GitHub sign-in, the relay verifies your GitHub token itself, so whoever runs it receives that token (scope `read:user`: your public profile). `kraki` warns about this during setup.
> - Conversations stay end-to-end encrypted, but a relay operator controls which devices are on your account (see [security.md](./security.md)).
> - The iPhone app works with your relay, but its push notifications don't (see [iPhone and Mac](#iphone-and-mac)).

## What you need

- **Node.js 22.14 or newer** on the relay host (22 LTS or 24 LTS; check with `node -v`). The relay's
  database driver (`better-sqlite3` 13) needs Node-API 10. On older Node the relay prints
  `Kraki Head starting...` and then crashes with `Segmentation fault`: that happens on Node 18 (what
  `apt install nodejs` gives on Ubuntu 24.04 and Debian 12), on Node 20, and on 22.0 to 22.13. Install a
  current LTS from [nodejs.org](https://nodejs.org), NodeSource or nvm. (Node 23.6 and later also work,
  but odd-numbered versions aren't supported.)
- **`sqlite3`** (the command-line tool) for backups and for updates with `scripts/deploy-edge-relay.sh`.
  The relay itself doesn't need it, so it's often missing: `sudo apt install sqlite3` on Debian and Ubuntu.
- **For phones and browsers away from home:** a domain name and a TLS certificate. See
  [Put the relay on the internet](#put-the-relay-on-the-internet).
- **On each coding computer:** Kraki's command-line version, `kraki` (`npm i -g @kraki/tentacle` needs
  Node.js 22.13+ or 20.19+, or use the installer from the [README](../README.md#get-kraki)).

## Start the relay

```bash
npx @kraki/head
```

That's enough to try it on one machine. The relay uses `open` auth and listens on `ws://127.0.0.1:4000`,
reachable from this machine only. It keeps its database in `kraki-head.db` in the current directory. That
file holds your users, devices and push tokens, so for anything longer than a test give it a private
directory that already exists: `--db /path/to/private-dir/kraki-head.db`.

To keep `kraki-relay` installed:

- **Node from nvm** (or any Node in your home directory): `npm i -g @kraki/head`, then `kraki-relay`.
- **Node from your OS or NodeSource:** a global install writes to a system directory, so
  `npm i -g @kraki/head` fails with `EACCES` unless you use `sudo`. To install without root, give npm a
  directory in your home:

  ```bash
  npm config set prefix ~/.npm-global
  npm i -g @kraki/head
  export PATH="$HOME/.npm-global/bin:$PATH"   # also add this line to ~/.bashrc or ~/.profile
  kraki-relay
  ```

- **A server that keeps the relay running:** use the layout in
  [Run the relay as a service](#run-the-relay-as-a-service), which `deploy-edge-relay.sh` can update.

Settings are flags or environment variables (`kraki-relay --help` lists them all):

| Flag | Environment variable | Default |
| --- | --- | --- |
| `--port` | `PORT` | `4000` |
| `--host` | `KRAKI_HOST` | `127.0.0.1` for `open` auth without a shared key, otherwise all interfaces |
| `--db` | `DB_PATH` | `kraki-head.db` in the current directory |
| `--auth` | `AUTH_MODE` | `open` (also `apikey`, `github`) |
| `--open-shared-key` | `OPEN_SHARED_KEY` | none. Prefer the variable: command lines are visible in `ps` |
| none | `API_KEY` | none. Required with `--auth apikey` |

## Choose how devices sign in

| Mode | On the relay | On each computer (`kraki`) | Phone, browser, Mac app |
| --- | --- | --- | --- |
| **Shared key** (`open` auth with a key) | `OPEN_SHARED_KEY=<secret>` (`open` is the default mode) | the same secret in `~/.kraki/channel.key` | the computer's QR code or pairing link (`kraki connect`) |
| **API key** | `AUTH_MODE=apikey` and `API_KEY=<secret>` | the secret, given to setup (saved in `~/.kraki/channel.key`) | the computer's QR code or pairing link |
| **GitHub** | `AUTH_MODE=github`, `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET` of your GitHub OAuth App | GitHub sign-in (device code) during setup | the QR code or pairing link, or "Sign in with GitHub" in the web app |

With a shared key or an API key, the relay has exactly one account: everyone with the key shares it. With
GitHub, every GitHub user gets their own account.

**For one person, use the shared key.** It's one secret in one file per computer. Phones and browsers never
need it: they join with the computer's QR code, which carries a one-time pairing token. The setup wizard
picks it without asking. You don't need a GitHub OAuth App, and your GitHub token never reaches the relay.
If the key ever goes missing from the relay's settings, the relay falls back to safe behaviour: it listens
on this machine only, refuses to start on `0.0.0.0`, and refuses sign-ins through a reverse proxy.

The API key mode works the same way for one person. The differences: it listens on all interfaces unless
you set `KRAKI_HOST`, the key is given to `kraki` setup instead of being put in a file, and `API_KEY` is
used exactly as set (no trimming), so keep stray spaces and newlines out of it. Use GitHub mode for a
relay that several people share.

Make the secret long and random (`openssl rand -hex 32`). The relay compares keys in constant time, and
after 5 wrong keys from one IP address it refuses that address for the rest of the minute.

## Reaching the relay from other machines

With `open` auth and no shared key, anyone who can reach the relay joins your account and can drive your computers. So in that mode the relay only listens on loopback, and it refuses to start with a non-loopback `KRAKI_HOST` / `--host` (for example `0.0.0.0`). To serve other machines, pick one:

- **Shared key (open auth).** Make a long random secret and give it to the relay. With a key, the relay listens on all interfaces unless `KRAKI_HOST` is set:

  ```bash
  openssl rand -hex 32                  # prints the key: copy it
  OPEN_SHARED_KEY=<the key> kraki-relay
  ```

  Put the same key in `~/.kraki/channel.key` on each computer **before** running `kraki` there:

  ```bash
  mkdir -p ~/.kraki
  printf '%s\n' '<the key>' > ~/.kraki/channel.key
  chmod 600 ~/.kraki/channel.key
  ```

  ```powershell
  # Windows PowerShell
  New-Item -ItemType Directory -Force "$HOME\.kraki" | Out-Null
  Set-Content -Path "$HOME\.kraki\channel.key" -Value '<the key>' -Encoding ascii
  ```

  Every `open` sign-in and every pairing (QR) request must then carry the key. Computers send it from `channel.key`. Apps join by scanning the computer's QR code. Older `kraki` versions connect with the key, but they can't make QR codes on a keyed relay; update `kraki` for that.
- **GitHub or API-key auth** (`--auth github`, `--auth apikey`). These modes keep listening on all interfaces unless you set `KRAKI_HOST` or `--host`.

Plain `ws://` is unencrypted: over the network, the key and the pairing tokens can be read by anyone on
the path. Use it on your own LAN at most. Anywhere else, put the relay behind TLS (see
[Put the relay on the internet](#put-the-relay-on-the-internet)).

A reverse proxy (nginx, Caddy, …) makes the relay public, even when it runs on the same host and points at `127.0.0.1:4000`. So behind a proxy, always set `OPEN_SHARED_KEY` or use GitHub or API-key auth. Without a key, the relay refuses `open` sign-ins and pairing requests that came through a proxy (they carry `X-Forwarded-For`, `Forwarded` or `X-Real-IP`). A proxy that sends none of these headers looks like a local client, so don't rely on that check: set the key.

## Connect your computers

`kraki` connects to Kraki's relay unless you tell it otherwise during setup. There is no `--relay` option on
plain `kraki`. Choose the relay in one of these two ways.

**The setup wizard.** Set `KRAKI_RELAY_URL` for the first run:

```bash
KRAKI_RELAY_URL=wss://relay.example.com kraki
```

```powershell
# Windows PowerShell
$env:KRAKI_RELAY_URL = "wss://relay.example.com"; kraki
```

The wizard has three steps: **Relay** (confirm the URL; a bare host name means `wss://`), **Set up this
computer** (your coding agents), and **Sign in** with what the relay offers. A shared-key relay shows
`Open (no auth)` and uses `~/.kraki/channel.key`. An API-key relay asks for the key. A GitHub relay
signs you in with a GitHub device code. Kraki then starts in the background and shows a QR code for
your phone.

**Without prompts** (scripts, servers):

```bash
# Shared key: create ~/.kraki/channel.key first (see above)
kraki setup --headless --relay wss://relay.example.com --auth open

# API key: saved in ~/.kraki/channel.key
kraki setup --headless --relay wss://relay.example.com --auth apikey --api-key '<API_KEY of the relay>'

kraki start
```

`kraki setup --headless` saves the setup and prints `{"ok":true,…}`. It doesn't check the key. With a
wrong or missing key, `kraki status` keeps saying `restarting`, and `kraki logs` shows the relay's
refusal (for example `Invalid shared key`). Use the wizard for GitHub mode: it runs the device-code
sign-in.

The relay URL is saved in `~/.kraki/config.json`, so `KRAKI_RELAY_URL` only matters during setup. To move a
computer that's already set up, run `kraki stop`, then one of the setups above (`kraki setup` instead of
`kraki` for the wizard). Phones and browsers then need its new QR code.

Which URL to use:

| Where the relay runs | Relay URL |
| --- | --- |
| On the same computer | `ws://127.0.0.1:4000` |
| On your LAN, with a shared key and no TLS | `ws://192.168.1.10:4000` (the web app can't use this one; see below) |
| Behind a TLS reverse proxy | `wss://relay.example.com` (no port) |

## Connect your phone and browsers

On a computer that's connected to your relay, run `kraki connect`. It shows a QR code;
`kraki connect --url-only` prints the link instead
(`https://app.kraki.chat?relay=wss%3A%2F%2Frelay.example.com&token=…`). The token can be used once,
within 5 minutes. Scan the code with the phone's camera: it opens the iPhone app if it's installed,
and the web app otherwise.

### Web app

The web app at `https://app.kraki.chat` is an https page. Browsers let an https page open `wss://`
connections only, apart from `ws://localhost` / `ws://127.0.0.1` on the same device. So **any relay
that isn't on the browser's own machine needs `wss://` with a trusted certificate.**

With a `ws://` link to another machine, the web app first asks "Connect to a self-hosted server?". Then it
shows "Could not connect to the relay server. Make sure the head is running." The relay is fine: the
browser blocked the connection. The browser console says why, for example
`SecurityError: An insecure WebSocket connection may not be initiated from a page loaded over HTTPS`,
or in Chrome `Mixed Content: … This request has been blocked; this endpoint must be available over WSS`.
To fix it, put the relay behind TLS and pair again with the `wss://` URL.

### iPhone and Mac

The iPhone and Mac apps join your relay with the same QR code or pairing link. They connect directly to
Kraki's relays (`wss://…kraki.chat`) and to a relay on the device itself (`localhost`, `127.0.0.1`).
For any other relay they first ask "Connect to a Self-Hosted Server?". Use `wss://` with a certificate
the device trusts (for example Let's Encrypt): `ws://` sends the sign-in unencrypted. The apps follow
region redirects only to Kraki's relays (see [Multi-region](#multi-region-signup-region-and-test-accounts)).

**iPhone push notifications don't work on a self-hosted relay.** They go through Apple's push service
(APNs), and only a relay holding Kraki's APNs key can send them to the Kraki app (`chat.kraki.ios`).
That key belongs to Kraki's Apple developer account and isn't shared. Your relay accepts the iPhone's push
token, but nothing is ever delivered, even though the app's settings show notifications as on. Open
the app to see new activity. For notifications from your own relay, use the web app with Web Push
([below](#enable-push-notifications)). The `APNS_*` settings are only useful for an app you build and
sign with your own Apple developer account.

## Put the relay on the internet

For phones on mobile data, and for the web app, the relay needs a domain name and TLS. The usual setup is
a reverse proxy on the relay host that handles TLS and forwards the WebSocket to the relay on loopback:

1. Point a DNS record (`A` / `AAAA`) for `relay.example.com` at the server.
2. Make the relay listen on loopback only, and give it a key. In `/etc/kraki/relay.env`
   ([Run the relay as a service](#run-the-relay-as-a-service)), or as environment variables:

   ```bash
   OPEN_SHARED_KEY=<the key>
   KRAKI_HOST=127.0.0.1
   ```

   With a key and without `KRAKI_HOST`, the relay listens on all interfaces, so port 4000 would also be
   open to the internet in plain `ws://`.
3. Set up Caddy or nginx as shown below.
4. Open ports 80 and 443 in the firewall (443 for clients, 80 for the certificate). Keep 4000 closed.
   With `ufw`: `sudo ufw allow OpenSSH`, `sudo ufw allow 80/tcp`, `sudo ufw allow 443/tcp`, then
   `sudo ufw enable`.
5. Use `wss://relay.example.com` (no port) for `kraki` setup. Pairing links then carry the same URL.

**Caddy.** Caddy gets and renews a Let's Encrypt certificate by itself and forwards WebSockets with no
extra settings:

```
# /etc/caddy/Caddyfile
relay.example.com {
	reverse_proxy 127.0.0.1:4000
}
```

Then run `sudo systemctl reload caddy`.

**nginx.** Get a certificate with your usual tool (for example `certbot` with its nginx plugin). nginx
forwards a WebSocket only with the `Upgrade` and `Connection` headers set explicitly. Without them,
clients can't connect at all. The relay pings every 30 seconds; the long timeouts keep nginx from closing
quiet connections:

```nginx
# /etc/nginx/conf.d/kraki-relay.conf
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}

server {
    listen 443 ssl;
    server_name relay.example.com;

    ssl_certificate     /etc/letsencrypt/live/relay.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/relay.example.com/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:4000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_read_timeout 1h;
        proxy_send_timeout 1h;
    }
}
```

Then run `sudo nginx -t` and `sudo systemctl reload nginx`. The relay uses `X-Forwarded-For` from a proxy
on the same host for per-IP limits and logs. Caddy sets it on its own.

**Check it** from another machine:

```bash
curl -s https://relay.example.com/
# {"name":"@kraki/head","version":"…","status":"ok"}
curl -si --http1.1 --max-time 5 -H 'Connection: Upgrade' -H 'Upgrade: websocket' \
  -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' \
  https://relay.example.com/ | head -1
# HTTP/1.1 101 Switching Protocols
```

## Run the relay as a service

On a Linux server, let systemd run the relay: it starts at boot, comes back after a crash, and runs as its
own user instead of root. This is the layout `scripts/deploy-edge-relay.sh` expects, the same one Kraki's
own relays use, so [updates and rollbacks](#updating-a-running-relay) are one command later. Run
everything here with `sudo`.

1. **Node and tools.** Node.js 22.14+ at a fixed path, for example `/usr/bin/node` from NodeSource
   (check with `/usr/bin/node -v`), plus `sqlite3`:

   ```bash
   sudo apt install sqlite3
   ```

   Node from nvm lives in your own home directory, where the relay's user may not be able to read it.

2. **A user for the relay**, with no login shell:

   ```bash
   sudo useradd --system --user-group --home-dir /var/lib/kraki --no-create-home --shell /usr/sbin/nologin kraki
   ```

3. **Settings.** `/etc/kraki/relay.env` holds the secrets. It's owned by root with mode 600; systemd reads
   it before it starts the relay as `kraki`. Keep secrets out of the release directories.

   ```bash
   sudo install -d -m 700 /etc/kraki
   sudo install -m 600 /dev/null /etc/kraki/relay.env
   sudoedit /etc/kraki/relay.env
   ```

   ```bash
   # /etc/kraki/relay.env: one VARIABLE=value per line. Comments go on their own lines,
   # because systemd keeps a "# …" after a value as part of the value.
   OPEN_SHARED_KEY=<output of: openssl rand -hex 32>
   # Behind a reverse proxy on this host. Leave it out to serve your LAN directly.
   KRAKI_HOST=127.0.0.1
   ```

   For the other modes, put `AUTH_MODE=apikey` and `API_KEY=…`, or `AUTH_MODE=github` and the GitHub
   variables, here instead. Optional features (GitHub OAuth, push, multi-region edge config) go here too.

4. **Install a release.** Each version goes into its own directory:

   ```bash
   sudo npm --prefix /opt/kraki-head/releases/0.22.2 install --omit=dev @kraki/head@0.22.2
   ```

5. **The unit, and a drop-in that chooses the release.** The drop-in's `ExecStart` runs one release with an
   absolute node path; `deploy-edge-relay.sh` rewrites it on updates and installs with the `npm` next to
   that node.

   ```ini
   # /etc/systemd/system/kraki-relay.service
   [Unit]
   Description=Kraki relay (@kraki/head)
   Wants=network-online.target
   After=network-online.target

   [Service]
   User=kraki
   Group=kraki
   EnvironmentFile=/etc/kraki/relay.env
   StateDirectory=kraki
   StateDirectoryMode=0700
   UMask=0077
   KillSignal=SIGTERM
   TimeoutStopSec=15
   Restart=always
   RestartSec=5

   [Install]
   WantedBy=multi-user.target
   ```

   ```ini
   # /etc/systemd/system/kraki-relay.service.d/zzz-head-release.conf
   [Service]
   ExecStart=
   ExecStart="/usr/bin/node" "/opt/kraki-head/releases/0.22.2/node_modules/@kraki/head/dist/cli.js" "--port" "4000" "--db" "/var/lib/kraki/kraki-relay.db"
   ```

   - `User=` / `Group=`: the relay doesn't run as root.
   - `StateDirectory=kraki`: systemd creates `/var/lib/kraki`, owned by `kraki` with mode 700, before each
     start. Without it the relay restarts every few seconds with
     `TypeError: Cannot open database because the directory does not exist`.
   - `UMask=0077`: the database files are readable by `kraki` only.
   - `Restart=always`: the relay also comes back when something kills it with a plain `SIGTERM`.
     `Restart=on-failure` leaves it down in that case. `systemctl stop` still stops it.
   - `[Install]`: lets `systemctl enable` start it at boot. Without this section `enable` only prints
     "The unit files have no installation config".

6. **Start it:**

   ```bash
   sudo systemctl daemon-reload
   sudo systemctl enable --now kraki-relay
   systemctl status kraki-relay
   curl -s http://127.0.0.1:4000/health/ready   # {"status":"ready",…}
   ```

   Logs: `journalctl -u kraki-relay` (add `-f` to follow). To cap the journal's size, see
   [Capping journald](#capping-journald).

## Enable GitHub Login for the web app

By default, users connect the web app via QR code pairing from the terminal. You can also enable "Sign in with GitHub":

1. Create a GitHub OAuth App at **GitHub → Settings → Developer settings → OAuth Apps → New OAuth App**
2. Set the **Authorization callback URL** to your web app URL (e.g., `https://your-domain.com` or `http://localhost:3000`)
3. Set the environment variables on your relay server:

```bash
GITHUB_CLIENT_ID=your_client_id \
GITHUB_CLIENT_SECRET=your_client_secret \
kraki-relay --auth github
```

The web app will automatically show a "Sign in with GitHub" button when the relay has OAuth configured. QR pairing continues to work alongside GitHub login.

`kraki` signs in to a GitHub relay with a GitHub device code, using the relay's `GITHUB_CLIENT_ID`. Tick
**Enable Device Flow** in the OAuth App's settings for that. Without `GITHUB_CLIENT_ID`, setup stops with
"This relay offers GitHub sign-in but has no GitHub app configured".

## Enable push notifications

The relay can send push notifications to offline browsers when agents need attention (permissions, questions, turn completions). Notifications are end-to-end encrypted — the relay forwards an opaque blob, and the browser's service worker decrypts it locally.

1. Generate VAPID keys (one-time):

```bash
npx web-push generate-vapid-keys
```

2. Set the environment variables on your relay server:

```bash
VAPID_PUBLIC_KEY=your_public_key \
VAPID_PRIVATE_KEY=your_private_key \
VAPID_EMAIL=mailto:you@example.com \
kraki-relay --push web_push
```

The web app will automatically show a "Push notifications" toggle in Settings when the relay has VAPID configured.

The relay only sends to subscriptions on the browser push services (https on FCM, Mozilla autopush, Apple Web Push or WNS). It refuses other endpoints when they are registered, and drops older stored ones at send time.

This is for browsers, including the web app added to an iPhone's home screen. The iPhone app's
notifications need Kraki's APNs key; see [iPhone and Mac](#iphone-and-mac).

## What still goes to Kraki or others

Your relay carries your sessions, but a few things still go elsewhere:

- **The web app** is served from `app.kraki.chat`, so Kraki's web server sees your IP address when you
  load it. It also loads a font from Google Fonts (`fonts.googleapis.com`, `fonts.gstatic.com`). Kraki
  doesn't ship a packaged web app for you to host; the source is in `packages/arm/web`.
- **Browser push** goes through the browser maker's push service (Google, Mozilla, Apple or Microsoft), end-to-end encrypted.
- **GitHub mode** signs in through `github.com`.
- **`kraki`** checks GitHub and the npm registry for new versions shortly after it starts and then every
  few hours. `kraki update` downloads from there too.
- **The iPhone and Mac apps** come from the App Store or Kraki's downloads, and update from there.

## Local web development

For local web development, put browser-only overrides like `VITE_WS_URL=ws://localhost:4000` in `packages/arm/web/.env.development.local`, not `packages/arm/web/.env`. Vite loads `.env` during production builds too, so using the dev-only filename avoids accidentally baking localhost into a deploy.

## Multi-region: signup region and test accounts

In a multi-region deployment (a main head plus edges joined with `kraki-relay register-edge` / `kraki-relay join`), the main head gives a new account a region once, at its first sign-in, from the country of its IP address. Existing accounts keep theirs. This applies to first sign-ins that reach the main head:

- `kraki setup` and Kraki for Mac's setup, which ask the main head's login API (`/api/login/resolve`) for the account's relay before connecting;
- the web app, iPhone and Mac apps signing in at the main relay (GitHub sign-in or a pairing link of the main relay). The main head assigns the region, registers the device and answers `wrong_region` with the region's relay URL; the apps reconnect there and sign in with the device key they just registered (or, for the Mac app and the CLI, the GitHub token they hold). A GitHub sign-in code is used once, on the main head.

A first sign-in at an edge (a CLI set up with `--relay` of an edge, a pairing link of an edge) gets that edge's region, and test accounts get their configured region.

- China, Hong Kong, Macau and Taiwan → `china`.
- The rest of Asia-Pacific, the Middle East, South and Central Asia, and Oceania → `us` (the legacy code of the Tokyo relay).
- Everything else (the Americas, Europe, Africa) and unknown countries → `DEFAULT_SIGNUP_REGION` (main head env; default `us`), for example `DEFAULT_SIGNUP_REGION=uswest`.

A region is only assigned when it is an enabled region of the main head's regions table (`kraki-relay list-regions`). Otherwise, for example before the edge has joined, the account gets the main head's own `REGION`, as before. The country comes from ip-api.com (free tier, plain HTTP, 45 lookups a minute, 3 s timeout); when the lookup fails the account also gets the main head's `REGION`, not `DEFAULT_SIGNUP_REGION`. While the main head's region is the only enabled one, no lookup is made.

The iPhone and Mac apps only follow a `wrong_region` redirect to a `wss://` relay under `kraki.chat`. With your own domains, new iPhone/Mac users whose country maps to another region than the main head's cannot finish their first sign-in at the main relay; have them use a pairing link of their region's relay, or keep a single region.

### Operator test accounts

`TEST_ACCOUNTS` (main head env only; off when unset) adds QA accounts that sign in without GitHub, each pinned to a region. Use them to check sign-in, sessions and voice in each region with the released apps and CLI:

```bash
# One token per account. Keep the token in a password manager; only its hash goes on the relay.
TOKEN=$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')
HASH=$(printf %s "$TOKEN" | shasum -a 256 | cut -d' ' -f1)   # sha256sum on Linux
echo "$TOKEN"; echo "$HASH"
```

```bash
# /etc/kraki/relay.env on the main head
TEST_ACCOUNTS=[{"login":"qa-uswest","region":"uswest","tokenSha256":"<HASH>"},{"login":"qa-us","region":"us","tokenSha256":"<HASH2>"}]
```

- Logins must start with `qa-` (lowercase letters, digits, dashes). The account's user id is `test:<login>` and its provider `test`, so it can't collide with a GitHub account. The relay refuses to start with a malformed list.
- The account gets the configured region on its first sign-in, whatever the IP; after that it keeps it, like any account. The region must be enabled in the regions table, or the first sign-in is refused.
- Test accounts are not offered in sign-in options (`/api/config`, `auth_info`). Tokens are compared by hash in constant time and never logged. Wrong tokens are throttled per IP (5 per minute) and counted (`/internal/metrics`: `auth.testAccount.ok` / `auth.testAccount.fail`) on `/api/test-login`, and on `apikey` sign-ins (WebSocket, through an edge, `/api/login/resolve`) as long as the main head has no `apikey` auth mode; with `AUTH_MODE` including `apikey`, a key that is not a test token goes to the API key check, which has its own per-IP throttle.
- `/api/test-login` needs pairing on (the default) and returns `pairing_disabled` otherwise. `TEST_LOGIN_APP_URL` must be an `https` URL without a query or fragment; with `TEST_ACCOUNTS` set, the relay refuses to start otherwise.
- A test account is deleted from an app like any other account; signing in again with the token creates it afresh.

Sign in with the released apps (no client changes):

- **Web app, iPhone, Mac**: ask the main head for a one-time pairing link (valid 5 minutes) and open it, or show it as a QR code and scan it:

  ```bash
  curl -s https://<main head>/api/test-login -H 'Content-Type: application/json' -d "{\"token\":\"$TOKEN\"}"
  # {"ok":true,"userId":"test:qa-uswest","region":"uswest","relayUrl":"wss://…","pairingToken":"pt_…","pairingUrl":"https://app.kraki.chat?relay=…&token=pt_…",…}
  ```

  The link opens the web app (`TEST_LOGIN_APP_URL`, default `https://app.kraki.chat`) against the account's region relay.
- **CLI**: set the computer up with the token as an API key, against the account's region relay:

  ```bash
  kraki setup --headless --relay wss://<region relay> --auth apikey --api-key "$TOKEN"
  ```

  then `kraki start`. This replaces the computer's Kraki setup, so use a dedicated machine or user. `kraki connect` there shows pairing QR codes for the test account.

On an edge `TEST_ACCOUNTS` and `DEFAULT_SIGNUP_REGION` are ignored (with a warning): edges ask the main head.

## Updating a running relay

When you're hosting `@kraki/head` long-term as a systemd service, `scripts/deploy-edge-relay.sh` updates it and rolls it back safely. It is what Kraki's own relays use.

### One-time setup

The script expects the layout from [Run the relay as a service](#run-the-relay-as-a-service):

- `/etc/kraki/relay.env` is the canonical config, `chmod 600` and owned by root, referenced from the unit's `EnvironmentFile=`. Keep secrets out of the release directories.
- Each release is its own `npm --prefix` install under `/opt/kraki-head/releases/<version>`.
- The base unit `/etc/systemd/system/kraki-relay.service`, and the drop-in `/etc/systemd/system/kraki-relay.service.d/zzz-head-release.conf` whose `ExecStart` runs one release with an absolute node path (the script installs with the `npm` next to that node).
- `systemctl`, `curl`, `flock` and `sqlite3` on the host. Without `sqlite3` the script stops before it changes anything, with `missing required tool: sqlite3`: install it with `sudo apt install sqlite3`.

The relay listens on `<port>` (4000 when the drop-in has no `--port`) on the address `KRAKI_HOST` sets: `127.0.0.1` behind a reverse proxy on the same host (see [Put the relay on the internet](#put-the-relay-on-the-internet)).

### Deploying a new version

Run on the relay host, as root:

```bash
sudo KRAKI_PUBLIC_URL=https://<your relay> bash scripts/deploy-edge-relay.sh <version>   # e.g. 0.22.0
# or from your machine, without a checkout on the host:
ssh <host> 'sudo KRAKI_PUBLIC_URL=https://<your relay> bash -s <version>' < scripts/deploy-edge-relay.sh
```

Put `KRAKI_PUBLIC_URL` (and `NPM_REGISTRY`, if you use it) after `sudo`, as above: sudo's default `env_reset` drops variables set before it, and the public check would be skipped without a word.

It:

1. Reads the running release, node and database from the drop-in, and refuses a host without this layout.
2. Takes a WAL-safe snapshot of the live DB (`sqlite3 .backup`) to `/opt/kraki-head/backups/head-pre-<version>-<timestamp>.db`, checks it with `PRAGMA integrity_check`, and saves the current drop-in as `/opt/kraki-head/backups/zzz-head-release.conf.<previous version>`.
3. Installs `@kraki/head@<version>` into `/opt/kraki-head/releases/<version>` with `npm --prefix`, checks the installed version and that `better-sqlite3` loads under the unit's node. The previous release directory stays.
4. Points the drop-in's `ExecStart` at the new release, tells `/usr/local/bin/kraki-watch` (if installed) about the planned restart, then `systemctl daemon-reload` and `systemctl restart kraki-relay`.
5. Verifies that the service is active, that `http://127.0.0.1:<port>/` reports the new version, and that a WebSocket upgrade gets `101`. With `KRAKI_PUBLIC_URL=https://<your relay>` it also checks the version and the upgrade through the proxy. Head's `/` reports its version; it is not a readiness check (that is `/health/ready`, which the script doesn't use: it answers 503 on a relay without push providers).
6. If the restart or any check fails, or the script gets `SIGHUP`, `SIGINT`, `SIGTERM` or `SIGPIPE` before the check passes (for example, the ssh session drops), restores the previous drop-in and restarts. After a failed check it also verifies the previous version. It doesn't restore the database: if the new version changed the schema (`PRAGMA user_version`), it says so and names the snapshot.

Nothing on the service changes until the snapshot, the integrity check and the install have succeeded. Only one deploy or rollback runs at a time on a host: a second one stops at once (`flock` on `/opt/kraki-head/backups/.deploy.lock`).

The script pins `npm install` to `https://registry.npmjs.org` so it doesn't see stale versions from mirrors (e.g. `registry.npmmirror.com`, common on Chinese edge hosts, can lag the upstream registry by hours). Override via `NPM_REGISTRY=...` if you need to install from a different source.

### Rolling back

```bash
sudo KRAKI_PUBLIC_URL=https://<your relay> bash scripts/deploy-edge-relay.sh rollback <version>   # e.g. 0.21.0
```

Switches back to the saved drop-in of a release that is still installed, restarts and verifies it the same way. The drop-in it replaces is saved too, so you can roll forward again with `rollback <newer version>`. Without a saved drop-in for that version it lists the saved ones.

`scripts/deploy-edge-relay.test.mjs` runs the script against a fake root (`KRAKI_DEPLOY_ROOT`) with fake `systemctl`, `curl`, `sqlite3` and `npm` (and a `flock` shim on machines without one); CI runs it and `shellcheck` on every change. Never set `KRAKI_DEPLOY_ROOT` on a relay.

### Daily database backups

Backup scheduling, retention, off-site storage and notification delivery belong
to the operator's infrastructure, not the product build. The previously bundled
personal backup/monitoring tools are maintained separately; Kraki does not install
or schedule them. See [the operations boundary](operations-boundary.md).

Use SQLite's online backup API or `sqlite3 .backup` for a consistent snapshot of
the running database; do not copy only the main file while WAL writes are active.
Run `PRAGMA integrity_check` on each snapshot before accepting it. Keep snapshots
and configuration backups private, enforce a retention policy, verify off-site
copies and periodically restore into an isolated test environment. An upgrade
snapshot does not replace scheduled backups. Never overwrite a live database
with an older snapshot as part of a code rollback.

For example, with the `sqlite3` tool (`sudo apt install sqlite3`) and the
service layout above:

```bash
sudo install -d -m 700 /root/kraki-backups
sudo sqlite3 /var/lib/kraki/kraki-relay.db ".backup '/root/kraki-backups/kraki-relay-$(date +%F).db'"
sudo sqlite3 "/root/kraki-backups/kraki-relay-$(date +%F).db" 'PRAGMA integrity_check'   # ok
```

### Capping journald

If you're seeing the relay's journal grow without bound, cap it system-wide:

```ini
# /etc/systemd/journald.conf
SystemMaxUse=200M
SystemMaxFileSize=50M
MaxRetentionSec=2week
```

Then `sudo systemctl restart systemd-journald`. This only affects log writes and does not disturb the relay process.
