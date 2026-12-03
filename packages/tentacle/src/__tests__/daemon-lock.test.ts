import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { acquireDaemonLock, removeAbandonedDaemonLock } from '../daemon-lock.js';

let dir: string;
let lockFile: string;
const children: ChildProcess[] = [];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'kraki-daemon-lock-'));
  lockFile = join(dir, 'daemon.lock');
});
afterEach(() => {
  for (const c of children.splice(0)) { try { c.kill('SIGKILL'); } catch { /* gone */ } }
  for (const pid of workerPids()) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
  rmSync(dir, { recursive: true, force: true });
});

function workerPids(): number[] {
  try { return readFileSync(join(dir, 'starts'), 'utf8').trim().split('\n').filter(Boolean).map(Number); } catch { return []; }
}

/** A daemon start as Kraki for Windows' kraki.exe does it: runSupervisor with
 *  the home's daemon lock, running a worker that stays up. */
function startSupervisor(): { child: ChildProcess; exited: Promise<{ code: number | null; out: string }> } {
  const worker = join(dir, 'worker.mjs');
  writeFileSync(worker, `
    import { appendFileSync } from 'node:fs';
    appendFileSync(${JSON.stringify(join(dir, 'starts'))}, process.pid + '\\n');
    setInterval(() => {}, 1000);
  `);
  const mod = resolve(__dirname, '../daemon-supervisor.ts');
  const script = `import { runSupervisor } from ${JSON.stringify(mod)};
const code = await runSupervisor({
  command: process.execPath, args: [${JSON.stringify(worker)}],
  logFile: ${JSON.stringify(join(dir, 'supervisor.log'))},
  lockFile: ${JSON.stringify(lockFile)},
  lockOptions: { waitMs: 300, identify: () => 'daemon' },
});
process.stdout.write('CODE=' + code + '\\n');
process.exit(code);`;
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script],
    { cwd: resolve(__dirname, '../..'), stdio: ['ignore', 'pipe', 'inherit'] });
  children.push(child);
  let out = '';
  child.stdout!.on('data', (d) => { out += String(d); });
  const exited = new Promise<{ code: number | null; out: string }>((ok) => child.on('exit', (code) => ok({ code, out })));
  return { child, exited };
}

async function until(check: () => boolean, ms = 20_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe('daemon single-instance lock (QA 2026-12 p2 F1)', () => {
  it('two supervisors started at once: exactly one runs a worker, the other exits cleanly', async () => {
    const a = startSupervisor();
    const b = startSupervisor();
    const first = await Promise.race([a.exited.then((r) => ({ ...r, who: a })), b.exited.then((r) => ({ ...r, who: b }))]);
    expect(first.code).toBe(0);
    expect(first.out).toContain('CODE=0');
    const survivor = first.who === a ? b : a;
    await until(() => workerPids().length >= 1);
    // Give a second worker every chance to appear.
    await new Promise((r) => setTimeout(r, 1000));
    expect(workerPids()).toHaveLength(1);
    expect(survivor.child.exitCode).toBeNull();
    expect(readFileSync(join(dir, 'supervisor.log'), 'utf8')).toMatch(/another Kraki daemon runs for this home \(pid=\d+\); exiting without starting a worker/);
    expect(readFileSync(lockFile, 'utf8')).toMatch(new RegExp(`^${survivor.child.pid}\\.`));

    // A stop ends the one daemon and frees the lock.
    survivor.child.kill('SIGTERM');
    expect((await survivor.exited).code).toBe(0);
    expect(existsSync(lockFile)).toBe(false);
  }, 60_000);

  it('a lock left by a killed daemon is taken over by the next start', async () => {
    const a = startSupervisor();
    await until(() => workerPids().length === 1);
    a.child.kill('SIGKILL'); // taskkill /F: no cleanup, the lock stays
    await a.exited;
    process.kill(workerPids()[0], 'SIGKILL');
    expect(existsSync(lockFile)).toBe(true);

    const next = startSupervisor();
    await until(() => workerPids().length === 2);
    expect(next.child.exitCode).toBeNull();
    expect(readFileSync(lockFile, 'utf8')).toMatch(new RegExp(`^${next.child.pid}\\.`));
  }, 60_000);
});

describe('acquireDaemonLock', () => {
  const live = process.ppid; // alive, and not this process

  it('waits for a live Kraki daemon, then reports it without taking its lock', async () => {
    writeFileSync(lockFile, `${live}.holder`);
    const identify = vi.fn(() => 'daemon' as const);
    const r = await acquireDaemonLock(lockFile, { waitMs: 100, pollMs: 20, identify });
    expect(r).toEqual({ heldBy: live });
    expect(identify).toHaveBeenCalledOnce();
    expect(readFileSync(lockFile, 'utf8')).toBe(`${live}.holder`);
  });

  it('takes the lock as soon as a stopping daemon releases it', async () => {
    writeFileSync(lockFile, `${live}.holder`);
    setTimeout(() => rmSync(lockFile), 150);
    const r = await acquireDaemonLock(lockFile, { waitMs: 5_000, pollMs: 20, identify: () => 'daemon' });
    expect('lock' in r).toBe(true);
    expect(readFileSync(lockFile, 'utf8')).toMatch(new RegExp(`^${process.pid}\\.`));
  });

  it('takes over a lock whose PID now belongs to another program', async () => {
    writeFileSync(lockFile, `${live}.holder`);
    const r = await acquireDaemonLock(lockFile, { waitMs: 50, pollMs: 20, identify: () => 'other' });
    expect('lock' in r).toBe(true);
  });

  it('takes over a lock written before this computer booted (Windows reuses PIDs)', async () => {
    writeFileSync(lockFile, `${live}.holder`);
    const old = (Date.now() - 3_600_000) / 1000;
    utimesSync(lockFile, old, old);
    const identify = vi.fn(() => 'daemon' as const);
    const r = await acquireDaemonLock(lockFile, { waitMs: 5_000, identify, bootedAt: Date.now() - 60_000 });
    expect('lock' in r).toBe(true);
    expect(identify).not.toHaveBeenCalled();
  });

  it('takes over a lock whose process is gone, and releases only its own lock', async () => {
    writeFileSync(lockFile, '2147483646.dead');
    const r = await acquireDaemonLock(lockFile, { waitMs: 5_000 });
    if (!('lock' in r)) throw new Error('not acquired');
    writeFileSync(lockFile, `${live}.successor`);
    r.lock.release();
    expect(readFileSync(lockFile, 'utf8')).toBe(`${live}.successor`);
  });
});

/**
 * acquireDaemonLock in a child process with node:fs patched by `prelude`: a
 * lock that spins never returns, and must not hang this test run.
 */
function acquireInChild(prelude: string, opts: string): { result?: Record<string, unknown>; ms?: number; cpuMs?: number; timedOut: boolean } {
  const mod = resolve(__dirname, '../daemon-lock.ts');
  const script = `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const LOCK = ${JSON.stringify(lockFile)};
${prelude}
syncBuiltinESMExports();
const { acquireDaemonLock } = await import(${JSON.stringify(mod)});
const t0 = Date.now();
const cpu0 = process.cpuUsage();
const r = await acquireDaemonLock(LOCK, ${opts});
const cpu = process.cpuUsage(cpu0);
process.stdout.write(JSON.stringify({ result: 'lock' in r ? { lock: true } : r, ms: Date.now() - t0, cpuMs: (cpu.user + cpu.system) / 1000 }));
process.exit(0);`;
  const r = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script],
    { cwd: resolve(__dirname, '../..'), encoding: 'utf8', timeout: 15_000, killSignal: 'SIGKILL' });
  if (r.status !== 0) return { timedOut: r.signal === 'SIGKILL' };
  return { ...JSON.parse(r.stdout), timedOut: false };
}

