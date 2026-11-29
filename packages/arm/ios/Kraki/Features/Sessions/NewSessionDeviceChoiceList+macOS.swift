#if os(macOS)
import SwiftUI

/// The new-session composer's computer list (device pill popover): Online and
/// Offline groups once presence is known, one "Computers" group before this
/// launch's first sign-in, and this Mac "Starting…" while it comes online.
struct DeviceChoiceList: View {
    let online: [DeviceSummary]
    let offline: [DeviceSummary]
    let localId: String?
    /// Before this launch's first sign-in: one "Computers" group with rings
    /// (this Mac's spinner while it starts), not everything under Offline.
    var presenceKnown = true
    var startingId: String?
    let selected: String
    /// Computers with a newer Kraki available.
    var updates: Set<String> = []
    let choose: (String) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if presenceKnown { groupedByPresence } else { unknownPresence }
        }
        .padding(8)
    }

    private var unknownPresence: some View {
        ChoiceSection(title: String(localized: "Computers")) {
            ForEach((online + offline).sorted { $0.name.localizedCompare($1.name) == .orderedAscending }, id: \.id) { d in
                ChoiceRow(title: d.id == localId ? String(localized: "This Mac") : d.name,
                          detail: updates.contains(d.id) ? String(localized: "Update available") : (d.id == localId ? d.name : nil),
                          selected: d.id == selected,
                          mark: { DevicePresenceDot(presence: d.id == startingId ? .starting : .unknown, size: 7) },
                          action: { choose(d.id) })
            }
        }
    }

    /// This Mac's own computer while its service comes online: listed with
    /// the computers you can use (spinner, "Starting…"), never under Offline
    /// with "Open Kraki on it", as its rows say "starting".
    private static func groups(online: [DeviceSummary], offline: [DeviceSummary],
                               startingId: String?) -> (starting: DeviceSummary?, offline: [DeviceSummary]) {
        guard let startingId, let starting = offline.first(where: { $0.id == startingId }) else { return (nil, offline) }
        return (starting, offline.filter { $0.id != startingId })
    }

    /// The status under the box says "This Mac is starting…" (not "No
    /// computer is online" / "… is offline") while this Mac's own computer
    /// comes online and is either chosen or the only hope.
    static func showsStarting(startingId: String?, selectedId: String, tentacles: [DeviceSummary]) -> Bool {
        guard let startingId, tentacles.contains(where: { $0.id == startingId && !$0.online }) else { return false }
        return selectedId == startingId || !tentacles.contains(where: \.online)
    }

    @ViewBuilder
    private var groupedByPresence: some View {
        let groups = Self.groups(online: online, offline: offline, startingId: startingId)
        ChoiceSection(title: String(localized: "Online")) {
            ForEach(online, id: \.id) { d in
                ChoiceRow(title: d.id == localId ? String(localized: "This Mac") : d.name,
                          detail: updates.contains(d.id) ? String(localized: "Update available") : (d.id == localId ? d.name : nil),
                          selected: d.id == selected,
                          mark: { Image(systemName: d.id == localId ? "laptopcomputer" : "desktopcomputer")
                                    .foregroundStyle(Color(hex: 0x34D399)) },
                          action: { choose(d.id) })
            }
            if let d = groups.starting {
                ChoiceRow(title: d.id == localId ? String(localized: "This Mac") : d.name,
                          detail: String(localized: "Starting…"),
                          selected: d.id == selected,
                          mark: { DevicePresenceDot(presence: .starting, size: 7) },
                          action: { choose(d.id) })
            }
        }
        let offline = groups.offline
        if !offline.isEmpty {
            ChoiceSection(title: String(localized: "Offline")) {
                ForEach(offline.prefix(6), id: \.id) { d in
                    ChoiceRow(title: d.name, detail: String(localized: "Open Kraki on it to use it"), enabled: false,
                              mark: { Image(systemName: "desktopcomputer").foregroundStyle(Color.textMuted) })
                }
                if offline.count > 6 {
                    Text("and \(offline.count - 6) more offline").font(.system(size: 10.5))
                        .foregroundStyle(Color.textMuted).padding(.horizontal, 10).padding(.top, 2)
                }
            }
        }
    }
}
#endif
