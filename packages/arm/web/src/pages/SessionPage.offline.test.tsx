/** K-214: the "{device} is offline" banner waits out a blip (a computer restart). */
import 'fake-indexeddb/auto';
import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes } from 'react-router';
import { SessionPage } from './SessionPage';
import { useStore } from '../hooks/useStore';
import { RECONNECTING_DEBOUNCE_MS } from '../hooks/useShowsReconnecting';

vi.mock('../components/chat/Voice', () => ({
  MicButton: () => null, VoiceError: () => null, VoiceRow: () => null, VoiceTranscript: () => null,
  useDictation: () => ({ active: false }), useStartDictation: () => () => {}, useStopDictationOnLeave: () => {},
}));

const banner = () => screen.queryByText('Mac is offline — messages will be sent when it reconnects');
const setOnline = (online: boolean) => act(() => {
  useStore.getState().setDevices([{ id: 'd', name: 'Mac', role: 'tentacle', online }]);
});

beforeEach(() => {
  vi.useFakeTimers();
  useStore.getState().reset();
  useStore.getState().setSessions([{ id: 'A', title: 'Session A', deviceId: 'd', deviceName: 'Mac', agent: 'pi', state: 'idle', messageCount: 0 }]);
  useStore.getState().setDevices([{ id: 'd', name: 'Mac', role: 'tentacle', online: true }]);
  useStore.getState().setStatus('connected');
});
afterEach(() => { vi.useRealTimers(); });

it('a computer that is back within the grace never shows the banner; a lasting outage does', () => {
  render(<MemoryRouter initialEntries={['/session/A']}><Routes><Route path="/session/:sessionId" element={<SessionPage />} /></Routes></MemoryRouter>);
  expect(banner()).toBeNull();

  setOnline(false);
  act(() => { vi.advanceTimersByTime(RECONNECTING_DEBOUNCE_MS - 1); });
  expect(banner()).toBeNull();
  setOnline(true);
  act(() => { vi.advanceTimersByTime(RECONNECTING_DEBOUNCE_MS); });
  expect(banner()).toBeNull();

  setOnline(false);
  act(() => { vi.advanceTimersByTime(RECONNECTING_DEBOUNCE_MS); });
  expect(banner()).not.toBeNull();
  expectAboveTheMessageBox(banner()!);
  setOnline(true);
  expect(banner()).toBeNull();
});

/** Mockup v2 ③: the hint sits above the message box, as on iPhone and Mac,
 *  not as a banner under the title. */
function expectAboveTheMessageBox(hint: HTMLElement) {
  const dock = hint.closest('.kcomposer-dock');
  expect(dock).not.toBeNull();
  const box = dock!.querySelector('textarea');
  expect(box).not.toBeNull();
  expect(hint.compareDocumentPosition(box!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
}

const page = () => render(<MemoryRouter initialEntries={['/session/A']}><Routes><Route path="/session/:sessionId" element={<SessionPage />} /></Routes></MemoryRouter>);

it('mockup v2: while presence is unknown (before auth_ok) no offline banner, the title says "Connecting…" with a spinner', () => {
  // A reload while the relay is unreachable: the persisted list says offline.
  useStore.getState().reset();
  useStore.getState().setSessions([{ id: 'A', title: 'Session A', deviceId: 'd', deviceName: 'Mac', agent: 'pi', state: 'idle', messageCount: 0 }]);
  useStore.setState({ devices: new Map([['d', { id: 'd', name: 'Mac', role: 'tentacle', online: false }]]) });
  useStore.setState({ status: 'connecting', reconnectAttempts: 1 });
  page();
  act(() => { vi.advanceTimersByTime(RECONNECTING_DEBOUNCE_MS * 3); });
  expect(banner()).toBeNull();
  expect(screen.getByText('Connecting…')).toBeInTheDocument();
  expect(screen.getByTestId('chat-title-spinner')).toHaveAttribute('aria-hidden');
  // Connected (auth_ok's list): the truly offline computer is said so.
  act(() => {
    useStore.getState().setStatus('connected');
    useStore.getState().setDevices([{ id: 'd', name: 'Mac', role: 'tentacle', online: false }]);
  });
  act(() => { vi.advanceTimersByTime(RECONNECTING_DEBOUNCE_MS); });
  expect(banner()).not.toBeNull();
  expect(screen.queryByTestId('chat-title-spinner')).toBeNull();
});

it('mockup v2: this PC\'s session while its service starts says "starting" with a spinner, never offline', () => {
  setOnline(false);
  act(() => { useStore.getState().setThisPCStartingId('d'); });
  page();
  act(() => { vi.advanceTimersByTime(RECONNECTING_DEBOUNCE_MS * 2); });
  expect(banner()).toBeNull();
  const starting = screen.getByTestId('chat-starting-hint');
  expect(starting).toHaveTextContent('Mac is starting — messages will be sent when it\'s online');
  expect(starting.querySelector('.kspinner')).not.toBeNull();
  expect(starting).toHaveAttribute('role', 'status');
  expectAboveTheMessageBox(starting);
  // The start failed / stayed off the relay past the grace: offline as before.
  act(() => { useStore.getState().setThisPCStartingId(null); });
  act(() => { vi.advanceTimersByTime(RECONNECTING_DEBOUNCE_MS); });
  expect(screen.queryByTestId('chat-starting-hint')).toBeNull();
  expect(banner()).not.toBeNull();
});

it('the hint names the computer by its current name (renamed since the session started), like iPhone and Mac', () => {
  act(() => { useStore.getState().setDevices([{ id: 'd', name: 'Studio', role: 'tentacle', online: false }]); });
  page();
  act(() => { vi.advanceTimersByTime(RECONNECTING_DEBOUNCE_MS * 2); });
  expect(screen.getByTestId('chat-offline-hint')).toHaveTextContent('Studio is offline — messages will be sent when it reconnects');
});
