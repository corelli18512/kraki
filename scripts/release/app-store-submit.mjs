#!/usr/bin/env node
/**
 * Submit a TestFlight build of Kraki for iPhone to App Review, through the
 * App Store Connect API (the same API key ios-testflight.yml uploads with).
 *
 *   node scripts/release/app-store-submit.mjs <app-store-version> <build-version> [--build <number>] [--submit]
 *
 * Without --submit it only reads and prints what it would do. With --submit:
 *   1. the App Store version (e.g. 1.0.2) is created if it doesn't exist; an
 *      existing one is used only while editable (PREPARE_FOR_SUBMISSION or
 *      rejected), never while in review or on sale;
 *   2. the build (CFBundleShortVersionString <build-version>, newest
 *      processed build unless --build) is attached;
 *   3. "What's New" is set from release-notes/app-store-<version>.md
 *      (`## en-US`, `## zh-Hans`, … sections, one per App Store locale);
 *   4. the version is added to a review submission, which is submitted. An
 *      open draft submission that already holds other items is refused (it
 *      would send them to review too).
 *
 * A failure part-way (Apple refuses the submission) can leave the version
 * "Ready for Review" with the build attached; finish or undo that in App
 * Store Connect. Resubmitting a rejected version is for the web UI.
 *
 * Environment: APP_STORE_CONNECT_KEY_ID, APP_STORE_CONNECT_ISSUER_ID,
 * APP_STORE_CONNECT_PRIVATE_KEY_BASE64 (the .p8 file, base64), and
 * BUNDLE_ID (default chat.kraki.ios). Nothing secret is printed.
 */

import { createPrivateKey, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const API = 'https://api.appstoreconnect.apple.com';
const EDITABLE = new Set(['PREPARE_FOR_SUBMISSION', 'DEVELOPER_REJECTED', 'REJECTED', 'METADATA_REJECTED', 'INVALID_BINARY']);

export function parseWhatsNew(markdown) {
  const out = {};
  let locale = null;
  for (const line of markdown.split('\n')) {
    const m = line.match(/^##\s+([A-Za-z]{2,3}(?:-[A-Za-z0-9]+)*)\s*$/);
    if (m) { locale = m[1]; out[locale] = []; continue; }
    if (locale) out[locale].push(line);
  }
  return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, v.join('\n').trim()]).filter(([, v]) => v));
}

function b64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function token(keyId, issuer, pem) {
  const header = b64url(JSON.stringify({ alg: 'ES256', kid: keyId, typ: 'JWT' }));
  const now = Math.floor(Date.now() / 1000);
  const payload = b64url(JSON.stringify({ iss: issuer, iat: now, exp: now + 15 * 60, aud: 'appstoreconnect-v1' }));
  const signature = sign('sha256', Buffer.from(`${header}.${payload}`), { key: createPrivateKey(pem), dsaEncoding: 'ieee-p1363' });
  return `${header}.${payload}.${b64url(signature)}`;
}

