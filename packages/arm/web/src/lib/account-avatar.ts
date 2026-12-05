/**
 * The signed-in account's GitHub avatar, kept on this device (same rule on
 * iPhone and Mac: Swift `AccountAvatarStore`).
 *
 * GitHub's avatar CDN allows only 5 minutes of HTTP caching, so without a copy
 * of our own every launch asked GitHub again — and showed initials until it
 * answered (slow or unreachable from mainland China). The copy is shown at
 * once; when it is older than {@link AVATAR_MAX_AGE_MS} it is refreshed in the
 * background, and a failed refresh keeps the old picture. Signing out drops it.
 */
import { useEffect, useState } from 'react';
import { createLogger } from './logger';

const logger = createLogger('account-avatar');

export const AVATAR_STORAGE_KEY = 'kraki-account-avatar-v1';
export const AVATAR_MAX_AGE_MS = 24 * 60 * 60 * 1000;

interface Entry { url: string; dataUrl: string; fetchedAt: number }

function read(): Entry | undefined {
  try {
    const raw = localStorage.getItem(AVATAR_STORAGE_KEY);
    if (!raw) return undefined;
    const entry = JSON.parse(raw) as Partial<Entry>;
    if (typeof entry.url !== 'string' || typeof entry.dataUrl !== 'string' || typeof entry.fetchedAt !== 'number'
      || !entry.dataUrl.startsWith('data:image/')) return undefined;
    return entry as Entry;
  } catch {
    return undefined;
  }
}

/** The kept picture for `url` (a data: URL), whatever its age. */
export function cachedAvatar(url: string): string | undefined {
  const entry = read();
  return entry?.url === url ? entry.dataUrl : undefined;
}

/** Whether the kept picture for `url` is missing or older than the limit. */
export function avatarNeedsRefresh(url: string, now = Date.now()): boolean {
  const entry = read();
  return entry?.url !== url || now - entry.fetchedAt >= AVATAR_MAX_AGE_MS || now < entry.fetchedAt;
}

export function clearCachedAvatar(): void {
  try { localStorage.removeItem(AVATAR_STORAGE_KEY); } catch { /* storage blocked */ }
}

function toDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

const inFlight = new Map<string, Promise<string | undefined>>();

/**
 * Download `url` and keep it, unless the kept copy is still fresh. Resolves to
 * the picture to show (the old one when the download fails), or undefined.
 */
export function refreshAvatar(url: string, fetchImpl: typeof fetch = fetch, now = Date.now): Promise<string | undefined> {
  if (!avatarNeedsRefresh(url, now())) return Promise.resolve(cachedAvatar(url));
  const running = inFlight.get(url);
  if (running) return running;
  const task = (async () => {
    try {
      const response = await fetchImpl(url, { mode: 'cors', credentials: 'omit' });
      const type = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
      if (!response.ok || !type.startsWith('image/')) throw new Error(`avatar ${response.status} ${type}`);
      const dataUrl = await toDataUrl(new Blob([await response.arrayBuffer()], { type }));
      try {
        localStorage.setItem(AVATAR_STORAGE_KEY, JSON.stringify({ url, dataUrl, fetchedAt: now() } satisfies Entry));
      } catch (err) {
        logger.warn('Could not keep the avatar', err);
      }
      return dataUrl;
    } catch (err) {
      logger.debug('Avatar refresh failed; keeping the old one', err);
      return cachedAvatar(url);
    } finally {
      inFlight.delete(url);
    }
  })();
  inFlight.set(url, task);
  return task;
}

/**
 * What an avatar `<img>` shows: the kept copy at once (refreshed in the
 * background when stale), or — with nothing kept yet — the network URL while
 * the first copy downloads. `undefined` url: no picture.
 */
export function useAccountAvatar(url: string | undefined): string | undefined {
  const [src, setSrc] = useState(() => (url ? cachedAvatar(url) ?? url : undefined));
  useEffect(() => {
    if (!url) { setSrc(undefined); return; }
    setSrc(cachedAvatar(url) ?? url);
    let live = true;
    void refreshAvatar(url).then((dataUrl) => { if (live && dataUrl) setSrc(dataUrl); });
    return () => { live = false; };
  }, [url]);
  return src;
}
