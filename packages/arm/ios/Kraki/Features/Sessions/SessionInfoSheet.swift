#if os(iOS)
/// SessionInfoSheet — Detail sheet for session metadata and usage.
///
/// Presented from the session detail "more" button as a medium-detent sheet.
/// Dismiss with the standard swipe-down gesture — no explicit Done button.

import SwiftUI

struct SessionInfoSheet: View {
    @Environment(AppState.self) private var appState
    @Environment(\.dismiss) private var dismiss
    let session: SessionInfo

    @State private var showDeleteConfirmation = false
    @State private var editingTitle = false
    @State private var titleDraft = ""
    @FocusState private var titleFieldFocused: Bool

    private var usage: SessionUsage? {
        appState.sessionStore.sessionUsage[session.id]
    }

    private var device: DeviceSummary? {
        appState.deviceStore.devices[session.deviceId]
    }

    private var version: String? {
        appState.deviceStore.deviceVersions[session.deviceId]
    }

    private var availableModels: [String] {
        // Prefer the slice for this session's agent; fall back to the
        // device-wide union if the session predates multi-agent or
        // the tentacle hasn't yet re-greeted with the new shape.
        appState.deviceStore.models(for: session.deviceId, agentId: session.agent)
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 20) {
                    // Mode lives in the chat header now (single entry point).
                    sessionSection
                    usageSection
                    deviceSection
                    actionsSection
                }
                .padding(.horizontal)
                .padding(.bottom)
            }
            .navigationTitle("Session Info")
            .navigationBarTitleDisplayMode(.inline)
            .navigationDestination(for: ModelPickerNav.self) { _ in
                ModelPickerScreen(session: session)
                    .environment(appState)
            }
            .alert("Delete Session", isPresented: $showDeleteConfirmation) {
                Button("Cancel", role: .cancel) {}
                Button("Delete", role: .destructive) {
                    appState.commandSender?.deleteSession(sessionId: session.id)
                    // Dismiss the sheet AND signal MainTabView to
                    // pop the session navigation stack — otherwise
                    // the user lands on a "Session not found"
                    // placeholder where the deleted session used to
                    // be, instead of the session list.
                    dismiss()
                    appState.sessionStore.popToSessionListSignal &+= 1
                }
            } message: {
                Text("This will permanently delete this session and all its messages.")
            }
        }
        .presentationDetents([.medium, .large])
    }

    // MARK: - Session

    private var sessionSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            sectionHeader(String(localized: "Session"))

            titleRow
            infoRow(String(localized: "Agent"), value: AgentInfo.from(session.agent).label)
            modelRow
            infoRow(String(localized: "Created"), value: session.createdAt.formatted(date: .abbreviated, time: .shortened))
        }
    }

    /// Title row with inline edit affordance. Tapping the row puts the
    /// title into edit mode (matches the web `SessionInfoPanel`
    /// behaviour): pencil glyph indicates the row is renameable; the
    /// TextField commits on submit / blur. Submitting an empty string
    /// clears the manual title and reverts to the auto-generated one
    /// (`rename_session` payload contract).
    @ViewBuilder
    private var titleRow: some View {
        infoRow(label: String(localized: "Title")) {
            if editingTitle {
                TextField("Session title", text: $titleDraft)
                    .multilineTextAlignment(.trailing)
                    .submitLabel(.done)
                    .textInputAutocapitalization(.sentences)
                    .focused($titleFieldFocused)
                    .onSubmit { commitTitleEdit() }
                    .onChange(of: titleFieldFocused) { _, focused in
                        // Treat blur as "save" — same as web's onBlur.
                        if !focused && editingTitle { commitTitleEdit() }
                    }
            } else {
                Button {
                    titleDraft = session.title ?? session.autoTitle ?? ""
                    editingTitle = true
                    // Defer focus until the TextField has been
                    // instantiated; without this, .focused() can't
                    // attach before the same runloop tick ends.
                    DispatchQueue.main.async { titleFieldFocused = true }
                } label: {
                    HStack(spacing: 4) {
                        Text(session.displayTitle)
                            .foregroundStyle(.primary)
                            .multilineTextAlignment(.trailing)
                            .lineLimit(1)
                            .truncationMode(.middle)
                        LucideIcon(.pencil, size: 11, strokeWidth: 2, color: .secondary)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
        }
    }

    private func commitTitleEdit() {
        if let title = session.titleEdit(titleDraft) {
            appState.commandSender?.renameSession(sessionId: session.id, title: title)
        }
        editingTitle = false
        titleFieldFocused = false
    }

    /// Tappable model row that pushes the in-sheet model picker.
    /// Mirrors the picker UX in `NewSessionSheet` so the same gesture
    /// is used to choose a model in both surfaces.
    @ViewBuilder
    private var modelRow: some View {
        let label = appState.deviceStore.modelDisplayName(session.model, deviceId: session.deviceId, agent: session.agent) ?? String(localized: "Select")
        let canTap = !availableModels.isEmpty
        if canTap {
            NavigationLink(value: ModelPickerNav()) {
                infoRow(label: String(localized: "Model")) {
                    HStack(spacing: 4) {
                        Text(label)
                            .foregroundStyle(.primary)
                            .multilineTextAlignment(.trailing)
                        Image(systemName: "chevron.right")
                            .font(.caption2)
                            .foregroundStyle(.tertiary)
                    }
                }
            }
            .buttonStyle(.plain)
        } else if let model = appState.deviceStore.modelDisplayName(session.model, deviceId: session.deviceId, agent: session.agent) {
            infoRow(String(localized: "Model"), value: model)
        }
    }

    // MARK: - Usage

    @ViewBuilder
    private var usageSection: some View {
        if let usage {
            VStack(alignment: .leading, spacing: 8) {
                sectionHeader(String(localized: "Usage"))

                contextRow(usage: usage)

                tokenRow(String(localized: "Input tokens"), count: usage.inputTokens)
                tokenRow(String(localized: "Output tokens"), count: usage.outputTokens)
                tokenRow(String(localized: "Cache read"), count: usage.cacheReadTokens)
                tokenRow(String(localized: "Cache write"), count: usage.cacheWriteTokens)

                Divider()

                infoRow(String(localized: "Total cost"), value: formatCost(usage.totalCost), keepsValueOnOneLine: true)
                if usage.totalDurationMs > 0 {
                    infoRow(String(localized: "Duration"), value: formatDuration(usage.totalDurationMs),
                            keepsValueOnOneLine: true)
                }
            }
        }
    }

    /// Hard ceiling for the session's current model, if the adapter
    /// publishes one. Looked up via the session's agent slice on the
    /// device (so two agents on the same tentacle can advertise the
    /// same model id with different context windows).
    private var contextWindow: Int? {
        guard let model = session.model else { return nil }
        return appState.deviceStore
            .modelDetails(for: session.deviceId, agentId: session.agent)
            .first(where: { $0.id == model })?.contextWindow
    }

    /// Renders a "Context" row when we have both the per-turn prompt
    /// usage from tentacle (`SessionUsage.contextTokens`) and the
    /// model's ceiling. Without the ceiling we still surface the raw
    /// token count so the value isn't silently dropped.
    @ViewBuilder
    private func contextRow(usage: SessionUsage) -> some View {
        if let used = usage.contextTokens {
            if let ceiling = contextWindow, ceiling > 0 {
                let ratio = min(1.0, Double(used) / Double(ceiling))
                let percent = Int((ratio * 100).rounded())
                VStack(alignment: .leading, spacing: 6) {
                    infoRow(label: String(localized: "Context")) {
                        Text(verbatim: "\(formatTokenCount(used)) / \(formatTokenCount(ceiling))  ·  \(percent)%")
                            .foregroundStyle(.primary)
                            .multilineTextAlignment(.trailing)
                    }
                    ProgressView(value: ratio)
                        .tint(contextBandColor(ratio: ratio))
                }
            } else {
                tokenRow(String(localized: "Context"), count: used)
            }
        }
    }

    /// Green below 60%, amber under 85%, red above. Matches the
    /// "approach the ceiling" mental model.
    private func contextBandColor(ratio: Double) -> Color {
        if ratio >= 0.85 { return .red }
        if ratio >= 0.60 { return Color(hex: 0xFBBF24) }
        return .green
    }

    // MARK: - Device

    @ViewBuilder
    private var deviceSection: some View {
        if let device {
            VStack(alignment: .leading, spacing: 8) {
                sectionHeader(String(localized: "Device"))

                // Tapping the device row switches to the Devices tab and
                // opens the device; the chat stays on the Sessions tab
                // (K-306). Dismisses the sheet AND triggers
                // cross-tab navigation via `DeviceStore.navigateToDeviceId`
                // which `MainTabView` watches.
                Button {
                    dismiss()
                    appState.deviceStore.navigateToDeviceId = device.id
                } label: {
                    infoRow(label: String(localized: "Name")) {
                        HStack(spacing: 4) {
                            Text(device.name)
                                .foregroundStyle(.primary)
                                .multilineTextAlignment(.trailing)
                            Image(systemName: "chevron.right")
                                .font(.caption2)
                                .foregroundStyle(.tertiary)
                        }
                    }
                }
                .buttonStyle(.plain)

                infoRow(label: String(localized: "Status")) {
                    // "Unknown" with a ring before this launch's first sign-in.
                    let presence = appState.devicePresence(device.id)
                    HStack(spacing: 4) {
                        DevicePresenceDot(presence: presence)
                            .accessibilityHidden(true)
                        Text(presence.statusLabel)
                            .foregroundStyle(.primary)
                    }
                }

                if let version {
                    infoRow(String(localized: "Version"), value: version)
                }
            }
        }
    }

    // MARK: - Actions (Fork / Delete row)

    /// Side-by-side action row. Fork (krakiPrimary) on the left,
    /// Delete (destructive red) on the right. Equal half-widths
    /// inside the same horizontal stack so they read as a paired
    /// affordance rather than two separate sections.
    private var actionsSection: some View {
        HStack(spacing: 12) {
            forkButton
                .buttonStyle(.bordered)
                .controlSize(.regular)
                .tint(.krakiPrimary)

            deleteButton
                .buttonStyle(.bordered)
                .controlSize(.regular)
                .tint(.red)
        }
    }

    private var forkButton: some View {
        Button {
            // Close the sheet first; the fork opens as a push on top of this
            // chat when it is ready (usually one round trip), so the two
            // transitions never overlap.
            let sourceId = session.id
            let sender = appState.commandSender
            dismiss()
            Task { @MainActor in
                try? await Task.sleep(for: .milliseconds(150))
                sender?.forkSession(sessionId: sourceId)
            }
        } label: {
            HStack(spacing: 5) {
                LucideIcon(.gitFork, size: 16, color: .krakiPrimary)
                Text("Fork")
                    .font(.subheadline)
            }
            .frame(maxWidth: .infinity)
        }
    }

    private var deleteButton: some View {
        Button(role: .destructive) {
            showDeleteConfirmation = true
        } label: {
            HStack(spacing: 5) {
                Image(systemName: "trash")
                    .font(.subheadline)
                Text("Delete")
                    .font(.subheadline)
            }
            .frame(maxWidth: .infinity)
        }
    }

    // MARK: - Helpers

    private func sectionHeader(_ title: String) -> some View {
        Text(title)
            .font(.caption.weight(.semibold))
            .textCase(.uppercase)
            .foregroundStyle(.secondary)
    }

    /// `keepsValueOnOneLine`: numbers (cost, duration, tokens) never break
    /// mid-number at large text sizes; the label wraps instead.
    private func infoRow(_ label: String, value: String, keepsValueOnOneLine: Bool = false) -> some View {
        infoRow(label: label) {
            Text(value)
                .foregroundStyle(.primary)
                .multilineTextAlignment(.trailing)
                .fixedSize(horizontal: keepsValueOnOneLine, vertical: false)
                .layoutPriority(keepsValueOnOneLine ? 1 : 0)
        }
    }

    /// Shared row layout. All values surfaced in the sheet go through
    /// this helper so the label / value typography matches pixel-for-
    /// pixel across every row (Title, Model, Name, tokens, cost, …).
    @ViewBuilder
    private func infoRow<Trailing: View>(
        label: String,
        @ViewBuilder trailing: () -> Trailing
    ) -> some View {
        HStack(spacing: 8) {
            Text(label)
                .foregroundStyle(.secondary)
            Spacer(minLength: 8)
            trailing()
        }
        .font(.subheadline)
        .contentShape(Rectangle())
    }

    private func tokenRow(_ label: String, count: Int) -> some View {
        // Use the same plain `infoRow(_:value:)` rendering as every
        // other value so token rows match exactly. Tokens drop the
        // monospaced-digit treatment so the visual baseline lines up
        // with non-numeric values like the model name or the date.
        infoRow(label, value: formatTokenCount(count), keepsValueOnOneLine: true)
    }
}

// MARK: - Model picker (pushed inside the sheet's NavigationStack)

/// Hashable navigation token. We don't carry the session inline —
/// `ModelPickerScreen` re-reads from the store so it stays in sync
/// with any background updates while the picker is open.
private struct ModelPickerNav: Hashable {}

/// In-sheet model picker. Reuses the same `ModelPickerCard` component
/// the New Session sheet uses, so reasoning-effort segmentation, the
/// glass card look, and selection chevrons all behave identically.
/// Applies the chosen model + effort live via `setSessionModel`, and follows
/// the session's model when the computer restates it (a rejected change
/// reverts, K-010) so the checkmark and a later effort change use it.
struct ModelPickerScreen: View {
    @Environment(AppState.self) private var appState
    @Environment(\.dismiss) private var dismiss
    let session: SessionInfo

    @State private var selectedModel: String
    @State private var reasoningEffort: ReasoningEffort?

    init(session: SessionInfo) {
        self.session = session
        _selectedModel = State(initialValue: session.model ?? "")
        _reasoningEffort = State(
            initialValue: session.reasoningEffort
                ?? session.model.flatMap { SessionPrefs.lastEffort(model: $0) }
        )
    }

    private var models: [String] {
        appState.deviceStore.models(for: session.deviceId, agentId: session.agent)
    }

    private var modelDetails: [ModelDetail] {
        appState.deviceStore.modelDetails(for: session.deviceId, agentId: session.agent)
    }

    private var liveModel: String? { appState.sessionStore.sessions[session.id]?.model }
    private var liveEffort: ReasoningEffort? { appState.sessionStore.sessions[session.id]?.reasoningEffort }

    var body: some View {
        ScrollView {
            ModelPickerCard(
                models: models,
                modelDetails: modelDetails,
                selectedModel: selectedModel,
                reasoningEffort: $reasoningEffort,
                onSelect: { model in
                    selectedModel = model
                    SessionPrefs.saveLastModel(
                        deviceId: session.deviceId,
                        agentId: session.agent,
                        model: model
                    )
                    appState.commandSender?.setSessionModel(
                        sessionId: session.id,
                        model: model,
                        reasoningEffort: reasoningEffort
                    )
                },
                onEffortChange: { effort in
                    SessionPrefs.saveLastEffort(model: selectedModel, effort: effort)
                    // Live-apply the new effort to the running session.
                    appState.commandSender?.setSessionModel(
                        sessionId: session.id,
                        model: selectedModel,
                        reasoningEffort: effort
                    )
                }
            )
            .padding(.horizontal)
            .padding(.top, 8)
        }
        .onChange(of: liveModel) { _, model in
            if let model, !model.isEmpty { selectedModel = model }
        }
        .onChange(of: liveEffort) { _, effort in
            reasoningEffort = effort ?? liveModel.flatMap { SessionPrefs.lastEffort(model: $0) }
        }
        .navigationTitle("Model")
        .navigationBarTitleDisplayMode(.inline)
    }
}

#endif
