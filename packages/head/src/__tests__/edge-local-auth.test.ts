/**
 * Edge-local challenge auth (EdgeAuthCache): a device the account service
 * already verified signs in at the edge without a round trip; the account
 * service stays the authority (background status check of the device that
 * signed in + periodic device status poll).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'http';
import { generateKeyPair, exportPublicKey, signChallenge } from '@kraki/crypto';
import { Storage } from '../storage.js';
import { LocalAuthBackend } from '../local-auth-backend.js';
import { RemoteAuthBackend, type EdgeRevocation } from '../remote-auth-backend.js';
import { AccountApi } from '../account-api.js';
import { EdgeAuthCache, keyFingerprint } from '../edge-auth-cache.js';
import type { AuthResult } from '../auth-backend.js';
import { Logger, setGlobalLogger } from '../logger.js';
import { WebSocket } from 'ws';
import type { AddressInfo } from 'net';
import { HeadServer } from '../server.js';

setGlobalLogger(new Logger({ level: 'error', stdout: false }));

const SERVICE_KEY = 'edge-local-key';

describe('edge-local challenge auth', () => {
  let account: Storage;
  let edge: Storage;
  let server: Server;
  let calls: string[];
  let withStatusEndpoint: boolean;
  let remote: RemoteAuthBackend;
  let cache: EdgeAuthCache;
  let clock: number;
  let revoked: EdgeRevocation[];
  const keys = generateKeyPair();

  beforeEach(async () => {
    account = new Storage(':memory:');
    edge = new Storage(':memory:');
    account.upsertUser('u1', 'alice', 'open');
    account.upsertDevice('phone', 'u1', 'iPhone', 'app', 'ios', exportPublicKey(keys.publicKey), 'enc-1');
    calls = [];
    withStatusEndpoint = true;
    const api = new AccountApi({ authBackend: new LocalAuthBackend({ storage: account, authProviders: new Map() }), serviceKey: SERVICE_KEY });
    server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      calls.push(req.url ?? '');
      if (!withStatusEndpoint && req.url === '/api/devices/status') { res.writeHead(404); res.end('Not found'); return; }
      if (!(await api.handleRequest(req, res))) { res.writeHead(404); res.end('Not found'); }
    });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const port = (server.address() as { port: number }).port;
    remote = new RemoteAuthBackend({ accountUrl: `http://localhost:${port}`, serviceKey: SERVICE_KEY });
    clock = 1_000_000;
    cache = new EdgeAuthCache(edge.rawDb, { now: () => clock });
    revoked = [];
    remote.onRevoked = (r) => revoked.push(r);
  });

  afterEach(() => {
    remote.stopLocalChallenge();
    server.close();
    account.close();
    edge.close();
  });

  /** What the Head does with a successful remote result: mirror it. */
  function mirror(result: AuthResult) {
    edge.upsertUser(result.user.id, result.user.login, result.user.provider);
    for (const d of result.devices) edge.upsertDevice(d.id, result.userId, d.name, d.role, d.kind, d.publicKey, d.encryptionKey);
  }

  async function signIn(encryptionKey = 'enc-1') {
    const challenge = await remote.startChallenge('phone', encryptionKey);
    expect(challenge.ok).toBe(true);
    if (!challenge.ok) throw new Error('challenge failed');
    const result = await remote.verifyChallenge('phone', challenge.nonce, signChallenge(challenge.nonce, keys.privateKey), encryptionKey);
    if (result.ok && !result.local) mirror(result);
    return result;
  }

  const settle = () => new Promise((r) => setTimeout(r, 50));

  it('asks the account service once, then signs a known device in locally', async () => {
    await remote.enableLocalChallenge(cache, undefined, 60_000);
    expect(remote.localChallengeActive).toBe(true);

    const first = await signIn();
    expect(first.ok && first.local).toBeFalsy();
    expect(calls.filter((c) => c.startsWith('/api/auth/'))).toEqual(['/api/auth/challenge', '/api/auth/verify']);

    calls = [];
    clock += 1_000;
    const second = await signIn();
    expect(second.ok).toBe(true);
    expect(second.ok && second.local).toBe(true);
    expect(second.ok && second.deviceId).toBe('phone');
    expect(calls, 'nothing before auth_ok').toEqual([]);
    await settle();
    // The account service only verifies nonces it issued: the background
    // re-check asks for this device's status. An 'ok' does not extend the
    // full answer's age (that bounds how stale the mirrored data can get).
    expect(calls, 'one background status check').toEqual(['/api/devices/status']);
    expect(cache.lookup('phone')?.verifiedAt).toBe(clock - 1_000);

    calls = [];
    await signIn();
    await settle();
    expect(calls, 're-verify is rate limited').toEqual([]);
  });

  it('a wrong signature never passes locally', async () => {
    await remote.enableLocalChallenge(cache, undefined, 60_000);
    await signIn();
    const challenge = await remote.startChallenge('phone', 'enc-1');
    if (!challenge.ok) throw new Error('challenge failed');
    const other = generateKeyPair();
    const result = await remote.verifyChallenge('phone', challenge.nonce, signChallenge(challenge.nonce, other.privateKey), 'enc-1');
    expect(result.ok).toBe(false);
    // The edge nonce falls through to the account service, which did not
    // issue it: a retryable refusal (never invalid_signature, which would
    // make a real client drop its pairing).
    expect(!result.ok && result.code).toBe('service_unavailable');
    expect(cache.lookup('phone'), 'one bad attempt does not drop trust').toBeDefined();
  });

  it('a nonce is single-use and bound to its device', async () => {
    await remote.enableLocalChallenge(cache, undefined, 60_000);
    await signIn();
    const challenge = await remote.startChallenge('phone', 'enc-1');
    if (!challenge.ok) throw new Error('challenge failed');
    const signature = signChallenge(challenge.nonce, keys.privateKey);
    expect((await remote.verifyChallenge('phone', challenge.nonce, signature, 'enc-1')).ok).toBe(true);
    calls = [];
    const replay = await remote.verifyChallenge('phone', challenge.nonce, signature, 'enc-1');
    expect(replay.ok, 'a replayed local nonce is rejected').toBe(false);
    expect(calls, 'and never handed to the account service').toEqual([]);
  });

  it('a new encryption key goes to the account service before auth_ok', async () => {
    await remote.enableLocalChallenge(cache, undefined, 60_000);
    await signIn();
    calls = [];
    const result = await signIn('enc-2');
    expect(result.ok && result.local).toBeFalsy();
    // Challenge too: the account service only verifies nonces it issued.
    expect(calls).toEqual(['/api/auth/challenge', '/api/auth/verify']);
    expect(account.getDevice('phone')?.encryptionKey).toBe('enc-2');
  });

  it('a device removed at the account service is revoked by the status poll', async () => {
    await remote.enableLocalChallenge(cache, undefined, 60_000);
    await signIn();
    account.deleteDevice('phone');
    await remote.pollDeviceStatus();
    expect(revoked).toEqual([expect.objectContaining({ deviceId: 'phone', code: 'unknown_device' })]);
    expect(cache.lookup('phone')).toBeUndefined();
    calls = [];
    const again = await remote.startChallenge('phone', 'enc-1');
    expect(again.ok).toBe(false);
    expect(calls).toEqual(['/api/auth/challenge']);
  });

  it('a revocation the poll has not seen yet is caught by the background status check', async () => {
    await remote.enableLocalChallenge(cache, undefined, 60_000);
    await signIn();
    account.deleteDevice('phone');
    clock += 120_000; // past the re-check interval
    const local = await signIn();
    expect(local.ok && local.local).toBe(true);
    await settle();
    expect(revoked).toEqual([expect.objectContaining({ deviceId: 'phone', code: 'unknown_device' })]);
    expect(cache.lookup('phone')).toBeUndefined();
  });

  it('stays remote with an account service that cannot report revocations', async () => {
    withStatusEndpoint = false;
    await remote.enableLocalChallenge(cache, undefined, 60_000);
    expect(remote.localChallengeActive).toBe(false);
    await signIn();
    calls = [];
    const second = await signIn();
    expect(second.ok && second.local).toBeFalsy();
    expect(calls).toEqual(['/api/auth/challenge', '/api/auth/verify']);
  });

  it('a full account-service answer older than a day is not trusted locally', async () => {
    await remote.enableLocalChallenge(cache, undefined, 60_000);
    await signIn();
    clock += 24 * 3600_000 + 1;
    calls = [];
    const result = await signIn();
    expect(result.ok && result.local).toBeFalsy();
    expect(calls).toEqual(['/api/auth/challenge', '/api/auth/verify']);
  });

  it('no local mirror (removed on this edge), no local trust', async () => {
    await remote.enableLocalChallenge(cache, undefined, 60_000);
    await signIn();
    edge.deleteDevice('phone');
    expect(cache.lookup('phone')).toBeUndefined();
  });

  it('the account service reports device status per region', async () => {
    account.upsertRegion('us', 'wss://us.example.com', 'US', true);
    account.upsertRegion('china', 'wss://cn.example.com', 'China');
    account.setUserRegion('u1', 'china');
    const backend = new LocalAuthBackend({ storage: account, authProviders: new Map(), region: 'us',
      regionUrls: { us: 'wss://us.example.com', china: 'wss://cn.example.com' } });
    const st = (devices: Array<{ id: string; userId?: string; keyFingerprint?: string }>, region: string) =>
      ({ ...backend.deviceStatuses(devices, region).statuses });
    expect(st([{ id: 'phone' }, { id: 'missing' }], 'china')).toEqual({ phone: 'ok', missing: 'unknown_device' });
    expect(st([{ id: 'phone' }], 'us')).toEqual({ phone: 'wrong_region' });
    expect({ ...backend.deviceStatuses([{ id: 'phone' }], 'us').redirects }).toEqual({ phone: 'wss://cn.example.com' });
    expect(st([{ id: 'phone', userId: 'someone-else' }], 'china')).toEqual({ phone: 'unknown_device' });
    expect(st([{ id: 'phone', keyFingerprint: 'other' }], 'china')).toEqual({ phone: 'key_changed' });
    expect(st([{ id: 'phone', userId: 'u1', keyFingerprint: keyFingerprint(exportPublicKey(keys.publicKey)) }], 'china')).toEqual({ phone: 'ok' });
    account.deleteUser('u1');
    expect(st([{ id: 'phone' }], 'china')).toEqual({ phone: 'account_deleted' });
  });
});

