/**
 * How long a tool has been running, as the chat shows it (same on iPhone, Mac
 * and Windows/Web: Swift `ToolTimer`).
 *
 * `startedAt` is stamped by Tentacle (the computer's clock), so a device that
 * joins late or reconnects still sees the tool's real age. Older Tentacles
 * send none: then there is no timer.
 *
 * - Live card: a timer pill replaces the spinner once a tool has run for
 *   {@link TOOL_TIMER_THRESHOLD_MS}; quick tools never show one.
 * - Steps: every tool shows its duration (running: a live clock).
 * - Computer offline: the clock stops at when it was last seen (its tool can
 *   no longer be running as far as we know); unknown → no timer.
 */
import { useEffect, useState } from 'react';
import { t } from '../../i18n';
import { formatClockTime, formatDateTime, formatNumber } from '../../i18n/format';
import { devicePresence } from '../device-presence';
import { useStore } from '../../hooks/useStore';
import type { AppState } from '../../types/store';

export const TOOL_TIMER_THRESHOLD_MS = 10 * 60_000;

/** `startedAt` (ISO) as epoch ms, if valid. */
export function startedAtMs(startedAt: unknown): number | undefined {
  if (typeof startedAt !== 'string' || !startedAt) return undefined;
  const ms = Date.parse(startedAt);
  return Number.isFinite(ms) ? ms : undefined;
}

/**
 * When the session's computer stopped being reachable, for freezing timers:
 * `undefined` = online or unknown (keep ticking), a number = offline since
 * (its last-seen time), `null` = offline, since unknown (show no timer).
 */
export type TimerFreeze = number | null | undefined;

export function timerFreeze(state: Pick<AppState, 'presenceKnown' | 'devices' | 'pendingGreetingIds' | 'thisPCStartingId' | 'linkedDeviceIds' | 'sessions'>, sessionId: string | undefined): TimerFreeze {
  const deviceId = sessionId ? state.sessions.get(sessionId)?.deviceId : undefined;
  if (!deviceId || devicePresence(state, deviceId) !== 'offline') return undefined;
  return startedAtMs(state.devices.get(deviceId)?.lastSeen) ?? null;
}

export function useTimerFreeze(sessionId: string | undefined): TimerFreeze {
  return useStore((s) => timerFreeze(s, sessionId));
}

/** Elapsed ms of a tool started at `start`, frozen at `freeze` when offline.
 *  Never negative (the computer's and this device's clocks may differ). */
export function toolElapsedMs(start: number | undefined, nowMs: number, freeze: TimerFreeze): number | undefined {
  if (start === undefined || freeze === null) return undefined;
  // Last seen before this tool started: we cannot say how long it ran.
  if (freeze !== undefined && freeze < start) return undefined;
  // Stopped: it ran until it was last seen. (Not `min(freeze, now)`: a frozen
  // timer stops ticking, so `now` may be the previous tick, up to 1 s early.)
  const end = freeze === undefined ? nowMs : freeze;
  return Math.max(0, end - start);
}

/** "0:45" · "3:12" · "6:20:13" — digits only, the same in every language. */
export function formatToolClock(ms: number): string {
  const total = Math.floor(Math.max(0, ms) / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const two = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${two(m)}:${two(s)}` : `${m}:${two(s)}`;
}

/** "45s" · "2m 14s" · "6h 20m" (zh: "45 秒" · "2 分 14 秒" · "6 小时 20 分钟"). */
export function formatToolDuration(ms: number): string {
  const total = Math.round(Math.max(0, ms) / 1000);
  if (total < 60) return t('chat:subagent.seconds', { seconds: formatNumber(total) });
  if (total < 3600) {
    return t('chat:subagent.minutesSeconds', { minutes: formatNumber(Math.floor(total / 60), { useGrouping: false }), seconds: formatNumber(total % 60) });
  }
  const minutes = Math.floor(total / 60);
  return t('chat:tool.hoursMinutes', { hours: formatNumber(Math.floor(minutes / 60), { useGrouping: false }), minutes: formatNumber(minutes % 60) });
}

/** When a tool started: a time today, with the date on other days. */
export function formatToolStart(start: number, nowMs = Date.now()): string {
  const sameDay = new Date(start).toDateString() === new Date(nowMs).toDateString();
  return sameDay ? formatClockTime(start) : formatDateTime(start, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

/**
 * The current time, re-rendering while a tool's timer is visible: once a
 * second (on the second), or once when it crosses `thresholdMs` before that.
 * Frozen or unknown timers do not tick.
 */
export function useToolNow(start: number | undefined, freeze: TimerFreeze, thresholdMs = 0): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (start === undefined || freeze !== undefined) return;
    const current = Date.now();
    const elapsed = Math.max(0, current - start);
    const delay = elapsed < thresholdMs ? thresholdMs - elapsed : 1000 - (elapsed % 1000);
    const id = setTimeout(() => setNow(Date.now()), Math.max(16, delay));
    return () => clearTimeout(id);
  }, [now, start, freeze, thresholdMs]);
  return now;
}
