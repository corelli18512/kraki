#if os(iOS)
import XCTest
import SwiftUI
import UIKit
@testable import Kraki

/// Settings › About shows Kraki for iPhone's MIIT App filing number only to
/// people in China: a China mainland App Store storefront or a china-region
/// account (`auth_ok.user.region`).
@MainActor
final class ICPFilingTests: XCTestCase {
    private var tree: AccessibilityTreeHost?

    override func tearDown() {
        tree?.tearDown()
        tree = nil
        super.tearDown()
    }

    // MARK: - Show / hide rule

    func testChinaMainlandStorefrontShowsTheFiling() {
        XCTAssertTrue(ICPFiling.isShown(storefrontCountryCode: "CHN", accountRegion: nil))
        XCTAssertTrue(ICPFiling.isShown(storefrontCountryCode: "CHN", accountRegion: "us"))
    }

    func testChinaRegionAccountShowsTheFiling() {
        XCTAssertTrue(ICPFiling.isShown(storefrontCountryCode: nil, accountRegion: "china"))
        XCTAssertTrue(ICPFiling.isShown(storefrontCountryCode: "USA", accountRegion: "china"))
    }

    func testUSStorefrontAndUSAccountHideTheFiling() {
        XCTAssertFalse(ICPFiling.isShown(storefrontCountryCode: "USA", accountRegion: "us"))
    }

    func testUnknownStorefrontWhileSignedOutHidesTheFiling() {
        XCTAssertFalse(ICPFiling.isShown(storefrontCountryCode: nil, accountRegion: nil))
    }

    /// The filing is for mainland China; other storefronts do not show it.
    func testOtherStorefrontsHideTheFiling() {
        for code in ["HKG", "MAC", "TWN", "SGP", "chn", ""] {
            XCTAssertFalse(ICPFiling.isShown(storefrontCountryCode: code, accountRegion: nil), code)
        }
    }

    func testFilingNumberAndLinkAreExact() {
        XCTAssertEqual(ICPFiling.number, "黑ICP备2026002249号-4A")
        XCTAssertEqual(ICPFiling.lookupURL.absoluteString, "https://beian.miit.gov.cn/")
    }

    // MARK: - Account region signal

    func testAuthOkRegionIsTheAccountRegion() throws {
        let china = try XCTUnwrap(UserInfo(authOk: ["id": "u1", "login": "li", "provider": "github", "region": "china"]))
        XCTAssertEqual(china.region, "china")
        XCTAssertNil(UserInfo(authOk: ["id": "u2", "login": "ann", "provider": "github"])?.region)
        let decoded = try JSONDecoder().decode(UserInfo.self, from: JSONEncoder().encode(china))
        XCTAssertEqual(decoded.region, "china")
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

    // MARK: - Row layout

    /// At accessibility sizes the number wraps below the label instead of
    /// being truncated.
    func testNumberWrapsAtAccessibilitySizes() throws {
        let width: CGFloat = 300
        let host = UIHostingController(rootView: ICPFilingRow()
            .environment(\.dynamicTypeSize, .accessibility5)
            .frame(width: width))
        let height = host.sizeThatFits(in: CGSize(width: width, height: .greatestFiniteMagnitude)).height
        let font = UIFont.preferredFont(forTextStyle: .body, compatibleWith:
            UITraitCollection(preferredContentSizeCategory: .accessibilityExtraExtraExtraLarge))
        func textHeight(_ text: String) -> CGFloat {
            ceil((text as NSString).boundingRect(with: CGSize(width: width, height: .greatestFiniteMagnitude),
                                                 options: .usesLineFragmentOrigin, attributes: [.font: font], context: nil).height)
        }
        let number = textHeight(ICPFiling.number)
        XCTAssertGreaterThan(number, font.lineHeight * 1.5, "the number needs more than one line at this size")
        XCTAssertGreaterThanOrEqual(height, textHeight("ICP Filing Number") + number - 2, "number truncated: row is \(height) pt")
    }

    // MARK: - Real Settings view

    private func showSettings(user: UserInfo?, storefront: StorefrontCountrySource) throws -> AccessibilityTreeHost {
        let tree = try AccessibilityTreeHost()
        self.tree = tree
        let app = AppState.makeUnitTestHost()
        app.user = user
        // Tall enough that the lazy Form builds the About section.
        _ = try tree.show(NavigationStack { SettingsView(storefront: storefront) }.environment(app),
                          size: CGSize(width: 393, height: 2400))
        return tree
    }

    private func filingRows(_ tree: AccessibilityTreeHost) -> [NSObject] {
        tree.elements().filter { ($0.accessibilityLabel ?? "").contains(ICPFiling.number) }
    }

    func testSettingsShowsTheFilingForAChinaAccount() throws {
        try requireForegroundUITests()
        let tree = try showSettings(user: UserInfo(id: "u1", login: "li", provider: "github", region: "china"),
                                    storefront: .fixed(nil))
        let row = try XCTUnwrap(filingRows(tree).first, "\(tree.describeElements())")
        XCTAssertEqual(filingRows(tree).count, 1)
        XCTAssertEqual(row.accessibilityLabel, "ICP Filing Number, 黑ICP备2026002249号-4A")
        XCTAssertEqual(row.accessibilityHint, "Opens the MIIT filing website.")
        XCTAssertTrue(row.accessibilityTraits.contains(.link))
    }

    func testSettingsShowsTheFilingForAChinaStorefront() throws {
        try requireForegroundUITests()
        let tree = try showSettings(user: nil, storefront: .fixed("CHN"))
        XCTAssertEqual(filingRows(tree).count, 1, "\(tree.describeElements())")
    }

    func testSettingsHidesTheFilingForAUSStorefrontAndAccount() throws {
        try requireForegroundUITests()
        let tree = try showSettings(user: UserInfo(id: "u2", login: "ann", provider: "github", region: "us"),
                                    storefront: .fixed("USA"))
        XCTAssertTrue(tree.describeElements().contains { $0.hasPrefix("Kraki for iPhone") }, "\(tree.describeElements())")
        XCTAssertTrue(filingRows(tree).isEmpty)
    }

    func testSettingsHidesTheFilingWhileTheStorefrontIsUnknownAndSignedOut() throws {
        try requireForegroundUITests()
        let tree = try showSettings(user: nil, storefront: .fixed(nil))
        XCTAssertTrue(tree.describeElements().contains { $0.hasPrefix("Kraki for iPhone") }, "\(tree.describeElements())")
        XCTAssertTrue(filingRows(tree).isEmpty)
    }

    /// A storefront change while Settings is open shows the row.
    func testSettingsFollowsStorefrontChanges() throws {
        try requireForegroundUITests()
        var continuation: AsyncStream<String>.Continuation?
        let changes = AsyncStream<String> { continuation = $0 }
        let tree = try showSettings(user: nil, storefront: StorefrontCountrySource(current: { nil }, updates: { changes }))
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
