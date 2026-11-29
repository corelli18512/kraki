/// SessionsSidebarView (macOS) — the Session list in the main window.
///
/// The window rail above it (MainWindowView) holds Search and New Session.
/// There is no device filter row on the Mac: Search matches the computer's
/// name (SessionStore.filteredSessions), which covers "sessions on device X".

#if os(macOS)
import AppKit
import SwiftUI

/// Observes the NSScrollView created by SwiftUI without replacing it or
/// measuring the list. The hidden probe has no layout cost; its local event
/// monitor only consumes imprecise mouse-wheel ticks for this list.
private struct MacSessionSmoothScrollProbe: NSViewRepresentable {
    let scrollAnchor: MacSidebarScrollAnchor

    func makeNSView(context: Context) -> MacSessionSmoothScrollProbeView {
        let view = MacSessionSmoothScrollProbeView()
        view.scrollAnchor = scrollAnchor
        return view
    }

    func updateNSView(_ nsView: MacSessionSmoothScrollProbeView, context: Context) {
        nsView.scrollAnchor = scrollAnchor
        nsView.attachToEnclosingScrollView()
    }
}

/// Keeps the rows being read in place when activity reorders the list: a
/// row moving above the viewport (another device's reply) would otherwise
/// shift every visible row by one. At the top of the list nothing is held,
/// so the row that moved up comes into view.
@MainActor
final class MacSidebarScrollAnchor {
    weak var scrollView: NSScrollView?
    /// Each laid-out row's top in the list's content coordinates.
    private var rowTops: [String: CGFloat] = [:]
    private var pending: (id: String, distance: CGFloat, until: Date)?

    /// Before the reordered list is laid out: remember the top visible row
    /// and its distance from the viewport's top.
    func listWillReorder(from old: [String], to new: [String]) {
        pending = nil
        guard let scrollView else { return }
        let viewport = scrollView.contentView.bounds
        let offset = viewport.minY
        // Rows off screen do not report: the old tops of rows that move are
        // dropped below and recorded again when they are laid out.
        let anchor = offset > 1
            ? old.first(where: { rowTops[$0].map { offset <= $0 && $0 < viewport.maxY } ?? false })
            : nil
        if let anchor, let top = rowTops[anchor],
           let oldIndex = old.firstIndex(of: anchor),
           let newIndex = new.firstIndex(of: anchor),
           oldIndex != newIndex {
            pending = (anchor, top - offset, Date().addingTimeInterval(1))
        }
        let newIndexes = Dictionary(new.enumerated().map { ($1, $0) }, uniquingKeysWith: { first, _ in first })
        for (oldIndex, id) in old.enumerated() where newIndexes[id] != oldIndex {
            rowTops[id] = nil
        }
    }

    /// A row's new position: when it is the remembered row, scroll by the
    /// distance it moved.
    func rowLaidOut(_ id: String, top: CGFloat) {
        rowTops[id] = top
        guard let pending, pending.id == id else { return }
        self.pending = nil
        guard Date() < pending.until, let scrollView else { return }
        let clip = scrollView.contentView
        let maxOffset = max(0, (scrollView.documentView?.frame.height ?? 0) - clip.bounds.height)
        let target = min(max(top - pending.distance, 0), maxOffset)
        guard abs(target - clip.bounds.minY) > 0.5 else { return }
        clip.scroll(to: NSPoint(x: clip.bounds.minX, y: target))
        scrollView.reflectScrolledClipView(clip)
    }
}

