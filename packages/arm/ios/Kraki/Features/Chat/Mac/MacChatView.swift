#if os(macOS)
import SwiftUI

/// macOS chat surface kept structurally in sync with iOS `ChatView` and
/// `SessionDetailView`: the list extends under a floating glass header (title
/// capsule + mode capsule) and the floating composer owns its own glass.
struct MacChatView: View {
    let sessionId: String
    let viewModel: ChatViewModel
    let entryGeneration: Int
    let onOpenImage: (MacImagePreviewSelection) -> Void
    let onOpenHTMLArtifact: (ContentRef) -> Void

    @Environment(AppState.self) private var appState
    @Environment(\.startingComputerId) private var startingComputerId
    @State private var hasMaterializedLatest = false
    /// "Syncing…" in the title once a catch-up has lasted a moment. (The
    /// connection itself is reported once, in the sidebar header.)
    @State private var showsSyncing = false
    @State private var stepsTarget: StepsTarget?
    /// Height the floating Composer rises above its resting footprint.
    @State private var composerOverlay: CGFloat = 0
    /// Session Info being shown. Rename… opens it with the title being edited;
    /// the flag travels with the presentation, so the first sheet a freshly
    /// mounted chat shows gets it too (a separate @State read only inside the
    /// sheet's content was still false there, review #91).
    @State private var sessionInfo: SessionInfoPresentation?
    @State private var modePickerExpanded = MacChatModePicker.startsExpanded

    init(
        sessionId: String,
        prebuiltViewModel: ChatViewModel,
        entryGeneration: Int = 0,
        onOpenImage: @escaping (MacImagePreviewSelection) -> Void = { _ in },
        onOpenHTMLArtifact: @escaping (ContentRef) -> Void = { _ in }
    ) {
        self.sessionId = sessionId
        self.viewModel = prebuiltViewModel
        self.entryGeneration = entryGeneration
        self.onOpenImage = onOpenImage
        self.onOpenHTMLArtifact = onOpenHTMLArtifact
    }

    private struct StepsTarget: Identifiable {
        let id = UUID()
        let seq: Int
        let live: Bool
    }

    private struct SessionInfoPresentation: Identifiable {
        let id = UUID()
        let startsRenaming: Bool
    }

    private var session: SessionInfo? { viewModel.session }
    private var isDeviceOnline: Bool { viewModel.isDeviceOnline }
    private var providerWaitingForLatest: Bool {
        viewModel.isWaitingForLatestBubble
    }
    private var hasLocalPresentation: Bool {
        !viewModel.displayMessages.isEmpty || liveCardForList(viewModel) != nil || !isDeviceOnline
    }
    private var waitingForLatest: Bool {
        guard viewModel.sessionId == sessionId else { return true }
        // Present a prepared local tail immediately and reconcile a newer relay
        // head in place. Reserve the full-screen gate for a truly empty online
        // Session whose initial head request is still active.
        if hasLocalPresentation { return false }
        return ChatEntryLoading.isEntryGateActive(
            providerWaitingForLatest: providerWaitingForLatest,
            hasMaterializedLatest: hasMaterializedLatest
        )
    }
    private var currentMode: SessionMode {
        appState.sessionStore.sessionModes[sessionId] ?? session?.mode ?? .auto
    }
    /// Always (iPhone does the same): with the computer offline the Composer
    /// stays mounted, says so, and queues the message until it reconnects.
    private var composerVisible: Bool { true }
    private var effectiveBottomInputHeight: CGFloat {
        // The Composer is a floating overlay. Keep one stable base clearance so
        // the last bubble can rest above the input capsule, but never couple
        // Chat geometry to multiline typing, microphone, or streaming height.
        // Those surfaces grow upward over the Chat without moving its viewport;
        // `composerOverlay` only lets the reader scroll covered bubbles into view.
        guard composerVisible else { return 0 }
        return ChatBottomObstruction.composerClearance(
            capsuleHeight: MacComposerMetrics.capsuleHeight,
            bottomPadding: MacComposerMetrics.bottomPadding,
            bubbleBottomPadding: MacChatBubbleLayout.outerV
        )
    }

