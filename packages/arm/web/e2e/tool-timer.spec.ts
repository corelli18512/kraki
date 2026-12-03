import { test, expect, type Page } from '@playwright/test';
import type { Store } from '../src/types/store';
import { MockRelayServer } from './helpers/mock-ws-server';

/**
 * A long-running tool's timer on the real chat page: the pill replaces the
 * spinner after 10 minutes, stops when the computer goes offline, and Steps
 * show every step's duration. English and Chinese. Screenshots go to
 * test-results when KRAKI_TIMER_SHOTS is set.
 */
const SESSION = 'tool-timer';
type DiagnosticWindow = Window & { __krakiStore: { getState(): Store } };
const shots = process.env.KRAKI_TIMER_SHOTS;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const H = 3_600_000;
const M = 60_000;

async function openChat(page: Page, server: MockRelayServer, language: 'en' | 'zh-Hans') {
  await page.addInitScript((lang) => localStorage.setItem('kraki-language', lang), language);
  await page.setViewportSize({ width: 1240, height: 760 });
  const connection = server.waitForConnection();
  await page.goto(`/?relay=${encodeURIComponent(server.url)}`);
  const ws = await connection;
  server.sendAuthOk(ws, {
    devices: [{ id: 'tentacle-1', name: 'Macbook', role: 'tentacle', kind: 'cli', online: true }],
    sessions: [{ id: SESSION, deviceId: 'tentacle-1', agent: 'pi', state: 'active', title: language === 'en' ? 'iOS chat scroll audit' : 'iOS 聊天滚动排查', lastSeq: 3 }],
  });
  await page.getByText(language === 'en' ? 'iOS chat scroll audit' : 'iOS 聊天滚动排查', { exact: true }).first().click();
  await expect(page.locator('[data-chat-scroll]')).toBeVisible();
  server.sendMessage(ws, { type: 'user_message', sessionId: SESSION, seq: 1,
    payload: { content: language === 'en' ? 'Could you read the scroll code and see what is wrong?' : '你能不能去读一下滚动的代码，看看有什么问题？' } });
  server.sendMessage(ws, { type: 'agent_message', sessionId: SESSION, seq: 2,
    payload: { content: language === 'en' ? 'Generated the probe project and built it.' : '探针工程已经生成并编译好了。', steps: 4 } });
  server.sendMessage(ws, { type: 'user_message', sessionId: SESSION, seq: 3,
    payload: { content: language === 'en' ? 'Now run it in the Simulator.' : '现在在模拟器上跑一下。' } });
  await expect(page.locator('[data-scroll-key="3"]')).toBeVisible();
  return ws;
}

async function setAction(page: Page, action: unknown) {
  await page.evaluate(({ sessionId, action }) => {
    const store = (window as DiagnosticWindow).__krakiStore.getState();
    store.applyCardMessage(sessionId, document.documentElement.lang.startsWith('zh')
      ? '先在模拟器上把滚动测试跑起来，看看实际的偏移量是怎么变的。'
      : "First I'll run the scroll probe in the Simulator to see how the offset actually changes.", true);
    store.setCardAction(sessionId, action as never);
  }, { sessionId: SESSION, action });
}

const tool = (startedAt: string) => ({
  type: 'tool_start',
  payload: { toolName: 'bash', headline: '$ xcrun simctl get_app_container $UDID chat.kraki.probe.scroll data', toolCallId: 'tc-4', startedAt },
});

