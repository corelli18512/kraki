#if os(iOS)
import SwiftUI

/// TRACE-axis history for one concluded spine bubble. This view deliberately
/// lives outside the bubble: opening it lazily pulls `turn_trace_batch`, while
/// the chat list remains a flat sequence of persisted messages.
struct StepsSheetView: View {
    let sessionId: String
    /// The trace target seq: a concluded turn's concluding bubble seq, or — for
    /// an in-progress (`live`) turn — the leading `user_message` seq. The
    /// tentacle resolves either to the same turn (greatest user_message ≤ seq).
    let targetSeq: Int
    /// In-progress turn: force a fresh trace pull on every open so the running
    /// steps stay current (mirrors web's `live=true`).
    var live: Bool = false
    let agent: String
    let store: MessageStore

    @Environment(AppState.self) private var appState
    /// Subagent pages pushed on top of the turn's Steps (dispatch toolCallIds).
    @State private var subagentPath: [String] = []
    /// No trace arrived within `StepsLoadPhase.timeout` of the last request.
    @State private var loadTimedOut = false
    /// Bumped by Retry: restarts the timeout.
    @State private var loadAttempt = 0

    private var loadedSteps: [ChatMessage]? {
        store.turnSteps(sessionId, bubbleSeq: targetSeq)
    }
    private var steps: [ChatMessage] {
        loadedSteps ?? []
    }

    /// TRACE is pull-based rather than broadcast live. Refresh only at semantic
    /// action boundaries (tool start/complete, prompt open/resolve, terminal),
    /// never from the narration draft — otherwise every streamed token would
    /// issue another trace request.
    private var liveActionKey: String? {
        StepsLiveSync.actionKey(store.cards[sessionId]?.action)
    }

    /// Count alone is insufficient: tool_start is merged in place into
    /// tool_complete, so the visible row can change while the count stays flat.
    private var mergedStepsSignature: String {
        StepsLiveSync.stepsSignature(mergedSteps)
    }

    var body: some View {
        NavigationStack(path: $subagentPath) {
            ScrollViewReader { proxy in
                Group {
                    switch StepsLoadPhase.of(loadedSteps, live: live, timedOut: loadTimedOut) {
                    case .loading:
                        VStack(spacing: 10) {
                            ProgressView()
                            Text("Loading steps…")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                    case .failed:
                        ContentUnavailableView {
                            Label("Couldn't load steps", systemImage: "exclamationmark.triangle")
                        } description: {
                            Text("Steps come from your computer. Check that it is online, then try again.")
                        } actions: {
                            Button("Try again", action: retryLoad)
                        }
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                    case .empty:
                        ContentUnavailableView(
                            "No steps recorded",
                            systemImage: "checkmark.circle",
                            description: Text("This turn completed without a recorded tool trace.")
                        )
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                    case .loaded:
                        ScrollView {
                            LazyVStack(alignment: .leading, spacing: 12) {
                                // Trace entries are off-spine (seq=0) so their
                                // ChatMessage.id collides on "session:0". Use the
                                // array offset as ForEach identity — without this,
                                // SwiftUI collapses every step into a single row.
                                ForEach(Array(SubagentSteps.steps(mergedSteps, under: nil).enumerated()), id: \.offset) { _, step in
                                    if SubagentSteps.isSubagentStep(mergedSteps, step) {
                                        SubagentCardRow(message: step, merged: mergedSteps) { subagentPath.append($0) }
                                    } else {
                                        stepView(step)
                                    }
                                }
                                Color.clear
                                    .frame(height: 1)
                                    .id(StepsLiveSync.bottomID)
                            }
                            .padding(16)
                        }
                    }
                }
                .onAppear {
                    // Cached/concluded traces open at their newest step. Yield
                    // one layout pass so the LazyVStack has installed the bottom
                    // sentinel before asking the reader to reveal it.
                    scrollToLatest(proxy, animated: false)
                    refreshLiveTrace()
                }
                .onChange(of: mergedStepsSignature) { oldValue, newValue in
                    guard !newValue.isEmpty else { return }
                    // Live Steps are a tailing view: every new row, and every
                    // in-place start→complete replacement, stays attached to the
                    // bottom. A concluded trace only needs its initial position.
                    if live || oldValue.isEmpty {
                        scrollToLatest(proxy, animated: live && !oldValue.isEmpty)
                    }
                }
                .onChange(of: liveActionKey) { oldValue, newValue in
                    guard live, oldValue != newValue else { return }
                    refreshLiveTrace()
                }
                .task(id: loadAttempt) {
                    loadTimedOut = false
                    try? await Task.sleep(for: StepsLoadPhase.timeout)
                    if !Task.isCancelled, loadedSteps == nil { loadTimedOut = true }
                }
            }
            .navigationTitle("Steps")
            .navigationBarTitleDisplayMode(.inline)
            .navigationDestination(for: String.self) { id in
                SubagentPageView(
                    sessionId: sessionId,
                    dispatchId: id,
                    merged: mergedSteps,
                    onOpen: { subagentPath.append($0) },
                    stepView: { stepView($0) }
                )
                .navigationTitle(mergedSteps.first { $0.toolCallId == id }.flatMap { SubagentSteps.info(of: $0)?.name } ?? String(localized: "Subagent"))
                .navigationBarTitleDisplayMode(.inline)
                .background(Color.surfacePrimary)
            }
        }
    }

    private func retryLoad() {
        if let provider = appState.messageProvider {
            provider.invalidateTurnTrace(sessionId: sessionId, bubbleSeq: targetSeq)
            provider.requestTurnTrace(sessionId: sessionId, bubbleSeq: targetSeq)
        }
        loadAttempt += 1
    }

    private func refreshLiveTrace() {
        guard live, let provider = appState.messageProvider else { return }
        provider.invalidateTurnTrace(sessionId: sessionId, bubbleSeq: targetSeq)
        provider.requestTurnTrace(sessionId: sessionId, bubbleSeq: targetSeq)
    }

    private func scrollToLatest(_ proxy: ScrollViewProxy, animated: Bool) {
        guard !mergedSteps.isEmpty else { return }
        Task { @MainActor in
            await Task.yield()
            if animated {
                withAnimation(.easeOut(duration: 0.2)) {
                    proxy.scrollTo(StepsLiveSync.bottomID, anchor: .bottom)
                }
            } else {
                proxy.scrollTo(StepsLiveSync.bottomID, anchor: .bottom)
            }
        }
    }

    /// Collapse matching tool_start/tool_complete entries into the terminal
    /// entry (a later completion of the same call wins), matching the web
    /// StepsList contract; subagent steps keep their dispatch link.
    private var mergedSteps: [ChatMessage] {
        SubagentSteps.merge(steps)
    }

    @ViewBuilder
    private func stepView(_ message: ChatMessage) -> some View {
        switch message.type {
        case "tool_start", "tool_complete":
            ToolActivityView(
                type: message.type == "tool_start" ? .start : .complete,
                toolName: message.toolName ?? String(localized: "tool"),
                headline: message.headline,
                argsRef: message.argsRef,
                resultRef: message.resultRef,
                inlineArgs: message.args,
                sessionId: sessionId,
                success: message.payload["success"]?.boolValue,
                cancelled: message.cancelled,
                timing: message.payload
            )
        case "agent_message", "agent_narration":
            if let content = message.content, !content.isEmpty {
                Text(content)
                    .font(.subheadline)
                    .foregroundStyle(Color.textSecondary)
                    .textSelection(.enabled)
            }
        case "error":
            Label(ErrorStep.text(message), systemImage: "exclamationmark.triangle")
                .font(.subheadline)
                .foregroundStyle(.red)
                .textSelection(.enabled)
        case "permission":
            VStack(alignment: .leading, spacing: 3) {
                Label(PermissionStep.title(message), systemImage: "lock")
                    .foregroundStyle(.secondary)
                if let outcome = PermissionStep.outcome(message) {
                    Text(outcome)
                        .foregroundStyle(PermissionStep.isDenied(message) ? Color.red : Color(hex: 0x34D399))
                        .padding(.leading, 26)
                        .textSelection(.enabled)
                }
            }
            .font(.subheadline)
        default:
            if let content = message.content, !content.isEmpty {
                Text(content)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .textSelection(.enabled)
            }
        }
    }
}

/// What the Steps sheet shows for a trace that has not (or not fully) arrived
/// (K-015): a request that is never answered (relay down, computer offline,
/// reply lost) ends in an error with Retry, and a concluded turn whose trace is
/// empty says so, instead of "Loading steps…" forever.
enum StepsLoadPhase: Equatable {
    case loading, failed, empty, loaded

