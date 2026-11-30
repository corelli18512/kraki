import { test, expect, type Locator, type Page } from '@playwright/test';
import type { WebSocket } from 'ws';
import { MockRelayServer } from './helpers/mock-ws-server';

// Mockup v2 (state-mockup-v2-unified): the same dot, tag, spinner and wording
// as iPhone and Mac, in the Windows (desktop) layout with a mocked desktop
// bridge for "This PC" and in a browser. Screenshots: KRAKI_SHOT_DIR=<dir>.
const shotDir = process.env.KRAKI_SHOT_DIR;

const studio = { id: 'studio', name: 'Studio Mac', role: 'tentacle', kind: 'desktop', online: true };
const build = { id: 'build', name: 'Build Box', role: 'tentacle', kind: 'desktop', online: false };
const desk = { id: 'desk', name: 'Desk PC', role: 'tentacle', kind: 'desktop', online: true };
const thisPC = { id: 'this-pc', name: 'This PC', role: 'tentacle', kind: 'desktop', online: false };
// Settings › Devices also lists the phone and this app itself (auth_ok's
// deviceId): green once signed in — only computers wait for a greeting.
const phone = { id: 'iphone', name: 'iPhone', role: 'app', online: true };
const thisApp = { id: 'test-device', name: 'Kraki on This PC', role: 'app', online: true };
// "Old MacBook" has sessions but is missing from the device list: unknown
// (its id doubles as the name the row shows for a computer not in the list).
const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
const sessions: Record<string, Record<string, unknown>[]> = {
  studio: [{ id: 's-release', title: 'Release train', preview: 'Working on Release train.', model: 'claude-opus', at: 1 }],
  build: [{ id: 's-windows', title: 'Windows polish', preview: 'Working on Windows polish.', model: 'claude-opus', at: 2 }],
  'Old MacBook': [{ id: 's-docs', title: 'Docs pass', preview: 'Updated the setup guide.', model: 'claude-opus', at: 3 }],
  desk: [{ id: 's-flaky', title: 'Fix flaky tests', preview: 'Tests are green.', model: 'gpt-5', at: 4 }],
  'this-pc': [{ id: 's-installer', title: 'Installer polish', preview: 'Signed the installer.', model: 'claude-opus', at: 5 }],
};
const deviceNames: Record<string, string> = { studio: 'Studio Mac', build: 'Build Box', 'Old MacBook': 'Old MacBook', desk: 'Desk PC', 'this-pc': 'This PC' };

/** Kraki for Windows' bridge: signed in with the built-in Kraki's account;
 *  its service is being brought online (`transition: 'starting'`). */
async function mockDesktop(page: Page, relay: string) {
  await page.addInitScript((relayUrl) => {
    const noop = () => {};
    (window as unknown as { krakiDesktop: unknown }).krakiDesktop = {
      platform: 'win32', deviceName: 'This PC', version: '0.50.0', oauthRedirectOrigin: 'http://localhost',
      notify: noop, setBadge: noop, setNeedsYou: noop, setLanguage: noop,
      onOpenSession: () => noop,
      // The tray's "Settings…" (tests open Settings this way).
      onOpen: (what: string, open: () => void) => { ((window as unknown as { __krakiOpen?: Record<string, () => void> }).__krakiOpen ??= {})[what] = open; return noop; },
      builtIn: {
        state: async () => ({
          available: true, version: '0.50.0', configured: true, signedIn: true, deviceName: 'This PC', deviceId: 'this-pc',
          relay: relayUrl, owned: true, running: false, relayState: null, cliDaemon: false, cliLogin: false, transition: 'starting',
        }),
        credentials: () => ({ relay: relayUrl, token: 'e2e-desktop-token' }),
        checkAgents: async () => ({ ok: true }), setup: async () => ({ ok: true }), cancelSetup: noop,
        connectPhone: async () => ({ ok: false }), enable: async () => ({ ok: true }), disable: async () => ({ ok: true }),
        restart: async () => ({ ok: true }), openLogs: noop,
      },
    };
  }, relay);
}

function sendLists(server: MockRelayServer, ws: WebSocket, ids: string[]) {
  for (const deviceId of ids) {
    server.sendMessage(ws, {
      type: 'session_list', deviceId, payload: {
        sessions: sessions[deviceId].map((s) => ({
          id: s.id, title: s.title, deviceId, deviceName: deviceNames[deviceId], agent: 'claude', model: s.model, state: 'idle',
          mode: 'auto', lastSeq: 1, readSeq: 1, messageCount: 1, createdAt: minutesAgo(10 * (s.at as number)),
          preview: { text: s.preview, type: 'agent_message', timestamp: minutesAgo(10 * (s.at as number)) },
        })),
      },
    });
  }
}

