/// Connection lifecycle: dev connect, relay switching, sign out, foreground/background, connection state and auth callbacks.

import SwiftUI
import Observation

extension AppState {
    /// Lifecycle hints may be optimistic during a cold/background launch.
    /// Activity reporting additionally requires actual OS activation.
    static func isPlatformActiveForActivityReporting() -> Bool {
        guard Thread.isMainThread else { return false }
        return MainActor.assumeIsolated {
            #if os(macOS)
            NSApp.isActive
            #else
            UIApplication.shared.applicationState == .active
            #endif
        }
    }

    func updateReadVisibility(appForeground: Bool, conversationVisible: Bool) {
        let becameReadable = appForeground && conversationVisible
            && (!isAppForeground || !isConversationWindowVisible)
        isAppForeground = appForeground
        isConversationWindowVisible = conversationVisible
        foregroundActivity.refresh()
        guard becameReadable, let sessionId = sessionStore.activeSessionId else { return }
        markSessionReadIfVisible(sessionId)
        SessionNotifications.removeDelivered(forSession: sessionId)
    }

    /// Connect to local relay with open auth — DEBUG only.
    /// Bypasses pairing and OAuth for fast dev iteration.
    ///
    /// The default `relayURL` is `wss://relay.kraki.chat` (prod) for
    /// all build configurations, so this dev path explicitly forces
    /// the URL to the local `pnpm dev` relay (`ws://localhost:4400`,
    /// matching `scripts/dev-local.ts`'s default relay port). On the iOS
    /// Simulator `localhost` resolves to the host Mac, so this just
    /// works when the dev daemon is up.
    func devConnect(port overridePort: Int? = nil) {
        #if DEBUG
        // Local dev is a process-scoped open-auth identity. Keep production
        // pairing/device credentials and RSA keys intact so entering dev mode
        // cannot sign the user's real app out.
        authManager?.pairingToken = nil
        authManager?.usesEphemeralOpenAuth = true
        // `KRAKI_LOCAL_RELAY_PORT` env override matches `scripts/dev-local.ts`.
        let port = overridePort.map(String.init) ?? ProcessInfo.processInfo.environment["KRAKI_LOCAL_RELAY_PORT"] ?? "4400"
        let devURL = "ws://localhost:\(port)"
        relayURL = devURL
        // Intentionally NOT persisting to App Group — the dev URL is
        // ephemeral; cold launch should always default back to prod.
        // Otherwise a debug install can leave `ws://localhost:4000`
        // baked into shared defaults on a physical phone where it
        // can never resolve.
        connectionStatus = .connecting
        if wsClient?.relayURL != devURL {
            // setRelayURL tears down the old socket and schedules the replacement
            // on the next runloop. Do not also call connect() here: that creates
            // two local sockets with different open-auth device IDs/Pulse epochs.
            wsClient?.setRelayURL(devURL)
        } else {
            wsClient?.connect()
        }
        #endif
    }

    func disconnect() {
        wsClient?.disconnect()
        connectionStatus = .disconnected
    }

    /// Switch to a new relay URL (e.g. after a `wrong_region` redirect),
    /// persist it across launches, and reconnect.
    func redirectToRelay(_ newURL: String) {
        KLog.d("🔀 Redirecting to relay: \(newURL)")
        relayURL = newURL
        Self.sharedDefaults.set(newURL, forKey: Self.relayURLKey)
        wsClient?.setRelayURL(newURL)
    }

    /// Clear any persisted relay URL so the next launch falls back to the
    /// default. Used during logout so a fresh login goes through the
    /// dispatcher and gets re-pinned to the correct region. The default is
    /// the one a cold launch picks (a debug build's `KRAKI_RELAY_URL` too).
    func clearStoredRelayURL() {
        Self.sharedDefaults.removeObject(forKey: Self.relayURLKey)
        relayURL = Self.resolveDefaultRelayURL()
    }

    #if os(iOS)
    /// The Welcome screen offers "Sign in with GitHub" once the relay has
    /// answered `auth_info`. Logging out and account deletion close the
    /// socket and forget that answer, and nothing reconnected until the app
    /// was relaunched (P12 F2). Called when the Welcome screen shows or
    /// comes back to the foreground: connect to the relay a cold launch
    /// would use, and `bootstrapAuth` asks for `auth_info` again.
    func requestSignInOptionsIfNeeded() {
        guard githubClientId == nil, !hasStoredCredentials, connectionStatus == .awaitingLogin,
              pairingInFlightSince == nil, UIApplication.shared.applicationState != .background,
              let wsClient, wsClient.state == .disconnected else { return }
        if wsClient.relayURL == relayURL {
            wsClient.connect()
        } else {
            wsClient.setRelayURL(relayURL)
        }
    }
    #endif