    /// Longer than the request ledger's in-flight window, so Retry sends anew.
    static let timeout: Duration = .seconds(15)

    static func of(_ steps: [ChatMessage]?, live: Bool, timedOut: Bool) -> StepsLoadPhase {
        guard let steps else { return timedOut ? .failed : .loading }
        if !steps.isEmpty { return .loaded }
        // A running turn may simply have no steps yet.
        return live ? .loading : .empty
    }
}

/// Pure synchronization keys shared by the live Steps view and its tests.
/// Keeping these independent from SwiftUI makes the important contract clear:
/// draft tokens do not refresh TRACE; semantic action/row transitions do.
enum StepsLiveSync {
    static let bottomID = "__steps_bottom__"

    static func actionKey(_ action: ChatMessage?) -> String? {
        guard let action else { return nil }
        switch action.type {
        case "tool_start", "tool_complete":
            return "\(action.type):\(action.toolCallId ?? action.headline ?? action.toolName ?? "tool")"
        case "tool_batch":
            return "tool_batch:\(action.payload["running"]?.intValue ?? 0)"
        case "permission":
            let state = action.cancelled ? "cancelled" : action.payload["decision"]?.stringValue ?? "pending"
            return "permission:\(action.permissionId ?? "unknown"):\(state)"
        case "user_abort":
            return "user_abort:\(action.payload["abortedAt"]?.stringValue ?? "")"
        case "failed":
            return "failed:\(action.payload["failedAt"]?.stringValue ?? ""):\(action.payload["code"]?.stringValue ?? "")"
        default:
            return nil
        }
    }

    static func stepsSignature(_ steps: [ChatMessage]) -> String {
        steps.map { step in
            [
                step.type,
                step.toolCallId ?? "",
                step.toolName ?? "",
                step.headline ?? "",
                step.content ?? "",
                step.result ?? "",
                step.payload["success"]?.boolValue.map(String.init) ?? "",
                step.cancelled ? "cancelled" : "",
                step.payload["decision"]?.stringValue ?? "",
            ].joined(separator: "|")
        }.joined(separator: "\u{1F}")
    }
}
#endif
