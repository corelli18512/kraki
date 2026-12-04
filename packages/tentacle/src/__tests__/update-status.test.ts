import { describe, expect, it } from 'vitest';
import {
  checkUpdateStatus, compareBuilds, detectInstall, MAC_APPCAST_MIRROR_URL, MAC_APPCAST_URL, MAC_APPCAST_URLS, MAC_DOGFOOD_APPCAST_URL, macAppDownload,
  macAppDownloadFromUrl, macVersionLabel, newestAppcastItem, parseAppcastLatest, windowsAppDaemon, windowsAppFromDaemon,
  type CheckDeps,
} from '../update-status.js';
import type { ManagedByMarker } from '../managed.js';
import {
  fetchLatestWindowsAppVersion, isNewer, windowsAppReleaseVersion, windowsAppVersionFromDownloadUrl, type GitHubRelease,
} from '../update.js';

const now = () => new Date('2026-10-05T00:00:00Z');
function deps(tentacle: string | null, appcast?: string | Error): CheckDeps {
  return {
    fetchLatestTentacle: async () => tentacle,
    fetchText: async () => { if (appcast instanceof Error) throw appcast; return appcast ?? ''; },
    isNewer,
  };
}
const APPCAST = '<rss><channel><item><sparkle:version>72</sparkle:version><sparkle:shortVersionString>0.2.70</sparkle:shortVersionString></item>'
  + '<item><sparkle:version>71</sparkle:version><sparkle:shortVersionString>0.2.69</sparkle:shortVersionString></item></channel></rss>';

