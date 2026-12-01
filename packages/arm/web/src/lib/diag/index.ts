/**
 * Performance data facade (native KrakiDiag). Active only inside the Windows
 * shell, which provides the HTTP bridge; in a browser every call is a no-op.
 */
import { desktop } from '../desktop';
import { DiagClient, diagBase, type DiagHttp } from './client';
import { DiagRecorder, type DiagEventName, type DiagField, type DiagValue } from './recorder';
import { IdbSpoolStore } from './spool';
import { SendTracker, StabilityTracker, sendFalseAlarm } from './stability';
import { ReplyTracker, VoiceTracker } from './experience';
import { BusyTracker } from './busy';

type Fields = Partial<Record<DiagField, DiagValue | undefined>>;

const RUNNING_KEY = 'kraki.diag.running';
/** Bound on events recorded before `start` (the outbox restores at module load). */
const EARLY_LIMIT = 256;
/**
 * Events that are worth writing to disk soon (native DiagClient.promptFlushEvents).
 * Not `ui.busy`: it can come many times a minute and waits for the 5 s tick.
 */
const FLUSH_SOON = new Set<DiagEventName>(['cmd.answer', 'cmd.input', 'outbox.state', 'echo.input', 'app.phase', 'ready.summary', 'outage.summary', 'open.summary', 'send.summary', 'voice.summary']);

export class Diag {
  readonly stability = new StabilityTracker();
  readonly sends = new SendTracker();
  readonly voices = new VoiceTracker();
  readonly replies = new ReplyTracker();
  private readonly busy = new BusyTracker();
  private answers = new Map<string, number>();
  private realm: string | null = null;
  private recorder: DiagRecorder | null = null;
  private client: DiagClient | null = null;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  /** Recorded before `start`; null once started (native records before configuration). */
  private early: Array<[DiagEventName, string | undefined, Fields]> | null = [];

  /** Wire up once at startup. `http` absent: diagnostics stay off (browser). */
  start(http: DiagHttp | undefined, info: { version: string; build: string }): void {
    const early = this.early ?? [];
    this.early = null;
    if (!http || this.client) return;
    this.recorder = new DiagRecorder();
    this.client = new DiagClient({
      recorder: this.recorder, store: new IdbSpoolStore(), http,
      platform: 'windows', version: info.version, build: info.build, storage: localStorage,
    });
    // How the previous process ended, read before this one marks itself.
    const was = localStorage.getItem(RUNNING_KEY);
    const previousExit = was === null ? 'first' : was === '1' ? 'unclean' : 'clean';
    localStorage.setItem(RUNNING_KEY, '1');
    window.addEventListener('pagehide', () => localStorage.setItem(RUNNING_KEY, '0'));
    this.stability.previousExit = () => previousExit;
    this.stability.onReady = (r) => this.record('ready.summary', undefined, {
      kind: r.kind, outcome: r.outcome, path: r.path, attempt: r.attempts, gap: r.gap, viewing: r.viewing,
      backgroundMs: r.backgroundMs, firstContentMs: r.firstContentMs, wsOpenMs: r.wsOpenMs, authedMs: r.authedMs,
      listFreshMs: r.listFreshMs, viewCurrentMs: r.viewCurrentMs, previousExit: r.previousExit, kept: r.kept,
    });
    this.stability.onOutage = (o) => this.record('outage.summary', undefined, {
      source: o.reason, outcome: o.outcome, path: o.path, attempt: o.attempts, detectMs: o.detectMs,
      visibleMs: o.visibleMs, pathChanged: o.pathChanged, afterWake: o.afterWake,
      code: o.code === undefined ? undefined : String(o.code),
      reconnectMs: o.reconnectMs, catchupMs: o.catchupMs, impactMs: o.impactMs,
    });
    this.stability.onOpen = (o) => this.record('open.summary', undefined, {
      outcome: o.outcome, gap: o.gap, firstContentMs: o.firstContentMs, viewCurrentMs: o.currentMs,
      reconnecting: o.reconnecting,
    });
    this.sends.onSummary = (s) => this.record('send.summary', undefined, {
      kind: s.kind, outcome: s.outcome, shown: s.shown, shownMs: s.shownMs, falseAlarm: sendFalseAlarm(s),
      manualRetries: s.manualRetries, autoResends: s.autoResends, restored: s.restored ? 1 : 0,
      offline: s.offlineAtSend, attachments: s.attachments, textLength: s.textLength, background: s.failedInBackground,
      confirmMs: s.confirmMs, correctionMs: s.correctionMs, cause: s.cause,
    });
    this.voices.onSummary = (v) => this.record('voice.summary', undefined, {
      outcome: v.outcome, stage: v.stage, cause: v.cause, confirmed: v.correctionConfirmed,
      correctionOn: v.correctionEnabled, textLength: v.textLength, warm: v.warm, count: v.leaseRollovers,
      startMs: v.startMs, recordMs: v.recordMs, finalizeMs: v.finalizeMs,
    });
    this.replies.onSummary = (r) => this.record('reply.summary', undefined, { ...r });
    this.busy.onBusy = (durationMs) => this.record('ui.busy', undefined, { durationMs });
    this.busy.setActive(document.visibilityState === 'visible');
    this.busy.start(() => this.recorder?.isEnabled ?? false);
    const path = () => {
      const type = (navigator as { connection?: { type?: string } }).connection?.type;
      if (!navigator.onLine) return 'none';
      return type === 'wifi' ? 'wifi' : type === 'ethernet' ? 'wired' : type === 'cellular' ? 'cellular' : type ? 'other' : 'unknown';
    };
    this.stability.pathChanged(path());
    window.addEventListener('online', () => this.stability.pathChanged(path()));
    window.addEventListener('offline', () => this.stability.pathChanged(path()));
    const visible = () => document.visibilityState === 'visible';
    const viewing = () => location.pathname.startsWith('/session/');
    document.addEventListener('visibilitychange', () => {
      this.phase(visible() ? 'active' : 'background');
      if (visible()) this.stability.appVisible(true, viewing());
      else this.stability.appHidden();
    });
    // Windows sleep/wake (Mac willSleep): the next visibility is a `wake`
    // opening. A window that stayed visible gets no visibilitychange.
    desktop?.onPower?.((event) => {
      if (event === 'suspend') {
        this.phase('background');
        this.stability.systemWillSleep();
      } else if (visible()) {
        this.phase('active');
        this.stability.appVisible(true, viewing());
      }
    });
    this.client.start();
    this.record('app.launch');
    for (const [ev, sid, fields] of early) this.record(ev, sid, fields);
    if (visible()) this.stability.appVisible(false, location.pathname.startsWith('/session/'));
    else this.client.setForeground(false);
  }