// ── Through a real edge HeadServer ──────────────────────────


describe('edge HeadServer with local challenge auth', () => {
  it('signs a known app in without the account service and kicks it when the account service revokes it', async () => {
    const keys = generateKeyPair();
    const account = new Storage(':memory:');
    account.upsertUser('u1', 'alice', 'open');
    account.upsertDevice('phone', 'u1', 'iPhone', 'app', 'ios', exportPublicKey(keys.publicKey), 'enc-1');
    const accountCalls: string[] = [];
    const api = new AccountApi({ authBackend: new LocalAuthBackend({ storage: account, authProviders: new Map() }), serviceKey: SERVICE_KEY });
    const accountHttp = createServer(async (req, res) => {
      accountCalls.push(req.url ?? '');
      if (!(await api.handleRequest(req, res))) { res.writeHead(404); res.end(); }
    });
    await new Promise<void>((r) => accountHttp.listen(0, r));
    const remote = new RemoteAuthBackend({ accountUrl: `http://localhost:${(accountHttp.address() as AddressInfo).port}`, serviceKey: SERVICE_KEY });
    const edgeStorage = new Storage(':memory:');
    await remote.enableLocalChallenge(new EdgeAuthCache(edgeStorage.rawDb), undefined, 60_000);
    const edge = new HeadServer(edgeStorage, { authBackend: remote });
    const edgeHttp = createServer();
    edge.attach(edgeHttp);
    await new Promise<void>((r) => edgeHttp.listen(0, r));
    const port = (edgeHttp.address() as AddressInfo).port;

    async function connect() {
      const ws = new WebSocket(`ws://127.0.0.1:${port}`);
      const messages: Record<string, unknown>[] = [];
      let closed = false;
      ws.on('message', (d) => {
        const m = JSON.parse(d.toString());
        messages.push(m);
        if (m.type === 'auth_challenge') {
          ws.send(JSON.stringify({ type: 'auth_response', deviceId: 'phone', signature: signChallenge(m.nonce, keys.privateKey) }));
        }
      });
      ws.on('close', () => { closed = true; });
      await new Promise((r) => ws.on('open', r));
      ws.send(JSON.stringify({ type: 'auth', auth: { method: 'challenge', deviceId: 'phone' }, device: { name: 'iPhone', role: 'app', encryptionKey: 'enc-1' } }));
      const until = async (pred: () => boolean) => {
        for (let i = 0; i < 300 && !pred(); i++) await new Promise((r) => setTimeout(r, 10));
        expect(pred()).toBe(true);
      };
      await until(() => messages.some((m) => m.type === 'auth_ok'));
      return { ws, messages, until, isClosed: () => closed };
    }

    try {
      const first = await connect();
      expect(accountCalls.filter((c) => c.startsWith('/api/auth/'))).toEqual(['/api/auth/challenge', '/api/auth/verify']);
      first.ws.close();
      await first.until(() => first.isClosed());

      accountCalls.length = 0;
      const second = await connect();
      const ok = second.messages.find((m) => m.type === 'auth_ok') as { devices: Array<{ id: string }>; features: string[] };
      expect(ok.devices.map((d) => d.id)).toContain('phone');
      expect(ok.features).toContain('app_visibility');
      expect(accountCalls.filter((c) => c.startsWith('/api/auth/challenge')), 'no challenge round trip').toEqual([]);

      account.deleteDevice('phone');
      await remote.pollDeviceStatus();
      await second.until(() => second.isClosed());
      expect(second.messages.some((m) => m.type === 'auth_error' && m.code === 'unknown_device')).toBe(true);
      expect(edgeStorage.getDevice('phone')).toBeFalsy();
    } finally {
      remote.stopLocalChallenge();
      edge.close();
      await new Promise<void>((r) => edgeHttp.close(() => r()));
      await new Promise<void>((r) => accountHttp.close(() => r()));
      edgeStorage.close();
      account.close();
    }
  });
});