    /// Sign the user out: drop the WS, wipe stored credentials, and
    /// reset everything to the pre-login state so RootView routes
    /// back to the login screen.
    func logout() {
        #if KRAKI_DIAG
        KrakiDiag.phase("logout")
        #endif
        #if os(iOS)
        // Before the socket closes: stop pushes to this device, clear its
        // notifications (C2 of the 2026-10-01 review).
        pushManager?.handleSignOut()
        #elseif os(macOS)
        Self.onMacNotificationsMain { $0.handleSignOut(appState: self) }
        #endif
        #if os(macOS)
        signedOutByUser = true
        #endif
        wsClient?.disconnect()
        #if os(macOS)
        localLink?.stop()
        #endif
        resetIdentity(clearRelayURL: true)
    }

    /// The "Log out?" alert's message: logging out discards what this device
    /// has not delivered yet, so say so (K-037).
    var logoutConfirmationMessage: String {
        (logoutLossNotice + [String(localized: "You'll need to scan a pairing QR or sign in again to reconnect.")])
            .joined(separator: "\n\n")
    }

    /// What logging out would discard or leave running, one paragraph each;
    /// empty when nothing is pending. Also shown by "Log Out and Connect".
    var logoutLossNotice: [String] {
        let working = sessionStore.sessions.values.filter { $0.state == .active || $0.state == .compacting }.count
        return Self.logoutLossNotice(
            unsent: commandSender?.unsentMessageCount ?? 0,
            drafts: unsentDraftCount,
            working: working
        )
    }

    /// Composer drafts with text in them, of Sessions the user can see.
    /// Signing out (or a device revocation) discards them with the rest of
    /// the account's state.
    var unsentDraftCount: Int {
        sessionStore.listedDrafts.values.filter { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }.count
    }

    static func logoutLossNotice(unsent: Int, drafts: Int, working: Int) -> [String] {
        var parts: [String] = []
        if unsent > 0 {
            parts.append(String(localized: "\(unsent) messages haven't been delivered yet. Logging out discards them."))
        }
        if drafts > 0 {
            parts.append(String(localized: "\(drafts) drafts haven't been sent. Logging out discards them."))
        }
        if working > 0 {
            parts.append(String(localized: "\(working) sessions are still working. They keep running on your computer."))
        }
        return parts
    }

    /// Drop everything tied to the current device identity: credentials, the
    /// decrypt pipeline (its router caches the old private key), Pulse
    /// streams, and the per-account stores and outbox. Used by sign-out and
    /// when the relay proves the stored credentials invalid (device removed,
    /// key mismatch); without it a re-pair in the same process could not
    /// decrypt anything and a different account would inherit old state.
    func resetIdentity(clearRelayURL: Bool) {
        foregroundActivity.stop()
        pulseManager?.resetForIdentityChange()
        // The old decrypt pipeline may already have queued main-actor work.
        // Retire its router as well as the transport before clearing stores.
        messageRouter?.retireIdentity()
        let router = MessageRouter(appState: self)
        messageRouter = router
        wsClient?.onMessage = { [weak router] data in router?.handleRawMessage(data) }
        authManager?.clearStoredCredentials()
        // A new sign-in is a new device: computers pair it again.
        resetDeviceTrust()
        preferencesManager?.resetVocabulary()
        preferencesManager?.resetTheme()
        if clearRelayURL { clearStoredRelayURL() }
        deviceId = nil
        user = nil
        // The next account must not see this one's picture.
        if Thread.isMainThread {
            MainActor.assumeIsolated { AccountAvatarStore.shared.clear() }
        } else {
            Task { @MainActor in AccountAvatarStore.shared.clear() }
        }
        githubClientId = nil
        relayVersion = nil
        voiceCapability = nil
        iosVoiceComposer.discard()
        voiceInputController.forgetLease()
        #if os(iOS)
        pushManager?.syncApplicationBadge(unreadSessionIDs: [])
        #endif
        lastError = nil
        reconnectAttempt = 0
        hasCompletedInitialConnect = false
        pairingInFlightSince = nil
        connectionStatus = .awaitingLogin
        sessionStore.reset()
        deviceStore.reset()
        messageStore.reset()
        commandSender?.reset()
        messageProvider?.clear()
        sessionSubscriptionController = SessionSubscriptionController(host: self)
    }

