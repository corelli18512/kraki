// QA 2026-12 p2 F1: every launch of Kraki for Windows started two daemons
// (the app at launch and its window's "bringing online" each called
// enable() → start()), and on a busy PC each status poll that timed out
// started another. These run BuiltInKraki against a fake kraki binary whose
// `status --json` is slow, and count the daemons it is asked to start.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Run as `node <fake> …` (see fakeChildProcesses).
const FAKE = `
const fs = require('node:fs');
const path = require('node:path');
const home = process.env.KRAKI_HOME;
const [cmd] = process.argv.slice(2);
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
if (cmd === 'status') {
  fs.appendFileSync(path.join(home, 'status-calls'), 'x');
  const ms = Number(fs.readFileSync(path.join(home, 'status-ms'), 'utf8'));
  setTimeout(() => {
    // What BuiltInKraki gets when the check times out on a busy PC.
    if (fs.existsSync(path.join(home, 'status-times-out'))) { process.stdout.write('{"ok":false}\\n'); return; }
    let pid = 0;
    try { pid = Number(fs.readFileSync(path.join(home, 'daemon.pid'), 'utf8')); } catch {}
    const running = pid > 0 && alive(pid);
    process.stdout.write(JSON.stringify({ version: 'test', daemon: { running, pid: running ? pid : null } }) + '\\n');
  }, ms);
} else if (cmd === '__daemon-worker') {
  fs.appendFileSync(path.join(home, 'spawns'), process.pid + '\\n');
  // The daemon lock, as the supervisor holds it (packages/tentacle daemon-lock.ts).
  fs.writeFileSync(path.join(home, 'daemon.lock'), process.pid + '.' + require('node:crypto').randomUUID());
  // A real daemon takes seconds before \`kraki status\` sees it.
  setTimeout(() => {
    fs.writeFileSync(path.join(home, 'daemon.pid'), String(process.pid));
    fs.writeFileSync(path.join(home, 'status.json'), JSON.stringify({ relayState: 'connected', pid: process.pid, supervisorPid: process.pid }));
  }, 1500);
  setInterval(() => {}, 1000);
}
`;

const cp = require('node:child_process');

/**
 * BuiltInKraki runs its binary directly (execFile / spawn), as it runs the
 * packaged kraki.exe. The fake is a Node script, which Windows cannot run by
 * itself (every test failed on the Windows CI runner, QA win-retest N1), so
 * each run of it becomes `node <fake> …` on every platform. On Windows (real,
 * or faked by asWindows) reg, taskkill and PowerShell are recorded fakes, so
 * no test touches this machine's login entries or processes: taskkill /F ends
 * the process at once, and the PowerShell sweep lists `sweep()`'s PIDs as
 * this kraki.exe's daemons. Returns the restore function.
 */
function fakeChildProcesses(bin, calls, sweep) {
  const real = { execFile: cp.execFile, spawn: cp.spawn };
  cp.execFile = (file, args, opts, cb) => {
    if (file === bin) return real.execFile(process.execPath, [bin, ...args], opts, cb);
    if (process.platform === 'win32' && (file === 'reg' || file === 'taskkill' || file === 'powershell.exe')) {
      const done = typeof opts === 'function' ? opts : cb;
      calls.push([file, ...args].join(' '));
      let out = '';
      if (file === 'taskkill') { try { process.kill(Number(args[1]), 'SIGKILL'); } catch { /* gone */ } }
      if (file === 'powershell.exe') out = sweep().map((pid) => `${pid}|${bin}|kraki.exe __daemon-worker`).join('\r\n');
      setTimeout(() => done(null, out, ''), 5);
      return { pid: 0 };
    }
    return real.execFile(file, args, opts, cb);
  };
  cp.spawn = (file, args, opts) => (file === bin
    ? real.spawn(process.execPath, [bin, ...args], opts)
    : real.spawn(file, args, opts));
  return () => Object.assign(cp, real);
}

/** Run `fn` as on Windows: process.platform is win32 (see fakeChildProcesses). */
async function asWindows(fn) {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'win32' });
  try {
    return await fn();
  } finally {
    Object.defineProperty(process, 'platform', platform);
    delete require.cache[require.resolve('../src/tentacle.cjs')];
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(check, ms = 10_000) {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await sleep(25);
  }
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

function setup(statusMs, { sweep = () => [] } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kraki-desktop-start-'));
  const bin = path.join(home, 'kraki-fake.js');
  fs.writeFileSync(bin, FAKE);
  fs.writeFileSync(path.join(home, 'status-ms'), String(statusMs));
  fs.writeFileSync(path.join(home, 'config.json'), '{"relay":"wss://r","device":{"name":"pc","id":"dev_1"}}');
  process.env.KRAKI_HOME = home;
  process.env.KRAKI_DESKTOP_TENTACLE = bin;
  const calls = [];
  const restoreChildProcesses = fakeChildProcesses(bin, calls, sweep);
  delete require.cache[require.resolve('../src/tentacle.cjs')];
  const { BuiltInKraki } = require('../src/tentacle.cjs');
  const builtIn = new BuiltInKraki({ resourcesPath: home, appPath: '/Kraki', appVersion: 'test' });
  const spawns = () => { try { return fs.readFileSync(path.join(home, 'spawns'), 'utf8').trim().split('\n').filter(Boolean).map(Number); } catch { return []; } };
  const statusCalls = () => { try { return fs.readFileSync(path.join(home, 'status-calls'), 'utf8').length; } catch { return 0; } };
  const cleanup = () => {
    for (const pid of spawns()) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
    restoreChildProcesses();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10 });
  };
  return { home, builtIn, calls, spawns, statusCalls, cleanup };
}

