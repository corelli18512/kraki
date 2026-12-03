/**
 * P12 F1: a browser removed from its account on another device kept that
 * account's drafts, sessions, previews, devices and cached conversations, and
 * the next account signing in on it saw the previous one's draft. A device that
 * no longer belongs to its account, and a sign-in by another account, wipe the
 * local account data as signing out does; passing failures keep it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ cleared: 0 }));
vi.mock('./message-db', () => ({
  putMessage: async () => {}, putMessages: async () => {}, getMessages: async () => [],
  getAllMessages: async () => new Map(), getLastSeq: async () => 0, getMessagesInRange: async () => [],
  deleteSessionMessages: async () => {}, updateSessionMessages: async () => {},
  clearAllMessages: async () => { db.cleared++; },
}));
const keys = vi.hoisted(() => ({ deleted: 0 }));
vi.mock('./e2e', () => ({
  createAppKeyStore: () => ({
    isReady: () => true,
    init: async () => {},
    getSigningPublicKey: async () => 'signing-key',
    getPublicKey: async () => 'encryption-key',
    signChallenge: async (nonce: string) => `signed:${nonce}`,
  }),
  clearDeviceKeys: async () => { keys.deleted++; },
}));
const push = vi.hoisted(() => ({ unsubscribed: 0 }));
vi.mock('./push', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./push')>()),
  unsubscribeFromPush: async () => { push.unsubscribed++; return true; },
}));

import { KrakiWSClient } from './ws-client';
import { useStore } from '../hooks/useStore';
import type { WebSessionSummary } from '../types/store';

type MockSocket = WebSocket & { sentMessages: string[]; _receive: (data: Record<string, unknown>) => void };
const OriginalWebSocket = globalThis.WebSocket;
let socket: MockSocket;

const LIN = { id: 'user-lin', login: 'lin', provider: 'github' };
const COLLEAGUE = { id: 'user-colleague', login: 'colleague', provider: 'github' };
const DRAFT = '林晓草稿-REMOTE-REMOVE-TEST';
const LIN_MAC = { id: 'tentacle-lin', name: 'Lin Mac', role: 'tentacle', online: false };

/** Lin's data on the shared browser, as a previous visit left it. */
function seedLinsData(accountUserId: string | null = LIN.id) {
  localStorage.setItem('kraki_device', JSON.stringify({ relay: 'ws://localhost:9999', deviceId: 'dev-lin-safari' }));
  const session = { id: 'sess-lin', deviceId: 'tentacle-lin', deviceName: 'Lin Mac', agent: 'pi', state: 'idle', messageCount: 3, createdAt: '2026-12-03T00:00:00Z' } as unknown as WebSessionSummary;
  useStore.setState({
    accountUserId,
    drafts: new Map([['__new__', DRAFT]]),
    sessions: new Map([['sess-lin', session]]),
    sessionPreviews: new Map([['sess-lin', { text: 'secret reply', timestamp: '2026-12-03T00:00:00Z' }]]) as never,
    devices: new Map([['tentacle-lin', LIN_MAC]]) as never,
    unreadCount: new Map([['sess-lin', 2]]),
    githubClientId: 'gh-client',
  });
  localStorage.setItem('kraki-theme', 'dark');
  localStorage.setItem('kraki:voice.correctionContext', '0');
}

async function connect(): Promise<KrakiWSClient> {
  const client = new KrakiWSClient('ws://localhost:9999');
  client.connect();
  await vi.waitFor(() => expect(socket?.sentMessages.length).toBeGreaterThan(0));
  return client;
}

/** Wait for the persisted store write and the cached-conversation wipe. */
async function flush() {
  await new Promise((resolve) => setTimeout(resolve, 20));
}

function expectLinsDataGone() {
  const state = useStore.getState();
  expect(state.drafts.size).toBe(0);
  expect(state.sessions.size).toBe(0);
  expect(state.sessionPreviews.size).toBe(0);
  expect(state.unreadCount.size).toBe(0);
  expect(state.devices.has('tentacle-lin')).toBe(false);
  expect(localStorage.getItem('kraki-store') ?? '').not.toContain(DRAFT);
  expect(localStorage.getItem('kraki-store') ?? '').not.toContain('secret reply');
  expect(db.cleared).toBe(1);
  // Device-level preferences stay, as on sign-out.
  expect(localStorage.getItem('kraki-theme')).toBe('dark');
  expect(localStorage.getItem('kraki:voice.correctionContext')).toBe('0');
  expect(state.githubClientId).toBe('gh-client');
}

function expectLinsDataKept() {
  const state = useStore.getState();
  expect(state.drafts.get('__new__')).toBe(DRAFT);
  expect(state.sessions.has('sess-lin')).toBe(true);
  expect(state.sessionPreviews.has('sess-lin')).toBe(true);
  expect(state.unreadCount.get('sess-lin')).toBe(2);
  expect(db.cleared).toBe(0);
  expect(keys.deleted).toBe(0);
}

beforeEach(() => {
  localStorage.clear();
  useStore.getState().reset();
  useStore.setState({ accountUserId: null });
  db.cleared = 0;
  keys.deleted = 0;
  push.unsubscribed = 0;
  globalThis.WebSocket = class extends OriginalWebSocket {
    constructor(url: string) {
      super(url);
      socket = this as unknown as MockSocket;
    }
  } as unknown as typeof OriginalWebSocket;
});

