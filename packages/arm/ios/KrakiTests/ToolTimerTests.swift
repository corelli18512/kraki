import XCTest
import SwiftUI
#if os(macOS)
@testable import Kraki_Dev
#else
@testable import Kraki
#endif

/// The running-tool timer (shared by iOS and Mac; web `tool-timer.test.ts`):
/// formatting, the 10-minute threshold, stopping when the computer goes
/// offline, Steps durations, and that the card does not change height when the
/// timer appears.
@MainActor
final class ToolTimerTests: XCTestCase {
    private let now = Date(timeIntervalSince1970: 1_796_300_000)
    private func iso(_ date: Date) -> String { ISO8601.withFractional.string(from: date) }
    private func running(_ seconds: TimeInterval, extra: [String: AnyCodable] = [:]) -> [String: AnyCodable] {
        var p: [String: AnyCodable] = ["toolName": AnyCodable("bash"), "toolCallId": AnyCodable("t"),
                                       "headline": AnyCodable("$ xcrun simctl list"),
                                       "startedAt": AnyCodable(iso(now.addingTimeInterval(-seconds)))]
        for (k, v) in extra { p[k] = v }
        return p
    }

    // MARK: Formatting

    func testClockIsDigitsOnly() {
        XCTAssertEqual(ToolTimer.clock(0), "0:00")
        XCTAssertEqual(ToolTimer.clock(45.9), "0:45")
        XCTAssertEqual(ToolTimer.clock(192), "3:12")
        XCTAssertEqual(ToolTimer.clock(600), "10:00")
        XCTAssertEqual(ToolTimer.clock(6 * 3600 + 20 * 60 + 13), "6:20:13")
        XCTAssertEqual(ToolTimer.clock(-3), "0:00")
    }

    func testSpokenDurationUsesTheCatalog() {
        // The test hosts run in English (project.yml).
        XCTAssertEqual(ToolTimer.spokenDuration(45), "45s")
        XCTAssertEqual(ToolTimer.spokenDuration(134), "2m 14s")
        XCTAssertEqual(ToolTimer.spokenDuration(6 * 3600 + 20 * 60 + 13), "6h 20m")
    }

    // MARK: The live card's mark

    func testQuickToolKeepsTheSpinner() {
        XCTAssertEqual(ToolTimer.mark(running(9 * 60 + 59), now: now), .spinner)
    }

    func testTimerReplacesTheSpinnerAfterTenMinutes() {
        XCTAssertEqual(ToolTimer.mark(running(600), now: now),
                       .timer(clock: "10:00", offline: false, label: "Running for 10m 0s"))
        XCTAssertEqual(ToolTimer.mark(running(6 * 3600 + 20 * 60 + 13), now: now),
                       .timer(clock: "6:20:13", offline: false, label: "Running for 6h 20m"))
    }

    func testNoTimerWithoutAStartTime() {
        var p = running(3600)
        p.removeValue(forKey: "startedAt")
        XCTAssertEqual(ToolTimer.mark(p, now: now), .spinner)
        XCTAssertFalse(ToolTimer.ticks(p))
        p["startedAt"] = AnyCodable("not a date")
        XCTAssertEqual(ToolTimer.mark(p, now: now), .spinner)
    }

    func testClockSkewNeverGoesNegative() {
        XCTAssertEqual(ToolTimer.elapsed(start: now.addingTimeInterval(5), now: now, freeze: .live), 0)
    }

    func testOfflineStopsAtLastSeen() throws {
        let card = MessageStore.SessionCard(text: "", action: ChatMessage(
            type: "tool_start", seq: 0, sessionId: "s", deviceId: nil, timestamp: nil, payload: running(90 * 60)))
        let frozen = card.withTimer(.at(now.addingTimeInterval(-60 * 60)))
        let payload = try XCTUnwrap(frozen.action).payload
        XCTAssertEqual(ToolTimer.mark(payload, now: now),
                       .timer(clock: "30:00", offline: true, label: "Computer offline · ran for 30m 0s"))
        XCTAssertFalse(ToolTimer.ticks(payload))
        // Still stopped later.
        XCTAssertEqual(ToolTimer.mark(payload, now: now.addingTimeInterval(3600)),
                       .timer(clock: "30:00", offline: true, label: "Computer offline · ran for 30m 0s"))
    }