describe('detectInstall', () => {
  it('Kraki for Windows: the built-in kraki.exe updates with the app', () => {
    const none = () => null;
    expect(detectInstall({ env: { KRAKI_MANAGED_BY: 'kraki-windows' }, sea: true, platform: 'win32', execPath: 'C:\\Users\\a\\AppData\\Local\\Programs\\Kraki\\resources\\kraki\\kraki.exe', readManagedBy: none }).method).toBe('windows-app');
    expect(detectInstall({ env: {}, sea: true, platform: 'win32', execPath: 'C:\\Users\\a\\AppData\\Local\\Programs\\Kraki\\resources\\kraki\\kraki.exe', readManagedBy: none }).method).toBe('windows-app');
    expect(detectInstall({ env: {}, sea: true, platform: 'win32', execPath: 'C:\\Users\\a\\kraki-cli\\kraki.exe' }).method).toBe('binary');
  });
  const WIN_APP = 'C:\\Users\\a\\AppData\\Local\\Programs\\Kraki\\Kraki.exe';
  const WIN_DAEMON = 'C:\\Users\\a\\AppData\\Local\\Programs\\Kraki\\resources\\kraki\\kraki.exe';
  const marker = (over: Partial<ManagedByMarker> = {}) => () => ({ by: 'kraki-windows' as const, label: 'kraki-windows', appPath: WIN_APP, appVersion: '0.1.11', updatedAt: '', ...over });
  it('Kraki for Windows: the app and its version from managed-by.json', () => {
    expect(detectInstall({ env: { KRAKI_MANAGED_BY: 'kraki-windows' }, sea: true, platform: 'win32', execPath: WIN_DAEMON, readManagedBy: marker() }))
      .toEqual({ method: 'windows-app', target: WIN_APP, appVersion: '0.1.11' });
    // Paths compare without case.
    expect(detectInstall({ env: { KRAKI_MANAGED_BY: 'kraki-windows' }, sea: true, platform: 'win32', execPath: WIN_DAEMON, readManagedBy: marker({ appPath: WIN_APP.toLowerCase() }) }).appVersion)
      .toBe('0.1.11');
  });
  it('Kraki for Windows: the app from the kraki.exe path; no version without a marker for that app', () => {
    expect(detectInstall({ env: {}, sea: true, platform: 'win32', execPath: WIN_DAEMON, readManagedBy: () => null }))
      .toEqual({ method: 'windows-app', target: WIN_APP });
    // A marker of another install (or of Kraki for Mac) says nothing about this one.
    expect(detectInstall({ env: {}, sea: true, platform: 'win32', execPath: WIN_DAEMON, readManagedBy: marker({ appPath: 'D:\\Kraki\\Kraki.exe' }) }))
      .toEqual({ method: 'windows-app', target: WIN_APP });
    expect(detectInstall({ env: {}, sea: true, platform: 'win32', execPath: WIN_DAEMON, readManagedBy: marker({ by: 'kraki-mac' as never }) }).appVersion)
      .toBeUndefined();
  });
  it('Kraki for Windows: a kraki.exe run from elsewhere by the app uses the marker\'s app', () => {
    expect(detectInstall({ env: { KRAKI_MANAGED_BY: 'kraki-windows' }, sea: false, platform: 'win32', execPath: 'C:\\dev\\node.exe', readManagedBy: marker() }))
      .toEqual({ method: 'windows-app', target: WIN_APP, appVersion: '0.1.11' });
  });
  it('windowsAppFromDaemon / windowsAppDaemon', () => {
    expect(windowsAppFromDaemon(WIN_DAEMON)).toBe(WIN_APP);
    expect(windowsAppFromDaemon('C:\\Users\\a\\kraki-cli\\kraki.exe')).toBeUndefined();
    expect(windowsAppDaemon(WIN_APP)).toBe(WIN_DAEMON);
  });

  it('Kraki for Mac helper → mac-app, with the app version', () => {
    const r = detectInstall({
      env: { KRAKI_MANAGED_BY: 'kraki-mac' }, sea: true, platform: 'darwin',
      execPath: '/Applications/Kraki.app/Contents/Library/Helpers/Kraki.app/Contents/MacOS/kraki',
      readAppVersion: (app) => (app === '/Applications/Kraki.app' ? '0.2.68' : undefined),
      readAppBuild: () => '70', readAppBundleId: () => 'chat.kraki.mac',
    });
    expect(r).toEqual({ method: 'mac-app', target: '/Applications/Kraki.app', appVersion: '0.2.68', appBuild: '70', appBundleId: 'chat.kraki.mac' });
  });
  it('a dogfood Kraki for Mac build reports <version>-dev.<N>', () => {
    const r = detectInstall({
      env: { KRAKI_MANAGED_BY: 'kraki-mac' }, sea: true, platform: 'darwin',
      execPath: '/Applications/Kraki.app/Contents/Library/Helpers/Kraki.app/Contents/MacOS/kraki',
      readAppVersion: () => '0.2.92', readAppBuild: () => '93.28', readAppBundleId: () => 'chat.kraki.mac',
    });
    expect(r).toMatchObject({ method: 'mac-app', appVersion: '0.2.92-dev.28', appBuild: '93.28' });
  });
  it('CLI .app bundle on macOS → app-bundle', () => {
    expect(detectInstall({ env: {}, sea: true, platform: 'darwin', execPath: '/Users/a/.kraki/app/Kraki.app/Contents/MacOS/kraki' }))
      .toEqual({ method: 'app-bundle', target: '/Users/a/.kraki/app/Kraki.app' });
  });
  it('single executable → binary', () => {
    expect(detectInstall({ env: {}, sea: true, platform: 'linux', execPath: '/home/a/.local/bin/kraki' }))
      .toEqual({ method: 'binary', target: '/home/a/.local/bin/kraki' });
  });
  it('global npm package → npm', () => {
    const r = detectInstall({
      env: {}, sea: false, platform: 'linux', scriptPath: '/usr/lib/node_modules/@kraki/tentacle/dist/cli.js',
      readPackageName: (d) => (d === '/usr/lib/node_modules/@kraki/tentacle' ? '@kraki/tentacle' : undefined),
    });
    expect(r).toEqual({ method: 'npm', target: '/usr/lib/node_modules/@kraki/tentacle' });
  });
  it('a source checkout → unknown', () => {
    const r = detectInstall({
      env: {}, sea: false, platform: 'linux', scriptPath: '/src/kraki/packages/tentacle/dist/cli.js',
      readPackageName: (d) => (d === '/src/kraki/packages/tentacle' ? '@kraki/tentacle' : undefined),
    });
    expect(r.method).toBe('unknown');
  });
});

