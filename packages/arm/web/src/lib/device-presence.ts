import { useStore } from '../hooks/useStore';
import type { AppState } from '../types/store';

/**
 * A computer's presence as every screen shows it (session rows, devices, the
 * new-session picker, session info, the chat page), the same on iPhone, Mac
 * and Windows/Web (Swift `DevicePresence`):
 *   online → green dot · offline → gray dot + "offline" tag ·
 *   unknown → hollow ring · awaitingGreeting → amber dot ·
 *   starting → small spinner + "starting" tag (this PC, Kraki for Windows).
 */
export type DevicePresence = 'unknown' | 'online' | 'awaitingGreeting' | 'offline' | 'starting';

/** `online` is undefined while presence is not known. Starting wins over
 *  anything but online (it is this PC's own service coming online). */
export function resolveDevicePresence(online: boolean | undefined, awaitingGreeting: boolean, starting: boolean): DevicePresence {
  if (starting && online !== true) return 'starting';
  if (online === undefined) return 'unknown';
  if (!online) return 'offline';
  return awaitingGreeting ? 'awaitingGreeting' : 'online';
}

type PresenceState = Pick<AppState, 'presenceKnown' | 'devices' | 'pendingGreetingIds' | 'thisPCStartingId'>;

/** Unknown before this page load's auth_ok, or for a computer missing from
 *  the device list (as on iPhone). */
export function devicePresence(state: PresenceState, deviceId: string | undefined): DevicePresence {
  if (!deviceId) return 'unknown';
  const online = state.presenceKnown ? state.devices.get(deviceId)?.online : undefined;
  return resolveDevicePresence(online, state.pendingGreetingIds.has(deviceId), state.thisPCStartingId === deviceId);
}

export function useDevicePresence(deviceId: string | undefined): DevicePresence {
  return useStore((s) => devicePresence(s, deviceId));
}

/** The dot's CSS modifier (`ksr-devdot is-…`, `k-presence is-…`). */
export const PRESENCE_CLASS: Record<DevicePresence, string> = {
  unknown: 'is-unknown',
  online: 'is-online',
  awaitingGreeting: 'is-greeting',
  offline: 'is-offline',
  starting: 'is-starting',
};
