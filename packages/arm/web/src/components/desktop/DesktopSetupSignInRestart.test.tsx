/**
 * Review of #701:
 * P2-3 — a sign-in from the window changes the built-in Kraki's sign-in, but
 *   the background Kraki kept the old one until it restarted. "Sign in again"
 *   never restarted it, and Kraki run from the command line was never
 *   mentioned.
 * P2-4 — the 3 s state poll could see the new sign-in before the sign-in had
 *   finished, connect, close the page and so cancel that sign-in.
 */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { BuiltInBridge, BuiltInState, DesktopCredentials } from '../../lib/desktop';

const STATE: BuiltInState = {
  available: true, version: '0.39.1', configured: true, signedIn: false, deviceName: 'ALEX-PC', deviceId: 'dev_pc',
  relay: 'wss://relay.kraki.chat', owned: true, running: true, relayState: 'connected', cliDaemon: false, cliLogin: false,
  authMethod: 'github_token',
};

/** A bridge whose state and sign-in tests change, with a sign-in that
 *  finishes when the test says so. */
function bridge(initial: BuiltInState, creds: DesktopCredentials | null) {
  const live = { state: initial, creds };
  let finish: (result: { ok: boolean }) => void = () => {};
  const b: BuiltInBridge = {
    state: vi.fn(async () => live.state),
    checkAgents: async () => ({ ok: true }),
    setup: vi.fn(() => new Promise<{ ok: boolean }>((resolve) => { finish = resolve; })),
    cancelSetup: vi.fn(), showSignInWindow: vi.fn(),
    connectPhone: async () => ({ ok: false }), enable: async () => ({ ok: true }), disable: async () => ({ ok: true }),
    restart: vi.fn(async () => ({ ok: true })), credentials: () => live.creds, openLogs: vi.fn(),
  };
  return { b, live, finish: (ok: boolean) => act(async () => { finish({ ok }); await Promise.resolve(); }) };
}

/** A fresh module per test: the page remembers across mounts that it tried
 *  the built-in Kraki's sign-in. */
async function load(b: BuiltInBridge, live: { creds: DesktopCredentials | null }) {
  vi.resetModules();
  const { DesktopSetup } = await import('./DesktopSetup');
  const { wsClient } = await import('../../lib/ws-client');
  const desktopLib = await import('../../lib/desktop');
  const connect = vi.spyOn(wsClient, 'connectWithDesktopCredentials').mockImplementation(() => live.creds !== null);
  render(<DesktopSetup builtIn={b} />);
  return { connect, desktopLib };
}

const NEW: DesktopCredentials = { relay: 'wss://relay.kraki.chat', token: 'gho_new', method: 'github_token' };

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('kraki-desktop.introShown', '1');
  localStorage.setItem('kraki-desktop.role', 'runsAgents');
  vi.useFakeTimers({ shouldAdvanceTime: true });
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

it('the poll seeing the new sign-in mid sign-in neither connects nor cancels it; the window connects once the PC restarted', async () => {
  const { b, live, finish } = bridge(STATE, null);
  const { connect } = await load(b, live);
  fireEvent.click(await screen.findByTestId('desktop-setup-signin'));
  expect(b.setup).toHaveBeenCalledTimes(1);
  const connectsBefore = connect.mock.calls.length;
  // The CLI saved the new sign-in; the sign-in itself has not finished.
  live.creds = NEW;
  live.state = { ...STATE, signedIn: true };
  await act(async () => { await vi.advanceTimersByTimeAsync(3100); });
  expect(b.state).toHaveBeenCalledTimes(2);
  expect(connect).toHaveBeenCalledTimes(connectsBefore);
  expect(b.cancelSetup).not.toHaveBeenCalled();
  expect(screen.queryByTestId('desktop-setup-signin')).toBeNull();
  await finish(true);
  await act(async () => {});
  expect(b.restart).toHaveBeenCalledTimes(1);
  expect(connect).toHaveBeenCalledTimes(connectsBefore + 1);
  expect(connect.mock.results.at(-1)?.value).toBe(true);
});

it('"Sign in again" restarts the Kraki this app runs, then connects', async () => {
  localStorage.setItem('kraki-desktop.owner', 'builtIn');
  localStorage.setItem('kraki-desktop.signedOut', '1');
  const { b, live, finish } = bridge(STATE, { relay: 'wss://relay.kraki.chat', token: 'gho_old', method: 'github_token' });
  const { connect, desktopLib } = await load(b, live);
  expect(desktopLib.isDesktopSignedOut()).toBe(true);
  fireEvent.click(await screen.findByTestId('desktop-setup-signin'));
  expect(b.setup).toHaveBeenCalledWith({ forceLogin: true, useCode: false }, expect.any(Function));
  live.creds = NEW;
  await finish(true);
  await act(async () => {});
  expect(b.restart).toHaveBeenCalledTimes(1);
  expect(connect).toHaveBeenCalledTimes(1);
  // Restarted before connecting: the PC and the window sign in the same way.
  expect((b.restart as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]).toBeLessThan(connect.mock.invocationCallOrder[0]);
});

it('a sign-in that changed nothing restarts nothing', async () => {
  localStorage.setItem('kraki-desktop.signedOut', '1');
  const same = { relay: 'wss://relay.kraki.chat', token: 'gho_same', method: 'github_token' as const };
  const { b, live, finish } = bridge(STATE, same);
  const { connect } = await load(b, live);
  fireEvent.click(await screen.findByTestId('desktop-setup-signin'));
  await finish(true);
  await act(async () => {});
  expect(b.restart).not.toHaveBeenCalled();
  expect(connect).toHaveBeenCalledTimes(1);
});

it('Kraki run from the command line: says to run `kraki restart` before the window connects', async () => {
  localStorage.setItem('kraki-desktop.owner', 'external');
  localStorage.setItem('kraki-desktop.signedOut', '1');
  const cli = { ...STATE, owned: false, running: true, cliDaemon: true };
  const { b, live, finish } = bridge(cli, { relay: 'wss://relay.kraki.chat', token: 'gho_old', method: 'github_token' });
  const { connect } = await load(b, live);
  fireEvent.click(await screen.findByTestId('desktop-setup-signin'));
  live.creds = NEW;
  await finish(true);
  await act(async () => {});
  expect(b.restart).not.toHaveBeenCalled();
  expect(screen.getByText('Restart Kraki in your terminal')).toBeInTheDocument();
  expect(screen.getByTestId('desktop-restart-cli').closest('.ds-step')?.textContent).toContain('Run `kraki restart` in a terminal');
  // The poll must not take the page away before the user read it.
  await act(async () => { await vi.advanceTimersByTimeAsync(3100); });
  expect(connect).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Continue'));
  await act(async () => {});
  expect(connect).toHaveBeenCalledTimes(1);
});
