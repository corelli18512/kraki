import { test, expect, type Page } from '@playwright/test';
import { MockRelayServer } from './helpers/mock-ws-server';

// QA p4 F9: the "{computer} is offline — messages will be sent when it
// reconnects" note sat on top of the newest bubble on a desktop-width window.
// Like Mac and iPhone (ChatBottomObstruction offlineNoticeHeight), it counts as
// footprint: the newest bubble rests above it, and comes back down without it.
const SESSION = { id: 'sess-offline', deviceId: 'tentacle-1', deviceName: 'lima-qa-linux-a', agent: 'pi', model: 'm', state: 'idle', messageCount: 0, title: 'Offline note' };
const DEVICE = { id: 'tentacle-1', name: 'lima-qa-linux-a', role: 'tentacle', kind: 'cli', online: true };

async function open(page: Page, server: MockRelayServer, width: number) {
  await page.setViewportSize({ width, height: 860 });
  await page.goto('/');
  await page.evaluate(() => localStorage.clear());
  await page.goto(`/?relay=${encodeURIComponent(server.url)}`);
  const ws = await server.waitForConnection();
  await server.waitForMessage(ws);
  server.sendAuthOk(ws, { sessions: [SESSION], devices: [DEVICE] });
  await server.waitForMessage(ws);
  await page.getByText('Offline note').first().click();
  await expect(page.locator('[data-chat-scroll]')).toBeVisible();
  for (let i = 1; i <= 20; i++) {
    server.sendMessage(ws, { type: 'agent_message', sessionId: SESSION.id, payload: { content: `Line ${i}: ${'lorem ipsum '.repeat(6)}` } });
  }
  await expect(page.getByText('Line 20:')).toBeVisible();
  await page.waitForTimeout(400);
  return ws;
}

const geometry = (page: Page) => page.evaluate(() => {
  const last = [...document.querySelectorAll<HTMLElement>('[data-scroll-key]')].at(-1)!;
  const bubble = last.querySelector<HTMLElement>('.kbubble') ?? last;
  const hint = document.querySelector<HTMLElement>('[data-testid="chat-offline-hint"]');
  const box = document.querySelector<HTMLElement>('.kcomposer-dock textarea')!;
  return {
    lastBottom: bubble.getBoundingClientRect().bottom,
    hintTop: hint?.getBoundingClientRect().top ?? null,
    boxTop: box.getBoundingClientRect().top,
  };
});

for (const width of [1366, 390]) {
  test(`offline note above the message box does not cover the newest bubble (${width}px)`, async ({ page }) => {
    const server = await MockRelayServer.create();
    try {
      const ws = await open(page, server, width);
      // The computer goes offline; the note shows after the blip grace.
      ws.send(JSON.stringify({ type: 'device_left', deviceId: DEVICE.id }));
      await expect(page.getByTestId('chat-offline-hint')).toBeVisible({ timeout: 5_000 });
      await page.waitForTimeout(400);
      const offline = await geometry(page);
      expect(offline.hintTop).not.toBeNull();
      expect(offline.lastBottom).toBeLessThanOrEqual(offline.hintTop! + 1);

      // Back online: the note goes and the newest bubble rests on the box again.
      ws.send(JSON.stringify({ type: 'device_joined', device: DEVICE }));
      await expect(page.getByTestId('chat-offline-hint')).toBeHidden({ timeout: 5_000 });
      await page.waitForTimeout(400);
      const online = await geometry(page);
      expect(online.lastBottom).toBeLessThanOrEqual(online.boxTop);
      expect(online.boxTop - online.lastBottom).toBeLessThan(offline.boxTop - offline.lastBottom);
    } finally {
      await server.close();
    }
  });
}
