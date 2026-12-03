/**
 * Tool timing on the wire (`startedAt` / `durationMs`): stamped by Tentacle so
 * a late or reconnecting device shows how long a tool has really run.
 * Real SessionManager on a temp dir, fake adapter, no sockets.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { SessionManager } from '../session-manager.js';
import { RelayClient } from '../relay-client.js';
import { handleConsumerMessage } from '../relay/consumer-messages.js';
import type { AgentAdapter } from '../adapters/base.js';
import { earliestStartedAt, toolTiming, toolTimingFromIso } from '../tool-timing.js';

vi.mock('../logger.js', () => ({
  createLogger: vi.fn(() => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() })),
}));

type Cb = (sessionId: string, event?: Record<string, unknown>) => void;
type Fn = ReturnType<typeof vi.fn>;

describe('tool-timing helpers', () => {
  it('derives startedAt and a non-negative duration', () => {
    const start = Date.UTC(2026, 11, 3, 5, 0, 0);
    expect(toolTiming(start, start + 1500)).toEqual({ startedAt: '2026-12-03T05:00:00.000Z', durationMs: 1500 });
    expect(toolTiming(start, start - 10)).toEqual({ startedAt: '2026-12-03T05:00:00.000Z', durationMs: 0 });
    expect(toolTiming(undefined)).toEqual({});
    expect(toolTiming(Number.NaN)).toEqual({});
  });

  it('reads an ISO start, ignoring missing or malformed ones', () => {
    expect(toolTimingFromIso('2026-12-03T05:00:00.000Z', Date.UTC(2026, 11, 3, 5, 0, 2))).toEqual({
      startedAt: '2026-12-03T05:00:00.000Z', durationMs: 2000,
    });
    expect(toolTimingFromIso(undefined)).toEqual({});
    expect(toolTimingFromIso('not a date')).toEqual({});
  });

  it('picks the earliest start, skipping unknown ones', () => {
    expect(earliestStartedAt(['2026-12-03T05:00:02.000Z', undefined, '2026-12-03T05:00:01.000Z', 'junk'])).toBe('2026-12-03T05:00:01.000Z');
    expect(earliestStartedAt([undefined])).toBeUndefined();
  });
});

function createAdapter() {
  return {
    generateTitle: vi.fn(async () => null),
    setSessionMode: vi.fn(),
    getSessionUsage: vi.fn(() => null),
    setSessionUsage: vi.fn(),
    registerSessionAgent: vi.fn(),
    setTurnIdentity: vi.fn(),
    isTurnSettled: vi.fn(() => false),
    sendMessage: vi.fn(async () => {}),
    respondToQuestion: vi.fn(async () => 'accepted'),
    respondToPermission: vi.fn(async () => {}),
    abortSession: vi.fn(async () => {}),
    killSession: vi.fn(async () => {}),
    resumeSession: vi.fn(async () => {}),
    setSessionModel: vi.fn(async () => {}),
  } as Record<string, unknown>;
}

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'kraki-tool-timing-')); });
afterEach(() => { vi.useRealTimers(); rmSync(dir, { recursive: true, force: true }); });

function build() {
  const sm = new SessionManager(dir);
  const adapter = createAdapter();
  const client = new RelayClient(adapter as unknown as AgentAdapter, sm, {
    relayUrl: 'ws://unused', authMethod: 'open', device: { name: 'Test', role: 'tentacle' },
  });
  const sent: Array<{ type?: string; sessionId?: string; payload?: unknown }> = [];
  const original = client.send.bind(client);
  client.send = ((msg, ...rest) => { sent.push(structuredClone(msg) as never); return original(msg, ...rest); }) as typeof client.send;
  const cb = (name: string) => adapter[name] as Cb;
  const input = (sessionId: string, text: string, clientId: string) =>
    handleConsumerMessage(client, { type: 'send_input', sessionId, deviceId: 'app-1', payload: { text, clientId } });
  const stop = (sessionId: string) =>
    handleConsumerMessage(client, { type: 'abort_session', sessionId, deviceId: 'app-1', payload: {} });
  const cardActions = () => sent.filter((m) => m.type === 'card_action')
    .map((m) => (m.payload as { action: { type: string; payload: Record<string, unknown> } | null }).action);
  return { adapter, client, sm, cb, input, stop, sent, cardActions };
}

/** Trace entries of the session's (only) turn, from trace.jsonl. */
function trace(sm: SessionManager, sessionId: string, turnStartSeq = 1): Array<{ type: string; payload: Record<string, unknown> }> {
  return (sm as unknown as { readTraceEntriesForTurnStart(s: string, t: number): unknown[] })
    .readTraceEntriesForTurnStart(sessionId, turnStartSeq) as Array<{ type: string; payload: Record<string, unknown> }>;
}