/** Signs in once (so the reload is a returning user with a persisted list). */
async function signIn(server: MockRelayServer, page: Page, url: string, opts: { greet?: string[] } = {}) {
  const paired = server.waitForConnection().then(async (socket) => { await server.waitForMessage(socket); return socket; });
  await page.goto(url);
  const ws = await paired;
  server.sendAuthOk(ws, { devices: [studio, build, desk, thisPC, phone, thisApp] });
  sendLists(server, ws, ['studio', 'build', 'Old MacBook', 'desk', 'this-pc']);
  for (const id of opts.greet ?? []) server.sendMessage(ws, { type: 'device_greeting', deviceId: id, payload: { name: deviceNames[id], agents: [{ type: 'code', id: 'claude', models: ['claude-opus'] }] } });
  await expect(page.locator('.ksr')).toHaveCount(5, { timeout: 10_000 });
  return ws;
}

async function shot(page: Page, name: string, selector?: string) {
  if (!shotDir) return;
  // A chat opened with no computer answering shows a send error over the
  // title (unrelated to presence): out of the picture.
  await page.evaluate(() => (window as unknown as { __krakiStore?: { getState(): { setLastError(m: null): void } } }).__krakiStore?.getState().setLastError(null));
  await page.waitForTimeout(150);
  if (selector) await page.locator(selector).first().screenshot({ path: `${shotDir}/${name}.png`, animations: 'disabled' });
  else await page.screenshot({ path: `${shotDir}/${name}.png`, animations: 'disabled' });
}

const row = (page: Page, title: string) => page.locator('.ksr', { hasText: title });

/** As on iPhone and Mac: the hint sits just above the message box. */
async function expectAboveTheMessageBox(page: Page, hint: Locator) {
  const box = (await page.locator('.kcomposer-dock textarea').boundingBox())!;
  const note = (await hint.boundingBox())!;
  expect(note.y + note.height).toBeLessThanOrEqual(box.y);
  expect(box.y - (note.y + note.height)).toBeLessThan(40);
}
const browserUrl = (server: MockRelayServer) => `/?relay=${encodeURIComponent(server.url)}&token=e2e-test`;

