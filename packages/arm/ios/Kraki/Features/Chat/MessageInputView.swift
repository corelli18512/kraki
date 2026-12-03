#if os(iOS)
/// MessageInputView — Floating bottom input.
///
/// One glass capsule: [image / thumbnail] text [ⓧ] [mic] [send | stop].
/// It grows upward with multi-line text. Tapping the mic expands the same
/// capsule into two rows — a live transcript above [Cancel] level/time
/// [Edit] (the send circle stays beside the capsule) — and collapses back
/// when dictation ends.
///
/// Voice ↑ sends at once as an optimistic bubble that is corrected in place
/// and transmitted when correction completes (see IOSVoiceComposer).
/// Session mode is chosen in the chat header, not on the composer.

import SwiftUI
import PhotosUI

enum MessageComposerIntent: Equatable {
    case prompt
    case steer
    case answerQuestion
    case denyPermission
}

enum MessageComposerPolicy {
    static func intent(isBusy: Bool, hasPermission: Bool, hasQuestion: Bool) -> MessageComposerIntent {
        if hasPermission { return .denyPermission }
        if hasQuestion { return .answerQuestion }
        return isBusy ? .steer : .prompt
    }

    /// Whether a submission takes the staged image. Images are attached only
    /// while the agent is idle, so they go with a prompt (or an answer the
    /// agent takes images in); a steer or a deny reason leaves the image
    /// staged for the next prompt.
    static func carriesImage(_ intent: MessageComposerIntent, agent: String?) -> Bool {
        switch intent {
        case .prompt: return true
        case .answerQuestion: return ComposerAnswerImages.allowed(agent: agent)
        case .steer, .denyPermission: return false
        }
    }

    /// Send becomes Stop as soon as the field empties while the agent runs:
    /// a second tap this soon after a submission is a double tap on Send,
    /// not a Stop.
    static let stopGraceAfterSubmit: TimeInterval = 0.6
    static func acceptsStop(lastSubmitAt: Date?, now: Date = Date()) -> Bool {
        guard let lastSubmitAt else { return true }
        return now.timeIntervalSince(lastSubmitAt) >= stopGraceAfterSubmit
    }
}

enum IOSComposerMetrics {
    /// One-line capsule height (buttons keep >= 44pt touch targets).
    static let height: CGFloat = 48
    /// Capsule spacing to the keyboard / home-indicator safe-area edge.
    static let verticalPadding: CGFloat = 6
    /// Primary (send / stop) circle — same as the chat's jump controls.
    static let control: CGFloat = 44
    /// Gap between the capsule and the primary button, and between stacked
    /// round controls (matches the jump controls' spacing).
    static let controlGap: CGFloat = 8
    /// Gap between the send circle and the ↓/↑ control above it (8 pt + 1 pt
    /// to balance the bordered glass controls against the solid circle).
    static let stackGap: CGFloat = 9
    /// Dictation box: its top lines up with the top of the round control
    /// stacked above the send circle (send is centred on the one-line row).
    static let recordingMinHeight: CGFloat = (height - control) / 2 + control + stackGap + control
    /// Stop: a deep red that stays calm in Dark Mode.
    static let stopRed = Color(UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(red: 0.62, green: 0.17, blue: 0.17, alpha: 1)
            : UIColor(red: 0.78, green: 0.16, blue: 0.16, alpha: 1)
    })
}

struct MessageInputView: View {
    let sessionId: String
    var pendingPermission: PendingPermission? = nil
    var pendingQuestion: PendingQuestion? = nil
    var isCompacting: Bool = false
    var hasLiveCard: Bool = false

    @Environment(AppState.self) private var appState
    @State private var selectedPhoto: PhotosPickerItem?
    /// Surfaces image-attach failures (too large after compression,
    /// unsupported format, etc.) so the user sees that the picker
    /// didn't silently swallow their selection.
    @State private var imageAttachError: String?
    /// Transient "couldn't send" hint. The draft is kept so nothing is lost.
    @State private var submitFailure: String?
    @State private var submitFailureTask: Task<Void, Never>?
    @State private var awaitingActive = false
    @State private var abortPending = false
    /// What the draft was started for (see ComposerDraftTarget).
    @State private var draftTarget: ComposerDraftTarget?
    /// When the composer last submitted (see `MessageComposerPolicy.acceptsStop`).
    @State private var lastSubmitAt: Date?
    /// When a hardware Shift/Option/Control-Return was pressed: the newline
    /// it types next is text (see `isLiteralNewlineFresh`).
    @State private var literalNewlineKeyAt: Date?
    /// The draft with the newline a Return typed but did not send, until the
    /// field has been given it (see `dropReturnNewline`).
    @State private var unsentReturn = UnsentReturnNewline()
    @State private var showVoiceConsent = false
    @State private var textSelection: TextSelection?
    @State private var selectionText = ""
    @State private var programmaticVoiceFocus = false
    /// Widths of the text field / transcript, so the height their text will
    /// take is known in the same update as the text (growth eases).
    @State private var textFieldWidth: CGFloat = 0
    /// Width of the resting box (constant while typing).
    @State private var restingWidth: CGFloat = 0
    private static let micWidth: CGFloat = 44
    private static let clearWidth: CGFloat = 30

    /// Any draft, whitespace included, can be cleared.
    private var showsClear: Bool { !text.isEmpty || hasImage || preparingImage }

    /// Multi-line drafts use two rows: the text spans the box, the controls
    /// sit in a row below. Decided from the one-row width only, so it
    /// switches once at the wrap and never flickers back.
    private var stacksRows: Bool {
        guard hasText, restingWidth > 1 else { return false }
        let oneRowText = restingWidth - 48 - (showsClear ? Self.clearWidth : 0)
            - (canShowVoiceToggle ? Self.micWidth : 0) - 6
        // Only "more than one line" matters: capped at two lines, a huge draft
        // is never measured in full.
        return IOSComposerTextMetrics.height(text, width: oneRowText, maxHeight: IOSComposerTextMetrics.lineHeight * 2)
            > IOSComposerTextMetrics.lineHeight + 0.5
    }
    @State private var transcriptWidth: CGFloat = 0
    @State private var transcriptEdges = IOSScrollEdges()
    @FocusState private var isFocused: Bool

