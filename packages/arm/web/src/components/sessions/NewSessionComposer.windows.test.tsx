import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { i18next } from '../../i18n';
import { NewSessionComposer } from './NewSessionComposer';
import { useStore } from '../../hooks/useStore';

const shell = vi.hoisted(() => ({ goOnline: vi.fn<() => Promise<{ ok: boolean }>>() }));
vi.mock('../../lib/desktop', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../lib/desktop')>(),
  desktop: {
    platform: 'win32',
    builtIn: { state: async () => ({ deviceId: 'pc' }), enable: vi.fn() },
    settings: { goOnline: () => shell.goOnline() },
  },
}));
vi.mock('../chat/Voice', () => ({
  MicButton: () => null, VoiceError: () => null, VoiceRow: () => null, VoiceTranscript: () => null,
  useDictation: () => ({ active: false }), useStartDictation: () => vi.fn(), useStopDictationOnLeave: () => {},
}));

beforeEach(() => { useStore.getState().reset(); localStorage.clear(); shell.goOnline.mockReset(); });
afterEach(async () => { await i18next.changeLanguage('en'); });

/** Rendered, and This PC's id read from the shell. */
async function renderComposer() {
  await act(async () => { render(<NewSessionComposer />); });
}

// QA win-retest N3: with This PC taken offline (tray › Take This PC Offline)
// the window said "No computer is online. Open Kraki on a computer…" while
// Kraki was open on it, and nothing said how to bring it back.
describe('NewSessionComposer in Kraki for Windows, This PC taken offline', () => {
  it('says This PC is offline and brings it online from there, not "open Kraki on a computer"', async () => {
    let finish!: (r: { ok: boolean }) => void;
    shell.goOnline.mockReturnValue(new Promise((r) => { finish = r; }));
    useStore.getState().setDevices([{ id: 'pc', name: 'Desk PC', role: 'tentacle', online: false }]);
    useStore.getState().setThisPCOfflineByUserId('pc');
    await renderComposer();
    expect(screen.queryByText(/No computer is online/)).toBeNull();
    expect(screen.getByTestId('new-session-this-pc-offline')).toHaveTextContent('This PC is offline.');
    const bring = screen.getByRole('button', { name: 'Bring This PC Online' });
    fireEvent.click(bring);
    expect(shell.goOnline).toHaveBeenCalledTimes(1);
    expect(bring).toBeDisabled();
    await act(async () => { finish({ ok: true }); });
    expect(bring).not.toBeDisabled();
    await act(async () => { await i18next.changeLanguage('zh-Hans'); });
    expect(screen.getByTestId('new-session-this-pc-offline')).toHaveTextContent('这台电脑已离线。');
    expect(screen.getByRole('button', { name: '让这台电脑上线' })).toBeInTheDocument();
  });

  it('a PC offline for another reason still says no computer is online', async () => {
    useStore.getState().setDevices([{ id: 'pc', name: 'Desk PC', role: 'tentacle', online: false }]);
    await renderComposer();
    expect(screen.queryByTestId('new-session-this-pc-offline')).toBeNull();
    expect(screen.getByText(/No computer is online/)).toBeInTheDocument();
  });

  it('another computer online and chosen: no This PC hint', async () => {
    useStore.getState().setDevices([
      { id: 'pc', name: 'Desk PC', role: 'tentacle', online: false },
      { id: 'mac', name: 'Studio Mac', role: 'tentacle', online: true },
    ]);
    useStore.getState().setThisPCOfflineByUserId('pc');
    await renderComposer();
    expect(screen.queryByTestId('new-session-this-pc-offline')).toBeNull();
  });
});

describe('NewSessionComposer in Kraki for Windows, This PC\'s agent has no model (review of #722)', () => {
  it('speaks about this PC and asks for no terminal command', async () => {
    useStore.getState().setDevices([{ id: 'pc', name: 'Desk PC', role: 'tentacle', online: true }]);
    useStore.getState().setDeviceAgents('pc', [{ type: 'code', id: 'pi', models: [] }]);
    await renderComposer();
    const hint = screen.getByTestId('new-session-no-models');
    expect(hint).toHaveTextContent("Pi on this PC has no model it can use. Sign in to Pi (or update it), then check this PC's coding agents again.");
    expect(hint.textContent).not.toContain('kraki agents');
  });
});
