import { t } from '../i18n';
import { desktopCredentials } from './desktop';
import { diag } from './diag';
import type { Message } from '@kraki/protocol';
import { DEVICE_REPLACED_CLOSE_CODE } from '@kraki/protocol';
import { createLogger } from './logger';
import { getStore } from './store-adapter';
import { traceEvent } from './trace';

export type MessageHandler = (msg: Message) => void;

const logger = createLogger('transport');

const DEFAULT_RELAY = import.meta.env.VITE_WS_URL ?? 'wss://relay.kraki.chat';
/** Reconnect schedule (same as the native apps): quick while an outage is
 *  young, then back off. Never gives up — a network outage can last long and
 *  the user should not have to click anything once it is back. */
const RECONNECT_BASE = 500;
const RECONNECT_FAST_CAP = 4_000;
const RECONNECT_FAST_WINDOW = 120_000;
const RECONNECT_SLOW = 15_000;
const RECONNECT_SLOW_WINDOW = 300_000;
const RECONNECT_MAX = 30_000;
/** A ping that has gone this long with no frame at all arriving after it →
 *  dead link (half-open). Counted from the ping, not from the last frame, so
 *  a latency spike of up to ~20 s (mobile handover, bufferbloat) does not drop
 *  a live link (K-311), like the native apps' liveness ping timeout. */
const LIVENESS_TIMEOUT = 22_000;
const LIVENESS_CHECK = 2_000;
/** A WebSocket handshake that has not opened by now is abandoned. */
const CONNECT_TIMEOUT = 10_000;
/** Shown while another tab/window with the same stored identity holds the
 *  relay connection. Coming back to this tab takes the connection over. */
export function replacedElsewhereMessage(): string {
  return t('app:errors.replacedElsewhere');
}
/** Application-level ping interval. 10s keeps the connection warm through
 *  proxies and bounds liveness-detection latency during read-only viewing. */
const PING_INTERVAL = 10_000;
export const STORAGE_KEY = 'kraki_device';

export interface StoredDevice {
  relay: string;
  deviceId: string;
  /** Kraki for Windows: SHA-256 (hex) of the built-in Kraki's GitHub token
   *  whose sign-in on `relay` last registered this device (never the token).
   *  While the built-in Kraki still has that token, the app signs in with
   *  this device's challenge, which an edge Head verifies itself. */
  desktopTokenFingerprint?: string;
}

/** Log line fields: the token fingerprint stays out of the logs. */
function loggable(device: StoredDevice | null): { relay: string; deviceId: string; desktopToken?: true } | null {
  if (!device) return null;
  return { relay: device.relay, deviceId: device.deviceId, ...(device.desktopTokenFingerprint ? { desktopToken: true as const } : {}) };
}

export function getUrlParams(): { relay?: string; token?: string; key?: string; githubCode?: string; oauthState?: string } {
  const params = new URLSearchParams(window.location.search);
  return {
    relay: params.get('relay') ?? undefined,
    token: params.get('token') ?? undefined,
    key: params.get('key') ?? undefined,
    githubCode: params.get('code') ?? undefined,
    oauthState: params.get('state') ?? undefined,
  };
}

export function loadStoredDevice(): StoredDevice | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const result = raw ? JSON.parse(raw) : null;
    logger.info('loadStoredDevice:', loggable(result));
    return result;
  } catch { return null; }
}

/** loadStoredDevice without the log line, for the check on every connect. */
function readStoredDevice(): StoredDevice | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
}

/** A device identity is stored (signed in before), without the log line. */
export function hasStoredDevice(): boolean {
  return !!readStoredDevice()?.deviceId;
}

export function saveStoredDevice(device: StoredDevice): void {
  logger.info('saveStoredDevice:', loggable(device));
  localStorage.setItem(STORAGE_KEY, JSON.stringify(device));
}

/** The built-in Kraki's token fingerprint recorded for this device on this
 *  relay, or undefined when another device or relay is stored. */
