import { Trans, useTranslation } from 'react-i18next';
import { AccountDeletedNotice } from '../components/layout/DeleteAccount';
import { KrakiLogo } from '../components/KrakiLogo';
import { useState, useCallback } from 'react';
import { useStore } from '../hooks/useStore';
import { wsClient } from '../lib/ws-client';
import { startOAuthFlow, loadStoredDevice, canReachGitHub } from '../lib/transport';
import { getOAuthClientId, supportsOAuthLogin } from '../lib/oauth';
import { ScanQrCode } from 'lucide-react';
import { QrScanner } from '../components/common/QrScanner';
import { desktop, desktopCredentials } from '../lib/desktop';
import { DesktopConnecting, DesktopSetup } from '../components/desktop/DesktopSetup';
import { StartSessionView } from '../components/sessions/NewSessionComposer';
import { useNarrow } from '../hooks/useNarrow';
import { useSessionListLoading } from '../hooks/useSessionListLoading';
import { MAC_RELEASES_PAGE, isMacBrowser, resolveMacDmgUrl } from '../lib/macDownload';
import { isOfficialRelay } from '../lib/pairing-link';
import { SettingsAlert } from '../components/layout/SettingsControls';
import { PRIVACY_POLICY_URL, TERMS_OF_SERVICE_URL, legalPageUrl } from '../lib/legal-pages';

/** GitHub mark SVG for the sign-in button */
function GitHubMark({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8z" />
    </svg>
  );
}

/**
 * Dashboard page — shown on mobile (full screen session list)
 * and as fallback on desktop when no session is selected.
 */
