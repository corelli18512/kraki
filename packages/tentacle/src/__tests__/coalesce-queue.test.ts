/**
 * Layer A — tentacle-side coalescing of the offline E2E queue (pulse §12
 * mirror). Verifies the `coalesceKeyFor` mapping (the single source of truth for
 * the pulse `coalesceKey`; the relay gets it through `wireCoalesceKey`) and
 * the last-one-wins dedup semantics it drives.
 *
 * Regression guard for two review findings:
 *   - the real delta type is `agent_message_delta` (NOT `delta`);
 *   - `card_action` is keyed by sessionId (its payload has no cardId).
 */

import { describe, it, expect, vi } from 'vitest';
import { coalesceKeyFor, RelayClient } from '../relay-client.js';
import { wireCoalesceKey } from '../relay/shared.js';
import type { ProducerMessage } from '@kraki/protocol';

/** Mirror of RelayClient.queuePending's dedup, so we can assert the queue
 *  behavior without standing up a full RelayClient. */
function simulateQueue(msgs: Array<Partial<ProducerMessage>>): Array<Partial<ProducerMessage>> {
  let q: Array<Partial<ProducerMessage>> = [];
  for (const msg of msgs) {
    const key = coalesceKeyFor(msg);
    if (key) q = q.filter((m) => coalesceKeyFor(m) !== key);
    q.push(msg);
  }
  return q;
}

describe('coalesceKeyFor: state-covering messages are keyed, events are not', () => {
  it('never keys agent_message_delta: append chunks must all be delivered', () => {
    expect(coalesceKeyFor({ type: 'agent_message_delta', sessionId: 'sess1' })).toBeUndefined();
    expect(coalesceKeyFor({ type: 'delta' as ProducerMessage['type'], sessionId: 'sess1' })).toBeUndefined();
  });

  it('keys card_action by session (payload has no cardId)', () => {
    expect(coalesceKeyFor({ type: 'card_action', sessionId: 'sess1' })).toBe('card_action:sess1');
  });

  it('keys compacting runtime state by session', () => {
    expect(coalesceKeyFor({ type: 'compacting', sessionId: 'sess1' })).toBe('compacting:sess1');
    expect(coalesceKeyFor({ type: 'compacting' })).toBeUndefined();
  });

  it('leaves durable/event messages un-keyed so pulse retains each', () => {
    for (const type of ['agent_message', 'user_message', 'tool_start', 'tool_complete',
      'session_list', 'attachment_data', 'idle', 'active', 'error'] as const) {
      expect(coalesceKeyFor({ type, sessionId: 'sess1' })).toBeUndefined();
    }
  });

  it('does not key a delta with no sessionId (nothing to scope to)', () => {
    expect(coalesceKeyFor({ type: 'agent_message_delta' })).toBeUndefined();
  });
});

describe('queue dedup: same-key sends collapse to the latest', () => {
  it('50 append deltas for one session are all retained, in order', () => {
    const msgs = Array.from({ length: 50 }, (_, i) => ({
      type: 'agent_message_delta' as const,
      sessionId: 'sess1',
      payload: { content: `chunk-${i}`, reset: false },
    }));
    const q = simulateQueue(msgs);
    expect(q.map((m) => (m.payload as { content: string }).content).join('')).toBe(
      msgs.map((m) => m.payload.content).join(''),
    );
  });

  it('card_action still collapses to the latest state per session', () => {
    const q = simulateQueue([
      { type: 'card_action', sessionId: 's', payload: { action: null } },
      { type: 'user_message', sessionId: 's' },
      { type: 'card_action', sessionId: 's', payload: { action: null } },
    ]);
    expect(q.filter((m) => m.type === 'card_action')).toHaveLength(1);
    expect(q.filter((m) => m.type === 'user_message')).toHaveLength(1);
  });

  it('compacting phases collapse to the latest state per session', () => {
    const q = simulateQueue([
      { type: 'compacting', sessionId: 'a', payload: { phase: 'start' } },
      { type: 'compacting', sessionId: 'b', payload: { phase: 'start' } },
      { type: 'compacting', sessionId: 'a', payload: { phase: 'end', nextState: 'idle' } },
    ]);
    expect(q).toHaveLength(2);
    expect(q.find((message) => message.sessionId === 'a')?.payload).toEqual({
      phase: 'end',
      nextState: 'idle',
    });
  });

  it('distinct sessions do not coalesce each other', () => {
    const q = simulateQueue([
      { type: 'card_action', sessionId: 'a' },
      { type: 'card_action', sessionId: 'b' },
      { type: 'card_action', sessionId: 'a' },
    ]);
    expect(q).toHaveLength(2); // one per session
  });
});

