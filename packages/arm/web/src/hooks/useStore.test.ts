import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { useStore } from '../hooks/useStore';
import type { SessionSummary, DeviceSummary } from '@kraki/protocol';
import type { ChatMessage } from '../types/store';

// Helper to reset store before each test
beforeEach(() => {
  localStorage.clear();
  useStore.getState().reset();
});

// --- Fixtures ---

const mockSession: SessionSummary = {
  id: 'sess-1',
  deviceId: 'dev-1',
  deviceName: 'MacBook',
  agent: 'copilot',
  model: 'gpt-4o',
  state: 'active',
  messageCount: 5,
};

const mockSession2: SessionSummary = {
  id: 'sess-2',
  deviceId: 'dev-2',
  deviceName: 'Server',
  agent: 'claude',
  state: 'idle',
  messageCount: 2,
};

const mockDevice: DeviceSummary = {
  id: 'dev-1',
  name: 'MacBook Pro',
  role: 'tentacle',
  kind: 'desktop',
  online: true,
};

const mockDevice2: DeviceSummary = {
  id: 'dev-2',
  name: 'CI Server',
  role: 'tentacle',
  kind: 'server',
  online: true,
};

const mockMessage: ChatMessage = {
  type: 'agent_message',
  deviceId: 'dev-1',
  seq: 1,
  timestamp: new Date().toISOString(),
  sessionId: 'sess-1',
  payload: { content: 'Hello from agent' },
} as ChatMessage;

const mockPermissionAction = {
  type: 'permission' as const,
  payload: {
    id: 'perm-1',
    toolName: 'shell',
    args: { command: 'ls' },
    description: 'List files',
  },
};

const mockToolAction = {
  type: 'tool_start' as const,
  payload: { toolName: 'bash', headline: 'ls', toolCallId: 't1' },
};

// --- Tests ---

