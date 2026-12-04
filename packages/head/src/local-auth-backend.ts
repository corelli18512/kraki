/**
 * Local auth backend — validates credentials using local auth providers and Storage.
 * Used when head runs in standalone mode (no remote account service).
 */

import { randomBytes } from 'crypto';
import { importPublicKey, verifyChallenge as verifyChallengeSignature } from '@kraki/crypto';
import { ChallengeNonces } from './challenge-nonce.js';
import { keyFingerprint } from './edge-auth-cache.js';
import { v4 as uuid } from 'uuid';
import type { AuthMethod, DeviceInfo, DeviceSummary } from '@kraki/protocol';
import { deviceSummary } from './device-summary.js';
import type { AuthBackend, AuthOutcome, AuthResult, ChallengeOutcome, AuthInfoConfig } from './auth-backend.js';
import type { AuthProvider, AuthUser } from './auth.js';
import { GitHubAuthProvider } from './auth.js';
import type { Storage, StoredUser } from './storage.js';
import type { PushManager } from './push/index.js';
import { authLogField, getLogger } from './logger.js';
import { DEFAULT_SIGNUP_REGION, suggestRegionForIp } from './ip-geo.js';
import { TEST_ACCOUNT_PROVIDER } from './test-accounts.js';

export interface LocalAuthBackendOptions {
  storage: Storage;
  authProviders: Map<string, AuthProvider>;
  pairingEnabled?: boolean;
  pairingTtl?: number;
  pushManager?: PushManager;
  /** This head's region (e.g., 'us', 'china'). If set, region checks are enforced. */
  region?: string;
  /** Map of region name → relay URL for wrong_region redirects. */
  regionUrls?: Record<string, string>;
  /** Region for new accounts from countries outside the IP-geo table
   *  (DEFAULT_SIGNUP_REGION). Default `us`. */
  defaultSignupRegion?: string;
}

export type TestLoginOutcome =
  | { ok: true; userId: string; login: string; region: string; relayUrl: string; pairingToken: string; expiresIn: number }
  | { ok: false; code: string; message: string };

export interface RegionDirectoryEntry {
  code: string;
  relayUrl: string;
  displayName?: string;
}

export type LoginResolveOutcome =
  | {
    ok: true;
    registered: boolean;
    needsRegionSelection: boolean;
    user: {
      id: string;
      login: string;
      provider: string;
      email?: string;
      preferences?: Record<string, unknown>;
      region?: string;
    };
    region?: string;
    relayUrl?: string;
    suggestedRegion?: string;
    regions: RegionDirectoryEntry[];
  }
  | { ok: false; code: string; message: string };

export type EdgeJoinOutcome =
  | { ok: true; region: string; relayUrl: string; displayName?: string; serviceKey: string }
  | { ok: false; code: string; message: string };

/** How long a challenge nonce from startChallenge may be answered. Head
 *  closes a socket that has not authenticated after 15 s, so this is ample. */
const CHALLENGE_NONCE_TTL_MS = 60_000;

/** Unused pairing tokens a user may hold at once. Each is one `kraki pair`
 *  (or setup) QR code; creating another beyond this voids the oldest. */
const MAX_PAIRING_TOKENS_PER_USER = 5;

/** Devices › Remove on a computer. Not retryable: the computer signs out
 *  (Tentacle) instead of signing in again with the credential it keeps. */
export const DEVICE_REMOVED = {
  ok: false as const,
  code: 'device_removed',
  message: 'This computer was removed from your Kraki account. Run `kraki` to sign in again (update Kraki first if it says this again).',
};

/** Auth answer for a device of a deleted account: clients sign out and stop
 *  reconnecting instead of re-creating the account. */
const ACCOUNT_DELETED = {
  ok: false as const,
  code: 'account_deleted',
  message: 'This Kraki account was deleted.',
};

/** Renewals (`deviceStatuses`) one status request may ask for. */
export const MAX_RENEWALS_PER_REQUEST = 25;
/** Renewal results of one status request stop past this size (each answer
 *  carries the account's device list, ~1 KB per device). */
export const MAX_RENEWAL_BYTES = 64 * 1024;

const PAIRING_DISABLED = {
  ok: false as const,
  code: 'pairing_disabled',
  message: 'Pairing is disabled.',
};

