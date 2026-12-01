// Standalone like NativeTests.swift: when `ui.busy` is recorded (Mac window
// visibility through an injected source, never the real screen, lock or
// session) and how often it is written to the spool. Compile with run-native-tests.sh.
import AppKit

func check(_ condition: @autoclosure () -> Bool, _ message: String) {
    if !condition() { fatalError(message) }
}

@main struct NativeBusyTests {
    @MainActor static func main() throws {
        try visibility()
        try busyFlush()
        print("PASS: ui.busy only while a Kraki window can be seen; busy events wait for the worker tick, important events flush promptly")
    }

    @MainActor static func visibility() throws {
        var recorded: [(ms: Double, phase: DiagRunLoop.Phase)] = []
        let loop = DiagRunLoop { ms, phase in recorded.append((ms, phase)) }
        var handlers: [Notification.Name: [@MainActor () -> Void]] = [:]
        var occluded = false
        let visibility = DiagWindowVisibility(subscribe: { name, handler in handlers[name, default: []].append(handler) },
                                              occlusionVisible: { !occluded }, onChange: { loop.setVisible($0) })
        func post(_ name: Notification.Name) {
            check(handlers[name] != nil, "observes \(name.rawValue)")
            handlers[name]?.forEach { $0() }
        }
        var clock: TimeInterval = 1000
        /// One completed main run loop busy interval; returns how many were recorded.
        func busy(_ ms: Double) -> Int {
            let before = recorded.count
            loop.runLoop(.afterWaiting, at: clock); clock += ms / 1000
            loop.runLoop(.beforeWaiting, at: clock); clock += 1
            return recorded.count - before
        }
        visibility.start()
        check(visibility.isVisible, "starts visible when a window is visible")
        check(busy(120) == 1 && recorded.last?.phase == .active, "frontmost: recorded")
        check(busy(30) == 0, "under 50 ms: not recorded")
        loop.setPhase(.inactive)
        check(busy(120) == 1 && recorded.last?.phase == .inactive, "visible but not frontmost: recorded")
        if case .tag("inactive")? = DiagRunLoop.busyFields(recorded.last!.ms, phase: recorded.last!.phase)[.phase] {} else {
            check(false, "visible but not frontmost: tagged phase=inactive")
        }

        let hideShow: [(String, Notification.Name, Notification.Name)] = [
            ("screen locked", DiagWindowVisibility.screenLocked, DiagWindowVisibility.screenUnlocked),
            ("session switched away", NSWorkspace.sessionDidResignActiveNotification, NSWorkspace.sessionDidBecomeActiveNotification),
            ("display asleep", NSWorkspace.screensDidSleepNotification, NSWorkspace.screensDidWakeNotification),
            ("system asleep", NSWorkspace.willSleepNotification, NSWorkspace.didWakeNotification),
            ("screen saver", DiagWindowVisibility.screenSaverStarted, DiagWindowVisibility.screenSaverStopped),
        ]
        for (what, hide, show) in hideShow {
            post(hide)
            check(!visibility.isVisible && busy(5000) == 0, "\(what): nothing recorded")
            post(show)
            check(visibility.isVisible && busy(120) == 1, "\(what) over: recorded again")
        }
        // All windows minimized, hidden or fully covered: app occlusion.
        occluded = true; post(NSApplication.didChangeOcclusionStateNotification)
        check(!visibility.isVisible && busy(5000) == 0, "no window visible (occluded): nothing recorded")
        occluded = false; post(NSApplication.didChangeOcclusionStateNotification)
        check(busy(120) == 1, "a window visible again: recorded")

        // Begun while visible, ended after the window was hidden: dropped.
        let spanning = recorded.count
        loop.runLoop(.afterWaiting, at: clock)
        post(DiagWindowVisibility.screenLocked)
        clock += 0.2
        loop.runLoop(.beforeWaiting, at: clock)
        post(DiagWindowVisibility.screenUnlocked)
        check(recorded.count == spanning, "an interval that ends after hiding is dropped")
        // Begun while hidden, ended after showing: not a whole interval either.
        post(NSWorkspace.screensDidSleepNotification)
        loop.runLoop(.afterWaiting, at: clock)
        post(NSWorkspace.screensDidWakeNotification)
        clock += 0.2
        loop.runLoop(.beforeWaiting, at: clock)
        check(recorded.count == spanning, "an interval that began hidden is dropped")
        // Overlapping reasons: visible only when every one has ended.
        post(DiagWindowVisibility.screenLocked); post(NSWorkspace.screensDidSleepNotification)
        post(DiagWindowVisibility.screenUnlocked)
        check(busy(120) == 0, "still hidden while the display sleeps")
        post(NSWorkspace.screensDidWakeNotification)
        check(busy(120) == 1, "visible once every reason ended")
        // Background / Mac sleep phase still stops recording, as before.
        loop.setPhase(.off)
        check(busy(120) == 0, "phase off: nothing recorded")

        // A missed "visible again" (unlock, screen saver stop) must not switch
        // recording off for good: Kraki becoming active means the screen is on.
        loop.setPhase(.active)
        post(DiagWindowVisibility.screenLocked)
        check(busy(120) == 0, "locked: nothing recorded")
        post(NSApplication.didBecomeActiveNotification)
        check(visibility.isVisible && busy(120) == 1, "a missed unlock: becoming active records again")
        // Each window's own occlusion is observed (the app's can stay visible
        // through the menu bar icon), and the icon's window never counts.
        occluded = true; post(NSWindow.didChangeOcclusionStateNotification)
        check(!visibility.isVisible && busy(120) == 0, "window occlusion: nothing recorded")
        occluded = false; post(NSWindow.didChangeOcclusionStateNotification)
        check(busy(120) == 1, "window visible again: recorded")
        typealias W = DiagWindowVisibility.WindowState
        let statusIcon = W(className: "NSStatusBarWindow", isVisible: true, isMiniaturized: false, occlusionVisible: true)
        let main = W(className: "NSWindow", isVisible: true, isMiniaturized: false, occlusionVisible: true)
        check(!DiagWindowVisibility.anyVisible([statusIcon]), "only the menu bar icon: not visible")
        check(DiagWindowVisibility.anyVisible([statusIcon, main]), "a Kraki window on screen: visible")
        var mini = main; mini.isMiniaturized = true
        var covered = main; covered.occlusionVisible = false
        var closed = main; closed.isVisible = false
        check(!DiagWindowVisibility.anyVisible([statusIcon, mini, covered, closed]), "minimized, covered or closed windows: not visible")

        // A window that is not visible at start (no window yet / launched hidden).
        var late: [Bool] = []
        let hidden = DiagWindowVisibility(subscribe: { _, _ in }, occlusionVisible: { false }, onChange: { late.append($0) })
        hidden.start()
        check(!hidden.isVisible && late == [false], "starts hidden when no window is visible")
    }

