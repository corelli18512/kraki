import XCTest

/// The bottom of the real iPhone Settings tab with and without the ICP filing
/// footer (Debug app, offline new-Session fixture, storefront forced through
/// KRAKI_DEBUG_STOREFRONT). Local only: runs when TEST_RUNNER_KRAKI_ICP_SHOTS
/// names the directory for the screenshots.
final class ICPFilingScreenshotUITests: XCTestCase {
    func testSettingsBottomWithAndWithoutTheFiling() throws {
        guard let dir = ProcessInfo.processInfo.environment["KRAKI_ICP_SHOTS"], !dir.isEmpty else {
            throw XCTSkip("local only: set TEST_RUNNER_KRAKI_ICP_SHOTS")
        }
        try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
        let cases: [(name: String, storefront: String, language: String, locale: String, settings: String)] = [
            ("zh-Hans-shown", "CHN", "zh-Hans", "zh_CN", "\u{8BBE}\u{7F6E}"),
            ("en-shown", "CHN", "en", "en_US", "Settings"),
            ("en-hidden-us", "USA", "en", "en_US", "Settings"),
            ("zh-Hans-hidden-hk", "HKG", "zh-Hans", "zh_HK", "\u{8BBE}\u{7F6E}"),
        ]
        for item in cases {
            let app = XCUIApplication()
            app.launchEnvironment["KRAKI_IOS_NEW_SESSION_SCENARIO"] = "1"
            app.launchEnvironment["KRAKI_DEBUG_STOREFRONT"] = item.storefront
            app.launchArguments += ["-AppleLanguages", "(\(item.language))", "-AppleLocale", item.locale]
            app.launch()
            let tab = app.buttons[item.settings].firstMatch
            XCTAssertTrue(tab.waitForExistence(timeout: 15), item.name)
            tab.tap()
            for _ in 0..<6 { app.swipeUp() }
            sleep(1)
            let row = app.descendants(matching: .any)["settings.icpFiling"]
            XCTAssertEqual(row.exists, item.storefront == "CHN", item.name)
            if row.exists { XCTAssertTrue(row.label.contains("2026002249"), row.label) }
            try XCUIScreen.main.screenshot().pngRepresentation
                .write(to: URL(fileURLWithPath: dir).appendingPathComponent("ios-settings-icp-\(item.name).png"))
            app.terminate()
        }
    }
}
