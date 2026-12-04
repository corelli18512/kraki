/// MacApp — `@main` SwiftUI entry for the macOS target.
///
/// Window topology
/// ---------------
///   1× WindowGroup "main"      — primary chat window (single instance)
///   1× Settings scene          — Preferences window (⌘,)
///   1× WindowGroup "logs"      — Logs viewer (⌘L), secondary window
///   1× MenuBarExtra            — system menu bar status item
///
/// AppState is owned here and injected as @Environment into every scene.
/// TentacleCLIManager is also a singleton — it polls the local kraki
/// daemon's status and exposes start/stop/connect actions to the UI.

#if os(macOS)
import AppKit
import Observation
import SwiftUI

/// Process-scoped launch routing for the production Mac window.
///
/// The coordinator deliberately owns routing above MainWindowView. Once local
/// credentials resolve, it stages the authenticated shell below the launch gate
/// for one real AppKit layout pass, but keeps Session navigation queued so Chat
/// is not mounted behind the launch surface. A cold process starts with no
/// selected Session; closing and reopening the window while the menu-bar process
/// remains alive reuses `lastSelectedSessionId` instead.
@Observable
@MainActor
final class MacLaunchCoordinator {
    enum Phase: Equatable {
        case launching
        /// Credentials are resolved and the authenticated shell is mounted,
        /// but the launch gate remains above it until its first real layout.
        case preparingAuthenticated
        case authenticated
        case signedOut
    }

    private(set) var phase: Phase = .launching
    private(set) var isCheckingCredentials = false
    private(set) var loginCheckFailed = false
    var lastSelectedSessionId: String?

    var isLaunchGateVisible: Bool {
        phase == .launching || phase == .preparingAuthenticated
    }

    @ObservationIgnored private var hasStarted = false
    @ObservationIgnored private var servicesStarted = false
    @ObservationIgnored private var launchStartedAt: Date?
    @ObservationIgnored private var hasCommittedLaunchActivity = false
    @ObservationIgnored private var isFinishingAuthenticatedSurface = false
    @ObservationIgnored private var presentationWatchdogTask: Task<Void, Never>?
    @ObservationIgnored private let minimumVisibleSecondsOverride: TimeInterval?
    /// Debug `KRAKI_MAC_FORCE_SIGNED_OUT=1`: stay on the signed-out page until
    /// the user signs in, also across app activations.
    @ObservationIgnored var forceSignedOut: Bool = {
        #if DEBUG
        ProcessInfo.processInfo.environment["KRAKI_MAC_FORCE_SIGNED_OUT"] == "1"
        #else
        false
        #endif
    }()

    init(minimumVisibleSecondsOverride: TimeInterval? = nil) {
        self.minimumVisibleSecondsOverride = minimumVisibleSecondsOverride
    }

    /// Startup ran (or is running) for this process.
    var bootstrapStarted: Bool { hasStarted }

    /// A launch with no window after the window had its chance to start up.
    nonisolated static func needsWindowlessStart(bootstrapStarted: Bool, visibleWindows: Int) -> Bool {
        !bootstrapStarted && visibleWindows == 0
    }

    /// What a launch without the login-item event still has to do once the
    /// window had its chance: with no visible window the Dock icon goes
    /// (also when the window's startup already ran), and startup runs from
    /// the menu bar if nothing started it. A window the user minimised, or
    /// Kraki hidden (⌘H), is not visible but still wants the Dock icon (U11).
    nonisolated static func afterLaunchSettled(
        bootstrapStarted: Bool, visibleWindows: Int, userHidOrMinimized: Bool = false
    ) -> (dropDockIcon: Bool, startWithoutWindow: Bool) {
        (visibleWindows == 0 && !userHidOrMinimized,
         needsWindowlessStart(bootstrapStarted: bootstrapStarted, visibleWindows: visibleWindows))
    }

