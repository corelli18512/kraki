/** P4 F7: Session Info › Model for a Pi session listed Codex's models too;
 *  picking one broke the session ("model 'gpt-6.2-sol' not found"). */
import { render, screen, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router';
import type { AgentCapabilities } from '@kraki/protocol';
import { DeviceGrid } from './DeviceGrid';
import { useStore } from '../../hooks/useStore';

vi.mock('../../lib/ws-client', () => ({ wsClient: { setSessionModel: vi.fn(), setSessionEffort: vi.fn() } }));

const AGENTS = [
  { type: 'codex', id: 'codex', models: ['gpt-6.2-sol', 'gpt-5.5'], modelDetails: [{ id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol' }, { id: 'gpt-5.5', name: 'GPT-5.5' }] },
  { type: 'pi', id: 'pi', models: ['ollama/gpt-oss:20b'], modelDetails: [{ id: 'ollama/gpt-oss:20b', name: 'Ollama gpt-oss:20b' }] },
] as unknown as AgentCapabilities[];

beforeEach(() => {
  useStore.getState().reset();
  useStore.getState().setDevices([{ id: 'd', name: 'lima-qa-linux-a', role: 'tentacle', online: true }]);
  useStore.getState().setDeviceAgents('d', AGENTS);
  useStore.getState().setSessions([
    { id: 'pi-1', title: 'Pi session', deviceId: 'd', deviceName: 'lima-qa-linux-a', agent: 'pi', model: 'ollama/gpt-oss:20b', state: 'idle', messageCount: 4 },
    { id: 'gone-1', title: 'Old agent session', deviceId: 'd', deviceName: 'lima-qa-linux-a', agent: 'claude', model: 'sonnet', state: 'idle', messageCount: 4 },
  ]);
});

const grid = (session: string) => render(
  <MemoryRouter initialEntries={[`/devices?device=d&session=${session}`]}><DeviceGrid /></MemoryRouter>,
);

it('offers only the session\'s own agent\'s models', () => {
  grid('pi-1');
  const model = screen.getByRole('combobox', { name: 'Model' });
  const options = within(model).getAllByRole('option').map((o) => o.getAttribute('value'));
  expect(options).toEqual(['ollama/gpt-oss:20b']);
});

it('offers no other agent\'s models when the computer does not list the session\'s agent', () => {
  grid('gone-1');
  expect(screen.queryByRole('combobox', { name: 'Model' })).toBeNull();
});