    /// Persisted window identity only (not the live card), so the spine
    /// projection is recomputed when messages change, not on every token.
    private var windowRevision: Int {
        let window = appState.messageStore.messages[sessionId] ?? []
        let state = appState.messageStore.windows[sessionId]
        var hash = state?.bottomSeq ?? 0
        // The authoritative head (session_list) decides whether the window is
        // at the head — and so whether a trailing question is open.
        hash = hash &* 31 &+ (appState.sessionStore.sessions[sessionId]?.lastSeq ?? 0)
        hash = hash &* 31 &+ (state?.topSeq ?? 0)
        hash = hash &* 31 &+ window.count
        hash = hash &* 31 &+ (window.first?.seq ?? 0)
        hash = hash &* 31 &+ (window.last?.seq ?? 0)
        hash = hash &* 31 &+ (window.last?.type.hashValue ?? 0)
        hash = hash &* 31 &+ (window.last?.content?.hashValue ?? 0)
        return hash
    }

    /// Inputs of `ChatViewModel.refreshMessageCache()` — the persisted window
    /// and the pending inputs. Not the live card: the card is passed to the
    /// list separately, and hashing its text here re-projected the whole
    /// spine and re-rendered the chat a second time on every streaming delta.
    private var spineRevision: Int {
        // Read the observable store DIRECTLY. Going through
        // MessageProvider.currentWindow() hides the dependency behind a
        // non-observable façade, so Swift Observation may never invalidate the
        // view when an async replay batch materialises the window.
        let window = appState.messageStore.messages[sessionId] ?? []
        let state = appState.messageStore.windows[sessionId]
        var hash = state?.bottomSeq ?? 0
        hash = hash &* 31 &+ (state?.topSeq ?? 0)
        hash = hash &* 31 &+ window.count
        hash = hash &* 31 &+ (window.last?.seq ?? 0)
        hash = hash &* 31 &+ (window.last?.type.hashValue ?? 0)
        hash = hash &* 31 &+ (window.last?.content?.hashValue ?? 0)
        hash = hash &* 31 &+ (appState.commandSender?.outbox[sessionId]?.count ?? 0)
        hash = hash &* 31 &+ viewModel.pendingSignature.hashValue
        return hash
    }