    func bootstrap(
        appState: AppState,
        tentacleCLI: TentacleCLIManager,
        devLocal: Bool,
        mock: Bool,
        bypassProductionLaunch: Bool
    ) async {
        guard !hasStarted else { return }
        hasStarted = true
        // Until launch has picked its credential (stored device or CLI token),
        // window activation must not open a socket of its own: it used to sign
        // in with the stored device and get replaced ~300 ms later by the CLI
        // token connection (diag: 4 of 6 cold starts connected twice).
        appState.launchResolvingCredentials = true
        defer { appState.launchResolvingCredentials = false }
        // The local Kraki belongs to the deleted account too: stop it (it
        // has already forgotten its sign-in, or AppState just removed it).
        appState.onAccountDeleted = { [weak tentacleCLI] in
            Task { @MainActor in await tentacleCLI?.stopDaemon() }
        }

        if bypassProductionLaunch {
            phase = .authenticated
            return
        }

        let startedAt = Date()
        launchStartedAt = startedAt
        KLog.diag("[MacLaunch] gate presented")

        // The launch gate must get one render-server-owned activity frame
        // before authenticated shell construction can synchronously consume
        // the main thread. The bounded fallback keeps a missing AppKit callback
        // from turning this handshake into a new startup deadlock.
        await waitForLaunchActivityCommit()
        guard !Task.isCancelled else {
            hasStarted = false
            return
        }

        if !servicesStarted {
            servicesStarted = true
            // Install state decides whether a command-line install must be
            // resolved in setup first (see below), so wait for it here.
            await tentacleCLI.refreshInstallState()
            Task { @MainActor in
                await tentacleCLI.refreshDaemonState()
                tentacleCLI.startPolling()
                // Opening Kraki brings this Mac online (quitting took it
                // offline), and keeps Kraki in the menu bar at login.
                await tentacleCLI.goOnlineAtLaunchIfNeeded()
                MacPresenceController.shared.syncLoginItem()
            }
        }

        let canEnterAuthenticatedRoot: Bool
        if forceSignedOut {
            canEnterAuthenticatedRoot = false
        } else if devLocal {
            appState.devConnect()
            canEnterAuthenticatedRoot = true
        } else if mock {
            canEnterAuthenticatedRoot = true
        } else if tentacleCLI.ownerChoicePending {
            // A command-line install already runs Kraki and has signed in.
            // Ask which one should run it in setup, before entering the app,
            // instead of reusing the CLI login and asking over the chat window.
            canEnterAuthenticatedRoot = false
        } else {
            // Keep the launch gate mounted while the app resolves its preferred
            // CLI credential. This removes the old signed-out-page flash before
            // a returning CLI user was recognised.
            let usedCLILogin = await appState.attemptCLILogin()
            if !usedCLILogin, appState.hasStoredCredentials {
                appState.connect()
            }
            canEnterAuthenticatedRoot = usedCLILogin || appState.hasStoredCredentials
        }

        guard !Task.isCancelled else {
            // Closing the only window can cancel its SwiftUI `.task` while the
            // menu-bar process stays alive. Permit the warm reopen to bootstrap
            // again instead of leaving the process permanently on Launch.
            hasStarted = false
            return
        }

        if canEnterAuthenticatedRoot {
            // Do not remove the gate and only then construct the Sidebar. Mount
            // the authenticated shell underneath it; a presentation probe will
            // remove the gate after the first AppKit-backed layout has settled.
            beginPreparingAuthenticatedSurface()
        } else {
            await finishLaunchWithoutAuthenticatedRoot(
                appState: appState,
                ownerChoicePending: { tentacleCLI.ownerChoicePending }
            )
        }
    }

    /// Keeps the gate up for its minimum time, then shows the signed-out page,
    /// unless a sign-in finished during that wait: reconcileAuthentication
    /// ignores changes while launching, so this is its only chance to count
    /// (the iOS cold-launch race G1). Credentials that were already there
    /// (forced signed-out launch, a pending owner choice) keep it signed out.
    func finishLaunchWithoutAuthenticatedRoot(
        appState: AppState,
        ownerChoicePending: () -> Bool
    ) async {
        let hadStoredCredentials = appState.hasStoredCredentials
        await waitForMinimumLaunchVisibility()
        guard !Task.isCancelled else {
            hasStarted = false
            return
        }
        if !hadStoredCredentials, appState.hasStoredCredentials, !ownerChoicePending() {
            beginPreparingAuthenticatedSurface()
            return
        }
        phase = .signedOut
        logDestination("signedOut")
    }

    /// Called after the AppKit launch indicator has installed its repeating
    /// CALayer animation and flushed the first transaction to the render
    /// server. This is intentionally synchronous and process-scoped: a warm
    /// window reopen must not wait on a stale view instance.
    func launchActivityDidCommit() {
        hasCommittedLaunchActivity = true
    }

    private func waitForLaunchActivityCommit() async {
        guard !hasCommittedLaunchActivity else { return }
        let deadline = Date().addingTimeInterval(0.35)
        while !hasCommittedLaunchActivity, Date() < deadline {
            try? await Task.sleep(for: .milliseconds(8))
            if Task.isCancelled { return }
        }
        if !hasCommittedLaunchActivity {
            KLog.diag("[MacLaunch] activity commit watchdog fired")
        }
    }

    func authenticatedSurfaceDidPresent() async {
        presentationWatchdogTask?.cancel()
        presentationWatchdogTask = nil
        await finishAuthenticatedSurface(source: "probe")
    }

