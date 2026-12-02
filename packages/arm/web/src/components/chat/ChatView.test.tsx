import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { ChatView } from './ChatView';
import { useStore } from '../../hooks/useStore';
import { agentNavigationColors } from '../../lib/color';
import { useOutbox } from '../../lib/chat/outbox';
import { messageProvider } from '../../lib/message-provider';
import { wsClient } from '../../lib/ws-client';
import type { ChatMessage } from '../../types/store';
import type { ChatRow } from './Bubble';
import { i18next } from '../../i18n';

const viewport = vi.hoisted(() => ({ narrow: false }));
vi.mock('../../hooks/useNarrow', () => ({ useNarrow: () => viewport.narrow }));

vi.mock('./ChatScroller', () => ({
  ChatScroller: ({ rows }: { rows: ChatRow[] }) => <>
    <div data-testid="live-rows">{rows.filter((r) => r.kind === 'live').length}</div>
    <div data-testid="live-text">{rows.find((r) => r.kind === 'live')?.card?.text}</div>
    <div data-testid="live-action">{rows.find((r) => r.kind === 'live')?.card?.action?.type}</div>
    {rows.map((row) => row.kind === 'spine' && row.item.question?.outcome?.message
      ? <div key={row.key} data-testid="question-outcome">{row.item.question.outcome.message}</div> : null)}
  </>,
}));

const { getMessagesInRange } = vi.hoisted(() => ({
  getMessagesInRange: vi.fn(async () => [] as ChatMessage[]),
}));
vi.mock('../../lib/message-db', () => ({
  putMessage: async () => {},
  putMessages: async () => {},
  deleteSessionMessages: async () => {},
  getMessagesInRange,
}));
vi.mock('./Composer', () => ({
  composerIntent: () => 'steer', composerTarget: () => 'conversation',
  Composer: ({ canAbort }: { canAbort: boolean }) => canAbort ? <button>Stop</button> : null,
}));

beforeEach(() => {
  viewport.narrow = false;
  useStore.setState({ sessions: new Map(), runtimeStatuses: new Map(), messages: new Map(), cards: new Map(), cardHoldUntil: new Map(), historyCaughtUpThrough: new Map() });
});

afterEach(async () => { cleanup(); await i18next.changeLanguage('en'); });