    var body: some View {
        let _ = appState.messageStore.messages[sessionId]?.count
        let _ = appState.messageStore.windows[sessionId]
        let _ = viewModel.sessionLastSeq
        let _ = viewModel.windowBottomSeq
        let _ = viewModel.card
        let _ = viewModel.runtimeStatus

        ZStack {
            Color.surfacePrimary.ignoresSafeArea()
            // Keep the production AppKit list mounted across Session
            // navigation. Replacing this branch with ProgressView destroys
            // the scroll view, cell pool and CoreText objects, turning every
            // Session switch into an avoidable cold start.
            chatList(viewModel)
                .opacity(waitingForLatest ? 0 : 1)
                .allowsHitTesting(!waitingForLatest)
            if !waitingForLatest {
                chatEdgeFades
            }
            if !waitingForLatest,
               viewModel.displayMessages.isEmpty,
               liveCardForList(viewModel) == nil {
                emptyConversationState(viewModel)
            }
            if waitingForLatest {
                ProgressView()
                    .controlSize(.large)
                    .accessibilityLabel("Loading latest messages")
            }
        }
        .overlay(alignment: .topTrailing) {
            if !waitingForLatest { chatTopControls }
        }
        .overlay(alignment: .bottom) {
            if !waitingForLatest, composerVisible {
                bottomInputArea
            }
        }
        .background(Color.surfacePrimary)
        .task {
            MacMarkdown.prewarmSyntaxHighlighter()
        }
        .task(id: viewModel.isCatchingUp) {
            guard viewModel.isCatchingUp else { showsSyncing = false; return }
            try? await Task.sleep(for: .seconds(1))
            if !Task.isCancelled, viewModel.isCatchingUp { showsSyncing = true }
        }
        .onChange(of: entryGeneration, initial: true) { _, _ in
            hasMaterializedLatest = hasLocalPresentation || !providerWaitingForLatest
            stepsTarget = nil
        }
        .onChange(of: appState.messageStore.messages[sessionId]?.count ?? 0) { _, _ in
            viewModel.refreshMessageCache()
        }
        .onChange(of: appState.messageStore.windows[sessionId]?.bottomSeq ?? 0) { _, _ in
            viewModel.refreshMessageCache()
        }
        .onChange(of: spineRevision) { _, _ in
            viewModel.refreshMessageCache()
        }
        .onChange(of: providerWaitingForLatest, initial: true) { _, waiting in
            if !waiting { hasMaterializedLatest = true }
        }
        .onReceive(NotificationCenter.default.publisher(for: .macOpenSessionInfo)) { note in
            // From the menu (current chat) or a session row's Rename… (that one).
            if let target = note.userInfo?["sessionId"] as? String, target != sessionId { return }
            _ = MacSessionInfoRequest.take(sessionId)
            sessionInfo = SessionInfoPresentation(startsRenaming: true)
        }
        .onChange(of: sessionId, initial: true) { _, id in
            if MacSessionInfoRequest.take(id) {
                sessionInfo = SessionInfoPresentation(startsRenaming: true)
            }
        }
        #if DEBUG
        .onReceive(NotificationCenter.default.publisher(for: .macNativeAutomationAction)) { note in
            guard MacAutomationDriver.shared.enabled,
                  (note.userInfo?["sessionId"] as? String ?? sessionId) == sessionId,
                  let actionName = note.userInfo?["action"] as? String else { return }
            switch actionName {
            case "permission":
                guard let action = viewModel.card?.action,
                      let permissionId = action.permissionId,
                      let decision = note.userInfo?["decision"] as? String else { return }
                resolveLivePermission(permissionId, toolName: action.toolName, decision)
            case "answer":
                guard let questionId = viewModel.questions.last?.id else { return }
                answerQuestion(questionId, note.userInfo?["text"] as? String ?? "")
            case "steps":
                let requestedSeq = note.userInfo?["seq"] as? Int
                let fallbackSeq = viewModel.cachedMessages.last(where: { $0.steps ?? 0 > 0 })?.seq
                guard let seq = requestedSeq ?? fallbackSeq, seq > 0 else { return }
                stepsTarget = StepsTarget(seq: seq, live: viewModel.card != nil)
                viewModel.requestSteps(forBubbleSeq: seq)
            case "info":
                sessionInfo = SessionInfoPresentation(startsRenaming: false)
            case "jumpLatest":
                reanchorNewest(viewModel)
            case "pageOlder":
                viewModel.loadOlderIfPossible()
            case "toggleModePicker":
                withAnimation { modePickerExpanded.toggle() }
            default:
                break
            }
        }
        #endif
        .sheet(item: $stepsTarget, onDismiss: {
            #if DEBUG
            MacAutomationDriver.shared.clearPresentedSteps()
            #endif
        }) { target in
            MacStepsView(
                sessionId: sessionId,
                targetSeq: target.seq,
                live: target.live,
                agent: session?.agent ?? "claude",
                store: appState.messageStore
            )
            .environment(appState)
        }
        .sheet(item: $sessionInfo) { presentation in
            if let session {
                MacSessionInfoSheet(session: session, startsRenaming: presentation.startsRenaming)
                    .environment(appState)
            }
        }
    }