test('the app and its window bringing the PC online at the same time start one daemon', async () => {
  const t = setup(400);
  try {
    // goOnline() at launch, the window's "bringing online" step, a retry.
    await Promise.all([t.builtIn.enable(), t.builtIn.enable(), t.builtIn.start()]);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(t.spawns().length, 1);
    // Running: asking again starts nothing.
    await Promise.all([t.builtIn.enable(), t.builtIn.start()]);
    assert.equal(t.spawns().length, 1);
  } finally { t.cleanup(); }
});

test('a status check that times out while the daemon starts does not start a second one', async () => {
  const t = setup(50);
  try {
    // The status check fails while our daemon is still alive (a busy PC);
    // the window's poll then asks to start again.
    fs.writeFileSync(path.join(t.home, 'status-times-out'), '');
    const first = t.builtIn.start();
    await new Promise((r) => setTimeout(r, 1500));
    const second = t.builtIn.start();
    const third = t.builtIn.enable();
    await new Promise((r) => setTimeout(r, 1500));
    fs.rmSync(path.join(t.home, 'status-times-out'));
    await Promise.all([first, second, third]);
    assert.equal(t.spawns().length, 1);
  } finally { t.cleanup(); }
});

test('status checks do not overlap: callers during a check share it', async () => {
  const t = setup(300);
  try {
    const states = await Promise.all([t.builtIn.state(), t.builtIn.state(), t.builtIn.state(), t.builtIn.state()]);
    assert.equal(t.statusCalls(), 1);
    assert.ok(states.every((s) => s === states[0]));
    await t.builtIn.state();
    assert.equal(t.statusCalls(), 2);
  } finally { t.cleanup(); }
});

test('taking the PC offline stops the daemon, and bringing it online starts a new one', async () => {
  const t = setup(50);
  try {
    await t.builtIn.enable();
    const [first] = t.spawns();
    await t.builtIn.disable({ keepOwnership: true });
    await new Promise((r) => setTimeout(r, 200));
    assert.throws(() => process.kill(first, 0));
    await t.builtIn.start();
    assert.equal(t.spawns().length, 2);
  } finally { t.cleanup(); }
});

test('Windows: every daemon process of this kraki.exe is found, nothing else', () => {
  const { daemonPidsIn } = require('../src/tentacle.cjs');
  const bin = 'C:\\Users\\Alex\\AppData\\Local\\Programs\\Kraki\\resources\\kraki\\kraki.exe';
  const out = [
    `6520|${bin}|${bin} __daemon-worker --managed-by=kraki-windows`,
    `7756|${bin}|${bin} __daemon-worker`,
    `12420|c:\\users\\alex\\appdata\\local\\programs\\kraki\\resources\\kraki\\KRAKI.EXE|"${bin}" __daemon-worker --managed-by=kraki-windows`,
    `6120|${bin}|${bin} status --json`,
    '9000|C:\\Users\\Alex\\AppData\\Local\\Kraki\\kraki.exe|C:\\Users\\Alex\\AppData\\Local\\Kraki\\kraki.exe __daemon-worker',
    '9100||',
    '',
  ].join('\r\n');
  assert.deepEqual(daemonPidsIn(out, bin), [6520, 7756, 12420]);
});

// QA 2026-12 p2 review: Take This PC Offline while the PC was still going
// online did not stick: the running enable() re-added the login entry and
// started the daemon after disable() returned.
test('taking the PC offline while it is going online: no daemon is started', async () => {
  const t = setup(400);
  try {
    const online = t.builtIn.enable();
    await sleep(50);
    await t.builtIn.disable({ keepOwnership: true });
    await online;
    await sleep(500);
    assert.deepEqual(t.spawns(), []);
  } finally { t.cleanup(); }
});

test('taking the PC offline just after its daemon was started stops that daemon', async () => {
  const t = setup(50);
  try {
    const online = t.builtIn.enable();
    // Started, but not yet in status.json.
    await until(() => t.spawns().length === 1);
    const [first] = t.spawns();
    await t.builtIn.disable({ keepOwnership: true });
    await online;
    await until(() => !alive(first));
    assert.equal(t.spawns().length, 1);
  } finally { t.cleanup(); }
});

test('bringing the PC online right after taking it offline starts it once', async () => {
  const t = setup(50);
  try {
    await t.builtIn.enable();
    const off = t.builtIn.disable({ keepOwnership: true });
    const on = t.builtIn.enable();
    await Promise.all([off, on]);
    assert.equal(t.spawns().length, 2);
    assert.ok(alive(t.spawns()[1]));
  } finally { t.cleanup(); }
});

