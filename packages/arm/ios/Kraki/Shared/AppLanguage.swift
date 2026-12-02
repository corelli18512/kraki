/// AppLanguage — UI language support for iOS and macOS.
///
/// Strings live in `Resources/Localization/Localizable.xcstrings` (String
/// Catalog). SwiftUI `Text("…")`, `Button("…")`, `Label("…", …)` etc. look
/// literals up automatically; for a `String` built in code use
/// `String(localized: "…")`, and for model/enum copy return
/// `LocalizedStringResource`. Never hand-build plurals ("3 items"): use one
/// interpolated key with catalog plural variants.
///
/// Language choice:
///   • default: follows the system (Apple's per-app language resolution);
///   • iOS: Settings › Language opens the app's page in the system Settings
///     app, where iOS shows the per-app "Language" picker (no in-app state);
///   • macOS: in-app picker writes the app-domain `AppleLanguages` override
///     and offers to relaunch (Foundation resolves bundles at launch).
/// The choice is per device and never synced.
///
/// Adding a language: add it to `supported` and translate it in the catalogs
/// (Xcode adds the region to the project); `scripts/l10n-check.mjs` reports
/// missing translations.

import Foundation
#if os(iOS)
import UIKit
#elseif os(macOS)
import AppKit
#endif

enum AppLanguage: String, CaseIterable, Identifiable, Sendable {
    case english = "en"
    case simplifiedChinese = "zh-Hans"

    var id: String { rawValue }

    /// Shown in its own language so it is findable from any UI language.
    var nativeName: String {
        switch self {
        case .english: "English"
        case .simplifiedChinese: "简体中文"
        }
    }

    /// Traditional Chinese is not translated yet. Apple never falls back from
    /// zh-Hant to zh-Hans, so a device set only to 繁體中文 got English; the
    /// build copies the Simplified strings to `zh-Hant.lproj` (project.yml,
    /// "Ship Simplified Chinese as zh-Hant"), and that localization is
    /// Simplified Chinese.
    static let simplifiedChineseStandIn = "zh-Hant"

    /// The language a bundle localization holds.
    init?(localization: String) {
        self.init(rawValue: localization == Self.simplifiedChineseStandIn ? Self.simplifiedChinese.rawValue : localization)
    }

    /// The language the running process actually uses.
    static var current: AppLanguage {
        let code = Bundle.main.preferredLocalizations.first ?? "en"
        return AppLanguage(localization: code) ?? .english
    }

    #if os(macOS)
    private static let overrideKey = "AppleLanguages"
    /// Whether the user picked a fixed language in-app (nil = follow system).
    static var override: AppLanguage? { override(in: .standard, domain: Bundle.main.bundleIdentifier ?? "") }

    /// The language an app-domain `AppleLanguages` list forces. Values written
    /// outside the picker (`zh-Hans-CN`, `en-GB`, System Settings) resolve the
    /// way the bundle does, so the picker shows what the app actually uses.
    static func override(in defaults: UserDefaults, domain: String) -> AppLanguage? {
        guard let list = storedOverride(in: defaults, domain: domain), !list.isEmpty else { return nil }
        let shipped = allCases.map(\.rawValue) + [simplifiedChineseStandIn]
        let resolved = Bundle.preferredLocalizations(from: shipped, forPreferences: list).first
        return resolved.flatMap(AppLanguage.init(localization:))
    }

    /// Read only our own domain: UserDefaults.standard also sees the global
    /// AppleLanguages, which is the system list, not an override.
    private static func storedOverride(in defaults: UserDefaults, domain: String) -> [String]? {
        defaults.persistentDomain(forName: domain)?[overrideKey] as? [String]
    }

    /// Takes effect at the next launch. Returns true if it changed.
    @discardableResult
    static func setOverride(_ language: AppLanguage?) -> Bool {
        setOverride(language, in: .standard, domain: Bundle.main.bundleIdentifier ?? "")
    }

    @discardableResult
    static func setOverride(_ language: AppLanguage?, in defaults: UserDefaults, domain: String) -> Bool {
        let stored = storedOverride(in: defaults, domain: domain)
        if let language {
            guard stored != [language.rawValue] else { return false }
            defaults.set([language.rawValue], forKey: overrideKey)
        } else {
            // System Default clears any stored list, including one the picker
            // can't name.
            guard stored != nil else { return false }
            defaults.removeObject(forKey: overrideKey)
        }
        return true
    }

    typealias ApplicationOpener = (URL, NSWorkspace.OpenConfiguration,
                                   @escaping @Sendable (NSRunningApplication?, (any Error)?) -> Void) -> Void

    /// Relaunch the app so the new language applies everywhere.
    /// `onFailure` runs on the main actor when the new instance can't start.
    @MainActor
    static func relaunch(
        open: ApplicationOpener = { NSWorkspace.shared.openApplication(at: $0, configuration: $1, completionHandler: $2) },
        onFailure: @escaping @MainActor @Sendable () -> Void
    ) {
        let config = NSWorkspace.OpenConfiguration()
        config.createsNewApplicationInstance = true
        // The new copy must not hand back to this one (MacSingleInstance).
        config.arguments = [MacSingleInstance.relaunchedFromArgument, String(getpid())]
        open(Bundle.main.bundleURL, config) { application, error in
            // Quit only once the new instance is running; if the launch
            // failed, keep this one (the choice still applies next launch).
            guard application != nil, error == nil else {
                DispatchQueue.main.async { onFailure() }
                return
            }
            DispatchQueue.main.async { NSApp.terminate(nil) }
        }
    }
    #endif

    #if os(iOS)
    /// Opens Kraki's page in Settings, which has iOS's per-app Language picker.
    @MainActor
    static func openSystemLanguageSettings() {
        guard let url = URL(string: UIApplication.openSettingsURLString) else { return }
        UIApplication.shared.open(url)
    }
    #endif
}

/// Kraki's legal pages. Each holds the English text, then the Chinese one at
/// `#zh`: open the section in the language the app is shown in (P12 F10).
enum LegalPage: String, CaseIterable {
    case privacyPolicy = "https://app.kraki.chat/privacy/"
    case termsOfService = "https://kraki.chat/terms/"

    func url(in language: AppLanguage = .current) -> URL? {
        URL(string: language == .simplifiedChinese ? rawValue + "#zh" : rawValue)
    }
}
