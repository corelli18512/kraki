/**
 * First-run setup in Kraki for Windows, with the Kraki built into the app —
 * the twin of Kraki for Mac's BuiltInSetupView (same steps and words):
 *
 *   intro       the logo entrance, once per PC
 *   chooseOwner a command-line Kraki already runs here: which one should?
 *   thisPC      Step 1 — which coding agents can run here. Skippable: this PC
 *               can be used only to control other computers.
 *   signIn      Step 2 — GitHub sign-in in a window of the app
 *               (`kraki setup --json --oauth`)
 *   background  run the built-in Kraki now and at every login
 *   done        connect with the built-in Kraki's sign-in; when the window
 *               cannot use it, say why (with Copy Diagnostics) instead of
 *               "Connecting…" forever. Connecting itself is the dashboard's
 *               (DesktopConnecting), which says why when it takes too long.
 *
 * Every step derives from live state (config, owner, daemon), so reopening
 * the app resumes at the right place.
 */
import { useTranslation } from 'react-i18next';
import { t as translate } from '../../i18n';
import { useCallback, useEffect, useRef, useState } from 'react';
import { KrakiLogo } from '../KrakiLogo';
import { desktop, desktopCredentials, isDesktopCredentialsRefused, isDesktopSignedOut, setDesktopCredentialsRefused, setDesktopSignedOut, type BuiltInBridge, type BuiltInState, type DesktopCredentials, type SetupEvent } from '../../lib/desktop';
import { wsClient } from '../../lib/ws-client';
import { copyText } from '../../lib/clipboard';
import { getStore } from '../../lib/store-adapter';
import { AgentsPanel, useAgentsCheck } from './AgentsPanel';
import { AccountDeletedNotice } from '../layout/DeleteAccount';
import './desktop-setup.css';

const ROLE_KEY = 'kraki-desktop.role';
export const OWNER_KEY = 'kraki-desktop.owner';
const MOVED_KEY = 'kraki-desktop.movedFromCLI';
const INTRO_KEY = 'kraki-desktop.introShown';

type Role = 'undecided' | 'runsAgents' | 'remoteOnly';
type Owner = 'undecided' | 'builtIn' | 'external';

export type SetupStep = 'detecting' | 'chooseOwner' | 'thisPC' | 'signIn' | 'background' | 'done';

/** Pure: which step the live state calls for. */
export function setupStep(s: BuiltInState | null, role: Role, owner: Owner, movedFromCLI: boolean, signInAgain: boolean): SetupStep {
  if (!s) return 'detecting';
  if (s.configured && !s.owned && owner === 'undecided' && (s.cliDaemon || s.cliLogin)) return 'chooseOwner';
  if (owner === 'external' && s.configured && !signInAgain) return 'done';
  if (role === 'undecided' && (!s.configured || movedFromCLI)) return 'thisPC';
  if (!s.configured || signInAgain) return 'signIn';
  if (role === 'remoteOnly' || owner === 'external') return 'done';
  // Offline because the user said so: never brought back online from here
  // (it came back 1–15 s after "Take This PC Offline", QA 2026-12 p2 F3).
  if (s.owned && s.offlineByUser) return 'done';
  if (!(s.owned && s.running)) return 'background';
  return 'done';
}

function useStored<T extends string>(key: string, fallback: T): [T, (v: T) => void] {
  const [value, setValue] = useState<T>(() => (localStorage.getItem(key) as T | null) ?? fallback);
  const set = useCallback((v: T) => { localStorage.setItem(key, v); setValue(v); }, [key]);
  return [value, set];
}

/** Set once the app tried the built-in Kraki's sign-in; a later sign-out means it was refused. */
let triedCredentials = false;