describe('checkUpdateStatus', () => {
  it('CLI with a newer release reports latest', async () => {
    expect(await checkUpdateStatus({ method: 'binary' }, '0.35.12', deps('0.36.0'), now)).toEqual({
      installedVia: 'binary', current: '0.35.12', latest: '0.36.0', latestTentacle: '0.36.0', checkedAt: '2026-10-05T00:00:00.000Z',
    });
  });
  it('CLI up to date: no latest, still reports latestTentacle', async () => {
    const r = await checkUpdateStatus({ method: 'npm' }, '0.36.0', deps('0.36.0'), now);
    expect(r?.latest).toBeUndefined();
    expect(r?.latestTentacle).toBe('0.36.0');
  });
  it('Mac app compares app versions from the appcast', async () => {
    const r = await checkUpdateStatus({ method: 'mac-app', appVersion: '0.2.68' }, '0.35.12', deps('0.36.0', APPCAST), now);
    expect(r).toMatchObject({ installedVia: 'mac-app', current: '0.2.68', latest: '0.2.70', latestTentacle: '0.36.0' });
  });
  it('Mac app already on the newest app: no latest even if a tentacle is newer', async () => {
    const r = await checkUpdateStatus({ method: 'mac-app', appVersion: '0.2.70' }, '0.35.12', deps('0.36.0', APPCAST), now);
    expect(r?.latest).toBeUndefined();
  });
  it('Kraki for Windows compares app versions with the newest win-v* release', async () => {
    const win = { method: 'windows-app' as const, target: 'C:\\K\\Kraki.exe', appVersion: '0.1.10' };
    const d = { ...deps('0.39.0'), fetchLatestWindowsApp: async () => '0.1.11' };
    expect(await checkUpdateStatus(win, '0.38.11', d, now, { remote: true })).toEqual({
      installedVia: 'windows-app', current: '0.1.10', latest: '0.1.11', latestTentacle: '0.39.0', remote: true, checkedAt: '2026-10-05T00:00:00.000Z',
    });
    // Up to date: the newer tentacle alone is no update for the app.
    const same = await checkUpdateStatus({ ...win, appVersion: '0.1.11' }, '0.38.11', d, now);
    expect(same?.latest).toBeUndefined();
    expect(same?.current).toBe('0.1.11');
    // App release unknown (offline for GitHub and kraki.chat): no latest, tentacle still reported.
    const unknown = await checkUpdateStatus(win, '0.38.11', { ...deps('0.39.0'), fetchLatestWindowsApp: async () => null }, now);
    expect(unknown).toMatchObject({ installedVia: 'windows-app', current: '0.1.10', latestTentacle: '0.39.0' });
    expect(unknown?.latest).toBeUndefined();
    // Nothing learnt → null, so the previous answer is kept.
    expect(await checkUpdateStatus(win, '0.38.11', { ...deps(null), fetchLatestWindowsApp: async () => null }, now)).toBeNull();
    // The app's version unknown: tentacle versions, as before 0.39 (apps say "Kraki", not "Kraki for Windows").
    expect(await checkUpdateStatus({ method: 'windows-app', target: 'C:\\K\\Kraki.exe' }, '0.38.11', d, now)).toMatchObject({
      installedVia: 'windows-app', current: '0.38.11', latest: '0.39.0', latestTentacle: '0.39.0',
    });
  });
  it('Mac app reads kraki.chat\'s copy of the appcast first, GitHub when it fails (QA w0 P1-5)', async () => {
    expect(MAC_APPCAST_URLS).toEqual(['https://kraki.chat/mac/appcast.xml', MAC_APPCAST_URL]);
    const mac = { method: 'mac-app' as const, appVersion: '0.2.68' };
    const asked: string[] = [];
    const via = (answer: (url: string) => string) => ({
      ...deps('0.36.0'),
      fetchText: async (url: string) => { asked.push(url); return answer(url); },
    });
    // The copy answers: GitHub isn't asked (it times out from mainland China).
    expect((await checkUpdateStatus(mac, '0.35.12', via(() => APPCAST), now))?.latest).toBe('0.2.70');
    expect(asked).toEqual([MAC_APPCAST_MIRROR_URL]);
    // The copy fails, or serves something that isn't a feed: GitHub.
    for (const broken of [() => { throw new Error('ETIMEDOUT'); }, () => '<!doctype html><title>Kraki</title>']) {
      asked.length = 0;
      const r = await checkUpdateStatus(mac, '0.35.12', via((url) => (url === MAC_APPCAST_MIRROR_URL ? broken() : APPCAST)), now);
      expect(r?.latest).toBe('0.2.70');
      expect(asked).toEqual([MAC_APPCAST_MIRROR_URL, MAC_APPCAST_URL]);
    }
  });
  it('nothing learnt (offline) → null, so the previous answer is kept', async () => {
    expect(await checkUpdateStatus({ method: 'binary' }, '0.35.12', deps(null), now)).toBeNull();
    expect(await checkUpdateStatus({ method: 'mac-app', appVersion: '0.2.68' }, '0.35.12', deps(null, new Error('x')), now)).toBeNull();
  });
});

