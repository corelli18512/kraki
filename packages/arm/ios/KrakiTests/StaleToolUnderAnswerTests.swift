import XCTest
#if os(macOS)
@testable import Kraki_Dev
#else
@testable import Kraki
#endif

/// Owner report 2026-12-02 (Pi, Mac 0.2.95): after answering a question, the
/// tool step the agent ran before asking appeared for an instant as a live row
/// under the answer, until the answer's echo opened the new card turn. Data
/// level: the iPhone and Mac lists both draw `ChatViewModel.card`.
@MainActor
final class StaleToolUnderAnswerTests: XCTestCase {
    private let sid = "answer-session"
    private var root: URL!
    private var app: AppState!
    private var router: MessageRouter!

    override func setUp() async throws {
        try await super.setUp()
        root = FileManager.default.temporaryDirectory.appendingPathComponent("stale-tool-\(UUID().uuidString)")
        let db = try MessageDatabase(databaseURL: root.appendingPathComponent("m.sqlite"))
        try db.insert(sid, [ChatMessage(type: "user_message", seq: 1, sessionId: sid, deviceId: "dev",
                                        timestamp: "2026-12-02T00:00:00Z", payload: ["content": AnyCodable("Pick a color")])])
        app = AppState(testDatabase: db)
        app.sessionStore.sessions[sid] = SessionInfo(
            id: sid, deviceId: "dev", deviceName: "Mac", agent: "pi", title: "Answer",
            state: .active, mode: .auto, lastSeq: 1, readSeq: 1, messageCount: 1, createdAt: Date(), pinned: false)
        app.testOutboundMessageHandler = { _, _, _ in true }
        app.messageProvider?.setTentacleInfo(sessionId: sid, lastSeq: 1, deviceId: "dev")
        _ = app.messageStore.loadInitialWindow(sid)
        app.messageStore.beginCardTurn(sid)
        router = MessageRouter(appState: app)
    }

    override func tearDown() async throws {
        router = nil
        app = nil
        try? FileManager.default.removeItem(at: root)
        try await super.tearDown()
    }

    private func route(_ type: String, seq: Int, _ payload: [String: Any]) throws {
        router.handleDataMessage(try JSONSerialization.data(withJSONObject: [
            "type": type, "sessionId": sid, "deviceId": "dev", "seq": seq,
            "timestamp": "2026-12-02T00:00:01Z", "payload": payload,
        ]))
    }

    private func action(_ type: String, _ payload: [String: Any] = ["toolName": "bash"]) -> ChatMessage {
        ChatMessage(type: type, seq: 0, sessionId: sid, deviceId: nil, timestamp: nil,
                    payload: payload.mapValues(AnyCodable.init))
    }

    /// The live row as both lists draw it: the card's words and action, or
    /// nothing (a card with neither has no row).
    private func liveRow() -> String? {
        let vm = ChatViewModel(sessionId: sid, appState: app)
        guard let card = vm.card, !card.text.isEmpty || card.action != nil else { return nil }
        return "\(card.text)|\(card.action?.type ?? "")"
    }

    /// The agent ran `type` (Pi swallows its own `ask_user` step), then asked.
    private func ask(after type: String, _ payload: [String: Any] = ["toolName": "bash"]) throws {
        app.messageStore.setCardAction(sid, action(type, payload))
        try route("agent_message", seq: 2, ["content": "", "question": ["id": "q1", "text": "Which?",
                                                                       "choices": ["Amber", "Teal"]]])
        XCTAssertEqual(ChatViewModel(sessionId: sid, appState: app).questions.map(\.id), ["q1"])
        XCTAssertNil(liveRow(), "hidden while the question is open")
    }

    private func clientId() throws -> String {
        try XCTUnwrap(app.commandSender?.pendingInputs(sid).first?.payload["clientId"]?.stringValue)
    }

    private func echo(_ text: String, clientId: String) throws {
        // Tentacle records every answer without `delivery` (never a steer).
        try route("user_message", seq: 3, ["content": text, "clientId": clientId, "answerTo": "q1"])
    }

    private func assertNoStepUntilNewWork(answer text: String) throws {
        XCTAssertNil(liveRow(), "the step from before the question does not appear under the answer")
        try echo(text, clientId: try clientId())
        XCTAssertNil(liveRow())
        app.messageStore.setCardAction(sid, action("tool_start", ["toolName": "read"]))
        XCTAssertEqual(liveRow(), "|tool_start", "the agent's new step after the answer shows as usual")
    }

    func testChoiceAnswerDoesNotDrawTheStepFromBeforeAsking() throws {
        try ask(after: "tool_complete", ["toolName": "bash", "args": ["command": "osascript -e beep"]])
        XCTAssertTrue(app.commandSender?.answer(sessionId: sid, questionId: "q1", answer: "Amber") == true)
        try assertNoStepUntilNewWork(answer: "Amber")
    }