export function DesktopSetup({ builtIn }: { builtIn: BuiltInBridge }) {
  const { t } = useTranslation('desktop');
  const [state, setState] = useState<BuiltInState | null>(null);
  const [role, setRole] = useStored<Role>(ROLE_KEY, 'undecided');
  const [owner, setOwner] = useStored<Owner>(OWNER_KEY, 'undecided');
  const [moved, setMoved] = useStored<'0' | '1'>(MOVED_KEY, '0');
  const [introDone, setIntroDone] = useState(() => localStorage.getItem(INTRO_KEY) === '1'
    || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
  // Signed out of the app, or the relay refused the built-in Kraki's sign-in.
  const [again, setAgain] = useState<'expired' | 'signedOut' | null>(
    () => (isDesktopSignedOut() ? 'signedOut' : triedCredentials || isDesktopCredentialsRefused() ? 'expired' : null));
  const signInAgain = again !== null;

  // Keep the same object while nothing changed: the poll must not re-render
  // (and restart timers in) the page every few seconds.
  const refresh = useCallback(async () => {
    const next = await builtIn.state();
    setState((prev) => (prev && JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
  }, [builtIn]);
  // The next check 3 s after the last one answered, never on top of it: on a
  // busy PC a check takes longer than that (QA 2026-12 p2 F1).
  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      try { await refresh(); } catch { /* next round */ }
      if (live) timer = setTimeout(() => { void poll(); }, 3000);
    };
    void poll();
    return () => { live = false; clearTimeout(timer); };
  }, [refresh]);

  const step = setupStep(state, role, owner, moved === '1', signInAgain);

  // The built-in Kraki is set up, but its sign-in is none the window can
  // use (QA f1 #2: none saved where the app reads it). Rechecked on every
  // state change, so a sign-in made in a terminal connects by itself.
  const [noAppSignIn, setNoAppSignIn] = useState(false);
  // A sign-in is running here: the poll may already see its new sign-in, but
  // connecting now would close this page and cancel that sign-in before it
  // is done (and before the built-in Kraki restarts with it).
  const [signingIn, setSigningIn] = useState(false);
  // Kraki from the command line runs here and must be restarted by the user
  // to use the new sign-in: say so before this page goes away.
  const [cliRestart, setCliRestart] = useState(false);
  const connected = useRef(false);
  useEffect(() => {
    if (step !== 'done' || connected.current || signingIn || cliRestart) return;
    if (!wsClient.connectWithDesktopCredentials()) { setNoAppSignIn(true); return; }
    connected.current = true;
    triedCredentials = true;
    setNoAppSignIn(false);
  }, [step, state, signingIn, cliRestart]);
  // Connects (above) once the sign-in is no longer running.
  const finishSignIn = useCallback(async (before: DesktopCredentials | null) => {
    if (await restartAfterSignIn(builtIn, before) === 'cliRestart') setCliRestart(true);
    triedCredentials = false;
    connected.current = false;
    setDesktopCredentialsRefused(null);
    setDesktopSignedOut(false);
    setAgain(null);
    await refresh().catch(() => {});
  }, [builtIn, refresh]);

  if (!introDone) {
    return <Intro onFinished={() => { localStorage.setItem(INTRO_KEY, '1'); setIntroDone(true); }} />;
  }

  if (step === 'detecting') return (
    <div className="ds-page ds-launch" data-testid="desktop-launch" role="status" aria-label={t('setup.opening')}>
      <KrakiLogo className="ds-launch-logo" />
      <div className="ds-launch-activity" />
    </div>
  );

  return (
    <div className="ds-page" data-testid="desktop-setup">
      <Backdrop />
      <div className="ds-scroll">
        <AccountDeletedNotice />
        <div className="ds-card">
          {cliRestart && <RestartCliStep onContinue={() => setCliRestart(false)} />}
          {!cliRestart && step === 'chooseOwner' && (
            <ChooseOwner
              builtIn={builtIn}
              version={state?.version ?? null}
              onChosen={(o) => { if (o === 'builtIn') setMoved('1'); setOwner(o); void refresh(); }}
            />
          )}
          {!cliRestart && step === 'thisPC' && (
            <ThisPCStep
              builtIn={builtIn}
              stepLabel={moved === '1' ? null : t('setup.stepOne')}
              onContinue={() => { setRole('runsAgents'); setMoved('0'); }}
              onSkip={() => {
                setMoved('0');
                setRole('remoteOnly');
                if (state?.owned) void builtIn.disable().then(refresh);
              }}
            />
          )}
          {!cliRestart && step === 'signIn' && (
            <SignInStep builtIn={builtIn} again={again} onBusy={setSigningIn} onDone={finishSignIn} />
          )}
          {!cliRestart && step === 'background' && <BackgroundStep builtIn={builtIn} onStarted={refresh} />}
          {!cliRestart && step === 'done' && (noAppSignIn
            ? <SignInStep builtIn={builtIn} again="unusable" state={state} onBusy={setSigningIn} onDone={finishSignIn} />
            // Only until the window is connecting: the dashboard's
            // DesktopConnecting takes over then.
            : <Progress label={t('setup.connecting')} />)}
        </div>
      </div>
    </div>
  );
}