describe('parseAppcastLatest', () => {
  it('takes the first item', () => expect(parseAppcastLatest(APPCAST)).toBe('0.2.70'));
  it('empty feed', () => expect(parseAppcastLatest('<rss/>')).toBeUndefined());
});

// The real feeds on 2026-11-23: production lists 0.2.92 (94); the dogfood feed
// lists the newest dogfood build first and the newest formal release.
const item = (v: string, b: string, url: string) =>
  `<item><title>Version ${v}</title><sparkle:version>${b}</sparkle:version><sparkle:shortVersionString>${v}</sparkle:shortVersionString>`
  + `<enclosure url="${url}" length="1" type="application/octet-stream" sparkle:edSignature="x"/></item>`;
const REL = 'https://github.com/corelli18512/kraki/releases/download';
const PROD = `<rss><channel>${item('0.2.92', '94', `${REL}/mac-v0.2.92/Kraki.app.zip`)}${item('0.2.91', '93', `${REL}/mac-v0.2.91/Kraki.app.zip`)}</channel></rss>`;
const DOGFOOD = `<rss><channel>${item('0.2.93', '94.35', `${REL}/dogfood-mac/Kraki-94.35.app.zip`)}${item('0.2.92', '94', `${REL}/mac-v0.2.92/Kraki.app.zip`)}</channel></rss>`;
function feeds(channel: 'stable' | 'dogfood'): CheckDeps {
  return {
    fetchLatestTentacle: async () => '0.39.0',
    fetchText: async (url) => (url === MAC_DOGFOOD_APPCAST_URL ? DOGFOOD : url === MAC_APPCAST_MIRROR_URL ? PROD : ''),
    isNewer,
    macChannel: () => channel,
  };
}
const dogfoodMac = { method: 'mac-app' as const, appVersion: '0.2.92-dev.28', appBuild: '93.28', appBundleId: 'chat.kraki.mac' };

describe('Kraki for Mac update channels (builds)', () => {
  it('orders builds as Sparkle does and labels dogfood builds', () => {
    expect(compareBuilds('94.35', '94')).toBeGreaterThan(0);
    expect(compareBuilds('94', '93.28')).toBeGreaterThan(0);
    expect(compareBuilds('94', '94')).toBe(0);
    expect(macVersionLabel('0.2.92', '93.28')).toBe('0.2.92-dev.28');
    expect(macVersionLabel('0.2.92', '94')).toBe('0.2.92');
    // The labels sort like the builds, also for apps that only compare versions.
    expect(isNewer('0.2.92', '0.2.92-dev.28')).toBe(true);
    expect(isNewer('0.2.93-dev.35', '0.2.92')).toBe(true);
    expect(isNewer('0.2.93-dev.36', '0.2.93-dev.35')).toBe(true);
  });
  it('Dogfood channel: a dogfood Mac is offered the newest dogfood build, from dogfood-mac', async () => {
    const r = await checkUpdateStatus(dogfoodMac, '0.39.0-dev.28', feeds('dogfood'), now);
    expect(r).toMatchObject({ installedVia: 'mac-app', current: '0.2.92-dev.28', latest: '0.2.93-dev.35' });
    expect(macAppDownload('0.2.93-dev.35')).toEqual({ tag: 'dogfood-mac', asset: 'Kraki-94.35.app.zip', build: '94.35' });
  });
  it('Stable channel on a dogfood build: offered the formal release with the same version (higher build)', async () => {
    const r = await checkUpdateStatus(dogfoodMac, '0.39.0-dev.28', feeds('stable'), now);
    expect(r?.latest).toBe('0.2.92');
    expect(macAppDownload('0.2.92')).toEqual({ tag: 'mac-v0.2.92', asset: 'Kraki.app.zip', build: '94' });
  });
  it('up to date on the channel: no latest', async () => {
    const r = await checkUpdateStatus({ ...dogfoodMac, appVersion: '0.2.93-dev.35', appBuild: '94.35' }, '0.39.1-dev.35', feeds('dogfood'), now);
    expect(r?.latest).toBeUndefined();
    const f = await checkUpdateStatus({ method: 'mac-app', appVersion: '0.2.92', appBuild: '94' }, '0.39.0', feeds('stable'), now);
    expect(f?.latest).toBeUndefined();
  });
  it('picks the highest build, not the first item', () => {
    const xml = `<rss><channel>${item('0.2.92', '94', `${REL}/mac-v0.2.92/Kraki.app.zip`)}${item('0.2.93', '94.35', `${REL}/dogfood-mac/Kraki-94.35.app.zip`)}</channel></rss>`;
    expect(newestAppcastItem(xml)?.build).toBe('94.35');
  });
  it('downloads only from this repository\'s mac-v* or dogfood-mac releases', () => {
    expect(macAppDownloadFromUrl(`${REL}/dogfood-mac/Kraki-94.35.app.zip`)).toEqual({ tag: 'dogfood-mac', asset: 'Kraki-94.35.app.zip' });
    expect(macAppDownloadFromUrl(`${REL}/v0.39.0/Kraki.app.zip`)).toBeUndefined();
    expect(macAppDownloadFromUrl('https://github.com/evil/kraki/releases/download/dogfood-mac/Kraki-1.app.zip')).toBeUndefined();
    expect(macAppDownloadFromUrl('https://example.com/Kraki.app.zip')).toBeUndefined();
    expect(macAppDownloadFromUrl(`${REL}/dogfood-mac/../x/Kraki.app.zip`)).toBeUndefined();
    expect(macAppDownload('9.9.9')).toEqual({ tag: 'mac-v9.9.9', asset: 'Kraki.app.zip' });
  });
});

