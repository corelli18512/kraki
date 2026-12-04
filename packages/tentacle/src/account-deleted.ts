/**
 * What this computer does when its Kraki account was deleted (from an app,
 * App Store 5.1.1(v)), or when it was removed from its account (Devices ›
 * Remove): forget the sign-in and this computer's identity so it neither
 * reconnects nor signs up again, and stop starting at login. Sessions
 * stay on disk — they are the user's own files on their own computer; the
 * CLI's "Delete all Kraki data…" removes them.
 */

import { readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getChannelKeyPath, getConfigPath, getKrakiHome } from './config.js';
import { loadManagedBy } from './managed.js';
import { retireCliLaunchdJob } from './daemon.js';
import { disableWindowsAutostart } from './windows-autostart.js';

/** Credentials and identity files removed on account deletion. */
export function accountFiles(): string[] {
  const home = getKrakiHome();
  return [
    getConfigPath(),
    getChannelKeyPath(),
    join(home, 'github-token'),
    join(home, 'device-id'),
  ];
}

export type SignedOutReason = 'account_deleted' | 'device_removed';

/** Why the daemon signed this computer out, for `kraki start` to say. */
export function signedOutReasonPath(): string {
  return join(getKrakiHome(), 'signed-out.json');
}

export function forgetDeletedAccount(reason: SignedOutReason = 'account_deleted'): void {
  for (const path of accountFiles()) {
    try { unlinkSync(path); } catch { /* already gone */ }
  }
  try { rmSync(join(getKrakiHome(), 'keys'), { recursive: true, force: true }); } catch { /* best effort */ }
  try {
    writeFileSync(signedOutReasonPath(), JSON.stringify({ reason, at: new Date().toISOString() }), { mode: 0o600 });
  } catch { /* best effort */ }
}

/** The recorded reason, or null when the daemon didn't sign this computer out. */
export function signedOutReasonIfAny(): SignedOutReason | null {
  try {
    const { reason } = JSON.parse(readFileSync(signedOutReasonPath(), 'utf8')) as { reason?: string };
    return reason === 'device_removed' || reason === 'account_deleted' ? reason : null;
  } catch {
    return null;
  }
}

export function readSignedOutReason(): SignedOutReason {
  try {
    const { reason } = JSON.parse(readFileSync(signedOutReasonPath(), 'utf8')) as { reason?: string };
    return reason === 'device_removed' ? 'device_removed' : 'account_deleted';
  } catch {
    return 'account_deleted';
  }
}

/**
 * Stop starting at login. Kraki for Mac owns its own service and turns it off
 * when it learns about the deletion itself.
 */
export function retireAutostart(): void {
  if (loadManagedBy()) return;
  try {
    if (process.platform === 'darwin') retireCliLaunchdJob();
    if (process.platform === 'win32') disableWindowsAutostart();
  } catch { /* best effort */ }
}
