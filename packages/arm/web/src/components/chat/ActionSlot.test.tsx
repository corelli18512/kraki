import { afterEach, describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { CardActionState } from '@kraki/protocol';
import { ActionSlot } from './ActionSlot';
import { useStore } from '../../hooks/useStore';

const permission = { type: 'permission', payload: { id: 'p', toolName: 'bash', args: { command: 'rm -rf build' } } } as CardActionState;

describe('ActionSlot permission caption (K-222)', () => {
  it('does not claim a session mode: approvals also arrive in Auto/Delegate', () => {
    render(<ActionSlot action={permission} handlers={{}} />);
    expect(screen.getByText('Needs your approval')).toBeInTheDocument();
    expect(screen.queryByText(/Safe mode/)).not.toBeInTheDocument();
  });
});

describe('ActionSlot running-tool timer', () => {
  const H = 3_600_000;
  const startedMinutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
  const tool = (startedAt?: string) => ({
    type: 'tool_start', payload: { toolName: 'bash', headline: '$ xcrun simctl list', toolCallId: 't', ...(startedAt && { startedAt }) },
  }) as CardActionState;
  afterEach(() => useStore.setState({ devices: new Map(), sessions: new Map(), presenceKnown: false }));

  it('keeps the spinner for a quick tool', () => {
    render(<ActionSlot action={tool(startedMinutesAgo(9))} handlers={{}} sessionId="s" />);
    expect(screen.queryByTestId('tool-timer')).toBeNull();
    expect(document.querySelector('.kspinner')).not.toBeNull();
  });

  it('shows the timer in the spinner\'s place after 10 minutes', () => {
    render(<ActionSlot action={tool(new Date(Date.now() - (6 * H + 20 * 60_000 + 13_000)).toISOString())} handlers={{}} sessionId="s" />);
    const timer = screen.getByTestId('tool-timer');
    expect(timer).toHaveTextContent(/6:20:1[34]/);
    expect(timer).toHaveTextContent('Running for 6h 20m');
    expect(timer.querySelector('.kspinner')).not.toBeNull();
    expect(document.querySelectorAll('.kslot-tool > .kspinner')).toHaveLength(0);
  });

  it('has no timer when an older computer sent no start time', () => {
    render(<ActionSlot action={tool()} handlers={{}} sessionId="s" />);
    expect(screen.queryByTestId('tool-timer')).toBeNull();
  });

  it('times a parallel batch from its oldest tool', () => {
    const batch = { type: 'tool_batch', payload: { running: 3, startedAt: startedMinutesAgo(12) } } as CardActionState;
    render(<ActionSlot action={batch} handlers={{}} sessionId="s" />);
    expect(screen.getByTestId('tool-timer')).toHaveTextContent(/12:0\d/);
    expect(screen.getByText('3 tools running in parallel…')).toBeInTheDocument();
  });

  it('stops at when the computer went offline, with the offline mark', () => {
    // One clock read for both, so the stopped time is exactly 30 minutes.
    const now = Date.now();
    const lastSeen = new Date(now - 60 * 60_000).toISOString();
    const startedAt = new Date(now - 90 * 60_000).toISOString();
    useStore.setState({
      presenceKnown: true,
      sessions: new Map([['s', { id: 's', deviceId: 'mac' } as never]]),
      devices: new Map([['mac', { id: 'mac', name: 'Mac', role: 'tentacle', online: false, lastSeen } as never]]),
    });
    render(<ActionSlot action={tool(startedAt)} handlers={{}} sessionId="s" />);
    const timer = screen.getByTestId('tool-timer');
    expect(timer).toHaveClass('is-offline');
    expect(timer).toHaveTextContent('30:0');
    expect(timer).toHaveTextContent('Computer offline · ran for 30m 0s');
    expect(timer.querySelector('.kspinner')).toBeNull();
  });

  it('shows no timer when the computer is offline and when it left is unknown', () => {
    useStore.setState({
      presenceKnown: true,
      sessions: new Map([['s', { id: 's', deviceId: 'mac' } as never]]),
      devices: new Map([['mac', { id: 'mac', name: 'Mac', role: 'tentacle', online: false } as never]]),
    });
    render(<ActionSlot action={tool(startedMinutesAgo(90))} handlers={{}} sessionId="s" />);
    expect(screen.queryByTestId('tool-timer')).toBeNull();
  });
});
