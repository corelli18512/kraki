/**
 * Desktop shell bridge (packages/desktop, Electron). The preload script
 * exposes `window.krakiDesktop`; in a normal browser it is undefined and every
 * helper here is a no-op, so the Web app runs unchanged in both.
 */
export interface BuiltInState {
  available: boolean;
  version: string | null;
  configured: boolean;
  signedIn: boolean;
  deviceName: string;
  /** This PC's id as a Kraki computer (its tentacle device id). */
  deviceId: string | null;
  relay: string | null;
  owned: boolean;
  running: boolean;
  relayState: string | null;
  cliDaemon: boolean;
  cliLogin: boolean;
  /** How the built-in Kraki signs in (config.json `authMethod`). Absent in
   *  older shells. */
  authMethod?: string | null;
  /** The shell is bringing the service online / taking it offline (tray
   *  "going online…"). Absent in older shells. */
  transition?: 'starting' | 'stopping' | null;
  /** The user took this PC offline (tray or Settings): it stays offline
   *  until they bring it online. Absent in older shells. */
  offlineByUser?: boolean;
}

export type AgentCheckEvent =
  | { event: 'checking'; id: string; name: string }
  | { event: 'agent'; id: string; name: string; status: 'ready' | 'needs_login' | 'not_installed' | 'error'; version?: string; models: number; sampleModels: string[]; hint?: string; installUrl: string; minVersion?: string }
  | { event: 'done'; ready: string[] };

export type SetupEvent =
  | { event: 'start'; version: string }
  | { event: 'oauth_url'; url: string }
  | { event: 'device_code'; userCode: string; verificationUri: string }
  | { event: 'authenticated'; username: string }
  | { event: 'relay'; relay: string }
  | { event: 'done'; username: string; deviceName: string; relay: string }
  | { event: 'error'; code: string; message: string };

/** The built-in Kraki's sign-in. `method` (absent in older shells: GitHub)
 *  says how `token` is sent: a GitHub token, or a relay's API key. */
export interface DesktopCredentials {
  relay: string;
  token: string | null;
  method?: 'github_token' | 'apikey' | 'open';
}

/** The Kraki built into the desktop app (Windows), like Kraki for Mac's. */
export interface BuiltInBridge {
  state: () => Promise<BuiltInState>;
  checkAgents: (onEvent: (e: AgentCheckEvent) => void) => Promise<{ ok: boolean }>;
  setup: (opts: { deviceName?: string; forceLogin?: boolean; useCode?: boolean }, onEvent: (e: SetupEvent) => void) => Promise<{ ok: boolean; username?: string; code?: string }>;
  cancelSetup: () => void;
  showSignInWindow?: () => void;
  /** `kraki connect --json`: a pairing link for a phone (needs the daemon). */
  connectPhone: () => Promise<{ ok: boolean; url?: string; token?: string; expiresAt?: string; error?: string }>;
  enable: () => Promise<{ ok: boolean; error?: string }>;
  disable: (opts?: { keepOwnership?: boolean }) => Promise<{ ok: boolean; error?: string }>;
  externalPresence?: (action: 'start' | 'stop' | 'restart') => Promise<{ ok: boolean; error?: string }>;
  restart: () => Promise<{ ok: boolean; error?: string }>;
  /** The relay + token the app signs in with (the built-in Kraki's own, so
   *  the same account). */
  credentials: () => DesktopCredentials | null;
  openLogs: () => void;
  logsPath?: () => Promise<string>;
  showLogsInExplorer?: () => void;
}

export interface DesktopSettingsState {
  usageShortcut: string;
  usageShortcutEnabled: boolean;
  launchAtLogin: boolean;
  keepRunningInTray: boolean;
  notificationPermission: 'granted' | 'denied' | 'default';
  logsPath: string | null;
  allowRemoteUpdates: boolean;
  externalCliPath?: string | null;
  externalCliVersion?: string | null;
}

/** Optional OS preferences; absent in browsers and older desktop shells. */
export interface DesktopSettingsBridge {
  /** Read the current device's OS preferences and permission. */
  state: () => Promise<DesktopSettingsState>;
  /** Register an Electron accelerator globally; return errors rather than claiming success. */
  setUsageShortcut?: (shortcut: string, enabled: boolean) => Promise<{ ok: boolean; error?: string }>;
  /** Add/remove the app's Windows login item. */
  setLaunchAtLogin?: (enabled: boolean) => Promise<{ ok: boolean; error?: string }>;
  /** Keep the shell in the tray when its last window closes. */
  setKeepRunningInTray?: (enabled: boolean) => Promise<{ ok: boolean; error?: string }>;
  /** Open Windows notification settings. */
  openNotificationSettings?: () => void;
  /** Reveal the service log directory in Explorer. */
  showLogsInExplorer?: () => void;
  /** Select an external Kraki CLI executable, without installing one. */
  locateCli?: () => Promise<{ ok: boolean; error?: string }>;
  /** Re-probe an external CLI installation. */
  recheckCli?: () => Promise<{ ok: boolean; error?: string }>;
  /** Bring the background service online without changing the chosen agent role. */
  goOnline?: () => Promise<{ ok: boolean; error?: string }>;
  /** Stop online presence without relinquishing built-in ownership. */
  goOffline?: () => Promise<{ ok: boolean; error?: string }>;
  /** Persist the daemon's supported remote-update policy. */
  setAllowRemoteUpdates?: (enabled: boolean) => Promise<{ ok: boolean; error?: string }>;
}