    private var chatEdgeFades: some View {
        VStack(spacing: 0) {
            MacChatTopEdgeFade()
                .frame(height: MacChatHeaderMetrics.height + 56)
            Spacer(minLength: 0)
            Rectangle()
                .fill(.bar)
                .opacity(0.30)
                .mask(
                    LinearGradient(
                        stops: [
                            .init(color: .clear, location: 0),
                            .init(color: .black.opacity(0.58), location: 0.62),
                            .init(color: .black, location: 1),
                        ],
                        startPoint: .top,
                        endPoint: .bottom
                    )
                )
                .clipShape(RoundedRectangle(cornerRadius: 22, style: .continuous))
                .padding(.horizontal, 18)
                .frame(height: 88)
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }

    /// Title capsule (hugs its text; click opens Session info) centered in
    /// the pane, mode capsule at the trailing edge. Expanding the mode picker
    /// hides the title so the segments never overlap it.
    private var chatTopControls: some View {
        ZStack {
            if let session, !modePickerExpanded {
                // "Connecting…" with its spinner while the relay link is
                // down for a moment (also a cold start), as on iPhone and web.
                let status = appState.conversationTitleStatus(syncing: showsSyncing)
                Button {
                    sessionInfo = SessionInfoPresentation(startsRenaming: false)
                } label: {
                    HStack(spacing: 6) {
                        if appState.showsReconnecting { PresenceSpinner(size: 11, color: Color.textSecondary) }
                        Text(status ?? session.displayTitle)
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(status != nil ? Color.textSecondary : Color.textTitle)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }
                    .padding(.horizontal, 15)
                    .frame(height: MacChatHeaderMetrics.controlHeight)
                    .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .modifier(MacGlassCapsule())
                .frame(maxWidth: 460)
                .padding(.horizontal, 150)
                .accessibilityAddTraits(.isHeader)
                .help(MacControlHelp.title(session.displayTitle))
                .accessibilityIdentifier("mac.chat.title")
                .transition(.opacity)
            }

            HStack {
                Spacer(minLength: 0)
                MacChatModePicker(
                    currentMode: currentMode,
                    expanded: $modePickerExpanded,
                    onSelect: { mode in
                        appState.commandSender?.setSessionMode(sessionId: sessionId, mode: mode)
                    }
                )
            }
        }
        .frame(height: MacChatHeaderMetrics.controlHeight)
        .padding(.top, MacChatHeaderMetrics.topPadding)
        .padding(.horizontal, 14)
        .animation(.easeInOut(duration: 0.18), value: modePickerExpanded)
    }

    @ViewBuilder
    private func glassControlBackground<S: Shape>(_ shape: S) -> some View {
        if #available(macOS 26.0, *) {
            Color.clear.glassEffect(.regular, in: shape)
        } else {
            shape
                .fill(.ultraThinMaterial)
                .overlay(shape.stroke(Color.white.opacity(0.12), lineWidth: 0.5))
        }
    }

    private func chatList(_ viewModel: ChatViewModel) -> some View {
        GeometryReader { geometry in
            MacChatListRepresentable(
                sessionId: viewModel.sessionId,
                agent: session?.agent ?? "claude",
                messageStore: appState.messageStore,
                attachmentStore: appState.attachmentStore,
                documentWidth: geometry.size.width,
                messages: viewModel.displayMessages(spineRevision: windowRevision),
                liveCard: liveCardForList(viewModel),
                liveTraceSeq: viewModel.liveTraceSeq ?? 0,
                liveSteps: viewModel.lastUserStepsHint,
                sessionMode: currentMode,
                entryGeneration: entryGeneration,
                unreadEntryBoundary: appState.sessionStore.entryUnreadBoundaries[viewModel.sessionId],
                unreadEntryHadGap: appState.sessionStore.entryUnreadGaps.contains(viewModel.sessionId),
                bottomContentInset: effectiveBottomInputHeight,
                composerOverlayInset: composerOverlay,
                isLoadingOlder: viewModel.isLoadingOlder,
                isLoadingNewer: viewModel.isFillingTail,
                hasNewerLocalRows: viewModel.hasNewerLocalRows,
                atOldest: viewModel.atHistoryStart,
                atNewest: viewModel.atHead,
                onJumpToLatest: {
                    reanchorNewest(viewModel)
                },
                onRequestLatestTail: {
                    reanchorNewest(viewModel)
                },
                onLoadOlder: { viewModel.loadOlderIfPossible() },
                onLoadNewer: {
                    if viewModel.pageNewerRaw() {
                        viewModel.refreshMessageCache()
                    }
                },
                onOpenSteps: { seq, live in
                    guard seq > 0 else { return }
                    stepsTarget = StepsTarget(seq: seq, live: live)
                    viewModel.requestSteps(forBubbleSeq: seq)
                },
                onResolvePermission: resolveLivePermission,
                onAnswerQuestion: answerQuestion,
                onPendingAction: handlePendingAction,
                onOpenImage: onOpenImage,
                onOpenHTMLArtifact: onOpenHTMLArtifact
            )
        }
    }

    private var bottomInputArea: some View {
        VStack(spacing: 8) {
            if viewModel.isCompacting {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text("Compacting context…")
                        .font(.system(size: 13, weight: .medium))
                        .foregroundStyle(Color.textSecondary)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 8)
                .background(.thinMaterial, in: Capsule())
                .accessibilityElement(children: .combine)
                .accessibilityLabel("Compacting context")
            }
            MacChatComposer(
                sessionId: sessionId,
                pendingPermission: viewModel.permissions.first,
                pendingQuestion: viewModel.questions.last,
                isCompacting: viewModel.isCompacting,
                hasLiveCard: viewModel.card != nil
            )
            .reportsComposerOverlay(resting: MacComposerMetrics.verticalPadding + MacComposerMetrics.capsuleHeight + MacComposerMetrics.bottomPadding, into: $composerOverlay)
        }
    }

