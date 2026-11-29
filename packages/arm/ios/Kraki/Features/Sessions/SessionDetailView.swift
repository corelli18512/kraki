#if os(iOS)
/// SessionDetailView — Main session view container.
///
/// Mirrors SessionPage.tsx:
/// - Toolbar with title only
/// - Content: ChatView
/// - Lifecycle: set/clear activeSessionId, mark read on appear/foreground

import SwiftUI

struct SessionDetailView: View {
    @Environment(AppState.self) private var appState
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.dismiss) private var dismiss
    @Environment(\.sessionSplit) private var split
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    let sessionId: String

    @State private var showInfoSheet = false
    /// "Syncing…" in the title once a catch-up has lasted a moment.
    @State private var showsSyncing = false

    /// Connected to an online computer, but this device has not stored the
    /// newest message yet.
    private var isCatchingUp: Bool {
        guard let session else { return false }
        return ChatEntryLoading.isCatchingUp(
            connected: appState.connectionStatus == .connected,
            deviceOnline: appState.deviceStore.devices[session.deviceId]?.online == true,
            expectedLastSeq: max(session.lastSeq, appState.messageProvider?.tentacleLastKnownSeq(sessionId) ?? 0),
            persistedHead: appState.messageStore.persistedHead(sessionId)
        )
    }
    @State private var modePickerExpanded = HeaderModePicker.startsExpanded

    private var sessionStore: SessionStore { appState.sessionStore }

    private var session: SessionInfo? {
        sessionStore.sessions[sessionId]
    }

    var body: some View {
        Group {
            if let session {
                sessionContent(session)
                    .task(id: isCatchingUp) {
                        guard isCatchingUp else { showsSyncing = false; return }
                        try? await Task.sleep(for: .seconds(1))
                        if !Task.isCancelled, isCatchingUp { showsSyncing = true }
                    }
            } else if sessionStore.isPending(sessionId) {
                pageWithHeader(title: sessionStore.pendingSessionTitles[sessionId] ?? String(localized: "New Session"), opensInfo: false) { pendingView }
            } else {
                pageWithHeader(title: "", opensInfo: false) { notFoundView }
            }
        }
        // The Session list hides the system navigation bar and draws its own
        // header, so the chat does the same: its header is page content and
        // slides with the page. A shared UINavigationBar that is shown here
        // and hidden on the list animates its own background in and out
        // DURING an interactive swipe-back (the chat's top brightened
        // mid-gesture, and iOS 26's scroll-edge blur detached from the page).
        .toolbar(.hidden, for: .navigationBar)
        .enablesSwipeBack()
        // Hide the tab bar across all branches — pending placeholder,
        // not-found, and the live chat — so the optimistic landing
        // from "Create Session" doesn't briefly show the tab bar
        // before the real session arrives.
        // Beside the list (wide windows) the tab bar stays: it is the way to
        // Devices and Settings, as on iPad.
        .hidesTabBar(!split.active)
        .onAppear {
            KLog.chat("👆 [2/history TAP] session=\(sessionId.prefix(12)) — entering ChatView")
            appState.beginViewingSession(sessionId)
            // Keep the last authoritative live card mounted during page entry.
            // openSession restores its gate from durable history (clearing a
            // card when a conclusion already landed), and the subscription ACK
            // atomically replaces it before new subscriber-only frames arrive.
            // Clearing here made an active card collapse for one network RTT.
            appState.sessionSubscriptionController.setDesired(sessionId)
            // Bootstrap the in-memory window from the DB so ChatView
            // has something to render before the (possibly delayed)
            // tentacle replay lands. Cold-launch idempotent.
            // Entering a conversation shows its newest messages (as on Mac),
            // not a history position left over from an earlier visit.
            appState.messageProvider?.openSession(sessionId, reanchorLatest: true)
            // Ensure tentacle's view of the latest turn(s) is loaded —
            // no-op if warm-up already covered this session or if the
            // disk cache already reaches head.
            appState.messageProvider?.ensureLoaded(sessionId: sessionId, reason: "openSession")
            // Capture the read position SYNCHRONOUSLY, before markRead below:
            // the chat lands on the first new message (ChatScrollPolicy).
            sessionStore.captureEntryUnreadBoundary(sessionId)
            appState.messageProvider?.anchorEntryWindowAtFirstUnread(sessionId)
            // Defer markRead one runloop turn so ChatView's entry-scroll
            // task can snapshot the unread state before it's cleared.
            Task { @MainActor in
                markReadIfFocused()
            }
        }
        .onDisappear {
            appState.endViewingSession(sessionId)
            // SwiftUI may deliver A.onDisappear before B.onAppear during a
            // detail-to-detail navigation transition. Defer null one runloop so
            // B can atomically replace A on the same Tentacle instead of
            // emitting A→null→B. A real return to the list remains nil.
            Task { @MainActor in
                await Task.yield()
                if sessionStore.activeSessionId == nil,
                   appState.sessionSubscriptionController.desiredSessionId == sessionId {
                    appState.sessionSubscriptionController.setDesired(nil)
                }
            }
            // Drop pending bookkeeping when the user backs out of an
            // optimistic placeholder; the request stays in flight, but
            // we won't bring them back to a stale spinner if they
            // navigate forward again.
            if sessionStore.isPending(sessionId) {
                sessionStore.removePendingSession(sessionId)
            }
        }
        .onChange(of: scenePhase) { _, newPhase in
            if newPhase == .active {
                markReadIfFocused()
            }
        }
        // Deleted while open: SessionStore bumps `sessionRemovalSignal` and
        // MainTabView closes this page.
    }

    // MARK: - Session Content

    private func sessionContent(_ session: SessionInfo) -> some View {
        // While the relay channel is broken we replace the session title with
        // "Reconnecting…" so the user knows the chat is currently in a
        // stale-read state. Wording matches the ambient indicator on the
        // brand header.
        let title = appState.conversationTitleStatus(syncing: showsSyncing) ?? session.displayTitle
        return pageWithHeader(title: title, opensInfo: true) {
            ChatView(sessionId: sessionId)
        }
        .sheet(isPresented: $showInfoSheet) {
            SessionInfoSheet(session: session)
                .environment(appState)
        }
    }

    // MARK: - Header (page content, not a navigation bar)

    private func pageWithHeader<Content: View>(
        title: String,
        opensInfo: Bool,
        @ViewBuilder content: () -> Content
    ) -> some View {
        ZStack(alignment: .top) {
            content()
            chatHeader(title: title, opensInfo: opensInfo)
        }
    }

    /// Floating back button + a Liquid Glass title capsule that hugs its text,
    /// centered in the remaining width. Tapping the title opens Session info;
    /// there is no separate "more" button.
    private func chatHeader(title: String, opensInfo: Bool) -> some View {
        if opensInfo {
            return AnyView(headerWithMode(title: title))
        }
        // Pending / not-found routes: back + title only.
        return AnyView(HStack(spacing: 10) {
            if !split.isDetailRoot {
                headerButton(systemName: "chevron.left", label: String(localized: "Back")) { dismiss() }
                    .background(ViewMarker(id: "chat-back-button"))
            }
            ZStack {
                if !title.isEmpty {
                    titleCapsule(title, opensInfo: false)
                }
            }
            .frame(maxWidth: .infinity)
            .animation(.easeInOut(duration: 0.2), value: title)
        }
        .padding(.horizontal, 16)
        .frame(height: ChatHeaderMetrics.height))
    }

    /// Back · title (centered in the space between back and mode) · mode
    /// capsule, as on Mac. Expanding the mode picker replaces the title and
    /// spreads the four modes across the full width right of the back button.
    private func headerWithMode(title: String) -> some View {
        HStack(spacing: 8) {
            if !split.isDetailRoot {
                headerButton(systemName: "chevron.left", label: String(localized: "Back")) { dismiss() }
                    .background(ViewMarker(id: "chat-back-button"))
            }
            if !modePickerExpanded {
                ZStack {
                    if !title.isEmpty {
                        titleCapsule(title, opensInfo: true)
                    }
                }
                .frame(maxWidth: .infinity)
                .animation(.easeInOut(duration: 0.2), value: title)
                .transition(.opacity)
            }
            HeaderModePicker(sessionId: sessionId, expanded: $modePickerExpanded)
        }
        .padding(.horizontal, 16)
        .frame(height: ChatHeaderMetrics.height)
        .animation(reduceMotion ? nil : .spring(response: 0.32, dampingFraction: 0.86), value: modePickerExpanded)
    }

    @ViewBuilder
    private func titleCapsule(_ title: String, opensInfo: Bool) -> some View {
        // "Connecting…" comes with its spinner, as in the list header.
        let connecting = appState.showsReconnecting && title == appState.connectingStatusText
        let label = HStack(spacing: 6) {
            if connecting { PresenceSpinner(size: 12, color: Color.textSecondary) }
            Text(title)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(Color.primary)
                .lineLimit(1)
                .truncationMode(.tail)
        }
        .padding(.horizontal, 16)
        .frame(height: ChatHeaderMetrics.buttonSize)
        .contentShape(Capsule())
        let button = Button { if opensInfo { showInfoSheet = true } } label: { label }
            .buttonStyle(.plain)
            .disabled(!opensInfo)
            .accessibilityAddTraits(.isHeader)
            .accessibilityHint(opensInfo ? String(localized: "Shows session info") : "")
        // A new title (the auto-title arriving) resizes the capsule. The
        // animation must cover the glass and the capsule's frame too: scoped
        // to the label only, the glass snapped to the new width and the old
        // text jumped to the new centre before the cross-fade.
        if #available(iOS 26.0, *) {
            button.glassEffect(.regular.interactive(), in: Capsule())
                .animation(.easeInOut(duration: 0.2), value: title)
        } else {
            button.background(.ultraThinMaterial, in: Capsule())
                .animation(.easeInOut(duration: 0.2), value: title)
        }
    }

    @ViewBuilder
    private func headerButton(systemName: String, label: String, action: @escaping () -> Void) -> some View {
        let button = Button(action: action) {
            Image(systemName: systemName)
                .font(.system(size: 17, weight: .semibold))
                .foregroundStyle(Color.primary)
                .frame(width: ChatHeaderMetrics.buttonSize, height: ChatHeaderMetrics.buttonSize)
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
        if #available(iOS 26.0, *) {
            button.glassEffect(.regular.interactive(), in: Circle())
        } else {
            button.background(.ultraThinMaterial, in: Circle())
        }
    }

    // MARK: - Pending placeholder
    //
    // Shown while we've sent create_session / fork_session /
    // import_session and are still awaiting the server-side
    // session_created envelope. Mirrors the web client's
    // "Starting session…" route at packages/arm/web/src/pages/SessionPage.tsx.

    @ViewBuilder
    private var pendingView: some View {
        // Render inside the normal navigation chrome so the chat view
        // slides in seamlessly when the real session id replaces this
        // route.
        VStack(spacing: 16) {
            if let reason = sessionStore.pendingSessionErrors[sessionId] {
                Image(systemName: "exclamationmark.circle")
                    .font(.system(size: 32))
                    .foregroundStyle(.red)
                Text(sessionStore.pendingSessionTitles[sessionId] != nil ? String(localized: "Couldn't fork session") : String(localized: "Couldn't start session"))
                    .font(.subheadline)
                    .fontWeight(.semibold)
                    .foregroundStyle(.primary)
                Text(reason)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, 32)
            } else {
                ProgressView()
                    .controlSize(.large)
                    .tint(.krakiPrimary)
                Text(sessionStore.pendingSessionTitles[sessionId] != nil ? String(localized: "Copying session…") : String(localized: "Starting session…"))
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    // MARK: - Not Found

    private var notFoundView: some View {
        VStack(spacing: 12) {
            Text(verbatim: "🤷")
                .font(.system(size: 48))
            Text("Session not found")
                .font(.subheadline)
                .foregroundStyle(.secondary)
        }
        // Fill the page like the chat and pending routes, so the header
        // stays at the top instead of centering with this short content.
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    // MARK: - Helpers

    private func markReadIfFocused() {
        guard scenePhase == .active, session != nil else { return }
        appState.markSessionReadIfVisible(sessionId)
    }
}

/// Session mode control in the chat header (mirrors the Mac chat header).
/// Collapsed: a glass capsule showing the current mode. Expanded: the same
/// native tinted segmented control as the Session info sheet (drag or tap
/// the thumb; it slides and recolors) spanning the width right of back.
/// It closes only after 3s without any interaction; touching it pauses the
/// countdown and every change restarts it.
struct HeaderModePicker: View {
    /// Debug-only: keep the picker expanded (for screenshots).
    static var startsExpanded: Bool {
        #if DEBUG
        ProcessInfo.processInfo.environment["KRAKI_HEADER_MODE_EXPANDED"] == "1"
        #else
        false
        #endif
    }
    static let idleCollapse: Duration = .seconds(3)
    private static let modes: [SessionMode] = SessionMode.allCases

    let sessionId: String
    @Binding var expanded: Bool
    @Environment(AppState.self) private var appState
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    /// Reference-typed so UIKit control callbacks (which capture a copy of
    /// this view) always reach the one live countdown.
    @State private var idle = IdleCountdown()

    private var current: SessionMode { appState.sessionStore.sessionModes[sessionId] ?? .auto }

    private func modeTitle(_ mode: SessionMode) -> String {
        switch mode {
        case .safe: String(localized: "Safe")
        case .auto: String(localized: "Auto")
        case .delegate: String(localized: "Delegate")
        }
    }

    var body: some View {
        if expanded {
            TintedSegmentedControl(
                items: Self.modes.map { modeTitle($0) },
                selection: Binding(
                    get: { Self.modes.firstIndex(of: current) ?? 1 },
                    set: { index in
                        let mode = Self.modes[index]
                        guard mode != current else { return }
                        appState.commandSender?.setSessionMode(sessionId: sessionId, mode: mode)
                    }
                ),
                tintColor: UIColor(Color.modeColor(current)),
                onInteraction: { [idle, expanded = $expanded] touching in
                    if touching {
                        idle.cancel()
                    } else {
                        idle.restart(after: Self.idleCollapse) { expanded.wrappedValue = false }
                    }
                },
                transparentTrack: true
            )
            .frame(maxWidth: .infinity)
            .frame(height: 34)
            .padding(.horizontal, 5)
            .frame(height: ChatHeaderMetrics.buttonSize)
            // Same glass as the other header controls so scrolled content
            // never shows through the segment labels.
            .modifier(GlassCapsule())
            .animation(.easeInOut(duration: 0.3), value: current)
            .onAppear { scheduleCollapse() }
            .onDisappear { idle.cancel() }
            .transition(reduceMotion ? .opacity : .opacity.combined(with: .scale(scale: 0.9, anchor: .trailing)))
            .accessibilityIdentifier("chat.mode.picker")
        } else {
            Button {
                expanded = true
            } label: {
                HStack(spacing: 6) {
                    Circle().fill(Color.modeColor(current)).frame(width: 7, height: 7)
                    Text(modeTitle(current))
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(Color.primary)
                }
                .padding(.horizontal, 14)
                .frame(height: ChatHeaderMetrics.buttonSize)
                .contentShape(Capsule())
            }
            .buttonStyle(.plain)
            .fixedSize()
            .modifier(GlassCapsule())
            .accessibilityLabel("Session mode, \(modeTitle(current))")
            .accessibilityHint("Shows the session modes")
            .accessibilityIdentifier("chat.mode.collapsed")
            .transition(reduceMotion ? .opacity : .opacity.combined(with: .scale(scale: 0.9, anchor: .trailing)))
        }
    }

    private func scheduleCollapse() {
        let expanded = $expanded
        idle.restart(after: Self.idleCollapse) { expanded.wrappedValue = false }
    }
}

/// A single restartable countdown.
@MainActor
final class IdleCountdown {
    private var task: Task<Void, Never>?

    func restart(after delay: Duration, _ fire: @escaping @MainActor () -> Void) {
        guard !HeaderModePicker.startsExpanded else { return }
        task?.cancel()
        task = Task { @MainActor in
            try? await Task.sleep(for: delay)
            guard !Task.isCancelled else { return }
            fire()
        }
    }

    func cancel() {
        task?.cancel()
        task = nil
    }
}

private struct GlassCapsule: ViewModifier {
    func body(content: Content) -> some View {
        if #available(iOS 26.0, *) {
            content.glassEffect(.regular.interactive(), in: Capsule())
        } else {
            content.background(.ultraThinMaterial, in: Capsule())
        }
    }
}

enum ChatHeaderMetrics {
    static let height: CGFloat = 54
    static let buttonSize: CGFloat = 44
}

#endif