    /// Another account signed in on this device: drop the previous
    /// account's sessions, drafts, devices, cached conversations and unsent
    /// messages, as sign-out does, keeping the new sign-in's credentials.
    func clearPreviousAccountData() {
        iosVoiceComposer.discard()
        commandSender?.reset()
        messageProvider?.clear()
        sessionStore.reset()
        deviceStore.reset()
        messageStore.reset()
    }

    /// Called when the app returns to foreground. Reset backoff and
    /// kick a fresh connect immediately so the user doesn't have to
    /// wait out a long backoff timer that started in the background.
    func handleForegroundRehydrate(forceReconnect: Bool = false) {
        #if os(iOS)
        // Back before a deferred teardown ran: nothing was closed.
        if backgroundVoiceFinisher.isActive { backgroundVoiceFinisher.cancel(); backgroundVoiceClientID = nil }
        let keptSocket = backgroundSocketGrace.resume()
        // The kept socket may have gone half-open while suspended: prove it
        // now instead of waiting for the 22 s liveness ping.
        if keptSocket { wsClient?.probeAfterResume() }
        #else
        let keptSocket = false
        #endif
        if isInBackground {
            isInBackground = false
            // The debounce restarts now: a quick foreground reconnect never
            // shows "Reconnecting".
            updateReconnectingIndicator()
        }
        #if KRAKI_DIAG
        KrakiDiag.phase("active")
        #endif
        noteVisible(keptSocket: keptSocket)
        #if KRAKI_DIAG && !KRAKI_DIAG_TEST_BUILD
        // A notice deferred behind an open permission prompt gets another chance.
        if connectionStatus == .connected { Task { @MainActor in PerformanceNotice.shared.authenticated() } }
        #endif
        updateReadVisibility(appForeground: true, conversationVisible: true)
        #if os(iOS)
        Task { await pushManager?.handleForeground() }
        #endif
        voiceInputController.resumeWarmConnection()
        // A first sign-in that was interrupted by going to the background
        // (no auth_ok yet) must resume too; only skip when there is nothing
        // to sign in with (the login/pairing screen owns that connection).
        #if os(macOS)
        let hasCredentials = isSigningInWithCredentials
        // Launch connects once it knows which credential to use.
        if launchResolvingCredentials, !hasCompletedInitialConnect { return }
        #else
        let hasCredentials = hasStoredCredentials
        #endif
        guard hasCompletedInitialConnect || hasCredentials else { return }
        if !forceReconnect, let wsClient, wsClient.state != .disconnected { return }
        wsClient?.resetBackoffAndReconnect()
    }

    /// Called when the app moves to background. Close the WS so the
    /// relay marks this device offline immediately and starts routing
    /// to APNs. Otherwise the relay would skip APNs for ~30s while it
    /// waits for a pong from the dead socket.
    ///
    /// Called when the app moves to background. We pre-empt the
    /// system-level idle-timeout disconnect by tearing down the WS
    /// before iOS suspends us. That way the relay marks this device
    /// offline immediately and starts routing to APNs. Otherwise the
    /// relay would skip APNs for ~30s while it waits for a pong from
    /// the dead socket.
    ///
    /// Messages need no explicit flush: every write is committed to the WAL,
    /// and `MessageDatabase.scheduleCheckpoint` copies it into the database
    /// file in the background. We still flush the SessionStore /
    /// DeviceStore JSON snapshots so debounced writes don't get lost.
    func handleInactive() {
        #if KRAKI_DIAG
        KrakiDiag.phase("inactive")
        #endif
        // Returning from the background passes `.inactive` 0.2–0.5 s before
        // `.active` (diag). Start the socket now instead of waiting.
        if isInBackground { startForegroundConnectEarly() }
        #if os(iOS)
        if let owner = iosVoiceComposer.sessionID { iosVoiceComposer.depart(sessionID: owner) }
        #endif
        updateReadVisibility(appForeground: false, conversationVisible: false)
    }

