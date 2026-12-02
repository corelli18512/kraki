/**
 * One daemon per Kraki home, whoever starts it.
 *
 * Kraki for Windows started the daemon twice at every launch (its main process
 * and its window each brought the PC online, 1–3 s apart), and kept adding
 * more while busy status checks timed out: same device id, so the relay
 * replaced one with the other, the PC flapped offline and turns failed
 * (QA 2026-12 p2 F1). Every daemon start (the supervisor, or a worker that runs
 * without one) therefore holds `<KRAKI_HOME>/daemon.lock` while it runs; a
 * second start finds it held and exits cleanly without starting a worker.
 *
 * The lock file holds `<pid>.<uuid>` and is removed by its owner on exit. A
 * lock left by a daemon that was killed or crashed is taken over:
 *   - its PID no longer exists;
 *   - it was written before this computer booted (Windows reuses PIDs);
 *   - after the wait, its PID belongs to a process that is not a Kraki daemon.
 * The take-over itself runs under `daemon.lock.recover`, so two starts that
 * both found the same dead lock cannot remove each other's new one.
 */

import { linkSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { uptime } from 'node:os';

/** What the holder's PID is now (daemon.ts inspectDaemonProcess). */
export type DaemonLockHolderIdentity = 'daemon' | 'other' | 'gone' | 'unknown';

export interface DaemonLockOptions {
  /** How long a live holder may take to go away (a stop or restart in
   *  progress) before this start gives up. */
  waitMs?: number;
  pollMs?: number;
  /** Checked once, after the wait: is the live holder a Kraki daemon? */
  identify?: (pid: number) => DaemonLockHolderIdentity | Promise<DaemonLockHolderIdentity>;
  /** When this computer booted (ms since epoch). */
  bootedAt?: number;
}

export interface DaemonLock {
  /** Remove the lock if it is still this process's. */
  release: () => void;
}

export type DaemonLockResult = { lock: DaemonLock } | { heldBy: number };

export const DAEMON_LOCK_WAIT_MS = 10_000;
/** A lock seen without its token (a writer without hard links, mid-write) is
 *  taken for abandoned after this long. */
const UNWRITTEN_LOCK_GRACE_MS = 10_000;
/** A take-over takes milliseconds; a recovery lock this old was abandoned. */
const RECOVER_LOCK_STALE_MS = 10_000;
const TOKEN = /^(\d+)\.([A-Za-z0-9-]+)$/;

interface Holder {
  /** Names this particular lock file (its token, or inode + mtime). */
  key: string;
  pid: number | null;
  mtimeMs: number;
}

function readHolder(path: string): Holder | null {
  let text: string;
  let mtimeMs: number;
  let ino: bigint;
  try {
    const st = statSync(path, { bigint: true });
    mtimeMs = Number(st.mtimeMs);
    ino = st.ino;
    text = readFileSync(path, 'utf8');
  } catch {
    return null;
  }
  const token = TOKEN.exec(text);
  if (!token) return { key: `x${ino}-${mtimeMs}`, pid: null, mtimeMs };
  return { key: text, pid: Number(token[1]), mtimeMs };
}

function pidIsGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

/** Stale without asking the OS who the PID is now. */
function obviouslyStale(holder: Holder, bootedAt: number, now: number): boolean {
  if (holder.pid === null) return now - holder.mtimeMs > UNWRITTEN_LOCK_GRACE_MS;
  if (!Number.isSafeInteger(holder.pid) || holder.pid <= 0) return true;
  // Our own PID: a lock left by an earlier process that had this number.
  if (holder.pid === process.pid) return true;
  if (holder.mtimeMs < bootedAt - 5_000) return true;
  return pidIsGone(holder.pid);
}

/**
 * Create `path` holding `token`, or return false if it exists. Written to a
 * private file first and hard-linked into place, so the lock is never seen
 * without its token; exclusive create where hard links are not available.
 */
function publish(path: string, token: string): boolean {
  const tmp = join(dirname(path), `.${randomUUID()}.lock.tmp`);
  writeFileSync(tmp, token, { mode: 0o600, flag: 'wx' });
  try {
    linkSync(tmp, path);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // Windows: a lock its owner is deleting cannot be created yet.
    if (code === 'EEXIST' || (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY'))) return false;
  } finally {
    try { unlinkSync(tmp); } catch { /* gone */ }
  }
  try {
    writeFileSync(path, token, { mode: 0o600, flag: 'wx' });
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EEXIST' || (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY'))) return false;
    throw err;
  }
}

/** Remove the lock named by `held.key`, unless someone replaced it meanwhile. */
function takeOver(path: string, held: Holder, token: string, now: number): void {
  const recover = `${path}.recover`;
  if (!publish(recover, token)) {
    // Another start is taking over right now, or one died doing so.
    const other = readHolder(recover);
    if (other && now - other.mtimeMs > RECOVER_LOCK_STALE_MS) {
      try { if (readHolder(recover)?.key === other.key) unlinkSync(recover); } catch { /* gone */ }
    }
    return;
  }
  try {
    if (readHolder(path)?.key === held.key) unlinkSync(path);
  } catch { /* already gone */ } finally {
    try { if (readFileSync(recover, 'utf8') === token) unlinkSync(recover); } catch { /* gone */ }
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Take the daemon lock at `path`, waiting up to `waitMs` for a live holder to
 * go away. Returns the lock, or the PID of the daemon that holds it.
 */
export async function acquireDaemonLock(path: string, opts: DaemonLockOptions = {}): Promise<DaemonLockResult> {
  const waitMs = opts.waitMs ?? DAEMON_LOCK_WAIT_MS;
  const pollMs = opts.pollMs ?? 250;
  const bootedAt = opts.bootedAt ?? Date.now() - uptime() * 1000;
  const token = `${process.pid}.${randomUUID()}`;
  const deadline = Date.now() + waitMs;
  mkdirSync(dirname(path), { recursive: true });
  let identified = false;
  for (;;) {
    if (publish(path, token)) {
      return {
        lock: {
          release: () => {
            try { if (readFileSync(path, 'utf8') === token) unlinkSync(path); } catch { /* gone */ }
          },
        },
      };
    }
    const held = readHolder(path);
    if (!held) continue; // released just now
    const now = Date.now();
    if (obviouslyStale(held, bootedAt, now)) {
      takeOver(path, held, token, now);
      await sleep(10);
      continue;
    }
    if (now >= deadline) {
      if (held.pid === null) return { heldBy: 0 };
      // Once: the PID may have been reused by another program.
      const identity = !identified && opts.identify ? await opts.identify(held.pid) : 'daemon';
      identified = true;
      if (identity === 'other' || identity === 'gone') {
        takeOver(path, held, token, Date.now());
        continue;
      }
      return { heldBy: held.pid };
    }
    await sleep(Math.min(pollMs, Math.max(0, deadline - now)));
  }
}
