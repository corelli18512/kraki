/// DeviceStore — Observable device state mirroring the device slice of useStore.ts.
///
/// Tracks online devices, their models, versions, and capabilities.
/// Tentacle devices are the ones that run agents.

import Foundation
import Observation

@Observable
final class DeviceStore {
    var devices: [String: DeviceSummary] = [:]
    /// Pinned computer keys (see DeviceKeyPins). Not observed.
    @ObservationIgnored let keyPins = DeviceKeyPins()
    /// Computers whose key changed since they were pinned (UI warning).
    var keyMismatchDeviceIds: Set<String> = []
    /// Per-device list of agent capability slices. Each entry carries
    /// its own `models` / `modelDetails`. Tentacles can advertise
    /// multiple agents (e.g. Copilot + Claude). UI that wants a flat
    /// model list reads through the `models(for:)` /
    /// `modelDetails(for:)` helpers below — they collapse the slices
    /// to a single agent (single-agent device) or a per-agent slice
    /// (multi-agent device).
    var deviceAgents: [String: [AgentCapabilities]] = [:]
    var deviceVersions: [String: String] = [:]
    /// `device_greeting.update` per computer (tentacles ≥ 0.36).
    var deviceUpdates: [String: DeviceUpdateInfo] = [:]
    /// Remote updates in flight or just finished (not persisted).
    var updateProgress: [String: DeviceUpdateProgress] = [:]
    /// Latest subscription account quota per tentacle (`device_usage`).
    /// In-memory only: a fresh reading arrives on every connect.
    var deviceUsage: [String: DeviceUsageSnapshot] = [:]
    var usageRefreshes: [String: AccountUsageRefreshState] = [:]
    /// Per-device local-session catalog populated by `local_sessions_list`
    /// responses. Cleared and re-fetched by the import picker on open.
    var localSessions: [String: [LocalSessionSummary]] = [:]
    /// Per-device "we're awaiting a local_sessions_list response" flag,
    /// used by the import picker to show a spinner.
    var localSessionsLoading: Set<String> = []

    /// macOS-only flat model lists for the model picker. The new Core
    /// carries per-agent capability slices (`deviceAgents`); these flat
    /// projections keep the mac mock-data seeding working until the mac
    /// picker is ported to the agent-slice model. iOS never reads them.
    #if os(macOS)
    var deviceModels: [String: [String]] = [:]
    var deviceModelDetails: [String: [ModelDetail]] = [:]
    #endif

    /// Device IDs that the relay told us are online (via `auth_ok` or
    /// `device_joined`) but whose `device_greeting` we haven't yet
    /// received in the current connection session. Drives the amber
    /// "connecting" dot. Cleared on `setGreeting`. Not persisted —
    /// greeting freshness is a per-connection property.
    var pendingGreetingIds: Set<String> = []

    /// Cross-tab navigation request. Setting this asks the root tab
    /// view to (a) switch to the Devices tab and (b) push the named
    /// device's detail panel. Mirrors `SessionStore.navigateToSession`.
    var navigateToDeviceId: String?

    /// On-disk snapshot of device metadata. Hydrated on init so the
    /// Devices tab and per-session device-name lookups have data on
    /// cold launch before the WS reconnects. All restored devices are
    /// forced `online = false` — authoritative online state arrives
    /// via `auth_ok` / `device_joined`. Stored at
    /// `<ApplicationSupport>/Kraki/devices.json`.
    ///
    /// Schema versioning: bumped to v2 with PR #134 (multi-agent).
    /// V1 snapshots are silently dropped on launch — model lists are
    /// not critical and the next `device_greeting` re-fills them.

    private struct Snapshot: Codable {
        /// Schema version. Absent / mismatched → snapshot ignored.
        var schemaVersion: Int?
        var devices: [String: DeviceSummary]
        var deviceAgents: [String: [AgentCapabilities]]
        var deviceVersions: [String: String]
        /// Added after v2; optional so older snapshots still load.
        var deviceUpdates: [String: DeviceUpdateInfo]?
    }

    private static let snapshotSchemaVersion = 2

    private static let saveDebounce: TimeInterval = 10.0
    private let persistenceEnabled: Bool
    private var saveTask: DispatchWorkItem?
    private var pendingSnapshot: Snapshot?

