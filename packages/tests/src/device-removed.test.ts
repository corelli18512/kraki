/**
 * "Remove" a computer from the account (pre-launch QA 2026-12-03, p6 / B12).
 *
 * The Remove dialog says the computer "is signed out of your account". A
 * computer keeps a credential that can sign in again (API key, or the GitHub
 * token saved by the device flow), and its daemon used to fall back to it
 * when its device was gone: `kraki start` on a removed (lost, sold) laptop
 * brought it straight back with its old sessions. Now the relay remembers
 * the removal and the computer signs itself out; signing in again on it on
 * purpose still works.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { AuthCredentials, AuthOutcome, AuthProvider } from "@kraki/head";
import { createTestEnv, connectApp, createTmpSessionDir, waitMs, type TestEnv } from "./helpers.js";
import { SessionManager, RelayClient, KeyManager } from "@kraki/tentacle";
import type { AgentAdapter } from "@kraki/tentacle";

/** An account key, like `kraki setup --auth apikey` (and like a saved GitHub token). */
class AccountKeyProvider implements AuthProvider {
  readonly name = "apikey";
  async authenticate(credentials: AuthCredentials): Promise<AuthOutcome> {
    if (credentials.token === "key_priya") return { ok: true, user: { id: "priya", login: "priya", provider: "apikey" } };
    return { ok: false, message: "Invalid API key" };
  }
}

class IdleAdapter {
  onSessionCreated: unknown = null;
  async start() {}
  async stop() {}
  async createSession() { return { sessionId: "s1" }; }
  async resumeSession(id: string) { return { sessionId: id }; }
  async sendMessage() {}
  async respondToPermission() {}
  async respondToQuestion() {}
  async killSession() {}
  async abortSession() {}
  async listSessions() { return []; }
  async getSessionContext() { return null; }
  setSessionMode() {}
}

type Outcome = "authenticated" | "removed" | { fatal: string };