test('Windows: taking the PC offline while it is going online leaves no login entry', async () => {
  await asWindows(async () => {
    const t = setup(300);
    try {
      const online = t.builtIn.enable();
      await sleep(50);
      await t.builtIn.disable({ keepOwnership: true });
      await online;
      const runKey = t.calls.filter((c) => c.includes('Kraki Background'));
      assert.match(runKey.at(-1), /^reg delete /);
      assert.deepEqual(t.spawns(), []);
    } finally { t.cleanup(); }
  });
});

test('a status check begun before disable() does not end the one after it', async () => {
  const t = setup(300);
  try {
    const before = t.builtIn.state();
    await sleep(50);
    await t.builtIn.disable({ keepOwnership: true });
    fs.writeFileSync(path.join(t.home, 'status-ms'), '600');
    const after = t.builtIn.state();
    await before;
    // The check after disable() is still running: share it.
    const again = t.builtIn.state();
    assert.equal(again, after);
    await after;
    assert.equal(t.statusCalls(), 2);
  } finally { t.cleanup(); }
});

// QA 2026-12 p2 review: on Windows every stop is taskkill /F, so the daemon
// never removed its lock, and a start after its PID was reused could refuse.
test('Windows: taking the PC offline removes the lock of the daemon it ended, without a PowerShell sweep', async () => {
  await asWindows(async () => {
    const t = setup(50);
    try {
      await t.builtIn.enable();
      const [daemon] = t.spawns();
      await until(() => fs.existsSync(path.join(t.home, 'status.json')));
      await t.builtIn.disable({ keepOwnership: true });
      assert.ok(!alive(daemon));
      assert.ok(t.calls.includes(`taskkill /PID ${daemon} /T /F`));
      assert.equal(fs.existsSync(path.join(t.home, 'daemon.lock')), false);
      // The lock names the daemon status.json records: no other to look for.
      assert.equal(t.calls.filter((c) => c.startsWith('powershell.exe')).length, 0);
    } finally { t.cleanup(); }
  });
});

// QA win-retest N4: taskkill /F left status.json saying "connected", with
// the PIDs of the daemon it had ended.
test('Windows: after taking the PC offline, status.json no longer names the daemon it ended', async () => {
  await asWindows(async () => {
    const t = setup(50);
    try {
      await t.builtIn.enable();
      await until(() => fs.existsSync(path.join(t.home, 'status.json')));
      await t.builtIn.disable({ keepOwnership: true });
      assert.equal(fs.existsSync(path.join(t.home, 'status.json')), false);
    } finally { t.cleanup(); }
  });
});

// QA win-retest N2: with the window in the tray, its polls ran
// `kraki status --json` back to back, ~19 a minute, keeping the PC busy.
test('an idle app with its window hidden runs at most 2 status checks a minute', async (ctx) => {
  const t = setup(20);
  ctx.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  try {
    // The window's setup step and this PC's presence each poll every 3 s
    // (main.cjs asks for answers up to 30 s old while nobody looks).
    for (let second = 0; second <= 60; second += 3) {
      await Promise.all([t.builtIn.state({ maxAgeMs: 30_000 }), t.builtIn.state({ maxAgeMs: 30_000 })]);
      ctx.mock.timers.tick(3000);
    }
    assert.ok(t.statusCalls() <= 2, `${t.statusCalls()} status checks`);
    // Looked at: every poll is fresh.
    const before = t.statusCalls();
    await t.builtIn.state({ maxAgeMs: 0 });
    assert.equal(t.statusCalls(), before + 1);
  } finally { t.cleanup(); }
});

test('while the PC is going offline, a status poll is fresh', async (ctx) => {
  const t = setup(20);
  ctx.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  try {
    await t.builtIn.state({ maxAgeMs: 30_000 });
    const before = t.statusCalls();
    const offline = t.builtIn.disable({ keepOwnership: true });
    await t.builtIn.state({ maxAgeMs: 30_000 });
    assert.equal(t.statusCalls(), before + 1);
    await offline;
  } finally { t.cleanup(); }
});

test('Windows: a lock naming another live daemon: every daemon is looked for and stopped', async () => {
  const { spawn } = require('node:child_process');
  const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  try {
    await asWindows(async () => {
      const t = setup(50, { sweep: () => [other.pid] });
      try {
        await t.builtIn.enable();
        await until(() => fs.existsSync(path.join(t.home, 'status.json')));
        // Another daemon (started by an older Kraki) holds the lock.
        fs.writeFileSync(path.join(t.home, 'daemon.lock'), `${other.pid}.other`);
        await t.builtIn.disable({ keepOwnership: true });
        assert.equal(t.calls.filter((c) => c.startsWith('powershell.exe')).length, 1);
        assert.ok(t.calls.includes(`taskkill /PID ${other.pid} /T /F`));
        assert.equal(fs.existsSync(path.join(t.home, 'daemon.lock')), false);
      } finally { t.cleanup(); }
    });
  } finally { try { other.kill('SIGKILL'); } catch { /* gone */ } }
});