    func testTypedAnswerDoesNotDrawTheStepFromBeforeAsking() throws {
        try ask(after: "tool_complete")
        XCTAssertTrue(app.commandSender?.sendInput(sessionId: sid, text: "Teal, but darker", answerTo: "q1") == true)
        try assertNoStepUntilNewWork(answer: "Teal, but darker")
    }

    /// A tool still running beside the question is activity from before the
    /// answer too: the echo clears it with the card, so drawing it in between
    /// would flash. Its next update after the echo shows.
    private func assertRunningToolWaitsForTheEcho(_ type: String, _ payload: [String: Any]) throws {
        try ask(after: type, payload)
        XCTAssertTrue(app.commandSender?.answer(sessionId: sid, questionId: "q1", answer: "Amber") == true)
        XCTAssertNil(liveRow())
        app.messageStore.setCardAction(sid, action("tool_batch", ["running": 1]))
        XCTAssertNil(liveRow(), "its update before the echo is still from before the answer")
        try echo("Amber", clientId: try clientId())
        app.messageStore.setCardAction(sid, action("tool_batch", ["running": 1]))
        XCTAssertEqual(liveRow(), "|tool_batch")
    }

    func testToolStartRunningBesideTheQuestionWaitsForTheEcho() throws {
        try assertRunningToolWaitsForTheEcho("tool_start", ["toolName": "read"])
    }

    func testToolBatchRunningBesideTheQuestionWaitsForTheEcho() throws {
        try assertRunningToolWaitsForTheEcho("tool_batch", ["running": 2])
    }

    /// Review P2-1: the agent withdrew the question and kept working; the
    /// answer that crossed the withdrawal is an ordinary message whose echo
    /// waits for the turn's end. Its new tools show meanwhile.
    func testAWithdrawnQuestionDoesNotHideTheAgentsNewTools() throws {
        try ask(after: "tool_complete")
        XCTAssertTrue(app.commandSender?.answer(sessionId: sid, questionId: "q1", answer: "Amber") == true)
        app.messageStore.withdrawQuestion(sid, questionId: "q1")
        app.messageStore.setCardAction(sid, action("tool_start", ["toolName": "read"]))
        XCTAssertEqual(liveRow(), "|tool_start")
    }

    func testDraftWordsAndAWaitingPermissionStillShowUnderAPendingAnswer() throws {
        try ask(after: "tool_complete")
        XCTAssertTrue(app.commandSender?.answer(sessionId: sid, questionId: "q1", answer: "Amber") == true)
        app.messageStore.applyCardMessage(sid, "Checking the other file.", reset: false)
        XCTAssertEqual(liveRow(), "Checking the other file.|")
        app.messageStore.setCardAction(sid, action("permission", ["id": "p1", "toolName": "bash"]))
        XCTAssertEqual(liveRow(), "Checking the other file.|permission")
    }

    func testFailedAnswerReopensTheQuestionAndKeepsTheStepHidden() throws {
        try ask(after: "tool_complete")
        XCTAssertTrue(app.commandSender?.answer(sessionId: sid, questionId: "q1", answer: "Amber") == true)
        try route("error", seq: 3, ["message": "disk full", "clientId": try clientId(), "code": "input_disk_full"])
        XCTAssertEqual(ChatViewModel(sessionId: sid, appState: app).questions.map(\.id), ["q1"], "answerable again")
        XCTAssertNil(liveRow())
    }

    /// A message without `answerTo` leaves the question open here; Tentacle
    /// records it as the answer to the sole open question.
    func testPlainMessageWhileTheQuestionIsOpenDoesNotDrawTheStep() throws {
        try ask(after: "tool_complete")
        XCTAssertTrue(app.commandSender?.sendInput(sessionId: sid, text: "Never mind, use blue") == true)
        XCTAssertNil(liveRow())
        try echo("Never mind, use blue", clientId: try clientId())
        XCTAssertNil(liveRow())
    }

    /// An echo that takes seconds: the answer turns `unconfirmed`, still
    /// closes the question, and the step stays out from under it.
    func testSlowEchoKeepsTheStepOut() async throws {
        let sender = try XCTUnwrap(app.commandSender)
        sender.confirmationTimeout = .milliseconds(200)
        try ask(after: "tool_complete")
        XCTAssertTrue(sender.answer(sessionId: sid, questionId: "q1", answer: "Amber"))
        let deadline = Date().addingTimeInterval(5)
        while sender.pendingInputs(sid).first.map(sender.pendingState) != .unconfirmed, Date() < deadline {
            try await Task.sleep(for: .milliseconds(20))
        }
        XCTAssertEqual(sender.pendingInputs(sid).first.map(sender.pendingState), .unconfirmed)
        try assertNoStepUntilNewWork(answer: "Amber")
    }
}
