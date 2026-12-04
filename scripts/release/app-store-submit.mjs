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
 *   4. the version is added to a review submission, which is submitted.
 *
 * Environment: APP_STORE_CONNECT_KEY_ID, APP_STORE_CONNECT_ISSUER_ID,
 * APP_STORE_CONNECT_PRIVATE_KEY_BASE64 (the .p8 file, base64), and
 * BUNDLE_ID (default chat.kraki.ios). Nothing secret is printed.
 */

import { createPrivateKey, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';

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
  const submit = args.includes('--submit');
  const buildIdx = args.indexOf('--build');
  const buildNumber = buildIdx >= 0 ? args[buildIdx + 1] : undefined;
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

  const versions = (await api('GET', `/v1/apps/${app.id}/appStoreVersions?filter[platform]=IOS&limit=20`)).data ?? [];
  for (const v of versions.slice(0, 5)) console.log(`  version ${v.attributes.versionString}: ${v.attributes.appStoreState}`);
  let version = versions.find((v) => v.attributes.versionString === appStoreVersion);
  if (version && !EDITABLE.has(version.attributes.appStoreState)) {
    throw new Error(`Version ${appStoreVersion} is ${version.attributes.appStoreState}; not touching it`);
  }

  const builds = (await api('GET', `/v1/builds?filter[app]=${app.id}&filter[preReleaseVersion.version]=${buildVersion}${buildNumber ? `&filter[version]=${buildNumber}` : ''}&sort=-uploadedDate&limit=5`)).data ?? [];
  const build = builds.find((b) => b.attributes.processingState === 'VALID');
  for (const b of builds) console.log(`  build ${buildVersion} (${b.attributes.version}): ${b.attributes.processingState}, expired=${b.attributes.expired}`);
  if (!build) throw new Error(`No processed build ${buildVersion}${buildNumber ? ` (${buildNumber})` : ''} yet`);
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
    const text = whatsNew[loc.attributes.locale] ?? whatsNew['en-US'];
    step(`What's New for ${loc.attributes.locale} (${text.split('\n').length} lines)`);
    if (submit) await api('PATCH', `/v1/appStoreVersionLocalizations/${loc.id}`, { data: { type: 'appStoreVersionLocalizations', id: loc.id, attributes: { whatsNew: text } } });
  }
  if (!version) step(`What's New for every locale of the new version (from ${notesFile})`);

  step(`submit ${appStoreVersion} for review`);
  if (!submit) return;
  const open = (await api('GET', `/v1/reviewSubmissions?filter[app]=${app.id}&filter[platform]=IOS&filter[state]=READY_FOR_REVIEW`)).data?.[0];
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

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => { console.error(`::error::${err.message}`); process.exit(1); });
}
