import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import { useStore } from './useStore';
import { RECONNECTING_DEBOUNCE_MS, useShowsReconnecting } from './useShowsReconnecting';
import { diag } from '../lib/diag';
import { STORAGE_KEY as DEVICE_KEY } from '../lib/transport';

function Indicator() { return useShowsReconnecting() ? <span>Reconnecting…</span> : null; }

let calls: boolean[];
beforeEach(() => {
  vi.useFakeTimers();
  useStore.getState().reset();
  calls = [];
  vi.spyOn(diag.stability, 'reconnectingShown').mockImplementation((shown) => { calls.push(shown); });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.useRealTimers(); });

it('performance data: a second indicator mounting during an outage does not end the time on screen', () => {
  const sidebar = render(<Indicator />);
  act(() => { useStore.setState({ status: 'connecting', reconnectAttempts: 1 }); });
  act(() => { vi.advanceTimersByTime(RECONNECTING_DEBOUNCE_MS); });
  expect(sidebar.queryByText('Reconnecting…')).not.toBeNull();
  const session = render(<Indicator />); // e.g. SessionPage opened during the outage
  act(() => { vi.advanceTimersByTime(RECONNECTING_DEBOUNCE_MS); });
  sidebar.unmount(); // the other one still shows it
  expect(calls.filter((shown) => !shown)).toEqual([]);
  act(() => { useStore.setState({ status: 'connected', reconnectAttempts: 0 }); });
  expect(calls.at(-1)).toBe(false);
  session.unmount();
  expect(calls.filter((shown) => shown)).toHaveLength(1);
});

// Mockup v2: a returning user's slow cold start says "Connecting…" after the
// same 2 s as a reconnect (iPhone and Mac do); a first sign-in does not.
it('shows a returning user\'s slow first connect after the debounce, not a first sign-in\'s', () => {
  const view = render(<Indicator />);
  act(() => { useStore.setState({ status: 'connecting', reconnectAttempts: 0 }); });
  act(() => { vi.advanceTimersByTime(RECONNECTING_DEBOUNCE_MS); });
  expect(view.queryByText('Reconnecting…')).toBeNull();
  view.unmount();
  localStorage.setItem(DEVICE_KEY, JSON.stringify({ deviceId: 'dev_1' }));
  try {
    const returning = render(<Indicator />);
    act(() => { vi.advanceTimersByTime(RECONNECTING_DEBOUNCE_MS - 1); });
    expect(returning.queryByText('Reconnecting…')).toBeNull();
    act(() => { vi.advanceTimersByTime(1); });
    expect(returning.queryByText('Reconnecting…')).not.toBeNull();
    act(() => { useStore.setState({ status: 'connected' }); });
    expect(returning.queryByText('Reconnecting…')).toBeNull();
  } finally {
    localStorage.removeItem(DEVICE_KEY);
  }
});

// Review: the stored identity (localStorage, JSON) is read once per connect
// attempt, not on every store update while connecting (messages, drafts…).
it('does not read the stored identity on every store update while connecting', () => {
  localStorage.setItem(DEVICE_KEY, JSON.stringify({ deviceId: 'dev_1' }));
  try {
    useStore.setState({ status: 'connecting', reconnectAttempts: 0 });
    const getItem = vi.spyOn(Storage.prototype, 'getItem');
    const view = render(<Indicator />);
    const reads = () => getItem.mock.calls.filter(([key]) => key === DEVICE_KEY).length;
    const atMount = reads();
    expect(atMount).toBeGreaterThan(0);
    for (let i = 0; i < 20; i++) act(() => { useStore.getState().setDraft('s', `draft ${i}`); });
    expect(reads()).toBe(atMount);
    act(() => { vi.advanceTimersByTime(RECONNECTING_DEBOUNCE_MS); });
    expect(view.queryByText('Reconnecting…')).not.toBeNull();
  } finally {
    localStorage.removeItem(DEVICE_KEY);
  }
});
