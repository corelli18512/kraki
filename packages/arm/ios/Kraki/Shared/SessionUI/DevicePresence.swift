import SwiftUI

/// A computer's presence as every screen shows it (session rows, device
/// lists, the new-session picker, session info), the same on iPhone, Mac and
/// Windows/Web:
///   online → green dot · offline → gray dot + "offline" tag ·
///   unknown → hollow ring · awaiting greeting → amber dot ·
///   starting → small spinner + "starting" tag.
enum DevicePresence: Equatable {
    /// No sign-in has completed in this launch (the cached device list carries
    /// no live presence), or the computer is missing from the device list.
    /// A hollow ring, never the solid gray of offline.
    case unknown
    case online
    /// Online, its greeting (agents and models) not received yet.
    case awaitingGreeting
    case offline
    /// This Mac's own computer while its service is going online
    /// (`TentacleCLIManager.startingComputerId`): not offline yet.
    case starting

    /// `online` is nil while presence is not known (`SessionCardProjection.deviceOnline`).
    static func resolve(online: Bool?, awaitingGreeting: Bool, starting: Bool = false) -> Self {
        if starting, online != true { return .starting }
        switch online {
        case nil: return .unknown
        case false?: return .offline
        case true?: return awaitingGreeting ? .awaitingGreeting : .online
        }
    }

    /// Whether the session's computer may be called offline (offline hints,
    /// "Offline" groups, "Last online"): only when it is known to be.
    var isKnownOffline: Bool { self == .offline }

    /// The Status value in session info and device pages.
    var statusLabel: String {
        switch self {
        case .unknown: return String(localized: "Unknown")
        case .online: return String(localized: "Online")
        case .awaitingGreeting: return String(localized: "Connecting…")
        case .offline: return String(localized: "Offline")
        case .starting: return String(localized: "Starting…")
        }
    }

    /// Trailing text in a device list before the first sign-in ("Status
    /// unknown", this Mac "Starting…"); nil once presence is known.
    var listDetail: String? {
        switch self {
        case .unknown: return String(localized: "Status unknown")
        case .starting: return String(localized: "Starting…")
        case .online, .awaitingGreeting, .offline: return nil
        }
    }
}

extension AppState {
    /// `DevicePresence` of a computer: unknown before this launch's first
    /// sign-in or when it is not in the device list; `startingComputerId` is
    /// this Mac's own computer while it comes online (nil on iPhone).
    func devicePresence(_ deviceId: String, startingComputerId: String? = nil) -> DevicePresence {
        .resolve(online: hasCompletedInitialConnect ? deviceStore.devices[deviceId]?.online : nil,
                 awaitingGreeting: deviceStore.pendingGreetingIds.contains(deviceId),
                 starting: deviceId == startingComputerId)
    }
}

/// The small "in progress" ring: a light track with a darker arc turning
/// (still under Reduce Motion). "Connecting…", "starting" and the hint while
/// this Mac comes online all use it, at different sizes.
struct PresenceSpinner: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    var size: CGFloat = 11
    var color: Color = .textSecondary

    private var lineWidth: CGFloat { max(1.2, size / 6) }

    var body: some View {
        Group {
            if reduceMotion {
                ring(angle: .zero)
            } else {
                TimelineView(.animation(minimumInterval: 1.0 / 30.0)) { timeline in
                    let turns = timeline.date.timeIntervalSinceReferenceDate / 0.8
                    ring(angle: .degrees((turns - turns.rounded(.down)) * 360))
                }
            }
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }

    private func ring(angle: Angle) -> some View {
        ZStack {
            Circle().stroke(color.opacity(0.3), lineWidth: lineWidth)
            Circle().trim(from: 0, to: 0.28)
                .stroke(color, style: StrokeStyle(lineWidth: lineWidth, lineCap: .round))
                .rotationEffect(angle - .degrees(90))
        }
        .padding(lineWidth / 2)
    }
}

/// A computer's presence before its name: solid dot, hollow ring (unknown,
/// read as "Status unknown") or a small spinner (starting). All the same size,
/// so the name never moves when the state changes.
struct DevicePresenceDot: View {
    let presence: DevicePresence
    var size: CGFloat = 6

    static func color(_ presence: DevicePresence) -> Color? {
        switch presence {
        case .online: return Color(hex: 0x34D399)
        case .awaitingGreeting: return Color(hex: 0xFBBF24)
        case .offline: return .gray
        case .unknown, .starting: return nil
        }
    }

    var body: some View {
        switch presence {
        case .unknown:
            Circle()
                .strokeBorder(Color.secondary, lineWidth: max(1, size / 6))
                .frame(width: size, height: size)
                .accessibilityElement()
                .accessibilityLabel(Text("Status unknown"))
        case .starting:
            // A spinner reads better a little larger than a dot.
            PresenceSpinner(size: size + 2, color: .secondary)
                .frame(width: size, height: size)
        default:
            Circle().fill(Self.color(presence) ?? .gray).frame(width: size, height: size)
        }
    }
}

/// The tag next to a session's title: "offline" (gray capsule) or "starting"
/// (tinted capsule with a tiny spinner); nothing otherwise. It never gives up
/// width: the title truncates first.
struct DevicePresenceTitleTag: View {
    let presence: DevicePresence
    /// Follows Dynamic Type on iPhone (`scaledFont`).
    var fontSize: CGFloat = 9

    static let startingTint = Color(light: PlatformColor(red: 0x1D / 255, green: 0x4E / 255, blue: 0xD8 / 255, alpha: 1),
                                    dark: PlatformColor(red: 0x93 / 255, green: 0xC5 / 255, blue: 0xFD / 255, alpha: 1))

    var body: some View {
        switch presence {
        case .offline:
            Text("offline")
                .scaledFont(fontSize, weight: .medium)
                .foregroundStyle(.secondary)
                .padding(.horizontal, 5)
                .padding(.vertical, 1)
                .background(.quaternary, in: Capsule())
                .fixedSize()
                .layoutPriority(1)
        case .starting:
            HStack(spacing: 3) {
                PresenceSpinner(size: 7, color: Self.startingTint)
                Text("starting")
                    .scaledFont(fontSize, weight: .medium)
                    .foregroundStyle(Self.startingTint)
            }
            .padding(.horizontal, 5)
            .padding(.vertical, 1)
            .background(Self.startingTint.opacity(0.14), in: Capsule())
            .fixedSize()
            .layoutPriority(1)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(Text("Starting"))
        default:
            EmptyView()
        }
    }
}