function Backdrop() {
  return (
    <div className="ds-backdrop" aria-hidden="true">
      <div className="ds-glow ds-glow-a" />
      <div className="ds-glow ds-glow-b" />
    </div>
  );
}

/** Kraki for Mac's MacSetupIntro: circle-clip logo reveal, wordmark, tagline. */
function Intro({ onFinished }: { onFinished: () => void }) {
  const { t } = useTranslation('desktop');
  const [leaving, setLeaving] = useState(false);
  const done = useRef(onFinished);
  done.current = onFinished;
  const leftRef = useRef(false);
  const finish = useCallback(() => {
    if (leftRef.current) return;
    leftRef.current = true;
    setLeaving(true);
    setTimeout(() => done.current(), 450);
  }, []);
  // Runs once: a re-render of the page must not restart the intro.
  useEffect(() => {
    const t = setTimeout(finish, 3200);
    return () => clearTimeout(t);
  }, [finish]);
  return (
    <div className="ds-page" onClick={finish} data-testid="desktop-intro">
      <Backdrop />
      <div className={leaving ? 'ds-intro ds-intro-leaving' : 'ds-intro'}>
        <KrakiLogo className="ds-intro-logo animate-logo-reveal" />
        <div className="ds-wordmark animate-fade-up">KRAKI</div>
        <div className="ds-tagline animate-fade-up-d2">{t('setup.tagline')}</div>
      </div>
    </div>
  );
}

function StepCard({ step, title, detail, children }: { step?: string | null; title: string; detail: string; children?: React.ReactNode }) {
  return (
    <div className="ds-step">
      <div className="ds-step-head">
        {step && <div className="ds-step-label">{step}</div>}
        <div className="ds-step-title">{title}</div>
        <div className="ds-step-detail">{detail}</div>
      </div>
      {children}
    </div>
  );
}

function Progress({ label }: { label: string }) {
  return <div className="ds-progress"><span className="ds-spinner" />{label}</div>;
}

/** How long "Connecting…" may show before the window says it is stuck. */
export const CONNECT_TIMEOUT_MS = 20_000;

/**
 * After a sign-in from this window: the background Kraki keeps the sign-in
 * it started with until it restarts, so the PC and this window could be on
 * different sign-ins. Restarts the one this app runs. Kraki run from the
 * command line is the user's to restart: 'cliRestart' says to tell them.
 */
async function restartAfterSignIn(builtIn: BuiltInBridge, before: DesktopCredentials | null): Promise<'cliRestart' | null> {
  if (JSON.stringify(before) === JSON.stringify(builtIn.credentials())) return null;
  const s = await builtIn.state().catch(() => null);
  if (s?.owned && s.running) {
    await builtIn.restart().catch(() => null);
    return null;
  }
  return s?.cliDaemon ? 'cliRestart' : null;
}

