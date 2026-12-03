/// AuthManager — Authentication handshake flow.
///
/// Mirrors `auth.ts`:
/// - Determines auth method: pairing token → pairing, stored device → challenge, otherwise → open
/// - Signs challenge nonces with the Keychain signing key
/// - Processes `auth_ok` to populate AppState and persist device credentials
/// - Processes `auth_error` to clear stale credentials and surface errors
///
/// Device ID is persisted in UserDefaults; RSA key pairs live in the Keychain
/// via `KeychainManager`.

import Foundation
#if os(iOS)
import AuthenticationServices
import UIKit
#endif

// DeviceSummary is defined in Core/Protocol/ProtocolTypes.swift

// MARK: - DeviceSummary JSON helper

extension DeviceSummary {
    init?(json: [String: Any]) {
        guard let id = json["id"] as? String else { return nil }
        self.init(
            id: id,
            name: json["name"] as? String ?? id,
            role: DeviceRole(rawValue: json["role"] as? String ?? "") ?? .app,
            kind: DeviceKind(rawValue: json["kind"] as? String ?? ""),
            publicKey: json["publicKey"] as? String,
            encryptionKey: json["encryptionKey"] as? String,
            online: json["online"] as? Bool ?? false,
            lastSeen: json["lastSeen"] as? String,
            createdAt: json["createdAt"] as? String,
            defaultName: json["defaultName"] as? String
        )
    }
}

// MARK: - AuthManager

final class AuthManager {

    // MARK: Dependencies

    private let keychain: KeychainManager
    private let crypto: CryptoManager
    private weak var appState: AppState?

    // MARK: Persistent storage key

    private static let deviceIdKey = "kraki.deviceId"

    /// Suite name for the app group UserDefaults shared with the NSE.
    private static let appGroupSuite = "group.chat.kraki.ios"

    /// UserDefaults shared with the iOS notification extension in production.
    /// The macOS Debug app uses its own suite so its device identity and relay
    /// redirects cannot mutate the stable Prod app.
    private static var sharedDefaults: UserDefaults {
        #if KRAKI_DIAG && !KRAKI_DIAG_EXISTING_IDENTITY && os(iOS)
        return UserDefaults(suiteName: "group.chat.kraki.ios.diag") ?? .standard
        #elseif KRAKI_DIAG && !KRAKI_DIAG_EXISTING_IDENTITY
        return .standard
        #elseif os(macOS)
        #if DEBUG
        return UserDefaults(suiteName: "chat.kraki.mac.dev") ?? .standard
        #else
        return UserDefaults(suiteName: "chat.kraki.mac") ?? .standard
        #endif
        #else
        return UserDefaults(suiteName: appGroupSuite) ?? .standard
        #endif
    }

    // MARK: State

    /// The device ID saved from a prior successful auth, loaded from UserDefaults.
    private(set) var storedDeviceId: String?

    /// Device ID we received from a `wrong_region` redirect — held in
    /// memory only until the redirected relay confirms it with
    /// `auth_ok`. We deliberately do NOT persist this to UserDefaults
    /// or the app-group store yet, because if the redirected relay is
    /// unreachable or rejects auth we want the user's previous
    /// identity (`storedDeviceId`) to remain intact for retry.
    private var pendingRegionDeviceId: String?

    /// Device id we should use when speaking to the relay right now.
    /// Dev open-auth deliberately has no persisted relay identity: the local
    /// relay mints an ephemeral device without replacing production credentials.
    private var activeDeviceId: String? {
        // Local dev keeps the relay-minted id across reconnects for the rest of
        // this process, exactly like a real device keeps its stored id. A new
        // id per reconnect made replies to in-flight requests go to a device
        // that no longer exists.
        if usesEphemeralOpenAuth { return pendingRegionDeviceId }
        return pendingRegionDeviceId ?? storedDeviceId
    }

    /// A one-time pairing token (e.g. from a QR code scan or deep link).
    var pairingToken: String?

    /// Set by `AppState.devConnect()` for the lifetime of a local-dev process.
    #if DEBUG
    /// Test harness: keep the device identity in memory only (no shared
    /// defaults, no Keychain deletion).
    var debugIsolatedIdentity = false
    func debugSetStoredDeviceId(_ id: String?) { storedDeviceId = id; appState?.hasStoredCredentials = id != nil }
    private var isolatedAccountUserId: String?
    #endif

    /// Every reconnect uses open auth with an ephemeral relay identity. This
    /// never deletes or overwrites production device credentials or RSA keys.
    var usesEphemeralOpenAuth: Bool = false

    /// Platform-aware device name/kind advertised during auth.
    #if os(macOS)
    private static let platformDeviceName = "Kraki Mac"
    private static let platformDeviceKind = "desktop"
    #else
    private static let platformDeviceName = "Kraki iOS"
    private static let platformDeviceKind = "ios"
    #endif

    #if os(macOS)
    /// This process signs in with the stored device (`challenge`, the stored
    /// identity's keys) although the CLI token is loaded; the token is the
    /// fallback. Like iOS: an edge Head verifies a known device itself
    /// instead of asking the account service on another continent, which a
    /// token sign-in with new keys always did (edge log: p50 6.8 s, max
    /// 10 s; cross-border requests 0.6–10 s).
    private(set) var signsInWithStoredDevice = false
    /// The stored device's challenge failed in this process; it stays on the
    /// token until the next launch.
    private var storedDeviceSignInAbandoned = false
    /// The last `auth` sent was the stored device's challenge.
    private var sentStoredDeviceChallenge = false
    /// A token sign-in in this process registered the stored identity
    /// (`auth_ok`): this process's reconnects can use its challenge.
    private var tokenSignInRegisteredStoredIdentity = false
    /// `method` of the last `auth` sent.
    private var sentAuthMethod: String?
    #if DEBUG
    private var isolatedRegisteredCLISignIn: Date?
    /// Tests: signing the challenge fails as with a denied Keychain item.
    var debugChallengeSigningError: Error?
    #endif

    /// Reuse the locally installed CLI credential for every authentication
    /// attempt in this process. A WebSocket can drop after the auth frame but
    /// before `auth_ok`; making this one-shot caused the next automatic retry
    /// to fall back to stale Keychain challenge auth. The token remains
    /// process-local, is never logged/persisted by Kraki, and is cleared on
    /// explicit logout through `clearStoredCredentials()`.
    var cliGitHubToken: String?
    /// How `cliGitHubToken` is sent: the local Kraki's `authMethod` (a GitHub
    /// token, or a relay's API key / open shared key).
    var cliTokenMethod: LocalKrakiSignIn.Method = .githubToken
    /// `cliSignInDate()` when `cliGitHubToken` was loaded: which local Kraki
    /// sign-in that token belongs to.
    var cliTokenSignInDate: Date?
    #endif

