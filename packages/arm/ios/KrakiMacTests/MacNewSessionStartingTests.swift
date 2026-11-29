#if os(macOS) && DEBUG
import AppKit
import SwiftUI
import XCTest
@testable import Kraki_Dev

/// This Mac while its service comes online, in the new-session composer: its
/// picker row says "Starting…" with a spinner (not Offline, "Open Kraki on it
/// to use it") and the status under the box says "This Mac is starting…", not
/// "No computer is online" — as its sidebar rows say "starting".
@MainActor
final class MacNewSessionStartingTests: XCTestCase {
    private var window: NSWindow?
    private var savedLast: String?

    override func setUp() async throws { savedLast = SessionPrefs.lastDeviceId() }
    override func tearDown() async throws {
        window?.contentView = nil; window = nil
        if let savedLast { SessionPrefs.saveLastDevice(savedLast) }
    }

    private func device(_ id: String, _ name: String, online: Bool) -> DeviceSummary {
        DeviceSummary(id: id, name: name, role: .tentacle, kind: .desktop, publicKey: nil, encryptionKey: nil,
                      online: online, lastSeen: nil, createdAt: nil)
    }

    /// Every label and value VoiceOver would read in `view`, rendered off screen.
    private func texts<V: View>(_ view: V, size: NSSize) -> [String] {
        let host = NSHostingView(rootView: view)
        let window = NSWindow(contentRect: NSRect(x: -20_000, y: -20_000, width: size.width, height: size.height),
                              styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        self.window = window
        host.layoutSubtreeIfNeeded()
        RunLoop.main.run(until: Date().addingTimeInterval(0.5))
        host.layoutSubtreeIfNeeded()
        var out: [String] = []
        func walk(_ element: AnyObject) {
            if let label = element.accessibilityLabel?(), !label.isEmpty { out.append(label) }
            let value: Any?? = element.accessibilityValue?()
            if let text = value as? String, !text.isEmpty { out.append(text) }
            for child in element.accessibilityChildren?() ?? [] { walk(child as AnyObject) }
        }
        walk(host)
        return out
    }

    func testPickerListsThisMacStartingNotOffline() {
        let mac = device("mac", "Macbook", online: false), box = device("box", "Build Box", online: false)
        let shown = texts(DeviceChoiceList(online: [], offline: [mac, box], localId: "mac", startingId: "mac",
                                           selected: "", choose: { _ in }).frame(width: 280),
                          size: NSSize(width: 280, height: 220))
        XCTAssertEqual(shown.filter { $0.contains("Open Kraki on it to use it") }.count, 1, "only Build Box: \(shown)")
        XCTAssertTrue(shown.contains { $0.contains("Starting…") }, "\(shown)")
        // Its start failed or it stayed off the relay past the grace: offline.
        let offline = texts(DeviceChoiceList(online: [], offline: [mac, box], localId: "mac", startingId: nil,
                                             selected: "", choose: { _ in }).frame(width: 280),
                            size: NSSize(width: 280, height: 220))
        XCTAssertEqual(offline.filter { $0.contains("Open Kraki on it to use it") }.count, 2, "\(offline)")
    }

    func testStatusLineSaysThisMacIsStartingNotNoComputerOnline() throws {
        try requireForegroundUITests() // mounts the whole composer (off screen)
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("composer-starting-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: root) }
        let app = AppState(testDatabase: try MessageDatabase(databaseURL: root.appendingPathComponent("m.sqlite")))
        app.deviceStore.setDevices([device("mac", "Macbook", online: false), device("box", "Build Box", online: false)])
        app.hasCompletedInitialConnect = true
        let composer = NewSessionComposer()
            .environment(app).environment(TentacleCLIManager())
            .environment(\.startingComputerId, "mac")
            .frame(width: 640, height: 240)
        let shown = texts(composer, size: NSSize(width: 640, height: 240))
        XCTAssertTrue(shown.contains { $0.contains("This Mac is starting…") }, "\(shown)")
        XCTAssertFalse(shown.contains { $0.contains("No computer is online") }, "\(shown)")
    }
}
#endif
