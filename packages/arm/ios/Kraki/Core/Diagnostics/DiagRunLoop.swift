#if KRAKI_DIAG
import Foundation
import CoreFoundation
#if os(macOS)
import AppKit
#endif

/// Records completed busy intervals, not sleeping time or a sampled stack.
/// No timer, injected gestures, display-refresh wakeups, or thread suspension.
@MainActor
final class DiagRunLoop {
    /// `inactive`: on screen but not frontmost (Mac) — hangs there are real
    /// and recorded, tagged. `off`: background / asleep.
    enum Phase { case active, inactive, off }
    static let shared = DiagRunLoop()
    private var observer: CFRunLoopObserver?
    private var started: TimeInterval?
    private var phase = Phase.active
    /// Mac: false while no Kraki window can be seen (`DiagWindowVisibility`).
    /// App Nap and timer throttling stretch the measured intervals there, so
    /// they are not hangs (2026-11: thousands of `ui.busy phase=inactive` a
    /// night with the main thread busy 25 ms in 4 s). iOS: always true.
    private var visible = true
    private let recordBusy: (_ durationMs: Double, _ phase: Phase) -> Void
    #if os(macOS)
    private var windowVisibility: DiagWindowVisibility?
    #endif

    init(recordBusy: @escaping (_ durationMs: Double, _ phase: Phase) -> Void = { duration, phase in
        KrakiDiag.record(.busy, DiagRunLoop.busyFields(duration, phase: phase))
    }) {
        self.recordBusy = recordBusy
    }
    func start() {
        guard observer == nil else { return }
        #if os(macOS)
        let windowVisibility = DiagWindowVisibility { [weak self] visible in self?.setVisible(visible) }
        windowVisibility.start()
        self.windowVisibility = windowVisibility
        #endif
        let activities: CFRunLoopActivity = [.afterWaiting, .beforeWaiting, .exit]
        observer = CFRunLoopObserverCreateWithHandler(nil, activities.rawValue, true, 0) { [weak self] _, activity in
            guard let self else { return }
            MainActor.assumeIsolated {
                guard KrakiDiag.recorder.isEnabled else { self.started = nil; return }
                self.runLoop(activity, at: ProcessInfo.processInfo.systemUptime)
            }
        }
        if let observer { CFRunLoopAddObserver(CFRunLoopGetMain(), observer, .commonModes) }
    }
    /// One main run loop activity at `now` (seconds of uptime).
    func runLoop(_ activity: CFRunLoopActivity, at now: TimeInterval) {
        guard phase != .off, visible else { started = nil; return }
        if activity == .afterWaiting { started = now }
        else if let start = started {
            started = nil
            let duration = (now - start) * 1000
            if duration >= 50 { recordBusy(duration, phase) }
        }
    }
    func setPhase(_ value: Phase) { phase = value; started = nil }
    /// Hiding drops the interval in progress: a busy interval that began
    /// while visible and ends after the window was hidden is not recorded.
    func setVisible(_ value: Bool) { visible = value; started = nil }
    nonisolated static func busyFields(_ duration: Double, phase: Phase) -> [DiagField: DiagValue] {
        var fields: [DiagField: DiagValue] = [.durationMs: .number(duration)]
        if phase == .inactive { fields[.phase] = .tag("inactive") }
        return fields
    }
}

#if os(macOS)
/// Whether any Kraki window can be seen at all. Not frontmost but partly
/// visible behind another app still counts as visible (recorded `inactive`).
/// Not visible: every window minimized, hidden or fully covered (app
/// occlusion), the screen locked, the screen saver running, the display or
/// the system asleep, or this user's session switched away.
@MainActor
final class DiagWindowVisibility {
    enum Hidden: Hashable { case occluded, screenLocked, screenSaver, displayAsleep, systemAsleep, sessionInactive }
    /// Subscribes `handler` to a notification; the handler runs on the main thread.
    typealias Subscribe = (_ name: Notification.Name, _ handler: @escaping @MainActor () -> Void) -> Void

    nonisolated static let screenLocked = Notification.Name("com.apple.screenIsLocked")
    nonisolated static let screenUnlocked = Notification.Name("com.apple.screenIsUnlocked")
    nonisolated static let screenSaverStarted = Notification.Name("com.apple.screensaver.didstart")
    nonisolated static let screenSaverStopped = Notification.Name("com.apple.screensaver.didstop")

    private var hidden: Set<Hidden> = []
    private let subscribe: Subscribe
    private let occlusionVisible: @MainActor () -> Bool
    private let onChange: (Bool) -> Void
    var isVisible: Bool { hidden.isEmpty }

    init(subscribe: @escaping Subscribe = DiagWindowVisibility.systemSubscribe,
         occlusionVisible: @escaping @MainActor () -> Bool = DiagWindowVisibility.anyKrakiWindowVisible,
         onChange: @escaping (Bool) -> Void) {
        self.subscribe = subscribe
        self.occlusionVisible = occlusionVisible
        self.onChange = onChange
    }