export function storedDesktopTokenFingerprint(relay: string, deviceId: string): string | undefined {
  const stored = readStoredDevice();
  if (!stored || stored.relay !== relay || stored.deviceId !== deviceId) return undefined;
  return typeof stored.desktopTokenFingerprint === 'string' ? stored.desktopTokenFingerprint : undefined;
}

/** After `auth_ok` of a sign-in with the built-in Kraki's token (or the
 *  challenge that matched it): record the token's fingerprint with the
 *  device, unless another device or relay is stored by now. */
export function recordDesktopTokenFingerprint(relay: string, deviceId: string, fingerprint: string): void {
  const stored = readStoredDevice();
  if (!stored || stored.relay !== relay || stored.deviceId !== deviceId) return;
  if (stored.desktopTokenFingerprint === fingerprint) return;
  saveStoredDevice({ relay, deviceId, desktopTokenFingerprint: fingerprint });
}

/** The relay refused the built-in Kraki's token: the next launch signs in
 *  with the token again (and is refused, as before), never with the stored
 *  device's challenge. The device itself is kept. */
export function forgetDesktopTokenFingerprint(): void {
  const stored = readStoredDevice();
  if (!stored?.desktopTokenFingerprint) return;
  saveStoredDevice({ relay: stored.relay, deviceId: stored.deviceId });
}

export interface TransportCallbacks {
  onOpen: () => Promise<void>;
  onParsedMessage: (msg: Message) => void;
  onClose?: () => void;
  /** This tab was about to reconnect, but the stored device is gone or
   *  another one: this browser was signed out in another tab. */
  onSignedOutElsewhere?: () => void;
}

export const OAUTH_STATE_KEY = 'kraki_oauth_state';
export const OAUTH_VERIFIER_KEY = 'kraki_oauth_verifier';
export const OAUTH_REDIRECT_KEY = 'kraki_oauth_redirect';

/** Path the SPA uses as its GitHub OAuth redirect URI. */
export const OAUTH_CALLBACK_PATH = '/auth/callback';

