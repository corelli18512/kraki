/**
 * Daemon process management for Kraki tentacle.
 *
 * The daemon runs as a background child process executing daemon-worker.js.
 * Its PID is tracked under the current Kraki home.
 *
 * On macOS, downloaded SEA binaries carry com.apple.provenance which
 * cannot be removed. macOS 26+ CSM 2 blocks direct fork()+execve() of
 * such binaries from child processes. To bypass this, macOS SEA builds
 * use launchctl to have launchd spawn the daemon in a completely
 * independent context. A launch failure is fatal: Kraki never runs the
 * daemon inside the interactive CLI process.
 */

import { killProcessTree } from './process-tree.js';
import { enableWindowsAutostart } from './windows-autostart.js';
import { spawn, execSync, execFileSync, type ChildProcess } from 'node:child_process';
import { closeSync, mkdirSync, openSync, writeFileSync, existsSync, unlinkSync, chmodSync, readFileSync, statSync } from 'node:fs';
import { delimiter, join, dirname, resolve } from 'node:path';
import { homedir } from 'node:os';
import { isSea } from 'node:sea';

import {
  getKrakiHome,
  getLogsDir,
  getLogVerbosity,
  type KrakiConfig,
  saveDaemonPid,
  loadDaemonPid,
  clearDaemonPid,
  saveDaemonIdentity,
  loadDaemonIdentity,
  clearDaemonIdentity,
  loadDaemonReady,
  clearDaemonReady,
  loadDaemonSupervisorPid,
  clearDaemonSupervisorPid,
  getDaemonPidPath,
  getDaemonLockPath,
} from './config.js';
import { SUPERVISE_ENV, SUPERVISED_ENV } from './daemon-supervisor.js';
import { removeAbandonedDaemonLock } from './daemon-lock.js';
import { getKrakiAppBundlePath, getProcessBundleIdentity, KRAKI_BUNDLE_ID } from './checks.js';
import { MAC_APP_OWNER } from './managed.js';

// How long to wait for any background daemon to publish readiness. Agent
// discovery and capability loading can be slow on a cold machine; the explicit
// ready file prevents this larger timeout from accepting a half-started worker.
const DAEMON_READY_TIMEOUT_MS = 30_000;
// A worker that is alive and still starting is not a failed start: a slow
// machine (QA f3: an emulated x64 VM) needs ~30-40 s, and ending it at 30 s
// turned `kraki restart` into a stop. Wait for it up to this hard limit.
const DAEMON_READY_HARD_TIMEOUT_MS = 120_000;

// macOS LaunchServices uses the same readiness contract.
const LAUNCHCTL_GRACE_MS = DAEMON_READY_TIMEOUT_MS;
const LAUNCHD_LABEL_BASE = 'cloud.corelli.kraki';

/**
 * Derive a launchd label scoped to the current KRAKI_HOME.
 * The default home (~/.kraki) gets the base label; any override gets a
 * suffix so multiple instances (e.g. dev-local worktrees) don't collide.
 */