final class MacSessionSmoothScrollProbeView: NSView {
    weak var scrollAnchor: MacSidebarScrollAnchor?
    private let controller = MacSmoothWheelController()
    private let transientScrollerController = MacTransientOverlayScrollerController()
    private weak var observedScrollView: NSScrollView?
    private var localMonitor: Any?
    private var attachGeneration = 0
    private var attachRetryCount = 0

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = false
        controller.onActivityChanged = { [weak self] active in
            self?.transientScrollerController.setWheelGlideActive(active)
        }
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        attachGeneration += 1
        attachRetryCount = 0
        if window == nil { transientScrollerController.hideImmediately() }
        attachToEnclosingScrollView()
    }

    deinit {
        if let localMonitor {
            NSEvent.removeMonitor(localMonitor)
        }
    }

    func attachToEnclosingScrollView() {
        let generation = attachGeneration
        DispatchQueue.main.async { [weak self] in
            guard let self, generation == self.attachGeneration else { return }
            guard let scrollView = self.resolveSessionScrollView() else {
                guard self.window != nil, self.attachRetryCount < 20 else { return }
                self.attachRetryCount += 1
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) { [weak self] in
                    guard let self, generation == self.attachGeneration else { return }
                    self.attachToEnclosingScrollView()
                }
                return
            }
            self.attachRetryCount = 0
            self.scrollAnchor?.scrollView = scrollView
            self.transientScrollerController.attach(to: scrollView)
            guard scrollView !== self.observedScrollView else { return }
            self.observedScrollView = scrollView
            self.controller.reset()
            self.installMonitorIfNeeded()
        }
    }

    private func resolveSessionScrollView() -> NSScrollView? {
        if let enclosingScrollView { return enclosingScrollView }
        var ancestor = superview
        while let root = ancestor {
            var candidates: [NSScrollView] = []
            collectVerticalScrollViews(in: root, into: &candidates)
            if let match = candidates
                .filter({ !($0 is MacChatScrollView) })
                .max(by: { $0.bounds.height < $1.bounds.height }) {
                return match
            }
            ancestor = root.superview
        }
        return nil
    }

    private func collectVerticalScrollViews(in view: NSView, into result: inout [NSScrollView]) {
        if let scrollView = view as? NSScrollView,
           let documentView = scrollView.documentView,
           documentView.frame.height > scrollView.contentView.bounds.height + 1 {
            result.append(scrollView)
        }
        for child in view.subviews where child !== self {
            collectVerticalScrollViews(in: child, into: &result)
        }
    }

    #if DEBUG
    var debugObservedScrollView: NSScrollView? { observedScrollView }

    @discardableResult
    func debugHandleScrollEvent(_ event: NSEvent) -> Bool {
        guard let scrollView = observedScrollView else { return false }
        transientScrollerController.noteScrollEvent(event)
        return controller.handle(event, in: scrollView)
    }
    #endif

    private func installMonitorIfNeeded() {
        guard localMonitor == nil else { return }
        localMonitor = NSEvent.addLocalMonitorForEvents(matching: .scrollWheel) { [weak self] event in
            guard let self,
                  let scrollView = self.observedScrollView,
                  scrollView.window === event.window,
                  scrollView.bounds.contains(scrollView.convert(event.locationInWindow, from: nil)) else {
                return event
            }
            self.transientScrollerController.noteScrollEvent(event)
            return self.controller.handle(event, in: scrollView) ? nil : event
        }
    }
}

/// Delivers a primary click even when Kraki's window is not currently key.
///
/// AppKit normally consumes the first click only to activate an inactive
/// window. SwiftUI's tap gesture therefore never sees that click and the user
/// has to click the Session a second time. This transparent hit target opts
/// into first-mouse delivery for the left button only. Right-clicks pass
/// through untouched so the existing SwiftUI context menu remains native.
private struct MacFirstMouseTapOverlay: NSViewRepresentable {
    let action: () -> Void

    func makeNSView(context: Context) -> MacFirstMouseTapView {
        let view = MacFirstMouseTapView()
        view.action = action
        return view
    }

    func updateNSView(_ nsView: MacFirstMouseTapView, context: Context) {
        nsView.action = action
    }
}

private final class MacFirstMouseTapView: NSView {
    var action: (() -> Void)?

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = false
        setAccessibilityElement(false)
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool {
        event?.type == .leftMouseDown
    }

    override func hitTest(_ point: NSPoint) -> NSView? {
        guard bounds.contains(point) else { return nil }
        switch NSApp.currentEvent?.type {
        case .leftMouseDown, .leftMouseUp, .leftMouseDragged:
            return self
        default:
            return nil
        }
    }

    override func mouseDown(with event: NSEvent) {
        guard event.buttonNumber == 0 else { return }
        action?()
    }
}

struct SessionsSidebarView: View {
    @Environment(AppState.self) private var appState
    @Environment(\.startingComputerId) private var startingComputerId

    @Binding var selectedSessionId: String?

    /// Search owned by the window rail. Filters title, Session ID prefix, device,
    /// model and authoritative Preview without introducing a second sidebar header.
    var searchText: String = ""

    /// Triggered from the rail's "+" button.
    var onNewSession: () -> Void = {}