export class LocalAuthBackend implements AuthBackend {
  private storage: Storage;
  private authProviders: Map<string, AuthProvider>;
  private pairingEnabled: boolean;
  private pairingTtl: number;
  private pushManager?: PushManager;
  private region?: string;
  private regionUrls: Record<string, string>;
  private defaultSignupRegion: string;
  private pairingTokens = new Map<string, { userId: string; expiresAt: number }>();
  /** Challenge nonces issued by startChallenge: verifyChallenge only accepts
   *  one of these, for its device, once. Issuing stores nothing, so other
   *  people's challenge starts cannot void a device's pending nonce. */
  private challengeNonces = new ChallengeNonces(CHALLENGE_NONCE_TTL_MS);

  constructor(options: LocalAuthBackendOptions) {
    this.storage = options.storage;
    this.authProviders = options.authProviders;
    this.pairingEnabled = options.pairingEnabled ?? true;
    this.pairingTtl = options.pairingTtl ?? 300;
    this.pushManager = options.pushManager;
    this.region = options.region;
    this.regionUrls = options.regionUrls ?? {};
    this.defaultSignupRegion = options.defaultSignupRegion ?? DEFAULT_SIGNUP_REGION;
  }

  async authenticate(
    auth: AuthMethod,
    device: DeviceInfo,
    headRegion?: string,
    clientIp?: string,
    remoteClient?: boolean,
  ): Promise<AuthOutcome> {
    const logger = getLogger();

    if (device.deviceId && this.storage.isDeletedDevice(device.deviceId)) return ACCOUNT_DELETED;

    if (auth.method === 'pairing') {
      return this.handlePairingAuth(auth.token, device, headRegion, clientIp);
    }

    if (auth.method === 'challenge') {
      return { ok: false, code: 'unknown_auth_method', message: 'Use startChallenge/verifyChallenge for challenge auth' };
    }

    // A removal made while this sign-in waits for its provider (GitHub) must
    // win over it; one made before is what a sign-in on purpose undoes.
    const removedBefore = device.deviceId !== undefined && this.storage.isRemovedDevice(device.deviceId);
    const resolved = await this.resolveAuthUser(auth, clientIp, remoteClient);
    if (this.isAuthError(resolved)) {
      logger.warn('Auth rejected', { method: authLogField(auth.method), ip: authLogField(clientIp), reason: authLogField(resolved.message) });
      return resolved;
    }

    return this.completeAuth(resolved, device, auth.method, headRegion, clientIp, removedBefore);
  }

  async startChallenge(
    deviceId: string,
    _encryptionKey?: string,
    headRegion?: string,
  ): Promise<ChallengeOutcome> {
    if (this.storage.isDeletedDevice(deviceId)) return ACCOUNT_DELETED;
    const device = this.storage.getDevice(deviceId);
    if (!device && this.storage.isRemovedDevice(deviceId)) return DEVICE_REMOVED;
    if (!device || !device.publicKey) {
      return { ok: false, code: 'unknown_device', message: 'Unknown device' };
    }

    // Region check: look up the user for this device
    const regionCheck = this.checkRegion(device.userId, headRegion);
    if (regionCheck) return regionCheck;

    return { ok: true, nonce: this.challengeNonces.issue(deviceId), userId: device.userId, deviceId };
  }

  async verifyChallenge(
    deviceId: string,
    nonce: string,
    signature: string,
    encryptionKey?: string,
    headRegion?: string,
  ): Promise<AuthOutcome> {
    const logger = getLogger();
    if (this.storage.isDeletedDevice(deviceId)) return ACCOUNT_DELETED;
    const device = this.storage.getDevice(deviceId);
    if (!device && this.storage.isRemovedDevice(deviceId)) return DEVICE_REMOVED;
    if (!device || !device.publicKey) {
      return { ok: false, code: 'device_not_found', message: 'Device not found' };
    }

    if (this.challengeNonces.check(nonce, deviceId) !== 'valid') {
      // Not issued here (or for another device), already used or expired. Retryable on purpose:
      // clients wipe their pairing on `invalid_signature`, and a nonce lost
      // to a restart of this process must only cost a reconnect.
      logger.warn('Challenge-response auth with an unknown nonce', { deviceId });
      return { ok: false, code: 'service_unavailable', message: 'Challenge expired, please retry' };
    }

    const publicKeyPem = importPublicKey(device.publicKey);
    const valid = verifyChallengeSignature(nonce, signature, publicKeyPem);
    if (!valid) {
      // Which keys were involved, without the keys: a client that signed with
      // a different key than it registered (e.g. process-local keys swapped
      // in mid-handshake) shows a presented encryption key differing too.
      logger.warn('Challenge-response auth failed', {
        deviceId,
        signingKeyFp: keyFingerprint(device.publicKey),
        storedEncryptionKeyFp: device.encryptionKey ? keyFingerprint(device.encryptionKey) : undefined,
        presentedEncryptionKeyFp: encryptionKey ? keyFingerprint(encryptionKey) : undefined,
        nonceFp: keyFingerprint(nonce).slice(0, 12),
        signatureLength: signature.length,
        headRegion,
      });
      return { ok: false, code: 'invalid_signature', message: 'Invalid signature' };
    }
    // Single use from here on (nothing above awaited, so no second answer
    // to this nonce got past the check meanwhile).
    this.challengeNonces.accept(nonce);

    // Update encryption key if provided
    const updatedKey = encryptionKey ?? device.encryptionKey ?? undefined;
    // The device's own name, not `name` (which is a custom name when set).
    this.storage.upsertDevice(
      deviceId, device.userId, device.reportedName, device.role,
      device.kind ?? undefined, device.publicKey ?? undefined, updatedKey,
    );

    const user = this.storage.getUser(device.userId);
    if (!user) {
      return { ok: false, code: 'user_not_found', message: 'User not found' };
    }

    // Region check
    const regionCheck = this.checkRegion(user.userId, headRegion);
    if (regionCheck) return regionCheck;

    return this.challengeResult(user, deviceId);
  }