function getLaunchdLabel(): string {
  const home = getKrakiHome();
  const defaultHome = join(homedir(), '.kraki');
  if (resolve(home) === resolve(defaultHome)) return LAUNCHD_LABEL_BASE;
  const suffix = home
    .replace(/[^a-zA-Z0-9]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(-60);
  return `${LAUNCHD_LABEL_BASE}.${suffix}`;
}

function getLaunchdPlistPath(): string {
  return join(homedir(), 'Library', 'LaunchAgents', `${getLaunchdLabel()}.plist`);
}

function unloadLaunchdAgent(): void {
  try {
    execSync(`launchctl unload "${getLaunchdPlistPath()}" 2>/dev/null`, { stdio: 'ignore' });
  } catch { /* not loaded */ }
}

function isLaunchdAgentLoaded(
  platform = process.platform,
  uid: number | undefined = process.getuid?.(),
): boolean {
  if (platform !== 'darwin' || uid === undefined) return false;
  try {
    execFileSync('/bin/launchctl', ['print', `gui/${uid}/${getLaunchdLabel()}`], {
      stdio: ['ignore', 'ignore', 'ignore'],
      timeout: 5000,
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * The standalone CLI's own launchd job for the current KRAKI_HOME. Kraki for
 * Mac reads this (via `kraki status --json`) to detect an existing CLI-owned
 * daemon before it registers its built-in one.
 */
export function getCliLaunchdJobState(): { label: string; plistExists: boolean; loaded: boolean } {
  return {
    label: getLaunchdLabel(),
    plistExists: process.platform === 'darwin' && existsSync(getLaunchdPlistPath()),
    loaded: isLaunchdAgentLoaded(),
  };
}

function cleanupLaunchdPlist(): void {
  unloadLaunchdAgent();
  const p = getLaunchdPlistPath();
  if (existsSync(p)) unlinkSync(p);
}

/**
 * Remove the CLI's own launchd job for this KRAKI_HOME. Used when Kraki for
 * Mac has taken over the daemon but a CLI job survived (for example because
 * stopping it failed), so it cannot start a second daemon at the next login.
 */
export function retireCliLaunchdJob(): void {
  if (process.platform === 'darwin') cleanupLaunchdPlist();
}
export function hasUntrackedLaunchdDaemon(
  pid: number | null = loadDaemonPid(),
  platform = process.platform,
  uid: number | undefined = process.getuid?.(),
): boolean {
  return pid === null && isLaunchdAgentLoaded(platform, uid);
}

export function assertNoUntrackedLaunchdDaemon(
  platform = process.platform,
  uid: number | undefined = process.getuid?.(),
): void {
  if (!hasUntrackedLaunchdDaemon(loadDaemonPid(), platform, uid)) return;
  throw new Error(untrackedLaunchdJobMessage(uid));
}

function untrackedLaunchdJobMessage(uid: number | undefined = process.getuid?.()): string {
  const target = `gui/${uid ?? '$UID'}/${getLaunchdLabel()}`;
  return 'Refusing to start: the launchd job is still loaded but no verified daemon PID is available ' +
    '(the daemon may be crashing at startup; see `kraki logs`). ' +
    'Inspect the existing job before removing it; Kraki will not risk starting a duplicate daemon. ' +
    `Inspect: launchctl print ${target}  Remove: launchctl bootout ${target}`;
}

function unverifiedPidMessage(pid: number): string {
  return `Refusing to start: the recorded daemon PID ${pid} is alive but could not be verified as Kraki. ` +
    `Check that process; remove ${getDaemonPidPath()} only if it is not a Kraki daemon.`;
}

/**
 * Why `kraki start` must not start (or report "already running") for this
 * status, or null when it is a verified daemon / nothing at all. `isDaemonRunning`
 * is true for these states so a duplicate is never started, but they are not
 * a daemon one can name by PID (K-266).
 */
export function daemonStartRefusal(status: DaemonStatus, uid: number | undefined = process.getuid?.()): string | null {
  if (status.detail === 'untracked-launchd-job') return untrackedLaunchdJobMessage(uid);
  if (status.detail === 'unverified-pid' && status.pid !== null) return unverifiedPidMessage(status.pid);
  return null;
}

export const INTERNAL_DAEMON_WORKER_COMMAND = '__daemon-worker';
export const INTERNAL_DAEMON_SMOKE_COMMAND = '__daemon-release-smoke';

/**
 * Prepare the LaunchServices-owned CLI process before daemon-worker imports.
 *
 * macOS injects __CFBundleIdentifier when `open` launches Kraki.app. The value
 * is private Launch Services bootstrap state and must not be forwarded as an
 * application credential to every child process, so it is removed before the
 * adapters start.
 *
 * More importantly, a bundle-external AppKit child can be attributed to the
 * parent app through responsible-process ancestry even after that variable is
 * removed. `lsappinfo(parentPid)` can then change from chat.kraki.cli to NULL
 * while the original daemon remains healthy. Capture the daemon's correct
 * PID-bound identity before any adapter child exists and persist it as the
 * immutable startup proof; post-start live LS lookups are diagnostic only.
 *
 * Publish the PID at the same earliest safe point so launchd startup failures
 * remain attributable even if a later module import throws. Readiness is still
 * published only by startWorker() after full initialization.
 */
export async function prepareDaemonWorkerBootstrap(
  env: NodeJS.ProcessEnv = process.env,
  pid = process.pid,
  appBundle = getKrakiAppBundlePath(),
  lookupIdentity: (pid: number) => string | null = getProcessBundleIdentity,
  timeoutMs = 5000,
): Promise<void> {
  clearDaemonIdentity();
  // Kraki for Mac's helper is exec'd by launchd (SMAppService BundleProgram),
  // so it never has a Launch Services identity to wait for; TCC attributes it
  // to the enclosing app instead. See managed.ts.
  if (appBundle !== null && env.KRAKI_MANAGED_BY !== MAC_APP_OWNER) {
    const deadline = Date.now() + timeoutMs;
    do {
      const bundleId = lookupIdentity(pid);
      if (bundleId === KRAKI_BUNDLE_ID) {
        saveDaemonIdentity({ pid, bundleId });
        break;
      }
      if (Date.now() >= deadline) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    } while (true);
  }
  delete env.__CFBundleIdentifier;
  clearDaemonReady();
  saveDaemonPid(pid);
}

export type DaemonProcessIdentity = 'daemon' | 'other' | 'gone' | 'unknown';

/**
 * Verify that a PID still belongs to a Kraki daemon before signalling it.
 *
 * PID files can outlive their process, and operating systems eventually reuse
 * the numeric PID. A liveness probe alone therefore cannot distinguish the real
 * daemon from an unrelated process that inherited the same number. Query the
 * process command line and require Kraki's internal worker marker. Fail closed
 * (`unknown`) when the command cannot be inspected: it is safer to leave a hung
 * daemon for manual diagnosis than to SIGKILL an arbitrary process.
 */
export function inspectDaemonProcess(pid: number): DaemonProcessIdentity {
  try {
    process.kill(pid, 0);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM' ? 'unknown' : 'gone';
  }

  try {
    const command = process.platform === 'win32'
      ? execFileSync('powershell.exe', [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `(Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}").CommandLine`,
        ], { encoding: 'utf8', timeout: 5000, windowsHide: true })
      : execFileSync('/bin/ps', ['-p', String(pid), '-o', 'command='], {
          encoding: 'utf8',
          timeout: 5000,
        });
    const trimmed = command.trim();
    const marker = INTERNAL_DAEMON_WORKER_COMMAND.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?:^|\\s)${marker}(?:\\s|$)`).test(trimmed) ? 'daemon' : 'other';
  } catch {
    return 'unknown';
  }
}

type RunCommand = (file: string, args: string[]) => string;
const runCommand: RunCommand = (file, args) => execFileSync(file, args, { encoding: 'utf8', timeout: 5000, windowsHide: true });

/**
 * Who holds the daemon lock (daemon-lock.ts): inspectDaemonProcess, plus a
 * look at a PID this user may not signal (EPERM), which it reports as
 * `unknown`. On Windows that is often an elevated or system process that got
 * the number of a daemon taskkill ended: a start refused until reboot (QA
 * 2026-12 p2 review). Windows: its image name (tasklist shows it for every
 * process); elsewhere its command line (ps shows other users' processes).
 * Still `unknown` when the image could be a Kraki daemon or cannot be read.
 */
export function identifyDaemonLockHolder(
  pid: number,
  platform: NodeJS.Platform = process.platform,
  inspect: (pid: number) => DaemonProcessIdentity = inspectDaemonProcess,
  run: RunCommand = runCommand,
): DaemonProcessIdentity {
  const identity = inspect(pid);
  if (identity !== 'unknown') return identity;
  try {
    if (platform === 'win32') {
      const row = /^"([^"]+)","(\d+)"/m.exec(run('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH']));
      if (!row || Number(row[2]) !== pid) return 'unknown';
      const image = row[1].toLowerCase();
      const own = (process.execPath.split(/[\\/]/).pop() ?? '').toLowerCase();
      return image === 'kraki.exe' || image === own ? 'unknown' : 'other';
    }
    const command = run('/bin/ps', ['-p', String(pid), '-o', 'command=']).trim();
    if (!command) return 'unknown';
    const marker = INTERNAL_DAEMON_WORKER_COMMAND.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?:^|\\s)${marker}(?:\\s|$)`).test(command) ? 'daemon' : 'other';
  } catch {
    return 'unknown';
  }
}

export interface DaemonLaunchSpec {
  runtime: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  workerPath: string;
}

export function getDaemonBootstrapLogPath(): string {
  return join(getLogsDir(), 'daemon-bootstrap.log');
}

export function resolveDaemonLaunch(
  cliEntryPath: string | undefined = process.argv[1],
  seaMode = isSea(),
  platform = process.platform,
): DaemonLaunchSpec {
  if (seaMode) {
    const {
      COPILOT_SDK_AUTH_TOKEN: _,
      COPILOT_AGENT_SESSION_ID: _2,
      COPILOT_CLI: _3,
      GITHUB_TOKEN: seaInheritedGhToken,
      ...seaCleanEnv
    } = process.env;
    if (seaInheritedGhToken && !seaInheritedGhToken.startsWith('gho_')) {
      seaCleanEnv.GITHUB_TOKEN = seaInheritedGhToken;
    }
    return {
      runtime: process.execPath,
      args: [INTERNAL_DAEMON_WORKER_COMMAND],
      cwd: process.cwd(),
      env: {
        ...seaCleanEnv,
        NODE_ENV: 'production',
      },
      workerPath: process.execPath,
    };
  }

  if (!cliEntryPath) {
    throw new Error('Cannot resolve daemon launch without a CLI entry path');
  }

  const entryPath = resolve(cliEntryPath);
  const moduleDir = dirname(entryPath);
  const isTsSource = entryPath.endsWith('.ts');
  const packageRoot = resolve(moduleDir, '..');
  const workspaceRoot = resolve(packageRoot, '..', '..');

  const binPaths = isTsSource
    ? [join(workspaceRoot, 'node_modules', '.bin'), join(packageRoot, 'node_modules', '.bin')]
    : [join(packageRoot, 'node_modules', '.bin')];

  // Strip Copilot-specific env vars so the daemon's Copilot SDK instance
  // uses its own auth chain instead of inheriting a session-scoped token
  // from a parent Copilot CLI process (which can't be used for models.list).
  const {
    COPILOT_SDK_AUTH_TOKEN: _,
    COPILOT_AGENT_SESSION_ID: _2,
    COPILOT_CLI: _3,
    // GITHUB_TOKEN from a parent Copilot CLI is a session-scoped gho_ token
    // that won't work for a separately spawned copilot process. The daemon's
    // adapter resolves its own token via `gh auth token` or the SDK's creds.
    GITHUB_TOKEN: inheritedGhToken,
    ...cleanEnv
  } = process.env;
  // Only strip GITHUB_TOKEN if it looks session-scoped (gho_ prefix).
  // A real PAT (ghp_) or fine-grained token (github_pat_) should pass through.
  if (inheritedGhToken && !inheritedGhToken.startsWith('gho_')) {
    cleanEnv.GITHUB_TOKEN = inheritedGhToken;
  }

  // Windows environment keys are case-insensitive, but spreading process.env
  // makes a case-sensitive object. Keeping both Path and PATH makes spawn pick
  // PATH (lexicographically first), silently dropping every user-installed CLI.
  const pathKeys = Object.keys(cleanEnv).filter((key) =>
    platform === 'win32' ? key.toLowerCase() === 'path' : key === 'PATH');
  const inheritedPath = pathKeys.map((key) => cleanEnv[key]).filter(Boolean).join(platform === 'win32' ? ';' : delimiter);
  for (const key of pathKeys) delete cleanEnv[key];

  return {
    runtime: process.execPath,
    args: isTsSource
      ? ['--import', 'tsx', entryPath, INTERNAL_DAEMON_WORKER_COMMAND]
      : [entryPath, INTERNAL_DAEMON_WORKER_COMMAND],
    cwd: isTsSource ? workspaceRoot : packageRoot,
    env: {
      ...cleanEnv,
      NODE_ENV: 'production',
      PATH: [...binPaths, inheritedPath].filter(Boolean).join(platform === 'win32' ? ';' : delimiter),
    },
    workerPath: entryPath,
  };
}

/** Where to look after a failed start: the worker's own log, plus the
 *  stdout/stderr capture when it has anything (it is usually empty, and
 *  pointing only at it sent users to an empty file). */
export function startupLogHint(bootstrapLogPath: string): string {
  const daemonLog = join(getLogsDir(), 'daemon.log');
  const hasContent = (path: string) => { try { return statSync(path).size > 0; } catch { return false; } };
  return `Check ${[daemonLog, ...(hasContent(bootstrapLogPath) ? [bootstrapLogPath] : [])].join(' and ')}`;
}

function waitForDaemonBootstrap(
  child: ChildProcess,
  bootstrapLogPath: string,
  timeoutMs = DAEMON_READY_TIMEOUT_MS,
  // Ready once the launched process published readiness. Under a supervisor
  // the worker is its child: ready once the worker that owns daemon.pid did.
  isReady: () => boolean = () => !!child.pid && loadDaemonReady() === child.pid,
  // Past timeoutMs, keep waiting (up to hardTimeoutMs) while this holds.
  stillStarting: () => boolean = () => false,
  hardTimeoutMs = DAEMON_READY_HARD_TIMEOUT_MS,
): Promise<void> {
  const startedAt = Date.now();
  return new Promise((resolve, reject) => {
    let poll: NodeJS.Timeout | undefined;
    const cleanup = () => {
      clearTimeout(timer);
      if (poll) clearInterval(poll);
      child.off('error', onError);
      child.off('exit', onExit);
    };

    const onError = (err: Error) => {
      cleanup();
      reject(new Error(`Kraki failed to start: ${err.message}. ${startupLogHint(bootstrapLogPath)}`));
    };

    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup();
      reject(
        new Error(
          `Kraki exited during startup (code ${code ?? 'null'}, signal ${signal ?? 'none'}). ${startupLogHint(bootstrapLogPath)}`,
        ),
      );
    };

    const onDeadline = () => {
      if (Date.now() - startedAt < hardTimeoutMs && stillStarting()) {
        timer = setTimeout(onDeadline, 1000);
        return;
      }
      cleanup();
      reject(new Error(`Kraki did not become ready within ${Math.round((Date.now() - startedAt) / 1000)}s. ${startupLogHint(bootstrapLogPath)}`));
    };
    let timer = setTimeout(onDeadline, timeoutMs);

    poll = setInterval(() => {
      if (isReady()) {
        cleanup();
        resolve();
      }
    }, 100);

    child.once('error', onError);
    child.once('exit', onExit);
  });
}

async function waitForProcessIdentityToChange(
  pid: number,
  timeoutMs: number,
): Promise<DaemonProcessIdentity> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const identity = inspectDaemonProcess(pid);
    if (identity !== 'daemon') return identity;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return inspectDaemonProcess(pid);
}

async function terminateFailedDaemon(pid: number): Promise<boolean> {
  const initialIdentity = inspectDaemonProcess(pid);
  if (initialIdentity === 'gone' || initialIdentity === 'other') return true;
  if (initialIdentity !== 'daemon') return false;

  try {
    killProcessTree(pid, 'SIGTERM');
  } catch {
    return true;
  }

  const afterTerm = await waitForProcessIdentityToChange(pid, 5000);
  if (afterTerm === 'gone' || afterTerm === 'other') return true;
  if (afterTerm !== 'daemon') return false;

  // Re-check immediately before escalation to cover PID reuse during the wait.
  if (inspectDaemonProcess(pid) !== 'daemon') return true;
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    return true;
  }

  const afterKill = await waitForProcessIdentityToChange(pid, 1000);
  return afterKill === 'gone' || afterKill === 'other';
}