    #if os(iOS)
    /// Live ASWebAuthenticationSession + its presentation provider. Held
    /// strongly while the OAuth sheet is up — the system retains them
    /// weakly, so without a strong reference they'd dealloc and the
    /// sheet would fail with `presentationContextNotProvided`.
    private var oauthSession: ASWebAuthenticationSession?
    private var oauthContextProvider: OAuthPresentationContextProvider?
    #endif

    // MARK: Init

    init(keychain: KeychainManager, crypto: CryptoManager, appState: AppState) {
        self.keychain = keychain
        self.crypto = crypto
        self.appState = appState
        // Prefer app group; migrate from standard defaults on first run.
        if let id = Self.sharedDefaults.string(forKey: Self.deviceIdKey) {
            self.storedDeviceId = id
        } else if let legacy = UserDefaults.standard.string(forKey: Self.deviceIdKey) {
            self.storedDeviceId = legacy
            Self.sharedDefaults.set(legacy, forKey: Self.deviceIdKey)
        } else {
            self.storedDeviceId = nil
        }
    }

    // MARK: - Auth Flow

    /// Decide what to do on a freshly-opened WS connection.
    ///
    /// - If we already have a pairing token (just scanned a QR) or a
    ///   stored deviceId (returning user), proceed straight to `authenticate()`.
    ///   The relay's response will include `githubClientId` etc. in
    ///   `auth_ok`, so no separate fetch is needed.
    /// - Otherwise we don't know yet what auth methods this relay
    ///   supports — particularly whether GitHub OAuth is configured —
    ///   so request `auth_info` first. Release builds land here on
    ///   first launch; the response unlocks the GitHub button on
    ///   LoginView via `appState.githubClientId`.
    func bootstrapAuth() {
        // `activeDeviceId` includes `pendingRegionDeviceId` — the id the
        // previous relay just minted for us as part of a wrong_region
        // redirect. Without this branch we'd reconnect to the new relay
        // (cn / us / etc.), see no storedDeviceId, and fall through to
        // `requestAuthInfo()` — silently dropping the in-flight OAuth /
        // pairing handoff. User experience: tap GitHub → auth sheet
        // completes → app sits on login screen forever.
        let hasActiveDeviceId = activeDeviceId != nil
        #if os(macOS)
        let hasCLIToken = cliGitHubToken != nil
        #else
        let hasCLIToken = false
        #endif
        if pairingToken != nil || hasActiveDeviceId || usesEphemeralOpenAuth || hasCLIToken {
            authenticate()
        } else {
            requestAuthInfo()
        }
    }

    /// Send a pre-auth `auth_info` request to ask the relay which
    /// authentication methods it supports and what its GitHub OAuth
    /// client id is. Response handled by `handleAuthInfoResponse`.
    func requestAuthInfo() {
        KLog.d("ℹ️ Requesting auth_info from relay")
        appState?.isAwaitingAuthInfo = true
        sendRaw(["type": "auth_info"])
    }

    /// Process the relay's `auth_info_response`. Stores githubClientId
    /// on AppState (so the LoginView's GitHub button can present an
    /// OAuthView with a real client id), then drops connectionStatus
    /// back to `.awaitingLogin` so the login UI is interactive.
    /// If the user already had a pairingToken or storedDeviceId when
    /// the WS came up, `bootstrapAuth` would have skipped this path,
    /// so we don't need to consider those branches here.
    func handleAuthInfoResponse(message: [String: Any]) {
        guard let appState else { return }
        let clientId = message["githubClientId"] as? String
        let methods = message["methods"] as? [String] ?? []
        KLog.d("ℹ️ auth_info_response: methods=\(methods), githubClientId=\(clientId?.prefix(8) ?? "nil")")
        appState.onAuthInfoReceived(githubClientId: clientId)
    }

    /// Build and send the initial `auth` message.
    ///
    /// Priority order:
    /// 1. Pairing token (explicit user action — scan QR)
    /// 2. Stored device ID (returning user — challenge-response)
    /// 3. Open auth (new user, no credentials) — only works against
    ///    relays configured to permit open auth (local dev). Prod
    ///    rejects this; clients should request `auth_info` first and
    ///    route the user through GitHub OAuth or pairing instead.
    func authenticate() {
        appState?.isAwaitingAuthInfo = false
        var signingPublicKey: String?
        var encryptionPublicKey: String?

        do {
            let signing = try keychain.getOrCreateSigningKey()
            signingPublicKey = try crypto.exportPublicKeySPKI(signing.publicKey)
            let encryption = try keychain.getOrCreateEncryptionKey()
            encryptionPublicKey = try crypto.exportPublicKeySPKI(encryption.publicKey)
            KLog.d("🔑 Keys ready — signing: \(signingPublicKey?.prefix(20) ?? "nil")... encryption: \(encryptionPublicKey?.prefix(20) ?? "nil")...")
        } catch {
            KLog.d("⚠️ Key generation failed: \(error)")
            signingPublicKey = nil
            encryptionPublicKey = nil
        }

        let cleanDevice = buildDeviceDict(
            deviceId: activeDeviceId,
            signingPublicKey: signingPublicKey,
            encryptionPublicKey: encryptionPublicKey
        )

        if usesEphemeralOpenAuth {
            KLog.d("🔓 Auth method: open (ephemeral local-dev identity)")
            sendRaw([
                "type": "auth",
                "auth": ["method": "open"],
                "device": cleanDevice,
            ])
            return
        }

        #if os(macOS)
        resumeStoredDeviceSignInAfterTokenSignIn()
        // Never a challenge with process-local keys: the relay knows the
        // stored ones, so it would only fail.
        if signsInWithStoredDevice, !keychain.usingStoredIdentity {
            abandonStoredDeviceSignIn(keychainUsable: false)
        }
        // The stored device's last challenge got no answer on a live link
        // through the whole wait: the token's turn.
        if signsInWithStoredDevice, sentStoredDeviceChallenge, appState?.wsClient?.authReplyCapReached == true {
            KLog.diag("Auth: the stored device's challenge got no answer — signing in with the CLI token")
            abandonStoredDeviceSignIn(keychainUsable: true)
        }
        sentStoredDeviceChallenge = signsInWithStoredDevice && activeDeviceId != nil && pairingToken == nil
        if let token = cliGitHubToken, !sentStoredDeviceChallenge {
            KLog.d("🔑 Auth method: \(cliTokenMethod.rawValue) (local kraki CLI)")
            sendRaw([
                "type": "auth",
                "auth": Self.cliAuthPayload(token: token, method: cliTokenMethod),
                "device": cleanDevice,
            ])
            return
        }
        #endif

        var message: [String: Any]

        if let token = pairingToken {
            KLog.d("🎫 Auth method: pairing")
            message = [
                "type": "auth",
                "auth": ["method": "pairing", "token": token],
                "device": cleanDevice,
            ]
            pairingToken = nil
        } else if let deviceId = activeDeviceId {
            KLog.d("🔐 Auth method: challenge (deviceId: \(deviceId.prefix(12))...)")
            message = [
                "type": "auth",
                "auth": ["method": "challenge", "deviceId": deviceId],
                "device": cleanDevice,
            ]
        } else {
            KLog.d("🔓 Auth method: open")
            message = [
                "type": "auth",
                "auth": ["method": "open"],
                "device": cleanDevice,
            ]
        }

        sendRaw(message)
    }