  /** What a verified challenge answers (also an edge's renewal, see deviceStatuses). */
  private challengeResult(user: StoredUser, deviceId: string): AuthResult {
    return {
      ok: true,
      userId: user.userId,
      deviceId,
      authMethod: 'challenge',
      user: {
        id: user.userId,
        login: user.username,
        provider: user.provider,
        email: user.email,
        preferences: user.preferences,
        region: user.region,
      },
      devices: this.getDeviceSummaries(user.userId),
      githubClientId: this.getGitHubClientId(),
      vapidPublicKey: this.getVapidPublicKey(),
    };
  }

  createPairingToken(userId: string): { token: string; expiresIn: number } {
    // Keep at most MAX_PAIRING_TOKENS_PER_USER outstanding: drop the oldest
    // (the Map keeps insertion order).
    const outstanding = [...this.pairingTokens].filter(([, data]) => data.userId === userId);
    for (const [old] of outstanding.slice(0, Math.max(0, outstanding.length - MAX_PAIRING_TOKENS_PER_USER + 1))) {
      this.pairingTokens.delete(old);
    }
    const token = `pt_${randomBytes(32).toString('hex')}`;
    this.pairingTokens.set(token, {
      userId,
      expiresAt: Date.now() + this.pairingTtl * 1000,
    });
    return { token, expiresIn: this.pairingTtl };
  }

  /** Delete the account and everything stored for it. Returns its device ids. */
  async deleteAccount(userId: string): Promise<string[]> {
    return this.storage.deleteUser(userId);
  }

  async renameDevice(userId: string, deviceId: string, displayName: string | null): Promise<boolean> {
    const device = this.storage.getDevice(deviceId);
    if (!device || device.userId !== userId) return false;
    return this.storage.setDeviceDisplayName(deviceId, displayName);
  }

  /**
   * Whether each device may still sign in at `headRegion`: `ok`,
   * `unknown_device` (removed, or no signing key), `account_deleted`,
   * `wrong_region` (with `redirects[id]`), or `key_changed` (the edge holds
   * another account or signing key for it than this service). Edges that
   * accept known devices locally (EdgeAuthCache) poll this for revocations.
   *
   * A device asked with `renew: true`, its account and its key fingerprint
   * that is `ok` also gets `results[id]`: what a verified challenge of it
   * would answer now, so the edge's copy stays fresh without a sign-in.
   * Unlike a sign-in it changes nothing here (no last_seen, no key update).
   * At most MAX_RENEWALS_PER_REQUEST, and results stop once they pass
   * MAX_RENEWAL_BYTES (at least one is answered); the rest are asked again
   * at the next poll. `results` is absent when no device asked to renew.
   * Null-prototype maps: device ids are caller-supplied.
   */
  deviceStatuses(
    devices: Array<{ id: string; userId?: string; keyFingerprint?: string; renew?: boolean }>,
    headRegion?: string,
  ): { statuses: Record<string, string>; redirects: Record<string, string>; results?: Record<string, AuthResult> } {
    const statuses: Record<string, string> = Object.create(null);
    const redirects: Record<string, string> = Object.create(null);
    const results: Record<string, AuthResult> = Object.create(null);
    let renewAsked = false;
    let renewals = 0;
    let renewalBytes = 0;
    for (const { id, userId, keyFingerprint: fingerprint, renew } of devices) {
      if (renew === true) renewAsked = true;
      if (this.storage.isDeletedDevice(id)) { statuses[id] = 'account_deleted'; continue; }
      const device = this.storage.getDevice(id);
      if (!device && this.storage.isRemovedDevice(id)) { statuses[id] = 'device_removed'; continue; }
      if (!device || !device.publicKey) { statuses[id] = 'unknown_device'; continue; }
      // Same id, another account: for the edge's copy this device is gone.
      if (userId !== undefined && userId !== device.userId) { statuses[id] = 'unknown_device'; continue; }
      if (fingerprint !== undefined && fingerprint !== keyFingerprint(device.publicKey)) {
        statuses[id] = 'key_changed';
        continue;
      }
      const region = this.checkRegion(device.userId, headRegion);
      if (region) {
        statuses[id] = 'wrong_region';
        if (region.redirect) redirects[id] = region.redirect;
        continue;
      }
      statuses[id] = 'ok';
      // Only for exactly the account and key the edge holds.
      if (renew !== true || userId === undefined || fingerprint === undefined) continue;
      if (++renewals > MAX_RENEWALS_PER_REQUEST || renewalBytes >= MAX_RENEWAL_BYTES) continue;
      const user = this.storage.getUser(device.userId);
      if (!user) continue;
      results[id] = this.challengeResult(user, id);
      renewalBytes += Buffer.byteLength(JSON.stringify(results[id]));
    }
    return renewAsked ? { statuses, redirects, results } : { statuses, redirects };
  }

