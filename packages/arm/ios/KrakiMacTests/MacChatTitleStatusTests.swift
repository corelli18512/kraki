import AppKit
import SwiftUI
import XCTest
@testable import Kraki_Dev

/// Mockup v2 ③: while the relay link is down (a cold start or a reconnect
/// past the 2 s debounce) the open conversation's title reads "Connecting…"
/// with a spinner, as on iPhone and web; once connected, its title again.
@MainActor
final class MacChatTitleStatusTests: XCTestCase {
    private var root: URL!
    private var window: NSWindow?

    override func setUpWithError() throws {
        try requireForegroundUITests() // mounts the main window (off screen)
        root = FileManager.default.temporaryDirectory.appendingPathComponent("mac-title-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        DeviceTrustTesting.localKrakiHome = root
    }

    override func tearDown() {
        DeviceTrustTesting.localKrakiHome = nil
        window?.contentView = nil
        window = nil
        if let root { try? FileManager.default.removeItem(at: root) }
        super.tearDown()
    }

    private func drain(_ seconds: TimeInterval) { RunLoop.main.run(until: Date().addingTimeInterval(seconds)) }

    private func find(_ identifier: String, in element: AnyObject) -> AnyObject? {
        if element.accessibilityIdentifier?() == identifier { return element }
        for child in element.accessibilityChildren?() ?? [] {
            if let found = find(identifier, in: child as AnyObject) { return found }
        }
        return nil
    }

    func testTitleSaysConnectingWhileNotConnectedYet() throws {
        let app = AppState(testDatabase: try MessageDatabase(databaseURL: root.appendingPathComponent("m.sqlite")))
        app.testOutboundMessageHandler = { _, _, _ in true }
        app.hasStoredCredentials = true
        app.hasCompletedInitialConnect = false
        app.deviceStore.setDevices([DeviceSummary(id: "box", name: "Build Box", role: .tentacle, kind: .desktop,
                                                  publicKey: nil, encryptionKey: nil, online: false,
                                                  lastSeen: nil, createdAt: nil)])
        app.sessionStore.sessions["s1"] = SessionInfo(
            id: "s1", deviceId: "box", deviceName: "Build Box", agent: "claude", title: "Windows polish",
            state: .idle, mode: .auto, lastSeq: 0, readSeq: 0, messageCount: 0, createdAt: Date(), pinned: false)
        app.connectionStatus = .connecting
        drain(AppState.reconnectingIndicatorDelay + 0.4)
        XCTAssertTrue(app.showsReconnecting)

        let host = NSHostingView(rootView: MainWindowView(initialSelectedSessionId: "s1",
                                                          selectionNotificationScope: "mac-title-status")
            .environment(app).environment(TentacleCLIManager()))
        let window = NSWindow(contentRect: NSRect(x: -20_000, y: -20_000, width: 980, height: 520),
                              styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        self.window = window
        host.layoutSubtreeIfNeeded()
        drain(0.8)
        func titleLabel() -> String? {
            host.layoutSubtreeIfNeeded()
            return find("mac.chat.title", in: host)?.accessibilityLabel?()
        }
        XCTAssertEqual(titleLabel(), "Connecting…", "the title area says it, as on iPhone")

        app.hasCompletedInitialConnect = true
        app.connectionStatus = .connected
        drain(0.5)
        XCTAssertEqual(titleLabel(), "Windows polish")
    }
}