export interface DesktopBuildInfo {
  schemaVersion: number;
  channel: string;
  repository?: string;
  commit?: string;
  workflow?: string;
  runId?: string;
  runAttempt?: string;
}

/** Kraki for Windows: "Lower Other Sounds While Recording" (Kraki for Mac's
 *  MacOutputVolumeDucker). The shell lowers this PC's output volume while the
 *  microphone records, after the start cue, and restores it when capture stops. */
export interface DesktopVoiceVolumeBridge {
  cueStarted: () => void;
  cueFinished: () => void;
  captureStarted: () => void;
  captureStopped: () => void;
  state: () => Promise<{ enabled: boolean }>;
  setEnabled: (enabled: boolean) => Promise<{ ok: boolean; error?: string }>;
}

export interface KrakiDesktopBridge {
  buildInfo?: DesktopBuildInfo;
  settings?: DesktopSettingsBridge;
  /** Export a self-contained report to the system browser; never accepts a path. */
  exportHtmlReport?: (html: string, name: string) => Promise<{ ok: boolean; error?: string }>;
  platform: string;
  /** Windows native caption overlay; absent in browsers, Linux and older shells. */
  titleBarOverlay?: { setTheme: (theme: 'light' | 'dark') => void };
  /** Device name shown to other devices ("Kraki Windows"). */
  deviceName: string;
  builtIn?: BuiltInBridge;
  version: string;
  /** Origin GitHub redirects back to after OAuth (the shell intercepts it). */
  oauthRedirectOrigin: string;
  notify: (n: { title: string; body: string; sessionId?: string }) => void;
  /** Older shells lack it; they keep English tray/dialog text. */
  setLanguage?: (code: string) => void;
  setBadge: (count: number) => void;
  onOpenSession: (handler: (sessionId: string) => void) => () => void;
  /** Sessions waiting on you, for the tray menu (Kraki for Windows). */
  setNeedsYou?: (list: { id: string; title: string; reason: string }[]) => void;
  /** Tray › Account Usage / Settings… */
  onOpen?: (what: 'usage' | 'settings', handler: () => void) => () => void;
  /** Contents of `<KRAKI_HOME>/local-link.json` (the Tentacle on this
   *  machine), or null. Absent in shells without local-link support. */
  localLinkDiscovery?: () => Promise<string | null>;
  /** Performance data upload (Settings › Share Performance Data). The shell
   *  only sends to `<relay origin>/api/diag/v1/{config,batch}`, no redirects. */
  diag?: { request: (req: import('./diag/client').DiagHttpRequest) => Promise<{ status: number; body: string }> };
  /** System sleep/wake (Electron powerMonitor). Absent in older shells. */
  onPower?: (handler: (event: 'suspend' | 'resume') => void) => () => void;
  /** Windows only; absent in browsers, on Linux and in older shells. */
  voiceVolume?: DesktopVoiceVolumeBridge;
}

declare global {
  interface Window { krakiDesktop?: KrakiDesktopBridge }
}

export const desktop: KrakiDesktopBridge | undefined =
  typeof window !== 'undefined' ? window.krakiDesktop : undefined;

export const isDesktop = !!desktop;
export const hasWindowsTitleBar = desktop?.platform === 'win32' && !!desktop.titleBarOverlay;

const SIGNED_OUT_KEY = 'kraki-desktop.signedOut';

/** The built-in Kraki's token the relay refused (`auth_rejected`). Signing in
 *  with it again can only be refused again, so until the built-in Kraki has
 *  another token (or the user signs in again) the app has no credentials and
 *  stays on "Sign in again". */
let refusedDesktopToken: string | null = null;

/**
 * The account of the Kraki built into the desktop app, unless the user signed
 * the app out or the relay refused its token (then setup asks to sign in
 * again, like Kraki for Mac).
 */
export function desktopCredentials(): DesktopCredentials | null {
  if (!desktop?.builtIn) return null;
  if (localStorage.getItem(SIGNED_OUT_KEY) === '1') return null;
  const creds = desktop.builtIn.credentials();
  if (creds?.token && creds.token === refusedDesktopToken) return null;
  return creds;
}

/** The auth payload for the built-in Kraki's `token`: an API key when that
 *  is how the built-in Kraki signs in, otherwise its GitHub token. */
export function desktopTokenAuth(token: string): { method: 'apikey'; key: string } | { method: 'github_token'; token: string } {
  const creds = desktop?.builtIn?.credentials();
  return creds?.method === 'apikey' && creds.token === token
    ? { method: 'apikey', key: token }
    : { method: 'github_token', token };
}

export function setDesktopCredentialsRefused(token: string | null): void {
  refusedDesktopToken = token;
}

/** The relay refused the token the built-in Kraki still has. */
export function isDesktopCredentialsRefused(): boolean {
  if (!desktop?.builtIn || refusedDesktopToken === null) return false;
  return desktop.builtIn.credentials()?.token === refusedDesktopToken;
}

export function setDesktopSignedOut(signedOut: boolean): void {
  if (signedOut) localStorage.setItem(SIGNED_OUT_KEY, '1');
  else localStorage.removeItem(SIGNED_OUT_KEY);
}

export function isDesktopSignedOut(): boolean {
  return localStorage.getItem(SIGNED_OUT_KEY) === '1';
}