  async removeDevice(userId: string, deviceId: string): Promise<boolean> {
    const device = this.storage.getDevice(deviceId);
    if (!device || device.userId !== userId) return false;
    this.storage.deleteDevice(deviceId);
    this.storage.deletePushTokensForDevice(deviceId);
    if (device.role === 'tentacle') this.storage.markDeviceRemoved(deviceId, userId);
    return true;
  }

  async requestPairingToken(
    token: string,
    ip?: string,
    remoteClient?: boolean,
  ): Promise<{ ok: true; userId: string; pairingToken: string; expiresIn: number } | { ok: false; code: string; message: string }> {
    // Try all providers; but the open shared key (sent by `kraki pair` on an
    // open computer) only to the open provider, never to GitHub.
    // Test accounts likewise only see their own tokens.
    const owner = [...this.authProviders.values()].find((provider) => provider.isOwnSecret?.(token));
    let unavailable: string | undefined;
    // Each provider's own reason ("Invalid API key", the keyless-remote
    // refusal, …): the generic line alone said nothing about what to fix.
    const reasons: string[] = [];
    const candidates = owner ? [owner] : [...this.authProviders.values()].filter((p) => p.name !== TEST_ACCOUNT_PROVIDER);
    for (const provider of candidates) {
      const result = await provider.authenticate({ token, ip, remoteClient });
      if (!result.ok && result.retryable) unavailable = result.message;
      if (!result.ok && !reasons.includes(result.message)) reasons.push(result.message);
      if (result.ok) {
        const unavailableRegion = this.checkPinnedRegion(result.user);
        if (unavailableRegion) return unavailableRegion;
        this.storage.upsertUser(result.user.id, result.user.login, result.user.provider, result.user.email, result.user.region);
        const pairing = this.createPairingToken(result.user.id);
        return { ok: true, userId: result.user.id, pairingToken: pairing.token, expiresIn: pairing.expiresIn };
      }
    }
    if (unavailable) return { ok: false, code: 'service_unavailable', message: unavailable };
    const message = reasons.length === 1 ? reasons[0]
      : reasons.length > 1 ? `No auth provider accepted the token (${reasons.join('; ')})`
      : 'No auth provider accepted the token';
    return { ok: false, code: 'auth_rejected', message };
  }

  get testAccountsEnabled(): boolean {
    return this.authProviders.has(TEST_ACCOUNT_PROVIDER);
  }

  /**
   * Operator test account sign-in (POST /api/test-login): checks the token
   * against TEST_ACCOUNTS only and returns a one-time pairing token for the
   * account, which keeps the region it was configured with on first use.
   */
  async createTestLoginPairing(token: string, ip?: string): Promise<TestLoginOutcome> {
    const provider = this.authProviders.get(TEST_ACCOUNT_PROVIDER);
    if (!provider) return { ok: false, code: 'not_found', message: 'Not found' };
    // The link's pairing token could never be used.
    if (!this.pairingEnabled) return PAIRING_DISABLED;
    const result = await provider.authenticate({ token, ip });
    if (!result.ok) return { ok: false, code: 'auth_rejected', message: result.message };
    const unavailableRegion = this.checkPinnedRegion(result.user);
    if (unavailableRegion) return unavailableRegion;
    const { id, login, provider: providerName, email, region: configuredRegion } = result.user;
    const user = this.storage.upsertUser(id, login, providerName, email, configuredRegion);
    const region = user.region ?? configuredRegion!;
    if (!user.region) this.storage.setUserRegion(id, region);
    const relayUrl = this.getRelayUrlForRegion(region);
    if (!relayUrl) return { ok: false, code: 'auth_rejected', message: `Region '${region}' has no relay URL` };
    const pairing = this.createPairingToken(id);
    return { ok: true, userId: id, login, region, relayUrl, pairingToken: pairing.token, expiresIn: pairing.expiresIn };
  }