describe('edge and account-service Heads: the status poll renews cached answers', () => {
  it('a device keeps signing in locally past 24 h; connected sockets see nothing; the account service does not mark it seen', async () => {
    const phoneKeys = generateKeyPair();
    const macKeys = generateKeyPair();
    const account = new Storage(':memory:');
    account.upsertRegion('us', 'wss://us.example.com', 'US', true);
    account.upsertRegion('china', 'wss://cn.example.com', 'China', true);
    account.upsertUser('u1', 'alice', 'open', undefined, 'china');
    account.upsertDevice('phone', 'u1', 'iPhone', 'app', 'ios', exportPublicKey(phoneKeys.publicKey), 'enc-phone');
    account.upsertDevice('mac', 'u1', 'Mac', 'tentacle', 'desktop', exportPublicKey(macKeys.publicKey), 'enc-mac');
    const { serviceKey: edgeKey } = account.issueRegionServiceKey('china');
    // The main Head (account service): its relay and its account API on one server, as cli.ts wires them.
    const accountBackend = new LocalAuthBackend({ storage: account, authProviders: new Map(), region: 'us',
      regionUrls: { us: 'wss://us.example.com', china: 'wss://cn.example.com' } });
    const accountHead = new HeadServer(account, { authBackend: accountBackend, region: 'us' });
    const api = new AccountApi({ authBackend: accountBackend, serviceKey: SERVICE_KEY });
    const accountCalls: string[] = [];
    const accountHttp = createServer(async (req, res) => {
      accountCalls.push(req.url ?? '');
      if (!(await api.handleRequest(req, res))) { res.writeHead(404); res.end(); }
    });
    accountHead.attach(accountHttp);
    await new Promise<void>((r) => accountHttp.listen(0, r));
    // The China edge, with the edge key and a clock the test moves.
    let clock = 1_000_000_000;
    const remote = new RemoteAuthBackend({ accountUrl: `http://localhost:${(accountHttp.address() as AddressInfo).port}`, serviceKey: edgeKey });
    const edgeStorage = new Storage(':memory:');
    const cache = new EdgeAuthCache(edgeStorage.rawDb, { now: () => clock });
    await remote.enableLocalChallenge(cache, 'china', 60_000);
    const edge = new HeadServer(edgeStorage, { authBackend: remote, region: 'china' });
    const edgeHttp = createServer();
    edge.attach(edgeHttp);
    await new Promise<void>((r) => edgeHttp.listen(0, r));
    const port = (edgeHttp.address() as AddressInfo).port;

    async function connect(deviceId: string, keys: { privateKey: string }, device: Record<string, unknown>) {
      const ws = new WebSocket(`ws://127.0.0.1:${port}`);
      const messages: Record<string, unknown>[] = [];
      let closed = false;
      ws.on('message', (d) => {
        const m = JSON.parse(d.toString());
        messages.push(m);
        if (m.type === 'auth_challenge') {
          ws.send(JSON.stringify({ type: 'auth_response', deviceId, signature: signChallenge(m.nonce, keys.privateKey) }));
        }
      });
      ws.on('close', () => { closed = true; });
      await new Promise((r) => ws.on('open', r));
      ws.send(JSON.stringify({ type: 'auth', auth: { method: 'challenge', deviceId }, device }));
      const until = async (pred: () => boolean) => {
        for (let i = 0; i < 300 && !pred(); i++) await new Promise((r) => setTimeout(r, 10));
        expect(pred()).toBe(true);
      };
      await until(() => messages.some((m) => m.type === 'auth_ok' || m.type === 'auth_error'));
      return { ws, messages, until, isClosed: () => closed };
    }
    const phoneDevice = { name: 'iPhone', role: 'app', kind: 'ios', encryptionKey: 'enc-phone' };
    const macDevice = { name: 'Mac', role: 'tentacle', kind: 'desktop', encryptionKey: 'enc-mac' };

    try {
      const t0 = clock;
      const mac = await connect('mac', macKeys, macDevice);
      expect(mac.messages.some((m) => m.type === 'auth_ok')).toBe(true);
      const first = await connect('phone', phoneKeys, phoneDevice);
      expect(first.messages.some((m) => m.type === 'auth_ok')).toBe(true);
      expect(accountCalls.filter((c) => c.startsWith('/api/auth/'))).toEqual(
        ['/api/auth/challenge', '/api/auth/verify', '/api/auth/challenge', '/api/auth/verify']);
      first.ws.close();
      await first.until(() => first.isClosed());

      account.rawDb.prepare("UPDATE devices SET last_seen = '2026-01-01 00:00:00' WHERE id = 'phone'").run();
      await new Promise((r) => setTimeout(r, 100));
      const macMessages = mac.messages.length;
      clock = t0 + 23 * 3600_000;
      await remote.pollDeviceStatus();
      expect(cache.lookup('phone')?.verifiedAt).toBe(clock);
      expect(cache.lookup('mac')?.verifiedAt).toBe(clock);
      expect(account.getDevice('phone')?.lastSeen, 'a renewal is not a sign-in').toBe('2026-01-01 00:00:00');
      expect(accountHead.connections.size, 'nobody is connected to the main Head').toBe(0);
      await new Promise((r) => setTimeout(r, 100));
      expect(mac.messages.length, 'nothing sent to a connected device').toBe(macMessages);
      expect(mac.isClosed()).toBe(false);

      clock = t0 + 25 * 3600_000;
      accountCalls.length = 0;
      const second = await connect('phone', phoneKeys, phoneDevice);
      const ok = second.messages.find((m) => m.type === 'auth_ok') as { devices: Array<{ id: string }> } | undefined;
      expect(ok?.devices.map((d) => d.id).sort()).toEqual(['mac', 'phone']);
      expect(accountCalls.filter((c) => c.startsWith('/api/auth/')), 'signed in locally at 25 h').toEqual([]);
      second.ws.close();
      mac.ws.close();
    } finally {
      remote.stopLocalChallenge();
      edge.close();
      accountHead.close();
      edgeHttp.closeAllConnections();
      accountHttp.closeAllConnections();
      await new Promise<void>((r) => edgeHttp.close(() => r()));
      await new Promise<void>((r) => accountHttp.close(() => r()));
      edgeStorage.close();
      account.close();
    }
  });
});

