/**
 * Tool timing through the real Head: a phone that subscribes after a tool
 * started still gets the tool's original start time (so it shows the tool's
 * real age), and the completion carries how long it ran.
 */
import type { AgentAdapter } from "@kraki/tentacle";
import { KeyManager, RelayClient, SessionManager } from "@kraki/tentacle";
import { afterEach, describe, expect, it } from "vitest";
import { createTestEnv, createTmpSessionDir, type TestEnv, waitMs } from "./helpers.js";
import { connectHeadApp, EmitAdapter, type Msg, ofType, until } from "./local-link-helpers.js";

describe("tool timing through the Head", () => {
	let env: TestEnv | undefined;
	let relay: RelayClient | undefined;
	const dirs: Array<{ cleanup: () => void }> = [];
	afterEach(async () => {
		relay?.disconnect();
		await env?.cleanup();
		for (const d of dirs) d.cleanup();
	});

	it("a late subscriber sees the original start; completion carries the duration", async () => {
		env = await createTestEnv();
		const sess = createTmpSessionDir();
		const kmDir = createTmpSessionDir();
		dirs.push(sess, kmDir);
		const adapter = new EmitAdapter();
		const km = new KeyManager(kmDir.dir);
		relay = new RelayClient(
			adapter as unknown as AgentAdapter,
			new SessionManager(sess.dir),
			{
				relayUrl: `ws://127.0.0.1:${env.port}`,
				device: { name: "T", role: "tentacle", kind: "desktop" },
				localLink: false,
			},
			km,
		);
		const app = await connectHeadApp(env.port);
		await new Promise<void>((resolve) => {
			relay!.onAuthenticated = () => resolve();
			relay!.connect();
		});
		const T = relay.getAuthInfo()!.deviceId;
		const pub = km.getKeyPair().publicKey;
		adapter.onSessionCreated?.({ sessionId: "s", agent: "mock", model: "m" });
		await waitMs(200);

		const before = Date.now();
		adapter.onToolStart?.("s", { toolName: "bash", args: { command: "sleep 9999" }, toolCallId: "tc-1" });
		await waitMs(1200);

		// The phone opens the chat now: the subscription snapshot's card.
		const start = app.received.length;
		app.sendReliable(
			{ type: "set_session_subscription", deviceId: app.deviceId, seq: 0, timestamp: new Date().toISOString(), payload: { sessionId: "s" } },
			T,
			pub,
		);
		const ack = () => ofType(app.received.slice(start), "session_subscription_set").find((m) => (m.payload as Msg).sessionId === "s");
		await until(() => !!ack(), 5000);
		const action = (((ack()!.payload as Msg).snapshot as Msg).card as Msg).action as Msg;
		expect(action.type).toBe("tool_start");
		const startedAt = Date.parse(String((action.payload as Msg).startedAt));
		// Stamped when the tool started, not when the phone asked.
		expect(startedAt).toBeGreaterThanOrEqual(before);
		expect(Date.now() - startedAt).toBeGreaterThanOrEqual(1100);

		adapter.onToolComplete?.("s", { toolName: "bash", toolCallId: "tc-1", result: "done" });
		const done = () => ofType(app.received.slice(start), "card_action")
			.map((m) => (m.payload as Msg).action as Msg | null)
			.find((a) => a?.type === "tool_complete");
		await until(() => !!done(), 5000);
		const payload = done()!.payload as Msg;
		expect(Date.parse(String(payload.startedAt))).toBe(startedAt);
		expect(payload.durationMs as number).toBeGreaterThanOrEqual(1100);
		expect(payload.durationMs as number).toBeLessThan(10_000);
	});
});