describe('useStore', () => {
  describe('connection state', () => {
    it('initializes with awaiting_login when no credentials', () => {
      const state = useStore.getState();
      expect(state.status).toBe('awaiting_login');
      expect(state.deviceId).toBeNull();
    });

    it('setStatus updates connection status', () => {
      useStore.getState().setStatus('connecting');
      expect(useStore.getState().status).toBe('connecting');

      useStore.getState().setStatus('connected');
      expect(useStore.getState().status).toBe('connected');

      useStore.getState().setStatus('error');
      expect(useStore.getState().status).toBe('error');
    });

    it('setAuth stores deviceId', () => {
      useStore.getState().setAuth('dev-web-1');
      const state = useStore.getState();
      expect(state.deviceId).toBe('dev-web-1');
    });

    it('setReconnectState stores reconnect metadata', () => {
      useStore.getState().setReconnectState(5, 30000);
      const state = useStore.getState();
      expect(state.reconnectAttempts).toBe(5);
      expect(state.nextReconnectDelayMs).toBe(30000);
    });
  });

  describe('sessions', () => {
    it('setSessions stores sessions by id', () => {
      useStore.getState().setSessions([mockSession, mockSession2]);
      const sessions = useStore.getState().sessions;
      expect(sessions.size).toBe(2);
      expect(sessions.get('sess-1')).toEqual(mockSession);
      expect(sessions.get('sess-2')).toEqual(mockSession2);
    });

    it('setSessions projects Tentacle cursors and removes stale session badges', () => {
      useStore.setState({ unreadCount: new Map([['stale', 1]]) });
      useStore.getState().setSessions([
        { ...mockSession, lastSeq: 10, readSeq: 9 },
        { ...mockSession2, lastSeq: 7, readSeq: 7 },
      ]);

      expect(useStore.getState().unreadCount.get('sess-1')).toBe(1);
      expect(useStore.getState().unreadCount.has('sess-2')).toBe(false);
      expect(useStore.getState().unreadCount.has('stale')).toBe(false);
    });

    it('upsertSession accepts a lower authoritative readSeq', () => {
      useStore.getState().upsertSession({ ...mockSession, lastSeq: 10, readSeq: 10 });
      useStore.getState().upsertSession({ ...mockSession, lastSeq: 10, readSeq: 9 });

      expect(useStore.getState().sessions.get('sess-1')?.readSeq).toBe(9);
      expect(useStore.getState().unreadCount.get('sess-1')).toBe(1);
    });

    it('upsertSession adds a new session', () => {
      useStore.getState().upsertSession(mockSession);
      expect(useStore.getState().sessions.size).toBe(1);
      expect(useStore.getState().sessions.get('sess-1')).toEqual(mockSession);
    });

    it('upsertSession updates an existing session', () => {
      useStore.getState().setSessions([mockSession]);
      const updated = { ...mockSession, state: 'ended' as const, messageCount: 10 };
      useStore.getState().upsertSession(updated);
      expect(useStore.getState().sessions.get('sess-1')?.state).toBe('ended');
      expect(useStore.getState().sessions.get('sess-1')?.messageCount).toBe(10);
    });

    it('upsertSession preserves other sessions', () => {
      useStore.getState().setSessions([mockSession, mockSession2]);
      const updated = { ...mockSession, state: 'idle' as const };
      useStore.getState().upsertSession(updated);
      expect(useStore.getState().sessions.size).toBe(2);
      expect(useStore.getState().sessions.get('sess-2')).toEqual(mockSession2);
    });
  });

  describe('devices', () => {
    it('setDevices stores devices by id', () => {
      useStore.getState().setDevices([mockDevice, mockDevice2]);
      const devices = useStore.getState().devices;
      expect(devices.size).toBe(2);
      expect(devices.get('dev-1')).toEqual(mockDevice);
    });

    it('presence is known only once the relay\'s device list arrived in this page load', () => {
      // The persisted list (a reload) carries stale online flags.
      useStore.setState({ devices: new Map([[mockDevice.id, mockDevice]]) });
      expect(useStore.getState().presenceKnown).toBe(false);
      useStore.getState().setDevices([mockDevice]);
      expect(useStore.getState().presenceKnown).toBe(true);
      const persisted = JSON.parse(localStorage.getItem('kraki-store')!);
      expect(persisted.state).not.toHaveProperty('presenceKnown');
      useStore.getState().reset();
      expect(useStore.getState().presenceKnown).toBe(false);
    });

    it('tracks computers online but not greeted on this connection (amber), like Swift pendingGreetingIds', () => {
      useStore.getState().setDevices([mockDevice, { ...mockDevice2, online: false }]);
      const pending = () => [...useStore.getState().pendingGreetingIds];
      expect(pending()).toEqual(mockDevice.online ? [mockDevice.id] : []);
      useStore.getState().setDeviceOnline(mockDevice2.id, true);
      expect(pending()).toContain(mockDevice2.id);
      useStore.getState().setDeviceGreeted(mockDevice2.id);
      expect(pending()).not.toContain(mockDevice2.id);
      // A greeting re-asserting online does not make it pending again.
      useStore.getState().setDeviceOnline(mockDevice2.id, true);
      expect(pending()).not.toContain(mockDevice2.id);
      useStore.getState().setDeviceOnline(mockDevice2.id, false);
      useStore.getState().setDeviceOnline(mockDevice2.id, true);
      expect(pending()).toContain(mockDevice2.id);
      useStore.getState().removeDevice(mockDevice2.id);
      expect(pending()).not.toContain(mockDevice2.id);
      const persisted = JSON.parse(localStorage.getItem('kraki-store')!);
      expect(persisted.state).not.toHaveProperty('pendingGreetingIds');
      expect(persisted.state).not.toHaveProperty('thisPCStartingId');
      useStore.getState().setThisPCStartingId('x');
      useStore.getState().reset();
      expect(useStore.getState().pendingGreetingIds.size).toBe(0);
      expect(useStore.getState().thisPCStartingId).toBeNull();
    });

    it('upsertDevice adds a new device', () => {
      useStore.getState().upsertDevice(mockDevice);
      expect(useStore.getState().devices.size).toBe(1);
    });

    it('removeDevice removes a device', () => {
      useStore.getState().setDevices([mockDevice, mockDevice2]);
      useStore.getState().removeDevice('dev-1');
      expect(useStore.getState().devices.size).toBe(1);
      expect(useStore.getState().devices.has('dev-1')).toBe(false);
      expect(useStore.getState().devices.has('dev-2')).toBe(true);
    });

    it('removeDevice forgets the removed computer\'s sessions and unread count (K-317)', () => {
      useStore.getState().setDevices([mockDevice, mockDevice2]);
      useStore.getState().upsertSession({ ...mockSession, lastSeq: 3, readSeq: 1 });
      useStore.getState().upsertSession(mockSession2);
      expect(useStore.getState().unreadCount.get('sess-1')).toBe(1);
      useStore.getState().removeDevice('dev-1');
      expect(useStore.getState().sessions.has('sess-1')).toBe(false);
      expect(useStore.getState().unreadCount.has('sess-1')).toBe(false);
      expect(useStore.getState().sessions.has('sess-2')).toBe(true);
    });

    it('setDevices forgets sessions of a known computer missing from the list (K-317)', () => {
      useStore.getState().setDevices([mockDevice, mockDevice2]);
      useStore.getState().upsertSession(mockSession);
      useStore.getState().upsertSession(mockSession2);
      useStore.getState().setDraft('sess-1', 'half-typed reply');
      useStore.getState().setDevices([mockDevice2]);
      expect(useStore.getState().sessions.has('sess-1')).toBe(false);
      expect(useStore.getState().sessions.has('sess-2')).toBe(true);
      // No user action removed it: the unsent text is kept for when the computer returns.
      expect(useStore.getState().drafts.get('sess-1')).toBe('half-typed reply');
    });

    it('keeps a removed computer\'s drafts in storage, not only in memory (B8)', async () => {
      useStore.getState().setDevices([mockDevice, mockDevice2]);
      useStore.getState().upsertSession(mockSession);
      useStore.getState().setDraft('sess-1', 'half-typed reply');
      await Promise.resolve();
      useStore.getState().setDevices([mockDevice2]);
      await Promise.resolve();
      const stored = JSON.parse(localStorage.getItem('kraki-store')!).state.drafts.entries;
      expect(stored).toEqual([['sess-1', 'half-typed reply']]);
    });

    it('renameDevice renames the device and relabels its sessions', () => {
      useStore.getState().setDevices([mockDevice, mockDevice2]);
      useStore.getState().upsertSession({ id: 's1', deviceId: 'dev-1', deviceName: mockDevice.name, agent: 'copilot', state: 'idle', messageCount: 0 });
      useStore.getState().upsertSession({ id: 's2', deviceId: 'dev-2', deviceName: mockDevice2.name, agent: 'copilot', state: 'idle', messageCount: 0 });
      useStore.getState().renameDevice('dev-1', 'Work laptop', mockDevice.name);
      expect(useStore.getState().devices.get('dev-1')).toMatchObject({ name: 'Work laptop', defaultName: mockDevice.name });
      expect(useStore.getState().sessions.get('s1')?.deviceName).toBe('Work laptop');
      expect(useStore.getState().sessions.get('s2')?.deviceName).toBe(mockDevice2.name);

      useStore.getState().renameDevice('dev-1', mockDevice.name);
      expect(useStore.getState().devices.get('dev-1')).toEqual(mockDevice);
      expect(useStore.getState().sessions.get('s1')?.deviceName).toBe(mockDevice.name);
    });

    it('setDevices and upsertDevice relabel sessions renamed while this app was offline', () => {
      useStore.getState().upsertSession({ id: 's1', deviceId: 'dev-1', deviceName: mockDevice.name, agent: 'copilot', state: 'idle', messageCount: 0 });
      useStore.getState().upsertSession({ id: 's2', deviceId: 'dev-2', deviceName: mockDevice2.name, agent: 'copilot', state: 'idle', messageCount: 0 });
      useStore.getState().setDevices([{ ...mockDevice, name: 'Work laptop', defaultName: mockDevice.name }, mockDevice2]);
      expect(useStore.getState().sessions.get('s1')?.deviceName).toBe('Work laptop');
      expect(useStore.getState().sessions.get('s2')?.deviceName).toBe(mockDevice2.name);

      useStore.getState().upsertDevice({ ...mockDevice2, name: 'Build box', defaultName: mockDevice2.name });
      expect(useStore.getState().sessions.get('s2')?.deviceName).toBe('Build box');
      expect(useStore.getState().sessions.get('s1')?.deviceName).toBe('Work laptop');
    });

    it('setDeviceOnline toggles online status', () => {
      useStore.getState().setDevices([mockDevice]);
      useStore.getState().setDeviceOnline('dev-1', false);
      expect(useStore.getState().devices.get('dev-1')?.online).toBe(false);

      useStore.getState().setDeviceOnline('dev-1', true);
      expect(useStore.getState().devices.get('dev-1')?.online).toBe(true);
    });

    it('setDeviceOnline is no-op for unknown device', () => {
      useStore.getState().setDevices([mockDevice]);
      useStore.getState().setDeviceOnline('dev-unknown', false);
      expect(useStore.getState().devices.size).toBe(1);
      expect(useStore.getState().devices.get('dev-1')?.online).toBe(true);
    });
  });

  describe('messages', () => {
    it('appendMessage adds message to session', () => {
      useStore.getState().appendMessage('sess-1', mockMessage);
      const msgs = useStore.getState().messages.get('sess-1');
      expect(msgs).toHaveLength(1);
      expect(msgs![0]).toEqual(mockMessage);
    });

    it('appendMessage creates new array for new session', () => {
      expect(useStore.getState().messages.has('sess-new')).toBe(false);
      useStore.getState().appendMessage('sess-new', mockMessage);
      expect(useStore.getState().messages.has('sess-new')).toBe(true);
      expect(useStore.getState().messages.get('sess-new')).toHaveLength(1);
    });

    it('appendMessage appends to existing messages', () => {
      useStore.getState().appendMessage('sess-1', mockMessage);
      const msg2 = { ...mockMessage, seq: 2 };
      useStore.getState().appendMessage('sess-1', msg2);
      expect(useStore.getState().messages.get('sess-1')).toHaveLength(2);
    });

    it('messages for different sessions are independent', () => {
      useStore.getState().appendMessage('sess-1', mockMessage);
      useStore.getState().appendMessage('sess-2', { ...mockMessage, sessionId: 'sess-2' } as ChatMessage);
      expect(useStore.getState().messages.get('sess-1')).toHaveLength(1);
      expect(useStore.getState().messages.get('sess-2')).toHaveLength(1);
    });

    it('appendMessage dedups by [type, seq] when seq > 0 (defends against relay re-broadcasts)', () => {
      useStore.getState().appendMessage('sess-1', mockMessage);
      const updated = { ...mockMessage, payload: { content: 'updated content' } } as ChatMessage;
      useStore.getState().appendMessage('sess-1', updated);
      const msgs = useStore.getState().messages.get('sess-1');
      expect(msgs).toHaveLength(1);
      expect((msgs![0] as typeof mockMessage).payload.content).toBe('updated content');
    });

    it('range batches replace a stale transient row at the same session seq', () => {
      useStore.getState().appendMessage('sess-1', {
        type: 'active',
        deviceId: 'dev-1',
        seq: 495,
        timestamp: '',
        sessionId: 'sess-1',
        payload: {},
      } as ChatMessage);

      useStore.getState().prependMessages('sess-1', [{
        type: 'agent_message',
        deviceId: 'dev-1',
        seq: 495,
        timestamp: '',
        sessionId: 'sess-1',
        payload: { content: 'recovered reply' },
      } as ChatMessage]);

      const messages = useStore.getState().messages.get('sess-1');
      expect(messages).toHaveLength(1);
      expect(messages?.[0].type).toBe('agent_message');
      expect(messages?.[0] && 'payload' in messages[0] ? messages[0].payload : undefined).toMatchObject({
        content: 'recovered reply',
      });
    });

    it('appendMessage does NOT dedup pending_input (seq=0)', () => {
      const pendingA = {
        type: 'pending_input' as const,
        id: 'cid-a',
        clientId: 'cid-a',
        sessionId: 'sess-1',
        text: 'first',
        timestamp: new Date().toISOString(),
      };
      const pendingB = { ...pendingA, id: 'cid-b', clientId: 'cid-b', text: 'second' };
      useStore.getState().appendMessage('sess-1', pendingA);
      useStore.getState().appendMessage('sess-1', pendingB);
      const msgs = useStore.getState().messages.get('sess-1');
      expect(msgs).toHaveLength(2);
    });
  });

  describe('server-owned cards', () => {
    it('applyCardMessage accumulates content', () => {
      useStore.getState().applyCardMessage('sess-1', 'Hello ');
      useStore.getState().applyCardMessage('sess-1', 'world');
      expect(useStore.getState().cards.get('sess-1')?.text).toBe('Hello world');
    });

    it('applyCardMessage reset replaces content', () => {
      useStore.getState().applyCardMessage('sess-1', 'old');
      useStore.getState().applyCardMessage('sess-1', 'new', true);
      expect(useStore.getState().cards.get('sess-1')?.text).toBe('new');
    });

    it('setCardAction preserves text', () => {
      useStore.getState().applyCardMessage('sess-1', 'working');
      useStore.getState().setCardAction('sess-1', mockPermissionAction);
      const card = useStore.getState().cards.get('sess-1');
      expect(card?.text).toBe('working');
      expect(card?.action).toEqual(mockPermissionAction);
    });

    it('setCardAction creates a card if needed', () => {
      useStore.getState().setCardAction('sess-new', mockToolAction);
      expect(useStore.getState().cards.get('sess-new')).toEqual({ text: '', action: mockToolAction });
    });

    it('clearCard removes a card', () => {
      useStore.getState().applyCardMessage('sess-1', 'some content');
      useStore.getState().clearCard('sess-1');
      expect(useStore.getState().cards.has('sess-1')).toBe(false);
    });

    it('keeps a subscription hold across card updates and replacement until a new snapshot releases it', () => {
      const store = useStore.getState();
      store.holdCard('sess-1', 100);
      store.applyCardMessage('sess-1', 'draft');
      store.setCardAction('sess-1', mockToolAction);
      store.clearCard('sess-1');
      store.applyCardMessage('sess-1', 'new draft');
      expect(useStore.getState().cardHoldUntil.get('sess-1')).toBe(100);
      store.holdCard('sess-1', 0);
      expect(useStore.getState().cardHoldUntil.has('sess-1')).toBe(false);
    });

    it('tracks authoritative history coverage monotonically without changing unread cursors', () => {
      const store = useStore.getState();
      store.upsertSession({ ...mockSession, lastSeq: 9, readSeq: 2 });
      store.markHistoryCaughtUp('sess-1', 9);
      store.markHistoryCaughtUp('sess-1', 2);
      expect(useStore.getState().historyCaughtUpThrough.get('sess-1')).toBe(9);
      expect(useStore.getState().sessions.get('sess-1')).toMatchObject({ lastSeq: 9, readSeq: 2 });
    });

    it.each(['removeSession', 'clearTransientState', 'reset'] as const)('%s clears subscription card holds', (action) => {
      useStore.getState().holdCard('sess-1', 100);
      useStore.getState().markHistoryCaughtUp('sess-1', 9);
      if (action === 'removeSession') useStore.getState().removeSession('sess-1');
      else useStore.getState()[action]();
      expect(useStore.getState().cardHoldUntil.has('sess-1')).toBe(false);
      expect(useStore.getState().historyCaughtUpThrough.has('sess-1')).toBe(false);
    });

    it('does not persist subscription card holds', () => {
      useStore.getState().holdCard('sess-1', 100);
      useStore.getState().markHistoryCaughtUp('sess-1', 9);
      const persisted = JSON.parse(localStorage.getItem('kraki-store')!);
      expect(persisted.state).not.toHaveProperty('cardHoldUntil');
      expect(persisted.state).not.toHaveProperty('historyCaughtUpThrough');
    });

    it('clearCard is safe for non-existing session', () => {
      useStore.getState().clearCard('sess-nonexistent');
      expect(useStore.getState().cards.has('sess-nonexistent')).toBe(false);
    });

    it('runtime status is independent from the card and cleared with session removal', () => {
      useStore.getState().setSessions([mockSession]);
      useStore.getState().setCardAction('sess-1', mockToolAction);
      useStore.getState().setRuntimeStatus('sess-1', { status: 'compacting', reason: 'overflow' });
      expect(useStore.getState().runtimeStatuses.get('sess-1')).toEqual({
        status: 'compacting', reason: 'overflow',
      });
      expect(useStore.getState().cards.get('sess-1')?.action).toEqual(mockToolAction);

      useStore.getState().removeSession('sess-1');
      expect(useStore.getState().runtimeStatuses.has('sess-1')).toBe(false);
      expect(useStore.getState().cards.has('sess-1')).toBe(false);
    });

  });

  describe('reset', () => {
    it('resets all state to initial values', () => {
      // Populate everything
      useStore.getState().setStatus('connected');
      useStore.getState().setAuth('dev-1');
      useStore.getState().setSessions([mockSession]);
      useStore.getState().setDevices([mockDevice]);
      useStore.getState().appendMessage('sess-1', mockMessage);
      useStore.getState().applyCardMessage('sess-1', 'content');
      useStore.getState().setCardAction('sess-1', mockPermissionAction);
      useStore.getState().setSessionMode('sess-1', 'safe');

      // Reset
      useStore.getState().reset();

      const state = useStore.getState();
      expect(state.status).toBe('awaiting_login');
      expect(state.deviceId).toBeNull();
      expect(state.sessions.size).toBe(0);
      expect(state.devices.size).toBe(0);
      expect(state.messages.size).toBe(0);
      expect(state.cards.size).toBe(0);
      expect(state.runtimeStatuses.size).toBe(0);
      expect(state.sessionModes.size).toBe(0);
    });
  });

  describe('session modes', () => {
    it('defaults to empty map (auto is implicit)', () => {
      expect(useStore.getState().sessionModes.size).toBe(0);
    });

    it('setSessionMode stores a non-default mode', () => {
      useStore.getState().setSessionMode('sess-1', 'safe');
      expect(useStore.getState().sessionModes.get('sess-1')).toBe('safe');
    });

    it('setSessionMode removes entry when set to auto (default)', () => {
      useStore.getState().setSessionMode('sess-1', 'delegate');
      expect(useStore.getState().sessionModes.has('sess-1')).toBe(true);
      useStore.getState().setSessionMode('sess-1', 'auto');
      expect(useStore.getState().sessionModes.has('sess-1')).toBe(false);
    });

    it('setSessionMode preserves other sessions', () => {
      useStore.getState().setSessionMode('sess-1', 'safe');
      useStore.getState().setSessionMode('sess-2', 'safe');
      useStore.getState().setSessionMode('sess-1', 'auto');
      expect(useStore.getState().sessionModes.has('sess-1')).toBe(false);
      expect(useStore.getState().sessionModes.get('sess-2')).toBe('safe');
    });
  });
});

