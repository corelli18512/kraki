import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { vi } from 'vitest';
import { useStore } from '../../hooks/useStore';
import i18next from 'i18next';
const changeLanguage = (lang: string) => i18next.changeLanguage(lang);
import {
  TOOL_TIMER_THRESHOLD_MS, formatToolClock, formatToolDuration, formatToolStart, startedAtMs, timerFreeze,
  toolElapsedMs, useToolNow,
} from './tool-timer';

const H = 3_600_000;
const M = 60_000;

describe('tool timer formatting', () => {
  it('shows digits only: m:ss under an hour, h:mm:ss after', () => {
    expect(formatToolClock(0)).toBe('0:00');
    expect(formatToolClock(45_900)).toBe('0:45');
    expect(formatToolClock(3 * M + 12_000)).toBe('3:12');
    expect(formatToolClock(10 * M)).toBe('10:00');
    expect(formatToolClock(6 * H + 20 * M + 13_000)).toBe('6:20:13');
    expect(formatToolClock(-5)).toBe('0:00');
  });

  it('words a duration in the app language', async () => {
    await changeLanguage('en');
    expect(formatToolDuration(45_000)).toBe('45s');
    expect(formatToolDuration(2 * M + 14_000)).toBe('2m 14s');
    expect(formatToolDuration(6 * H + 20 * M + 13_000)).toBe('6h 20m');
    await changeLanguage('zh-Hans');
    expect(formatToolDuration(45_000)).toBe('45 秒');
    expect(formatToolDuration(2 * M + 14_000)).toBe('2 分 14 秒');
    expect(formatToolDuration(6 * H + 20 * M + 13_000)).toBe('6 小时 20 分钟');
    await changeLanguage('en');
  });

  it('gives the start as a time today, with the date on another day', async () => {
    await changeLanguage('en');
    const now = new Date(2026, 11, 3, 22, 0).getTime();
    expect(formatToolStart(new Date(2026, 11, 3, 16, 15).getTime(), now)).toMatch(/4:15|16:15/);
    expect(formatToolStart(new Date(2026, 11, 2, 16, 15).getTime(), now)).toMatch(/Dec/);
  });
});

describe('tool elapsed time', () => {
  it('reads the ISO start the computer stamped', () => {
    expect(startedAtMs('2026-12-03T05:00:00.000Z')).toBe(Date.UTC(2026, 11, 3, 5));
    expect(startedAtMs(undefined)).toBeUndefined();
    expect(startedAtMs('junk')).toBeUndefined();
  });

  it('counts from the start, never negative (clock skew)', () => {
    expect(toolElapsedMs(1000, 61_000, undefined)).toBe(60_000);
    expect(toolElapsedMs(5000, 1000, undefined)).toBe(0);
    expect(toolElapsedMs(undefined, 1000, undefined)).toBeUndefined();
  });

  it('stops at when the computer was last seen; unknown or before the start → none', () => {
    expect(toolElapsedMs(0, 10 * H, 2 * H)).toBe(2 * H);
    // A stopped timer uses when it was last seen, not a stale "now" (the
    // previous tick, which can be earlier than that).
    expect(toolElapsedMs(0, 2 * H - 900, 2 * H)).toBe(2 * H);
    expect(toolElapsedMs(0, 10 * H, null)).toBeUndefined();
    expect(toolElapsedMs(5 * H, 10 * H, 2 * H)).toBeUndefined();
  });
});

describe('timerFreeze from presence', () => {
  const base = { pendingGreetingIds: new Set<string>(), linkedDeviceIds: new Set<string>(), thisPCStartingId: null, sessions: new Map([['s', { id: 's', deviceId: 'mac' }]]) };
  const dev = (online: boolean, lastSeen?: string) => new Map([['mac', { id: 'mac', name: 'Mac', role: 'tentacle', online, lastSeen }]]);
  it('keeps ticking while online or while presence is not known yet', () => {
    expect(timerFreeze({ ...base, presenceKnown: true, devices: dev(true) } as never, 's')).toBeUndefined();
    expect(timerFreeze({ ...base, presenceKnown: false, devices: dev(false, '2026-12-03T05:00:00Z') } as never, 's')).toBeUndefined();
  });
  it('freezes at last seen when known offline; null when that is unknown', () => {
    expect(timerFreeze({ ...base, presenceKnown: true, devices: dev(false, '2026-12-03T05:00:00Z') } as never, 's')).toBe(Date.UTC(2026, 11, 3, 5));
    expect(timerFreeze({ ...base, presenceKnown: true, devices: dev(false) } as never, 's')).toBeNull();
  });
});

describe('a computer going offline records when it was last seen', () => {
  afterEach(() => useStore.setState({ devices: new Map() }));
  it('stamps lastSeen on online → offline only', () => {
    useStore.setState({ devices: new Map([['mac', { id: 'mac', name: 'Mac', role: 'tentacle', online: true, lastSeen: '2026-01-01T00:00:00Z' } as never]]) });
    const before = Date.now();
    useStore.getState().setDeviceOnline('mac', false);
    const lastSeen = Date.parse(useStore.getState().devices.get('mac')?.lastSeen ?? '');
    expect(lastSeen).toBeGreaterThanOrEqual(before);
    useStore.getState().setDeviceOnline('mac', false);
    expect(Date.parse(useStore.getState().devices.get('mac')?.lastSeen ?? '')).toBe(lastSeen);
  });
});

describe('useToolNow', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(Date.UTC(2026, 11, 3, 5)); });
  afterEach(() => vi.useRealTimers());

  it('waits until the threshold, then ticks every second', () => {
    const start = Date.now() - (TOOL_TIMER_THRESHOLD_MS - 2_500);
    const { result } = renderHook(() => useToolNow(start, undefined, TOOL_TIMER_THRESHOLD_MS));
    const first = result.current;
    act(() => { vi.advanceTimersByTime(2_000); });
    expect(result.current).toBe(first);
    act(() => { vi.advanceTimersByTime(600); });
    expect(result.current - start).toBeGreaterThanOrEqual(TOOL_TIMER_THRESHOLD_MS);
    const crossed = result.current;
    act(() => { vi.advanceTimersByTime(1_000); });
    expect(result.current).toBeGreaterThan(crossed);
  });

  it('does not tick when frozen or without a start', () => {
    const { result } = renderHook(() => useToolNow(Date.now() - H, 123, 0));
    const first = result.current;
    act(() => { vi.advanceTimersByTime(5_000); });
    expect(result.current).toBe(first);
    const none = renderHook(() => useToolNow(undefined, undefined, 0));
    const n0 = none.result.current;
    act(() => { vi.advanceTimersByTime(5_000); });
    expect(none.result.current).toBe(n0);
  });
});
