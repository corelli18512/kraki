import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BuiltInBridge, BuiltInState } from '../../lib/desktop';

const offline: BuiltInState = {
  available: true, version: '1', configured: true, signedIn: true, deviceName: 'PC', deviceId: 'dev_1', relay: 'wss://r',
  owned: true, running: false, relayState: null, cliDaemon: false, cliLogin: false,
};

function bridge(state: () => Promise<BuiltInState>, enable = vi.fn(async () => ({ ok: true }))): BuiltInBridge {
  return {
    state,
    checkAgents: async () => ({ ok: true }),
    setup: () => new Promise(() => {}),
    cancelSetup: () => {},
    connectPhone: async () => ({ ok: false }),
    enable,
    disable: async () => ({ ok: true }),
    restart: async () => ({ ok: true }),
    credentials: () => null,
    openLogs: () => {},
  };
}

// QA 2026-12 p2 F1/F3 (Kraki for Windows on a busy PC).
describe('Kraki for Windows setup: the state poll', () => {
  // DesktopSetup remembers a credentials attempt per page load: a fresh module each test.
  let DesktopSetup: typeof import('./DesktopSetup').DesktopSetup;
  beforeEach(async () => {
    vi.resetModules();
    ({ DesktopSetup } = await import('./DesktopSetup'));
    localStorage.clear();
    localStorage.setItem('kraki-desktop.introShown', '1');
    localStorage.setItem('kraki-desktop.role', 'runsAgents');
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  it('asks again only after the last check answered', async () => {
    let checks = 0;
    // Each check takes 10 s, as `kraki status` did on the tester's PC.
    const state = () => { checks++; return new Promise<BuiltInState>((r) => setTimeout(() => r({ ...offline, running: true }), 10_000)); };
    render(<DesktopSetup builtIn={bridge(state)} />);
    for (let i = 0; i < 30; i++) await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    // 30 s: checks at 0, 13 and 26 s; a 3 s interval asked 11 times.
    expect(checks).toBe(3);
  });

  it('does not bring online a PC the user took offline', async () => {
    const enable = vi.fn(async () => ({ ok: true }));
    render(<DesktopSetup builtIn={bridge(async () => ({ ...offline, offlineByUser: true }), enable)} />);
    for (let i = 0; i < 10; i++) await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(enable).not.toHaveBeenCalled();
  });

  it('still brings this PC online when the user did not take it offline', async () => {
    const enable = vi.fn(async () => ({ ok: true }));
    render(<DesktopSetup builtIn={bridge(async () => offline, enable)} />);
    for (let i = 0; i < 5; i++) await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(enable).toHaveBeenCalled();
  });
});