  getAuthInfo(): AuthInfoConfig {
    const methods: string[] = [];
    if (this.authProviders.has('github')) {
      methods.push('github_token');
      const ghProvider = this.findGitHubProvider();
      if (ghProvider?.oauthConfigured) methods.push('github_oauth');
    }
    if (this.authProviders.has('apikey')) methods.push('apikey');
    if (this.authProviders.has('open')) methods.push('open');
    if (this.pairingEnabled) methods.push('pairing');
    methods.push('challenge');
    return {
      methods,
      githubClientId: this.getGitHubClientId(),
      vapidPublicKey: this.getVapidPublicKey(),
    };
  }

  async resolveLogin(auth: AuthMethod, preferredRegion?: string, clientIp?: string): Promise<LoginResolveOutcome> {
    if (auth.method === 'pairing' || auth.method === 'challenge') {
      return { ok: false, code: 'unsupported_auth_method', message: `${auth.method} cannot be used for login-first routing` };
    }

    const resolved = await this.resolveAuthUser(auth, clientIp);
    if (this.isAuthError(resolved)) return resolved;

    const regions = this.getRegions();
    const storedUser = this.storage.getUser(resolved.id);
    const assignedRegion = storedUser?.region;

    if (assignedRegion) {
      return {
        ok: true,
        registered: true,
        needsRegionSelection: false,
        user: this.buildUserProfile(resolved, storedUser?.preferences, assignedRegion),
        region: assignedRegion,
        relayUrl: this.getRelayUrlForRegion(assignedRegion),
        regions,
      };
    }

    // New user — auto-assign region from the account's own (test accounts),
    // preferred, IP geo, or first available
    const targetRegion = resolved.region ?? preferredRegion
      ?? await this.ipSignupRegion(clientIp, regions)
      ?? this.region ?? regions[0]?.code;

    if (targetRegion) {
      const regionInfo = this.storage.getRegion(targetRegion);
      if (regionInfo?.enabled) {
        this.storage.upsertUser(resolved.id, resolved.login, resolved.provider, resolved.email, regionInfo.code);
        this.storage.setUserRegion(resolved.id, regionInfo.code);
        return {
          ok: true,
          registered: true,
          needsRegionSelection: false,
          user: this.buildUserProfile(resolved, storedUser?.preferences, regionInfo.code),
          region: regionInfo.code,
          relayUrl: regionInfo.relayUrl,
          regions,
        };
      }
    }

    // Fallback: no regions configured — return without region assignment
    this.storage.upsertUser(resolved.id, resolved.login, resolved.provider, resolved.email);
    return {
      ok: true,
      registered: true,
      needsRegionSelection: false,
      user: this.buildUserProfile(resolved, storedUser?.preferences),
      regions,
    };
  }

  getRegions(): RegionDirectoryEntry[] {
    return this.storage.getRegions(true).map(region => ({
      code: region.code,
      relayUrl: region.relayUrl,
      displayName: region.displayName,
    }));
  }

  getRegionVersion(): number {
    return this.storage.getRegionVersion();
  }

  completeEdgeJoin(token: string, region: string, relayUrl: string, displayName?: string): EdgeJoinOutcome {
    const joinResult = this.storage.consumeEdgeJoinToken(token, region, relayUrl, displayName);
    if (!joinResult.ok) return joinResult;

    this.storage.upsertRegion(joinResult.region, joinResult.relayUrl, joinResult.displayName, true);
    const { serviceKey } = this.storage.issueRegionServiceKey(joinResult.region);

    return {
      ok: true,
      region: joinResult.region,
      relayUrl: joinResult.relayUrl,
      displayName: joinResult.displayName,
      serviceKey,
    };
  }

  /** Region the user's account is assigned to, if any. */
  getUserRegion(userId: string): string | undefined {
    return this.storage.getUser(userId)?.region ?? undefined;
  }

