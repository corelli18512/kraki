/**
 * Self-update for Kraki tentacle.
 *
 * Supports two install methods:
 *   - npm global: runs `npm i -g @kraki/tentacle@latest`
 *   - SEA binary: downloads latest release binary from GitHub
 *
 * Also provides a background update check that caches results for 24h.
 */

import { execSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, mkdirSync, mkdtempSync, createReadStream, createWriteStream, unlinkSync, statSync, chmodSync, renameSync, copyFileSync, realpathSync, rmSync, symlinkSync, lstatSync } from 'node:fs';
import { basename, join, dirname, resolve } from 'node:path';
import { tmpdir, platform } from 'node:os';
import { request as httpRequest, type IncomingMessage, type RequestOptions as HttpRequestOptions } from 'node:http';
import { request as httpsRequest, type RequestOptions as HttpsRequestOptions } from 'node:https';
import { pipeline } from 'node:stream/promises';
import { createHash } from 'node:crypto';
import { isSea } from 'node:sea';
import chalk from 'chalk';
import { holdInterrupts, ora } from './spinner.js';
import { getConfigDir, getKrakiHome } from './config.js';
import { probeFda, registerKrakiAppBundle, unregisterAppBundlePath, cleanupStaleBundleEntries } from './checks.js';

const GITHUB_REPO = 'corelli18512/kraki';
const NPM_PACKAGE = '@kraki/tentacle';
const CHECK_CACHE_FILE = 'update-check.json';
const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000; // 24 hours
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_REDIRECTS = 10;

// ── Install method detection ────────────────────────────

export type InstallMethod = 'npm' | 'sea' | 'unknown';

export function detectInstallMethod(): InstallMethod {
  if (isSea()) return 'sea';
  const scriptPath = process.argv[1];
  if (!scriptPath) return 'unknown';
  let resolvedPath = scriptPath;
  try { resolvedPath = realpathSync(scriptPath); } catch { /* use original */ }
  if (resolvedPath.includes('node_modules') || resolvedPath.includes('.npm')) {
    return 'npm';
  }
  return 'unknown';
}

// ── Latest version fetching ─────────────────────────────

export interface GitHubRelease {
  tag_name: string;
  draft?: boolean;
  prerelease?: boolean;
  assets?: Array<{ name: string; browser_download_url: string }>;
}

export function shouldBypassProxy(hostname: string, noProxyRaw = process.env.NO_PROXY ?? process.env.no_proxy ?? ''): boolean {
  if (!noProxyRaw) return false;

  const normalizedHost = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return noProxyRaw
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean)
    .some((entry) => {
      if (entry === '*') return true;

      const hostPart = entry.startsWith('*.') ? entry.slice(2) : entry.startsWith('.') ? entry.slice(1) : entry;
      return normalizedHost === hostPart || normalizedHost.endsWith(`.${hostPart}`);
    });
}

export function getProxyForUrl(url: string): URL | null {
  const target = new URL(url);
  if (shouldBypassProxy(target.hostname)) {
    return null;
  }

  const rawProxy = target.protocol === 'https:'
    ? process.env.HTTPS_PROXY ?? process.env.https_proxy ?? process.env.HTTP_PROXY ?? process.env.http_proxy
    : process.env.HTTP_PROXY ?? process.env.http_proxy ?? process.env.HTTPS_PROXY ?? process.env.https_proxy;

  if (!rawProxy) return null;

  try {
    const parsed = new URL(rawProxy);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed;
    }
  } catch {
    // Ignore malformed proxy env values and fall back to direct networking.
  }
  return null;
}