async function main() {
  const args = process.argv.slice(2);
  const submit = args.filter((a, i) => a === '--submit' && args[i - 1] !== '--build').length > 0;
  const buildIdx = args.indexOf('--build');
  const buildNumber = buildIdx >= 0 ? args[buildIdx + 1] : undefined;
  if (buildIdx >= 0 && !/^\d+(\.\d+)*$/.test(buildNumber ?? '')) {
    console.error(`--build needs a build number, got ${JSON.stringify(buildNumber)}`);
    process.exit(2);
  }
  const [appStoreVersion, buildVersion] = args.filter((a, i) => !a.startsWith('--') && (buildIdx < 0 || i !== buildIdx + 1));
  if (!/^\d+\.\d+(\.\d+)?$/.test(appStoreVersion ?? '') || !/^\d+\.\d+\.\d+$/.test(buildVersion ?? '')) {
    console.error('Usage: app-store-submit.mjs <app-store-version> <build-version> [--build <number>] [--submit]');
    process.exit(2);
  }
  const { APP_STORE_CONNECT_KEY_ID: keyId, APP_STORE_CONNECT_ISSUER_ID: issuer, APP_STORE_CONNECT_PRIVATE_KEY_BASE64: keyB64 } = process.env;
  if (!keyId || !issuer || !keyB64) throw new Error('App Store Connect credentials are missing');
  const pem = Buffer.from(keyB64, 'base64').toString('utf8');
  const bundleId = process.env.BUNDLE_ID || 'chat.kraki.ios';
  const notesFile = `release-notes/app-store-${appStoreVersion}.md`;
  const whatsNew = parseWhatsNew(readFileSync(notesFile, 'utf8'));
  if (!whatsNew['en-US']) throw new Error(`${notesFile} has no "## en-US" section`);

  async function api(method, path, body) {
    const res = await fetch(API + path, {
      method,
      headers: { Authorization: `Bearer ${token(keyId, issuer, pem)}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${path.split('?')[0]} → ${res.status}: ${text.slice(0, 800)}`);
    return text ? JSON.parse(text) : {};
  }
  const step = (s) => console.log(`${submit ? '' : '[dry run] '}${s}`);

  const app = (await api('GET', `/v1/apps?filter[bundleId]=${encodeURIComponent(bundleId)}`)).data?.[0];
  if (!app) throw new Error(`No app for ${bundleId}`);
  console.log(`App ${app.attributes.name} (${app.id})`);

  // appVersionState replaces the deprecated appStoreState (API 3.7).
  const state = (v) => v.attributes.appVersionState ?? v.attributes.appStoreState;
  const recent = (await api('GET', `/v1/apps/${app.id}/appStoreVersions?filter[platform]=IOS&limit=5`)).data ?? [];
  for (const v of recent) console.log(`  version ${v.attributes.versionString}: ${state(v)}`);
  let version = (await api('GET', `/v1/apps/${app.id}/appStoreVersions?filter[platform]=IOS&filter[versionString]=${encodeURIComponent(appStoreVersion)}`)).data?.[0];
  if (version && !EDITABLE.has(state(version))) {
    throw new Error(`Version ${appStoreVersion} is ${state(version)}; not touching it`);
  }

  const builds = (await api('GET', `/v1/builds?filter[app]=${app.id}&filter[preReleaseVersion.platform]=IOS&filter[preReleaseVersion.version]=${encodeURIComponent(buildVersion)}${buildNumber ? `&filter[version]=${encodeURIComponent(buildNumber)}` : ''}&sort=-uploadedDate&limit=5`)).data ?? [];
  for (const b of builds) console.log(`  build ${buildVersion} (${b.attributes.version}): ${b.attributes.processingState}, expired=${b.attributes.expired}`);
  if (builds[0] && builds[0].attributes.processingState !== 'VALID' && !buildNumber) {
    throw new Error(`The newest build ${buildVersion} (${builds[0].attributes.version}) is ${builds[0].attributes.processingState}; wait for it or pass --build`);
  }
  const build = builds.find((b) => b.attributes.processingState === 'VALID');
  if (!build) throw new Error(`No processed build ${buildVersion}${buildNumber ? ` (${buildNumber})` : ''} yet`);
  console.log(`Using build ${buildVersion} (${build.attributes.version})`);

  // Checked before any write: an open draft that already holds something
  // else would send it to review too.
  const open = (await api('GET', `/v1/reviewSubmissions?filter[app]=${app.id}&filter[platform]=IOS&filter[state]=READY_FOR_REVIEW`)).data?.[0];
  if (open) {
    const items = (await api('GET', `/v1/reviewSubmissions/${open.id}/items?limit=50`)).data ?? [];
    console.log(`Open draft review submission ${open.id} with ${items.length} item(s)`);
    if (items.length) throw new Error('An open review submission already holds items; submit or clear it in App Store Connect first');
  }

  if (build.attributes.expired) throw new Error(`Build ${build.attributes.version} has expired`);

  if (!version) {
    step(`create App Store version ${appStoreVersion}`);
    if (submit) {
      version = (await api('POST', '/v1/appStoreVersions', {
        data: { type: 'appStoreVersions', attributes: { platform: 'IOS', versionString: appStoreVersion }, relationships: { app: { data: { type: 'apps', id: app.id } } } },
      })).data;
    }
  } else {
    console.log(`Version ${appStoreVersion} exists (${version.attributes.appStoreState})`);
  }

  step(`attach build ${buildVersion} (${build.attributes.version}) to ${appStoreVersion}`);
  if (submit) await api('PATCH', `/v1/appStoreVersions/${version.id}/relationships/build`, { data: { type: 'builds', id: build.id } });

  const locs = version ? (await api('GET', `/v1/appStoreVersions/${version.id}/appStoreVersionLocalizations?limit=50`)).data ?? [] : [];
  for (const loc of locs) {
    const own = whatsNew[loc.attributes.locale];
    const text = own ?? whatsNew['en-US'];
    step(`What's New for ${loc.attributes.locale} (${text.split('\n').length} lines${own ? '' : ', en-US fallback'})`);
    if (submit) await api('PATCH', `/v1/appStoreVersionLocalizations/${loc.id}`, { data: { type: 'appStoreVersionLocalizations', id: loc.id, attributes: { whatsNew: text } } });
  }
  for (const locale of Object.keys(whatsNew)) {
    if (locs.length && !locs.some((l) => l.attributes.locale === locale)) console.log(`::warning::${notesFile} has "## ${locale}", which this version doesn't have`);
  }
  if (!version) step(`What's New for every locale of the new version (from ${notesFile})`);

  step(`submit ${appStoreVersion} for review`);
  if (!submit) return;
  const submission = open ?? (await api('POST', '/v1/reviewSubmissions', {
    data: { type: 'reviewSubmissions', attributes: { platform: 'IOS' }, relationships: { app: { data: { type: 'apps', id: app.id } } } },
  })).data;
  await api('POST', '/v1/reviewSubmissionItems', {
    data: { type: 'reviewSubmissionItems', relationships: {
      reviewSubmission: { data: { type: 'reviewSubmissions', id: submission.id } },
      appStoreVersion: { data: { type: 'appStoreVersions', id: version.id } },
    } },
  });
  const done = (await api('PATCH', `/v1/reviewSubmissions/${submission.id}`, {
    data: { type: 'reviewSubmissions', id: submission.id, attributes: { submitted: true } },
  })).data;
  console.log(`Submitted: review submission ${done.id}, state ${done.attributes.state}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => { console.error(`::error::${err.message}`); process.exit(1); });
}