    /// The launch gate stays at most about 2 s from when it appeared: the
    /// credential lookup before preparation counts too. The authenticated
    /// shell still gets a short floor to lay out before the watchdog fires.
    nonisolated static func presentationWatchdogDelay(gateVisibleFor elapsed: TimeInterval) -> TimeInterval {
        max(0.5, 2 - elapsed)
    }

    private func beginPreparingAuthenticatedSurface() {
        phase = .preparingAuthenticated
        presentationWatchdogTask?.cancel()
        let delay = Self.presentationWatchdogDelay(gateVisibleFor: Date().timeIntervalSince(launchStartedAt ?? Date()))
        presentationWatchdogTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(delay))
            guard !Task.isCancelled, let self,
                  self.phase == .preparingAuthenticated else { return }
            self.presentationWatchdogTask = nil
            KLog.diag("[MacLaunch] presentation watchdog fired")
            await self.finishAuthenticatedSurface(source: "watchdog")
        }
    }

    private func finishAuthenticatedSurface(source: String) async {
        guard phase == .preparingAuthenticated,
              !isFinishingAuthenticatedSurface else { return }
        isFinishingAuthenticatedSurface = true
        defer { isFinishingAuthenticatedSurface = false }

        await waitForMinimumLaunchVisibility()
        guard !Task.isCancelled, phase == .preparingAuthenticated else { return }
        let queuedSelection = lastSelectedSessionId
        phase = .authenticated
        logDestination("authenticated source=\(source)")

        // A deep link may have arrived while only the gate existed. Keep Chat
        // unmounted during preparation, then deliver the queued navigation once
        // the authenticated shell owns a stable first frame.
        if let queuedSelection {
            await Task.yield()
            NotificationCenter.default.post(
                name: .macSelectSession,
                object: nil,
                userInfo: ["sessionId": queuedSelection]
            )
        }
    }

    private func waitForMinimumLaunchVisibility() async {
        let startedAt = launchStartedAt ?? Date()
        #if DEBUG
        let minimumVisibleSeconds = minimumVisibleSecondsOverride
            ?? ProcessInfo.processInfo.environment["KRAKI_MAC_LAUNCH_MIN_MS"]
                .flatMap(Double.init)
                .map { max(0, $0 / 1_000) }
            ?? 0.35
        #else
        let minimumVisibleSeconds = minimumVisibleSecondsOverride ?? 0.35
        #endif
        let remaining = minimumVisibleSeconds - Date().timeIntervalSince(startedAt)
        if remaining > 0 {
            try? await Task.sleep(for: .seconds(remaining))
        }
    }

    private func logDestination(_ destination: String) {
        let elapsedMs = launchStartedAt.map { Date().timeIntervalSince($0) * 1_000 } ?? 0
        KLog.diag(
            "[MacLaunch] destination=\(destination) "
                + String(format: "elapsedMs=%.1f", elapsedMs)
        )
    }

    /// `userInitiated`: the person asked to sign in (Check Again, or setup's
    /// sign-in finished), which also ends a Sign Out. Automatic retries (app
    /// activation) never sign back in after Sign Out.
    func retryLogin(appState: AppState, tentacleCLI: TentacleCLIManager? = nil, userInitiated: Bool = false) async {
        guard !isCheckingCredentials else { return }
        if userInitiated {
            appState.signedOutByUser = false
            forceSignedOut = false
        }
        // App activation must not undo the forced signed-out launch.
        if forceSignedOut { return }
        // While setup asks which install should run Kraki, don't slip in with
        // the command-line login (e.g. on app activation): setup finishes the
        // choice and then calls back here.
        if let tentacleCLI, tentacleCLI.ownerChoicePending || tentacleCLI.setupHoldsSignIn { return }
        isCheckingCredentials = true
        loginCheckFailed = false
        defer { isCheckingCredentials = false }

        KLog.diag("[MacLaunch] retrying CLI credential discovery")
        let usedCLILogin = await appState.attemptCLILogin()
        if usedCLILogin || appState.hasStoredCredentials {
            if !usedCLILogin, appState.connectionStatus == .awaitingLogin {
                appState.connect()
            }
            launchStartedAt = Date()
            beginPreparingAuthenticatedSurface()
        } else {
            loginCheckFailed = true
        }
    }

    func reconcileAuthentication(
        hasStoredCredentials: Bool,
        connectionStatus: ConnectionStatus,
        ownerChoicePending: Bool = false
    ) {
        guard phase != .launching else { return }
        if hasStoredCredentials {
            loginCheckFailed = false
            if phase == .signedOut, !ownerChoicePending {
                launchStartedAt = Date()
                beginPreparingAuthenticatedSurface()
            }
        } else if connectionStatus == .awaitingLogin,
                  phase == .authenticated || phase == .preparingAuthenticated {
            // Explicit logout or a failed first authentication returns to the
            // shared entry gate and drops process-local navigation state.
            presentationWatchdogTask?.cancel()
            presentationWatchdogTask = nil
            lastSelectedSessionId = nil
            phase = .signedOut
        }
    }

    func recordSelectedSession(_ sessionId: String?) {
        lastSelectedSessionId = sessionId
    }
}

