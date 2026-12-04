/// TentacleCLIManager — Drives this Mac's local tentacle: either the one
/// built into Kraki for Mac (see BuiltInTentacle) or a separately installed
/// `kraki` CLI, and provides start/stop/connect actions.
///
/// Mode
/// ----
/// `.builtIn`: the helper embedded in the app, supervised by SMAppService.
/// All queries (`status --json`, `connect --json`, `setup --json`) run the
/// embedded binary; lifecycle goes through SMAppService/launchctl.
/// `.external`: the original model below — a user-installed CLI that owns its
/// own launchd job. Both share ~/.kraki; `managed-by.json` makes sure only one
/// of them ever supervises a daemon (see TentacleMode.resolve).
///
/// Spawn model
/// -----------
/// All commands are run as a short-lived `Process` against the detected
/// `kraki` binary. We never link against the CLI in-process — it's an
/// independent Node.js executable owned by the user's PATH.
///
/// Daemon independence (verified in tentacle/src/daemon.ts:164-188):
///
///   spawn(node, [daemonWorker], {
///     detached: true,
///     stdio: 'ignore',
///   }).unref();
///
/// → daemon is reparented to launchd at PID 1. The mac app's process
/// tree has no link to it. Quitting the mac app, force-quitting, or
/// uninstalling does NOT affect the running daemon. The only way to
/// stop it is `kraki stop` (sends SIGTERM by pidfile).
///
/// We treat the CLI as a black box: detection via `which kraki` +
/// fallback paths, state via `kraki status --json`, lifecycle via
/// `kraki start` / `kraki stop`, pairing via `kraki connect --json`.

#if os(macOS)
import Foundation
import Observation
import AppKit
import SwiftUI

@MainActor
@Observable
final class TentacleCLIManager {

    // MARK: - State

    enum InstallState: Equatable {
        case unknown
        case notFound
        case available(path: String, version: String?)
    }

    enum DaemonState: Equatable {
        case unknown
        case stopped
        case running(pid: Int)
        case starting
        case stopping
        /// Built-in only: the user turned Kraki off in System Settings → Login
        /// Items; macOS will not run the daemon until it is re-enabled there.
        case needsApproval
        case error(String)
    }

    private(set) var installState: InstallState = .unknown
    private(set) var daemonState: DaemonState = .unknown
    private(set) var configInfo: ConfigInfo?
    private(set) var lastError: String?

    /// Which tentacle this app drives. Resolved by refreshInstallState().
    private(set) var mode: TentacleMode = .external
    /// A standalone CLI found on this Mac, independent of the current mode.
    private(set) var externalCLI: (path: String, version: String?)?
    /// A command-line install already runs Kraki and the user hasn't chosen
    /// which one should (see TentacleMode.needsOwnerChoice).
    private(set) var ownerChoicePending = false
    /// Setup has signed in and is still bringing this Mac online, or shows
    /// the Login Items / couldn't-start card: app activation must not swap
    /// the setup page for the main window (BuiltInSetupView sets this).
    var setupHoldsSignIn = false

    #if DEBUG
    func setDaemonStateForTesting(_ state: DaemonState) { daemonState = state }
    #endif
    /// Daemon-reported Full Disk Access ("granted" | "denied" | "missing").
    private(set) var fdaStatus: String?
    /// Relay connection state reported by the daemon.
    private(set) var relayState: String?
    /// When the daemon last stopped reporting a live relay connection.
    private(set) var relayDownSince: Date?
    /// Stored (not derived from the clock at read time) so the menu bar is
    /// invalidated when the grace period runs out: every poll re-evaluates it
    /// and Observation notifies only when it flips.
    private(set) var relayReachable = true
    /// Version of the running daemon binary (may lag the app after an update).
    private(set) var runningDaemonVersion: String?

    @ObservationIgnored let builtIn = BuiltInTentacle()
    @ObservationIgnored private var restartedForStaleBinary = false
    @ObservationIgnored private var notRunningSince: Date?
    @ObservationIgnored private var lastKickstartAt: Date?
    @ObservationIgnored private var onDemandCheckedAt: Date?
    @ObservationIgnored private var launchdDomainStuck = false
    /// launchd's `last exit code` for the built-in job while it stays down
    /// (78: launchd could not start the helper at all), and when it was read.
    @ObservationIgnored private var jobExitCheck: (at: Date, code: Int?)?
    @ObservationIgnored private var reRegisteredThisLaunch = false
    /// When the built-in job was last re-registered: the job gets time to
    /// come up after that before it counts as failed.
    @ObservationIgnored private var reRegisteredAt: Date?
    /// The built-in job is registered but did not come up in time (see
    /// registeredButNotRunningState): Try Again repairs the registration.
    @ObservationIgnored private var helperFailedToStart = false
    /// Set when the user quits Kraki to take this Mac offline. From then on
    /// nothing in this process registers the built-in job again: a launch
    /// that was still bringing the Mac online would otherwise register it
    /// after the quit stopped it, leaving the Mac online with no app.
    @ObservationIgnored private(set) var quittingOffline = false
    @ObservationIgnored private var checkedLegacyHelperPath = false
    @ObservationIgnored private var registeredHelperThisLaunch = false

    var isBuiltInAvailable: Bool { builtIn.isAvailable }

    /// Binary for `kraki agents --json`: the built-in tentacle when present
    /// (it is independent of who runs the daemon), else a CLI new enough.
    var agentCheckBinaryPath: String? {
        if builtIn.isAvailable { return builtIn.binaryPath }
        if case .available(let path, _) = installState { return path }
        return nil
    }
    var installLocation: AppInstallLocation { AppInstallLocation.current }

    struct ConfigInfo: Equatable {
        let exists: Bool
        let relay: String?
        let authMethod: String?
        let deviceName: String?
        let deviceId: String?
        let region: String?
        let logVerbosity: String?
        /// Apps may update Kraki here (`kraki config remote-update`).
        var remoteUpdate: Bool = true
    }

