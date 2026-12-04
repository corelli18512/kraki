/// BuiltInSetupView — first-run setup with the tentacle built into the app.
///
/// Replaces "install the CLI and run `kraki connect`" for new users:
///
///   0. Location   — refuse to run from a translocated/disk-image path
///   1. This Mac   — which coding agents can run here (installed, signed in,
///                   models available) and Full Disk Access. Skippable: the
///                   user can use this Mac only to control other computers.
///   2. Sign in    — one click in the system web-auth window (device code as
///                   fallback), driven by `kraki setup --json --oauth`. Not
///                   skippable until a local-only mode exists.
///   3. Background — register the daemon with SMAppService (Login Items),
///                   unless step 1 was skipped
///   4. Phone      — optional, shown over the main window after sign-in
///                   (MacConnectPhoneStep), since it needs the account.
///
/// Every step is derived from live state (install location, stored choice,
/// config, daemon status), so relaunching the app — which System Settings
/// forces after a Full Disk Access grant — resumes at the right place.

#if os(macOS)
import AppKit
import SwiftUI

struct BuiltInSetupView: View {
    @Environment(TentacleCLIManager.self) private var tentacleCLI
    @State private var runner = TentacleSetupRunner()
    @AppStorage(BuiltInTentacle.thisMacRoleKey) private var thisMacRole = BuiltInTentacle.ThisMacRole.undecided.rawValue
    @State private var finished = false
    @AppStorage("tentacle.movedFromCLI") private var movedFromCLI = false
    /// Signed out of the app on this Mac: ask to sign in again (the built-in
    /// Kraki keeps its own sign-in and keeps this Mac online meanwhile).
    @AppStorage(AppState.signedOutByUserKey) private var signedOutByUser = false
    /// Signed in; starting (or restarting) this Mac's Kraki.
    @State private var bringingOnline = false
    /// Setup is done but the window has not signed in for a while
    /// (`connectingTimeout`): explain instead of spinning.
    @State private var connectingTimedOut = false
    /// Signing in again from the "Sign in to use this window" card.
    @State private var signingInForWindow = false

    /// Called once the tentacle is configured and running; the caller retries
    /// the credential discovery that moves the app into the signed-in UI.
    let onFinished: () -> Void
    /// The caller is looking for this Mac's sign-in (after `onFinished`).
    var isCheckingCredentials = false
    /// The caller found no sign-in of this Mac's Kraki that the window can use.
    var loginCheckFailed = false

    /// How long the window may say "Connecting…" after setup before it explains.
    static let connectingTimeout: Duration = .seconds(20)

    enum Step: Equatable {
        case detecting
        case moveToApplications(AppInstallLocation)
        /// A command-line install already runs Kraki: which one should?
        case chooseOwner
        /// Step 1: which agents can run here + Full Disk Access. Skippable.
        case thisMac
        /// Step 2: sign in.
        case signIn
        case background
        case done
    }

    static func step(
        installState: TentacleCLIManager.InstallState,
        location: AppInstallLocation,
        configured: Bool,
        daemonState: TentacleCLIManager.DaemonState,
        role: BuiltInTentacle.ThisMacRole,
        ownerChoicePending: Bool = false,
        movedFromCLI: Bool = false,
        signedOutByUser: Bool = false
    ) -> Step {
        if case .unknown = installState { return .detecting }
        if location != .stable { return .moveToApplications(location) }
        if ownerChoicePending { return .chooseOwner }
        // Existing installs (configured before this step existed) skip it;
        // someone who just moved over from the CLI still needs it (agents and
        // Full Disk Access for Kraki for Mac), but not a new sign-in.
        if role == .undecided, !configured || movedFromCLI { return .thisMac }
        // Sign-in cannot be skipped yet: every Kraki client needs an account
        // today. Once a local-only mode exists (use this Mac's agents without
        // an account), make this step skippable too.
        if !configured || signedOutByUser { return .signIn }
        if role == .remoteOnly { return .done }
        guard case .running = daemonState else { return .background }
        return .done
    }

    private var role: BuiltInTentacle.ThisMacRole {
        BuiltInTentacle.ThisMacRole(rawValue: thisMacRole) ?? .undecided
    }