describe('live card: resolved permission', () => {
  const permission = { type: 'permission' as const, payload: { id: 'p1', toolName: 'bash', args: {}, description: 'Run bash', decision: 'approve' as const } };
  it('a cleared slot keeps the resolved permission until narration resumes', () => {
    useStore.getState().setCardAction('s', permission as never);
    useStore.getState().setCardAction('s', null);
    expect(useStore.getState().cards.get('s')?.action?.type).toBe('permission');
    useStore.getState().applyCardMessage('s', 'continuing', true);
    expect(useStore.getState().cards.get('s')?.action).toBeNull();
  });
  it('an undecided permission clears normally', () => {
    useStore.getState().setCardAction('s2', { ...permission, payload: { ...permission.payload, decision: undefined } } as never);
    useStore.getState().setCardAction('s2', null);
    expect(useStore.getState().cards.get('s2')?.action).toBeNull();
  });
});

describe('K-005: session titles are text or absent', () => {
  beforeEach(() => useStore.getState().reset());

  const bad = { id: 's-bad', deviceId: 'dev-1', deviceName: 'Mac', agent: 'pi', state: 'idle', messageCount: 0 } as const;

  it('upsertSession drops a title that is not text', () => {
    useStore.getState().upsertSession({ ...bad, title: 42, autoTitle: { x: 1 } } as unknown as SessionSummary);
    const stored = useStore.getState().sessions.get('s-bad');
    expect(stored?.title).toBeUndefined();
    expect(stored?.autoTitle).toBeUndefined();
  });

  it('a persisted snapshot with a non-text title is cleaned on rehydrate', async () => {
    localStorage.setItem('kraki-store', JSON.stringify({
      state: { sessions: { __type: 'Map', entries: [['s-bad', { ...bad, title: 42, autoTitle: 'Auto' }]] } },
      version: 0,
    }));
    await useStore.persist.rehydrate();
    const stored = useStore.getState().sessions.get('s-bad');
    expect(stored?.title).toBeUndefined();
    expect(stored?.autoTitle).toBe('Auto');
    localStorage.removeItem('kraki-store');
  });
});