// ── Status ──────────────────────────────────────────────

/** Why a `running` daemon has no verified worker PID. */
export type DaemonStatusDetail =
  /** A live process holds the recorded PID but could not be identified. */
  | 'unverified-pid'
  /** The CLI's launchd job is loaded without a verified daemon PID (often a crash loop). */
  | 'untracked-launchd-job'
  /** `kraki start`'s supervisor is alive while its worker is down: it is restarting it. */
  | 'restarting';

export interface DaemonStatus {
  running: boolean;
  pid: number | null;
  /** Set when `running` is true but no verified worker answers to `pid`. */
  detail?: DaemonStatusDetail;
  /** The supervisor's PID, for `detail: 'restarting'`. */
  supervisorPid?: number;
}

export function isDaemonRunning(
  platform = process.platform,
  uid: number | undefined = process.getuid?.(),
): boolean {
  return getDaemonStatus(platform, uid).running;
}

/**
 * A `kraki start` supervisor between worker restarts (a worker that cannot
 * start or keeps dying): there is no live worker PID, yet Kraki is running and
 * will be back. Reporting it as stopped made `kraki stop` say "not running"
 * while the supervisor restarted the worker forever (K-030).
 */
function supervisorRestartingStatus(): DaemonStatus | null {
  const supervisorPid = loadDaemonSupervisorPid();
  if (supervisorPid === null) return null;
  const identity = inspectDaemonProcess(supervisorPid);
  if (identity === 'gone' || identity === 'other') {
    // Left by a killed supervisor: clear it so later checks skip the probe.
    clearDaemonSupervisorPid();
    return null;
  }
  if (identity !== 'daemon') return null;
  return { running: true, pid: null, detail: 'restarting', supervisorPid };
}

