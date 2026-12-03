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

// Review of #701 (P2-3): signing in again from the window ran `kraki setup`
// without --relay, which moved a self-hosted PC to the official relay.
const relayConfig = (relay) => JSON.stringify({ relay, authMethod: 'apikey', device: { name: 'PC', id: 'dev_1' } });

test('setupArgs: signing in again keeps a self-hosted relay', () => {
  withHome({ 'config.json': relayConfig('wss://kraki.example.com') }, (kraki) => {
    assert.deepEqual(kraki.setupArgs({ forceLogin: true }), ['setup', '--json', '--oauth', '--force-login', '--relay', 'wss://kraki.example.com']);
    assert.deepEqual(kraki.setupArgs({ forceLogin: true, useCode: true }), ['setup', '--json', '--force-login', '--relay', 'wss://kraki.example.com']);
  });
  withHome({ 'config.json': relayConfig('ws://192.168.1.20:4000') }, (kraki) => {
    assert.ok(kraki.setupArgs({}).join(' ').endsWith('--relay ws://192.168.1.20:4000'));
  });
});

test('setupArgs: the official relay and a first setup let setup find the relay', () => {
  for (const relay of ['wss://relay.kraki.chat', 'wss://us.relay.kraki.chat']) {
    withHome({ 'config.json': relayConfig(relay) }, (kraki) => {
      assert.deepEqual(kraki.setupArgs({ forceLogin: true }), ['setup', '--json', '--oauth', '--force-login']);
    });
  }
  withHome({}, (kraki) => {
    assert.deepEqual(kraki.setupArgs({ deviceName: 'PC' }), ['setup', '--json', '--oauth', '--device-name', 'PC']);
  });
  // Not Kraki's: a look-alike host, or Kraki's host without TLS.
  for (const relay of ['wss://relay.kraki.chat.example.com', 'ws://relay.kraki.chat']) {
    withHome({ 'config.json': relayConfig(relay) }, (kraki) => {
      assert.ok(kraki.setupArgs({}).includes('--relay'), relay);
    });
  }
});