/// One Kraki per Mac account. A second copy (another app bundle, `open -n`)
/// handed the built-in tentacle back and forth with the first and added a
/// second menu bar item. A later launch shows the running one instead.
enum MacSingleInstance {
    struct Candidate: Equatable {
        let pid: pid_t
        let isTerminated: Bool
    }

    /// Passed by "Relaunch Now" (`AppLanguage.relaunch`) with its own pid:
    /// the copy it starts replaces it instead of handing back to it.
    static let relaunchedFromArgument = "--kraki-relaunched-from"

    static func relaunchedFromPID(arguments: [String]) -> pid_t? {
        guard let flag = arguments.firstIndex(of: relaunchedFromArgument),
              arguments.indices.contains(flag + 1) else { return nil }
        return pid_t(arguments[flag + 1])
    }

    /// The instance already running, if any: never this process, one that
    /// has exited, or the one this launch replaces (`ignoring`).
    static func runningInstance(among candidates: [Candidate], currentPID: pid_t, ignoring: pid_t? = nil) -> Candidate? {
        candidates.first { $0.pid != currentPID && $0.pid != ignoring && !$0.isTerminated }
    }

    /// Posted by a second launch; the running instance shows its window.
    static func showWindowNotification(bundleId: String) -> Notification.Name {
        Notification.Name("\(bundleId).showMainWindow")
    }

    /// Called first thing at launch. Debug harnesses (KRAKI_* environment)
    /// and tests run beside a developer's own Kraki Dev on purpose.
    @MainActor
    static func handOffToRunningInstanceIfNeeded() {
        #if DEBUG
        if NativeTestRuntime.isRunningTests { return }
        if ProcessInfo.processInfo.environment.keys.contains(where: { $0.hasPrefix("KRAKI_") }) { return }
        #endif
        guard let bundleId = Bundle.main.bundleIdentifier else { return }
        let apps = NSRunningApplication.runningApplications(withBundleIdentifier: bundleId)
        let candidates = apps.map { Candidate(pid: $0.processIdentifier, isTerminated: $0.isTerminated) }
        guard let running = runningInstance(among: candidates, currentPID: getpid(),
                                            ignoring: relaunchedFromPID(arguments: CommandLine.arguments)),
              let app = apps.first(where: { $0.processIdentifier == running.pid }) else { return }
        KLog.d("second launch: showing the running instance (pid \(running.pid)) and exiting")
        // Brings an open window forward.
        DistributedNotificationCenter.default().postNotificationName(
            showWindowNotification(bundleId: bundleId), object: nil, userInfo: nil, deliverImmediately: true)
        // Opening it again, as Finder does, sends the reopen event: a copy
        // that only lives in the menu bar creates its window
        // (applicationShouldHandleReopen), older builds included.
        if let url = app.bundleURL {
            let config = NSWorkspace.OpenConfiguration()
            config.createsNewApplicationInstance = false
            let reopened = DispatchSemaphore(value: 0)
            NSWorkspace.shared.openApplication(at: url, configuration: config) { _, _ in reopened.signal() }
            _ = reopened.wait(timeout: .now() + 5)
        }
        app.activate()
        exit(0)
    }
}

@main
enum MacMain {
    static func main() {
        // A child launched to restore the sound if Kraki dies mid-dictation
        // (MacOutputVolumeDucker): never becomes an app.
        OutputVolumeWatchdog.runIfRequested()
        MacApp.main()
    }
}

struct MacApp: App {
    @NSApplicationDelegateAdaptor(MacAppDelegate.self) private var appDelegate

    @State private var appState: AppState
    @State private var tentacleCLI: TentacleCLIManager
    @State private var launchCoordinator: MacLaunchCoordinator
    @AppStorage("colorScheme") private var colorScheme: AppColorScheme = .system