describe('acquireDaemonLock never spins (QA 2026-12 p2 review)', () => {
  it('a lock this user cannot read (left by `sudo kraki start`): refused with one line after the wait, no busy loop', () => {
    writeFileSync(lockFile, '1.root');
    const r = acquireInChild(`
const realRead = fs.readFileSync;
fs.readFileSync = (p, ...a) => {
  if (String(p) === LOCK) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
  return realRead(p, ...a);
};`, '{ waitMs: 600, pollMs: 50 }');
    expect(r.timedOut).toBe(false);
    expect(r.result).toEqual({ refused: expect.stringMatching(/^cannot read .*daemon\.lock \(EACCES\); .*sudo/) });
    expect(String(r.result!.refused)).not.toContain('\n');
    expect(r.ms).toBeGreaterThanOrEqual(550);
    expect(r.ms).toBeLessThan(5_000);
    // Waiting, not spinning.
    expect(r.cpuMs).toBeLessThan(r.ms! / 2);
    // Never taken over: it may be a live root daemon's.
    expect(readFileSync(lockFile, 'utf8')).toBe('1.root');
  }, 30_000);

  it('Windows: no hard links on this volume (EPERM on a network home): falls back to exclusive create', () => {
    const r = acquireInChild(`
Object.defineProperty(process, 'platform', { value: 'win32' });
fs.linkSync = () => { throw Object.assign(new Error('EPERM: operation not permitted, link'), { code: 'EPERM' }); };`, '{ waitMs: 600, pollMs: 50 }');
    expect(r.timedOut).toBe(false);
    expect(r.result).toEqual({ lock: true });
    expect(readFileSync(lockFile, 'utf8')).toMatch(/^\d+\.[A-Za-z0-9-]+$/);
  }, 30_000);
});

describe('removeAbandonedDaemonLock (kraki stop after taskkill /F)', () => {
  it('removes a lock whose process is gone', () => {
    writeFileSync(lockFile, '2147483646.dead');
    removeAbandonedDaemonLock(lockFile);
    expect(existsSync(lockFile)).toBe(false);
    expect(existsSync(`${lockFile}.recover`)).toBe(false);
  });

  it('keeps the lock of a live process', () => {
    writeFileSync(lockFile, `${process.ppid}.live`);
    removeAbandonedDaemonLock(lockFile);
    expect(readFileSync(lockFile, 'utf8')).toBe(`${process.ppid}.live`);
  });

  it('does nothing without a lock', () => {
    expect(() => removeAbandonedDaemonLock(lockFile)).not.toThrow();
  });
});
