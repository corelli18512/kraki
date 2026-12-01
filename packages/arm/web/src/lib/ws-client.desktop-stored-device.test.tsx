/**
 * Kraki for Windows signs in with its stored device (`challenge`, verified by
 * an edge Head itself) while the built-in Kraki still has the token it last
 * signed in with; it used to send `github_token` on every launch, which an
 * edge Head can only forward to the account service (cross-border 1–15 s).
 * The token stays the fallback: another token, another relay, no record or a
 * failed challenge sign in with it, quietly.
 */
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BuiltInBridge } from './desktop';

const db = vi.hoisted(() => ({ cleared: 0 }));
vi.mock('./message-db', () => ({
  putMessage: async () => {}, putMessages: async () => {}, getMessages: async () => [],
  getAllMessages: async () => new Map(), getLastSeq: async () => 0, deleteSessionMessages: async () => {},
  updateSessionMessages: async () => {}, clearAllMessages: async () => { db.cleared++; },
}));
const keys = vi.hoisted(() => ({ signError: null as Error | null, deleted: 0 }));
vi.mock('./e2e', () => ({
  createAppKeyStore: () => ({
    isReady: () => true,
    init: async () => {},
    getSigningPublicKey: async () => 'persistent-signing-key',
    getPublicKey: async () => 'persistent-encryption-key',
    signChallenge: async (nonce: string) => {
      if (keys.signError) throw keys.signError;
      return `signed:${nonce}`;
    },
  }),
  clearDeviceKeys: async () => { keys.deleted++; },
}));

type MockSocket = WebSocket & { sentMessages: string[]; _receive: (data: Record<string, unknown>) => void };
type Sent = { type: string; auth?: { method: string; token?: string; deviceId?: string }; device?: { deviceId?: string; publicKey?: string; encryptionKey?: string }; signature?: string };

const RELAY = 'wss://cn.relay.test';
const NONCE = 'a'.repeat(64);
const OriginalWebSocket = globalThis.WebSocket;
let sockets: MockSocket[] = [];
/** Tokens the mock relay accepts. */
let accepted = new Set<string>();
/** The mock relay's answer to a challenge's `auth_response`. */
let challengeAnswer: Record<string, unknown> = {};

const AUTH_OK = { type: 'auth_ok', deviceId: 'dev-desktop', devices: [], user: { id: 'u1', login: 'octo', provider: 'github' } };