    /// The empty conversation blames the computer only when it is known to
    /// be offline: not before this launch's first sign-in, not this Mac while
    /// its service starts (as the composer hint).
    static func emptyConversationSaysOffline(_ presence: DevicePresence?, deviceOnline: Bool) -> Bool {
        presence?.isKnownOffline ?? !deviceOnline
    }

    private func emptyConversationState(_ viewModel: ChatViewModel) -> some View {
        let offline = Self.emptyConversationSaysOffline(
            session.map { appState.devicePresence($0.deviceId, startingComputerId: startingComputerId) },
            deviceOnline: viewModel.isDeviceOnline)
        return VStack(spacing: 10) {
            Image(systemName: offline ? "wifi.slash" : "bubble.left")
                .font(.system(size: 28, weight: .light))
                .foregroundStyle(Color.textMuted)
            Text("No conversation messages")
                .font(.system(size: 14, weight: .semibold))
                .foregroundStyle(Color.textTitle)
            Text(
                offline
                    ? String(localized: "The session device is offline and no cached conversation is available.")
                    : String(localized: "This session has no messages to display yet.")
            )
            .font(.system(size: 12))
            .foregroundStyle(Color.textSecondary)
            .multilineTextAlignment(.center)
            .frame(maxWidth: 360)
        }
        .padding(.horizontal, 24)
        .accessibilityElement(children: .combine)
    }

    private func reanchorNewest(_ viewModel: ChatViewModel) {
        let head = viewModel.sessionLastSeq
        let bottom = viewModel.windowBottomSeq
        let gap = head - bottom
        if bottom > 0, head > 0, gap <= 2_000 {
            var pages = 0
            while viewModel.windowBottomSeq < head, pages < 12 {
                guard viewModel.pageNewerRaw() else { break }
                pages += 1
            }
            // The page cap stopped the slide short of rows this device already
            // has: reload the tail, or ↓ and a send stop mid-history (K-016).
            if viewModel.hasNewerLocalRows { viewModel.jumpToHead() }
        } else {
            viewModel.jumpToHead()
        }
        viewModel.refreshMessageCache()
    }

    private func liveCardForList(_ viewModel: ChatViewModel) -> MessageStore.SessionCard? {
        guard let card = viewModel.card else { return nil }
        return !card.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || card.action != nil
            ? card
            : nil
    }

    private func resolveLivePermission(_ permissionId: String, toolName: String?, _ decision: String) {
        switch decision {
        case "approve":
            appState.commandSender?.approve(sessionId: sessionId, permissionId: permissionId)
        case "deny":
            appState.commandSender?.deny(sessionId: sessionId, permissionId: permissionId)
        default:
            break
        }
    }

    /// Failed optimistic input: retry, pull back into the composer, or drop.
    private func handlePendingAction(_ clientId: String, _ action: MacPendingAction) {
        guard let sender = appState.commandSender else { return }
        switch action {
        case .retry:
            _ = sender.retryPending(sessionId: sessionId, clientId: clientId)
        case .sendOriginal:
            _ = sender.dispatchStagedInput(sessionId: sessionId, clientId: clientId,
                                           text: sender.originalText(sessionId: sessionId, clientId: clientId) ?? "")
        case .edit:
            // The mounted composer owns attachments; it must accept the whole
            // message before removing the optimistic bubble.
            NotificationCenter.default.post(name: .krakiVoiceEditRequested, object: nil,
                                            userInfo: ["sessionId": sessionId, "clientId": clientId])
        case .delete:
            _ = sender.discardPending(sessionId: sessionId, clientId: clientId)
        }
    }

    private func answerQuestion(_ questionId: String, _ answer: String) {
        #if KRAKI_DIAG
        KrakiDiag.withAnswerInteraction(session: sessionId, question: questionId, origin: "mac_choice") {
            appState.commandSender?.answer(sessionId: sessionId, questionId: questionId, answer: answer)
        }
        #else
        appState.commandSender?.answer(
            sessionId: sessionId,
            questionId: questionId,
            answer: answer
        )
        #endif
        // Picking a choice is sending a message: return to the newest edge.
        NotificationCenter.default.post(name: .krakiComposerSubmitted, object: nil,
                                        userInfo: ["sessionId": sessionId])
    }
}
#endif
