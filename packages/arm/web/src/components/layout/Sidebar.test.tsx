import { afterEach, describe, it, expect, beforeEach, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { i18next } from '../../i18n';
import { MemoryRouter } from 'react-router';
import { useStore } from '../../hooks/useStore';
import { Sidebar } from './Sidebar';
import { SESSION_LIST_WAIT_MS } from '../../hooks/useSessionListLoading';

const viewport = vi.hoisted(() => ({ narrow: false }));
vi.mock('../../hooks/useNarrow', () => ({ useNarrow: () => viewport.narrow }));
const connection = vi.hoisted(() => ({ reconnecting: false }));
vi.mock('../../hooks/useShowsReconnecting', () => ({ useShowsReconnecting: () => connection.reconnecting }));

beforeEach(() => {
  useStore.getState().reset();
  viewport.narrow = false;
  connection.reconnecting = false;
});

afterEach(async () => { await act(async () => { await i18next.changeLanguage('en'); }); });

describe('Sidebar', () => {
  it('switches sidebar labels and menus live without changing user identity', async () => {
    useStore.getState().setUser({ id: 'u', login: 'octocat', provider: 'github' });
    render(<MemoryRouter><Sidebar /></MemoryRouter>);
    await act(async () => { await i18next.changeLanguage('zh-Hans'); });
    expect(screen.getByText('暂无会话')).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: '搜索会话' })).toHaveAttribute('placeholder', '搜索');
    fireEvent.click(screen.getByLabelText('应用菜单'));
    expect(screen.getByRole('menuitem', { name: '设备' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: '账户用量' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: '设置…' })).toBeInTheDocument();
    expect(screen.getByText('octocat')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('menuitem', { name: '退出登录…' }));
    expect(screen.getByRole('alertdialog', { name: '在此浏览器中退出 Kraki？' })).toBeInTheDocument();
  });
  it('renders session list', () => {
    useStore.getState().setStatus('connected');
    render(<MemoryRouter><Sidebar /></MemoryRouter>);
    expect(screen.getAllByText('No sessions yet').length).toBeGreaterThanOrEqual(1);
  });

  it('does not show the empty state while the session list is still arriving (K-096)', () => {
    useStore.getState().setStatus('connecting');
    render(<MemoryRouter><Sidebar /></MemoryRouter>);
    expect(screen.queryByText('No sessions yet')).not.toBeInTheDocument();
    expect(screen.getByTestId('sidebar-loading')).toBeInTheDocument();
    act(() => {
      useStore.getState().setStatus('connected');
      useStore.getState().setDevices([{ id: 'd1', name: 'Mac', role: 'tentacle', kind: 'desktop', online: true }]);
    });
    // Connected, but the online computer has not sent its session_list yet.
    expect(screen.queryByText('No sessions yet')).not.toBeInTheDocument();
    expect(screen.queryByText(/install\.sh/)).not.toBeInTheDocument();
    act(() => { useStore.getState().markSessionListReceived('d1'); });
    expect(screen.queryByTestId('sidebar-loading')).not.toBeInTheDocument();
    expect(screen.getByText('No sessions yet')).toBeInTheDocument();
  });

  it('shows the empty state when an online computer never sends its session list (K-096)', () => {
    vi.useFakeTimers();
    try {
      useStore.getState().setStatus('connected');
      useStore.getState().setDevices([{ id: 'd1', name: 'Mac', role: 'tentacle', kind: 'desktop', online: true }]);
      render(<MemoryRouter><Sidebar /></MemoryRouter>);
      expect(screen.queryByText('No sessions yet')).not.toBeInTheDocument();
      act(() => { vi.advanceTimersByTime(SESSION_LIST_WAIT_MS); });
      expect(screen.getByText('No sessions yet')).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('renders device list and sessions', () => {
    useStore.getState().setDevices([
      { id: 'd1', name: 'MacBook Pro', role: 'tentacle', kind: 'desktop', online: true },
    ]);
    useStore.getState().setSessions([
      { id: 's1', deviceId: 'd1', deviceName: 'MacBook Pro', agent: 'copilot', state: 'active', messageCount: 2 },
    ]);
    render(<MemoryRouter><Sidebar /></MemoryRouter>);
    // "MacBook Pro" appears in both device list and session card
    expect(screen.getAllByText('MacBook Pro').length).toBeGreaterThanOrEqual(1);
    // Untitled: "New Session", like iOS and Mac (it used to be the agent name).
    expect(screen.getAllByText('New Session').length).toBeGreaterThanOrEqual(1);
  });
});


describe('Sidebar desktop rail', () => {
  it('centers native no-results content even when the account has no sessions', () => {
    render(<MemoryRouter><Sidebar /></MemoryRouter>);
    fireEvent.change(screen.getByLabelText('Search sessions'), { target: { value: 'nothing matches' } });
    expect(screen.getByTestId('sidebar-no-results')).toBeInTheDocument();
    expect(screen.getByText('No matching sessions')).toBeInTheDocument();
    expect(screen.getByText('Try another search')).toBeInTheDocument();
    expect(screen.queryByText('No sessions yet')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Clear search')).toBeNull();
    fireEvent.change(screen.getByLabelText('Search sessions'), { target: { value: '' } });
    expect(screen.getByText('No sessions yet')).toBeInTheDocument();
  });
  it('the app menu button shows the Kraki logo (light and dark), hidden from assistive tech', () => {
    render(<MemoryRouter><Sidebar /></MemoryRouter>);
    const button = screen.getByRole('button', { name: 'App menu' });
    const logos = [...button.querySelectorAll('img')];
    expect(logos.map((img) => img.getAttribute('src'))).toEqual(['/logo.png', '/logo-dark.png']);
    expect(logos.every((img) => img.getAttribute('alt') === '' && img.getAttribute('aria-hidden') === 'true')).toBe(true);
    expect(button.querySelector('svg')).toBeNull();
  });
  it('reclaims the footer and retains navigation/settings entry points in one toolbar menu', () => {
    const { container } = render(<MemoryRouter><Sidebar /></MemoryRouter>);
    expect(container.querySelector('.ksb-footer')).toBeNull();
    expect(screen.queryByRole('menuitem')).toBeNull();
    fireEvent.click(screen.getByLabelText('App menu'));
    expect(screen.getByRole('menuitem', { name: 'Devices' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'Account Usage' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'Settings…' })).toBeInTheDocument();
    const button = screen.getByLabelText('App menu');
    button.focus();
    fireEvent.keyDown(button, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(button).toHaveFocus();
    // Reopening installs a fresh listener even if focus is elsewhere.
    fireEvent.click(button);
    screen.getByLabelText('Search sessions').focus();
    fireEvent.keyDown(screen.getByLabelText('Search sessions'), { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
  });
  it('dismisses the plus context menu with Escape even when focus is in Search', () => {
    render(<MemoryRouter><Sidebar /></MemoryRouter>);
    fireEvent.contextMenu(screen.getAllByLabelText('New session')[0]);
    expect(screen.getByRole('menuitem', { name: 'Import Session…' })).toBeInTheDocument();
    screen.getByLabelText('Search sessions').focus();
    fireEvent.keyDown(screen.getByLabelText('Search sessions'), { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
  });
  it('includes profile and sign-out menu items for authenticated accounts', () => {
    useStore.getState().setUser({ id: 'u', login: 'octocat', provider: 'github' });
    render(<MemoryRouter><Sidebar /></MemoryRouter>);
    fireEvent.click(screen.getByLabelText('App menu'));
    expect(screen.getByText('octocat')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Sign Out…' }));
    expect(screen.getByRole('alertdialog')).toBeInTheDocument();
  });
});

describe('Sidebar native search and ordering', () => {
  const base = { deviceId: 'd', agent: 'pi' as const, state: 'idle' as const, messageCount: 0 };
  it('matches a raw model-only query case-insensitively', () => {
    useStore.getState().setSessions([
      { ...base, id: 'model', title: 'Model match', model: 'deepseek/deepseek-flash' },
      { ...base, id: 'other', title: 'Other model', model: 'claude-4' },
    ]);
    render(<MemoryRouter><Sidebar /></MemoryRouter>);
    fireEvent.change(screen.getByLabelText('Search sessions'), { target: { value: '  DEEPSEEK  ' } });
    expect(screen.getByText('Model match')).toBeInTheDocument();
    expect(screen.queryByText('Other model')).toBeNull();
    expect(screen.queryByTestId('sidebar-no-results')).toBeNull();
  });
  // K-210: diacritics are ignored (as iOS/Mac localizedStandardContains) and
  // an open IME composition does not filter on its raw pinyin.
  it('ignores accents and case both ways (K-210)', () => {
    useStore.getState().setSessions([
      { ...base, id: 'cafe', title: 'Café menu' },
      { ...base, id: 'resume', title: 'Resume parser' },
      { ...base, id: 'other', title: 'Other' },
    ]);
    render(<MemoryRouter><Sidebar /></MemoryRouter>);
    const search = screen.getByLabelText('Search sessions');
    fireEvent.change(search, { target: { value: 'cafe' } });
    expect(screen.getByText('Café menu')).toBeInTheDocument();
    expect(screen.queryByText('Other')).toBeNull();
    fireEvent.change(search, { target: { value: 'RÉSUMÉ' } });
    expect(screen.getByText('Resume parser')).toBeInTheDocument();
    expect(screen.queryByText('Café menu')).toBeNull();
  });
  it('does not filter while an IME composition is open; the committed text filters (K-210)', () => {
    useStore.getState().setSessions([
      { ...base, id: 'zh', title: '测试会话' },
      { ...base, id: 'other', title: 'Other' },
    ]);
    render(<MemoryRouter><Sidebar /></MemoryRouter>);
    const search = screen.getByLabelText('Search sessions') as HTMLInputElement;
    fireEvent.compositionStart(search);
    fireEvent.change(search, { target: { value: 'ceshi' } });
    expect(search.value).toBe('ceshi');
    expect(screen.getByText('测试会话')).toBeInTheDocument();
    expect(screen.getByText('Other')).toBeInTheDocument();
    expect(screen.queryByTestId('sidebar-no-results')).toBeNull();
    fireEvent.change(search, { target: { value: '测试' } });
    fireEvent.compositionEnd(search);
    expect(screen.getByText('测试会话')).toBeInTheDocument();
    expect(screen.queryByText('Other')).toBeNull();
  });
  it('sorts new/restored empty rows using creation when preview is absent, empty or invalid', () => {
    useStore.getState().setSessions([
      { ...base, id: 'old', title: 'Old conversation', createdAt: '2026-06-01T00:00:00Z' },
      { ...base, id: 'new', title: 'New empty', createdAt: '2026-06-10T00:00:00Z' },
      { ...base, id: 'restored', title: 'Restored empty', createdAt: '2026-06-11T00:00:00Z' },
      { ...base, id: 'invalid', title: 'Invalid preview', createdAt: '2026-06-12T00:00:00Z' },
    ]);
    useStore.getState().setSessionPreview('old', { text: 'Old message', type: 'agent', timestamp: '2026-06-02T00:00:00Z' });
    useStore.getState().setSessionPreview('restored', { text: '', type: 'session_created', timestamp: '' });
    useStore.getState().setSessionPreview('invalid', { text: '', type: 'session_created', timestamp: 'not a date' });
    const { container } = render(<MemoryRouter><Sidebar /></MemoryRouter>);
    expect([...container.querySelectorAll('.ksr-title')].map((e) => e.textContent)).toEqual([
      'Invalid preview', 'Restored empty', 'New empty', 'Old conversation',
    ]);
  });
  it('compares mixed ISO date shapes chronologically, preserving pin, creation and id ties', () => {
    useStore.getState().setSessions([
      { ...base, id: 'a', title: 'A', createdAt: '2026-06-01T00:00:00Z' },
      { ...base, id: 'b', title: 'B', createdAt: '2026-06-02T00:00:00Z' },
      { ...base, id: 'c', title: 'C', createdAt: '2026-06-02T00:00:00Z' },
      { ...base, id: 'd', title: 'D', createdAt: '2026-06-02T00:00:00Z' },
      { ...base, id: 'pinned', title: 'Pinned', createdAt: '2020-01-01T00:00:00Z' },
    ]);
    for (const id of ['a', 'b', 'c']) {
      useStore.getState().setSessionPreview(id, { text: '', type: 'agent', timestamp: id === 'b' ? '2026-06-10T10:00:00+00:00' : '2026-06-10T10:00:00Z' });
    }
    useStore.getState().setSessionPreview('d', { text: '', type: 'agent', timestamp: '2026-06-10T09:30:00-02:00' });
    useStore.getState().setPinnedSessions(new Set(['pinned']));
    const { container } = render(<MemoryRouter><Sidebar /></MemoryRouter>);
    expect([...container.querySelectorAll('.ksr-title')].map((e) => e.textContent)).toEqual(['Pinned', 'D', 'B', 'C', 'A']);
  });
});

// K-212: the "+" and app menus work from the keyboard.
describe('Sidebar menus from the keyboard (K-212)', () => {
  it('opens the + menu with Shift+F10, focuses its first item and returns focus on Escape', () => {
    render(<MemoryRouter><Sidebar /></MemoryRouter>);
    const plus = screen.getByTestId('sidebar-new-session');
    plus.focus();
    fireEvent.keyDown(plus, { key: 'F10', shiftKey: true });
    const items = screen.getAllByRole('menuitem');
    expect(items[0]).toHaveFocus();
    fireEvent.keyDown(items[0], { key: 'ArrowDown' });
    expect(screen.getByRole('menuitem', { name: 'Import Session…' })).toHaveFocus();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(plus).toHaveFocus();
  });
  it('moves focus into the app menu when it opens', () => {
    render(<MemoryRouter><Sidebar /></MemoryRouter>);
    fireEvent.click(screen.getByLabelText('App menu'));
    expect(screen.getByRole('menuitem', { name: 'Devices' })).toHaveFocus();
    fireEvent.keyDown(screen.getByRole('menuitem', { name: 'Devices' }), { key: 'ArrowDown' });
    expect(screen.getByRole('menuitem', { name: 'Account Usage' })).toHaveFocus();
  });
  it('announces the connecting status in a live region that stays mounted', () => {
    useStore.getState().setStatus('connected');
    render(<MemoryRouter><Sidebar /></MemoryRouter>);
    const status = screen.getByRole('status');
    expect(status).toHaveTextContent('');
    act(() => { useStore.getState().setStatus('connecting'); });
    expect(screen.getByRole('status')).toBe(status);
    expect(status).toHaveTextContent('Connecting…');
  });
  it('narrow: like iPhone, "Connecting…" with its spinner replaces the name, announced through a live region that stays mounted', () => {
    viewport.narrow = true;
    const view = render(<MemoryRouter><Sidebar /></MemoryRouter>);
    const status = screen.getByRole('status');
    expect(status).toHaveTextContent('');
    expect(document.querySelector('.ksb-wordmark')).toHaveTextContent('KRAKI');
    connection.reconnecting = true;
    view.rerender(<MemoryRouter><Sidebar /></MemoryRouter>);
    expect(screen.getByRole('status')).toBe(status);
    expect(status).toHaveTextContent('Connecting…');
    const header = screen.getByTestId('sidebar-connecting-header');
    expect(header).toHaveTextContent('Connecting…');
    expect(header).toHaveAttribute('aria-hidden');
    expect(header.querySelector('.kspinner')).not.toBeNull();
    expect(document.querySelector('.ksb-wordmark')).toBeNull();
  });
  it('wide: "Connecting…" with its spinner sits in a notice at the bottom, over the list (as on Mac), not at the top', () => {
    const view = render(<MemoryRouter><Sidebar /></MemoryRouter>);
    expect(screen.queryByTestId('sidebar-connecting-notice')).toBeNull();
    connection.reconnecting = true;
    view.rerender(<MemoryRouter><Sidebar /></MemoryRouter>);
    const notice = screen.getByTestId('sidebar-connecting-notice');
    expect(notice).toHaveTextContent('Connecting…');
    expect(notice.querySelector('.kspinner')).not.toBeNull();
    // After the list, not between the search bar and the list.
    const scroll = document.querySelector('.ksb.is-wide .ksb-scroll')!;
    expect(scroll.compareDocumentPosition(notice) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(scroll).toHaveClass('has-notice');
    expect(document.querySelector('.ksb-top + .ksb-status')).toBeNull();
  });
  it('the + button starts a session, so it does not claim to open a menu', () => {
    render(<MemoryRouter><Sidebar /></MemoryRouter>);
    const plus = screen.getByTestId('sidebar-new-session');
    expect(plus).not.toHaveAttribute('aria-haspopup');
    expect(plus).toHaveAttribute('aria-keyshortcuts', 'Shift+F10');
  });
});

describe('Sidebar narrow tabs', () => {
  it('keeps the Sessions list scroll position across tab switches (K-242)', () => {
    viewport.narrow = true;
    const original = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      ...original(query), matches: query === '(max-width: 767px)',
    })) as typeof window.matchMedia;
    try {
      useStore.getState().setStatus('connected');
      render(<MemoryRouter><Sidebar /></MemoryRouter>);
      const scroll = screen.getByTestId('sidebar-sessions-scroll');
      scroll.scrollTop = 640;
      fireEvent.scroll(scroll);
      fireEvent.click(screen.getByRole('button', { name: 'Devices' }));
      expect(screen.queryByTestId('sidebar-sessions-scroll')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Sessions' }));
      expect(screen.getByTestId('sidebar-sessions-scroll').scrollTop).toBe(640);
    } finally {
      window.matchMedia = original;
    }
  });
});
