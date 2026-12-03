// The Kraki built into Kraki for Windows: the same tentacle binary as the CLI
// (`kraki.exe`, shipped in resources\kraki), driven through its machine
// interfaces exactly like Kraki for Mac drives its helper:
//   kraki setup --json [--oauth]   first-time GitHub sign-in + relay + config
//   kraki agents --json            which coding agents can run here
//   kraki status --json            daemon / owner / relay state
// The app owns the daemon (managed-by.json, by "kraki-windows"): it starts it
// now and at every login (HKCU Run, through conhost --headless so no console
// appears), and a separately installed CLI then defers to it.
const i18n = require('./i18n.cjs');
const { execFile, spawn } = require('node:child_process');
const { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const OWNER = 'kraki-windows';
const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
/** The CLI's own login entry (packages/tentacle/src/windows-autostart.ts). */
const CLI_RUN_VALUE = 'Kraki';
const APP_RUN_VALUE = 'Kraki Background';

function krakiHome() {
  return process.env.KRAKI_HOME || path.join(os.homedir(), '.kraki');
}

/** The bundled binary (packaged), or an override for development. */
function binaryPath(resourcesPath) {
  if (process.env.KRAKI_DESKTOP_TENTACLE) return process.env.KRAKI_DESKTOP_TENTACLE;
  const exe = process.platform === 'win32' ? 'kraki.exe' : 'kraki';
  return path.join(resourcesPath, 'kraki', exe);
}

/** The PATH value in `reg query … /v Path` output (REG_EXPAND_SZ expanded), or ''. */
function parseRegistryPath(out) {
  const m = /\s+Path\s+REG_(?:EXPAND_)?SZ\s+(.*)/i.exec(String(out ?? ''));
  return m ? m[1].trim().replace(/%([^%]+)%/g, (all, name) => process.env[name] ?? all) : '';
}

/** Join PATH lists, dropping blanks and repeats (case-insensitive, trailing \ ignored). */
function mergePath(...lists) {
  const seen = new Set();
  return lists.join(';').split(';').map((p) => p.trim()).filter(Boolean)
    .filter((p) => { const k = p.toLowerCase().replace(/\\+$/, ''); if (seen.has(k)) return false; seen.add(k); return true; })
    .join(';');
}

/**
 * PATH as a new process would get it now: this process's PATH plus whatever
 * the system and user PATH in the registry gained since the app started
 * (an agent, Node or Git installed while Kraki is open). Windows' version of
 * Kraki for Mac reading the login shell's environment.
 *
 * Read asynchronously and cached: `reg query` used to run synchronously for
 * every child process (each status poll), blocking the app's main process and
 * with it the window, which then missed or delayed clicks.
 */
const SYSTEM_ENV_KEY = 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment';
const USER_ENV_KEY = 'HKCU\\Environment';
const pathCache = { registry: '', at: 0, pending: null };
const PATH_CACHE_MS = 15_000;

function refreshRegistryPath() {
  if (process.platform !== 'win32') return Promise.resolve();
  if (!pathCache.pending) {
    pathCache.pending = Promise.all([reg(['query', SYSTEM_ENV_KEY, '/v', 'Path']), reg(['query', USER_ENV_KEY, '/v', 'Path'])])
      .then(([system, user]) => { pathCache.registry = mergePath(parseRegistryPath(system), parseRegistryPath(user)); pathCache.at = Date.now(); })
      .finally(() => { pathCache.pending = null; });
  }
  return pathCache.pending;
}

function currentPath(own) {
  if (process.platform !== 'win32') return own;
  if (Date.now() - pathCache.at > PATH_CACHE_MS) void refreshRegistryPath();
  return mergePath(own, pathCache.registry);
}

/** Environment for every tentacle child: never inherit a supervisor's marks. */
function childEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  delete env.KRAKI_SUPERVISED;
  delete env.ELECTRON_RUN_AS_NODE;
  const pathKey = Object.keys(env).find((k) => k.toLowerCase() === 'path') ?? 'Path';
  const value = currentPath(env[pathKey] ?? '');
  for (const k of Object.keys(env)) if (k.toLowerCase() === 'path') delete env[k];
  env.Path = value;
  return env;
}

