import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { forgetDeletedAccount, readSignedOutReason, signedOutReasonIfAny } from '../account-deleted.js';
import { saveConfig } from '../config.js';

describe('forgetDeletedAccount', () => {
  let home: string;
  const previous = process.env.KRAKI_HOME;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'kraki-deleted-'));
    process.env.KRAKI_HOME = home;
  });

  afterEach(() => {
    if (previous === undefined) delete process.env.KRAKI_HOME; else process.env.KRAKI_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  });

  it('removes sign-in and identity but keeps sessions', () => {
    for (const name of ['config.json', 'channel.key', 'github-token', 'device-id']) writeFileSync(join(home, name), 'x');
    mkdirSync(join(home, 'keys'));
    writeFileSync(join(home, 'keys', 'private.pem'), 'x');
    mkdirSync(join(home, 'sessions', 's1'), { recursive: true });
    writeFileSync(join(home, 'sessions', 's1', 'messages.jsonl'), '{}\n');

    forgetDeletedAccount();

    for (const name of ['config.json', 'channel.key', 'github-token', 'device-id', 'keys']) {
      expect(existsSync(join(home, name))).toBe(false);
    }
    expect(existsSync(join(home, 'sessions', 's1', 'messages.jsonl'))).toBe(true);
  });

  it('records why, so `kraki start` says "removed from your account" or "account deleted" (B12)', () => {
    expect(readSignedOutReason()).toBe('account_deleted');
    writeFileSync(join(home, 'config.json'), 'x');
    forgetDeletedAccount('device_removed');
    expect(existsSync(join(home, 'config.json'))).toBe(false);
    expect(readSignedOutReason()).toBe('device_removed');
    forgetDeletedAccount();
    expect(readSignedOutReason()).toBe('account_deleted');
    // Set up again: the reason no longer applies (review of #720).
    expect(signedOutReasonIfAny()).toBe('account_deleted');
    saveConfig({ relay: 'wss://relay.kraki.chat', authMethod: 'github_token', device: { name: 'Mac', id: 'dev_new' } } as never);
    expect(signedOutReasonIfAny()).toBeNull();
  });

  it('is fine when nothing is there', () => {
    expect(() => forgetDeletedAccount()).not.toThrow();
  });
});
