#if os(macOS) && DEBUG
import AppKit
import SwiftUI
import XCTest
@testable import Kraki_Dev

/// Screenshots of the real Mac views for the unified state mockup (v2), light
/// and dark: ① sidebar rows in the five presence states, ② the "Connecting…"
/// notice of a cold start, ③ the chat composer while this Mac starts / a
/// computer is offline / presence is unknown, ④ Devices, the new-session
/// computer picker and Session Info before the first sign-in. Borderless
/// windows far off-screen, captured with cacheDisplay; nothing is shown or
/// activated. Local only: TEST_RUNNER_KRAKI_CONNSTATE_SHOTS=1 (PNGs in
/// TEST_RUNNER_KRAKI_SNAPSHOT_DIR, default /tmp/kraki-connstate-shots).
@MainActor
final class MacConnectionStateShots: XCTestCase {
    private let env = ProcessInfo.processInfo.environment
    private var dir: URL { URL(fileURLWithPath: env["KRAKI_SNAPSHOT_DIR"] ?? "/tmp/kraki-connstate-shots") }
    private var root: URL!
    private var windows: [NSWindow] = []

    override func setUpWithError() throws {
        guard env["KRAKI_CONNSTATE_SHOTS"] == "1" else { throw XCTSkip("screenshots: TEST_RUNNER_KRAKI_CONNSTATE_SHOTS=1") }
        root = FileManager.default.temporaryDirectory.appendingPathComponent("mac-connstate-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        // This Mac's own computer is "macbook" (its files, as device trust
        // reads them); a fresh TentacleCLIManager is still checking, so it
        // reads "starting" (TentacleCLIManager.startingComputerId).
        try "macbook\n".write(to: root.appendingPathComponent("device-id"), atomically: true, encoding: .utf8)
        DeviceTrustTesting.localKrakiHome = root
    }

    override func tearDown() {
        DeviceTrustTesting.localKrakiHome = nil
        windows.forEach { $0.contentView = nil }
        windows = []
        if let root { try? FileManager.default.removeItem(at: root) }
        super.tearDown()
    }

    private func drain(_ seconds: TimeInterval) { RunLoop.main.run(until: Date().addingTimeInterval(seconds)) }

    private func device(_ id: String, _ name: String, online: Bool, role: DeviceRole = .tentacle) -> DeviceSummary {
        DeviceSummary(id: id, name: name, role: role, kind: role == .tentacle ? .desktop : nil, publicKey: nil,
                      encryptionKey: nil, online: online, lastSeen: "2026-11-20T10:00:00Z", createdAt: nil)
    }

    /// The mockup's rows: Studio Mac online, Build Box offline, a session of a
    /// computer missing from the device list (unknown), Desk PC online with
    /// its greeting pending (amber) and this Mac ("Macbook") starting.
    private func makeApp(signedIn: Bool) throws -> AppState {
        let app = AppState(testDatabase: try MessageDatabase(databaseURL: root.appendingPathComponent("\(UUID()).sqlite")))
        app.testOutboundMessageHandler = { _, _, _ in true }
        // Before the first sign-in the cached list is restored all offline.
        // Settings › Devices also lists the phone and this app (green once
        // signed in: only computers wait for a greeting).
        app.deviceStore.setDevices([device("studio", "Studio Mac", online: signedIn), device("build", "Build Box", online: false),
                                    device("desk", "Desk PC", online: signedIn), device("macbook", "Macbook", online: false),
                                    device("iphone", "iPhone", online: signedIn, role: .app),
                                    device("mac-app", "Kraki on Macbook", online: signedIn, role: .app)])
        app.deviceId = "mac-app"
        app.deviceStore.setGreeting("studio", name: "Studio Mac",
                                    agents: [AgentCapabilities(type: "code", id: "claude", models: ["claude-opus"], modelDetails: nil)],
                                    version: nil)
        let rows: [(String, String, String, String, String, String)] = [
            ("s-release", "studio", "Studio Mac", "Release train", "Working on Release train.", "claude-opus"),
            ("s-windows", "build", "Build Box", "Windows polish", "Working on Windows polish.", "claude-opus"),
            ("s-docs", "old-macbook", "Old MacBook", "Docs pass", "Updated the setup guide.", "claude-opus"),
            ("s-flaky", "desk", "Desk PC", "Fix flaky tests", "Tests are green.", "gpt-5"),
            ("s-voice", "macbook", "Macbook", "Kraki voice", "Fixed the waveform.", "claude-opus"),
        ]
        let now = Date()
        for (i, row) in rows.enumerated() {
            let created = now.addingTimeInterval(Double(-600 * (i + 1)))
            app.sessionStore.sessions[row.0] = SessionInfo(
                id: row.0, deviceId: row.1, deviceName: row.2, agent: "claude",
                model: row.5, title: row.3, state: .idle, mode: .auto, lastSeq: 3, readSeq: 3,
                messageCount: 3, createdAt: created, pinned: false)
            app.sessionStore.sessionPreviews[row.0] = SessionPreview(
                text: row.4, type: "agent", timestamp: ISO8601.withFractional.string(from: created))
            // The cached conversation, caught up (its title is not "Syncing…").
            app.messageStore.ingestBatch(row.0, [ChatMessage(type: "agent_message", seq: 3, sessionId: row.0, deviceId: nil,
                                                             timestamp: nil, payload: ["content": AnyCodable(row.4)])])
            _ = app.messageStore.loadInitialWindow(row.0)
        }
        app.hasStoredCredentials = true
        app.hasCompletedInitialConnect = signedIn
        app.connectionStatus = signedIn ? .connected : .connecting
        return app
    }

    private func render<V: View>(_ view: V, _ name: String, size: NSSize) throws {
        for (suffix, appearance) in [("light", NSAppearance.Name.aqua), ("dark", .darkAqua)] {
            let host = NSHostingView(rootView: view)
            let window = NSWindow(contentRect: NSRect(x: -20_000, y: -20_000, width: size.width, height: size.height),
                                  styleMask: [.borderless], backing: .buffered, defer: false)
            window.isReleasedWhenClosed = false
            window.appearance = NSAppearance(named: appearance)
            window.contentView = host
            windows.append(window)
            host.layoutSubtreeIfNeeded()
            drain(1.0)
            XCTAssertFalse(window.isVisible, "never on screen")
            let content = try XCTUnwrap(window.contentView)
            content.layoutSubtreeIfNeeded(); content.displayIfNeeded()
            let rep = try XCTUnwrap(content.bitmapImageRepForCachingDisplay(in: content.bounds))
            content.cacheDisplay(in: content.bounds, to: rep)
            try XCTUnwrap(rep.representation(using: .png, properties: [:]))
                .write(to: dir.appendingPathComponent("\(name)-\(suffix).png"))
        }
    }

    private func mainWindow(_ app: AppState, selected: String? = nil) -> some View {
        MainWindowView(initialSelectedSessionId: selected, selectionNotificationScope: "mac-connstate-shots")
            .environment(app).environment(TentacleCLIManager())
    }

    /// ① Signed in: green, gray + "offline", ring (missing computer), amber,
    /// and this Mac "starting" (spinner dot, no title tag).
    func testShot1Rows() throws {
        let app = try makeApp(signedIn: true)
        try render(mainWindow(app), "mac-1-rows", size: NSSize(width: 820, height: 470))
    }

    /// ② A returning user's cold start whose sign-in takes longer than 2 s:
    /// every computer unknown, "Connecting…" at the bottom of the sidebar.
    func testShot2Connecting() throws {
        let app = try makeApp(signedIn: false)
        drain(AppState.reconnectingIndicatorDelay + 0.4)
        XCTAssertNotNil(app.connectionNotice)
        try render(mainWindow(app), "mac-2-connecting", size: NSSize(width: 820, height: 470))
    }

    /// ③ The chat: this Mac starting (hint with a spinner), a truly offline
    /// computer (unchanged hint) and, before sign-in, no hint and the title
    /// "Connecting…" with a spinner.
    func testShot3Chat() throws {
        let app = try makeApp(signedIn: true)
        try render(mainWindow(app, selected: "s-voice"), "mac-3-chat-starting", size: NSSize(width: 980, height: 470))
        try render(mainWindow(app, selected: "s-windows"), "mac-3-chat-offline", size: NSSize(width: 980, height: 470))
        let cold = try makeApp(signedIn: false)
        drain(AppState.reconnectingIndicatorDelay + 0.4)
        try render(mainWindow(cold, selected: "s-windows"), "mac-3-chat-unknown", size: NSSize(width: 980, height: 470))
    }

    /// ④ Before the first sign-in: Devices (rings, "Status unknown", this
    /// Mac "Starting…"), the new-session picker (one "Computers" group) and
    /// Session Info ("Unknown").
    func testShot4DevicesPickerInfo() throws {
        let app = try makeApp(signedIn: false)
        let cli = TentacleCLIManager()
        try render(DevicesPane().environment(app).environment(cli), "mac-4-devices", size: NSSize(width: 560, height: 420))
        let tentacles = app.deviceStore.tentacleDevices
        try render(DeviceChoiceList(online: tentacles.filter(\.online), offline: tentacles.filter { !$0.online },
                                    localId: "macbook", presenceKnown: false, startingId: cli.startingComputerId,
                                    selected: "", choose: { _ in })
                    .frame(width: 280).background(Color.surfacePrimary),
                   "mac-4-new-session", size: NSSize(width: 280, height: 200))
        let session = try XCTUnwrap(app.sessionStore.sessions["s-windows"])
        try render(MacSessionInfoSheet(session: session).environment(app).frame(width: 420),
                   "mac-4-session-info", size: NSSize(width: 420, height: 560))
    }

    /// ④ After sign-in: Settings › Devices (phone and this app green, Desk PC
    /// amber until its greeting, this Mac "Starting…"); the picker lists this
    /// Mac while it starts with the computers you can use, and the status
    /// under the box says "This Mac is starting…", not "No computer is online".
    func testShot4SignedInDevicesAndPicker() throws {
        let app = try makeApp(signedIn: true)
        let cli = TentacleCLIManager()
        try render(DevicesPane().environment(app).environment(cli), "mac-4-devices-signed-in", size: NSSize(width: 560, height: 560))
        let tentacles = app.deviceStore.tentacleDevices
        try render(DeviceChoiceList(online: tentacles.filter(\.online), offline: tentacles.filter { !$0.online },
                                    localId: "macbook", startingId: cli.startingComputerId, selected: "studio", choose: { _ in })
                    .frame(width: 280).background(Color.surfacePrimary),
                   "mac-4-new-session-starting", size: NSSize(width: 280, height: 260))
        // Only this Mac (starting) and an offline computer: the status line.
        let alone = try makeApp(signedIn: true)
        alone.deviceStore.setDevices([device("macbook", "Macbook", online: false), device("build", "Build Box", online: false)])
        try render(NewSessionComposer().environment(alone).environment(cli)
                    .environment(\.startingComputerId, cli.startingComputerId)
                    .padding(16).frame(width: 620).background(Color.surfacePrimary),
                   "mac-4-new-session-status", size: NSSize(width: 620, height: 230))
    }
}
#endif
