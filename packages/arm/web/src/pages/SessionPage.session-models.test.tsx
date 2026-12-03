/** P4 F7: the chat's Session Info offered the first listed agent's models
 *  when the computer did not list the session's own agent. */
import 'fake-indexeddb/auto';
import { render, screen, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes } from 'react-router';
import type { AgentCapabilities } from '@kraki/protocol';
import { SessionPage } from './SessionPage';
import { useStore } from '../hooks/useStore';

vi.mock('../components/chat/Voice', () => ({
  MicButton: () => null, VoiceError: () => null, VoiceRow: () => null, VoiceTranscript: () => null,
  useDictation: () => ({ active: false }), useStartDictation: () => () => {}, useStopDictationOnLeave: () => {},
}));

const AGENTS = [
  { type: 'codex', id: 'codex', models: ['gpt-6.2-sol', 'gpt-5.5'] },
  { type: 'pi', id: 'pi', models: ['ollama/gpt-oss:20b'] },
] as unknown as AgentCapabilities[];

beforeEach(() => {
  useStore.getState().reset();
  useStore.getState().setDevices([{ id: 'd', name: 'Mac', role: 'tentacle', online: true }]);
  useStore.getState().setDeviceAgents('d', AGENTS);
  useStore.getState().setSessions([
    { id: 'pi-1', title: 'Pi session', deviceId: 'd', deviceName: 'Mac', agent: 'pi', model: 'ollama/gpt-oss:20b', state: 'idle', messageCount: 0 },
    { id: 'gone-1', title: 'Old agent session', deviceId: 'd', deviceName: 'Mac', agent: 'claude', model: 'sonnet', state: 'idle', messageCount: 0 },
  ]);
  useStore.getState().setStatus('connected');
});

const info = (session: string) => render(
  <MemoryRouter initialEntries={[`/session/${session}?info=1`]}><Routes><Route path="/session/:sessionId" element={<SessionPage />} /></Routes></MemoryRouter>,
);

it('offers only the session\'s own agent\'s models', async () => {
  info('pi-1');
  const model = await screen.findByRole('combobox', { name: 'Model' });
  expect(within(model).getAllByRole('option').map((o) => o.getAttribute('value'))).toEqual(['ollama/gpt-oss:20b']);
});

it('offers no other agent\'s models when the computer does not list the session\'s agent', async () => {
  info('gone-1');
  expect(await screen.findByText('sonnet')).toBeInTheDocument();
  expect(screen.queryByRole('combobox', { name: 'Model' })).toBeNull();
});