    /// Sign a challenge nonce and send back `auth_response`.
    /// Sign a local-link proof with this device's registered signing key.
    /// Callers pass a domain-separated string (never a bare Head nonce).
    func signLocalLinkProof(_ message: String) throws -> String {
        precondition(message.hasPrefix("kraki-local-link/"), "local link proofs must be domain-separated")
        let signingKey = try keychain.getOrCreateSigningKey()
        return try crypto.signChallenge(message, privateKey: signingKey.privateKey)
    }

    func handleAuthChallenge(nonce: String) {
        do {
            #if os(macOS) && DEBUG
            if let error = debugChallengeSigningError { throw error }
            #endif
            let signingKey = try keychain.getOrCreateSigningKey()
            let signature = try crypto.signChallenge(nonce, privateKey: signingKey.privateKey)

            let response: [String: Any] = [
                "type": "auth_response",
                "deviceId": activeDeviceId ?? "",
                "signature": signature,
            ]
            sendRaw(response)
        } catch {
            KLog.d("⚠️ Challenge signing failed: \(error)")
            #if os(macOS)
            if sentStoredDeviceChallenge {
                // The loaded CLI token signs in instead, quietly, with
                // process-local keys.
                Task { @MainActor [weak self] in
                    guard let appState = self?.appState else { return }
                    _ = await appState.fallBackFromStoredDevice(reason: "challenge_signing_failed", keychainUsable: false)
                }
                return
            }
            // A denied Keychain ACL must be recoverable. Re-authenticate with
            // the existing CLI token and process-local keys instead of leaving
            // the socket authenticated-but-stuck on the login screen.
            Task { @MainActor [weak self] in
                guard let self, let appState = self.appState else { return }
                appState.lastError = String(localized: "Keychain access was denied. Retrying with CLI credentials…")
                if !(await appState.attemptCLILogin()) {
                    appState.onAuthFailed(
                        error: String(localized: "Keychain access was denied. Allow Kraki in Keychain Access or sign in again with the CLI.")
                    )
                }
            }
            #else
            appState?.onAuthFailed(
                error: String(localized: "Challenge signing failed: \(error.localizedDescription)")
            )
            #endif
        }
    }

    /// Process a successful `auth_ok` from the relay.
    func handleAuthOk(message: [String: Any]) {
        guard let appState else { return }
        appState.accountDeletedNotice = false

        // The deviceId is required — without it we can't address any
        // subsequent commands. A malformed/missing field here would
        // otherwise poison our stored credentials and soft-lock the
        // user out, so we treat it as an auth failure instead.
        guard let deviceId = message["deviceId"] as? String, !deviceId.isEmpty else {
            KLog.d("❌ auth_ok with missing/empty deviceId — failing auth")
            clearStoredCredentials()
            appState.onAuthFailed(error: String(localized: "Server response missing device identifier."))
            return
        }
        KLog.d("✅ auth_ok — deviceId: \(deviceId.prefix(12))...")

        // Parse user info
        let user = (message["user"] as? [String: Any]).flatMap(UserInfo.init(authOk:))
        if let user { KLog.d("👤 User: \(user.login)") }

        // Parse device list
        var devices: [DeviceSummary] = []
        if let deviceArray = message["devices"] as? [[String: Any]] {
            devices = deviceArray.compactMap { DeviceSummary(json: $0) }
        }
        KLog.d("📱 Devices: \(devices.count) (\(devices.map { "\($0.name)[\($0.role.rawValue)]" }.joined(separator: ", ")))")

        let githubClientId = message["githubClientId"] as? String
        let relayVersion = message["relayVersion"] as? String
        appState.applyRelayCapabilities(message)
        let voiceCapability = (message["voice"] as? [String: Any]).flatMap(VoiceCapability.init(json:))

        if usesEphemeralOpenAuth {
            // Keep routing this process with the local relay id, but leave the
            // production challenge identity in persistent storage untouched.
            pendingRegionDeviceId = deviceId
            // Process-scoped: route into the app for this local session only
            // (nothing is persisted, so the next launch is signed out again).
            appState.hasStoredCredentials = true
        } else {
            storedDeviceId = deviceId
            pendingRegionDeviceId = nil
            appState.isRegionRedirectInFlight = false
            #if DEBUG
            let persistIdentity = !debugIsolatedIdentity
            #else
            let persistIdentity = true
            #endif
            if persistIdentity {
                Self.sharedDefaults.set(deviceId, forKey: Self.deviceIdKey)
                UserDefaults.standard.set(deviceId, forKey: Self.deviceIdKey)
            }
            appState.hasStoredCredentials = true
        }
        #if os(macOS)
        // Signed in again (only an explicit sign-in gets here after Sign Out).
        appState.signedOutByUser = false
        if !usesEphemeralOpenAuth { recordRegisteredCLISignIn() }
        #endif

        // Mark transport as authenticated
        appState.wsClient?.setAuthenticated(true)

        // Hydrate server-side preferences (theme, etc.) before
        // notifying AppState — that way any view watching the
        // `colorScheme` AppStorage key sees the right value on its
        // first render after login. Web does the same in `auth_ok`'s
        // `applyPreferences` path.
        // Also without stored preferences: a theme picked offline is sent.
        let prefs = (message["user"] as? [String: Any])?["preferences"] as? [String: Any] ?? [:]
        Task { @MainActor in
            appState.preferencesManager?.applyAuthPreferences(prefs)
        }

        appState.voiceCapability = voiceCapability
        KLog.d("🎙️ Voice capability: \(voiceCapability == nil ? "unavailable" : "available")")

        #if KRAKI_DIAG
        // Off-band signature capability, not a token or a new Pulse message.
        // Key access/signing occurs only on the diagnostics utility queue.
        let diagKeychain = keychain
        let diagCrypto = crypto
        KrakiDiag.configure(relay: appState.relayURL, device: deviceId) { message in
            let pair = try diagKeychain.getOrCreateSigningKey()
            return try diagCrypto.signChallenge(message, privateKey: pair.privateKey)
        }
        KrakiDiag.phase("authenticated")
        #endif

        if let userId = user?.id, !usesEphemeralOpenAuth { adoptAccount(userId) }

        // Notify AppState (populates stores, triggers queue drain, etc.)
        appState.onAuthenticated(
            deviceId: deviceId,
            user: user,
            devices: devices,
            githubClientId: githubClientId,
            relayVersion: relayVersion
        )
        let words = VoiceWord.decodeList(message["voiceVocabulary"])
        if let userID = user?.id {
            Task { @MainActor [weak appState] in
                guard let appState, appState.user?.id == userID else { return }
                appState.preferencesManager?.authenticateVocabulary(userID: userID, words: words)
            }
        }
    }

