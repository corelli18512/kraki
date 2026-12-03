import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import type { SessionLiveSnapshot } from '@kraki/protocol';
import { useAccountDeletion } from './account-deletion';
import { decodeFrame, Endpoint, StreamSet, type Effect } from '@kraki/pulse';
import type { CardActionState } from '@kraki/protocol';
import { KrakiWSClient, PUSH_REGISTRATION_TIMEOUT_MS, wsClient } from '../lib/ws-client';
import { useStore } from '../hooks/useStore';
import { messageProvider } from './message-provider';
import { allowAutoRead, isAutoReadSuppressed } from './read-visibility';
import { diag } from './diag';
import { serverErrorText } from './server-errors';

/** Recover the inner producer message from a captured wire send. Reliable
 *  consumer messages now ride pulse: the arm emits a `unicast` envelope whose
 *  `pulse` field is a pulse frame carrying `{blob,keys}`; the encryption mock puts
 *  the plaintext message JSON in `blob`. Non-pulse sends (auth) pass through.
 *  Returns null for non-data pulse frames (hello/ack/heartbeat control). */
function decodePulseSend(raw: string): Record<string, unknown> | null {
  const env = JSON.parse(raw) as Record<string, unknown>;
  if (typeof env.pulse !== 'string') return env;
  const frame = decodeFrame(Uint8Array.from(atob(env.pulse), (c) => c.charCodeAt(0)));
  if (!frame || frame.t !== 'data') return null;
  const { blob } = JSON.parse(new TextDecoder().decode(frame.payload)) as { blob: string };
  return JSON.parse(blob) as Record<string, unknown>;
}

/** Wait for the arm to put a pulse-carried DATA message on the wire (the send
 *  path is async: encryptForTarget → pulse.send, and pulse emits control frames
 *  like hello first), then decode the first application message. */
async function waitForDecodedSend(
  ws: { sentMessages: string[] },
): Promise<Record<string, unknown>> {
  let decoded: Record<string, unknown> | null = null;
  await vi.waitFor(() => {
    for (const raw of ws.sentMessages) {
      // Only application sends ride pulse; skip raw auth passthrough envelopes.
      if (typeof (JSON.parse(raw) as { pulse?: unknown }).pulse !== 'string') continue;
      const msg = decodePulseSend(raw);
      if (msg && typeof msg.type === 'string') { decoded = msg; return; }
    }
    throw new Error('no decoded pulse data send yet');
  });
  return decoded as unknown as Record<string, unknown>;
}

// Mock encryption so data messages pass through without real crypto
vi.mock('./message-db', () => ({
  putMessage: async () => {},
  putMessages: async () => {},
  getMessages: async () => [],
  getAllMessages: async () => new Map(),
  getLastSeq: async () => 0,
  deleteSessionMessages: async () => {},
  updateSessionMessages: async () => {},
  clearAllMessages: async () => {},
}));

vi.mock('./encryption', () => ({
  EncryptionHandler: class {
    keyStore: unknown;
    constructor(keyStore: unknown) { this.keyStore = keyStore; }
    async handleEncrypted(msg: Record<string, unknown>, callbacks: Record<string, unknown>) {
      const inner = JSON.parse(msg.blob);
      callbacks.handleDataMessage(inner);
      (callbacks as { getHandlers: () => Array<(msg: unknown) => void> }).getHandlers().forEach((h: (msg: unknown) => void) => h(inner));
    }
    async encryptForTarget(msg: Record<string, unknown>) {
      // Resolve the target the same way the real impl does (payload.targetDeviceId
      // or the session's deviceId), and carry the plaintext through as the "blob"
      // so tests can assert the round-trip without real crypto.
      const payload = msg.payload as Record<string, unknown> | undefined;
      const to = (payload?.targetDeviceId as string) ?? 'test-tentacle';
      return { blob: JSON.stringify(msg), keys: {}, to };
    }
    async encryptForDevice(msg: Record<string, unknown>, targetDeviceId: string) {
      return { blob: JSON.stringify(msg), keys: {}, to: targetDeviceId };
    }
    async decryptBlob(blob: string) {
      return JSON.parse(blob);
    }
    async drainEncryptedQueue() {}
  },
}));

vi.mock('./e2e', () => ({
  createAppKeyStore: () => ({
    isReady: () => true,
    init: async () => {},
    getSigningPublicKey: async () => 'mock-signing-key',
    getPublicKey: async () => 'mock-encryption-key',
  }),
  clearDeviceKeys: async () => {},
}));

// Access the mock WebSocket instances
let lastWsInstance: WebSocket & { sentMessages: string[]; _receive: (data: Record<string, unknown>) => void };
const OriginalWebSocket = globalThis.WebSocket;

beforeEach(() => {
  useStore.getState().reset();
  messageProvider.clear();
  // Wrap WebSocket to capture instances
  globalThis.WebSocket = class extends OriginalWebSocket {
    constructor(url: string) {
      super(url);
      lastWsInstance = this;
    }
  } as unknown as typeof OriginalWebSocket;
});

afterEach(() => {
  allowAutoRead('sess-1');
  globalThis.WebSocket = OriginalWebSocket;
  messageProvider.setSend((msg) => wsClient.sendEncrypted(msg));
  vi.restoreAllMocks();
});

/** Simulate receiving a decrypted inner message through the encryption layer. */
function receiveInner(data: Record<string, unknown>) {
  lastWsInstance._receive({
    type: 'broadcast',
    blob: JSON.stringify(data),
    keys: { 'dev-web-123': 'mock-key' },
  });
}

