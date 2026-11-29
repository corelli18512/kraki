import XCTest
@testable import Kraki

/// "Reconnecting" is shown only for outages that last: a transport blip that
/// recovers within the debounce never flashes a warning (G8).
@MainActor
final class ReconnectingIndicatorTests: XCTestCase {
    private func settle(_ seconds: TimeInterval) {
        RunLoop.main.run(until: Date().addingTimeInterval(seconds))
    }

    func testBlipsAreHiddenAndLastingOutagesShown() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("kraki-reconnect-\(UUID())")
        defer { try? FileManager.default.removeItem(at: root) }
        let app = AppState(testDatabase: try MessageDatabase(databaseURL: root.appendingPathComponent("m.sqlite")))
        app.connectionStatus = .connected
        XCTAssertFalse(app.showsReconnecting)

        app.connectionStatus = .connecting
        settle(0.5)
        app.connectionStatus = .connected
        settle(AppState.reconnectingIndicatorDelay + 0.3)
        XCTAssertFalse(app.showsReconnecting, "a sub-debounce blip never shows")

        app.connectionStatus = .disconnected
        settle(0.3)
        XCTAssertFalse(app.showsReconnecting)
        settle(AppState.reconnectingIndicatorDelay)
        XCTAssertTrue(app.showsReconnecting, "a lasting outage is shown")