    /// Process an `auth_error` from the relay.
    /// Region redirects may point only at Kraki's relays over TLS (and, in
    /// debug builds, a local relay).
    static func isAllowedRegionRedirect(_ redirect: String) -> Bool {
        guard let url = URL(string: redirect), let host = url.host?.lowercased() else { return false }
        #if DEBUG
        if ["localhost", "127.0.0.1", "::1"].contains(host) { return true }
        #endif
        return url.scheme?.lowercased() == "wss" && (host == "kraki.chat" || host.hasSuffix(".kraki.chat"))
    }

    func handleAuthError(message: [String: Any]) {
        guard let appState else { return }

        let code = message["code"] as? String
        let reason = message["message"] as? String
            ?? message["reason"] as? String
        #if os(macOS)
        let hasCLITokenForLog = cliGitHubToken != nil
        #else
        let hasCLITokenForLog = false
        #endif
        KLog.d("❌ auth_error code=\(code ?? "nil") reason=\(reason ?? "nil") cli=\(hasCLITokenForLog ? 1 : 0) stored=\(storedDeviceId == nil ? 0 : 1)")

        // wrong_region: relay tells us our user is pinned to a different
        // region. The server includes the deviceId it just registered for
        // us so we can use challenge-response auth at the redirected relay.
        // We hold the new id transiently — only persisting once the
        // redirected relay confirms it with `auth_ok`. That way a failed
        // redirect doesn't clobber the user's previous identity.
        // This device's account was deleted (here or from another device
        // while this one was offline). Sign out for good; never fall back to
        // another credential, which would sign up a new account.
        if code == "account_deleted" {
            appState.accountWasDeleted()
            return
        }

        if code == "wrong_region", let redirect = message["redirect"] as? String {
            // A redirect is persisted and then used for challenge auth with
            // this device's key, so only Kraki's own relays are followed.
            guard Self.isAllowedRegionRedirect(redirect) else {
                KLog.d("⚠️ Ignoring wrong_region redirect to an untrusted relay")
                appState.onAuthFailed(error: String(localized: "This server asked Kraki to connect somewhere it doesn't trust."))
                return
            }
            KLog.d("🌏 wrong_region → \(redirect)")
            if let newDeviceId = message["deviceId"] as? String, !newDeviceId.isEmpty {
                pendingRegionDeviceId = newDeviceId
            }
            appState.isRegionRedirectInFlight = true
            appState.redirectToRelay(redirect)
            return
        }

        #if os(macOS)
        if fallsBackFromStoredDeviceChallenge(code: code) { return }
        let recoverableCLIOutage = cliGitHubToken != nil && (code == "service_unavailable" || code == "auth_unavailable")
        #else
        let recoverableCLIOutage = false
        #endif

        if usesEphemeralOpenAuth {
            // A local relay failure says nothing about production credentials.
            // Keep them untouched and let the dev socket retry normally.
            appState.lastError = reason ?? String(localized: "Local development relay authentication failed. Reconnecting…")
            appState.wsClient?.recover(reason: "auth_retry")
        } else if recoverableCLIOutage {
            // The GitHub token has already been loaded and remains process-local.
            // Account-service outages are recoverable: retain local Sessions and
            // retry on a replacement socket instead of falling back to LoginView
            // or stale Keychain challenge auth.
            KLog.d("⏳ CLI auth backend unavailable — keeping token, reconnecting")
            appState.lastError = RelayAuthErrorText.describe(code: code, fallback: String(localized: "Authentication service temporarily unavailable. Reconnecting…"))
            appState.wsClient?.recover(reason: "auth_retry")
        } else if storedDeviceId != nil {
            // Only destroy the persisted pairing on a DETERMINISTIC failure —
            // a code that proves this device's credentials are actually
            // invalid. A transient outage (account backend unreachable →
            // `auth_unavailable` / `service_unavailable`, or a generic
            // `auth_rejected` that may itself stem from a backend hiccup) must
            // NOT clear the paired device: doing so turned a short
            // account-service timeout into a permanent logout that required a
            // fresh pairing. Mirrors arm-web's `processAuthError` fatal set.
            let fatal = code == "invalid_signature"
                || code == "device_not_found"
                || code == "unknown_device"
                || code == "user_not_found"
            if fatal {
                KLog.diag("Auth: fatal auth error (code=\(code ?? "nil")) — clearing stored device")
                #if os(macOS)
                // The stored Keychain identity is gone, but this Mac may still
                // be signed in through the local CLI (the usual Mac path; the
                // launch probe can simply have timed out). Recover with it
                // instead of stranding the window signed out.
                let failedWithoutCLIToken = cliGitHubToken == nil
                #endif
                // Retire the whole identity (decryptor, Pulse, stores), not
                // just the Keychain entry: a re-pair in this process must
                // start clean (1-07 of the 2026-10-13 review).
                // A removed device keeps no account data, undelivered
                // messages and drafts included — but the loss is not silent
                // (K-308).
                let discarded = appState.commandSender?.unsentMessageCount ?? 0
                let discardedDrafts = appState.unsentDraftCount
                appState.resetIdentity(clearRelayURL: false)
                // The app's own copy, never the relay's English reason (K-076).
                let failure = RelayAuthErrorText.describe(code: code, fallback: String(localized: "Authentication failed. Please scan a new pairing QR code."))
                appState.onAuthFailed(error: Self.fatalAuthErrorText(failure, discardedMessages: discarded, discardedDrafts: discardedDrafts))
                #if os(macOS)
                if failedWithoutCLIToken {
                    Task { @MainActor [weak appState] in
                        await appState?.recoverCLIAuthentication(reason: "fatal_challenge")
                    }
                    return
                }
                #endif
                if appState.connectionStatus == .awaitingLogin {
                    requestAuthInfo()
                }
            } else {
                // Transient: keep the paired identity and reconnect — the next
                // challenge attempt succeeds once the backend recovers.
                KLog.d("⏳ Transient auth error (code=\(code ?? "nil")) — keeping credentials, reconnecting")
                appState.lastError = RelayAuthErrorText.describe(code: code, fallback: String(localized: "Authentication temporarily unavailable. Reconnecting…"))
                appState.wsClient?.recover(reason: "auth_retry")
            }
        } else {
            appState.onAuthFailed(
                error: RelayAuthErrorText.describeSignInFailure(code: code)
            )
            if appState.connectionStatus == .awaitingLogin {
                requestAuthInfo()
            }
        }
    }

