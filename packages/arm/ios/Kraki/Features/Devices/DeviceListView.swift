#if os(iOS)
/// DeviceListView — Native iOS device list with small inline title.

import SwiftUI

struct DeviceListView: View {
    @Environment(AppState.self) private var appState

    private var tentacles: [DeviceSummary] {
        appState.deviceStore.devices.values
            .filter { $0.role == .tentacle }
            .sorted { $0.name.localizedCompare($1.name) == .orderedAscending }
    }

    private var onlineDevices: [DeviceSummary] {
        tentacles.filter(\.online)
    }

    private var offlineDevices: [DeviceSummary] {
        tentacles.filter { !$0.online }
    }

    /// Computers that share their name with another one (K-191): their rows
    /// show a short id, and the list suggests renaming one.
    static func sameNameDeviceIds(_ devices: [DeviceSummary]) -> Set<String> {
        Set(Dictionary(grouping: devices, by: \.name).values.filter { $0.count > 1 }.flatMap { $0.map(\.id) })
    }

    @ViewBuilder
    private func sameNameHint(_ sameName: Set<String>) -> some View {
        if !sameName.isEmpty {
            Text("Some computers have the same name. Open one and tap its name to rename it.")
        }
    }

    var body: some View {
        Group {
            if tentacles.isEmpty {
                emptyState
            } else {
                deviceList
            }
        }
        .navigationTitle("Devices")
        .navigationBarTitleDisplayMode(.inline)
        .background(Color.surfacePrimary)
        .navigationDestination(for: DeviceNavID.self) { nav in
            // Always the page, also once the device is removed: it closes
            // itself then. A blank destination stranded the user with only
            // Back and no tab bar (K-193).
            DeviceDetailView(device: appState.deviceStore.devices[nav.id]
                ?? DeviceSummary(id: nav.id, name: "", role: .tentacle, online: false))
        }
    }

    // MARK: - Device List

    private var deviceList: some View {
        let sameName = Self.sameNameDeviceIds(tentacles)
        // Before this launch's first sign-in nobody is known to be online or
        // offline: one "Computers" group instead of Online/Offline.
        let presenceKnown = appState.hasCompletedInitialConnect
        return List {
            if !presenceKnown {
                Section {
                    ForEach(tentacles) { device in
                        NavigationLink(value: DeviceNavID(id: device.id)) {
                            DeviceRow(
                                device: device,
                                isSelf: device.id == appState.deviceId,
                                hasGreeting: false,
                                sharesName: sameName.contains(device.id)
                            )
                        }
                    }
                } header: {
                    Text("Computers")
                } footer: {
                    sameNameHint(sameName)
                }
            }

            if presenceKnown, !onlineDevices.isEmpty {
                Section {
                    ForEach(onlineDevices) { device in
                        NavigationLink(value: DeviceNavID(id: device.id)) {
                            DeviceRow(
                                device: device,
                                isSelf: device.id == appState.deviceId,
                                hasGreeting: appState.deviceStore.isOnlineAndGreeted(device.id),
                                sharesName: sameName.contains(device.id)
                            )
                        }
                    }
                } header: {
                    Text("Online")
                } footer: {
                    if offlineDevices.isEmpty { sameNameHint(sameName) }
                }
            }

            if presenceKnown, !offlineDevices.isEmpty {
                Section {
                    ForEach(offlineDevices) { device in
                        NavigationLink(value: DeviceNavID(id: device.id)) {
                            DeviceRow(
                                device: device,
                                isSelf: device.id == appState.deviceId,
                                hasGreeting: false,
                                sharesName: sameName.contains(device.id)
                            )
                        }
                    }
                } header: {
                    Text("Offline")
                } footer: {
                    sameNameHint(sameName)
                }
            }

            // Subscription usage is secondary to the computers themselves, and
            // per account (merged across devices): it follows the device list.
            // Usage is optional: most people never sign a Claude or Codex
            // subscription in on their computers. Show the section only when at
            // least one account has reported, never as an empty card with a
            // Refresh button.
            let accounts = appState.deviceStore.mergedUsage()
            if !accounts.isEmpty {
                let outdated = appState.deviceStore.devicesNeedingUsageUpdate()
                Section {
                    ForEach(Array(accounts.enumerated()), id: \.element.id) { index, merged in
                        AccountUsageRow(merged: merged, delay: 0.05 + Double(index) * 0.04)
                    }
                } header: {
                    AccountUsageSectionHeader()
                } footer: {
                    VStack(alignment: .leading, spacing: 6) {
                        AccountUsageRefreshNotice()
                        if outdated.isEmpty {
                            Text("Claude and Codex subscriptions signed in on your devices. An account shared by several devices is shown once.")
                        } else {
                            Label(UsageUpdateHint.text(outdated), systemImage: "arrow.down.circle")
                        }
                    }
                }
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .contentMargins(.top, 0)
        .task(id: appState.connectionStatus == .connected ? appState.deviceStore.usageRefreshTargets() : []) {
            // Retry when a greeting/connection arrives after appearance. SwiftUI
            // cancels this task when the page leaves the screen.
            guard !Task.isCancelled else { return }
            appState.commandSender?.refreshAccountUsage(automatic: true)
        }
    }

    // MARK: - Empty State

    private var emptyState: some View {
        VStack(spacing: 16) {
            Spacer()

            Text(verbatim: "📡")
                .font(.system(size: 40))

            Text("No computers yet")
                .font(.subheadline)
                .foregroundStyle(.secondary)

            Text("Install Kraki on the computer that runs your coding agents, then run \(Text(verbatim: "kraki connect").monospaced()) there and scan the code.")
                .font(.caption)
                .foregroundStyle(.tertiary)
                .multilineTextAlignment(.center)

            Spacer()
        }
        .padding(.horizontal, 32)
    }
}

// MARK: - Device Row

private struct DeviceRow: View {
    @Environment(AppState.self) private var appState
    let device: DeviceSummary
    let isSelf: Bool
    let hasGreeting: Bool
    /// Another computer has the same name: show a short id to tell them apart.
    var sharesName = false

    private var presence: DevicePresence {
        // Not known yet (no sign-in in this launch): a hollow ring.
        if !appState.hasCompletedInitialConnect { return .unknown }
        // When the iOS client itself is not connected to the relay we
        // can't trust any device's online state — show everything in
        // warning orange to make the staleness visible.
        if !appState.isFullyOnline { return .awaitingGreeting }
        if device.online { return hasGreeting ? .online : .awaitingGreeting }
        return .offline
    }

    var body: some View {
        HStack(spacing: 10) {
            DevicePresenceDot(presence: presence, size: 8)

            Text(verbatim: device.name)
                .font(.body)

            Spacer()

            if let detail = presence.listDetail {
                Text(detail)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }

            if sharesName {
                Text(verbatim: String(device.id.suffix(6)))
                    .font(.caption.monospaced())
                    .foregroundStyle(.secondary)
            }

            if isSelf {
                Text("You")
                    .scaledFont(10, weight: .semibold)
                    .foregroundStyle(Color.krakiPrimary)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 3)
                    .background(Color.krakiPrimary.opacity(0.15), in: Capsule())
            }
        }
    }
}

#endif
