import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { ReasoningEffort } from '@kraki/protocol';
import { i18next } from '../../i18n';
import { NewSessionDialog } from './NewSessionDialog';
import { NewSessionComposer } from './NewSessionComposer';
import { useStore } from '../../hooks/useStore';
import { wsClient } from '../../lib/ws-client';

vi.mock('../chat/Voice', () => ({
  MicButton: () => null, VoiceError: () => null, VoiceRow: () => null, VoiceTranscript: () => null,
  useDictation: () => ({ active: false }), useStartDictation: () => vi.fn(), useStopDictationOnLeave: () => {},
}));

beforeEach(() => { useStore.getState().reset(); localStorage.clear(); });

afterEach(async () => { await i18next.changeLanguage('en'); });

describe('NewSessionComposer', () => {
  it('shows raw unknown reasoning efforts instead of translation keys in both pickers', async () => {
    const unknownEffort = 'future-effort' as ReasoningEffort;
    useStore.getState().setDevices([{ id: 'computer', name: 'Office PC', role: 'tentacle', online: true }]);
    useStore.getState().setDeviceAgents('computer', [{
      type: 'code', id: 'copilot', models: ['model'], modelDetails: [{
        id: 'model', name: 'Model', supportsReasoningEffort: true,
        supportedReasoningEfforts: [unknownEffort], defaultReasoningEffort: unknownEffort,
      }],
    }]);
    const composer = render(<NewSessionComposer />);
    expect(screen.getByTestId('new-session-effort')).toHaveTextContent('future-effort');
    fireEvent.click(screen.getByTestId('new-session-effort'));
    expect(screen.getByRole('option')).toHaveTextContent('future-effortfuture-effort');
    await act(async () => { await i18next.changeLanguage('zh-Hans'); });
    expect(screen.getByTestId('new-session-effort')).toHaveTextContent('future-effort');
    expect(screen.getByRole('option')).toHaveTextContent('future-effortfuture-effort');
    composer.unmount();
    const scrollIntoView = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView');
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
    try {
      render(<NewSessionDialog open onClose={() => {}} />);
      expect(screen.getByRole('button', { name: 'future-effort' })).toBeInTheDocument();
    } finally {
      if (scrollIntoView) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', scrollIntoView);
      else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
    }
  });

  it.each([
    ['connecting', 'Connecting to the computer…', '正在连接电脑…'],
    ['noAgents', 'No coding agent on this computer', '这台电脑上没有编程 Agent'],
  ])('uses a full sentence for an unnamed %s computer', async (availability, english, chinese) => {
    // A newly discovered computer may not have supplied its name yet.
    useStore.getState().setDevices([{ id: 'unnamed', name: undefined as unknown as string, role: 'tentacle', online: true }]);
    if (availability === 'noAgents') useStore.getState().setDeviceAgents('unnamed', []);
    render(<NewSessionComposer />);
    expect(screen.getByText(english)).toBeInTheDocument();
    await act(async () => { await i18next.changeLanguage('zh-Hans'); });
    expect(screen.getByText(chinese)).toBeInTheDocument();
  });

  it('keeps a named computer in localized status sentences', async () => {
    useStore.getState().setDevices([{ id: 'computer', name: 'Office PC', role: 'tentacle', online: true }]);
    render(<NewSessionComposer />);
    expect(screen.getByText('Connecting to Office PC…')).toBeInTheDocument();
    await act(async () => { await i18next.changeLanguage('zh-Hans'); });
    expect(screen.getByText('正在连接 Office PC…')).toBeInTheDocument();
    act(() => { useStore.getState().setDeviceAgents('computer', []); });
    expect(screen.getByText('Office PC 上没有编程 Agent')).toBeInTheDocument();
  });

  it('says why Send is off when the computer\'s agent lists no model (QA p6 / B11)', async () => {
    useStore.getState().setDevices([{ id: 'computer', name: 'Office PC', role: 'tentacle', online: true }]);
    useStore.getState().setDeviceAgents('computer', [{ type: 'code', id: 'pi', models: [] }]);
    render(<NewSessionComposer />);
    expect(screen.getByTestId('new-session-no-models')).toHaveTextContent('Pi on Office PC has no model it can use. On that computer, sign in to Pi (or update it), then run `kraki agents` to check.');
    await act(async () => { await i18next.changeLanguage('zh-Hans'); });
    expect(screen.getByTestId('new-session-no-models')).toHaveTextContent('Office PC 上的 Pi 没有可用的模型。');
    // With a model the hint goes away.
    act(() => { useStore.getState().setDeviceAgents('computer', [{ type: 'code', id: 'pi', models: ['m'], modelDetails: [{ id: 'm', name: 'M' }] }]); });
    expect(screen.queryByTestId('new-session-no-models')).toBeNull();
  });

  it('updates its default placeholder and empty state when the language changes', async () => {
    useStore.getState().setDevices([]); // auth_ok: presence is known
    render(<NewSessionComposer />);
    expect(screen.getByRole('textbox')).toHaveAttribute('placeholder', 'Describe a task, e.g. “Fix the failing tests in my-app”');
    await act(async () => { await i18next.changeLanguage('zh-Hans'); });
    expect(screen.getByRole('textbox')).toHaveAttribute('placeholder', '描述任务，例如“修复 my-app 中失败的测试”');
    expect(screen.getByTestId('new-session-device')).toHaveTextContent('选择电脑');
    expect(screen.getByRole('button', { name: '开始会话' })).toHaveAttribute('title', '开始会话 (Enter)');
    expect(screen.getByText('没有在线电脑。在电脑上打开 Kraki，即可在该电脑上开始会话。')).toBeInTheDocument();
  });

  it('before this page load\'s auth_ok: one "Computers" group with rings, no offline hint (mockup v2)', () => {
    // A reload: the persisted list says offline, nothing is live yet.
    useStore.setState({ devices: new Map([
      ['studio', { id: 'studio', name: 'Studio Mac', role: 'tentacle', online: false }],
      ['box', { id: 'box', name: 'Build Box', role: 'tentacle', online: false }],
    ]) });
    const { container } = render(<NewSessionComposer />);
    expect(screen.queryByText(/No computer is online/)).toBeNull();
    expect(screen.queryByText(/is offline/)).toBeNull();
    expect(screen.getByTestId('new-session-device').querySelector('.k-pdot.is-unknown')).not.toBeNull();
    fireEvent.click(screen.getByTestId('new-session-device'));
    expect(screen.getByText('Computers')).toBeInTheDocument();
    expect(screen.queryByText('Offline')).toBeNull();
    expect(container.querySelectorAll('.ns-choice .k-pdot.is-unknown')).toHaveLength(2);
    expect(screen.getAllByRole('option').every((o) => !o.hasAttribute('disabled'))).toBe(true);
    act(() => { useStore.getState().setDevices([...useStore.getState().devices.values()]); });
    expect(screen.getByText('Offline')).toBeInTheDocument();
    expect(screen.queryByText('Computers')).toBeNull();
  });

  it('phone-width sheet before auth_ok: every computer with a ring, not the stale online list (mockup v2)', () => {
    useStore.setState({ devices: new Map([
      ['studio', { id: 'studio', name: 'Studio Mac', role: 'tentacle', online: true }],
      ['box', { id: 'box', name: 'Build Box', role: 'tentacle', online: false }],
    ]) });
    const { container } = render(<NewSessionDialog open onClose={() => {}} />);
    expect(screen.getByRole('button', { name: /Build Box/ })).toBeInTheDocument();
    expect(container.querySelectorAll('.k-pdot.is-unknown')).toHaveLength(2);
    expect(container.querySelector('.bg-emerald-400')).toBeNull();
    act(() => { useStore.getState().setDevices([...useStore.getState().devices.values()]); });
    expect(screen.queryByRole('button', { name: /Build Box/ })).toBeNull();
    expect(container.querySelectorAll('.bg-emerald-400')).toHaveLength(1);
  });

  // As its rows say "starting": this PC while its service comes online is
  // listed with the computers you can use, and the status line says so.
  it('this PC starting after auth_ok: "Starting…" with a spinner, not Offline / "No computer is online"', () => {
    useStore.getState().setDevices([
      { id: 'pc', name: 'Desk PC', role: 'tentacle', online: false },
      { id: 'box', name: 'Build Box', role: 'tentacle', online: false },
    ]);
    useStore.getState().setThisPCStartingId('pc');
    const { container } = render(<NewSessionComposer />);
    expect(screen.queryByText(/No computer is online/)).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent('Desk PC is starting…');
    expect(screen.getByRole('status').querySelector('.ns-spinner')).not.toBeNull();
    fireEvent.click(screen.getByTestId('new-session-device'));
    const row = screen.getByRole('option', { name: /Desk PC/ });
    expect(row).toHaveTextContent('Starting…');
    expect(row).not.toBeDisabled();
    expect(row.querySelector('.k-pdot.is-starting .kspinner')).not.toBeNull();
    expect(screen.getAllByText('Open Kraki on it to use it')).toHaveLength(1); // Build Box only
    expect(container.querySelectorAll('.ns-choice')).toHaveLength(2);
    // Its start failed or it stayed off the relay past the grace: offline.
    act(() => { useStore.getState().setThisPCStartingId(null); });
    expect(screen.getByText(/No computer is online/)).toBeInTheDocument();
    expect(screen.getAllByText('Open Kraki on it to use it')).toHaveLength(2);
  });

  it('phone-width sheet lists this PC while it starts, with a spinner', () => {
    useStore.getState().setDevices([
      { id: 'pc', name: 'Desk PC', role: 'tentacle', online: false },
      { id: 'box', name: 'Build Box', role: 'tentacle', online: false },
    ]);
    useStore.getState().setThisPCStartingId('pc');
    render(<NewSessionDialog open onClose={() => {}} />);
    const chip = screen.getByRole('button', { name: /Desk PC/ });
    expect(chip.querySelector('.k-pdot.is-starting .kspinner')).not.toBeNull();
    expect(screen.queryByRole('button', { name: /Build Box/ })).toBeNull();
  });

  it('preserves a caller-provided placeholder in every language', async () => {
    await i18next.changeLanguage('zh-Hans');
    render(<NewSessionComposer placeholder="User-provided instruction" />);
    expect(screen.getByRole('textbox')).toHaveAttribute('placeholder', 'User-provided instruction');
  });
  it('K-099: the Safari IME Enter that confirms a candidate (keyCode 229) does not start the session', () => {
    const create = vi.spyOn(wsClient, 'createSession').mockImplementation(() => {});
    useStore.getState().setDevices([{ id: 'computer', name: 'Office PC', role: 'tentacle', online: true }]);
    useStore.getState().setDeviceAgents('computer', [{ type: 'code', id: 'copilot', models: ['model'], modelDetails: [{ id: 'model', name: 'Model' }] }]);
    render(<NewSessionComposer />);
    const field = screen.getByRole('textbox');
    fireEvent.change(field, { target: { value: '测试' } });
    fireEvent.keyDown(field, { key: 'Enter', keyCode: 229 });
    expect(create).not.toHaveBeenCalled();
    expect(field).toHaveValue('测试');
    fireEvent.keyDown(field, { key: 'Enter', keyCode: 13 });
    expect(create).toHaveBeenCalledTimes(1);
    create.mockRestore();
  });
  it('keeps the new-session draft across visiting a session', () => {
    const first = render(<NewSessionComposer />);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'unfinished task' } });
    first.unmount();
    render(<NewSessionComposer />);
    expect(screen.getByRole('textbox')).toHaveValue('unfinished task');
  });

  it('fits three through ten 18px lines plus the native editor inset', () => {
    const height = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this instanceof HTMLTextAreaElement ? this.value.split('\n').length * 18 + 2 : 0;
    });
    try {
      render(<NewSessionComposer />);
      const editor = screen.getByRole('textbox');
      expect(editor.style.height).toBe('56px');
      fireEvent.change(editor, { target: { value: 'one\ntwo\nthree\nfour' } });
      expect(editor.style.height).toBe('74px');
      fireEvent.change(editor, { target: { value: Array(12).fill('line').join('\n') } });
      expect(editor.style.height).toBe('182px');
      fireEvent.change(editor, { target: { value: '' } });
      expect(editor.style.height).toBe('56px');
    } finally { height.mockRestore(); }
  });

  it('shows device sections above the choices and closes its popover on Escape', () => {
    useStore.getState().setDevices([
      { id: 'online', name: 'Online computer', role: 'tentacle', online: true },
      { id: 'offline', name: 'Offline computer', role: 'tentacle', online: false },
    ]);
    render(<NewSessionComposer />);
    fireEvent.click(screen.getByTestId('new-session-device'));
    expect(screen.getByRole('listbox')).toHaveTextContent('Online');
    const unavailable = screen.getByRole('option', { name: 'Offline computer Open Kraki on it to use it' });
    expect(unavailable).toBeDisabled();
    fireEvent.click(unavailable);
    expect(screen.getByTestId('new-session-device')).toHaveTextContent('Online computer');
    expect(screen.getByRole('option', { name: 'Online computer' }).querySelector('svg rect')).toHaveAttribute('fill-opacity', '0.25');
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
  });
});