/** Advance the fake clock, letting WebCrypto (which settles outside it) finish. */
const realSetImmediate = globalThis.setImmediate;
async function settle(ms = 10): Promise<void> {
  for (let i = 0; i < 10; i++) {
    await vi.advanceTimersByTimeAsync(ms / 10);
    await new Promise<void>((resolve) => realSetImmediate(() => resolve()));
  }
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** WebCrypto's digest settles on Node's thread pool, outside the fake clock:
 *  a loaded CI runner took longer than `settle` waits. The tests hash at once
 *  (same SHA-256); `onDigest` runs first, as the real hash would be pending. */
let onDigest: (() => void) | null = null;
let digestSpy: { mockRestore: () => void } | null = null;
function hashAtOnce() {
  digestSpy = vi.spyOn(globalThis.crypto.subtle, 'digest').mockImplementation(async (_algorithm, data) => {
    onDigest?.();
    const bytes = createHash('sha256').update(new Uint8Array(data as ArrayBuffer)).digest();
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  });
}

function installRelay() {
  globalThis.WebSocket = class extends OriginalWebSocket {
    constructor(url: string) {
      super(url);
      const ws = this as unknown as MockSocket;
      sockets.push(ws);
      const send = ws.send.bind(ws);
      ws.send = (data: string) => {
        send(data);
        const msg = JSON.parse(data) as Sent;
        setTimeout(() => {
          if (msg.type === 'auth' && msg.auth?.method === 'github_token') {
            ws._receive(accepted.has(msg.auth.token ?? '') ? AUTH_OK : { type: 'auth_error', code: 'auth_rejected', message: 'Invalid GitHub token' });
          } else if (msg.type === 'auth' && msg.auth?.method === 'challenge') {
            ws._receive({ type: 'auth_challenge', nonce: NONCE });
          } else if (msg.type === 'auth_response') {
            ws._receive(challengeAnswer);
          }
        }, 0);
      };
    }
  } as unknown as typeof OriginalWebSocket;
}

function sent(): Sent[] {
  return sockets.flatMap((ws) => ws.sentMessages.map((m) => JSON.parse(m) as Sent));
}
/** Each sign-in attempt: its method (and token, for `github_token`). */
function authAttempts(): string[] {
  return sent().filter((m) => m.type === 'auth')
    .map((m) => (m.auth?.method === 'github_token' ? `github_token:${m.auth.token}` : m.auth?.method ?? ''));
}
function storedDevice(): Record<string, unknown> | null {
  const raw = localStorage.getItem('kraki_device');
  return raw ? JSON.parse(raw) as Record<string, unknown> : null;
}

function installDesktop(token: { current: string; relay?: string }) {
  const builtIn = {
    state: async () => ({}),
    checkAgents: async () => ({ ok: true }),
    setup: vi.fn(),
    cancelSetup: vi.fn(),
    connectPhone: async () => ({ ok: false }),
    enable: async () => ({ ok: true }),
    disable: vi.fn(async () => ({ ok: true })),
    restart: async () => ({ ok: true }),
    credentials: () => ({ relay: token.relay ?? RELAY, token: token.current }),
    openLogs: () => {},
  } as unknown as BuiltInBridge;
  (window as unknown as { krakiDesktop?: unknown }).krakiDesktop = {
    platform: 'win32', deviceName: 'Kraki Windows', version: '0.1.9', oauthRedirectOrigin: 'https://kraki.chat',
    notify: () => {}, setBadge: () => {}, onOpenSession: () => () => {}, builtIn,
  };
  return builtIn;
}

async function boot() {
  vi.resetModules();
  const { KrakiWSClient, wsClient } = await import('./ws-client');
  const { useStore } = await import('../hooks/useStore');
  return { client: new KrakiWSClient(), wsClient, useStore };
}

/** What a previous launch's token sign-in on `relay` left behind. */
function storeDevice(fingerprintOf?: string, relay = RELAY) {
  localStorage.setItem('kraki_device', JSON.stringify({
    relay, deviceId: 'dev-desktop', ...(fingerprintOf ? { desktopTokenFingerprint: sha256(fingerprintOf) } : {}),
  }));
}

describe('Kraki for Windows signs in with its stored device', () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    localStorage.clear();
    localStorage.setItem('kraki-desktop.introShown', '1');
    localStorage.setItem('kraki-desktop.role', 'runsAgents');
    localStorage.setItem('kraki-desktop.owner', 'builtIn');
    sockets = [];
    accepted = new Set(['gho_current']);
    challengeAnswer = AUTH_OK;
    keys.signError = null;
    keys.deleted = 0;
    db.cleared = 0;
    onDigest = null;
    hashAtOnce();
    installRelay();
  });
  afterEach(() => {
    digestSpy?.mockRestore();
    vi.useRealTimers();
    globalThis.WebSocket = OriginalWebSocket;
    delete (window as unknown as { krakiDesktop?: unknown }).krakiDesktop;
    localStorage.clear();
  });

  it('a token sign-in records the token\'s fingerprint (never the token) with the stored device', async () => {
    installDesktop({ current: 'gho_current' });
    const { client, useStore } = await boot();
    client.connect();
    await settle();
    expect(authAttempts()).toEqual(['github_token:gho_current']);
    // The persistent keys are registered, so the next launch's challenge works.
    expect(sent()[0].device).toMatchObject({ publicKey: 'persistent-signing-key', encryptionKey: 'persistent-encryption-key' });
    expect(useStore.getState().status).toBe('connected');
    expect(storedDevice()).toEqual({ relay: RELAY, deviceId: 'dev-desktop', desktopTokenFingerprint: sha256('gho_current') });
    expect(localStorage.getItem('kraki_device')).not.toContain('gho_current');
    client.disconnect();
  });

  it('the fingerprint recorded is always the token that signed in, even if the token file changes mid-sign-in', async () => {
    const token = { current: 'gho_current' };
    installDesktop(token);
    accepted = new Set(['gho_current', 'gho_other']);
    // The built-in Kraki saves another sign-in while this one is hashing.
    onDigest = () => { token.current = 'gho_other'; };
    const { client } = await boot();
    client.connect();
    await settle();
    expect(authAttempts()).toEqual(['github_token:gho_current']);
    expect(storedDevice()).toMatchObject({ desktopTokenFingerprint: sha256('gho_current') });
    client.disconnect();
  });

  it('the next launch with the same token signs in with the stored device\'s challenge', async () => {
    storeDevice('gho_current');
    installDesktop({ current: 'gho_current' });
    const { client, useStore } = await boot();
    client.connect();
    await settle();
    expect(authAttempts()).toEqual(['challenge']);
    expect(sent().find((m) => m.type === 'auth')?.auth).toEqual({ method: 'challenge', deviceId: 'dev-desktop' });
    expect(sent().find((m) => m.type === 'auth_response')?.signature).toBe(`signed:${NONCE}`);
    expect(useStore.getState().status).toBe('connected');
    // The record stays for the launch after.
    expect(storedDevice()).toEqual({ relay: RELAY, deviceId: 'dev-desktop', desktopTokenFingerprint: sha256('gho_current') });
    client.disconnect();
  });

  it.each([
    ['the built-in Kraki signed in again (another token)', () => storeDevice('gho_previous')],
    ['no token is recorded (signed in before this release, or with pairing)', () => storeDevice()],
    ['the device was signed in on another relay', () => storeDevice('gho_current', 'wss://us.relay.test')],
  ])('signs in with the token when %s', async (_case, setUp) => {
    setUp();
    installDesktop({ current: 'gho_current' });
    const { client, useStore } = await boot();
    client.connect();
    await settle();
    expect(authAttempts()).toEqual(['github_token:gho_current']);
    expect(sent()[0].device?.deviceId).toBe('dev-desktop');
    expect(useStore.getState().status).toBe('connected');
    expect(storedDevice()).toEqual({ relay: RELAY, deviceId: 'dev-desktop', desktopTokenFingerprint: sha256('gho_current') });
    client.disconnect();
  });

  it('a browser with a stored device signs in with its challenge as before', async () => {
    storeDevice();
    const { client, useStore } = await boot();
    client.connect();
    await settle();
    expect(authAttempts()).toEqual(['challenge']);
    expect(useStore.getState().status).toBe('connected');
    expect(storedDevice()).toEqual({ relay: RELAY, deviceId: 'dev-desktop' });
    client.disconnect();
  });

  it.each([
    ['unknown_device'], ['invalid_signature'], ['device_not_found'], ['user_not_found'],
    ['auth_rejected'], ['service_unavailable'], ['account_deleted'],
  ])('a challenge refused with %s falls back to the token quietly, keeping everything', async (code) => {
    storeDevice('gho_current');
    challengeAnswer = { type: 'auth_error', code, message: 'refused' };
    const builtIn = installDesktop({ current: 'gho_current' });
    const { client, useStore } = await boot();
    const statuses: string[] = [];
    const errors: Array<string | null> = [];
    useStore.subscribe((s) => { statuses.push(s.status); errors.push(s.lastError); });
    client.connect();
    await settle();
    expect(authAttempts()).toEqual(['challenge', 'github_token:gho_current']);
    // Same device id and persistent keys on the token sign-in.
    expect(sent().filter((m) => m.type === 'auth')[1].device).toMatchObject({ deviceId: 'dev-desktop', publicKey: 'persistent-signing-key' });
    expect(useStore.getState().status).toBe('connected');
    expect(statuses).not.toContain('awaiting_login');
    expect(statuses).not.toContain('error');
    expect(errors.every((e) => e === null)).toBe(true);
    expect(keys.deleted).toBe(0);
    expect(db.cleared).toBe(0);
    expect(builtIn.disable).not.toHaveBeenCalled();
    expect(localStorage.getItem('kraki-desktop.signedOut')).toBeNull();
    expect(localStorage.getItem('kraki-desktop.owner')).toBe('builtIn');
    expect(storedDevice()).toEqual({ relay: RELAY, deviceId: 'dev-desktop', desktopTokenFingerprint: sha256('gho_current') });
    client.disconnect();
  });

  it('a challenge answered with a region redirect falls back to the token instead of following it', async () => {
    storeDevice('gho_current');
    challengeAnswer = { type: 'auth_error', code: 'wrong_region', redirect: 'wss://us.kraki.chat', deviceId: 'dev-desktop' };
    installDesktop({ current: 'gho_current' });
    const original = window.location;
    const reload = vi.fn();
    Object.defineProperty(window, 'location', { configurable: true, value: { ...original, reload } });
    try {
      const { client, useStore } = await boot();
      client.connect();
      await settle();
      expect(authAttempts()).toEqual(['challenge', 'github_token:gho_current']);
      expect(reload).not.toHaveBeenCalled();
      expect(useStore.getState().status).toBe('connected');
      expect(useStore.getState().lastError).toBeNull();
      expect(storedDevice()).toMatchObject({ relay: RELAY, deviceId: 'dev-desktop' });
      client.disconnect();
    } finally {
      Object.defineProperty(window, 'location', { configurable: true, value: original });
    }
  });

  it('a challenge the keys cannot sign falls back to the token quietly', async () => {
    storeDevice('gho_current');
    keys.signError = new Error('key unavailable');
    installDesktop({ current: 'gho_current' });
    const { client, useStore } = await boot();
    const statuses: string[] = [];
    useStore.subscribe((s) => { statuses.push(s.status); });
    client.connect();
    await settle();
    expect(authAttempts()).toEqual(['challenge', 'github_token:gho_current']);
    expect(statuses).not.toContain('error');
    expect(useStore.getState().status).toBe('connected');
    expect(useStore.getState().lastError).toBeNull();
    expect(storedDevice()).toMatchObject({ relay: RELAY, deviceId: 'dev-desktop' });
    client.disconnect();
  });

  it('after a failed challenge, reconnects in the same run use the token', async () => {
    storeDevice('gho_current');
    challengeAnswer = { type: 'auth_error', code: 'unknown_device', message: 'Unknown device' };
    installDesktop({ current: 'gho_current' });
    const { client } = await boot();
    client.connect();
    await settle();
    expect(authAttempts()).toEqual(['challenge', 'github_token:gho_current']);
    // The link drops; the reconnect does not try the challenge again.
    sockets[sockets.length - 1].close();
    await settle(5_000);
    expect(authAttempts()).toEqual(['challenge', 'github_token:gho_current', 'github_token:gho_current']);
    client.disconnect();
  });

  it('a refused token is handled as before and the next launch does not use the challenge', async () => {
    storeDevice('gho_current');
    accepted = new Set();
    installDesktop({ current: 'gho_current' });
    // The challenge fails, then the token is refused: "Sign in again".
    challengeAnswer = { type: 'auth_error', code: 'unknown_device', message: 'Unknown device' };
    const { client, useStore } = await boot();
    client.connect();
    await settle(60_000);
    expect(authAttempts()).toEqual(['challenge', 'github_token:gho_current']);
    expect(useStore.getState().status).toBe('awaiting_login');
    expect(storedDevice()).toEqual({ relay: RELAY, deviceId: 'dev-desktop' });

    // Next launch, same (refused) token: the token again, refused again.
    sockets = [];
    const next = await boot();
    next.client.connect();
    await settle();
    expect(authAttempts()).toEqual(['github_token:gho_current']);
    expect(next.useStore.getState().status).toBe('awaiting_login');
    next.client.disconnect();
  });

  it('after Sign Out, signing in again uses the token, not the challenge', async () => {
    storeDevice('gho_current');
    installDesktop({ current: 'gho_current' });
    // ProfileBar's Sign Out acts on the app's client.
    const { wsClient: client, useStore } = await boot();
    client.connect();
    await settle();
    expect(authAttempts()).toEqual(['challenge']);

    const { signOut } = await import('../components/layout/ProfileBar');
    signOut();
    expect(storedDevice()).toBeNull();
    expect(useStore.getState().status).toBe('awaiting_login');
    await settle(60_000);
    expect(authAttempts()).toEqual(['challenge']);

    expect(client.connectWithDesktopCredentials()).toBe(true);
    await settle();
    expect(authAttempts()).toEqual(['challenge', 'github_token:gho_current']);
    expect(sent().filter((m) => m.type === 'auth')[1].device?.deviceId).toBeUndefined();
    client.disconnect();
  });
});