function buildProxyAuthHeader(proxyUrl: URL): string | undefined {
  if (!proxyUrl.username && !proxyUrl.password) return undefined;
  const user = decodeURIComponent(proxyUrl.username);
  const pass = decodeURIComponent(proxyUrl.password);
  return `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
}

function isRedirect(statusCode?: number): boolean {
  return statusCode === 301 || statusCode === 302 || statusCode === 303 || statusCode === 307 || statusCode === 308;
}

function getLocation(location: string | string[] | undefined): string | undefined {
  if (Array.isArray(location)) return location[0];
  return location;
}

function createDirectRequest(target: URL, headers: Record<string, string>, timeoutMs: number, onResponse: (res: IncomingMessage) => void) {
  const requestFn = target.protocol === 'https:' ? httpsRequest : httpRequest;
  const req = requestFn(target, {
    headers: { 'User-Agent': 'kraki-updater', ...headers },
    method: 'GET',
  }, onResponse);

  req.setTimeout(timeoutMs, () => {
    req.destroy(new Error(`Request timed out after ${timeoutMs}ms`));
  });

  return req;
}

function createProxiedRequest(
  target: URL,
  proxyUrl: URL,
  headers: Record<string, string>,
  timeoutMs: number,
  onResponse: (res: IncomingMessage) => void,
  onError: (err: Error) => void,
) {
  const proxyAuth = buildProxyAuthHeader(proxyUrl);
  const proxyHeaders: Record<string, string> = {
    Host: `${target.hostname}:${target.port || '443'}`,
    'User-Agent': 'kraki-updater',
  };
  if (proxyAuth) {
    proxyHeaders['Proxy-Authorization'] = proxyAuth;
  }

  const options: HttpRequestOptions = {
    host: proxyUrl.hostname,
    port: proxyUrl.port ? Number(proxyUrl.port) : proxyUrl.protocol === 'https:' ? 443 : 80,
    method: 'CONNECT',
    path: `${target.hostname}:${target.port || '443'}`,
    headers: proxyHeaders,
  };

  const connectReq = (proxyUrl.protocol === 'https:' ? httpsRequest : httpRequest)(options);
  connectReq.setTimeout(timeoutMs, () => {
    connectReq.destroy(new Error(`Proxy connection timed out after ${timeoutMs}ms`));
  });

  connectReq.on('connect', (res, socket, head) => {
    if (res.statusCode !== 200) {
      socket.destroy();
      onResponse(Object.assign(res, { statusCode: res.statusCode ?? 502 }));
      return;
    }

    if (head.length > 0) {
      socket.unshift(head);
    }

    const tunneledOptions: HttpsRequestOptions & { socket: typeof socket } = {
      agent: false,
      headers: { 'User-Agent': 'kraki-updater', ...headers },
      host: target.hostname,
      method: 'GET',
      path: `${target.pathname}${target.search}`,
      port: target.port ? Number(target.port) : 443,
      servername: target.hostname,
      socket,
    };
    const tunneledReq = httpsRequest(tunneledOptions, onResponse);

    tunneledReq.setTimeout(timeoutMs, () => {
      tunneledReq.destroy(new Error(`Request timed out after ${timeoutMs}ms`));
    });
    tunneledReq.on('error', (err) => {
      socket.destroy();
      onError(err);
    });
    tunneledReq.end();
  });

  return connectReq;
}

/** A redirect the updater refuses to follow; retrying can't change it. */
class RedirectPolicyError extends Error {}

/** Follow a redirect, never from https to plain http (update downloads are
 *  installed as executables). */
function followRedirect(
  from: URL, location: string, redirects: number, headers: Record<string, string>, timeoutMs: number,
): Promise<IncomingMessage> {
  const next = new URL(location, from);
  if (from.protocol === 'https:' && next.protocol !== 'https:') {
    return Promise.reject(new RedirectPolicyError(`Refusing insecure redirect to ${next.origin}`));
  }
  return sendRequest(next.toString(), redirects + 1, true, headers, timeoutMs);
}

/**
 * `headers` (e.g. `Range`) go to every hop of the redirect chain.
 * `timeoutMs` is an idle timeout on the connection; it stays armed while the
 * body is read unless the caller clears it (`res.socket.setTimeout(0)`).
 */
function sendRequest(
  url: string, redirects = 0, follow = true, headers: Record<string, string> = {}, timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    if (redirects > MAX_REDIRECTS) {
      reject(new RedirectPolicyError(`Too many redirects while fetching ${url}`));
      return;
    }

    const target = new URL(url);
    const proxyUrl = getProxyForUrl(url);
    const req = proxyUrl ? createProxiedRequest(target, proxyUrl, headers, timeoutMs, (res) => {
      const location = getLocation(res.headers.location);
      if (follow && isRedirect(res.statusCode) && location) {
        res.resume();
        followRedirect(target, location, redirects, headers, timeoutMs).then(resolve, reject);
        return;
      }
      resolve(res);
    }, reject) : createDirectRequest(target, headers, timeoutMs, (res) => {
      const location = getLocation(res.headers.location);
      if (follow && isRedirect(res.statusCode) && location) {
        res.resume();
        followRedirect(target, location, redirects, headers, timeoutMs).then(resolve, reject);
        return;
      }
      resolve(res);
    });

    req.on('error', reject);
    req.end();
  });
}

/** Largest text response read into memory (release JSON, checksums). */
const MAX_TEXT_RESPONSE_BYTES = 8 * 1024 * 1024;

function readResponseText(res: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    res.setEncoding('utf8');
    res.on('data', (chunk: string) => {
      data += chunk;
      if (data.length > MAX_TEXT_RESPONSE_BYTES) {
        res.destroy(new Error('Response too large'));
      }
    });
    res.on('end', () => resolve(data));
    res.on('error', reject);
  });
}

export async function fetchJson<T>(url: string): Promise<T> {
  const res = await sendRequest(url);
  if (res.statusCode !== 200) {
    throw new Error(`HTTP ${res.statusCode}`);
  }

  const data = await readResponseText(res);
  return JSON.parse(data) as T;
}

function fetchJsonArray(url: string): Promise<GitHubRelease[]> {
  return fetchJson<GitHubRelease[]>(url);
}

/** The CLI version of a formal CLI release, or null for anything else. */
function formalCliVersion(r: GitHubRelease): string | null {
  // Never offer a draft or pre-release (dogfood builds, docs/dogfood.md).
  if (r.draft || r.prerelease || typeof r.tag_name !== 'string') return null;
  const tag = r.tag_name;
  // Support both v* and tentacle-v* tag formats
  if (tag.startsWith('v')) {
    const version = tag.slice(1);
    // Skip non-tentacle releases (e.g. head-v*, web-v*)
    if (!/^\d+\.\d+\.\d+/.test(version)) return null;
    // Only consider releases with CLI binary assets
    return r.assets?.some(a => a.name.startsWith('kraki-cli-')) ? version : null;
  }
  if (tag.startsWith('tentacle-v')) return tag.slice('tentacle-v'.length);
  return null;
}

export async function fetchLatestVersion(): Promise<string | null> {
  // GitHub's "latest" release is reserved for formal CLI tags (release.yml),
  // so however many other releases pile up above it, this finds it.
  try {
    const latest = formalCliVersion(await fetchJson<GitHubRelease>(`https://api.github.com/repos/${GITHUB_REPO}/releases/latest`));
    if (latest) return latest;
  } catch { /* fall back to the list */ }
  try {
    const releases = await fetchJsonArray(`https://api.github.com/repos/${GITHUB_REPO}/releases?per_page=100`);
    for (const r of releases) {
      const version = formalCliVersion(r);
      if (version) return version;
    }
    return null;
  } catch {
    return null;
  }
}

// ── Kraki for Windows releases ──────────────────────────

export const WINDOWS_APP_DOWNLOAD_URL = 'https://kraki.chat/download/windows';

/** The Kraki for Windows installer of a version (release `win-v<version>`). */
export function windowsAppInstallerAsset(version: string): string {
  return `Kraki-Setup-${version}-x64.exe`;
}