    /// Turn remote update (from the user's other devices) on or off here.
    func setRemoteUpdate(_ on: Bool) async {
        guard case .available(let path, _) = installState else { return }
        _ = await runCapturing(binary: path, args: ["config", "remote-update", on ? "on" : "off"])
        await refreshDaemonState()
    }

    // MARK: - Persistence

    @ObservationIgnored
    @AppStorage("tentacle.binaryPathOverride") private var binaryPathOverride: String = ""

    /// "builtIn" | "external" | "" (automatic). See TentacleMode.resolve.
    @ObservationIgnored
    @AppStorage("tentacle.mode") private var modePreference: String = ""

    // MARK: - Polling

    private var pollTask: Task<Void, Never>?

    /// Detection sites in PATH order. `which` is the canonical answer
    /// but breaks for double-clicked GUI launches that inherit a tiny
    /// PATH from launchd. We invoke a login shell via `sh -lc 'command -v
    /// kraki'` to inherit the user's normal PATH. If even that fails,
    /// fall back to a list of common install locations.
    private let fallbackPaths = [
        "/opt/homebrew/bin/kraki",
        "/usr/local/bin/kraki",
        "\(NSHomeDirectory())/.local/bin/kraki",
        "\(NSHomeDirectory())/.npm-global/bin/kraki",
        "\(NSHomeDirectory())/.volta/bin/kraki",
        "\(NSHomeDirectory())/.bun/bin/kraki",
    ]

    // MARK: - Install detection

    func refreshInstallState() async {
        let external = await detectExternalCLI()
        externalCLI = external
        mode = TentacleMode.resolve(
            preference: modePreference,
            builtInAvailable: builtIn.isAvailable,
            ownershipMarkerExists: builtIn.ownershipMarkerExists,
            cliDaemonInstalled: BuiltInTentacle.cliDaemonInstalled,
            externalCLIFound: external != nil
        )
        ownerChoicePending = TentacleMode.needsOwnerChoice(
            preference: modePreference,
            builtInAvailable: builtIn.isAvailable,
            ownershipMarkerExists: builtIn.ownershipMarkerExists,
            cliDaemonInstalled: BuiltInTentacle.cliDaemonInstalled,
            externalCLIFound: external != nil
        )
        switch mode {
        case .builtIn:
            // Before the version-lock restart below can relaunch the daemon:
            // local network privacy needs the helper known to Launch Services.
            if !registeredHelperThisLaunch, builtIn.isAvailable {
                registeredHelperThisLaunch = builtIn.registerHelperWithLaunchServices()
            }
            installState = .available(path: builtIn.binaryPath, version: builtIn.version)
        case .external:
            if let external {
                installState = .available(path: external.path, version: external.version)
            } else {
                installState = .notFound
            }
        }
    }

    private func detectExternalCLI() async -> (path: String, version: String?)? {
        // User-set override always wins, if it is a kraki CLI.
        let override = binaryPathOverride.trimmingCharacters(in: .whitespacesAndNewlines)
        if !override.isEmpty, let version = await krakiVersion(at: override) {
            return (override, version)
        }

        // Login-shell which.
        if let result = await runCapturing(binary: "/bin/sh", args: ["-lc", "command -v kraki"]),
           result.exitCode == 0 {
            let path = result.stdout.trimmingCharacters(in: .whitespacesAndNewlines)
            if !path.isEmpty, FileManager.default.isExecutableFile(atPath: path), !isEmbeddedHelper(path) {
                let version = await runCapturing(binary: path, args: ["--version"])?.stdout.trimmingCharacters(in: .whitespacesAndNewlines)
                return (path, version)
            }
        }

        // Fallback common locations.
        for path in fallbackPaths where FileManager.default.isExecutableFile(atPath: path) && !isEmbeddedHelper(path) {
            let version = await runCapturing(binary: path, args: ["--version"])?.stdout.trimmingCharacters(in: .whitespacesAndNewlines)
            return (path, version)
        }
        return nil
    }

    /// A `kraki` on PATH that is really a symlink into some Kraki for Mac is
    /// not an independent CLI.
    private func isEmbeddedHelper(_ path: String) -> Bool {
        let resolved = (path as NSString).resolvingSymlinksInPath
        return resolved.contains(".app/Contents/Library/Helpers/")
    }

    /// Persist the user's choice and apply it. Switching to the built-in
    /// tentacle stops a CLI-owned daemon first; switching away releases the
    /// built-in one. ~/.kraki (login, device id, sessions) is shared, so
    /// neither direction needs a new sign-in.
    func switchMode(to target: TentacleMode) async {
        guard target != mode || modePreference != target.rawValue else { return }
        lastError = nil
        daemonState = .stopping
        switch target {
        case .builtIn:
            if let external = externalCLI, BuiltInTentacle.cliDaemonInstalled || daemonIsRunningNow {
                let result = await runCapturing(binary: external.path, args: ["stop"])
                // Taking over while the CLI's daemon still runs would put two
                // daemons on one device id. Stay put and say why instead.
                if BuiltInTentacle.cliDaemonInstalled && result?.exitCode != 0 {
                    let output = [result?.stderr, result?.stdout].compactMap { $0 }.joined(separator: "\n")
                    let detail = output.split(separator: "\n").map { $0.trimmingCharacters(in: .whitespaces) }
                        .last { !$0.isEmpty } ?? ""
                    lastError = detail.isEmpty
                        ? String(localized: "Couldn't stop the command-line Kraki.")
                        : String(localized: "Couldn't stop the command-line Kraki. \(detail)")
                    await refreshDaemonState()
                    return
                }
            }
            modePreference = TentacleMode.builtIn.rawValue
            await refreshInstallState()
            await startDaemon()
        case .external:
            do { try await builtIn.disable() } catch { lastError = error.localizedDescription }
            modePreference = TentacleMode.external.rawValue
            await refreshInstallState()
            await startDaemon()
        }
    }

