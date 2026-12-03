import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useStore } from '../hooks/useStore';
import type { BuiltInBridge, BuiltInState } from './desktop';
import { RELAY_DOWN_GRACE_MS, THIS_PC_POLL_MS, nextThisPCPresence, thisPCComingOnline, thisPCOfflineByUserId, watchThisPCPresence } from './this-pc-presence';

const base: BuiltInState = {
  available: true, version: '1', configured: true, signedIn: true, deviceName: 'PC', deviceId: 'pc',
  relay: 'wss://r', owned: true, running: true, relayState: 'connected', cliDaemon: false, cliLogin: false,
};

beforeEach(() => { useStore.getState().reset(); });
afterEach(() => { vi.useRealTimers(); });

// Kraki for Windows: this PC's sessions read "starting" while its service
// goes online, with the Mac's rules (TentacleCLIManager.isComingOnline).
describe('this PC coming online', () => {
  it('starting while the shell starts it or it is not on the relay yet, within the grace', () => {
    expect(thisPCComingOnline({ running: false, relayState: null, transition: 'starting' }, null, 0)).toBe(true);
    expect(thisPCComingOnline({ running: true, relayState: 'connecting' }, 0, RELAY_DOWN_GRACE_MS - 1)).toBe(true);
    expect(thisPCComingOnline({ running: true, relayState: 'connecting' }, 0, RELAY_DOWN_GRACE_MS)).toBe(false);
    expect(thisPCComingOnline({ running: true, relayState: 'connected' }, null, 0)).toBe(false);
    expect(thisPCComingOnline({ running: true, relayState: null }, null, 0)).toBe(false); // older daemons
    expect(thisPCComingOnline({ running: false, relayState: null }, null, 0)).toBe(false); // stopped / failed
    expect(thisPCComingOnline({ running: false, relayState: null, transition: 'stopping' }, null, 0)).toBe(false);
  });

  it('counts off-relay time from the first poll that saw it and resets once connected', () => {
    let next = nextThisPCPresence({ ...base, relayState: 'connecting' }, null, 1000);
    expect(next).toEqual({ downSince: 1000, startingId: 'pc' });
    next = nextThisPCPresence({ ...base, relayState: 'authenticating' }, next.downSince, 1000 + RELAY_DOWN_GRACE_MS);
    expect(next).toEqual({ downSince: 1000, startingId: null }); // past the grace: offline
    expect(nextThisPCPresence({ ...base }, next.downSince, 20_000)).toEqual({ downSince: null, startingId: null });
    expect(nextThisPCPresence(null, 5, 6)).toEqual({ downSince: null, startingId: null });
    expect(nextThisPCPresence({ ...base, deviceId: null, relayState: 'connecting' }, null, 0).startingId).toBeNull();
  });

  it('keeps thisPCStartingId in the store while the shell is polled, and clears it when stopped', async () => {
    vi.useFakeTimers();
    let state: BuiltInState & { transition?: 'starting' | null } = { ...base, running: false, relayState: null, transition: 'starting' };
    const builtIn = { state: vi.fn(async () => state) } as unknown as BuiltInBridge;
    const stop = watchThisPCPresence(builtIn, THIS_PC_POLL_MS, () => Date.now());
    await vi.advanceTimersByTimeAsync(0);
    expect(useStore.getState().thisPCStartingId).toBe('pc');
    state = { ...base, relayState: 'connected', transition: null };
    await vi.advanceTimersByTimeAsync(THIS_PC_POLL_MS);
    expect(useStore.getState().thisPCStartingId).toBeNull();
    state = { ...base, relayState: 'connecting' };
    await vi.advanceTimersByTimeAsync(THIS_PC_POLL_MS);
    expect(useStore.getState().thisPCStartingId).toBe('pc');
    // Stayed off the relay past the grace (seen at the next poll): offline.
    await vi.advanceTimersByTimeAsync(RELAY_DOWN_GRACE_MS + THIS_PC_POLL_MS);
    expect(useStore.getState().thisPCStartingId).toBeNull();
    stop();
    expect(useStore.getState().thisPCStartingId).toBeNull();
  });
});

// QA win-retest N3: the composer offers "Bring This PC Online" while the
// user has this PC taken offline.
describe('this PC taken offline by the user', () => {
  it('only while owned, offline by the user, not running and not going online', () => {
    const off = { ...base, running: false, relayState: null, offlineByUser: true };
    expect(thisPCOfflineByUserId(off)).toBe('pc');
    expect(thisPCOfflineByUserId({ ...off, offlineByUser: false })).toBeNull();
    expect(thisPCOfflineByUserId({ ...off, offlineByUser: undefined })).toBeNull(); // older shells
    expect(thisPCOfflineByUserId({ ...off, owned: false })).toBeNull();
    expect(thisPCOfflineByUserId({ ...off, running: true })).toBeNull();
    expect(thisPCOfflineByUserId({ ...off, transition: 'starting' })).toBeNull();
    expect(thisPCOfflineByUserId(null)).toBeNull();
  });

  it('keeps thisPCOfflineByUserId in the store while polled, and clears it when stopped', async () => {
    vi.useFakeTimers();
    let state: BuiltInState & { transition?: 'starting' | null } = { ...base, running: false, relayState: null, offlineByUser: true };
    const builtIn = { state: vi.fn(async () => state) } as unknown as BuiltInBridge;
    const stop = watchThisPCPresence(builtIn, THIS_PC_POLL_MS, () => Date.now());
    await vi.advanceTimersByTimeAsync(0);
    expect(useStore.getState().thisPCOfflineByUserId).toBe('pc');
    state = { ...state, offlineByUser: false, transition: 'starting' };
    await vi.advanceTimersByTimeAsync(THIS_PC_POLL_MS);
    expect(useStore.getState().thisPCOfflineByUserId).toBeNull();
    state = { ...state, offlineByUser: true, transition: null };
    await vi.advanceTimersByTimeAsync(THIS_PC_POLL_MS);
    expect(useStore.getState().thisPCOfflineByUserId).toBe('pc');
    stop();
    expect(useStore.getState().thisPCOfflineByUserId).toBeNull();
  });
});
