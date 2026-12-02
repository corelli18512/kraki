import { test, expect } from '@playwright/test';
import { webcrypto } from 'node:crypto';
import type { WebSocket } from 'ws';
import { MockRelayServer } from './helpers/mock-ws-server';

// p13 F1: on a Pixel 7 the browser was offline ~20 s while a reply streamed.
// Back online, the buffered frames decrypted one by one and React threw #185
// (Maximum update depth exceeded) out of "Ordered crypto delivery" while the
// reply caught up. The burst here is real encrypted envelopes, decrypted by
// the page's WebCrypto like the relay's.
const SESSION = { id: 'sess-burst', deviceId: 'tentacle-1', deviceName: 'Mac', agent: 'pi', model: 'm', state: 'idle', messageCount: 0, title: 'Burst' };
const DEVICE = { id: 'tentacle-1', name: 'Mac', role: 'tentacle', kind: 'cli', online: true };

/** The Tentacle's encryption: AES-GCM blob (iv + ciphertext + tag), key wrapped to the app. */
async function encryptForApp(appKey: webcrypto.CryptoKey, msg: Record<string, unknown>) {
  const aes = await webcrypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt']);
  const iv = webcrypto.getRandomValues(new Uint8Array(12));
  const sealed = new Uint8Array(await webcrypto.subtle.encrypt({ name: 'AES-GCM', iv, tagLength: 128 }, aes, new TextEncoder().encode(JSON.stringify(msg))));
  const wrapped = new Uint8Array(await webcrypto.subtle.encrypt({ name: 'RSA-OAEP' }, appKey, await webcrypto.subtle.exportKey('raw', aes)));
  return { type: 'unicast', src: DEVICE.id, blob: Buffer.concat([iv, sealed]).toString('base64'), keys: { 'test-device': Buffer.from(wrapped).toString('base64') } };
}

test('a burst of buffered deltas after an offline gap catches up without an update-depth error', async ({ page }) => {
  const errors: string[] = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(e.message));
  const server = await MockRelayServer.create();
  try {
    await page.setViewportSize({ width: 412, height: 915 });
    await page.goto('/');
    await page.evaluate(() => localStorage.clear());
    await page.goto(`/?relay=${encodeURIComponent(server.url)}&token=catchup-burst-test`);
    const ws: WebSocket = await server.waitForConnection();
    const auth = await server.waitForMessage(ws) as { device?: { encryptionKey?: string } };
    const appKey = await webcrypto.subtle.importKey('spki', Buffer.from(auth.device!.encryptionKey!, 'base64'), { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['encrypt']);
    const keys = await webcrypto.subtle.generateKey({ name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['encrypt', 'decrypt']);
    const encryptionKey = Buffer.from(await webcrypto.subtle.exportKey('spki', keys.publicKey)).toString('base64');
    server.sendAuthOk(ws, { sessions: [SESSION], devices: [{ ...DEVICE, encryptionKey }] });
    await server.waitForMessage(ws);
    await page.getByText('Burst', { exact: true }).first().click();
    server.sendMessage(ws, { type: 'session_subscription_set', payload: { accepted: true, sessionId: SESSION.id,
      snapshot: { digest: { ...SESSION, mode: 'auto', lastSeq: 0, readSeq: 0, createdAt: new Date().toISOString() }, spineHeadSeq: 0, card: { draft: '', action: null } } } });
    server.resetSeq(1);
    for (let i = 1; i <= 10; i++) server.sendMessage(ws, { type: i % 2 ? 'user_message' : 'agent_message', sessionId: SESSION.id, payload: { content: `Earlier ${i}` } });
    server.sendMessage(ws, { type: 'user_message', sessionId: SESSION.id, payload: { content: 'List 120 cities' } });
    server.sendMessage(ws, { type: 'active', sessionId: SESSION.id, payload: {} });
    for (let i = 1; i <= 5; i++) server.sendMessage(ws, { type: 'agent_message_delta', sessionId: SESSION.id, payload: { content: `Line ${i}\n` } });
    await expect(page.getByText('Line 5')).toBeVisible();
    await page.waitForTimeout(300);

    // Back online: everything the relay held lands at once.
    const burst = [];
    for (let i = 6; i <= 120; i++) {
      burst.push(await encryptForApp(appKey, { type: 'agent_message_delta', deviceId: DEVICE.id, seq: 0, timestamp: '', sessionId: SESSION.id, payload: { content: `Line ${i}\n` } }));
    }
    for (const frame of burst) ws.send(JSON.stringify(frame));

    await expect(page.getByText('Line 120')).toBeVisible();
    await page.waitForTimeout(500);
    expect(errors.filter((e) => /Ordered crypto delivery failed|Maximum update depth|#185/.test(e))).toEqual([]);
  } finally {
    await server.close();
  }
});