    /// Settings → This Mac "Run agents on this Mac": turn the built-in daemon
    /// on (and remember it) or off (only control other computers from here).
    func setRunsAgentsOnThisMac(_ on: Bool) async {
        UserDefaults.standard.set(
            (on ? BuiltInTentacle.ThisMacRole.runsAgents : .remoteOnly).rawValue,
            forKey: BuiltInTentacle.thisMacRoleKey
        )
        if on {
            await startDaemon()
            MacPresenceController.shared.syncLoginItem()
        } else {
            daemonState = .stopping
            do { try await builtIn.disable() } catch { lastError = error.localizedDescription }
            try? await Task.sleep(nanoseconds: 300_000_000)
            await refreshDaemonState()
            // Nothing to keep online: Kraki no longer needs to open at login.
            await MacPresenceController.shared.dropAddedLoginItem()
        }
    }

    private var daemonIsRunningNow: Bool {
        if case .running = daemonState { return true }
        return false
    }

    /// Allow the user to set an explicit override (Preferences →
    /// Tentacle → Locate kraki manually…). The override is persisted.
    /// Pass nil/empty to clear.
    func setBinaryPathOverride(_ path: String?) {
        binaryPathOverride = (path ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    }

    // MARK: - Daemon state

    func refreshDaemonState() async {
        guard case .available(let path, _) = installState else {
            daemonState = .unknown
            configInfo = nil
            return
        }

        guard let result = await runCapturing(binary: path, args: ["status", "--json"], timeout: 15),
              result.exitCode == 0,
              let data = result.stdout.data(using: .utf8),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            daemonState = .error(Self.statusQueryFailedMessage)
            return
        }

        let daemon = json["daemon"] as? [String: Any]
        let running = daemon?["running"] as? Bool ?? false
        let pid = daemon?["pid"] as? Int
        fdaStatus = daemon?["fda"] as? String
        applyRelayState(daemon?["relayState"] as? String)
        runningDaemonVersion = daemon?["daemonVersion"] as? String

        if mode == .builtIn {
            // SMAppService is the source of truth for whether the job may run.
            if builtIn.service.status == .requiresApproval {
                daemonState = .needsApproval
                return
            }
            // An app updated from a version whose helper was "Kraki Tentacle.app"
            // still has a launchd job naming that path. Re-register at once so
            // launchd records "Kraki.app", instead of waiting out the
            // not-running self-heal below. Checked once per launch, and only
            // the known legacy path triggers it (re-registering restarts the
            // daemon, so a parse surprise must never cause it).
            if !checkedLegacyHelperPath, builtIn.ownershipMarkerExists,
               builtIn.service.status == .enabled {
                checkedLegacyHelperPath = true
                // Not counted as the self-heal's re-register below: if the job
                // still doesn't come up after this, that one runs too.
                if let program = await registeredProgramIdentifier(),
                   Self.isLegacyHelperProgram(program) {
                    if let shipped = builtIn.version { Self.recordVersionRestart(shipped: shipped) }
                    KLog.diag("[Tentacle] built-in job points at \(program); re-registering")
                    Task { await self.reRegisterBuiltIn() }
                    daemonState = .starting
                    return
                }
            }
            if running { restartDaemonIfOutdated(daemon, pid: pid) }
        }
        // Self-heal: the job is registered and should run, yet nothing runs.
        // After an app update launchd can refuse the new helper binary against
        // the launch constraint it recorded at registration (seen with a
        // re-signed helper: "Requesting repair LWCR update", exit 78 forever).
        // Re-registering records the current binary. Once per app launch, and
        // only after the job had time to come up on its own.
        var notRunningVerdict: DaemonState = .stopped
        if mode == .builtIn, !running, builtIn.ownershipMarkerExists,
           BuiltInTentacle.thisMacRole != .remoteOnly,
           builtIn.service.status == .enabled {
            let now = Date()
            if notRunningSince == nil { notRunningSince = now }
            let down = now.timeIntervalSince(notRunningSince ?? now)
            // Ask launchd to start it, and keep asking while the app is open.
            // A registered RunAtLoad/KeepAlive job is never spawned while the
            // user's launchd domain is stuck in on-demand-only mode (after an
            // interrupted restart/logout, until the next reboot); an explicit
            // kickstart still is. Seen on a real Mac after an update: "pending
            // spawn, domain in on-demand-only mode", and the app sat on
            // "Starting Kraki in background" forever.
            if down > 6, lastKickstartAt.map({ now.timeIntervalSince($0) > 15 }) ?? true {
                lastKickstartAt = now
                KLog.diag("[Tentacle] built-in daemon registered but not running for \(Int(down))s; kickstarting")
                builtIn.kickstart()
            }
            // Re-registering records the current binary (launch-constraint
            // repair after an update). Once per app launch.
            if down > 20, !reRegisteredThisLaunch {
                reRegisteredThisLaunch = true
                KLog.diag("[Tentacle] built-in daemon registered but not running for 20s; re-registering")
                Task { await self.reRegisterBuiltIn() }
            }
            // Still down: tell the user why instead of spinning forever.
            var stuck = false
            if down > Self.launchdStuckGrace {
                if let checked = onDemandCheckedAt, now.timeIntervalSince(checked) < 30 {
                    stuck = launchdDomainStuck
                } else {
                    onDemandCheckedAt = now
                    launchdDomainStuck = await isLaunchdDomainOnDemandOnly()
                    stuck = launchdDomainStuck
                    if stuck { KLog.diag("[Tentacle] launchd domain is in on-demand-only mode; daemon cannot start") }
                }
            }
            notRunningVerdict = Self.registeredButNotRunningState(
                down: down, launchdDomainStuck: stuck, sinceReRegister: reRegisteredAt.map { now.timeIntervalSince($0) },
                lastExitCode: await jobLastExitCode(down: down, now: now),
                daemonRanWhileDown: daemonRan(within: down, now: now)
            )
        } else {
            // Running, or not registered to run: the next stretch down starts
            // a fresh grace period (a job turned off and on again later must
            // not count the time it was off).
            notRunningSince = nil
            lastKickstartAt = nil
            launchdDomainStuck = false
        }

        if running, let pid {
            // Don't clobber a transient .starting state if we caught the
            // daemon mid-fork (kraki start already returned but pidfile
            // hadn't flipped yet). On the NEXT poll if status comes
            // back running we promote.
            if case .starting = daemonState {
                daemonState = .running(pid: pid)
            } else {
                daemonState = .running(pid: pid)
            }
        } else {
            // Avoid flapping .stopping → .stopped → .starting if the
            // user spammed buttons. Trust the JSON here.
            daemonState = notRunningVerdict
        }
        noteHelperStartFailure(explainRemovedFromAccount(json["config"] as? [String: Any]))

        if let cfg = json["config"] as? [String: Any] {
            let exists = (cfg["exists"] as? Bool) ?? false
            let device = cfg["device"] as? [String: Any]
            configInfo = ConfigInfo(
                exists: exists,
                relay: cfg["relay"] as? String,
                authMethod: cfg["authMethod"] as? String,
                deviceName: device?["name"] as? String,
                deviceId: device?["id"] as? String,
                region: cfg["region"] as? String,
                logVerbosity: cfg["logVerbosity"] as? String,
                remoteUpdate: cfg["remoteUpdate"] as? Bool ?? true
            )
        } else {
            configInfo = nil
        }
    }