    init() {
        MacSingleInstance.handOffToRunningInstanceIfNeeded()
        // Two launch modes (selected via the `KRAKI_DEV_LOCAL` scheme
        // env var):
        //
        //   • KRAKI_DEV_LOCAL=1 — connect to the local `pnpm dev` full
        //     stack exactly like the web app: head relay on
        //     ws://localhost:4400, open auth (no login), real sessions
        //     served by the dev daemon. That daemon runs under
        //     KRAKI_HOME=.tmp/kraki-local, so the user's global
        //     ~/.kraki daemon is never touched. The actual
        //     `devConnect()` is kicked off from the WindowGroup `.task`
        //     once the run loop is alive.
        //
        //   • default — seed mock content so we can iterate on layout
        //     without any backend. Remove once the live path is the
        //     only path.
        #if DEBUG
        let environment = ProcessInfo.processInfo.environment
        let isolatedChatTest = environment["KRAKI_MAC_CHAT_SNAPSHOT_TEST"] == "1"
            || environment["KRAKI_MAC_CHAT_PERF_PAGE"] == "1"
            || environment["KRAKI_MAC_CHAT_SCENARIO_PAGE"] == "1"
        let state: AppState
        if NativeTestRuntime.isRunningTests {
            state = AppState.makeUnitTestHost()
        } else if isolatedChatTest {
            // These pages must never construct the production graph first:
            // AppState() initializes the real device identity and Keychain
            // before the page can opt out of networking. Open only the
            // explicitly isolated database used by the fixture harness.
            do {
                let databaseURL = KrakiDataPaths.persistentDirectory()
                    .appendingPathComponent("messages.sqlite", isDirectory: false)
                let loadPersistedState = environment["KRAKI_MAC_CHAT_SNAPSHOT_TEST"] == "1"
                    || environment["KRAKI_MAC_CHAT_PERF_PAGE"] == "1"
                state = AppState(
                    testDatabase: try MessageDatabase(databaseURL: databaseURL),
                    loadPersistedState: loadPersistedState
                )
            } catch {
                fatalError("Failed to open isolated chat test database: \(error)")
            }

            // Seed the authoritative per-Session heads before MainWindowView
            // mounts. Production receives these from session_list before/while
            // entering Chat; without this seed an offline snapshot would issue
            // a fixture-only head request and leave loadingSessions true until
            // its timeout even though the copied SQLite DB is already at head.
            for session in state.sessionStore.sessions.values {
                state.messageProvider?.setTentacleInfo(
                    sessionId: session.id,
                    lastSeq: max(session.lastSeq, state.messageStore.dbLastSeq(session.id)),
                    deviceId: session.deviceId
                )
            }
        } else {
            state = AppState()
            if environment["KRAKI_DEV_LOCAL"] == "1" {
                state.devLocalActive = true
            } else if environment["KRAKI_MAC_MOCK"] == "1" {
                MacMockData.install(into: state)
            }
        }
        #else
        let state = AppState()
        #endif
        _appState = State(initialValue: state)
        let tentacle = TentacleCLIManager()
        _tentacleCLI = State(initialValue: tentacle)
        MacPresenceController.shared.tentacle = tentacle
        let coordinator = MacLaunchCoordinator()
        _launchCoordinator = State(initialValue: coordinator)
        // No update alert on top of first-run setup (MacUpdateReminder).
        MacUpdateReminder.shared.isInSetup = { [weak coordinator] in
            coordinator?.phase == .signedOut || UserDefaults.standard.bool(forKey: MacConnectPhoneStep.pendingKey)
        }
        // Hold-to-peek account usage (default F6). The Session open in Kraki —
        // or the last one selected while the window is closed — decides which
        // device is listed first.
        #if DEBUG
        let installsUsagePeek = !NativeTestRuntime.isRunningTests && !isolatedChatTest
        #else
        let installsUsagePeek = true
        #endif
        if installsUsagePeek {
            Task { @MainActor [weak coordinator] in
                UsagePeekController.shared.install(appState: state) {
                    state.sessionStore.activeSessionId ?? coordinator?.lastSelectedSessionId
                }
            }
        }
        #if DEBUG
        // Headless hosts (locked screen, no window server surface) never run
        // the WindowGroup `.task` that normally starts the driver. Semantic
        // commands only need AppState, so start it here too (idempotent).
        if MacAutomationDriver.shared.enabled, !isolatedChatTest,
           environment["KRAKI_NATIVE_AUTOMATION_SCENARIO_HOST"] != "1" {
            Task { @MainActor in MacAutomationDriver.shared.start(appState: state) }
        }
        if environment["KRAKI_NATIVE_AUTOMATION_SCENARIO_HOST"] == "1" {
            Task { @MainActor in
                MacAutomationDriver.shared.startIsolatedScenarioHost(appState: state)
            }
        }
        #endif
    }

