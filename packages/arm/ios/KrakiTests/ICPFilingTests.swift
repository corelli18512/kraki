#if os(iOS)
import XCTest
import SwiftUI
import UIKit
@testable import Kraki

/// Settings shows Kraki for iPhone's MIIT App filing number in small text at
/// its very bottom (like a website footer), only for the China mainland App
/// Store storefront: never Hong Kong, Macao, Taiwan or elsewhere.
@MainActor
final class ICPFilingTests: XCTestCase {
    private var tree: AccessibilityTreeHost?

    override func tearDown() {
        tree?.tearDown()
        tree = nil
        super.tearDown()
    }

    // MARK: - Show / hide rule

    func testOnlyTheChinaMainlandStorefrontShowsTheFiling() {
        XCTAssertTrue(ICPFiling.isShown(storefrontCountryCode: "CHN"))
        for code in ["HKG", "MAC", "TWN", "USA", "SGP", "chn", ""] {
            XCTAssertFalse(ICPFiling.isShown(storefrontCountryCode: code), code)
        }
        XCTAssertFalse(ICPFiling.isShown(storefrontCountryCode: nil), "unknown storefront")
    }

    func testFilingNumberAndLinkAreExact() {
        XCTAssertEqual(ICPFiling.number, "黑ICP备2026002249号-4A")
        XCTAssertEqual(ICPFiling.lookupURL.absoluteString, "https://beian.miit.gov.cn/")
    }

    // MARK: - Storefront source

    func testStorefrontIsReadThenFollowed() async throws {
        var continuation: AsyncStream<String>.Continuation?
        let changes = AsyncStream<String> { continuation = $0 }
        let source = StorefrontCountrySource(current: { nil }, updates: { changes })
        let seen = Seen()
        let task = Task { @MainActor in await source.follow { seen.codes.append($0) } }
        try await waitBriefly { seen.codes == [nil] }
        continuation?.yield("CHN")
        try await waitBriefly { seen.codes.count == 2 }
        continuation?.yield("USA")
        try await waitBriefly { seen.codes.count == 3 }
        XCTAssertEqual(seen.codes, [nil, "CHN", "USA"])
        task.cancel()
        continuation?.finish()
    }

    // MARK: - Copy

    func testLabelsAreLocalizedAndTheNumberIsNot() throws {
        let path = try XCTUnwrap(Bundle.main.path(forResource: "zh-Hans", ofType: "lproj"))
        let zh = try XCTUnwrap(Bundle(path: path))
        XCTAssertEqual(zh.localizedString(forKey: "ICP Filing Number", value: nil, table: nil), "ICP 备案号")
        XCTAssertEqual(zh.localizedString(forKey: "Opens the MIIT filing website.", value: nil, table: nil), "打开工信部备案查询网站。")
        XCTAssertEqual(Bundle.main.localizedString(forKey: "ICP Filing Number", value: nil, table: nil), "ICP Filing Number")
        XCTAssertEqual(zh.localizedString(forKey: ICPFiling.number, value: nil, table: nil), ICPFiling.number)
    }

    // MARK: - Footer layout

    /// Narrow and at accessibility sizes the number wraps onto more lines
    /// instead of being truncated.
    func testNumberWrapsAtAccessibilitySizes() throws {
        func height(_ width: CGFloat) -> CGFloat {
            UIHostingController(rootView: ICPFilingFooter()
                .environment(\.dynamicTypeSize, .accessibility5)
                .frame(width: width))
                .sizeThatFits(in: CGSize(width: width, height: .greatestFiniteMagnitude)).height
        }
        XCTAssertGreaterThan(height(120), height(2000) * 1.5, "the number is truncated instead of wrapping")
    }

    // MARK: - Real Settings view

    private func showSettings(user: UserInfo? = nil, storefront: StorefrontCountrySource) throws -> AccessibilityTreeHost {
        let tree = try AccessibilityTreeHost()
        self.tree = tree
        let app = AppState.makeUnitTestHost()
        app.user = user
        // Tall enough that the lazy Form builds every section.
        _ = try tree.show(NavigationStack { SettingsView(storefront: storefront) }.environment(app),
                          size: CGSize(width: 393, height: 3200))
        return tree
    }