    /// Start a periodic refresh loop. Cancels itself when the task is
    /// dropped, so a fresh call replaces the previous loop.
    func startPolling(interval: TimeInterval = 3) {
        pollTask?.cancel()
        pollTask = Task { [weak self] in
            while !Task.isCancelled {
                // Each poll spawns the CLI; while Kraki is in the background
                // (menu-bar status only) poll five times less often.
                let pace = NSApp.isActive ? interval : interval * 5
                try? await Task.sleep(nanoseconds: UInt64(pace * 1_000_000_000))
                await self?.refreshDaemonState()
            }
        }
    }

    func stopPolling() {
        pollTask?.cancel()
        pollTask = nil
    }

    // MARK: - Daemon lifecycle

    func startDaemon() async {
        guard case .available(let path, _) = installState else { return }
        if mode == .builtIn {
            // The user chose to only control other computers from this Mac.
            guard BuiltInTentacle.thisMacRole != .remoteOnly else { return }
            await startBuiltIn()
            return
        }

        // Reuse, don't replace. The mac app is a CLIENT of the daemon,
        // never its owner. If the CLI (or a previous app launch) already
        // started a daemon, attach to it instead of spawning a second
        // one. Two daemons sharing the same deviceId fight over the
        // relay connection (last-writer-wins on the relay's
        // Map<deviceId, ws>), which silently drops ~half the user's
        // messages. `kraki start` is itself non-idempotent — it stops
        // the existing daemon and writes a fresh launchd plist pointing
        // at whichever binary invoked it — so we must gate it here.
        await refreshDaemonState()
        if case .running = daemonState { return }

        daemonState = .starting
        let result = await runCapturing(binary: path, args: ["start"])
        if let r = result, r.exitCode == 0 {
            // Give the daemon a beat to write its pidfile before
            // polling, so we don't briefly show "stopped" right after
            // a successful start.
            try? await Task.sleep(nanoseconds: 400_000_000)
            await refreshDaemonState()
        } else {
            daemonState = .error(result?.stderr ?? String(localized: "kraki start failed"))
        }
    }

    func stopDaemon() async {
        guard case .available(let path, _) = installState else { return }
        daemonState = .stopping
        if mode == .builtIn {
            // Offline, not handed over: the app keeps ownership (see disable).
            do { try await builtIn.disable(keepOwnership: true) } catch { lastError = error.localizedDescription }
            try? await Task.sleep(nanoseconds: 300_000_000)
            await refreshDaemonState()
            return
        }
        _ = await runCapturing(binary: path, args: ["stop"])
        try? await Task.sleep(nanoseconds: 300_000_000)
        await refreshDaemonState()
    }

    func restartDaemon() async {
        if mode == .builtIn, daemonIsRunningNow {
            daemonState = .starting
            builtIn.kickstart()
            try? await Task.sleep(nanoseconds: 800_000_000)
            await refreshDaemonState()
            return
        }
        await stopDaemon()
        await startDaemon()
    }

    /// Remove the job from launchd and register it again (keeps ownership).
    /// SMAppService.unregister alone leaves launchd's recorded launch
    /// constraint in place (verified in a VM: the job kept failing with
    /// exit 78); `launchctl bootout` drops it, and the next register records
    /// the binary now in the app.
    private func reRegisterBuiltIn() async {
        reRegisteredAt = Date()
        _ = await runCapturing(binary: "/bin/launchctl", args: ["bootout", "gui/\(getuid())/\(builtIn.label)"])
        do {
            try await builtIn.service.unregister()
        } catch {
            KLog.diag("[Tentacle] unregister before re-register failed: \(error.localizedDescription)")
        }
        try? await Task.sleep(nanoseconds: 1_000_000_000)
        guard !quittingOffline else { return }
        do {
            _ = try builtIn.enable()
            // Registration alone does not spawn the job in on-demand-only mode.
            try? await Task.sleep(nanoseconds: 500_000_000)
            builtIn.kickstart()
        } catch {
            daemonState = .error(String(localized: "Couldn't reconnect this Mac: \(error.localizedDescription)"))
        }
    }

    /// True while the user's launchd domain only spawns jobs on explicit
    /// demand (`on-demand count` > 0 in `launchctl print gui/<uid>`): the
    /// state an interrupted restart/logout leaves behind until the next reboot.
    private func isLaunchdDomainOnDemandOnly() async -> Bool {
        guard let result = await runCapturing(binary: "/bin/launchctl", args: ["print", "gui/\(getuid())"]),
              result.exitCode == 0 else { return false }
        return Self.onDemandCount(fromLaunchctlPrint: result.stdout) > 0
    }

    /// The bundle-relative program launchd recorded for the built-in job
    /// (`program identifier = …` in `launchctl print`), or nil if unknown.
    private func registeredProgramIdentifier() async -> String? {
        guard let result = await runCapturing(
            binary: "/bin/launchctl", args: ["print", "gui/\(getuid())/\(builtIn.label)"]
        ), result.exitCode == 0 else { return nil }
        return Self.programIdentifier(fromLaunchctlPrint: result.stdout)
    }

