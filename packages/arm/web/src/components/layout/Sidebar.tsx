import { useTranslation } from 'react-i18next';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router';
import { BotMessageSquare, Download, Gauge, MonitorCloud, Plus, Search, Settings, UserCog } from 'lucide-react';
import { OPEN_USAGE_EVENT } from '../usage/UsagePanel';
import { shortcutLabel, useUsageShortcut } from '../../lib/usage-shortcut';
import { useStore } from '../../hooks/useStore';
import { useShowsReconnecting } from '../../hooks/useShowsReconnecting';
import { useNarrow } from '../../hooks/useNarrow';
import { useSessionListLoading } from '../../hooks/useSessionListLoading';
import { SessionRow } from '../sessions/SessionRow';
import { NewSessionDialog } from '../sessions/NewSessionDialog';
import { ImportSessionDialog } from '../sessions/ImportSessionDialog';
import { ArchivedSessions, useArchivedCount } from '../sessions/ArchivedSessions';
import { DeviceGrid } from '../devices/DeviceGrid';
import { SettingsPanel } from './SettingsPanel';
import { ProfileBar } from './ProfileBar';
import { KrakiLogo } from '../KrakiLogo';
import { requestComposerFocus } from '../sessions/NewSessionComposer';
import { desktop } from '../../lib/desktop';
import { focusFirstMenuItem, isContextMenuKey, onMenuKeyDown } from '../../lib/menu-keyboard';
import { sortSessionsForList } from '../../lib/chat/session-card';
import './sidebar.css';

function Brand() {
  const { t } = useTranslation('settings');
  return (
    <span className="ksb-brand">
      <span className="ksb-wordmark">KRAKI</span>
      <span className="ksb-preview">{t('sidebar.preview')}</span>
    </span>
  );
}

/** Longest the New Session sheet waits for the created session to open. */
const NEW_SESSION_WAIT_MS = 10_000;

/** Case- and accent-insensitive form for search (iOS/Mac localizedStandardContains). */
function searchFold(text: string): string {
  return text.normalize('NFD').replace(/\p{Mn}/gu, '').toLocaleLowerCase();
}

function useSortedSessions(query: string) {
  const sessions = useStore((s) => s.sessions);
  const pinned = useStore((s) => s.pinnedSessions);
  const previews = useStore((s) => s.sessionPreviews);
  return useMemo(() => {
    const q = searchFold(query.trim());
    const matching = [...sessions.values()].filter((s) => {
      if (!q) return true;
      const hay = searchFold(`${s.title ?? ''} ${s.autoTitle ?? ''} ${s.deviceName ?? ''} ${s.model ?? ''} ${previews.get(s.id)?.text ?? ''}`);
      return hay.includes(q);
    });
    return sortSessionsForList(matching, pinned, previews);
  }, [sessions, pinned, previews, query]);
}