    func testOfflineSinceUnknownOrBeforeTheStartShowsNoTimer() throws {
        let action = ChatMessage(type: "tool_start", seq: 0, sessionId: "s", deviceId: nil, timestamp: nil, payload: running(90 * 60))
        let card = MessageStore.SessionCard(text: "", action: action)
        let unknown = try XCTUnwrap(card.withTimer(.unknown).action)
        XCTAssertEqual(ToolTimer.mark(unknown.payload, now: now), .spinner)
        let beforeStart = try XCTUnwrap(card.withTimer(.at(now.addingTimeInterval(-2 * 3600))).action)
        XCTAssertEqual(ToolTimer.mark(beforeStart.payload, now: now), .spinner)
        // Online: the card is passed through untouched.
        XCTAssertEqual(card.withTimer(.live), card)
    }

    func testOnlyARunningToolOrBatchIsStopped() {
        let done = ChatMessage(type: "tool_complete", seq: 0, sessionId: "s", deviceId: nil, timestamp: nil, payload: running(60))
        let card = MessageStore.SessionCard(text: "", action: done)
        XCTAssertEqual(card.withTimer(.unknown), card)
        let batch = ChatMessage(type: "tool_batch", seq: 0, sessionId: "s", deviceId: nil, timestamp: nil,
                                payload: ["running": AnyCodable(3), "startedAt": AnyCodable(iso(now.addingTimeInterval(-720)))])
        XCTAssertEqual(ToolTimer.mark(batch.payload, now: now), .timer(clock: "12:00", offline: false, label: "Running for 12m 0s"))
        XCTAssertNotNil(MessageStore.SessionCard(text: "", action: batch).withTimer(.unknown).action?.payload[ToolTimer.frozenAtKey])
    }

    // MARK: Steps

    func testStepShowsDurationAndStart() throws {
        var finished = running(300)
        finished["durationMs"] = AnyCodable(134_000)
        let done = try XCTUnwrap(ToolTimer.step(finished, running: false, now: now))
        XCTAssertEqual(done.clock, "2:14")
        XCTAssertTrue(done.detail.hasPrefix("Took 2m 14s · Started "), done.detail)
        // durationMs decoded as an integer (JSON) as well.
        finished["durationMs"] = AnyCodable(7)
        XCTAssertEqual(ToolTimer.step(finished, running: false, now: now)?.clock, "0:00")

        let live = try XCTUnwrap(ToolTimer.step(running(6 * 3600 + 20 * 60 + 13), running: true, now: now))
        XCTAssertEqual(live.clock, "6:20:13")
        XCTAssertTrue(live.detail.hasPrefix("Running for 6h 20m · Started "), live.detail)

        let offline = try XCTUnwrap(ToolTimer.step(running(3600), running: true, freeze: .at(now.addingTimeInterval(-1800)), now: now))
        XCTAssertEqual(offline.clock, "30:00")
        XCTAssertTrue(offline.detail.hasPrefix("Computer offline · ran for 30m 0s"), offline.detail)
    }

    func testStepWithoutTimingShowsNothing() {
        XCTAssertNil(ToolTimer.step(["toolName": AnyCodable("bash")], running: false, now: now))
        XCTAssertNil(ToolTimer.step(["toolName": AnyCodable("bash")], running: true, now: now))
    }

    func testStartIsATimeTodayAndADateOtherwise() {
        let today = ToolTimer.startText(now.addingTimeInterval(-60), now: now)
        let earlier = ToolTimer.startText(now.addingTimeInterval(-3 * 86_400), now: now)
        XCTAssertNotEqual(today, earlier)
        XCTAssertGreaterThan(earlier.count, today.count)
    }

    // MARK: Ticking

    func testScheduleWakesAtTheThresholdThenEverySecond() {
        let start = now.addingTimeInterval(-(ToolTimer.threshold - 90))
        let entries = Array(ToolTimerSchedule(start: start).entries(from: now, mode: .normal).prefix(4))
        XCTAssertEqual(entries[0], now)
        XCTAssertEqual(entries[1], start.addingTimeInterval(ToolTimer.threshold))
        XCTAssertEqual(entries[2], start.addingTimeInterval(ToolTimer.threshold + 1))
        XCTAssertEqual(entries[3], start.addingTimeInterval(ToolTimer.threshold + 2))
    }