describe('drafts across tabs (K-323)', () => {
  /** Another tab's persisted store, as its storage event delivers it. */
  function otherTabWrites(drafts: [string, string][]) {
    const stored = JSON.parse(localStorage.getItem('kraki-store') ?? '{"state":{},"version":0}');
    stored.state.drafts = { __type: 'Map', entries: drafts };
    const newValue = JSON.stringify(stored);
    localStorage.setItem('kraki-store', newValue);
    window.dispatchEvent(new StorageEvent('storage', { key: 'kraki-store', newValue, storageArea: localStorage }));
  }
  /** Writes are coalesced to the end of the task: let them land first. */
  const storedDrafts = async () => {
    await Promise.resolve();
    return JSON.parse(localStorage.getItem('kraki-store')!).state.drafts.entries;
  };

  it("keeps another tab's draft when this tab types one", async () => {
    otherTabWrites([['sess-a', 'draft in tab A']]);
    expect(useStore.getState().drafts.get('sess-a')).toBe('draft in tab A');
    useStore.getState().setDraft('sess-b', 'draft in tab B');
    expect(await storedDrafts()).toEqual([['sess-a', 'draft in tab A'], ['sess-b', 'draft in tab B']]);
  });

  it("follows another tab's sent (cleared) draft and does not echo the write", async () => {
    useStore.getState().setDraft('sess-a', 'typed');
    await Promise.resolve();
    const write = vi.spyOn(Storage.prototype, 'setItem');
    otherTabWrites([]);
    expect(useStore.getState().drafts.size).toBe(0);
    // Only the other tab's own write: this tab does not write back over it.
    expect(write).toHaveBeenCalledTimes(1);
    write.mockRestore();
    expect(await storedDrafts()).toEqual([]);
  });

  it("never takes characters out of the draft this tab is typing", () => {
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    try {
      useStore.getState().setActiveSessionId('sess-x');
      useStore.getState().setDraft('sess-x', 'hello');
      // A background tab's write that crossed this tab's last keystrokes.
      otherTabWrites([['sess-x', 'hel'], ['sess-y', 'b']]);
      expect(useStore.getState().drafts.get('sess-x')).toBe('hello');
      expect(useStore.getState().drafts.get('sess-y')).toBe('b');
    } finally { focus.mockRestore(); }
  });

  it("a write keeps drafts stored by another tab even when their event never arrived", async () => {
    // Another tab stored a draft; this tab (frozen, say) never saw the event.
    const stored = JSON.parse(localStorage.getItem('kraki-store') ?? '{"state":{},"version":0}');
    stored.state.drafts = { __type: 'Map', entries: [['sess-y', 'b']] };
    localStorage.setItem('kraki-store', JSON.stringify(stored));
    useStore.getState().setDraft('sess-x', 'a');
    expect(await storedDrafts()).toEqual([['sess-y', 'b'], ['sess-x', 'a']]);
    // Nor does another persisted change carry this tab's stale copy of them.
    stored.state.drafts = { __type: 'Map', entries: [['sess-y', 'bc'], ['sess-x', 'a']] };
    localStorage.setItem('kraki-store', JSON.stringify(stored));
    useStore.getState().togglePin('sess-z');
    expect(await storedDrafts()).toEqual([['sess-y', 'bc'], ['sess-x', 'a']]);
    useStore.getState().setDraft('sess-x', '');
    expect(await storedDrafts()).toEqual([['sess-y', 'bc']]);
  });

  it('signing out clears every stored draft', async () => {
    otherTabWrites([['sess-y', 'b']]);
    useStore.getState().setDraft('sess-x', 'a');
    useStore.getState().reset();
    expect(await storedDrafts()).toEqual([]);
  });

  it('ignores other keys and unreadable values', () => {
    useStore.getState().setDraft('sess-a', 'typed');
    window.dispatchEvent(new StorageEvent('storage', { key: 'other', newValue: '{}', storageArea: localStorage }));
    window.dispatchEvent(new StorageEvent('storage', { key: 'kraki-store', newValue: 'not json', storageArea: localStorage }));
    expect(useStore.getState().drafts.get('sess-a')).toBe('typed');
  });
});