function RestartCliStep({ onContinue }: { onContinue: () => void }) {
  const { t } = useTranslation('desktop');
  return (
    <StepCard title={t('setup.restartCliTitle')} detail={t('setup.restartCliDetail')}>
      <div className="ds-actions" data-testid="desktop-restart-cli">
        <button type="button" className="ds-button ds-button-primary ds-button-wide" onClick={onContinue}>{t('setup.continue')}</button>
      </div>
    </StepCard>
  );
}

/** What the window is waiting for, for Copy Diagnostics (English, no
 *  secrets: never the token, only which sign-in exists). */
export function setupDiagnostics(state: BuiltInState | null, waitingFor: 'appSignIn' | 'connection'): string {
  const creds = desktopCredentials();
  const store = getStore();
  const host = (url: string | null | undefined) => {
    try { return url ? new URL(url).host : '—'; } catch { return '—'; }
  };
  const yes = (v: boolean | undefined) => (v ? 'yes' : 'no');
  return [
    `Kraki Windows: ${desktop?.version || '—'}`,
    `Background service: ${state?.version ?? '—'}`,
    `Waiting for: ${waitingFor === 'appSignIn' ? 'a sign-in this window can use' : 'the relay connection'}`,
    `Built-in Kraki: configured ${yes(state?.configured)}, owned ${yes(state?.owned)}, running ${yes(state?.running)}, relay ${state?.relayState ?? '—'}`,
    `Built-in Kraki sign-in: ${state?.authMethod ?? 'unknown'}${state?.signedIn ? ' (GitHub token saved)' : ''}`,
    `Window sign-in: ${creds ? creds.method ?? 'github_token' : 'none'}`,
    `Relay: ${host(state?.relay)}`,
    `Connection: ${store.status}${store.lastError ? ` (${store.lastError})` : ''}`,
    `Device ID: ${state?.deviceId ?? '—'}`,
  ].join('\n');
}

function CopyDiagnostics({ state, waitingFor }: { state: BuiltInState | null; waitingFor: 'appSignIn' | 'connection' }) {
  const { t } = useTranslation('desktop');
  const [result, setResult] = useState<'copied' | 'failed' | null>(null);
  return (
    <>
      <button
        type="button"
        className="ds-link"
        data-testid="desktop-copy-diagnostics"
        onClick={() => { void copyText(setupDiagnostics(state, waitingFor)).then(() => setResult('copied'), () => setResult('failed')); }}
      >
        {result === 'copied' ? t('setup.diagnosticsCopied') : t('setup.copyDiagnostics')}
      </button>
      {result === 'failed' && <div className="ds-warning">{t('setup.copyDiagnosticsFailed')}</div>}
    </>
  );
}

/**
 * Kraki for Windows' "Connecting…" once the window has a sign-in (the
 * dashboard shows it: setup is gone by then), and after CONNECT_TIMEOUT_MS
 * why it may be stuck, with Try Again, Show Logs and Copy Diagnostics
 * (QA f1 #2: "Connecting…" for 40 minutes).
 */