    func start() {
        let signals: [(Notification.Name, Hidden, Bool)] = [
            (NSWorkspace.sessionDidResignActiveNotification, .sessionInactive, true),
            (NSWorkspace.sessionDidBecomeActiveNotification, .sessionInactive, false),
            (NSWorkspace.screensDidSleepNotification, .displayAsleep, true),
            (NSWorkspace.screensDidWakeNotification, .displayAsleep, false),
            (NSWorkspace.willSleepNotification, .systemAsleep, true),
            (NSWorkspace.didWakeNotification, .systemAsleep, false),
            (Self.screenLocked, .screenLocked, true),
            (Self.screenUnlocked, .screenLocked, false),
            (Self.screenSaverStarted, .screenSaver, true),
            (Self.screenSaverStopped, .screenSaver, false),
        ]
        for (name, reason, isHidden) in signals {
            subscribe(name) { [weak self] in self?.set(reason, hidden: isHidden) }
        }
        // The app's occlusion can stay visible through its menu bar icon, so
        // each window's own occlusion counts too (minimized, closed, covered).
        for name in [NSApplication.didChangeOcclusionStateNotification, NSWindow.didChangeOcclusionStateNotification] {
            subscribe(name) { [weak self] in self?.refreshOcclusion() }
        }
        // The user brought Kraki to the front: the screen is on and unlocked,
        // whatever notification was missed (a lost unlock / screen saver stop
        // must not switch recording off until the next matching pair).
        subscribe(NSApplication.didBecomeActiveNotification) { [weak self] in
            guard let self else { return }
            let was = self.isVisible
            self.hidden.subtract([.screenLocked, .screenSaver, .displayAsleep, .systemAsleep, .sessionInactive])
            if self.occlusionVisible() { self.hidden.remove(.occluded) } else { self.hidden.insert(.occluded) }
            if self.isVisible != was { self.onChange(self.isVisible) }
        }
        if !occlusionVisible() { hidden.insert(.occluded) }
        onChange(isVisible)
    }

    private func refreshOcclusion() { set(.occluded, hidden: !occlusionVisible()) }

    /// A window someone can see: on screen, not minimized, not fully covered,
    /// and not the menu bar icon's own window (`NSStatusBarWindow`), which
    /// stays visible while every Kraki window is hidden.
    struct WindowState { var className: String; var isVisible: Bool; var isMiniaturized: Bool; var occlusionVisible: Bool }
    nonisolated static func anyVisible(_ windows: [WindowState]) -> Bool {
        windows.contains { $0.isVisible && !$0.isMiniaturized && $0.occlusionVisible && !$0.className.contains("StatusBarWindow") }
    }
    static func anyKrakiWindowVisible() -> Bool {
        anyVisible(NSApplication.shared.windows.map {
            WindowState(className: String(describing: type(of: $0)), isVisible: $0.isVisible,
                        isMiniaturized: $0.isMiniaturized, occlusionVisible: $0.occlusionState.contains(.visible))
        })
    }

    private func set(_ reason: Hidden, hidden isHidden: Bool) {
        let was = isVisible
        if isHidden { hidden.insert(reason) } else { hidden.remove(reason) }
        if isVisible != was { onChange(isVisible) }
    }

    /// App, workspace and distributed (lock / screen saver) notifications.
    /// Distributed ones are delivered immediately: AppKit otherwise holds them
    /// while the app is not frontmost, which is exactly when they matter.
    nonisolated static func systemSubscribe(_ name: Notification.Name, _ handler: @escaping @MainActor () -> Void) {
        let run: @Sendable (Notification) -> Void = { _ in MainActor.assumeIsolated { handler() } }
        if [NSApplication.didChangeOcclusionStateNotification, NSWindow.didChangeOcclusionStateNotification,
            NSApplication.didBecomeActiveNotification].contains(name) {
            NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main, using: run)
        } else if [screenLocked, screenUnlocked, screenSaverStarted, screenSaverStopped].contains(name) {
            DistributedNotificationCenter.default().addObserver(
                DistributedObserver(run), selector: #selector(DistributedObserver.fire(_:)),
                name: name, object: nil, suspensionBehavior: .deliverImmediately)
        } else {
            NSWorkspace.shared.notificationCenter.addObserver(forName: name, object: nil, queue: .main, using: run)
        }
    }

    /// Selector target for `deliverImmediately` (no block API for it). Lives
    /// as long as the process: the center does not retain its observers.
    private final class DistributedObserver: NSObject {
        private static var all: [DistributedObserver] = []
        private let run: (Notification) -> Void
        init(_ run: @escaping (Notification) -> Void) {
            self.run = run
            super.init()
            Self.all.append(self)
        }
        @objc func fire(_ note: Notification) { run(note) }
    }
}
#endif
#endif
