import { test, expect, type Page } from '@playwright/test';
import { MockRelayServer } from './helpers/mock-ws-server';

// QA f1 #2: Kraki for Windows sat on "Connecting…" forever when its built-in
// Kraki was signed in with an API key (or had no GitHub sign-in saved). The
// window now signs in with the API key, and otherwise says why it cannot,
// with a way forward and Copy Diagnostics.

/** Kraki for Windows' bridge over a set-up, running built-in Kraki. */
async function mockDesktop(page: Page, opts: { relay: string; authMethod: string; credentials: unknown }) {
  await page.addInitScript(({ relay, authMethod, credentials }) => {
    localStorage.setItem('kraki-desktop.introShown', '1');
    localStorage.setItem('kraki-desktop.role', 'runsAgents');
    localStorage.setItem('kraki-desktop.owner', 'builtIn');
    const noop = () => {};
    (window as unknown as { krakiDesktop: unknown }).krakiDesktop = {
      platform: 'win32', deviceName: 'ALEX-PC', version: '0.1.15', oauthRedirectOrigin: 'http://localhost',
      notify: noop, setBadge: noop, setNeedsYou: noop, setLanguage: noop, onOpenSession: () => noop,
      builtIn: {
        state: async () => ({
          available: true, version: '0.39.1', configured: true, signedIn: false, deviceName: 'ALEX-PC', deviceId: 'dev_pc',
          relay, owned: true, running: true, relayState: 'connected', cliDaemon: false, cliLogin: false, authMethod,
        }),
        credentials: () => credentials,
        checkAgents: async () => ({ ok: true }), setup: () => new Promise(noop), cancelSetup: noop,
        connectPhone: async () => ({ ok: false }), enable: async () => ({ ok: true }), disable: async () => ({ ok: true }),
        restart: async () => ({ ok: true }), openLogs: noop,
      },
    };
  }, opts);
}

test.describe('Kraki for Windows: the built-in Kraki\'s sign-in', () => {
  let server: MockRelayServer;
  test.beforeEach(async () => { server = await MockRelayServer.create(); });
  test.afterEach(async () => { await server.close(); });

  test('an API-key PC: the window signs in with the same key and leaves setup', async ({ page }) => {
    await page.setViewportSize({ width: 1100, height: 700 });
    await mockDesktop(page, { relay: server.url, authMethod: 'apikey', credentials: { relay: server.url, token: 'relay-key', method: 'apikey' } });
    const auth = server.waitForConnection().then(async (ws) => ({ ws, msg: await server.waitForMessage(ws) }));
    await page.goto('/');
    const { ws, msg } = await auth;
    expect(msg.type).toBe('auth');
    expect(msg.auth).toEqual({ method: 'apikey', key: 'relay-key' });
    server.sendAuthOk(ws, { devices: [] });
    await expect(page.getByTestId('desktop-setup')).toHaveCount(0);
    await expect(page.getByText('Connecting…')).toHaveCount(0);
  });

  // Review of #701 (P2-1): the window's own "Connecting…" is the dashboard's
  // (setup is gone once it has a sign-in), so the timeout belongs there.
  test('auth sent, no auth_ok for 20 s: the window says it is still connecting, with Try Again, Show Logs and Copy Diagnostics', async ({ page, context }) => {
    test.setTimeout(90_000);
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.setViewportSize({ width: 1100, height: 700 });
    await mockDesktop(page, { relay: server.url, authMethod: 'github_token', credentials: { relay: server.url, token: 'gho_pc', method: 'github_token' } });
    const first = server.waitForConnection().then(async (ws) => ({ ws, msg: await server.waitForMessage(ws) }));
    await page.goto('/');
    const { msg } = await first;
    expect(msg.type).toBe('auth');
    // The relay never answers.
    await expect(page.getByTestId('desktop-setup')).toHaveCount(0);
    await expect(page.getByTestId('desktop-connecting')).toBeVisible();
    await expect(page.getByText('Still connecting')).toHaveCount(0);
    await expect(page.getByText('Still connecting')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole('button', { name: 'Show Logs' })).toBeVisible();
    await page.getByRole('button', { name: 'Copy Diagnostics' }).click();
    await expect(page.getByRole('button', { name: 'Diagnostics copied' })).toBeVisible();
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    expect(copied).toContain('Waiting for: the relay connection');
    expect(copied).toContain('Window sign-in: github_token');
    expect(copied).toContain('Connection: connecting');
    expect(copied).not.toContain('gho_pc');
    // Try Again signs in again on a new connection, and waits again.
    const retry = server.waitForConnection().then(async (ws) => ({ ws, msg: await server.waitForMessage(ws) }));
    await page.getByRole('button', { name: 'Try Again' }).click();
    const again = await retry;
    expect(again.msg.type).toBe('auth');
    await expect(page.getByText('Still connecting')).toHaveCount(0);
    await expect(page.getByTestId('desktop-connecting')).toBeVisible();
    server.sendAuthOk(again.ws, { devices: [] });
    await expect(page.getByTestId('desktop-connecting')).toHaveCount(0);
  });

  test('no sign-in the window can use: says why, offers GitHub or a code and Copy Diagnostics', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.setViewportSize({ width: 1100, height: 700 });
    await mockDesktop(page, { relay: server.url, authMethod: 'github_token', credentials: null });
    await page.goto('/');
    await expect(page.getByText('Sign in to use this window')).toBeVisible();
    await expect(page.getByText(/its GitHub sign-in isn't saved on this PC/)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Sign in with GitHub' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Sign in with a code instead' })).toBeVisible();
    await page.getByRole('button', { name: 'Copy Diagnostics' }).click();
    await expect(page.getByRole('button', { name: 'Diagnostics copied' })).toBeVisible();
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    expect(copied).toContain('Waiting for: a sign-in this window can use');
    expect(copied).toContain('Kraki Windows: 0.1.15');
    await expect(page.getByText('Connecting…')).toHaveCount(0);
  });
});