// K-097 (owner decision): when the computer the user picked goes offline, the
// composer keeps it (and says it is offline) instead of silently switching the
// typed prompt to another computer.
describe('NewSessionComposer picked computer goes offline (K-097)', () => {
  it('keeps the picked computer and shows it offline', () => {
    const agents = [{ type: 'code' as const, id: 'pi' as const, models: ['m'] }];
    useStore.getState().setDevices([
      { id: 'a', name: 'Computer A', role: 'tentacle', online: true },
      { id: 'b', name: 'Computer B', role: 'tentacle', online: true },
    ]);
    useStore.getState().setDeviceAgents('a', agents);
    useStore.getState().setDeviceAgents('b', agents);
    render(<NewSessionComposer />);
    fireEvent.click(screen.getByTestId('new-session-device'));
    fireEvent.click(screen.getByRole('option', { name: 'Computer B' }));
    expect(screen.getByTestId('new-session-device')).toHaveTextContent('Computer B');
    // device_left: agents cleared, then offline (ws-client).
    act(() => { useStore.getState().clearDeviceAgents('b'); useStore.getState().setDeviceOnline('b', false); });
    expect(screen.getByTestId('new-session-device')).toHaveTextContent('Computer B');
    expect(screen.getByText('Computer B is offline', { exact: false })).toBeInTheDocument();
    expect(screen.getByTestId('new-session-create')).toBeDisabled();
  });
});

