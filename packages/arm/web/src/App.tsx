import { useTranslation } from 'react-i18next';
import { KrakiLogo } from './components/KrakiLogo';
import { markNotificationEntry } from './lib/chat/unread-entry';
import { useEffect, useRef } from 'react';
import { Navigate, Outlet, useLocation, useNavigate } from 'react-router';
import { Sidebar } from './components/layout/Sidebar';
import { ErrorBoundary } from './components/common/ErrorBoundary';
import { ErrorBanner } from './components/common/ErrorBanner';
import { useWebSocket } from './hooks/useWebSocket';
import { useStore } from './hooks/useStore';
import { useNarrow } from './hooks/useNarrow';
import { useSessionShortcuts } from './hooks/useSessionShortcuts';
import { wsClient } from './lib/ws-client';
import { desktopNeedsYou } from './lib/desktop-needs-you';
import { attentionCount } from './lib/session-status';
import { desktop, desktopCredentials, isDesktop } from './lib/desktop';
import { watchThisPCPresence } from './lib/this-pc-presence';
import { ConnectPhoneHost } from './components/devices/ConnectPhoneCard';
import { UsagePanel } from './components/usage/UsagePanel';
import { VoiceConsentHost } from './components/chat/Voice';
import { OwnerChoiceHost } from './components/desktop/OwnerChoiceHost';
import { WindowsTitleBar } from './components/desktop/WindowsTitleBar';
import { PerformanceNoticeHost } from './components/diag/PerformanceNotice';

/** Shown only while the page has never been connected: the copy is about a
 *  connection that could not be made, never a lost one (K-087). */
function RelayBlockingOverlay({ connecting }: { connecting: boolean }) {
  const { t } = useTranslation('app');
  // The relay answered but is retrying on the backoff (for example a
  // transient auth error, K-198): say that, not "make sure the head is running".
  const lastError = useStore((s) => s.lastError);

  return (
    <div
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="relay-status-title"
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/10 p-4 backdrop-blur-[1.5px]"
    >
      <div className="w-full max-w-md rounded-2xl border border-border-primary bg-surface-primary/95 p-8 text-center shadow-2xl">
        <KrakiLogo className="mx-auto h-16 w-16 object-contain" />
        <h2 id="relay-status-title" className="mt-4 text-lg font-semibold text-text-primary">
          {t('connection.errorTitle')}
        </h2>
        <p className="mt-2 text-sm text-text-secondary">
          {lastError || t('connection.failed')}
        </p>
        <p className="mt-4 rounded-lg bg-surface-secondary px-4 py-2 font-mono text-xs text-text-muted">
          {wsClient.url}
        </p>
        {!connecting && (
          <div className="mt-5">
            <button
              type="button"
              onClick={() => wsClient.connect()}
              className="rounded-lg bg-kraki-500 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-kraki-600"
            >
              {t('connection.connect')}
            </button>
          </div>
        )}
        {connecting && (
          <div className="mt-5 flex items-center justify-center gap-2">
            <div className="h-4 w-4 animate-spin rounded-full border-2 border-kraki-500 border-t-transparent" />
            <span className="text-sm text-text-muted">{t('connection.connecting')}</span>
          </div>
        )}
      </div>
    </div>
  );
}