export function DashboardPage() {
  const { t } = useTranslation('app');
  const status = useStore((s) => s.status);
  const githubClientId = useStore((s) => s.githubClientId);
  const clientId = getOAuthClientId(githubClientId);
  const oauthAvailable = supportsOAuthLogin(githubClientId);
  const hasCredentials = !!loadStoredDevice()?.deviceId;
  const [scannerOpen, setScannerOpen] = useState(false);
  /** A scanned code for a relay that is not Kraki's, waiting for the user. */
  const [pendingPairing, setPendingPairing] = useState<{ relay: string; token: string; host: string } | null>(null);
  const sessionCount = useStore((s) => s.sessions.size);
  const sessionListLoading = useSessionListLoading();
  const wide = !useNarrow();

  const handleQrScan = useCallback((url: string) => {
    setScannerOpen(false);
    try {
      const parsed = new URL(url);
      const relay = parsed.searchParams.get('relay');
      const token = parsed.searchParams.get('token');
      if (relay && token) {
        // Same rule as a pairing link opened in the browser (main.tsx): a
        // crafted code must not sign this browser into a stranger's server.
        if (isOfficialRelay(relay)) wsClient.pairWithToken(relay, token);
        else setPendingPairing({ relay, token, host: new URL(relay).host });
      }
    } catch { /* invalid URL — ignored */ }
  }, []);

  const [githubCheck, setGithubCheck] = useState<'idle' | 'checking' | 'unreachable'>('idle');
  const signInWithGitHub = useCallback(async (id: string) => {
    setGithubCheck('checking');
    if (await canReachGitHub()) {
      setGithubCheck('idle');
      await startOAuthFlow(id);
    } else {
      setGithubCheck('unreachable');
    }
  }, []);

  // Only asks GitHub for the newest DMG when the link is used, not on every
  // load of the sign-in page (K-324).
  const onMac = isMacBrowser();
  const downloadMac = useCallback(async (event: React.MouseEvent<HTMLAnchorElement>) => {
    // Cmd/Ctrl/Shift/middle click keep the browser's own new-tab handling
    // of the releases-page href.
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    window.location.href = await resolveMacDmgUrl();
  }, []);

  // Kraki for Windows: set up the Kraki built into the app (like Kraki for Mac).
  if (desktop?.builtIn && (status === 'awaiting_login' || !desktopCredentials())) {
    return <DesktopSetup builtIn={desktop.builtIn} />;
  }
  // …then connecting with its sign-in: Kraki for Windows' own "Connecting…",
  // which says why after a while (not the web sign-in page underneath an
  // "Authenticating…" that never ends, QA f1 #2).
  if (desktop?.builtIn && status === 'connecting') {
    return <DesktopConnecting builtIn={desktop.builtIn} />;
  }

  if (status === 'awaiting_login' || (status === 'connecting' && !hasCredentials)) {
    const isAuthenticating = status === 'connecting';
    return (
      <div className="relative flex flex-1 flex-col items-center justify-center p-8 text-center">
        {isAuthenticating && (
          <div className="absolute inset-0 z-10 flex items-center justify-center bg-surface-primary/80">
            <div className="flex flex-col items-center gap-3">
              <div className="h-8 w-8 animate-spin rounded-full border-2 border-kraki-500 border-t-transparent" />
              <p className="text-sm text-text-secondary">{t('dashboard.authenticating')}</p>
            </div>
          </div>
        )}
        <AccountDeletedNotice />
        <KrakiLogo className="mx-auto mb-4 h-40 w-40 object-contain animate-logo-reveal" />
        <h2 className="text-lg font-semibold text-text-primary animate-fade-up">{t('dashboard.welcome')}</h2>
        {oauthAvailable && (
          <p className="mt-2 max-w-sm text-sm text-text-secondary animate-fade-up">
            {t('dashboard.signInDetail')}
          </p>
        )}

        {clientId && (
          <button
            onClick={() => { void signInWithGitHub(clientId); }}
            disabled={githubCheck === 'checking'}
            className="mt-6 inline-flex cursor-pointer items-center gap-2 rounded-lg bg-[#24292f] px-5 py-2.5 text-sm font-medium text-white shadow-sm transition-colors hover:bg-[#32383f] dark:bg-[#f0f0f0] dark:text-[#24292f] dark:hover:bg-[#d0d0d0] animate-fade-up"
          >
            <GitHubMark className="h-5 w-5" />
            {t('dashboard.signIn')}
          </button>
        )}
        {clientId && githubCheck === 'unreachable' && (
          <p role="alert" className="mt-3 max-w-sm text-xs text-red-500">{t('dashboard.githubUnreachable')}</p>
        )}

        {oauthAvailable && (
          <div className="mt-6 flex items-center gap-3 text-text-muted animate-fade-up-d2">
            <div className="h-px w-12 bg-border-primary" />
            <span className="text-xs">{t('dashboard.or')}</span>
            <div className="h-px w-12 bg-border-primary" />
          </div>
        )}

        <button
          onClick={() => setScannerOpen(true)}
          className={`${oauthAvailable ? 'mt-4' : 'mt-6'} inline-flex cursor-pointer items-center gap-2 rounded-lg border border-border-primary bg-surface-secondary px-5 py-2.5 text-sm font-medium text-text-primary shadow-sm transition-colors hover:bg-surface-tertiary animate-fade-up-d2`}
        >
          <ScanQrCode className="h-5 w-5" />
          {t('dashboard.scan')}
        </button>

        <p className="mt-4 max-w-sm text-xs text-text-muted animate-fade-up-d3">
          <Trans t={t} i18nKey="dashboard.generateQr" components={{ command: <code className="rounded bg-surface-secondary px-1 py-0.5" /> }} />
        </p>

        <p className="mt-6 rounded-lg bg-surface-secondary px-4 py-2 font-mono text-xs text-text-muted animate-fade-up-d3">
          {wsClient.url}
        </p>

        <p className="mt-4 flex gap-4 text-xs">
          <a href={legalPageUrl(PRIVACY_POLICY_URL)} target="_blank" rel="noreferrer"
            className="text-text-muted underline underline-offset-2 hover:text-text-primary">
            {t('dashboard.privacy')}
          </a>
          <a href={legalPageUrl(TERMS_OF_SERVICE_URL)} target="_blank" rel="noreferrer"
            className="text-text-muted underline underline-offset-2 hover:text-text-primary">
            {t('dashboard.terms')}
          </a>
        </p>

        {onMac && (
          <a
            href={MAC_RELEASES_PAGE}
            onClick={(event) => { void downloadMac(event); }}
            className="mt-6 text-xs text-text-muted underline-offset-2 hover:text-text-primary hover:underline animate-fade-up-d3"
          >
            {t('dashboard.downloadMac')}
          </a>
        )}

        {scannerOpen && (
          <QrScanner onScan={handleQrScan} onClose={() => setScannerOpen(false)} />
        )}

        {pendingPairing && (
          <SettingsAlert
            viewport
            title={t('pairing.confirmTitle')}
            body={t('pairing.confirmDetail').replace('<b></b>', pendingPairing.host)}
            confirm={t('pairing.connect')}
            onCancel={() => setPendingPairing(null)}
            onConfirm={() => {
              setPendingPairing(null);
              wsClient.pairWithToken(pendingPairing.relay, pendingPairing.token);
            }}
          />
        )}
      </div>
    );
  }

  if (status === 'connecting') {
    return (
      <div className="flex flex-1 flex-col items-center justify-center p-8 text-center">
        <div className="h-8 w-8 animate-spin rounded-full border-2 border-kraki-500 border-t-transparent" />
        <p className="mt-4 text-sm text-text-secondary">{t('dashboard.connecting')}</p>
      </div>
    );
  }

  // Connected — the wide layout's idle pane is the new-session composer (Mac);
  // the narrow layout shows the session list instead.
  if (wide) {
    return (
      <StartSessionView
        firstTime={sessionCount === 0 && !sessionListLoading}
        onConnectPhone={desktop?.builtIn ? () => window.dispatchEvent(new Event('kraki:connect-phone')) : undefined}
      />
    );
  }
  return (
    <div className="flex flex-1 flex-col">
      <div className="hidden flex-1 items-center justify-center md:flex">
        <div className="text-center">
          <KrakiLogo className="mx-auto mb-4 h-40 w-40 object-contain animate-logo-reveal" />
          <p className="text-sm font-medium text-text-primary animate-fade-up">
            {t('dashboard.welcome')}
          </p>
          <p className="mt-1 text-xs text-text-muted animate-fade-up">
            {t('dashboard.selectSession')}
          </p>
        </div>
      </div>
    </div>
  );
}