    private var currentStep: Step {
        if case .done = runner.phase, tentacleCLI.configInfo?.exists != true {
            // Config was just written; the next status poll will confirm it.
            return .signIn
        }
        return Self.step(
            installState: tentacleCLI.installState,
            location: tentacleCLI.installLocation,
            configured: tentacleCLI.configInfo?.exists == true,
            daemonState: tentacleCLI.daemonState,
            role: role,
            ownerChoicePending: tentacleCLI.ownerChoicePending,
            movedFromCLI: movedFromCLI,
            signedOutByUser: signedOutByUser
        )
    }

    var body: some View {
        VStack(spacing: 14) {
            switch currentStep {
            case .detecting:
                ProgressView().controlSize(.small)
            case .moveToApplications(let location):
                moveToApplications(location)
            case .chooseOwner:
                ExistingCLIChoiceView(embedded: true) { mode in
                    if mode == .builtIn {
                        movedFromCLI = true
                    } else {
                        // Keep the CLI: it is signed in, go straight in.
                        finished = true
                        onFinished()
                    }
                }
            case .thisMac:
                ThisMacSetupStep(
                    binaryPath: tentacleCLI.builtIn.binaryPath,
                    stepLabel: movedFromCLI ? nil : String(localized: "Step 1 of 2"),
                    onContinue: { thisMacRole = BuiltInTentacle.ThisMacRole.runsAgents.rawValue; movedFromCLI = false },
                    onSkip: {
                        movedFromCLI = false
                        // Also stops a daemon the move from the CLI already started.
                        Task { await tentacleCLI.setRunsAgentsOnThisMac(false) }
                    }
                )
            case .signIn:
                signIn
            case .background:
                background
            case .done:
                doneStep
            }
        }
        .frame(maxWidth: .infinity)
        .onChange(of: currentStep) { previous, step in
            if step == .done, !finished {
                finished = true
                onFinished()
            }
            if Self.startsDaemonOnEntering(step, from: previous, runnerPhase: runner.phase) {
                Task { await tentacleCLI.startDaemonAfterTerminalSignIn() }
            }
        }
        .onChange(of: runner.phase) { _, phase in
            guard case .done = phase else { return }
            let signingInAgain = signedOutByUser
            // First sign-in on a Mac that runs agents: offer the phone once
            // the main window is up (MacConnectPhoneStep; skipped if the
            // account has a phone). A remote-only Mac has no code to show.
            if !signingInAgain, role != .remoteOnly {
                UserDefaults.standard.set(true, forKey: MacConnectPhoneStep.pendingKey)
            }
            let forWindow = signingInForWindow
            bringingOnline = true
            Task {
                await tentacleCLI.refreshDaemonState()
                if role != .remoteOnly {
                    // A sign-in for the window replaces the one this Mac's
                    // Kraki runs with: restart it, so both use the new one.
                    if signingInAgain || forWindow {
                        // Possibly another account: on restart Kraki sets the previous
                        // account's device and sessions aside (account-switch.ts).
                        await tentacleCLI.restartDaemon()
                    } else {
                        await tentacleCLI.startDaemon()
                    }
                    MacPresenceController.shared.syncLoginItem()
                }
                // Signed in again: the steps below sign-in apply now.
                if signingInAgain { signedOutByUser = false }
                bringingOnline = false
                if forWindow {
                    signingInForWindow = false
                    connectingTimedOut = false
                    onFinished()
                    return
                }
                // Stay for the Login Items / couldn't-start card; otherwise
                // continue (the Welcome pane reports a Mac still offline).
                if !Self.needsAction(step: currentStep, daemonState: tentacleCLI.daemonState) { finish() }
            }
        }
        .onChange(of: holdsSignIn, initial: true) { _, holds in
            tentacleCLI.setupHoldsSignIn = holds
        }
        .task {
            // Returning users land here only when the daemon is not running.
            if currentStep == .background { await tentacleCLI.startDaemon() }
            if currentStep == .done, !finished { finished = true; onFinished() }
        }
        .onDisappear {
            runner.cancel()
            tentacleCLI.setupHoldsSignIn = false
        }
    }

    private func finish() {
        guard !finished else { return }
        finished = true
        onFinished()
    }

