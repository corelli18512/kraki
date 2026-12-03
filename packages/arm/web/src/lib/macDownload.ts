/**
 * Kraki for Mac's download, as the site, README and docs link it: the route
 * redirects to the newest published DMG. GitHub's release search listed old
 * releases instead of the current one (QA w0 P1-3), and api.github.com is
 * unreachable in China (K-324).
 */
export const MAC_DOWNLOAD_URL = 'https://kraki.chat/download/mac';

/** A Mac browser (not iPhone/iPad, which also report "Macintosh" when desktop-mode). */
export function isMacBrowser(nav: Pick<Navigator, 'userAgent' | 'maxTouchPoints'> = navigator): boolean {
  return /Macintosh/.test(nav.userAgent) && (nav.maxTouchPoints ?? 0) < 2;
}
