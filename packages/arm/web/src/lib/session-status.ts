import { t } from '../i18n';
import type { SessionSummary } from '@kraki/protocol';
import type { SessionCard } from '../types/store';

/**
 * Human-facing session status, richer than the wire's binary active/idle.
 *
 * - `idle`    — no turn running; the composer starts a new run.
 * - `working` — a turn is running (thinking / tools) with no open question.
 * - `pending` — BLOCKED on the human: an open question (on the spine) or an
 *               unresolved permission (the live card).
 * - `ended`   — session closed.
 *
 * Derived on the client from the session's wire state plus live attention.
 * The Tentacle surfaces an open question in the session_list digest `preview`
 * (`previewType === 'question'`), so it is known before the session is opened.
 */
export type SessionStatus = 'idle' | 'working' | 'compacting' | 'pending' | 'ended';

/** An unresolved permission in the session's live card (1) or none (0). */
export function countPendingQuestions(
  sessionId: string,
  cards: Map<string, SessionCard>,
): number {
  const action = cards.get(sessionId)?.action;
  return action?.type === 'permission' && !action.payload.decision ? 1 : 0;
}

export function getSessionStatus(
  session: Pick<SessionSummary, 'state'>,
  livePendingCount: number,
  previewType?: string,
): SessionStatus {
  if ((session.state as string) === 'ended') return 'ended';
  // A blocking human affordance is the highest-priority visible status: it
  // must read "pending" even when the transport state is "idle" (e.g. after a
  // relay restart flattened in-memory liveness but a question is still open).
  // Checking this before the idle short-circuit is the whole point.
  if (livePendingCount > 0 || previewType === 'question') return 'pending';
  if (session.state === 'idle') return 'idle';
  // compacting is independent and must not displace pending (checked above).
  if (session.state === 'compacting') return 'compacting';
  return 'working';
}

/** A Session's name everywhere (list, header, info): its title, else the
 *  agent's auto title, else "New Session" — the same as iOS and Mac. */
export function sessionDisplayTitle(session: { title?: string | null; autoTitle?: string | null }): string {
  return textOf(session.title) || textOf(session.autoTitle) || t('chat:session.new');
}

/** Trimmed text, or '' when a peer sent something that is not text (K-005). */
function textOf(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** A model's name as its agent reports it (what the model pickers show),
 *  else its id — one name for a model everywhere, like iOS and Mac. */
export function modelDisplayName(
  model: string | null | undefined,
  agents: ReadonlyArray<{ id?: string; modelDetails?: ReadonlyArray<{ id: string; name?: string }> }> | undefined,
  agent?: string,
): string | undefined {
  if (!model) return model ?? undefined;
  const scoped = agents?.filter((a) => !agent || a.id === agent);
  for (const a of (scoped?.length ? scoped : agents) ?? []) {
    const name = a.modelDetails?.find((d) => d.id === model)?.name;
    if (name) return name;
  }
  return model;
}

/** The agent a session runs, as its computer lists it, or undefined when that
 *  computer does not list it (now). A session's Model choices are its own
 *  agent's only: another agent's model breaks the session (QA p4 F7). */
export function sessionAgentOf<A extends { id?: string }>(agents: readonly A[] | undefined, agent: string | undefined): A | undefined {
  return agent ? agents?.find((a) => a.id === agent) : undefined;
}

/** The tab title's count: unread messages, plus each Session waiting on an
 *  approval or an answer that is not already counted as unread, so a pending
 *  approval in a background tab shows (K-220). */
export function attentionCount(
  unreadCount: Map<string, number>,
  sessionIds: Iterable<string>,
  cards: Map<string, SessionCard>,
  previews: Map<string, { type: string }>,
): number {
  let total = 0;
  for (const count of unreadCount.values()) total += count;
  for (const id of sessionIds) {
    const type = previews.get(id)?.type;
    const waiting = countPendingQuestions(id, cards) > 0 || type === 'permission' || type === 'question';
    if (waiting && !((unreadCount.get(id) ?? 0) > 0)) total++;
  }
  return total;
}
