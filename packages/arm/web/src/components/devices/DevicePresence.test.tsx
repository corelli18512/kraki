import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { DeviceGrid } from './DeviceGrid';
import { DevicePanel } from './DevicePanel';
import { useStore } from '../../hooks/useStore';

vi.mock('../../lib/ws-client', () => ({ wsClient: { removeDevice: vi.fn(), renameDevice: vi.fn(), deviceHasFeature: () => false } }));

const offline = { id: 'build', name: 'Build Box', role: 'tentacle' as const, online: false };
const online = { id: 'studio', name: 'Studio Mac', role: 'tentacle' as const, online: true };

beforeEach(() => {
  useStore.getState().reset();
  // A reload: the persisted list, its online flags stale until auth_ok.
  useStore.setState({ devices: new Map([[offline.id, offline], [online.id, online]]) });
});

describe('Devices: presence before this page load\'s auth_ok', () => {
  it('device list shows hollow rings and "Status unknown", then live dots', () => {
    const { container } = render(<MemoryRouter><DeviceGrid /></MemoryRouter>);
    const list = container.querySelector('.space-y-1')!;
    expect(list.querySelectorAll('.k-pdot.is-unknown')).toHaveLength(2);
    // Screen readers read the trailing text once per computer, not the ring too.
    const names = screen.getAllByRole('button', { name: /Status unknown/ }).map((b) => b.textContent ?? '');
    expect(names).toHaveLength(2);
    expect(list.querySelectorAll('[aria-label="Status unknown"]')).toHaveLength(0);
    expect(list.querySelectorAll('[aria-hidden] [data-testid="device-presence-detail"], [data-testid="device-presence-detail"][aria-hidden]')).toHaveLength(0);
    expect([...list.querySelectorAll('[data-testid="device-presence-detail"]')].map((e) => e.textContent)).toEqual(['Status unknown', 'Status unknown']);
    expect(list.querySelector('.k-pdot.is-offline')).toBeNull();
    act(() => { useStore.getState().setDevices([offline, online]); });
    expect(list.querySelector('.k-pdot.is-unknown')).toBeNull();
    expect(list.querySelector('[data-testid="device-presence-detail"]')).toBeNull();
    expect(list.querySelectorAll('.k-pdot.is-offline')).toHaveLength(1);
    expect(list.querySelectorAll('.k-pdot.is-greeting')).toHaveLength(1);
    act(() => { useStore.getState().setDeviceGreeted(online.id); });
    expect(list.querySelectorAll('.k-pdot.is-online')).toHaveLength(1);
  });

  it('this PC reads "Starting…" with a spinner while its service goes online', () => {
    useStore.setState({ thisPCStartingId: offline.id });
    const { container } = render(<MemoryRouter><DeviceGrid /></MemoryRouter>);
    const list = container.querySelector('.space-y-1')!;
    expect(list.querySelector('.k-pdot.is-starting .kspinner')).not.toBeNull();
    expect([...list.querySelectorAll('[data-testid="device-presence-detail"]')].map((e) => e.textContent)).toEqual(['Starting…', 'Status unknown']);
    // Read out, not only drawn.
    expect(screen.getByRole('button', { name: /Build Box\s*Starting…/ })).toBeInTheDocument();
  });

  it('device detail says status unknown instead of offline, "—" for Last online and no Remove', () => {
    render(<MemoryRouter><DevicePanel device={{ ...offline, lastSeen: '2026-11-01T10:00:00Z' }} isCurrentDevice={false} selectedSessionId={null} onSelectSession={() => {}} onClose={() => {}} /></MemoryRouter>);
    expect(screen.getByText('status unknown')).toBeInTheDocument();
    // Read once: the ring next to it is decorative.
    expect(screen.queryAllByRole('img', { name: 'Status unknown' })).toHaveLength(0);
    expect(screen.queryByText('offline')).toBeNull();
    expect(screen.getByText('Last online').nextElementSibling).toHaveTextContent('—');
    expect(screen.queryByText('Remove…')).toBeNull();
    act(() => { useStore.getState().setDevices([offline, online]); });
    expect(screen.getByText('offline')).toBeInTheDocument();
    expect(screen.getByText('Last online').nextElementSibling).not.toHaveTextContent('—');
    expect(screen.getByText('Remove…')).toBeInTheDocument();
  });
});
