import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { parseWhatsNew } from './app-store-submit.mjs';

test('What\'s New sections per App Store locale', () => {
  const md = '# Kraki 1.0.2\n\nintro ignored\n\n## en-US\n- One\n- Two\n\n## zh-Hans\n- 一\n';
  assert.deepEqual(parseWhatsNew(md), { 'en-US': '- One\n- Two', 'zh-Hans': '- 一' });
});

test('every App Store notes file has an en-US section within Apple\'s 4000 characters', () => {
  for (const f of readdirSync(new URL('../../release-notes/', import.meta.url)).filter((n) => n.startsWith('app-store-'))) {
    const notes = parseWhatsNew(readFileSync(new URL(`../../release-notes/${f}`, import.meta.url), 'utf8'));
    assert.ok(notes['en-US'], f);
    for (const [locale, text] of Object.entries(notes)) assert.ok(text.length <= 4000, `${f} ${locale}`);
  }
});