export function getDaemonStatus(
  platform = process.platform,
  uid: number | undefined = process.getuid?.(),
): DaemonStatus {
  const pid = loadDaemonPid();
  if (pid === null) {
    if (isLaunchdAgentLoaded(platform, uid)) return { running: true, pid: null, detail: 'untracked-launchd-job' };
    return supervisorRestartingStatus() ?? { running: false, pid: null };
  }
  const identity = inspectDaemonProcess(pid);
  if (identity === 'gone' || identity === 'other') {
    if (isLaunchdAgentLoaded(platform, uid)) return { running: true, pid: null, detail: 'untracked-launchd-job' };
    clearDaemonPid();
    clearDaemonReady();
    clearDaemonIdentity();
    return supervisorRestartingStatus() ?? { running: false, pid: null };
  }
  // `unknown` means the PID is alive but the OS refused command inspection.
  // Treat it as running to avoid launching a duplicate daemon; stopDaemon()
  // still refuses to signal it until its identity can be established.
  if (identity === 'unknown') return { running: true, pid, detail: 'unverified-pid' };
  return { running: true, pid };
}

export class DaemonStartupError extends Error {
  constructor(bootstrapLogPath: string) {
    super(
      `Daemon did not become ready within ${LAUNCHCTL_GRACE_MS}ms. ` +
      `Kraki was not started. Check ${bootstrapLogPath}`,
    );
    this.name = 'DaemonStartupError';
  }
}

// ── Start / Stop ────────────────────────────────────────

/**
 * Build the launchd job that starts the daemon.
 *
 * Exported and pure so the launch mechanism is assertable in CI. That matters
 * more than it looks: "TCC permissions reset on every update" was diagnosed and
 * "fixed" six times, and every one of those fixes left the launch mechanism
 * untested, so each regression was invisible until a user hit it again.
 *
 * @param appBundle absolute path to the enclosing .app, or null for a raw binary
 * @param execPath  the daemon executable, used only in the non-bundled fallback
 */
