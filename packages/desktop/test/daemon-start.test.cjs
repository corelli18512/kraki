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

const FAKE = `#!${process.execPath}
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
  // A real daemon takes seconds before \`kraki status\` sees it.
  setTimeout(() => {
    fs.writeFileSync(path.join(home, 'daemon.pid'), String(process.pid));
    fs.writeFileSync(path.join(home, 'status.json'), JSON.stringify({ pid: process.pid, supervisorPid: process.pid }));
  }, 1500);
  setInterval(() => {}, 1000);
}
`;

function setup(statusMs) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kraki-desktop-start-'));
  const bin = path.join(home, 'kraki-fake');
  fs.writeFileSync(bin, FAKE, { mode: 0o755 });
  fs.writeFileSync(path.join(home, 'status-ms'), String(statusMs));
  fs.writeFileSync(path.join(home, 'config.json'), '{"relay":"wss://r","device":{"name":"pc","id":"dev_1"}}');
  process.env.KRAKI_HOME = home;
  process.env.KRAKI_DESKTOP_TENTACLE = bin;
  delete require.cache[require.resolve('../src/tentacle.cjs')];
  const { BuiltInKraki } = require('../src/tentacle.cjs');
  const builtIn = new BuiltInKraki({ resourcesPath: home, appPath: '/Kraki', appVersion: 'test' });
  const spawns = () => { try { return fs.readFileSync(path.join(home, 'spawns'), 'utf8').trim().split('\n').filter(Boolean).map(Number); } catch { return []; } };
  const statusCalls = () => { try { return fs.readFileSync(path.join(home, 'status-calls'), 'utf8').length; } catch { return 0; } };
  const cleanup = () => {
    for (const pid of spawns()) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
    fs.rmSync(home, { recursive: true, force: true });
  };
  return { home, builtIn, spawns, statusCalls, cleanup };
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