    var body: some Scene {
        Window("Kraki", id: "main") {
            Group {
                #if DEBUG
                if NativeTestRuntime.isRunningTests {
                    Color.clear
                } else if ProcessInfo.processInfo.environment["KRAKI_MAC_CHAT_SCENARIO_PAGE"] == "1" {
                    MacChatScenarioTestView()
                } else if ProcessInfo.processInfo.environment["KRAKI_MAC_CHAT_PERF_PAGE"] == "1" {
                    MacChatPerfTestView()
                } else if let fixture = ProcessInfo.processInfo.environment["KRAKI_MAC_ENTRY_GATE_PAGE"] {
                    MacEntryGateView(
                        mode: fixture.hasPrefix("signed-out") ? .signedOut : .launching,
                        isCheckingCredentials: fixture == "signed-out-checking",
                        loginCheckFailed: fixture == "signed-out-failed"
                    )
                } else {
                    productionRoot
                        .modifier(ExistingCLIChoicePresenter(enabled: launchCoordinator.phase == .authenticated && !launchCoordinator.isLaunchGateVisible))
                }
                #else
                productionRoot
                    .modifier(ExistingCLIChoicePresenter(enabled: launchCoordinator.phase == .authenticated && !launchCoordinator.isLaunchGateVisible))
                #endif
            }
                .environment(appState)
                .environment(tentacleCLI)
                .preferredColorScheme(colorScheme.scheme)
                // .windowZoom() must wrap the content BEFORE the window
                // min-size frame. If the min-size frame is inside the
                // zoom, zooming in proposes `windowSize / zoom` (smaller)
                // to a frame that refuses to shrink below its minimum and
                // then *centers* the oversized content — shoving it up
                // above the window's top edge, under the traffic lights.
                // Keeping the min-size frame outside constrains the
                // window, while the zoom divides the true window size.
                .windowZoom()
                .frame(minWidth: 800, idealWidth: 1100, minHeight: 600, idealHeight: 720)
                .animation(.easeInOut(duration: 0.16), value: launchCoordinator.isLaunchGateVisible)
                .onReceive(NotificationCenter.default.publisher(for: .macSelectSession)) { note in
                    // Explicit user/deep-link navigation is allowed to cross the
                    // cold-launch gate. Scenario-window notifications are scoped
                    // and must never seed the production window.
                    guard note.userInfo?["scope"] as? String == nil,
                          let sessionId = note.userInfo?["sessionId"] as? String else { return }
                    // Kept until the window opens it (a cold launch queues it).
                    if note.userInfo?["fromNotification"] as? Bool == true {
                        appState.sessionStore.notificationEntrySessions.insert(sessionId)
                    }
                    launchCoordinator.recordSelectedSession(sessionId)
                }
                #if DEBUG
                .onReceive(NotificationCenter.default.publisher(for: .macNativeAutomationAction)) { note in
                    guard MacAutomationDriver.shared.enabled,
                          note.userInfo?["action"] as? String == "selectSession",
                          let sessionId = note.userInfo?["sessionId"] as? String else { return }
                    launchCoordinator.recordSelectedSession(sessionId)
                }
                #endif
                .onChange(of: appState.hasStoredCredentials) { _, hasStoredCredentials in
                    launchCoordinator.reconcileAuthentication(
                        hasStoredCredentials: hasStoredCredentials,
                        connectionStatus: appState.connectionStatus,
                        ownerChoicePending: tentacleCLI.ownerChoicePending
                    )
                }
                .onChange(of: appState.connectionStatus) { _, connectionStatus in
                    launchCoordinator.reconcileAuthentication(
                        hasStoredCredentials: appState.hasStoredCredentials,
                        connectionStatus: connectionStatus,
                        ownerChoicePending: tentacleCLI.ownerChoicePending
                    )
                }
                .onReceive(NotificationCenter.default.publisher(
                    for: NSApplication.didBecomeActiveNotification
                )) { _ in
                    if launchCoordinator.phase == .signedOut {
                        // Returning from Terminal after `kraki connect` should
                        // discover the new CLI login without requiring a relaunch.
                        Task {
                            await launchCoordinator.retryLogin(appState: appState, tentacleCLI: tentacleCLI)
                        }
                    } else {
                        // macOS keeps the broker connection optimistically warm;
                        // activation bypasses any stale reconnect backoff.
                        appState.handleForegroundRehydrate()
                    }
                }
                .onReceive(NSWorkspace.shared.notificationCenter.publisher(for: NSWorkspace.willSleepNotification)) { _ in
                    appState.handleSystemWillSleep()
                }
                .onReceive(NotificationCenter.default.publisher(for: NSApplication.willTerminateNotification)) { _ in
                    appState.handleWillTerminate()
                }
                #if KRAKI_DIAG
                .onReceive(NotificationCenter.default.publisher(for: NSApplication.didResignActiveNotification)) { _ in
                    KrakiDiag.phase("inactive")
                }
                .onReceive(NSWorkspace.shared.notificationCenter.publisher(for: NSWorkspace.willSleepNotification)) { _ in
                    KrakiDiag.phase("background")
                }
                #endif
                .onReceive(NotificationCenter.default.publisher(
                    for: NSWindow.didBecomeKeyNotification
                )) { _ in
                    // Re-focus should recover immediately even if the app never
                    // transitioned through an inactive scene phase.
                    appState.handleForegroundRehydrate()
                }
                .onReceive(NSWorkspace.shared.notificationCenter.publisher(
                    for: NSWorkspace.didWakeNotification
                )) { _ in
                    // A URLSession WebSocket can remain optimistically
                    // `.connected` across system sleep while its peer-side
                    // connection and presence lease have expired. Force a
                    // complete transport/auth/presence rehydrate on wake;
                    // the normal guard is intentionally bypassed here.
                    appState.handleForegroundRehydrate(forceReconnect: true)
                }
                .task {
                    #if DEBUG
                    guard !NativeTestRuntime.isRunningTests else { return }
                    MacAutomationDriver.shared.start(appState: appState)
                    #endif
                    let environment = ProcessInfo.processInfo.environment
                    let bypassProductionLaunch = environment["KRAKI_MAC_CHAT_SNAPSHOT_TEST"] == "1"
                        || environment["KRAKI_MAC_CHAT_PERF_PAGE"] == "1"
                        || environment["KRAKI_MAC_CHAT_SCENARIO_PAGE"] == "1"
                        || environment["KRAKI_MAC_ENTRY_GATE_PAGE"] != nil
                    await launchCoordinator.bootstrap(
                        appState: appState,
                        tentacleCLI: tentacleCLI,
                        devLocal: appState.devLocalActive,
                        mock: environment["KRAKI_MAC_MOCK"] == "1",
                        bypassProductionLaunch: bypassProductionLaunch
                    )
                }
        }
        .windowStyle(.hiddenTitleBar)
        .windowToolbarStyle(.unifiedCompact(showsTitle: false))
        .windowResizability(.contentMinSize)
        // A routine local test host shows no window at all.
        .defaultLaunchBehavior(NativeTestRuntime.isHeadlessTestHost ? .suppressed : .presented)
        // Kraki reopens its own window and last session on every launch, so
        // macOS state restoration adds nothing — and restoring windows at
        // login re-entered SwiftUI's scene updates until the main thread's
        // stack overflowed (crash seen on a clean Mac after a reboot).
        .restorationBehavior(.disabled)
        .commands {
            MacCommands(appState: appState, tentacleCLI: tentacleCLI)
        }

        Settings {
            PreferencesWindow()
                .environment(appState)
                .environment(tentacleCLI)
                .frame(width: 540, height: 420)
                // Follows General › Appearance like the main window.
                .preferredColorScheme(colorScheme.scheme)
        }
        .restorationBehavior(.disabled)

        Window("Coding Agents", id: "local-agents") {
            LocalAgentsWindow()
                .environment(appState)
                .environment(tentacleCLI)
                .preferredColorScheme(colorScheme.scheme)
        }
        .windowResizability(.contentSize)
        .defaultPosition(.center)
        .restorationBehavior(.disabled)

        Window("Logs", id: "logs") {
            LogsWindow()
                .environment(tentacleCLI)
                .frame(minWidth: 600, minHeight: 400)
        }
        .keyboardShortcut("l", modifiers: .command)
        .defaultPosition(.center)
        .restorationBehavior(.disabled)

        #if DEBUG
        Window("Chat Scenario Test Page", id: "chat-scenarios") {
            MacChatScenarioTestView(selectionScope: "chat-scenarios")
                .preferredColorScheme(colorScheme.scheme)
                .windowZoom()
                .frame(minWidth: 1120, idealWidth: 1480, minHeight: 700, idealHeight: 920)
        }
        .windowStyle(.hiddenTitleBar)
        .windowToolbarStyle(.unifiedCompact(showsTitle: false))
        .windowResizability(.contentMinSize)
        .defaultSize(width: 1480, height: 920)
        .restorationBehavior(.disabled)
        #endif

        MenuBarExtra(isInserted: .constant(!NativeTestRuntime.isHeadlessTestHost)) {
            MenuBarExtraView()
                .environment(appState)
                .environment(tentacleCLI)
        } label: {
            // Its own view, so session updates re-render only the icon, not
            // every scene of the app.
            MenuBarIconLabel(appState: appState, tentacleCLI: tentacleCLI)
                .task {
                    // SwiftUI can start this task even when the status item is
                    // not inserted. XCTest hosts must never discover real CLI
                    // credentials or start the windowless presence services.
                    guard !NativeTestRuntime.isRunningTests else { return }
                    // A login launch keeps the window hidden, so the window's
                    // `.task` never runs. Start from the status item instead:
                    // presence, connection and Needs You must work without a
                    // window (MacPresence.swift).
                    try? await Task.sleep(for: .milliseconds(500))
                    if !MacPresenceController.shared.launchedAtLogin {
                        // macOS can also reopen Kraki at login without the
                        // login-item event and without a window (seen after a
                        // restart): nothing started then, and the menu bar sat
                        // on "Checking this Mac…" until a window was opened.
                        // Start here once the window had its chance.
                        try? await Task.sleep(for: .seconds(2))
                        // macOS reopening Kraki at login can also create the
                        // window and never show it: then the window's startup
                        // ran, but no close notification ever drops the Dock icon.
                        let settled = MacLaunchCoordinator.afterLaunchSettled(
                            bootstrapStarted: launchCoordinator.bootstrapStarted,
                            visibleWindows: MacPresenceController.appWindows().count,
                            userHidOrMinimized: NSApp.isHidden || NSApp.windows.contains { $0.isMiniaturized }
                        )
                        if settled.dropDockIcon { MacPresenceController.shared.updateActivationPolicy() }
                        guard settled.startWithoutWindow else { return }
                    }
                    KLog.diag("[Presence] starting without a window")
                    await launchCoordinator.bootstrap(
                        appState: appState,
                        tentacleCLI: tentacleCLI,
                        devLocal: appState.devLocalActive,
                        mock: false,
                        bypassProductionLaunch: false
                    )
                }
        }
        .menuBarExtraStyle(.menu)
    }

