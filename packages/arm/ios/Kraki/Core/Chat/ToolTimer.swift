import Foundation

/// How long a tool has been running, as the chat shows it (same on iPhone,
/// Mac and Windows/Web: web `lib/chat/tool-timer.ts`).
///
/// `startedAt` is stamped by Tentacle (the computer's clock), so a device that
/// joins late or reconnects still sees the tool's real age; older Tentacles
/// send none and then there is no timer.
///
/// - Live card: a timer pill replaces the spinner once a tool has run for
///   `threshold`; quick tools never show one.
/// - Steps: every tool shows its duration (running: a live clock).
/// - Computer offline: the clock stops at when it was last seen; when that is
///   unknown (or before the tool started) there is no timer. The chat stamps
///   this on its copy of the live card (`frozenAtKey`).
enum ToolTimer {
    static let threshold: TimeInterval = 10 * 60

    /// Client-side payload key of a live card's running action: when the
    /// session's computer was last seen (epoch ms), or `-1` when it is
    /// offline since an unknown time. Never sent; never stored.
    static let frozenAtKey = "_timerFrozenAt"

    /// Client-side payload key: the mark's current shape (`shape(_:now:)`),
    /// stamped on the chat's copy of the live card so the list re-measures
    /// the bubble when the pill appears or its clock gains a digit.
    static let shapeKey = "_timerShape"

    /// What decides the mark's width: "spinner", or the clock's length and
    /// whether it is stopped ("5", "7", "8", "7-offline").
    static func shape(_ payload: [String: AnyCodable], now: Date = Date()) -> String {
        guard case .timer(let clock, let offline, _) = mark(payload, now: now) else { return "spinner" }
        return offline ? "\(clock.count)-offline" : "\(clock.count)"
    }

    /// The next time a ticking mark changes shape (crosses the threshold, or
    /// its clock gains a digit at 1h / 10h), or nil.
    static func nextShapeChange(_ payload: [String: AnyCodable], now: Date = Date()) -> Date? {
        guard ticks(payload), let start = startedAt(payload) else { return nil }
        return [threshold, 3600, 36_000].map { start.addingTimeInterval($0) }.first { $0 > now }
    }

    /// `startedAt` (ISO 8601) of a tool / batch payload.
    static func startedAt(_ payload: [String: AnyCodable]) -> Date? {
        payload["startedAt"]?.stringValue.flatMap(ISO8601.parse)
    }

    /// The finished tool's duration.
    static func duration(_ payload: [String: AnyCodable]) -> TimeInterval? {
        guard let ms = payload["durationMs"]?.doubleValue ?? payload["durationMs"]?.intValue.map(Double.init) else { return nil }
        return max(0, ms / 1000)
    }

    enum Freeze: Equatable {
        /// Online or presence unknown: keep counting.
        case live
        /// Offline since this time.
        case at(Date)
        /// Offline since an unknown time: show no timer.
        case unknown
    }

    static func freeze(_ payload: [String: AnyCodable]) -> Freeze {
        guard let ms = payload[frozenAtKey]?.doubleValue ?? payload[frozenAtKey]?.intValue.map(Double.init) else { return .live }
        return ms < 0 ? .unknown : .at(Date(timeIntervalSince1970: ms / 1000))
    }

    /// Elapsed time of a tool started at `start`, stopped at `freeze`. Never
    /// negative: the computer's and this device's clocks may differ.
    static func elapsed(start: Date?, now: Date, freeze: Freeze) -> TimeInterval? {
        guard let start else { return nil }
        switch freeze {
        case .live: return max(0, now.timeIntervalSince(start))
        case .unknown: return nil
        case .at(let end):
            // Last seen before this tool started: we cannot say how long it ran.
            guard end >= start else { return nil }
            return max(0, min(end, now).timeIntervalSince(start))
        }
    }

    /// What the live card's leading mark shows for a running action.
    enum Mark: Equatable {
        case spinner
        case timer(clock: String, offline: Bool, label: String)
    }

