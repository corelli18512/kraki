import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import {
  AVATAR_MAX_AGE_MS, AVATAR_STORAGE_KEY, avatarNeedsRefresh, cachedAvatar, clearCachedAvatar, refreshAvatar, useAccountAvatar,
} from './account-avatar';
import { clearLocalAccountData } from './local-account-data';

const URL_A = 'https://avatars.githubusercontent.com/octocat?s=64';
const URL_B = 'https://avatars.githubusercontent.com/hubot?s=64';
const image = (bytes: string, status = 200, type = 'image/jpeg') => new Response(bytes, { status, headers: { 'content-type': type } });
const okFetch = (bytes = 'img') => vi.fn(async () => image(bytes));
const keep = (url: string, fetchedAt: number, dataUrl = 'data:image/jpeg;base64,b2xk') =>
  localStorage.setItem(AVATAR_STORAGE_KEY, JSON.stringify({ url, dataUrl, fetchedAt }));

beforeEach(() => localStorage.clear());
afterEach(() => vi.restoreAllMocks());

describe('account avatar copy', () => {
  it('downloads once and keeps it for 24 hours', async () => {
    const fetchImpl = okFetch();
    const t0 = 1_000_000;
    const first = await refreshAvatar(URL_A, fetchImpl as never, () => t0);
    expect(first).toMatch(/^data:image\/jpeg;base64,/);
    expect(cachedAvatar(URL_A)).toBe(first);
    expect(await refreshAvatar(URL_A, fetchImpl as never, () => t0 + AVATAR_MAX_AGE_MS - 1)).toBe(first);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledWith(URL_A, { mode: 'cors', credentials: 'omit' });
  });

  it('refreshes after 24 hours, a clock that went back, or another account', () => {
    keep(URL_A, 1_000_000);
    expect(avatarNeedsRefresh(URL_A, 1_000_000 + AVATAR_MAX_AGE_MS - 1)).toBe(false);
    expect(avatarNeedsRefresh(URL_A, 1_000_000 + AVATAR_MAX_AGE_MS)).toBe(true);
    expect(avatarNeedsRefresh(URL_A, 999_999)).toBe(true);
    expect(avatarNeedsRefresh(URL_B, 1_000_000)).toBe(true);
    expect(cachedAvatar(URL_B)).toBeUndefined();
  });

  it('keeps the old picture when the refresh fails or is not an image', async () => {
    keep(URL_A, 0);
    const failing = vi.fn(async () => { throw new TypeError('offline'); });
    expect(await refreshAvatar(URL_A, failing as never, () => AVATAR_MAX_AGE_MS + 1)).toBe('data:image/jpeg;base64,b2xk');
    const html = vi.fn(async () => image('<html>', 200, 'text/html; charset=utf-8'));
    expect(await refreshAvatar(URL_A, html as never, () => AVATAR_MAX_AGE_MS + 1)).toBe('data:image/jpeg;base64,b2xk');
    const notFound = vi.fn(async () => image('x', 404, 'image/png'));
    expect(await refreshAvatar(URL_A, notFound as never, () => AVATAR_MAX_AGE_MS + 1)).toBe('data:image/jpeg;base64,b2xk');
    // Still stale: the next launch tries again.
    expect(avatarNeedsRefresh(URL_A, AVATAR_MAX_AGE_MS + 1)).toBe(true);
  });

  it('shares one download between callers', async () => {
    const fetchImpl = okFetch();
    await Promise.all([refreshAvatar(URL_A, fetchImpl as never), refreshAvatar(URL_A, fetchImpl as never)]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('ignores a damaged entry', () => {
    localStorage.setItem(AVATAR_STORAGE_KEY, '{nope');
    expect(cachedAvatar(URL_A)).toBeUndefined();
    localStorage.setItem(AVATAR_STORAGE_KEY, JSON.stringify({ url: URL_A, dataUrl: 'javascript:alert(1)', fetchedAt: Date.now() }));
    expect(cachedAvatar(URL_A)).toBeUndefined();
  });

  it('is dropped on sign-out with the rest of the account', () => {
    keep(URL_A, Date.now());
    clearLocalAccountData();
    expect(localStorage.getItem(AVATAR_STORAGE_KEY)).toBeNull();
    keep(URL_A, Date.now());
    clearCachedAvatar();
    expect(cachedAvatar(URL_A)).toBeUndefined();
  });
});

describe('useAccountAvatar', () => {
  it('shows the kept copy at once, without a download while fresh', () => {
    keep(URL_A, Date.now());
    const spy = vi.spyOn(globalThis, 'fetch');
    const { result } = renderHook(() => useAccountAvatar(URL_A));
    expect(result.current).toBe('data:image/jpeg;base64,b2xk');
    expect(spy).not.toHaveBeenCalled();
  });

  it('with nothing kept, uses the network address, then switches to the kept copy', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(okFetch('new') as never);
    const { result } = renderHook(() => useAccountAvatar(URL_A));
    expect(result.current).toBe(URL_A);
    await waitFor(() => expect(result.current).toMatch(/^data:image\/jpeg;base64,/));
    expect(cachedAvatar(URL_A)).toBe(result.current);
  });

  it('stale: shows the old copy, then the refreshed one', async () => {
    keep(URL_A, Date.now() - AVATAR_MAX_AGE_MS - 1);
    vi.spyOn(globalThis, 'fetch').mockImplementation(okFetch('fresh') as never);
    const { result } = renderHook(() => useAccountAvatar(URL_A));
    expect(result.current).toBe('data:image/jpeg;base64,b2xk');
    await waitFor(() => expect(result.current).not.toBe('data:image/jpeg;base64,b2xk'));
    expect(result.current).toBe(`data:image/jpeg;base64,${btoa('fresh')}`);
  });

  it('no account picture: nothing', () => {
    const { result } = renderHook(() => useAccountAvatar(undefined));
    expect(result.current).toBeUndefined();
    act(() => {});
  });
});

describe('ProfileBar avatar', () => {
  it('draws the kept picture on the first render, initials when the account is not GitHub', async () => {
    const { render } = await import('@testing-library/react');
    const { ProfileBar } = await import('../components/layout/ProfileBar');
    const { useStore } = await import('../hooks/useStore');
    keep(URL_A, Date.now(), 'data:image/jpeg;base64,a2VwdA==');
    useStore.setState({ user: { id: '1', login: 'octocat', provider: 'github' } as never });
    const { container, unmount } = render(<ProfileBar />);
    expect(container.querySelector('img')?.getAttribute('src')).toBe('data:image/jpeg;base64,a2VwdA==');
    unmount();
    useStore.setState({ user: { id: '2', login: 'pat', provider: 'apikey' } as never });
    const other = render(<ProfileBar />);
    expect(other.container.querySelector('img')).toBeNull();
    expect(other.container.textContent).toContain('P');
    useStore.setState({ user: null });
  });
});