    // MARK: - Credential Management

    func clearStoredCredentials() {
        storedDeviceId = nil
        pendingRegionDeviceId = nil
        appState?.isRegionRedirectInFlight = false
        #if os(macOS)
        cliGitHubToken = nil
        cliTokenMethod = .githubToken
        cliTokenSignInDate = nil
        signsInWithStoredDevice = false
        sentStoredDeviceChallenge = false
        tokenSignInRegisteredStoredIdentity = false
        registeredCLISignIn = nil
        #endif
        accountUserId = nil
        #if DEBUG
        if debugIsolatedIdentity { appState?.hasStoredCredentials = false; return }
        #endif
        Self.sharedDefaults.removeObject(forKey: Self.deviceIdKey)
        UserDefaults.standard.removeObject(forKey: Self.deviceIdKey)
        try? keychain.deleteAllKeys()
        appState?.hasStoredCredentials = false
    }

    /// Authenticate with a GitHub OAuth code.
    ///
    /// `codeVerifier` + `redirectUri` are the PKCE verifier and the
    /// exact `redirect_uri` value used when starting the OAuth flow.
    /// Both are forwarded to the relay, which passes them on to
    /// GitHub's token-exchange endpoint. GitHub requires the verifier
    /// when the original authorize request was PKCE-protected and
    /// matches the redirect_uri against the URL used at authorize
    /// time, defeating code interception and code substitution.
    func authenticateWithGitHubCode(
        _ code: String,
        codeVerifier: String? = nil,
        redirectUri: String? = nil
    ) {
        pairingToken = nil
        appState?.isAwaitingAuthInfo = false
        appState?.connectionStatus = .authenticating
        #if os(macOS)
        sentStoredDeviceChallenge = false
        #endif

        // Mint / load our key pair NOW so the relay can register the
        // device with our public keys on first auth. Without this the
        // relay creates a device row with null publicKey, and any
        // subsequent challenge-response auth (e.g. after a wrong_region
        // redirect) has nothing to verify the signed nonce against —
        // the user appears to "sign in" but lands back on the login
        // screen because the redirected challenge auth silently fails.
        var signingPublicKey: String?
        var encryptionPublicKey: String?
        do {
            let signing = try keychain.getOrCreateSigningKey()
            signingPublicKey = try crypto.exportPublicKeySPKI(signing.publicKey)
            let encryption = try keychain.getOrCreateEncryptionKey()
            encryptionPublicKey = try crypto.exportPublicKeySPKI(encryption.publicKey)
        } catch {
            KLog.d("⚠️ Key generation failed for GitHub OAuth: \(error)")
        }

        let cleanDevice = buildDeviceDict(
            deviceId: storedDeviceId,
            signingPublicKey: signingPublicKey,
            encryptionPublicKey: encryptionPublicKey
        )
        var oauthAuth: [String: Any] = ["method": "github_oauth", "code": code]
        if let codeVerifier { oauthAuth["codeVerifier"] = codeVerifier }
        if let redirectUri { oauthAuth["redirectUri"] = redirectUri }
        let message: [String: Any] = [
            "type": "auth",
            "auth": oauthAuth,
            "device": cleanDevice,
        ]
        sendRaw(message)
    }

    /// Authenticate with a pairing token (from QR scan or deep link).
    func authenticateWithPairingToken(_ token: String) {
        pairingToken = token
        appState?.connectionStatus = .authenticating
        authenticate()
    }

    #if os(iOS)
    // MARK: - GitHub OAuth

