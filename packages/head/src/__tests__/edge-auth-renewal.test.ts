/**
 * Edge-local auth renewal (docs/edge-local-auth.md): the edge's status poll
 * asks the account service for a fresh answer about recently used devices
 * whose cached answer is getting old, so a returning device keeps signing in
 * locally instead of going to the account service once a day.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import Database from 'better-sqlite3';
import { generateKeyPair, exportPublicKey, signChallenge } from '@kraki/crypto';
import { Storage } from '../storage.js';
import { LocalAuthBackend, MAX_RENEWALS_PER_REQUEST } from '../local-auth-backend.js';
import { RemoteAuthBackend, type EdgeRevocation } from '../remote-auth-backend.js';
import { AccountApi } from '../account-api.js';
import { EdgeAuthCache, keyFingerprint } from '../edge-auth-cache.js';
import type { AuthResult } from '../auth-backend.js';
import { metrics } from '../metrics.js';
import { captureLogs, silenceLogs, type CapturingLogger } from './log-capture.js';

const HOUR = 3600_000;
const DAY = 24 * HOUR;
const SERVICE_KEY = 'renewal-key';
const keys = generateKeyPair();
const pub = exportPublicKey(keys.publicKey);
const fp = keyFingerprint(pub);

type StatusDevice = { id: string; userId?: string; keyFingerprint?: string; renew?: boolean };

describe('edge renews cached device answers on its status poll', () => {
  let account: Storage;
  let edge: Storage;
  let local: LocalAuthBackend;
  let server: Server;
  let remote: RemoteAuthBackend;
  let cache: EdgeAuthCache;
  let clock: number;
  let calls: string[];
  /** `devices` of every status request the account service answered. */
  let asked: StatusDevice[][];
  /** Behave like the released account service (0.22.1): no `renew`, no `results`. */
  let oldMain: boolean;
  /** Hold the response of the next request to each of these paths until released. */
  let holdPaths: Set<string>;
  let held: Array<{ path: string; release: () => void }>;
  let revoked: EdgeRevocation[];
  let logs: CapturingLogger;

  beforeEach(async () => {
    logs = captureLogs();
    account = new Storage(':memory:');
    edge = new Storage(':memory:');
    account.upsertUser('u1', 'alice', 'open');
    account.upsertDevice('phone', 'u1', 'iPhone', 'app', 'ios', pub, 'enc-1');
    local = new LocalAuthBackend({ storage: account, authProviders: new Map() });
    const deviceStatuses = local.deviceStatuses.bind(local);
    calls = []; asked = []; oldMain = false; holdPaths = new Set(); held = []; revoked = [];
    vi.spyOn(local, 'deviceStatuses').mockImplementation((devices, headRegion) => {
      asked.push(devices.map((d) => ({ ...d })));
      if (!oldMain) return deviceStatuses(devices, headRegion);
      // The released account service ignores `renew` (and answers no results).
      return deviceStatuses(devices.map(({ id, userId, keyFingerprint: k }) => ({ id, userId, keyFingerprint: k })), headRegion);
    });
    const api = new AccountApi({ authBackend: local, serviceKey: SERVICE_KEY });
    server = createServer(async (req, res) => {
      calls.push(req.url ?? '');
      const path = req.url ?? '';
      if (holdPaths.delete(path)) {
        // The answer is computed now; only its delivery waits.
        const end = res.end.bind(res) as (...args: unknown[]) => void;
        res.end = ((...args: unknown[]) => { held.push({ path, release: () => end(...args) }); return res; }) as typeof res.end;
      }
      if (!(await api.handleRequest(req, res))) { res.writeHead(404); res.end('Not found'); }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    remote = new RemoteAuthBackend({ accountUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`, serviceKey: SERVICE_KEY });
    remote.onRevoked = (r) => revoked.push(r);
    clock = 1_000_000_000;
    cache = new EdgeAuthCache(edge.rawDb, { now: () => clock });
    await remote.enableLocalChallenge(cache, undefined, 5 * 60_000);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    remote.stopLocalChallenge();
    for (const { release } of held.splice(0)) release();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    account.close();
    edge.close();
    silenceLogs();
  });

  /** What the Head does with a successful remote result: mirror it. */
  function mirror(result: AuthResult) {
    edge.upsertUser(result.user.id, result.user.login, result.user.provider);
    for (const d of result.devices) edge.upsertDevice(d.id, result.userId, d.name, d.role, d.kind, d.publicKey, d.encryptionKey);
  }

  async function signIn(encryptionKey = 'enc-1') {
    const challenge = await remote.startChallenge('phone', encryptionKey);
    if (!challenge.ok) throw new Error(`challenge failed: ${challenge.code}`);
    const result = await remote.verifyChallenge('phone', challenge.nonce, signChallenge(challenge.nonce, keys.privateKey), encryptionKey);
    if (result.ok && !result.local) mirror(result);
    return result;
  }

  const authCalls = () => calls.filter((c) => c.startsWith('/api/auth'));
  const lastAsked = (id = 'phone') => asked.at(-1)?.find((d) => d.id === id);
  const releaseHeld = (path: string) => {
    const i = held.findIndex((h) => h.path === path);
    held.splice(i, 1)[0].release();
  };
  const until = async (pred: () => boolean) => {
    for (let i = 0; i < 300 && !pred(); i++) await new Promise((r) => setTimeout(r, 5));
    expect(pred()).toBe(true);
  };

  it('a device last verified 23 h ago and used recently is renewed and keeps signing in locally at 25 h and 49 h', async () => {
    const t0 = clock;
    const first = await signIn();
    expect(first.ok && first.local).toBeFalsy();
    const renewedBefore = metrics().get('auth.localRenewed');

    clock = t0 + 23 * HOUR;
    await remote.pollDeviceStatus();
    expect(lastAsked(), 'asks with the account and key it trusts').toEqual({ id: 'phone', userId: 'u1', keyFingerprint: fp, renew: true });
    expect(cache.lookup('phone')?.verifiedAt, 'the fresh answer counts from when it was asked for').toBe(t0 + 23 * HOUR);
    expect(logs.find('Edge-local auth renewed').map((l) => l.data)).toEqual([{ renewed: 1 }]);
    expect(metrics().get('auth.localRenewed') - renewedBefore).toBe(1);
    expect(revoked).toEqual([]);

    clock = t0 + 25 * HOUR;
    calls = [];
    const at25 = await signIn();
    expect(at25.ok && at25.local).toBe(true);
    expect(authCalls()).toEqual([]);

    clock = t0 + 40 * HOUR;
    await remote.pollDeviceStatus();
    expect(cache.lookup('phone')?.verifiedAt).toBe(t0 + 40 * HOUR);

    clock = t0 + 49 * HOUR;
    calls = [];
    const at49 = await signIn();
    expect(at49.ok && at49.local).toBe(true);
    expect(authCalls()).toEqual([]);
  });

  it('a poll asks only for answers past the renew age (or expiring before the next poll)', async () => {
    const t0 = clock;
    await signIn();
    clock = t0 + 11 * HOUR;
    await remote.pollDeviceStatus();
    expect(lastAsked()?.renew).toBeUndefined();
    expect(cache.lookup('phone')?.verifiedAt).toBe(t0);
    expect(logs.find('Edge-local auth renewed')).toEqual([]);

    // A renew age longer than the answer lasts: still renewed before it expires.
    const lateCache = new EdgeAuthCache(edge.rawDb, { now: () => clock, renewAfterMs: 2 * DAY });
    await remote.enableLocalChallenge(lateCache, undefined, 5 * 60_000);
    clock = t0 + DAY - 6 * 60_000;
    await remote.pollDeviceStatus();
    expect(lastAsked()?.renew).toBeUndefined();
    clock = t0 + DAY - 4 * 60_000;
    await remote.pollDeviceStatus();
    expect(lastAsked()?.renew).toBe(true);
    expect(lateCache.lookup('phone')?.verifiedAt).toBe(t0 + DAY - 4 * 60_000);
  });

  it('a device unused here for more than 30 days is not renewed and then signs in remotely after 24 h', async () => {
    const t0 = clock;
    await signIn();
    let lastRenewedAt = t0;
    for (let k = 1; k <= 62; k++) {
      clock = t0 + k * 12 * HOUR;
      await remote.pollDeviceStatus();
      if (clock - t0 <= 30 * DAY) {
        expect(lastAsked()?.renew, `renewed at ${k * 12} h`).toBe(true);
        lastRenewedAt = clock;
      } else {
        expect(lastAsked()?.renew, `not renewed at ${k * 12} h`).toBeUndefined();
      }
    }
    expect(cache.lookup('phone')?.verifiedAt).toBe(lastRenewedAt);
    expect(lastRenewedAt).toBe(t0 + 30 * DAY);

    clock = lastRenewedAt + DAY + 1;
    calls = [];
    const result = await signIn();
    expect(result.ok && result.local).toBeFalsy();
    expect(authCalls()).toEqual(['/api/auth/challenge', '/api/auth/verify']);
  });

  it('a local sign-in counts as use: renewals continue 30 days from it', async () => {
    const t0 = clock;
    await signIn();
    for (let k = 1; k <= 40; k++) { clock = t0 + k * 12 * HOUR; await remote.pollDeviceStatus(); }
    const local20 = await signIn(); // day 20
    expect(local20.ok && local20.local).toBe(true);
    for (let k = 41; k <= 90; k++) {
      clock = t0 + k * 12 * HOUR;
      await remote.pollDeviceStatus();
      expect(lastAsked()?.renew, `renewed at day ${k / 2}`).toBe(true);
    }
    clock += HOUR;
    const local45 = await signIn();
    expect(local45.ok && local45.local).toBe(true);
  });

  it('an account service without renewals (released 0.22.1) changes nothing: remote after 24 h', async () => {
    oldMain = true;
    const t0 = clock;
    await signIn();
    clock = t0 + 23 * HOUR;
    await remote.pollDeviceStatus();
    expect(lastAsked(), 'the edge asked').toMatchObject({ renew: true });
    expect(remote.localChallengeActive, 'local auth stays on').toBe(true);
    expect(cache.lookup('phone')?.verifiedAt).toBe(t0);
    expect(logs.find('Edge-local auth renewed')).toEqual([]);

    clock = t0 + 25 * HOUR;
    calls = [];
    const result = await signIn();
    expect(result.ok && result.local).toBeFalsy();
    expect(authCalls()).toEqual(['/api/auth/challenge', '/api/auth/verify']);
  });

  it('local auth off (stopped, as with KRAKI_EDGE_LOCAL_AUTH=0): no status requests, no renewals', async () => {
    const t0 = clock;
    await signIn();
    remote.stopLocalChallenge();
    clock = t0 + 23 * HOUR;
    calls = [];
    await remote.pollDeviceStatus();
    expect(calls).toEqual([]);
    expect(cache.lookup('phone')?.verifiedAt).toBe(t0);
  });

  describe('a change made while the renewal request is out wins', () => {
    async function renewalOut() {
      const t0 = clock;
      await signIn();
      clock = t0 + 23 * HOUR;
      holdPaths.add('/api/devices/status');
      const poll = remote.pollDeviceStatus();
      await until(() => held.length === 1);
      expect(lastAsked()?.renew).toBe(true);
      clock += 1_000;
      return { t0, release: async () => { releaseHeld('/api/devices/status'); await poll; } };
    }

    it('a removal on this edge', async () => {
      const { release } = await renewalOut();
      remote.forgetLocalTrust('phone');
      edge.deleteDevice('phone');
      await release();
      expect(cache.identity('phone')).toBeUndefined();
      // Even with the mirror back (the device paired again), only a fresh sign-in restores trust.
      mirror((await local.deviceStatuses([{ id: 'phone', userId: 'u1', keyFingerprint: fp, renew: true }])).results!.phone);
      expect(cache.lookup('phone')).toBeUndefined();
    });

    it('an account deletion on this edge', async () => {
      const { release } = await renewalOut();
      edge.deleteUser('u1');
      remote.forgetLocalTrust('phone');
      await release();
      expect(cache.identity('phone')).toBeUndefined();
      expect(cache.lookup('phone')).toBeUndefined();
    });

    it('a revocation by another status check', async () => {
      const { release } = await renewalOut();
      account.deleteDevice('phone');
      await remote.pollDeviceStatus('phone');
      expect(revoked).toEqual([expect.objectContaining({ deviceId: 'phone', code: 'unknown_device' })]);
      await release();
      expect(cache.identity('phone')).toBeUndefined();
      expect(cache.lookup('phone')).toBeUndefined();
    });

    it('a key change stored by a sign-in', async () => {
      const { release } = await renewalOut();
      const other = generateKeyPair();
      const otherPub = exportPublicKey(other.publicKey);
      const token = local.createPairingToken('u1').token;
      const paired = await remote.authenticate({ method: 'pairing', token },
        { deviceId: 'phone', name: 'iPhone', role: 'app', kind: 'ios', publicKey: otherPub, encryptionKey: 'enc-1' });
      expect(paired.ok).toBe(true);
      if (paired.ok) mirror(paired);
      await release();
      expect(cache.identity('phone')?.keyFingerprint).toBe(keyFingerprint(otherPub));
      expect(cache.lookup('phone')?.publicKey).toBe(otherPub);
    });

    it('a newer answer from a sign-in', async () => {
      const { release } = await renewalOut();
      const signedInAt = clock;
      const result = await signIn('enc-2'); // a new encryption key goes to the account service
      expect(result.ok && result.local).toBeFalsy();
      await release();
      expect(cache.lookup('phone')?.encryptionKey).toBe('enc-2');
      expect(cache.lookup('phone')?.verifiedAt).toBe(signedInAt);
    });

    it('a newer renewal', async () => {
      const { release } = await renewalOut();
      const secondAt = clock;
      await remote.pollDeviceStatus();
      expect(cache.lookup('phone')?.verifiedAt).toBe(secondAt);
      clock += 1_000;
      await release();
      expect(cache.lookup('phone')?.verifiedAt, 'the older renewal does not overwrite it').toBe(secondAt);
    });
  });

  it('a renewal landing while a sign-in is out does not fail that sign-in', async () => {
    const t0 = clock;
    await signIn();
    clock = t0 + 23 * HOUR;
    // The renewal is answered (old encryption key), then the sign-in with a
    // new key is sent and answered; the renewal lands first.
    holdPaths.add('/api/devices/status');
    const poll = remote.pollDeviceStatus();
    await until(() => held.length === 1);
    expect(lastAsked()?.renew).toBe(true);
    clock += 1_000;
    const challenge = await remote.startChallenge('phone', 'enc-2');
    if (!challenge.ok) throw new Error('challenge failed');
    holdPaths.add('/api/auth/verify');
    const verify = remote.verifyChallenge('phone', challenge.nonce, signChallenge(challenge.nonce, keys.privateKey), 'enc-2');
    await until(() => held.length === 2);
    releaseHeld('/api/devices/status');
    await poll;
    expect(cache.lookup('phone')?.verifiedAt, 'renewed meanwhile').toBe(t0 + 23 * HOUR);
    expect(cache.lookup('phone')?.encryptionKey).toBe('enc-1');
    releaseHeld('/api/auth/verify');
    const result = await verify;
    expect(result.ok, 'not failed as "device changed during sign-in"').toBe(true);
    expect(cache.lookup('phone')?.encryptionKey, 'the sign-in answer is stored').toBe('enc-2');
    expect(cache.lookup('phone')?.verifiedAt).toBe(t0 + 23 * HOUR + 1_000);
  });

  it('stores only an answer about exactly the device, account and key it asked for', async () => {
    const t0 = clock;
    await signIn();
    account.upsertUser('u2', 'bob', 'open');
    const real = (local.deviceStatuses as unknown as { getMockImplementation(): (d: StatusDevice[], r?: string) => ReturnType<LocalAuthBackend['deviceStatuses']> })
      .getMockImplementation();
    const other = exportPublicKey(generateKeyPair().publicKey);
    const tampered: Array<(r: AuthResult) => unknown> = [
      (r) => ({ ...r, userId: 'u2' }),
      (r) => ({ ...r, deviceId: 'laptop' }),
      (r) => ({ ...r, devices: r.devices.map((d) => ({ ...d, publicKey: other })) }),
      (r) => ({ ...r, devices: [] }),
      (r) => ({ ...r, ok: false }),
      () => 'nonsense',
      // Review P2-2: the account the mirrored flag is written for.
      (r) => ({ ...r, user: { ...r.user, id: 'u2' } }),
      // Review P2-1: SQLite throws on an object (and must not stop the poll).
      (r) => ({ ...r, devices: r.devices.map((d) => (d.id === 'phone' ? { ...d, encryptionKey: { not: 'a key' } } : d)) }),
      (r) => ({ ...r, devices: r.devices.map((d) => (d.id === 'phone' ? { ...d, encryptionKey: 42 } : d)) }),
    ];
    for (const [i, tamper] of tampered.entries()) {
      vi.mocked(local.deviceStatuses).mockImplementationOnce((devices, region) => {
        const answer = real!(devices, region);
        return { ...answer, results: { phone: tamper(answer.results!.phone) as AuthResult } };
      });
      clock = t0 + 23 * HOUR + i;
      await expect(remote.pollDeviceStatus()).resolves.toBeUndefined();
      expect(cache.lookup('phone')?.verifiedAt, `tampered answer ${i}`).toBe(t0);
      expect(cache.identity('phone')).toEqual({ userId: 'u1', keyFingerprint: fp });
    }
    // An answer it did not ask for (not due yet) is ignored too.
    clock = t0 + HOUR;
    vi.mocked(local.deviceStatuses).mockImplementationOnce((devices, region) => ({
      ...real!(devices, region),
      results: real!(devices.map((d) => ({ ...d, renew: true })), region).results,
    }));
    await remote.pollDeviceStatus();
    expect(cache.lookup('phone')?.verifiedAt).toBe(t0);
    expect(revoked).toEqual([]);
    // The untouched answer is stored.
    clock = t0 + 23 * HOUR + 10;
    await remote.pollDeviceStatus();
    expect(cache.lookup('phone')?.verifiedAt).toBe(clock);
  });
});

describe('account service renewal answers (/api/devices/status renew)', () => {
  let account: Storage;
  let backend: LocalAuthBackend;

  beforeEach(() => {
    silenceLogs();
    account = new Storage(':memory:');
    account.upsertRegion('us', 'wss://us.example.com', 'US', true);
    account.upsertRegion('china', 'wss://cn.example.com', 'China', true);
    account.upsertUser('u1', 'alice', 'open', 'alice@example.com', 'china');
    account.upsertDevice('phone', 'u1', 'iPhone', 'app', 'ios', pub, 'enc-1');
    account.upsertDevice('mac', 'u1', 'Mac', 'tentacle', 'desktop', exportPublicKey(generateKeyPair().publicKey));
    account.upsertUser('u2', 'bob', 'open', undefined, 'us');
    account.upsertDevice('laptop', 'u2', 'Laptop', 'app', 'web', pub);
    backend = new LocalAuthBackend({ storage: account, authProviders: new Map(), region: 'us',
      regionUrls: { us: 'wss://us.example.com', china: 'wss://cn.example.com' } });
  });
  afterEach(() => account.close());

  const ask = (devices: StatusDevice[], region = 'china') => {
    const answer = backend.deviceStatuses(devices, region);
    return { statuses: { ...answer.statuses }, results: answer.results && { ...answer.results } };
  };

  it('renews only an ok device asked with its account and key', () => {
    const phone = { id: 'phone', userId: 'u1', keyFingerprint: fp };
    expect(ask([{ ...phone, renew: true }]).results?.phone?.deviceId).toBe('phone');
    expect(ask([phone]), 'not asked: no results at all').toEqual({ statuses: { phone: 'ok' }, results: undefined });
    expect(ask([{ id: 'phone', keyFingerprint: fp, renew: true }]).results).toEqual({});
    expect(ask([{ id: 'phone', userId: 'u1', renew: true }]).results).toEqual({});
    expect(ask([{ ...phone, userId: 'u2', renew: true }])).toEqual({ statuses: { phone: 'unknown_device' }, results: {} });
    expect(ask([{ ...phone, keyFingerprint: 'other', renew: true }])).toEqual({ statuses: { phone: 'key_changed' }, results: {} });
    expect(ask([{ ...phone, renew: true }], 'us'), 'wrong region').toEqual({ statuses: { phone: 'wrong_region' }, results: {} });
    expect(ask([{ id: 'nope', userId: 'u1', keyFingerprint: fp, renew: true }])).toEqual({ statuses: { nope: 'unknown_device' }, results: {} });
    account.deleteUser('u1');
    expect(ask([{ ...phone, renew: true }])).toEqual({ statuses: { phone: 'account_deleted' }, results: {} });
  });

  it('answers what a verified challenge answers, without marking the device seen', async () => {
    account.rawDb.prepare("UPDATE devices SET last_seen = '2026-01-01 00:00:00'").run();
    const renewed = ask([{ id: 'phone', userId: 'u1', keyFingerprint: fp, renew: true }]).results!.phone;
    expect(account.getDevice('phone')?.lastSeen, 'last_seen untouched').toBe('2026-01-01 00:00:00');
    expect(account.getDevice('phone')?.encryptionKey).toBe('enc-1');
    expect(renewed.devices.every((d) => d.online === false)).toBe(true);

    const challenge = await backend.startChallenge('phone', 'enc-1', 'china');
    if (!challenge.ok) throw new Error('challenge failed');
    const verified = await backend.verifyChallenge('phone', challenge.nonce, signChallenge(challenge.nonce, keys.privateKey), 'enc-1', 'china');
    if (!verified.ok) throw new Error('verify failed');
    expect(account.getDevice('phone')?.lastSeen, 'a sign-in marks it seen').not.toBe('2026-01-01 00:00:00');
    // Equal but for that sign-in's own effect.
    const seen = (r: AuthResult) => ({ ...r, devices: r.devices.map((d) => (d.id === 'phone' ? { ...d, lastSeen: 'x' } : d)) });
    expect(seen(renewed)).toEqual(seen(verified));
    expect(renewed.user).toEqual({ id: 'u1', login: 'alice', provider: 'open', email: 'alice@example.com', preferences: undefined, region: 'china' });
  });

  it('bounds the renewals of one request by count and size', () => {
    // One small account per device: only the count limits.
    const many = Array.from({ length: MAX_RENEWALS_PER_REQUEST + 5 }, (_, i) => {
      account.upsertUser(`n${i}`, `n${i}`, 'open', undefined, 'us');
      account.upsertDevice(`d${i}`, `n${i}`, `D${i}`, 'app', 'web', `pk-${i}`);
      return { id: `d${i}`, userId: `n${i}`, keyFingerprint: keyFingerprint(`pk-${i}`), renew: true };
    });
    const byCount = ask(many, 'us');
    expect(Object.values(byCount.statuses).every((s) => s === 'ok')).toBe(true);
    expect(Object.keys(byCount.results!)).toEqual(many.slice(0, MAX_RENEWALS_PER_REQUEST).map((d) => d.id));

    // Accounts with many devices: large answers stop at the byte budget.
    for (let i = 0; i < 20; i++) {
      for (let j = 0; j < 30; j++) account.upsertDevice(`big${i}-${j}`, `n${i}`, `Big ${j}`, 'app', 'web', `pk-${i}-${j}`, 'e'.repeat(400));
    }
    const bySize = ask(many.slice(0, 20), 'us');
    const answered = Object.keys(bySize.results!).length;
    expect(answered).toBeGreaterThanOrEqual(1);
    expect(answered).toBeLessThan(20);
    expect(JSON.stringify(bySize.results).length).toBeLessThan(2 * 64 * 1024);
  });

  it('over HTTP: an edge key gets renewals for its own region only; an old request gets the old answer', async () => {
    const { serviceKey: chinaKey } = account.issueRegionServiceKey('china');
    const api = new AccountApi({ authBackend: backend, serviceKey: 'admin' });
    const http = createServer(async (req, res) => { if (!(await api.handleRequest(req, res))) { res.writeHead(404); res.end(); } });
    await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
    const post = async (key: string, body: unknown) => {
      const res = await fetch(`http://127.0.0.1:${(http.address() as { port: number }).port}/api/devices/status`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` }, body: JSON.stringify(body),
      });
      return { status: res.status, body: await res.json() as Record<string, unknown> };
    };
    try {
      const phone = { id: 'phone', userId: 'u1', keyFingerprint: fp };
      const laptop = { id: 'laptop', userId: 'u2', keyFingerprint: fp };
      // The region in the body is ignored for an edge key.
      const renewal = await post(chinaKey, { devices: [{ ...phone, renew: true }, { ...laptop, renew: true }], headRegion: 'us' });
      expect(renewal.status).toBe(200);
      expect(renewal.body.statuses).toEqual({ phone: 'ok', laptop: 'wrong_region' });
      expect(Object.keys(renewal.body.results as object)).toEqual(['phone']);
      expect((renewal.body.results as Record<string, AuthResult>).phone.user.id).toBe('u1');

      const old = await post(chinaKey, { devices: [phone, laptop], headRegion: 'china' });
      expect(old.body).toEqual({ ok: true, statuses: { phone: 'ok', laptop: 'wrong_region' }, redirects: { laptop: 'wss://us.example.com' } });

      const admin = await post('admin', { devices: [{ ...laptop, renew: true }], headRegion: 'us' });
      expect(Object.keys(admin.body.results as object)).toEqual(['laptop']);

      expect((await post('wrong', { devices: [{ ...phone, renew: true }] })).status).toBe(401);
    } finally {
      await new Promise<void>((r) => http.close(() => r()));
    }
  });
});

