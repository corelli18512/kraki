import AppKit
import XCTest
import Observation
import SwiftUI
@testable import Kraki_Dev

/// "Is this Mac online" — the one status the menu bar, the menus and Settings
/// show (MacPresence.swift). Pure decisions only: no launchd, no login items.
@MainActor
final class MacPresenceTests: XCTestCase {

    private let installed = TentacleCLIManager.InstallState.available(path: "/x/kraki", version: "1")

    private func status(
        _ daemon: TentacleCLIManager.DaemonState,
        install: TentacleCLIManager.InstallState? = nil,
        mode: TentacleMode = .builtIn,
        role: BuiltInTentacle.ThisMacRole = .runsAgents
    ) -> MacOnlineStatus {
        MacOnlineStatus.resolve(installState: install ?? installed, daemonState: daemon, mode: mode, role: role)
    }

    // MARK: Status

    func testDaemonStatesMapToOnlineWording() {
        XCTAssertEqual(status(.running(pid: 42)), .online)
        XCTAssertEqual(status(.starting), .goingOnline)
        XCTAssertEqual(status(.stopping), .goingOffline)
        XCTAssertEqual(status(.stopped), .offline)
        XCTAssertEqual(status(.needsApproval), .needsLoginItems)
        XCTAssertEqual(status(.error("boom")), .problem("boom"))
        XCTAssertEqual(status(.unknown), .checking)
        XCTAssertEqual(status(.running(pid: 1), install: .unknown), .checking)
    }

    func testRunningButOffTheServerIsNotOnline() {
        // Moved house, Wi-Fi down: the service runs but the phone can't reach it.
        let reconnecting = MacOnlineStatus.resolve(
            installState: installed, daemonState: .running(pid: 42), mode: .builtIn, role: .runsAgents,
            relayReachable: false)
        XCTAssertEqual(reconnecting, .reconnecting)
        XCTAssertFalse(reconnecting.isOnline)
        XCTAssertFalse(reconnecting.needsFixing, "a network blip is not a broken install")
        XCTAssertLessThan(MacMenuBarIcon.alpha(for: .reconnecting), 1)
        // Reachability only matters while the service runs.
        XCTAssertEqual(MacOnlineStatus.resolve(
            installState: installed, daemonState: .stopped, mode: .builtIn, role: .runsAgents,
            relayReachable: false), .offline)
    }

    func testRelayDownNeedsAGracePeriodBeforeItShows() {
        let now = Date()
        XCTAssertTrue(TentacleCLIManager.relayStateIsUp("connected"))
        XCTAssertTrue(TentacleCLIManager.relayStateIsUp(nil), "older daemons don't report it")
        for state in ["connecting", "authenticating", "disconnected"] {
            XCTAssertFalse(TentacleCLIManager.relayStateIsUp(state), state)
        }
        XCTAssertTrue(TentacleCLIManager.relayReachable(downSince: nil, now: now))
        XCTAssertTrue(TentacleCLIManager.relayReachable(downSince: now.addingTimeInterval(-3), now: now),
                      "a relay redeploy or Wi-Fi roam never flashes the menu bar")
        XCTAssertFalse(TentacleCLIManager.relayReachable(
            downSince: now.addingTimeInterval(-(TentacleCLIManager.relayDownGrace + 1)), now: now))
    }

    /// The stored flag flips on the poll after the grace period, so the menu
    /// bar (which observes it) is invalidated without any other state change.
    func testRelayReachableFlipsOnTheFirstPollPastTheGrace() {
        let cli = TentacleCLIManager()
        let t0 = Date()
        cli.applyRelayState("connected", now: t0)
        XCTAssertTrue(cli.relayReachable)
        cli.applyRelayState("connecting", now: t0.addingTimeInterval(1))
        XCTAssertTrue(cli.relayReachable, "within the grace period")
        cli.applyRelayState("connecting", now: t0.addingTimeInterval(4))
        XCTAssertTrue(cli.relayReachable)
        // The menu bar reads onlineStatus; with only identical values written
        // since the first down poll it must still be told when the grace ends.
        var invalidated = false
        withObservationTracking { _ = cli.onlineStatus } onChange: { invalidated = true }
        cli.applyRelayState("connecting", now: t0.addingTimeInterval(12))
        XCTAssertTrue(invalidated, "observers are notified when the grace runs out")
        XCTAssertFalse(cli.relayReachable, "same relayState string, but the grace ran out")
        cli.applyRelayState("connected", now: t0.addingTimeInterval(15))
        XCTAssertTrue(cli.relayReachable)
        XCTAssertNil(cli.relayDownSince)
        cli.applyRelayState(nil, now: t0.addingTimeInterval(40))
        XCTAssertTrue(cli.relayReachable, "older daemons report nothing")
    }