// K-206: after Start the composer shows that the session is starting (and
// cannot start it twice); a failure or no answer brings the prompt back.
describe('NewSessionComposer pending start (K-206)', () => {
  it('shows a starting state until the prompt comes back', async () => {
    const { wsClient } = await import('../../lib/ws-client');
    const create = vi.spyOn(wsClient, 'createSession').mockImplementation(() => {});
    try {
      useStore.getState().setDevices([{ id: 'a', name: 'Computer A', role: 'tentacle', online: true }]);
      useStore.getState().setDeviceAgents('a', [{ type: 'code', id: 'pi', models: ['m'] }]);
      render(<NewSessionComposer />);
      const text = screen.getByTestId('new-session-text');
      fireEvent.change(text, { target: { value: 'Fix the flaky test' } });
      fireEvent.click(screen.getByTestId('new-session-create'));
      expect(create).toHaveBeenCalledTimes(1);
      expect(screen.getByText('Starting the session on Computer A…')).toBeInTheDocument();
      expect(screen.getByTestId('new-session-create')).toBeDisabled();
      // No answer / failure: the prompt is returned to the draft.
      act(() => { useStore.getState().setDraft('kraki.new-session-draft', 'Fix the flaky test'); });
      expect(screen.queryByText('Starting the session on Computer A…')).not.toBeInTheDocument();
      expect(screen.getByTestId('new-session-create')).not.toBeDisabled();
    } finally { create.mockRestore(); }
  });
});

// K-209: with many computers the device list scrolls inside the popover
// instead of running off the bottom of a short window.
describe('NewSessionComposer device picker in a short window (K-209)', () => {
  it('limits the computer list to the space below it', () => {
    const height = window.innerHeight;
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return { top: this.classList.contains('ns-device-list') ? 406 : 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
    });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 640 });
    try {
      useStore.getState().setDevices(Array.from({ length: 10 }, (_, i) => ({ id: `c${i}`, name: `Computer ${i}`, role: 'tentacle' as const, online: i < 4 })));
      render(<NewSessionComposer />);
      fireEvent.click(screen.getByTestId('new-session-device'));
      const list = document.querySelector('.ns-device-list') as HTMLElement;
      expect(list).not.toBeNull();
      expect(list.style.maxHeight).toBe('210px');
      expect(list).toHaveTextContent('Computer 0');
      expect(list).toHaveTextContent('Computer 9');
    } finally {
      rect.mockRestore();
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: height });
    }
  });
});