for (const language of ['en', 'zh-Hans'] as const) {
  test(`tool timer on the live card and in Steps (${language})`, async ({ page }) => {
    const server = await MockRelayServer.create();
    try {
      const ws = await openChat(page, server, language);
      const live = page.locator('[data-scroll-key="__live__"]');
      const shot = async (name: string, target = live) => {
        if (shots) await target.screenshot({ path: `${shots}/web-${language}-${name}.png` });
      };

      // Under 10 minutes: the spinner, no timer.
      await setAction(page, tool(ago(3 * M)));
      await expect(live.locator('.kslot-tool > .kspinner')).toBeVisible();
      await expect(live.getByTestId('tool-timer')).toHaveCount(0);
      const spinnerBox = await live.boundingBox();
      await shot('1-under-10min');

      // 6h 20m: the pill replaces the spinner and keeps counting.
      await setAction(page, tool(ago(6 * H + 20 * M + 13_000)));
      const timer = live.getByTestId('tool-timer');
      await expect(timer).toBeVisible();
      await expect(timer).toContainText(/6:20:1\d/);
      await expect(live.locator('.kslot-tool > .kspinner')).toHaveCount(0);
      const first = await timer.innerText();
      await expect.poll(() => timer.innerText(), { timeout: 4000 }).not.toBe(first);
      // The pill fits the spinner's row: the bubble keeps its height.
      const timerBox = await live.boundingBox();
      expect(Math.abs((timerBox?.height ?? 0) - (spinnerBox?.height ?? 0))).toBeLessThanOrEqual(1);
      await shot('2-6h');

      // A parallel batch times its oldest tool.
      await setAction(page, { type: 'tool_batch', payload: { running: 3, startedAt: ago(25 * M + 40_000) } });
      await expect(live.getByTestId('tool-timer')).toContainText(/25:4\d/);
      await shot('3-batch');

      // The computer goes offline: the timer stops, with the offline mark.
      await setAction(page, tool(ago(6 * H + 20 * M)));
      server.sendMessage(ws, { type: 'device_left', deviceId: 'tentacle-1' } as never);
      const stopped = live.getByTestId('tool-timer');
      await expect(stopped).toHaveClass(/is-offline/);
      const frozen = await stopped.innerText();
      // It ran until it was last seen: at least the 6h 20m it had already run.
      expect(frozen).toMatch(/6:20:0\d/);
      await page.waitForTimeout(1500);
      expect(await stopped.innerText()).toBe(frozen);
      await shot('4-offline');

      // Steps: every step's duration; the running one counts.
      server.sendMessage(ws, { type: 'device_joined', device: { id: 'tentacle-1', name: 'Macbook', role: 'tentacle', kind: 'cli', online: true } } as never);
      await setAction(page, null);
      await page.locator('[data-scroll-key="2"] .ksteps').click();
      const entry = (type: string, id: string, headline: string, start: number, took?: number) => ({
        type, sessionId: SESSION,
        payload: { toolName: 'bash', toolCallId: id, headline, args: { command: headline.slice(2) }, startedAt: ago(start),
          ...(took !== undefined && { durationMs: took, success: true }) },
      });
      const base = 6 * H + 20 * M + 13_000;
      server.sendMessage(ws, { type: 'turn_trace_batch', sessionId: SESSION, payload: { sessionId: SESSION, bubbleSeq: 2, complete: false, entries: [
        { type: 'agent_narration', sessionId: SESSION, payload: { content: language === 'en' ? "I'll generate the probe project, then run it." : '先把探针工程生成出来，再跑。' } },
        entry('tool_complete', 's1', '$ git status --short', base + 260_000, 1_200),
        entry('tool_complete', 's2', '$ xcodegen generate', base + 250_000, 9_000),
        entry('tool_complete', 's3', '$ xcodebuild build -scheme ScrollProbe', base + 230_000, 134_000),
        entry('tool_start', 's4', '$ xcrun simctl get_app_container $UDID chat.kraki.probe.scroll data', base),
      ] } } as never);
      const dialog = page.getByRole('dialog');
      await expect(dialog.locator('.ktool-time')).toHaveCount(4);
      await expect(dialog.locator('.ktool-time').nth(2)).toHaveText('2:14');
      await expect(dialog.locator('.ktool-time.is-running')).toContainText(/6:20:\d\d/);
      await dialog.locator('.ktool-head').nth(3).click();
      await expect(dialog.locator('.ktool-meta')).toContainText(language === 'en' ? /^Running for 6h 20m · Started / : /^已运行 6 小时 20 分钟 · 开始于 /);
      await shot('5-steps', dialog);
    } finally {
      await server.close();
    }
  });
}
