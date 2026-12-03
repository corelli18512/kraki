/// AboutPane — Version + links.

#if os(macOS)
import SwiftUI

struct AboutPane: View {
    var buildInfo: BuildInfo = .current
    @Environment(TentacleCLIManager.self) private var tentacleCLI
    @Environment(AppState.self) private var appState

    private var version: String {
        Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "?"
    }
    private var build: String {
        Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? "?"
    }
    private var tentacleVersion: String {
        if case let .available(_, v) = tentacleCLI.installState, let v {
            return v
        }
        return "—"
    }

    var body: some View {
        // Settings has a fixed 540 × 420 window; provenance must stay reachable
        // without clipping the links/copyright below the new rows.
        ScrollView {
            aboutContent
        }
        .background(Color.surfacePrimary)
    }

    private var aboutContent: some View {
        VStack(spacing: 14) {
            Spacer().frame(height: 20)

            Image("KrakiLogo")
                .resizable()
                .interpolation(.high)
                .frame(width: 96, height: 96)
                .clipShape(RoundedRectangle(cornerRadius: 22, style: .continuous))
                .shadow(color: Color.black.opacity(0.18), radius: 18, y: 8)

            VStack(spacing: 4) {
                Text(verbatim: "KRAKI")
                    .font(.system(size: 18, weight: .heavy, design: .monospaced))
                    .tracking(3.5)
                    .foregroundStyle(Color.textTitle)
                Text("Multi-device · Multi-agent · Coding")
                    .font(.system(size: 10, weight: .medium))
                    .tracking(0.3)
                    .foregroundStyle(Color.textMuted)
                    .textCase(.uppercase)
            }

            VStack(spacing: 3) {
                versionRow(String(localized: "Kraki for Mac"), value: "\(version) (\(build))")
                versionRow(String(localized: "Background Service"), value: tentacleVersion)
                versionRow(String(localized: "Relay"), value: appState.relayVersion ?? "—")
            }
            .padding(.top, 6)

            VStack(spacing: 12) {
                BuildProvenanceView(info: buildInfo)
            }
            .font(.system(size: 12))
            .padding(14)
            .frame(maxWidth: 420)
            .background(.quaternary.opacity(0.35), in: RoundedRectangle(cornerRadius: 10))

            Divider().frame(width: 220).padding(.vertical, 6)

            HStack(spacing: 16) {
                Link("Website",       destination: URL(string: "https://kraki.chat")!)
                Link("Documentation", destination: URL(string: "https://kraki.chat/docs")!)
                Link(destination: URL(string: "https://github.com/corelli18512/kraki")!) { Text(verbatim: "GitHub") }
            }
            .font(.system(size: 12, weight: .medium))
            .foregroundStyle(Color.krakiPrimary)

            HStack(spacing: 16) {
                if let url = LegalPage.privacyPolicy.url() { Link("Privacy Policy", destination: url) }
                if let url = LegalPage.termsOfService.url() { Link("Terms of Service", destination: url) }
            }
            .font(.system(size: 12, weight: .medium))
            .foregroundStyle(Color.krakiPrimary)

            Spacer()

            Text(verbatim: "© 2026 Kraki")
                .font(.system(size: 10))
                .foregroundStyle(Color.textMuted)
        }
        .frame(maxWidth: .infinity)
        .padding(24)
    }

    private func versionRow(_ label: String, value: String) -> some View {
        HStack(spacing: 6) {
            Text(label.uppercased())
                .font(.system(size: 9, weight: .heavy, design: .monospaced))
                .tracking(0.5)
                .foregroundStyle(Color.textMuted)
                .lineLimit(1)
                .frame(width: 150, alignment: .trailing)
            Text(value)
                .font(.system(size: 11, design: .monospaced))
                .foregroundStyle(Color.textSecondary)
                .textSelection(.enabled)
        }
    }
}

#endif
