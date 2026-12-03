/**
 * Kraki for Windows: this PC's own sessions read "starting" (not offline)
 * while its built-in service is going online — Kraki for Mac's
 * `TentacleCLIManager.startingComputerId`. Only inside the desktop shell; a
 * browser has no "this PC".
 */
import { useStore } from '../hooks/useStore';
import type { BuiltInBridge, BuiltInState } from './desktop';

/** A relay reconnect shorter than this never shows (Mac `relayDownGrace`). */
export const RELAY_DOWN_GRACE_MS = 10_000;
/** The shell's state is polled like Settings › This PC does. */
export const THIS_PC_POLL_MS = 3_000;

/** Older daemons report no relay state: trust them (Mac `relayStateIsUp`). */
export function relayStateIsUp(relayState: string | null | undefined): boolean {
  return relayState == null || relayState === 'connected';
}

/**
 * Whether this PC is on its way online: the shell is starting its service,
 * or the service runs but has not reached the relay yet and has been off it
 * for less than the grace (then it falls back to offline, as on the Mac). A
 * stopped or failed service is offline.
 */
export function thisPCComingOnline(state: Pick<BuiltInState, 'running' | 'relayState'> & { transition?: string | null },
  downSince: number | null, now: number): boolean {
  if (state.transition === 'starting') return true;
  if (!state.running || relayStateIsUp(state.relayState)) return false;
  return downSince === null || now - downSince < RELAY_DOWN_GRACE_MS;
}

/** One poll: the next `downSince` (counted from the first poll that saw the
 *  running service off the relay) and this PC's id while it is starting. */
export function nextThisPCPresence(state: (BuiltInState & { transition?: string | null }) | null,
  downSince: number | null, now: number): { downSince: number | null; startingId: string | null } {
  if (!state) return { downSince: null, startingId: null };
  const down = state.running && !relayStateIsUp(state.relayState);
  const since = down ? downSince ?? now : null;
  const startingId = state.deviceId && thisPCComingOnline(state, since, now) ? state.deviceId : null;
  return { downSince: since, startingId };
}

/** This PC's id while the user has it taken offline and it is not going online. */
export function thisPCOfflineByUserId(state: (BuiltInState & { transition?: string | null }) | null): string | null {
  if (!state?.owned || !state.offlineByUser || state.running || state.transition === 'starting') return null;
  return state.deviceId;
}

/** Polls the shell and keeps `thisPCStartingId` and `thisPCOfflineByUserId`
 *  in the store. Returns stop. */
export function watchThisPCPresence(builtIn: BuiltInBridge, intervalMs = THIS_PC_POLL_MS,
  now: () => number = Date.now): () => void {
  let downSince: number | null = null;
  let stopped = false;
  const poll = async () => {
    let state: (BuiltInState & { transition?: string | null }) | null = null;
    try { state = await builtIn.state(); } catch { state = null; }
    if (stopped) return;
    const next = nextThisPCPresence(state, downSince, now());
    downSince = next.downSince;
    useStore.getState().setThisPCStartingId(next.startingId);
    useStore.getState().setThisPCOfflineByUserId(thisPCOfflineByUserId(state));
  };
  void poll();
  const timer = setInterval(() => { void poll(); }, intervalMs);
  return () => {
    stopped = true;
    clearInterval(timer);
    useStore.getState().setThisPCStartingId(null);
    useStore.getState().setThisPCOfflineByUserId(null);
  };
}