describe('KrakiWSClient', () => {
  describe('connect', () => {
    it('sets status to connecting when credentials exist', () => {
      localStorage.setItem('kraki_device', JSON.stringify({ relay: 'ws://localhost:9999', deviceId: 'dev_test' }));
      const client = new KrakiWSClient('ws://localhost:9999');
      client.connect();
      expect(useStore.getState().status).toBe('connecting');
    });

    it('sends auth message on open', async () => {
      // Set up a stored device so the client sends auth (not auth_info)
      localStorage.setItem('kraki_device', JSON.stringify({ relay: 'ws://localhost:9999', deviceId: 'dev_test' }));
      const client = new KrakiWSClient('ws://localhost:9999');
      client.connect();

      // Wait for onopen to fire (setTimeout 0 in mock)
      await vi.waitFor(() => {
        expect(lastWsInstance.sentMessages.length).toBeGreaterThan(0);
      });

      const authMsg = JSON.parse(lastWsInstance.sentMessages[0]);
      expect(authMsg.type).toBe('auth');
      expect(authMsg.device.role).toBe('app');
      expect(authMsg.device.kind).toBe('web');
      localStorage.removeItem('kraki_device');
    });

    it('sends auth_info when no credentials available', async () => {
      localStorage.removeItem('kraki_device');
      const client = new KrakiWSClient('ws://localhost:9999');
      client.connect();

      await vi.waitFor(() => {
        expect(lastWsInstance.sentMessages.length).toBeGreaterThan(0);
      });

      const msg = JSON.parse(lastWsInstance.sentMessages[0]);
      expect(msg.type).toBe('auth_info');
    });

    it('names the device after the browser and system', async () => {
      const origUA = navigator.userAgent;
      Object.defineProperty(navigator, 'userAgent', {
        value: 'Mozilla/5.0 (iPhone; CPU iPhone OS) Mobile Safari',
        configurable: true,
      });

      // Set up a stored device so the client sends auth
      localStorage.setItem('kraki_device', JSON.stringify({ relay: 'ws://localhost:9999', deviceId: 'dev_test' }));
      const client = new KrakiWSClient('ws://localhost:9999');
      client.connect();

      await vi.waitFor(() => {
        expect(lastWsInstance.sentMessages.length).toBeGreaterThan(0);
      });

      const authMsg = JSON.parse(lastWsInstance.sentMessages[0]);
      expect(authMsg.device.name).toBe('Safari on iPhone');

      Object.defineProperty(navigator, 'userAgent', {
        value: origUA,
        configurable: true,
      });
      localStorage.removeItem('kraki_device');
    });
  });

  describe('auth_ok handling', () => {
    it('stores auth info on auth_ok', async () => {
      const client = new KrakiWSClient('ws://localhost:9999');
      client.connect();

      await vi.waitFor(() => {
        expect(lastWsInstance.sentMessages.length).toBeGreaterThan(0);
      });

      // Simulate auth_ok from server
      lastWsInstance._receive({
        type: 'auth_ok',
        deviceId: 'dev-web-123',
        devices: [
          { id: 'dev-1', name: 'MacBook', role: 'tentacle', online: true },
        ],
      });

      const state = useStore.getState();
      expect(state.status).toBe('connected');
      expect(state.deviceId).toBe('dev-web-123');
      expect(state.devices.size).toBe(1);
    });

    it('this PC\'s Tentacle that greeted on a local link still up stays green after a new Head sign-in (2026-12-02)', async () => {
      localStorage.setItem('kraki_device', JSON.stringify({ relay: 'ws://localhost:9999', deviceId: 'dev_test' }));
      const client = new KrakiWSClient('ws://localhost:9999');
      client.connect();
      await vi.waitFor(() => expect(lastWsInstance.sentMessages.length).toBeGreaterThan(0));
      const devices = [
        { id: 'this-pc', name: 'This PC', role: 'tentacle', online: true },
        { id: 'box', name: 'Build Box', role: 'tentacle', online: true },
      ];
      lastWsInstance._receive({ type: 'auth_ok', deviceId: 'dev-web-123', devices });
      expect([...useStore.getState().pendingGreetingIds].sort()).toEqual(['box', 'this-pc']);
      // This PC's Tentacle links up and greets on the link; Build Box greets through the Head.
      const internals = client as unknown as { localLink: { linkedTentacleId: string | null; isLinked: (id?: string | null) => boolean } | null };
      internals.localLink = { linkedTentacleId: 'this-pc', isLinked: (id) => id === 'this-pc', stop: () => {}, start: () => {}, poke: () => {} } as never;
      for (const deviceId of ['this-pc', 'box']) {
        receiveInner({ type: 'device_greeting', deviceId, seq: 1, timestamp: '', payload: { agents: [], features: ['idempotent_input'] } });
      }
      expect(useStore.getState().pendingGreetingIds.size).toBe(0);
      // The Head connection is replaced; the link stays up, so This PC's
      // Tentacle sends no new greeting (a linked app's device_joined changes nothing for it).
      lastWsInstance._receive({ type: 'auth_ok', deviceId: 'dev-web-123', devices });
      expect([...useStore.getState().pendingGreetingIds]).toEqual(['box']);
      // Link down: the next sign-in waits for a greeting again.
      internals.localLink = { linkedTentacleId: null, isLinked: () => false, stop: () => {}, start: () => {}, poke: () => {} } as never;
      lastWsInstance._receive({ type: 'auth_ok', deviceId: 'dev-web-123', devices });
      expect([...useStore.getState().pendingGreetingIds].sort()).toEqual(['box', 'this-pc']);
      client.disconnect();
    });

    it('a Tentacle on the local link that never greeted in this run stays amber after sign-in', async () => {
      localStorage.setItem('kraki_device', JSON.stringify({ relay: 'ws://localhost:9999', deviceId: 'dev_test' }));
      const client = new KrakiWSClient('ws://localhost:9999');
      client.connect();
      await vi.waitFor(() => expect(lastWsInstance.sentMessages.length).toBeGreaterThan(0));
      (client as unknown as { localLink: unknown }).localLink = { linkedTentacleId: 'this-pc', isLinked: (id?: string | null) => id === 'this-pc', stop: () => {}, start: () => {}, poke: () => {} };
      lastWsInstance._receive({ type: 'auth_ok', deviceId: 'dev-web-123', devices: [{ id: 'this-pc', name: 'This PC', role: 'tentacle', online: true }] });
      expect([...useStore.getState().pendingGreetingIds]).toEqual(['this-pc']);
      client.disconnect();
    });

    it('K-032: a browser tab tells the Head whether the user is looking at it', async () => {
      const visibility = () => lastWsInstance.sentMessages.map((m) => JSON.parse(m)).filter((m) => m.type === 'app_visibility');
      let hidden = false;
      let focused = true;
      const stateSpy = vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => hidden ? 'hidden' : 'visible');
      const focusSpy = vi.spyOn(document, 'hasFocus').mockImplementation(() => focused);
      try {
        for (const [features, expected] of [[['app_visibility'], 1], [[], 0], [undefined, 0]] as const) {
          const client = new KrakiWSClient('ws://localhost:9999');
          client.connect();
          await vi.waitFor(() => expect(lastWsInstance.sentMessages.length).toBeGreaterThan(0));
          lastWsInstance.sentMessages = [];
          lastWsInstance._receive({ type: 'auth_ok', deviceId: 'dev-web-123', devices: [], ...(features ? { features } : {}) });
          expect(visibility(), String(features)).toEqual(expected ? [{ type: 'app_visibility', visible: true }] : []);
          client.disconnect();
        }

        // A tab that signs in while hidden is pushed to at once.
        hidden = true;
        const client = new KrakiWSClient('ws://localhost:9999');
        client.connect();
        await vi.waitFor(() => expect(lastWsInstance.sentMessages.length).toBeGreaterThan(0));
        lastWsInstance.sentMessages = [];
        lastWsInstance._receive({ type: 'auth_ok', deviceId: 'dev-web-123', devices: [], features: ['app_visibility'] });
        expect(visibility()).toEqual([{ type: 'app_visibility', visible: false }]);

        // Coming on screen, losing focus, and hiding again are reported once each.
        lastWsInstance.sentMessages = [];
        hidden = false;
        document.dispatchEvent(new Event('visibilitychange'));
        window.dispatchEvent(new Event('focus'));
        focused = false;
        window.dispatchEvent(new Event('blur'));
        hidden = true;
        document.dispatchEvent(new Event('visibilitychange'));
        expect(visibility()).toEqual([
          { type: 'app_visibility', visible: true },
          { type: 'app_visibility', visible: false },
        ]);
        client.disconnect();
      } finally {
        stateSpy.mockRestore();
        focusSpy.mockRestore();
      }
    });

    it('does not send replay requests on auth_ok (session sync is triggered by session_list)', async () => {
      const client = new KrakiWSClient('ws://localhost:9999');
      client.connect();

      await vi.waitFor(() => {
        expect(lastWsInstance.sentMessages.length).toBeGreaterThan(0);
      });

      lastWsInstance.sentMessages = [];
      lastWsInstance._receive({
        type: 'auth_ok',
        deviceId: 'dev-web-123',
        devices: [
          { id: 'dev-online', name: 'Online Mac', role: 'tentacle', online: true },
          { id: 'dev-offline', name: 'Offline Mac', role: 'tentacle', online: false },
          { id: 'dev-app', name: 'Phone', role: 'app', online: true },
        ],
      });

      // No request_replay or request_session_replay should be sent on auth_ok
      const sent = lastWsInstance.sentMessages.map((raw: string) => JSON.parse(raw));
      const replayMsgs = sent.filter((m: Record<string, unknown>) =>
        m.type === 'request_replay' || m.type === 'request_session_replay',
      );
      expect(replayMsgs).toEqual([]);
    });
  });

  describe('message routing', () => {
    async function connectAndAuth(client: KrakiWSClient, snapshot?: SessionLiveSnapshot) {
      client.connect();
      await vi.waitFor(() => {
        expect(lastWsInstance.sentMessages.length).toBeGreaterThan(0);
      });
      lastWsInstance._receive({
        type: 'auth_ok',
        deviceId: 'dev-web-123',
        devices: [{ id: 'dev-1', name: 'MacBook', role: 'tentacle', online: true, encryptionKey: 'mock-key' }],
      });
      receiveInner({
        type: 'session_list', deviceId: 'dev-1', seq: 1, timestamp: '',
        payload: { sessions: [{ id: 'sess-1', agent: 'copilot', state: 'active', mode: 'execute', lastSeq: 0, readSeq: 0, messageCount: 0, createdAt: '' }] },
      });
      client.setDesiredSession('sess-1');
      await vi.waitFor(() => {
        const sent = lastWsInstance.sentMessages.map(decodePulseSend).filter(Boolean);
        expect(sent.some((m) => m?.type === 'set_session_subscription')).toBe(true);
      });
      receiveInner({
        type: 'session_subscription_set', deviceId: 'dev-1', seq: 2, timestamp: '',
        payload: {
          accepted: true, sessionId: 'sess-1',
          snapshot: snapshot ?? {
            digest: { id: 'sess-1', agent: 'copilot', state: 'active', mode: 'execute', lastSeq: 0, readSeq: 0, messageCount: 0, createdAt: '' },
            spineHeadSeq: 0,
            card: { draft: '', action: null },
          },
        },
      });
    }

    it('keeps authoritative subscription snapshot cursors and uses its head for implicit markRead', async () => {
      const client = new KrakiWSClient('ws://localhost:9999');
      const reconcile = vi.spyOn(messageProvider, 'reconcileTail').mockImplementation(() => {});
      useStore.getState().appendMessage('sess-1', {
        type: 'user_message', sessionId: 'sess-1', deviceId: 'dev-1', seq: 10, timestamp: '',
        payload: { content: 'Cached history' },
      });
      await connectAndAuth(client, {
        digest: { id: 'sess-1', agent: 'copilot', state: 'active', mode: 'execute', lastSeq: 100, readSeq: 75, messageCount: 100, createdAt: '' },
        spineHeadSeq: 100,
        card: { draft: 'Current draft', action: null },
      });

      expect(useStore.getState().sessions.get('sess-1')).toMatchObject({ lastSeq: 100, readSeq: 75 });
      expect(useStore.getState().unreadCount.get('sess-1')).toBe(1);
      expect(useStore.getState().cardHoldUntil.get('sess-1')).toBe(100);
      expect(useStore.getState().cards.get('sess-1')?.text).toBe('Current draft');
      expect(reconcile).toHaveBeenCalledWith('sess-1', 100);

      const send = vi.spyOn(client, 'sendEncrypted').mockImplementation(() => {});
      client.markRead('sess-1');
      expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'mark_read', payload: { seq: 100 } }));
      expect(useStore.getState().sessions.get('sess-1')).toMatchObject({ lastSeq: 100, readSeq: 100 });
      expect(useStore.getState().unreadCount.has('sess-1')).toBe(false);
      client.disconnect();
    });

    it('keeps a subscription snapshot manual-unread rollback authoritative', async () => {
      const client = new KrakiWSClient('ws://localhost:9999');
      vi.spyOn(messageProvider, 'reconcileTail').mockImplementation(() => {});
      await connectAndAuth(client, {
        digest: { id: 'sess-1', agent: 'copilot', state: 'idle', mode: 'execute', lastSeq: 100, readSeq: 99, messageCount: 100, createdAt: '' },
        spineHeadSeq: 100,
        card: { draft: '', action: null },
      });
      useStore.getState().upsertSession({ ...useStore.getState().sessions.get('sess-1')!, readSeq: 100 });
      client.setDesiredSession(null);
      receiveInner({ type: 'session_subscription_set', deviceId: 'dev-1', seq: 3, timestamp: '',
        payload: { accepted: true, sessionId: null, snapshot: null } });
      client.setDesiredSession('sess-1');
      receiveInner({ type: 'session_subscription_set', deviceId: 'dev-1', seq: 4, timestamp: '',
        payload: { accepted: true, sessionId: 'sess-1', snapshot: {
          digest: { id: 'sess-1', agent: 'copilot', state: 'idle', mode: 'execute', lastSeq: 100, readSeq: 99, messageCount: 100, createdAt: '' },
          spineHeadSeq: 100, card: { draft: '', action: null },
        } } });

      expect(useStore.getState().sessions.get('sess-1')).toMatchObject({ lastSeq: 100, readSeq: 99 });
      expect(useStore.getState().unreadCount.get('sess-1')).toBe(1);
      expect(isAutoReadSuppressed('sess-1')).toBe(true);
      client.disconnect();
    });

    it('routes agent_message to store', async () => {
      const client = new KrakiWSClient('ws://localhost:9999');
      await connectAndAuth(client);

      receiveInner({
        type: 'agent_message',
        deviceId: 'dev-1',
        seq: 1,
        timestamp: new Date().toISOString(),
        sessionId: 'sess-1',
        payload: { content: 'Hello!' },
      });

      const msgs = useStore.getState().messages.get('sess-1');
      expect(msgs).toHaveLength(1);
      expect((msgs![0] as Record<string, unknown> & { payload: { content: string } }).payload.content).toBe('Hello!');
    });

    it('routes agent_message_delta append and reset to cards', async () => {
      const client = new KrakiWSClient('ws://localhost:9999');
      await connectAndAuth(client);

      receiveInner({
        type: 'agent_message_delta',
        deviceId: 'dev-1',
        seq: 1,
        timestamp: new Date().toISOString(),
        sessionId: 'sess-1',
        payload: { content: 'Hel' },
      });
      receiveInner({
        type: 'agent_message_delta',
        deviceId: 'dev-1',
        seq: 2,
        timestamp: new Date().toISOString(),
        sessionId: 'sess-1',
        payload: { content: 'lo!' },
      });
      expect(useStore.getState().cards.get('sess-1')?.text).toBe('Hello!');

      receiveInner({
        type: 'agent_message_delta',
        deviceId: 'dev-1',
        seq: 3,
        timestamp: new Date().toISOString(),
        sessionId: 'sess-1',
        payload: { content: 'Reset', reset: true },
      });

      expect(useStore.getState().cards.get('sess-1')?.text).toBe('Reset');
    });

    // p13 F1: a delivery that threw (React #185 during a catch-up burst) left
    // the reply stalled until an unrelated reconnect resynced it.
    it('re-asks the session snapshot at once when an ordered delivery throws', async () => {
      const client = new KrakiWSClient('ws://localhost:9999');
      vi.spyOn(messageProvider, 'reconcileTail').mockImplementation(() => {});
      await connectAndAuth(client);
      const subscriptions = () => lastWsInstance.sentMessages.map(decodePulseSend)
        .filter((m) => m?.type === 'set_session_subscription');
      const before = subscriptions().length;
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.spyOn(useStore.getState(), 'applyCardMessage').mockImplementationOnce(() => {
        throw new Error('Maximum update depth exceeded');
      });

      receiveInner({
        type: 'agent_message_delta', deviceId: 'dev-1', seq: 3, timestamp: '', sessionId: 'sess-1',
        payload: { content: 'Lost line' },
      });

      expect(consoleError).toHaveBeenCalledWith('Ordered crypto delivery failed', expect.any(Error));
      await vi.waitFor(() => expect(subscriptions().length).toBe(before + 1));
      expect(subscriptions().at(-1)?.payload).toMatchObject({ sessionId: 'sess-1' });
      receiveInner({
        type: 'session_subscription_set', deviceId: 'dev-1', seq: 4, timestamp: '',
        payload: {
          accepted: true, sessionId: 'sess-1',
          snapshot: {
            digest: { id: 'sess-1', agent: 'copilot', state: 'active', mode: 'execute', lastSeq: 0, readSeq: 0, messageCount: 0, createdAt: '' },
            spineHeadSeq: 0,
            card: { draft: 'Lost line', action: null },
          },
        },
      });
      expect(useStore.getState().cards.get('sess-1')?.text).toBe('Lost line');
      receiveInner({
        type: 'agent_message_delta', deviceId: 'dev-1', seq: 5, timestamp: '', sessionId: 'sess-1',
        payload: { content: ' and more' },
      });
      expect(useStore.getState().cards.get('sess-1')?.text).toBe('Lost line and more');
    });

    it('accepts authoritative read cursor rollbacks and later advances', async () => {
      const client = new KrakiWSClient('ws://localhost:9999');
      await connectAndAuth(client);
      useStore.getState().upsertSession({
        id: 'sess-1', deviceId: 'dev-1', deviceName: 'MacBook',
        agent: 'pi', state: 'idle', messageCount: 10, lastSeq: 10, readSeq: 10,
      });

      receiveInner({
        type: 'session_read', deviceId: 'dev-1', seq: 20, timestamp: '',
        sessionId: 'sess-1', payload: { seq: 9 },
      });
      expect(useStore.getState().sessions.get('sess-1')?.readSeq).toBe(9);
      expect(useStore.getState().unreadCount.get('sess-1')).toBe(1);
      expect(isAutoReadSuppressed('sess-1')).toBe(true);

      receiveInner({
        type: 'session_read', deviceId: 'dev-1', seq: 21, timestamp: '',
        sessionId: 'sess-1', payload: { seq: 10 },
      });
      expect(useStore.getState().sessions.get('sess-1')?.readSeq).toBe(10);
      expect(useStore.getState().unreadCount.has('sess-1')).toBe(false);
      expect(isAutoReadSuppressed('sess-1')).toBe(false);
    });

    it('uses the Tentacle processing order for read followed by unread', async () => {
      const client = new KrakiWSClient('ws://localhost:9999');
      await connectAndAuth(client);
      useStore.getState().upsertSession({
        id: 'sess-1', deviceId: 'dev-1', deviceName: 'MacBook',
        agent: 'pi', state: 'idle', messageCount: 10, lastSeq: 10, readSeq: 9,
      });

      receiveInner({
        type: 'session_read', deviceId: 'dev-1', seq: 30, timestamp: '',
        sessionId: 'sess-1', payload: { seq: 10 },
      });
      receiveInner({
        type: 'session_read', deviceId: 'dev-1', seq: 31, timestamp: '',
        sessionId: 'sess-1', payload: { seq: 9 },
      });

      expect(useStore.getState().sessions.get('sess-1')?.readSeq).toBe(9);
      expect(useStore.getState().unreadCount.get('sess-1')).toBe(1);
    });

    it('restores an offline manual-unread result from session_list', async () => {
      const client = new KrakiWSClient('ws://localhost:9999');
      await connectAndAuth(client);
      useStore.getState().upsertSession({
        id: 'sess-1', deviceId: 'dev-1', deviceName: 'MacBook',
        agent: 'pi', state: 'idle', messageCount: 10, lastSeq: 10, readSeq: 10,
      });

      receiveInner({
        type: 'session_list', deviceId: 'dev-1', seq: 40, timestamp: '',
        payload: { sessions: [{
          id: 'sess-1', agent: 'pi', state: 'idle', mode: 'auto',
          lastSeq: 10, readSeq: 9, messageCount: 10, createdAt: '',
        }] },
      });

      expect(useStore.getState().sessions.get('sess-1')?.readSeq).toBe(9);
      expect(useStore.getState().unreadCount.get('sess-1')).toBe(1);
      expect(isAutoReadSuppressed('sess-1')).toBe(true);
    });

    it('transitions the session to idle on an idle message', async () => {
      const client = new KrakiWSClient('ws://localhost:9999');
      await connectAndAuth(client);
      useStore.getState().upsertSession({
        id: 'sess-1', deviceId: 'dev-1', deviceName: 'MacBook',
        agent: 'pi', state: 'active', messageCount: 0,
      });

      receiveInner({
        type: 'idle', deviceId: 'dev-1', seq: 9,
        timestamp: new Date().toISOString(), sessionId: 'sess-1', payload: {},
      });

      const s = useStore.getState().sessions.get('sess-1');
      expect(s?.state).toBe('idle');
    });

    it('handles session_messages_range_batch without incrementing unread', async () => {
      const client = new KrakiWSClient('ws://localhost:9999');
      client.connect();
      await vi.waitFor(() => {
        expect(lastWsInstance.sentMessages.length).toBeGreaterThan(0);
      });

      lastWsInstance._receive({
        type: 'auth_ok',
        deviceId: 'dev-web-123',
        devices: [
          { id: 'dev-1', name: 'MacBook', role: 'tentacle', online: true },
        ],
      });

      useStore.getState().upsertSession({
        id: 'sess-1',
        deviceId: 'dev-1',
        deviceName: 'MacBook',
        agent: 'copilot',
        state: 'active',
        messageCount: 0,
      });

      // Receive a range batch — should not increment unread
      receiveInner({
        type: 'session_messages_range_batch',
        deviceId: 'dev-1',
        seq: 1,
        timestamp: new Date().toISOString(),
        payload: {
          sessionId: 'sess-1',
          messages: [
            { type: 'agent_message', deviceId: 'dev-1', seq: 1, timestamp: new Date().toISOString(), sessionId: 'sess-1', payload: { content: 'Batch message 1' } },
            { type: 'agent_message', deviceId: 'dev-1', seq: 2, timestamp: new Date().toISOString(), sessionId: 'sess-1', payload: { content: 'Batch message 2' } },
          ],
          firstSeq: 1,
          lastSeq: 2,
          truncated: false,
        },
      });

      expect(useStore.getState().unreadCount.get('sess-1')).toBeUndefined();
      expect(useStore.getState().messages.get('sess-1')?.length).toBe(2);

      // A live turn close updates Chat immediately but unread remains owned by
      // the authoritative session_list digest that follows it.
      receiveInner({
        type: 'agent_message',
        deviceId: 'dev-1',
        seq: 3,
        timestamp: new Date().toISOString(),
        sessionId: 'sess-1',
        payload: { content: 'Live message' },
      });
      receiveInner({
        type: 'idle',
        deviceId: 'dev-1',
        seq: 4,
        timestamp: new Date().toISOString(),
        sessionId: 'sess-1',
        payload: {},
      });
      expect(useStore.getState().unreadCount.has('sess-1')).toBe(false);

      receiveInner({
        type: 'session_list', deviceId: 'dev-1', seq: 5, timestamp: '',
        payload: { sessions: [{
          id: 'sess-1', agent: 'copilot', state: 'idle', mode: 'execute',
          lastSeq: 4, readSeq: 2, messageCount: 4, createdAt: '',
        }] },
      });
      expect(useStore.getState().unreadCount.get('sess-1')).toBe(1);
    });

    it('preserves sidebar creation time and effort from digests and model updates', async () => {
      const client = new KrakiWSClient('ws://localhost:9999');
      await connectAndAuth(client);
      receiveInner({
        type: 'session_list', deviceId: 'dev-1', seq: 40, timestamp: '',
        payload: { sessions: [{ id: 'sess-1', agent: 'pi', model: 'deepseek/deepseek-flash', reasoningEffort: 'low', state: 'idle', mode: 'auto', lastSeq: 0, readSeq: 0, messageCount: 0, createdAt: '2026-01-01T09:00:00Z' }] },
      });
      expect(useStore.getState().sessions.get('sess-1')).toMatchObject({ createdAt: '2026-01-01T09:00:00Z', reasoningEffort: 'low' });
      receiveInner({
        type: 'session_model_set', deviceId: 'dev-1', sessionId: 'sess-1', seq: 41, timestamp: '',
        payload: { model: 'deepseek/deepseek-flash', reasoningEffort: 'high' },
      });
      expect(useStore.getState().sessions.get('sess-1')?.reasoningEffort).toBe('high');
    });

    it('routes session_created and creates session', async () => {
      const client = new KrakiWSClient('ws://localhost:9999');
      await connectAndAuth(client);

      receiveInner({
        type: 'session_created',
        deviceId: 'dev-1',
        seq: 1,
        timestamp: new Date().toISOString(),
        sessionId: 'sess-new',
        payload: { agent: 'claude', model: 'claude-4' },
      });

      const session = useStore.getState().sessions.get('sess-new');
      expect(session).toBeDefined();
      expect(session?.agent).toBe('claude');
      expect(session?.model).toBe('claude-4');
      expect(session?.state).toBe('active');
      expect(session?.createdAt).toBeTruthy();
      expect(useStore.getState().sessionPreviews.get('sess-new')).toMatchObject({
        text: 'Session created', type: 'session_created', timestamp: session?.createdAt,
      });
    });

    it('routes session_ended and updates state', async () => {
      const client = new KrakiWSClient('ws://localhost:9999');
      await connectAndAuth(client);

      receiveInner({
        type: 'session_ended',
        deviceId: 'dev-1',
        seq: 2,
        timestamp: new Date().toISOString(),
        sessionId: 'sess-1',
        payload: { reason: 'completed' },
      });

      expect(useStore.getState().sessions.get('sess-1')?.state).toBe('ended');
    });

    it('routes permission card action and stores it', async () => {
      const client = new KrakiWSClient('ws://localhost:9999');
      await connectAndAuth(client);

      receiveInner({
        type: 'card_action',
        deviceId: 'dev-1',
        seq: 3,
        timestamp: new Date().toISOString(),
        sessionId: 'sess-1',
        payload: {
          action: {
            type: 'permission',
            payload: {
              id: 'perm-abc',
              toolName: 'shell',
              args: { command: 'rm -rf' },
              description: 'Delete files',
            },
          },
        },
      });

      const action = useStore.getState().cards.get('sess-1')?.action;
      expect(action?.type).toBe('permission');
      expect(action?.type === 'permission' ? action.payload.id : undefined).toBe('perm-abc');
    });

    describe('permission confirmation', () => {
      const permission = {
        type: 'permission' as const,
        payload: { id: 'perm-1', toolName: 'shell', args: { command: 'ls' }, description: 'List files' },
      };
      let client: KrakiWSClient;

      function receiveAction(action: CardActionState | null) {
        receiveInner({
          type: 'card_action', deviceId: 'dev-1', seq: 3, timestamp: '',
          sessionId: 'sess-1', payload: { action },
        });
      }

      // Keep the transport live so a missing confirmation really can time out.
      async function advanceWithLivePath(ms: number) {
        for (let elapsed = 0; elapsed < ms; elapsed += 1_000) {
          await vi.advanceTimersByTimeAsync(1_000);
          lastWsInstance._receive({ type: 'pong' });
        }
      }

      beforeEach(async () => {
        vi.useFakeTimers();
        client = new KrakiWSClient('ws://localhost:9999');
        await connectAndAuth(client);
        receiveAction(permission);
      });

      afterEach(() => {
        client.disconnect();
        vi.useRealTimers();
      });

      it.each(['approve', 'deny'] as const)('keeps optimistic %s through a stale unresolved update until Tentacle resolves it', async (decision) => {
        const undelivered = vi.fn();
        client.resolvePermission('sess-1', 'perm-1', 'shell', decision, undefined, undelivered);
        const pending = useStore.getState().cards.get('sess-1')?.action;
        expect(pending?.payload).toMatchObject({ id: 'perm-1', decision, localPending: true });

        receiveAction(permission);
        expect(useStore.getState().cards.get('sess-1')?.action).toEqual(pending);

        // The Tentacle's decision is authoritative, even if another device won.
        const serverDecision = decision === 'approve' ? 'deny' : 'approve';
        const resolved = { ...permission, payload: { ...permission.payload, decision: serverDecision } };
        receiveAction(resolved);
        expect(useStore.getState().cards.get('sess-1')?.action).toEqual(resolved);
        await advanceWithLivePath(22_000);
        expect(useStore.getState().cards.get('sess-1')?.action).toEqual(resolved);
        expect(undelivered).not.toHaveBeenCalled();
      });

      it('lets a genuinely new permission id replace a pending decision', async () => {
        const undelivered = vi.fn();
        client.resolvePermission('sess-1', 'perm-1', 'shell', 'approve', undefined, undelivered);
        const nextPermission = { ...permission, payload: { ...permission.payload, id: 'perm-2' } };
        receiveAction(nextPermission);
        expect(useStore.getState().cards.get('sess-1')?.action).toEqual(nextPermission);
        await advanceWithLivePath(22_000);
        expect(useStore.getState().cards.get('sess-1')?.action).toEqual(nextPermission);
        expect(undelivered).not.toHaveBeenCalled();
      });

      it.each(['approve', 'deny'] as const)('rolls back an unconfirmed %s after a stale unresolved update and reports it once', async (decision) => {
        const undelivered = vi.fn();
        client.resolvePermission('sess-1', 'perm-1', 'shell', decision, undefined, undelivered);
        receiveAction(permission);
        await advanceWithLivePath(18_000);
        expect(undelivered).not.toHaveBeenCalled();
        await advanceWithLivePath(2_000);
        expect(useStore.getState().cards.get('sess-1')?.action).toEqual({
          ...permission,
          payload: { ...permission.payload, localError: 'Not confirmed by the agent. Try again.' },
        });
        expect(undelivered).toHaveBeenCalledTimes(1);
        await advanceWithLivePath(4_000);
        expect(undelivered).toHaveBeenCalledTimes(1);
      });

      it('treats a cleared slot as confirmation of the pending decision', async () => {
        const undelivered = vi.fn();
        client.resolvePermission('sess-1', 'perm-1', 'shell', 'approve', undefined, undelivered);
        receiveAction(null);
        const confirmed = {
          ...permission,
          payload: { ...permission.payload, decision: 'approve', retained: true },
        };
        expect(useStore.getState().cards.get('sess-1')?.action).toEqual(confirmed);
        await advanceWithLivePath(22_000);
        expect(useStore.getState().cards.get('sess-1')?.action).toEqual(confirmed);
        expect(undelivered).not.toHaveBeenCalled();
      });
    });

    it('routes a question as a spine agent_message (never card state)', async () => {
      const client = new KrakiWSClient('ws://localhost:9999');
      await connectAndAuth(client);
      useStore.getState().upsertSession({ id: 'sess-1', deviceId: 'dev-1', deviceName: 'Mac', agent: 'pi', state: 'active', messageCount: 1 });

      receiveInner({
        type: 'agent_message',
        deviceId: 'dev-1',
        seq: 4,
        timestamp: new Date().toISOString(),
        sessionId: 'sess-1',
        payload: { content: 'Two options.', question: { id: 'q-abc', text: 'Which framework?', choices: ['React', 'Vue'] } },
      });

      const last = useStore.getState().messages.get('sess-1')?.at(-1) as { type: string; payload: { question?: { id: string } } } | undefined;
      expect(last?.type).toBe('agent_message');
      expect(last?.payload.question?.id).toBe('q-abc');
      expect(useStore.getState().cards.get('sess-1')?.action ?? null).toBeNull();
    });

    it('routes idle message and updates session state', async () => {
      const client = new KrakiWSClient('ws://localhost:9999');
      await connectAndAuth(client);

      receiveInner({
        type: 'idle',
        deviceId: 'dev-1',
        seq: 5,
        timestamp: new Date().toISOString(),
        sessionId: 'sess-1',
        payload: {},
      });

      expect(useStore.getState().sessions.get('sess-1')?.state).toBe('idle');
    });
  });

  describe('actions', () => {
    async function setupClient() {
      const client = new KrakiWSClient('ws://localhost:9999');
      client.connect();
      await vi.waitFor(() => {
        expect(lastWsInstance.sentMessages.length).toBeGreaterThan(0);
      });
      lastWsInstance._receive({
        type: 'auth_ok',
        deviceId: 'dev-web-123',
        devices: [],
      });
      // Clear auth message
      lastWsInstance.sentMessages = [];
      return client;
    }

    it('sendInput sends correct message', async () => {
      const client = await setupClient();
      client.sendInput('sess-1', 'Hello agent');

      const sent = await waitForDecodedSend(lastWsInstance);
      expect(sent.type).toBe('send_input');
      expect(sent.sessionId).toBe('sess-1');
      expect(sent.payload.text).toBe('Hello agent');
    });

    it('K-216: sendInput preview is cut on a grapheme boundary (no lone surrogate or split ZWJ emoji)', async () => {
      const client = await setupClient();
      const family = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}';
      client.sendInput('sess-1', `${'a'.repeat(79)}\u{1F600} tail`);
      expect(useStore.getState().sessionPreviews.get('sess-1')?.text).toBe('a'.repeat(79));
      client.sendInput('sess-2', `${'a'.repeat(76)}${family} tail`);
      expect(useStore.getState().sessionPreviews.get('sess-2')?.text).toBe('a'.repeat(76));
      client.sendInput('sess-3', `${'a'.repeat(70)}${family} tail`);
      expect(useStore.getState().sessionPreviews.get('sess-3')?.text).toBe(`${'a'.repeat(70)}${family} t`);
    });

    it('sendInput carries active-turn steer delivery', async () => {
      const client = await setupClient();
      client.sendInput('sess-1', 'Change direction', { delivery: 'steer' });

      const sent = await waitForDecodedSend(lastWsInstance);
      expect(sent).toMatchObject({
        type: 'send_input',
        sessionId: 'sess-1',
        payload: { text: 'Change direction', delivery: 'steer' },
      });
    });

    it('approve sends correct message', async () => {
      const client = await setupClient();

      client.resolvePermission('sess-1', 'perm-1', 'shell', 'approve');

      const sent = await waitForDecodedSend(lastWsInstance);
      expect(sent.type).toBe('approve');
      expect(sent.payload.permissionId).toBe('perm-1');
    });

    it('deny sends correct message', async () => {
      const client = await setupClient();

      client.resolvePermission('sess-1', 'perm-1', 'shell', 'deny');

      const sent = await waitForDecodedSend(lastWsInstance);
      expect(sent.type).toBe('deny');
    });

    it('a denial that cannot be dispatched rolls back at once and reports it (reason can be restored)', async () => {
      const client = await setupClient();
      const permission = { type: 'permission', payload: { id: 'perm-1', toolName: 'shell', description: 'x' } };
      useStore.getState().setCardAction('sess-1', permission as never);
      const encryption = (client as unknown as { encryption: { encryptForTarget: () => Promise<unknown> } }).encryption;
      vi.spyOn(encryption, 'encryptForTarget').mockResolvedValueOnce(null);
      const undelivered = vi.fn();
      client.resolvePermission('sess-1', 'perm-1', 'shell', 'deny', 'use the staging db', undelivered);
      expect((useStore.getState().cards.get('sess-1')?.action?.payload as { decision?: string }).decision).toBe('deny');
      await vi.waitFor(() => expect(undelivered).toHaveBeenCalledTimes(1));
      const payload = useStore.getState().cards.get('sess-1')?.action?.payload as Record<string, unknown>;
      expect(payload.decision).toBeUndefined();
      expect(payload.localPending).toBeUndefined();
      expect(payload.localError).toBe('Couldn’t send. Try again.');
    });

    it('an answer is a message carrying answerTo', async () => {
      const client = await setupClient();

      client.sendInput('sess-1', 'A', { answerTo: 'q-1' });

      const sent = await waitForDecodedSend(lastWsInstance);
      expect(sent.type).toBe('send_input');
      expect(sent.payload).toMatchObject({ text: 'A', answerTo: 'q-1' });
      expect(sent.payload.delivery).toBeUndefined();
    });

    it('manual unread suppresses automatic read until an explicit read', async () => {
      const client = await setupClient();
      useStore.getState().upsertSession({
        id: 'sess-1', deviceId: 'dev-1', deviceName: 'MacBook',
        agent: 'pi', state: 'idle', messageCount: 10, lastSeq: 10, readSeq: 10,
      });

      client.markUnread('sess-1');
      expect((await waitForDecodedSend(lastWsInstance)).type).toBe('mark_unread');
      lastWsInstance.sentMessages = [];

      client.markRead('sess-1', undefined, true);
      await Promise.resolve();
      expect(lastWsInstance.sentMessages).toHaveLength(0);

      client.markRead('sess-1');
      expect((await waitForDecodedSend(lastWsInstance)).type).toBe('mark_read');
    });

    it('killSession sends correct message', async () => {
      const client = await setupClient();
      client.killSession('sess-1');

      const sent = await waitForDecodedSend(lastWsInstance);
      expect(sent.type).toBe('kill_session');
      expect(sent.sessionId).toBe('sess-1');
    });
  });

  describe('disconnect', () => {
    it('sets status to disconnected', async () => {
      const client = new KrakiWSClient('ws://localhost:9999');
      client.connect();
      await vi.waitFor(() => {
        expect(lastWsInstance).toBeDefined();
      });
      useStore.getState().setStatus('connected');

      client.disconnect();
      expect(useStore.getState().status).toBe('disconnected');
    });
  });

  describe('onMessage handler', () => {
    it('calls registered handlers on message', async () => {
      const client = new KrakiWSClient('ws://localhost:9999');
      const handler = vi.fn();
      client.onMessage(handler);
      client.connect();

      await vi.waitFor(() => {
        expect(lastWsInstance).toBeDefined();
      });

      lastWsInstance._receive({ type: 'pong' });
      expect(handler).toHaveBeenCalledWith({ type: 'pong' });
    });

    it('unsubscribe removes handler', async () => {
      const client = new KrakiWSClient('ws://localhost:9999');
      const handler = vi.fn();
      const unsub = client.onMessage(handler);
      client.connect();

      await vi.waitFor(() => {
        expect(lastWsInstance).toBeDefined();
      });

      unsub();
      lastWsInstance._receive({ type: 'pong' });
      expect(handler).not.toHaveBeenCalled();
    });
  });

  describe('ping/pong', () => {
    it('responds to pong without error', async () => {
      const client = new KrakiWSClient('ws://localhost:9999');
      client.connect();

      await vi.waitFor(() => {
        expect(lastWsInstance).toBeDefined();
      });

      // Should not throw
      lastWsInstance._receive({ type: 'pong' });
    });
  });

  describe('account deletion (Mac/iOS parity)', () => {
    async function connected() {
      localStorage.setItem('kraki_device', JSON.stringify({ relay: 'ws://localhost:9999', deviceId: 'dev_test' }));
      const client = new KrakiWSClient('ws://localhost:9999');
      client.connect();
      await vi.waitFor(() => expect(lastWsInstance.sentMessages.length).toBeGreaterThan(0));
      useStore.getState().setStatus('connected');
      return client;
    }

    it('asks the relay, then signs out for good when it answers account_deleted', async () => {
      const client = await connected();
      client.requestAccountDeletion();
      expect(useAccountDeletion.getState().state.kind).toBe('deleting');
      expect(lastWsInstance.sentMessages.map((m) => JSON.parse(m).type)).toContain('delete_account');
      lastWsInstance._receive({ type: 'account_deleted' });
      expect(useStore.getState().status).toBe('awaiting_login');
      expect(localStorage.getItem('kraki_device')).toBeNull();
      expect(useAccountDeletion.getState().deletedNotice).toBe(true);
      useAccountDeletion.getState().setNotice(false);
    });

    it('a server error while deleting is its answer', async () => {
      const client = await connected();
      client.requestAccountDeletion();
      lastWsInstance._receive({ type: 'server_error', message: 'Try again later' });
      expect(useAccountDeletion.getState().state).toEqual({ kind: 'failed', message: "The server couldn't complete that. Try again." });
    });

    it('an offline device learns it from auth_error account_deleted', async () => {
      await connected();
      lastWsInstance._receive({ type: 'auth_error', code: 'account_deleted', message: 'deleted' });
      expect(useStore.getState().status).toBe('awaiting_login');
      expect(useAccountDeletion.getState().deletedNotice).toBe(true);
      useAccountDeletion.getState().setNotice(false);
    });

    it.each(['account_deleted', 'auth_error'] as const)('%s discards all pending diagnostics before account cleanup', async (type) => {
      await connected();
      const reply = vi.fn(), voice = vi.fn(), send = vi.fn();
      diag.replies.onSummary = reply; diag.voices.onSummary = voice; diag.sends.onSummary = send;
      diag.replies.started('account-a', 'typed');
      diag.voices.begin(false); diag.voices.stateChanged('recording');
      diag.sends.created('send-a', 'typed', 10, 0, true);
      try {
        lastWsInstance._receive({ type, ...(type === 'auth_error' ? { code: 'account_deleted' } : {}) });
        expect(diag.replies.inFlight).toBe(0);
        expect(diag.sends.inFlight).toBe(0);
        diag.phase('background');
        expect(reply).not.toHaveBeenCalled();
        expect(voice).not.toHaveBeenCalled();
        expect(send).not.toHaveBeenCalled();
      } finally {
        diag.replies.onSummary = diag.voices.onSummary = diag.sends.onSummary = undefined;
        diag.replies.backgrounded(); diag.voices.stateChanged('idle'); diag.sends.finished('send-a', 'cleared');
        useAccountDeletion.getState().setNotice(false);
      }
    });

    it('cannot delete while disconnected', () => {
      const client = new KrakiWSClient('ws://localhost:9999');
      useStore.getState().setStatus('disconnected');
      client.requestAccountDeletion();
      expect(useAccountDeletion.getState().state.kind).toBe('failed');
    });
  });

  describe('auth_error', () => {
    it('sets status to awaiting_login on auth_error without stored device', async () => {
      localStorage.removeItem('kraki_device');
      const client = new KrakiWSClient('ws://localhost:9999');
      client.connect();

      await vi.waitFor(() => {
        expect(lastWsInstance).toBeDefined();
      });

      lastWsInstance._receive({ type: 'auth_error', code: 'auth_rejected', message: 'Invalid token' });
      expect(useStore.getState().status).toBe('awaiting_login');
      expect(useStore.getState().lastError).toBe('Authentication failed. Scan a pairing QR code.');
    });

    it('mentions sign-in on auth_error without stored device when oauth login is available', async () => {
      localStorage.removeItem('kraki_device');
      useStore.getState().setGithubClientId('github-client-id');
      const client = new KrakiWSClient('ws://localhost:9999');
      client.connect();

      await vi.waitFor(() => {
        expect(lastWsInstance).toBeDefined();
      });

      lastWsInstance._receive({ type: 'auth_error', code: 'auth_rejected', message: 'Invalid token' });
      expect(useStore.getState().lastError).toBe('Authentication failed. Sign in with GitHub or scan a pairing QR code.');
    });

    it('clears stale stored device auth and retries without leaving the app stuck', async () => {
      localStorage.setItem('kraki_device', JSON.stringify({ relay: 'ws://localhost:9999', deviceId: 'dev-stale' }));
      const client = new KrakiWSClient('ws://localhost:9999');
      client.connect();

      await vi.waitFor(() => {
        expect(lastWsInstance.sentMessages.length).toBeGreaterThan(0);
      });

      lastWsInstance._receive({ type: 'auth_error', code: 'invalid_signature', message: 'Signature mismatch' });

      await vi.waitFor(() => {
        const msg = JSON.parse(lastWsInstance.sentMessages.at(-1));
        expect(msg.type).toBe('auth_info');
      });

      expect(localStorage.getItem('kraki_device')).toBeNull();
      expect(useStore.getState().lastError).toBe('Authentication failed. Please scan a new pairing QR code.');
    });

    it('mentions sign-in when stale stored device auth fails and oauth login is available', async () => {
      localStorage.setItem('kraki_device', JSON.stringify({ relay: 'ws://localhost:9999', deviceId: 'dev-stale' }));
      useStore.getState().setGithubClientId('github-client-id');
      const client = new KrakiWSClient('ws://localhost:9999');
      client.connect();

      await vi.waitFor(() => {
        expect(lastWsInstance.sentMessages.length).toBeGreaterThan(0);
      });

      lastWsInstance._receive({ type: 'auth_error', code: 'invalid_signature', message: 'Signature mismatch' });

      await vi.waitFor(() => {
        const msg = JSON.parse(lastWsInstance.sentMessages.at(-1));
        expect(msg.type).toBe('auth_info');
      });

      expect(useStore.getState().lastError).toBe('Authentication failed. Please sign in again or scan a new pairing QR code.');
    });

    it.each(['invalid_signature', 'auth_unavailable'])('%s discards diagnostics only when stored identity is invalid', async (code) => {
      localStorage.setItem('kraki_device', JSON.stringify({ relay: 'ws://localhost:9999', deviceId: 'dev-stale' }));
      const client = new KrakiWSClient('ws://localhost:9999');
      client.connect();
      await vi.waitFor(() => expect(lastWsInstance.sentMessages.length).toBeGreaterThan(0));
      diag.replies.started('account-a', 'typed');
      try {
        lastWsInstance._receive({ type: 'auth_error', code });
        expect(diag.replies.inFlight).toBe(code === 'invalid_signature' ? 0 : 1);
      } finally { diag.replies.backgrounded(); }
    });

    it('saves relay URL and triggers reload on wrong_region', async () => {
      localStorage.setItem('kraki_device', JSON.stringify({ relay: 'ws://localhost:9999', deviceId: 'dev-stale' }));
      const client = new KrakiWSClient('ws://localhost:9999');
      client.connect();

      await vi.waitFor(() => {
        expect(lastWsInstance).toBeDefined();
      });

      lastWsInstance._receive({
        type: 'auth_error',
        code: 'wrong_region',
        message: 'Reconnect to your assigned region',
        redirect: 'wss://cn.example.com',
      });

      // Verify relay URL saved to localStorage for post-reload connection
      await vi.waitFor(() => {
        expect(JSON.parse(localStorage.getItem('kraki_device') ?? '{}')).toMatchObject({
          relay: 'wss://cn.example.com',
          deviceId: 'dev-stale',
        });
      });

      // No error banner — page reload handles the transition silently
      expect(useStore.getState().lastError).toBeNull();
    });

    it('ignores a wrong_region redirect from an official relay to any other host', async () => {
      localStorage.setItem('kraki_device', JSON.stringify({ relay: 'wss://relay.kraki.chat', deviceId: 'dev-stale' }));
      const client = new KrakiWSClient('wss://relay.kraki.chat');
      client.connect();
      await vi.waitFor(() => expect(lastWsInstance).toBeDefined());
      for (const redirect of ['wss://evil.example', 'ws://cn.relay.kraki.chat', 'wss://kraki.chat.evil.example']) {
        lastWsInstance._receive({ type: 'auth_error', code: 'wrong_region', message: 'x', redirect });
      }
      expect(JSON.parse(localStorage.getItem('kraki_device') ?? '{}')).toMatchObject({ relay: 'wss://relay.kraki.chat', deviceId: 'dev-stale' });
      client.disconnect();
    });
  });

  describe('WebSocket constructor failure', () => {
    it('does not crash when the WebSocket constructor throws', () => {
      vi.useFakeTimers();
      localStorage.setItem('kraki_device', JSON.stringify({ relay: 'ws://localhost:9999', deviceId: 'dev_test' }));
      globalThis.WebSocket = class {
        constructor() { throw new Error('network unavailable'); }
      } as unknown as typeof OriginalWebSocket;

      const client = new KrakiWSClient('ws://localhost:9999');
      expect(() => client.connect()).not.toThrow();

      globalThis.WebSocket = OriginalWebSocket;
      vi.useRealTimers();
    });
  });

  describe('malformed message handling', () => {
    it('ignores malformed JSON without crashing', async () => {
      localStorage.setItem('kraki_device', JSON.stringify({ relay: 'ws://localhost:9999', deviceId: 'dev_test' }));
      const client = new KrakiWSClient('ws://localhost:9999');
      client.connect();
      await vi.waitFor(() => expect(lastWsInstance).toBeDefined());

      // Send raw invalid JSON through onmessage
      lastWsInstance.onmessage?.({ data: 'not valid json{{{' } as MessageEvent);
      // Should not throw — status unchanged
      expect(useStore.getState().status).toBe('connecting');
    });
  });

  describe('onerror handler', () => {
    it('sets status to error on WebSocket error', async () => {
      const client = new KrakiWSClient('ws://localhost:9999');
      client.connect();
      await vi.waitFor(() => expect(lastWsInstance).toBeDefined());

      lastWsInstance.onerror?.(new Event('error'));
      expect(useStore.getState().status).toBe('error');
    });
  });

  describe('onclose reconnect', () => {
    it('schedules reconnect on unintentional close and fires reconnect timer', async () => {
      vi.useFakeTimers();
      const client = new KrakiWSClient('ws://localhost:9999');
      client.connect();

      await vi.advanceTimersByTimeAsync(0); // fire onopen setTimeout

      const firstWs = lastWsInstance;

      // Simulate unintentional close
      firstWs.readyState = 3; // CLOSED
      firstWs.onclose?.({} as CloseEvent);

      expect(useStore.getState().status).toBe('disconnected');
      expect(useStore.getState().reconnectAttempts).toBe(1);
      // First retry: 0.5 s ±20 % jitter.
      const delay = useStore.getState().nextReconnectDelayMs!;
      expect(delay).toBeGreaterThanOrEqual(400);
      expect(delay).toBeLessThanOrEqual(600);

      await vi.advanceTimersByTimeAsync(700);

      expect(lastWsInstance).not.toBe(firstWs);
      expect(useStore.getState().nextReconnectDelayMs).toBeNull();

      vi.useRealTimers();
    });

    it('does not reconnect on intentional disconnect', async () => {
      const client = new KrakiWSClient('ws://localhost:9999');
      client.connect();
      await vi.waitFor(() => expect(lastWsInstance).toBeDefined());

      client.disconnect();
      // Status should be disconnected, not reconnecting
      expect(useStore.getState().status).toBe('disconnected');
    });

    it('cleanup clears reconnect timer on disconnect during reconnect', async () => {
      vi.useFakeTimers();
      const client = new KrakiWSClient('ws://localhost:9999');
      client.connect();

      await vi.advanceTimersByTimeAsync(0); // fire onopen

      const firstWs = lastWsInstance;

      // Trigger unintentional close to schedule reconnect
      firstWs.readyState = 3;
      firstWs.onclose?.({} as CloseEvent);

      // Now disconnect intentionally before reconnect timer fires
      // This should clear the reconnectTimer in cleanup
      client.disconnect();

      // Advance timers — no new connect should fire
      const wsBeforeAdvance = lastWsInstance;
      await vi.advanceTimersByTimeAsync(5000);
      // lastWsInstance shouldn't have changed (no new connection)
      expect(lastWsInstance).toBe(wsBeforeAdvance);

      vi.useRealTimers();
    });

    it('does not schedule duplicate reconnect timers', async () => {
      vi.useFakeTimers();
      const client = new KrakiWSClient('ws://localhost:9999');
      client.connect();

      await vi.advanceTimersByTimeAsync(0); // fire onopen setTimeout

      const firstWs = lastWsInstance;

      // Trigger close — schedules reconnect
      firstWs.readyState = 3;
      firstWs.onclose?.({} as CloseEvent);

      // Trigger another close — scheduleReconnect guard should skip
      firstWs.onclose?.({} as CloseEvent);

      // Only one reconnect timer should be set, so only one new connect after delay
      // The guard `if (this.reconnectTimer) return;` prevents duplicates
      // We just verify no error is thrown
      vi.useRealTimers();
    });
  });

  describe('default data message handler', () => {
    async function connectAndAuth(client: KrakiWSClient) {
      client.connect();
      await vi.waitFor(() => expect(lastWsInstance.sentMessages.length).toBeGreaterThan(0));
      lastWsInstance._receive({
        type: 'auth_ok', deviceId: 'dev-web-123',
        devices: [],
      });
      useStore.getState().upsertSession({
        id: 'sess-1', deviceId: 'dev-1', deviceName: 'Mac',
        agent: 'copilot', state: 'active', messageCount: 0,
      });
    }

    it('appends unknown message type with payload to messages', async () => {
      const client = new KrakiWSClient('ws://localhost:9999');
      await connectAndAuth(client);

      receiveInner({
        type: 'user_message',
        deviceId: 'dev-1',
        seq: 10,
        timestamp: new Date().toISOString(),
        sessionId: 'sess-1',
        payload: { content: 'user typed this' },
      });

      const msgs = useStore.getState().messages.get('sess-1');
      expect(msgs).toBeDefined();
      expect(msgs!.length).toBeGreaterThan(0);
    });

    it('ignores messages without sessionId', async () => {
      const client = new KrakiWSClient('ws://localhost:9999');
      await connectAndAuth(client);

      receiveInner({
        type: 'some_unknown',
        deviceId: 'dev-1',
        seq: 11,
        timestamp: new Date().toISOString(),
        // no sessionId
        payload: { data: 'test' },
      });

      // No messages should be added for any session
      expect(useStore.getState().messages.size).toBe(0);
    });
  });

  describe('ping timer and cleanup', () => {
    it('starts ping timer on connect and cleans up on disconnect', async () => {
      vi.useFakeTimers();
      const client = new KrakiWSClient('ws://localhost:9999');
      client.connect();

      // Fire the setTimeout(0) for onopen in mock WebSocket
      await vi.advanceTimersByTimeAsync(1);

      // Verify onopen fired auth message
      expect(lastWsInstance.sentMessages.length).toBeGreaterThan(0);
      const authMsg = JSON.parse(lastWsInstance.sentMessages[0]);
      expect(authMsg.type).toBe('auth');

      // Simulate auth_ok so transport is authenticated (pings require it)
      lastWsInstance._receive({
        type: 'auth_ok',
        deviceId: 'dev-web-123',
        devices: [],
      });
      await vi.advanceTimersByTimeAsync(1);

      // Reset messages to track just pings
      lastWsInstance.sentMessages = [];

      // Advance past the 10 s ping interval (and within the 22 s liveness
      // timeout of a link that never answers) — a ping should fire
      await vi.advanceTimersByTimeAsync(11000);
      const pings = lastWsInstance.sentMessages.filter(
        (m: string) => JSON.parse(m).type === 'ping',
      );
      expect(pings.length).toBeGreaterThanOrEqual(1);

      // Disconnect should clear timer
      client.disconnect();

      vi.useRealTimers();
    });
  });

  describe('send when closed', () => {
    it('does not throw when sending on closed socket', async () => {
      const client = new KrakiWSClient('ws://localhost:9999');
      client.connect();
      await vi.waitFor(() => expect(lastWsInstance).toBeDefined());

      lastWsInstance.readyState = 3; // CLOSED
      // Should not throw
      client.sendInput('sess-1', 'test');
    });
  });

  describe('createSession + requestId correlation', () => {
    async function connectAndAuth(client: KrakiWSClient) {
      client.connect();
      await vi.waitFor(() => {
        expect(lastWsInstance.sentMessages.length).toBeGreaterThan(0);
      });
      lastWsInstance._receive({
        type: 'auth_ok',
        deviceId: 'dev-web-123',
        devices: [
          { id: 'dev-tent', name: 'Mac', role: 'tentacle', online: true },
        ],
      });
    }

    it('sends create_session with requestId', async () => {
      const client = new KrakiWSClient('ws://localhost:9999');
      await connectAndAuth(client);

      client.createSession({ targetDeviceId: 'dev-tent', model: 'gpt-4.1', prompt: 'Hello' });

      const parsed = await waitForDecodedSend(lastWsInstance);
      expect(parsed.type).toBe('create_session');
      const payload = parsed.payload as Record<string, unknown>;
      expect(payload.requestId).toBeTruthy();
      expect(payload.targetDeviceId).toBe('dev-tent');
      expect(payload.model).toBe('gpt-4.1');
      // The first prompt is sent as a message once the session exists.
      expect(payload.prompt).toBeUndefined();
    });

    it('sends the initial prompt as a message once session_created arrives', async () => {
      const client = new KrakiWSClient('ws://localhost:9999');
      await connectAndAuth(client);

      client.createSession({ targetDeviceId: 'dev-tent', model: 'gpt-4.1', prompt: 'Fix the bug' });

      // Extract the requestId from the sent (pulse-carried) create_session.
      const createMsg = await waitForDecodedSend(lastWsInstance);
      const requestId = (createMsg.payload as Record<string, unknown>).requestId;

      // Simulate session_created with matching requestId
      receiveInner({
        type: 'session_created',
        deviceId: 'dev-tent',
        seq: 1,
        timestamp: new Date().toISOString(),
        sessionId: 'new-sess-1',
        payload: { agent: 'copilot', model: 'gpt-4.1', requestId },
      });

      await new Promise((r) => setTimeout(r, 20));
      const { outbox } = await import('./chat/outbox');
      expect(outbox.forSession('new-sess-1').map((e) => e.text)).toEqual(['Fix the bug']);
    });

    it('does not insert prompt for session_created without matching requestId', async () => {
      const client = new KrakiWSClient('ws://localhost:9999');
      await connectAndAuth(client);

      client.createSession({ targetDeviceId: 'dev-tent', model: 'gpt-4.1', prompt: 'Fix the bug' });

      // Simulate session_created with WRONG requestId
      receiveInner({
        type: 'session_created',
        deviceId: 'dev-tent',
        seq: 1,
        timestamp: new Date().toISOString(),
        sessionId: 'new-sess-2',
        payload: { agent: 'copilot', model: 'gpt-4.1', requestId: 'wrong_id' },
      });

      const messages = useStore.getState().messages.get('new-sess-2') ?? [];
      const userMsg = messages.find((m: Record<string, unknown>) => m.type === 'user_message');
      expect(userMsg).toBeUndefined();
    });
  });

  describe('server_error handling', () => {
    async function connectAndAuth(client: KrakiWSClient) {
      client.connect();
      await vi.waitFor(() => {
        expect(lastWsInstance.sentMessages.length).toBeGreaterThan(0);
      });
      lastWsInstance._receive({
        type: 'auth_ok',
        deviceId: 'dev-web-123',
        devices: [],
      });
    }

    it('sets lastError on server_error', async () => {
      const client = new KrakiWSClient('ws://localhost:9999');
      await connectAndAuth(client);

      lastWsInstance._receive({
        type: 'server_error',
        message: 'Target device "dev-xyz" is not online',
        requestId: 'req-123',
      });

      // K-218: raw relay text is not shown; unknown errors read generically.
      expect(useStore.getState().lastError).toBe("The server couldn't complete that. Try again.");
    });

    it('K-227: a refused push token answers registerPushToken, not the error banner', async () => {
      const client = new KrakiWSClient('ws://localhost:9999');
      await connectAndAuth(client);
      const answer = client.registerPushToken({ provider: 'web_push', token: 'bad' });
      lastWsInstance._receive({ type: 'server_error', message: 'Invalid push token: unsupported Web Push subscription' });
      await expect(answer).resolves.toBe('refused');
      expect(useStore.getState().lastError).toBeNull();
    });

    it('K-227: offline or unanswered, a push token is unconfirmed, not refused', async () => {
      vi.useFakeTimers();
      try {
        const client = new KrakiWSClient('ws://localhost:9999');
        // Offline (B3): queued for the reconnect, and not waited for.
        const queued = vi.spyOn((client as unknown as { pulse: { send: (...a: unknown[]) => unknown } }).pulse, 'send');
        await expect(client.registerPushToken({ provider: 'web_push', token: 'tok' })).resolves.toBe('unconfirmed');
        expect(queued.mock.calls.map((c) => JSON.parse(c[0] as string).type)).toEqual(['register_push_token']);
        queued.mockRestore();
        await connectAndAuth(client);
        const sent = lastWsInstance.sentMessages.length;
        const answer = client.registerPushToken({ provider: 'web_push', token: 'tok' });
        expect(lastWsInstance.sentMessages.length).toBeGreaterThan(sent);
        await vi.advanceTimersByTimeAsync(PUSH_REGISTRATION_TIMEOUT_MS);
        await expect(answer).resolves.toBe('unconfirmed');
      } finally {
        vi.useRealTimers();
      }
    });

    it('K-227: push_token_registered confirms the token; unrelated errors still show', async () => {
      const client = new KrakiWSClient('ws://localhost:9999');
      await connectAndAuth(client);
      const answer = client.registerPushToken({ provider: 'web_push', token: 'good' });
      lastWsInstance._receive({ type: 'server_error', message: 'unicast target is not reachable' });
      expect(useStore.getState().lastError).toBe(serverErrorText('unicast target is not reachable'));
      lastWsInstance._receive({ type: 'push_token_registered', payload: { provider: 'web_push' } });
      await expect(answer).resolves.toBe('registered');
    });

    it('clears pending prompt on server_error with matching requestId', async () => {
      const client = new KrakiWSClient('ws://localhost:9999');
      await connectAndAuth(client);

      client.createSession({ targetDeviceId: 'dev-tent', model: 'gpt-4.1', prompt: 'Hello' });
      const createMsg = await waitForDecodedSend(lastWsInstance);
      const requestId = (createMsg.payload as Record<string, unknown>).requestId;

      // server_error with ref matching the requestId (relay echoes ref from envelope)
      lastWsInstance._receive({
        type: 'server_error',
        message: 'Device offline',
        ref: requestId,
      });

      // Now if session_created arrives with this requestId, no prompt should be inserted
      receiveInner({
        type: 'session_created',
        deviceId: 'dev-tent',
        seq: 1,
        timestamp: new Date().toISOString(),
        sessionId: 'late-sess',
        payload: { agent: 'copilot', requestId },
      });

      const messages = useStore.getState().messages.get('late-sess') ?? [];
      const userMsg = messages.find((m: Record<string, unknown>) => m.type === 'user_message');
      expect(userMsg).toBeUndefined();
    });
  });

  describe('retired live tool broadcasts', () => {
    async function connectAndAuth(client: KrakiWSClient) {
      client.connect();
      await vi.waitFor(() => {
        expect(lastWsInstance.sentMessages.length).toBeGreaterThan(0);
      });
      lastWsInstance._receive({
        type: 'auth_ok',
        deviceId: 'dev-web-123',
        devices: [],
      });
      useStore.getState().upsertSession({
        id: 'sess-1', deviceId: 'dev-1', deviceName: 'Mac',
        agent: 'copilot', state: 'active', messageCount: 0,
      });
    }

    it('ignores tool_start and tool_complete live broadcasts', async () => {
      const client = new KrakiWSClient('ws://localhost:9999');
      await connectAndAuth(client);

      // Simulate tool_start
      receiveInner({
        type: 'tool_start',
        deviceId: 'dev-1',
        seq: 1,
        timestamp: new Date().toISOString(),
        sessionId: 'sess-1',
        payload: { toolName: 'shell', args: { command: 'ls' }, toolCallId: 'tc-1' },
      });

      // Simulate tool_complete with same toolCallId
      receiveInner({
        type: 'tool_complete',
        deviceId: 'dev-1',
        seq: 2,
        timestamp: new Date().toISOString(),
        sessionId: 'sess-1',
        payload: { toolName: 'shell', args: {}, result: 'file1.txt', toolCallId: 'tc-1' },
      });

      const messages = useStore.getState().messages.get('sess-1') ?? [];
      const toolMsgs = messages.filter((m: Record<string, unknown>) => m.type === 'tool_start' || m.type === 'tool_complete');
      expect(toolMsgs).toHaveLength(0);
    });

    it('ignores tool_complete without toolCallId', async () => {
      const client = new KrakiWSClient('ws://localhost:9999');
      await connectAndAuth(client);

      receiveInner({
        type: 'tool_start',
        deviceId: 'dev-1',
        seq: 1,
        timestamp: new Date().toISOString(),
        sessionId: 'sess-1',
        payload: { toolName: 'shell', args: { command: 'ls' } },
      });

      receiveInner({
        type: 'tool_complete',
        deviceId: 'dev-1',
        seq: 2,
        timestamp: new Date().toISOString(),
        sessionId: 'sess-1',
        payload: { toolName: 'shell', args: {}, result: 'done' },
      });

      const messages = useStore.getState().messages.get('sess-1') ?? [];
      const toolMsgs = messages.filter((m: Record<string, unknown>) => m.type === 'tool_start' || m.type === 'tool_complete');
      expect(toolMsgs).toHaveLength(0);
    });
  });

  describe('device_joined and device_left', () => {
    async function connectAndAuth(client: KrakiWSClient) {
      client.connect();
      await vi.waitFor(() => {
        expect(lastWsInstance.sentMessages.length).toBeGreaterThan(0);
      });
      lastWsInstance._receive({
        type: 'auth_ok',
        deviceId: 'dev-web-123',
        devices: [
          { id: 'dev-1', name: 'MacBook', role: 'tentacle', online: true },
        ],
      });
    }

    it('adds device on device_joined', async () => {
      const client = new KrakiWSClient('ws://localhost:9999');
      await connectAndAuth(client);

      lastWsInstance._receive({
        type: 'device_joined',
        device: { id: 'dev-new', name: 'iPad', role: 'app', kind: 'tablet', online: true },
      });

      const devices = useStore.getState().devices;
      expect(devices.has('dev-new')).toBe(true);
      expect(devices.get('dev-new')?.name).toBe('iPad');
    });

    it('marks device offline on device_left', async () => {
      const client = new KrakiWSClient('ws://localhost:9999');
      await connectAndAuth(client);

      expect(useStore.getState().devices.has('dev-1')).toBe(true);

      lastWsInstance._receive({
        type: 'device_left',
        deviceId: 'dev-1',
      });

      expect(useStore.getState().devices.has('dev-1')).toBe(true);
      expect(useStore.getState().devices.get('dev-1')?.online).toBe(false);
    });
  });

  describe('session_list with preview and warm-up', () => {
    async function connectAndAuth(client: KrakiWSClient) {
      client.connect();
      await vi.waitFor(() => {
        expect(lastWsInstance.sentMessages.length).toBeGreaterThan(0);
      });
      lastWsInstance._receive({
        type: 'auth_ok',
        deviceId: 'dev-web-123',
        devices: [
          { id: 'dev-t1', name: 'MacBook', role: 'tentacle', online: true, encryptionKey: 'mock-key' },
        ],
      });
    }

    it('applies preview from session_list to store', async () => {
      const client = new KrakiWSClient('ws://localhost:9999');
      await connectAndAuth(client);

      receiveInner({
        type: 'session_list',
        deviceId: 'dev-t1',
        seq: 1,
        timestamp: new Date().toISOString(),
        payload: {
          sessions: [{
            id: 'sess-1',
            agent: 'copilot',
            state: 'idle',
            mode: 'auto',
            lastSeq: 50,
            readSeq: 50,
            messageCount: 50,
            createdAt: new Date().toISOString(),
            preview: { text: 'Hello world', type: 'agent', timestamp: '2026-04-28T10:00:00Z' },
          }],
        },
      });

      const preview = useStore.getState().sessionPreviews.get('sess-1');
      expect(preview).toBeTruthy();
      expect(preview!.text).toBe('Hello world');
      expect(preview!.type).toBe('agent');
    });

    it('restores runtime maintenance from new and legacy session digests', async () => {
      const client = new KrakiWSClient('ws://localhost:9999');
      await connectAndAuth(client);

      receiveInner({
        type: 'session_list', deviceId: 'dev-t1', seq: 1, timestamp: new Date().toISOString(),
        payload: { sessions: [
          {
            id: 'sess-new', agent: 'pi', state: 'idle', mode: 'execute',
            lastSeq: 5, readSeq: 5, messageCount: 5, createdAt: new Date().toISOString(),
            runtimeStatus: { status: 'compacting', reason: 'threshold' },
          },
          {
            id: 'sess-legacy', agent: 'pi', state: 'compacting', mode: 'execute',
            lastSeq: 4, readSeq: 4, messageCount: 4, createdAt: new Date().toISOString(),
          },
        ] },
      });

      expect(useStore.getState().runtimeStatuses.get('sess-new')).toEqual({ status: 'compacting', reason: 'threshold' });
      expect(useStore.getState().runtimeStatuses.get('sess-legacy')).toEqual({ status: 'compacting' });
    });

    it('applies an open-question digest preview to the store session preview', async () => {
      const client = new KrakiWSClient('ws://localhost:9999');
      await connectAndAuth(client);

      receiveInner({
        type: 'session_list',
        deviceId: 'dev-t1',
        seq: 1,
        timestamp: new Date().toISOString(),
        payload: {
          sessions: [{
            id: 'sess-pending',
            agent: 'pi',
            state: 'active',
            mode: 'execute',
            lastSeq: 5,
            readSeq: 5,
            messageCount: 5,
            createdAt: new Date().toISOString(),
            preview: { type: 'question', text: 'Which DB?', timestamp: new Date().toISOString() },
          }],
        },
      });

      expect(useStore.getState().sessionPreviews.get('sess-pending')?.type).toBe('question');
    });

    it('clears a stale question preview when session_list digest no longer carries attention', async () => {
      // Regression: handleSessionList only WROTE previews when the digest had
      // one. When the question was resolved (answered/cancelled/turn-ended),
      // the enriched digest stopped carrying a preview, but the stale
      // `type:'question'` entry persisted in the store (and localStorage),
      // pinning the sidebar on a phantom "waiting" badge - even after reload.
      const client = new KrakiWSClient('ws://localhost:9999');
      await connectAndAuth(client);

      // Seed a question preview.
      receiveInner({
        type: 'session_list', deviceId: 'dev-t1', seq: 1, timestamp: new Date().toISOString(),
        payload: { sessions: [{
          id: 'sess-q', agent: 'pi', state: 'active', mode: 'execute',
          lastSeq: 5, readSeq: 5, messageCount: 5, createdAt: new Date().toISOString(),
          preview: { type: 'question', text: 'Which DB?', timestamp: new Date().toISOString() },
        }] },
      });
      expect(useStore.getState().sessionPreviews.get('sess-q')?.type).toBe('question');

      // Tentacle resolves the question; the next digest has no preview.
      receiveInner({
        type: 'session_list', deviceId: 'dev-t1', seq: 2, timestamp: new Date().toISOString(),
        payload: { sessions: [{
          id: 'sess-q', agent: 'pi', state: 'active', mode: 'execute',
          lastSeq: 6, readSeq: 6, messageCount: 6, createdAt: new Date().toISOString(),
        }] },
      });
      expect(useStore.getState().sessionPreviews.get('sess-q')).toBeUndefined();
    });

    it('clears a stale permission preview when session_list digest no longer carries attention', async () => {
      const client = new KrakiWSClient('ws://localhost:9999');
      await connectAndAuth(client);

      receiveInner({
        type: 'session_list', deviceId: 'dev-t1', seq: 1, timestamp: new Date().toISOString(),
        payload: { sessions: [{
          id: 'sess-p', agent: 'pi', state: 'active', mode: 'execute',
          lastSeq: 5, readSeq: 5, messageCount: 5, createdAt: new Date().toISOString(),
          preview: { type: 'permission', text: 'Run npm test', timestamp: new Date().toISOString() },
        }] },
      });
      expect(useStore.getState().sessionPreviews.get('sess-p')?.type).toBe('permission');

      receiveInner({
        type: 'session_list', deviceId: 'dev-t1', seq: 2, timestamp: new Date().toISOString(),
        payload: { sessions: [{
          id: 'sess-p', agent: 'pi', state: 'active', mode: 'execute',
          lastSeq: 6, readSeq: 6, messageCount: 6, createdAt: new Date().toISOString(),
        }] },
      });
      expect(useStore.getState().sessionPreviews.get('sess-p')).toBeUndefined();
    });

    it('overwrites a stale question preview with the digest agent preview', async () => {
      // The digest is the single authority. When a question resolves on a
      // session that has a spine agent_message, the enriched digest reverts to
      // the agent preview - which must overwrite the stale `type:'question'`
      // entry (clearing the phantom "waiting" badge) rather than be ignored.
      const client = new KrakiWSClient('ws://localhost:9999');
      await connectAndAuth(client);

      // Seed a question preview.
      receiveInner({
        type: 'session_list', deviceId: 'dev-t1', seq: 1, timestamp: new Date().toISOString(),
        payload: { sessions: [{
          id: 'sess-agent', agent: 'pi', state: 'active', mode: 'auto',
          lastSeq: 5, readSeq: 5, messageCount: 5, createdAt: new Date().toISOString(),
          preview: { type: 'question', text: 'Which DB?', timestamp: new Date().toISOString() },
        }] },
      });
      expect(useStore.getState().sessionPreviews.get('sess-agent')?.type).toBe('question');

      // Question resolved; the digest reverts to the spine agent preview.
      receiveInner({
        type: 'session_list', deviceId: 'dev-t1', seq: 2, timestamp: new Date().toISOString(),
        payload: { sessions: [{
          id: 'sess-agent', agent: 'pi', state: 'idle', mode: 'auto',
          lastSeq: 6, readSeq: 6, messageCount: 6, createdAt: new Date().toISOString(),
          preview: { type: 'agent', text: 'Done.', timestamp: new Date().toISOString() },
        }] },
      });
      expect(useStore.getState().sessionPreviews.get('sess-agent')?.type).toBe('agent');
      expect(useStore.getState().sessionPreviews.get('sess-agent')?.text).toBe('Done.');
    });

    it('reconciles the mounted detail session before warm-up even when its tail is outside the global budget', async () => {
      const client = new KrakiWSClient('ws://localhost:9999');
      await connectAndAuth(client);

      useStore.getState().setActiveSessionId('sess-detail');
      client.setDesiredSession('sess-detail');
      const providerSends: Record<string, unknown>[] = [];
      messageProvider.setSend((message) => providerSends.push(message));
      const reconcileTail = vi.spyOn(messageProvider, 'reconcileTail');
      const now = Date.now();
      const budgetFillers = Array.from({ length: 10 }, (_, index) => {
        const timestamp = new Date(now - index * 1_000).toISOString();
        return {
          id: `sess-recent-${index}`,
          agent: 'pi' as const,
          state: 'idle' as const,
          mode: 'execute' as const,
          lastSeq: 50,
          readSeq: 50,
          messageCount: 50,
          createdAt: timestamp,
          preview: { text: `Recent ${index}`, type: 'agent', timestamp },
        };
      });
      const oldTimestamp = new Date(now - 72 * 3600_000).toISOString();

      receiveInner({
        type: 'session_list',
        deviceId: 'dev-t1',
        seq: 1,
        timestamp: new Date(now).toISOString(),
        payload: {
          sessions: [
            ...budgetFillers,
            {
              id: 'sess-detail', agent: 'pi', state: 'idle', mode: 'execute',
              lastSeq: 141, readSeq: 139, messageCount: 141, createdAt: oldTimestamp,
              preview: { text: 'Old detail', type: 'agent', timestamp: oldTimestamp },
            },
          ],
        },
      });

      expect(reconcileTail).toHaveBeenCalledWith('sess-detail', 141);
      await vi.waitFor(() => {
        const rangeRequest = providerSends.find((message) => {
          if (message.type !== 'request_session_messages_range') return false;
          const payload = message.payload as Record<string, unknown> | undefined;
          return payload?.sessionId === 'sess-detail';
        });
        expect(rangeRequest?.payload).toMatchObject({
          sessionId: 'sess-detail',
          fromSeq: 92,
          toSeq: 141,
          targetDeviceId: 'dev-t1',
        });
      });
      expect(client.isLiveReady('sess-detail')).toBe(false);
    });

    it('only warms up sessions within 24h or active/pinned', async () => {
      const client = new KrakiWSClient('ws://localhost:9999');
      await connectAndAuth(client);

      const now = new Date();
      const recentTs = new Date(now.getTime() - 2 * 3600_000).toISOString(); // 2h ago
      const oldTs = new Date(now.getTime() - 72 * 3600_000).toISOString(); // 3 days ago

      receiveInner({
        type: 'session_list',
        deviceId: 'dev-t1',
        seq: 1,
        timestamp: now.toISOString(),
        payload: {
          sessions: [
            { id: 'sess-recent', agent: 'copilot', state: 'idle', mode: 'auto',
              lastSeq: 100, readSeq: 100, messageCount: 100, createdAt: recentTs,
              preview: { text: 'Recent', type: 'agent', timestamp: recentTs } },
            { id: 'sess-active', agent: 'copilot', state: 'active', mode: 'auto',
              lastSeq: 50, readSeq: 50, messageCount: 50, createdAt: oldTs,
              preview: { text: 'Active old', type: 'agent', timestamp: oldTs } },
            { id: 'sess-old', agent: 'copilot', state: 'idle', mode: 'auto',
              lastSeq: 200, readSeq: 200, messageCount: 200, createdAt: oldTs,
              preview: { text: 'Very old', type: 'agent', timestamp: oldTs } },
          ],
        },
      });

      // All sessions get metadata + preview applied
      const store = useStore.getState();
      expect(store.sessions.has('sess-recent')).toBe(true);
      expect(store.sessions.has('sess-active')).toBe(true);
      expect(store.sessions.has('sess-old')).toBe(true);
      expect(store.sessionPreviews.get('sess-old')?.text).toBe('Very old');

      // The old idle session should NOT have messages loaded (warm-up skips it)
      // Wait a tick for any async warm-up to settle
      await new Promise(r => setTimeout(r, 50));
      const oldMsgs = store.messages.get('sess-old');
      expect(oldMsgs?.length ?? 0).toBe(0);
    });
  });

  describe('network resilience', () => {
    /** This client's current socket (other tests' clients also create some). */
    const socketOf = (client: KrakiWSClient) =>
      (client as unknown as { transport: { ws: typeof lastWsInstance | null } }).transport.ws;

    async function connectAndAuth(client: KrakiWSClient) {
      client.connect();
      await vi.advanceTimersByTimeAsync(1);
      lastWsInstance._receive({
        type: 'auth_ok', deviceId: 'dev-web-123',
        devices: [{ id: 'dev-t', name: 'Mac', role: 'tentacle', online: true, encryptionKey: 'k' }],
      });
      await vi.advanceTimersByTimeAsync(1);
    }

    const abortSends = (ws: { sentMessages: string[] } | null) => (ws?.sentMessages ?? [])
      .filter((raw) => typeof (JSON.parse(raw) as { pulse?: unknown }).pulse === 'string')
      .map(decodePulseSend).filter((m) => m?.type === 'abort_session');

    async function reconnect(client: KrakiWSClient, old: typeof lastWsInstance) {
      old.readyState = 3;
      old.onclose?.({} as CloseEvent);
      await vi.advanceTimersByTimeAsync(2_000);
      const next = socketOf(client)!;
      expect(next).not.toBe(old);
      next._receive({
        type: 'auth_ok', deviceId: 'dev-web-123',
        devices: [{ id: 'dev-t', name: 'Mac', role: 'tentacle', online: true, encryptionKey: 'k' }],
      });
      await vi.advanceTimersByTimeAsync(1);
      return next;
    }

    /** A browser fires `close` asynchronously, after close() returns (the
     *  shared mock fires it synchronously). */
    const browserClose = (ws: typeof lastWsInstance) => {
      ws.close = () => { ws.readyState = 3; const fire = ws.onclose; setTimeout(() => fire?.({} as CloseEvent), 0); };
    };

    /** A real Head pulse peer wired to the mock sockets, so retransmission
     *  after reconnect actually happens (the bare mock never answers hello). */
    class HeadPeer {
      readonly streams = new StreamSet([
        new Endpoint({ epoch: 'head:live', streamId: 0, random: () => 0.5 }),
        new Endpoint({ epoch: 'head:bulk', streamId: 1, random: () => 0.5 }),
      ]);
      readonly delivered: string[] = [];
      private cursor = new Map<object, number>();
      constructor(private now: () => number) {}
      private toArm(ws: typeof lastWsInstance, effects: Effect[]) {
        for (const e of effects) {
          if (e.t === 'transmit') {
            let bin = ''; for (const b of e.bytes) bin += String.fromCharCode(b);
            ws._receive({ type: 'broadcast', pulse: btoa(bin), blob: '', keys: {} });
          } else if (e.t === 'deliver') {
            const { blob } = JSON.parse(new TextDecoder().decode(e.payload)) as { blob: string };
            this.delivered.push((JSON.parse(blob) as { type: string }).type);
          }
        }
      }
      connect(ws: typeof lastWsInstance) { this.toArm(ws, this.streams.onConnected(this.now())); this.pump(ws); }
      disconnect() { this.streams.onDisconnected(this.now()); }
      /** Feed arm→head frames; `drop` loses matching DATA frames on the wire. */
      pump(ws: typeof lastWsInstance, drop?: (type: string) => boolean) {
        for (;;) {
          const from = this.cursor.get(ws) ?? 0;
          const fresh = ws.sentMessages.slice(from);
          this.cursor.set(ws, ws.sentMessages.length);
          if (fresh.length === 0) return;
          for (const raw of fresh) {
            const env = JSON.parse(raw) as { pulse?: string };
            if (typeof env.pulse !== 'string') continue;
            const inner = decodePulseSend(raw);
            if (drop && inner && drop(inner.type as string)) continue;
            this.toArm(ws, this.streams.onBytes(Uint8Array.from(atob(env.pulse), (c) => c.charCodeAt(0)), this.now()));
          }
        }
      }
    }

    it('an unacknowledged Stop is not retransmitted after reconnect (cannot abort a successor turn)', async () => {
      vi.useFakeTimers();
      try {
        const client = new KrakiWSClient('ws://localhost:9999');
        await connectAndAuth(client);
        const head = new HeadPeer(() => Date.now());
        const first = socketOf(client)!;
        head.connect(first);
        client.abortSession('sess-1');
        await vi.advanceTimersByTimeAsync(1);
        expect(abortSends(first)).toHaveLength(1);
        head.pump(first, (t) => t === 'abort_session'); // lost with the socket
        head.disconnect();
        const next = await reconnect(client, first);
        head.connect(next);
        client.sendInput('sess-1', 'next prompt'); // the successor turn's input
        for (let i = 0; i < 4; i++) { await vi.advanceTimersByTimeAsync(5_000); head.pump(next); }
        expect(head.delivered).toContain('send_input');
        expect(head.delivered).not.toContain('abort_session');
        client.disconnect();
      } finally {
        vi.useRealTimers();
      }
    });

    it('an unacknowledged Stop is not retransmitted after an explicit reconnect (pair with a new code)', async () => {
      vi.useFakeTimers();
      try {
        const client = new KrakiWSClient('ws://localhost:9999');
        await connectAndAuth(client);
        const head = new HeadPeer(() => Date.now());
        const first = socketOf(client)!;
        head.connect(first);
        client.abortSession('sess-1');
        await vi.advanceTimersByTimeAsync(1);
        expect(abortSends(first)).toHaveLength(1);
        head.pump(first, (t) => t === 'abort_session'); // lost with the socket
        head.disconnect();
        browserClose(first);
        client.pairWithToken('ws://localhost:9999', 'pair-token');
        await vi.advanceTimersByTimeAsync(1);
        const next = socketOf(client)!;
        expect(next).not.toBe(first);
        next._receive({
          type: 'auth_ok', deviceId: 'dev-web-123',
          devices: [{ id: 'dev-t', name: 'Mac', role: 'tentacle', online: true, encryptionKey: 'k' }],
        });
        await vi.advanceTimersByTimeAsync(1);
        head.connect(next);
        client.sendInput('sess-1', 'next prompt');
        for (let i = 0; i < 4; i++) { await vi.advanceTimersByTimeAsync(5_000); head.pump(next); }
        expect(head.delivered).toContain('send_input');
        expect(abortSends(next)).toHaveLength(0);
        expect(head.delivered).not.toContain('abort_session');
        client.disconnect();
      } finally {
        vi.useRealTimers();
      }
    });

    it('a Stop whose encryption finishes after an explicit reconnect is refused', async () => {
      vi.useFakeTimers();
      try {
        const client = new KrakiWSClient('ws://localhost:9999');
        await connectAndAuth(client);
        const encryption = (client as unknown as { encryption: { encryptForTarget: (m: Record<string, unknown>) => Promise<unknown> } }).encryption;
        const real = encryption.encryptForTarget.bind(encryption);
        let release: () => void = () => {};
        vi.spyOn(encryption, 'encryptForTarget').mockImplementationOnce((m) =>
          new Promise((resolve) => { release = () => resolve(real(m)); }));
        const refused = vi.fn();
        client.abortSession('sess-1', refused);
        browserClose(socketOf(client)!);
        client.pairWithToken('ws://localhost:9999', 'pair-token');
        release();
        await vi.advanceTimersByTimeAsync(1);
        expect(refused).toHaveBeenCalledTimes(1);
        expect((client as unknown as { pulse: { connectionScopedCount: number } }).pulse.connectionScopedCount).toBe(0);
        client.disconnect();
      } finally {
        vi.useRealTimers();
      }
    });

    it('a Stop whose encryption finishes after the socket dropped is refused, not sent on the new connection', async () => {
      vi.useFakeTimers();
      try {
        const client = new KrakiWSClient('ws://localhost:9999');
        await connectAndAuth(client);
        const first = socketOf(client)!;
        const encryption = (client as unknown as { encryption: { encryptForTarget: (m: Record<string, unknown>) => Promise<unknown> } }).encryption;
        const real = encryption.encryptForTarget.bind(encryption);
        let release: () => void = () => {};
        vi.spyOn(encryption, 'encryptForTarget').mockImplementationOnce((m) =>
          new Promise((resolve) => { release = () => resolve(real(m)); }));
        const refused = vi.fn();
        client.abortSession('sess-1', refused);
        const next = await reconnect(client, first);
        release();
        await vi.advanceTimersByTimeAsync(1);
        expect(refused).toHaveBeenCalledTimes(1);
        expect(abortSends(first)).toHaveLength(0);
        expect(abortSends(next)).toHaveLength(0);
        // A fresh Stop on the new connection goes out normally.
        client.abortSession('sess-1');
        await vi.advanceTimersByTimeAsync(1);
        expect(abortSends(next)).toHaveLength(1);
        client.disconnect();
      } finally {
        vi.useRealTimers();
      }
    });

    it('an input refused for lack of a target key raises the banner once, not on every queued re-dispatch', async () => {
      vi.useFakeTimers();
      try {
        const { outbox, checkDeadlines } = await import('./chat/outbox');
        outbox.reset();
        const client = new KrakiWSClient('ws://localhost:9999');
        await connectAndAuth(client);
        useStore.getState().upsertSession({ id: 'sess-1', deviceId: 'dev-t', deviceName: 'Mac', agent: 'copilot', state: 'idle', messageCount: 0 });
        const encryption = (client as unknown as { encryption: { encryptForTarget: (m: Record<string, unknown>) => Promise<unknown> } }).encryption;
        const encrypt = vi.spyOn(encryption, 'encryptForTarget').mockResolvedValue(null);
        client.sendInput('sess-1', 'hi');
        await vi.advanceTimersByTimeAsync(1);
        expect(useStore.getState().lastError).not.toBeNull();
        useStore.getState().setLastError(null); // the user dismisses it
        const ws = socketOf(client)!;
        // Drive the outbox tick directly: its interval may predate the fake clock.
        for (let i = 0; i < 5; i++) { await vi.advanceTimersByTimeAsync(1_000); ws._receive({ type: 'pong' }); checkDeadlines(); }
        expect(encrypt.mock.calls.length).toBeGreaterThan(2); // still re-dispatched every tick (Mac parity)
        expect(useStore.getState().lastError).toBeNull();
        outbox.reset();
        client.disconnect();
      } finally {
        vi.useRealTimers();
      }
    });

    it('a silent authenticated socket is abandoned 22 s after an unanswered ping and replaced', async () => {
      vi.useFakeTimers();
      try {
        const client = new KrakiWSClient('ws://localhost:9999');
        await connectAndAuth(client);
        const dead = lastWsInstance;
        // The relay stops answering (half-open): our pings go unanswered.
        // The first ping goes out ~10 s after open; 22 s later the link is dead.
        // (Assert on the socket itself: clients from other tests may create
        // sockets meanwhile.)
        await vi.advanceTimersByTimeAsync(30_000);
        expect(dead.onmessage).not.toBeNull();
        await vi.advanceTimersByTimeAsync(5_000);
        expect(dead.onmessage).toBeNull(); // abandoned
        expect(dead.readyState).toBe(3);
        client.disconnect();
      } finally {
        vi.useRealTimers();
      }
    });

    it('K-311: a 20 s latency spike does not drop a live link', async () => {
      vi.useFakeTimers();
      try {
        const client = new KrakiWSClient('ws://localhost:9999');
        await connectAndAuth(client);
        const ws = lastWsInstance;
        // Every ping is answered, but each pong arrives 20 s after its ping.
        const answered = new Set<number>();
        for (let t = 0; t < 120_000; t += 500) {
          await vi.advanceTimersByTimeAsync(500);
          ws.sentMessages.forEach((m: string, i: number) => {
            if (JSON.parse(m).type !== 'ping' || answered.has(i)) return;
            answered.add(i);
            setTimeout(() => ws._receive({ type: 'pong' }), 20_000);
          });
        }
        expect(answered.size).toBeGreaterThan(5);
        expect(ws.onmessage).not.toBeNull();
        expect(ws.readyState).toBe(1);
        client.disconnect();
      } finally {
        vi.useRealTimers();
      }
    });

    it('frames keep a slow link alive (no false dead-link)', async () => {
      vi.useFakeTimers();
      try {
        const client = new KrakiWSClient('ws://localhost:9999');
        await connectAndAuth(client);
        const ws = lastWsInstance;
        for (let i = 0; i < 12; i++) {
          await vi.advanceTimersByTimeAsync(15_000);
          ws._receive({ type: 'pong' });
        }
        expect(ws.onmessage).not.toBeNull();
        expect(ws.readyState).toBe(1);
        client.disconnect();
      } finally {
        vi.useRealTimers();
      }
    });

    it('keeps retrying forever and never stops at a fixed attempt count', async () => {
      vi.useFakeTimers();
      try {
        const client = new KrakiWSClient('ws://localhost:9999');
        await connectAndAuth(client);
        for (let i = 0; i < 30; i++) {
          const ws = socketOf(client)!;
          ws.readyState = 3;
          ws.onclose?.({} as CloseEvent);
          expect(useStore.getState().nextReconnectDelayMs).not.toBeNull();
          await vi.advanceTimersByTimeAsync(40_000);
          expect(socketOf(client)).not.toBe(ws);
          expect(socketOf(client)).not.toBeNull();
        }
        client.disconnect();
      } finally {
        vi.useRealTimers();
      }
    });

    it('the browser coming back online retries at once instead of waiting out the backoff', async () => {
      vi.useFakeTimers();
      try {
        const client = new KrakiWSClient('ws://localhost:9999');
        await connectAndAuth(client);
        // Well into an outage: the next retry is 15-30 s away.
        const ws = socketOf(client)!;
        ws.readyState = 3;
        ws.onclose?.({} as CloseEvent);
        await vi.advanceTimersByTimeAsync(700);
        const waiting = socketOf(client)!; // the fast first retry ran
        vi.setSystemTime(Date.now() + 10 * 60_000);
        waiting.readyState = 3;
        waiting.onclose?.({} as CloseEvent);
        expect(useStore.getState().nextReconnectDelayMs).toBeGreaterThanOrEqual(24_000);
        window.dispatchEvent(new Event('online'));
        expect(socketOf(client)).not.toBe(waiting);
        expect(socketOf(client)).not.toBeNull();
        client.disconnect();
      } finally {
        vi.useRealTimers();
      }
    });

    it('confirmation time does not count for 30 s after any delivery (busy link, like native)', async () => {
      vi.useFakeTimers();
      try {
        const client = new KrakiWSClient('ws://localhost:9999');
        await connectAndAuth(client);
        useStore.getState().upsertSession({ id: 'sess-1', deviceId: 'dev-t', deviceName: 'Mac', agent: 'copilot', state: 'idle', messageCount: 0 });
        const c = client as unknown as { isDeliveryPathUp(s: string): boolean; handlePulseDelivered(p: string): void };
        const { outbox } = await import('./chat/outbox');
        const busy = () => outbox.depsForTesting()!.isLinkBusy!();
        const ws = socketOf(client)!;
        c.handlePulseDelivered(JSON.stringify({ from: '@head', msg: { type: 'pong' } }));
        for (let i = 0; i < 29; i++) { await vi.advanceTimersByTimeAsync(1_000); ws._receive({ type: 'pong' }); }
        expect(busy()).toBe(true); // an echo may be queued behind recent payload
        expect(c.isDeliveryPathUp('sess-1')).toBe(true); // but inputs can go out now
        for (let i = 0; i < 2; i++) { await vi.advanceTimersByTimeAsync(1_000); ws._receive({ type: 'pong' }); }
        expect(busy()).toBe(false); // quiet and live: stalled
        await vi.advanceTimersByTimeAsync(13_000); // no frames at all: presumed dead
        expect(c.isDeliveryPathUp('sess-1')).toBe(false);
        client.disconnect();
      } finally {
        vi.useRealTimers();
      }
    });

    it('a prompt queued behind a session whose state is compacting is waiting behind a running turn (Mac waitsBehindRunningTurn)', async () => {
      const { outbox } = await import('./chat/outbox');
      new KrakiWSClient('ws://localhost:9999');
      const running = (state: 'idle' | 'active' | 'compacting') => {
        useStore.getState().upsertSession({ id: 'sess-1', deviceId: 'dev-t', deviceName: 'Mac', agent: 'copilot', state, messageCount: 0 });
        return outbox.depsForTesting()!.isTurnRunning!('sess-1');
      };
      // A subscription snapshot from an older Tentacle sets the state without a runtime status.
      expect(running('compacting')).toBe(true);
      expect(running('active')).toBe(true);
      expect(running('idle')).toBe(false);
    });

    it('a greeting without features keeps what the Tentacle already advertised (soak seed 2003)', async () => {
      const { outbox } = await import('./chat/outbox');
      outbox.reset();
      const client = new KrakiWSClient('ws://localhost:9999');
      client.connect();
      await vi.waitFor(() => expect(lastWsInstance.sentMessages.length).toBeGreaterThan(0));
      lastWsInstance._receive({
        type: 'auth_ok', deviceId: 'dev-web-123',
        devices: [{ id: 'dev-t', name: 'Mac', role: 'tentacle', online: true, encryptionKey: 'k' }],
      });
      useStore.getState().upsertSession({ id: 'sess-1', deviceId: 'dev-t', deviceName: 'Mac', agent: 'copilot', state: 'idle', messageCount: 0 });
      const accepts = () => (client as unknown as { acceptsResend(s: string): boolean | undefined }).acceptsResend('sess-1');
      expect(accepts()).toBeUndefined();
      receiveInner({ type: 'device_greeting', deviceId: 'dev-t', seq: 0, timestamp: '', payload: { name: 'Mac', features: ['fragments', 'idempotent_input'] } });
      expect(accepts()).toBe(true);
      // The Tentacle reconnected and broadcast a greeting without features.
      receiveInner({ type: 'device_greeting', deviceId: 'dev-t', seq: 0, timestamp: '', payload: { name: 'Mac' } });
      expect(accepts()).toBe(true);
      // An explicit list still replaces it.
      receiveInner({ type: 'device_greeting', deviceId: 'dev-t', seq: 0, timestamp: '', payload: { name: 'Mac', features: [] } });
      expect(accepts()).toBe(false);
      // A Tentacle never seen advertising features is an older one.
      receiveInner({ type: 'device_greeting', deviceId: 'dev-old', seq: 0, timestamp: '', payload: { name: 'Old' } });
      useStore.getState().upsertSession({ id: 'sess-old', deviceId: 'dev-old', deviceName: 'Old', agent: 'copilot', state: 'idle', messageCount: 0 });
      expect((client as unknown as { acceptsResend(s: string): boolean | undefined }).acceptsResend('sess-old')).toBe(false);
    });

    it('re-declares fragment support when a fragment-capable Tentacle rejoins (it forgets app features)', async () => {
      const client = new KrakiWSClient('ws://localhost:9999');
      client.connect();
      await vi.waitFor(() => expect(lastWsInstance.sentMessages.length).toBeGreaterThan(0));
      lastWsInstance._receive({
        type: 'auth_ok', deviceId: 'dev-web-123',
        devices: [{ id: 'dev-t', name: 'Mac', role: 'tentacle', online: true, encryptionKey: 'k' }],
      });
      receiveInner({ type: 'device_greeting', deviceId: 'dev-t', seq: 0, timestamp: '', payload: { name: 'Mac', features: ['fragments'] } });
      await waitForDecodedSend(lastWsInstance);
      lastWsInstance.sentMessages = [];
      lastWsInstance._receive({ type: 'device_joined', device: { id: 'dev-t', name: 'Mac', role: 'tentacle', online: true, encryptionKey: 'k' } });
      await vi.waitFor(() => {
        const sent = lastWsInstance.sentMessages.map(decodePulseSend).filter(Boolean) as Array<Record<string, unknown>>;
        expect(sent.some((m) => m.type === 'client_features')).toBe(true);
      });
    });

    it('every consumer message names its sender (the Tentacle re-echoes duplicate inputs to it)', async () => {
      const client = new KrakiWSClient('ws://localhost:9999');
      client.connect();
      await vi.waitFor(() => expect(lastWsInstance.sentMessages.length).toBeGreaterThan(0));
      lastWsInstance._receive({
        type: 'auth_ok', deviceId: 'dev-web-123',
        devices: [{ id: 'dev-t', name: 'Mac', role: 'tentacle', online: true, encryptionKey: 'k' }],
      });
      useStore.getState().upsertSession({ id: 'sess-1', deviceId: 'dev-t', deviceName: 'Mac', agent: 'copilot', state: 'idle', messageCount: 0 });
      lastWsInstance.sentMessages = [];
      client.sendInput('sess-1', 'hello');
      const sent = await waitForDecodedSend(lastWsInstance);
      expect(sent.type).toBe('send_input');
      expect(sent.deviceId).toBe('dev-web-123');
    });

    it('applies device_renamed from the head', () => {
      const client = new KrakiWSClient('ws://localhost:9999');
      useStore.getState().setDevices([{ id: 'dev-t', name: 'corelli-mbp', role: 'tentacle', online: true }]);
      const deliver = (msg: object) => (client as unknown as { handlePulseDelivered(p: string, r: 'head'): void })
        .handlePulseDelivered(JSON.stringify({ from: '@head', msg }), 'head');
      deliver({ type: 'device_renamed', deviceId: 'dev-t', name: 'Work laptop', defaultName: 'corelli-mbp' });
      expect(useStore.getState().devices.get('dev-t')).toMatchObject({ name: 'Work laptop', defaultName: 'corelli-mbp' });
      deliver({ type: 'device_renamed', deviceId: 'dev-t', name: 'corelli-mbp' });
      expect(useStore.getState().devices.get('dev-t')?.name).toBe('corelli-mbp');
      expect(useStore.getState().devices.get('dev-t')?.defaultName).toBeUndefined();
    });

    describe('Head control wrapper', () => {
      async function authed() {
        localStorage.setItem('kraki_device', JSON.stringify({ relay: 'wss://relay.kraki.chat', deviceId: 'dev-web-123' }));
        const client = new KrakiWSClient('wss://relay.kraki.chat');
        client.connect();
        await vi.waitFor(() => expect(lastWsInstance.sentMessages.length).toBeGreaterThan(0));
        lastWsInstance._receive({ type: 'auth_ok', deviceId: 'dev-web-123', devices: [] });
        const deliver = (msg: object, route: 'head' | 'link' = 'head') => (client as unknown as { handlePulseDelivered(p: string, r: string): void })
          .handlePulseDelivered(JSON.stringify({ from: '@head', msg }), route);
        return { client, deliver };
      }

      it.each([
        ['auth_error wrong_region', { type: 'auth_error', code: 'wrong_region', message: 'x', redirect: 'wss://evil.example', deviceId: 'dev-web-123' }],
        ['auth_error invalid_signature', { type: 'auth_error', code: 'invalid_signature', message: 'x' }],
        ['account_deleted', { type: 'account_deleted' }],
        ['auth_ok', { type: 'auth_ok', deviceId: 'dev-attacker', devices: [] }],
      ])('acts only on the Head control types: %s is dropped', async (_name, msg) => {
        const { deliver } = await authed();
        deliver(msg);
        await new Promise((r) => setTimeout(r, 10));
        expect(JSON.parse(localStorage.getItem('kraki_device') ?? '{}')).toEqual({ relay: 'wss://relay.kraki.chat', deviceId: 'dev-web-123' });
        expect(useStore.getState().deviceId).toBe('dev-web-123');
        expect(useStore.getState().status).not.toBe('awaiting_login');
      });

      it('does not feed a wrapped relay envelope to the Pulse endpoint', async () => {
        const { client, deliver } = await authed();
        const onFrame = vi.spyOn((client as unknown as { pulse: { onFrame(f: string): void } }).pulse, 'onFrame');
        deliver({ type: 'unicast', to: 'dev-web-123', pulse: 'AAAA' });
        expect(onFrame).not.toHaveBeenCalled();
      });

      it('takes Head control only from the Head route', async () => {
        const { deliver } = await authed();
        const device = { id: 'dev-new', name: 'New', role: 'tentacle', online: true };
        deliver({ type: 'device_joined', device }, 'link');
        expect(useStore.getState().devices.has('dev-new')).toBe(false);
        deliver({ type: 'device_joined', device }, 'head');
        expect(useStore.getState().devices.has('dev-new')).toBe(true);
      });
    });

    it('drops a payload whose deviceId is not the Head-stamped sender', async () => {
      const client = new KrakiWSClient('ws://localhost:9999');
      client.connect();
      await vi.waitFor(() => expect(lastWsInstance.sentMessages.length).toBeGreaterThan(0));
      lastWsInstance._receive({
        type: 'auth_ok', deviceId: 'dev-web-123',
        devices: [
          { id: 'dev-t', name: 'Mac', role: 'tentacle', online: true, encryptionKey: 'k' },
          { id: 'app-other', name: 'Phone', role: 'app', online: true, encryptionKey: 'k3' },
        ],
      });
      const deliver = (deviceId: string, id: string, src: string) => (client as unknown as { handlePulseDelivered(p: string, r: 'head'): void })
        .handlePulseDelivered(JSON.stringify({
          src, keys: {},
          blob: JSON.stringify({ type: 'session_list', deviceId, seq: 1, timestamp: '', payload: { sessions: [{ id, agent: 'copilot', state: 'idle', mode: 'execute', lastSeq: 0, readSeq: 0, messageCount: 0, createdAt: '' }] } }),
        }), 'head');
      // Another device on the account claims to be the computer.
      deliver('dev-t', 'sess-forged', 'app-other');
      await new Promise((r) => setTimeout(r, 20));
      expect(useStore.getState().sessions.has('sess-forged')).toBe(false);
      deliver('dev-t', 'sess-real', 'dev-t');
      await vi.waitFor(() => expect(useStore.getState().sessions.has('sess-real')).toBe(true));
    });

    describe('fragment sender binding', () => {
      async function authed() {
        const client = new KrakiWSClient('ws://localhost:9999');
        client.connect();
        await vi.waitFor(() => expect(lastWsInstance.sentMessages.length).toBeGreaterThan(0));
        lastWsInstance._receive({
          type: 'auth_ok', deviceId: 'dev-web-123',
          devices: [
            { id: 'dev-t', name: 'Mac', role: 'tentacle', online: true, encryptionKey: 'k' },
            { id: 'dev-other', name: 'Other', role: 'tentacle', online: true, encryptionKey: 'k2' },
          ],
        });
        return client;
      }
      // The Head stamps the authenticated sender on every part it forwards.
      async function deliverParts(client: KrakiWSClient, whole: Record<string, unknown>, src: string, id = 'f1', mangle = false) {
        const { fragmentPayload } = await import('@kraki/protocol');
        const deliver = (p: string) => (client as unknown as { handlePulseDelivered(p: string, r: 'head'): void }).handlePulseDelivered(p, 'head');
        const parts = fragmentPayload(JSON.stringify(whole), id, 40, 0)!;
        expect(parts.length).toBeGreaterThan(2);
        // `mangle`: every part but the first, with other content.
        for (const part of mangle ? parts.slice(1) : parts) {
          const p = { ...JSON.parse(part), src } as Record<string, unknown>;
          if (mangle) p.d = 'x'.repeat((p.d as string).length);
          deliver(JSON.stringify(p));
        }
        return parts.length;
      }
      const sessionList = (deviceId: string, id: string) => ({
        type: 'session_list', deviceId, seq: 1, timestamp: '',
        payload: { sessions: [{ id, agent: 'copilot', state: 'idle', mode: 'execute', lastSeq: 0, readSeq: 0, messageCount: 0, createdAt: '' }] },
      });

      it('reassembles a payload the Tentacle sent in fragments', async () => {
        const client = await authed();
        await deliverParts(client, { blob: JSON.stringify(sessionList('dev-t', 'sess-frag')), keys: {} }, 'dev-t');
        await vi.waitFor(() => expect(useStore.getState().sessions.get('sess-frag')?.deviceId).toBe('dev-t'));
      });

      it('a fragmented Head wrapper from a device is not Head control', async () => {
        const client = await authed();
        await deliverParts(client, { from: '@head', msg: { type: 'device_joined', device: { id: 'dev-rogue', name: 'Rogue', role: 'app', online: true } } }, 'dev-t');
        await new Promise((r) => setTimeout(r, 20));
        expect(useStore.getState().devices.has('dev-rogue')).toBe(false);
      });

      it('a reassembled payload cannot claim another sender with its own src', async () => {
        const client = await authed();
        await deliverParts(client, { src: 'dev-other', blob: JSON.stringify(sessionList('dev-other', 'sess-forged')), keys: {} }, 'dev-t');
        await new Promise((r) => setTimeout(r, 20));
        expect(useStore.getState().sessions.has('sess-forged')).toBe(false);
      });

      it('parts stamped by another sender never complete a set with the same id', async () => {
        const client = await authed();
        const whole = { blob: JSON.stringify(sessionList('dev-t', 'sess-real')), keys: {} };
        // Another device pre-fills the set id with all but the first part.
        await deliverParts(client, whole, 'dev-other', 'same', true);
        await deliverParts(client, whole, 'dev-t', 'same');
        await vi.waitFor(() => expect(useStore.getState().sessions.get('sess-real')?.deviceId).toBe('dev-t'));
      });
    });

    it('declares fragment support to a Tentacle that offers it, and re-offers unconfirmed inputs', async () => {
      const { outbox } = await import('./chat/outbox');
      outbox.reset();
      const client = new KrakiWSClient('ws://localhost:9999');
      client.connect();
      await vi.waitFor(() => expect(lastWsInstance.sentMessages.length).toBeGreaterThan(0));
      lastWsInstance._receive({
        type: 'auth_ok', deviceId: 'dev-web-123',
        devices: [{ id: 'dev-t', name: 'Mac', role: 'tentacle', online: true, encryptionKey: 'k' }],
      });
      useStore.getState().upsertSession({ id: 'sess-1', deviceId: 'dev-t', deviceName: 'Mac', agent: 'copilot', state: 'idle', messageCount: 0 });
      const clientId = client.sendInput('sess-1', 'hello');
      await waitForDecodedSend(lastWsInstance);
      lastWsInstance.sentMessages = [];

      receiveInner({ type: 'device_greeting', deviceId: 'dev-t', seq: 0, timestamp: '', payload: { name: 'Mac', features: ['fragments', 'idempotent_input'] } });

      await vi.waitFor(() => {
        const sent = lastWsInstance.sentMessages.map(decodePulseSend).filter(Boolean) as Array<Record<string, unknown>>;
        expect(sent.find((m) => m.type === 'client_features')?.payload).toMatchObject({ features: ['fragments', 'question_withdrawn'], targetDeviceId: 'dev-t' });
        expect(sent.filter((m) => m.type === 'send_input').map((m) => (m.payload as { clientId: string }).clientId)).toEqual([clientId]);
      });
      outbox.reset();
    });
  });
});


