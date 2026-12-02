const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { BuiltInKraki } = require('../src/tentacle.cjs');

// The window signs in with the built-in Kraki's own sign-in (same account as
// the daemon). QA f1 #2: a PC set up with `kraki setup --headless --auth
// apikey` gave the window no credentials, and it sat on "Connecting…".
function withHome(files, fn) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kraki-home-'));
  const before = process.env.KRAKI_HOME;
  process.env.KRAKI_HOME = home;
  try {
    for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(home, name), body);
    fn(new BuiltInKraki({ resourcesPath: home, appPath: 'Kraki.exe', appVersion: '0.0.0' }));
  } finally {
    if (before === undefined) delete process.env.KRAKI_HOME; else process.env.KRAKI_HOME = before;
    fs.rmSync(home, { recursive: true, force: true });
  }
}
const config = (authMethod) => JSON.stringify({ relay: 'wss://relay.example', authMethod, device: { name: 'PC', id: 'dev_1' } });

test('credentials: an API-key sign-in is reused with its method (channel.key)', () => {
  withHome({ 'config.json': config('apikey'), 'channel.key': 'secret-key\n' }, (kraki) => {
    assert.deepEqual(kraki.credentials(), { relay: 'wss://relay.example', token: 'secret-key', method: 'apikey' });
  });
});

test('credentials: an API-key PC never hands the window a GitHub token left from an earlier sign-in', () => {
  withHome({ 'config.json': config('apikey'), 'github-token': 'gho_old' }, (kraki) => {
    assert.equal(kraki.credentials(), null);
  });
});

test('credentials: GitHub sign-in reads github-token; none saved means none', () => {
  withHome({ 'config.json': config('github_token'), 'github-token': 'gho_x\n', 'channel.key': 'unrelated' }, (kraki) => {
    assert.deepEqual(kraki.credentials(), { relay: 'wss://relay.example', token: 'gho_x', method: 'github_token' });
  });
  withHome({ 'config.json': config('github_token') }, (kraki) => {
    assert.equal(kraki.credentials(), null);
  });
});

test('credentials: open relays need no token; no config means none', () => {
  withHome({ 'config.json': config('open') }, (kraki) => {
    assert.deepEqual(kraki.credentials(), { relay: 'wss://relay.example', token: null, method: 'open' });
  });
  withHome({}, (kraki) => assert.equal(kraki.credentials(), null));
});
