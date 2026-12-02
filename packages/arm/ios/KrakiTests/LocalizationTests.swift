import XCTest
#if os(macOS)
@testable import Kraki_Dev
#else
@testable import Kraki
#endif

final class LocalizationTests: XCTestCase {
    private func bundle(_ lang: String) throws -> Bundle {
        let path = try XCTUnwrap(Bundle(for: AppState.self).path(forResource: lang, ofType: "lproj")
            ?? Bundle.main.path(forResource: lang, ofType: "lproj"), "\(lang).lproj missing from the app")
        return try XCTUnwrap(Bundle(path: path))
    }

    func testSimplifiedChineseCatalogShips() throws {
        let zh = try bundle("zh-Hans")
        XCTAssertEqual(zh.localizedString(forKey: "Language", value: nil, table: nil), "语言")
        XCTAssertEqual(zh.localizedString(forKey: "just now", value: nil, table: nil), "刚刚")
        // relativeTimestamp's compact keys (Helpers.swift).
        XCTAssertEqual(zh.localizedString(forKey: "%lldm ago", value: nil, table: nil), "%lld 分钟前")
        XCTAssertEqual(zh.localizedString(forKey: "NSMicrophoneUsageDescription", value: nil, table: "InfoPlist").contains("语音"), true)
    }

    /// P12 F3: Apple never falls back from zh-Hant to zh-Hans, so an iPhone or
    /// Mac set only to 繁體中文 showed English. Until Traditional Chinese is
    /// translated the build ships the Simplified strings as zh-Hant too.
    func testTraditionalChineseDevicesGetTheChineseStrings() throws {
        let shipped = Bundle.main.localizations
        for preferences in [["zh-Hant-HK"], ["zh-Hant-TW"], ["zh-Hant-MO"], ["zh-HK"], ["zh-Hant-HK", "en-HK"]] {
            XCTAssertEqual(Bundle.preferredLocalizations(from: shipped, forPreferences: preferences).first, "zh-Hant",
                           "\(preferences) in \(shipped)")
        }
        XCTAssertEqual(Bundle.preferredLocalizations(from: shipped, forPreferences: ["zh-Hans-CN"]).first, "zh-Hans")
        XCTAssertEqual(Bundle.preferredLocalizations(from: shipped, forPreferences: ["ja-JP"]).first, "en")

        let hant = try bundle("zh-Hant")
        XCTAssertEqual(hant.localizedString(forKey: "Language", value: nil, table: nil), "语言")
        XCTAssertEqual(hant.localizedString(forKey: "%lldm ago", value: nil, table: nil), "%lld 分钟前")
        XCTAssertTrue(hant.localizedString(forKey: "NSMicrophoneUsageDescription", value: nil, table: "InfoPlist").contains("语音"))
        // Settings › Language names what the app shows: Simplified Chinese.
        XCTAssertEqual(AppLanguage(localization: "zh-Hant"), .simplifiedChinese)
        XCTAssertEqual(AppLanguage(localization: "en"), .english)
        #if os(iOS)
        // Notification text falls back to the extension's own strings.
        let plugIns = try XCTUnwrap(Bundle.main.builtInPlugInsURL)
        let notification = plugIns.appendingPathComponent("KrakiNotification.appex/zh-Hant.lproj/Localizable.strings")
        XCTAssertTrue(FileManager.default.fileExists(atPath: notification.path), notification.path)
        #endif
    }

    /// P12 F10/F11: the privacy policy and terms open at the section in the
    /// app's language (both pages hold English, then Chinese at `#zh`).
    func testLegalPagesOpenInTheAppLanguage() throws {
        XCTAssertEqual(LegalPage.privacyPolicy.url(in: .english)?.absoluteString, "https://app.kraki.chat/privacy/")
        XCTAssertEqual(LegalPage.privacyPolicy.url(in: .simplifiedChinese)?.absoluteString, "https://app.kraki.chat/privacy/#zh")
        XCTAssertEqual(LegalPage.termsOfService.url(in: .english)?.absoluteString, "https://kraki.chat/terms/")
        XCTAssertEqual(LegalPage.termsOfService.url(in: .simplifiedChinese)?.absoluteString, "https://kraki.chat/terms/#zh")
        XCTAssertEqual(try bundle("zh-Hans").localizedString(forKey: "Terms of Service", value: nil, table: nil), "服务条款")
    }

    /// The test schemes pin English (project.yml `language: en`); tests that
    /// assert copy rely on it even on a zh-Hans Mac or simulator.
    func testTestHostRunsInEnglish() {
        XCTAssertEqual(Bundle.main.preferredLocalizations.first, "en")
        XCTAssertEqual(Locale.current.language.languageCode?.identifier, "en")
    }

    func testSupportedLanguagesHaveNativeNames() {
        XCTAssertEqual(AppLanguage.allCases.map(\.rawValue), ["en", "zh-Hans"])
        XCTAssertEqual(AppLanguage.simplifiedChinese.nativeName, "简体中文")
    }

    /// K-222: permission prompts also arrive in Auto/Delegate, so the caption
    /// must not claim Safe mode.
    func testPermissionCaptionDoesNotClaimSafeMode() throws {
        XCTAssertEqual(PermissionPromptCopy.caption, "Needs your approval")
        let zh = try bundle("zh-Hans")
        XCTAssertEqual(zh.localizedString(forKey: "Needs your approval", value: nil, table: nil), "需要你批准")
    }

    /// Triage #14: the multi-select hint is the app's own copy.
    func testMultiSelectHintIsLocalized() throws {
        XCTAssertEqual(ChatMessage.multiSelectHint, "You can choose more than one: type them separated by commas.")
        let zh = try bundle("zh-Hans")
        XCTAssertEqual(zh.localizedString(forKey: ChatMessage.multiSelectHint, value: nil, table: nil), "可以选择多个：输入时用逗号分隔。")
    }
}