export function buildLaunchdPlist(opts: {
  label: string;
  appBundle: string | null;
  execPath: string;
  bootstrapLogPath: string;
  workingDirectory: string;
  envEntries: [string, string][];
}): string {
  const { label, appBundle, execPath, bootstrapLogPath, workingDirectory, envEntries } = opts;

  // How the daemon is launched decides how TCC identifies it, and that decision
  // is what made Full Disk Access evaporate on every update.
  //
  // launchd `execve()`ing Kraki.app/Contents/MacOS/kraki gives the process NO
  // Launch Services application identity — verified directly: for a bundle
  // launched that way, NSRunningApplication(processIdentifier:) returns nil and
  // `lsappinfo info -only bundleid <pid>` reports NULL, while the same bundle
  // started via `open` resolves to its bundle id. With no bundle identity to key
  // on, TCC falls back to client_type=1 (absolute path) and, since the macOS 11.4
  // fix for CVE-2021-30713, revalidates the binary at that path against the
  // cdhash captured at grant time. Every update writes a new cdhash, so a
  // path-tracked grant cannot survive one.
  //
  // `lsregister -f` does not fix this. It only teaches Launch Services that the
  // bundle exists ON DISK; it has no effect on the runtime identity of a process
  // that was exec'd directly. That is why registering the bundle and clearing
  // zombie LS entries reduced the symptom without ever ending it.
  //
  // Launching through LaunchServices is the fix: `open` gives the process a real
  // bundle identity, so TCC stores the grant against chat.kraki.cli, whose
  // Designated Requirement is cdhash-free and stable across updates.
  //   -W  block for the app's lifetime so launchd still supervises the daemon
  //   -n  always start a fresh instance rather than reactivating a stale one
  // Info.plist flags are irrelevant here: LSBackgroundOnly and LSUIElement both
  // resolve fine under `open`, and neither rescues a path-exec'd process.
  const programArgs: string[] = appBundle
    ? [
        '/usr/bin/open',
        '-W',
        '-n',
        '-a', appBundle,
        '--stdout', bootstrapLogPath,
        '--stderr', bootstrapLogPath,
        // Do not pass `open --env` at all. The app launched by `open` already
        // inherits open's environment, which launchd supplies through the
        // EnvironmentVariables dictionary below. Contrary to the previous
        // implementation's assumption, `open --env NAME` sets NAME to an empty
        // string; it does not copy the existing value. NAME=VALUE would work but
        // would expose tokens and proxy credentials in the long-lived `open -W`
        // argv. Inheriting the launchd environment preserves values without
        // putting secrets on the command line.
        '--args', INTERNAL_DAEMON_WORKER_COMMAND,
      ]
    : [execPath, INTERNAL_DAEMON_WORKER_COMMAND];

  // `open -W` returns 0 even when the app it is waiting on is SIGKILLed, so
  // KeepAlive/SuccessfulExit=false would never fire and a crashed daemon would
  // stay dead. Supervise unconditionally instead, throttled so a bundle that
  // refuses to launch cannot spin. The direct-exec fallback keeps the original
  // exit-code semantics, where they still work.
  const keepAliveXml = appBundle
    ? '    <key>KeepAlive</key>\n    <true/>\n    <key>ThrottleInterval</key>\n    <integer>10</integer>'
    : '    <key>KeepAlive</key>\n    <dict>\n        <key>SuccessfulExit</key>\n        <false/>\n    </dict>';

  const programArgsXml = programArgs
    .map(a => `        <string>${escapeXml(a)}</string>`)
    .join('\n');

  const envXml = envEntries
    .map(([k, v]) => `        <key>${k}</key>\n        <string>${escapeXml(v)}</string>`)
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>${escapeXml(label)}</string>
    <key>ProgramArguments</key>
    <array>
${programArgsXml}
    </array>
    <key>RunAtLoad</key>
    <true/>
${keepAliveXml}
    <key>EnvironmentVariables</key>
    <dict>
${envXml}
    </dict>
    <key>StandardOutPath</key>
    <string>${escapeXml(bootstrapLogPath)}</string>
    <key>StandardErrorPath</key>
    <string>${escapeXml(bootstrapLogPath)}</string>
    <key>WorkingDirectory</key>
    <string>${escapeXml(workingDirectory)}</string>
</dict>
</plist>`;
}

/**
 * Start the daemon via launchctl on macOS SEA.
 *
 * launchd spawns the job in a clean context, bypassing CSM restrictions. For a
 * bundled install the job is `open`, which hands the actual launch to
 * LaunchServices so the daemon gets a real bundle identity — see
 * buildLaunchdPlist() for why that is load-bearing.
 *
 * Either way the daemon-worker saves its own PID, so the poll below reads the
 * daemon's PID and not the PID of whatever launched it.
 */
export async function startDaemonLaunchctl(
  config: KrakiConfig,
  uid: number | undefined = process.getuid?.(),
): Promise<number> {
  const logLevel = getLogVerbosity(config) === 'verbose' ? 'debug' : 'info';
  const bootstrapLogPath = getDaemonBootstrapLogPath();
  mkdirSync(dirname(bootstrapLogPath), { recursive: true });
  writeFileSync(
    bootstrapLogPath,
    `[${new Date().toISOString()}] launching daemon home=${getKrakiHome()}\n`,
    'utf8',
  );

  const plistDir = join(homedir(), 'Library', 'LaunchAgents');
  mkdirSync(plistDir, { recursive: true });

  // Build PATH that includes locations for `gh` and other tools
  const pathParts = new Set((process.env.PATH ?? '').split(':'));
  for (const p of ['/usr/local/bin', '/opt/homebrew/bin', '/usr/bin', '/bin']) pathParts.add(p);

  const envEntries: [string, string][] = [
    ['NODE_ENV', 'production'],
    ['LOG_LEVEL', logLevel],
    ['PATH', [...pathParts].filter(Boolean).join(':')],
    ['HOME', homedir()],
    // The launchd label is scoped to KRAKI_HOME, so the worker must receive
    // the exact same home. Without this, an isolated/dev job silently falls
    // back to ~/.kraki and multiple jobs overwrite the production PID/ready
    // files while connecting as the same device.
    ['KRAKI_HOME', getKrakiHome()],
  ];

  // Forward proxy variables so the daemon reaches the network the same way.
  // Values live only in launchd's EnvironmentVariables dictionary; `open` and
  // the app it launches inherit them without exposing them in the long-lived
  // command line. GitHub tokens (GITHUB_TOKEN / GH_TOKEN) are NOT persisted:
  // Kraki signs in with its own saved token (~/.kraki/github-token), and
  // agents use their own logins (gh, Copilot), so a plaintext copy in the
  // plist only exposed the user's token. `kraki agents` points people who
  // relied on the variable to `gh auth login`.
  const forwardVars = [
    'HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy',
    'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy',
  ];
  for (const key of forwardVars) {
    const value = process.env[key];
    if (value) envEntries.push([key, value]);
  }

  const appBundle = getKrakiAppBundlePath();
  const plist = buildLaunchdPlist({
    label: getLaunchdLabel(),
    appBundle,
    execPath: process.execPath,
    bootstrapLogPath,
    workingDirectory: homedir(),
    envEntries,
  });

  const plistPath = getLaunchdPlistPath();
  clearDaemonReady();
  clearDaemonIdentity();
  writeFileSync(plistPath, plist, { mode: 0o600 });
  chmodSync(plistPath, 0o600);
  unloadLaunchdAgent();
  execSync(`launchctl load "${plistPath}"`, { stdio: 'ignore' });

  // The daemon-worker writes its own PID on startup. Poll for it.
  const deadline = Date.now() + LAUNCHCTL_GRACE_MS;
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 200));
    const pid = loadDaemonPid();
    if (pid !== null) {
      try {
        process.kill(pid, 0);
      } catch {
        // PID saved but process already dead → startup crash / CSM block.
        break;
      }

      // A PID file is written at the beginning of worker startup, before all
      // imports and adapters have finished initializing. Do not report success
      // merely because that early PID is alive: the process can still crash a
      // moment later (the v0.31.8 `open --env NAME` regression did exactly
      // this). Require the real worker marker, and for a bundled install require
      // the Launch Services identity that makes the TCC fix meaningful.
      const readinessPublished = loadDaemonReady() === pid;
      if (!readinessPublished) continue;

      const workerReady = inspectDaemonProcess(pid) === 'daemon';
      const identityProof = loadDaemonIdentity();
      const launchServicesReady = appBundle === null || (
        identityProof?.pid === pid && identityProof.bundleId === KRAKI_BUNDLE_ID
      );
      if (workerReady && launchServicesReady) return pid;
    }
  }

  // Daemon did not become ready. Inspect before removing supervision. If the OS
  // refuses process inspection, fail closed: keep the launchd job and PID files
  // intact so a potentially real daemon remains supervised and a later command
  // cannot start a duplicate beside it.
  const failedPid = loadDaemonPid();
  const failedIdentity = failedPid === null ? 'gone' : inspectDaemonProcess(failedPid);
  if (failedPid === null || failedIdentity !== 'daemon') {
    // Without a verified worker PID, unloading `open -W` could leave its
    // LaunchServices-owned child alive and unsupervised. Preserve the loaded job
    // and state so later commands refuse to start a duplicate. If launchctl says
    // the job is already gone, stale files are safe to clean.
    if (isLaunchdAgentLoaded('darwin', uid)) {
      throw new DaemonStartupError(bootstrapLogPath);
    }
    cleanupLaunchdPlist();
    clearDaemonPid();
    clearDaemonReady();
    clearDaemonIdentity();
    throw new DaemonStartupError(bootstrapLogPath);
  }

  cleanupLaunchdPlist();
  const terminated = await terminateFailedDaemon(failedPid);
  if (!terminated) throw new DaemonStartupError(bootstrapLogPath);
  clearDaemonPid();
  clearDaemonReady();
  clearDaemonIdentity();
  throw new DaemonStartupError(bootstrapLogPath);
}

function escapeXml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** A start lock of a live PID older than this belongs to a `kraki start` that
 *  hung (or a reused PID; a dead holder is taken over at once). A live start
 *  holds it for stopDaemon (seconds), the supervisor's wait for daemon.lock
 *  (daemon-lock.ts, 10 s, inside the first ready deadline) and the ready wait
 *  (up to DAEMON_READY_HARD_TIMEOUT_MS), so it must be clearly longer than
 *  that: equal ages let a second `kraki start` steal a live start's lock. */
const START_LOCK_STALE_MS = DAEMON_READY_HARD_TIMEOUT_MS + 3 * 60_000;

/**
 * One start at a time per Kraki home. startDaemon stops whatever runs and then
 * launches a new daemon; two concurrent `kraki start`s each stopped nothing,
 * then each launched one, and the two daemons (same device id) replaced each
 * other at the relay forever (K-123). Returns the release function.
 */
function acquireStartLock(): () => void {
  const path = join(getKrakiHome(), 'daemon-start.lock');
  mkdirSync(dirname(path), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(path, `${process.pid}\n`, { flag: 'wx' });
      return () => {
        try {
          if (readFileSync(path, 'utf8').trim() === String(process.pid)) unlinkSync(path);
        } catch { /* already gone */ }
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
    let holder = 0;
    let ageMs = Infinity;
    try {
      holder = parseInt(readFileSync(path, 'utf8').trim(), 10);
      ageMs = Date.now() - statSync(path).mtimeMs;
    } catch { /* vanished or unreadable: stale */ }
    let alive = false;
    if (holder > 0 && holder !== process.pid) {
      try { process.kill(holder, 0); alive = true; } catch (err) { alive = (err as NodeJS.ErrnoException).code === 'EPERM'; }
    }
    if (alive && ageMs < START_LOCK_STALE_MS) {
      throw new Error(
        `Another \`kraki start\` (PID ${holder}) is starting Kraki right now. ` +
        'Wait for it to finish, then check with `kraki status`.',
      );
    }
    try { unlinkSync(path); } catch { /* raced with another cleanup */ }
  }
  throw new Error('Another `kraki start` is starting Kraki right now. Try again in a moment.');
}