    func handleBackground() {
        isInBackground = true
        stability.appHidden()
        messageRouter?.replyMetrics.backgrounded()
        noteOrderlyExit()
        updateReconnectingIndicator()
        #if KRAKI_DIAG
        KrakiDiag.phase("background", pending: commandSender?.outbox.values.reduce(0) { $0 + $1.count } ?? 0)
        #endif
        updateReadVisibility(appForeground: false, conversationVisible: false)
        sessionStore.flushCache()
        deviceStore.flushCache()
        #if os(iOS)
        // A sent voice message still being corrected: keep the voice and relay
        // sockets for a short background task so it goes out as it would in
        // the foreground. Otherwise (or if that runs out) keep everything
        // heard — a draft, or a not-sent bubble with the original transcript.
        if case .staged(let clientID) = iosVoiceComposer.operation?.phase {
            backgroundVoiceClientID = clientID
            if backgroundVoiceFinisher.beginIfNeeded() { return }
        }
        iosVoiceComposer.retireKeepingDraft()
        // Keep the signed-in relay socket for a short grace period (the Head
        // pushes to us as if offline meanwhile); voice has nothing to finish.
        if backgroundSocketGrace.begin() {
            voiceInputController.suspendWarmConnection()
            return
        }
        #endif
        tearDownForBackground()
    }

    /// `.inactive` on the way back from the background: open the socket
    /// before `.active` arrives. Same preconditions as the foreground path;
    /// a kept or already-connecting socket is left alone.
    func startForegroundConnectEarly() {
        #if os(iOS)
        if backgroundSocketGrace.isActive || backgroundVoiceFinisher.isActive { return }
        #endif
        #if os(macOS)
        let hasCredentials = isSigningInWithCredentials
        if launchResolvingCredentials, !hasCompletedInitialConnect { return }
        #else
        let hasCredentials = hasStoredCredentials
        #endif
        guard hasCompletedInitialConnect || hasCredentials else { return }
        guard let wsClient, wsClient.state == .disconnected else { return }
        wsClient.resetBackoffAndReconnect()
    }

    /// Tell the Head whether the app is on screen (see BackgroundSocketGrace).
    func sendAppVisibility(_ visible: Bool) {
        guard relayFeatures.contains("app_visibility") else { return }
        wsClient?.sendRaw("{\"type\":\"app_visibility\",\"visible\":\(visible)}")
    }

    /// Close the voice and relay sockets for the background (APNs takes over).
    func tearDownForBackground() {
        voiceInputController.suspendWarmConnection()
        wsClient?.disconnect()
    }

    /// Called by the WS client whenever it bumps its retry counter.
    func updateReconnectAttempt(_ attempt: Int) {
        reconnectAttempt = attempt
    }

    func handleConnectionStateChange(_ state: WebSocketState) {
        #if KRAKI_DIAG
        let diagState: String
        switch state {
        case .connected: diagState = "connected"
        case .disconnected: diagState = "disconnected"
        case .connecting: diagState = "connecting"
        }
        KrakiDiag.record(.connection, [.state: .tag(diagState), .attempt: .int(reconnectAttempt)])
        #endif
        switch state {
        case .connected: stability.socketOpen()
        case .connecting:
            // Every connection path (launch, CLI login, relay switch, dev)
            // passes here: the first attempt of the process opens the cold
            // record.
            startStabilityTracking()
            if !isInBackground { noteVisible() }
            stability.connecting()
        case .disconnected:
            #if os(iOS)
            // A kept background socket dropped: do not reconnect from the
            // background, close as a plain background would have.
            if isInBackground, backgroundSocketGrace.isActive { backgroundSocketGrace.abandon() }
            #endif
        }
        if state != .connected { foregroundActivity.stop() }
        switch state {
        case .connected:
            connectionStatus = .authenticating
            authManager?.bootstrapAuth()
        case .disconnected:
            sessionSubscriptionController?.onDisconnected()
            messageProvider?.onDisconnected()
            commandSender?.resendCoalescer.transportClosed()
            if connectionStatus == .connected {
                connectionStatus = .disconnected
            }
            pulseManager?.onDisconnected()
            sendMetrics.pulseDisconnected()
        case .connecting:
            connectionStatus = .connecting
        }
    }