    func testShapeChangesOnlyWhenTheMarkChangesWidth() {
        XCTAssertEqual(ToolTimer.shape(running(60), now: now), "spinner")
        XCTAssertEqual(ToolTimer.shape(running(600), now: now), "5")
        XCTAssertEqual(ToolTimer.shape(running(3599), now: now), "5")
        XCTAssertEqual(ToolTimer.shape(running(3600), now: now), "7")
        XCTAssertEqual(ToolTimer.shape(running(36_000), now: now), "8")
        let start = now.addingTimeInterval(-60)
        XCTAssertEqual(ToolTimer.nextShapeChange(running(60), now: now), start.addingTimeInterval(ToolTimer.threshold))
        XCTAssertEqual(ToolTimer.nextShapeChange(running(700), now: now), now.addingTimeInterval(-700 + 3600))
        var stopped = running(700)
        stopped[ToolTimer.frozenAtKey] = AnyCodable(-1.0)
        XCTAssertNil(ToolTimer.nextShapeChange(stopped, now: now))
    }

    func testChatStampsTheShapeSoTheRowIsReMeasured() throws {
        let app = try makeApp()
        let card = { (seconds: TimeInterval) in
            MessageStore.SessionCard(text: "Working", action: ChatMessage(
                type: "tool_start", seq: 0, sessionId: "s", deviceId: nil, timestamp: nil,
                payload: ["toolName": AnyCodable("bash"), "toolCallId": AnyCodable("t"), "headline": AnyCodable("$ sleep"),
                          "startedAt": AnyCodable(self.iso(Date().addingTimeInterval(-seconds)))]))
        }
        let vm = ChatViewModel(sessionId: "s", appState: app)
        app.messageStore.cards["s"] = card(60)
        XCTAssertEqual(vm.card?.action?.payload[ToolTimer.shapeKey]?.stringValue, "spinner")
        let early = ChatPerfListVCSignature.of(vm.card)
        app.messageStore.cards["s"] = card(11 * 60)
        XCTAssertEqual(vm.card?.action?.payload[ToolTimer.shapeKey]?.stringValue, "5")
        XCTAssertNotEqual(ChatPerfListVCSignature.of(vm.card), early)
    }

    func testChatWakesWhenTheTimerAppears() throws {
        let app = try makeApp()
        let vm = ChatViewModel(sessionId: "s", appState: app)
        // 0.3 s before the threshold.
        app.messageStore.cards["s"] = MessageStore.SessionCard(text: "Working", action: ChatMessage(
            type: "tool_start", seq: 0, sessionId: "s", deviceId: nil, timestamp: nil,
            payload: ["toolName": AnyCodable("bash"), "toolCallId": AnyCodable("t"), "headline": AnyCodable("$ sleep"),
                      "startedAt": AnyCodable(iso(Date().addingTimeInterval(-(ToolTimer.threshold - 0.3))))]))
        let woke = expectation(description: "card changes when the timer appears")
        withObservationTracking { _ = vm.card } onChange: { woke.fulfill() }
        XCTAssertEqual(vm.card?.action?.payload[ToolTimer.shapeKey]?.stringValue, "spinner")
        wait(for: [woke], timeout: 3)
        XCTAssertEqual(vm.card?.action?.payload[ToolTimer.shapeKey]?.stringValue, "5")
    }

    // MARK: Presence