describe("Removing a computer signs it out", () => {
  let env: TestEnv;
  let dirs: Array<{ dir: string; cleanup: () => void }>;
  let relays: RelayClient[];
  let km: KeyManager;
  let sm: SessionManager;
  const deviceId = "dev_priyamac01";

  beforeEach(async () => {
    env = await createTestEnv({ authProvider: new AccountKeyProvider() });
    dirs = [createTmpSessionDir(), createTmpSessionDir()];
    relays = [];
    sm = new SessionManager(dirs[0].dir);
    km = new KeyManager(dirs[1].dir);
  });

  afterEach(async () => {
    for (const r of relays) r.disconnect();
    await env.cleanup();
    for (const d of dirs) d.cleanup();
  });

  /** One daemon start: the saved device id, keys and account key, as the daemon passes them. */
  function startDaemon(): Promise<Outcome> {
    const relay = new RelayClient(
      new IdleAdapter() as unknown as AgentAdapter,
      sm,
      {
        relayUrl: `ws://127.0.0.1:${env.port}`,
        device: { name: "Priya's MacBook Pro", role: "tentacle", kind: "desktop", deviceId },
        authMethod: "apikey",
        token: "key_priya",
        reconnectDelay: 50,
      },
      km,
    );
    relays.push(relay);
    return new Promise<Outcome>((resolve) => {
      relay.onAuthenticated = () => resolve("authenticated");
      relay.onDeviceRemoved = () => resolve("removed");
      relay.onFatalError = (message) => resolve({ fatal: message });
      relay.connect();
    });
  }

  async function stopDaemon(): Promise<void> {
    relays.pop()?.disconnect();
    await waitMs(150);
  }

  async function removeFromWeb(): Promise<void> {
    const app = await connectApp(env.port, "Browser", { token: "key_priya" });
    app.send({ type: "remove_device", deviceId });
    const removed = await app.waitFor("device_removed");
    expect(removed.deviceId).toBe(deviceId);
    app.close();
  }

  it("a removed computer does not come back with its saved sign-in", async () => {
    expect(await startDaemon()).toBe("authenticated");
    expect(env.storage.getDevice(deviceId)?.role).toBe("tentacle");
    await stopDaemon();

    await removeFromWeb();
    expect(env.storage.getDevice(deviceId)).toBeFalsy();

    // `kraki start` on that computer.
    expect(await startDaemon()).toBe("removed");
    await waitMs(300);
    expect(env.storage.getDevice(deviceId)).toBeFalsy();
    // And again: it stays out.
    await stopDaemon();
    expect(await startDaemon()).toBe("removed");
    expect(env.storage.getDevice(deviceId)).toBeFalsy();
  });

  it("a daemon from before this change gets a refusal it doesn't sign in again after", async () => {
    expect(await startDaemon()).toBe("authenticated");
    await stopDaemon();
    await removeFromWeb();
    // 0.39 daemons sign in again with their key only after `unknown_device`.
    const challenge = await env.head.authBackend.startChallenge(deviceId);
    expect(challenge.ok).toBe(false);
    expect((challenge as { code: string }).code).toBe("device_removed");
    expect(env.storage.getDevice(deviceId)).toBeFalsy();
  });

  it("signing in again on purpose brings it back", async () => {
    expect(await startDaemon()).toBe("authenticated");
    await stopDaemon();
    await removeFromWeb();
    expect(await startDaemon()).toBe("removed");
    await stopDaemon();

    // The daemon forgot its identity when it signed out; `kraki` (or Kraki for
    // Mac's sign-in) gives the computer a new one and signs in with the key.
    const fresh = createTmpSessionDir();
    dirs.push(fresh);
    const again = new RelayClient(
      new IdleAdapter() as unknown as AgentAdapter,
      sm,
      {
        relayUrl: `ws://127.0.0.1:${env.port}`,
        device: { name: "Priya's MacBook Pro", role: "tentacle", kind: "desktop", deviceId: "dev_priyamac02" },
        authMethod: "apikey",
        token: "key_priya",
        reconnectDelay: 50,
      },
      new KeyManager(fresh.dir),
    );
    relays.push(again);
    const outcome = await new Promise<Outcome>((resolve) => {
      again.onAuthenticated = () => resolve("authenticated");
      again.onDeviceRemoved = () => resolve("removed");
      again.onFatalError = (message) => resolve({ fatal: message });
      again.connect();
    });
    expect(outcome).toBe("authenticated");
    expect(env.storage.getDevice("dev_priyamac02")?.role).toBe("tentacle");
  });

  it("a full sign-in with the old identity (an older `kraki` set up again) clears the removal", async () => {
    expect(await startDaemon()).toBe("authenticated");
    await stopDaemon();
    await removeFromWeb();
    expect(env.storage.isRemovedDevice(deviceId)).toBe(true);
    // No key manager: token sign-in straight away, as a first sign-in does.
    const signIn = new RelayClient(
      new IdleAdapter() as unknown as AgentAdapter,
      sm,
      {
        relayUrl: `ws://127.0.0.1:${env.port}`,
        device: { name: "Priya's MacBook Pro", role: "tentacle", kind: "desktop", deviceId },
        authMethod: "apikey",
        token: "key_priya",
        reconnectDelay: 50,
      },
    );
    relays.push(signIn);
    const outcome = await new Promise<Outcome>((resolve) => {
      signIn.onAuthenticated = () => resolve("authenticated");
      signIn.onDeviceRemoved = () => resolve("removed");
      signIn.onFatalError = (message) => resolve({ fatal: message });
      signIn.connect();
    });
    expect(outcome).toBe("authenticated");
    expect(env.storage.isRemovedDevice(deviceId)).toBe(false);
  });

  it("removing a phone or browser doesn't block it (they pair again with a new identity)", async () => {
    const phone = await connectApp(env.port, "Phone", { token: "key_priya" });
    const phoneId = phone.deviceId;
    phone.close();
    await waitMs(150);
    const app = await connectApp(env.port, "Browser", { token: "key_priya" });
    app.send({ type: "remove_device", deviceId: phoneId });
    await app.waitFor("device_removed");
    app.close();
    expect(env.storage.isRemovedDevice(phoneId)).toBe(false);
  });
});
