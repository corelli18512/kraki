import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { acquireDaemonLock } from '../daemon-lock.js';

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
