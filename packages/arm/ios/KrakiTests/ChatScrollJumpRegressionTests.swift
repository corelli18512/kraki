import XCTest
import UIKit
@testable import Kraki

#if os(iOS)
/// What is on screen stays where it is while the conversation changes around
/// it. Driven through the production `ChatPerfListVC` in a real window on an
/// isolated temporary database (no network, Relay or production data).
@MainActor
final class ChatScrollJumpRegressionTests: XCTestCase {
    override func setUpWithError() throws {
        try requireForegroundUITests()
        try super.setUpWithError()
    }

    private var roots: [URL] = []
    private var windows: [UIWindow] = []
    private var states: [AppState] = []
    /// Distinct per test: bubble content is cached process-wide by message id.
    private var sid = "scroll-jump"
    private let dev = "scroll-jump-device"

    override func tearDown() async throws {
        windows.forEach { $0.isHidden = true; $0.rootViewController = nil }
        windows.removeAll(); states.removeAll()
        drain(100)
        roots.forEach { try? FileManager.default.removeItem(at: $0) }
        roots.removeAll()
        try await super.tearDown()
    }

    struct Fx { let vc: ChatPerfListVC; let cv: UICollectionView; let app: AppState; let db: MessageDatabase }

    // MARK: Content

    /// Short prompts and replies of about a screen and a half: 24 of them are
    /// loaded whole at entry and exceed the list's 12,000 pt window budget.
    private static func tallBody(_ seq: Int) -> (type: String, text: String) {
        if seq % 2 == 1 { return (type: "user_message", text: "继续") }
        let tall = (0..<10).map { _ in ChatUXRegressionTests.zh }.joined(separator: "\n\n")
        return (type: "agent_message", text: "Reply \(seq)\n\n" + tall)
    }

    /// Mixed replies, every third one several screens long.
    private static func mixedBody(_ seq: Int) -> (type: String, text: String) {
        if seq % 2 == 1 { return ChatUXRegressionTests.body(seq) }
        guard (seq / 2) % 3 == 0 else { return ChatUXRegressionTests.body(seq) }
        let long = (0..<5).map { _ in
            ChatUXRegressionTests.zh + "\n\n" + ChatUXRegressionTests.code + "\n\n"
                + ChatUXRegressionTests.list + "\n\n" + ChatUXRegressionTests.table
        }.joined(separator: "\n\n")
        return (type: "agent_message", text: "Report \(seq)\n\n" + long)
    }

    // MARK: A window over its pixel budget

    /// The window drops its oldest row for every row it gains. That must stay
    /// an ordinary arrival for a reader at the bottom: the rows on screen keep
    /// their cells (no reload) and the list glides up by the new row's height.
    func testAMessageArrivingInAWindowOverItsBudgetIsAppliedInPlace() throws {
        sid = "scroll-jump-budget-bottom"
        let fx = try open(stored: 24, body: Self.tallBody)
        waitUntilExact(fx)
        XCTAssertGreaterThan(measuredHeight(fx), 12_000, "the fixture must exceed the window budget")
        XCTAssertLessThanOrEqual(abs(fx.vc.distanceToBottom()), 1)

        let arrivals: [(type: String, text: String)] = [
            ("user_message", "好的，继续"),
            ("agent_message", ChatUXRegressionTests.zh + "\n\n" + ChatUXRegressionTests.zh),
        ]
        for (step, arrival) in arrivals.enumerated() {
            let firstBefore = fx.vc.items.first
            let cellsBefore = cellsOnScreen(fx)
            let glidesBefore = fx.vc.arrivalGlideLog.count
            try ingest(fx, seq: 25 + step, type: arrival.type, text: arrival.text)
            fx.cv.layoutIfNeeded()

            XCTAssertNotEqual(fx.vc.items.first, firstBefore, "arrival \(step): the window trimmed its oldest row (test premise)")
            let cellsAfter = cellsOnScreen(fx)
            let survivors = cellsBefore.filter { cellsAfter[$0.key] != nil }
            XCTAssertFalse(survivors.isEmpty, "arrival \(step): rows stay on screen")
            for (id, cell) in survivors {
                XCTAssertTrue(cellsAfter[id] === cell, "arrival \(step): row \(id) kept its cell (the list was not reloaded)")
            }
            let newRowHeight = try XCTUnwrap(
                fx.cv.layoutAttributesForItem(at: IndexPath(item: fx.vc.items.count - 1, section: 0))?.frame.height)
            XCTAssertEqual(fx.vc.arrivalGlideLog.count, glidesBefore + 1, "arrival \(step): the list glides up to make room")
            XCTAssertEqual(fx.vc.arrivalGlideLog.last ?? 0, newRowHeight, accuracy: 1,
                           "arrival \(step): by the height of the new row, not of the row trimmed above")
            XCTAssertLessThanOrEqual(abs(fx.vc.distanceToBottom()), 1, "arrival \(step): the reader stays at the bottom")
            drain(500)
        }

        // The turn's end is a row too (not a bubble): the window trims again
        // with nothing to show at the tail. Still at the bottom, so no "jump
        // to latest".
        try ingest(fx, seq: 27, type: "idle", text: "")
        fx.cv.layoutIfNeeded()
        drain(600)
        XCTAssertLessThanOrEqual(abs(fx.vc.distanceToBottom()), 1, "the reader is still at the bottom after the turn ended")
        XCTAssertFalse(fx.vc.automationControlsVisible.down, "no 'jump to latest' while resting on the newest message")
    }