describe('edge auth cache schema', () => {
  const OLD_SCHEMA = `CREATE TABLE edge_auth_cache (
      device_id   TEXT PRIMARY KEY,
      user_id     TEXT NOT NULL,
      public_key  TEXT NOT NULL,
      encryption_key TEXT,
      result_json TEXT NOT NULL,
      verified_at INTEGER NOT NULL
    )`;
  const OLD_INSERT = `INSERT OR REPLACE INTO edge_auth_cache
      (device_id, user_id, public_key, encryption_key, result_json, verified_at) VALUES (?, ?, ?, ?, ?, ?)`;

  it('adds last_used_at to an existing cache: rows survive, last use = their last answer', () => {
    const db = new Database(':memory:');
    db.exec(OLD_SCHEMA);
    const result = { ok: true, userId: 'u1', deviceId: 'phone', authMethod: 'challenge', user: { id: 'u1', login: 'a', provider: 'open' },
      devices: [{ id: 'phone', publicKey: pub, encryptionKey: 'enc-1' }] };
    db.prepare(OLD_INSERT).run('phone', 'u1', pub, 'enc-1', JSON.stringify(result), 5_000);
    db.prepare(OLD_INSERT).run('mac', 'u1', 'pk-mac', null, '{}', 7_000);

    const cache = new EdgeAuthCache(db, { now: () => 10_000 });
    expect(cache.entries()).toEqual([
      { deviceId: 'phone', userId: 'u1', keyFingerprint: fp, verifiedAt: 5_000, lastUsedAt: 5_000 },
      { deviceId: 'mac', userId: 'u1', keyFingerprint: keyFingerprint('pk-mac'), verifiedAt: 7_000, lastUsedAt: 7_000 },
    ]);
    expect(cache.identity('phone')).toEqual({ userId: 'u1', keyFingerprint: fp });

    // Idempotent; a row an older edge wrote after a rollback gets its default too.
    cache.markUsed('phone');
    db.prepare(OLD_INSERT).run('tablet', 'u1', 'pk-tab', null, '{}', 8_000);
    const again = new EdgeAuthCache(db, { now: () => 10_000 });
    expect(again.entries().map((e) => [e.deviceId, e.lastUsedAt])).toEqual([['phone', 10_000], ['mac', 7_000], ['tablet', 8_000]]);
    db.close();
  });

  it('a fresh cache has the column; a sign-in sets last use, a renewal keeps it', () => {
    const db = new Database(':memory:');
    let now = 1_000;
    const cache = new EdgeAuthCache(db, { now: () => now });
    const result = { ok: true, userId: 'u1', deviceId: 'phone', authMethod: 'challenge', user: { id: 'u1', login: 'a', provider: 'open' },
      devices: [{ id: 'phone', name: 'iPhone', role: 'app', online: false, publicKey: pub, encryptionKey: 'enc-1' }] } as unknown as AuthResult;
    expect(cache.remember(result)).toBe('stored');
    expect(cache.entries()[0]).toMatchObject({ verifiedAt: 1_000, lastUsedAt: 1_000 });
    now = 2_000;
    const epoch = cache.epoch('phone');
    expect(cache.renew(result, { deviceId: 'phone', userId: 'u1', keyFingerprint: fp, epoch, sentAt: 1_500 })).toBe('stored');
    expect(cache.entries()[0]).toMatchObject({ verifiedAt: 1_500, lastUsedAt: 1_000 });
    expect(cache.epoch('phone'), 'a renewal is not a trust change').toBe(epoch);
    db.close();
  });
});