  validateServiceKey(serviceKey: string): { valid: boolean; region?: string } {
    const result = this.storage.validateServiceKey(serviceKey);
    return result.valid ? { valid: true, region: result.region } : { valid: false };
  }

  /**
   * Idempotently update an edge region's relay URL (and optional display
   * name). Called by edge nodes on startup so their `PUBLIC_RELAY_URL`
   * always reflects the latest config. Unlike `completeEdgeJoin`, this
   * does NOT rotate the service key — it's safe to call on every restart.
   *
   * Authorisation: the caller's service key must already be registered for
   * the same region. A mismatch returns an error to prevent one edge from
   * overwriting another region's URL.
   */
  announceEdgeRegion(
    serviceKey: string,
    region: string,
    relayUrl: string,
    displayName?: string,
  ): { ok: true; region: string; relayUrl: string } | { ok: false; code: string; message: string } {
    const validation = this.storage.validateServiceKey(serviceKey);
    if (!validation.valid) {
      return { ok: false, code: 'unauthorized', message: 'Invalid service key' };
    }
    const normalizedRegion = region.trim().toLowerCase();
    if (validation.region !== normalizedRegion) {
      return {
        ok: false,
        code: 'region_mismatch',
        message: `Service key is registered for region '${validation.region}', not '${normalizedRegion}'`,
      };
    }
    const trimmedRelayUrl = relayUrl.trim();
    if (!trimmedRelayUrl) {
      return { ok: false, code: 'bad_request', message: 'relayUrl is required' };
    }

    const existing = this.storage.getRegion(normalizedRegion);
    const finalDisplay = displayName?.trim() || existing?.displayName || normalizedRegion;
    this.storage.upsertRegion(normalizedRegion, trimmedRelayUrl, finalDisplay, existing?.enabled ?? true);

    return { ok: true, region: normalizedRegion, relayUrl: trimmedRelayUrl };
  }

  /** Sweep expired pairing tokens and challenge nonces. Called periodically by HeadServer. */
  sweepPairingTokens(): void {
    const now = Date.now();
    for (const [token, data] of this.pairingTokens) {
      if (now > data.expiresAt) this.pairingTokens.delete(token);
    }
    this.challengeNonces.sweep();
  }

  // ── Private helpers ───────────────────────────────────

  private async handlePairingAuth(
    pairingToken: string,
    device: DeviceInfo,
    headRegion?: string,
    clientIp?: string,
  ): Promise<AuthOutcome> {
    const logger = getLogger();
    if (!this.pairingEnabled) return PAIRING_DISABLED;

    const tokenData = this.pairingTokens.get(pairingToken);
    if (!tokenData || tokenData.expiresAt < Date.now()) {
      if (tokenData) this.pairingTokens.delete(pairingToken);
      logger.warn('Pairing auth failed: invalid or expired token');
      return { ok: false, code: 'invalid_pairing_token', message: 'Invalid or expired pairing token' };
    }

    // Consume token (single-use)
    this.pairingTokens.delete(pairingToken);

    const user = this.storage.getUser(tokenData.userId);
    if (!user) {
      return { ok: false, code: 'user_not_found', message: 'User not found' };
    }

    const authUser: AuthUser = { id: user.userId, login: user.username, provider: user.provider, email: user.email };
    // A pairing code from an app is a sign-in on purpose.
    return this.completeAuth(authUser, device, 'pairing', headRegion, clientIp, true);
  }

  /** The account was deleted, or (for a sign-in that started before it) the
   *  computer was removed, while a sign-in was awaiting something. */
  private refusedDuringSignIn(deviceId: string | undefined, removedBefore: boolean): AuthOutcome | null {
    if (deviceId === undefined) return null;
    if (this.storage.isDeletedDevice(deviceId)) return ACCOUNT_DELETED;
    if (!removedBefore && this.storage.isRemovedDevice(deviceId)) {
      getLogger().info('Sign-in refused: the device was removed while it signed in', { deviceId });
      return DEVICE_REMOVED;
    }
    return null;
  }