/** The app version of a formal Kraki for Windows release, or null. */
export function windowsAppReleaseVersion(r: GitHubRelease): string | null {
  if (r.draft || r.prerelease || typeof r.tag_name !== 'string') return null;
  const version = r.tag_name.match(/^win-v(\d+\.\d+\.\d+)$/)?.[1];
  if (!version) return null;
  return r.assets?.some((a) => a.name === windowsAppInstallerAsset(version)) ? version : null;
}

/** `…/releases/download/win-v0.1.11/Kraki-Setup-0.1.11-x64.exe` → `0.1.11`. */
export function windowsAppVersionFromDownloadUrl(url: string | null | undefined): string | null {
  const m = url?.match(/^https:\/\/github\.com\/corelli18512\/kraki\/releases\/download\/win-v(\d+\.\d+\.\d+)\/Kraki-Setup-(\d+\.\d+\.\d+)-x64\.exe$/);
  return m && m[1] === m[2] ? m[1] : null;
}

/** Where a URL redirects to (not followed), or null when it doesn't. */
export async function fetchRedirectLocation(url: string): Promise<string | null> {
  const res = await sendRequest(url, 0, false);
  res.resume();
  const location = getLocation(res.headers.location);
  return isRedirect(res.statusCode) && location ? new URL(location, url).toString() : null;
}

export interface WindowsAppReleaseDeps {
  fetchReleases: () => Promise<GitHubRelease[]>;
  fetchRedirectLocation: (url: string) => Promise<string | null>;
}

/**
 * Newest formal Kraki for Windows version: the highest `win-v*` release on the
 * first page of releases (no draft, no pre-release, with its installer). When
 * GitHub's API refuses (60 unauthenticated requests an hour per IP), the
 * download link kraki.chat redirects to names it.
 */
export async function fetchLatestWindowsAppVersion(deps: WindowsAppReleaseDeps = {
  fetchReleases: () => fetchJsonArray(`https://api.github.com/repos/${GITHUB_REPO}/releases?per_page=100`),
  fetchRedirectLocation,
}): Promise<string | null> {
  try {
    let best: string | null = null;
    for (const r of await deps.fetchReleases()) {
      const v = windowsAppReleaseVersion(r);
      if (v && (!best || isNewer(v, best))) best = v;
    }
    if (best) return best;
  } catch { /* fall back to the download link */ }
  try {
    return windowsAppVersionFromDownloadUrl(await deps.fetchRedirectLocation(WINDOWS_APP_DOWNLOAD_URL));
  } catch {
    return null;
  }
}

// ── Cached update check (for startup hint) ──────────────

interface UpdateCheckCache {
  latestVersion: string;
  checkedAt: number;
}

function getCachePath(): string {
  return join(getKrakiHome(), CHECK_CACHE_FILE);
}

function readCache(): UpdateCheckCache | null {
  try {
    const data = JSON.parse(readFileSync(getCachePath(), 'utf8'));
    if (Date.now() - data.checkedAt < CHECK_INTERVAL_MS) {
      return data;
    }
  } catch { /* ignore */ }
  return null;
}

export function writeCache(latestVersion: string): void {
  try {
    getConfigDir();
    writeFileSync(getCachePath(), JSON.stringify({ latestVersion, checkedAt: Date.now() }));
  } catch { /* ignore */ }
}

/**
 * Check for update with a timeout. Returns the latest version if newer, null otherwise.
 * Uses cache if available, otherwise fetches with a 2s timeout.
 */
export async function checkForUpdate(currentVersion: string, timeoutMs = 2000): Promise<string | null> {
  // Check cache first (instant)
  const cached = readCache();
  if (cached) {
    return isNewer(cached.latestVersion, currentVersion) ? cached.latestVersion : null;
  }

  // Fetch with timeout
  try {
    const latest = await Promise.race([
      fetchLatestVersion(),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), timeoutMs)),
    ]);
    if (latest) {
      writeCache(latest);
      return isNewer(latest, currentVersion) ? latest : null;
    }
  } catch { /* silent */ }
  return null;
}

/** Semantic-version order, including pre-releases (`1.2.0-beta.1` < `1.2.0`). */
export function isNewer(latest: string, current: string): boolean {
  const split = (v: string) => {
    const [core, pre = ''] = v.replace(/^v/, '').split('+')[0].split(/-(.*)/s);
    return { core: core.split('.').map((n) => Number.parseInt(n, 10) || 0), pre: pre ? pre.split('.') : [] };
  };
  const l = split(latest), c = split(current);
  for (let i = 0; i < 3; i++) {
    if ((l.core[i] ?? 0) !== (c.core[i] ?? 0)) return (l.core[i] ?? 0) > (c.core[i] ?? 0);
  }
  if (l.pre.length === 0 || c.pre.length === 0) return l.pre.length === 0 && c.pre.length > 0;
  for (let i = 0; i < Math.min(l.pre.length, c.pre.length); i++) {
    const a = l.pre[i], b = c.pre[i];
    if (a === b) continue;
    const na = /^\d+$/.test(a), nb = /^\d+$/.test(b);
    if (na && nb) return Number(a) > Number(b);
    if (na !== nb) return nb; // alphanumeric outranks numeric
    return a > b;
  }
  return l.pre.length > c.pre.length;
}

