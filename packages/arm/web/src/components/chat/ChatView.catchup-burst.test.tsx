import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InnerMessage } from '@kraki/protocol';
import { useStore } from '../../hooks/useStore';
import { CommandState } from '../../lib/commands';
import { handleDataMessage } from '../../lib/message-router';
import { OrderedCrypto } from '../../lib/ordered-crypto';
import { ChatView } from './ChatView';

vi.mock('../../lib/message-db', () => ({
  putMessage: async () => {}, putMessages: async () => {}, deleteSessionMessages: async () => {}, getMessagesInRange: async () => [],
}));
vi.mock('../../hooks/useNarrow', () => ({ useNarrow: () => true }));
vi.mock('./Composer', () => ({ composerIntent: () => 'steer', composerTarget: () => 'conversation', Composer: () => null }));

const cmdState = new CommandState();
let seq: number;
function message(type: string, payload: Record<string, unknown> = {}): InnerMessage {
  return { type, sessionId: 's', deviceId: 'd', timestamp: '', seq: seq++, payload } as InnerMessage;
}

let actEnvironment: unknown;
beforeEach(() => {
  seq = 1;
  // Real scheduling, as in the browser: the burst must not be flushed by act().
  actEnvironment = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: unknown }).IS_REACT_ACT_ENVIRONMENT;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: unknown }).IS_REACT_ACT_ENVIRONMENT = false;
  useStore.getState().reset();
  useStore.getState().upsertSession({ id: 's', deviceId: 'd', deviceName: 'Test', agent: 'pi', state: 'active', messageCount: 0 });
  for (let i = 1; i <= 6; i++) handleDataMessage(message(i % 2 ? 'user_message' : 'agent_message', { content: `Earlier ${i}` }), { cmdState });
  handleDataMessage(message('user_message', { content: 'List 120 cities' }), { cmdState });
  handleDataMessage(message('active'), { cmdState });
});
afterEach(() => {
  cleanup();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: unknown }).IS_REACT_ACT_ENVIRONMENT = actEnvironment;
});

// p13 F1: the phone was offline ~20 s while a reply streamed. Back online, the
// buffered frames decrypt one by one and each lands through ordered delivery
// in its own task, faster than React gets to a non-urgent render. Every commit
// re-set ChatView's "previous reply" target in an effect, which scheduled one
// more render each time, until React threw #185 (Maximum update depth exceeded)
// out of the store update inside "Ordered crypto delivery".
describe('ChatView catch-up burst after an offline gap', () => {
  it('applies a burst of buffered deltas without an update-depth error', async () => {
    const errors: unknown[][] = [];
    const consoleError = vi.spyOn(console, 'error').mockImplementation((...args) => { errors.push(args); });
    render(<ChatView sessionId="s" topInset={56} />);
    const ordered = new OrderedCrypto();
    const route = (inner: InnerMessage | null) => { if (inner) handleDataMessage(inner, { cmdState }); };
    for (let i = 1; i <= 5; i++) route(message('agent_message_delta', { content: `Line ${i}\n` }));
    await screen.findByText(/Line 5/);

    // The burst: each decrypt completes in its own task, like WebCrypto's.
    for (let i = 6; i <= 120; i++) {
      const delta = message('agent_message_delta', { content: `Line ${i}\n` });
      ordered.run('head:"d":0:0', () => new Promise<InnerMessage>((resolve) => setTimeout(() => resolve(delta), 0)), route);
    }
    await waitFor(() => expect(useStore.getState().cards.get('s')?.text).toContain('Line 120'));
    await screen.findByText(/Line 120/);
    consoleError.mockRestore();

    const depthErrors = errors.filter((args) => args.some((arg) => /Maximum update depth|#185/.test(String(arg))));
    expect(depthErrors).toEqual([]);
  });
});