        app.connectionStatus = .connected
        XCTAssertFalse(app.showsReconnecting, "recovery clears it at once")
    }

    /// K-011: cold launch of a returning user while the relay cannot be
    /// reached. The shell is up from cache; it must say it is connecting (not
    /// "Signing in…", which reads as signed out), never blame the computer.
    func testColdLaunchWithUnreachableRelaySaysConnectingAndBlamesNoComputer() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("kraki-cold-\(UUID())")
        defer { try? FileManager.default.removeItem(at: root) }
        let app = AppState(testDatabase: try MessageDatabase(databaseURL: root.appendingPathComponent("m.sqlite")))
        app.hasCompletedInitialConnect = false
        app.hasStoredCredentials = true
        app.connectionStatus = .connecting
        settle(AppState.reconnectingIndicatorDelay + 0.3)
        XCTAssertTrue(app.showsReconnecting, "a sign-in that cannot complete is shown")
        XCTAssertEqual(app.conversationTitleStatus(syncing: false), "Connecting…")
        app.connectionStatus = .disconnected // refused attempt between retries
        XCTAssertTrue(app.showsReconnecting)

        // Cached devices are all restored offline: unknown presence is not offline.
        XCTAssertNil(IOSComposerOfflineNotice.text(deviceOnline: false, deviceName: "Studio", presenceKnown: false))
        XCTAssertEqual(IOSComposerOfflineNotice.text(deviceOnline: false, deviceName: "Studio", presenceKnown: true),
                       "Studio is offline — messages will be sent when it reconnects")
        let session = SessionInfo(id: "s", deviceId: "d", deviceName: "Studio", agent: "pi", model: "m", title: "t",
                                  state: .idle, mode: .auto, lastSeq: 1, readSeq: 1, messageCount: 1,
                                  createdAt: Date(), pinned: false)
        let device = DeviceSummary(id: "d", name: "Studio", role: .tentacle, kind: .desktop, publicKey: nil,
                                   encryptionKey: nil, online: false, lastSeen: nil, createdAt: nil)
        let unknown = SessionCardProjection.make(session: session, device: device, preview: nil, draft: nil,
                                                 presenceKnown: false)
        XCTAssertNotEqual(unknown.status, .offline)
        // The card's dot: a hollow ring (unknown), not the solid gray of offline.
        XCTAssertEqual(DevicePresence.resolve(online: unknown.deviceOnline, awaitingGreeting: false), .unknown)
        XCTAssertNil(DevicePresenceDot.color(.unknown), "nil color draws the hollow ring")
        let known = SessionCardProjection.make(session: session, device: device, preview: nil, draft: nil,
                                               presenceKnown: true)
        XCTAssertEqual(DevicePresence.resolve(online: known.deviceOnline, awaitingGreeting: false), .offline)
        XCTAssertNotNil(DevicePresenceDot.color(.offline))
        XCTAssertEqual(DevicePresence.resolve(online: true, awaitingGreeting: false), .online)
        XCTAssertEqual(DevicePresence.resolve(online: true, awaitingGreeting: true), .awaitingGreeting)
        let store = SessionStore(persistenceEnabled: false)
        XCTAssertNotEqual(
            SessionTableController.fingerprint(for: session, store: store, device: device, isAwaitingGreeting: false,
                                               isCompacting: false, presenceKnown: false),
            SessionTableController.fingerprint(for: session, store: store, device: device, isAwaitingGreeting: false,
                                               isCompacting: false, presenceKnown: true),
            "the row refreshes once presence becomes known")

        app.connectionStatus = .connected
        XCTAssertFalse(app.showsReconnecting)
    }

    /// "Signing in…" only for a genuine first sign-in (pairing, OAuth); a
    /// returning user is only connecting, also after a cold start.
    func testOnlyAGenuineFirstSignInSaysSigningIn() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("kraki-first-\(UUID())")
        defer { try? FileManager.default.removeItem(at: root) }
        let app = AppState(testDatabase: try MessageDatabase(databaseURL: root.appendingPathComponent("m.sqlite")))
        app.hasCompletedInitialConnect = false
        app.hasStoredCredentials = false
        XCTAssertEqual(app.connectingStatusText, "Signing in…")
        app.hasStoredCredentials = true
        XCTAssertEqual(app.connectingStatusText, "Connecting…")
        app.hasStoredCredentials = false
        app.hasCompletedInitialConnect = true
        XCTAssertEqual(app.connectingStatusText, "Connecting…")
    }

    /// Mockup v2: before this launch's first sign-in no screen calls a
    /// computer offline. The filter menu shows only the count, the device
    /// page "—" for Last online, the session info "Unknown"; a computer
    /// missing from the list after sign-in is unknown too (as on web).
    func testNoScreenCallsAComputerOfflineBeforeTheFirstSignIn() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("kraki-unknown-\(UUID())")
        defer { try? FileManager.default.removeItem(at: root) }
        let app = AppState(testDatabase: try MessageDatabase(databaseURL: root.appendingPathComponent("m.sqlite")))
        let box = DeviceSummary(id: "box", name: "Build Box", role: .tentacle, kind: .desktop, publicKey: nil,
                                encryptionKey: nil, online: false, lastSeen: "2026-11-01T10:00:00Z", createdAt: nil)
        app.deviceStore.setDevices([box])
        app.hasCompletedInitialConnect = false
        let unknown = app.devicePresence("box")
        XCTAssertEqual(unknown, .unknown)
        XCTAssertEqual(SessionListHeader.filterDetail("3 sessions", presence: unknown), "3 sessions")
        XCTAssertEqual(DeviceDetailView.lastOnline(box, presenceKnown: false, formatted: "Nov 1"), "—")
        XCTAssertEqual(unknown.statusLabel, "Unknown")
        XCTAssertEqual(unknown.listDetail, "Status unknown")
        XCTAssertTrue(NewSessionSheet.isPickable(unknown), "the picker does not grey it out as offline")
        XCTAssertEqual(ComputerTrustState.pairing.explanation(computer: "Build Box", presence: unknown),
                       "Confirming the pairing with Build Box…", "pairing text")
        XCTAssertEqual(DeviceUpdateSection.remoteUpdateFooter(box, presence: unknown),
                       "Kraki restarts on Build Box. This takes about a minute; running sessions are asked about first.")

        app.hasCompletedInitialConnect = true
        let offline = app.devicePresence("box")
        XCTAssertEqual(offline, .offline)
        XCTAssertEqual(SessionListHeader.filterDetail("3 sessions", presence: offline), "Offline · 3 sessions")
        XCTAssertEqual(DeviceDetailView.lastOnline(box, presenceKnown: true, formatted: "Nov 1"), "Nov 1")
        XCTAssertEqual(offline.statusLabel, "Offline")
        XCTAssertNil(offline.listDetail)
        XCTAssertFalse(NewSessionSheet.isPickable(offline))
        XCTAssertEqual(ComputerTrustState.pairing.explanation(computer: "Build Box", presence: offline),
                       "Build Box is offline. Pairing finishes automatically when it's back online.")
        XCTAssertEqual(DeviceUpdateSection.remoteUpdateFooter(box, presence: offline), "Available when Build Box is online.")
        XCTAssertEqual(app.devicePresence("gone"), .unknown, "missing from the list: unknown, not offline")
    }

    /// Only computers send a greeting: an online phone or this app is green
    /// after sign-in, never amber forever; a computer is amber until its
    /// greeting lands (through the real `DeviceStore` paths).
    func testOnlyAComputerWaitsForItsGreeting() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("kraki-greeting-\(UUID())")
        defer { try? FileManager.default.removeItem(at: root) }
        let app = AppState(testDatabase: try MessageDatabase(databaseURL: root.appendingPathComponent("m.sqlite")))
        func device(_ id: String, _ role: DeviceRole, online: Bool = true) -> DeviceSummary {
            DeviceSummary(id: id, name: id, role: role, kind: nil, publicKey: nil,
                          encryptionKey: nil, online: online, lastSeen: nil, createdAt: nil)
        }
        app.hasCompletedInitialConnect = true
        app.deviceStore.setDevices([device("box", .tentacle), device("phone", .app)])
        XCTAssertEqual(app.devicePresence("phone"), .online, "a phone never sends a greeting")
        XCTAssertEqual(app.devicePresence("box"), .awaitingGreeting)
        app.deviceStore.setGreeting("box", name: "box", agents: [], version: nil)
        XCTAssertEqual(app.devicePresence("box"), .online)

        app.deviceStore.addDevice(device("browser", .app))
        XCTAssertEqual(app.devicePresence("browser"), .online, "device_joined")
        app.deviceStore.setOnline("phone", false)
        app.deviceStore.setOnline("phone", true)
        XCTAssertEqual(app.devicePresence("phone"), .online)
        app.deviceStore.setOnline("box", false)
        app.deviceStore.setOnline("box", true)
        XCTAssertEqual(app.devicePresence("box"), .awaitingGreeting)
        XCTAssertEqual(app.deviceStore.pendingGreetingIds, ["box"])
    }

    /// The card's title tag and dot follow one presence: "offline" only for a
    /// computer known to be offline; amber while its greeting is pending.
    func testCardPresenceTagAndDot() throws {
        let session = SessionInfo(id: "s1", deviceId: "box", deviceName: "Build Box", agent: "pi", model: "m",
                                  title: "Windows polish", state: .idle, mode: .auto, lastSeq: 1, readSeq: 1,
                                  messageCount: 1, createdAt: Date(), pinned: false)
        func device(online: Bool) -> DeviceSummary {
            DeviceSummary(id: "box", name: "Build Box", role: .tentacle, kind: .desktop, publicKey: nil,
                          encryptionKey: nil, online: online, lastSeen: nil, createdAt: nil)
        }
        let offline = SessionCardProjection.make(session: session, device: device(online: false), preview: nil, draft: nil)
        XCTAssertEqual(offline.devicePresence(awaitingGreeting: false), .offline)
        let unknown = SessionCardProjection.make(session: session, device: device(online: false), preview: nil, draft: nil,
                                                 presenceKnown: false)
        XCTAssertEqual(unknown.devicePresence(awaitingGreeting: false), .unknown)
        let greeting = SessionCardProjection.make(session: session, device: device(online: true), preview: nil, draft: nil)
        XCTAssertEqual(greeting.devicePresence(awaitingGreeting: true), .awaitingGreeting)
        XCTAssertNil(DevicePresenceDot.color(.starting), "starting draws a spinner")
    }
}