describe('wireCoalesceKey: the relay sees an opaque key', () => {
  it('maps the same key to the same token and different keys to different tokens', () => {
    const a = wireCoalesceKey('card_action:sess-a');
    expect(a).toBe(wireCoalesceKey('card_action:sess-a'));
    expect(a).not.toBe(wireCoalesceKey('card_action:sess-b'));
    expect(a).not.toBe(wireCoalesceKey('compacting:sess-a'));
    expect(a).not.toBe(wireCoalesceKey('card_action:sess-a:trusted'));
  });

  it('hides the session ID and the message type, and fits the 255-byte wire limit', () => {
    const token = wireCoalesceKey('card_action:sess-0123456789abcdef')!;
    expect(token).not.toContain('sess');
    expect(token).not.toContain('card_action');
    expect(token).toMatch(/^h[A-Za-z0-9_-]{22}$/);
    expect(Buffer.byteLength(token)).toBeLessThanOrEqual(255);
  });

  it('leaves unkeyed messages unkeyed', () => {
    expect(wireCoalesceKey(undefined)).toBeUndefined();
  });

  it('is what sendPayload hands to pulse for the relay', () => {
    const send = vi.fn();
    const fake = { localLink: null, appFeatures: new Map(), pulse: { send } };
    const sendPayload = (RelayClient.prototype as unknown as {
      sendPayload(this: unknown, payloadJson: string, target: string | string[], durable: boolean, coalesceKey: string | undefined, stream: number): void;
    }).sendPayload;
    sendPayload.call(fake, '{"v":2}', ['app-1', 'app-2'], false, 'card_action:sess-a', 0);
    sendPayload.call(fake, '{"v":2}', 'app-1', false, undefined, 0);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[0][3]).toBe(wireCoalesceKey('card_action:sess-a'));
    expect(String(send.mock.calls[0][3])).not.toContain('sess-a');
    expect(send.mock.calls[1][3]).toBeUndefined();
  });

  it('adds the multicast slice suffix before hashing', () => {
    const send = vi.fn();
    const sendPayload = (RelayClient.prototype as unknown as {
      sendPayload(this: unknown, payloadJson: string, target: string | string[], durable: boolean, coalesceKey: string | undefined, stream: number): void;
    }).sendPayload;
    // Each slice goes back through sendPayload with its suffixed key.
    const fake = { localLink: null, appFeatures: new Map(), pulse: { send }, sendPayload };
    const limit = (RelayClient as unknown as { MULTICAST_TARGET_LIMIT: number }).MULTICAST_TARGET_LIMIT;
    const targets = Array.from({ length: limit + 1 }, (_, i) => `app-${i}`);
    sendPayload.call(fake, '{"v":2}', targets, false, 'card_action:sess-a', 0);
    expect(send.mock.calls.map((call) => call[3])).toEqual([
      wireCoalesceKey('card_action:sess-a'),
      wireCoalesceKey('card_action:sess-a:1'),
    ]);
  });

  it('keeps the readable key on the same-machine link, which never reaches the relay', () => {
    const send = vi.fn();
    const linkSend = vi.fn();
    const fake = {
      localLink: { has: (id: string) => id === 'local-app', send: linkSend },
      appFeatures: new Map(),
      pulse: { send },
    };
    const sendPayload = (RelayClient.prototype as unknown as {
      sendPayload(this: unknown, payloadJson: string, target: string | string[], durable: boolean, coalesceKey: string | undefined, stream: number): void;
    }).sendPayload;
    sendPayload.call(fake, '{"v":2}', ['local-app', 'remote-app'], false, 'card_action:sess-a', 0);
    expect(linkSend).toHaveBeenCalledWith('local-app', '{"v":2}', false, 'card_action:sess-a', 0);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][1]).toEqual(['remote-app']);
    expect(send.mock.calls[0][3]).toBe(wireCoalesceKey('card_action:sess-a'));
  });
});