    private static let snapshotURL: URL = {
        KrakiDataPaths.persistentDirectory()
            .appendingPathComponent("devices.json", isDirectory: false)
    }()

    init(persistenceEnabled: Bool = true) {
        self.persistenceEnabled = persistenceEnabled
        guard persistenceEnabled else { return }
        guard FileManager.default.fileExists(atPath: Self.snapshotURL.path),
              let data = try? Data(contentsOf: Self.snapshotURL),
              var snapshot = try? JSONDecoder().decode(Snapshot.self, from: data),
              snapshot.schemaVersion == Self.snapshotSchemaVersion else {
            // Either no snapshot, or v1 (pre-multi-agent) — drop. Next
            // greeting will re-fill agent capabilities.
            try? FileManager.default.removeItem(at: Self.snapshotURL)
            return
        }
        // Force every restored device offline — authoritative online
        // state arrives later from auth_ok.
        for (id, var device) in snapshot.devices {
            device.online = false
            snapshot.devices[id] = device
        }
        self.devices = snapshot.devices
        self.deviceAgents = snapshot.deviceAgents
        self.deviceVersions = snapshot.deviceVersions
        self.deviceUpdates = snapshot.deviceUpdates ?? [:]
    }

    /// Debounced write of the current persistable state to disk.
    /// Called after any mutation that changes a persisted field.
    fileprivate func scheduleSave() {
        guard persistenceEnabled else { return }
        pendingSnapshot = Snapshot(
            schemaVersion: Self.snapshotSchemaVersion,
            devices: devices,
            deviceAgents: deviceAgents,
            deviceVersions: deviceVersions,
            deviceUpdates: deviceUpdates
        )
        saveTask?.cancel()
        let task = DispatchWorkItem { [weak self] in self?.flushCache() }
        saveTask = task
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.saveDebounce, execute: task)
    }

    /// Force-flush the pending snapshot to disk immediately.
    func flushCache() {
        guard persistenceEnabled else { return }
        saveTask?.cancel()
        saveTask = nil
        guard let snapshot = pendingSnapshot else { return }
        pendingSnapshot = nil
        guard let data = try? JSONEncoder().encode(snapshot) else { return }
        try? data.write(to: Self.snapshotURL, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }

    /// Wipe the on-disk file. Logout / reset.
    func clearPersistentSnapshot() {
        // Pinned computer keys are persisted device state too.
        keyPins.reset()
        keyMismatchDeviceIds.removeAll()
        guard persistenceEnabled else { return }
        saveTask?.cancel()
        saveTask = nil
        pendingSnapshot = nil
        try? FileManager.default.removeItem(at: Self.snapshotURL)
    }

    // MARK: - Computed

    /// Devices with role == .tentacle (the ones that run agents).
    var tentacleDevices: [DeviceSummary] {
        devices.values.filter { $0.role == .tentacle }
    }

    /// Union of all model IDs across all devices and agents.
    var allModels: [String] {
        var seen = Set<String>()
        for agents in deviceAgents.values {
            for agent in agents {
                for m in agent.models ?? [] { seen.insert(m) }
            }
        }
        return seen.sorted()
    }

    /// Agents advertised by the given device, in the order the
    /// tentacle reported them. Empty if the greeting hasn't landed
    /// yet (or the device went offline and we cleared its slice).
    func agents(for deviceId: String) -> [AgentCapabilities] {
        deviceAgents[deviceId] ?? []
    }

    /// Look up an agent slice by id within a device. Returns nil if
    /// the device doesn't currently advertise that agent — callers
    /// should fall back to the first slice or handle the empty case.
    /// Why a device does or doesn't offer agents right now. Lets the UI tell
    /// "still connecting" apart from "connected, but no coding agent is
    /// installed" instead of spinning on an empty picker forever.
    enum AgentAvailability: Equatable {
        case ready
        case connecting
        case offline
        case noAgents
    }

    func agentAvailability(for deviceId: String) -> AgentAvailability {
        if !agents(for: deviceId).isEmpty { return .ready }
        guard let device = devices[deviceId], device.online else { return .offline }
        return pendingGreetingIds.contains(deviceId) ? .connecting : .noAgents
    }

    /// Online and greeted, with or without a coding agent: the device list and
    /// page show it as Online. A computer without an agent never sends models,
    /// so waiting for them showed "Connecting…" forever.
    func isOnlineAndGreeted(_ deviceId: String) -> Bool {
        guard devices[deviceId]?.online == true else { return false }
        let availability = agentAvailability(for: deviceId)
        return availability == .ready || availability == .noAgents
    }

    func agent(_ agentId: AgentId, on deviceId: String) -> AgentCapabilities? {
        agents(for: deviceId).first { $0.id == agentId }
    }

    /// Models for the given device + agent. When `agentId` is nil
    /// (callsite hasn't been multi-agent-ified yet) returns the union
    /// across all agents on that device — a permissive default.
    func models(for deviceId: String, agentId: AgentId? = nil) -> [String] {
        let agents = agents(for: deviceId)
        if let agentId, let match = agents.first(where: { $0.id == agentId }) {
            return match.models ?? []
        }
        var seen = Set<String>(); var ordered: [String] = []
        for a in agents { for m in a.models ?? [] where !seen.contains(m) {
            seen.insert(m); ordered.append(m)
        } }
        return ordered
    }

    /// Model details for the given device + agent. Same fallback rule
    /// as `models(for:agentId:)`.
    func modelDetails(for deviceId: String, agentId: AgentId? = nil) -> [ModelDetail] {
        let agents = agents(for: deviceId)
        if let agentId, let match = agents.first(where: { $0.id == agentId }) {
            return match.modelDetails ?? []
        }
        var seen = Set<String>(); var ordered: [ModelDetail] = []
        for a in agents { for d in a.modelDetails ?? [] where !seen.contains(d.id) {
            seen.insert(d.id); ordered.append(d)
        } }
        return ordered
    }

    /// The model's name as its agent reports it (the same as the model
    /// pickers show), else its id. One name for a model everywhere.
    func modelDisplayName(_ model: String?, deviceId: String, agent: String?) -> String? {
        guard let model, !model.isEmpty else { return model }
        return modelDetails(for: deviceId, agentId: agent).first { $0.id == model }?.name ?? model
    }

    /// Encryption key for a device (falls back to publicKey if encryptionKey absent).
    func encryptionKeyFor(_ deviceId: String) -> String? {
        guard let device = devices[deviceId] else { return nil }
        return device.encryptionKey ?? device.publicKey
    }

    /// Find the device that hosts a given session.
    func deviceForSession(_ sessionId: String, sessions: [String: SessionInfo]) -> DeviceSummary? {
        guard let session = sessions[sessionId] else { return nil }
        return devices[session.deviceId]
    }

    // MARK: - Device CRUD

    /// `greetingStandsFor`: a computer that will not greet again for this
    /// list — this Mac's own Tentacle on a local link that stayed up while the
    /// Head connection was replaced (it greets once per link and ignores a
    /// linked app's `device_joined`). If it already greeted this app in this
    /// process, it stays green instead of amber for good.
    func setDevices(_ list: [DeviceSummary], greetingStandsFor stillGreeted: String? = nil) {
        let keepGreeted = stillGreeted.flatMap { id in
            devices[id]?.online == true && !pendingGreetingIds.contains(id) && deviceFeatures[id] != nil ? id : nil
        }
        let qrVerified = keyPins.verifyPendingQR(against: list)
        // The list comes from the relay: a duplicate id must not trap.
        devices = Dictionary(list.map { ($0.id, keyPins.apply($0)) }, uniquingKeysWith: { _, latest in latest })
        keyMismatchDeviceIds = keyPins.mismatched.union(qrVerified ? [] : [Self.unmatchedQRMarker])
        // Refresh greeting freshness — every online computer in the fresh
        // list is "connecting" until its `device_greeting` lands in this
        // session. Offline devices don't need to be tracked because
        // `isDeviceOnline=false` short-circuits the connecting check.
        pendingGreetingIds = Set(list.filter(Self.awaitsGreeting).map(\.id))
        if let keepGreeted { pendingGreetingIds.remove(keepGreeted) }
        scheduleSave()
    }

    /// Only a computer (tentacle) sends a `device_greeting`: an online phone
    /// or this app never waits for one (it would stay amber for good).
    private static func awaitsGreeting(_ device: DeviceSummary) -> Bool {
        device.role == .tentacle && device.online
    }

    func addDevice(_ device: DeviceSummary) {
        devices[device.id] = keyPins.apply(device)
        keyMismatchDeviceIds = keyPins.mismatched
        if Self.awaitsGreeting(device) {
            pendingGreetingIds.insert(device.id)
        }
        scheduleSave()
    }

    func removeDevice(_ id: String) {
        keyPins.forget(id)
        keyMismatchDeviceIds.remove(id)
        devices.removeValue(forKey: id)
        deviceUsage.removeValue(forKey: id)
        usageRefreshes.removeValue(forKey: id)
        deviceFeatures.removeValue(forKey: id)
        deviceAgents.removeValue(forKey: id)
        deviceVersions.removeValue(forKey: id)
        deviceUpdates.removeValue(forKey: id)
        pendingGreetingIds.remove(id)
        scheduleSave()
    }

    /// `device_renamed`: the name to show now, plus the device's own name
    /// while a custom one is set.
    func renameDevice(_ id: String, name: String, defaultName: String?) {
        guard var device = devices[id] else { return }
        device.name = name
        device.defaultName = defaultName
        devices[id] = device
        scheduleSave()
    }

    func setOnline(_ id: String, _ online: Bool) {
        if !online, devices[id]?.online == true {
            // Going offline now: it was last seen now (`device_left` carries
            // no time), so "Last online" and a stopped tool timer show when
            // it left (web `setDeviceOnline`).
            devices[id]?.lastSeen = ISO8601.withFractional.string(from: Date())
        }
        devices[id]?.online = online
        if online {
            // A computer coming online → mark pending. The greeting we
            // expect to follow this `device_joined` will clear it.
            if devices[id]?.role != .app { pendingGreetingIds.insert(id) }
        } else {
            // Going offline → not connecting, just gray.
            pendingGreetingIds.remove(id)
            if let request = usageRefreshes[id] {
                finishUsageRefresh(id, requestId: request.requestId, error: "offline")
            }
        }
        scheduleSave()
    }

    /// Process a device_greeting: update name, agents, version.
    /// Both the new (`agents`) and legacy (`models`/`modelDetails`)
    /// shapes are accepted — see `MessageRouter.handleDeviceGreeting`
    /// for the synthesis rule when only legacy fields are present.
    /// Features a Tentacle advertised in its greeting (in memory; re-sent on
    /// every connect). `idempotent_input` allows automatic input re-sends.
    private(set) var deviceFeatures: [String: Set<String>] = [:]

    func setDeviceFeatures(_ deviceId: String, features: [String]) {
        deviceFeatures[deviceId] = Set(features)
    }

    func setGreeting(
        _ deviceId: String,
        name: String,
        agents: [AgentCapabilities]?,
        version: String?
    ) {
        devices[deviceId]?.name = name

        if let agents, !agents.isEmpty {
            deviceAgents[deviceId] = agents
        } else {
            deviceAgents.removeValue(forKey: deviceId)
        }

        if let version {
            deviceVersions[deviceId] = version
        }
        // Greeting received — device is no longer "connecting".
        pendingGreetingIds.remove(deviceId)
        scheduleSave()
    }

    // MARK: - Reset

    /// Marker in `keyMismatchDeviceIds` when the scanned QR matched no computer.
    static let unmatchedQRMarker = "__qr_unmatched__"

    func reset() {
        devices.removeAll()
        deviceAgents.removeAll()
        deviceVersions.removeAll()
        pendingGreetingIds.removeAll()
        clearPersistentSnapshot()
        deviceUsage.removeAll()
        usageRefreshes.removeAll()
        deviceFeatures.removeAll()
    }

    // MARK: - Convenience Methods (called by MessageRouter)

    /// Look up a device by ID (alias for devices[id]).
    func device(for id: String) -> DeviceSummary? {
        devices[id]
    }

    /// All devices as an array.
    func allDevices() -> [DeviceSummary] {
        Array(devices.values)
    }

    /// Set device online status (named alias for setOnline).
    func setDeviceOnline(_ id: String, online: Bool) {
        setOnline(id, online)
    }

    /// Mark a device as having delivered its greeting in the current
    /// connection session — clears the amber "connecting" dot.
    /// Called by `MessageRouter.handleDeviceGreeting` after the
    /// individual setters land the new models/version/etc., so the
    /// `setDeviceOnline(true)` inside the same handler (which would
    /// otherwise re-insert the id) is correctly cancelled out.
    func markGreeted(_ id: String) {
        pendingGreetingIds.remove(id)
    }

    /// Replace the agent slice list for a device (called from
    /// `MessageRouter.handleDeviceGreeting`). Pass an empty array to
    /// drop the device's agents (e.g. on `device_left`).
    func setDeviceAgents(_ id: String, agents: [AgentCapabilities]) {
        if agents.isEmpty {
            deviceAgents.removeValue(forKey: id)
        } else {
            deviceAgents[id] = agents
        }
        scheduleSave()
    }

    /// Drop a device's agent slices entirely (offline / removed).
    func clearDeviceAgents(_ id: String) {
        deviceAgents.removeValue(forKey: id)
        scheduleSave()
    }

    /// Set device version string.
    func setDeviceVersion(_ id: String, version: String) {
        deviceVersions[id] = version
        scheduleSave()
    }

    func setDeviceUpdate(_ id: String, update: DeviceUpdateInfo) {
        // The new version greeting us is the update having landed, even if
        // its own "updated" announcement didn't reach this app.
        if let p = updateProgress[id], p.isActive, let to = p.to, update.current == to {
            setUpdateProgress(id, DeviceUpdateProgress(phase: .updated, requestId: p.requestId, from: p.from, to: to))
        }
        guard deviceUpdates[id] != update else { return }
        deviceUpdates[id] = update
        scheduleSave()
    }

    /// How long a finished update's outcome stays on screen. Success is
    /// brief; problems stay until dismissed or for ten minutes.
    @ObservationIgnored var updatedOutcomeLifetime: Duration = .seconds(60)
    @ObservationIgnored var problemOutcomeLifetime: Duration = .seconds(600)
    /// The scheduled clear of each computer's finished outcome.
    @ObservationIgnored private(set) var outcomeExpiry: [String: Task<Void, Never>] = [:]

    func setUpdateProgress(_ id: String, _ progress: DeviceUpdateProgress?) {
        updateProgress[id] = progress
        guard let progress else { return }
        if progress.phase == .updated, let to = progress.to { recordInstalledVersion(id, to) }
        let lifetime: Duration? = switch progress.phase {
        case .updated: updatedOutcomeLifetime
        case .failed, .rolled_back: problemOutcomeLifetime
        default: nil
        }
        guard let lifetime else { return }
        // Clear the finished outcome later, unless a newer status replaced it.
        outcomeExpiry[id] = Task { @MainActor [weak self] in
            try? await Task.sleep(for: lifetime)
            if self?.updateProgress[id] == progress { self?.updateProgress[id] = nil }
        }
    }

    /// An update that reports success is the installed version from now on:
    /// the Version row and "update available" must not wait for the next
    /// greeting (which may never come if this app reconnects first).
    private func recordInstalledVersion(_ id: String, _ version: String) {
        if var info = deviceUpdates[id], KrakiVersion.isNewer(version, than: info.current) {
            info.current = version
            if let latest = info.latest, !KrakiVersion.isNewer(latest, than: version) { info.latest = nil }
            deviceUpdates[id] = info
        }
        // Kraki for Mac and Windows report their app version; `deviceVersions` is the CLI's.
        if !["mac-app", "windows-app"].contains(deviceUpdates[id]?.installedVia),
           deviceVersions[id].map({ KrakiVersion.isNewer(version, than: $0) }) ?? true {
            deviceVersions[id] = version
        }
        scheduleSave()
    }

    /// The version a user recognises: Kraki for Mac's or Kraki for Windows'
    /// own version for its built-in tentacle, the tentacle version otherwise.
    func displayVersion(for id: String) -> String? {
        if let u = deviceUpdates[id], u.installedVia == "mac-app" { return "Kraki for Mac \(u.current)" }
        if let u = deviceUpdates[id], u.installedVia == "windows-app",
           !AvailableUpdate.reportedTentacleVersion(u, tentacleVersion: deviceVersions[id]) {
            return "\(String(localized: "Kraki for Windows")) \(u.current)"
        }
        return deviceVersions[id].map { "Kraki \($0)" }
    }

    /// Newest published tentacle any computer on the account has reported.
    var knownLatestTentacle: String? {
        deviceUpdates.values.compactMap(\.latestTentacle)
            .max { KrakiVersion.isNewer($1, than: $0) }
    }

    /// A newer Kraki for this computer, if any. Computers that predate update
    /// reporting are compared with the newest tentacle seen on the account.
    func availableUpdate(for id: String) -> AvailableUpdate? {
        if let info = deviceUpdates[id] {
            guard let latest = info.latest, KrakiVersion.isNewer(latest, than: info.current) else { return nil }
            return AvailableUpdate(latest: latest, installedVia: info.installedVia, remote: info.remote == true,
                                   reportsTentacleVersion: AvailableUpdate.reportedTentacleVersion(info, tentacleVersion: deviceVersions[id]))
        }
        guard devices[id]?.role == .tentacle,
              let version = deviceVersions[id], let newest = knownLatestTentacle,
              KrakiVersion.isNewer(newest, than: version) else { return nil }
        return AvailableUpdate(latest: newest, installedVia: "legacy", remote: false)
    }

    func setDeviceUsage(_ id: String, accounts: [AccountUsage], receivedAt: Date = Date()) {
        deviceUsage[id] = DeviceUsageSnapshot(accounts: accounts, receivedAt: receivedAt)
    }

    /// Pick a small set of online, refresh-capable devices covering the accounts.
    /// Replicated accounts do not cause a request to every machine. Devices with
    /// no snapshot are still queried so a newly signed-in account can appear.
    func usageRefreshTargets(deviceIds: Set<String>? = nil) -> [String] {
        let candidates = devices.values.filter {
            $0.role == .tentacle && $0.online && !pendingGreetingIds.contains($0.id)
                && deviceFeatures[$0.id]?.contains("account_usage_refresh") == true
                && (deviceIds == nil || deviceIds!.contains($0.id))
        }.map(\.id).sorted()
        if deviceIds != nil { return candidates }
        let healthyByDevice = Dictionary(uniqueKeysWithValues: candidates.map { id in
            let failedAt = usageRefreshes[id].flatMap { $0.error == nil ? nil : $0.startedAt } ?? .distantPast
            return (id, (deviceUsage[id]?.accounts ?? []).filter {
                $0.error == nil && ($0.fetchedDate ?? .distantPast) > failedAt
            })
        })
        let healthySomewhere = Set(healthyByDevice.values.flatMap { $0.map(\.id) })
        var remaining = Set(candidates.flatMap { deviceUsage[$0]?.accounts.map(\.id) ?? [] })
        var selected = candidates.filter { deviceUsage[$0]?.accounts.isEmpty ?? true }
        var pool = candidates.filter { !selected.contains($0) }
        while !remaining.isEmpty, !pool.isEmpty {
            func score(_ id: String) -> (Int, Int, TimeInterval) {
                let accounts = (deviceUsage[id]?.accounts ?? []).filter { remaining.contains($0.id) }
                let healthy = (healthyByDevice[id] ?? []).filter { remaining.contains($0.id) }
                return (healthy.count, accounts.count, healthy.compactMap(\.fetchedDate).max()?.timeIntervalSince1970 ?? 0)
            }
            // Prefer working replicas over an expired login (or a failed RPC).
            // Coverage then minimizes requests; freshness and ID break ties.
            let best = pool.max { a, b in
                let ac = score(a), bc = score(b)
                return ac == bc ? a > b : ac < bc
            }!
            selected.append(best)
            // An expired account on this otherwise healthy device is not
            // covered when another device can read that account successfully.
            let covered = Set(deviceUsage[best]?.accounts.map(\.id) ?? []).subtracting(healthySomewhere)
                .union(healthyByDevice[best]?.map(\.id) ?? [])
            remaining.subtract(covered)
            pool.removeAll { $0 == best }
        }
        return selected.sorted()
    }

    func canRefreshUsage(_ id: String, automatic: Bool = false, now: Date = Date()) -> Bool {
        if let state = usageRefreshes[id], !state.finished || now.timeIntervalSince(state.startedAt) < 60 { return false }
        guard automatic, let snapshot = deviceUsage[id], !snapshot.accounts.isEmpty else { return true }
        return snapshot.accounts.contains { account in
            if account.error == "rate_limited", let retry = account.retryDate, retry > now { return false }
            return account.error != nil || (account.fetchedDate.map { now.timeIntervalSince($0) >= 60 } ?? true)
        }
    }

    func beginUsageRefresh(_ id: String, requestId: String, now: Date = Date()) {
        usageRefreshes[id] = AccountUsageRefreshState(requestId: requestId, startedAt: now)
    }

    func finishUsageRefresh(_ id: String, requestId: String, error: String? = nil) {
        guard var state = usageRefreshes[id], state.requestId == requestId, !state.finished else { return }
        state.finished = true
        state.error = error
        usageRefreshes[id] = state
    }

    func interruptUsageRefreshes() {
        for (id, state) in usageRefreshes where !state.finished {
            finishUsageRefresh(id, requestId: state.requestId, error: "connection")
        }
    }

    /// Old targeted replies may not overwrite a newer request or clear its spinner.
    func receiveDeviceUsage(_ id: String, payload: DeviceUsagePayload) {
        if let requestId = payload.requestId {
            if let pending = usageRefreshes[id], pending.requestId != requestId { return }
            finishUsageRefresh(id, requestId: requestId, error: payload.refreshError)
        }
        // A transport/disabled error carries a cache, not a new successful reading.
        if payload.refreshError == nil { setDeviceUsage(id, accounts: payload.accountsOnLocalClock()) }
    }

    /// Online tentacles whose greeting says they predate account usage, so the app
    /// can name them instead of silently showing nothing for them. One that has
    /// it turned off says `account_usage_off`: updating would not help (K-084).
    func devicesNeedingUsageUpdate() -> [DeviceSummary] {
        devices.values
            .filter { $0.role == .tentacle && $0.online && !pendingGreetingIds.contains($0.id) }
            .filter { device in
                guard let features = deviceFeatures[device.id] else { return false }
                return !features.contains("account_usage") && !features.contains("account_usage_off")
                    && deviceUsage[device.id] == nil
            }
            .sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
    }

    /// Device details must show the selected device's readings and login errors,
    /// not hide them behind a healthy replica used by the global account list.
    func usageForDevice(_ id: String) -> [MergedAccountUsage] {
        guard let device = devices[id], device.role == .tentacle else { return [] }
        return (deviceUsage[id]?.accounts ?? []).map {
            MergedAccountUsage(account: $0, devices: [device])
        }
    }

    /// Every reported account merged across devices (quota is per account, not
    /// per device). Readings from devices that went offline stay listed and
    /// age into "stale" on their own.
    func mergedUsage() -> [MergedAccountUsage] {
        var byKey: [String: MergedAccountUsage] = [:]
        for (deviceId, snapshot) in deviceUsage {
            guard let device = devices[deviceId], device.role == .tentacle else { continue }
            for account in snapshot.accounts {
                if var merged = byKey[account.accountKey] {
                    merged.devices.append(device)
                    let newer = (account.fetchedDate ?? .distantPast) > (merged.account.fetchedDate ?? .distantPast)
                    // A fresh successful reading beats a newer failed one.
                    if (newer && (account.error == nil || merged.account.error != nil))
                        || (merged.account.error != nil && account.error == nil) {
                        merged.account = account
                    }
                    byKey[account.accountKey] = merged
                } else {
                    byKey[account.accountKey] = MergedAccountUsage(account: account, devices: [device])
                }
            }
        }
        return byKey.values.map { m in
            var m = m
            m.devices.sort { ($0.online ? 0 : 1, $0.name) < ($1.online ? 0 : 1, $1.name) }
            return m
        }
        .filter { !$0.allOffline || !$0.account.windows.isEmpty }
        .sorted { a, b in
            (a.allOffline ? 1 : 0, a.account.provider, a.account.label ?? "") < (b.allOffline ? 1 : 0, b.account.provider, b.account.label ?? "")
        }
    }

    /// The account a Session is spending: the one on its device signed in by its
    /// agent (and, for Pi, matching its model's provider). Nil when ambiguous.
    func accountKey(forSessionOn deviceId: String, agent: String, model: String?) -> String? {
        guard let accounts = deviceUsage[deviceId]?.accounts else { return nil }
        var candidates = accounts.filter { $0.agents?.contains(agent) ?? false }
        if let provider = AccountUsage.provider(forModel: model) {
            candidates = candidates.filter { $0.provider == provider }
        }
        return candidates.count == 1 ? candidates[0].accountKey : nil
    }
}