    func testRemoteOnlyMacIsNeverOffline() {
        // Nothing runs here by choice; that is not "offline".
        XCTAssertEqual(status(.stopped, role: .remoteOnly), .controlsOthersOnly)
        XCTAssertEqual(status(.unknown, install: .notFound, mode: .external), .controlsOthersOnly)
        // The remote-only choice belongs to the built-in tentacle only.
        XCTAssertEqual(status(.running(pid: 7), mode: .external, role: .remoteOnly), .online)
    }

    // MARK: This Mac's own sessions while it comes online

    /// Relaunching Kraki brings this Mac back online (quitting took it
    /// offline): until it is, its sessions read "starting", like the menu
    /// bar's "This Mac is going online…", not offline.
    func testThisMacIsComingOnlineWhileCheckingStartingOrNotYetOnTheRelay() {
        XCTAssertTrue(TentacleCLIManager.isComingOnline(.checking, relayState: nil))
        XCTAssertTrue(TentacleCLIManager.isComingOnline(.goingOnline, relayState: nil))
        XCTAssertTrue(TentacleCLIManager.isComingOnline(.online, relayState: "connecting"),
                      "running, not on the relay yet")
        XCTAssertFalse(TentacleCLIManager.isComingOnline(.online, relayState: "connected"))
        XCTAssertFalse(TentacleCLIManager.isComingOnline(.online, relayState: nil), "older daemons report nothing")
        for settled: MacOnlineStatus in [.offline, .reconnecting, .goingOffline, .needsLoginItems,
                                         .problem("boom"), .controlsOthersOnly] {
            XCTAssertFalse(TentacleCLIManager.isComingOnline(settled, relayState: "connecting"), "\(settled)")
        }
    }