    /// Start the GitHub OAuth flow directly — no intermediate sheet.
    ///
    /// Called from the LoginView's GitHub button. Builds the authorize
    /// URL with PKCE + a fresh CSRF state, opens
    /// `ASWebAuthenticationSession` against the prod web's
    /// `/auth/callback` (intercepted via the Associated Domains
    /// entitlement claiming `webcredentials:app.kraki.chat`), and on
    /// success forwards the code + verifier + redirect_uri to the
    /// relay via `authenticateWithGitHubCode`.
    func startGitHubOAuth(clientId: String) {
        // Defeat double-tap — if a session is already in flight, bail.
        guard oauthSession == nil else {
            return
        }
        // Flip the spinner state FIRST and yield to the runloop so
        // SwiftUI gets a render pass before we kick off the heavy
        // ASWebAuthenticationSession setup. The LoginView swaps its
        // actionArea (which hosts the GitHub button) for a status
        // panel as soon as `isOAuthInFlight` flips — if we then call
        // `session.start()` synchronously in the same tick, the
        // system tries to present `SFAuthenticationViewController`
        // from a view-hierarchy that SwiftUI is in the middle of
        // rebuilding, and silently cancels the session with
        // `canceledLogin` (the VC literally deallocates mid-load).
        // The async hop defers presentation to the next runloop tick,
        // by which time SwiftUI has committed the re-render and the
        // anchor is stable.
        appState?.isOAuthInFlight = true
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            let anchor = self.resolvePresentationAnchor()
            if anchor == nil {
                self.appState?.isOAuthInFlight = false
                return
            }
            self.startGitHubOAuthImpl(clientId: clientId, anchor: anchor)
        }
    }

    /// Pick the foreground-active UIWindowScene rather than grabbing
    /// the first connected scene blindly — on iPad multi-window setups
    /// `connectedScenes.first` may resolve to a backgrounded scene
    /// whose `windows.first` is no longer visible, and
    /// ASWebAuthenticationSession would then fail with
    /// `presentationContextNotProvided`. We also prefer the scene's
    /// `keyWindow` over the deprecated `windows.first`.
    private func resolvePresentationAnchor() -> UIWindow? {
        let activeScene = UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .first(where: { $0.activationState == .foregroundActive })
            ?? UIApplication.shared.connectedScenes
                .compactMap { $0 as? UIWindowScene }
                .first
        guard let scene = activeScene else { return nil }
        return scene.windows.first(where: { $0.isKeyWindow }) ?? scene.windows.first
    }

    private func startGitHubOAuthImpl(clientId: String, anchor: UIWindow?) {
        let csrfState = UUID().uuidString
        let verifier = PKCE.generateCodeVerifier()
        let challenge = PKCE.deriveChallenge(verifier: verifier)
        let redirectURL = "https://\(Self.oauthCallbackHost)\(Self.oauthCallbackPath)"

        var components = URLComponents(string: "https://github.com/login/oauth/authorize")!
        components.queryItems = [
            URLQueryItem(name: "client_id", value: clientId),
            URLQueryItem(name: "scope", value: "read:user"),
            URLQueryItem(name: "state", value: csrfState),
            URLQueryItem(name: "redirect_uri", value: redirectURL),
            URLQueryItem(name: "code_challenge", value: challenge),
            URLQueryItem(name: "code_challenge_method", value: "S256"),
        ]
        guard let authURL = components.url else {
            appState?.isOAuthInFlight = false
            return
        }

        let callback: ASWebAuthenticationSession.Callback = .https(
            host: Self.oauthCallbackHost,
            path: Self.oauthCallbackPath
        )

        let session = ASWebAuthenticationSession(
            url: authURL,
            callback: callback
        ) { [weak self] callbackURL, error in
            guard let self else { return }
            // Drop the strong refs the moment the system sheet resolves.
            self.oauthSession = nil
            self.oauthContextProvider = nil
            // OAuth window closed (success/cancel/error). The spinner
            // is now owned by `.authenticating` for the success path,
            // or we drop back to `.awaitingLogin` UI for cancel/error.
            self.appState?.isOAuthInFlight = false

            if let asError = error as? ASWebAuthenticationSessionError {
                if asError.code == .canceledLogin {
                    return
                }
                self.appState?.onAuthFailed(error: asError.localizedDescription)
                return
            }
            if let error {
                self.appState?.onAuthFailed(error: error.localizedDescription)
                return
            }

            guard let callbackURL,
                  let cb = URLComponents(url: callbackURL, resolvingAgainstBaseURL: false),
                  let code = cb.queryItems?.first(where: { $0.name == "code" })?.value,
                  let returned = cb.queryItems?.first(where: { $0.name == "state" })?.value,
                  returned == csrfState else {
                self.appState?.onAuthFailed(error: String(localized: "Invalid callback from GitHub"))
                return
            }

            self.authenticateWithGitHubCode(code, codeVerifier: verifier, redirectUri: redirectURL)
        }

        if let anchor {
            let provider = OAuthPresentationContextProvider(anchor: anchor)
            self.oauthContextProvider = provider
            session.presentationContextProvider = provider
        }
        session.prefersEphemeralWebBrowserSession = false
        self.oauthSession = session
        let started = session.start()
        if !started {
            // System refused to present the sheet. Roll back state so
            // the user can re-tap rather than be stuck on the spinner.
            self.oauthSession = nil
            self.oauthContextProvider = nil
            self.appState?.isOAuthInFlight = false
            self.appState?.onAuthFailed(error: String(localized: "Couldn't open the GitHub sign-in window. Please try again."))
        }
    }

    /// Callback URL pieces — kept in lockstep with the AASA file at
    /// `https://app.kraki.chat/.well-known/apple-app-site-association`.
    private static let oauthCallbackHost = "app.kraki.chat"
    private static let oauthCallbackPath = "/auth/callback"
    #endif

    // MARK: - Helpers

    /// Build the platform-aware device descriptor sent during auth.
    private func buildDeviceDict(
        deviceId: String?,
        signingPublicKey: String?,
        encryptionPublicKey: String?
    ) -> [String: Any] {
        let dict: [String: Any?] = [
            "name": Self.platformDeviceName,
            "role": "app",
            "kind": Self.platformDeviceKind,
            "deviceId": deviceId,
            "publicKey": signingPublicKey,
            "encryptionKey": encryptionPublicKey,
            // Vendored Pulse ≥0.5.1: progress heartbeats never trigger resends.
            "pulseProgressAck": true,
        ]
        return dict.compactMapValues { $0 }
    }

    private func sendRaw(_ dict: [String: Any]) {
        #if os(macOS)
        if dict["type"] as? String == "auth" { sentAuthMethod = (dict["auth"] as? [String: Any])?["method"] as? String }
        #endif
        guard let data = try? JSONSerialization.data(withJSONObject: dict),
              let string = String(data: data, encoding: .utf8) else { return }
        appState?.wsClient?.sendRaw(string)
    }
}

// MARK: - Mac: the local Kraki's login and the stored-device sign-in

#if os(macOS)
/// The local Kraki's own sign-in (`~/.kraki`, shared by the built-in Kraki
/// and a command-line install), which the Mac app reuses: the window is then
/// always the same account as this Mac's Kraki.
struct LocalKrakiSignIn: Equatable, Sendable {
    /// `config.json` `authMethod`.
    enum Method: String, Sendable {
        case githubToken = "github_token"
        case apikey
        case open

        /// Configs without a known method sign in with GitHub, as before.
        init(configValue: Any?) {
            self = (configValue as? String).flatMap(Method.init(rawValue:)) ?? .githubToken
        }
    }

    let relay: String
    /// The GitHub token, the relay's API key, or an open relay's shared key.
    let token: String
    var method: Method = .githubToken
}

extension AuthManager {
    /// Use process-local RSA keys for token authentication when the old
    /// Keychain ACL is unavailable. The token authenticates the user; the
    /// fresh public keys let the relay continue delivering encrypted data.
    func useEphemeralKeysForCurrentProcess() {
        keychain.activateEphemeralKeys()
    }

    /// Before a token sign-in: register the stored identity (created when
    /// missing) when it works without any Keychain UI, so the next launch can
    /// sign in with a challenge the edge Head verifies itself; else
    /// process-local keys.
    func prepareKeysForTokenSignIn() {
        let stored = keychain.useStoredIdentityForTokenSignIn()
        KLog.diag("Auth: token sign-in registers \(stored ? "stored" : "process-local") keys")
    }