  private async completeAuth(
    authUser: AuthUser,
    device: DeviceInfo,
    authMethod: AuthMethod['method'],
    headRegion?: string,
    clientIp?: string,
    /** The device was already removed when this sign-in started. */
    removedBefore = false,
  ): Promise<AuthOutcome> {
    const logger = getLogger();

    // Decided while this sign-in waited for its provider (GitHub), before
    // anything is written.
    const refusedEarly = this.refusedDuringSignIn(device.deviceId, removedBefore);
    if (refusedEarly) return refusedEarly;

    // A first sign-in straight at this head (the web app, iPhone and Mac
    // apps connect to the main relay) gets its region the way resolveLogin
    // picks one; the region check below then redirects the device there. A
    // first sign-in at an edge keeps that edge's region.
    const signupRegion = headRegion !== undefined && headRegion === this.region
      && !authUser.region && !this.storage.getUser(authUser.id)?.region
      ? await this.ipSignupRegion(clientIp)
      : undefined;

    // ...and while it looked up the sign-up region.
    const refused = this.refusedDuringSignIn(device.deviceId, removedBefore);
    if (refused) return refused;

    // Upsert user — assign region on first auth if not yet set (read after
    // the lookup: a concurrent sign-in may have assigned it meanwhile)
    const existingUser = this.storage.getUser(authUser.id);
    const userRegion = existingUser?.region ?? authUser.region ?? signupRegion ?? headRegion ?? this.region;
    this.storage.upsertUser(authUser.id, authUser.login, authUser.provider, authUser.email, userRegion);

    // If user already has a region and it doesn't match, set it now
    if (userRegion && !existingUser?.region) {
      this.storage.setUserRegion(authUser.id, userRegion);
    }

    // Register device before region check so the deviceId is available
    // for challenge auth after a wrong_region redirect
    const deviceId = device.deviceId ?? `dev_${uuid().slice(0, 12)}`;
    try {
      this.storage.upsertDevice(
        deviceId, authUser.id, device.name, device.role,
        device.kind, device.publicKey, device.encryptionKey,
      );
    } catch (err) {
      logger.warn('Device registration failed', { error: (err as Error).message });
      return { ok: false, code: 'device_registration_failed', message: (err as Error).message };
    }
    // Signed in again with the account's credential (a removed computer's
    // daemon never does this by itself: it is told `device_removed` first).
    this.storage.clearRemovedDevice(deviceId);

    // Region check — include deviceId so client can use challenge auth after redirect
    const regionCheck = this.checkRegion(authUser.id, headRegion);
    if (regionCheck) return { ...regionCheck, deviceId };

    const fullUser = this.storage.getUser(authUser.id);

    return {
      ok: true,
      userId: authUser.id,
      deviceId,
      authMethod,
      user: {
        id: authUser.id,
        login: authUser.login,
        provider: authUser.provider,
        email: authUser.email,
        preferences: fullUser?.preferences,
        region: fullUser?.region,
      },
      devices: this.getDeviceSummaries(authUser.id),
      githubClientId: this.getGitHubClientId(),
      vapidPublicKey: this.getVapidPublicKey(),
    };
  }

  private checkRegion(
    userId: string,
    headRegion?: string,
  ): { ok: false; code: 'wrong_region'; redirect?: string; message: string } | null {
    if (!this.region || !headRegion) return null; // Region checks disabled

    const user = this.storage.getUser(userId);
    if (!user?.region) return null; // User has no region yet

    if (user.region === headRegion) return null; // Correct region

    const redirectUrl = this.getRelayUrlForRegion(user.region);

    return {
      ok: false,
      code: 'wrong_region',
      ...(redirectUrl && { redirect: redirectUrl }),
      message: redirectUrl
        ? `User is assigned to region '${user.region}', connect to ${redirectUrl}`
        : `User is assigned to region '${user.region}'`,
    };
  }

  /**
   * Region for a new account from its IP: the country table (countries
   * outside it get DEFAULT_SIGNUP_REGION), if that region is enabled.
   * Undefined when the lookup fails or the region is not enabled; callers
   * then fall back to this head's REGION. No lookup when this head's region
   * is the only enabled one, as the answer could not differ.
   */
  private async ipSignupRegion(clientIp: string | undefined, regions = this.getRegions()): Promise<string | undefined> {
    if (!clientIp || clientIp === 'unknown') return undefined;
    if (regions.every((r) => r.code === this.region)) return undefined;
    const geoRegion = await suggestRegionForIp(clientIp, this.defaultSignupRegion);
    return geoRegion && regions.some((r) => r.code === geoRegion) ? geoRegion : undefined;
  }

