/**
 * Tool timing on the wire: when a tool started and how long it ran, by this
 * computer's clock. Clients show the running time from `startedAt`, so it must
 * come from here: a phone that reconnects (or joins late) still sees how long
 * the tool has really been running, not the time since it was told.
 */

/** Key of an in-flight tool's start time: agents may reuse a toolCallId in
 *  another session, so it is scoped to the session. */
export function toolTimingKey(sessionId: string, toolCallId: string): string {
  return `${sessionId}\u0000${toolCallId}`;
}

/** `startedAt` / `durationMs` of a tool that started at `startedAtMs` (epoch
 *  ms) and ends `now`. Empty when the start is unknown. */
export function toolTiming(startedAtMs: number | undefined, now = Date.now()): { startedAt?: string; durationMs?: number } {
  if (startedAtMs === undefined || !Number.isFinite(startedAtMs)) return {};
  return { startedAt: new Date(startedAtMs).toISOString(), durationMs: Math.max(0, now - startedAtMs) };
}

/** `toolTiming` from an ISO `startedAt` already on a payload. */
export function toolTimingFromIso(startedAt: string | undefined, now = Date.now()): { startedAt?: string; durationMs?: number } {
  if (!startedAt) return {};
  const ms = Date.parse(startedAt);
  return Number.isFinite(ms) ? toolTiming(ms, now) : {};
}

/** The earliest `startedAt` (ISO) among tools, if any carries one. */
export function earliestStartedAt(startedAts: Array<string | undefined>): string | undefined {
  let best: { iso: string; ms: number } | undefined;
  for (const iso of startedAts) {
    if (!iso) continue;
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) continue;
    if (!best || ms < best.ms) best = { iso, ms };
  }
  return best?.iso;
}
