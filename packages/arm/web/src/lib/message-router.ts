import { t } from '../i18n';
import type { InnerMessage, SessionListMessage, SessionMessagesRangeBatchMessage, DeviceGreetingMessage, DeviceUpdateStatusMessage, SessionModeSetMessage, SessionModelSetMessage, SessionTitleUpdatedMessage, SessionPinnedMessage, SessionReadMessage, IdleMessage, ProducerMessage, AgentMessageDelta, CardAction, CompactingMessage, SessionState } from '@kraki/protocol';
import { normalizeSessionMode } from '@kraki/protocol';
import { getStore } from './store-adapter';
import { isViewingSession } from './replay';
import { createLogger } from './logger';
import { settlePinEcho, type CommandState } from './commands';
import { messageProvider } from './message-provider';
import { captureMessageGeneration, isMessageGenerationCurrent } from './message-persistence-generation';
import { ingestChunk } from './attachments';
import type { SessionPreview } from '../types/store';
import { traceEvent } from './trace';
import { allowAutoRead, forgetSentRead, suppressAutoRead } from './read-visibility';
import { outbox } from './chat/outbox';
import { diag } from './diag';
import { refusedInputText, requestErrorText } from './server-errors';
import { sliceGraphemes } from './format';
import { isActivePhase } from './device-update';

const logger = createLogger('msg-router');

/** MessageRouter+Replies.swift: live progress only, never range/history batches. */
function noteReplyProgress(msg: InnerMessage): void {
  const sid = msg.sessionId;
  if (!sid) return;
  const p = msg.payload as Record<string, unknown>;
  diag.replies.expire();
  switch (msg.type) {
    case 'user_message':
      if (typeof p.clientId === 'string' && p.delivery !== 'steer' && document.visibilityState === 'visible'
        && outbox.forSession(sid).some((e) => e.clientId === p.clientId && e.delivery !== 'steer')) {
        diag.replies.started(sid, typeof p.answerTo === 'string' ? 'answer' : 'typed');
      }
      break;
    case 'agent_message_delta':
      if (typeof p.content === 'string') diag.replies.delta(sid, p.reset === true, p.content.length === 0);
      break;
    case 'card_action':
      if (p.action && typeof p.action === 'object') diag.replies.activity(sid);
      break;
    case 'tool_start': diag.replies.activity(sid); break;
    case 'agent_message': diag.replies.message(sid); break;
    case 'idle': diag.replies.finish(sid, p.reason === 'aborted' ? 'stopped' : p.reason === 'failed' ? 'failed' : 'completed'); break;
    case 'turn_status':
      diag.replies.finish(sid, (p.action as { type?: string } | undefined)?.type === 'failed' ? 'failed' : 'stopped');
      break;
    case 'interrupted_turn': case 'session_ended': case 'session_deleted': diag.replies.finish(sid, 'stopped'); break;
  }
}

const PREVIEW_MAX = 80;
/** Longest the sidebar row waits for the closing session_list after idle. */
export const TURN_CLOSING_MAX_MS = 5_000;
/** Fallback timer per session, so an earlier turn's timer cannot end a later turn's closing state. */
const closingTurnTimers = new Map<string, ReturnType<typeof setTimeout>>();

function clearClosingTurnTimer(sid: string): void {
  clearTimeout(closingTurnTimers.get(sid));
  closingTurnTimers.delete(sid);
}
function truncPreview(s: string): string {
  return s.length > PREVIEW_MAX ? sliceGraphemes(s, PREVIEW_MAX) + '…' : s;
}

const RETIRED_LIVE_TYPES = new Set([
  'agent_narration',
  'tool_start',
  'tool_complete',
  'permission',
  'question',
  'permission_resolved',
  'question_resolved',
  'approve',
  'deny',
  'always_allow',
  'answer',
]);

/** Preview is display data only. The unread dot is projected from Tentacle's
 * authoritative lastSeq/readSeq cursors in session_list/session_read. */
function updatePreview(sid: string, preview: SessionPreview, _notify: boolean): void {
  getStore().setSessionPreview(sid, preview, false);
}

