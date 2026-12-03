import type {
  DeviceUpdateInfo,
  SessionSummary,
  DeviceSummary,
  ProducerMessage,
  ConsumerMessage,
  AgentCapabilities,
  ModelDetail,
  SessionUsage,
  LocalSession,
  CardActionState,
} from '@kraki/protocol';

// --- Connection ---

export type ConnectionStatus = 'connecting' | 'connected' | 'disconnected' | 'error' | 'awaiting_login';

// --- Chat messages ---

export type ChatMessage = ProducerMessage | ConsumerMessage;

// --- Server-owned status card ---

export interface SessionCard {
  /** The live DRAFT text — the agent's streaming words for the current turn.
   *  Rendered as a clean in-flow spine bubble (NOT the pinned working card) and
   *  cleared when the turn's permanent `agent_message` bubble lands. */
  text: string;
  /** The single action slot (tool / tool batch / permission) of the live
   *  bubble. Questions are spine messages, never card state. */
  action: CardActionState | null;
  /** The current segment landed; a question can still continue the turn. */
  closed?: boolean;
  /** A true conclusion rejects incremental draft/actions until an accepted
   *  user input or authoritative subscription snapshot opens the next turn. */
  turnConcluded?: boolean;
  /** Client-only segment placement; snapshots intentionally start at the tail. */
  steer?: {
    anchor?: string;
    /** Every steer seen in this segment, including those after the anchor. */
    unread: string[];
    passed: string[];
  };
}

export interface SessionRuntimeStatus {
  status: 'compacting';
  reason?: 'manual' | 'threshold' | 'overflow';
}

export interface SessionPreview {
  text: string;
  type: string;
  timestamp: string;
}

export interface WebSessionSummary extends SessionSummary {
  createdAt?: string;
  /** Tentacle-owned Spine head/read cursors carried by session_list. */
  lastSeq?: number;
  readSeq?: number;
}

// --- Store ---

export interface AppState {
  // Connection
  status: ConnectionStatus;
  deviceId: string | null;
  reconnectAttempts: number;
  nextReconnectDelayMs: number | null;

  // Authenticated user
  user: { id: string; login: string; provider: string; email?: string; preferences?: Record<string, unknown> } | null;
  /** The account the persisted data (sessions, drafts, devices, cached
   *  conversations) belongs to; null when unknown (nothing saved yet, or
   *  saved by a build before this one). */
  accountUserId: string | null;

  // Data
  sessions: Map<string, WebSessionSummary>;
  devices: Map<string, DeviceSummary>;
  /** The relay's device list arrived on the current connection (auth_ok):
   *  before it, and again while this app's own connection is down, `devices`
   *  and its `online` flags are stale, so a computer's presence is unknown
   *  (hollow ring), not online or offline. Not persisted. */
  presenceKnown: boolean;
  /** Computers the relay says are online whose `device_greeting` has not
   *  arrived on this connection yet: the amber dot (Swift's
   *  `DeviceStore.pendingGreetingIds`). Not persisted. */
  pendingGreetingIds: Set<string>;
  /** Kraki for Windows: this PC's own computer while its built-in service is
   *  going online (`lib/this-pc-presence`): its sessions read "starting", not
   *  offline. Always null in a browser. Not persisted. */
  thisPCStartingId: string | null;
  /** Kraki for Windows: this PC's own computer while the user has taken it
   *  offline (tray or Settings): the composer offers to bring it online
   *  instead of "open Kraki on a computer". Always null in a browser. Not
   *  persisted. */
  thisPCOfflineByUserId: string | null;
  /** Kraki for Windows: computers reached over the local link. Their presence
   *  stays known while the relay connection is down. Not persisted. */
  linkedDeviceIds: Set<string>;
  messages: Map<string, ChatMessage[]>;
  cards: Map<string, SessionCard>;
  /** Subscription cards stay hidden until local history reaches this spine seq. */
  cardHoldUntil: Map<string, number>;
  /** Authoritative tail-fetch coverage, including legacy seqs with no stored row. */
  historyCaughtUpThrough: Map<string, number>;
  /** Ephemeral session runtime state; never persisted to localStorage/IDB. */
  runtimeStatuses: Map<string, SessionRuntimeStatus>;
  /** Questions no longer answerable here (`question_withdrawn`). In memory only. */
  withdrawnQuestions: Map<string, string[]>;