    /// Called by AuthManager after the relay answers a pre-auth
    /// `auth_info` query. Stashes the GitHub OAuth client id and drops
    /// the connection status back to `.awaitingLogin` so the LoginView
    /// becomes interactive (otherwise it would be stuck on the
    /// "Signing you in…" panel waiting for an auth handshake that
    /// hasn't been initiated yet).
    func onAuthInfoReceived(githubClientId: String?) {
        self.githubClientId = githubClientId
        let wasAwaitingAuthInfo = isAwaitingAuthInfo
        isAwaitingAuthInfo = false
        // If a user-initiated auth (OAuth code, pairing token) raced
        // ahead of this response, leave its `.authenticating` in place:
        // starting that auth already cleared `isAwaitingAuthInfo` (K-185).
        if connectionStatus == .authenticating && wasAwaitingAuthInfo {
            connectionStatus = .awaitingLogin
        }
    }

    // Called by AuthManager after successful auth
    func onAuthenticated(deviceId: String, user: UserInfo?, devices: [DeviceSummary], githubClientId: String?, relayVersion: String?) {
        self.deviceId = deviceId
        self.user = user
        self.githubClientId = githubClientId
        self.relayVersion = relayVersion
        self.connectionStatus = .connected
        self.reconnectAttempt = 0
        self.lastError = nil
        self.pairingInFlightSince = nil
        // First-time login crosses the line into MainTabView. Mid-
        // session reconnects re-enter this method too, which is fine
        // — setting it to true again is a no-op.
        self.hasCompletedInitialConnect = true
        stability.authenticated()
        foregroundActivity.refresh()

        // The relay rejects Pulse frames before auth and only starts its peer
        // endpoint after sending auth_ok. Start our endpoint at the same
        // boundary; doing this on raw WebSocket connect loses the hello on a
        // challenge reconnect and leaves session_list/history requests stuck.
        pulseManager?.onConnected()

        // A computer removed from the account while this app was away: the
        // relay's list no longer has it, so its cached sessions go too (K-317).
        let removedDeviceIds = Set(deviceStore.devices.keys).subtracting(devices.map(\.id))
        #if os(macOS)
        // This Mac's own Tentacle serves it on the local link and greeted it
        // there; a new Head connection while the link stays up brings no new
        // greeting, so its sessions would stay amber (2026-12-02).
        deviceStore.setDevices(devices, greetingStandsFor: localLink?.linkedTentacleId)
        #else
        deviceStore.setDevices(devices)
        #endif
        for id in removedDeviceIds { forgetSessions(onDevice: id) }
        // A device renamed while this app was away: its sessions follow.
        for device in devices { sessionStore.relabelSessions(deviceId: device.id, deviceName: device.name) }
        // Pair with computers pinned from a QR code or from this Mac.
        deviceTrustDevicesChanged()

        // Drain any queued encrypted messages
        messageRouter?.drainQueue()

        #if os(macOS)
        localLink?.start()
        #endif
        sessionSubscriptionController?.resume()

        // Re-register push token if user has it enabled
        #if os(iOS)
        pushManager?.onAuthenticated()
        #elseif os(macOS)
        Self.onMacNotificationsMain { $0.onAuthenticated(appState: self) }
        #endif
        voiceInputController.prepare()
        #if KRAKI_DIAG && !KRAKI_DIAG_TEST_BUILD
        Task { @MainActor in PerformanceNotice.shared.authenticated() }
        #endif
    }

    /// A device removed from the account takes its sessions with it: list,
    /// unread badge and this app's cached history (K-317). The sessions stay
    /// on the computer itself and come back if it signs in again, and so do
    /// unsent drafts: this can follow from the relay's list alone, with no
    /// user action, so typed text is kept.
    func forgetSessions(onDevice deviceId: String) {
        // An Archive After value waiting for this computer would never be
        // confirmed, and would show "Varies" (ios-shell-2 #6).
        sessionStore.pendingAutoArchiveDays.removeValue(forKey: deviceId)
        let ids = sessionStore.sessions.values.filter { $0.deviceId == deviceId }.map(\.id)
        for id in ids {
            sessionStore.removeSession(id, keepingComposer: true)
            messageStore.deleteSessionMessages(id)
        }
    }

    func onAuthFailed(error: String) {
        self.pairingInFlightSince = nil
        self.isRegionRedirectInFlight = false
        self.lastError = error
        self.connectionStatus = .awaitingLogin
    }
}