test.describe('unified presence (mockup v2)', () => {
  test.use({ deviceScaleFactor: 2 });
  let server: MockRelayServer;
  test.beforeEach(async () => { server = await MockRelayServer.create(); });
  test.afterEach(async () => { await server.close(); });

  for (const scheme of ['light', 'dark'] as const) {
    test(`① Windows wide rows: dot + tag in both layouts, amber, ring, This PC starting (spinner dot only) (${scheme})`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize({ width: 1100, height: 560 });
      await mockDesktop(page, server.url);
      await signIn(server, page, '/', { greet: ['studio'] });
      await expect(row(page, 'Release train').locator('.ksr-devdot')).toHaveClass(/is-online/);
      await expect(row(page, 'Windows polish').locator('.ksr-offline')).toHaveText('offline');
      await expect(row(page, 'Windows polish').locator('.ksr-devdot')).toHaveClass(/is-offline/);
      await expect(row(page, 'Docs pass').locator('.ksr-devdot')).toHaveClass(/is-unknown/);
      await expect(row(page, 'Fix flaky tests').locator('.ksr-devdot')).toHaveClass(/is-greeting/);
      const starting = row(page, 'Installer polish');
      // No "starting" tag next to the title: only the spinner dot.
      await expect(starting.locator('.ksr-offline')).toHaveCount(0);
      await expect(starting.locator('.ksr-devdot.is-starting .kspinner')).toHaveCount(1);
      // The tag never moves the row: every row keeps the same height.
      const heights = await page.locator('.ksr').evaluateAll((rows) => rows.map((r) => r.getBoundingClientRect().height));
      expect(new Set(heights).size).toBe(1);
      // A row's "compacting" spinner keeps its thin (1.5px) ring in the
      // sidebar, thinner than the sidebar's other spinners (2px).
      const [mini, regular] = await page.locator('.ksb').evaluate((sidebar) => ['kspinner ksr-mini', 'kspinner'].map((className) => {
        const spinner = document.createElement('span');
        spinner.className = className;
        sidebar.append(spinner);
        const width = parseFloat(getComputedStyle(spinner).borderTopWidth);
        spinner.remove();
        return width;
      }));
      expect(mini).toBeLessThan(regular);
      await shot(page, `web-1-rows-${scheme}`, '.ksb');
    });
  }

  test('a browser has no "This PC": no starting anywhere; phone width has the same dots and tags', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 700 });
    await signIn(server, page, browserUrl(server), { greet: ['studio'] });
    await expect(page.locator('.is-starting')).toHaveCount(0);
    await expect(row(page, 'Installer polish').locator('.ksr-offline')).toHaveText('offline');
    await expect(row(page, 'Fix flaky tests').locator('.ksr-devdot')).toHaveClass(/is-greeting/);
    await expect(row(page, 'Docs pass').locator('.ksr-devdot')).toHaveClass(/is-unknown/);
    await shot(page, 'web-1-rows-narrow');
  });

  test('② "Connecting…" with a spinner: bottom notice on Windows, header text on narrow', async ({ page }) => {
    await page.setViewportSize({ width: 1100, height: 560 });
    await mockDesktop(page, server.url);
    await signIn(server, page, '/', { greet: ['studio'] });
    // Cold start of a returning user whose sign-in takes longer than 2 s.
    const reconnected = server.waitForConnection();
    await page.reload();
    await reconnected;
    await expect(page.locator('.ksr')).toHaveCount(5);
    await expect(page.getByTestId('sidebar-connecting-notice')).toBeHidden();
    const notice = page.getByTestId('sidebar-connecting-notice');
    await expect(notice).toBeVisible({ timeout: 4_000 });
    await expect(notice).toHaveText('Connecting…');
    await expect(notice.locator('.kspinner')).toHaveCount(1);
    const sidebar = (await page.locator('.ksb').boundingBox())!;
    const box = (await notice.boundingBox())!;
    expect(Math.round(box.y + box.height)).toBe(Math.round(sidebar.y + sidebar.height));
    await expect(page.locator('.ksr-devdot.is-unknown')).toHaveCount(4);
    await shot(page, 'web-2-connecting-wide', '.ksb');
  });

  test('② phone width: "Connecting…" with its spinner in place of the name, like iPhone', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 700 });
    await signIn(server, page, browserUrl(server), { greet: ['studio'] });
    const reconnected = server.waitForConnection();
    await page.reload();
    await reconnected;
    const header = page.getByTestId('sidebar-connecting-header');
    await expect(header).toBeVisible({ timeout: 4_000 });
    await expect(header).toHaveText('Connecting…');
    await expect(header.locator('.kspinner')).toHaveCount(1);
    await shot(page, 'web-2-connecting-narrow');
  });

  test('③ chat: not connected (spinner title, no offline), This PC starting hint, truly offline', async ({ page }) => {
    await page.setViewportSize({ width: 1100, height: 560 });
    await mockDesktop(page, server.url);
    const ws = await signIn(server, page, '/', { greet: ['studio'] });
    // Truly offline: the hint above the message box (after the 2 s debounce).
    await row(page, 'Windows polish').click();
    const offline = page.getByTestId('chat-offline-hint');
    await expect(offline).toHaveText('Build Box is offline — messages will be sent when it reconnects', { timeout: 5_000 });
    await expectAboveTheMessageBox(page, offline);
    await shot(page, 'web-3-chat-offline', 'main');
    // This PC while its service starts: starting, never offline.
    await row(page, 'Installer polish').click();
    const hint = page.getByTestId('chat-starting-hint');
    await expect(hint).toHaveText('This PC is starting — messages will be sent when it\'s online');
    await expect(hint.locator('.kspinner')).toHaveCount(1);
    await expectAboveTheMessageBox(page, hint);
    await page.waitForTimeout(2_200);
    await expect(page.getByText(/This PC is offline/)).toHaveCount(0);
    await shot(page, 'web-3-chat-starting', 'main');
    // Not connected yet: the title says "Connecting…" with a spinner, and no
    // offline banner for the (stale) offline computer.
    ws.close();
    const back = server.waitForConnection();
    await row(page, 'Windows polish').click();
    await back;
    await expect(page.getByTestId('chat-title-spinner')).toBeVisible({ timeout: 4_000 });
    await expect(page.locator('.khead-title')).toHaveText('Connecting…');
    await page.waitForTimeout(2_200);
    await expect(page.getByText(/is offline — messages/)).toHaveCount(0);
    await shot(page, 'web-3-chat-connecting', 'main');
  });

  test('④ before auth_ok: devices, new-session picker and session info say unknown', async ({ page }) => {
    await page.setViewportSize({ width: 1100, height: 620 });
    await mockDesktop(page, server.url);
    await signIn(server, page, '/', { greet: ['studio'] });
    const reconnected = server.waitForConnection();
    await page.reload();
    await reconnected;
    await expect(page.locator('.ksr')).toHaveCount(5);
    // Session info: Status "Unknown" with a ring.
    await row(page, 'Windows polish').click();
    // (Opening a chat while offline may show a send error over the title.)
    await page.locator('.khead-title').dispatchEvent('click');
    const status = page.getByTestId('session-info-status');
    await expect(status).toHaveText('Unknown');
    await expect(status.locator('.k-pdot.is-unknown')).toHaveCount(1);
    await shot(page, 'web-4-session-info', '.ksi-sheet');
    await page.keyboard.press('Escape');
    // Devices: rings and "Status unknown"; This PC "Starting…" (read out),
    // its page Status "Starting…" and Last online "—".
    await page.goto('/devices');
    await expect(page.getByTestId('device-presence-detail')).toHaveText(['Build Box', 'Desk PC', 'Studio Mac', 'This PC'].map((n) => (n === 'This PC' ? 'Starting…' : 'Status unknown')));
    await page.getByRole('button', { name: /This PC\s*Starting…/ }).click();
    await expect(page.getByText('Last online').locator('xpath=following-sibling::*[1]')).toHaveText('—');
    await shot(page, 'web-4-devices', 'main');
  });

  // The wide window shows this composer only once connected (before that:
  // the "Connecting to relay…" pane, or the connection error); presence is
  // set back to "not known" here to show its before-auth_ok list.
  test('④ wide new-session computer list with presence not known: one "Computers" group', async ({ page }) => {
    await page.setViewportSize({ width: 1100, height: 620 });
    await mockDesktop(page, server.url);
    await signIn(server, page, '/', { greet: ['studio'] });
    await page.evaluate(() => (window as unknown as { __krakiStore: { setState(s: object): void } }).__krakiStore.setState({ presenceKnown: false }));
    await page.getByTestId('new-session-device').click();
    await expect(page.getByText('Computers', { exact: true })).toBeVisible();
    await expect(page.getByText('Offline', { exact: true })).toHaveCount(0);
    await expect(page.locator('.ns-choice .k-pdot.is-unknown')).toHaveCount(3);
    await expect(page.locator('.ns-choice .k-pdot.is-starting')).toHaveCount(1);
    await expect(page.getByText(/No computer is online/)).toHaveCount(0);
    await shot(page, 'web-4-new-session-wide', 'main');
  });

  test('④ after sign-in: Settings › Devices (phone and this app green, a computer amber until its greeting), This PC starting in the picker', async ({ page }) => {
    await page.setViewportSize({ width: 1100, height: 760 });
    await mockDesktop(page, server.url);
    await signIn(server, page, '/', { greet: ['studio'] });
    await page.evaluate(() => (window as unknown as { __krakiOpen: Record<string, () => void> }).__krakiOpen.settings());
    await page.getByRole('tab', { name: 'Devices' }).click();
    const dot = (name: string) => page.locator('.kp-device', { hasText: name }).first().locator('.k-pdot');
    await expect(dot('iPhone')).toHaveClass(/is-online/);
    await expect(dot('Kraki on This PC')).toHaveClass(/is-online/);
    await expect(dot('Studio Mac')).toHaveClass(/is-online/);
    await expect(dot('Desk PC')).toHaveClass(/is-greeting/);
    await expect(dot('Build Box')).toHaveClass(/is-offline/);
    await shot(page, 'web-4-settings-devices', '.kp-window');
    await page.keyboard.press('Escape');
    // The picker: This PC "Starting…" with the computers you can use; chosen,
    // the status says "This PC is starting…", not "No computer is online".
    await page.getByTestId('new-session-device').click();
    const starting = page.getByRole('option', { name: /This PC/ });
    await expect(starting).toContainText('Starting…');
    await expect(starting.locator('.k-pdot.is-starting')).toHaveCount(1);
    await expect(page.getByText('Open Kraki on it to use it')).toHaveCount(1);
    await shot(page, 'web-4-new-session-starting', 'main');
    await starting.click();
    await expect(page.getByRole('status').filter({ hasText: 'This PC is starting…' })).toBeVisible();
    await expect(page.getByText(/No computer is online/)).toHaveCount(0);
    await shot(page, 'web-4-new-session-status', 'main');
  });

  test('④ phone width, before auth_ok: the new-session sheet lists every computer with a ring', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 700 });
    await signIn(server, page, browserUrl(server), { greet: ['studio'] });
    const reconnected = server.waitForConnection();
    await page.reload();
    await reconnected;
    await page.getByRole('button', { name: 'New session' }).click();
    const sheet = page.getByRole('dialog');
    // Stale online flags are not trusted: no green, no "No computers online".
    await expect(sheet.locator('.k-pdot.is-unknown')).toHaveCount(4);
    await expect(sheet.locator('.bg-emerald-400')).toHaveCount(0);
    await expect(sheet.getByText('No computers online')).toHaveCount(0);
    await shot(page, 'web-4-new-session');
  });
});