    /// The local Kraki sign-in (`cliSignInDate()`, the token file's
    /// modification time) whose token last registered this device's stored
    /// identity. A launch signs in with the stored device only while the
    /// local Kraki is still on that sign-in: `kraki connect` with another
    /// account changes the file, and the next launch uses its token.
    private static let registeredCLISignInKey = "kraki.deviceRegisteredCLISignIn"
    #if DEBUG
    func debugSetRegisteredCLISignIn(_ date: Date?) { registeredCLISignIn = date }
    #endif
    private(set) var registeredCLISignIn: Date? {
        get {
            #if DEBUG
            if debugIsolatedIdentity { return isolatedRegisteredCLISignIn }
            #endif
            return Self.sharedDefaults.object(forKey: Self.registeredCLISignInKey) as? Date
        }
        set {
            #if DEBUG
            if debugIsolatedIdentity { isolatedRegisteredCLISignIn = newValue; return }
            #endif
            if let newValue {
                Self.sharedDefaults.set(newValue, forKey: Self.registeredCLISignInKey)
            } else {
                Self.sharedDefaults.removeObject(forKey: Self.registeredCLISignInKey)
            }
        }
    }

    /// On `auth_ok`. A CLI token sign-in that registered the stored identity
    /// records its local Kraki sign-in, but only while the token file is
    /// still the one that token was loaded from (a reconnect with the cached
    /// token after `kraki connect` with another account must not). A
    /// challenge proves the device, not which login it belongs to: no change.
    /// Pairing / OAuth: the next launch uses the token, as before.
    private func recordRegisteredCLISignIn() {
        switch sentAuthMethod {
        case "challenge":
            return
        case "github_token", "apikey":
            let loadedFrom = cliTokenSignInDate
            let current = loadedFrom != nil && Self.cliSignInDate() == loadedFrom
            registeredCLISignIn = current && keychain.usingStoredIdentity ? loadedFrom : nil
            tokenSignInRegisteredStoredIdentity = registeredCLISignIn != nil
        default:
            registeredCLISignIn = nil
            tokenSignInRegisteredStoredIdentity = false
        }
    }

    /// A reconnect in a process that signed in with the CLI token (wake from
    /// sleep, network change): once that sign-in registered the stored
    /// identity, the stored device's challenge, as at the next launch, with
    /// the same quiet fallback to the token. Not with process-local keys,
    /// after a refused challenge, after Sign Out or pairing / OAuth, or once
    /// the local Kraki saved a newer sign-in (`kraki connect`, maybe another
    /// account). Reads no Keychain item: the keys are already in memory.
    private func resumeStoredDeviceSignInAfterTokenSignIn() {
        guard !signsInWithStoredDevice, tokenSignInRegisteredStoredIdentity, !storedDeviceSignInAbandoned,
              !usesEphemeralOpenAuth, pendingRegionDeviceId == nil, storedDeviceId != nil, pairingToken == nil,
              cliGitHubToken != nil, keychain.usingStoredIdentity,
              let registered = registeredCLISignIn, Self.cliSignInDate() == registered else { return }
        KLog.diag("auth: reconnecting with the stored device this process registered (CLI login kept for recovery)")
        signsInWithStoredDevice = true
    }

    /// Choose the stored-device challenge for this launch when: a device is
    /// stored, the local Kraki is still on the sign-in whose token registered
    /// this device's stored identity, and that identity reads without
    /// Keychain UI. Otherwise the token signs in.
    func beginStoredDeviceSignIn(cliSignInDate: Date?) -> Bool {
        if signsInWithStoredDevice { return true }
        guard !usesEphemeralOpenAuth, !storedDeviceSignInAbandoned,
              pendingRegionDeviceId == nil, storedDeviceId != nil,
              let registered = registeredCLISignIn else { return false }
        guard cliSignInDate == registered else {
            KLog.diag("Auth: local kraki sign-in changed since this device registered — using its token")
            return false
        }
        guard keychain.useStoredIdentityIfPresent() else { return false }
        signsInWithStoredDevice = true
        return true
    }

    /// Any answer to the stored device's challenge other than a transient
    /// outage (unknown device, key mismatch, rejected) is the token's turn:
    /// same device id, local data kept, no error shown.
    func fallsBackFromStoredDeviceChallenge(code: String?) -> Bool {
        guard sentStoredDeviceChallenge, !usesEphemeralOpenAuth,
              code != "service_unavailable", code != "auth_unavailable" else { return false }
        KLog.diag("Auth: stored device challenge refused (code=\(code ?? "nil")) — signing in with the CLI token")
        Task { @MainActor [weak appState] in
            _ = await appState?.fallBackFromStoredDevice(reason: "challenge_\(code ?? "error")", keychainUsable: true)
        }
        return true
    }

    /// The stored device's challenge failed or stalled: sign in with the
    /// token for the rest of this process. `keychainUsable` false (signing
    /// failed) also moves this process to process-local keys.
    func abandonStoredDeviceSignIn(keychainUsable: Bool) {
        storedDeviceSignInAbandoned = true
        signsInWithStoredDevice = false
        if !keychainUsable { keychain.activateEphemeralKeys() }
    }

    /// When the local Kraki last saved its sign-in (`kraki connect`, setup:
    /// `github-token`, or `channel.key` for a relay that signs in with an API
    /// key), or nil. A sign-in after Sign Out ends the Sign Out.
    static func cliSignInDate() -> Date? {
        #if DEBUG
        if let override = debugCLISignInDate { return override() }
        #endif
        let krakiHome = localKrakiHome()
        let method = LocalKrakiSignIn.Method(configValue: localKrakiConfig(krakiHome: krakiHome)?["authMethod"])
        let file = method == .githubToken ? "github-token" : "channel.key"
        let attributes = try? FileManager.default.attributesOfItem(atPath: krakiHome + "/" + file)
        return attributes?[.modificationDate] as? Date
    }
    #if DEBUG
    static var debugCLISignInDate: (() -> Date?)?
    #endif

    /// `~/.kraki`, the local Kraki's home (the built-in one and a
    /// command-line install share it).
    private static func localKrakiHome() -> String {
        #if DEBUG
        ProcessInfo.processInfo.environment["KRAKI_CLI_CREDENTIAL_DIR"] ?? (NSHomeDirectory() + "/.kraki")
        #else
        NSHomeDirectory() + "/.kraki"
        #endif
    }

    private static func localKrakiConfig(krakiHome: String) -> [String: Any]? {
        guard let data = try? Data(contentsOf: URL(fileURLWithPath: krakiHome + "/config.json")) else { return nil }
        return try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    }