export function DesktopConnecting({ builtIn }: { builtIn: BuiltInBridge }) {
  const { t } = useTranslation('desktop');
  const [attempt, setAttempt] = useState(0);
  const [timedOut, setTimedOut] = useState(false);
  const [state, setState] = useState<BuiltInState | null>(null);
  useEffect(() => {
    setTimedOut(false);
    const timer = setTimeout(() => {
      setTimedOut(true);
      void builtIn.state().then(setState, () => {});
    }, CONNECT_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [builtIn, attempt]);
  const retry = () => {
    wsClient.connectWithDesktopCredentials();
    setAttempt((n) => n + 1);
  };
  return (
    <div className="ds-page" data-testid="desktop-connecting">
      <div className="ds-scroll">
        {!timedOut ? <Progress label={t('setup.connecting')} /> : (
          <div className="ds-card">
            <StepCard title={t('setup.stillConnecting')} detail={t('setup.stillConnectingDetail')}>
              <div className="ds-actions" data-testid="desktop-connect-timeout">
                <div className="ds-row">
                  <button type="button" className="ds-button ds-button-primary" onClick={retry}>{t('setup.tryAgain')}</button>
                  <button type="button" className="ds-button" onClick={() => builtIn.openLogs()}>{t('setup.showLogs')}</button>
                </div>
                <CopyDiagnostics state={state} waitingFor="connection" />
              </div>
            </StepCard>
          </div>
        )}
      </div>
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="ds-section">
      <div className="ds-section-title">{title}</div>
      <div className="ds-section-body">{children}</div>
    </div>
  );
}

function ThisPCStep({ builtIn, stepLabel, onContinue, onSkip }: {
  builtIn: BuiltInBridge; stepLabel: string | null; onContinue: () => void; onSkip: () => void;
}) {
  const { t } = useTranslation('desktop');
  const check = useAgentsCheck(builtIn);
  const blocking = check.readyCount === 0
    ? (check.running ? t('setup.checkingAgents') : t('setup.needAgent'))
    : null;
  return (
    <StepCard
      step={stepLabel}
      title={t('setup.thisPC')}
      detail={t('setup.thisPCDetail')}
    >
      <div className="ds-stack">
        <Section title={t('setup.agents')}><AgentsPanel check={check} /></Section>
        <div className="ds-actions">
          <button type="button" className="ds-button ds-button-primary ds-button-wide" disabled={!!blocking} onClick={onContinue} data-testid="desktop-setup-continue">
            {t('setup.continue')}
          </button>
          {blocking && <div className="ds-muted">{blocking}</div>}
          <button type="button" className="ds-link" onClick={onSkip} data-testid="desktop-setup-skip">
            {t('setup.skip')}
          </button>
        </div>
      </div>
    </StepCard>
  );
}

type SignInPhase =
  | { kind: 'idle' }
  | { kind: 'starting' }
  | { kind: 'waiting' }
  | { kind: 'code'; code: string; uri: string }
  | { kind: 'configuring'; username: string }
  | { kind: 'failed'; code?: string };

/** The CLI's setup error codes (tentacle setup-json.ts) → GUI copy; its
 *  English messages are for the terminal, so they are never shown here. */
const SIGN_IN_ERRORS: Record<string, 'setup.networkFailed' | 'setup.signInExpired' | 'setup.signInCancelled' | 'setup.signInUnverified' | 'setup.signInUnavailable'> = {
  network: 'setup.networkFailed',
  relay_unreachable: 'setup.networkFailed',
  client_id_unavailable: 'setup.networkFailed',
  expired: 'setup.signInExpired',
  denied: 'setup.signInCancelled',
  cancelled: 'setup.signInCancelled',
  bad_callback: 'setup.signInUnverified',
  token_invalid: 'setup.signInUnverified',
  oauth_unavailable: 'setup.signInUnavailable',
};
export function signInErrorText(code: string | undefined): string {
  return translate((code && SIGN_IN_ERRORS[code]) || 'setup.signInFailed', { ns: 'desktop' });
}

/** `again`: signing in again after an expired / signed-out sign-in, or
 *  'unusable' — the built-in Kraki is signed in, but not in a way this
 *  window can use (`state` says how, for the text and diagnostics).
 *  `onBusy`: a sign-in runs; `onDone` gets the sign-in from before it. */
function SignInStep({ builtIn, again, state, onBusy, onDone }: {
  builtIn: BuiltInBridge; again: 'expired' | 'signedOut' | 'unusable' | null; state?: BuiltInState | null;
  onBusy: (busy: boolean) => void; onDone: (before: DesktopCredentials | null) => Promise<void>;
}) {
  const { t } = useTranslation('desktop');
  const forceLogin = again !== null;
  const [phase, setPhase] = useState<SignInPhase>({ kind: 'idle' });
  useEffect(() => () => { builtIn.cancelSetup(); onBusy(false); }, [builtIn, onBusy]);

  const attempt = useRef(0);
  const [copied, setCopied] = useState(false);
  const cancel = () => { attempt.current++; builtIn.cancelSetup(); setPhase({ kind: 'idle' }); onBusy(false); };
  const start = useCallback((useCode = false) => {
    const current = ++attempt.current;
    const before = builtIn.credentials();
    setCopied(false);
    setPhase({ kind: 'starting' });
    onBusy(true);
    void builtIn.setup({ forceLogin, useCode }, (e: SetupEvent) => {
      if (current !== attempt.current) return;
      if (e.event === 'oauth_url') setPhase({ kind: 'waiting' });
      else if (e.event === 'device_code') setPhase({ kind: 'code', code: e.userCode, uri: e.verificationUri });
      else if (e.event === 'authenticated') setPhase({ kind: 'configuring', username: e.username });
      else if (e.event === 'error') setPhase({ kind: 'failed', code: e.code });
    }).then((result) => {
      if (current !== attempt.current) return;
      if (result.ok) { void onDone(before).catch(() => {}).then(() => onBusy(false)); return; }
      setPhase((p) => (p.kind === 'failed' ? p : { kind: 'failed' }));
      onBusy(false);
    });
  }, [builtIn, forceLogin, onBusy, onDone]);

  const code = phase.kind === 'code' ? phase.code : null;
  const uri = phase.kind === 'code' ? phase.uri : null;
  useEffect(() => {
    if (!code || !uri) return;
    let live = true;
    void navigator.clipboard.writeText(code).then(() => { if (live) setCopied(true); }).catch(() => {});
    window.open(uri, '_blank');
    return () => { live = false; };
  }, [code, uri]);

  if (phase.kind === 'starting') return <Progress label={t('setup.contacting')} />;
  if (phase.kind === 'configuring') {
    return <Progress label={phase.username ? t('setup.signedInAs', { username: phase.username }) : t('setup.configuring')} />;
  }
  if (phase.kind === 'waiting') {
    return (
      <StepCard step={t('setup.stepTwo')} title={t('setup.signInWindow')} detail={t('setup.approveDetail')}>
        <div className="ds-actions">
          <div className="ds-progress ds-muted"><span className="ds-spinner ds-spinner-mini" />{t('setup.waitingGitHub')}</div>
          <div className="ds-row">
            <button type="button" className="ds-button" onClick={() => builtIn.showSignInWindow?.()}>{t('setup.showSignIn')}</button>
            <button type="button" className="ds-button" onClick={cancel}>{t('setup.cancel')}</button>
          </div>
          <button type="button" className="ds-link" onClick={() => start(true)}>{t('setup.useCode')}</button>
        </div>
      </StepCard>
    );
  }
  if (phase.kind === 'code') {
    return (
      <StepCard step={t('setup.stepTwo')} title={t('setup.enterCode')} detail={copied ? t('setup.codeCopied') : t('setup.codeDetail')}>
        <div className="ds-actions">
          <div className="ds-device-code" data-testid="desktop-device-code">{phase.code}</div>
          <div className="ds-row">
            <button type="button" className="ds-button" onClick={() => { void navigator.clipboard.writeText(phase.code).then(() => setCopied(true)).catch(() => {}); window.open(phase.uri, '_blank'); }}>{t('setup.copyCode')}</button>
            <button type="button" className="ds-button" onClick={cancel}>{t('setup.cancel')}</button>
          </div>
          <div className="ds-progress ds-muted"><span className="ds-spinner ds-spinner-mini" />{t('setup.waitingApproval')}</div>
        </div>
      </StepCard>
    );
  }
  const unusableDetail = state?.authMethod === 'apikey'
    ? t('setup.appSignInKeyMissing')
    : state?.authMethod === 'github_token' || !state?.authMethod ? t('setup.appSignInMissing') : t('setup.appSignInUnusable');
  return (
    <StepCard
      step={again ? null : t('setup.stepTwo')}
      title={again === 'expired' ? t('setup.signInAgain') : again === 'unusable' ? t('setup.appSignInTitle') : t('setup.signIn')}
      detail={again === 'expired'
        ? t('setup.expired')
        : again === 'unusable' ? unusableDetail : t('setup.signInDetail')}
    >
      <div className="ds-actions">
        <button type="button" className="ds-github" onClick={() => start()} data-testid="desktop-setup-signin">
          <svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8z" /></svg>
          {t('setup.github')}
        </button>
        {phase.kind === 'failed' && <div className="ds-warning">{signInErrorText(phase.code)}</div>}
        {/* From the start, not only after a failed attempt (QA f1 #3): for
            when the sign-in window cannot be used on this PC. */}
        <button type="button" className="ds-link" onClick={() => start(true)} data-testid="desktop-setup-use-code">{t('setup.useCode')}</button>
        {again === 'unusable' && <CopyDiagnostics state={state ?? null} waitingFor="appSignIn" />}
      </div>
    </StepCard>
  );
}

function BackgroundStep({ builtIn, onStarted }: { builtIn: BuiltInBridge; onStarted: () => Promise<void> }) {
  const { t } = useTranslation('desktop');
  const [error, setError] = useState<{ message?: string } | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    setError(null);
    void builtIn.enable().then(async (r) => {
      if (!live) return;
      if (r.ok) await onStarted();
      else setError({ message: r.error });
    });
    return () => { live = false; };
  }, [builtIn, onStarted, attempt]);
  if (!error) return <Progress label={t('setup.bringingOnline')} />;
  return (
    <StepCard title={t('setup.couldNotStart')} detail={error.message ?? t('setup.startFailed')}>
      <div className="ds-row">
        <button type="button" className="ds-button ds-button-primary" onClick={() => setAttempt((n) => n + 1)}>{t('setup.tryAgain')}</button>
        <button type="button" className="ds-button" onClick={() => builtIn.openLogs()}>{t('setup.showLogs')}</button>
      </div>
    </StepCard>
  );
}