    /// Register the built-in daemon with SMAppService.
    ///
    /// Refuses from a translocated/disk-image location (the registration would
    /// point at a path that vanishes on reboot) and never runs beside a daemon
    /// owned by an external CLI.
    private func startBuiltIn() async {
        switch installLocation {
        case .translocated, .diskImage:
            daemonState = .error(String(localized: "Move Kraki to the Applications folder before starting it."))
            return
        case .stable:
            break
        }
        await refreshDaemonState()
        if case .running = daemonState, builtIn.ownershipMarkerExists,
           builtIn.service.status == .enabled { return }

        await repairHelperThatDidNotStart()

        guard !quittingOffline else { return }
        daemonState = .starting
        // Every explicit start gets the full grace period.
        notRunningSince = nil
        lastKickstartAt = nil
        do {
            let status = try builtIn.enable()
            if status == .requiresApproval {
                daemonState = .needsApproval
                BuiltInTentacle.openLoginItemsSettings()
                return
            }
        } catch {
            daemonState = .error(String(localized: "Couldn't bring this Mac online: \(error.localizedDescription)"))
            return
        }
        // The worker publishes its PID within a second or two; poll briefly so
        // the UI moves straight to "running" instead of flashing "stopped".
        for _ in 0..<40 {
            try? await Task.sleep(nanoseconds: 250_000_000)
            await refreshDaemonState()
            if case .running = daemonState { return }
            if case .needsApproval = daemonState { return }
        }
        if case .stopped = daemonState { daemonState = .starting }
    }

    // MARK: - Pairing

    struct PairingPayload: Equatable {
        let url: String
        let token: String
        let relay: String
        let expiresAt: Date
    }

    func requestPairingPayload() async throws -> PairingPayload {
        guard case .available(let path, _) = installState else {
            throw TentacleCLIError(String(localized: "Kraki CLI not available"))
        }
        guard let result = await runCapturing(binary: path, args: ["connect", "--json"]) else {
            throw TentacleCLIError(String(localized: "Failed to spawn kraki connect"))
        }
        guard let data = result.stdout.data(using: .utf8),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw TentacleCLIError(String(localized: "Non-JSON output from kraki connect"))
        }
        if let ok = json["ok"] as? Bool, !ok {
            let err = json["error"] as? String ?? String(localized: "unknown")
            throw TentacleCLIError(String(localized: "kraki connect: \(err)"))
        }
        guard let url = json["url"] as? String,
              let token = json["token"] as? String,
              let relay = json["relay"] as? String else {
            throw TentacleCLIError(String(localized: "Malformed payload from kraki connect"))
        }
        let expiresAt: Date
        if let iso = json["expiresAt"] as? String,
           let date = ISO8601DateFormatter().date(from: iso) {
            expiresAt = date
        } else if let secs = json["expiresInSeconds"] as? TimeInterval {
            expiresAt = Date().addingTimeInterval(secs)
        } else {
            expiresAt = Date().addingTimeInterval(300)
        }
        return PairingPayload(url: url, token: token, relay: relay, expiresAt: expiresAt)
    }

    // MARK: - Logs

    /// Path to the daemon's log directory. Empty string if we haven't
    /// detected the CLI yet.
    var logsDirectory: String {
        // Kraki's CLI puts logs at ~/.kraki/logs by default (see
        // packages/tentacle/src/config.ts: getKrakiHome).
        return "\(NSHomeDirectory())/.kraki/logs"
    }

    func openLogsInFinder() {
        let url = URL(fileURLWithPath: logsDirectory)
        NSWorkspace.shared.activateFileViewerSelecting([url])
    }

    // MARK: - Menu bar appearance

    // MARK: - Internals

    private struct CommandResult {
        let exitCode: Int32
        let stdout: String
        let stderr: String
    }

    /// Spawn a process, capture stdout/stderr, return on exit. Returns
    /// nil if Process throws on launch (binary missing / permissions).
    private func runCapturing(binary: String, args: [String], timeout: TimeInterval = 60) async -> CommandResult? {
        await withCheckedContinuation { continuation in
            DispatchQueue.global(qos: .userInitiated).async {
                let process = Process()
                process.executableURL = URL(fileURLWithPath: binary)
                process.arguments = args
                let outPipe = Pipe(), errPipe = Pipe()
                process.standardOutput = outPipe
                process.standardError = errPipe
                // A hung CLI must not hang the caller (and every later poll):
                // terminate it after `timeout`; its pipes then reach EOF.
                let watchdog = DispatchWorkItem { if process.isRunning { process.terminate() } }
                DispatchQueue.global().asyncAfter(deadline: .now() + timeout, execute: watchdog)
                defer { watchdog.cancel() }

                do {
                    try process.run()
                } catch {
                    continuation.resume(returning: nil)
                    return
                }

                // Drain both pipes while the process runs: waiting first
                // deadlocks once a command writes more than the pipe buffer
                // (e.g. `launchctl print gui/<uid>` is ~130 KB).
                var errData = Data()
                let errDone = DispatchSemaphore(value: 0)
                DispatchQueue.global(qos: .userInitiated).async {
                    errData = errPipe.fileHandleForReading.readDataToEndOfFile()
                    errDone.signal()
                }
                let outData = outPipe.fileHandleForReading.readDataToEndOfFile()
                errDone.wait()
                process.waitUntilExit()
                continuation.resume(returning: CommandResult(
                    exitCode: process.terminationStatus,
                    stdout: String(data: outData, encoding: .utf8) ?? "",
                    stderr: String(data: errData, encoding: .utf8) ?? ""
                ))
            }
        }
    }
}

struct TentacleCLIError: Error, LocalizedError {
    let message: String
    init(_ m: String) { message = m }
    var errorDescription: String? { message }
}

// MARK: - Reading `launchctl print`