const winRelease = (tag: string, over: Partial<GitHubRelease> = {}): GitHubRelease => {
  const v = tag.replace(/^win-v/, '');
  return { tag_name: tag, assets: [{ name: `Kraki-Setup-${v}-x64.exe`, browser_download_url: '' }, { name: 'SHA256SUMS.txt', browser_download_url: '' }], ...over };
};

describe('Kraki for Windows releases', () => {
  it('only formal win-v* releases with their installer count', () => {
    expect(windowsAppReleaseVersion(winRelease('win-v0.1.11'))).toBe('0.1.11');
    expect(windowsAppReleaseVersion(winRelease('win-v0.1.12', { prerelease: true }))).toBeNull();
    expect(windowsAppReleaseVersion(winRelease('win-v0.1.12', { draft: true }))).toBeNull();
    expect(windowsAppReleaseVersion(winRelease('win-v0.1.12', { assets: [] }))).toBeNull();
    expect(windowsAppReleaseVersion(winRelease('v0.39.0'))).toBeNull();
    expect(windowsAppReleaseVersion(winRelease('mac-v0.2.92'))).toBeNull();
  });
  it('reads the version from the kraki.chat download redirect', () => {
    expect(windowsAppVersionFromDownloadUrl('https://github.com/corelli18512/kraki/releases/download/win-v0.1.11/Kraki-Setup-0.1.11-x64.exe')).toBe('0.1.11');
    expect(windowsAppVersionFromDownloadUrl('https://github.com/corelli18512/kraki/releases/download/win-v0.1.11/Kraki-Setup-0.1.10-x64.exe')).toBeNull();
    expect(windowsAppVersionFromDownloadUrl('https://github.com/evil/kraki/releases/download/win-v0.1.11/Kraki-Setup-0.1.11-x64.exe')).toBeNull();
    expect(windowsAppVersionFromDownloadUrl(null)).toBeNull();
  });
  it('the highest release on the first page, else the download redirect', async () => {
    const redirect = async () => 'https://github.com/corelli18512/kraki/releases/download/win-v0.1.9/Kraki-Setup-0.1.9-x64.exe';
    const list = [winRelease('v0.39.0'), winRelease('win-v0.1.10'), winRelease('win-v0.1.12', { prerelease: true }), winRelease('win-v0.1.11')];
    expect(await fetchLatestWindowsAppVersion({ fetchReleases: async () => list, fetchRedirectLocation: redirect })).toBe('0.1.11');
    // Rate limited (HTTP 403) or no win-v* release on the page.
    expect(await fetchLatestWindowsAppVersion({ fetchReleases: async () => { throw new Error('HTTP 403'); }, fetchRedirectLocation: redirect })).toBe('0.1.9');
    expect(await fetchLatestWindowsAppVersion({ fetchReleases: async () => [winRelease('v0.39.0')], fetchRedirectLocation: redirect })).toBe('0.1.9');
    expect(await fetchLatestWindowsAppVersion({ fetchReleases: async () => { throw new Error('x'); }, fetchRedirectLocation: async () => { throw new Error('offline'); } })).toBeNull();
  });
});