function EmptySessions({ onNew, onImport }: { onNew: () => void; onImport: () => void }) {
  const { t } = useTranslation('settings');
  const hasTentacle = useStore((s) => [...s.devices.values()].some((d) => d.role === 'tentacle' && d.online));
  return (
    <div className="ksb-empty">
      <BotMessageSquare className="ksb-empty-icon" strokeWidth={1.5} />
      <p className="ksb-empty-title">{t('sidebar.empty')}</p>
      <p className="ksb-empty-hint">{hasTentacle ? t('sidebar.startAgent') : t('sidebar.connect')}</p>
      {hasTentacle ? (
        <div className="ksb-empty-actions">
          <button type="button" className="ksb-button is-primary" onClick={onNew}>{t('sidebar.newSession')}</button>
          <button type="button" className="ksb-button" onClick={onImport}><Download /> {t('sidebar.import')}</button>
        </div>
      ) : <code className="ksb-code">curl -fsSL https://app.kraki.chat/install.sh | bash</code>}
    </div>
  );
}

export function Sidebar() {
  const { t } = useTranslation('settings');
  const narrow = useNarrow();
  const usageShortcut = useUsageShortcut((s) => s.shortcut);
  const usageShortcutEnabled = useUsageShortcut((s) => s.enabled);
  const { sessionId } = useParams<{ sessionId: string }>();
  const pinned = useStore((s) => s.pinnedSessions);
  const reconnecting = useShowsReconnecting();
  // The field shows what is typed; the list filters on `query`, which an open
  // IME composition (raw pinyin/kana) does not update until it is committed.
  const [searchText, setSearchText] = useState('');
  const [query, setQuery] = useState('');
  const composingSearch = useRef(false);
  const [newOpen, setNewOpen] = useState(false);
  // After Start the sheet stays up until the new session's route renders
  // (closing first showed the list for a frame, K-240); a session that never
  // arrives (offline) still releases it, and a create error releases it at
  // once so the error banner under the sheet is visible.
  const [awaitingCreated, setAwaitingCreated] = useState<string | undefined | null>(null);
  useEffect(() => {
    if (awaitingCreated === null) return;
    const done = () => { setAwaitingCreated(null); setNewOpen(false); };
    if (sessionId && sessionId !== awaitingCreated) { done(); return; }
    const timer = setTimeout(done, NEW_SESSION_WAIT_MS);
    const unsubscribe = useStore.subscribe((state, prev) => {
      if (state.lastError && state.lastError !== prev.lastError) done();
    });
    return () => { clearTimeout(timer); unsubscribe(); };
  }, [awaitingCreated, sessionId]);
  const [importOpen, setImportOpen] = useState(false);
  const [plusMenu, setPlusMenu] = useState(false);
  const [appMenu, setAppMenu] = useState(false);
  const appMenuButton = useRef<HTMLButtonElement>(null);
  const appMenuRef = useRef<HTMLDivElement>(null);
  const plusButton = useRef<HTMLButtonElement>(null);
  const plusMenuRef = useRef<HTMLDivElement>(null);
  // An opened rail menu takes focus on its first item (arrow keys move on).
  useEffect(() => { if (appMenu) focusFirstMenuItem(appMenuRef.current); }, [appMenu]);
  useEffect(() => { if (plusMenu) focusFirstMenuItem(plusMenuRef.current); }, [plusMenu]);
  // Escape dismisses either rail menu wherever focus is (the native menus do)
  // and gives focus back to the button that opened it.
  useEffect(() => {
    if (!appMenu && !plusMenu) return;
    const dismiss = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      (appMenu ? appMenuButton : plusButton).current?.focus();
      setAppMenu(false);
      setPlusMenu(false);
    };
    window.addEventListener('keydown', dismiss);
    return () => window.removeEventListener('keydown', dismiss);
  }, [appMenu, plusMenu]);
  const [settingsOpen, setSettingsOpen] = useState(false);
  // Tray › Settings… (Kraki for Windows).
  useEffect(() => desktop?.onOpen?.('settings', () => { if (narrow) setTab('settings'); else setSettingsOpen(true); }), [narrow]);
  const [tab, setTab] = useState<'sessions' | 'devices' | 'settings'>('sessions');
  const [openSwipeId, setOpenSwipeId] = useState<string | null>(null);
  // The Sessions tab unmounts while Devices/Settings show; come back to the
  // same place in the list.
  const sessionsScrollTop = useRef(0);
  const restoreSessionsScroll = useCallback((el: HTMLDivElement | null) => {
    if (el) el.scrollTop = sessionsScrollTop.current;
  }, []);
  const navigate = useNavigate();
  const sorted = useSortedSessions(query);
  const total = useStore((s) => s.sessions.size);
  const archivedCount = useArchivedCount();
  const listLoading = useSessionListLoading();

  // New session on the wide layout = the composer in the idle pane (Mac):
  // leave the current session and put the cursor in the composer.
  const startNewSession = () => {
    requestComposerFocus();
    if (sessionId) navigate('/');
  };

  const list = query.trim() && sorted.length === 0
    ? <div className="ksb-noresults" data-testid="sidebar-no-results">
        <svg aria-hidden viewBox="0 0 32 32" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round"><circle cx="12.5" cy="12.5" r="11" /><path d="m21 21 9 9" /></svg>
        <p>{t('sidebar.noResults')}</p>
        <span>{t('sidebar.trySearch')}</span>
      </div>
    : total === 0 && archivedCount === 0 && listLoading
    ? (reconnecting ? null : <div className="ksb-status" data-testid="sidebar-loading" aria-hidden><span className="kspinner ksb-spin" /> {t('sidebar.connecting')}</div>)
    : total === 0 && archivedCount === 0
    ? (narrow
      ? <EmptySessions onNew={() => setNewOpen(true)} onImport={() => setImportOpen(true)} />
      : (
        <div className="ksb-empty ksb-empty-wide" data-testid="sidebar-empty">
          <KrakiLogo className="ksb-empty-logo" />
          <p className="ksb-empty-title">{t('sidebar.empty')}</p>
          <p className="ksb-empty-hint">{t('sidebar.emptyHint')}</p>
        </div>
      ))
    : (
      <div className="ksb-list" role="list">
        {sorted.map((session) => (
          <SessionRow
            key={session.id}
            session={session}
            selected={session.id === sessionId}
            pinned={pinned.has(session.id)}
            narrow={narrow}
            openSwipeId={openSwipeId}
            setOpenSwipeId={setOpenSwipeId}
          />
        ))}
        {!query && <ArchivedSessions narrow={narrow} selectedId={sessionId} />}
      </div>
    );

  const dialogs = (
    <>
      <NewSessionDialog open={newOpen} onClose={() => { setAwaitingCreated(null); setNewOpen(false); }} onCreated={() => setAwaitingCreated(sessionId)} />
      <ImportSessionDialog open={importOpen} onClose={() => setImportOpen(false)} />
    </>
  );

  // Always mounted, so screen readers announce the text when it changes
  // (a live region inserted together with its text is often not read).
  // Spoken: reconnecting, or the list still waiting for the computers' session
  // lists (the visible spinner in the list, K-096).
  const loadingList = !query.trim() && total === 0 && archivedCount === 0 && listLoading;
  const connectingShown = reconnecting || loadingList;
  const connectingStatus = <span role="status" className="sr-only">{connectingShown ? t('sidebar.connecting') : ''}</span>;
  if (!narrow) {
    return (
      <div className="ksb is-wide">
        <div className="ksb-top">
          <div className="ksb-app-menu-wrap">
            <button ref={appMenuButton} type="button" className="ksb-icon" aria-label={t('sidebar.appMenu')} aria-haspopup="menu" aria-expanded={appMenu} onClick={() => setAppMenu((v) => !v)}><KrakiLogo className="ksb-app-logo" decorative /></button>
            {appMenu && <>
              <div className="ksb-menu-dismiss" onClick={() => setAppMenu(false)} />
              <div ref={appMenuRef} className="ksb-plus-menu ksb-app-menu" role="menu" onKeyDown={onMenuKeyDown}>
                <button type="button" role="menuitem" onClick={() => { setAppMenu(false); navigate('/devices'); }}><MonitorCloud /> {t('tabs.devices')}</button>
                <button type="button" role="menuitem" onClick={() => { setAppMenu(false); window.dispatchEvent(new Event(OPEN_USAGE_EVENT)); }} title={usageShortcutEnabled ? t('sidebar.usageShortcut', { shortcut: shortcutLabel(usageShortcut) }) : t('general.accountUsage')} data-testid="sidebar-usage"><Gauge /> {t('general.accountUsage')}</button>
                <button type="button" role="menuitem" onClick={() => { setAppMenu(false); setSettingsOpen(true); }}><Settings /> {t('sidebar.settings')}</button>
                <ProfileBar menu />
              </div>
            </>}
          </div>
          <label className="ksb-search">
            <Search aria-hidden />
            <input
              value={searchText}
              onChange={(e) => { setSearchText(e.target.value); if (!composingSearch.current) setQuery(e.target.value); }}
              onCompositionStart={() => { composingSearch.current = true; }}
              onCompositionEnd={(e) => { composingSearch.current = false; setQuery(e.currentTarget.value); }}
              placeholder={t('sidebar.search')}
              aria-label={t('sidebar.searchSessions')}
            />
          </label>
          <div className="ksb-plus-wrap">
            <button
              ref={plusButton}
              type="button"
              className={`ksb-icon ksb-new${sessionId ? '' : ' is-composing'}`}
              aria-label={t('sidebar.newSessionLabel')}
              aria-keyshortcuts="Shift+F10"
              title={t('sidebar.newSessionShortcut')}
              onClick={startNewSession}
              onContextMenu={(e) => { e.preventDefault(); setPlusMenu((v) => !v); }}
              // The right-click menu from the keyboard: Menu key, Shift+F10 or ↓.
              onKeyDown={(e) => { if (isContextMenuKey(e) || e.key === 'ArrowDown') { e.preventDefault(); setPlusMenu(true); } }}
              data-testid="sidebar-new-session"
            ><Plus /></button>
            {plusMenu && (
              <div ref={plusMenuRef} className="ksb-plus-menu" role="menu" onMouseLeave={() => setPlusMenu(false)} onKeyDown={onMenuKeyDown}>
                <button type="button" role="menuitem" onClick={() => { setPlusMenu(false); startNewSession(); }}><Plus /> {t('sidebar.newSession')}</button>
                <button type="button" role="menuitem" onClick={() => { setPlusMenu(false); setImportOpen(true); }}><Download /> {t('sidebar.importSession')}</button>
              </div>
            )}
          </div>
        </div>
        {connectingStatus}
        <div className={`ksb-scroll${reconnecting ? ' has-notice' : ''}`}>{list}</div>
        {/* "Connecting…" at the bottom, over the list (it must not push the
            rows), like the Mac sidebar's notice. */}
        {reconnecting && <div className="ksb-notice" data-testid="sidebar-connecting-notice" aria-hidden><span className="kspinner ksb-spin" />{t('sidebar.connecting')}</div>}
        <SettingsPanel open={settingsOpen} onClose={() => setSettingsOpen(false)} />
        {dialogs}
      </div>
    );
  }

  return (
    <div className="ksb is-narrow">
      {tab === 'sessions' && (
        <>
          <div className="ksb-hero">
            {/* Like iPhone: "Connecting…" with its spinner replaces the name. */}
            {reconnecting
              ? <span className="ksb-connecting" data-testid="sidebar-connecting-header" aria-hidden><span className="kspinner ksb-spin" />{t('sidebar.connecting')}</span>
              : <Brand />}
            {connectingStatus}
          </div>
          <div
            className="ksb-scroll"
            ref={restoreSessionsScroll}
            onScroll={(e) => { sessionsScrollTop.current = e.currentTarget.scrollTop; }}
            data-testid="sidebar-sessions-scroll"
          >{list}<div className="ksb-tabbar-space" /></div>
        </>
      )}
      {tab === 'devices' && <div className="ksb-scroll ksb-pane"><DeviceGrid /><div className="ksb-tabbar-space" /></div>}
      {tab === 'settings' && (
        <div className="ksb-scroll ksb-pane">
          <ProfileBar />
          <div className="p-4"><SettingsPanel open onClose={() => setTab('sessions')} inline /></div>
          <div className="ksb-tabbar-space" />
        </div>
      )}
      <nav className="ksb-tabbar" aria-label={t('sidebar.sections')}>
        <div className="ksb-tabs">
          {([
            ['sessions', t('tabs.sessions'), BotMessageSquare],
            ['devices', t('tabs.devices'), MonitorCloud],
            ['settings', t('title'), UserCog],
          ] as const).map(([id, label, Icon]) => (
            <button key={id} type="button" className={`ksb-tab ${tab === id ? 'is-active' : ''}`} aria-current={tab === id ? 'page' : undefined} onClick={() => setTab(id)}>
              <Icon strokeWidth={1.8} />
              <span>{label}</span>
            </button>
          ))}
        </div>
        <button type="button" className="ksb-fab" aria-label={t('sidebar.newSessionLabel')} onClick={() => setNewOpen(true)}><Plus /></button>
      </nav>
      {dialogs}
    </div>
  );
}
