/**
 * QA f1 #2: Kraki for Windows sat on "Connecting…" for 40 minutes when the
 * built-in Kraki was signed in a way the window could not use, with no word
 * on why and no Copy Diagnostics. QA f1 #3: "Sign in with a code instead"
 * showed only after a failed attempt.
 */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CONNECT_TIMEOUT_MS, DesktopSetup } from './DesktopSetup';
import { wsClient } from '../../lib/ws-client';
import type { BuiltInBridge, BuiltInState } from '../../lib/desktop';

const SIGNED_IN: BuiltInState = {
  available: true, version: '0.39.1', configured: true, signedIn: false, deviceName: 'ALEX-PC', deviceId: 'dev_pc',
  relay: 'wss://relay.kraki.chat', owned: true, running: true, relayState: 'connected', cliDaemon: false, cliLogin: false,
  authMethod: 'github_token',
};

function bridge(state: BuiltInState): BuiltInBridge {
  return {
    state: async () => state,
    checkAgents: async () => ({ ok: true }),
    setup: vi.fn(() => new Promise(() => {})),
    cancelSetup: vi.fn(), showSignInWindow: vi.fn(),
    connectPhone: async () => ({ ok: false }), enable: async () => ({ ok: true }), disable: async () => ({ ok: true }),
    restart: vi.fn(async () => ({ ok: true })), credentials: () => null, openLogs: vi.fn(),
  };
}

let copied: string[] = [];
beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('kraki-desktop.introShown', '1');
  localStorage.setItem('kraki-desktop.role', 'runsAgents');
  copied = [];
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true, value: { writeText: vi.fn(async (text: string) => { copied.push(text); }) },
  });
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

it('"Sign in with a code instead" shows from the start, before any attempt fails', async () => {
  const b = bridge({ ...SIGNED_IN, configured: false, owned: false, running: false, authMethod: null });
  render(<DesktopSetup builtIn={b} />);
  await screen.findByText('Sign in with GitHub');
  fireEvent.click(screen.getByText('Sign in with a code instead'));
  expect(b.setup).toHaveBeenCalledWith({ forceLogin: false, useCode: true }, expect.any(Function));
});

it('a built-in Kraki the window cannot sign in with says why, offers sign-in and Copy Diagnostics — not "Connecting…"', async () => {
  const b = bridge(SIGNED_IN);
  render(<DesktopSetup builtIn={b} />);
  expect(await screen.findByText('Sign in to use this window')).toBeInTheDocument();
  expect(screen.getByText(/its GitHub sign-in isn't saved on this PC/)).toBeInTheDocument();
  expect(screen.queryByText('Connecting…')).toBeNull();
  expect(screen.getByTestId('desktop-setup-signin')).toBeInTheDocument();
  expect(screen.getByTestId('desktop-setup-use-code')).toBeInTheDocument();
  fireEvent.click(screen.getByTestId('desktop-copy-diagnostics'));
  await act(async () => {});
  expect(screen.getByText('Diagnostics copied')).toBeInTheDocument();
  expect(copied[0]).toContain('Waiting for: a sign-in this window can use');
  expect(copied[0]).toContain('Built-in Kraki sign-in: github_token');
  expect(copied[0]).toContain('Window sign-in: none');
  expect(copied[0]).toContain('Relay: relay.kraki.chat');
  // Signing in from here signs in the built-in Kraki (forced: it has a config).
  fireEvent.click(screen.getByTestId('desktop-setup-signin'));
  expect(b.setup).toHaveBeenCalledWith({ forceLogin: true, useCode: false }, expect.any(Function));
});

it('names a sign-in method the window cannot use', async () => {
  render(<DesktopSetup builtIn={bridge({ ...SIGNED_IN, authMethod: 'challenge' })} />);
  expect(await screen.findByText(/signs in with a method this window can't use \(challenge\)/)).toBeInTheDocument();
});

// Connects (mocked), which marks the built-in Kraki's sign-in as tried for
// later mounts in this module: keep it after the tests that never connect.
it('"Connecting…" turns into an explanation with Try Again, Show Logs and Copy Diagnostics after a timeout', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const connect = vi.spyOn(wsClient, 'connectWithDesktopCredentials').mockReturnValue(true);
  const b = bridge({ ...SIGNED_IN, signedIn: true });
  render(<DesktopSetup builtIn={b} />);
  expect(await screen.findByText('Connecting…')).toBeInTheDocument();
  expect(connect).toHaveBeenCalledTimes(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(CONNECT_TIMEOUT_MS - 1000); });
  expect(screen.queryByTestId('desktop-connect-timeout')).toBeNull();
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(screen.getByText('Still connecting')).toBeInTheDocument();
  fireEvent.click(screen.getByText('Show Logs'));
  expect(b.openLogs).toHaveBeenCalled();
  fireEvent.click(screen.getByTestId('desktop-copy-diagnostics'));
  await act(async () => {});
  expect(copied[0]).toContain('Waiting for: the relay connection');
  fireEvent.click(screen.getByText('Try Again'));
  await act(async () => {});
  expect(connect).toHaveBeenCalledTimes(2);
  expect(screen.getByText('Connecting…')).toBeInTheDocument();
});

it('diagnostics name the window\'s sign-in method, never its key', async () => {
  vi.resetModules();
  (window as unknown as { krakiDesktop?: unknown }).krakiDesktop = {
    version: '0.1.15', builtIn: { credentials: () => ({ relay: 'wss://relay.example', token: 'secret-api-key', method: 'apikey' }) },
  };
  try {
    const { setupDiagnostics } = await import('./DesktopSetup');
    const text = setupDiagnostics({ ...SIGNED_IN, authMethod: 'apikey' }, 'connection');
    expect(text).toContain('Kraki Windows: 0.1.15');
    expect(text).toContain('Window sign-in: apikey');
    expect(text).not.toContain('secret-api-key');
  } finally {
    delete (window as unknown as { krakiDesktop?: unknown }).krakiDesktop;
  }
});
