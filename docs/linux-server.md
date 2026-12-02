# Keep Kraki running on a Linux server

On macOS and Windows, Kraki starts again when you log in. On Linux it doesn't start by itself: after a
reboot, the server stays offline on your phone until someone runs `kraki start` again. On a server you
reach over SSH, let systemd start it instead. Only the `loginctl` command below needs root.

## Before you start

- Install Kraki and set it up once in an SSH session: `npm i -g @kraki/tentacle` (needs Node.js 22.13+
  or 20.19+), then `kraki`. Sign in, check that `kraki agents` lists your coding agents, and connect
  your phone.
- Stop the Kraki you started by hand: `kraki stop`. systemd starts its own.

## 1. Create a user service

Run this in the same shell you use for your agents (where `kraki agents` finds them). It writes the
unit file with that shell's `PATH` and the full path of `kraki`:

```bash
mkdir -p ~/.config/systemd/user
cat > ~/.config/systemd/user/kraki.service <<EOF
[Unit]
Description=Kraki

[Service]
Type=forking
Environment="PATH=$PATH"
ExecStart=$(command -v kraki) start
ExecStop=$(command -v kraki) stop
Restart=on-failure

[Install]
WantedBy=default.target
EOF
systemctl --user daemon-reload
systemctl --user enable --now kraki
```

### Why the PATH line matters

A systemd service doesn't read `~/.bashrc` or `~/.profile`, so it only has a short system `PATH`.
Node and agents installed with nvm, or in `~/.local/bin` or `~/.npm-global/bin`, aren't on it. Without
the `Environment="PATH=…"` line, Kraki starts and connects, but finds no coding agent, and your phone
says there is no coding agent on this computer.

Run the block above again after you install an agent somewhere new or switch Node with nvm, so the
unit gets the new `PATH`.

## 2. Keep it running when you're logged out

User services normally stop when your last SSH session ends and don't start until you log in. Turn on
lingering so yours start at boot:

```bash
sudo loginctl enable-linger "$USER"
```

## 3. Check it

```bash
systemctl --user status kraki   # active (running)
kraki status                    # running, connected
```

Reboot the server once (`sudo reboot`): within a few seconds of booting it should show as online on
your phone again, without logging in.

## Everyday use

- Use `systemctl --user restart kraki` and `systemctl --user stop kraki` instead of `kraki restart` and
  `kraki stop`, so systemd keeps track of Kraki.
- Logs: `kraki logs`. Kraki's own start output is in `journalctl --user -u kraki`.
- `kraki start` doesn't show a connect code when it runs without a terminal (as here), so the code
  doesn't end up in the journal. To connect another phone or browser, run `kraki connect` in an SSH session.
- To remove the service: `systemctl --user disable --now kraki`, then
  `rm ~/.config/systemd/user/kraki.service`.