export async function stopDaemonForUpdate(
  deps: { isDaemonRunning: () => boolean; stopDaemon: () => boolean },
  intervalMs = 500,
  maxAttempts = 10,
): Promise<void> {
  if (!deps.isDaemonRunning()) return;
  if (!deps.stopDaemon()) {
    throw new Error('Refusing to update: the running daemon could not be safely identified and stopped');
  }
  for (let i = 0; i < maxAttempts; i++) {
    if (!deps.isDaemonRunning()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  if (deps.isDaemonRunning()) {
    throw new Error(`Refusing to update: the daemon did not exit within ${(intervalMs * maxAttempts) / 1000} seconds`);
  }
}

export async function performUpdate(currentVersion: string): Promise<void> {
  const spinner = ora({ text: 'Checking for updates…', indent: 2 }).start();

  const latest = await fetchLatestVersion();
  if (!latest) {
    spinner.fail('Could not check for updates');
    process.exitCode = 1;
    return;
  }

  if (!isNewer(latest, currentVersion)) {
    spinner.succeed(`Already on the latest version (${currentVersion})`);
    return;
  }

  const method = detectInstallMethod();
  if (method !== 'npm' && method !== 'sea') {
    spinner.fail('Cannot determine install method. Update manually.');
    process.exitCode = 1;
    return;
  }
  spinner.text = `Updating ${currentVersion} → ${latest}…`;

  // Import daemon management upfront — needed for pre-update stop and post-update restart
  const { isDaemonRunning, stopDaemon, startDaemon } = await import('./daemon.js');
  const daemonWasRunning = isDaemonRunning();

  // Probe FDA BEFORE the binary is replaced. After replacement the kernel
  // detects cdhash mismatch between the running process and the new file on
  // disk, causing TCC-protected reads to fail at vnode level even when FDA is
  // granted — making the probe unreliable post-update.
  let fdaNeedsPrompt = false;
  if (platform() === 'darwin') {
    const fdaStatus = await probeFda();
    fdaNeedsPrompt = fdaStatus === 'denied';
  }

  // Stop the daemon before the install. This serves two purposes:
  //  1. On Windows, a running .exe is locked by the OS and cannot be renamed
  //     or overwritten — without this, SEA updates fail with EBUSY and npm
  //     -g installs fail when the running process holds the file open.
  //  2. SIGTERM triggers the daemon's graceful shutdown path, which aborts
  //     active SDK sessions cleanly so events.jsonl gets a proper `abort`
  //     event. Skipping this leaves orphaned tool_use blocks in the
  //     conversation history and the next resume hits CAPIError 400.
  // Wait briefly for the process to release locks / finish flushing.
  // Download and verify BEFORE stopping the daemon: the computer stays online
  // during the download, and a failed download or checksum leaves it running.
  let installStaged: (() => void) | undefined;
  if (method === 'sea') {
    try {
      installStaged = await prepareBinaryUpdate(latest, downloadSpinner(spinner));
    } catch (err) {
      spinner.fail((err as Error).message);
      throw err;
    }
  }

  // From stopping the daemon until it runs again, Ctrl-C must not leave this
  // computer offline: it is held, the update finishes (or fails and starts
  // the old daemon again), then the CLI exits 130.
  const releaseInterrupts = holdInterrupts(() => {
    const notice = 'Finishing the update first; Kraki stops when the daemon runs again…';
    if (spinner.isSpinning) spinner.text = notice;
    else console.log(chalk.dim(`  ${notice}`));
  });

  if (daemonWasRunning) {
    spinner.text = `Stopping daemon before update…`;
    try {
      await stopDaemonForUpdate({ isDaemonRunning, stopDaemon });
    } catch (err) {
      spinner.fail((err as Error).message);
      releaseInterrupts();
      throw err;
    }
  }

  let installCompleted = false;
  try {
    switch (method) {
      case 'npm':
        await updateViaNpm(latest);
        break;
      case 'sea':
        spinner.text = 'Installing…';
        installStaged!();
        break;
    }

    spinner.succeed(`Updated ${chalk.dim(currentVersion)} → ${chalk.green(latest)}`);
    installCompleted = true;
    writeCache(latest);

    // Show FDA guidance if it was denied before the update. We don't re-probe
    // or poll here because the binary replacement invalidates the running
    // process's TCC identity (kernel cdhash mismatch → vnode-level EPERM),
    // so pollFda() would never detect the grant from this process.
    if (fdaNeedsPrompt) {
      console.log('');
      console.log(chalk.dim('  💡 Grant Full Disk Access to eliminate the "data from other apps" dialog.'));
      console.log(chalk.dim('  Open: System Settings → Privacy & Security → Full Disk Access → add kraki'));
      if (detectAppBundle()) {
        console.log(chalk.dim('  (The .app bundle preserves FDA across updates — grant once only)'));
      }
      console.log('');
    }

    // Restart daemon if it was running before the update
    if (daemonWasRunning) {
      console.log(chalk.dim('  Restarting daemon…'));
      // Ensure it's fully stopped (may still be running on non-Windows)
      if (isDaemonRunning()) stopDaemon();
      const { loadConfig } = await import('./config.js');
      const config = loadConfig();
      if (config) {
        await startDaemon(config);
        console.log(chalk.green('  ✔ Daemon restarted'));
      } else {
        throw new Error('Update installed, but daemon restart failed because the Kraki config could not be loaded');
      }
    }
  } catch (err) {
    // If installation itself failed after stopping the old daemon, make one
    // best-effort BACKGROUND recovery attempt. Once installation completed,
    // however, a restart failure is final and must remain visible — never retry
    // ambiguously and never run the worker in this interactive updater process.
    if (!installCompleted && daemonWasRunning && !isDaemonRunning()) {
      try {
        const { loadConfig } = await import('./config.js');
        const config = loadConfig();
        if (config) await startDaemon(config);
      } catch { /* preserve the original update/restart failure below */ }
    }
    spinner.fail(`Update failed: ${(err as Error).message}`);
    throw err;
  } finally {
    releaseInterrupts();
  }
}

// ── npm update ──────────────────────────────────────────

/**
 * The npm prefix that owns a global install of this package:
 * `<prefix>/lib/node_modules/@kraki/tentacle` (macOS/Linux) or
 * `<prefix>/node_modules/@kraki/tentacle` (Windows). Null for any other layout.
 */
export function npmPrefixForPackageRoot(packageRoot: string): string | null {
  const scopeDir = dirname(packageRoot);
  const nodeModules = dirname(scopeDir);
  if (basename(scopeDir) !== '@kraki' || basename(nodeModules) !== 'node_modules') return null;
  const parent = dirname(nodeModules);
  return basename(parent) === 'lib' ? dirname(parent) : parent;
}

function installedVersion(packageRoot: string): string | null {
  try {
    return (JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')) as { version?: string }).version ?? null;
  } catch {
    return null;
  }
}

/** npm's error output in one or two lines instead of its whole log (K-274). */
export function summarizeNpmError(output: string, prefix: string | null): string {
  if (/\bEACCES\b/.test(output)) {
    return `npm could not write to ${prefix ?? 'its global folder'} (permission denied). `
      + `Run \`sudo npm install -g ${NPM_PACKAGE}\`, or let npm install globally without sudo: `
      + 'https://docs.npmjs.com/resolving-eacces-permissions-errors-when-installing-packages-globally';
  }
  const lines = output.split(/\r?\n/).map((l) => l.trim())
    .filter((l) => /^npm (error|ERR!)/.test(l) && !/A complete log of this run|^npm (error|ERR!)\s*$/.test(l));
  return lines.slice(0, 2).join(' ') || 'npm install failed';
}

export interface NpmUpdateDeps {
  scriptPath: string;
  exec: (cmd: string) => void;
}

export async function updateViaNpm(
  version: string,
  deps: NpmUpdateDeps = {
    scriptPath: process.argv[1] ?? '',
    exec: (cmd) => { execSync(cmd, { stdio: 'pipe', encoding: 'utf8' }); },
  },
): Promise<void> {
  const { scriptPath } = deps;
  // Detect npm vs pnpm
  const usePnpm = scriptPath.includes('.pnpm') || scriptPath.includes('pnpm');
  let packageRoot: string | null = null;
  try { packageRoot = resolve(dirname(realpathSync(scriptPath)), '..'); } catch { /* unknown layout */ }
  // Update the install that is running: a bare `npm install -g` used npm's
  // current prefix (another Node version, nvm, a changed npm config) and
  // reported success while this kraki stayed old (K-274).
  const prefix = !usePnpm && packageRoot ? npmPrefixForPackageRoot(packageRoot) : null;
  const cmd = usePnpm
    ? `pnpm add -g ${NPM_PACKAGE}@${version}`
    : `npm install -g${prefix ? ` --prefix ${JSON.stringify(prefix)}` : ''} ${NPM_PACKAGE}@${version}`;

  try {
    deps.exec(cmd);
  } catch (err) {
    const e = err as { stderr?: string; stdout?: string; message?: string };
    throw new Error(summarizeNpmError(`${e.stderr ?? ''}\n${e.stdout ?? ''}\n${e.message ?? ''}`, prefix));
  }

  // pnpm keeps each version in its own .pnpm/<name>@<version> directory, so
  // the old package root can stay at the old version after a good update.
  const now = !usePnpm && packageRoot ? installedVersion(packageRoot) : null;
  if (!usePnpm && packageRoot && now !== null && now !== version) {
    throw new Error(`npm installed ${version} somewhere else; this kraki (${packageRoot}) is still ${now}. `
      + `Update it with the npm that installed it: npm install -g ${NPM_PACKAGE}@${version}`);
  }
}

// ── SEA binary update ───────────────────────────────────

export function getPlatformAssetName(): string {
  const platform = process.platform === 'darwin' ? 'macos'
    : process.platform === 'win32' ? 'windows'
    : process.platform;
  const arch = process.arch;
  const ext = process.platform === 'win32' ? '.exe' : '';
  return `kraki-cli-${platform}-${arch}${ext}`;
}

/**
 * Detect if the current binary lives inside a .app bundle.
 * Returns the .app directory path, or null if standalone.
 *
 * Expected layout: <prefix>/Kraki.app/Contents/MacOS/kraki
 */
function detectAppBundle(): string | null {
  const realPath = realpathSync(process.execPath);
  const macosDir = dirname(realPath);
  const contentsDir = dirname(macosDir);
  const appDir = dirname(contentsDir);

  if (
    macosDir.endsWith('/MacOS') &&
    contentsDir.endsWith('/Contents') &&
    appDir.endsWith('.app') &&
    existsSync(join(contentsDir, 'Info.plist'))
  ) {
    return appDir;
  }
  return null;
}

/**
 * Get the .app bundle asset name for macOS.
 * e.g. "kraki-macos-arm64.app.tar.gz"
 */
export function getAppBundleAssetName(): string {
  return `kraki-macos-${process.arch}.app.tar.gz`;
}

/** `kraki update`'s download progress and retries, shown on its spinner. */
export function downloadSpinner(spinner: { text: string }): DownloadReporter {
  return {
    onProgress: (received, total) => {
      if (total > 0) {
        const pct = Math.floor((received / total) * 100);
        spinner.text = `Downloading ${pct}% (${formatBytes(received)} / ${formatBytes(total)})…`;
      } else {
        spinner.text = `Downloading ${formatBytes(received)}…`;
      }
    },
    onRetry: ({ received, total, delayMs }) => {
      const at = total > 0 ? `${Math.floor((received / total) * 100)}%` : formatBytes(received);
      spinner.text = `Download interrupted at ${at}; resuming in ${Math.round(delayMs / 1000)}s…`;
    },
  };
}

export interface DownloadReporter {
  onProgress: (received: number, total: number) => void;
  onRetry: (retry: DownloadRetry) => void;
}

/**
 * Download and verify the release for this platform into a private temp
 * directory. Returns the step that installs it (run after the daemon stops).
 */
async function prepareBinaryUpdate(version: string, reporter: DownloadReporter): Promise<() => void> {
  // Try v* tag first, fall back to tentacle-v*
  let release: GitHubRelease;
  try {
    release = await fetchJson(`https://api.github.com/repos/${GITHUB_REPO}/releases/tags/v${version}`);
  } catch {
    release = await fetchJson(`https://api.github.com/repos/${GITHUB_REPO}/releases/tags/tentacle-v${version}`);
  }

  // macOS: prefer .app bundle update to preserve TCC/FDA grants
  if (process.platform === 'darwin') {
    const appBundleName = getAppBundleAssetName();
    const appAsset = release.assets?.find((a) => a.name === appBundleName);
    if (appAsset) {
      return prepareAppBundleUpdate(release, appAsset, reporter);
    }
    // Fall through to standalone binary update if .app asset not found
  }

  const assetName = getPlatformAssetName();
  const asset = release.assets?.find((a) => a.name === assetName);
  if (!asset) {
    throw new Error(`No binary found for ${assetName} in release v${version}`);
  }

  const downloadUrl = asset.browser_download_url;
  const currentBinary = process.execPath;

  // A fresh 0700 directory with an unpredictable name: a fixed /tmp path let
  // another local user pre-create or swap the file between check and install.
  const workDir = mkdtempSync(join(tmpdir(), 'kraki-update-'));
  const tmpPath = join(workDir, assetName);
  try {
    await downloadFile(downloadUrl, tmpPath, reporter.onProgress, { onRetry: reporter.onRetry });
    await verifyReleaseChecksum(release, assetName, tmpPath);

    if (process.platform !== 'win32') chmodSync(tmpPath, 0o755);
    // macOS: strip quarantine/provenance xattrs on the temp file *before*
    // copying so the installed binary is clean from the start.
    if (process.platform === 'darwin') stripProvenance(tmpPath);
  } catch (err) {
    rmSync(workDir, { recursive: true, force: true });
    throw err;
  }

  // Replace current binary — try direct first, sudo fallback for system dirs
  return () => {
    try {
      replaceBinary(tmpPath, currentBinary);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  };
}

/**
 * The release must list a SHA-256 for the asset and the download must match
 * it. Fails closed: an install never proceeds unverified.
 */
async function verifyReleaseChecksum(release: GitHubRelease, assetName: string, path: string): Promise<void> {
  const checksumAsset = release.assets?.find((a) => a.name === 'SHA256SUMS.txt');
  if (!checksumAsset) throw new Error(`Release ${release.tag_name} has no SHA256SUMS.txt; refusing to install`);
  const expectedHash = parseChecksum(await fetchText(checksumAsset.browser_download_url), assetName);
  if (!expectedHash) throw new Error(`SHA256SUMS.txt has no entry for ${assetName}; refusing to install`);
  const actualHash = await hashFile(path);
  if (actualHash !== expectedHash) {
    throw new Error(`Checksum mismatch for ${assetName}: expected ${expectedHash.slice(0, 12)}…, got ${actualHash.slice(0, 12)}…`);
  }
}

// ── macOS .app bundle update ────────────────────────────

async function prepareAppBundleUpdate(
  release: GitHubRelease,
  appAsset: { name: string; browser_download_url: string },
  reporter: DownloadReporter,
): Promise<() => void> {
  const tmpDir = mkdtempSync(join(tmpdir(), 'kraki-app-update-'));
  const tarPath = join(tmpDir, appAsset.name);
  let extractedApp: string;
  try {
    await downloadFile(appAsset.browser_download_url, tarPath, reporter.onProgress, { onRetry: reporter.onRetry });
    await verifyReleaseChecksum(release, appAsset.name, tarPath);
    execSync(`tar -xzf "${tarPath}" -C "${tmpDir}"`, { stdio: 'ignore' });
    extractedApp = join(tmpDir, 'Kraki.app');
    if (!existsSync(extractedApp)) throw new Error('Extracted .app bundle not found');
  } catch (err) {
    rmSync(tmpDir, { recursive: true, force: true });
    throw err;
  }

  return () => installAppBundle(tmpDir, extractedApp);
}

function installAppBundle(tmpDir: string, extractedApp: string): void {
  // Strip quarantine/provenance xattrs
  stripProvenance(extractedApp);

  // Unregister the TEMP extract from Launch Services. `tar` extraction + any
  // system scan can register this throwaway path under our bundle id; if it
  // lingers, TCC's responsible-bundle resolver sees a duplicate
  // `chat.kraki.cli` at a path that will vanish after the update, which is
  // a proven cause of "permissions lost after every update".
  unregisterAppBundlePath(extractedApp);

  // Determine target location
  const existingAppDir = detectAppBundle();
  const appHome = join(
    process.env.HOME || process.env.USERPROFILE || '',
    '.local', 'share', 'kraki',
  );
  const targetAppDir = existingAppDir || join(appHome, 'Kraki.app');

  // Replace .app bundle
  mkdirSync(dirname(targetAppDir), { recursive: true });
  const backupDir = targetAppDir + '.bak';
  rmSync(backupDir, { recursive: true, force: true });

  try {
    if (existsSync(targetAppDir)) {
      renameSync(targetAppDir, backupDir);
    }
    renameSync(extractedApp, targetAppDir);

    // If migrating from standalone binary → .app bundle, create symlink
    if (!existingAppDir) {
      const currentBinary = process.execPath;
      const binDir = dirname(currentBinary);
      const binName = 'kraki';
      const linkPath = join(binDir, binName);
      const appBinary = join(targetAppDir, 'Contents', 'MacOS', 'kraki');

      // Remove the old standalone binary and replace with symlink
      try { unlinkSync(linkPath); } catch { /* ignore */ }
      symlinkSync(appBinary, linkPath);
    }

    // Clean up backup
    rmSync(backupDir, { recursive: true, force: true });

    // Re-register the new bundle with Launch Services so System Settings keeps
    // showing it by name and icon and the bundle-id lookup stays unambiguous.
    //
    // Pass targetAppDir explicitly. The no-argument form derives the bundle from
    // the RUNNING process's execPath, which at this point is the old bundle that
    // was just renamed to <target>.bak — and in the standalone-to-bundle
    // migration it resolves to null, so the newly installed bundle was never
    // registered at all.
    //
    // Registration alone does NOT preserve TCC grants across an update; only the
    // launch mechanism does that (see buildLaunchdPlist in daemon.ts). Best-effort;
    // never fatal if lsregister is unavailable.
    registerKrakiAppBundle(targetAppDir);
    // Purge zombie Launch Services entries left by prior updates / test
    // builds (paths that no longer exist under /private/tmp, DerivedData,
    // etc.). Without this, TCC can mis-resolve the daemon's bundle and
    // re-prompt for every service even though the canonical bundle is fine.
    cleanupStaleBundleEntries(targetAppDir);
  } catch (err) {
    // Restore backup on failure
    if (existsSync(backupDir)) {
      rmSync(targetAppDir, { recursive: true, force: true });
      try { renameSync(backupDir, targetAppDir); } catch { /* ignore */ }
    }
    rmSync(tmpDir, { recursive: true, force: true });
    throw err;
  }

  rmSync(tmpDir, { recursive: true, force: true });
}

function replaceBinary(source: string, target: string): void {
  const backupPath = target + '.bak';

  // Clean up stale .bak from a prior failed update attempt
  try { unlinkSync(backupPath); } catch { /* ignore */ }

  try {
    renameSync(target, backupPath);
  } catch (err: unknown) {
    if (isPermissionError(err)) {
      if (process.platform === 'win32') {
        // On Windows, EACCES/EBUSY typically means the binary is locked by
        // another process. Don't attempt sudo — surface a helpful message.
        try { unlinkSync(source); } catch { /* ignore */ }
        throw new Error(
          'Cannot replace kraki.exe — the file is locked by a running process.\n' +
          '  Stop the daemon with `kraki stop`, close any other Kraki processes, and retry.\n' +
          '  If the problem persists, reinstall:\n' +
          '  irm https://app.kraki.chat/install.ps1 | iex',
        );
      }
      replaceBinaryElevated(source, target);
      return;
    }
    try { unlinkSync(source); } catch { /* ignore */ }
    throw err;
  }

  try {
    // rename won't work cross-filesystem (tmpdir vs install dir), use copy
    copyFileSync(source, target);
    if (process.platform !== 'win32') chmodSync(target, 0o755);
    try { unlinkSync(source); } catch { /* ignore */ }
    try { unlinkSync(backupPath); } catch { /* ignore */ }
  } catch (err) {
    // Restore backup
    try { renameSync(backupPath, target); } catch { /* ignore */ }
    try { unlinkSync(source); } catch { /* ignore */ }
    throw err;
  }
}

function replaceBinaryElevated(source: string, target: string): void {
  try {
    execSync(
      `sudo cp "${source}" "${target}" && sudo chmod 755 "${target}"`,
      { stdio: 'inherit' },
    );
    try { unlinkSync(source); } catch { /* ignore */ }
  } catch {
    try { unlinkSync(source); } catch { /* ignore */ }
    throw new Error(
      'Permission denied. To fix, reinstall to a user-writable location:\n' +
      '  curl -fsSL https://app.kraki.chat/install.sh | bash',
    );
  }
}

function isPermissionError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'EACCES' || code === 'EPERM' || code === 'EBUSY';
}

/** Strip com.apple.provenance / quarantine xattrs so CSM 2 doesn't SIGKILL the binary. */
function stripProvenance(filePath: string): void {
  try {
    execSync(`xattr -cr "${filePath}"`, { stdio: 'ignore' });
  } catch { /* best-effort — xattr may not exist or may fail */ }
}

/** SHA-256 of a file, streamed (a Windows installer is ~150 MB). */
export async function hashFile(path: string): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(createReadStream(path), hash);
  return hash.digest('hex');
}

export function parseChecksum(checksumData: string, assetName: string): string | null {
  for (const line of checksumData.split('\n')) {
    const parts = line.trim().split(/\s+/);
    if (parts.length >= 2 && parts[1] === assetName) {
      return parts[0];
    }
  }
  return null;
}

export function fetchText(url: string): Promise<string> {
  return sendRequest(url).then(async (res) => {
    if (res.statusCode !== 200) {
      throw new Error(`HTTP ${res.statusCode}`);
    }
    return readResponseText(res);
  });
}

export interface DownloadOptions {
  /** Attempts in a row that add no new bytes before giving up. */
  maxAttempts?: number;
  /** Delay before the first retry; doubles per fruitless attempt up to `maxRetryDelayMs`. */
  retryDelayMs?: number;
  maxRetryDelayMs?: number;
  /** No response headers for this long (from connecting on) ends the attempt. */
  requestTimeoutMs?: number;
  /** No body bytes for this long ends the attempt; the next one resumes. */
  stallTimeoutMs?: number;
  onRetry?: (retry: DownloadRetry) => void;
}

export interface DownloadRetry {
  /** The attempt that just failed, counted from 1. */
  attempt: number;
  /** Bytes already in the file; the next attempt asks for the rest. */
  received: number;
  /** Size of the whole file, 0 while unknown. */
  total: number;
  delayMs: number;
  error: Error;
}

// 8 fruitless attempts wait 10+20+40+80+160+160+160 s ≈ 10.5 min in total.
const DOWNLOAD_MAX_ATTEMPTS = 8;
const DOWNLOAD_RETRY_DELAY_MS = 10_000;
const DOWNLOAD_MAX_RETRY_DELAY_MS = 160_000;
const DOWNLOAD_STALL_TIMEOUT_MS = 60_000;

/** A download failure that another attempt can't fix (404, disk full). */
class FatalDownloadError extends Error {}

function fileSize(path: string): number {
  try { return statSync(path).size; } catch { return 0; }
}

/** `Content-Range: bytes <start>-<end>/<total>`; a 416 sends `bytes` `*` `/<total>`. */
function parseContentRange(header: string | undefined): { start: number | null; total: number | null } | null {
  const m = /^bytes (?:(\d+)-\d+|\*)\/(\d+|\*)$/.exec(header?.trim() ?? '');
  if (!m) return null;
  return { start: m[1] === undefined ? null : Number(m[1]), total: m[2] === '*' ? null : Number(m[2]) };
}

/**
 * One request for the bytes `dest` doesn't have yet. Resolves when the file
 * is complete; throws when the attempt ends early (a later one resumes) or
 * with FatalDownloadError.
 */
async function downloadAttempt(
  url: string,
  dest: string,
  file: { total: number },
  timeouts: { requestMs: number; stallMs: number },
  onBytes: (received: number) => void,
): Promise<void> {
  const offset = fileSize(dest);
  // Every attempt starts from `url`: a signed CDN URL it redirected to
  // earlier may have expired.
  const res = await sendRequest(url, 0, true, offset > 0 ? { Range: `bytes=${offset}-` } : {}, timeouts.requestMs);
  const status = res.statusCode ?? 0;
  const range = parseContentRange(res.headers['content-range']);

  if (status === 416 && offset > 0) {
    res.destroy();
    const total = range?.total ?? file.total;
    if (total === offset) { file.total = total; return; }
    unlinkSync(dest);
    throw new Error('Range not satisfiable; restarting the download');
  }
  if (status !== 200 && status !== 206) {
    res.destroy();
    const message = `Download failed: HTTP ${status}`;
    throw status >= 500 || status === 408 || status === 429 ? new Error(message) : new FatalDownloadError(message);
  }

  let start = 0;
  if (status === 206) {
    // Append only where the file ends, and only to the same file.
    if (range?.start !== offset || (range.total !== null && file.total > 0 && range.total !== file.total)) {
      res.destroy();
      try { unlinkSync(dest); } catch { /* ignore */ }
      file.total = 0;
      throw new Error(`Content-Range ${res.headers['content-range'] ?? '(none)'} doesn't continue at byte ${offset}; restarting the download`);
    }
    start = offset;
    if (range.total !== null) file.total = range.total;
  } else {
    // 200: the whole file again (the server ignored Range, or none was sent).
    const contentLength = Number.parseInt(res.headers['content-length'] ?? '', 10);
    file.total = Number.isFinite(contentLength) && contentLength > 0 ? contentLength : 0;
  }

  // The request timeout covers connecting and the response headers; from here
  // the stall timer governs the body.
  res.socket?.setTimeout(0);

  const out = createWriteStream(dest, { flags: start > 0 ? 'a' : 'w' });
  const closed = new Promise<void>((resolve) => out.once('close', () => resolve()));
  // pipeline() passes either side's error to the other: remember which failed first.
  let failedSide: 'read' | 'write' | null = null;
  res.on('error', () => { failedSide ??= 'read'; });
  out.on('error', () => { failedSide ??= 'write'; });

  let stall: NodeJS.Timeout | undefined;
  const armStall = () => {
    clearTimeout(stall);
    stall = setTimeout(() => {
      res.destroy(new Error(`No data for ${timeouts.stallMs / 1000}s`));
    }, timeouts.stallMs);
  };
  let received = start;
  res.on('data', (chunk: Buffer) => {
    received += chunk.length;
    armStall();
    onBytes(received);
  });
  armStall();
  try {
    await pipeline(res, out);
  } catch (err) {
    // Writing failed (disk full, no access): another attempt won't help.
    if (failedSide === 'write') throw new FatalDownloadError((err as Error).message);
    throw err;
  } finally {
    clearTimeout(stall);
    await closed;
  }

  const size = fileSize(dest);
  if (file.total > 0 && size !== file.total) {
    if (size > file.total) unlinkSync(dest);
    throw new Error(`Connection closed at ${size} of ${file.total} bytes`);
  }
}

/**
 * Download `url` to `dest`. A dropped, reset or stalled connection doesn't
 * fail the download: it retries with backoff and resumes with `Range` from
 * the bytes already written (a server that ignores Range sends it all again).
 * An attempt ends when the response headers take over 30 s or the body sends
 * nothing for 60 s. It gives up after `maxAttempts` attempts in a row that add no new bytes, at
 * once on a 4xx. `onProgress` never goes backwards. Callers verify the
 * SHA-256 of the result.
 */
export async function downloadFile(
  url: string,
  dest: string,
  onProgress?: (received: number, total: number) => void,
  options: DownloadOptions = {},
): Promise<void> {
  const maxAttempts = options.maxAttempts ?? DOWNLOAD_MAX_ATTEMPTS;
  const retryDelayMs = options.retryDelayMs ?? DOWNLOAD_RETRY_DELAY_MS;
  const maxRetryDelayMs = options.maxRetryDelayMs ?? DOWNLOAD_MAX_RETRY_DELAY_MS;
  const timeouts = {
    requestMs: options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS,
    stallMs: options.stallTimeoutMs ?? DOWNLOAD_STALL_TIMEOUT_MS,
  };
  const file = { total: 0 };

  let reported = 0;
  let lastTick = 0;
  const report = (received: number, final = false) => {
    // A restarted download stays quiet until it passes where it was.
    if (!onProgress || received < reported) return;
    // Throttle to ~10 updates/sec so the spinner doesn't churn.
    const now = Date.now();
    if (!final && now - lastTick < 100) return;
    lastTick = now;
    reported = received;
    onProgress(received, file.total);
  };

  // A leftover file isn't ours to resume.
  try { unlinkSync(dest); } catch { /* ignore */ }
  let furthest = 0;
  let fruitless = 0;
  for (let attempt = 1; ; attempt++) {
    try {
      await downloadAttempt(url, dest, file, timeouts, (received) => report(received));
      report(fileSize(dest), true);
      return;
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      const received = fileSize(dest);
      if (received > furthest) { furthest = received; fruitless = 0; }
      fruitless++;
      if (error instanceof FatalDownloadError || error instanceof RedirectPolicyError || fruitless >= maxAttempts) {
        try { unlinkSync(dest); } catch { /* ignore */ }
        throw error;
      }
      const delayMs = Math.min(retryDelayMs * 2 ** (fruitless - 1), maxRetryDelayMs);
      options.onRetry?.({ attempt, received, total: file.total, delayMs, error });
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

/** Format bytes as `12.3 MB` / `456 KB` / `78 B`. */
export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}