    private func makeApp() throws -> AppState {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("tool-timer-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: root) }
        let app = AppState(testDatabase: try MessageDatabase(databaseURL: root.appendingPathComponent("m.sqlite")))
        app.deviceStore.setDevices([DeviceSummary(id: "mac", name: "Mac", role: .tentacle, kind: .desktop, publicKey: nil,
                                                  encryptionKey: nil, online: true, lastSeen: "2026-01-01T00:00:00.000Z", createdAt: nil)])
        app.sessionStore.sessions["s"] = SessionInfo(id: "s", deviceId: "mac", deviceName: "Mac", agent: "pi", model: nil,
                                                     title: "t", state: .active, mode: .auto, lastSeq: 0, readSeq: 0,
                                                     messageCount: 0, createdAt: now, pinned: false)
        app.hasCompletedInitialConnect = true
        return app
    }

    func testGoingOfflineRecordsWhenItWasLastSeen() throws {
        let app = try makeApp()
        XCTAssertEqual(app.toolTimerFreeze(sessionId: "s"), .live)
        let before = Date()
        app.deviceStore.setDeviceOnline("mac", online: false)
        let lastSeen = try XCTUnwrap(app.deviceStore.devices["mac"]?.lastSeen.flatMap(ISO8601.parse))
        XCTAssertGreaterThanOrEqual(lastSeen.timeIntervalSince1970, before.timeIntervalSince1970 - 0.01)
        XCTAssertEqual(app.toolTimerFreeze(sessionId: "s"), .at(lastSeen))
        // Already offline: unchanged.
        app.deviceStore.setDeviceOnline("mac", online: false)
        XCTAssertEqual(app.deviceStore.devices["mac"]?.lastSeen.flatMap(ISO8601.parse), lastSeen)
    }

    func testPresenceNotKnownYetKeepsCounting() throws {
        let app = try makeApp()
        app.deviceStore.setDeviceOnline("mac", online: false)
        app.hasCompletedInitialConnect = false
        XCTAssertEqual(app.toolTimerFreeze(sessionId: "s"), .live)
    }

    func testChatStopsTheLiveCardTimerWhenTheComputerIsOffline() throws {
        let app = try makeApp()
        let start = Date().addingTimeInterval(-3 * 3600)
        app.messageStore.cards["s"] = MessageStore.SessionCard(text: "Working", action: ChatMessage(
            type: "tool_start", seq: 0, sessionId: "s", deviceId: nil, timestamp: nil,
            payload: ["toolName": AnyCodable("bash"), "toolCallId": AnyCodable("t"), "headline": AnyCodable("$ sleep"),
                      "startedAt": AnyCodable(iso(start))]))
        let vm = ChatViewModel(sessionId: "s", appState: app)
        XCTAssertNil(vm.card?.action?.payload[ToolTimer.frozenAtKey])
        let online = ChatPerfListVCSignature.of(vm.card)
        app.deviceStore.setDeviceOnline("mac", online: false)
        let payload = try XCTUnwrap(vm.card?.action?.payload)
        guard case .timer(_, true, _) = ToolTimer.mark(payload) else { return XCTFail("expected a stopped timer") }
        // The list re-renders the live card when it stops.
        XCTAssertNotEqual(ChatPerfListVCSignature.of(vm.card), online)
    }

    // MARK: Card height

    /// The pill must fit the spinner's row: the card is measured before the
    /// timer appears and is not re-measured when it does.
    func testTimerDoesNotChangeTheCardHeight() throws {
        func action(_ seconds: TimeInterval) -> ChatMessage {
            ChatMessage(type: "tool_start", seq: 0, sessionId: "s", deviceId: nil, timestamp: nil,
                        payload: running(seconds).mapValues { $0 }.merging(["startedAt": AnyCodable(iso(Date().addingTimeInterval(-seconds)))]) { $1 })
        }
        let spinner = measure(action(60))
        XCTAssertGreaterThan(spinner, 0)
        XCTAssertEqual(measure(action(11 * 60)), spinner, accuracy: 0.5)
        XCTAssertEqual(measure(action(7 * 3600)), spinner, accuracy: 0.5)
        let frozen = try XCTUnwrap(MessageStore.SessionCard(text: "", action: action(7 * 3600))
            .withTimer(.at(Date().addingTimeInterval(-3600))).action)
        XCTAssertEqual(measure(frozen), spinner, accuracy: 0.5)
    }

    private func measure(_ action: ChatMessage) -> CGFloat {
        #if os(macOS)
        let host = NSHostingView(rootView: MacBubbleActionSlot(action: action, layoutWidth: 420))
        host.frame = NSRect(x: 0, y: 0, width: 420, height: 1)
        return host.fittingSize.height
        #else
        return TKActionMeasure.height(action: action, width: 320)
        #endif
    }
}

/// The live-card signature the list compares (iOS / Mac).
enum ChatPerfListVCSignature {
    @MainActor static func of(_ card: MessageStore.SessionCard?) -> String {
        #if os(macOS)
        guard let card else { return "" }
        return MacChatListRepresentable.liveCardSignature(card, sessionId: "s")
        #else
        return ChatPerfListVC.liveCardSignature(of: card)
        #endif
    }
}
