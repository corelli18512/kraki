#if os(iOS)
import StoreKit
import SwiftUI

/// Kraki for iPhone's MIIT App filing. 工信部信管〔2023〕105号 asks for the number
/// in Settings or About with a link to the MIIT filing site. Kraki shows it,
/// as a website shows its filing, in small text at the bottom of Settings and
/// only to people who got the app from the China mainland App Store (never
/// Hong Kong, Macao or Taiwan; never on Kraki for Mac, which is not
/// distributed through Chinese app stores).
enum ICPFiling {
    /// As filed; never localized.
    static let number = "黑ICP备2026002249号-4A"
    static let lookupURL = URL(string: "https://beian.miit.gov.cn/")!
    /// `Storefront.countryCode` (ISO 3166-1 alpha-3) of the China mainland App Store.
    static let chinaStorefront = "CHN"

    /// Only for the China mainland storefront; an unknown storefront hides it.
    static func isShown(storefrontCountryCode: String?) -> Bool {
        storefrontCountryCode == chinaStorefront
    }
}

/// The App Store storefront's country code, as a source the view follows.
struct StorefrontCountrySource {
    var current: () async -> String?
    /// Country codes of later storefront changes.
    var updates: () -> AsyncStream<String>

    static let appStore = StorefrontCountrySource(
        current: { await Storefront.current?.countryCode },
        updates: {
            AsyncStream { continuation in
                let task = Task {
                    for await storefront in Storefront.updates { continuation.yield(storefront.countryCode) }
                    continuation.finish()
                }
                continuation.onTermination = { _ in task.cancel() }
            }
        })

    static func fixed(_ countryCode: String?) -> StorefrontCountrySource {
        StorefrontCountrySource(current: { countryCode }, updates: { AsyncStream { $0.finish() } })
    }

    /// The App Store's, or in Debug builds `KRAKI_DEBUG_STOREFRONT` (e.g. CHN,
    /// USA) for simulator screenshots.
    static var live: StorefrontCountrySource {
        #if DEBUG
        if let code = ProcessInfo.processInfo.environment["KRAKI_DEBUG_STOREFRONT"], !code.isEmpty {
            return fixed(code)
        }
        #endif
        return appStore
    }

    /// The current country, then each change, until the task is cancelled.
    @MainActor
    func follow(_ apply: @MainActor (String?) -> Void) async {
        apply(await current())
        for await code in updates() {
            if Task.isCancelled { return }
            apply(code)
        }
    }
}

/// The filing number in small text at the bottom of Settings, like a
/// website's footer; tapping it opens the MIIT filing site. It wraps rather
/// than being truncated at large text sizes.
struct ICPFilingFooter: View {
    var body: some View {
        Link(destination: ICPFiling.lookupURL) {
            Text(verbatim: ICPFiling.number)
                .scaledFont(12)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity)
                .padding(.vertical, 2)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text("ICP Filing Number") + Text(verbatim: ", \(ICPFiling.number)"))
        .accessibilityHint(Text("Opens the MIIT filing website."))
        .accessibilityAddTraits(.isLink)
        .accessibilityIdentifier("settings.icpFiling")
    }
}
#endif
