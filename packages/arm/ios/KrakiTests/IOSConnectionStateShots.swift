#if os(iOS)
import SwiftUI
import UIKit
import XCTest
@testable import Kraki

/// Screenshots of the real iPhone pages for the unified state mockup (v2),
/// rendered by the app in the Simulator (headless; never opens
/// Simulator.app), light and dark: ① the session list with green, gray +
/// "offline", ring (a computer missing from the list) and amber (greeting
/// pending), ② a returning user's cold start ("Connecting…" with a spinner),
/// ③ the chat while not connected and with its computer offline, ④ Devices,
/// the new-session computer picker and Session Info before the first sign-in.
/// PNGs in the app's Documents/connstate-shots. Local only:
/// TEST_RUNNER_KRAKI_CONNSTATE_SHOTS=1.
@MainActor
final class IOSConnectionStateShots: XCTestCase {
    private var window: UIWindow?
    private var dir: URL {
        FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0].appendingPathComponent("connstate-shots")
    }
    private var root: URL!

    override func setUpWithError() throws {
        guard ProcessInfo.processInfo.environment["KRAKI_CONNSTATE_SHOTS"] == "1" else {
            throw XCTSkip("screenshots: TEST_RUNNER_KRAKI_CONNSTATE_SHOTS=1")
        }
        root = FileManager.default.temporaryDirectory.appendingPathComponent("ios-connstate-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    }

    override func tearDown() {
        window?.isHidden = true; window?.rootViewController = nil; window = nil
        if let root { try? FileManager.default.removeItem(at: root) }
        super.tearDown()
    }

    private func drain(_ s: Double) { RunLoop.main.run(until: Date().addingTimeInterval(s)) }

    private func device(_ id: String, _ name: String, online: Bool) -> DeviceSummary {
        DeviceSummary(id: id, name: name, role: .tentacle, kind: .desktop, publicKey: nil, encryptionKey: nil,
                      online: online, lastSeen: "2026-11-20T10:00:00Z", createdAt: nil)
    }

    /// The mockup's iPhone rows (iPhone has no "this machine", so no starting).
    private func makeApp(signedIn: Bool) throws -> AppState {
        let app = AppState(testDatabase: try MessageDatabase(databaseURL: root.appendingPathComponent("\(UUID()).sqlite")))
        // Before the first sign-in the cached list is restored all offline.
        app.deviceStore.setDevices([device("studio", "Studio Mac", online: signedIn), device("build", "Build Box", online: false),
                                    device("desk", "Desk PC", online: signedIn)])
        app.deviceStore.setGreeting("studio", name: "Studio Mac",
                                    agents: [AgentCapabilities(type: "code", id: "claude", models: ["claude-opus"], modelDetails: nil)],
                                    version: nil)
        let rows: [(String, String, String, String, String, String)] = [
            ("s-release", "studio", "Studio Mac", "Release train", "Working on Release train.", "claude-opus"),
            ("s-windows", "build", "Build Box", "Windows polish", "Working on Windows polish.", "claude-opus"),
            ("s-docs", "old-macbook", "Old MacBook", "Docs pass", "Updated the setup guide.", "claude-opus"),
            ("s-flaky", "desk", "Desk PC", "Fix flaky tests", "Tests are green.", "gpt-5"),
        ]
        let now = Date()
        for (i, row) in rows.enumerated() {
            let created = now.addingTimeInterval(Double(-600 * (i + 1)))
            app.sessionStore.sessions[row.0] = SessionInfo(
                id: row.0, deviceId: row.1, deviceName: row.2, agent: "claude", model: row.5, title: row.3,
                state: .idle, mode: .auto, lastSeq: 3, readSeq: 3, messageCount: 3, createdAt: created, pinned: false)
            app.sessionStore.sessionPreviews[row.0] = SessionPreview(
                text: row.4, type: "agent", timestamp: ISO8601.withFractional.string(from: created))
            // The cached conversation (a returning user's cold start shows it
            // with its composer, as in the mockup's chat).
            app.messageStore.ingestBatch(row.0, [ChatMessage(type: "agent_message", seq: 3, sessionId: row.0, deviceId: nil,
                                                             timestamp: nil, payload: ["content": AnyCodable(row.4)])])
            _ = app.messageStore.loadInitialWindow(row.0)
        }
        app.hasStoredCredentials = true
        app.hasCompletedInitialConnect = signedIn
        app.connectionStatus = signedIn ? .connected : .connecting
        return app
    }

    /// A fresh window per appearance (Liquid Glass adapts when shown).
    private func shoot<V: View>(_ view: V, _ name: String, settle: Double = 0.8) throws {
        for (suffix, style) in [("light", UIUserInterfaceStyle.light), ("dark", .dark)] {
            window?.isHidden = true; window?.rootViewController = nil
            let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
            let window = UIWindow(windowScene: scene)
            window.overrideUserInterfaceStyle = style
            window.rootViewController = UIHostingController(rootView: AnyView(view))
            window.makeKeyAndVisible()
            self.window = window
            drain(settle)
            let image = UIGraphicsImageRenderer(bounds: window.bounds).image { _ in
                window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
            }
            try XCTUnwrap(image.pngData()).write(to: dir.appendingPathComponent("\(name)-\(suffix).png"))
            // drawHierarchy draws Liquid Glass from a snapshot (a glass card
            // showed a faint copy of the header above it): with
            // TEST_RUNNER_KRAKI_CONNSTATE_SCREEN=1 the page stays up while
            // `xcrun simctl io … screenshot` captures the composited screen.
            if ProcessInfo.processInfo.environment["KRAKI_CONNSTATE_SCREEN"] == "1" {
                let marker = dir.appendingPathComponent("\(name)-\(suffix).ready")
                try Data().write(to: marker)
                let deadline = Date().addingTimeInterval(15)
                while FileManager.default.fileExists(atPath: marker.path), Date() < deadline { drain(0.2) }
            }
        }
    }

    /// ① Signed in: green, gray + "offline", ring (computer missing from the
    /// list), amber (online, greeting pending).
    func testShot1Rows() throws {
        let app = try makeApp(signedIn: true)
        try shoot(MainTabView(allowsInitialNavigation: false).environment(app), "ios-1-rows")
    }

    /// ② A returning user's cold start whose sign-in takes longer than 2 s.
    func testShot2Connecting() throws {
        let app = try makeApp(signedIn: false)
        drain(AppState.reconnectingIndicatorDelay + 0.4)
        XCTAssertTrue(app.showsReconnecting)
        try shoot(MainTabView(allowsInitialNavigation: false).environment(app), "ios-2-connecting")
    }

    /// ③ The chat: not connected yet ("Connecting…" with a spinner, no
    /// offline notice) and its computer truly offline (notice unchanged).
    func testShot3Chat() throws {
        let cold = try makeApp(signedIn: false)
        drain(AppState.reconnectingIndicatorDelay + 0.4)
        try shoot(NavigationStack { SessionDetailView(sessionId: "s-windows") }.environment(cold), "ios-3-chat-unknown", settle: 1.2)
        let app = try makeApp(signedIn: true)
        try shoot(NavigationStack { SessionDetailView(sessionId: "s-windows") }.environment(app), "ios-3-chat-offline", settle: 1.2)
    }

    /// ④ Before the first sign-in: Devices (one "Computers" group, rings,
    /// "Status unknown"), the new-session picker and Session Info.
    func testShot4DevicesPickerInfo() throws {
        let app = try makeApp(signedIn: false)
        try shoot(NavigationStack { DeviceListView() }.environment(app), "ios-4-devices")
        // Long enough for the push to the picker to finish (no faded title left).
        try shoot(NewSessionSheet(opensOnDevicePicker: true).environment(app), "ios-4-new-session", settle: 4.0)
        let session = try XCTUnwrap(app.sessionStore.sessions["s-windows"])
        try shoot(SessionInfoSheet(session: session).environment(app), "ios-4-session-info")
    }
}
#endif