    @ViewBuilder
    private var productionRoot: some View {
        switch launchCoordinator.phase {
        case .launching, .preparingAuthenticated, .authenticated:
            ZStack {
                if launchCoordinator.phase != .launching {
                    MainWindowView(
                        // A cold-launch deep link remains queued until the shell's
                        // first frame is ready, so Chat/Composer never mount behind
                        // the launch gate. Warm reopen still restores immediately.
                        initialSelectedSessionId: launchCoordinator.phase == .authenticated
                            ? launchCoordinator.lastSelectedSessionId
                            : nil,
                        onSelectedSessionChanged: { sessionId in
                            launchCoordinator.recordSelectedSession(sessionId)
                        }
                    )
                    .allowsHitTesting(launchCoordinator.phase == .authenticated)
                    .accessibilityHidden(launchCoordinator.phase != .authenticated)
                    .background(
                        MacLaunchPresentationReadyProbe {
                            Task {
                                await launchCoordinator.authenticatedSurfaceDidPresent()
                            }
                        }
                    )
                }

                if launchCoordinator.isLaunchGateVisible {
                    MacEntryGateView(
                        mode: .launching,
                        onLaunchActivityCommitted: {
                            launchCoordinator.launchActivityDidCommit()
                        }
                    )
                        .transition(.opacity)
                        .zIndex(10)
                }
            }
        case .signedOut:
            LoginView(
                isCheckingCredentials: launchCoordinator.isCheckingCredentials,
                loginCheckFailed: launchCoordinator.loginCheckFailed,
                onRetry: {
                    Task {
                        await launchCoordinator.retryLogin(appState: appState, userInitiated: true)
                    }
                }
            )
            .transition(.opacity)
        }
    }
}

/// Signals only after the authenticated AppKit surface is attached and has
/// completed a real window layout pass. Keeping the launch gate above that work
/// prevents the user from seeing a half-materialized Sidebar followed by a
/// blocked frame.
private struct MacLaunchPresentationReadyProbe: NSViewRepresentable {
    let onReady: () -> Void

    func makeNSView(context: Context) -> ProbeView {
        let view = ProbeView()
        view.onReady = onReady
        return view
    }

    func updateNSView(_ nsView: ProbeView, context: Context) {
        nsView.onReady = onReady
        nsView.signalWhenReady()
    }

    final class ProbeView: NSView {
        var onReady: (() -> Void)?
        private var didSignal = false

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            signalWhenReady()
        }

        func signalWhenReady() {
            guard window != nil, !didSignal else { return }
            didSignal = true
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                self.window?.contentView?.layoutSubtreeIfNeeded()
                DispatchQueue.main.async { [weak self] in
                    self?.onReady?()
                }
            }
        }
    }
}

#endif