    /// A reader at the start of what is loaded is looking at the window's far
    /// edge. Messages arriving at the tail must not take those rows away.
    func testAReaderAtTheStartOfTheConversationKeepsTheRowsBeingReadWhenMessagesArrive() throws {
        sid = "scroll-jump-budget-top"
        let fx = try open(stored: 24, body: Self.tallBody)
        waitUntilExact(fx)
        XCTAssertGreaterThan(measuredHeight(fx), 12_000, "the fixture must exceed the window budget")

        dragTo(fx, offset: -fx.cv.adjustedContentInset.top)
        drain(400)
        let before = rowsOnScreen(fx)
        XCTAssertFalse(before.isEmpty)
        let firstRow = fx.vc.items.first

        for step in 0..<4 {
            try ingest(fx, seq: 25 + step, type: step % 2 == 0 ? "user_message" : "agent_message", text: "新消息 \(step)")
            fx.cv.layoutIfNeeded()
            drain(300)
            let now = rowsOnScreen(fx)
            XCTAssertEqual(fx.vc.items.first, firstRow, "arrival \(step): the first loaded row is still loaded")
            for (id, top) in before {
                let current = try XCTUnwrap(now[id], "arrival \(step): row \(id) is still on screen")
                XCTAssertEqual(current, top, accuracy: 1, "arrival \(step): row \(id) did not move")
            }
        }
        XCTAssertFalse(fx.vc.loadingOlder, "no 'earlier messages' spinner above the first message of the conversation")
    }

    /// A fork is pushed over its source: two chat lists are alive on one
    /// store. Messages arriving in the source must not take away the rows its
    /// reader was on.
    func testTheRowsBeingReadStayWhileAnotherChatListIsAliveOnTheSameStore() throws {
        sid = "scroll-jump-two-lists"
        let fx = try open(stored: 24, body: Self.tallBody)
        waitUntilExact(fx)
        XCTAssertGreaterThan(measuredHeight(fx), 12_000, "the fixture must exceed the window budget")
        dragTo(fx, offset: -fx.cv.adjustedContentInset.top)
        drain(400)

        // The fork: another Session with the same history, its list created
        // after the source's and fully measured.
        let fork = try openList(session: sid + "-fork", stored: 24, body: Self.tallBody, app: fx.app, db: fx.db)
        waitUntilExact(fork.vc)
        // A second window changes the first one's safe area: read the rows
        // only now, at rest.
        fx.cv.layoutIfNeeded()
        let before = rowsOnScreen(fx)
        XCTAssertFalse(before.isEmpty)
        let firstRow = fx.vc.items.first

        for step in 0..<3 {
            try ingest(fx, seq: 25 + step, type: step % 2 == 0 ? "user_message" : "agent_message", text: "新消息 \(step)")
            fx.cv.layoutIfNeeded()
            drain(300)
            let now = rowsOnScreen(fx)
            XCTAssertEqual(fx.vc.items.first, firstRow, "arrival \(step): the first loaded row is still loaded")
            XCTAssertEqual(fx.vc.items.count, 24 + step + 1, "arrival \(step): nothing was trimmed and paged back in")
            for (id, top) in before {
                let current = try XCTUnwrap(now[id], "arrival \(step): row \(id) is still on screen")
                XCTAssertEqual(current, top, accuracy: 1, "arrival \(step): row \(id) did not move")
            }
        }
        // The fork's own window is still its own business: it can be trimmed.
        XCTAssertEqual(fork.vc.items.count, 24, "the fork did not receive the source's messages")
    }

    // MARK: A long reply that was not measured yet