    /// Signed in from Terminal (`kraki setup`) while setup was on Sign in,
    /// setup showed "Bringing this Mac online…" and never registered the job
    /// (f2 #3): moving from Sign in to the background step starts this Mac's
    /// Kraki. Only from Sign in: setup also falls back from done to the
    /// background step when the user takes this Mac offline (Go Offline) or
    /// the daemon briefly restarts, and that must not start it again.
    /// A sign-in in setup starts it itself (runner `.done`).
    static func startsDaemonOnEntering(_ step: Step, from previous: Step, runnerPhase: TentacleSetupRunner.Phase) -> Bool {
        guard step == .background, previous == .signIn else { return false }
        switch runnerPhase {
        case .idle, .failed: return true
        default: return false
        }
    }

    /// The background step shows a card the user has to act on.
    static func needsAction(step: Step, daemonState: TentacleCLIManager.DaemonState) -> Bool {
        guard step == .background else { return false }
        switch daemonState {
        case .needsApproval, .error: return true
        default: return false
        }
    }

    /// Setup still owns the window after sign-in: while this Mac is being
    /// brought online, and while its Login Items / couldn't-start card shows.
    static func holdsSignIn(
        finished: Bool, runnerPhase: TentacleSetupRunner.Phase, bringingOnline: Bool,
        step: Step, daemonState: TentacleCLIManager.DaemonState
    ) -> Bool {
        guard !finished else { return false }
        if bringingOnline { return true }
        switch runnerPhase {
        case .configuring: return true
        default: return needsAction(step: step, daemonState: daemonState)
        }
    }

    private var holdsSignIn: Bool {
        Self.holdsSignIn(finished: finished, runnerPhase: runner.phase, bringingOnline: bringingOnline,
                         step: currentStep, daemonState: tentacleCLI.daemonState)
    }

    // MARK: Steps

    static func moveToApplicationsDetail(_ location: AppInstallLocation) -> String {
        location == .diskImage
            ? String(localized: "Kraki is running from the disk image. Drag Kraki onto the Applications folder, then open it from there.")
            // A translocated copy may already be in Applications (moved with `mv`).
            : String(localized: "Kraki is running from a temporary location macOS uses for downloaded apps, so it can't keep working in the background. Quit Kraki and use Finder to move it into Applications (if it's already there, move it out and back in), then open it again.")
    }

    private func moveToApplications(_ location: AppInstallLocation) -> some View {
        StepCard(
            title: String(localized: "Move Kraki to Applications"),
            detail: Self.moveToApplicationsDetail(location)
        ) {
            HStack(spacing: 10) {
                Button("Open Applications Folder") {
                    NSWorkspace.shared.open(URL(fileURLWithPath: "/Applications", isDirectory: true))
                }
                .buttonStyle(.borderedProminent)
                .tint(Color.krakiPrimary)
                Button("Quit Kraki") { NSApp.terminate(nil) }
            }
        }
    }