  get active(): boolean { return !!this.client; }
  get enabled(): boolean { return this.client?.enabled ?? false; }

  record(ev: DiagEventName, sid?: string, fields: Fields = {}): void {
    if (this.early) { if (this.early.length < EARLY_LIMIT) this.early.push([ev, sid, fields]); return; }
    if (!this.recorder?.record(ev, sid, fields) || !FLUSH_SOON.has(ev) || this.flushTimer) return;
    this.flushTimer = setTimeout(() => { this.flushTimer = null; void this.client?.flush(); }, 250);
  }

  configure(relay: string, device: string, sign: (message: string) => Promise<string>): void {
    const base = diagBase(relay);
    if (!base) return;
    // Compare the same origin/device key as DiagClient, before its async setup.
    const realm = `${base}\n${device}`;
    if (this.realm !== null && this.realm !== realm) this.discardIdentityState();
    this.realm = realm;
    void this.client?.configure(relay, device, sign);
    this.phase('authenticated');
  }

  /** No old attempt, timer or duplicate marker may finish into a new account. */
  private discardIdentityState(): void {
    this.replies.reset();
    this.voices.reset();
    this.sends.reset();
    this.stability.reset();
    this.answers.clear();
    this.realm = null;
    this.busy.setActive(document.visibilityState === 'visible');
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    this.recorder?.drain();
  }

  phase(phase: string, pending = 0): void {
    this.record('app.phase', undefined, { phase, pending });
    if (phase === 'active') { this.client?.setForeground(true); this.busy.setActive(true); }
    if (phase === 'background' || phase === 'inactive') {
      this.client?.setForeground(false);
      this.busy.setActive(false);
      this.replies.backgrounded();
    }
    if (phase === 'logout') {
      this.discardIdentityState();
      this.client?.logout();
    }
  }

  /** Like KrakiDiag.endWork: synchronous work taking at least 8 ms. */
  work<T>(source: string, sessionId: string | undefined, body: () => T): T {
    const start = this.recorder?.isEnabled ? performance.now() : null;
    try { return body(); }
    finally {
      if (start !== null) {
        const durationMs = performance.now() - start;
        if (durationMs >= 8) this.record('work.slow', sessionId, { source, durationMs });
      }
    }
  }

  /** Diagnostics detects repeated answer calls; it never rejects an answer. */
  answer(sessionId: string, questionId: string, textLength: number, pending: number, source: string): void {
    if (!this.recorder?.isEnabled) return;
    const now = performance.now();
    const key = `${sessionId}:${questionId}`;
    const duplicate = this.answers.has(key);
    if (this.answers.size >= 1024) {
      for (const [id, at] of this.answers) if (now - at >= 300_000) this.answers.delete(id);
      if (this.answers.size >= 1024) this.answers.clear();
    }
    this.answers.set(key, now);
    this.record('cmd.answer', sessionId, { questionId, textLength, pending, duplicate, source });
    this.userActivity();
  }

  userActivity(): void { this.client?.userActivity(); }

  async setEnabled(enabled: boolean): Promise<void> { await this.client?.setEnabled(enabled); }
}

export const diag = new Diag();

/** Desktop bridge → DiagHttp; undefined outside the Windows shell. */
export function desktopDiagHttp(): DiagHttp | undefined {
  const bridge = desktop?.diag;
  return bridge ? (req) => bridge.request(req) : undefined;
}

export function desktopBuildNumber(): string {
  const run = desktop?.buildInfo?.runId;
  return run && /^\d{1,16}$/.test(run) ? run : '0';
}
