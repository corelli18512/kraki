// ChatViewModel — pure-data view model for a single chat session.
///
/// Pure-spine model: the loaded window is already message-only (tools /
/// narration / permission / question live off-spine as the card + trace), so
/// there is NO turn grouping. Each renderable spine message becomes one
/// `.standalone` turn; the list renders one bubble per message. Live status
/// (draft + action) comes from the card; per-turn detail from the lazily
/// pulled trace.

import Foundation
import Observation

@Observable
@MainActor
final class ChatViewModel {
    let sessionId: String
    private weak var appState: AppState?
    #if KRAKI_DIAG
    @ObservationIgnored private var diagSnapshotKey = ""
    #endif

    init(sessionId: String, appState: AppState) {
        self.sessionId = sessionId
        self.appState = appState
        #if KRAKI_DIAG
        KrakiDiag.record(.navigation, session: sessionId, [.source: .tag("view_model_created")])
        #endif
    }

    // MARK: - Spine (flat, one bubble per message)

    /// Spine message types that render as their own bubble. Everything else in
    /// the window (idle / active / session lifecycle / metadata) is boundary or
    /// non-visual and is not turned into a cell.
    private static let renderableTypes: Set<String> = [
        "user_message", "send_input", "agent_message", "interrupted_turn", "turn_status", "system_message",
    ]

    /// The window for this session (already message-only).
    var filteredMessages: [ChatMessage] {
        appState?.messageProvider?.currentWindow(sessionId) ?? []
    }

    /// Renderable persisted spine messages, snapshotted for the list engine.
    private(set) var cachedMessages: [ChatMessage] = []