    /// Height of what the window lays over the bottom of the list (the
    /// connection notice): the last row can scroll above it.
    var bottomOverlayInset: CGFloat = 0

    @State private var scrollAnchor = MacSidebarScrollAnchor()
    private static let listCoordinateSpace = "sessions-sidebar-list"

    // MARK: - Derived

    private var sortedSessions: [SessionInfo] {
        appState.sessionStore.navigationOrderedSessions
    }

    private var filteredSessions: [SessionInfo] {
        appState.sessionStore.filteredSessions(sortedSessions, deviceId: nil, matching: searchText)
    }

    // MARK: - Body

    var body: some View {
        VStack(spacing: 0) {
            if filteredSessions.isEmpty && !(showsArchived && appState.sessionStore.archivedCount(deviceId: nil) > 0) {
                emptyState
            } else {
                sessionList
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        // Keyboard navigation follows what this list shows (search only: the
        // sidebar has no computer filter).
        .onChange(of: SessionListFilter(deviceId: nil, query: searchText), initial: true) { _, filter in
            appState.sessionStore.navigationFilter = filter
        }
        .onDisappear { appState.sessionStore.navigationFilter = SessionListFilter() }
        // Solid, opaque canvas — no native sidebar vibrancy/glass. One
        // flat plane; the 1px seam separating sidebar from detail is
        // drawn by the parent HStack (MainWindowView), not here, so the
        // sidebar fills edge-to-edge with no trailing inset.
        .background(Color.surfacePrimary)
    }

    // MARK: - Session list

    /// The archived group is hidden while searching.
    private var showsArchived: Bool {
        searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private var filteredSessionIDs: [String] {
        filteredSessions.map(\.id)
    }

    private var sessionList: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0, pinnedViews: []) {
                    ForEach(filteredSessions) { session in
                        sidebarRow(for: session)
                            .id(session.id)
                            .onGeometryChange(for: CGFloat.self, of: {
                                $0.frame(in: .named(Self.listCoordinateSpace)).minY
                            }) { top in
                                scrollAnchor.rowLaidOut(session.id, top: top)
                            }
                    }
                    if showsArchived {
                        ArchivedSessionsSection(selectedSessionId: $selectedSessionId, deviceFilter: nil)
                    }
                }
                .padding(.vertical, 4)
                .coordinateSpace(.named(Self.listCoordinateSpace))
            }
            .contentMargins(.bottom, bottomOverlayInset, for: .scrollContent)
            .onChange(of: appState.sessionStore.sessionListRevealId) { _, _ in
                revealRequestedSession(using: proxy)
            }
            .onChange(of: selectedSessionId) { _, id in
                // ⌘1–9, Previous/Next, Needs You and notifications select
                // rows that can be anywhere: follow them (minimal scroll).
                // Archived rows and rows hidden by Search are not in this
                // list: a request for them would linger and move it later.
                guard let id, filteredSessionIDs.contains(id) else { return }
                appState.sessionStore.sessionListRevealId = id
            }
            .onChange(of: filteredSessionIDs) { old, new in
                scrollAnchor.listWillReorder(from: old, to: new)
                // The create acknowledgement can arrive before SwiftUI has
                // materialised the new row. Retry from the row-id change so
                // the reveal is not lost during that transaction.
                revealRequestedSession(using: proxy)
            }
            .overlay(alignment: .topLeading) {
                MacSessionSmoothScrollProbe(scrollAnchor: scrollAnchor)
                    .frame(width: 1, height: 1)
            }
        }
    }

    /// Tests that lay the sidebar out in a window kept off screen set this to
    /// nil: SwiftUI animations do not advance there.
    static var revealAnimation: Animation? = .easeOut(duration: 0.22)

    private func revealRequestedSession(using proxy: ScrollViewProxy) {
        guard let target = appState.sessionStore.sessionListRevealId,
              filteredSessionIDs.contains(target) else { return }
        DispatchQueue.main.async {
            guard appState.sessionStore.sessionListRevealId == target else { return }
            // nil anchor = the minimum scroll that makes the row fully
            // visible: no movement when it already is, and pinned Sessions
            // above it stay in view instead of the list jumping to the top.
            withAnimation(Self.revealAnimation) {
                proxy.scrollTo(target, anchor: nil)
            }
            appState.sessionStore.sessionListRevealId = nil
            KLog.chat("📂 [session-list] revealed new session id=\(target.prefix(12))")
        }
    }

    private func sidebarRow(for session: SessionInfo) -> some View {
        MacSidebarSessionRow(
            session: session,
            isSelected: selectedSessionId == session.id
        )
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
        .accessibilityLabel(session.displayTitle)
        .accessibilityValue(accessibilityValue(for: session))
        .accessibilityHint("Open session")
        .accessibilityAction(.default) {
            selectSession(session.id)
        }
        .onTapGesture {
            selectSession(session.id)
        }
        .overlay {
            MacFirstMouseTapOverlay {
                selectSession(session.id)
            }
        }
        .contextMenu {
            Button(session.pinned ? String(localized: "Unpin") : String(localized: "Pin")) {
                appState.commandSender?.pinSession(sessionId: session.id, pinned: !session.pinned)
            }
            Button(appState.sessionStore.isUnread(session.id) ? String(localized: "Mark Read") : String(localized: "Mark Unread")) {
                if appState.sessionStore.isUnread(session.id) {
                    appState.commandSender?.markRead(sessionId: session.id, seq: session.lastSeq)
                } else {
                    appState.commandSender?.markUnread(sessionId: session.id)
                }
            }
            Button("Rename…") {
                // Rename lives in Session Info, which the open chat presents
                // (now, or as soon as that chat appears).
                MacSessionInfoRequest.pending = session.id
                selectSession(session.id)
                NotificationCenter.default.post(name: .macOpenSessionInfo, object: nil,
                                                userInfo: ["sessionId": session.id])
            }
            Button("Fork") {
                appState.commandSender?.forkSession(sessionId: session.id)
            }
            Button("Archive") {
                if selectedSessionId == session.id { selectedSessionId = nil }
                appState.commandSender?.archiveSession(sessionId: session.id, archived: true)
            }
            Divider()
            Button("Delete…", role: .destructive) {
                NotificationCenter.default.post(
                    name: .macDeleteSession, object: nil,
                    userInfo: ["sessionId": session.id]
                )
            }
        }
    }

    private func selectSession(_ sessionId: String) {
        selectedSessionId = sessionId
    }

    private func accessibilityValue(for session: SessionInfo) -> String {
        let preview = appState.sessionStore.sessionPreviews[session.id]
        let draft = appState.sessionStore.drafts[session.id]?.collapseWhitespace()
        let hasDraft = draft?.isEmpty == false
        let presence = appState.devicePresence(session.deviceId, startingComputerId: startingComputerId)
        let status = SessionCardStatus.resolve(
            sessionState: {
                if case .compacting = appState.messageStore.runtimeStatus(session.id) {
                    return .compacting
                }
                return session.state
            }(),
            previewType: preview?.type,
            deviceOnline: presence == .offline ? false : nil,
            hasDraft: hasDraft
        )
        // The title tag ("starting") and the ring ("Status unknown") are read too.
        let presenceLabel: String? = switch presence {
        case .starting: String(localized: "Starting")
        case .unknown: String(localized: "Status unknown")
        default: nil
        }
        // Like the row: a draft replaces the last sent preview.
        return [presenceLabel, status.accessibilityLabel(isDraft: hasDraft), hasDraft ? draft : preview?.displayText()]
            .compactMap { $0 }
            .filter { !$0.isEmpty }
            .joined(separator: ", ")
    }

    // MARK: - Empty state

    private var emptyState: some View {
        VStack(spacing: 10) {
            Spacer()
            if !searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Image(systemName: "magnifyingglass")
                    .font(.system(size: 32, weight: .light))
                    .foregroundStyle(Color.textMuted)
                Text("No matching sessions")
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(Color.textSecondary)
                Text("Try another search")
                    .font(.system(size: 11))
                    .foregroundStyle(Color.textMuted)
            } else {
                Image("KrakiLogo")
                    .resizable().interpolation(.high)
                    .frame(width: 52, height: 52)
                    .padding(.bottom, 2)
                Text("No sessions yet")
                    .font(.system(size: 12.5, weight: .medium))
                    .foregroundStyle(Color.textSecondary)
                Text("Sessions you start here, on your phone or on the web show up in this list.")
                    .font(.system(size: 11))
                    .foregroundStyle(Color.textMuted)
                    .multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer()
        }
        .padding(.horizontal, 24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    // MARK: - Footer

}

// MARK: - MacSidebarSessionRow
//
// Compact desktop Session Card: title, device/model metadata, and a
// digest-authoritative preview. The leading preview slot is reserved for
// coarse state only; it never exposes a transient tool or narration.

/// Muted enough for a dark sidebar, but clearly distinct from a sent human
/// message. Draft text and its keyboard glyph share this reminder color.
private let macDraftAccent = Color(hex: 0xC65D5D)

struct MacSidebarSessionRow: View {
    @Environment(AppState.self) private var appState
    @Environment(\.startingComputerId) private var startingComputerId
    let session: SessionInfo
    let isSelected: Bool

    private var device: DeviceSummary? {
        appState.deviceStore.devices[session.deviceId]
    }

    private var preview: SessionPreview? {
        appState.sessionStore.sessionPreviews[session.id]
            ?? appState.sessionStore.archivedPreview(session.id)
    }

    /// The dot before the machine name and the tag next to the title (as
    /// on iPhone and web).
    private var devicePresence: DevicePresence {
        projection.devicePresence(awaitingGreeting: appState.deviceStore.pendingGreetingIds.contains(session.deviceId))
    }

    private var projection: SessionCardProjection {
        SessionCardProjection.make(
            session: session,
            device: device,
            preview: preview,
            draft: appState.sessionStore.drafts[session.id],
            isCompacting: {
                if case .compacting = appState.messageStore.runtimeStatus(session.id) { return true }
                return false
            }(),
            pendingInputs: appState.commandSender?.pendingInputs(session.id) ?? [],
            isDeliveryOnline: appState.isFullyOnline,
            presenceKnown: appState.hasCompletedInitialConnect,
            deviceStarting: session.deviceId == startingComputerId,
            modelName: appState.deviceStore.modelDisplayName(session.model, deviceId: session.deviceId, agent: session.agent)
        )
    }

    var body: some View {
        card
            .padding(.horizontal, 6)
            .padding(.vertical, 1)
    }

    private var card: some View {
        HStack(alignment: .top, spacing: 10) {
            // Match the iOS card's top-weighted identity column: the avatar
            // aligns with the title region instead of the three-row block's
            // vertical midpoint. Coarse state stays in the preview slot.
            AgentAvatar(
                agent: session.agent,
                model: session.model,
                sessionId: session.id,
                size: .sm
            )
            .padding(.top, 2)

            VStack(alignment: .leading, spacing: 2) {
                titleRow
                    .frame(height: 17)
                metadataRow
                    .frame(minHeight: 15)
                previewRow
                    .frame(height: 17)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 7)
        .background(
            RoundedRectangle(cornerRadius: 7, style: .continuous)
                .fill(rowBackground)
        )
    }

    private var rowBackground: Color {
        isSelected ? Color.krakiPrimary.opacity(0.15) : .clear
    }

    private var titleRow: some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Text(projection.title)
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(Color.textTitle)
                .lineLimit(1)

            // "offline" / "starting"; the title truncates first.
            DevicePresenceTitleTag(presence: devicePresence)
                .accessibilityIdentifier("mac.sessionRow.presenceTag")

            if projection.isPinned {
                Image(systemName: "pin.fill")
                    .font(.system(size: 8, weight: .bold))
                    .foregroundStyle(Color.krakiPrimary)
            }

            Spacer(minLength: 4)

            if projection.isUnread {
                Circle()
                    .fill(Color.red)
                    .frame(width: 7, height: 7)
            }

            if !projection.timeLabel.isEmpty {
                Text(projection.timeLabel)
                    .font(.system(size: 10))
                    .foregroundStyle(Color.textMuted)
                    .fixedSize()
            }
        }
    }

    private var metadataRow: some View {
        SessionCardMetadataRow(machineName: projection.machineName, model: projection.model,
                               effort: projection.effortLabel, sessionId: session.id,
                               font: .system(size: 10), deviceColor: .textSecondary, modelColor: .textMuted,
                               presence: devicePresence)
    }

    @ViewBuilder
    private var previewRow: some View {
        HStack(spacing: 5) {
            MacSessionStatusGlyph(status: projection.status, hasDraft: projection.isDraft)

            if let previewText = projection.previewText {
                Text(previewText)
                    .font(.system(size: 11))
                    // Offline: dimmed with its wifi-off glyph (as iPhone and web).
                    .foregroundStyle(projection.isDraft ? macDraftAccent
                                     : projection.status == .offline ? Color.textMuted : Color.sessionPreviewText)
                    .lineLimit(1)
                    .truncationMode(.tail)
            } else {
                Text("Session created")
                    .font(.system(size: 11))
                    .foregroundStyle(Color.textMuted)
                    .italic()
                    .lineLimit(1)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel([projection.statusAccessibilityLabel, projection.previewText ?? String(localized: "Session created")]
            .compactMap { $0 }.joined(separator: ": "))
        .help(projection.statusAccessibilityLabel ?? "")
    }
}

/// Preserve the automation entry point; both platforms now use the same glyph.
struct MacCompactingStatusGlyph: View {
    var body: some View { CompactingStatusGlyph() }
}

/// A fixed 16pt leading slot that expresses coarse Session state without
/// using loading language. The animated dots mean "active work"; they do
/// not imply progress, network loading, or a specific tool call.
private struct MacSessionStatusGlyph: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    let status: SessionCardStatus
    var hasDraft: Bool = false

    var body: some View {
        Group {
            switch status {
            case .active:
                activityDots
            case .compacting:
                MacCompactingStatusGlyph()
            case .delivery(let delivery):
                SessionPreviewStatusGlyph(kind: .delivery(delivery))
            case .waiting:
                LucideIcon(.messageCircleQuestion,
                           size: 14,
                           strokeWidth: 2.2,
                           color: Color(hex: 0xD97706))
            case .approval:
                LucideIcon(.shieldQuestion,
                           size: SessionStatusGlyphMetrics.approvalSize,
                           strokeWidth: 2.2,
                           color: Color(hex: 0xD97706))
            case .error:
                LucideIcon(.circleSlash,
                           size: 14,
                           strokeWidth: 2.2,
                           color: Color.red)
            case .offline:
                Image(systemName: "wifi.slash")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(Color.textMuted)
            case .agentMessage:
                LucideIcon(.botMessageSquare,
                           size: SessionStatusGlyphMetrics.agentSize,
                           strokeWidth: 1.9,
                           color: Color.krakiPrimary)
            case .humanMessage:
                if hasDraft {
                    LucideIcon(.keyboard,
                               size: 14,
                               strokeWidth: 2,
                               color: macDraftAccent)
                } else {
                    LucideIcon(.circleUser,
                               size: SessionStatusGlyphMetrics.humanSize,
                               strokeWidth: 1.9,
                               color: Color.textSecondary)
                }
            case .idle:
                Color.clear
            }
        }
        .frame(width: 16, height: 16, alignment: .center)
        .accessibilityHidden(true)
    }

    private var activityDots: some View {
        MacSessionActivityDots(
            color: NSColor(Color.krakiPrimary),
            reduceMotion: reduceMotion
        )
        .frame(width: 14, height: 14)
    }
}

#if DEBUG

struct MacSessionSpeakerGlyphRegressionView: View {
    private let rows: [(String, SessionState, String?, Bool?, Bool)] = [
        ("Human · user_message", .idle, "user_message", true, false),
        ("Agent · agent_message", .idle, "agent_message", true, false),
        ("Human · draft", .idle, "agent_message", true, true),
        ("Active", .active, "agent_message", true, false),
        ("Compacting", .compacting, "agent_message", true, false),
        ("Question", .idle, "question", true, false),
        ("Permission", .idle, "permission", true, false),
        ("Error", .idle, "error", true, false),
        ("Offline", .idle, "user_message", false, false),
        ("Legacy unknown", .idle, "message", true, false),
    ]

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(rows.enumerated()), id: \.offset) { _, row in
                HStack(spacing: 8) {
                    MacSessionStatusGlyph(
                        status: SessionCardStatus.resolve(
                            sessionState: row.1,
                            previewType: row.2,
                            deviceOnline: row.3,
                            hasDraft: row.4
                        ),
                        hasDraft: row.4
                    )
                    Text(row.0)
                        .font(.system(size: 12))
                        .foregroundStyle(Color.textSecondary)
                    Spacer(minLength: 0)
                }
                .frame(height: 26)
                if row.0 != rows.last?.0 {
                    Divider().opacity(0.35)
                }
            }
        }
        .padding(12)
        .frame(width: 240)
        .background(Color.surfacePrimary)
    }
}
#endif

#endif