    /// Reuse the local Kraki's own sign-in so the Mac app signs in without a
    /// separate pairing/OAuth dance, always as the same account as this Mac's
    /// Kraki. Mirrors the kraki daemon (`relayAuthToken`, tentacle setup.ts):
    /// `config.json`'s `authMethod` decides what is sent — `github_token`:
    /// only Kraki's own `github-token` (never the GitHub CLI token);
    /// `apikey`: the key in `channel.key`; `open`: `channel.key` as the shared
    /// key, else `dev`. A `github-token` left over from another sign-in is
    /// never used for an API-key Mac (it may be another account).
    /// `ghDeadline` is kept for call-site compatibility and is unused.
    static func loadCLICredentials(ghDeadline: TimeInterval = launchGhDeadline) async -> LocalKrakiSignIn? {
        #if DEBUG
        if let loader = debugCLICredentialLoader { return await loader(ghDeadline) }
        #endif
        let krakiHome = localKrakiHome()
        guard let config = localKrakiConfig(krakiHome: krakiHome),
              let relay = config["relay"] as? String,
              relay.hasPrefix("ws") else {
            KLog.diag("Mac CLI login unavailable: ~/.kraki/config.json has no relay")
            return nil
        }
        let method = LocalKrakiSignIn.Method(configValue: config["authMethod"])
        func saved(_ file: String) -> String? {
            guard let raw = try? String(contentsOfFile: krakiHome + "/" + file, encoding: .utf8) else { return nil }
            let value = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            return value.isEmpty ? nil : value
        }
        switch method {
        case .githubToken:
            // Kraki's own saved token (~/.kraki/github-token, scope read:user).
            // Never the GitHub CLI's `gh auth token`: its scopes (repo,
            // workflow, …) are far wider than Kraki needs and it would be
            // sent to the relay.
            if let token = saved("github-token") {
                KLog.diag("Mac CLI login resolved a saved device-flow token")
                return LocalKrakiSignIn(relay: relay, token: token, method: .githubToken)
            }
            KLog.diag("Mac CLI login unavailable: no GitHub credential was found")
        case .apikey:
            if let key = saved("channel.key") {
                KLog.diag("CLI login resolved the saved API key")
                return LocalKrakiSignIn(relay: relay, token: key, method: .apikey)
            }
            KLog.diag("CLI login unavailable: the relay needs an API key and none is saved")
        case .open:
            KLog.diag("CLI login resolved an open relay")
            return LocalKrakiSignIn(relay: relay, token: saved("channel.key") ?? "dev", method: .open)
        }
        return nil
    }

    /// The `auth` payload for the local Kraki's sign-in, as the daemon sends
    /// it (relay-client.ts `buildAuthPayload`).
    static func cliAuthPayload(token: String, method: LocalKrakiSignIn.Method) -> [String: String] {
        switch method {
        case .githubToken: ["method": "github_token", "token": token]
        case .apikey: ["method": "apikey", "key": token]
        case .open: ["method": "open", "sharedKey": token]
        }
    }

    /// Resolve `gh` without assuming a GUI process inherited the user's shell
    /// PATH. Sparkle and LaunchServices relaunch apps with a minimal system
    /// environment, while MacPorts and Homebrew install `gh` outside it.
    static let launchGhDeadline: TimeInterval = 0.5
    static let recoveryGhDeadline: TimeInterval = 8

    #if DEBUG
    /// Test seam replacing CLI discovery (argument: the gh deadline used).
    static var debugCLICredentialLoader: ((TimeInterval) async -> LocalKrakiSignIn?)?
    #endif


    /// Synchronous process polling intentionally runs only inside the detached
    /// CLI worker above. Keeping it out of the async closure avoids blocking an
    /// executor thread with an async-unavailable `Thread.sleep` call.
    private static func waitForProcessExit(_ process: Process, until deadline: Date) -> Bool {
        while process.isRunning, Date() < deadline {
            Thread.sleep(forTimeInterval: 0.02)
        }
        return !process.isRunning
    }
}
#endif

extension AuthManager {
    /// Every Head issues `randomBytes(32).toString('hex')` as its challenge
    /// nonce (head local-auth-backend.ts; edges get it from the account
    /// service). The same RSA key signs local-link proofs, so MessageRouter
    /// refuses any other string rather than sign it for whoever sent it.
    static func isHeadAuthNonce(_ nonce: String) -> Bool {
        nonce.utf8.count == 64 && nonce.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
    }

    /// The sign-in error after the relay rejected this device for good, and
    /// how many undelivered messages and unsent drafts went with its data.
    static func fatalAuthErrorText(_ reason: String, discardedMessages: Int, discardedDrafts: Int) -> String {
        var lines = [reason]
        if discardedMessages > 0 {
            lines.append(String(localized: "\(discardedMessages) undelivered messages were removed from this device with its sign-in."))
        }
        if discardedDrafts > 0 {
            lines.append(String(localized: "\(discardedDrafts) unsent drafts were removed from this device with its sign-in."))
        }
        return lines.joined(separator: "\n")
    }
}

#if os(iOS)
/// Trivial bridge — ASWebAuthenticationSession needs an
/// `ASPresentationAnchor` provider it can call back into to learn
/// which window to mount the system browser sheet on. It holds the
/// provider weakly, so AuthManager keeps a strong reference for the
/// duration of the session.
private final class OAuthPresentationContextProvider: NSObject, ASWebAuthenticationPresentationContextProviding {
    private let anchor: ASPresentationAnchor
    init(anchor: ASPresentationAnchor) { self.anchor = anchor }
    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor { anchor }
}
#endif

// MARK: - Account Ownership

extension AuthManager {
    /// The account this device's local data (sessions, drafts, cached
    /// conversations, unsent messages) belongs to: the user of the last
    /// `auth_ok`. Forgotten with the stored credentials.
    private static let accountUserIdKey = "kraki.accountUserId"
    private var accountUserId: String? {
        get {
            #if DEBUG
            if debugIsolatedIdentity { return isolatedAccountUserId }
            #endif
            return Self.sharedDefaults.string(forKey: Self.accountUserIdKey)
        }
        set {
            #if DEBUG
            if debugIsolatedIdentity { isolatedAccountUserId = newValue; return }
            #endif
            if let newValue {
                Self.sharedDefaults.set(newValue, forKey: Self.accountUserIdKey)
            } else {
                Self.sharedDefaults.removeObject(forKey: Self.accountUserIdKey)
            }
        }
    }

    /// On `auth_ok`: another account signed in on this device (a Mac whose
    /// local Kraki now signs in as someone else, after this device was
    /// removed from its account): the previous account's data goes before
    /// the new one's arrives (QA p12 F1). The new sign-in's credentials stay.
    private func adoptAccount(_ userId: String) {
        if let owner = accountUserId, owner != userId {
            KLog.diag("auth: another account signed in on this device, clearing the previous account's data")
            appState?.clearPreviousAccountData()
        }
        accountUserId = userId
    }
}