    static func shouldRender(_ message: ChatMessage) -> Bool {
        guard renderableTypes.contains(message.type) else { return false }
        if message.type == "interrupted_turn" || message.type == "turn_status" {
            // Terminal metadata without an agent draft is not conversation
            // content. Its failure/abort status belongs to turn/session state;
            // rendering it would create an empty bubble with only footer/Steps.
            return !(message.interruptedDraft ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        }
        return true
    }

    /// `shouldRender`, plus one case it cannot see alone: a turn that FAILED
    /// before producing any output. Its draft-less status row is the only
    /// place the reason ("You've hit your usage limit…") can appear, so it is
    /// kept — unless the previous visible row is the question that turn was
    /// asking, which already draws the outcome (`presentingQuestions`).
    static func renderable(_ spine: [ChatMessage]) -> [ChatMessage] {
        var out: [ChatMessage] = []
        out.reserveCapacity(spine.count)
        for message in spine {
            if shouldRender(message) {
                out.append(message)
            } else if isDraftlessFailure(message) || isDraftlessStop(message), out.last?.questionSpec == nil {
                out.append(message)
            }
        }
        return out
    }

    /// A turn the user stopped before any reply. Without its row the stop
    /// left no trace: the running step simply vanished. The row shows
    /// "Stopped" and keeps the turn's Steps reachable.
    static func isDraftlessStop(_ message: ChatMessage) -> Bool {
        guard message.type == "turn_status" || message.type == "interrupted_turn",
              let outcome = message.terminalOutcome else { return false }
        return outcome.type == "user_abort"
    }

    static func isDraftlessFailure(_ message: ChatMessage) -> Bool {
        guard message.type == "turn_status" || message.type == "interrupted_turn",
              let outcome = message.terminalOutcome, outcome.type == "failed" else { return false }
        return !(outcome.message ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private var pendingInputsRaw: [ChatMessage] {
        appState?.commandSender?.pendingInputs(sessionId) ?? []
    }

    /// Synthesised optimistic pending-input messages from the outbox.
    var pendingMessages: [ChatMessage] {
        let pending = appState?.commandSender?.pendingInputs(sessionId) ?? []
        guard !pending.isEmpty else { return [] }
        // A retried or restored input whose echo already landed (Tentacle
        // deduplicates by clientId and may not re-echo) must not render twice.
        let landed = Set(cachedMessages.compactMap { $0.payload["clientId"]?.stringValue })
        guard !landed.isEmpty else { return pending }
        return pending.filter { message in
            guard let clientId = message.payload["clientId"]?.stringValue else { return true }
            return !landed.contains(clientId)
        }
    }

    /// Identity + delivery state of every optimistic input. Read by the view
    /// so outbox changes (new send, failed, retried) always re-render. A
    /// withdrawn question closes like an answered one, so it is part of it.
    /// The refusal reason is too: a Retry that fails locally stays failed
    /// but drops the computer's reason from the Mac bubble.
    var pendingSignature: String {
        (appState?.commandSender?.pendingInputs(sessionId) ?? [])
            // Text is part of the signature: a correcting voice bubble's
            // content streams in place.
            .map { "\($0.id)#\($0.payload["localState"]?.stringValue ?? "")#\($0.payload[CommandSender.refusedReasonKey]?.stringValue ?? "")#\($0.content?.hashValue ?? 0)#\($0.payload["uncorrected"]?.arrayValue?.compactMap(\.intValue) ?? [])" }
            .joined(separator: ",") + withdrawnQuestions.sorted().map { "|w:\($0)" }.joined()
    }

    /// Confirmed spine bubbles plus optimistic pending input.
    var displayMessages: [ChatMessage] { Self.place(pendingMessages, in: cachedMessages) }

    /// In-flight inputs follow the conversation tail. One that FAILED stays
    /// where it was written: later messages that did go through land below it
    /// instead of the failed one sliding to the bottom (out of order).
    static func place(_ pending: [ChatMessage], in spine: [ChatMessage]) -> [ChatMessage] {
        guard !pending.isEmpty else { return spine }
        // Only anchor inside the loaded window. One written before the window
        // keeps the old tail position: a row prepended above the window would
        // look like an older page to the list's pagination reconcile.
        let windowStart = spine.first(where: { $0.seq > 0 })?.seq ?? Int.max
        func anchor(_ message: ChatMessage) -> Int? {
            guard message.payload["localState"]?.stringValue == "failed",
                  let seq = message.payload[CommandSender.afterSeqKey]?.intValue,
                  seq >= windowStart else { return nil }
            return seq
        }
        // `pending` is in send order; ties on the anchor keep that order.
        let anchored = pending.enumerated()
            .compactMap { i, m in anchor(m).map { (seq: $0, order: i, message: m) } }
            .sorted { ($0.seq, $0.order) < ($1.seq, $1.order) }
        guard !anchored.isEmpty else { return spine + pending }
        let tail = pending.filter { anchor($0) == nil }
        var result: [ChatMessage] = []
        result.reserveCapacity(spine.count + pending.count)
        var next = 0
        for message in spine {
            while next < anchored.count, message.seq > 0, message.seq > anchored[next].seq {
                result.append(anchored[next].message)
                next += 1
            }
            result.append(message)
        }
        result.append(contentsOf: anchored[next...].map(\.message))
        return result + tail
    }

    @ObservationIgnored private var currentSpineMemo: (revision: Int, answering: [String], atHead: Bool, messages: [ChatMessage])?

    /// Spine + pending for the *current* store revision, computed during the
    /// render that observes the change. `cachedMessages` is refreshed from
    /// `onChange`, which runs after that render: a turn landing (live card
    /// cleared + answer persisted in one runloop turn) otherwise renders one
    /// frame with neither the live bubble nor the answer.
    func displayMessages(spineRevision revision: Int) -> [ChatMessage] {
        // An optimistic answer (pending input with `answerTo`) closes its
        // question before the store changes, so it is part of the memo key.
        // Whether the window reaches the head decides if a trailing question is
        // open; it becomes known when session_list arrives, often after the
        // window was loaded from the database (a cold open).
        let pending = pendingInputsRaw
        let withdrawn = withdrawnQuestions
        let answering = Self.answeringIDs(pending) + withdrawn.sorted().map { "withdrawn:\($0)" }
        let atHead = windowAtHead
        if let memo = currentSpineMemo, memo.revision == revision, memo.answering == answering, memo.atHead == atHead {
            return Self.place(pendingMessages(landedIn: memo.messages), in: memo.messages)
        }
        let spine = Self.renderable(TurnSpineProjection.project(
            Self.presentingQuestions(filteredMessages, pending: pending, atHead: atHead, withdrawn: withdrawn)
        ))
        currentSpineMemo = (revision, answering, atHead, spine)
        return Self.place(pendingMessages(landedIn: spine), in: spine)
    }

    private func pendingMessages(landedIn spine: [ChatMessage]) -> [ChatMessage] {
        let pending = appState?.commandSender?.pendingInputs(sessionId) ?? []
        guard !pending.isEmpty else { return [] }
        let landed = Set(spine.compactMap { $0.payload["clientId"]?.stringValue })
        return pending.filter { message in
            guard let clientId = message.payload["clientId"]?.stringValue else { return true }
            return !landed.contains(clientId)
        }
    }

    /// Recompute the flat spine snapshot. Called by the view on data changes.
    func refreshMessageCache() {
        cachedMessages = Self.renderable(TurnSpineProjection.project(
            Self.presentingQuestions(filteredMessages, pending: pendingInputsRaw, atHead: windowAtHead,
                                     withdrawn: withdrawnQuestions)
        ))
        appState?.noteConversationRendered(sessionId, hasContent: !cachedMessages.isEmpty)
        #if KRAKI_DIAG
        let count = cachedMessages.count
        let first = cachedMessages.first?.seq ?? 0
        let last = cachedMessages.last?.seq ?? 0
        let pending = pendingInputsRaw.count
        let key = "\(count)|\(first)|\(last)|\(pending)"
        if key != diagSnapshotKey {
            diagSnapshotKey = key
            KrakiDiag.record(.list, session: sessionId,
                [.count: .int(count), .firstSeq: .int(first), .lastSeq: .int(last), .pending: .int(pending)])
        }
        #endif
    }

    // MARK: - Live card + trace

    /// Live draft text (card narration), nil when empty.
    var streaming: String? {
        let text = card?.text
        return (text?.isEmpty ?? true) ? nil : text
    }

    /// The live card (draft + action slot) for the in-progress turn, if any.
    var card: MessageStore.SessionCard? {
        guard let card = appState?.messageStore.visibleCard(sessionId) else { return nil }
        let spine = filteredMessages
        let hidden = Self.cardHiddenByQuestion(card, spine: spine) { id in
            self.questions.contains { $0.id == id }
        }
        guard !hidden else { return nil }
        let shown = Self.withoutToolsCarriedOverByAnswer(card, spine: spine,
                                                         answering: Self.answeringIDs(pendingInputsRaw),
                                                         withdrawn: withdrawnQuestions)
        // The computer is known to be offline: its running tool's timer
        // stops at when it was last seen (`ToolTimer`).
        let timed = shown.withTimer(appState?.toolTimerFreeze(sessionId: sessionId) ?? .live)
        return stampTimerShape(timed)
    }

    /// Bumped when a running tool's timer changes shape (appears at 10
    /// minutes, or gains a digit): `card` reads it, so the chat re-syncs the
    /// live row and re-measures its width. The pill's clock itself ticks in
    /// its own TimelineView.
    private var timerShapeTick = 0
    @ObservationIgnored private var timerShapeWake: (at: Date, item: DispatchWorkItem)?

    private func stampTimerShape(_ card: MessageStore.SessionCard) -> MessageStore.SessionCard {
        _ = timerShapeTick
        guard let payload = card.action?.payload, payload["startedAt"] != nil else { return card }
        let now = Date()
        if let next = ToolTimer.nextShapeChange(payload, now: now), timerShapeWake?.at != next {
            timerShapeWake?.item.cancel()
            let item = DispatchWorkItem { [weak self] in
                guard let self else { return }
                self.timerShapeWake = nil
                self.timerShapeTick &+= 1
            }
            timerShapeWake = (next, item)
            DispatchQueue.main.asyncAfter(deadline: .now() + max(0.05, next.timeIntervalSince(now) + 0.05), execute: item)
        }
        return card.withTimerShape(now: now)
    }

    /// The newest row is a question the user answered, and that answer's echo
    /// has not landed yet (it can take seconds). The card's tool activity is
    /// still from before the answer: the step the agent ran before asking
    /// (Pi's `ask_user` is no step) or a tool running beside the question.
    /// The echo opens the new card turn and clears it (`beginCardTurn`), so
    /// drawn now it flashes as a live row under the answer. Draft words and a
    /// permission still show (web ChatView `answerAwaitingEcho`). Not for a
    /// question the agent withdrew: it kept working, and an answer that
    /// crossed the withdrawal is an ordinary message whose echo waits for the
    /// turn's end, so its tools are new work.
    static func withoutToolsCarriedOverByAnswer(_ card: MessageStore.SessionCard, spine: [ChatMessage],
                                                answering: [String],
                                                withdrawn: Set<String> = []) -> MessageStore.SessionCard {
        guard let type = card.action?.type, isToolActivity(type),
              let spec = spine.last(where: shouldRender)?.questionSpec, answering.contains(spec.id),
              !withdrawn.contains(spec.id) else { return card }
        var card = card
        card.action = nil
        return card
    }

    private static func isToolActivity(_ type: String) -> Bool {
        type == "tool_start" || type == "tool_complete" || type == "tool_batch"
    }

    /// The live card has nothing of its own to say while the open question is
    /// the newest row: hide it so the turn stays one bubble.
    static func cardHiddenByQuestion(_ card: MessageStore.SessionCard, spine: [ChatMessage],
                                     isOpen: (String) -> Bool) -> Bool {
        guard cardYieldsToQuestion(card),
              let spec = spine.last(where: shouldRender)?.questionSpec else { return false }
        return isOpen(spec.id)
    }

    /// A card with no draft whose action is only tool activity (the agent ran
    /// tools in parallel with `ask_user`). While the open question is the
    /// newest row, that activity must not become a second bubble under it —
    /// it stays reachable through Steps. A pending permission still shows:
    /// it needs the human.
    static func cardYieldsToQuestion(_ card: MessageStore.SessionCard) -> Bool {
        guard card.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return false }
        guard let type = card.action?.type else { return true }
        return isToolActivity(type)
    }

    /// Rows newer than the window already stored on this device (local
    /// pagination). Network catch-up is not this: it lands silently.
    /// `persistedHead` (observed) can sit past the last stored row in a
    /// legacy session marked caught up through seqs clients never store;
    /// those are not rows, so the window at the last stored row is the tail.
    var hasNewerLocalRows: Bool {
        guard let store = appState?.messageStore else { return false }
        let bottom = windowBottomSeq
        return bottom > 0 && bottom < min(store.persistedHead(sessionId), store.dbLastSeq(sessionId))
    }

    /// Connected, but this device has not yet stored the session's newest
    /// message. Drives the title's "Syncing…" (never a list spinner).
    var isCatchingUp: Bool {
        guard let appState, appState.connectionStatus == .connected else { return false }
        let expected = max(session?.lastSeq ?? 0, sessionLastSeq)
        return expected > appState.messageStore.persistedHead(sessionId)
    }

    /// Orthogonal session-runtime activity. Never contributes a spine item,
    /// TRACE row, card action, or bubble identity.
    var runtimeStatus: SessionRuntimeStatus {
        appState?.messageStore.runtimeStatus(sessionId) ?? .idle
    }

    var isCompacting: Bool {
        if case .compacting = runtimeStatus { return true }
        return false
    }

    /// Pulled TRACE steps for a concluded bubble (for the "Steps" popup).
    func steps(forBubbleSeq seq: Int) -> [ChatMessage] {
        appState?.messageStore.turnSteps(sessionId, bubbleSeq: seq) ?? []
    }

    /// Request a turn's trace (idempotent; deduped in the provider).
    func requestSteps(forBubbleSeq seq: Int) {
        appState?.messageProvider?.requestTurnTrace(sessionId: sessionId, bubbleSeq: seq)
    }

    // MARK: - Derived from the window

    /// True if the last spine message is `idle` — the turn has ended.
    var sessionIdle: Bool {
        guard let last = filteredMessages.last else { return true }
        return last.type == "idle"
    }

    /// TRACE pull target of the running turn (live Steps): the seq of its
    /// leading normal prompt (steers stay inside the turn and are no anchor),
    /// unless an `idle` comes after that prompt. Then the agent started this
    /// turn itself (no prompt, e.g. Pi woken by a background run after the
    /// previous turn settled) and the target is the seq after that idle, which
    /// the tentacle resolves to the running turn. Older tentacles map it to
    /// the previous prompt's trace.
    var liveTraceSeq: Int? {
        for message in filteredMessages.reversed() {
            if (message.type == "user_message" || message.type == "send_input")
                && message.payload["delivery"]?.stringValue != "steer" {
                return message.seq
            }
            if message.type == "idle" { return message.seq + 1 }
        }
        return nil
    }

    /// Steps hint for the streaming tail card: the running turn's accumulated
    /// step count so far. The live card always offers a Steps affordance while a
    /// turn is in progress (mirrors web `live=true`), so this is a non-zero
    /// placeholder once the turn has produced any trace.
    var lastUserStepsHint: Int {
        // The trace for an in-progress turn grows server-side; show Steps as
        // long as a turn is actually running (card present).
        (streaming != nil || card?.action != nil) ? 1 : 0
    }

    // MARK: - Pending action (from the live card)

    /// The pending permission carried by the card's action slot (or none).
    /// Off-spine now: the standalone `permission` message no longer exists, so
    /// the live prompt's only home is the card.
    var permissions: [PendingPermission] {
        guard let action = card?.action, action.type == "permission",
              action.payload["decision"]?.stringValue == nil,
              let pid = action.permissionId else { return [] }
        return [PendingPermission(
            id: pid, sessionId: sessionId,
            description: action.toolDescription ?? "",
            toolName: action.toolName, args: action.args, timestamp: Date())]
    }

    @ObservationIgnored private var questionsMemo: (key: String, value: [PendingQuestion])?

    /// Open questions (oldest first), derived from the spine. The composer
    /// answers the newest one. Derived from the live window (not the render
    /// cache) so any view model instance — e.g. the composer's — sees the
    /// current state; memoized per window/outbox state.
    var questions: [PendingQuestion] {
        let raw = filteredMessages
        guard raw.contains(where: { $0.questionSpec != nil }) else { return [] }
        let pending = pendingInputsRaw
        let withdrawn = withdrawnQuestions
        let key = "\(raw.count)|\(raw.first?.seq ?? 0)|\(raw.last?.seq ?? 0)|\(windowAtHead)|"
            + Self.answeringIDs(pending).joined(separator: ",") + "|" + withdrawn.sorted().joined(separator: ",")
        if let memo = questionsMemo, memo.key == key { return memo.value }
        let value = Self.presentingQuestions(raw, pending: pending, atHead: windowAtHead, withdrawn: withdrawn).compactMap { message -> PendingQuestion? in
            guard message.questionPresentation?.state == .open, let spec = message.questionSpec else { return nil }
            return PendingQuestion(id: spec.id, sessionId: sessionId, question: spec.text,
                                   choices: spec.choices.isEmpty ? nil : spec.choices, timestamp: Date())
        }
        questionsMemo = (key, value)
        return value
    }

    /// Present each question from what follows it on the spine:
    /// - its answer (`answerTo` = its id, persisted or optimistic) → answered;
    /// - other questions, answers to them, and transient `error` rows are
    ///   neutral;
    /// - anything else (a reply, a plain message, idle, terminal status) →
    ///   unanswered (the agent no longer waits for it). When that is the
    ///   draft-less terminal status of the turn, its outcome ("User aborted")
    ///   is drawn inside the question bubble — the question is that turn's
    ///   last output, like the draft of an ordinary aborted turn — and the
    ///   empty status row itself is not rendered (`shouldRender`);
    /// - nothing yet: open at the conversation head, otherwise undetermined;
    ///   unanswered once the agent withdrew it (`withdrawn`, K-022).
    static func presentingQuestions(_ raw: [ChatMessage], pending: [ChatMessage],
                                    atHead: Bool, withdrawn: Set<String> = []) -> [ChatMessage] {
        guard raw.contains(where: { $0.questionSpec != nil }) else { return raw }
        var result = raw
        for index in raw.indices {
            guard let spec = raw[index].questionSpec else { continue }
            var presentation: QuestionPresentation?
            for later in raw[(index + 1)...] {
                if later.answerTo == spec.id { presentation = .init(state: .answered); break }
                if later.questionSpec != nil || later.answerTo != nil || later.type == "error" { continue }
                let draftless = (later.interruptedDraft ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                presentation = .init(state: .unanswered, outcome: draftless ? later.terminalOutcome : nil)
                break
            }
            if presentation == nil {
                presentation = answeringIDs(pending).contains(spec.id)
                    ? .init(state: .answered)
                    : withdrawn.contains(spec.id) ? .init(state: .unanswered)
                    : .init(state: atHead ? .open : .undetermined)
            }
            result[index].questionPresentation = presentation
        }
        return result
    }

    /// Questions answered by a pending input. A locally failed answer
    /// (Retry/Delete) does not count: the agent is still waiting.
    static func answeringIDs(_ pending: [ChatMessage]) -> [String] {
        pending.filter { $0.payload["localState"]?.stringValue != CommandSender.PendingState.failed.rawValue }
            .compactMap(\.answerTo)
    }

    private var windowAtHead: Bool { appState?.messageProvider?.atHead(sessionId) ?? true }

    private var withdrawnQuestions: Set<String> { appState?.messageStore.withdrawnQuestions[sessionId] ?? [] }

    // MARK: - Session + device

    var session: SessionInfo? { appState?.sessionStore.sessions[sessionId] }

    var isDeviceOnline: Bool {
        guard let deviceId = session?.deviceId,
              let device = appState?.deviceStore.devices[deviceId] else { return false }
        return device.online
    }

    /// Keep stale cached history off-screen only while a real head request is
    /// still in flight. `SessionInfo.lastSeq` and the raw window boundaries are
    /// both persistent-spine seqs; `cachedMessages` is merely the renderable
    /// projection, so nonvisual idle/error/lifecycle rows do not affect whether
    /// the raw cache has reached the authoritative Tentacle head.
    var isWaitingForLatestBubble: Bool {
        guard isDeviceOnline else { return false }
        let sessionLoading = appState?.sessionStore.loadingSessions.contains(sessionId) ?? false
        guard sessionLoading else { return false }
        let expectedLastSeq = max(session?.lastSeq ?? 0, sessionLastSeq)
        return ChatEntryLoading.isWaitingForLatest(
            expectedLastSeq: expectedLastSeq,
            windowBottomSeq: windowBottomSeq,
            hasMessages: !filteredMessages.isEmpty,
            sessionLoading: sessionLoading
        )
    }

    // MARK: - Edge state (top/bottom spinners)

    var isLoadingOlder: Bool {
        guard let provider = appState?.messageProvider else { return false }
        return provider.isLoadingOlder(sessionId) || provider.isLoadingOlderDB(sessionId)
    }
    var isFillingTail: Bool { appState?.messageProvider?.isFillingTail(sessionId) ?? false }
    var atHistoryStart: Bool { appState?.messageProvider?.atHistoryStart(sessionId) ?? false }
    var atHead: Bool { appState?.messageProvider?.atHead(sessionId) ?? false }
    var windowTopSeq: Int { appState?.messageStore.windowState(sessionId)?.topSeq ?? 0 }
    var windowBottomSeq: Int { appState?.messageStore.windowState(sessionId)?.bottomSeq ?? 0 }
    var sessionLastSeq: Int { appState?.messageProvider?.tentacleLastKnownSeq(sessionId) ?? 0 }

    // MARK: - Load triggers

    @discardableResult
    func loadOlderIfPossible() -> Bool {
        guard let appState, !atHistoryStart, !isLoadingOlder,
              !(appState.messageProvider?.isLoadingOlderDB(sessionId) ?? false) else { return false }
        Task { [weak self] in
            guard let self, let provider = self.appState?.messageProvider else { return }
            await provider.ensureOlderLoadedAsync(sessionId: self.sessionId)
        }
        return true
    }

    func ensureTailLoaded() {
        guard let appState, !atHead else { return }
        _ = appState.messageProvider?.ensureNewerLoaded(sessionId: sessionId)
    }

    /// Page older RAW messages in from the DB (off-main); reports whether the
    /// window moved. Does NOT recompute turns — the caller does that at rest.
    @discardableResult
    func pageOlderRaw() async -> Bool {
        guard let provider = appState?.messageProvider else { return false }
        let before = windowTopSeq
        _ = await provider.ensureOlderLoadedAsync(sessionId: sessionId)
        return windowTopSeq != before
    }

    @discardableResult
    func pageNewerRaw() -> Bool {
        guard let provider = appState?.messageProvider else { return false }
        let before = windowBottomSeq
        _ = provider.ensureNewerLoaded(sessionId: sessionId)
        return windowBottomSeq != before
    }

    /// Reset the window to the DB tail (jump-to-latest).
    func jumpToHead() {
        appState?.messageProvider?.jumpToHead(sessionId: sessionId)
    }
}