    private static let inputBoxHeight: CGFloat = IOSComposerMetrics.height
    private var sessionStore: SessionStore { appState.sessionStore }
    private var session: SessionInfo? { sessionStore.sessions[sessionId] }
    private var sessionActive: Bool {
        session?.state == .active || session?.state == .compacting
    }
    private var text: String { sessionStore.drafts[sessionId] ?? "" }
    /// Kept per Session in the store (like the draft), so it survives
    /// navigating away from the Session and back.
    private var stagedImage: StagedComposerImage? { sessionStore.stagedImages[sessionId] }
    private var isBusy: Bool { sessionActive || isCompacting || awaitingActive }
    private var isIdle: Bool { !isBusy }
    private var isStructuredResponse: Bool { pendingPermission != nil || pendingQuestion != nil }
    private var submissionIntent: MessageComposerIntent {
        MessageComposerPolicy.intent(
            isBusy: isBusy,
            hasPermission: pendingPermission != nil,
            hasQuestion: pendingQuestion != nil
        )
    }
    private var hasText: Bool { !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    private var hasImage: Bool { stagedImage != nil }
    /// A picked photo still loading (or a large GIF being fitted): shown
    /// loading, Send waits for it (`loadPhoto`).
    private var preparingImage: Bool { sessionStore.isPreparingImage(sessionId) }
    private var liveTarget: ComposerDraftTarget {
        ComposerDraftTarget(permissionID: pendingPermission?.id, questionID: pendingQuestion?.id)
    }
    private var drafting: Bool { hasText || hasImage || isRecordingHere }
    /// The staged image goes with this submission.
    private var submissionCarriesImage: Bool {
        MessageComposerPolicy.carriesImage(submissionIntent, agent: session?.agent)
    }
    private var voiceController: KrakiVoiceInputController { appState.voiceInputController }
    private var voice: IOSVoiceComposer { appState.iosVoiceComposer }
    private var isRecordingHere: Bool { voice.isRecording(in: sessionId) }
    /// A sent voice message of this session is still being corrected. Typed
    /// sends wait for it so messages reach the agent in order.
    private var voiceSendPending: Bool {
        guard voice.sessionID == sessionId, let phase = voice.operation?.phase else { return false }
        if case .staged = phase { return true }
        return false
    }
    private var canSend: Bool {
        guard !isRecordingHere, !voiceSendPending, !preparingImage else { return false }
        if submissionIntent == .answerQuestion {
            return ComposerAnswerImages.canSubmit(hasText: hasText, hasImage: hasImage, agent: session?.agent)
        }
        return isStructuredResponse ? hasText : (hasText || (hasImage && submissionCarriesImage))
    }
    private var canAttachImage: Bool {
        ComposerAnswerImages.canAttach(isIdle: isIdle, answeringQuestion: submissionIntent == .answerQuestion,
                                       agent: session?.agent)
    }
    /// Agent running and nothing typed: the primary button stops the turn.
    /// As soon as there is something to send it becomes Send (steer). A
    /// staged image alone is not: a steer does not take it.
    private var showsStop: Bool { canShowAbort && !hasText && !(hasImage && submissionCarriesImage) }
    private var canShowAbort: Bool { sessionActive || isCompacting || hasLiveCard }

    /// True when we can actually deliver a message right now —
    /// tentacle is online AND the relay channel is up. Drives the
    /// send button's enabled state.
    /// Typing/voice/image picker remain fully functional regardless
    /// so the user can compose a message in advance.
    private var isDeviceReachable: Bool {
        guard let deviceId = session?.deviceId,
              let device = appState.deviceStore.devices[deviceId] else { return false }
        // A sub-second foreground reconnect must not dim the controls.
        return device.online && !appState.showsReconnecting
    }

    /// The transient "couldn't send" hint above the input row. A computer
    /// that is offline is shown by the chat (`IOSComposerOfflineNotice`, part
    /// of the reserved bottom footprint); reconnecting is silent here (the
    /// title says "Connecting…") and input queues until it is back.
    private var unreachableHint: String? { submitFailure }

    /// Voice transcription is available anywhere this composer accepts text,
    /// including active-turn steering and structured responses.
    private var canShowVoiceToggle: Bool {
        VoiceComposerAccessPolicy.isVisible(
            capabilityAvailable: appState.voiceCapability != nil
        )
    }
    private var canStartVoice: Bool {
        VoiceComposerAccessPolicy.canStart(
            capabilityAvailable: appState.voiceCapability != nil,
            // A correction still flowing into this draft may be superseded.
            voiceControllerBusy: voiceController.isBusy
                && !(voice.sessionID == sessionId && voice.operation?.phase == .toDraft)
        )
    }

    private var isVoiceFailure: Bool {
        voiceController.hasFailure(for: sessionId)
    }

    var body: some View {
        composeCard
            .alert(VoiceConsent.title, isPresented: $showVoiceConsent) {
                Button(VoiceConsent.continueButton) {
                    VoiceConsent.grant()
                    startVoice()
                }
                Button("Cancel", role: .cancel) {}
            } message: {
                Text(VoiceConsent.message)
            }
            .overlay(alignment: .top) {
                // Transient "couldn't send" pill a few points above the input
                // row, low-key tertiary text so it informs without alarming.
                unreachableHintPill
                    .offset(y: -28)
                    .allowsHitTesting(false)
            }
            .task(id: sessionId) {
                if let owner = voice.sessionID, owner != sessionId { voice.depart(sessionID: owner) }
                textSelection = nil
            }
            .onDisappear { voice.depart(sessionID: sessionId) }
            .onChange(of: voice.editorRequest) { _, _ in
                guard voice.editorSessionID == sessionId, sessionStore.activeSessionId == sessionId else { return }
                applyVoiceSelection()
                programmaticVoiceFocus = true
                isFocused = true
            }
            .onChange(of: voice.selectionRequest) { _, _ in applyVoiceSelection() }
            .onChange(of: voice.dispatchSignal) { _, _ in
                // A staged voice prompt was just transmitted.
                if voice.dispatchedSessionID == sessionId { awaitingActive = true }
            }
            .onChange(of: isFocused) { _, focused in
                if focused && !programmaticVoiceFocus { voice.takeOver(sessionID: sessionId) }
                programmaticVoiceFocus = false
            }
            .onChange(of: drafting, initial: true) { _, now in
                draftTarget = now ? (draftTarget ?? liveTarget) : nil
            }
            .onChange(of: sessionId) { _, _ in draftTarget = drafting ? liveTarget : nil }
            .settlesComposerLatches(sessionId: sessionId, state: session?.state,
                                    awaitingActive: $awaitingActive, abortPending: $abortPending,
                                    onStopRejected: { showSubmitFailure($0, seconds: 6) })
            .onChange(of: selectedPhoto) { _, newItem in
                loadPhoto(newItem)
            }
            .alert("Couldn't attach image",
                isPresented: Binding(
                    get: { imageAttachError != nil },
                    set: { if !$0 { imageAttachError = nil } }
                ),
                presenting: imageAttachError
            ) { _ in
                Button("OK", role: .cancel) { imageAttachError = nil }
            } message: { error in
                Text(error)
            }
    }

    // MARK: - Compose Card
    //
    // iMessage-style floating layout: no enclosing bar. The image
    // attach button, the input box capsule, and the send button each
    // have their own glass/material chrome and sit side-by-side with a
    // small horizontal gutter. Bottom placement is handled by the
    // parent's `safeAreaInset(edge: .bottom)`, which positions us
    // above the home indicator; a small bottom pad keeps the pills
    // from kissing the safe-area boundary.

    @ViewBuilder
    private var composeCard: some View {
        VStack(spacing: 8) {
            if isVoiceFailure { voiceFailureRow }
            // Permission/question controls live in the production live bubble.
            // The composer only changes its textual submission intent (answer
            // or deny-with-reason); it must not duplicate those action rows.

            // Single unified input row:
            inputRow
        }
        .padding(.horizontal, 16)
        .padding(.vertical, IOSComposerMetrics.verticalPadding)
        .frame(maxWidth: .infinity)
    }

    // MARK: - Unified Input Row

    /// One glass capsule holds everything: [image] text [ⓧ] [mic] [send/stop].
    /// Dictation expands it in place into two rows (transcript + controls).
    /// Capsule + the primary button beside it. The button matches the chat's
    /// jump controls above it (44 pt circle, same trailing column, 8 pt gaps)
    /// and stays on the last line as the capsule grows.
    private var inputRow: some View {
        HStack(alignment: .bottom, spacing: IOSComposerMetrics.controlGap) {
            inputBox
            primaryButton
                .padding(.bottom, (Self.inputBoxHeight - IOSComposerMetrics.control) / 2)
        }
    }

    private static let boxShape = IOSComposerGlassBackground.shape

    /// Only the glass surface expands/collapses; the chat's clearance is fixed.
    static let expandAnimation = Animation.spring(response: 0.34, dampingFraction: 0.9)

    /// The same box throughout: dictation inserts the transcript row above
    /// and swaps the bottom row in place, so the box grows upward smoothly.
    private var inputBox: some View {
        VStack(alignment: .leading, spacing: 0) {
            if isRecordingHere {
                recordingHeader
                    .transition(.asymmetric(insertion: .opacity.combined(with: .offset(y: 12)),
                                            removal: .opacity))
            }
            ZStack {
                if isRecordingHere {
                    recordingControls.transition(.opacity)
                } else {
                    restingBox.transition(.opacity)
                }
            }
        }
        .frame(maxWidth: .infinity)
        .frame(minHeight: Self.inputBoxHeight)
        .iosComposerGlass()
        .voiceGeometryProbe("box")
        .contentShape(Self.boxShape)
        .animation(Self.expandAnimation, value: isRecordingHere)
        // A new line (typing) or a wrapping transcript eases the box taller
        // instead of jumping; the bottom edge stays, so it grows upward.
        .animation(.easeOut(duration: 0.18), value: typingHeightKey)
        .animation(.easeOut(duration: 0.18), value: transcriptHeightKey)
    }

    /// The transcript's height (it grows past two lines, up to its cap).
    private var transcriptHeightKey: CGFloat {
        guard isRecordingHere else { return -1 }
        let parts = voice.preview
        return IOSComposerTextMetrics.height(parts.prefix + parts.spoken + parts.suffix,
                                             width: transcriptWidth, maxHeight: Self.transcriptMaxHeight)
    }

    /// The height the typed text will take. Constant while dictating, so the
    /// box-wide animation never touches the recording transitions.
    private var typingHeightKey: CGFloat {
        guard !isRecordingHere else { return -1 }
        return (stacksRows ? 1_000 : 0) + IOSComposerTextMetrics.height(text, width: textFieldWidth,
                                                                       maxHeight: IOSComposerTextMetrics.lineHeight * 5)
    }

    private static let transcriptMaxHeight: CGFloat = 132

    private var restingBox: some View {
        // One layout places the same views in one or two rows: the field
        // (focus, IME) is never rebuilt when the draft wraps.
        IOSComposerRestingLayout(stacked: stacksRows, showsClear: showsClear, showsMic: canShowVoiceToggle) {
            // Above the text field: the remove-image target reaches past the
            // slot's trailing edge.
            imageSlot
                .zIndex(1)
            textFieldForMode
                .frame(maxWidth: .infinity, minHeight: Self.inputBoxHeight)
                // The TextField only hit-tests its glyph rect: any other tap in
                // the text area (padding, edges) focuses it as well.
                .background {
                    Color.clear
                        .contentShape(Rectangle())
                        .onTapGesture { if !isFocused { isFocused = true } }
                }
            clearButton
                .opacity(showsClear ? 1 : 0)
                .allowsHitTesting(showsClear)
                .accessibilityHidden(!showsClear)
            micButton
                .opacity(canShowVoiceToggle ? 1 : 0)
                .allowsHitTesting(canShowVoiceToggle)
                .accessibilityHidden(!canShowVoiceToggle)
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { restingWidth = $0 }
        .padding(.trailing, 2)
    }

    // MARK: - Dictation (two rows)

    private var recordingHeader: some View {
        recordingHeaderContent
            .frame(maxWidth: .infinity,
                   minHeight: IOSComposerMetrics.recordingMinHeight - Self.inputBoxHeight,
                   alignment: .topLeading)
            .voiceGeometryProbe("header")
    }

    private var recordingHeaderContent: some View {
        VStack(alignment: .leading, spacing: 0) {
            if let uiImage = stagedImage.flatMap(IOSComposerImages.preview) {
                Image(uiImage: uiImage)
                    .resizable()
                    .scaledToFill()
                    .frame(width: 40, height: 40)
                    .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                    .padding(.leading, 14)
                    .padding(.top, 10)
            }
            ScrollViewReader { proxy in
                ScrollView {
                    liveTranscript
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { transcriptWidth = $0 }
                        .padding(.horizontal, 16)
                        .padding(.top, 12)
                        .padding(.bottom, 4)
                        .id("transcript")
                }
                .frame(maxHeight: Self.transcriptMaxHeight)
                .fixedSize(horizontal: false, vertical: true)
                // Long dictation keeps its newest words in view, also while
                // the box is easing taller.
                .defaultScrollAnchor(.bottom)
                .onChange(of: voice.rawText) { _, _ in proxy.scrollTo("transcript", anchor: .bottom) }
                // On the glass the offset is not kept at the bottom while the
                // viewport eases taller, so follow the newest words while either
                // the text or the viewport grows.
                .onScrollGeometryChange(for: CGSize.self) {
                    CGSize(width: $0.contentSize.height, height: $0.containerSize.height)
                } action: { old, new in
                    guard new.width > old.width || new.height > old.height else { return }
                    proxy.scrollTo("transcript", anchor: .bottom)
                }
                // Text scrolled out of view above / below: that edge fades.
                .onScrollGeometryChange(for: IOSScrollEdges.self) { IOSScrollEdges($0) } action: { _, edges in
                    transcriptEdges = edges
                }
                .mask { IOSScrollEdgeMask(edges: transcriptEdges) }
                .accessibilityIdentifier("voice-transcript-scroll")
            }
        }
    }

    private var recordingControls: some View {
        IOSVoiceRecordingControls(
            levels: voiceController.levels,
            startedAt: voice.recordingStartedAt,
            onCancel: { withAnimation(Self.expandAnimation) { voice.cancel() } },
            onEdit: { withAnimation(Self.expandAnimation) { voice.finishToDraft() } }
        )
    }

    /// Speech stays high-contrast over chat. Only Edit's pending correction
    /// range is dimmed, in the real native editor.
    private var liveTranscript: some View {
        IOSVoiceLiveTranscript(preview: voice.preview, state: voiceController.state)
            .voiceGeometryProbe("text")
    }

    // MARK: - Microphone

    private var micButton: some View {
        Button(action: startVoice) {
            ZStack {
                LucideIcon(.mic, size: 22, strokeWidth: 2.1, color: .secondary)
                    .opacity(voice.isFinishing(in: sessionId) ? 0 : 1)
                if voice.isFinishing(in: sessionId) {
                    ProgressView().controlSize(.small).accessibilityLabel("Finishing transcription")
                }
            }
            .frame(width: Self.micWidth, height: Self.inputBoxHeight)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(!canStartVoice)
        .opacity(canStartVoice || voice.isFinishing(in: sessionId) ? 1 : 0.4)
        .accessibilityIdentifier("chat-voice-microphone")
        .accessibilityLabel("Dictate")
        .accessibilityHint("Starts listening. Then send, edit the text, or cancel.")
    }

    private var voiceFailureRow: some View {
        IOSVoiceFailureRow(text: voiceStatusText) { voiceController.clearFailure() }
    }

    private var voiceStatusText: String {
        VoiceComposerPresentation.statusText(
            state: voiceController.state,
            rawText: voiceController.rawText,
            displayText: voiceController.displayText
        )
    }

    private func startVoice() {
        guard canStartVoice, let session else { return }
        guard VoiceConsent.isGranted else {
            showVoiceConsent = true
            return
        }
        let range = selectedRange
        voiceController.clearFailure()
        let context = VoiceSessionContextBuilder.build(session: session,
            recentMessages: appState.messageStore.recentFromDB(sessionId, limit: 20))
        withAnimation(Self.expandAnimation) {
            voice.begin(sessionID: sessionId, selection: range, context: context)
        }
        isFocused = false
    }

    /// ↑ while dictating. Prompts and steers go out as a bubble that is
    /// corrected in place and transmitted when correction completes. A
    /// structured reply (answer / deny reason) is reviewed in the field first.
    private func sendVoice() {
        guard isRecordingHere else { return }
        // Send waits for a photo still loading: the text stays in the field,
        // to go with it.
        guard !preparingImage, confirmDraftTarget() else {
            withAnimation(Self.expandAnimation) { voice.finishToDraft() }
            return
        }
        switch submissionIntent {
        case .denyPermission:
            // A deny reason resolves a permission, not a message: review it.
            withAnimation(Self.expandAnimation) { voice.finishToDraft() }
        case .prompt, .steer, .answerQuestion:
            // An answer is an ordinary message carrying `answerTo`: same
            // bubble-corrected send as a prompt.
            let delivery: CommandSender.InputDelivery = submissionIntent == .steer ? .steer : .prompt
            let answerTo = submissionIntent == .answerQuestion ? pendingQuestion?.id : nil
            let attachments = submissionCarriesImage ? imageAttachments : nil
            let staged = withAnimation(Self.expandAnimation) {
                voice.send(attachments: attachments, delivery: delivery, answerTo: answerTo)
            }
            guard staged else {
                showSubmitFailure()
                return
            }
            if attachments != nil { clearImage() }
            didSubmitFromComposer()
        }
    }

    private var selectedRange: NSRange? {
        guard selectionText == text, let textSelection, case let .selection(range) = textSelection.indices else { return nil }
        return IOSVoiceComposer.selectionRange(range, in: text)
    }
    private func applyVoiceSelection() {
        guard voice.editorSessionID == sessionId || voice.sessionID == sessionId,
              let requested = voice.selectionRequest,
              let range = Range(IOSVoiceComposer.safeRange(requested, in: text), in: text) else { return }
        selectionText = text
        textSelection = TextSelection(range: range)
    }
    private var selectionBinding: Binding<TextSelection?> {
        Binding(get: { selectedRange != nil ? textSelection : nil }, set: { newSelection in
            let old = textSelection
            selectionText = text
            textSelection = newSelection
            if isFocused && old != newSelection && selectedRange != voice.selectionRequest {
                voice.takeOver(sessionID: sessionId)
            }
        })
    }

    // MARK: - Primary button (trailing edge of input box)
    //
    // Send, or Stop while the agent runs and nothing is typed. Typing turns a
    // Stop into Send (steer) in place; clearing the field turns it back.

    private enum PrimaryRole: Equatable { case send, stop, voiceSend }
    private var primaryRole: PrimaryRole {
        if isRecordingHere { return .voiceSend }
        return showsStop ? .stop : .send
    }
    private var primaryFill: Color {
        switch primaryRole {
        case .stop: return IOSComposerMetrics.stopRed
        case .voiceSend: return Color.krakiPrimary
        case .send: return canSend ? Color.krakiPrimary : Color(.systemGray4)
        }
    }

    /// Steering interjects into the running turn: same navy, a curved arrow.
    private func primaryGlyph(_ role: PrimaryRole) -> String {
        if role == .stop { return "stop.fill" }
        return submissionIntent == .steer ? "arrow.turn.right.up" : "arrow.up"
    }

    /// The Stop square only ever shows on the red fill, so it stays white
    /// while it fades out: switching it to the inactive grey with the role
    /// (outside the fade) flashed a dark square when a turn stopped.
    static func primaryGlyphColor(_ name: String, active: Bool) -> Color {
        name == "stop.fill" || active ? .white : .secondary
    }

    /// One circle for every role: its fill and glyph morph (Send ↔ Stop,
    /// grey ↔ active, dictation Send) instead of swapping views.
    private var primaryButton: some View {
        let role = primaryRole
        return Button {
            switch role {
            case .voiceSend: sendVoice()
            case .stop: requestAbort()
            case .send: handleModeSubmit()
            }
        } label: {
            // Animation is scoped to the fill and glyph style only: a
            // button-wide implicit animation also animates the chat's layout
            // on every update while a reply streams (costly on macOS).
            let glyph = primaryGlyph(role)
            let fill = primaryFill
            let active = role != .send || canSend
            let morph = Animation.easeInOut(duration: 0.22)
            ZStack {
                PrimaryGlassCircle(tint: active ? fill : nil, fallback: fill)
                ForEach(["arrow.up", "arrow.turn.right.up", "stop.fill"], id: \.self) { name in
                    Image(systemName: name)
                        .font(.system(size: name == "stop.fill" ? 14 : 18, weight: .bold))
                        .foregroundStyle(Self.primaryGlyphColor(name, active: active))
                        .animation(morph) {
                            $0.opacity(name == glyph && !(role == .stop && abortPending) ? 1 : 0)
                                .scaleEffect(name == glyph ? 1 : 0.6)
                        }
                }
                if role == .stop && abortPending {
                    ProgressView().controlSize(.small).tint(.white)
                }
            }
            .frame(width: IOSComposerMetrics.control, height: IOSComposerMetrics.control)
            .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .disabled(role == .stop ? (abortPending || !isDeviceReachable) : false)
        .opacity(role == .stop ? (isDeviceReachable ? 1 : 0.5) : (role == .send && canSend && !isDeviceReachable ? 0.6 : 1))
        .accessibilityIdentifier(role == .voiceSend ? "voice-send" : role == .stop ? "chat-stop" : "chat-send")
        .accessibilityLabel(role == .stop ? String(localized: "Stop agent") : sendAccessibilityLabel)
        .accessibilityHint(role == .stop ? String(localized: "Aborts the current agent turn") : sendAccessibilityHint)
    }

    private var sendAccessibilityLabel: String {
        switch submissionIntent {
        case .answerQuestion: return String(localized: "Submit answer")
        case .denyPermission: return String(localized: "Deny with reason")
        case .steer: return String(localized: "Steer agent")
        case .prompt: return String(localized: "Send message")
        }
    }

    private var sendAccessibilityHint: String {
        switch submissionIntent {
        case .answerQuestion: return String(localized: "Answers the pending question")
        case .denyPermission: return String(localized: "Denies the permission with this reason")
        case .steer: return String(localized: "Interjects into the active agent turn")
        case .prompt: return String(localized: "Sends the current message")
        }
    }

    private func requestAbort() {
        guard canShowAbort, !abortPending, isDeviceReachable,
              MessageComposerPolicy.acceptsStop(lastSubmitAt: lastSubmitAt) else { return }
        if appState.commandSender?.abortSession(sessionId: sessionId) == true {
            abortPending = true
        }
    }

    // MARK: - Image Attach (single image)
    //
    // The attach icon itself becomes the thumbnail once an image is chosen:
    // tap to replace it, the small × removes it.

    @ViewBuilder
    private var imageSlot: some View {
        Group {
            if preparingImage {
                ZStack(alignment: .topTrailing) {
                    ProgressView()
                        .controlSize(.small)
                        .frame(width: 44, height: Self.inputBoxHeight)
                        .accessibilityLabel("Loading image")
                    removeImageButton
                }
            } else if let uiImage = stagedImage.flatMap(IOSComposerImages.preview) {
                ZStack(alignment: .topTrailing) {
                    PhotosPicker(selection: $selectedPhoto, matching: .images, photoLibrary: .shared()) {
                        Image(uiImage: uiImage)
                            .resizable()
                            .scaledToFill()
                            .frame(width: 32, height: 32)
                            .clipShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
                            .frame(width: 44, height: Self.inputBoxHeight)
                            .contentShape(Rectangle())
                    }
                    // Plain: with Button Shapes on, the default style draws
                    // its own (offset) shape around the picker label.
                    .buttonStyle(.plain)
                    .accessibilityLabel("Replace image")
                    removeImageButton
                }
            } else {
                PhotosPicker(selection: $selectedPhoto, matching: .images, photoLibrary: .shared()) {
                    LucideIcon(.imagePlus, size: 22, strokeWidth: 2.1, color: .secondary)
                        .frame(width: 44, height: Self.inputBoxHeight)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Attach image")
            }
        }
        .padding(.leading, 4)
        // Picking an image is locked while the agent is busy; the × of an
        // image still loading stays usable to cancel it.
        .disabled(!canAttachImage && !preparingImage)
        .opacity(canAttachImage || preparingImage ? 1 : 0.4)
    }

    /// × on the thumbnail: removes the image, or cancels one still loading.
    private var removeImageButton: some View {
        Button { clearImage() } label: {
            Image(systemName: "xmark.circle.fill")
                .font(.system(size: 15))
                .symbolRenderingMode(.palette)
                .foregroundStyle(.white, Color.black.opacity(0.6))
                .frame(width: 22, height: 22)
                // The glyph stays put; its touch target grows to
                // 32 pt into the free space right of the thumbnail
                // instead of being only the 22 pt glyph.
                .padding(EdgeInsets(top: 3, leading: 0, bottom: 7, trailing: 10))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .offset(x: 9)
        .accessibilityLabel("Remove image")
    }

    private var imageAttachments: [ImageAttachment]? {
        stagedImage.map { [ImageAttachment(type: "image", mimeType: $0.mimeType, data: $0.data.base64EncodedString())] }
    }

    // MARK: - Clear

    private var clearButton: some View {
        Button(action: clearDraft) {
            Image(systemName: "xmark.circle.fill")
                .font(.system(size: 17))
                .foregroundStyle(Color(.tertiaryLabel))
                .frame(width: Self.clearWidth, height: 40)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("chat-clear")
        .accessibilityLabel("Clear message")
    }

    private func clearDraft() {
        voice.takeOver(sessionID: sessionId)
        sessionStore.setDraft(sessionId, "")
        clearImage()
    }

    // MARK: - Mode-Aware Text Field

    private var textFieldForMode: some View {
        let placeholder: String = {
            switch submissionIntent {
            case .denyPermission: return String(localized: "Deny with reason…")
            case .answerQuestion: return String(localized: "Type your answer…")
            case .steer: return String(localized: "Steer the agent…")
            case .prompt: return String(localized: "Send a message…")
            }
        }()

        return TextField(placeholder, text: Binding(
            get: { text },
            set: { newValue in
                // UIKit echoes programmatic text during focus/selection updates.
                // An equal echo is not a user edit and must not bump the draft's
                // revision (otherwise it fences our own pending final).
                guard newValue != text else { return }
                voice.takeOver(sessionID: sessionId)
                // Selection callbacks can precede this text callback. Retain a
                // pending caret only once it is valid in the new snapshot.
                if let textSelection, case let .selection(range) = textSelection.indices,
                   IOSVoiceComposer.selectionRange(range, in: newValue) != nil {
                    selectionText = newValue
                }
                // Intercept newline insertions and treat them as a
                // submit. With `axis: .vertical`, the soft keyboard's
                // return key inserts `\n` into the text by default
                // and `.onSubmit` does not fire — so the user has no
                // way to send via the keyboard. Stripping the `\n` and
                // calling the submit handler routes the return key
                // through the same path as the in-app send icon,
                // matching `.submitLabel(.send)`'s visual hint.
                // Only a single typed newline at the end is the return key:
                // pasted text that happens to end with a newline is kept as
                // a draft, not sent.
                let literalNewline = Self.isLiteralNewlineFresh(literalNewlineKeyAt, now: Date())
                // The key press is spent by the newline it typed; an unrelated
                // edit leaves it to expire.
                if literalNewline, newValue.count == text.count + 1 { literalNewlineKeyAt = nil }
                if Self.isReturnKeySubmit(old: text, new: newValue, literalNewline: literalNewline) {
                    // The field already shows the newline. Store it as well,
                    // so a draft that is not sent (empty / whitespace) is
                    // written back without it and the field follows; storing
                    // the unchanged text never reached the field.
                    unsentReturn.returnTyped(old: text, typed: newValue)
                    sessionStore.setDraft(sessionId, newValue)
                    handleModeSubmit()
                    if text != newValue { unsentReturn.clear() }
                } else {
                    unsentReturn.clear()
                    sessionStore.setDraft(sessionId, newValue)
                }
            }
        ), selection: selectionBinding, axis: .vertical)
        // Hardware keyboard: Return sends (through the newline path above).
        // Shift-, Option- or Control-Return type a newline: the field inserts
        // it as for Return, and the edit above keeps it instead of sending.
        .onKeyPress(.return, phases: .down) { press in
            guard Self.isLiteralNewlineKey(press.modifiers) else { return .ignored }
            literalNewlineKeyAt = Date()
            return .ignored
        }
        // Grows up to 5 lines, then scrolls inside the field.
        .lineLimit(1...5)
        .textFieldStyle(.plain)
        // System body (17pt default) and follows the user's Dynamic Type size.
        .font(.body)
        // The image slot clears the leading curve; 12pt vertical insets give
        // one line of body text the 48pt capsule height.
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { textFieldWidth = $0 }
        .padding(.leading, 2)
        .padding(.trailing, 4)
        .padding(.vertical, 12)
        .focused($isFocused)
        .background {
            IOSVoiceDraftDecoration(text: text, pending: voice.uncorrectedRange(in: sessionId),
                                    onTakeOver: { voice.takeOver(sessionID: sessionId) })
                .allowsHitTesting(false)
                .accessibilityHidden(true)
        }
        .background {
            // Past five lines the field scrolls: fade the edge with more text.
            IOSTextFieldEdgeFade()
                .allowsHitTesting(false)
                .accessibilityHidden(true)
        }
        .background {
            ComposerTextApplied(text: text) { applied in
                guard let typed = unsentReturn.draft, applied == typed else { return }
                unsentReturn.draft = nil
                dropReturnNewline(typed)
            }
            .allowsHitTesting(false)
            .accessibilityHidden(true)
        }
        .accessibilityIdentifier("chat-composer-text")
        .submitLabel(.send)
        .onSubmit { handleModeSubmit() }
    }

    /// Return on a draft that was not sent: remove the newline it typed, on
    /// the next main-queue turn after the platform-view update that gave the
    /// field the typed draft (`ComposerTextApplied`). SwiftUI writes a draft
    /// into the field only when it differs from the one it last gave it, so
    /// removing the newline before that update left it in the field (K-154).
    /// That happened when the edit itself queued the removal: SwiftUI updates
    /// from a run-loop observer, which the main queue can beat (on iOS 27
    /// about every other Return). Neither a body evaluation nor
    /// `onChange(of:)` was a reliable sign of that update on iOS 27.
    private func dropReturnNewline(_ typed: String) {
        DispatchQueue.main.async {
            guard text == typed, let base = unsentReturn.takeBase(showing: typed) else { return }
            sessionStore.setDraft(sessionId, base)
        }
    }

    // MARK: - Permission Action Row

    private func permissionActionRow(_ perm: PendingPermission) -> some View {
        HStack(spacing: 6) {
            Button {
                appState.commandSender?.approve(sessionId: sessionId, permissionId: perm.id)
            } label: {
                Text("Approve")
                    .font(.subheadline)
                    .frame(maxWidth: .infinity)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 10)
            }
            .modifier(GlassChoiceButtonModifier(tint: .green))

            Button {
                appState.commandSender?.deny(sessionId: sessionId, permissionId: perm.id)
            } label: {
                Text("Deny")
                    .font(.subheadline)
                    .frame(maxWidth: .infinity)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 10)
            }
            .modifier(GlassChoiceButtonModifier(tint: .red))
        }
    }

    // MARK: - Mode Submit Handlers

    private func handleModeSubmit() {
        guard !isRecordingHere, !voiceSendPending, !preparingImage else { return }
        // A correction still flowing into this draft stops at what is visible.
        if voice.sessionID == sessionId, voice.operation?.phase == .toDraft { voice.retireKeepingDraft() }
        guard confirmDraftTarget() else { return }
        switch submissionIntent {
        case .denyPermission:
            handlePermissionDenyWithReason()
        case .answerQuestion:
            handleQuestionAnswer()
        case .prompt, .steer:
            handleSend()
        }
    }

    private func handlePermissionDenyWithReason() {
        guard hasText, let perm = pendingPermission else { return }
        let reason = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard appState.commandSender?.deny(sessionId: sessionId, permissionId: perm.id, reason: reason) == true else {
            showSubmitFailure()
            return
        }
        sessionStore.setDraft(sessionId, "")
        didSubmitFromComposer()
    }

    /// The answer carries the attached image when the agent takes images in
    /// answers (Pi); otherwise the image stays in the composer.
    private func handleQuestionAnswer() {
        let agent = session?.agent
        guard ComposerAnswerImages.canSubmit(hasText: hasText, hasImage: hasImage, agent: agent),
              let q = pendingQuestion else { return }
        guard ComposerAnswerImages.send(appState.commandSender, sessionId: sessionId, questionId: q.id,
                                        text: text, staged: imageAttachments, agent: agent) else {
            showSubmitFailure() // Keep the typed answer so the user can retry.
            return
        }
        sessionStore.setDraft(sessionId, "")
        if ComposerAnswerImages.allowed(agent: agent) { clearImage() }
        didSubmitFromComposer()
    }

    /// Anything submitted from the composer is a new message: return the
    /// conversation to its newest edge. The keyboard stays up for follow-ups.
    private func didSubmitFromComposer() {
        lastSubmitAt = Date()
        submitFailureTask?.cancel()
        // Any submission resolves a voice failure note ("text is back in the box").
        if voiceController.hasFailure(for: sessionId) { voiceController.clearFailure() }
        submitFailure = nil
        UIImpactFeedbackGenerator(style: .light).impactOccurred(intensity: 0.6)
        NotificationCenter.default.post(name: .krakiComposerSubmitted, object: nil,
                                        userInfo: ["sessionId": sessionId])
    }

    /// False when the draft was started for another permission / question
    /// than the one open now: the send is held once, the draft rebinds to the
    /// open one and the user is told (a second press sends it).
    private func confirmDraftTarget() -> Bool {
        guard ComposerDraftTarget.changed(boundTo: draftTarget, live: liveTarget) else { return true }
        draftTarget = liveTarget
        showSubmitFailure(ComposerDraftTarget.changedNotice)
        return false
    }

    private func showSubmitFailure(_ message: String = String(localized: "Couldn't send — your text is kept. Try again."),
                                   seconds: Int = 3) {
        submitFailureTask?.cancel()
        withAnimation(.easeOut(duration: 0.2)) {
            submitFailure = message
        }
        UINotificationFeedbackGenerator().notificationOccurred(.error)
        submitFailureTask = Task { @MainActor in
            try? await Task.sleep(for: .seconds(seconds))
            guard !Task.isCancelled else { return }
            withAnimation(.easeOut(duration: 0.2)) { submitFailure = nil }
        }
    }

    @ViewBuilder
    private var unreachableHintPill: some View {
        if let hint = unreachableHint {
            Text(hint)
                .font(.caption2)
                .foregroundStyle(.secondary)
                // A failure note (e.g. why Stop did not stop) may need its reason.
                .lineLimit(submitFailure == nil ? 1 : 3)
                .truncationMode(.tail)
                .padding(.horizontal, 10)
                .padding(.vertical, 4)
                .background(
                    Capsule(style: .continuous)
                        .fill(.ultraThinMaterial)
                )
                .padding(.horizontal, 16)
                .transition(.opacity.combined(with: .offset(y: 4)))
                .animation(.easeInOut(duration: 0.2), value: hint)
        }
    }

    // MARK: - Actions

    private func handleSend() {
        guard canSend else { return }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let sendText = trimmed.isEmpty ? "[image]" : trimmed

        let attachments = submissionCarriesImage ? imageAttachments : nil

        let delivery: CommandSender.InputDelivery = submissionIntent == .steer ? .steer : .prompt
        guard appState.commandSender?.sendInput(
            sessionId: sessionId,
            text: sendText,
            attachments: attachments,
            delivery: delivery
        ) == true else {
            showSubmitFailure()
            return
        }

        sessionStore.setDraft(sessionId, "")
        if attachments != nil { clearImage() }
        if delivery == .prompt { awaitingActive = true }
        didSubmitFromComposer()
    }

    private func clearImage() {
        sessionStore.setStagedImage(sessionId, nil)
        selectedPhoto = nil
    }

    /// Loads the picked photo (from iCloud, maybe) and fits a large GIF, off
    /// the main thread. Meanwhile the image slot shows it loading (× cancels)
    /// and Send waits for it: a text sent meanwhile used to go alone, and
    /// the photo then attached to the next message. A newer pick or a
    /// removal since wins (`SessionStore.prepareStagedImage`).
    private func loadPhoto(_ item: PhotosPickerItem?) {
        guard let item else { return }
        let session = sessionId
        sessionStore.prepareStagedImage(session, {
            let data = try? await item.loadTransferable(type: Data.self)
            // Cancelled (× or a newer pick): the outcome is dropped anyway.
            guard !Task.isCancelled else { return .unreadable }
            return PhotoAttachmentLoad.attachment(from: data)
        }) { outcome in
            stagePhoto(outcome, in: session)
        }
    }

    private func stagePhoto(_ outcome: PhotoAttachmentLoad.Outcome, in session: String) {
        switch outcome {
        case .image(let bytes, let mimeType):
            sessionStore.setStagedImage(session, StagedComposerImage(data: bytes, mimeType: mimeType))
        case .unreadable:
            imageAttachError = String(localized: "Couldn't read that image."); selectedPhoto = nil
        case .unsupported:
            imageAttachError = String(localized: "That file isn't a supported image format."); selectedPhoto = nil
        case .tooLarge:
            // Reset the picker so the user can pick a smaller / different
            // image instead of sending with a silently missing attachment.
            imageAttachError = String(localized: "That image is too large to send (over 3 MB after compression). Try a smaller picture.")
            sessionStore.setStagedImage(session, nil)
            selectedPhoto = nil
        }
    }
}

// MARK: - Glass Modifiers (iOS 26 liquid glass with fallback)

private struct GlassCircleModifier: ViewModifier {
    func body(content: Content) -> some View {
        if #available(iOS 26.0, *) {
            content.glassEffect(.regular, in: Circle())
        } else {
            content.background(.ultraThinMaterial, in: Circle())
        }
    }
}

/// Liquid-glass button style for choice rows (question options, permission
/// actions). Uses the neutral translucent `.glass` material with the tint
/// applied to the label content — matching the New Session button pattern —
/// so the buttons read as glass pills rather than saturated solid fills.
/// Falls back to `.bordered` on iOS < 26 so semantic tints still show.
private struct GlassChoiceButtonModifier: ViewModifier {
    let tint: Color

    func body(content: Content) -> some View {
        if #available(iOS 26.0, *) {
            content
                .buttonStyle(.glass)
                .tint(tint)
        } else {
            content
                .buttonStyle(.bordered)
                .tint(tint)
        }
    }
}

/// The send / stop / steer circle: Liquid Glass (regular, as the composer
/// capsule) tinted by its role; untinted when there is nothing to send.
/// Pre-26 keeps a solid fill. The tint animates on its own (scoped: never a
/// button-wide implicit animation, which animated chat layout while
/// streaming).
struct PrimaryGlassCircle: View {
    let tint: Color?
    let fallback: Color
    var body: some View {
        if #available(iOS 26.0, *) {
            Circle().fill(.clear)
                .glassEffect(tint.map { Glass.regular.tint($0).interactive() } ?? Glass.regular.interactive(), in: Circle())
                .animation(.easeInOut(duration: 0.22), value: tint)
        } else {
            Circle().animation(.easeInOut(duration: 0.22)) { $0.foregroundStyle(fallback) }
        }
    }
}
#endif
