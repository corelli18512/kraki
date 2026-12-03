import { test, expect, type Page } from '@playwright/test';
import { MockRelayServer } from './helpers/mock-ws-server';

// QA p13 F11, Pixel 7 (412×915): the "{computer} is offline — messages will be
// sent when it reconnects" note above the message box was cut off with "…",
// and the round "Previous reply" button sat on the newest user bubble.
const SESSION = { id: 'sess-narrow', deviceId: 'tentacle-1', deviceName: 'lima-qa-linux-a', agent: 'pi', model: 'm', state: 'idle', messageCount: 0, title: 'Narrow offline' };
const DEVICE = { id: 'tentacle-1', name: 'lima-qa-linux-a', role: 'tentacle', kind: 'cli', online: true };

async function open(page: Page, server: MockRelayServer) {
  await page.setViewportSize({ width: 412, height: 915 });
  await page.goto('/');
  await page.evaluate(() => localStorage.clear());
  await page.goto(`/?relay=${encodeURIComponent(server.url)}&token=narrow-offline-test`);
  const ws = await server.waitForConnection();
  await server.waitForMessage(ws);
  server.sendAuthOk(ws, { sessions: [SESSION], devices: [DEVICE] });
  await server.waitForMessage(ws);
  await page.getByText('Narrow offline').first().click();
  await expect(page.locator('[data-chat-scroll]')).toBeVisible();
  for (let i = 1; i <= 12; i++) {
    server.sendMessage(ws, { type: i % 2 ? 'user_message' : 'agent_message', sessionId: SESSION.id, payload: { content: `Line ${i}: ${'lorem ipsum '.repeat(8)}` } });
  }
  server.sendMessage(ws, { type: 'user_message', sessionId: SESSION.id, payload: { content: 'Please reply with only this word: offline' } });
  await expect(page.getByLabel('Conversation history').getByText('Please reply with only this word: offline')).toBeVisible();
  return ws;
}

const overlaps = (a: DOMRect | null, b: DOMRect | null) => !!a && !!b
  && a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

test('Pixel 7: the offline note is whole and no round button covers the newest user bubble', async ({ page }) => {
  const server = await MockRelayServer.create();
  try {
    const ws = await open(page, server);
    ws.send(JSON.stringify({ type: 'device_left', deviceId: DEVICE.id }));
    const hint = page.getByTestId('chat-offline-hint');
    await expect(hint).toBeVisible({ timeout: 5_000 });
    await expect(hint).toContainText('lima-qa-linux-a is offline — messages will be sent when it reconnects');
    await page.waitForTimeout(500);

    const layout = await page.evaluate(() => {
      const rect = (el: Element | null | undefined) => el ? el.getBoundingClientRect().toJSON() as DOMRect : null;
      const note = document.querySelector<HTMLElement>('[data-testid="chat-offline-hint"]')!;
      const text = note.querySelector<HTMLElement>('span:last-child')!;
      const last = [...document.querySelectorAll<HTMLElement>('[data-scroll-key]')].at(-1)!;
      const visibleRounds = [...document.querySelectorAll<HTMLElement>('.kround.is-visible')];
      return {
        clipped: text.scrollWidth > text.clientWidth + 1,
        note: rect(note),
        viewport: { width: window.innerWidth, height: window.innerHeight },
        newest: rect(last.querySelector('.kbubble') ?? last),
        rounds: visibleRounds.map((b) => rect(b)),
      };
    });
    expect(layout.clipped).toBe(false);
    expect(layout.note!.left).toBeGreaterThanOrEqual(0);
    expect(layout.note!.right).toBeLessThanOrEqual(layout.viewport.width);
    for (const round of layout.rounds) expect(overlaps(round, layout.newest)).toBe(false);
    await page.screenshot({ path: test.info().outputPath('pixel7-offline.png') });
  } finally {
    await server.close();
  }
});