    func testStartingComputerIsThisMacsOwnFromItsFilesBeforeTheFirstPoll() throws {
        let home = FileManager.default.temporaryDirectory.appendingPathComponent("kraki-starting-\(UUID())")
        try FileManager.default.createDirectory(at: home, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: home); DeviceTrustTesting.localKrakiHome = nil }
        try "dev_this_mac\n".write(to: home.appendingPathComponent("device-id"), atomically: true, encoding: .utf8)
        DeviceTrustTesting.localKrakiHome = home
        let cli = TentacleCLIManager()
        XCTAssertEqual(cli.onlineStatus, .checking)
        XCTAssertEqual(cli.startingComputerId, "dev_this_mac")
    }

    /// The unified row: a spinner before the machine name (no title tag);
    /// the preview line stays as it is.
    func testThisMacsOfflineSessionsReadStartingAndOthersStayOffline() {
        let session = SessionInfo(id: "s1", deviceId: "mac", deviceName: "Macbook", agent: "pi", model: "m",
                                  title: "Release train", state: .idle, mode: .auto, lastSeq: 1, readSeq: 1,
                                  messageCount: 1, createdAt: Date(), pinned: false)
        func device(online: Bool) -> DeviceSummary {
            DeviceSummary(id: "mac", name: "Macbook", role: .tentacle, kind: .desktop, publicKey: nil,
                          encryptionKey: nil, online: online, lastSeen: nil, createdAt: nil)
        }
        let preview = SessionPreview(text: "Fixed the waveform.", type: "agent", timestamp: "")
        let starting = SessionCardProjection.make(session: session, device: device(online: false), preview: preview,
                                                  draft: nil, deviceStarting: true)
        XCTAssertEqual(starting.devicePresence(awaitingGreeting: false), .starting)
        XCTAssertEqual(starting.status, .agentMessage, "the preview line is normal, not offline")
        let offline = SessionCardProjection.make(session: session, device: device(online: false), preview: preview, draft: nil)
        XCTAssertEqual(offline.devicePresence(awaitingGreeting: false), .offline, "other computers: offline as before")
        XCTAssertEqual(offline.status, .offline)
        let online = SessionCardProjection.make(session: session, device: device(online: true), preview: preview,
                                                draft: nil, deviceStarting: true)
        XCTAssertEqual(online.devicePresence(awaitingGreeting: false), .online, "online: normal")
        // Before this launch's first sign-in this Mac still reads starting
        // (its service is coming online), the others unknown.
        XCTAssertEqual(SessionCardProjection.make(session: session, device: device(online: false), preview: preview,
                                                  draft: nil, presenceKnown: false, deviceStarting: true)
            .devicePresence(awaitingGreeting: false), .starting)
        XCTAssertEqual(SessionCardProjection.make(session: session, device: device(online: false), preview: preview,
                                                  draft: nil, presenceKnown: false)
            .devicePresence(awaitingGreeting: false), .unknown)
    }

    /// The owner's call after using 0.2.94: a "starting" tag on every row of
    /// this Mac is too much. Only the dot before the machine name spins; the
    /// title keeps nothing next to it. "offline" stays.
    func testAStartingRowHasNoTitleTagOnlyTheSpinnerDot() {
        func width(_ presence: DevicePresence) -> CGFloat {
            NSHostingView(rootView: DevicePresenceTitleTag(presence: presence)).fittingSize.width
        }
        XCTAssertGreaterThan(width(.offline), 0, "offline keeps its tag")
        XCTAssertEqual(width(.starting), 0, "no starting tag")
        XCTAssertGreaterThan(NSHostingView(rootView: DevicePresenceDot(presence: .starting, size: 7)).fittingSize.width, 0,
                             "the spinner dot stays")
    }

    /// The composer: "Macbook is starting — …" with a spinner while this Mac
    /// comes online; nothing while presence is unknown; offline unchanged.
    func testComposerHintSaysStartingWhileThisMacComesOnline() {
        XCTAssertEqual(MacComposerOfflineHint.hint(presence: .starting, deviceName: "Macbook"),
                       .init(text: "Macbook is starting — messages will be sent when it's online", starting: true))
        XCTAssertEqual(MacComposerOfflineHint.hint(presence: .offline, deviceName: "Macbook"),
                       .init(text: "Macbook is offline — messages will be sent when it reconnects", starting: false))
        XCTAssertNil(MacComposerOfflineHint.hint(presence: .unknown, deviceName: "Macbook"))
        XCTAssertNil(MacComposerOfflineHint.hint(presence: .online, deviceName: "Macbook"))
        XCTAssertNil(MacComposerOfflineHint.hint(presence: .awaitingGreeting, deviceName: "Macbook"))
        // The Stop tooltip does not call it offline either.
        XCTAssertEqual(MacControlHelp.primary(.stop(stopping: false), canSend: false, deviceReachable: false,
                                              deviceName: "Macbook", presence: .starting), "Macbook is starting")
        XCTAssertEqual(MacControlHelp.primary(.stop(stopping: false), canSend: false, deviceReachable: false,
                                              deviceName: "Macbook", presence: .unknown), "Connecting…")
        XCTAssertEqual(MacControlHelp.primary(.stop(stopping: false), canSend: false, deviceReachable: false,
                                              deviceName: "Macbook", presence: .offline), "Macbook is offline")
    }

    /// The empty conversation's "The session device is offline…" only for a
    /// computer known to be offline.
    func testEmptyConversationBlamesOnlyAKnownOfflineComputer() {
        XCTAssertTrue(MacChatView.emptyConversationSaysOffline(.offline, deviceOnline: false))
        XCTAssertFalse(MacChatView.emptyConversationSaysOffline(.unknown, deviceOnline: false), "before the first sign-in")
        XCTAssertFalse(MacChatView.emptyConversationSaysOffline(.starting, deviceOnline: false), "this Mac starting")
        XCTAssertFalse(MacChatView.emptyConversationSaysOffline(.online, deviceOnline: true))
    }

    /// One presence for every Mac screen (rows, Devices, picker, session
    /// info): unknown before the first sign-in or for a computer missing from
    /// the list, amber while its greeting is pending, starting for this Mac.
    func testDevicePresenceForEveryScreen() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("kraki-presence-\(UUID())")
        defer { try? FileManager.default.removeItem(at: root) }
        let app = AppState(testDatabase: try MessageDatabase(databaseURL: root.appendingPathComponent("m.sqlite")))
        func device(_ id: String, online: Bool) -> DeviceSummary {
            DeviceSummary(id: id, name: id, role: .tentacle, kind: .desktop, publicKey: nil,
                          encryptionKey: nil, online: online, lastSeen: nil, createdAt: nil)
        }
        app.deviceStore.setDevices([device("on", online: true), device("off", online: false), device("mac", online: false)])
        app.deviceStore.setGreeting("on", name: "on", agents: [], version: nil)
        app.hasCompletedInitialConnect = false
        XCTAssertEqual(app.devicePresence("on"), .unknown)
        XCTAssertEqual(app.devicePresence("off"), .unknown)
        XCTAssertEqual(app.devicePresence("mac", startingComputerId: "mac"), .starting)
        XCTAssertEqual(DevicePresence.unknown.listDetail, "Status unknown")
        XCTAssertEqual(DevicePresence.starting.listDetail, "Starting…")
        XCTAssertEqual(DevicePresence.unknown.statusLabel, "Unknown")

        app.hasCompletedInitialConnect = true
        XCTAssertEqual(app.devicePresence("on"), .online)
        XCTAssertEqual(app.devicePresence("off"), .offline)
        XCTAssertEqual(app.devicePresence("off", startingComputerId: "mac"), .offline, "only this Mac starts")
        XCTAssertEqual(app.devicePresence("mac", startingComputerId: "mac"), .starting)
        XCTAssertEqual(app.devicePresence("missing"), .unknown, "not in the list: unknown, as on web")
        app.deviceStore.setOnline("off", true)
        XCTAssertEqual(app.devicePresence("off"), .awaitingGreeting, "online, greeting pending: amber")
        XCTAssertNil(DevicePresence.online.listDetail)
    }

    /// Settings › Devices lists phones and this app: online, they are green
    /// after sign-in (only computers send a greeting); a computer is amber
    /// until its greeting lands. Through the real `DeviceStore` paths.
    func testOnlyAComputerIsAmberInDevices() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("kraki-greeting-\(UUID())")
        defer { try? FileManager.default.removeItem(at: root) }
        let app = AppState(testDatabase: try MessageDatabase(databaseURL: root.appendingPathComponent("m.sqlite")))
        func device(_ id: String, _ role: DeviceRole) -> DeviceSummary {
            DeviceSummary(id: id, name: id, role: role, kind: nil, publicKey: nil,
                          encryptionKey: nil, online: true, lastSeen: nil, createdAt: nil)
        }
        app.hasCompletedInitialConnect = true
        app.deviceStore.setDevices([device("mac", .tentacle), device("phone", .app), device("self", .app)])
        XCTAssertEqual(app.devicePresence("phone"), .online)
        XCTAssertEqual(app.devicePresence("self"), .online, "this app itself")
        XCTAssertEqual(app.devicePresence("mac"), .awaitingGreeting)
        app.deviceStore.setGreeting("mac", name: "mac", agents: [], version: nil)
        XCTAssertEqual(app.devicePresence("mac"), .online)
        app.deviceStore.addDevice(device("browser", .app))
        app.deviceStore.setOnline("phone", true)
        XCTAssertEqual(app.devicePresence("browser"), .online)
        XCTAssertEqual(app.devicePresence("phone"), .online)
    }

    /// 2026-12-02: the edge relay restarted, this Mac's Head connection was
    /// replaced while its local link stayed up, and this Mac's own computer
    /// stayed amber for good: its Tentacle greets once per link and a linked
    /// app's `device_joined` changes nothing for it.
    func testThisMacsComputerOnTheLocalLinkKeepsItsGreetingThroughAHeadReconnect() throws {
        // The test host must never reach the real Tentacle on this Mac.
        setenv("KRAKI_LOCAL_LINK", "0", 1)
        defer { unsetenv("KRAKI_LOCAL_LINK") }
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("kraki-link-greeting-\(UUID())")
        defer { try? FileManager.default.removeItem(at: root) }
        func makeApp(_ name: String) throws -> AppState {
            AppState(testDatabase: try MessageDatabase(databaseURL: root.appendingPathComponent("\(name).sqlite")))
        }
        func device(_ id: String, _ role: DeviceRole) -> DeviceSummary {
            DeviceSummary(id: id, name: id, role: role, kind: .desktop, publicKey: nil,
                          encryptionKey: nil, online: true, lastSeen: nil, createdAt: nil)
        }
        let list = [device("mac", .tentacle), device("box", .tentacle), device("self", .app)]
        func signIn(_ app: AppState) {
            app.onAuthenticated(deviceId: "self", user: nil, devices: list, githubClientId: nil, relayVersion: nil)
        }
        let app = try makeApp("a")
        signIn(app)
        XCTAssertEqual(app.devicePresence("mac"), .awaitingGreeting)
        app.linkLocallyForTesting("mac")
        // Both greet (as MessageRouter.handleDeviceGreeting stores a greeting).
        for id in ["mac", "box"] {
            app.deviceStore.setDeviceFeatures(id, features: ["idempotent_input"])
            app.deviceStore.markGreeted(id)
        }
        XCTAssertEqual(app.devicePresence("mac"), .online)
        signIn(app) // a new Head connection, the link still up
        XCTAssertEqual(app.devicePresence("mac"), .online, "greeted on the link that stayed up")
        XCTAssertEqual(app.devicePresence("box"), .awaitingGreeting, "a computer reached through the Head greets again")
        app.linkLocallyForTesting(nil)
        signIn(app)
        XCTAssertEqual(app.devicePresence("mac"), .awaitingGreeting, "link down: its next greeting is awaited again")

        // Linked, but no greeting from it in this process yet: amber.
        let fresh = try makeApp("b")
        fresh.linkLocallyForTesting("mac")
        signIn(fresh)
        XCTAssertEqual(fresh.devicePresence("mac"), .awaitingGreeting)
    }

    func testOnlyBrokenStatesNeedFixing() {
        XCTAssertTrue(MacOnlineStatus.needsLoginItems.needsFixing)
        XCTAssertTrue(MacOnlineStatus.problem("x").needsFixing)
        for ok: MacOnlineStatus in [.online, .reconnecting, .offline, .goingOnline, .goingOffline, .checking, .controlsOthersOnly] {
            XCTAssertFalse(ok.needsFixing, "\(ok)")
        }
    }

    func testUserFacingWordingNeverMentionsTheService() {
        let all: [MacOnlineStatus] = [.checking, .online, .reconnecting, .goingOnline, .goingOffline, .offline,
                                      .needsLoginItems, .controlsOthersOnly]
        for s in all {
            let text = ([s.title] + [s.detail].compactMap { $0 }).joined(separator: " ").lowercased()
            for word in ["daemon", "tentacle", "background service", "pid"] {
                XCTAssertFalse(text.contains(word), "\(s): \(text)")
            }
        }
    }

    // MARK: Menu bar icon

    func testIconKeepsItsShapeAndDimsWhenOffline() {
        XCTAssertEqual(MacMenuBarIcon.alpha(for: .online), 1)
        XCTAssertLessThan(MacMenuBarIcon.alpha(for: .goingOnline), 1)
        XCTAssertLessThan(MacMenuBarIcon.alpha(for: .offline), MacMenuBarIcon.alpha(for: .goingOnline))
        XCTAssertEqual(MacMenuBarIcon.alpha(for: .problem("x")), 1)
    }

    func testBadgesPreferProblemsOverWaitingSessions() {
        XCTAssertEqual(MacMenuBarIcon.badge(for: .online, needsYou: false), .none)
        XCTAssertEqual(MacMenuBarIcon.badge(for: .online, needsYou: true), .attention)
        XCTAssertEqual(MacMenuBarIcon.badge(for: .needsLoginItems, needsYou: true), .problem)
        XCTAssertEqual(MacMenuBarIcon.badge(for: .problem("x"), needsYou: false), .problem)
    }

    func testPlainIconIsATemplateAndBadgedIconIsNot() {
        let plain = MacMenuBarIcon.image(status: .online, needsYou: false)
        XCTAssertTrue(plain.isTemplate)
        XCTAssertEqual(plain.size, MacMenuBarIcon.size)
        XCTAssertFalse(MacMenuBarIcon.image(status: .online, needsYou: true).isTemplate)
        XCTAssertFalse(MacMenuBarIcon.image(status: .needsLoginItems, needsYou: false).isTemplate)
        XCTAssertNotNil(NSImage(named: "MenuBarKraki"), "logo silhouette asset missing")
    }

    /// K-250: VoiceOver read the status item only as "Kraki".
    func testStatusItemLabelSaysWhetherThisMacIsOnline() {
        XCTAssertEqual(MacMenuBarIcon.accessibilityLabel(status: .online, isDevBuild: false),
                       "Kraki – \(MacOnlineStatus.online.title)")
        XCTAssertEqual(MacMenuBarIcon.accessibilityLabel(status: .offline, isDevBuild: false),
                       "Kraki – \(MacOnlineStatus.offline.title)")
        XCTAssertEqual(MacMenuBarIcon.image(status: .offline, needsYou: false, isDevBuild: false).accessibilityDescription,
                       "Kraki – \(MacOnlineStatus.offline.title)")
    }

    /// K-359: Kraki Dev's status item looked exactly like the release app's.
    func testDevBuildIconIsMarkedAndStaysATemplate() throws {
        func pixels(_ image: NSImage) throws -> Data {
            let rep = try XCTUnwrap(NSBitmapImageRep(data: try XCTUnwrap(image.tiffRepresentation)))
            return try XCTUnwrap(rep.representation(using: .png, properties: [:]))
        }
        let release = MacMenuBarIcon.image(status: .online, needsYou: false, isDevBuild: false)
        let dev = MacMenuBarIcon.image(status: .online, needsYou: false, isDevBuild: true)
        XCTAssertTrue(dev.isTemplate, "tinted by macOS like the release icon")
        XCTAssertNotEqual(try pixels(dev), try pixels(release), "the Dev icon carries a mark")
        XCTAssertTrue(MacMenuBarIcon.accessibilityLabel(status: .online, isDevBuild: true).hasPrefix("Kraki Dev"))
        XCTAssertTrue(MacMenuBarIcon.isDevBuild, "this test host is Kraki Dev")
    }

    /// K-249: the status row opened Settings on whichever tab was used last.
    func testStatusRowOpensSettingsOnThisMac() {
        PreferencesTabSelection.shared.tab = .about
        MenuBarExtraView.selectThisMacSettingsTab()
        XCTAssertEqual(PreferencesTabSelection.shared.tab, .thisMac)
        PreferencesTabSelection.shared.tab = .general
    }

    // MARK: Needs you

    /// K-251: a title long enough to wrap pushed the reason line out of the menu.
    func testNeedsYouTitleFitsOneMenuLine() {
        let long = String(repeating: "Refactor the session list reconciliation ", count: 4)
        let items = MenuBarNeedsYou.items(
            titles: ["a": long],
            previews: ["a": SessionPreview(text: "?", type: "question", timestamp: "2026-10-07T10:00:00Z")])
        let title = items.first?.title ?? ""
        XCTAssertLessThanOrEqual(title.count, 48)
        XCTAssertTrue(title.hasSuffix("…"))
        XCTAssertEqual(items.first?.reason, "Asked you a question")
    }

    func testNeedsYouListsOnlyPermissionsAndQuestionsOfLiveSessions() {
        let previews: [String: SessionPreview] = [
            "a": SessionPreview(text: "rm -rf build", type: "permission", timestamp: "2026-10-07T10:00:00Z"),
            "b": SessionPreview(text: "Which branch?", type: "question", timestamp: "2026-10-07T11:00:00Z"),
            "c": SessionPreview(text: "Done", type: "agent", timestamp: "2026-10-07T12:00:00Z"),
            "gone": SessionPreview(text: "?", type: "question", timestamp: "2026-10-07T13:00:00Z"),
        ]
        let items = MenuBarNeedsYou.items(titles: ["a": "Fix icon", "b": "Usage", "c": "Docs"], previews: previews)
        XCTAssertEqual(items.map(\.id), ["b", "a"], "newest first; finished and unknown sessions skipped")
        XCTAssertEqual(items.first?.title, "Usage")
        XCTAssertEqual(items.first?.reason, "Asked you a question")
        XCTAssertEqual(items.last?.reason, "Waiting for your approval")
    }

    // MARK: Quitting

    func testOnlyAPersonsQuitTakesThisMacOffline() {
        let core = AEEventClass(kCoreEventClass)
        let quit = AEEventID(kAEQuitApplication)
        // Dock › Quit, `osascript -e 'quit app "Kraki"'`.
        XCTAssertEqual(MacQuitSource.classify(eventClass: core, eventID: quit, hasQuitReason: false), .user)
        // Log out / restart / shut down carry a quit reason.
        XCTAssertEqual(MacQuitSource.classify(eventClass: core, eventID: quit, hasQuitReason: true), .system)
        // Sparkle and our own NSApp.terminate calls have no quit event.
        XCTAssertEqual(MacQuitSource.classify(eventClass: nil, eventID: nil, hasQuitReason: false), .system)
        XCTAssertEqual(MacQuitSource.classify(nil), .system)
        XCTAssertEqual(
            MacQuitSource.classify(eventClass: core, eventID: AEEventID(kAEOpenApplication), hasQuitReason: false),
            .system
        )
    }

    /// Sparkle's "Install and Relaunch" quits through a quit Apple event that
    /// looks like a person's quit; it used to ask "take this Mac offline?".
    func testInstallingAnUpdateNeverAsksToGoOffline() {
        XCTAssertTrue(MacPresenceController.asksBeforeQuitting(
            quittingOffline: false, installingUpdate: false, managesPresence: true, source: .user))
        XCTAssertFalse(MacPresenceController.asksBeforeQuitting(
            quittingOffline: false, installingUpdate: true, managesPresence: true, source: .user))
        XCTAssertFalse(MacPresenceController.asksBeforeQuitting(
            quittingOffline: false, installingUpdate: false, managesPresence: true, source: .system))
        XCTAssertFalse(MacPresenceController.asksBeforeQuitting(
            quittingOffline: true, installingUpdate: false, managesPresence: true, source: .user))
        XCTAssertFalse(MacPresenceController.asksBeforeQuitting(
            quittingOffline: false, installingUpdate: false, managesPresence: false, source: .user))
    }

    /// A remote update (from the phone) quits Kraki with an AppleScript quit
    /// that looks like a person's; it used to ask "take this Mac offline?"
    /// and the update waited on the answer.
    func testARemoteUpdateInProgressIsRecognized() throws {
        let home = FileManager.default.temporaryDirectory.appendingPathComponent("kraki-home-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: home) }
        XCTAssertFalse(MacPresenceController.remoteUpdateInProgress(krakiHome: home))
        let dir = home.appendingPathComponent("remote-update")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let plan = dir.appendingPathComponent("plan.json")
        try Data("{}".utf8).write(to: plan)
        XCTAssertTrue(MacPresenceController.remoteUpdateInProgress(krakiHome: home))
        // A plan left by an updater that died long ago doesn't count.
        XCTAssertFalse(MacPresenceController.remoteUpdateInProgress(krakiHome: home, now: Date().addingTimeInterval(7200)))
    }

    func testAWindowlessLaunchStartsFromTheMenuBar() {
        XCTAssertTrue(MacLaunchCoordinator.needsWindowlessStart(bootstrapStarted: false, visibleWindows: 0))
        XCTAssertFalse(MacLaunchCoordinator.needsWindowlessStart(bootstrapStarted: true, visibleWindows: 0))
        XCTAssertFalse(MacLaunchCoordinator.needsWindowlessStart(bootstrapStarted: false, visibleWindows: 1))
    }

    /// macOS reopening Kraki at login without the login-item event can create
    /// the window, run its startup and never show it. The Dock icon must
    /// still go once launch settled (it stayed, with zero windows: K-334).
    func testASettledLaunchWithoutAWindowDropsTheDockIcon() {
        let startedHidden = MacLaunchCoordinator.afterLaunchSettled(bootstrapStarted: true, visibleWindows: 0)
        XCTAssertTrue(startedHidden.dropDockIcon)
        XCTAssertFalse(startedHidden.startWithoutWindow, "startup already ran")
        let nothingStarted = MacLaunchCoordinator.afterLaunchSettled(bootstrapStarted: false, visibleWindows: 0)
        XCTAssertTrue(nothingStarted.dropDockIcon)
        XCTAssertTrue(nothingStarted.startWithoutWindow)
        let windowShown = MacLaunchCoordinator.afterLaunchSettled(bootstrapStarted: true, visibleWindows: 1)
        XCTAssertFalse(windowShown.dropDockIcon)
        XCTAssertFalse(windowShown.startWithoutWindow)
    }

    /// U11: minimising the window or hiding Kraki (⌘H) right after a normal
    /// launch leaves no visible window, but must not drop the Dock icon.
    func testHidingOrMinimisingRightAfterLaunchKeepsTheDockIcon() {
        let hidden = MacLaunchCoordinator.afterLaunchSettled(bootstrapStarted: true, visibleWindows: 0,
                                                             userHidOrMinimized: true)
        XCTAssertFalse(hidden.dropDockIcon)
        XCTAssertFalse(hidden.startWithoutWindow)
    }

    /// Quitting right after launch, while launch was still bringing this Mac
    /// online, left the service registered and the Mac online with no app
    /// (K-118). The quit marks the manager so that startBuiltIn and
    /// reRegisterBuiltIn refuse to register the job again. Seam test only:
    /// registering the real job is not possible in tests.
    func testGoingOfflineForQuitIsRemembered() async {
        let tentacle = TentacleCLIManager()
        XCTAssertFalse(tentacle.quittingOffline)
        await tentacle.goOfflineForQuit()
        XCTAssertTrue(tentacle.quittingOffline)
    }

    func testQuitEventDescriptorsAreClassified() {
        let target = NSAppleEventDescriptor(processIdentifier: ProcessInfo.processInfo.processIdentifier)
        let userQuit = NSAppleEventDescriptor(
            eventClass: AEEventClass(kCoreEventClass), eventID: AEEventID(kAEQuitApplication),
            targetDescriptor: target, returnID: AEReturnID(kAutoGenerateReturnID), transactionID: AETransactionID(kAnyTransactionID)
        )
        XCTAssertEqual(MacQuitSource.classify(userQuit), .user)

        let logout = userQuit.copy() as! NSAppleEventDescriptor
        logout.setParam(NSAppleEventDescriptor(enumCode: OSType(kAEReallyLogOut)), forKeyword: AEKeyword(kAEQuitReason))
        XCTAssertEqual(MacQuitSource.classify(logout), .system)
    }

    func testLoginLaunchIsRecognisedFromTheOpenEvent() {
        let target = NSAppleEventDescriptor(processIdentifier: ProcessInfo.processInfo.processIdentifier)
        let open = NSAppleEventDescriptor(
            eventClass: AEEventClass(kCoreEventClass), eventID: AEEventID(kAEOpenApplication),
            targetDescriptor: target, returnID: AEReturnID(kAutoGenerateReturnID), transactionID: AETransactionID(kAnyTransactionID)
        )
        XCTAssertFalse(MacPresenceController.wasLaunchedAsLoginItem(open))
        open.setParam(NSAppleEventDescriptor(enumCode: OSType(keyAELaunchedAsLogInItem)), forKeyword: AEKeyword(keyAEPropData))
        XCTAssertTrue(MacPresenceController.wasLaunchedAsLoginItem(open))
        XCTAssertFalse(MacPresenceController.wasLaunchedAsLoginItem(nil))
    }

    // MARK: QA fixes (mac-lifecycle-a)

    /// K-331 / K-333: the login item is added only after the user chose to run
    /// agents here, and never from a copy that won't stay.
    func testLoginItemOnlyForAnInstalledMacThatRunsAgents() {
        typealias P = MacPresenceController
        let installed = "/Applications/Kraki.app"
        XCTAssertTrue(P.shouldRegisterLoginItem(managesPresence: true, role: .runsAgents, configured: true, bundlePath: installed))
        // First launch: no role chosen and nothing set up yet (K-333).
        XCTAssertFalse(P.shouldRegisterLoginItem(managesPresence: true, role: .undecided, configured: false, bundlePath: installed))
        // An install from before the role step runs agents and keeps opening at login.
        XCTAssertTrue(P.shouldRegisterLoginItem(managesPresence: true, role: .undecided, configured: true, bundlePath: installed))
        XCTAssertFalse(P.shouldRegisterLoginItem(managesPresence: false, role: .remoteOnly, configured: true, bundlePath: installed))
        XCTAssertFalse(P.shouldRegisterLoginItem(managesPresence: true, role: .runsAgents, configured: true,
                                                 bundlePath: "/Volumes/Kraki/Kraki.app"))
        XCTAssertFalse(P.shouldRegisterLoginItem(managesPresence: true, role: .runsAgents, configured: true,
                                                 bundlePath: "/private/var/folders/x/AppTranslocation/A/d/Kraki.app"))
        XCTAssertFalse(P.shouldRegisterLoginItem(managesPresence: true, role: .undecided, configured: true,
                                                 bundlePath: "/Users/me/.Trash/Kraki.app"))
    }

    /// K-256: Debug KRAKI_MAC_FORCE_SIGNED_OUT survives app activation.
    func testForcedSignedOutLaunchIsNotUndoneByActivation() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("forced-signed-out-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let app = AppState(testDatabase: try MessageDatabase(databaseURL: root.appendingPathComponent("m.sqlite")))
        // Never the real ~/.kraki: a regression must not sign the test host in.
        var lookedForLogin = false
        AuthManager.debugCLICredentialLoader = { _ in lookedForLogin = true; return nil }
        defer { AuthManager.debugCLICredentialLoader = nil }
        let coordinator = MacLaunchCoordinator()
        coordinator.forceSignedOut = true
        await coordinator.retryLogin(appState: app)
        XCTAssertFalse(lookedForLogin, "activation must not even look for a login")
        XCTAssertEqual(coordinator.phase, .launching)
        XCTAssertFalse(coordinator.loginCheckFailed)
        XCTAssertTrue(coordinator.forceSignedOut)
    }

    /// K-350: the 2 s launch-gate limit counts from when the gate appeared.
    func testLaunchGateWatchdogCountsFromTheGate() {
        typealias C = MacLaunchCoordinator
        XCTAssertEqual(C.presentationWatchdogDelay(gateVisibleFor: 0), 2, accuracy: 0.001)
        XCTAssertEqual(C.presentationWatchdogDelay(gateVisibleFor: 0.9), 1.1, accuracy: 0.001)
        // The shell still gets a moment to lay out.
        XCTAssertEqual(C.presentationWatchdogDelay(gateVisibleFor: 1.9), 0.5, accuracy: 0.001)
        XCTAssertEqual(C.presentationWatchdogDelay(gateVisibleFor: 5), 0.5, accuracy: 0.001)
    }
}