export async function startDaemon(config: KrakiConfig, cliEntryPath?: string): Promise<number> {
  const releaseStartLock = acquireStartLock();
  try {
    return await startDaemonLocked(config, cliEntryPath);
  } finally {
    releaseStartLock();
  }
}

async function startDaemonLocked(config: KrakiConfig, cliEntryPath?: string): Promise<number> {
  stopDaemon();
  assertNoUntrackedLaunchdDaemon();
  // An alive PID whose identity could not be verified is deliberately left in
  // place by stopDaemon(). Do not start a second daemon beside it.
  const leftPid = loadDaemonPid();
  if (leftPid !== null) throw new Error(unverifiedPidMessage(leftPid));
  clearDaemonReady();
  clearDaemonIdentity();

  // On macOS SEA, use launchctl so launchd spawns the daemon in a clean
  // context that isn't blocked by CSM provenance tracking.
  if (process.platform === 'darwin' && isSea()) {
    return startDaemonLaunchctl(config);
  }

  const launch = resolveDaemonLaunch(cliEntryPath);
  launch.env.LOG_LEVEL = getLogVerbosity(config) === 'verbose' ? 'debug' : 'info';
  // Run the worker under a supervisor that restarts it after a crash
  // (daemon-supervisor.ts). An inherited KRAKI_SUPERVISED (`kraki start` typed
  // in a terminal opened by a supervised agent) must not suppress that.
  launch.env[SUPERVISE_ENV] = '1';
  delete launch.env[SUPERVISED_ENV];
  clearDaemonSupervisorPid();
  const bootstrapLogPath = getDaemonBootstrapLogPath();
  mkdirSync(dirname(bootstrapLogPath), { recursive: true });
  const bootstrapFd = openSync(bootstrapLogPath, 'w');

  const child = spawn(launch.runtime, launch.args, {
    detached: true,
    windowsHide: true,
    stdio: ['ignore', bootstrapFd, bootstrapFd],
    cwd: launch.cwd,
    env: launch.env,
  });

  closeSync(bootstrapFd);

  if (!child.pid) {
    throw new Error(`Kraki failed to start: no daemon PID returned. ${startupLogHint(bootstrapLogPath)}`);
  }

  // `child` is the supervisor; the worker publishes its own PID and readiness.
  const workerReady = () => {
    const ready = loadDaemonReady();
    return ready !== null && ready === loadDaemonPid();
  };
  // daemon.pid was cleared above, so a recorded PID is this start's worker.
  // Alive = still starting (a crash-looping worker is mostly dead between
  // restarts and fails at the first deadline as before).
  const workerStarting = () => {
    const pid = loadDaemonPid();
    if (pid === null || pid === child.pid) return false;
    try { process.kill(pid, 0); return true; } catch { return false; }
  };
  try {
    await waitForDaemonBootstrap(child, bootstrapLogPath, DAEMON_READY_TIMEOUT_MS, workerReady, workerStarting);
  } catch (err) {
    // Ending the supervisor ends its worker (SIGTERM is forwarded; Windows
    // kills the whole tree; a worker whose supervisor is gone exits).
    const terminated = await terminateFailedDaemon(child.pid);
    clearDaemonSupervisorPid();
    if (!terminated) {
      saveDaemonPid(child.pid);
      throw new Error(
        `Kraki failed to become ready and the background worker could not be safely terminated. ` +
        `PID ${child.pid} remains recorded for manual diagnosis. ${startupLogHint(bootstrapLogPath)}`,
      );
    }
    clearDaemonPid();
    clearDaemonReady();
    clearDaemonIdentity();
    throw err;
  }

  child.unref();
  const workerPid = loadDaemonPid();
  if (process.platform === 'win32') enableWindowsAutostart();
  return workerPid ?? child.pid;
}