function runJson(bin, args, timeoutMs = 20_000) {
  return new Promise((resolve) => {
    execFile(bin, args, { env: childEnv(), windowsHide: true, timeout: timeoutMs, maxBuffer: 4 << 20 }, (err, stdout) => {
      const line = String(stdout || '').trim().split(/\r?\n/).filter(Boolean).pop();
      try { resolve(line ? JSON.parse(line) : { ok: false, error: err?.message ?? 'no output' }); } catch {
        resolve({ ok: false, error: err?.message ?? 'bad output' });
      }
    });
  });
}

/** Run an NDJSON command, forwarding each event; returns the child. */
function streamNdjson(bin, args, onEvent, onExit) {
  const child = spawn(bin, args, { env: childEnv(), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  let buffer = '';
  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    let nl;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      try { onEvent(JSON.parse(line)); } catch { /* not an event */ }
    }
  });
  let stderr = '';
  child.stderr.on('data', (c) => { stderr = (stderr + c.toString('utf8')).slice(-4000); });
  child.on('error', (err) => onExit(-1, err.message));
  child.on('close', (code) => onExit(code ?? -1, stderr));
  return child;
}

function reg(args) {
  return new Promise((resolve) => {
    execFile('reg', args, { windowsHide: true }, (err, stdout) => resolve(err ? null : String(stdout)));
  });
}

/** When this computer started (ms since epoch). */
function bootTime(now = Date.now(), uptimeSeconds = os.uptime()) {
  return now - uptimeSeconds * 1000;
}

/**
 * The daemon's PID as recorded in daemon.pid / status.json, or null when the
 * record predates this boot: Windows reuses PIDs, so after a restart the old
 * number may belong to another process (seen: msedgewebview2), and the app
 * then thought Kraki was running and never started it at login.
 */
function recordedPid(home, boot = bootTime()) {
  const fresh = (file) => { try { return statSync(file).mtimeMs >= boot - 5000; } catch { return false; } };
  const pidFile = path.join(home, 'daemon.pid');
  const statusFile = path.join(home, 'status.json');
  const fromPid = fresh(pidFile) ? Number(readFileSafe(pidFile)) : 0;
  if (fromPid) return fromPid;
  const status = fresh(statusFile) ? readJson(statusFile) : null;
  return Number(status?.pid) || null;
}

/**
 * PIDs of the daemon processes of `bin` in `<pid>|<path>|<command line>`
 * lines (Win32_Process): `__daemon-worker` supervisors and workers, not
 * `kraki status` and friends, and not another install's kraki.exe.
 */
function daemonPidsIn(output, bin) {
  const same = (a, b) => path.win32.normalize(a).toLowerCase() === path.win32.normalize(b).toLowerCase();
  const pids = [];
  for (const line of String(output).split(/\r?\n/)) {
    const [pid, exe, ...rest] = line.split('|');
    const command = rest.join('|');
    if (!exe || !/(?:^|\s)__daemon-worker(?:\s|$)/.test(command) || !same(exe.trim(), bin)) continue;
    const n = Number(pid);
    if (Number.isInteger(n) && n > 0) pids.push(n);
  }
  return pids;
}

/**
 * The daemon lock (packages/tentacle daemon-lock.ts) as `{ text, pid }`, or
 * null when there is none or it predates this boot.
 */
