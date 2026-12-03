import { describe, it, expect } from 'vitest';
import { isMacBrowser, MAC_DOWNLOAD_URL } from './macDownload';

describe('Kraki for Mac download link', () => {
  it('is the site\'s download route, which redirects to the newest DMG (QA w0 P1-3)', () => {
    expect(MAC_DOWNLOAD_URL).toBe('https://kraki.chat/download/mac');
  });

  it('only offers it on a Mac, not an iPad in desktop mode', () => {
    expect(isMacBrowser({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', maxTouchPoints: 0 })).toBe(true);
    expect(isMacBrowser({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', maxTouchPoints: 5 })).toBe(false);
    expect(isMacBrowser({ userAgent: 'Mozilla/5.0 (Windows NT 10.0)', maxTouchPoints: 0 })).toBe(false);
  });
});
