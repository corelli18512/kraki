#if os(iOS)
import SwiftUI

/// Login screen — pixel-identical to web DashboardPage.tsx "awaiting_login" state.
///
/// Layout: centered flex column, p-8
/// Logo: 160×160, circle-clip reveal (0→75%, 4s) + blur-to-clear (3s)
/// Text: staggered fade-up animations (1s, 1.3s, 1.6s delays)
/// GitHub button: dark bg (#24292f), white text, GitHub SVG mark
/// Relay URL: monospace, bg-surface-secondary rounded-lg pill
struct LoginView: View {
    @Environment(AppState.self) private var appState
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var scenePhase

    @State private var showPairing = false

    // Animation states
    @State private var clipRadius: CGFloat = 0
    @State private var logoBlur: CGFloat = 12
    @State private var logoOpacity: Double = 0
    @State private var showTitle = false
    @State private var showSubtitle = false
    @State private var showDivider = false
    @State private var showInstructions = false

    private var oauthAvailable: Bool {
        appState.githubClientId != nil
    }

    var body: some View {
        ZStack {
            // Force dark surface beneath everything regardless of the
            // app's theme setting. RootView's adaptive surfacePrimary
            // is light in light mode, so without this the page reads
            // as light no matter what we set preferredColorScheme to.
            Color.kraki950.ignoresSafeArea()

            // Short screens (landscape) and large text sizes scroll instead of
            // cutting off the logo; otherwise the layout is unchanged.
            ViewThatFits(in: .vertical) {
                loginColumn
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                ScrollView {
                    loginColumn
                        .padding(.vertical, 16)
                        .frame(maxWidth: .infinity)
                }
                .scrollBounceBehavior(.basedOnSize)
            }
            // GitHub sign-in arrives with the relay's `auth_info`, possibly
            // after the actions are already shown: ease the subtitle and
            // button in instead of snapping the layout.
            .animation(.easeInOut(duration: 0.25), value: oauthAvailable)
        }
        .preferredColorScheme(.dark)
        .environment(\.colorScheme, .dark)
        .task { await runIntroAnimations() }
        // After logging out or deleting the account the relay's sign-in
        // options are gone: ask again so GitHub sign-in comes back.
        .onAppear { appState.requestSignInOptionsIfNeeded() }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active { appState.requestSignInOptionsIfNeeded() }
        }
        .fullScreenCover(isPresented: $showPairing) {
            // Same dark look as the welcome screen it opens from (the camera
            // page used to flash a white, system-light screen).
            PairingView()
                .environment(appState)
                .preferredColorScheme(.dark)
                .environment(\.colorScheme, .dark)
        }
    }

    private var loginColumn: some View {
        VStack(spacing: 0) {
            AccountDeletedNotice()

            Spacer()

            // Logo — 160×160, circle-clip reveal + blur animation
            Image("KrakiLogo")
                .resizable()
                .aspectRatio(contentMode: .fit)
                .frame(width: 160, height: 160)
                .blur(radius: logoBlur)
                .opacity(logoOpacity)
                .clipShape(Circle().scale(clipRadius))
                .padding(.bottom, 16)

            // "Welcome to Kraki" — fade-up, 1s delay
            Text("Welcome to Kraki")
                .scaledFont(18, weight: .semibold)
                .foregroundStyle(Color.textTitle)
                .opacity(showTitle ? 1 : 0)
                .offset(y: showTitle ? 0 : 8)

            // Subtitle — only when OAuth available, fade-up 1s delay
            if oauthAvailable {
                Text("Sign in to connect to your coding agent sessions.")
                    .scaledFont(14)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                    .frame(maxWidth: 320)
                    .padding(.top, 8)
                    .opacity(showTitle ? 1 : 0)
                    .offset(y: showTitle ? 0 : 8)
            }

            Spacer()

            // Action area: GitHub button + "or" + Scan QR, OR the
            // inline status panel while the connection is in flight.
            // Swapping in place avoids a separate full-screen overlay
            // and keeps the logo + title visible the whole time.
            // The fixed minHeight reserves the same vertical real
            // estate for both branches so the logo doesn't shift up
            // when the action area is swapped for the spinner.
            ZStack {
                if isConnecting {
                    inlineStatusPanel
                        .transition(.opacity)
                } else {
                    VStack(spacing: 0) { actionArea }
                        .transition(.opacity)
                }
            }
            .frame(minHeight: 220)
            // Instant flip on tap → spinner with no fade delay.
            // The reverse direction (spinner → login) keeps a brief
            // cross-fade so OAuth cancel doesn't feel jarring.
            .animation(isConnecting ? nil : .easeInOut(duration: 0.2), value: isConnecting)

            // Relay URL pill — hidden on the login screen to keep
            // the page clean. Layout-only placeholder preserves
            // the spacing of the staggered fade-up sequence.
            Color.clear
                .frame(height: 0)
                .padding(.top, 24)

            #if DEBUG
            // Dev bypass — connect to local relay with open auth
            Button {
                appState.devConnect()
            } label: {
                Label("Dev Login (localhost)", systemImage: "hammer.fill")
                    .scaledFont(13)
            }
            .buttonStyle(.bordered)
            .tint(.orange)
            .controlSize(.small)
            .padding(.top, 8)
            .padding(.bottom, 16)
            .opacity(showInstructions ? 1 : 0)
            .offset(y: showInstructions ? 0 : 8)
            #else
            Spacer().frame(height: 16)
            #endif
        }
        .padding(.horizontal, 32)
    }

    // MARK: - Action Area & Inline Status

    /// True while a sign-in the user started is in flight. Drives the
    /// in-place swap of the action area for a status panel.
    private var isConnecting: Bool {
        Self.showsStatusPanel(oauthInFlight: appState.isOAuthInFlight,
                              pairingInFlight: appState.pairingInFlightSince != nil,
                              status: appState.connectionStatus,
                              isAwaitingAuthInfo: appState.isAwaitingAuthInfo,
                              regionRedirectInFlight: appState.isRegionRedirectInFlight)
    }

    /// Only a sign-in the user started replaces the actions with "Signing
    /// you in…". The background connection that only fetches the sign-in
    /// options keeps them: while the relay is unreachable (`.connecting`
    /// with nothing started, K-035) or slow to answer `auth_info` (K-185),
    /// "Scan QR Code" must stay available. A sign-in sent on to its region
    /// is still the user's: it keeps the panel while it reconnects (U7).
    static func showsStatusPanel(oauthInFlight: Bool, pairingInFlight: Bool, status: ConnectionStatus,
                                 isAwaitingAuthInfo: Bool = false, regionRedirectInFlight: Bool = false) -> Bool {
        if oauthInFlight || pairingInFlight { return true }
        if regionRedirectInFlight, status == .connecting || status == .authenticating { return true }
        return status == .authenticating && !isAwaitingAuthInfo
    }

    /// Still reaching the relay, nothing started: a quiet line above the actions.
    private var isReachingRelay: Bool {
        !isConnecting && appState.connectionStatus == .connecting
    }

    /// User-facing wording for each in-flight status. Tries to describe
    /// what's actually happening rather than echoing an internal state
    /// name.
    private var statusHeadline: String {
        if appState.isOAuthInFlight { return String(localized: "Signing you in…") }
        switch appState.connectionStatus {
        case .connecting:     return String(localized: "Connecting to relay…")
        case .authenticating: return String(localized: "Signing you in…")
        default:              return appState.pairingInFlightSince != nil ? String(localized: "Connecting to relay…") : ""
        }
    }

    private var statusSubline: String {
        if appState.isOAuthInFlight {
            return String(localized: "Opening GitHub to confirm your sign-in.")
        }
        switch appState.connectionStatus {
        case .connecting:
            return String(localized: "Establishing a secure channel to your relay.")
        case .authenticating:
            return String(localized: "Verifying your account and pairing this device.")
        default:
            return appState.pairingInFlightSince != nil ? String(localized: "Establishing a secure channel to your relay.") : ""
        }
    }

    /// The default login action area: GitHub button, "or" divider,
    /// pairing instructions, and Scan QR button.
    @ViewBuilder
    private var actionArea: some View {
        if isReachingRelay {
            HStack(spacing: 6) {
                ProgressView().controlSize(.mini)
                Text("Connecting to relay…")
            }
            .font(.footnote)
            .foregroundStyle(Color.secondary.opacity(0.7))
            .padding(.bottom, 12)
            .accessibilityIdentifier("login.reaching-relay")
        }
        if let error = appState.lastError, !error.isEmpty {
            Label(error, systemImage: "exclamationmark.circle")
                .font(.footnote)
                .foregroundStyle(.red)
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.bottom, 12)
                .accessibilityIdentifier("login.auth-error")
        }
        // GitHub OAuth button — only shown once the relay has reported
        // its `githubClientId` via `auth_info_response`. Against a
        // relay that doesn't have GitHub OAuth configured (e.g. local
        // dev), `githubClientId` stays nil and we fall through to the
        // pairing-only layout.
        if let clientId = appState.githubClientId {
            Button {
                appState.authManager?.startGitHubOAuth(clientId: clientId)
            } label: {
                HStack(spacing: 8) {
                    GitHubMark()
                        .frame(width: 20, height: 20)
                    Text("Sign in with GitHub")
                        .scaledFont(14, weight: .medium)
                }
                .foregroundColor(.white)
                .padding(.horizontal, 20)
                .padding(.vertical, 10)
                .background(Color(red: 0.141, green: 0.161, blue: 0.184)) // #24292f
                .cornerRadius(8)
                .shadow(color: .black.opacity(0.08), radius: 2, y: 1)
            }
            .opacity(showTitle ? 1 : 0)
            .offset(y: showTitle ? 0 : 8)
            .accessibilityIdentifier("login.github.\(clientId.prefix(8))")

            // "or" divider — fade-up, 1.3s delay
            HStack(spacing: 12) {
                Rectangle()
                    .fill(Color.secondary.opacity(0.3))
                    .frame(width: 48, height: 1)
                Text("or")
                    .scaledFont(12)
                    .foregroundStyle(Color.secondary.opacity(0.6))
                Rectangle()
                    .fill(Color.secondary.opacity(0.3))
                    .frame(width: 48, height: 1)
            }
            .padding(.top, 18)
            .padding(.bottom, 18)
            .opacity(showDivider ? 1 : 0)
            .offset(y: showDivider ? 0 : 8)
        }

        // Pairing instructions — fade-up, 1.6s delay.
        VStack(spacing: 8) {
            Text("Scan a pairing QR code from your terminal to connect.")
                .scaledFont(12)
                .foregroundStyle(Color.secondary.opacity(0.6))
                .multilineTextAlignment(.center)
                .frame(maxWidth: 320)

            HStack(spacing: 4) {
                Text("Run", comment: "Before the kraki connect code badge in the pairing QR instruction")
                    .foregroundStyle(Color.secondary.opacity(0.6))
                Text(verbatim: "kraki connect")
                    .monospaced()
                    .foregroundStyle(Color.textTitle.opacity(0.85))
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(
                        RoundedRectangle(cornerRadius: 4)
                            .fill(Color.white.opacity(0.08))
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: 4)
                            .strokeBorder(Color.white.opacity(0.10), lineWidth: 0.5)
                    )
                Text("to generate a new one.", comment: "After the kraki connect code badge; generates a new pairing QR code")
                    .foregroundStyle(Color.secondary.opacity(0.6))
            }
            .scaledFont(12)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("Run kraki connect to generate a new one.")
        }
        .opacity(showInstructions ? 1 : 0)
        .offset(y: showInstructions ? 0 : 8)

        // Scan QR button
        Button {
            showPairing = true
        } label: {
            Label("Scan QR Code", systemImage: "qrcode.viewfinder")
                .scaledFont(14)
        }
        .buttonStyle(.bordered)
        .tint(Color.kraki300)
        .controlSize(.regular)
        .padding(.top, 16)
        .opacity(showInstructions ? 1 : 0)
        .offset(y: showInstructions ? 0 : 8)
    }

    /// Replaces the action area while connecting/authenticating. Sized
    /// to roughly match the action area's natural height so the layout
    /// doesn't jump when switching in/out of this state.
    @ViewBuilder
    private var inlineStatusPanel: some View {
        VStack(spacing: 14) {
            ProgressView()
                .controlSize(.large)
                .tint(Color.kraki300)

            VStack(spacing: 6) {
                Text(statusHeadline)
                    .scaledFont(15, weight: .medium)
                    .foregroundStyle(Color.textTitle)
                Text(statusSubline)
                    .scaledFont(12)
                    .foregroundStyle(Color.secondary.opacity(0.7))
                    .multilineTextAlignment(.center)
                    .frame(maxWidth: 280)
            }
            if appState.pairingInFlightSince != nil {
                Button("Cancel") { appState.cancelPairing() }
                    .font(.system(size: 14))
                    .tint(Color.kraki300)
                    .accessibilityIdentifier("login.cancel-pairing")
            }
        }
        .transition(.opacity.combined(with: .offset(y: 6)))
    }

    // MARK: - Staggered Animations (matching web CSS timings)
    //
    // Driven by a single cancellable `.task` so the staggered fade
    // ins cleanly abort if the view disappears mid-animation
    // (previously, three fire-and-forget `DispatchQueue.asyncAfter`
    // closures could outlive the view and mutate state of a
    // never-shown LoginView).

    @MainActor
    private func runIntroAnimations() async {
        // Reduce Motion: no reveal, blur or fade-up; the page starts complete.
        if reduceMotion {
            clipRadius = 1.5
            logoBlur = 0
            logoOpacity = 1
            showTitle = true
            showDivider = true
            showInstructions = true
            return
        }
        // Logo: circle-clip reveal over 4s, blur-to-clear over 3s — both start immediately
        withAnimation(.timingCurve(0.16, 1, 0.3, 1, duration: 4)) {
            clipRadius = 1.5 // circle scale >1 to fill the square
        }
        withAnimation(.easeOut(duration: 3)) {
            logoBlur = 0
            logoOpacity = 1
        }

        // Title: fade-up at 1s
        try? await Task.sleep(for: .seconds(1))
        if Task.isCancelled { return }
        withAnimation(.easeOut(duration: 1)) { showTitle = true }

        // "or" divider: fade-up at 1.3s
        try? await Task.sleep(for: .milliseconds(300))
        if Task.isCancelled { return }
        withAnimation(.easeOut(duration: 1)) { showDivider = true }

        // Instructions + relay URL: fade-up at 1.6s
        try? await Task.sleep(for: .milliseconds(300))
        if Task.isCancelled { return }
        withAnimation(.easeOut(duration: 1)) { showInstructions = true }
    }
}

// GitHubMark / GitHubShape live in GitHubMark.swift (shared with macOS).

#endif