function daemonLockHolder(home, boot = bootTime()) {
  const file = path.join(home, 'daemon.lock');
  try { if (statSync(file).mtimeMs < boot - 5000) return null; } catch { return null; }
  const text = readFileSafe(file);
  const m = /^(\d+)\.[A-Za-z0-9-]+$/.exec(text);
  return m ? { text, pid: Number(m[1]) } : null;
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

function readFileSafe(file) {
  try { return readFileSync(file, 'utf8').trim(); } catch { return ''; }
}

/** Kraki's own relays (wss://relay.kraki.chat and its regions), as the
 *  web app's isOfficialRelay: setup finds the right one by itself. */
function isOfficialRelay(relay) {
  try {
    const url = new URL(relay);
    return url.protocol === 'wss:' && /(^|\.)kraki\.chat$/i.test(url.hostname);
  } catch { return false; }
}

function readJson(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
}

class BuiltInKraki {
  /** @param {{ resourcesPath: string, appPath: string, appVersion: string }} opts */
  constructor(opts) {
    this.bin = binaryPath(opts.resourcesPath);
    this.appPath = opts.appPath;
    this.appVersion = opts.appVersion;
    /** @type {import('node:child_process').ChildProcess | null} */
    this.setupChild = null;
    /** disable() calls so far: an enable() or start() begun before the
     *  latest one is cancelled (see disable). */
    this.stops = 0;
    /** The running disable(), which a later enable() waits for. */
    this.disabling = null;
  }

  /**
   * One run of `fn` at a time: callers share it. A run begun before the
   * latest disable() is not shared: it is being cancelled.
   */
  singleFlight(key, fn) {
    const stops = this.stops;
    if (this[key]?.stops === stops) return this[key].done;
    const done = fn(stops).finally(() => { if (this[key]?.done === done) this[key] = null; });
    this[key] = { stops, done };
    return done;
  }

  available() { return existsSync(this.bin); }

  home() { return krakiHome(); }

  marker() {
    const m = readJson(path.join(krakiHome(), 'managed-by.json'));
    return m && m.by === OWNER ? m : null;
  }

  /**
   * Everything the onboarding / Settings → This PC need, in one call. One
   * check at a time: the window, Settings and start() all poll this, and each
   * check runs `kraki status --json`; on a busy PC those took longer than the
   * 3 s between polls and piled up (QA 2026-12 p2 F1: dozens at once).
   * Callers during a check share its answer.
   *
   * `maxAgeMs`: the last answer will do if it is no older, unless the PC is
   * going online or offline. While nobody looks at the window its polls ran
   * a check back to back, ~19 a minute, keeping a PC busy (QA win-retest N2).
   */
  state({ maxAgeMs = 0 } = {}) {
    const last = this.lastState;
    const changing = this.enabling || this.starting || this.disabling;
    if (maxAgeMs > 0 && last && !changing && Date.now() - last.at <= maxAgeMs) return Promise.resolve(last.value);
    if (!this.stateInFlight) {
      // disable() drops a check begun before it; that check must not then
      // clear the one after it.
      const check = this.readState().then((value) => {
        if (this.stateInFlight === check) this.lastState = { at: Date.now(), value };
        return value;
      }).finally(() => { if (this.stateInFlight === check) this.stateInFlight = null; });
      this.stateInFlight = check;
    }
    return this.stateInFlight;
  }

  async readState() {
    const home = krakiHome();
    const config = readJson(path.join(home, 'config.json'));
    const status = this.available() ? await runJson(this.bin, ['status', '--json']) : null;
    const cliLogin = process.platform === 'win32'
      ? !!(await reg(['query', RUN_KEY, '/v', CLI_RUN_VALUE]))
      : false;
    const daemon = status?.daemon ?? {};
    const owned = !!this.marker();
    return {
      available: this.available(),
      binary: this.bin,
      home,
      version: status?.version ?? null,
      configured: !!config,
      signedIn: existsSync(path.join(home, 'github-token')),
      // How the built-in Kraki signs in (`github_token`, `apikey`, `open`):
      // the window explains when it cannot use that sign-in.
      authMethod: config?.authMethod ?? null,
      deviceName: config?.device?.name ?? os.hostname(),
      deviceId: config?.device?.id ?? null,
      relay: config?.relay ?? null,
      owned,
      running: !!daemon.running,
      relayState: daemon.relayState ?? null,
      pid: daemon.pid ?? null,
      // A daemon this app does not own: the standalone CLI.
      cliDaemon: !!daemon.running && !owned,
      cliLogin,
    };
  }

  /**
   * Credentials the app itself signs in with: always the built-in Kraki's
   * own, so the window is the same account as the daemon. `method` is how
   * the token is sent (`github_token`, or `apikey` for a relay that signs
   * in with an API key, which the daemon keeps in channel.key).
   */
  credentials() {
    const home = krakiHome();
    const config = readJson(path.join(home, 'config.json'));
    if (!config?.relay) return null;
    // A self-hosted relay without accounts (`--auth open`) needs no token.
    if (config.authMethod === 'open') return { relay: config.relay, token: null, method: 'open' };
    const file = config.authMethod === 'apikey' ? 'channel.key' : 'github-token';
    const token = readFileSafe(path.join(home, file)) || null;
    if (!token) return null;
    return { relay: config.relay, token, method: config.authMethod === 'apikey' ? 'apikey' : 'github_token' };
  }

  /** A pairing link for a phone (`kraki connect --json`), as Kraki for Mac does. */
  async connectPhone() {
    if (!this.available()) return { ok: false, error: 'not_available' };
    return runJson(this.bin, ['connect', '--json'], 30_000);
  }

  async checkAgents(onEvent) {
    if (this.available()) await refreshRegistryPath();
    return new Promise((resolve) => {
      if (!this.available()) { resolve({ ok: false }); return; }
      streamNdjson(this.bin, ['agents', '--json'], onEvent, (code) => resolve({ ok: code === 0 }));
    });
  }

  /**
   * First-time setup. `openSignIn(url)` must resolve with the
   * kraki://auth/callback?… URL (or null when the user closed it).
   */
  setup({ deviceName, forceLogin, useCode, onEvent, openSignIn }) {
    // Cancel at once; the PATH refresh is async and must not let an old
    // setup run on.
    this.cancelSetup();
    const attempt = this.setupAttempt;
    return refreshRegistryPath().then(() => new Promise((resolve) => {
      if (attempt !== this.setupAttempt) { resolve({ ok: false, code: -1, detail: 'cancelled' }); return; }
      const args = this.setupArgs({ deviceName, forceLogin, useCode });
      let done = null;
      const child = streamNdjson(this.bin, args, async (event) => {
        onEvent(event);
        if (event.event === 'done') done = event;
        if (event.event === 'oauth_url') {
          const callback = await openSignIn(event.url);
          if (callback && child.stdin.writable) child.stdin.write(`${callback}\n`);
          else child.kill();
        }
      }, (code, stderr) => {
        if (this.setupChild === child) this.setupChild = null;
        resolve(done ? { ok: true, ...done } : { ok: false, code, detail: stderr.slice(-400) });
      });
      this.setupChild = child;
    }));
  }

  /**
   * `kraki setup --json` arguments. A PC set up on a self-hosted relay keeps
   * it: without `--relay` setup resolves the official relay and signing in
   * again moved the PC there. (The CLI then signs in with a GitHub code, as
   * it does for every self-hosted relay.)
   */
  setupArgs({ deviceName, forceLogin, useCode } = {}) {
    const args = ['setup', '--json'];
    if (!useCode) args.push('--oauth');
    if (deviceName) args.push('--device-name', deviceName);
    if (forceLogin) args.push('--force-login');
    const relay = readJson(path.join(krakiHome(), 'config.json'))?.relay;
    if (typeof relay === 'string' && relay && !isOfficialRelay(relay)) args.push('--relay', relay);
    return args;
  }

  cancelSetup() {
    this.setupAttempt = (this.setupAttempt ?? 0) + 1;
    if (this.setupChild) { try { this.setupChild.kill(); } catch { /* gone */ } this.setupChild = null; }
  }

  daemonCommand() {
    return [this.bin, '__daemon-worker', `--managed-by=${OWNER}`];
  }

  /**
   * Take ownership and run the daemon now and at every login. One at a time:
   * the app (at launch) and its window (onboarding's "bringing online") both
   * ask, and callers during an enable share it. A disable() meanwhile
   * cancels it: it then starts nothing and leaves the login entry alone.
   */
  enable() {
    return this.singleFlight('enabling', (stops) => this.enableOnce(stops));
  }

  async enableOnce(stops) {
    if (!this.available()) throw new Error(i18n.t('error.builtInMissing'));
    // Bring Online right after Take Offline: after that stop is done.
    await this.disabling;
    const cancelled = () => this.stops !== stops;
    const home = krakiHome();
    mkdirSync(home, { recursive: true });
    // A standalone CLI daemon must stop first: one device id, one daemon.
    const before = await this.state();
    if (cancelled()) return;
    if (before.cliDaemon) await runJson(this.bin, ['stop']).catch(() => null);
    if (process.platform === 'win32') await reg(['delete', RUN_KEY, '/v', CLI_RUN_VALUE, '/f']);
    if (cancelled()) return;
    writeFileSync(path.join(home, 'managed-by.json'), JSON.stringify({
      by: OWNER, label: OWNER, appPath: this.appPath, appVersion: this.appVersion, updatedAt: new Date().toISOString(),
    }, null, 2) + '\n', { mode: 0o600 });
    // At sign-in the app starts in the tray and brings the service up
    // ("online ⇒ visible", as Kraki for Mac does from the menu bar).
    if (process.platform === 'win32') await this.setLoginItem(true);
    if (cancelled()) return;
    await this.start();
  }

  /**
   * Start the daemon if it is not running (it outlives the app). One start at
   * a time, and never a second daemon while the one this app started is still
   * alive: a status check that timed out on a busy PC said "not running" and
   * each poll started another (QA 2026-12 p2 F1). The daemon also refuses to
   * run twice for one home (packages/tentacle daemon-lock.ts). A disable()
   * meanwhile cancels it.
   */
  start() {
    return this.singleFlight('starting', (stops) => this.startOnce(stops));
  }

  async startOnce(stops) {
    await this.disabling;
    const cancelled = () => this.stops !== stops;
    const s = await this.state();
    if (cancelled() || (s.running && s.owned)) return;
    if (!this.daemonChild) {
      const [exe, ...args] = this.daemonCommand();
      const child = spawn(exe, args, {
        env: childEnv({ KRAKI_MANAGED_BY: OWNER }),
        detached: true,
        windowsHide: true,
        stdio: 'ignore',
      });
      this.daemonChild = child;
      const gone = () => { if (this.daemonChild === child) this.daemonChild = null; };
      child.on('exit', gone);
      child.on('error', gone);
      child.unref();
    }
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 500));
      if (cancelled()) return;
      const now = await this.state();
      if (now.running || cancelled()) return;
    }
    throw new Error(i18n.t('error.startFailed', { path: path.join(krakiHome(), 'logs') }));
  }

  /** Stop for good: the supervisor (not just the worker) and the login entry. */
  async launchAtLogin() {
    return process.platform === 'win32' && !!(await reg(['query', RUN_KEY, '/v', APP_RUN_VALUE]));
  }

  async setLoginItem(on) {
    if (process.platform !== 'win32') return;
    if (on) {
      const result = await reg(['add', RUN_KEY, '/v', APP_RUN_VALUE, '/t', 'REG_SZ', '/d', `"${this.appPath}" --login`, '/f']);
      if (result === null) throw new Error(i18n.t('error.startupApps'));
    }
    else await reg(['delete', RUN_KEY, '/v', APP_RUN_VALUE, '/f']);
  }

  /**
   * Cheap local read for the tray (no child process): owner marker, the
   * daemon's status file and whether its process is alive.
   */
  quickState() {
    const home = krakiHome();
    const marker = readJson(path.join(home, 'managed-by.json'));
    const pid = recordedPid(home);
    let alive = false;
    if (pid) { try { process.kill(pid, 0); alive = true; } catch (e) { alive = e.code === 'EPERM'; } }
    const status = alive ? readJson(path.join(home, 'status.json')) : null;
    const owned = marker?.by === OWNER;
    return {
      available: this.available(),
      owned,
      running: alive,
      relayState: alive ? status?.relayState ?? null : null,
      cliDaemon: alive && !owned,
      configured: existsSync(path.join(home, 'config.json')),
    };
  }

  /**
   * Stop every daemon of this app for this user, not just the one status.json
   * names: a duplicate left by an older version kept the PC online after
   * "Quit Kraki and Go Offline" (QA 2026-12 p2 F2).
   *
   * An enable() or start() still running (Take This PC Offline while the PC
   * is going online) is cancelled and waited for first: it went on to add the
   * login entry and start the daemon after this returned.
   */
  disable(opts) {
    const inFlight = [this.enabling?.done, this.starting?.done];
    this.stops += 1;
    const done = this.disableOnce(opts, inFlight);
    const settled = done.catch(() => {});
    this.disabling = settled;
    void settled.then(() => { if (this.disabling === settled) this.disabling = null; });
    return done;
  }

  async disableOnce({ keepOwnership = false } = {}, inFlight = []) {
    await Promise.all(inFlight.map((p) => p?.catch(() => {})));
    if (process.platform === 'win32') await this.setLoginItem(false);
    // Only PIDs recorded since this boot: an older one may be another program now.
    const home = krakiHome();
    const status = recordedPid(home) ? readJson(path.join(home, 'status.json')) : null;
    const valid = (pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid;
    // The daemon this app started may not have recorded itself yet.
    const pids = new Set([status?.supervisorPid, status?.pid, this.daemonChild?.pid].filter(valid));
    const lock = process.platform === 'win32' ? daemonLockHolder(home) : null;
    // Looking for every daemon process takes PowerShell 1–15 s: only when
    // another one may run than the recorded one (the lock names another live
    // PID), or one from before the lock (0.1.14 and older).
    if (process.platform === 'win32' && (lock ? !pids.has(lock.pid) && pidAlive(lock.pid) : pids.size > 0)) {
      for (const pid of await this.runningDaemonPids()) if (valid(pid)) pids.add(pid);
    }
    for (const pid of pids) {
      if (process.platform === 'win32') {
        await new Promise((r) => execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => r()));
      } else {
        try { process.kill(pid, 'SIGTERM'); } catch { /* gone */ }
      }
    }
    // taskkill /F gives the daemon no chance to remove its lock; every later
    // start would have to take it over, and could not if its PID was reused.
    const lockFile = path.join(home, 'daemon.lock');
    if (lock && !pidAlive(lock.pid) && readFileSafe(lockFile) === lock.text) rmSync(lockFile, { force: true });
    // Nor its status.json, which then still said "connected" with the dead
    // daemon's PIDs (QA win-retest N4). A daemon that stops by itself removes it.
    const statusFile = path.join(home, 'status.json');
    const recorded = readJson(statusFile);
    const recordedPids = [recorded?.pid, recorded?.supervisorPid].filter(valid);
    if (recordedPids.length > 0 && !recordedPids.some(pidAlive)) rmSync(statusFile, { force: true });
    // What was started or checked before this stop is out of date.
    this.daemonChild = null;
    this.stateInFlight = null;
    this.lastState = null;
    if (!keepOwnership) rmSync(path.join(krakiHome(), 'managed-by.json'), { force: true });
  }

  /** Windows: the daemon processes (supervisors and workers) of this app's kraki.exe. */
  runningDaemonPids() {
    const name = path.basename(this.bin).replace(/'/g, "''");
    const script = `Get-CimInstance Win32_Process -Filter "Name='${name}'" | ForEach-Object { "$($_.ProcessId)|$($_.ExecutablePath)|$($_.CommandLine)" }`;
    return new Promise((resolve) => {
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: 15_000 },
        (err, stdout) => resolve(err ? [] : daemonPidsIn(String(stdout), this.bin)));
    });
  }

  /** Restart after an agent was installed or an app update. */
  async restart() {
    const login = await this.launchAtLogin();
    await this.disable({ keepOwnership: true });
    if (login) await this.setLoginItem(true);
    await this.start();
  }
}

/**
 * The local-link discovery record of the Tentacle on this machine (written by
 * the daemon, 0600 in the user's KRAKI_HOME), for the Web client to connect to
 * it directly. Only a small JSON file is ever returned, never other paths.
 */
function readLocalLinkDiscovery(home = krakiHome()) {
  try {
    const file = path.join(home, 'local-link.json');
    const stat = statSync(file);
    if (stat.size > 4096 || stat.mtimeMs < bootTime() - 5000) return null;
    const raw = readFileSync(file, 'utf8');
    const discovery = JSON.parse(raw);
    // Discovery survives a crash. Never advertise a stopped daemon (owned
    // or external), or a record from a prior boot whose PID may be reused.
    if (!Number.isSafeInteger(discovery?.pid) || discovery.pid <= 0) return null;
    try { process.kill(discovery.pid, 0); } catch (e) {
      if (e.code !== 'EPERM') return null;
    }
    return raw;
  } catch {
    return null;
  }
}

module.exports = { BuiltInKraki, OWNER, currentPath, daemonLockHolder, daemonPidsIn, mergePath, parseRegistryPath, readLocalLinkDiscovery, recordedPid };