async function startTurn(t: ReturnType<typeof build>) {
  const { sessionId } = t.sm.createSession('pi');
  t.input(sessionId, 'run it', 'cid-1');
  await vi.waitFor(() => expect(t.adapter.sendMessage as Fn).toHaveBeenCalledTimes(1));
  return sessionId;
}

describe('a tool\'s start time and duration', () => {
  it('stamps startedAt on the live card and the trace, and durationMs on completion', async () => {
    const t = build();
    const sessionId = await startTurn(t);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.UTC(2026, 11, 3, 5, 0, 0));
    t.cb('onToolStart')(sessionId, { toolName: 'bash', args: { command: 'sleep 1' }, toolCallId: 'tc-1' });
    vi.setSystemTime(Date.UTC(2026, 11, 3, 5, 0, 7, 250));
    t.cb('onToolComplete')(sessionId, { toolName: 'bash', toolCallId: 'tc-1', result: 'ok' });

    const [running, done] = t.cardActions().filter((a) => a?.type === 'tool_start' || a?.type === 'tool_complete');
    expect(running?.payload.startedAt).toBe('2026-12-03T05:00:00.000Z');
    expect(done?.payload.startedAt).toBe('2026-12-03T05:00:00.000Z');
    expect(done?.payload.durationMs).toBe(7250);

    const steps = trace(t.sm, sessionId);
    expect(steps.find((s) => s.type === 'tool_start')?.payload.startedAt).toBe('2026-12-03T05:00:00.000Z');
    expect(steps.find((s) => s.type === 'tool_complete')?.payload).toMatchObject({ startedAt: '2026-12-03T05:00:00.000Z', durationMs: 7250 });
    expect(t.client.toolStartedAtByToolCallId.size).toBe(0);
  });

  it('a reconnecting device gets the original start time in its card snapshot', async () => {
    const t = build();
    const sessionId = await startTurn(t);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.UTC(2026, 11, 3, 5, 0, 0));
    t.cb('onToolStart')(sessionId, { toolName: 'bash', args: { command: 'xcrun simctl list' }, toolCallId: 'tc-1' });
    vi.setSystemTime(Date.UTC(2026, 11, 3, 11, 20, 0));
    const [, action] = t.client.card.snapshot(sessionId);
    expect((action.payload as { action: { payload: Record<string, unknown> } }).action.payload.startedAt).toBe('2026-12-03T05:00:00.000Z');
  });

  it('parallel tools carry the earliest start; the batch is re-sent when that changes', async () => {
    const t = build();
    const sessionId = await startTurn(t);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.UTC(2026, 11, 3, 5, 0, 0));
    t.cb('onToolStart')(sessionId, { toolName: 'bash', args: { command: 'a' }, toolCallId: 'a' });
    vi.setSystemTime(Date.UTC(2026, 11, 3, 5, 1, 0));
    t.cb('onToolStart')(sessionId, { toolName: 'bash', args: { command: 'b' }, toolCallId: 'b' });
    vi.setSystemTime(Date.UTC(2026, 11, 3, 5, 2, 0));
    t.cb('onToolStart')(sessionId, { toolName: 'bash', args: { command: 'c' }, toolCallId: 'c' });
    // The oldest finishes and another starts: still a batch of 2, older start.
    t.cb('onToolComplete')(sessionId, { toolName: 'bash', toolCallId: 'a', result: '' });
    const batches = t.cardActions().filter((a) => a?.type === 'tool_batch').map((a) => a?.payload);
    expect(batches).toEqual([
      { running: 2, startedAt: '2026-12-03T05:00:00.000Z' },
      { running: 3, startedAt: '2026-12-03T05:00:00.000Z' },
      { running: 2, startedAt: '2026-12-03T05:01:00.000Z' },
    ]);
  });

  it('a tool the user stopped closes in the trace with how long it ran', async () => {
    const t = build();
    const sessionId = await startTurn(t);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.UTC(2026, 11, 3, 5, 0, 0));
    t.cb('onToolStart')(sessionId, { toolName: 'bash', args: { command: 'sleep 9999' }, toolCallId: 'tc-1' });
    vi.setSystemTime(Date.UTC(2026, 11, 3, 5, 14, 0));
    t.stop(sessionId);
    await vi.waitFor(() => expect(t.adapter.abortSession as Fn).toHaveBeenCalled());
    await vi.waitFor(() => expect(trace(t.sm, sessionId).some((s) => s.type === 'tool_complete')).toBe(true));
    const closed = trace(t.sm, sessionId).find((s) => s.type === 'tool_complete')?.payload;
    expect(closed).toMatchObject({ termination: 'cancelled', startedAt: '2026-12-03T05:00:00.000Z' });
    // 14 minutes, plus the few ms the faked clock advanced while waitFor polled.
    expect(closed?.durationMs as number).toBeGreaterThanOrEqual(14 * 60_000);
    expect(closed?.durationMs as number).toBeLessThan(14 * 60_000 + 5_000);
    expect(t.client.toolStartedAtByToolCallId.size).toBe(0);
  });

  it('re-sends a repeated completion of the same call when its timing changed', async () => {
    const t = build();
    const sessionId = await startTurn(t);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.UTC(2026, 11, 3, 5, 0, 0));
    t.cb('onToolStart')(sessionId, { toolName: 'agent', args: { task: 'x' }, toolCallId: 'sub-1' });
    vi.setSystemTime(Date.UTC(2026, 11, 3, 5, 0, 2));
    // A background subagent completes twice: its launch receipt, then its
    // report. The second completion's timing differs and must reach the apps.
    t.cb('onToolComplete')(sessionId, { toolName: 'agent', toolCallId: 'sub-1', result: 'launched' });
    vi.setSystemTime(Date.UTC(2026, 11, 3, 5, 4, 0));
    t.cb('onToolComplete')(sessionId, { toolName: 'agent', toolCallId: 'sub-1', result: 'report' });
    const done = t.cardActions().filter((a) => a?.type === 'tool_complete');
    expect(done).toHaveLength(2);
    expect(done[0]?.payload.durationMs).toBe(2000);
    expect(done[1]?.payload).not.toHaveProperty('durationMs');
    // And the card the apps hold matches what was broadcast last.
    expect(t.client.card.state(sessionId).action?.payload).not.toHaveProperty('durationMs');
  });

  it('two sessions reusing a toolCallId keep their own start times', async () => {
    const t = build();
    const a = await startTurn(t);
    const { sessionId: b } = t.sm.createSession('pi');
    t.input(b, 'run it too', 'cid-2');
    await vi.waitFor(() => expect(t.adapter.sendMessage as Fn).toHaveBeenCalledTimes(2));
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.UTC(2026, 11, 3, 5, 0, 0));
    t.cb('onToolStart')(a, { toolName: 'bash', args: { command: 'a' }, toolCallId: 'call_1' });
    vi.setSystemTime(Date.UTC(2026, 11, 3, 5, 0, 10));
    t.cb('onToolStart')(b, { toolName: 'bash', args: { command: 'b' }, toolCallId: 'call_1' });
    vi.setSystemTime(Date.UTC(2026, 11, 3, 5, 0, 20));
    t.cb('onToolComplete')(a, { toolName: 'bash', toolCallId: 'call_1', result: '' });
    vi.setSystemTime(Date.UTC(2026, 11, 3, 5, 0, 25));
    t.cb('onToolComplete')(b, { toolName: 'bash', toolCallId: 'call_1', result: '' });
    expect(trace(t.sm, a).find((s) => s.type === 'tool_complete')?.payload.durationMs).toBe(20_000);
    const bTurn = t.sm.getMeta(b)?.currentTurnStartSeq ?? 0;
    expect(trace(t.sm, b, bTurn).find((s) => s.type === 'tool_complete')?.payload.durationMs).toBe(15_000);
    expect(t.client.toolStartedAtByToolCallId.size).toBe(0);
  });

  it('a completion without a matching start carries no timing', async () => {
    const t = build();
    const sessionId = await startTurn(t);
    t.cb('onToolComplete')(sessionId, { toolName: 'bash', toolCallId: 'never-started', result: '' });
    const done = trace(t.sm, sessionId).find((s) => s.type === 'tool_complete')?.payload;
    expect(done).toBeDefined();
    expect(done).not.toHaveProperty('startedAt');
    expect(done).not.toHaveProperty('durationMs');
  });

  it('deleting a session drops its tools\' start times', async () => {
    const t = build();
    const sessionId = await startTurn(t);
    t.cb('onToolStart')(sessionId, { toolName: 'bash', args: { command: 'x' }, toolCallId: 'tc-1' });
    expect(t.client.toolStartedAtByToolCallId.size).toBe(1);
    const { purgeSessionToolState } = await import('../relay/turns.js');
    purgeSessionToolState(t.client, sessionId);
    expect(t.client.toolStartedAtByToolCallId.size).toBe(0);
  });
});