export function ChooseOwner({ builtIn, version, onChosen }: { builtIn: BuiltInBridge; version: string | null; onChosen: (o: Owner) => void }) {
  const { t } = useTranslation('desktop');
  const [switching, setSwitching] = useState<Owner | null>(null);
  const [error, setError] = useState<{ message?: string } | null>(null);
  const choose = async (o: Owner) => {
    if (switching) return;
    setSwitching(o);
    setError(null);
    if (o === 'builtIn') {
      const r = await builtIn.enable();
      if (!r.ok) { setError({ message: r.error }); setSwitching(null); return; }
    }
    setSwitching(null);
    onChosen(o);
  };
  const option = (o: Owner, title: string, badge: string | null, detail: string) => (
    <button type="button" className={o === 'builtIn' ? 'ds-option ds-option-primary' : 'ds-option'} disabled={!!switching} onClick={() => { void choose(o); }} data-testid={`desktop-owner-${o}`}>
      <div className="ds-option-text">
        <div><span className="ds-option-title">{title}</span>{badge && <span className="ds-badge">{badge}</span>}</div>
        <div className="ds-option-detail">{detail}</div>
      </div>
      {switching === o ? <span className="ds-spinner" /> : <span className="ds-chevron" aria-hidden="true">›</span>}
    </button>
  );
  return (
    <div className="ds-step">
      <div className="ds-step-head">
        <div className="ds-step-title">{t('setup.alreadySetUp')}</div>
        <div className="ds-step-detail">{t('setup.existingCLI', { version: version ? ` (${version})` : '' })}</div>
      </div>
      <div className="ds-stack">
        {option('builtIn', t('setup.useWindows'), t('setup.recommended'), t('setup.windowsDetail'))}
        {option('external', t('setup.keepCLI'), null, t('setup.cliDetail'))}
      </div>
      {error && <div className="ds-warning">{error.message ?? t('setup.switchFailed')}</div>}
      <div className="ds-muted">{t('setup.changeLater')}</div>
    </div>
  );
}