extension TentacleCLIManager {
    nonisolated static func onDemandCount(fromLaunchctlPrint text: String) -> Int {
        for line in text.split(separator: "\n") {
            let t = line.trimmingCharacters(in: .whitespaces)
            if t.hasPrefix("on-demand count = "), let n = Int(t.dropFirst("on-demand count = ".count)) { return n }
        }
        return 0
    }

    /// `last exit code = 78: EX_CONFIG` → 78.
    nonisolated static func lastExitCode(fromLaunchctlPrint output: String) -> Int? {
        for line in output.split(separator: "\n") {
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            guard trimmed.hasPrefix("last exit code = ") else { continue }
            let value = trimmed.dropFirst("last exit code = ".count).prefix { $0.isNumber || $0 == "-" }
            return Int(value)
        }
        return nil
    }

    nonisolated static func programIdentifier(fromLaunchctlPrint output: String) -> String? {
        for line in output.split(separator: "\n") {
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            guard trimmed.hasPrefix("program identifier = ") else { continue }
            var value = String(trimmed.dropFirst("program identifier = ".count))
            if let mode = value.range(of: " (mode:") { value = String(value[..<mode.lowerBound]) }
            return value
        }
        return nil
    }

    nonisolated static func isLegacyHelperProgram(_ program: String) -> Bool {
        program.hasPrefix("Contents/Library/Helpers/Kraki Tentacle.app/")
    }
}

// MARK: - Built-in job that does not start, quitting offline

extension TentacleCLIManager {
    nonisolated static let launchdStuckMessage =
        String(localized: "macOS hasn't finished a restart, so it isn't starting background apps right now. Restart your Mac to fix this.")

    nonisolated static let helperDidNotStartMessage =
        String(localized: "Kraki didn't start on this Mac. Try again, or open the logs to see why.")

    /// launchd cannot start the helper at all (exit 78, EX_CONFIG), also
    /// after a re-register: macOS lost track of the app the background item
    /// belongs to (f2: "The specified path is not a bundle", Login Items
    /// listing it as "kraki" from an unidentified developer). Only a restart
    /// cleared it; nothing ran, so there are no logs to show.
    nonisolated static let helperNotOpenedMessage =
        String(localized: "macOS can't open Kraki's background item right now, so this Mac can't go online. Restart your Mac to fix this; Kraki goes online by itself after the restart. Until then, Login Items may list it as \"kraki\" from an unidentified developer.")

    /// launchd's exit code when it cannot start the job's program.
    nonisolated static let launchdSpawnFailedExitCode = 78

    /// Down this long with launchd's spawn failure (and past the re-register
    /// grace) is reported as `helperNotOpenedMessage`.
    nonisolated static let helperNotOpenedGrace: TimeInterval = 45

    /// One `kraki status --json` poll failed or timed out; the next poll
    /// usually succeeds.
    nonisolated static let statusQueryFailedMessage = String(localized: "status query failed")

    nonisolated static let removedFromAccountMessage = String(localized: "This Mac was removed from your Kraki account. To run agents here again, sign out (Settings › Account) and sign in.")

    /// Whether starting the service again can fix this error. Not for a Mac
    /// removed from the account: only signing in again does.
    nonisolated static func retryHelps(_ message: String) -> Bool {
        message != removedFromAccountMessage
    }

    /// `kraki status --json`: no config because the service signed this Mac
    /// out after Devices › Remove.
    nonisolated static func removedFromAccount(config: [String: Any]?) -> Bool {
        config?["exists"] as? Bool == false && config?["signedOutReason"] as? String == "device_removed"
    }

    /// The built-in daemon could not be started (the message to show), or nil.
    /// A single failed status poll is not a start failure.
    nonisolated static func startFailure(in state: DaemonState) -> String? {
        guard case .error(let message) = state, message != statusQueryFailedMessage else { return nil }
        return message
    }

    /// How long a registered built-in job may stay down before a launchd
    /// domain stuck in on-demand-only mode is reported.
    nonisolated static let launchdStuckGrace: TimeInterval = 45

    /// How long a registered built-in job may stay down (while it is
    /// kickstarted and re-registered) before the user is told it failed. A
    /// healthy start after a mode switch was measured at 74 s.
    nonisolated static let builtInStartGrace: TimeInterval = 90

    /// How long the job gets to come up after a re-register before it counts
    /// as failed.
    nonisolated static let reRegisterGrace: TimeInterval = 30

    /// State for a built-in job that is registered and should run but does
    /// not: offline while it may still come up, then a problem with a reason
    /// (it was shown as a plain "offline" forever, e.g. launchd "spawn
    /// failed" exit 78 after the app was renamed or moved).
    nonisolated static func registeredButNotRunningState(
        down: TimeInterval, launchdDomainStuck: Bool, sinceReRegister: TimeInterval?, lastExitCode: Int? = nil,
        daemonRanWhileDown: Bool = false
    ) -> DaemonState {
        if launchdDomainStuck, down > launchdStuckGrace { return .error(launchdStuckMessage) }
        let pastReRegister = (sinceReRegister ?? .infinity) > reRegisterGrace
        // The worker exits 78 itself too (no config, this Mac removed from
        // the account): then it ran and logged why, and a restart won't help.
        if lastExitCode == launchdSpawnFailedExitCode, !daemonRanWhileDown, down > helperNotOpenedGrace, pastReRegister {
            return .error(helperNotOpenedMessage)
        }
        guard down > builtInStartGrace, pastReRegister else { return .stopped }
        return .error(helperDidNotStartMessage)
    }

    /// Restarting the Mac is the next step (the couldn't-start card offers it).
    nonisolated static func restartFixes(_ message: String) -> Bool {
        message == launchdStuckMessage || message == helperNotOpenedMessage
    }

