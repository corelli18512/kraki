/** P4 F3: a session whose computer is offline showed an empty conversation
 *  although this browser had cached its history (the iPhone shows it). */
import 'fake-indexeddb/auto';
import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes } from 'react-router';
import { SessionPage } from './SessionPage';
import { useStore } from '../hooks/useStore';
import { clearAllMessages, putMessages } from '../lib/message-db';
import { messageProvider } from '../lib/message-provider';
import type { ChatMessage } from '../types/store';

vi.mock('../components/chat/Voice', () => ({
  MicButton: () => null, VoiceError: () => null, VoiceRow: () => null, VoiceTranscript: () => null,
  useDictation: () => ({ active: false }), useStartDictation: () => () => {}, useStopDictationOnLeave: () => {},
}));

const cached = (seq: number, type: 'user_message' | 'agent_message', content: string) => ({
  type, sessionId: 'A', deviceId: type === 'agent_message' ? 'd' : 'web-1', seq, timestamp: '2026-12-02T21:18:00Z', payload: { content },
}) as unknown as ChatMessage;

beforeEach(async () => {
  await clearAllMessages();
  useStore.getState().reset();
  messageProvider.clear();
  // A reload while the computer is offline: the persisted list knows the
  // session, the relay says its computer is offline, no session_list comes.
  useStore.getState().setSessions([{ id: 'A', title: 'Session A', deviceId: 'd', deviceName: 'lima-qa-linux-a', agent: 'pi', state: 'idle', messageCount: 3, lastSeq: 3 }]);
  useStore.getState().setDevices([{ id: 'd', name: 'lima-qa-linux-a', role: 'tentacle', online: false }]);
  useStore.getState().setStatus('connected');
});
afterEach(async () => { await clearAllMessages(); });

it('shows the cached history of a session whose computer is offline', async () => {
  await putMessages('A', [
    cached(1, 'user_message', 'write hello.txt'),
    cached(2, 'agent_message', 'Created hello.txt with one line.'),
    cached(3, 'user_message', 'now run ls'),
  ]);
  // Written with the cache's own writer, then forgotten in memory (a reload).
  useStore.setState({ messages: new Map() });

  render(<MemoryRouter initialEntries={['/session/A']}><Routes><Route path="/session/:sessionId" element={<SessionPage />} /></Routes></MemoryRouter>);

  expect(await screen.findByText('Created hello.txt with one line.')).toBeInTheDocument();
  expect(screen.getByText('write hello.txt')).toBeInTheDocument();
  expect(screen.getByText('now run ls')).toBeInTheDocument();
  expect(screen.queryByText('Send a message to start.')).toBeNull();
});

it('shows nothing cached when this browser never had the session', async () => {
  render(<MemoryRouter initialEntries={['/session/A']}><Routes><Route path="/session/:sessionId" element={<SessionPage />} /></Routes></MemoryRouter>);
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
  expect(useStore.getState().messages.get('A') ?? []).toHaveLength(0);
});