    @ViewBuilder
    private var signIn: some View {
        switch runner.phase {
        case .idle, .failed:
            StepCard(
                step: signedOutByUser ? nil : String(localized: "Step 2 of 2"),
                title: String(localized: "Sign in"),
                detail: String(localized: "Sign in with GitHub. The coding agents on this Mac become available here, on your phone and on your other computers.")
            ) {
                VStack(spacing: 10) {
                    Button {
                        runner.start(binaryPath: tentacleCLI.builtIn.binaryPath, forceLogin: signedOutByUser)
                    } label: {
                        HStack(spacing: 8) {
                            GitHubMark().frame(width: 16, height: 16)
                            Text("Sign in with GitHub")
                                .font(.system(size: 13, weight: .medium))
                        }
                        .foregroundStyle(.white)
                        .frame(minWidth: 200, minHeight: 32)
                        .background(Color(red: 0.141, green: 0.161, blue: 0.184), in: RoundedRectangle(cornerRadius: 8)) // #24292f, same as web/iOS
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("mac.setup.signIn")
                    if case .failed(let message) = runner.phase {
                        Text(message)
                            .font(.system(size: 11))
                            .foregroundStyle(Color.orange)
                            .multilineTextAlignment(.center)
                        Button("Sign in with a code instead") { runner.startWithCode() }
                            .buttonStyle(.link)
                            .font(.system(size: 10.5))
                    }
                }
            }
        case .starting:
            ProgressView("Contacting GitHub…").controlSize(.small)
        case .waitingForBrowser:
            StepCard(
                step: signedOutByUser ? nil : String(localized: "Step 2 of 2"),
                title: String(localized: "Continue in the sign-in window"),
                detail: String(localized: "Approve Kraki on GitHub. If you're already signed in to GitHub, that's one click.")
            ) {
                VStack(spacing: 10) {
                    HStack(spacing: 6) {
                        ProgressView().controlSize(.mini)
                        Text("Waiting for GitHub…")
                            .font(.system(size: 10.5))
                            .foregroundStyle(Color.textMuted)
                    }
                    HStack(spacing: 10) {
                        Button("Show Sign-in Window") { runner.reopenBrowser() }
                        Button("Cancel") { runner.cancel() }
                    }
                    Button("Sign in with a code instead") { runner.startWithCode() }
                        .buttonStyle(.link)
                        .font(.system(size: 10.5))
                }
            }
        case .waitingForGitHub(let code, _):
            StepCard(
                step: signedOutByUser ? nil : String(localized: "Step 2 of 2"),
                title: String(localized: "Enter this code on GitHub"),
                detail: String(localized: "The code is copied and GitHub is open in your browser. Paste it there and approve Kraki.")
            ) {
                VStack(spacing: 12) {
                    Text(verbatim: code)
                        .font(.system(size: 26, weight: .bold, design: .monospaced))
                        .tracking(3)
                        .textSelection(.enabled)
                        .foregroundStyle(Color.textTitle)
                        .accessibilityIdentifier("mac.setup.deviceCode")
                    HStack(spacing: 10) {
                        Button("Copy Code & Open GitHub") { runner.copyCodeAndOpenGitHub() }
                        Button("Cancel") { runner.cancel() }
                    }
                    HStack(spacing: 6) {
                        ProgressView().controlSize(.mini)
                        Text("Waiting for approval…")
                            .font(.system(size: 10.5))
                            .foregroundStyle(Color.textMuted)
                    }
                }
            }
        case .configuring(let username), .done(let username):
            ProgressView(username.isEmpty ? String(localized: "Setting up…") : String(localized: "Signed in as \(username). Setting up…"))
                .controlSize(.small)
        }
    }

    /// What the last step shows once this Mac's Kraki is set up and running.
    enum DoneState: Equatable {
        case connecting
        /// This Mac's Kraki has no sign-in the window can reuse.
        case signInNeeded
        /// `connectingTimeout` passed without the window signing in.
        case stillConnecting
    }

    static func doneState(isCheckingCredentials: Bool, loginCheckFailed: Bool, connectingTimedOut: Bool) -> DoneState {
        if isCheckingCredentials { return .connecting }
        if loginCheckFailed { return .signInNeeded }
        return connectingTimedOut ? .stillConnecting : .connecting
    }

    /// Why the window can't use this Mac's sign-in (`config.json` `authMethod`).
    static func signInNeededDetail(authMethod: String?) -> String {
        authMethod == "apikey"
            ? String(localized: "This Mac's Kraki signs in with an API key, but no key is saved on this Mac, so this window can't sign in with it. Run kraki config reset in Terminal to enter the key again, then choose Check Again.")
            : String(localized: "This Mac's Kraki is online, but its GitHub sign-in isn't saved on this Mac, so this window can't use it. Sign in with GitHub: this Mac and this window then use the same sign-in.")
    }

    /// Sign in with GitHub here: only for Kraki's own relays (`kraki setup`
    /// would move a self-hosted Mac to them) and not for an API-key Mac.
    static func offersGitHubSignIn(authMethod: String?, relay: String?) -> Bool {
        guard authMethod != "apikey", let relay else { return false }
        return AuthManager.isAllowedRegionRedirect(relay)
    }

    @ViewBuilder
    private var doneStep: some View {
        if windowSignInInProgress {
            // Signing in from the "Sign in to use this window" card.
            signIn
        } else {
            switch Self.doneState(isCheckingCredentials: isCheckingCredentials,
                                  loginCheckFailed: loginCheckFailed,
                                  connectingTimedOut: connectingTimedOut) {
            case .connecting:
                ProgressView("Connecting…").controlSize(.small)
                    .task {
                        try? await Task.sleep(for: Self.connectingTimeout)
                        if !Task.isCancelled { connectingTimedOut = true }
                    }
            case .signInNeeded:
                StepCard(
                    title: String(localized: "Sign in to use this window"),
                    detail: Self.signInNeededDetail(authMethod: tentacleCLI.configInfo?.authMethod)
                ) {
                    if signingInForWindow, case .failed(let message) = runner.phase {
                        Text(message)
                            .font(.system(size: 11))
                            .foregroundStyle(Color.orange)
                            .multilineTextAlignment(.center)
                    }
                    HStack(spacing: 10) {
                        if Self.offersGitHubSignIn(authMethod: tentacleCLI.configInfo?.authMethod,
                                                   relay: tentacleCLI.configInfo?.relay) {
                            Button("Sign in with GitHub") {
                                signingInForWindow = true
                                runner.start(binaryPath: tentacleCLI.builtIn.binaryPath, forceLogin: true)
                            }
                            .buttonStyle(.borderedProminent)
                            .tint(Color.krakiPrimary)
                        }
                        Button("Check Again") { retryWindowSignIn() }
                    }
                }
                .accessibilityIdentifier("mac.setup.signInNeeded")
            case .stillConnecting:
                StepCard(
                    title: String(localized: "Still connecting"),
                    detail: String(localized: "This window signs in with this Mac's own Kraki sign-in and hasn't finished yet. Try again, or open the logs to see why.")
                ) {
                    HStack(spacing: 10) {
                        Button("Try Again") { retryWindowSignIn() }
                            .buttonStyle(.borderedProminent)
                            .tint(Color.krakiPrimary)
                        Button("Show Logs") {
                            NSWorkspace.shared.open(URL(fileURLWithPath: tentacleCLI.logsDirectory, isDirectory: true))
                        }
                    }
                }
                .accessibilityIdentifier("mac.setup.stillConnecting")
            }
        }
    }

    private var windowSignInInProgress: Bool {
        guard signingInForWindow else { return false }
        switch runner.phase {
        case .idle, .failed: return false
        default: return true
        }
    }

    private func retryWindowSignIn() {
        connectingTimedOut = false
        onFinished()
    }

    @ViewBuilder
    private var background: some View {
        switch tentacleCLI.daemonState {
        case .needsApproval:
            StepCard(
                title: String(localized: "Let this Mac stay online"),
                detail: String(localized: "Kraki is turned off in System Settings → General → Login Items. Turn Kraki on there so your phone and other computers can use the agents on this Mac.")
            ) {
                HStack(spacing: 10) {
                    Button("Open Login Items") { BuiltInTentacle.openLoginItemsSettings() }
                        .buttonStyle(.borderedProminent)
                        .tint(Color.krakiPrimary)
                    Button("Try Again") { Task { await tentacleCLI.startDaemon() } }
                    Button("Not Now") { finish() }
                }
            }
        case .error(let message):
            StepCard(title: String(localized: "Kraki couldn't start"), detail: message) {
                HStack(spacing: 10) {
                    if TentacleCLIManager.restartFixes(message) {
                        // macOS's own "Are you sure you want to restart?" dialog.
                        Button("Restart Mac…") {
                            NSAppleScript(source: "tell application \"loginwindow\" to «event aevtrrst»")?.executeAndReturnError(nil)
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(Color.krakiPrimary)
                        Button("Try Again") { Task { await tentacleCLI.startDaemon() } }
                    } else if TentacleCLIManager.retryHelps(message) {
                        Button("Try Again") { Task { await tentacleCLI.startDaemon() } }
                            .buttonStyle(.borderedProminent)
                            .tint(Color.krakiPrimary)
                    }
                    // The helper never ran when macOS can't open it: no logs.
                    if message != TentacleCLIManager.helperNotOpenedMessage {
                        Button("Show Logs") {
                            NSWorkspace.shared.open(URL(fileURLWithPath: tentacleCLI.logsDirectory, isDirectory: true))
                        }
                    }
                    Button("Not Now") { finish() }
                }
            }
        default:
            ProgressView("Bringing this Mac online…").controlSize(.small)
        }
    }
}

struct StepCard<Actions: View>: View {
    var step: String? = nil
    let title: String
    let detail: String
    @ViewBuilder let actions: () -> Actions

    var body: some View {
        VStack(spacing: 14) {
            VStack(spacing: 7) {
                if let step {
                    Text(step.uppercased())
                        .font(.system(size: 10, weight: .semibold))
                        .tracking(0.8)
                        .foregroundStyle(Color.krakiPrimary)
                }
                Text(title)
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(Color.textPrimary)
                Text(detail)
                    .font(.system(size: 11.5))
                    .foregroundStyle(Color.textMuted)
                    .multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
            }
            actions()
        }
    }
}

#endif