    private func filingRows(_ tree: AccessibilityTreeHost) -> [NSObject] {
        tree.elements().filter { ($0.accessibilityLabel ?? "").contains(ICPFiling.number) }
    }

    private func index(_ tree: AccessibilityTreeHost, _ prefix: String) -> Int? {
        tree.elements().firstIndex { ($0.accessibilityLabel ?? "").hasPrefix(prefix) }
    }

    func testSettingsShowsTheFilingAtTheBottomForAChinaStorefront() throws {
        try requireForegroundUITests()
        let tree = try showSettings(user: UserInfo(id: "u1", login: "li", provider: "github"), storefront: .fixed("CHN"))
        let row = try XCTUnwrap(filingRows(tree).first, "\(tree.describeElements())")
        XCTAssertEqual(filingRows(tree).count, 1)
        XCTAssertEqual(row.accessibilityLabel, "ICP Filing Number, 黑ICP备2026002249号-4A")
        XCTAssertEqual(row.accessibilityHint, "Opens the MIIT filing website.")
        XCTAssertTrue(row.accessibilityTraits.contains(.link))
        // Below Rate / Report and Delete Account: the lowest thing in Settings.
        let filingTop = row.accessibilityFrame.minY
        for above in ["Kraki for iPhone", "Rate Kraki", "Report an issue", "Delete Account"] {
            let element = try XCTUnwrap(tree.elements().first { ($0.accessibilityLabel ?? "").hasPrefix(above) },
                                        "\(above): \(tree.describeElements())")
            XCTAssertLessThan(element.accessibilityFrame.maxY, filingTop + 1, above)
        }
        // Only the Debug-only diagnostics section may come after it.
        let debugOnly = ["Diagnostics", "Bubble Catalog", "Live Bubble Test"]
        let lowest = tree.elements().filter { element in
            element !== row && !debugOnly.contains { (element.accessibilityLabel ?? "").hasPrefix($0) }
        }.map(\.accessibilityFrame.maxY).max() ?? 0
        XCTAssertLessThanOrEqual(lowest, filingTop + 1, "\(tree.describeElements())")
        // A footer line close under what is above it, not a row of its own
        // (as a row: 17 pt section gap, then the text centred in a 52 pt row).
        XCTAssertLessThan(filingTop - lowest, 10, "footer \(filingTop - lowest) pt below the section above")
        XCTAssertLessThan(row.accessibilityFrame.height, 40, "footer \(row.accessibilityFrame.height) pt tall")
    }

    func testSettingsHidesTheFilingOutsideChinaMainland() throws {
        try requireForegroundUITests()
        for code in ["USA", "HKG", "TWN"] {
            let tree = try showSettings(storefront: .fixed(code))
            XCTAssertNotNil(index(tree, "Rate Kraki"), "\(code): \(tree.describeElements())")
            XCTAssertTrue(filingRows(tree).isEmpty, code)
            tree.tearDown()
            self.tree = nil
        }
    }

    func testSettingsHidesTheFilingWhileTheStorefrontIsUnknown() throws {
        try requireForegroundUITests()
        let tree = try showSettings(storefront: .fixed(nil))
        XCTAssertNotNil(index(tree, "Rate Kraki"), "\(tree.describeElements())")
        XCTAssertTrue(filingRows(tree).isEmpty)
    }

    /// A storefront change while Settings is open shows the footer.
    func testSettingsFollowsStorefrontChanges() throws {
        try requireForegroundUITests()
        var continuation: AsyncStream<String>.Continuation?
        let changes = AsyncStream<String> { continuation = $0 }
        let tree = try showSettings(storefront: StorefrontCountrySource(current: { nil }, updates: { changes }))
        XCTAssertTrue(filingRows(tree).isEmpty)
        continuation?.yield("CHN")
        tree.drain(0.4)
        XCTAssertEqual(filingRows(tree).count, 1, "\(tree.describeElements())")
        continuation?.finish()
    }
}

@MainActor
private final class Seen {
    var codes: [String?] = []
}
#endif