    /// Scrolled to before it was measured, a long reply is laid out at about
    /// its real height (not cut off at a fixed maximum), and the text on
    /// screen stays where it is when the exact height arrives.
    func testALongReplyScrolledToBeforeItWasMeasuredKeepsItsTextInPlace() throws {
        sid = "scroll-jump-long-reply"
        let fx = try open(stored: 60, body: Self.mixedBody)

        // The finger goes down at once (no run-loop turn: nothing was measured
        // beyond the first screen) and drags until a long reply fills the screen.
        fx.vc.scrollViewWillBeginDragging(fx.cv)
        fx.vc.automationUserScrollActive = true
        var target: (index: Int, id: String)?
        for _ in 0..<40 where target == nil {
            fx.cv.contentOffset.y -= 150
            fx.cv.layoutIfNeeded()
            target = longEstimatedRowAcrossTheScreen(fx)
        }
        let row = try XCTUnwrap(target, "a long reply that is still an estimate fills the screen")
        let path = IndexPath(item: row.index, section: 0)
        let shown = try XCTUnwrap(fx.cv.layoutAttributesForItem(at: path)?.frame)
        let topBefore = shown.minY - fx.cv.contentOffset.y

        // The finger lifts; the rows are measured at rest.
        fx.vc.automationUserScrollActive = false
        fx.vc.scrollViewDidEndDragging(fx.cv, willDecelerate: false)
        waitUntilExact(fx)

        let exact = try XCTUnwrap(fx.vc.sizer.cached(row.id))
        XCTAssertGreaterThan(exact, 2_000, "the reply is several screens long (test premise)")
        XCTAssertEqual(shown.height, exact, accuracy: exact * 0.15,
                       "the estimate is close to the real height, not capped (shown \(Int(shown.height)), exact \(Int(exact)))")
        let index = try XCTUnwrap(fx.vc.items.firstIndex(of: row.id))
        let topAfter = try XCTUnwrap(fx.cv.layoutAttributesForItem(at: IndexPath(item: index, section: 0))?.frame.minY)
            - fx.cv.contentOffset.y
        XCTAssertEqual(topAfter, topBefore, accuracy: 1,
                       "the reply's text stays where it was read (its top moved by \(Int(topAfter - topBefore)) pt)")
    }

    /// The first row that is still an estimate, lies across the middle of the
    /// viewport, and covers it from the top edge down past the middle.
    private func longEstimatedRowAcrossTheScreen(_ fx: Fx) -> (index: Int, id: String)? {
        let top = fx.cv.contentOffset.y + fx.cv.adjustedContentInset.top
        let middle = fx.cv.contentOffset.y + fx.cv.bounds.height / 2
        for ip in fx.cv.indexPathsForVisibleItems.sorted() where ip.item < fx.vc.items.count {
            let id = fx.vc.items[ip.item]
            guard fx.vc.sizer.cached(id) == nil,
                  let frame = fx.cv.layoutAttributesForItem(at: ip)?.frame,
                  frame.minY < top - 200, frame.maxY > middle + 100 else { continue }
            return (ip.item, id)
        }
        return nil
    }

    // MARK: Helpers

    private func measuredHeight(_ fx: Fx) -> CGFloat {
        fx.vc.items.reduce(CGFloat(0)) { $0 + (fx.vc.sizer.cached($1) ?? 0) }
    }

    /// item id → its cell, for every row inside the viewport.
    private func cellsOnScreen(_ fx: Fx) -> [String: UICollectionViewCell] {
        var cells: [String: UICollectionViewCell] = [:]
        for ip in fx.cv.indexPathsForVisibleItems where ip.item < fx.vc.items.count {
            guard let cell = fx.cv.cellForItem(at: ip) else { continue }
            let frame = cell.frame.offsetBy(dx: 0, dy: -fx.cv.contentOffset.y)
            guard frame.maxY > 0, frame.minY < fx.cv.bounds.height else { continue }
            cells[fx.vc.items[ip.item]] = cell
        }
        return cells
    }

    /// item id → its top in viewport points, for every row inside the viewport.
    private func rowsOnScreen(_ fx: Fx) -> [String: CGFloat] {
        var rows: [String: CGFloat] = [:]
        for ip in fx.cv.indexPathsForVisibleItems where ip.item < fx.vc.items.count {
            guard let frame = fx.cv.layoutAttributesForItem(at: ip)?.frame else { continue }
            let top = frame.minY - fx.cv.contentOffset.y
            guard top + frame.height > 0, top < fx.cv.bounds.height else { continue }
            rows[fx.vc.items[ip.item]] = top
        }
        return rows
    }

