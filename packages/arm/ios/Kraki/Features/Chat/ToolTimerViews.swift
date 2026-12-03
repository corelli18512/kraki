import SwiftUI

extension AppState {
    /// Whether a session's running tool timers stop: `.live` while its
    /// computer is online or its presence is not known yet; otherwise when it
    /// was last seen (web `timerFreeze`).
    func toolTimerFreeze(sessionId: String) -> ToolTimer.Freeze {
        guard hasCompletedInitialConnect,
              let deviceId = sessionStore.sessions[sessionId]?.deviceId,
              let device = deviceStore.devices[deviceId], !device.online else { return .live }
        return device.lastSeen.flatMap(ISO8601.parse).map { .at($0) } ?? .unknown
    }
}

/// Re-renders a running tool's mark once when it reaches the timer threshold,
/// then on every second after: quick tools never re-render.
struct ToolTimerSchedule: TimelineSchedule {
    let start: Date
    var threshold: TimeInterval = ToolTimer.threshold

    func entries(from startDate: Date, mode: Mode) -> AnyIterator<Date> {
        var next: Date? = startDate
        let thresholdDate = start.addingTimeInterval(threshold)
        return AnyIterator {
            guard let current = next else { return nil }
            if current < thresholdDate {
                next = thresholdDate
            } else {
                let elapsed = current.timeIntervalSince(start)
                next = start.addingTimeInterval(elapsed.rounded(.down) + 1)
            }
            return current
        }
    }
}

/// A running tool's leading mark on the live card: the spinner, or — once it
/// has run for `ToolTimer.threshold` — a timer pill in its place (offline:
/// stopped, with the offline mark). The pill is no taller than the spinner's
/// row, so the card does not change height when it appears.
struct ToolRunningMark: View {
    let payload: [String: AnyCodable]

    var body: some View {
        if ToolTimer.ticks(payload), let start = ToolTimer.startedAt(payload) {
            TimelineView(ToolTimerSchedule(start: start)) { context in
                mark(ToolTimer.mark(payload, now: context.date))
            }
        } else {
            mark(ToolTimer.mark(payload))
        }
    }

    @ViewBuilder
    private func mark(_ mark: ToolTimer.Mark) -> some View {
        switch mark {
        case .spinner:
            ProgressView().controlSize(.mini)
        case .timer(let clock, let offline, let label):
            HStack(spacing: 4) {
                if offline {
                    Image(systemName: "wifi.slash").scaledFont(9, weight: .semibold)
                } else {
                    ProgressView().controlSize(.mini).scaleEffect(0.7).frame(width: 10, height: 10)
                }
                Text(verbatim: clock).scaledFont(11, weight: .medium).monospacedDigit()
            }
            .foregroundStyle(Color.textSecondary)
            .padding(.leading, offline ? 5 : 3)
            .padding(.trailing, 6)
            .background(Color.textMuted.opacity(0.16), in: Capsule())
            .fixedSize()
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(label)
        }
    }

    /// Extra width the pill takes beyond the spinner, for natural-width
    /// measurement (0 while the spinner shows).
    static func extraWidth(_ payload: [String: AnyCodable], textWidth: (String) -> CGFloat) -> CGFloat {
        guard case .timer(let clock, _, _) = ToolTimer.mark(payload) else { return 0 }
        return textWidth(clock) + 14
    }
}

/// A step's right-hand duration in Steps (running: a live clock).
struct ToolStepTime: View {
    let payload: [String: AnyCodable]
    let running: Bool
    let freeze: ToolTimer.Freeze

    var body: some View {
        if running, freeze == .live, ToolTimer.startedAt(payload) != nil {
            TimelineView(.periodic(from: .now, by: 1)) { context in label(now: context.date) }
        } else {
            label(now: Date())
        }
    }

    @ViewBuilder
    private func label(now: Date) -> some View {
        if let step = ToolTimer.step(payload, running: running, freeze: freeze, now: now) {
            Text(verbatim: step.clock)
                .scaledFont(12)
                .monospacedDigit()
                .foregroundStyle(running ? Color.textSecondary : Color.textMuted)
                .fixedSize()
                .accessibilityLabel(step.detail)
        }
    }
}

/// The step's detail line inside its expanded body.
struct ToolStepDetail: View {
    let payload: [String: AnyCodable]
    let running: Bool
    let freeze: ToolTimer.Freeze

    var body: some View {
        if running, freeze == .live, ToolTimer.startedAt(payload) != nil {
            TimelineView(.periodic(from: .now, by: 1)) { context in line(now: context.date) }
        } else {
            line(now: Date())
        }
    }

    @ViewBuilder
    private func line(now: Date) -> some View {
        if let step = ToolTimer.step(payload, running: running, freeze: freeze, now: now) {
            Text(verbatim: step.detail)
                .scaledFont(11)
                .monospacedDigit()
                .foregroundStyle(Color.textSecondary)
                .textSelection(.enabled)
        }
    }
}