afterEach(() => {
  globalThis.WebSocket = OriginalWebSocket;
  localStorage.clear();
});

describe('a device removed from its account on another device', () => {
  it.each(['unknown_device', 'device_not_found', 'user_not_found'])('%s wipes the account data, as signing out does', async (code) => {
    seedLinsData();
    const client = await connect();
    socket._receive({ type: 'auth_error', code, message: 'Unknown device' });
    await flush();
    expectLinsDataGone();
    // The removed device's keys and push subscription go too.
    expect(keys.deleted).toBe(1);
    expect(push.unsubscribed).toBe(1);
    expect(localStorage.getItem('kraki_device')).toBeNull();
    expect(useStore.getState().accountUserId).toBeNull();
    expect(useStore.getState().lastError).toMatch(/^Authentication failed/);
    client.disconnect();
  });

  it('the account deleted wipes the cached conversations too', async () => {
    seedLinsData();
    const client = await connect();
    socket._receive({ type: 'auth_error', code: 'account_deleted', message: 'deleted' });
    await flush();
    expectLinsDataGone();
    expect(useStore.getState().status).toBe('awaiting_login');
    client.disconnect();
  });

  it.each([
    ['service_unavailable', {}],
    ['auth_unavailable', {}],
    ['auth_rejected', {}],
    ['rate_limited', {}],
    ['invalid_signature', {}],
    ['wrong_region (untrusted redirect)', { code: 'wrong_region', redirect: 'wss://evil.example', deviceId: 'dev-lin-safari' }],
  ])('%s keeps the account data', async (code, extra) => {
    seedLinsData();
    const client = await connect();
    socket._receive({ type: 'auth_error', code, message: 'x', ...extra });
    await flush();
    expectLinsDataKept();
    client.disconnect();
  });

  it('the next account signing in after the removal sees nothing of the previous one', async () => {
    seedLinsData();
    const client = await connect();
    socket._receive({ type: 'auth_error', code: 'unknown_device', message: 'Unknown device' });
    await flush();
    socket._receive({ type: 'auth_ok', deviceId: 'dev-colleague', devices: [], user: COLLEAGUE });
    await flush();
    expect(useStore.getState().drafts.size).toBe(0);
    expect(useStore.getState().sessions.size).toBe(0);
    expect(useStore.getState().accountUserId).toBe(COLLEAGUE.id);
    client.disconnect();
  });
});

describe('another account signing in on this browser', () => {
  it('wipes the previous account\'s data, keeping this device\'s new keys', async () => {
    seedLinsData();
    const client = await connect();
    socket._receive({ type: 'auth_ok', deviceId: 'dev-colleague', devices: [], user: COLLEAGUE });
    await flush();
    expectLinsDataGone();
    // The keys just registered for the new sign-in stay.
    expect(keys.deleted).toBe(0);
    expect(useStore.getState().status).toBe('connected');
    expect(useStore.getState().user?.id).toBe(COLLEAGUE.id);
    expect(useStore.getState().accountUserId).toBe(COLLEAGUE.id);
    expect(JSON.parse(localStorage.getItem('kraki-store')!).state.accountUserId).toBe(COLLEAGUE.id);
    client.disconnect();
  });

  it('the same account signing in again keeps everything', async () => {
    seedLinsData();
    const client = await connect();
    socket._receive({ type: 'auth_ok', deviceId: 'dev-lin-safari', user: LIN, devices: [LIN_MAC] });
    await flush();
    expectLinsDataKept();
    client.disconnect();
  });

  it('the same account on a new device id (signed in again) keeps everything', async () => {
    seedLinsData();
    const client = await connect();
    socket._receive({ type: 'auth_ok', deviceId: 'dev-lin-safari-2', user: LIN, devices: [LIN_MAC] });
    await flush();
    expectLinsDataKept();
    client.disconnect();
  });

  it('data saved by an older build is adopted by the device that saved it', async () => {
    seedLinsData(null);
    const client = await connect();
    socket._receive({ type: 'auth_ok', deviceId: 'dev-lin-safari', user: LIN, devices: [LIN_MAC] });
    await flush();
    expectLinsDataKept();
    expect(useStore.getState().accountUserId).toBe(LIN.id);
    client.disconnect();
  });

  it('data saved by an older build is wiped when another device signs in', async () => {
    seedLinsData(null);
    localStorage.removeItem('kraki_device');
    const client = await connect();
    socket._receive({ type: 'auth_ok', deviceId: 'dev-colleague', devices: [], user: COLLEAGUE });
    await flush();
    expectLinsDataGone();
    client.disconnect();
  });

  it('a first sign-in on a clean browser has nothing to clear', async () => {
    const client = await connect();
    socket._receive({ type: 'auth_ok', deviceId: 'dev-new', devices: [], user: COLLEAGUE });
    await flush();
    expect(db.cleared).toBe(0);
    expect(useStore.getState().accountUserId).toBe(COLLEAGUE.id);
    client.disconnect();
  });
});