    /// Signed in from Terminal while setup showed Sign in (f2 #3): start this
    /// Mac's Kraki, unless that sign-in came with its own daemon. Install
    /// state is otherwise only read at launch: a separately installed CLI
    /// whose `kraki setup` installed its daemon now makes setup ask which one
    /// should run Kraki. And a daemon that already runs (the CLI's, which
    /// `startBuiltIn` would not take for the app's own) gets no second one
    /// beside it under the same device id.
    func startDaemonAfterTerminalSignIn() async {
        await refreshInstallState()
        await refreshDaemonState()
        guard Self.startsAfterTerminalSignIn(ownerChoicePending: ownerChoicePending, daemonState: daemonState) else {
            KLog.diag("[Tentacle] signed in from Terminal; not starting: owner choice \(ownerChoicePending), daemon \(daemonState)")
            return
        }
        await startDaemon()
    }

    nonisolated static func startsAfterTerminalSignIn(ownerChoicePending: Bool, daemonState: DaemonState) -> Bool {
        guard !ownerChoicePending else { return false }
        if case .running = daemonState { return false }
        return true
    }

    /// Quit Kraki and go offline: stop the daemon and never start it again
    /// in this process (see quittingOffline).
    func goOfflineForQuit() async {
        quittingOffline = true
        await stopDaemon()
    }

    /// Why the registered job is down, as launchd recorded it: its `last
    /// exit code` once it has been down `helperNotOpenedGrace`, read at most
    /// every 30 s (each read spawns `launchctl print`).
    private func jobLastExitCode(down: TimeInterval, now: Date) async -> Int? {
        guard down > Self.helperNotOpenedGrace else { jobExitCheck = nil; return nil }
        if let check = jobExitCheck, now.timeIntervalSince(check.at) < 30 { return check.code }
        var code: Int?
        if let result = await runCapturing(binary: "/bin/launchctl", args: ["print", "gui/\(getuid())/\(builtIn.label)"]),
           result.exitCode == 0 {
            code = Self.lastExitCode(fromLaunchctlPrint: result.stdout)
        }
        jobExitCheck = (now, code)
        return code
    }

    /// The helper itself ran while the job was down: the worker writes its
    /// run record (`daemon-run.json`) at every start, and launchd restarts a
    /// worker that exits every `ThrottleInterval` (10 s).
    private func daemonRan(within down: TimeInterval, now: Date) -> Bool {
        guard down > Self.helperNotOpenedGrace else { return false }
        let record = builtIn.krakiHome.appendingPathComponent("daemon-run.json").path
        guard let written = (try? FileManager.default.attributesOfItem(atPath: record))?[.modificationDate] as? Date
        else { return false }
        return now.timeIntervalSince(written) <= down
    }

    /// Try Again after the built-in job failed to come up: repair the
    /// registration now (what relaunching the app used to do), and give it the
    /// full grace period again.
    private func repairHelperThatDidNotStart() async {
        guard helperFailedToStart else { return }
        KLog.diag("[Tentacle] retrying a built-in daemon that did not start; re-registering")
        helperFailedToStart = false
        notRunningSince = nil
        lastKickstartAt = nil
        reRegisteredThisLaunch = true
        daemonState = .starting
        await reRegisterBuiltIn()
    }

    /// The service signed this Mac out because it was removed from the
    /// account (Devices › Remove): say so, instead of a service that never
    /// comes up (it waits for a setup that only signing in runs).
    private func explainRemovedFromAccount(_ config: [String: Any]?) -> DaemonState {
        if mode == .builtIn, BuiltInTentacle.thisMacRole != .remoteOnly, Self.removedFromAccount(config: config) {
            daemonState = .error(Self.removedFromAccountMessage)
        }
        return daemonState
    }

    /// Remember that the built-in job failed to come up (Try Again repairs
    /// it), logging it once. Not for a Mac removed from the account: only
    /// signing in again helps there, and Try Again would re-register.
    private func noteHelperStartFailure(_ state: DaemonState) {
        let failed: Bool
        if case .error(let message) = state { failed = Self.retryHelps(message) } else { failed = false }
        if failed, !helperFailedToStart { KLog.diag("[Tentacle] built-in daemon registered but still not running") }
        helperFailedToStart = failed
    }
}

// MARK: - Restart a daemon left behind by an app update

extension TentacleCLIManager {
    /// After a Sparkle update the old daemon keeps running from memory.
    /// Restart it once onto the tentacle this app now ships: when its version
    /// differs, or when the same version was rebuilt and the daemon still
    /// runs the replaced, now deleted, file. In that state macOS denies it
    /// (and every agent) Documents/Desktop/Full Disk Access once TCC's cache
    /// expires, because tccd cannot resolve the responsible process's
    /// executable ("Failed to create attribution chain").
    func restartDaemonIfOutdated(_ daemon: [String: Any]?, pid: Int?) {
        guard builtIn.ownershipMarkerExists else { return }
        // A copy on a disk image, translocated or in the Trash must not
        // restart the daemon the installed app registered.
        guard AppInstallLocation.isPermanent(bundlePath: Bundle.main.bundlePath) else { return }
        if Self.claimVersionRestart(shipped: builtIn.version, live: runningDaemonVersion) {
            KLog.diag("[Tentacle] restarting built-in daemon \(runningDaemonVersion ?? "?") → \(builtIn.version ?? "?")")
            builtIn.kickstart()
            return
        }
        guard !restartedForStaleBinary else { return }
        let pids = [daemon?["supervisorPid"] as? Int, pid].compactMap { $0 }
        if let stale = Self.staleDaemonBinary(pids: pids, expectedPath: builtIn.binaryPath) {
            restartedForStaleBinary = true
            KLog.diag("[Tentacle] built-in daemon runs a replaced binary (\(stale)); restarting")
            builtIn.kickstart()
        }
    }

    nonisolated static let restartedForVersionKey = "tentacle.restartedForVersion"

    /// True once per shipped tentacle version when the running daemon reports
    /// another version. Remembered across launches: a helper that never
    /// reports the shipped version must not be restarted (killing its turns)
    /// on every app launch.
    nonisolated static func claimVersionRestart(
        shipped: String?, live: String?, defaults: UserDefaults = .standard
    ) -> Bool {
        guard let shipped, let live, shipped != live,
              defaults.string(forKey: restartedForVersionKey) != shipped else { return false }
        recordVersionRestart(shipped: shipped, defaults: defaults)
        return true
    }