function safeGetItem(storage: Storage | undefined, key: string): string | null {
  if (!storage) return null;
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

function safeSetItem(storage: Storage | undefined, key: string, value: string): void {
  if (!storage) return;
  try {
    storage.setItem(key, value);
  } catch {
    // Ignore storage failures and fall back to the remaining transport flow.
  }
}

function safeRemoveItem(storage: Storage | undefined, key: string): void {
  if (!storage) return;
  try {
    storage.removeItem(key);
  } catch {
    // Ignore storage failures and continue cleaning up other stores.
  }
}

function getSessionStorage(): Storage | undefined {
  return typeof sessionStorage !== 'undefined' ? sessionStorage : undefined;
}

function getLocalStorage(): Storage | undefined {
  return typeof localStorage !== 'undefined' ? localStorage : undefined;
}

export function storeOAuthState(state: string): void {
  safeSetItem(getSessionStorage(), OAUTH_STATE_KEY, state);
  safeSetItem(getLocalStorage(), OAUTH_STATE_KEY, state);
}

export function consumeOAuthState(returnedState: string | undefined): boolean {
  const sessionState = safeGetItem(getSessionStorage(), OAUTH_STATE_KEY);
  const localState = safeGetItem(getLocalStorage(), OAUTH_STATE_KEY);

  safeRemoveItem(getSessionStorage(), OAUTH_STATE_KEY);
  safeRemoveItem(getLocalStorage(), OAUTH_STATE_KEY);

  return !!returnedState && (returnedState === sessionState || returnedState === localState);
}

function storePkceMaterial(verifier: string, redirectUri: string): void {
  for (const storage of [getSessionStorage(), getLocalStorage()]) {
    safeSetItem(storage, OAUTH_VERIFIER_KEY, verifier);
    safeSetItem(storage, OAUTH_REDIRECT_KEY, redirectUri);
  }
}

/**
 * Pop the stored PKCE verifier + redirect URI used to start this
 * OAuth flow. Removes from both session and local storage so a stale
 * code can't be replayed against a freshly-generated verifier.
 */
export function consumePkceMaterial(): { codeVerifier?: string; redirectUri?: string } {
  const verifier = safeGetItem(getSessionStorage(), OAUTH_VERIFIER_KEY)
    ?? safeGetItem(getLocalStorage(), OAUTH_VERIFIER_KEY) ?? undefined;
  const redirectUri = safeGetItem(getSessionStorage(), OAUTH_REDIRECT_KEY)
    ?? safeGetItem(getLocalStorage(), OAUTH_REDIRECT_KEY) ?? undefined;
  for (const storage of [getSessionStorage(), getLocalStorage()]) {
    safeRemoveItem(storage, OAUTH_VERIFIER_KEY);
    safeRemoveItem(storage, OAUTH_REDIRECT_KEY);
  }
  return { codeVerifier: verifier ?? undefined, redirectUri: redirectUri ?? undefined };
}

/** Generate a high-entropy PKCE code verifier (RFC 7636 §4.1). 43–128 chars. */
function generateCodeVerifier(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

/** SHA-256 the verifier, base64url-encode the digest. PKCE S256 challenge. */
async function deriveCodeChallenge(verifier: string): Promise<string> {
  const buf = new TextEncoder().encode(verifier);
  const digest = await crypto.subtle.digest('SHA-256', buf);
  return base64UrlEncode(new Uint8Array(digest));
}

function base64UrlEncode(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Whether github.com answers at all. Where it is blocked (China), sending the
 * browser to GitHub's authorize page ended on a browser error page (K-324);
 * check first and say so on the sign-in page instead. An opaque no-cors
 * request: any answer means reachable.
 */
export async function canReachGitHub(fetcher: typeof fetch = fetch, timeoutMs = 5000): Promise<boolean> {
  // AbortController, not AbortSignal.timeout: Safari added that only in 16,
  // and a throw there would block sign-in on older Safari.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    await fetcher('https://github.com/favicon.ico', { mode: 'no-cors', cache: 'no-store', signal: controller.signal });
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Start the GitHub OAuth flow.
 *
 * Builds a CSRF state + PKCE verifier/challenge, persists both, and
 * navigates to GitHub's authorize endpoint with a fixed dedicated
 * callback path (`/auth/callback`). The same callback path is the
 * one that future Universal Links / App Links setups will claim, so
 * mobile clients can intercept the same URL without changing the
 * OAuth App config.
 */
export async function startOAuthFlow(clientId: string): Promise<void> {
  const state = crypto.randomUUID();
  storeOAuthState(state);

  const verifier = generateCodeVerifier();
  const challenge = await deriveCodeChallenge(verifier);

  // The desktop shell serves the app from its own origin, which GitHub does
  // not know; it uses the Web's registered origin and intercepts the redirect.
  const origin = window.krakiDesktop?.oauthRedirectOrigin ?? window.location.origin;
  const redirectUri = origin + OAUTH_CALLBACK_PATH;
  storePkceMaterial(verifier, redirectUri);

  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: 'read:user',
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  });
  window.location.href = `https://github.com/login/oauth/authorize?${params.toString()}`;
}

/** Host only: a relay URL may carry credentials in its path or query. */
function relayHost(url: string): string {
  try { return new URL(url).host; } catch { return 'invalid'; }
}

export class KrakiTransport {
  private ws: WebSocket | null = null;
  private _url: string;
  pairingToken?: string;
  githubCode?: string;
  /** PKCE verifier matching the challenge sent at authorize time. */
  codeVerifier?: string;
  /** The exact redirect_uri used at authorize time — required at exchange. */
  redirectUri?: string;
  storedDeviceId?: string;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectDelay = RECONNECT_BASE;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  intentionalClose = false;
  private replacedElsewhere = false;
  /** The banner text shown when replaced, in the language of that moment. */
  private replacedBanner: string | null = null;
  private reconnectAttempts = 0;
  private callbacks: TransportCallbacks;
  private authenticated = false;
  /** When the current outage began (first failed/closed attempt). */
  private outageStartedAt: number | null = null;
  private lastRxAt = 0;
  /** When the oldest ping with no frame received since was sent. */
  private unansweredPingAt: number | null = null;
  private livenessTimer: ReturnType<typeof setInterval> | null = null;
  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  private wakeListenersInstalled = false;
  /** Current attempt's start and socket-open times, for the reconnect log. */
  private attemptStartedAt = 0;
  private attemptOpenedAt = 0;

  /** Milliseconds since the last frame from the relay (Infinity if none). */
  msSinceLastRx(now = Date.now()): number {
    return this.lastRxAt ? now - this.lastRxAt : Number.POSITIVE_INFINITY;
  }

  get url(): string { return this._url; }

  isConnected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  constructor(callbacks: TransportCallbacks, url?: string) {
    const params = getUrlParams();
    const stored = loadStoredDevice();

    // The desktop app connects to the relay its built-in Kraki was set up with.
    const desktopRelay = typeof window !== 'undefined' ? desktopCredentials()?.relay : undefined;
    // A link's ?relay= is followed only together with a pairing token (that
    // pairing was confirmed by main.tsx), or before this browser is signed
    // in. Without that, a crafted link would move a signed-in browser to
    // another server, which gets its device id and challenge signatures.
    const linkRelay = params.relay && (params.token || !stored?.deviceId) ? params.relay : undefined;
    if (params.relay && !linkRelay) logger.warn('Ignoring ?relay= without a pairing token: this browser is signed in', { host: relayHost(params.relay) });
    this._url = url ?? linkRelay ?? desktopRelay ?? stored?.relay ?? import.meta.env.VITE_WS_URL ?? DEFAULT_RELAY;
    this.pairingToken = params.token;
    this.storedDeviceId = stored?.deviceId;
    this.callbacks = callbacks;

    // Validate and extract GitHub OAuth code from callback. The
    // callback may arrive on the dedicated `/auth/callback` path
    // (current builds) or on the homepage `/` (older builds that ran
    // before the path swap — we still accept the code there so
    // in-flight flows complete cleanly).
    //
    // PKCE material is popped unconditionally whenever we see a
    // `code` parameter — even on state-mismatch — so a stale verifier
    // can't sit in storage indefinitely if an attacker (or stale tab)
    // delivers a malformed callback. Treat the callback as the
    // single-use trigger that consumes the matching verifier.
    if (params.githubCode) {
      const pkce = consumePkceMaterial();
      if (consumeOAuthState(params.oauthState)) {
        this.githubCode = params.githubCode;
        this.codeVerifier = pkce.codeVerifier;
        this.redirectUri = pkce.redirectUri;
      } else {
        getStore().setLastError(t('app:errors.oauthUnverified'));
        logger.warn('OAuth state mismatch — ignoring code');
      }
    }

    // Clean URL params after reading (don't leak pairing token or
    // OAuth code in address bar). When we landed on the dedicated
    // OAuth callback path, also redirect back to root so a refresh
    // doesn't restart the OAuth attempt on a stale code.
    if (params.token || params.githubCode) {
      const cleanPath = window.location.pathname === OAUTH_CALLBACK_PATH
        ? '/'
        : window.location.pathname;
      window.history.replaceState({}, '', cleanPath);
    }
  }

  /** This tab still holds a device identity that is no longer the stored
   *  one: another tab signed out (or paired again) meanwhile, maybe while
   *  this tab missed the `storage` event (frozen, in bfcache). Connecting
   *  would sign the old identity in again and save it (K-318). */
  private identitySignedOutElsewhere(): boolean {
    if (!this.storedDeviceId || this.pairingToken || this.githubCode) return false;
    return readStoredDevice()?.deviceId !== this.storedDeviceId;
  }

  connect() {
    if (this.identitySignedOutElsewhere()) {
      logger.info('Not connecting: signed out in another tab');
      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }
      const lastError = getStore().lastError;
      if (lastError !== null && (lastError === this.replacedBanner || lastError === replacedElsewhereMessage())) getStore().setLastError(null);
      this.replacedBanner = null;
      this.callbacks.onSignedOutElsewhere?.();
      return;
    }
    if (this.storedDeviceId || this.pairingToken || this.githubCode) {
      getStore().setStatus('connecting');
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.reconnectAttempts > 0) {
      getStore().setReconnectState(this.reconnectAttempts, null);
    }
    this.intentionalClose = false;
    this.installWakeListeners();
    this.attemptStartedAt = Date.now();
    this.attemptOpenedAt = 0;
    if (this.reconnectAttempts > 0) {
      logger.info('Reconnecting', { attempt: this.reconnectAttempts, host: relayHost(this._url), outageMs: this.outageMs() });
    }
    diag.stability.connecting();
    diag.record('ws.state', undefined, { state: 'connecting', attempt: this.reconnectAttempts });

    let ws: WebSocket;
    try {
      ws = new WebSocket(this._url);
      this.ws = ws;
    } catch {
      getStore().setStatus('error');
      this.scheduleReconnect();
      return;
    }

    if (this.connectTimer) clearTimeout(this.connectTimer);
    this.connectTimer = setTimeout(() => {
      this.connectTimer = null;
      if (this.ws === ws && ws.readyState === WebSocket.CONNECTING) {
        logger.warn('WebSocket handshake timed out');
        this.abandon(ws, 'connect_timeout');
      }
    }, CONNECT_TIMEOUT);

    ws.onopen = async () => {
      if (this.connectTimer) { clearTimeout(this.connectTimer); this.connectTimer = null; }
      // Backoff resets on successful auth, not on open: a relay that accepts
      // and drops connections must not be hammered every 0.5 s.
      this.lastRxAt = Date.now();
      this.attemptOpenedAt = this.lastRxAt;
      diag.stability.socketOpen();
      await this.callbacks.onOpen();
      this.startPing();
    };

    ws.onmessage = (event) => {
      if (this.ws !== ws) return;
      this.lastRxAt = Date.now();
      this.unansweredPingAt = null;
      let msg: Message;
      try {
        msg = JSON.parse(event.data as string) as Message;
      } catch (err) {
        const raw = typeof event.data === 'string' ? event.data : '';
        logger.warn('Malformed WS message:', raw.slice(0, 200), err);
        return;
      }
      if (!msg || typeof msg !== 'object') {
        logger.warn('Ignoring WS frame that is not an object');
        return;
      }
      const rawLen = typeof event.data === 'string' ? event.data.length : 0;
      traceEvent({ comp: 'arm', evt: 'WS-RX', type: (msg as { type?: string }).type, hasPulse: typeof (msg as { pulse?: unknown }).pulse === 'string', rawLen });
      try {
        this.callbacks.onParsedMessage(msg);
      } catch (err) {
        // A handler bug, not a bad frame: keep the type, never the payload.
        logger.error('WS message handler failed:', { type: (msg as { type?: string }).type }, err);
      }
    };

    ws.onclose = (event?: CloseEvent) => {
      if (this.ws !== ws) return; // already abandoned
      if (event?.code === DEVICE_REPLACED_CLOSE_CODE) {
        this.handleReplaced();
        return;
      }
      this.handleClosed('peer_closed', event?.code);
    };

    ws.onerror = () => {
      if (this.ws !== ws) return;
      // A failed handshake is followed by onclose, which reconnects. Keep a
      // previously working session in "disconnected" (reconnecting), not
      // "error" (which reads as a first-connect failure).
      logger.info('WebSocket error', { attempt: this.reconnectAttempts, open: ws.readyState === WebSocket.OPEN });
      if (this.outageStartedAt === null && this.reconnectAttempts === 0 && !this.authenticated) {
        getStore().setStatus('error');
      }
    };
  }

  private handleClosed(reason: string, code?: number) {
    // Performance data (native outage.summary): how it dropped and how long
    // the link had been quiet. Never the close reason text.
    const quietMs = this.lastRxAt ? Date.now() - this.lastRxAt : undefined;
    logger.info('WebSocket closed', {
      reason, code, quietMs, attempt: this.reconnectAttempts, wasAuthenticated: this.authenticated,
      outageMs: this.outageMs(), intentional: this.intentionalClose,
    });
    diag.stability.transportLost(reason, code, quietMs);
    diag.record('ws.state', undefined, { state: 'disconnected', source: reason, attempt: this.reconnectAttempts });
    this.cleanup();
    this.callbacks.onClose?.();
    if (!this.intentionalClose) {
      getStore().setStatus('disconnected');
      this.scheduleReconnect();
    }
  }

  /** The relay closed this socket because the same device id authenticated
   *  on a newer one (another tab sharing the stored identity). Reconnecting
   *  now would evict that tab, which would reconnect and evict this one — the
   *  two would trade the connection about once a second forever. Stay offline
   *  until this tab is brought back into view. */
  private handleReplaced() {
    logger.warn('Connection replaced by another tab/window with this device identity');
    traceEvent({ comp: 'arm', evt: 'WS-REPLACED' });
    this.cleanup();
    this.ws = null;
    this.callbacks.onClose?.();
    this.replacedElsewhere = true;
    this.intentionalClose = true;
    this.reconnectAttempts = 0;
    this.outageStartedAt = null;
    getStore().setReconnectState(0, null);
    getStore().setStatus('disconnected');
    this.replacedBanner = replacedElsewhereMessage();
    getStore().setLastError(this.replacedBanner);
  }

  /** True while another tab holds this device's connection. */
  get isReplacedElsewhere(): boolean { return this.replacedElsewhere; }

  /** Take the connection back after this tab was replaced elsewhere. */
  private reclaim(reason: string) {
    if (!this.replacedElsewhere) return;
    logger.info('Reclaiming connection:', reason);
    this.replacedElsewhere = false;
    if (this.replacedBanner !== null && getStore().lastError === this.replacedBanner) getStore().setLastError(null);
    this.replacedBanner = null;
    this.reconnectDelay = RECONNECT_BASE;
    this.connect();
  }

  /** A passing failure while authenticating (key store unavailable, or the
   *  relay refused the sign-in for a reason that may pass: auth backend down,
   *  signing-key refresh): close the current socket as a non-intentional drop
   *  so it is retried on the reconnect backoff, never at once (K-198). The
   *  outage clock keeps running, so repeated refusals slow down like any
   *  other outage. */
  retryLater(reason = 'auth_retry_later') {
    this.replacedElsewhere = false;
    if (this.ws) {
      this.abandon(this.ws, reason);
      return;
    }
    this.cleanup();
    getStore().setStatus('disconnected');
    this.scheduleReconnect();
  }

  /** Stop using a socket that is dead but has not closed (half-open, stuck
   *  handshake). The browser may take minutes to fire onclose on its own. */
  private abandon(ws: WebSocket, reason = 'transport_silent') {
    if (this.ws !== ws) return;
    this.ws = null;
    ws.onopen = null;
    ws.onmessage = null;
    ws.onclose = null;
    ws.onerror = null;
    try { ws.close(); } catch { /* already closing */ }
    this.handleClosed(reason);
  }

  /** Browser signals that the network may be back: retry now instead of
   *  waiting out the backoff. */
  private installWakeListeners() {
    if (this.wakeListenersInstalled || typeof window === 'undefined') return;
    this.wakeListenersInstalled = true;
    const wake = (reason: string) => {
      if (this.intentionalClose || !this.reconnectTimer) return;
      logger.info('Reconnecting now:', reason);
      this.reconnectDelay = RECONNECT_BASE;
      this.connect();
    };
    window.addEventListener('online', () => wake('online'));
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible') return;
      if (this.replacedElsewhere) this.reclaim('visible');
      else wake('visible');
    });
    // Two windows side by side are both "visible": the one the user clicks
    // into takes the connection.
    window.addEventListener('focus', () => this.reclaim('focus'));
  }

  disconnect() {
    this.replacedElsewhere = false;
    this.intentionalClose = true;
    this.cleanup();
    this.ws?.close();
    this.ws = null;
    this.reconnectAttempts = 0;
    this.outageStartedAt = null;
    getStore().setReconnectState(0, null);
    getStore().setStatus('disconnected');
  }

  /** Pair with a scanned QR code — set relay + token and reconnect. */
  pairWithToken(relay: string, token: string) {
    this.disconnect();
    this._url = relay;
    this.pairingToken = token;
    this.storedDeviceId = undefined;
    this.intentionalClose = false;
    this.connect();
  }

  redirectToRelay(relay: string) {
    this.disconnect();
    this._url = relay;
    this.intentionalClose = false;
    this.connect();
  }

  send(msg: Record<string, unknown>) {
    if (this.ws?.readyState === WebSocket.OPEN && this.authenticated) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  /** Send without auth gate — used only for auth handshake messages. */
  sendRaw(msg: Record<string, unknown>) {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  setAuthenticated(value: boolean) {
    this.authenticated = value;
    if (value && this.outageStartedAt !== null) {
      const now = Date.now();
      logger.info('Reconnected', {
        outageMs: now - this.outageStartedAt,
        attempts: this.reconnectAttempts,
        openMs: this.attemptOpenedAt ? this.attemptOpenedAt - this.attemptStartedAt : undefined,
        authMs: this.attemptOpenedAt ? now - this.attemptOpenedAt : undefined,
      });
    }
    if (value) {
      this.reconnectDelay = RECONNECT_BASE;
      this.reconnectAttempts = 0;
      this.outageStartedAt = null;
    }
  }

  private startPing() {
    this.pingTimer = setInterval(() => {
      if (this.authenticated && this.ws?.readyState === WebSocket.OPEN) this.unansweredPingAt ??= Date.now();
      this.send({ type: 'ping' });
    }, PING_INTERVAL);
    const ws = this.ws;
    this.livenessTimer = setInterval(() => {
      if (!ws || this.ws !== ws || !this.authenticated) return;
      if (this.unansweredPingAt !== null && Date.now() - this.unansweredPingAt > LIVENESS_TIMEOUT) {
        logger.warn('No frames from relay — link is dead, reconnecting');
        traceEvent({ comp: 'arm', evt: 'WS-LIVENESS-TIMEOUT', quietMs: this.msSinceLastRx() });
        this.abandon(ws);
      }
    }, LIVENESS_CHECK);
  }

  /** Next reconnect delay for an outage that began `outageMs` ago. */
  static reconnectDelayFor(previous: number, outageMs: number, random = Math.random()): number {
    const base = outageMs < RECONNECT_FAST_WINDOW
      ? Math.min(previous, RECONNECT_FAST_CAP)
      : outageMs < RECONNECT_SLOW_WINDOW ? RECONNECT_SLOW : RECONNECT_MAX;
    return Math.round(base * (0.8 + 0.4 * random));
  }

  private scheduleReconnect() {
    if (this.reconnectTimer) return;
    const now = Date.now();
    this.outageStartedAt ??= now;
    const delayMs = KrakiTransport.reconnectDelayFor(this.reconnectDelay, now - this.outageStartedAt);
    this.reconnectAttempts += 1;
    logger.info('Reconnect scheduled', { attempt: this.reconnectAttempts, delayMs, outageMs: now - this.outageStartedAt });
    getStore().setReconnectState(this.reconnectAttempts, delayMs);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delayMs);
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, RECONNECT_MAX);
  }

  private outageMs(now = Date.now()): number | undefined {
    return this.outageStartedAt === null ? undefined : now - this.outageStartedAt;
  }

  private cleanup() {
    this.authenticated = false;
    this.unansweredPingAt = null;
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.livenessTimer) {
      clearInterval(this.livenessTimer);
      this.livenessTimer = null;
    }
    if (this.connectTimer) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }
}