    static func mark(_ payload: [String: AnyCodable], now: Date = Date()) -> Mark {
        let freeze = freeze(payload)
        guard let elapsed = elapsed(start: startedAt(payload), now: now, freeze: freeze), elapsed >= threshold else {
            return .spinner
        }
        let offline = freeze != .live
        let spoken = spokenDuration(elapsed)
        return .timer(clock: clock(elapsed), offline: offline,
                      label: offline ? String(localized: "Computer offline · ran for \(spoken)")
                                     : String(localized: "Running for \(spoken)"))
    }

    /// Whether the mark can still change by itself (a live clock, or the
    /// spinner of a tool that will cross the threshold).
    static func ticks(_ payload: [String: AnyCodable]) -> Bool {
        startedAt(payload) != nil && freeze(payload) == .live
    }

    /// A step's right-hand clock and detail line ("Running for 6h 20m ·
    /// Started 4:15 PM"), or nil without timing.
    static func step(_ payload: [String: AnyCodable], running: Bool, freeze: Freeze = .live,
                     now: Date = Date()) -> (clock: String, detail: String)? {
        let start = startedAt(payload)
        let freeze = running ? freeze : .live
        guard let elapsed = running ? elapsed(start: start, now: now, freeze: freeze) : duration(payload) else { return nil }
        let spoken = spokenDuration(elapsed)
        let head = running
            ? (freeze == .live ? String(localized: "Running for \(spoken)") : String(localized: "Computer offline · ran for \(spoken)"))
            : String(localized: "Took \(spoken)")
        guard let start else { return (clock(elapsed), head) }
        return (clock(elapsed), head + " · " + String(localized: "Started \(startText(start, now: now))"))
    }

    /// "0:45" · "3:12" · "6:20:13" — digits only, the same in every language.
    static func clock(_ seconds: TimeInterval) -> String {
        let total = Int(max(0, seconds))
        let h = total / 3600, m = (total % 3600) / 60, s = total % 60
        return h > 0 ? String(format: "%d:%02d:%02d", h, m, s) : String(format: "%d:%02d", m, s)
    }

    /// "45s" · "2m 14s" · "6h 20m" (zh: "45 秒" · "2 分 14 秒" · "6 小时 20 分钟").
    static func spokenDuration(_ seconds: TimeInterval) -> String {
        let total = Int(max(0, seconds).rounded())
        if total < 60 { return String(localized: "\(total)s") }
        if total < 3600 { return String(localized: "\(total / 60)m \(total % 60)s") }
        let minutes = total / 60
        return String(localized: "\(minutes / 60)h \(minutes % 60)m")
    }

    /// When a tool started: a time today, with the date on other days.
    static func startText(_ start: Date, now: Date) -> String {
        let sameDay = Calendar.current.isDate(start, inSameDayAs: now)
        return sameDay
            ? start.formatted(date: .omitted, time: .shortened)
            : start.formatted(.dateTime.month(.abbreviated).day().hour().minute())
    }
}

extension MessageStore.SessionCard {
    /// This card with its running action's mark shape stamped (`shapeKey`).
    func withTimerShape(now: Date = Date()) -> Self {
        guard var action, action.type == "tool_start" || action.type == "tool_batch",
              action.payload["startedAt"] != nil else { return self }
        action.payload[ToolTimer.shapeKey] = AnyCodable(ToolTimer.shape(action.payload, now: now))
        var card = self
        card.action = action
        return card
    }

    /// This card with its running action's timer stopped (the computer is
    /// offline). Only a running tool / batch carries a timer; anything else,
    /// or `.live`, is returned unchanged.
    func withTimer(_ freeze: ToolTimer.Freeze) -> Self {
        guard freeze != .live, var action, action.type == "tool_start" || action.type == "tool_batch",
              action.payload["startedAt"] != nil else { return self }
        let ms: Double
        switch freeze {
        case .at(let date): ms = (date.timeIntervalSince1970 * 1000).rounded()
        case .unknown, .live: ms = -1
        }
        action.payload[ToolTimer.frozenAtKey] = AnyCodable(ms)
        var card = self
        card.action = action
        return card
    }
}