describe('ChatView history navigation', () => {
  it('keeps the latest-button styling hook when its accessible label changes', async () => {
    render(<ChatView sessionId="s" topInset={40} />);
    expect(screen.getByRole('button', { name: 'Jump to latest' })).toHaveClass('is-latest');
    await act(async () => { await i18next.changeLanguage('zh-Hans'); });
    expect(screen.getByRole('button', { name: '跳至最新' })).toHaveClass('is-latest');
    expect(screen.getByRole('button', { name: '上一条回复' })).not.toHaveClass('is-latest');
  });

  it('sets the shared native session tint and fixed Mac clearance without changing mobile clearance', () => {
    const { container, rerender } = render(<ChatView sessionId="mv23g6gx-gq3i4yy8" topInset={40} />);
    const jump = container.querySelector<HTMLElement>('.kjump')!;
    expect(jump.style.bottom).toBe('57px');
    expect(jump.style.getPropertyValue('--k-jump-light')).toBe('hsl(95 70% 45%)');
    expect(jump.style.getPropertyValue('--k-jump-dark')).toBe(agentNavigationColors('mv23g6gx-gq3i4yy8').dark);
    viewport.narrow = true;
    rerender(<ChatView sessionId="mv23g6gx-gq3i4yy8" topInset={64} />);
    expect(jump.style.bottom).toBe('80px');
    expect(screen.getByRole('button', { name: 'Previous reply' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Jump to latest' })).toBeInTheDocument();
  });
});

describe('ChatView pending question live-row visibility', () => {
  const question = { type: 'agent_message', seq: 1, sessionId: 's', deviceId: 'd', timestamp: '',
    payload: { content: '', question: { id: 'q', text: 'Which parity color?', choices: ['Amber', 'Teal'] } } };

  function waitingCard(text = '', action: unknown = null) {
    useStore.setState({
      sessions: new Map([['s', { id: 's', state: 'active', lastSeq: 1 } as never]]),
      messages: new Map([['s', [question as never]]]),
      cards: new Map([['s', { text, action, closed: false } as never]]),
    });
  }

  it('refreshes a frozen question outcome after a language switch without new messages', async () => {
    waitingCard();
    const messages = [question, { type: 'interrupted_turn', seq: 2, sessionId: 's', deviceId: 'd', timestamp: '',
      payload: { reason: 'process_lost' } }] as ChatMessage[];
    useStore.setState({
      sessions: new Map([['s', { id: 's', state: 'idle', lastSeq: 2 } as never]]),
      messages: new Map([['s', messages]]),
    });
    render(<ChatView sessionId="s" topInset={40} />);
    expect(screen.getByTestId('question-outcome')).toHaveTextContent('Agent process was lost');
    await act(async () => { await i18next.changeLanguage('zh-Hans'); });
    expect(screen.getByTestId('question-outcome')).toHaveTextContent('Agent 进程已丢失');
    expect(useStore.getState().messages.get('s')).toBe(messages);
    await act(async () => { await i18next.changeLanguage('en'); });
    expect(screen.getByTestId('question-outcome')).toHaveTextContent('Agent process was lost');
  });

  it.each(['', ' \n '])('does not draw a typing row for blank draft %j under a pending question, even if the card reopened', (text) => {
    waitingCard(text);
    render(<ChatView sessionId="s" topInset={56} />);
    expect(screen.getByTestId('live-rows')).toHaveTextContent('0');
  });

  it('preserves genuine streamed prose after a pending question', () => {
    waitingCard('Reading another file.');
    render(<ChatView sessionId="s" topInset={56} />);
    expect(screen.getByTestId('live-rows')).toHaveTextContent('1');
  });

  it.each([
    { type: 'tool_start', payload: { toolName: 'read' } },
    { type: 'tool_complete', payload: { toolName: 'read' } },
    { type: 'tool_batch', payload: { running: 6 } },
  ])('keeps parallel $type activity out of a second bubble under the newest open question', (action) => {
    waitingCard('', action);
    render(<ChatView sessionId="s" topInset={56} />);
    expect(screen.getByTestId('live-rows')).toHaveTextContent('0');
  });

  it('preserves a pending permission after a pending question', () => {
    waitingCard('', { type: 'permission', payload: { id: 'p' } });
    render(<ChatView sessionId="s" topInset={56} />);
    expect(screen.getByTestId('live-rows')).toHaveTextContent('1');
  });

  it('shows parallel tool activity again once the question has been answered', () => {
    waitingCard('', { type: 'tool_batch', payload: { running: 6 } });
    useStore.setState({
      sessions: new Map([['s', { id: 's', state: 'active', lastSeq: 2 } as never]]),
      messages: new Map([['s', [question, { type: 'user_message', seq: 2, sessionId: 's',
        payload: { content: 'Amber', answerTo: 'q' } }] as never]]),
    });
    render(<ChatView sessionId="s" topInset={56} />);
    expect(screen.getByTestId('live-rows')).toHaveTextContent('1');
  });

  it('keeps the empty typing row for an active turn with no pending question', () => {
    waitingCard();
    useStore.setState({ messages: new Map() });
    render(<ChatView sessionId="s" topInset={56} />);
    expect(screen.getByTestId('live-rows')).toHaveTextContent('1');
  });

  it.each([
    ['sending', '1'],
    ['failed', '0'],
  ])('a %s pending answer: only one that can still reach the agent closes the question', (state, liveRows) => {
    waitingCard();
    useOutbox.setState({ entries: [{ clientId: 'c1', sessionId: 's', text: 'Amber', answerTo: 'q', state, order: 1, createdAt: 0 } as never] });
    render(<ChatView sessionId="s" topInset={56} />);
    // Answered → the turn resumes (typing row). Failed → the question stays
    // open and answerable, so no typing row (Mac excludes failed answers).
    expect(screen.getByTestId('live-rows')).toHaveTextContent(liveRows);
    useOutbox.setState({ entries: [] });
  });

  it('a question landing keeps a parallel open permission actionable (Mac CardTurnGate)', () => {
    const permission = { type: 'permission', payload: { id: 'p1', toolName: 'shell', description: 'rm -rf build' } };
    useStore.setState({
      sessions: new Map([['s', { id: 's', state: 'active', lastSeq: 0 } as never]]),
      messages: new Map([['s', []]]),
      cards: new Map([['s', { text: 'Let me check something', action: permission, closed: false } as never]]),
    });
    useStore.getState().appendMessage('s', question as never);
    const card = useStore.getState().cards.get('s')!;
    expect(card.closed).toBe(false);
    expect(card.text).toBe('');
    expect(card.action).toEqual(permission);
    render(<ChatView sessionId="s" topInset={56} />);
    expect(screen.getByTestId('live-rows')).toHaveTextContent('1');
  });

  it('a question with no parallel action still ends the live bubble', () => {
    useStore.setState({
      sessions: new Map([['s', { id: 's', state: 'active', lastSeq: 0 } as never]]),
      messages: new Map([['s', []]]),
      cards: new Map([['s', { text: 'Which one?', action: null, closed: false } as never]]),
    });
    useStore.getState().appendMessage('s', question as never);
    expect(useStore.getState().cards.get('s')!.closed).toBe(true);
    render(<ChatView sessionId="s" topInset={56} />);
    expect(screen.getByTestId('live-rows')).toHaveTextContent('0');
  });

  it('resumes the typing row once the question has been answered', () => {
    waitingCard();
    useStore.setState({
      sessions: new Map([['s', { id: 's', state: 'active', lastSeq: 2 } as never]]),
      messages: new Map([['s', [question, { type: 'user_message', seq: 2, sessionId: 's',
        payload: { content: 'Amber', answerTo: 'q' } }] as never]]),
    });
    render(<ChatView sessionId="s" topInset={56} />);
    expect(screen.getByTestId('live-rows')).toHaveTextContent('1');
  });
});

// Owner report 2026-12-02 (pi): after answering a question, the agent's tool
// step from before it asked appeared for an instant as a live row under the
// answer, until the answer's echo opened the new card turn.
describe('ChatView tool activity carried over from before an answer', () => {
  const question = { type: 'agent_message', seq: 2, sessionId: 's', deviceId: 'd', timestamp: '',
    payload: { content: '', question: { id: 'q', text: 'Which parity color?', choices: ['Amber', 'Teal'] } } };
  const osascript = { type: 'tool_complete', payload: { toolName: 'bash', args: { command: 'osascript -e beep' } } };

  /** The agent ran `action` (pi swallows its own `ask_user` step), then asked:
   *  the question lands as the store lands it, keeping the action slot. */
  function askAfter(action: unknown, text = '') {
    useStore.setState({
      sessions: new Map([['s', { id: 's', state: 'active', lastSeq: 1 } as never]]),
      messages: new Map([['s', [{ type: 'user_message', seq: 1, sessionId: 's', deviceId: 'd', timestamp: '',
        payload: { content: 'pick a color' } } as never]]]),
      cards: new Map([['s', { text, action, closed: false } as never]]),
      withdrawnQuestions: new Map(),
    });
    useStore.getState().appendMessage('s', question as never);
    const session = useStore.getState().sessions.get('s')!;
    useStore.getState().upsertSession({ ...session, lastSeq: 2 });
  }
  const answer = (text: string, state = 'sending') => ({ clientId: 'c1', sessionId: 's', text, answerTo: 'q', state, order: 1, createdAt: 0 });
  function echo(text: string, extra: Record<string, unknown> = { answerTo: 'q' }) {
    act(() => {
      useStore.getState().appendMessage('s', { type: 'user_message', seq: 3, sessionId: 's', deviceId: 'd', timestamp: '',
        payload: { content: text, clientId: 'c1', ...extra } } as never);
      useOutbox.setState({ entries: [] });
    });
  }
  afterEach(() => { cleanup(); useOutbox.setState({ entries: [] }); });

  it.each([
    ['a choice', 'Amber', 'sending'],
    ['a typed answer', 'the teal one, but darker', 'sending'],
    ['a choice whose echo is slow', 'Amber', 'unconfirmed'],
  ])('%s never draws the step the agent ran before asking under the answer', (_kind, text, state) => {
    askAfter(osascript);
    render(<ChatView sessionId="s" topInset={56} />);
    expect(screen.getByTestId('live-rows')).toHaveTextContent('0');
    act(() => { useOutbox.setState({ entries: [answer(text, state) as never] }); });
    expect(screen.getByTestId('live-action')).toBeEmptyDOMElement();
    echo(text);
    expect(screen.getByTestId('live-action')).toBeEmptyDOMElement();
    // The agent's genuinely new step after the answer shows as usual.
    act(() => { useStore.getState().setCardAction('s', { type: 'tool_start', payload: { toolName: 'read' } } as never); });
    expect(screen.getByTestId('live-rows')).toHaveTextContent('1');
    expect(screen.getByTestId('live-action')).toHaveTextContent('tool_start');
  });

  it.each([
    { type: 'tool_start', payload: { toolName: 'read' } },
    { type: 'tool_batch', payload: { running: 2 } },
  ])('a $type still running beside the question stays in Steps until the echo opens the new turn', (running) => {
    askAfter(running);
    useOutbox.setState({ entries: [answer('Amber') as never] });
    render(<ChatView sessionId="s" topInset={56} />);
    expect(screen.getByTestId('live-action')).toBeEmptyDOMElement();
    // Its own next update before the echo is still activity from before the answer.
    act(() => { useStore.getState().setCardAction('s', { type: 'tool_batch', payload: { running: 1 } } as never); });
    expect(screen.getByTestId('live-action')).toBeEmptyDOMElement();
    echo('Amber');
    act(() => { useStore.getState().setCardAction('s', { type: 'tool_batch', payload: { running: 1 } } as never); });
    expect(screen.getByTestId('live-action')).toHaveTextContent('tool_batch');
  });

  it('keeps draft words and a waiting permission under a pending answer', () => {
    askAfter(osascript);
    useOutbox.setState({ entries: [answer('Amber') as never] });
    render(<ChatView sessionId="s" topInset={56} />);
    act(() => { useStore.getState().applyCardMessage('s', 'Checking the other file.'); });
    expect(screen.getByTestId('live-text')).toHaveTextContent('Checking the other file.');
    expect(screen.getByTestId('live-action')).toBeEmptyDOMElement();
    act(() => { useStore.getState().setCardAction('s', { type: 'permission', payload: { id: 'p', toolName: 'bash' } } as never); });
    expect(screen.getByTestId('live-action')).toHaveTextContent('permission');
  });

  it('a withdrawn question does not hide the agent\'s new tools under an answer that crossed it', () => {
    askAfter(osascript);
    useOutbox.setState({ entries: [answer('Amber') as never] });
    render(<ChatView sessionId="s" topInset={56} />);
    expect(screen.getByTestId('live-action')).toBeEmptyDOMElement();
    act(() => {
      useStore.getState().withdrawQuestion('s', 'q');
      useStore.getState().setCardAction('s', { type: 'tool_start', payload: { toolName: 'read' } } as never);
    });
    expect(screen.getByTestId('live-action')).toHaveTextContent('tool_start');
  });

  it('a failed answer reopens the question, which keeps the step hidden', () => {
    askAfter(osascript);
    useOutbox.setState({ entries: [answer('Amber', 'failed') as never] });
    render(<ChatView sessionId="s" topInset={56} />);
    expect(screen.getByTestId('live-rows')).toHaveTextContent('0');
  });

  it('a plain message sent while the question is open does not draw the step either', () => {
    askAfter(osascript);
    useOutbox.setState({ entries: [{ ...answer('never mind, use blue'), answerTo: undefined } as never] });
    render(<ChatView sessionId="s" topInset={56} />);
    expect(screen.getByTestId('live-rows')).toHaveTextContent('0');
    // Tentacle records it as the answer to the sole open question.
    echo('never mind, use blue');
    expect(screen.getByTestId('live-action')).toBeEmptyDOMElement();
  });
});

describe('ChatView subscription snapshot catch-up', () => {
  function userMessage(seq: number): ChatMessage {
    return { type: 'user_message', seq, sessionId: 's', deviceId: 'd', timestamp: '', payload: { content: `Prompt ${seq}` } };
  }

  function heldSnapshot(head = 100) {
    useStore.setState({
      sessions: new Map([['s', { id: 's', deviceId: 'd', deviceName: 'Mac', agent: 'pi', state: 'active', messageCount: head, lastSeq: head, readSeq: Math.min(10, head) }]]),
      messages: new Map([['s', [userMessage(10)]]]),
      cards: new Map([['s', { text: 'Snapshot draft', action: null }]]),
      cardHoldUntil: new Map([['s', head]]),
    });
    messageProvider.setTentacleInfo('s', head, 'd');
  }

  beforeEach(() => {
    messageProvider.clear();
    getMessagesInRange.mockReset();
    getMessagesInRange.mockResolvedValue([]);
  });
  afterEach(async () => {
    messageProvider.clear();
    await vi.dynamicImportSettled();
    messageProvider.setSend((msg) => wsClient.sendEncrypted(msg));
  });

  it('holds the current draft and live updates while range delivery is delayed at cached seq 10', async () => {
    heldSnapshot();
    const sent: Record<string, unknown>[] = [];
    messageProvider.setSend((msg) => sent.push(msg));
    render(<ChatView sessionId="s" topInset={56} />);
    act(() => { messageProvider.reconcileTail('s', 100); });
    await vi.waitFor(() => expect(sent[0]?.payload).toMatchObject({ fromSeq: 51, toSeq: 100 }));
    expect(screen.getByTestId('live-rows')).toHaveTextContent('0');

    act(() => {
      useStore.getState().applyCardMessage('s', ' and newer words');
      useStore.getState().setCardAction('s', { type: 'permission', payload: { id: 'p', toolName: 'bash', args: {}, description: 'Run command' } });
    });
    expect(screen.getByTestId('live-rows')).toHaveTextContent('0');
    expect(useStore.getState().cards.get('s')?.text).toBe('Snapshot draft and newer words');

    await act(async () => {
      messageProvider.handleRangeBatch('s', Array.from({ length: 50 }, (_, i) => userMessage(51 + i)), 51, 100, false);
      // The tail completes the catch-up; the bounded bridge repair (11–50)
      // may still be loading afterwards and must not hold the card.
      await vi.waitFor(() => expect(useStore.getState().historyCaughtUpThrough.get('s')).toBe(100));
    });
    expect(screen.getByTestId('live-rows')).toHaveTextContent('1');
    expect(screen.getByTestId('live-text')).toHaveTextContent('Snapshot draft and newer words');
    expect(useStore.getState().sessions.get('s')).toMatchObject({ lastSeq: 100, readSeq: 10 });
  });

  it('releases the hold when the authoritative tail is delivered from IDB', async () => {
    heldSnapshot();
    getMessagesInRange.mockResolvedValue(Array.from({ length: 50 }, (_, i) => userMessage(51 + i)));
    const send = vi.fn();
    messageProvider.setSend(send);
    render(<ChatView sessionId="s" topInset={56} />);
    expect(screen.getByTestId('live-rows')).toHaveTextContent('0');
    await act(async () => { await messageProvider.fetchRange('s', 51, 100); });
    expect(send).not.toHaveBeenCalled();
    expect(screen.getByTestId('live-rows')).toHaveTextContent('1');
  });

  it.each(['sparse', 'empty'] as const)('releases a legacy head 9 hold after a successful %s tail response ending at persistent row 2', async (response) => {
    heldSnapshot(9);
    const persistent = [userMessage(1), { ...userMessage(2), type: 'agent_message' as const }];
    // Sparse rows arrive from the server; only the empty-response variant
    // already has them cached (so its actual request starts at seq 3).
    if (response === 'empty') {
      useStore.setState({ messages: new Map([['s', persistent]]) });
      getMessagesInRange.mockResolvedValue(persistent);
    } else useStore.setState({ messages: new Map([['s', []]]) });
    const send = vi.fn();
    messageProvider.setSend(send);
    render(<ChatView sessionId="s" topInset={56} />);
    act(() => { messageProvider.reconcileTail('s', 9); });
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'request_session_messages_range' })));
    expect(screen.getByTestId('live-rows')).toHaveTextContent('0');
    await act(async () => {
      messageProvider.handleRangeBatch('s', response === 'sparse' ? persistent : [], response === 'sparse' ? 1 : 0, response === 'sparse' ? 2 : 0, false);
      await vi.waitFor(() => expect(messageProvider.isLoading('s')).toBe(false));
    });
    expect(screen.getByTestId('live-rows')).toHaveTextContent('1');
    expect(useStore.getState().historyCaughtUpThrough.get('s')).toBe(9);
    expect(useStore.getState().cardHoldUntil.get('s')).toBe(9);
    expect(Math.max(...useStore.getState().messages.get('s')!.map((m) => m.seq))).toBe(2);
  });

  it('releases a waiting permission after the bounded range timeout without claiming coverage', async () => {
    vi.useFakeTimers();
    try {
      heldSnapshot();
      useStore.getState().setCardAction('s', { type: 'permission', payload: { id: 'p', toolName: 'bash', args: {}, description: 'Run command' } });
      let requestedAt = 0;
      const send = vi.fn(() => { requestedAt = Date.now(); });
      messageProvider.setSend(send);
      render(<ChatView sessionId="s" topInset={56} />);
      act(() => { messageProvider.reconcileTail('s', 100); });
      await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
      await act(async () => { await vi.advanceTimersByTimeAsync(requestedAt + 9_999 - Date.now()); });
      expect(screen.getByTestId('live-rows')).toHaveTextContent('0');
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(messageProvider.isLoading('s')).toBe(false);
      expect(screen.getByTestId('live-rows')).toHaveTextContent('1');
      expect(useStore.getState().cards.get('s')?.action?.type).toBe('permission');
      expect(useStore.getState().historyCaughtUpThrough.has('s')).toBe(false);
      expect(useStore.getState().cardHoldUntil.has('s')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not release a newer snapshot hold when an older catch-up times out', async () => {
    vi.useFakeTimers();
    try {
      heldSnapshot();
      const send = vi.fn();
      messageProvider.setSend(send);
      render(<ChatView sessionId="s" topInset={56} />);
      act(() => { messageProvider.reconcileTail('s', 100); });
      await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
      act(() => { useStore.getState().holdCard('s', 200); });
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
      expect(screen.getByTestId('live-rows')).toHaveTextContent('0');
      expect(useStore.getState().cardHoldUntil.get('s')).toBe(200);
      expect(useStore.getState().historyCaughtUpThrough.has('s')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not count a cancelled fetch response as coverage for a replacement snapshot', async () => {
    heldSnapshot();
    const send = vi.fn();
    messageProvider.setSend(send);
    render(<ChatView sessionId="s" topInset={56} />);
    let fetch!: Promise<void>;
    act(() => { fetch = messageProvider.fetchRange('s', 51, 100, { foreground: true }); });
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    await act(async () => {
      messageProvider.handleRangeBatch('s', [], 0, 0, false);
      messageProvider.clear();
      expect(useStore.getState().cardHoldUntil.has('s')).toBe(false);
      useStore.getState().holdCard('s', 100);
      await fetch;
    });
    expect(screen.getByTestId('live-rows')).toHaveTextContent('0');
    expect(useStore.getState().historyCaughtUpThrough.has('s')).toBe(false);
  });

  it('does not release a snapshot hold for a partial range, another session, or transient seqs', () => {
    heldSnapshot();
    render(<ChatView sessionId="s" topInset={56} />);
    act(() => {
      messageProvider.handleRangeBatch('s', [userMessage(90)], 90, 90, true);
      messageProvider.handleRangeBatch('other', [{ ...userMessage(100), sessionId: 'other' }], 100, 100, false);
      useStore.getState().appendMessage('s', { type: 'active', seq: 100, sessionId: 's', deviceId: 'd', timestamp: '', payload: {} });
      useStore.getState().appendMessage('s', { ...userMessage(100.5) });
      const session = useStore.getState().sessions.get('s')!;
      useStore.getState().upsertSession({ ...session, lastSeq: 90 });
    });
    expect(screen.getByTestId('live-rows')).toHaveTextContent('0');
    act(() => { messageProvider.handleRangeBatch('s', [userMessage(100)], 100, 100, false); });
    expect(screen.getByTestId('live-rows')).toHaveTextContent('1');
  });

  it('keeps later live actions behind an initially empty subscription snapshot hold', () => {
    heldSnapshot();
    useStore.setState({ cards: new Map() });
    render(<ChatView sessionId="s" topInset={56} />);
    act(() => { useStore.getState().setCardAction('s', { type: 'tool_start', payload: { toolName: 'bash', toolCallId: 't' } }); });
    expect(screen.getByTestId('live-rows')).toHaveTextContent('0');
    act(() => { useStore.getState().appendMessage('s', userMessage(100)); });
    expect(screen.getByTestId('live-rows')).toHaveTextContent('1');
  });

  it('shows a zero-head snapshot immediately without history', () => {
    heldSnapshot(0);
    useStore.setState({ messages: new Map() });
    render(<ChatView sessionId="s" topInset={56} />);
    expect(screen.getByTestId('live-rows')).toHaveTextContent('1');
  });
});

describe('ChatView compaction indicator', () => {
  it('does not show the capsule for an idle session', () => {
    render(<ChatView sessionId="s" topInset={56} />);
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('shows runtime compaction without an empty live bubble and keeps Stop available', () => {
    useStore.setState({
      runtimeStatuses: new Map([['s', { status: 'compacting' }]]),
      cards: new Map([['s', { text: '', closed: false } as never]]),
    });
    render(<ChatView sessionId="s" topInset={56} />);
    expect(screen.getByRole('status', { name: 'Compacting context' })).toHaveTextContent('Compacting context…');
    expect(screen.getByRole('button', { name: 'Stop' })).toBeInTheDocument();
    expect(screen.getByTestId('live-rows')).toHaveTextContent('0');
  });

  it('keeps an in-flight tool card visible while compacting', () => {
    useStore.setState({
      runtimeStatuses: new Map([['s', { status: 'compacting' }]]),
      cards: new Map([['s', { text: '', closed: false, action: { type: 'tool_start', payload: { toolName: 'bash' } } } as never]]),
    });
    render(<ChatView sessionId="s" topInset={56} />);
    expect(screen.getByRole('status')).toBeInTheDocument();
    expect(screen.getByTestId('live-rows')).toHaveTextContent('1');
  });

  it('shows session-state compaction and removes it when idle', () => {
    useStore.setState({ sessions: new Map([['s', { id: 's', state: 'compacting' } as never]]) });
    const { rerender } = render(<ChatView sessionId="s" topInset={56} />);
    expect(screen.getByRole('status')).toBeInTheDocument();
    useStore.setState({ sessions: new Map([['s', { id: 's', state: 'idle' } as never]]) });
    rerender(<ChatView sessionId="s" topInset={56} />);
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });
});