describe('signing key changed on a warm edge (fix/main-after-577 review)', () => {
  it('a device announcing another signing key gets an account-service challenge and a real verdict', async () => {
    const keys = generateKeyPair();
    const account = new Storage(':memory:');
    const edge = new Storage(':memory:');
    account.upsertUser('u1', 'alice', 'open');
    account.upsertDevice('t1', 'u1', 'Mac', 'tentacle', 'desktop', exportPublicKey(keys.publicKey));
    const calls: string[] = [];
    const api = new AccountApi({ authBackend: new LocalAuthBackend({ storage: account, authProviders: new Map() }), serviceKey: SERVICE_KEY });
    const http = createServer(async (req, res) => { calls.push(req.url ?? ''); if (!(await api.handleRequest(req, res))) { res.writeHead(404); res.end(); } });
    await new Promise<void>((r) => http.listen(0, r));
    const remote = new RemoteAuthBackend({ accountUrl: `http://localhost:${(http.address() as AddressInfo).port}`, serviceKey: SERVICE_KEY });
    try {
      await remote.enableLocalChallenge(new EdgeAuthCache(edge.rawDb), undefined, 600_000);
      const c1 = await remote.startChallenge('t1', undefined, undefined, exportPublicKey(keys.publicKey));
      if (!c1.ok) throw new Error('challenge');
      const first = await remote.verifyChallenge('t1', c1.nonce, signChallenge(c1.nonce, keys.privateKey));
      expect(first.ok).toBe(true);
      if (first.ok) { edge.upsertUser('u1', 'alice', 'open'); for (const d of first.devices) edge.upsertDevice(d.id, 'u1', d.name, d.role, d.kind, d.publicKey, d.encryptionKey); }
      // Same key: local.
      calls.length = 0;
      expect((await remote.startChallenge('t1', undefined, undefined, exportPublicKey(keys.publicKey))).ok).toBe(true);
      expect(calls).toEqual([]);
      // New signing key: the account service issues the challenge and gives
      // the verdict the Tentacle needs (invalid_signature → token sign-in).
      const other = generateKeyPair();
      const c2 = await remote.startChallenge('t1', undefined, undefined, exportPublicKey(other.publicKey));
      expect(calls).toEqual(['/api/auth/challenge']);
      if (!c2.ok) throw new Error('challenge');
      const r = await remote.verifyChallenge('t1', c2.nonce, signChallenge(c2.nonce, other.privateKey));
      expect(!r.ok && r.code).toBe('invalid_signature');
    } finally {
      remote.stopLocalChallenge(); http.close(); account.close(); edge.close();
    }
  });
});
