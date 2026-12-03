/// Shared macOS entry gate for cold launch and signed-out states.
///
/// Signed Out owns the full window surface without mounting authenticated UI.
/// During authenticated cold launch, the shell may be staged underneath this
/// gate for one window-backed layout pass; Session navigation remains queued,
/// so Chat, Composer, CoreText cells, and restored Session state do not mount
/// before the gate leaves.

#if os(macOS)
import AppKit
import SwiftUI

enum MacEntryGateMode: Equatable {
    case launching
    case signedOut
}

struct MacEntryGateView: View {
    @Environment(AppState.self) private var appState
    @Environment(TentacleCLIManager.self) private var tentacleCLI
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    let mode: MacEntryGateMode
    var isCheckingCredentials: Bool = false
    var loginCheckFailed: Bool = false
    var onRetry: () -> Void = {}
    var onLaunchActivityCommitted: () -> Void = {}

    @State private var appeared = false
    @State private var introDone = false
    @State private var pageHeight: CGFloat = 0
    @State private var commandCopied = false

    var body: some View {
        Group {
            switch mode {
            case .launching:
                ZStack {
                    Color.surfacePrimary
                    launchLogo

                    // Keep the Logo physically centered. The indicator is
                    // positioned independently below it and does not change
                    // the Logo's center or the launch-gate layout contract.
                    MacLaunchActivityIndicator(
                        reduceMotion: reduceMotion,
                        onAnimationCommitted: onLaunchActivityCommitted
                    )
                    .frame(width: 128, height: 2)
                    .offset(y: 119)
                    .accessibilityLabel("Opening Kraki")
                }
                .ignoresSafeArea()
            case .signedOut:
                ZStack {
                    Color.surfacePrimary
                        .ignoresSafeArea()
                    signedOutContent
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .accessibilityIdentifier(mode == .launching ? "mac.entry.launching" : "mac.entry.signedOut")
        .accessibilityElement(children: .contain)
        .task(id: mode) {
            guard mode == .signedOut, !appeared else { return }
            if reduceMotion {
                appeared = true
            } else {
                withAnimation(.easeOut(duration: 0.24)) {
                    appeared = true
                }
            }
        }
    }

    private var launchLogo: some View {
        Image("KrakiLogo")
            .resizable()
            .interpolation(.high)
            .frame(width: 176, height: 176)
            .accessibilityLabel(Text(verbatim: "Kraki"))
    }

    private var signedOutContent: some View {
        ZStack {
            if showsIntro {
                MacSetupIntro { withAnimation(.easeOut(duration: 0.35)) { introDone = true } }
                    .transition(.opacity)
            } else {
                // Scrollable, but the scroll bar only appears when the page
                // is taller than the window: with a mouse, macOS otherwise
                // keeps it visible even when everything fits.
                GeometryReader { proxy in
                    ScrollView(.vertical) {
                        signedOutPage
                            .frame(minHeight: proxy.size.height)
                            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { pageHeight = $0 }
                    }
                    .scrollBounceBehavior(.basedOnSize)
                    .scrollIndicators(pageHeight > proxy.size.height + 1 ? .automatic : .never)
                }
                .transition(.opacity.combined(with: .offset(y: 12)))
            }
        }
        .overlay(alignment: .top) { AccountDeletedNotice() }
    }

    /// First open of the setup flow: the logo entrance before the steps.
    private var showsIntro: Bool {
        usesBuiltInSetup && !introDone && !reduceMotion
            && !UserDefaults.standard.bool(forKey: MacSetupIntro.shownKey)
    }

    private var signedOutPage: some View {
        VStack(spacing: 0) {
            // The intro showed the big logo. During the setup steps the card
            // owns the page, so it fits without scrolling on a normal window.
            Spacer(minLength: usesBuiltInSetup ? 0 : 48)

            if !usesBuiltInSetup {
                signedOutBrand
            }

            signedOutActions
                .frame(maxWidth: 480, minHeight: 210, alignment: .top)
                .padding(.top, usesBuiltInSetup ? 0 : 24)

            Spacer(minLength: usesBuiltInSetup ? 0 : 36)

            if !usesBuiltInSetup {
                footerStatus
                    .frame(minHeight: 24)
            }
        }
        .padding(.horizontal, 48)
        .padding(.vertical, usesBuiltInSetup ? 8 : 34)
        .frame(maxWidth: .infinity)
    }

    private var signedOutBrand: some View {
        VStack(spacing: 16) {
            Image("KrakiLogo")
                .resizable()
                .interpolation(.high)
                .frame(width: 112, height: 112)
                .clipShape(RoundedRectangle(cornerRadius: 27, style: .continuous))
                .shadow(color: Color.black.opacity(0.24), radius: 26, y: 13)
                .scaleEffect(appeared ? 1 : 0.97)
                .opacity(appeared ? 1 : 0)

            VStack(spacing: 5) {
                Text(verbatim: "KRAKI")
                    .font(.system(size: 24, weight: .heavy, design: .monospaced))
                    .tracking(4.2)
                    .foregroundStyle(Color.textTitle)

                Text("Your coding agents, on every device")
                    .font(.system(size: 12.5, weight: .medium))
                    .foregroundStyle(Color.textSecondary)
                    .multilineTextAlignment(.center)
            }
            .opacity(appeared ? 1 : 0)
            .offset(y: appeared ? 0 : 5)
        }
    }

    /// New users set up the tentacle built into the app; people who already
    /// run the standalone CLI keep signing in through it.
    private var usesBuiltInSetup: Bool {
        tentacleCLI.isBuiltInAvailable && (tentacleCLI.mode == .builtIn || tentacleCLI.ownerChoicePending)
    }

    @ViewBuilder
    private var signedOutActions: some View {
        if usesBuiltInSetup {
            BuiltInSetupView(onFinished: onRetry,
                             isCheckingCredentials: isCheckingCredentials,
                             loginCheckFailed: loginCheckFailed)
                .padding(.horizontal, 22)
                .padding(.vertical, 16)
                .background(Color.surfaceSecondary.opacity(0.55), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 16, style: .continuous)
                        .strokeBorder(Color.borderPrimary.opacity(0.8), lineWidth: 1)
                )
        } else {
            externalCLIActions
        }
    }

    private var externalCLIActions: some View {
        VStack(spacing: 16) {
            VStack(spacing: 7) {
                Text("Sign in with the Kraki CLI")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(Color.textPrimary)

                Text("Run this command in Terminal, then return to Kraki.")
                    .font(.system(size: 11.5))
                    .foregroundStyle(Color.textMuted)
                    .multilineTextAlignment(.center)
            }

            HStack(spacing: 8) {
                Text(verbatim: "kraki connect")
                    .font(.system(size: 13, weight: .medium, design: .monospaced))
                    .foregroundStyle(Color.textTitle)

                Button {
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setString("kraki connect", forType: .string)
                    commandCopied = true
                } label: {
                    Image(systemName: commandCopied ? "checkmark" : "doc.on.doc")
                        .font(.system(size: 11, weight: .semibold))
                        .frame(width: 22, height: 22)
                }
                .buttonStyle(.plain)
                .foregroundStyle(commandCopied ? Color(hex: 0x34D399) : Color.textSecondary)
                .help(commandCopied ? String(localized: "Copied") : String(localized: "Copy command"))
                .accessibilityLabel("Copy kraki connect command")
                .accessibilityValue(commandCopied ? String(localized: "Copied") : "")
                .task(id: commandCopied) {
                    guard commandCopied else { return }
                    try? await Task.sleep(for: .seconds(1.5))
                    commandCopied = false
                }
            }
            .padding(.leading, 13)
            .padding(.trailing, 7)
            .frame(height: 38)
            .background(Color.surfaceSecondary, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 9, style: .continuous)
                    .strokeBorder(Color.borderPrimary, lineWidth: 1)
            )

            Button {
                onRetry()
            } label: {
                HStack(spacing: 8) {
                    if isCheckingCredentials {
                        ProgressView().controlSize(.small)
                    }
                    Text(isCheckingCredentials ? String(localized: "Checking…") : String(localized: "Check Again"))
                        .font(.system(size: 12.5, weight: .semibold))
                }
                .frame(minWidth: 116, minHeight: 30)
            }
            .buttonStyle(.borderedProminent)
            .tint(Color.krakiPrimary)
            .disabled(isCheckingCredentials)
            .accessibilityIdentifier("mac.login.checkAgain")

            Text("Kraki also checks again automatically when you return from Terminal.")
                .font(.system(size: 10.5))
                .foregroundStyle(Color.textMuted)
                .multilineTextAlignment(.center)
        }
        .padding(.horizontal, 22)
        .padding(.vertical, 20)
        .background(Color.surfaceSecondary.opacity(0.55), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .strokeBorder(Color.borderPrimary.opacity(0.8), lineWidth: 1)
        )
    }

    @ViewBuilder
    private var footerStatus: some View {
        if mode == .signedOut, usesBuiltInSetup {
            EmptyView()
        } else if mode == .signedOut {
            if isCheckingCredentials {
                Text("Looking for a signed-in Kraki CLI…")
                    .font(.system(size: 10.5))
                    .foregroundStyle(Color.textMuted)
            } else if loginCheckFailed {
                Text("No signed-in Kraki CLI was found.")
                    .font(.system(size: 10.5, weight: .medium))
                    .foregroundStyle(Color.orange)
            } else if !connectionStatusText.isEmpty {
                HStack(spacing: 7) {
                    ProgressView().controlSize(.mini)
                    Text(connectionStatusText)
                        .font(.system(size: 10.5))
                        .foregroundStyle(Color.textMuted)
                }
            }
        }
    }

    private var connectionStatusText: String {
        switch appState.connectionStatus {
        case .connecting:
            return String(localized: "Establishing a secure channel to your relay.")
        case .authenticating:
            return String(localized: "Verifying your account and pairing this device.")
        default:
            return ""
        }
    }
}

/// Compatibility wrapper used anywhere that explicitly requests the macOS
/// login page. It intentionally reuses the exact same full-window entry gate as
/// cold launch; only the center action block changes.
struct LoginView: View {
    var isCheckingCredentials: Bool = false
    var loginCheckFailed: Bool = false
    var onRetry: () -> Void = {}

    var body: some View {
        MacEntryGateView(
            mode: .signedOut,
            isCheckingCredentials: isCheckingCredentials,
            loginCheckFailed: loginCheckFailed,
            onRetry: onRetry
        )
    }
}

#endif