  private async resolveAuthUser(auth: AuthMethod, clientIp?: string, remoteClient?: boolean): Promise<AuthUser | { ok: false; code: string; message: string }> {
    let provider: AuthProvider | undefined;
    let credentials: { token?: string; githubCode?: string; codeVerifier?: string; redirectUri?: string } = {};

    switch (auth.method) {
      case 'github_token':
        provider = this.getProviderForMode('github');
        credentials = { token: auth.token };
        break;
      case 'github_oauth': {
        provider = this.getProviderForMode('github');
        const oauthAuth = auth as { method: 'github_oauth'; code: string; codeVerifier?: string; redirectUri?: string };
        credentials = {
          githubCode: oauthAuth.code,
          codeVerifier: typeof oauthAuth.codeVerifier === 'string' ? oauthAuth.codeVerifier : undefined,
          redirectUri: typeof oauthAuth.redirectUri === 'string' ? oauthAuth.redirectUri : undefined,
        };
        break;
      }
      case 'apikey': {
        // A test account's token, sent the way released CLIs send an API key.
        // Without an apikey provider every key goes to the (throttled) test
        // accounts, so wrong test tokens are throttled and counted too.
        const testAccounts = this.authProviders.get(TEST_ACCOUNT_PROVIDER);
        const apiKeys = this.getProviderForMode('apikey');
        provider = testAccounts && (!apiKeys || testAccounts.isOwnSecret?.(auth.key)) ? testAccounts : apiKeys;
        credentials = { token: auth.key };
        break;
      }
      case 'open':
        provider = this.getProviderForMode('open');
        credentials = { token: auth.sharedKey };
        break;
      default:
        return { ok: false, code: 'unknown_auth_method', message: `Unknown auth method: ${(auth as { method: string }).method}` };
    }

    if (!provider) {
      return { ok: false, code: 'auth_rejected', message: `Auth method ${auth.method} not configured` };
    }

    const result = await provider.authenticate({ ...credentials, ip: clientIp, remoteClient });
    if (!result.ok) {
      return { ok: false, code: result.retryable ? 'service_unavailable' : 'auth_rejected', message: result.message };
    }
    return this.checkPinnedRegion(result.user) ?? result.user;
  }

  /** An account with its own region (test accounts) signs up only into an
   *  enabled region of the regions table; once assigned it keeps it. */
  private checkPinnedRegion(user: AuthUser): { ok: false; code: string; message: string } | null {
    if (!user.region || this.storage.getUser(user.id)?.region) return null;
    if (this.storage.getRegion(user.region)?.enabled) return null;
    getLogger().warn('Account region is not an enabled region', { login: user.login, region: user.region });
    return { ok: false, code: 'auth_rejected', message: `Region '${user.region}' of this account is not available` };
  }

  private isAuthError(result: AuthUser | { ok: false; code: string; message: string }): result is { ok: false; code: string; message: string } {
    return 'ok' in result && result.ok === false;
  }

  private buildUserProfile(
    authUser: AuthUser,
    preferences?: Record<string, unknown>,
    region?: string,
  ): { id: string; login: string; provider: string; email?: string; preferences?: Record<string, unknown>; region?: string } {
    return {
      id: authUser.id,
      login: authUser.login,
      provider: authUser.provider,
      email: authUser.email,
      preferences,
      region,
    };
  }

  private getRelayUrlForRegion(region: string): string | undefined {
    return this.storage.getRegion(region)?.relayUrl ?? this.regionUrls[region];
  }

  private getProviderForMode(mode: string): AuthProvider | undefined {
    return this.authProviders.get(mode);
  }

  /**
   * Exchange a GitHub OAuth code for an access token on behalf of a native
   * client (Kraki for Mac's built-in tentacle). The client keeps the PKCE
   * verifier; the client secret never leaves this server.
   */
  async exchangeGitHubCode(
    code: string,
    opts: { codeVerifier: string; redirectUri: string },
  ): Promise<{ ok: true; token: string } | { ok: false; message: string }> {
    const gh = this.findGitHubProvider();
    if (!gh?.oauthConfigured) return { ok: false, message: 'GitHub sign-in is not configured on this server' };
    return gh.exchangeCode(code, opts);
  }

  private findGitHubProvider(): GitHubAuthProvider | undefined {
    const provider = this.authProviders.get('github');
    if (!provider) return undefined;
    if (provider instanceof GitHubAuthProvider) return provider;
    if ('inner' in provider) {
      const inner = (provider as unknown as { inner: unknown }).inner;
      if (inner instanceof GitHubAuthProvider) return inner;
    }
    return undefined;
  }

  private getGitHubClientId(): string | undefined {
    return this.findGitHubProvider()?.oauthConfigured ? this.findGitHubProvider()!.getClientId() : undefined;
  }

  private getVapidPublicKey(): string | undefined {
    return this.pushManager?.getVapidPublicKey();
  }

  private getDeviceSummaries(userId: string): DeviceSummary[] {
    // HeadServer sets the correct online status.
    return this.storage.getDevicesByUser(userId).map((d) => deviceSummary(d, false));
  }
}