function isActivelyReading(sessionId: string): boolean {
  return isViewingSession(sessionId)
    && document.visibilityState === 'visible'
    && document.hasFocus();
}

export interface RouterContext {
  cmdState: CommandState;
  /** Send an encrypted message back through the relay (for auto-approve in auto mode). */
  sendEncrypted?: (msg: Record<string, unknown>) => void;
  /** Called when tentacle sends session_list for sync. */
  onSessionList?: (msg: SessionListMessage) => void;
  /** Called when tentacle sends a range-fetch batch. */
  onSessionMessagesRangeBatch?: (msg: SessionMessagesRangeBatchMessage) => void;
  /** Advances the paced attachment queue after a chunk is safely ingested. */
  onAttachmentChunk?: (chunk: {
    sessionId: string;
    id: string;
    index: number;
    total: number;
    paced?: true;
    error?: string;
  }) => void;
}

export function handleDataMessage(msg: InnerMessage, ctx: RouterContext): void {
  const store = getStore();
  // Before echo application clears the outbox proof that this device sent it.
  if ('sessionId' in msg && msg.sessionId) noteReplyProgress(msg);

  // Handle session_list — tentacle's authoritative session metadata
  if (msg.type === 'session_list') {
    ctx.onSessionList?.(msg);
    return;
  }

  // Handle session_messages_range_batch — response to request_session_messages_range
  if (msg.type === 'session_messages_range_batch') {
    ctx.onSessionMessagesRangeBatch?.(msg as SessionMessagesRangeBatchMessage);
    return;
  }
  // Handle turn_trace_batch — response to request_turn_trace (TRACE axis pull).
  // Routed before the session-existence check parity with range batches; the
  // provider injects the steps into the concluding turn's bubble.
  if (msg.type === 'turn_trace_batch') {
    const p = (msg as { payload: { sessionId: string; bubbleSeq: number; entries: unknown[]; complete: boolean } }).payload;
    messageProvider.handleTurnTraceBatch(p.sessionId, p.bubbleSeq, p.entries, p.complete);
    return;
  }
  // attachment_data — chunk of bytes for an attachment ref. Has a sessionId
  // but we route it before the session-existence check because the chunk's
  // session may not be in our store yet during early load.
  if (msg.type === 'attachment_data') {
    const attachmentMsg = msg as { sessionId: string; payload: { id: string; index: number; total: number; mimeType: string; data: string; paced?: true; error?: string } };
    const payload = attachmentMsg.payload;
    void ingestChunk(payload.id, payload.index, payload.total, payload.mimeType, payload.data, payload.error).then((result) => {
      ctx.onAttachmentChunk?.({
        sessionId: attachmentMsg.sessionId,
        id: payload.id,
        index: payload.index,
        total: payload.total,
        paced: payload.paced,
        error: payload.error ?? (result === 'terminal-error' ? 'invalid_attachment' : undefined),
      });
    });
    return;
  }

  // agent_message_delta / card_action — status-card draft stream + action slot.
  // Routed before the session-existence check (like turn_trace_batch) because a
  // reconnect push/snapshot can arrive before session_list hydrates the store;
  // applyCardMessage/setCardAction key purely by sessionId and don't need the
  // session record to exist yet.
  if (msg.type === 'agent_message_delta') {
    const cardMsg = msg as AgentMessageDelta;
    if (!cardMsg.sessionId) return;
    store.applyCardMessage(
      cardMsg.sessionId,
      cardMsg.payload.content,
      cardMsg.payload.reset,
    );
    return;
  }
  if (msg.type === 'card_action') {
    const cardAction = msg as CardAction;
    if (cardAction.sessionId) store.setCardAction(cardAction.sessionId, cardAction.payload.action);
    return;
  }

  // device_usage — subscription accounts and remaining quota from a tentacle
  if (msg.type === 'device_usage') {
    const payload = (msg as { payload?: { accounts?: import('@kraki/protocol').AccountUsage[]; requestId?: string; refreshError?: string } }).payload;
    if (msg.deviceId && payload) store.receiveDeviceUsage(msg.deviceId, { accounts: payload.accounts ?? [], requestId: payload.requestId, refreshError: payload.refreshError });
    return;
  }

  // archived_session_list — response to request_archived_sessions (F2)
  if (msg.type === 'archived_session_list') {
    const payload = (msg as { payload: { sessions?: import('@kraki/protocol').SessionDigest[] } }).payload;
    store.setArchivedSessions(msg.deviceId, payload?.sessions ?? []);
    return;
  }

  // Handle local_sessions_list — response to import picker request
  if (msg.type === 'local_sessions_list') {
    const payload = (msg as { payload: { sessions: unknown[]; requestId?: string } }).payload;
    store.setLocalSessions(payload.sessions as import('@kraki/protocol').LocalSession[]);
    store.setLocalSessionsLoading(false);
    return;
  }

  // Handle device_greeting before sessionId check (greetings have no sessionId)
  if (msg.type === 'device_greeting') {
    const greeting = (msg as DeviceGreetingMessage).payload;
    store.setDeviceOnline(msg.deviceId, true);
    // A Tentacle with no coding agent leaves `agents` out: the greeting is the
    // answer ("no coding agent"), so store it as empty, not as still unknown.
    if (greeting) {
      store.setDeviceAgents(msg.deviceId, greeting.agents ?? []);
    }
    if (greeting?.version) {
      store.setDeviceVersion(msg.deviceId, greeting.version);
    }
    if (greeting?.update?.installedVia && greeting.update.current) {
      store.setDeviceUpdate(msg.deviceId, greeting.update);
    }
    // Greeted on this connection: no longer the amber "connecting" dot.
    store.setDeviceGreeted(msg.deviceId);
    return;
  }

  if (msg.type === 'device_update_status') {
    const p = (msg as DeviceUpdateStatusMessage).payload;
    const prev = store.updateProgress.get(msg.deviceId);
    // Every app gets every status. Another app's request refused while an
    // update is running ("already in progress") is not this update's
    // failure: keep showing the running one (K-322).
    if (p.phase === 'failed' && prev && isActivePhase(prev.phase) && prev.requestId && p.requestId && p.requestId !== prev.requestId) {
      return;
    }
    store.setUpdateProgress(msg.deviceId, {
      phase: p.phase,
      requestId: p.requestId ?? prev?.requestId,
      from: p.from ?? prev?.from,
      to: p.to ?? prev?.to,
      progress: p.progress,
      runningSessions: p.runningSessions,
      error: p.error,
      at: Date.now(),
    });
    return;
  }

  // A create/fork/import failure is correlated by the requestId the app sent
  // (an import's carries the id of its pending page, which no session list
  // knows yet). Show it instead of failing silently.
  if (msg.type === 'error') {
    const reqId = (msg.payload as { requestId?: string }).requestId;
    if (reqId && ctx.cmdState.pendingCreateRequests.has(reqId)) {
      ctx.cmdState.clearRequest(reqId);
      if (msg.sessionId) store.removePendingSession(msg.sessionId);
      store.setLastError(requestErrorText(msg.payload.message, msg.payload.code));
      return;
    }
    if (!msg.sessionId) return;
  }

  if (!('sessionId' in msg) || !msg.sessionId) return;
  const sid = msg.sessionId;
  const replaying = false; // Replay now arrives as batch, not individual messages

  // Drop messages for sessions we don't know about — session_list sync on
  // reconnect will recover any legitimately missed sessions.
  if (!store.sessions.has(sid) && msg.type !== 'session_created') {
    return;
  }

  if (RETIRED_LIVE_TYPES.has(msg.type)) return;

  switch (msg.type) {
    case 'session_created': {
      const device = store.devices.get(msg.deviceId);
      // A fork is announced after the session list that already carries it
      // (name, idle state, preview): keep that.
      const known = store.sessions.has(sid);
      if (!known) {
        store.upsertSession({
          id: sid,
          deviceId: msg.deviceId,
          deviceName: device?.name ?? msg.deviceId,
          agent: msg.payload.agent as import('@kraki/protocol').AgentId,
          model: msg.payload.model,
          createdAt: msg.timestamp,
          state: 'active',
          messageCount: 0,
          lastSeq: msg.payload.lastSeq ?? 0,
          readSeq: msg.payload.lastSeq ?? 0,
        });
        // Set an initial preview so new sessions sort to the top of the list
        updatePreview(sid, { text: t('chat:router.sessionCreated'), type: 'session_created', timestamp: msg.timestamp ?? new Date().toISOString() }, false);
      }
      // Clear pending state — session is now real
      store.removePendingSession(sid);
      const lastSeq = (msg.payload as Record<string, unknown>).lastSeq as number | undefined;
      // A fork's session_created is an announcement (seq 0), not history.
      if ((msg.seq ?? 0) > 0) {
        const enriched = lastSeq && lastSeq > 0 ? { ...msg, payload: { ...msg.payload, forked: true } } : msg;
        store.appendMessage(sid, enriched);
      }
      // Set tentacle info so message provider can route replay requests
      messageProvider.setTentacleInfo(sid, lastSeq ?? 0, msg.deviceId);
      const reqId = msg.payload.requestId;
      const forkSource = reqId ? ctx.cmdState.forkSources.get(reqId) : undefined;
      if (reqId) ctx.cmdState.forkSources.delete(reqId);
      if (lastSeq && lastSeq > 0) {
        const fromSeq = Math.max(1, lastSeq - 49);
        const load = () => messageProvider.fetchRange(sid, fromSeq, lastSeq, { initial: true });
        // Our own fork: seed it from our copy of the source first (as on Mac/iOS),
        // so the load finds it locally; anything missing is still fetched.
        if (forkSource) {
          const generation = captureMessageGeneration(sid);
          void import('./message-db')
            .then((db) => db.seedFork(sid, forkSource, fromSeq, lastSeq, generation))
            .catch(() => 0)
            .finally(() => {
              if (isMessageGenerationCurrent(sid, generation) && getStore().sessions.has(sid)) load();
            });
        } else {
          load();
        }
      }
      const wasOurRequest = reqId ? ctx.cmdState.pendingCreateRequests.delete(reqId) : false;
      // The first prompt of a session we created goes out as an ordinary
      // message now that the session exists (as on iOS/Mac).
      const pendingPrompt = reqId ? ctx.cmdState.pendingPrompts.get(reqId) : undefined;
      if (pendingPrompt) {
        ctx.cmdState.pendingPrompts.delete(reqId!);
        import('./ws-client').then(({ wsClient }) => wsClient.sendInput(sid, pendingPrompt)).catch(() => {});
      }
      // Auto-navigate to the new session if we created it
      if (wasOurRequest) {
        store.setNavigateToSession(sid);
      }
      break;
    }

    case 'session_ended': {
      const ended = store.sessions.get(sid);
      if (ended) store.upsertSession({ ...ended, state: 'ended' as unknown as import('@kraki/protocol').SessionState });
      store.appendMessage(sid, msg);
      break;
    }

    case 'agent_message': {
      logger.info('agent_message received', { sessionId: sid, contentLen: msg.payload.content?.length });
      traceEvent({ comp: 'arm', evt: 'APP-AGENT-MESSAGE', sessionId: sid, contentLen: msg.payload.content?.length });
      store.appendMessage(sid, msg);
      // The sidebar preview is owned by the session_list digest (the tentacle is
      // the single authority). The agent reply becomes the preview only once the
      // turn closes and the tentacle broadcasts; setting it here would show
      // intermediate thinking-step messages.
      break;
    }

    case 'error':
      // Clear pending state if this error is for an optimistic session
      if (store.pendingSessions.has(sid)) {
        store.removePendingSession(sid);
      }
      // A request's outcome outside any turn (an import that could not reach
      // its agent): the chat shows no standalone error, so say it here.
      if ((msg.payload as { requestId?: string }).requestId) store.setLastError(requestErrorText(msg.payload.message, msg.payload.code));
      // A message the computer refused without storing it (disk full, device
      // trust): its bubble shows not delivered, and the reason in our words.
      if (msg.payload.clientId && outbox.refused(sid, msg.payload.clientId)) {
        logger.warn('computer refused input', { code: msg.payload.code, message: msg.payload.message });
        store.setLastError(refusedInputText(msg.payload.code));
      }
      store.appendMessage(sid, msg);
      // A transient error does not own unread state. If the turn ultimately
      // fails, the Tentacle's terminal boundary + session_list creates it.
      break;

    case 'turn_status': {
      store.appendMessage(sid, msg);
      const draft = typeof msg.payload.draft === 'string' ? msg.payload.draft : '';
      const failed = msg.payload.action?.type === 'failed';
      updatePreview(sid, {
        text: truncPreview(draft || (failed ? t('chat:router.turnFailed') : t('chat:router.userAborted'))),
        type: failed ? 'error' : 'agent',
        timestamp: msg.timestamp,
      }, !replaying);
      break;
    }

    case 'interrupted_turn': {
      store.appendMessage(sid, msg);
      const draft = typeof msg.payload.draft === 'string' ? msg.payload.draft : '';
      const failed = msg.payload.reason === 'process_lost';
      updatePreview(sid, {
        text: truncPreview(draft || (failed ? t('chat:router.turnFailed') : t('chat:router.userAborted'))),
        type: failed ? 'error' : 'agent',
        timestamp: msg.timestamp,
      }, !replaying);
      break;
    }

    case 'system_message': {
      // Kraki-originated spine notice (e.g. no_reply). Behaves like an
      // agent_message boundary: clear the ephemeral narration draft and land a
      // persistent bubble that anchors the turn's Steps.
      store.appendMessage(sid, msg);
      // A steps-only turn (kind no_reply) has no text of its own: keep the
      // previous preview rather than inventing a "No reply" line.
      if (msg.payload.kind !== 'no_reply' || msg.payload.content) {
        const label = msg.payload.content ?? t('chat:router.systemNotice');
        updatePreview(sid, { text: truncPreview(label), type: 'agent', timestamp: msg.timestamp }, !replaying);
      }
      break;
    }

    case 'idle': {
      const idled = store.sessions.get(sid);
      // The row's preview is still the user's prompt until the closing
      // session_list brings the reply; keep the row "working" until then.
      if (idled?.state === 'active') {
        store.setTurnClosing(sid, true);
        clearClosingTurnTimer(sid);
        closingTurnTimers.set(sid, setTimeout(() => {
          closingTurnTimers.delete(sid);
          getStore().setTurnClosing(sid, false);
        }, TURN_CLOSING_MAX_MS));
      }
      if (idled) store.upsertSession({ ...idled, state: 'idle' });
      store.appendMessage(sid, msg);
      // A closing idle can arrive even if the immediately preceding agent
      // message was dropped in transit. Reconcile the authoritative spine tail
      // so the gap is recovered instead of leaving an idle session with no reply.
      messageProvider.setTentacleInfo(sid, msg.seq, msg.deviceId);
      messageProvider.reconcileTail(sid, msg.seq);
      // Extract usage from idle payload
      const idlePayload = (msg as IdleMessage).payload;
      const idleUsage = idlePayload?.usage;
      if (idleUsage) store.setSessionUsage(sid, idleUsage);
      // Preview and unread state are reconciled by the closing session_list
      // digest. Synthetic create/fork/import idles therefore never manufacture
      // a local badge.
      if (!replaying && isActivelyReading(sid)) {
        import('./ws-client').then(({ wsClient }) => wsClient.markRead(sid, msg.seq, true)).catch(() => {});
      }
      break;
    }

    case 'active': {
      const activated = store.sessions.get(sid);
      // Active can be reasserted during steer acceptance while Pi is still
      // compacting. Only compacting-end, idle, or session_list may leave the
      // independent compacting state.
      if (activated && activated.state !== 'compacting') {
        store.upsertSession({ ...activated, state: 'active' });
      }
      clearClosingTurnTimer(sid);
      store.setTurnClosing(sid, false);
      store.appendMessage(sid, msg);
      break;
    }

    case 'compacting': {
      const compactingMsg = msg as CompactingMessage;
      if (compactingMsg.payload.phase === 'start') {
        store.setRuntimeStatus(sid, {
          status: 'compacting',
          reason: compactingMsg.payload.reason,
        });
      } else {
        store.setRuntimeStatus(sid, null);
      }
      break;
    }

    case 'session_mode_set': {
      // Skip our own echoes — mode was already applied optimistically
      if (ctx.cmdState.consumeModeEcho(sid)) break;
      const mode = (msg as SessionModeSetMessage).payload?.mode;
      if (mode) store.setSessionMode(sid, normalizeSessionMode(mode));
      break;
    }

    case 'session_title_updated': {
      const titleMsg = msg as SessionTitleUpdatedMessage;
      const session = store.sessions.get(sid);
      if (session) {
        store.upsertSession({
          ...session,
          title: titleMsg.payload.title,
          autoTitle: titleMsg.payload.autoTitle,
        });
      }
      break;
    }

    case 'session_model_set': {
      const { model, reasoningEffort } = (msg as SessionModelSetMessage).payload;
      if (model) {
        const session = store.sessions.get(sid);
        if (session) {
          store.upsertSession({ ...session, model, reasoningEffort });
        }
      }
      break;
    }

    case 'session_pinned': {
      if (!settlePinEcho(sid)) break;
      const pinned = (msg as SessionPinnedMessage).payload?.pinned;
      const next = new Set(store.pinnedSessions);
      if (pinned) {
        next.add(sid);
      } else {
        next.delete(sid);
      }
      store.setPinnedSessions(next);
      break;
    }

    case 'session_read': {
      const readSeq = (msg as SessionReadMessage).payload?.seq;
      // The Tentacle's own word on the read cursor (ours applied, or another
      // device's change): a read sent from here is settled.
      forgetSentRead(sid);
      const session = getStore().sessions.get(sid);
      if (session && typeof readSeq === 'number') {
        if (readSeq < (session.readSeq ?? 0)) suppressAutoRead(sid);
        else if (readSeq > (session.readSeq ?? 0)) allowAutoRead(sid);
        getStore().upsertSession({
          ...session,
          lastSeq: Math.max(session.lastSeq ?? 0, readSeq),
          // Tentacle is authoritative in both directions. A lower value is a
          // legitimate mark_unread result and must not be swallowed by max().
          readSeq: Math.max(0, readSeq),
        });
      }
      break;
    }

    case 'session_deleted': {
      store.removeSession(sid);
      outbox.clearSession(sid);
      break;
    }

    case 'user_message': {
      // Tentacle broadcasts `user_message` for every `send_input` it
      // receives, as round-trip confirmation. If our pending placeholder
      // is still around, we resolve it in place; otherwise we append
      // (covers history replays and messages from other devices).
      //
      // Resolution is by `clientId` round-tripped through tentacle. The
      // legacy fallback (first pending) handles older clients and
      // historical messages without clientId.
      const payload = (msg.payload ?? {}) as Record<string, unknown>;
      const clientId = typeof payload.clientId === 'string' ? payload.clientId : undefined;
      const serverContent = typeof payload.content === 'string' ? payload.content : undefined;
      traceEvent({ comp: 'arm', evt: 'APP-USER-MESSAGE-ECHO', sessionId: sid, clientId, contentLen: serverContent?.length });
      // The echo is the real bubble; the optimistic outbox entry leaves in
      // the same tick (matched by clientId, or by text for older Tentacles).
      store.appendMessage(sid, msg);
      outbox.confirm(sid, clientId, serverContent);
      if (serverContent !== undefined) {
        updatePreview(sid, { text: truncPreview(serverContent), type: 'user', timestamp: msg.timestamp }, false);
      }
      break;
    }

    // Live only: the open question is no longer answerable (K-022). Never stored:
    // it carries a broadcast seq, not a spine seq.
    case 'question_withdrawn':
      store.withdrawQuestion(sid, msg.payload.questionId);
      break;

    // send_input is stored by the head but display is handled by user_message
    // (tentacle broadcasts user_message back as round-trip confirmation)
    case 'send_input':
      break;

    default:
      if ('payload' in msg) {
        store.appendMessage(sid, msg as Parameters<typeof store.appendMessage>[1]);
      }
      break;
  }
}