/**
 * Stop the supervisor of a `kraki start` daemon before its worker, so the
 * worker ending is not taken for a crash and restarted. POSIX: SIGTERM, which
 * the supervisor forwards to the worker. Windows: end the supervisor's tree
 * (worker included). Fails closed when the recorded PID can't be identified.
 */
function stopDaemonSupervisor(platform: NodeJS.Platform): 'none' | 'stopped' | 'unknown' {
  const pid = loadDaemonSupervisorPid();
  if (pid == null) return 'none';
  const identity = inspectDaemonProcess(pid);
  if (identity === 'unknown') return 'unknown';
  if (identity === 'daemon') {
    try { killProcessTree(pid, 'SIGTERM', platform); } catch { /* already gone */ }
    // Give it up to 2s to stop; the worker wait below does the rest.
    const idle = new Int32Array(new SharedArrayBuffer(4));
    const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
    for (let i = 0; i < 40 && alive(); i++) Atomics.wait(idle, 0, 0, 50);
  }
  clearDaemonSupervisorPid();
  return identity === 'daemon' ? 'stopped' : 'none';
}

export async function runDaemonReleaseSmoke(config: KrakiConfig): Promise<number> {
  if (process.env.KRAKI_RELEASE_SMOKE !== '1') {
    throw new Error('The internal daemon release smoke command is disabled');
  }

  let pid: number | null = null;
  let stopped = false;
  try {
    pid = await startDaemon(config);
    const appBundle = getKrakiAppBundlePath();
    const stabilityDeadline = Date.now() + 15_000;
    // A process probe can fail transiently (PowerShell/CIM on a busy Windows
    // runner times out) and reports `unknown`. Only a definite answer — or a
    // probe that never succeeds — may fail the smoke.
    let unknownStreak = 0;

    // v0.31.10 reached readiness and connected to Relay, then lost its runtime
    // Launch Services identity after adapter child processes started. A smoke
    // that stops immediately at readiness cannot catch that class of failure.
    // Hold across the post-ready window and continuously verify the complete
    // authority tuple before declaring the binary releasable.
    while (Date.now() < stabilityDeadline) {
      const readyPid = loadDaemonReady();
      const status = getDaemonStatus();
      let workerIdentity = inspectDaemonProcess(pid);
      unknownStreak = workerIdentity === 'unknown' ? unknownStreak + 1 : 0;
      if (workerIdentity === 'unknown' && unknownStreak < 5) workerIdentity = 'daemon';
      const identityProof = loadDaemonIdentity();
      const bundleIdentity = appBundle === null ? null : (
        identityProof?.pid === pid ? identityProof.bundleId : null
      );
      const launchdLoaded = process.platform !== 'darwin' || isLaunchdAgentLoaded();

      if (
        readyPid !== pid ||
        !status.running ||
        status.pid !== pid ||
        workerIdentity !== 'daemon' ||
        (appBundle !== null && bundleIdentity !== KRAKI_BUNDLE_ID) ||
        !launchdLoaded
      ) {
        throw new Error(
          'Daemon release smoke lost post-ready authority: ' +
          JSON.stringify({ pid, readyPid, status, workerIdentity, bundleIdentity, launchdLoaded }),
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }

    // A crashed worker must come back by itself (the CLI-started supervisor;
    // the macOS binary runs under launchd and is not covered here).
    if (process.platform !== 'darwin') {
      const crashed = pid;
      try { process.kill(crashed, 'SIGKILL'); } catch { /* already gone */ }
      const recoverDeadline = Date.now() + 60_000;
      let recovered: number | null = null;
      while (Date.now() < recoverDeadline) {
        const readyPid = loadDaemonReady();
        if (readyPid !== null && readyPid !== crashed && readyPid === loadDaemonPid()
          && inspectDaemonProcess(readyPid) === 'daemon') { recovered = readyPid; break; }
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      if (recovered === null) {
        throw new Error(`Daemon release smoke: worker ${crashed} was killed and not restarted within 60s`);
      }
      pid = recovered;
    }

    if (!stopDaemon()) {
      throw new Error(`Daemon release smoke could not stop PID ${pid}`);
    }
    stopped = true;
    if (loadDaemonPid() !== null || loadDaemonReady() !== null || loadDaemonIdentity() !== null) {
      throw new Error('Daemon release smoke left stale PID/readiness/identity state after stop');
    }
    if (process.platform === 'darwin' && isLaunchdAgentLoaded()) {
      throw new Error('Daemon release smoke left its launchd job loaded after stop');
    }
    return pid;
  } finally {
    // If an assertion after successful startup throws, best-effort stop only the
    // PID recorded under this smoke's isolated KRAKI_HOME. stopDaemon() remains
    // identity-gated and will not signal an unrelated process.
    if (pid !== null && !stopped) stopDaemon();
  }
}

export function stopDaemon(
  platform = process.platform,
  uid: number | undefined = process.getuid?.(),
): boolean {
  try {
    return stopDaemonProcesses(platform, uid);
  } finally {
    // Windows ends the daemon with taskkill /F: it cannot remove its lock,
    // and every later start would otherwise have to take it over.
    removeAbandonedDaemonLock(getDaemonLockPath());
  }
}

function stopDaemonProcesses(platform: NodeJS.Platform, uid: number | undefined): boolean {
  // A `kraki start` daemon runs under a supervisor; stop it first, or it would
  // restart the worker we are about to end (also when the worker is between
  // restarts and has no live PID).
  const supervisor = stopDaemonSupervisor(platform);
  if (supervisor === 'unknown') return false;
  const pid = loadDaemonPid();
  if (pid === null) {
    // A loaded launchd job without a PID is ambiguous: LaunchServices may still
    // own a child process that cannot be safely identified. Fail closed and
    // preserve supervision rather than unloading the job and risking a duplicate
    // daemon on the next start. Only remove a stale plist when launchctl confirms
    // the job itself is not loaded.
    if (hasUntrackedLaunchdDaemon(pid, platform, uid)) return false;
    if (platform === 'darwin') cleanupLaunchdPlist();
    clearDaemonReady();
    clearDaemonIdentity();
    // A supervisor between worker restarts was all there was: stopping it
    // stopped Kraki.
    return supervisor === 'stopped';
  }

  // Establish identity BEFORE unloading supervision. If process inspection is
  // unavailable, fail closed and leave both the process and its launchd job
  // untouched rather than stranding a real daemon unsupervised.
  const identity = inspectDaemonProcess(pid);
  if (identity === 'unknown') return false;
  if ((identity === 'gone' || identity === 'other') && isLaunchdAgentLoaded(platform, uid)) {
    return false;
  }

  // Unload the launchd job BEFORE signalling a verified daemon. The bundled macOS job
  // runs with KeepAlive=true (see startDaemonLaunchctl), so killing first would
  // let launchd restart the daemon in the window before the job is unloaded and
  // `kraki stop` would appear to do nothing.
  //
  // Unloading is no longer sufficient on its own, either. The job is now `open`,
  // and the daemon it launches belongs to LaunchServices rather than to launchd
  // — verified: after `launchctl unload` the daemon is still running. Before, the
  // daemon WAS the job process and the unload killed it. So the PID-based signal
  // below is now the only thing that actually stops the daemon, and it has to
  // succeed.
  if (platform === 'darwin') cleanupLaunchdPlist();

  if (identity === 'gone' || identity === 'other') {
    // Stale/reused PID: clean the record but never signal the process currently
    // holding that number.
    clearDaemonPid();
    clearDaemonReady();
    clearDaemonIdentity();
    return true;
  }

  const alive = () => {
    try { process.kill(pid, 0); return true; } catch { return false; }
  };

  try {
    // Windows: no catchable signal — end the daemon with its agents at once.
    killProcessTree(pid, 'SIGTERM');
  } catch {
    // Process already gone.
    clearDaemonPid();
    clearDaemonReady();
    clearDaemonIdentity();
    return true;
  }

  // Escalate if it ignores SIGTERM. Only ever targets the PID recorded under
  // THIS Kraki home, so a dev instance can never take down the global daemon
  // (the reason the launchd label is KRAKI_HOME-scoped in the first place) —
  // which is also why there is deliberately no pkill-by-name fallback here: with
  // no PID file there is no way to tell whose daemon a process is.
  // 5s: the daemon's SIGTERM handler disconnects the relay and stops the
  // adapter before exiting, so cutting it off too early truncates a real
  // shutdown. It exits well inside this window when healthy, so `kraki stop`
  // still returns promptly.
  const deadline = Date.now() + 5000;
  const idle = new Int32Array(new SharedArrayBuffer(4));
  while (Date.now() < deadline && alive()) {
    Atomics.wait(idle, 0, 0, 100);   // synchronous sleep; spawns nothing
  }
  if (alive()) {
    // Re-check immediately before escalation. The daemon may have exited and
    // its numeric PID may already have been reused during the grace window.
    const finalIdentity = inspectDaemonProcess(pid);
    if (finalIdentity === 'daemon') {
      try { process.kill(pid, 'SIGKILL'); } catch { /* raced us to exit */ }

      const killDeadline = Date.now() + 1000;
      while (Date.now() < killDeadline) {
        const afterKill = inspectDaemonProcess(pid);
        if (afterKill === 'gone' || afterKill === 'other') break;
        if (afterKill === 'unknown') return false;
        Atomics.wait(idle, 0, 0, 50);
      }
      if (inspectDaemonProcess(pid) === 'daemon') return false;
    } else if (finalIdentity === 'unknown') {
      return false;
    }
  }

  clearDaemonPid();
  clearDaemonReady();
  clearDaemonIdentity();
  return true;
}