  // Pinned sessions (stick to top of list)
  pinnedSessions: Set<string>;

  // Tracks unread notification count per session
  unreadCount: Map<string, number>;

  // Session preview (last meaningful message for list display and sort)
  sessionPreviews: Map<string, SessionPreview>;

  // Last server/system error for UI display
  lastError: string | null;

  // Per-session message drafts
  drafts: Map<string, string>;

  // Session ID to navigate to (set by ws-client, consumed by UI)
  navigateToSession: string | null;

  // Currently viewed session (set by SessionPage)
  activeSessionId: string | null;

  // Per-session permission mode ('ask' = prompt user, 'auto' = auto-approve)
  sessionModes: Map<string, import('@kraki/protocol').SessionMode>;

  // GitHub OAuth client ID from relay (for web login)
  githubClientId: string | null;

  // VAPID public key from relay (for Web Push)
  vapidPublicKey: string | null;

  // Relay server version
  relayVersion: string | null;

  // Live capabilities from tentacle greetings
  deviceAgents: Map<string, AgentCapabilities[]>;
  deviceVersions: Map<string, string>;
  /** device_greeting.update per computer (tentacles ≥ 0.36). */
  deviceUpdates: Map<string, DeviceUpdateInfo>;
  /** Remote updates in flight or just finished. */
  updateProgress: Map<string, import('../lib/device-update').UpdateProgress>;

  // Subscription account usage per tentacle (device_usage), and refreshes in flight
  deviceUsage: Map<string, import('../lib/usage').DeviceUsageSnapshot>;
  usageRefreshes: Map<string, import('../lib/usage').UsageRefreshState>;

  // Per-session cumulative token usage
  sessionUsage: Map<string, SessionUsage>;

  // Sessions with outstanding create/import/fork requests (not yet confirmed by session_created)
  pendingSessions: Set<string>;

  // Local session import picker
  localSessions: LocalSession[];
  localSessionsLoading: boolean;

  /** Per computer: how many sessions are archived and the auto-archive days (F2). */
  archiveInfo: Map<string, { count: number; days: number }>;
  /** Per computer: archived sessions, loaded when the user opens the section. */
  archivedSessions: Map<string, import('@kraki/protocol').SessionDigest[]>;
  /** Computers whose session_list arrived on this connection (not persisted).
   *  Until every online computer has answered, an empty list is still loading. */
  sessionListDevices: Set<string>;
  /** Sessions whose turn just went idle and whose closing session_list (with
   *  the reply as preview) has not arrived yet. The sidebar row keeps showing
   *  "working" meanwhile instead of flashing the user's prompt (K-098). */
  closingTurns: Set<string>;
}

export interface AppActions {
  // Connection
  setStatus: (status: ConnectionStatus) => void;
  setAuth: (deviceId: string) => void;
  setUser: (user: AppState['user']) => void;
  setAccountUserId: (userId: string) => void;
  setReconnectState: (attempts: number, nextDelayMs: number | null) => void;