export function App() {
  useWebSocket();
  const narrow = useNarrow();
  useSessionShortcuts();
  const inSession = useLocation().pathname.startsWith('/session/');
  const inDevices = useLocation().pathname === '/devices';
  const inSubPage = inSession || inDevices;
  const navigate = useNavigate();
  const navigateToSession = useStore((s) => s.navigateToSession);
  const setNavigateToSession = useStore((s) => s.setNavigateToSession);
  const status = useStore((s) => s.status);

  // First connect failure: blocking dialog (nothing to show yet). After the
  // app has been connected, a lost link only shows the non-blocking
  // "Reconnecting…" indicator: transport retries forever, and the user keeps
  // reading and queueing messages meanwhile.
  // Once the first attempt failed, the dialog stays up through every retry
  // (showing the spinner while one runs) instead of flashing away (K-087).
  const wasConnectedRef = useRef(false);
  const firstConnectFailedRef = useRef(false);
  if (status === 'connected') wasConnectedRef.current = true;
  if (!wasConnectedRef.current && (status === 'error' || status === 'disconnected')) firstConnectFailedRef.current = true;
  // The relay was reached and asks for sign-in: a pairing that follows must
  // not start under the failed-connect dialog.
  if (status === 'awaiting_login') firstConnectFailedRef.current = false;

  const showBlockingOverlay = !wasConnectedRef.current && firstConnectFailedRef.current && status !== 'connected';

  // document.title counts unread messages and Sessions waiting on you; the
  // Kraki for Windows badge counts unread messages.
  const unreadCount = useStore((s) => s.unreadCount);
  const attention = useStore((s) => attentionCount(s.unreadCount, s.sessions.keys(), s.cards, s.sessionPreviews));
  useEffect(() => {
    const BASE_TITLE = 'Kraki';
    document.title = attention > 0 ? `(${attention}) ${BASE_TITLE}` : BASE_TITLE;
  }, [attention]);
  useEffect(() => {
    let total = 0;
    for (const count of unreadCount.values()) total += count;
    desktop?.setBadge(total);
  }, [unreadCount]);

  // Tray › Needs You (Kraki for Windows): sessions waiting on an answer or approval.
  const sessions = useStore((s) => s.sessions);
  const previews = useStore((s) => s.sessionPreviews);
  const { i18n: { language } } = useTranslation();
  useEffect(() => {
    if (!desktop?.setNeedsYou) return;
    const list = desktopNeedsYou(sessions, previews);
    desktop.setNeedsYou(list);
    // Reasons are localized: resend when the language changes.
  }, [sessions, previews, language]);

  // Kraki for Windows: this PC's sessions read "starting" while its service
  // goes online (never in a browser).
  useEffect(() => (desktop?.builtIn ? watchThisPCPresence(desktop.builtIn) : undefined), []);

  // Clicking a desktop notification opens its session.
  useEffect(() => desktop?.onOpenSession((sid) => {
    markNotificationEntry(sid);
    navigate(`/session/${sid}`);
  }), [navigate]);

  // Clicking a Web Push notification while a tab is open (public/sw.js).
  useEffect(() => {
    const worker = typeof navigator !== 'undefined' ? navigator.serviceWorker : undefined;
    if (!worker) return;
    const open = (event: MessageEvent) => {
      const data = event.data as { type?: unknown; sessionId?: unknown } | null;
      if (data?.type !== 'kraki:open-session' || typeof data.sessionId !== 'string') return;
      markNotificationEntry(data.sessionId);
      navigate(`/session/${data.sessionId}`);
    };
    worker.addEventListener('message', open);
    worker.startMessages?.();
    return () => worker.removeEventListener('message', open);
  }, [navigate]);

  useEffect(() => {
    if (navigateToSession) {
      navigate(`/session/${navigateToSession}`);
      setNavigateToSession(null);
    }
  }, [navigateToSession, navigate, setNavigateToSession]);

  // Kraki for Windows before its built-in Kraki is signed in: the setup owns
  // the whole window, like Kraki for Mac's entry gate.
  const desktopSetupGate = !!desktop?.builtIn && !desktopCredentials();

  if (status === 'awaiting_login' || desktopSetupGate) {
    return (
      <div className={`app-viewport flex overflow-hidden bg-surface-primary ${isDesktop ? 'min-w-[800px]' : ''}`}>
        <WindowsTitleBar />
        <ErrorBanner />
        <main className="relative flex min-w-0 flex-1 flex-col overflow-hidden">
          <ErrorBoundary>
            {/* Signed out (a removed device returning on a /session/ link):
                the sign-in screen, not an empty chat with no way to pair. */}
            {status === 'awaiting_login' && inSubPage ? <Navigate to="/" replace /> : <Outlet />}
          </ErrorBoundary>
        </main>
      </div>
    );
  }

  return (
    <div className={`app-viewport flex overflow-hidden bg-surface-primary ${isDesktop ? 'min-w-[800px]' : ''}`}>
      <WindowsTitleBar />
      <ErrorBanner />
      <aside className={`${narrow ? (inSubPage ? 'hidden' : 'flex') + ' w-full' : 'flex w-[280px]'} shrink-0 flex-col`} aria-hidden={showBlockingOverlay}>
        <ErrorBoundary>
          <Sidebar />
        </ErrorBoundary>
      </aside>
      <main className={`relative min-w-0 flex-1 flex-col overflow-hidden ${narrow ? '' : 'app-main-wide'} ${!narrow || inSubPage ? 'flex' : 'hidden'}`} aria-hidden={showBlockingOverlay}>
        <ErrorBoundary>
          <Outlet />
        </ErrorBoundary>
      </main>
      <ConnectPhoneHost />
      <UsagePanel />
      <VoiceConsentHost />
      <OwnerChoiceHost />
      {!showBlockingOverlay && <PerformanceNoticeHost />}
      {showBlockingOverlay && (
        <RelayBlockingOverlay connecting={status === 'connecting'} />
      )}
    </div>
  );
}
