import { useEffect, useMemo, useState } from 'react';
import { useStore } from './useStore';
import { diag } from '../lib/diag';
import { hasStoredDevice } from '../lib/transport';
import { desktopCredentials } from '../lib/desktop';

/** Signed in before (not a first pairing or GitHub sign-in in flight). */
function hasStoredIdentity(): boolean {
  return hasStoredDevice() || !!desktopCredentials();
}

/** A reconnect that finishes within this long is not shown (same as the
 *  native apps): a flash of "Reconnecting…" on a blip only alarms the user. */
export const RECONNECTING_DEBOUNCE_MS = 2_000;

/** Mounted indicators showing "Reconnecting…" (Sidebar and SessionPage).
 *  Performance data counts the time any of them shows it, so one that
 *  mounts mid-outage, still debouncing, does not end that time. */
let showing = 0;

/** True while the relay link has been down (after having been up) for longer
 *  than the debounce, or while the first connect of a returning user (a stored
 *  identity: this page load signs in with it) takes longer than that — a slow
 *  cold start says "Connecting…" too, as on iPhone and Mac. */
export function useShowsReconnecting(): boolean {
  const lost = useStore((s) => (s.status === 'disconnected' || s.status === 'connecting') && s.reconnectAttempts > 0);
  const firstConnect = useStore((s) => s.status === 'connecting' && s.reconnectAttempts === 0);
  // Read (localStorage) once per first connect, not on every store update.
  const returningUser = useMemo(() => firstConnect && hasStoredIdentity(), [firstConnect]);
  const reconnecting = lost || returningUser;
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (!reconnecting) { setShown(false); return; }
    const timer = setTimeout(() => setShown(true), RECONNECTING_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [reconnecting]);
  // Performance data: time "Reconnecting…" was actually on screen.
  useEffect(() => {
    if (!reconnecting || !shown) return;
    if (++showing === 1) diag.stability.reconnectingShown(true);
    return () => { if (--showing === 0) diag.stability.reconnectingShown(false); };
  }, [reconnecting, shown]);
  return reconnecting && shown;
}