    /// A user drag that ends at `offset` without momentum.
    private func dragTo(_ fx: Fx, offset: CGFloat) {
        fx.vc.scrollViewWillBeginDragging(fx.cv)
        fx.vc.automationUserScrollActive = true
        fx.vc.automationMarkUserScrolledAway()
        fx.cv.setContentOffset(CGPoint(x: 0, y: offset), animated: false)
        fx.cv.layoutIfNeeded()
        fx.vc.automationUserScrollActive = false
        fx.vc.scrollViewDidEndDragging(fx.cv, willDecelerate: false)
    }

    private func open(stored: Int, body: (Int) -> (type: String, text: String)) throws -> Fx {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("scroll-jump-\(UUID().uuidString)")
        roots.append(root)
        let db = try MessageDatabase(databaseURL: root.appendingPathComponent("m.sqlite"))
        let app = AppState(testDatabase: db)
        states.append(app)
        app.deviceStore.devices[dev] = DeviceSummary(
            id: dev, name: "Mac", role: .tentacle, kind: .desktop, publicKey: nil,
            encryptionKey: nil, online: true, lastSeen: nil, createdAt: nil)
        app.testOutboundMessageHandler = { _, _, _ in true }
        let list = try openList(session: sid, stored: stored, body: body, app: app, db: db)
        return Fx(vc: list.vc, cv: list.cv, app: app, db: db)
    }

    /// Stores a Session's history and shows its chat list in a window of its own.
    private func openList(session: String, stored: Int, body: (Int) -> (type: String, text: String),
                          app: AppState, db: MessageDatabase) throws -> (vc: ChatPerfListVC, cv: UICollectionView, window: UIWindow) {
        var rows: [ChatMessage] = []
        for seq in 1...stored {
            let b = body(seq)
            rows.append(ChatMessage(type: b.type, seq: seq, sessionId: session, deviceId: dev,
                                    timestamp: "2026-10-09T00:00:00.000Z", payload: ["content": AnyCodable(b.text)]))
        }
        try db.insert(session, rows)
        app.sessionStore.sessions[session] = SessionInfo(
            id: session, deviceId: dev, deviceName: "Mac", agent: "claude", model: "m", title: "scroll",
            state: .idle, mode: .auto, lastSeq: stored, readSeq: stored, messageCount: stored,
            createdAt: Date(), pinned: false)
        app.messageProvider?.setTentacleInfo(sessionId: session, lastSeq: stored, deviceId: dev)
        _ = app.messageStore.loadInitialWindow(session)
        let vc = ChatPerfListVC(sessionId: session, appState: app, agent: "claude", bottomContentInset: 54)
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        window.frame = CGRect(x: 0, y: 0, width: 402, height: 874)
        window.windowLevel = .alert + 1
        window.rootViewController = vc
        window.makeKeyAndVisible()
        windows.append(window)
        vc.view.frame = window.bounds
        vc.loadViewIfNeeded()
        vc.viewWillAppear(false)
        vc.view.layoutIfNeeded()
        vc.viewDidAppear(false)
        return (vc, try XCTUnwrap(find(vc.view)), window)
    }

    private func waitUntilExact(_ fx: Fx, limit: Double = 20) { waitUntilExact(fx.vc, limit: limit) }

    /// Returns as soon as every loaded row has its measured height.
    private func waitUntilExact(_ vc: ChatPerfListVC, limit: Double = 20) {
        let began = CACurrentMediaTime()
        while CACurrentMediaTime() - began < limit, !vc.automationHeightMeasurementsSettled { drain(50) }
        drain(200)
    }

    private func ingest(_ fx: Fx, seq: Int, type: String, text: String) throws {
        let json = try JSONSerialization.data(withJSONObject: [
            "type": type, "seq": seq, "sessionId": sid, "deviceId": dev,
            "timestamp": "2026-10-09T00:00:01.000Z", "payload": ["content": text],
        ])
        fx.app.messageProvider?.setTentacleInfo(sessionId: sid, lastSeq: seq, deviceId: dev)
        fx.app.messageProvider?.ingestTailCandidate(sid, json: json)
        fx.vc.syncLiveUpdates()
    }

    private func find(_ view: UIView) -> UICollectionView? {
        if let c = view as? UICollectionView { return c }
        for sub in view.subviews { if let c = find(sub) { return c } }
        return nil
    }

    private func drain(_ ms: Int) { RunLoop.main.run(until: Date().addingTimeInterval(Double(ms) / 1000)) }
}
#endif
