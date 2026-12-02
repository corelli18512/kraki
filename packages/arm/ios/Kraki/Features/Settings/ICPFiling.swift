#if os(iOS)
import StoreKit
import SwiftUI

/// Kraki for iPhone's MIIT App filing. 工信部信管〔2023〕105号 asks for the number
/// in Settings or About with a link to the MIIT filing site; Kraki shows it
/// only to people in China (never on Kraki for Mac, which is not distributed
/// through Chinese app stores).
enum ICPFiling {
    /// As filed; never localized.
    static let number = "黑ICP备2026002249号-4A"
    static let lookupURL = URL(string: "https://beian.miit.gov.cn/")!
    /// `Storefront.countryCode` (ISO 3166-1 alpha-3) of the China mainland App Store.
    static let chinaStorefront = "CHN"
    /// The Head's region code of accounts served by the China relay
    /// (`auth_ok.user.region`).
    static let chinaAccountRegion = "china"

    /// Shown for a China mainland storefront or a china-region account; an
    /// unknown storefront without such an account hides it.
    static func isShown(storefrontCountryCode: String?, accountRegion: String?) -> Bool {
        storefrontCountryCode == chinaStorefront || accountRegion == chinaAccountRegion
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

/// About › "ICP Filing Number": the whole row opens the MIIT filing site. Label
/// and number share a line when they fit; otherwise the number goes below the
/// label and wraps (large text sizes) rather than being truncated.
struct ICPFilingRow: View {
    var body: some View {
        Link(destination: ICPFiling.lookupURL) {
            HStack(spacing: 8) {
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 0) {
                        label.fixedSize()
                        Spacer(minLength: 12)
                        number.fixedSize()
                    }
                    VStack(alignment: .leading, spacing: 2) {
                        label.fixedSize(horizontal: false, vertical: true)
                        number.fixedSize(horizontal: false, vertical: true)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                Image(systemName: "arrow.up.right")
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(.tertiary)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text("ICP Filing Number") + Text(verbatim: ", \(ICPFiling.number)"))
        .accessibilityHint(Text("Opens the MIIT filing website."))
        .accessibilityAddTraits(.isLink)
        .accessibilityIdentifier("settings.icpFiling")
    }

    private var label: some View {
        Text("ICP Filing Number").foregroundStyle(.primary)
    }

    private var number: some View {
        Text(verbatim: ICPFiling.number).foregroundStyle(.secondary)
    }
}
#endif
