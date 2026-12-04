/**
 * Configuration management for Kraki tentacle.
 *
 * By default Kraki stores state under ~/.kraki. For local development and tests,
 * the root can be overridden with KRAKI_HOME.
 */

import { mkdirSync, readFileSync, writeFileSync, unlinkSync, existsSync, chmodSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { homedir, userInfo } from 'node:os';
import { randomUUID } from 'node:crypto';
import { isSea } from 'node:sea';
import type { AuthMethod, AgentId } from '@kraki/protocol';

// ── Types ───────────────────────────────────────────────

export type KrakiLogVerbosity = 'normal' | 'verbose';

export interface KrakiConfig {
  relay: string;
  authMethod: AuthMethod['method'];
  device: { name: string; id?: string };
  /** The GitHub account setup signed in with. The daemon moves another
   *  account's identity and sessions aside before it starts (account-switch.ts). */
  account?: { login: string };
  /**
   * Explicit agent allow-list. When omitted (or empty), the daemon
   * auto-detects every installed agent at startup (legacy behaviour).
   * When set, only these agents are started — letting setup / a GUI
   * wizard pin the user's choice (e.g. Claude-only).
   */
  agents?: AgentId[];
  logging?: {
    verbosity?: KrakiLogVerbosity;
  };
  /** Let your apps update Kraki on this computer. On unless false
   *  (`kraki config remote-update off`, or the switch in Kraki for Mac). */
  remoteUpdate?: boolean;
  /**
   * Read-only subscription quota of the Claude / Codex logins on this machine,
   * shown in Kraki apps. On unless `enabled: false` (or KRAKI_ACCOUNT_USAGE=0).
   */
  accountUsage?: {
    enabled?: boolean;
    /** Minutes between readings; clamped to 10–120. Default 15. */
    intervalMinutes?: number;
    /** Let Pi renew its own expired login (`pi auth check`). Default true. */
    renewPiLogins?: boolean;
  };
  /** Days without messages before an unpinned session is archived; 0 = never.
   *  Default 14. Set from the apps' settings. */
  autoArchiveDays?: number;
}

export const DEFAULT_LOG_VERBOSITY: KrakiLogVerbosity = 'normal';

// ── Version ─────────────────────────────────────────────

declare const __KRAKI_VERSION__: string | undefined;

function resolvePackageRootFromArgv(): string | null {
  const scriptPath = process.argv[1];
  if (!scriptPath) return null;
  try {
    const realPath = realpathSync(resolve(scriptPath));
    return resolve(dirname(realPath), '..');
  } catch {
    return resolve(dirname(resolve(scriptPath)), '..');
  }
}

export function getVersion(): string {
  if (typeof __KRAKI_VERSION__ !== 'undefined') {
    return __KRAKI_VERSION__;
  }

  if (isSea()) {
    return '0.0.0';
  }

  try {
    const packageRoot = resolvePackageRootFromArgv();
    if (!packageRoot) return '0.0.0';
    const pkgPath = join(packageRoot, 'package.json');
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    return pkg.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

// ── Paths ───────────────────────────────────────────────

export function getKrakiHome(): string {
  const override = process.env.KRAKI_HOME?.trim();
  if (override) return resolve(override);
  const home = join(homedir(), '.kraki');
  if (process.env.VITEST && isRealUserHome(homedir())) {
    // A test without its own home would read and replace the live daemon's
    // state (local-link.json, logs, copilot-config). The shared vitest setup
    // isolates every package; fail loudly if something bypasses it.
    throw new Error(`Tests must not use the real Kraki home (${home}); set KRAKI_HOME`);
  }
  return home;
}

function isRealUserHome(dir: string): boolean {
  try {
    return resolve(userInfo().homedir) === resolve(dir);
  } catch {
    return false;
  }
}

let krakiHomeSecured = false;

/**
 * The Kraki home holds every conversation, attachment and credential, so it
 * is private to the user (0700): on a shared machine the default umask would
 * let other accounts read it. Existing installs are tightened once per process.
 */
export function getConfigDir(): string {
  const dir = getKrakiHome();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!krakiHomeSecured && process.platform !== 'win32') {
    krakiHomeSecured = true;
    try { chmodSync(dir, 0o700); } catch { /* not ours to change (e.g. shared KRAKI_HOME) */ }
  }
  return dir;
}

export function getConfigPath(): string {
  return join(getKrakiHome(), 'config.json');
}

export function getLogsDir(): string {
  const dir = join(getKrakiHome(), 'logs');
  mkdirSync(dir, { recursive: true });
  return dir;
}

function getDeviceIdPath(): string {
  return join(getKrakiHome(), 'device-id');
}

// ── Device ID ───────────────────────────────────────────

/**
 * Get the stable device ID for this machine.
 * Generated once and persisted under the current Kraki home.
 * Sent to the head on auth so reconnections don't create ghost devices.
 */
export function getOrCreateDeviceId(): string {
  const deviceIdPath = getDeviceIdPath();
  try {
    const existing = readFileSync(deviceIdPath, 'utf8').trim();
    if (existing) return existing;
  } catch {
    // File doesn't exist — generate one
  }
  const id = `dev_${randomUUID().slice(0, 12)}`;
  getConfigDir();
  writeFileSync(deviceIdPath, id, 'utf8');
  return id;
}

// ── Config ──────────────────────────────────────────────

export function configExists(): boolean {
  return existsSync(getConfigPath());
}

export function getLogVerbosity(config: Pick<KrakiConfig, 'logging'> | null | undefined): KrakiLogVerbosity {
  return config?.logging?.verbosity === 'verbose' ? 'verbose' : DEFAULT_LOG_VERBOSITY;
}

function normalizeConfig(config: KrakiConfig): KrakiConfig {
  return {
    ...config,
    device: { ...config.device },
    logging: { verbosity: getLogVerbosity(config) },
  };
}

export function loadConfig(): KrakiConfig | null {
  try {
    const raw = readFileSync(getConfigPath(), 'utf8');
    return normalizeConfig(JSON.parse(raw) as KrakiConfig);
  } catch {
    return null;
  }
}

export function saveConfig(config: KrakiConfig): void {
  getConfigDir();
  writeFileSync(getConfigPath(), JSON.stringify(normalizeConfig(config), null, 2) + '\n', 'utf8');
  // Set up again: why it was signed out (account-deleted.ts) no longer applies.
  try { unlinkSync(join(getKrakiHome(), 'signed-out.json')); } catch { /* none */ }
}

// ── Channel key ─────────────────────────────────────────

export function getChannelKeyPath(): string {
  return join(getKrakiHome(), 'channel.key');
}

export function saveChannelKey(key: string): void {
  getConfigDir();
  const keyPath = getChannelKeyPath();
  writeFileSync(keyPath, key, { encoding: 'utf8', mode: 0o600 });
  chmodSync(keyPath, 0o600);
}

export function loadChannelKey(): string | null {
  try {
    return readFileSync(getChannelKeyPath(), 'utf8').trim();
  } catch {
    return null;
  }
}

// ── GitHub Token (device flow) ──────────────────────────

function getGitHubTokenPath(): string {
  return join(getKrakiHome(), 'github-token');
}

/** Forget Kraki's saved GitHub sign-in (the next setup signs in again). */
export function clearGitHubToken(): void {
  try { unlinkSync(getGitHubTokenPath()); } catch { /* not signed in */ }
}

export function saveGitHubToken(token: string): void {
  getConfigDir();
  const tokenPath = getGitHubTokenPath();
  writeFileSync(tokenPath, token, { encoding: 'utf8', mode: 0o600 });
  chmodSync(tokenPath, 0o600);
}

export function loadGitHubToken(): string | null {
  try {
    return readFileSync(getGitHubTokenPath(), 'utf8').trim() || null;
  } catch {
    return null;
  }
}

// ── Daemon PID ──────────────────────────────────────────

export function getDaemonPidPath(): string {
  return join(getKrakiHome(), 'daemon.pid');
}

export function saveDaemonPid(pid: number): void {
  getConfigDir();
  writeFileSync(getDaemonPidPath(), String(pid), 'utf8');
}

export function loadDaemonPid(): number | null {
  try {
    const raw = readFileSync(getDaemonPidPath(), 'utf8').trim();
    const pid = parseInt(raw, 10);
    return Number.isFinite(pid) ? pid : null;
  } catch {
    return null;
  }
}

export function clearDaemonPid(): void {
  try {
    unlinkSync(getDaemonPidPath());
  } catch {
    // File may not exist — that's fine
  }
}

export interface DaemonIdentityProof {
  pid: number;
  bundleId: string;
}

export function getDaemonIdentityPath(): string {
  return join(getKrakiHome(), 'daemon.identity');
}

export function saveDaemonIdentity(proof: DaemonIdentityProof): void {
  getConfigDir();
  const path = getDaemonIdentityPath();
  writeFileSync(path, JSON.stringify(proof), { mode: 0o600 });
  chmodSync(path, 0o600);
}

export function loadDaemonIdentity(): DaemonIdentityProof | null {
  try {
    const value = JSON.parse(readFileSync(getDaemonIdentityPath(), 'utf8')) as Partial<DaemonIdentityProof>;
    return Number.isInteger(value.pid) && (value.pid ?? 0) > 0 && typeof value.bundleId === 'string' && value.bundleId.length > 0
      ? { pid: value.pid!, bundleId: value.bundleId }
      : null;
  } catch {
    return null;
  }
}

export function clearDaemonIdentity(): void {
  try {
    unlinkSync(getDaemonIdentityPath());
  } catch {
    // File may not exist — that's fine
  }
}

// ── Daemon supervisor (CLI-started daemons) ────────────
// `kraki start` runs the worker under a small supervisor that restarts it after
// a crash (daemon-supervisor.ts). daemon.pid / daemon.ready stay the worker's;
// this file records the supervisor so `kraki stop` can stop it first.

export function getDaemonSupervisorPidPath(): string {
  return join(getKrakiHome(), 'daemon-supervisor.pid');
}

export function loadDaemonSupervisorPid(): number | null {
  try {
    const pid = parseInt(readFileSync(getDaemonSupervisorPidPath(), 'utf8').trim(), 10);
    return Number.isFinite(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

export function clearDaemonSupervisorPid(): void {
  try { unlinkSync(getDaemonSupervisorPidPath()); } catch { /* not there */ }
}

/** Held by the one running daemon of this home (daemon-lock.ts). */
export function getDaemonLockPath(): string {
  return join(getKrakiHome(), 'daemon.lock');
}

// ── Daemon readiness ───────────────────────────────────

export function getDaemonReadyPath(): string {
  return join(getKrakiHome(), 'daemon.ready');
}

export function saveDaemonReady(pid: number): void {
  getConfigDir();
  writeFileSync(getDaemonReadyPath(), String(pid), 'utf8');
}

export function loadDaemonReady(): number | null {
  try {
    const raw = readFileSync(getDaemonReadyPath(), 'utf8').trim();
    const pid = parseInt(raw, 10);
    return Number.isFinite(pid) ? pid : null;
  } catch {
    return null;
  }
}

export function clearDaemonReady(): void {
  try {
    unlinkSync(getDaemonReadyPath());
  } catch {
    // File may not exist — that's fine
  }
}