describe('desktop local link routing (fake link)', () => {
  type FakeLink = { isLinked: (id: string | null | undefined) => boolean; send: (p: string, to: string, r: boolean) => boolean; start(): void; poke(): void; stop(): void; stats: Record<string, number> };
  async function setup() {
    const client = new KrakiWSClient('ws://localhost:9999');
    const linkSends: Array<{ type: string; replayable: boolean }> = [];
    let linked = true;
    const fake: FakeLink = {
      // The encryption mock addresses session commands to 'test-tentacle'.
      isLinked: (id) => linked && (id === 'dev-1' || id === 'test-tentacle'),
      send: (payload, _to, replayable) => {
        linkSends.push({ type: (JSON.parse(JSON.parse(payload).blob) as { type: string }).type, replayable });
        return true;
      },
      start() {}, poke() {}, stop() {},
      stats: { staleHeadFrames: 0 },
    };
    (client as unknown as { localLink: FakeLink }).localLink = fake;
    client.connect();
    await vi.waitFor(() => expect(lastWsInstance.sentMessages.length).toBeGreaterThan(0));
    lastWsInstance._receive({
      type: 'auth_ok', deviceId: 'dev-web-123',
      devices: [{ id: 'dev-1', name: 'This PC', role: 'tentacle', online: true, encryptionKey: 'mock-key' }],
    });
    const deliver = (inner: Record<string, unknown>, route: 'head' | 'link') =>
      (client as unknown as { handlePulseDelivered: (p: string, r: string) => void })
        .handlePulseDelivered(JSON.stringify({ blob: JSON.stringify(inner), keys: {}, src: 'dev-1' }), route);
    deliver({
      type: 'session_list', deviceId: 'dev-1', seq: 1, timestamp: '',
      payload: { sessions: [{ id: 'sess-1', agent: 'pi', state: 'active', mode: 'execute', lastSeq: 0, readSeq: 0, messageCount: 0, createdAt: '' }] },
    }, 'link');
    await vi.waitFor(() => expect(useStore.getState().sessions.has('sess-1')).toBe(true));
    return { client, linkSends, deliver, fake, unlink: () => { linked = false; } };
  }

  it('sends commands for the linked Tentacle over the link, marking replayable ones', async () => {
    const { client, linkSends } = await setup();
    const headDataBefore = lastWsInstance.sentMessages.map(decodePulseSend).filter((m) => m && typeof m.type === 'string').length;
    client.renameSession('sess-1', 'New name');
    client.abortSession('sess-1');
    await vi.waitFor(() => expect(linkSends.map((s) => s.type)).toEqual(expect.arrayContaining(['rename_session', 'abort_session'])));
    expect(linkSends.find((s) => s.type === 'rename_session')?.replayable).toBe(true);
    expect(linkSends.find((s) => s.type === 'abort_session')?.replayable).toBe(false);
    const headDataAfter = lastWsInstance.sentMessages.map(decodePulseSend).filter((m) => m && typeof m.type === 'string').length;
    expect(headDataAfter).toBe(headDataBefore);
  });

  it('drops stale live frames that come through the Head from the linked Tentacle, keeps spine', async () => {
    const { client, deliver, fake } = await setup();
    client.setDesiredSession('sess-1');
    await vi.waitFor(() => expect(client['localLink']).toBeTruthy());
    deliver({
      type: 'session_subscription_set', deviceId: 'dev-1', seq: 2, timestamp: '',
      payload: { accepted: true, sessionId: 'sess-1', snapshot: { digest: { id: 'sess-1', agent: 'pi', state: 'active', mode: 'execute', lastSeq: 0, readSeq: 0, messageCount: 0, createdAt: '' }, spineHeadSeq: 0, card: { draft: '', action: null } } },
    }, 'link');
    await vi.waitFor(() => expect(client.isLiveReady('sess-1')).toBe(true));
    deliver({ type: 'agent_message_delta', deviceId: 'dev-1', sessionId: 'sess-1', seq: 0, timestamp: '', payload: { content: 'via link ' } }, 'link');
    deliver({ type: 'agent_message_delta', deviceId: 'dev-1', sessionId: 'sess-1', seq: 0, timestamp: '', payload: { content: 'STALE' } }, 'head');
    deliver({ type: 'agent_message', deviceId: 'dev-1', sessionId: 'sess-1', seq: 1, timestamp: new Date().toISOString(), payload: { content: 'spine via head' } }, 'head');
    await vi.waitFor(() => expect(useStore.getState().messages.get('sess-1')?.length).toBe(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(JSON.stringify(useStore.getState().cards ?? {})).not.toContain('STALE');
    expect(fake.stats.staleHeadFrames).toBe(1);
  });

  it('a Head device_left for the linked Tentacle does not take it offline', async () => {
    await setup();
    lastWsInstance._receive({ type: 'device_left', deviceId: 'dev-1' });
    expect(useStore.getState().devices.get('dev-1')?.online).toBe(true);
  });

  it('a Stop the link accepted is reported refused when the link drops (it is not replayed through the Head)', async () => {
    const { client, linkSends, unlink } = await setup();
    const refused = vi.fn();
    client.abortSession('sess-1', refused);
    await vi.waitFor(() => expect(linkSends.map((s) => s.type)).toContain('abort_session'));
    expect(refused).not.toHaveBeenCalled();
    unlink();
    (client as unknown as { onLocalLinkChange: (t: string, l: boolean, u: Array<{ payload: string; target: string }>) => void })
      .onLocalLinkChange('dev-1', false, []);
    expect(refused).toHaveBeenCalledTimes(1);
    // Settled once: a later route change does not report it again.
    (client as unknown as { onLocalLinkChange: (t: string, l: boolean, u: Array<{ payload: string; target: string }>) => void })
      .onLocalLinkChange('dev-1', false, []);
    expect(refused).toHaveBeenCalledTimes(1);
  });

  it('a link drop re-sends unconfirmed commands through the Head', async () => {
    const { client, unlink } = await setup();
    unlink();
    (client as unknown as { onLocalLinkChange: (t: string, l: boolean, u: Array<{ payload: string; target: string }>) => void })
      .onLocalLinkChange('dev-1', false, [{ payload: JSON.stringify({ blob: JSON.stringify({ type: 'approve', payload: { permissionId: 'p1' } }), keys: {} }), target: 'dev-1' }]);
    await vi.waitFor(() => {
      const sent = lastWsInstance.sentMessages.map(decodePulseSend).filter(Boolean);
      expect(sent.some((m) => m?.type === 'approve')).toBe(true);
    });
  });
});

describe('diagnostic session_list and message batch application', () => {
  afterEach(() => { diag.replies.onSummary = undefined; diag.replies.backgrounded(); });

  const session = (id: string, deviceId = 'tentacle') => ({
    id, deviceId, deviceName: 'Test', agent: 'pi' as const, state: 'active' as const,
    messageCount: 0, lastSeq: 0, readSeq: 0,
  });

  it('abandons only idle/removed tracked replies owned by the listing tentacle', () => {
    const client = new KrakiWSClient('ws://localhost:9999');
    const summary = vi.fn();
    diag.replies.onSummary = summary;
    for (const id of ['idle', 'removed', 'active']) {
      useStore.getState().upsertSession(session(id));
      diag.replies.started(id, 'typed');
    }
    useStore.getState().upsertSession(session('other', 'other-tentacle'));
    diag.replies.started('other', 'answer');
    (client as unknown as { handleSessionList(msg: unknown): void }).handleSessionList({
      type: 'session_list', deviceId: 'tentacle', payload: { sessions: [
        { ...session('idle'), state: 'idle' }, session('active'),
      ] },
    });
    expect(summary).toHaveBeenCalledTimes(2);
    expect(summary.mock.calls.map(([s]) => s.outcome)).toEqual(['abandoned', 'abandoned']);
    expect(diag.replies.openSessions.sort()).toEqual(['active', 'other']);
  });

  it('measures synchronous session_list and actual store message batch apply with fixed source tags', () => {
    const work = vi.spyOn(diag, 'work');
    const client = new KrakiWSClient('ws://localhost:9999');
    (client as unknown as { handleSessionList(msg: unknown): void }).handleSessionList({
      type: 'session_list', deviceId: 'tentacle', payload: { sessions: [session('s')] },
    });
    useStore.getState().prependMessages('s', [{
      type: 'agent_message', sessionId: 's', deviceId: 'tentacle', seq: 1,
      timestamp: new Date().toISOString(), payload: { content: 'private reply' },
    }]);
    expect(work.mock.calls.map(([source, sid]) => [source, sid])).toEqual([
      ['web/session_list', undefined], ['web/message_batch', 's'],
    ]);
    expect(useStore.getState().messages.get('s')).toHaveLength(1);
  });
});