  // Data
  setSessions: (sessions: WebSessionSummary[]) => void;
  upsertSession: (session: WebSessionSummary) => void;
  removeSession: (sessionId: string) => void;
  /** `greetingStandsFor`: a computer that greeted this app on a local link
   *  that stays up across this new Head connection (it will not greet again). */
  setDevices: (devices: DeviceSummary[], options?: { greetingStandsFor?: string }) => void;
  upsertDevice: (device: DeviceSummary) => void;
  removeDevice: (deviceId: string) => void;
  /** `device_renamed`: new name to show (+ the device's own name while a
   *  custom one is set). Also relabels that device's sessions. */
  renameDevice: (deviceId: string, name: string, defaultName?: string) => void;
  setDeviceOnline: (deviceId: string, online: boolean) => void;
  /** Its `device_greeting` arrived: no longer amber. */
  setDeviceGreeted: (deviceId: string) => void;
  setThisPCStartingId: (deviceId: string | null) => void;
  setThisPCOfflineByUserId: (deviceId: string | null) => void;
  setDeviceLinked: (deviceId: string, linked: boolean) => void;
  appendMessage: (sessionId: string, message: ChatMessage) => void;
  applyCardMessage: (sessionId: string, content: string, reset?: boolean) => void;
  setCardAction: (sessionId: string, action: CardActionState | null) => void;
  revertLocalPermission: (sessionId: string, permissionId: string, localError: string) => void;
  placeCardAboveSteer: (sessionId: string, anchor: string) => void;
  replaceCardFromSubscription: (sessionId: string, card: SessionCard, live: boolean) => void;
  setRuntimeStatus: (sessionId: string, status: SessionRuntimeStatus | null) => void;
  clearCard: (sessionId: string) => void;
  holdCard: (sessionId: string, untilSeq: number) => void;
  withdrawQuestion: (sessionId: string, questionId: string) => void;
  markHistoryCaughtUp: (sessionId: string, throughSeq: number) => void;
  togglePin: (sessionId: string) => void;
  setPinnedSessions: (pinned: Set<string>) => void;
  incrementUnread: (sessionId: string) => void;
  clearUnread: (sessionId: string) => void;
  setSessionPreview: (sessionId: string, preview: SessionPreview, incrementUnread?: boolean) => void;
  clearSessionPreview: (sessionId: string) => void;
  setDraft: (sessionId: string, text: string) => void;
  setLastError: (message: string | null) => void;
  setNavigateToSession: (sessionId: string | null) => void;
  setActiveSessionId: (sessionId: string | null) => void;
  setSessionMode: (sessionId: string, mode: import('@kraki/protocol').SessionMode) => void;
  setGithubClientId: (clientId: string | null) => void;
  setVapidPublicKey: (key: string | null) => void;
  setRelayVersion: (version: string | null) => void;
  setDeviceAgents: (deviceId: string, agents: AgentCapabilities[]) => void;
  clearDeviceAgents: (deviceId: string) => void;
  setDeviceVersion: (deviceId: string, version: string) => void;
  setDeviceUpdate: (deviceId: string, update: DeviceUpdateInfo) => void;
  setUpdateProgress: (deviceId: string, progress: import('../lib/device-update').UpdateProgress | null) => void;
  setSessionUsage: (sessionId: string, usage: SessionUsage) => void;
  addPendingSession: (sessionId: string) => void;
  removePendingSession: (sessionId: string) => void;
  setLocalSessions: (sessions: LocalSession[]) => void;
  setLocalSessionsLoading: (loading: boolean) => void;
  setArchiveInfo: (deviceId: string, info: { count: number; days: number }) => void;
  markSessionListReceived: (deviceId: string) => void;
  setTurnClosing: (sessionId: string, closing: boolean) => void;
  setArchivedSessions: (deviceId: string, sessions: import('@kraki/protocol').SessionDigest[]) => void;
  receiveDeviceUsage: (deviceId: string, payload: { accounts: import('@kraki/protocol').AccountUsage[]; requestId?: string; refreshError?: string }) => void;
  beginUsageRefresh: (deviceId: string, requestId: string) => void;
  finishUsageRefresh: (deviceId: string, requestId: string, error?: string) => void;
  clearTransientState: () => void;
  reset: () => void;

  // Pagination
  prependMessages: (sessionId: string, older: ChatMessage[]) => void;
  /** Attach a turn's lazily-pulled trace (TRACE axis). Replaces any existing
   *  tool_start/tool_complete/agent_narration for the turn concluding at
   *  `bubbleSeq`, positioning the entries just before that bubble. When
   *  `bubbleSeq` points at a user_message (an in-progress turn seeded on
   *  reload), the entries are placed just AFTER it instead. In-memory only —
   *  trace is never persisted to IndexedDB. */
  setTurnSteps: (sessionId: string, bubbleSeq: number, entries: ChatMessage[]) => void;
}

export type Store = AppState & AppActions;
