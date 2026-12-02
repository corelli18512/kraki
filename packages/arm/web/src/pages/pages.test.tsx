import { describe, it, expect, beforeEach, vi } from 'vitest';
import { act, render, screen, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { useStore } from '../hooks/useStore';
import { i18next } from '../i18n';
import { DashboardPage } from '../pages/DashboardPage';
import { SessionPage } from '../pages/SessionPage';
import { Composer, composerIntent } from '../components/chat/Composer';

vi.mock('../lib/ws-client', () => ({
  wsClient: {
    sendInput: vi.fn(),
    killSession: vi.fn(),
    abortSession: vi.fn(),
    connect: vi.fn(),
    disconnect: vi.fn(),
    onMessage: vi.fn(() => () => {}),
    markRead: vi.fn(),
    createSession: vi.fn(),
    setSessionMode: vi.fn(),
    resolvePermission: vi.fn(),
  },
}));

import { wsClient } from '../lib/ws-client';

function renderWithRoute(route: string, ui: React.ReactElement) {
  return render(
    <MemoryRouter initialEntries={[route]}>
      <Routes>
        <Route path="/" element={ui} />
        <Route path="/session/:sessionId" element={ui} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  localStorage.clear();
  useStore.getState().reset();
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

// ============================================================
// DashboardPage
// ============================================================

describe('DashboardPage', () => {
  it('shows sign-in copy when oauth login is available', () => {
    useStore.getState().setStatus('awaiting_login');
    useStore.getState().setGithubClientId('github-client-id');
    renderWithRoute('/', <DashboardPage />);

    expect(screen.getByText('Sign in to connect to your coding agent sessions.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Sign in with GitHub' })).toBeInTheDocument();
    expect(screen.getByText(/^or$/)).toBeInTheDocument();
    expect(screen.getByText('Scan QR Code')).toBeInTheDocument();
  });

  it('links the privacy policy and terms from the sign-in screen, in the UI language (QA p12 F10/F11)', async () => {
    useStore.getState().setStatus('awaiting_login');
    renderWithRoute('/', <DashboardPage />);
    expect(screen.getByRole('link', { name: 'Privacy Policy' })).toHaveAttribute('href', 'https://app.kraki.chat/privacy/');
    expect(screen.getByRole('link', { name: 'Terms of Service' })).toHaveAttribute('href', 'https://kraki.chat/terms/');
    try {
      await act(async () => { await i18next.changeLanguage('zh-Hans'); });
      expect(screen.getByRole('link', { name: '隐私政策' })).toHaveAttribute('href', 'https://app.kraki.chat/privacy/#zh');
      expect(screen.getByRole('link', { name: '服务条款' })).toHaveAttribute('href', 'https://kraki.chat/terms/#zh');
    } finally {
      await act(async () => { await i18next.changeLanguage('en'); });
    }
  });

  it('says github.com is unreachable instead of sending the browser to an error page (K-324)', async () => {
    useStore.getState().setStatus('awaiting_login');
    useStore.getState().setGithubClientId('github-client-id');
    const fetchMock = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
    const realFetch = globalThis.fetch;
    globalThis.fetch = fetchMock as typeof fetch;
    const href = window.location.href;
    try {
      renderWithRoute('/', <DashboardPage />);
      await userEvent.click(screen.getByRole('button', { name: 'Sign in with GitHub' }));
      expect(await screen.findByRole('alert')).toHaveTextContent('Could not reach github.com');
      expect(fetchMock).toHaveBeenCalledWith('https://github.com/favicon.ico', expect.objectContaining({ mode: 'no-cors' }));
      expect(window.location.href).toBe(href);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('does not ask GitHub for the Mac download on every load of the sign-in page (K-324)', () => {
    useStore.getState().setStatus('awaiting_login');
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => [] });
    const realFetch = globalThis.fetch;
    globalThis.fetch = fetchMock as typeof fetch;
    const agent = vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)');
    try {
      renderWithRoute('/', <DashboardPage />);
      expect(screen.getByText("Use this Mac's coding agents? Download Kraki for Mac")).toBeInTheDocument();
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      globalThis.fetch = realFetch;
      agent.mockRestore();
    }
  });

  it('leaves Cmd/Ctrl/middle clicks on the Mac download to the browser (K-324)', () => {
    useStore.getState().setStatus('awaiting_login');
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => [] });
    const realFetch = globalThis.fetch;
    globalThis.fetch = fetchMock as typeof fetch;
    const agent = vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)');
    try {
      renderWithRoute('/', <DashboardPage />);
      const link = screen.getByText("Use this Mac's coding agents? Download Kraki for Mac").closest('a')!;
      for (const init of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { button: 1 }]) {
        // Not prevented: the browser opens the releases-page href itself.
        expect(fireEvent.click(link, init)).toBe(true);
      }
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      globalThis.fetch = realFetch;
      agent.mockRestore();
    }
  });

  it('shows only pairing copy when oauth login is unavailable', () => {
    vi.stubEnv('VITE_GITHUB_CLIENT_ID', '');
    useStore.getState().setStatus('awaiting_login');
    useStore.getState().setGithubClientId(null);
    renderWithRoute('/', <DashboardPage />);

    expect(screen.queryByText('Sign in to connect to your coding agent sessions.')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Sign in with GitHub' })).not.toBeInTheDocument();
    expect(screen.queryByText(/^or$/)).not.toBeInTheDocument();
    expect(screen.getByText('Scan QR Code')).toBeInTheDocument();
  });

  it('shows connecting spinner', () => {
    localStorage.setItem('kraki_device', JSON.stringify({ relay: 'ws://localhost:4000', deviceId: 'dev_test' }));
    useStore.getState().setStatus('connecting');
    renderWithRoute('/', <DashboardPage />);
    expect(screen.getByText('Connecting to relay…')).toBeInTheDocument();
  });

  it('shows the new-session composer when connected (Mac idle pane)', () => {
    useStore.getState().setStatus('connected');
    useStore.getState().setSessions([
      { id: 's1', deviceId: 'd1', deviceName: 'Mac', agent: 'copilot', messageCount: 2 },
    ]);
    renderWithRoute('/', <DashboardPage />);
    expect(screen.getByText("What's next?")).toBeInTheDocument();
    expect(screen.getByTestId('new-session-text')).toBeInTheDocument();
  });

  it('asks what to work on first when there are no sessions yet', () => {
    useStore.getState().setStatus('connected');
    useStore.getState().setDevices([]); // auth_ok: presence is known
    renderWithRoute('/', <DashboardPage />);
    expect(screen.getByText('What should we work on first?')).toBeInTheDocument();
    expect(screen.getByText('No computer is online. Open Kraki on a computer to start a session there.')).toBeInTheDocument();
  });

  it('does not ask the first-time question before the online computer sent its session list (K-096)', () => {
    useStore.getState().setStatus('connected');
    useStore.getState().setDevices([{ id: 'd1', name: 'Office PC', role: 'tentacle', online: true }]);
    renderWithRoute('/', <DashboardPage />);
    expect(screen.queryByText('What should we work on first?')).not.toBeInTheDocument();
    act(() => { useStore.getState().markSessionListReceived('d1'); });
    expect(screen.getByText('What should we work on first?')).toBeInTheDocument();
  });

  it('starts a session with the typed task on the remembered computer, agent and model', () => {
    useStore.getState().setStatus('connected');
    useStore.getState().setDevices([{ id: 'd1', name: 'Office PC', role: 'tentacle', online: true }]);
    useStore.setState({ deviceAgents: new Map([['d1', [
      { type: 'copilot', id: 'copilot', models: ['gpt-6', 'claude-5'], modelDetails: [{ id: 'gpt-6', name: 'GPT-6', supportsReasoningEffort: true, supportedReasoningEfforts: ['low', 'medium', 'high'] }] },
    ]]]) } as never);
    const create = vi.spyOn(wsClient, 'createSession').mockImplementation(() => {});
    renderWithRoute('/', <DashboardPage />);
    expect(screen.getByTestId('new-session-device')).toHaveTextContent('Office PC');
    expect(screen.getByTestId('new-session-model')).toHaveTextContent('GPT-6');
    expect(screen.getByTestId('new-session-effort')).toHaveTextContent('Medium thinking');
    const box = screen.getByTestId('new-session-text');
    expect(screen.getByTestId('new-session-create')).toBeDisabled();
    fireEvent.change(box, { target: { value: 'Fix the flaky test' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(create).toHaveBeenCalledWith({ targetDeviceId: 'd1', agentId: 'copilot', model: 'gpt-6', reasoningEffort: 'medium', prompt: 'Fix the flaky test' });
    create.mockRestore();
  });
});

// ============================================================
// SessionPage
// ============================================================

describe('SessionPage', () => {
  function withSession(state: 'idle' | 'active' = 'idle', online = true) {
    useStore.getState().setSessions([
      { id: 's1', deviceId: 'd1', deviceName: 'MacBook', agent: 'pi', model: 'm', state, messageCount: 1, title: 'Fix the cache' },
    ]);
    useStore.getState().setDevices([{ id: 'd1', name: 'MacBook', role: 'tentacle', online }]);
    useStore.getState().setStatus('connected');
  }

  it('shows not found for an unknown session once the lists had time to arrive', () => {
    vi.useFakeTimers();
    try {
      useStore.getState().setStatus('connected');
      renderWithRoute('/session/unknown-id', <SessionPage />);
      expect(screen.getByText('Loading session…')).toBeInTheDocument();
      act(() => { vi.advanceTimersByTime(10_000); });
      expect(screen.getByText('Session not found')).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('K-089: a link to a session not loaded yet waits for it instead of bouncing to the list', () => {
    useStore.getState().setStatus('connecting');
    render(
      <MemoryRouter initialEntries={['/session/s1']}>
        <Routes>
          <Route path="/" element={<p>session list</p>} />
          <Route path="/session/:sessionId" element={<SessionPage />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(screen.queryByText('session list')).not.toBeInTheDocument();
    expect(screen.getByText('Connecting…')).toBeInTheDocument();
    act(() => { useStore.getState().setStatus('connected'); });
    expect(screen.getByText('Loading session…')).toBeInTheDocument();
    act(() => { withSession(); });
    expect(screen.getByText('Fix the cache')).toBeInTheDocument();
    // Deleted while open: back to the list.
    act(() => { useStore.getState().setSessions([]); });
    expect(screen.getByText('session list')).toBeInTheDocument();
  });

  it('a failed or expired import goes back to the list, not to "Session not found" (U4)', () => {
    useStore.getState().setStatus('connected');
    useStore.getState().addPendingSession('s1');
    render(
      <MemoryRouter initialEntries={['/session/s1']}>
        <Routes>
          <Route path="/" element={<p>session list</p>} />
          <Route path="/session/:sessionId" element={<SessionPage />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(screen.queryByText('session list')).not.toBeInTheDocument();
    act(() => { useStore.getState().removePendingSession('s1'); });
    expect(screen.getByText('session list')).toBeInTheDocument();
  });

  it('K-089: offline, the wait for a session link has a way back to the list', async () => {
    useStore.getState().setStatus('disconnected');
    render(
      <MemoryRouter initialEntries={['/session/s1']}>
        <Routes>
          <Route path="/" element={<p>session list</p>} />
          <Route path="/session/:sessionId" element={<SessionPage />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(screen.getByText('Connecting…')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '← Back to sessions' }));
    expect(screen.getByText('session list')).toBeInTheDocument();
  });

  it('K-089: signed out, a session link goes to the sign-in on the home page', () => {
    useStore.getState().setStatus('awaiting_login');
    render(
      <MemoryRouter initialEntries={['/session/s1']}>
        <Routes>
          <Route path="/" element={<p>sign in</p>} />
          <Route path="/session/:sessionId" element={<SessionPage />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(screen.getByText('sign in')).toBeInTheDocument();
  });

  it('header: title and the session mode capsule', () => {
    withSession();
    renderWithRoute('/session/s1', <SessionPage />);
    expect(screen.getByText('Fix the cache')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Auto/ })).toBeInTheDocument();
  });

  it('the mode capsule switches the session mode', async () => {
    withSession();
    renderWithRoute('/session/s1', <SessionPage />);
    await userEvent.click(screen.getByRole('button', { name: /Auto/ }));
    expect(screen.queryByRole('menuitemradio', { name: /Execute/ })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('menuitemradio', { name: /Safe/ }));
    expect(wsClient.setSessionMode).toHaveBeenCalledWith('s1', 'safe');
  });

  it('an offline device shows a banner (after the grace) and messages still queue', () => {
    vi.useFakeTimers();
    try {
      withSession('idle', false);
      renderWithRoute('/session/s1', <SessionPage />);
      act(() => { vi.advanceTimersByTime(2_000); });
      expect(screen.getByText(/offline/)).toBeInTheDocument();
      expect(screen.getByPlaceholderText('Send a message…')).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Composer', () => {
  const baseProps = { sessionId: 's1', canAbort: false, reachable: true, busy: false, onSend: vi.fn(), onAbort: vi.fn() };

  it('a waiting permission makes the composer its deny reason', async () => {
    expect(composerIntent(true, false, true)).toBe('denyPermission');
    expect(composerIntent(true, true, true)).toBe('denyPermission');
    const onSend = vi.fn();
    render(<Composer {...baseProps} onSend={onSend} intent="denyPermission" />);
    const field = screen.getByPlaceholderText('Deny with reason…');
    await userEvent.type(field, 'keep the file');
    await userEvent.click(screen.getByRole('button', { name: 'Deny with reason' }));
    expect(onSend).toHaveBeenCalledWith('keep the file', undefined, 'denyPermission');
  });

  it('intent: an open question makes it the answer field; a running turn steers', () => {
    expect(composerIntent(false, true)).toBe('answerQuestion');
    expect(composerIntent(true, false)).toBe('steer');
    expect(composerIntent(false, false)).toBe('prompt');
  });

  it('placeholders follow the intent', () => {
    const { rerender } = render(<Composer {...baseProps} intent="prompt" />);
    expect(screen.getByPlaceholderText('Send a message…')).toBeInTheDocument();
    rerender(<Composer {...baseProps} intent="answerQuestion" />);
    expect(screen.getByPlaceholderText('Type your answer…')).toBeInTheDocument();
    rerender(<Composer {...baseProps} intent="steer" />);
    expect(screen.getByPlaceholderText('Steer the agent…')).toBeInTheDocument();
  });

  it('sends on click and clears the draft', async () => {
    const onSend = vi.fn();
    render(<Composer {...baseProps} onSend={onSend} intent="prompt" />);
    await userEvent.type(screen.getByRole('textbox'), 'Hello');
    await userEvent.click(screen.getByRole('button', { name: 'Send message' }));
    expect(onSend).toHaveBeenCalledWith('Hello', undefined, 'prompt');
    expect(useStore.getState().drafts.get('s1')).toBeUndefined();
  });

  it('Enter sends on a keyboard device; Shift+Enter is a newline; blank never sends', async () => {
    const onSend = vi.fn();
    render(<Composer {...baseProps} onSend={onSend} intent="prompt" />);
    const field = screen.getByRole('textbox');
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(onSend).not.toHaveBeenCalled();
    await userEvent.type(field, 'a{Shift>}{Enter}{/Shift}b');
    expect(onSend).not.toHaveBeenCalled();
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(onSend).toHaveBeenCalledWith('a\nb', undefined, 'prompt');
  });

  it('with nothing typed a running turn shows Stop; typing turns it into Steer', async () => {
    const onAbort = vi.fn();
    render(<Composer {...baseProps} canAbort onAbort={onAbort} intent="steer" />);
    await userEvent.click(screen.getByRole('button', { name: 'Stop agent' }));
    expect(onAbort).toHaveBeenCalledTimes(1);
    await userEvent.type(screen.getByRole('textbox'), 'go left');
    expect(screen.getByRole('button', { name: 'Steer agent' })).toBeInTheDocument();
  });

  it('a draft that wraps only in the one-row layout settles in two rows (no layout ping-pong)', () => {
    // Real layout: one row leaves the text ~half the box, so this draft wraps;
    // two rows give it the full width, where it fits on one line.
    const draft = 'Use your ask-user question tool to ask me which color I prefer, with choices red, green and blue.';
    const sh = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight');
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      get(this: HTMLElement) {
        if (!(this instanceof HTMLTextAreaElement)) return 0;
        const perLine = parseFloat(this.style.width) > 160 ? 120 : 60;
        return 20 * Math.max(1, Math.ceil(this.value.length / perLine));
      },
    });
    const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(200);
    const media = window.matchMedia;
    window.matchMedia = () => ({ matches: true } as MediaQueryList);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      useStore.getState().setDraft('s1', draft);
      render(<Composer {...baseProps} intent="prompt" />);
      const field = screen.getByRole('textbox');
      expect(field.closest('.kcomposer-field')).toHaveClass('is-multiline');
      // Shorter than where it went to two rows: back to one row; empty: one row.
      fireEvent.change(field, { target: { value: 'short' } });
      expect(field.closest('.kcomposer-field')).not.toHaveClass('is-multiline');
      fireEvent.change(field, { target: { value: 'line one\nline two' } });
      expect(field.closest('.kcomposer-field')).toHaveClass('is-multiline');
      fireEvent.change(field, { target: { value: '' } });
      expect(field.closest('.kcomposer-field')).not.toHaveClass('is-multiline');
      expect(errors.mock.calls.flat().join(' ')).not.toMatch(/Maximum update depth/);
    } finally {
      errors.mockRestore();
      width.mockRestore();
      window.matchMedia = media;
      if (sh) Object.defineProperty(HTMLElement.prototype, 'scrollHeight', sh);
      else delete (HTMLElement.prototype as { scrollHeight?: number }).scrollHeight;
    }
  });

  it('Stop is disabled while the device is unreachable', () => {
    render(<Composer {...baseProps} canAbort reachable={false} intent="steer" />);
    expect(screen.getByRole('button', { name: 'Stop agent' })).toBeDisabled();
  });
});

describe('New session composer default computer', () => {
  it('switches to the last-used computer when it comes online after the composer appeared', () => {
    localStorage.setItem('kraki:last-device', 'pc');
    useStore.getState().setStatus('connected');
    useStore.getState().setDevices([{ id: 'mac', name: 'Local Mac', role: 'tentacle', online: true }, { id: 'pc', name: 'Alex-PC', role: 'tentacle', online: false }]);
    renderWithRoute('/', <DashboardPage />);
    expect(screen.getByTestId('new-session-device')).toHaveTextContent('Local Mac');
    act(() => useStore.getState().setDevices([{ id: 'mac', name: 'Local Mac', role: 'tentacle', online: true }, { id: 'pc', name: 'Alex-PC', role: 'tentacle', online: true }]));
    expect(screen.getByTestId('new-session-device')).toHaveTextContent('Alex-PC');
    localStorage.removeItem('kraki:last-device');
  });
});