    /// `ui.busy` no longer forces its own spool file; important events still do.
    static func busyFlush() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("kraki-diag-busy-tests-\(UUID())")
        defer { try? FileManager.default.removeItem(at: root) }
        let suite = "kraki.diag.test.busy.\(UUID())"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let recorder = DiagRecorder()
        let client = DiagClient(recorder: recorder, root: root, defaults: defaults)
        defer { client.testStop() }
        client.configure(relay: "wss://diag.invalid", device: "busy-device") { _ in "test-only-signature" }
        // As KrakiDiag.record does.
        func record(_ name: DiagEventName, _ fields: [DiagField: DiagValue]) {
            if recorder.record(name, fields) { client.recorded(name) }
        }
        let busyEvents = 6
        for _ in 0..<busyEvents {
            record(.busy, DiagRunLoop.busyFields(80, phase: .inactive))
            Thread.sleep(forTimeInterval: 0.3) // longer than the 0.25 s flush coalescing
        }
        check(client.testSnapshot().count == 0,
              "\(busyEvents) busy events write no spool file of their own (got \(client.testSnapshot().count))")
        client.flushNow()
        check(client.testSnapshot().count == 1, "the worker tick writes them as one file")
        record(.busy, DiagRunLoop.busyFields(80, phase: .active))
        record(.input, [.clientId: .id(UUID().uuidString), .textLength: .int(3)])
        // Written ~0.25 s later; polled, so a loaded CI runner cannot flake it.
        let deadline = Date().addingTimeInterval(5)
        while client.testSnapshot().count < 2 && Date() < deadline { Thread.sleep(forTimeInterval: 0.05) }
        check(client.testSnapshot().count == 2, "an important event is still written promptly (with any busy event before it)")
        for name in [DiagEventName.answer, .input, .handoff, .outbox, .echo, .phase, .marker, .ready, .outage, .open, .send, .voiceSummary] {
            check(DiagClient.promptFlushEvents.contains(name), "\(name.rawValue) still flushes promptly")
        }
        check(!DiagClient.promptFlushEvents.contains(.busy), "ui.busy waits for the worker tick")
    }
}