    nonisolated static func recordVersionRestart(shipped: String, defaults: UserDefaults = .standard) {
        defaults.set(shipped, forKey: restartedForVersionKey)
    }

    /// Executable path of a live process, or nil when it can't be resolved.
    /// `proc_pidpath` fails once the process's executable was deleted.
    nonisolated static func executablePath(ofPid pid: Int) -> String? {
        var buffer = [CChar](repeating: 0, count: 4 * Int(MAXPATHLEN))
        let length = proc_pidpath(pid_t(pid), &buffer, UInt32(buffer.count))
        guard length > 0 else { return nil }
        return String(cString: buffer)
    }

    /// Where Sparkle keeps the old bundle while it installs an update.
    nonisolated static let sparkleInstallationComponent = "/org.sparkle-project.Sparkle/Installation/"

    /// Description of the first daemon process whose helper was replaced:
    /// its executable was deleted, or it runs from where Sparkle moved the
    /// old bundle during an update. Nil when every live one runs a helper
    /// that is still installed. A daemon of another copy of the app (a second
    /// install, a translocated or a development build) is not stale: a
    /// restart only relaunches the copy launchd registered and kills its
    /// running turns. Processes that already exited are skipped: gone is not
    /// stale.
    nonisolated static func staleDaemonBinary(
        pids: [Int],
        expectedPath: String,
        isAlive: (Int) -> Bool = { kill(pid_t($0), 0) == 0 },
        pathOf: (Int) -> String? = { executablePath(ofPid: $0) }
    ) -> String? {
        let expected = URL(fileURLWithPath: expectedPath).resolvingSymlinksInPath().path
        for pid in pids where pid > 0 && isAlive(pid) {
            guard let path = pathOf(pid) else {
                // Re-check: the process may have exited between the calls.
                if isAlive(pid) { return "pid \(pid): executable deleted" }
                continue
            }
            let actual = URL(fileURLWithPath: path).resolvingSymlinksInPath().path
            if actual != expected, actual.contains(Self.sparkleInstallationComponent) { return "pid \(pid): \(path)" }
        }
        return nil
    }
}

// MARK: - Relay reachability (menu bar "reconnecting")

extension TentacleCLIManager {
    /// A reconnect shorter than this (relay deploy, Wi-Fi roam) never shows.
    static let relayDownGrace: TimeInterval = 10

    /// Daemons before status.json had relayState report nothing: trust them.
    static func relayStateIsUp(_ state: String?) -> Bool {
        state == nil || state == "connected"
    }

    /// False once the running daemon has been off the relay past the grace
    /// period, so the menu bar stops claiming this Mac is online.
    static func relayReachable(downSince: Date?, now: Date = Date()) -> Bool {
        guard let downSince else { return true }
        return now.timeIntervalSince(downSince) < relayDownGrace
    }

    /// Called on every status poll. Down-time counts from the first poll that
    /// saw the relay not connected (a reconnect between two polls that the
    /// polls never observe keeps counting; the poll is every 3 s in front,
    /// 15 s in the background).
    func applyRelayState(_ state: String?, now: Date = Date()) {
        if relayState != state { relayState = state }
        if Self.relayStateIsUp(state) {
            if relayDownSince != nil { relayDownSince = nil }
        } else if relayDownSince == nil {
            relayDownSince = now
        }
        let reachable = Self.relayReachable(downSince: relayDownSince, now: now)
        if relayReachable != reachable { relayReachable = reachable }
    }
}

// MARK: - Locating the kraki CLI (Settings › This Mac)

extension TentacleCLIManager {
    /// Settings › This Mac: notice a kraki CLI installed since launch (so it
    /// can be chosen) without re-deciding which tentacle runs.
    func refreshExternalCLI() async {
        externalCLI = await detectExternalCLI()
    }

    /// "Locate kraki manually…": pick the CLI in a file panel. Only a kraki
    /// CLI is kept; anything else is refused. Returns the message to show,
    /// nil when the CLI was taken (or the panel was cancelled).
    func locateCLIManually() async -> String? {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = false
        panel.canChooseDirectories = false
        panel.canChooseFiles = true
        panel.title = String(localized: "Locate kraki executable")
        panel.message = String(localized: "Pick the kraki binary in your filesystem.")
        panel.directoryURL = Self.locateStartDirectory()
        guard panel.runModal() == .OK, let url = panel.url else { return nil }
        // The helper inside a Kraki for Mac is not an independent CLI either.
        guard !isEmbeddedHelper(url.path), await krakiVersion(at: url.path) != nil else {
            return String(localized: "\(url.lastPathComponent) is not the kraki command-line tool.")
        }
        setBinaryPathOverride(url.path)
        await refreshInstallState()
        return nil
    }

    /// Where the panel opens: the installer's folder (~/.local/bin), else
    /// the usual Homebrew/system folders, whichever exists.
    static func locateStartDirectory(fileManager: FileManager = .default) -> URL? {
        let candidates = ["\(NSHomeDirectory())/.local/bin", "/opt/homebrew/bin", "/usr/local/bin"]
        return candidates.first { fileManager.fileExists(atPath: $0) }.map { URL(fileURLWithPath: $0, isDirectory: true) }
    }

    /// The version a kraki CLI at `path` reports; nil for anything that is
    /// not one (another program, or a script printing something else).
    func krakiVersion(at path: String) async -> String? {
        guard FileManager.default.isExecutableFile(atPath: path),
              let result = await runCapturing(binary: path, args: ["--version"], timeout: 15),
              result.exitCode == 0 else { return nil }
        let version = result.stdout.trimmingCharacters(in: .whitespacesAndNewlines)
        return Self.isKrakiVersionOutput(version) ? version : nil
    }

    /// `kraki --version` prints only its version, such as 0.38.11 or
    /// 0.39.0-beta.2.
    nonisolated static func isKrakiVersionOutput(_ output: String) -> Bool {
        let text = output.trimmingCharacters(in: .whitespacesAndNewlines)
        return text.range(of: #"^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$"#,
                          options: .regularExpression) != nil
    }
}

#endif
