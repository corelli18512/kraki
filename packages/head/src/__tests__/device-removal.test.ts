/**
 * Devices › Remove on a computer (pre-launch QA 2026-12-03, B12): the relay
 * that decides sign-ins remembers the removal, so the computer's daemon is
 * told `device_removed` (and signs out) instead of `unknown_device` (after
 * which daemons sign in again with the credential they keep). A full sign-in
 * on purpose clears it; phones and browsers are only forgotten.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Storage } from '../storage.js';
import { LocalAuthBackend } from '../local-auth-backend.js';
import { OpenAuthProvider } from '../auth.js';
import { isDeviceRejection } from '../edge-auth-cache.js';

const KEY = 'MCowBQYDK2VwAyEAGb9ECWmEzf6FQbrBZ9w7lshQhqowtrbLDFw4rXAxZuE=';

describe('removed computers', () => {
  let storage: Storage;
  let backend: LocalAuthBackend;

  beforeEach(() => {
    storage = new Storage(':memory:');
    const providers = new Map();
    providers.set('open', new OpenAuthProvider());
    backend = new LocalAuthBackend({ storage, authProviders: providers });
    storage.upsertUser('u1', 'priya', 'open');
    storage.upsertDevice('dev_mac', 'u1', 'Priya’s Mac', 'tentacle', 'desktop', KEY);
    storage.upsertDevice('dev_phone', 'u1', 'Phone', 'app', 'ios', KEY);
  });

  afterEach(() => storage.close());

  it('removing a computer remembers it; removing a phone does not', async () => {
    expect(await backend.removeDevice('u1', 'dev_mac')).toBe(true);
    expect(await backend.removeDevice('u1', 'dev_phone')).toBe(true);
    expect(storage.isRemovedDevice('dev_mac')).toBe(true);
    expect(storage.isRemovedDevice('dev_phone')).toBe(false);
    // Another account's removal can't be made for it.
    storage.upsertDevice('dev_other', 'u1', 'Other', 'tentacle', 'desktop', KEY);
    expect(await backend.removeDevice('u2', 'dev_other')).toBe(false);
    expect(storage.isRemovedDevice('dev_other')).toBe(false);
  });

  it('a removed computer is told device_removed at challenge, verify and status checks', async () => {
    await backend.removeDevice('u1', 'dev_mac');
    expect(await backend.startChallenge('dev_mac')).toMatchObject({ ok: false, code: 'device_removed' });
    expect(await backend.verifyChallenge('dev_mac', 'n', 'sig')).toMatchObject({ ok: false, code: 'device_removed' });
    expect(backend.deviceStatuses([{ id: 'dev_mac' }]).statuses.dev_mac).toBe('device_removed');
    // An edge drops its trust and session for it.
    expect(isDeviceRejection('device_removed')).toBe(true);
    // A device it never knew stays unknown_device (lost database, another relay).
    expect(await backend.startChallenge('dev_never')).toMatchObject({ ok: false, code: 'unknown_device' });
  });

  it('a removal made while a sign-in waits for its provider wins (review of #720)', async () => {
    let release!: () => void;
    const slow = {
      name: 'slow',
      authenticate: () => new Promise((resolve) => { release = () => resolve({ ok: true, user: { id: 'u1', login: 'priya', provider: 'slow' } }); }),
    };
    const providers = new Map();
    providers.set('github', slow);
    const slowBackend = new LocalAuthBackend({ storage, authProviders: providers });
    const signIn = slowBackend.authenticate(
      { method: 'github_token', token: 't' } as never,
      { name: 'Priya’s Mac', role: 'tentacle', kind: 'desktop', deviceId: 'dev_mac', publicKey: KEY },
    );
    await new Promise((r) => setTimeout(r, 10));
    await backend.removeDevice('u1', 'dev_mac');
    release();
    expect(await signIn).toMatchObject({ ok: false, code: 'device_removed' });
    expect(storage.getDevice('dev_mac')).toBeFalsy();
    expect(storage.isRemovedDevice('dev_mac')).toBe(true);
    expect(storage.getUser('u1')?.username).toBe('priya');
  });

  it('an account deleted while a sign-in waits for its provider stays deleted (review of #720)', async () => {
    let release!: () => void;
    const providers = new Map();
    providers.set('github', {
      name: 'slow',
      authenticate: () => new Promise((resolve) => { release = () => resolve({ ok: true, user: { id: 'u1', login: 'priya', provider: 'slow' } }); }),
    });
    const slowBackend = new LocalAuthBackend({ storage, authProviders: providers });
    const signIn = slowBackend.authenticate(
      { method: 'github_token', token: 't' } as never,
      { name: 'Priya’s Mac', role: 'tentacle', kind: 'desktop', deviceId: 'dev_mac', publicKey: KEY },
    );
    await new Promise((r) => setTimeout(r, 10));
    storage.deleteUser('u1');
    release();
    expect(await signIn).toMatchObject({ ok: false, code: 'account_deleted' });
    expect(storage.getDevice('dev_mac')).toBeFalsy();
    expect(storage.getUser('u1')).toBeFalsy();
  });

  it('signing in again with the account credential clears the removal', async () => {
    await backend.removeDevice('u1', 'dev_mac');
    const result = await backend.authenticate(
      { method: 'open' },
      { name: 'Priya’s Mac', role: 'tentacle', kind: 'desktop', deviceId: 'dev_mac', publicKey: KEY },
    );
    expect(result.ok).toBe(true);
    expect(storage.isRemovedDevice('dev_mac')).toBe(false);
    expect((await backend.startChallenge('dev_mac')).ok).toBe(true);
  });

  it('deleting the account turns its removal records into account-deleted ones; old ones are swept', async () => {
    await backend.removeDevice('u1', 'dev_mac');
    storage.deleteUser('u1');
    expect(storage.isRemovedDevice('dev_mac')).toBe(false);
    // The removed laptop must learn the account is gone, not sign it up again.
    expect(storage.isDeletedDevice('dev_mac')).toBe(true);
    expect(await backend.startChallenge('dev_mac')).toMatchObject({ ok: false, code: 'account_deleted' });
    expect(await backend.authenticate(
      { method: 'open' },
      { name: 'Priya’s Mac', role: 'tentacle', kind: 'desktop', deviceId: 'dev_mac', publicKey: KEY },
    )).toMatchObject({ ok: false, code: 'account_deleted' });

    storage.markDeviceRemoved('dev_old', 'u9');
    (storage as unknown as { db: { prepare(sql: string): { run(...a: unknown[]): void } } }).db
      .prepare("UPDATE removed_devices SET removed_at = datetime('now', '-400 days') WHERE device_id = ?").run('dev_old');
    storage.markDeviceRemoved('dev_new', 'u9');
    expect(storage.sweepRemovedDevices()).toBe(1);
    expect(storage.isRemovedDevice('dev_old')).toBe(false);
    expect(storage.isRemovedDevice('dev_new')).toBe(true);
  });
});
