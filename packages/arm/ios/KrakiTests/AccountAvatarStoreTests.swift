import XCTest
#if os(macOS)
import AppKit
@testable import Kraki_Dev
#else
import UIKit
@testable import Kraki
#endif

/// The account avatar kept on this device (web `account-avatar.test.tsx`):
/// drawn from the kept copy, refreshed only after 24 hours, a failed refresh
/// keeps the old picture, sign-out drops it.
@MainActor
final class AccountAvatarStoreTests: XCTestCase {
    private var dir: URL!
    private var clock = Date(timeIntervalSince1970: 1_800_000_000)
    private var calls = 0
    private let url = URL(string: "https://avatars.githubusercontent.com/octocat?s=120")!

    override func setUp() {
        dir = FileManager.default.temporaryDirectory.appendingPathComponent("avatar-\(UUID().uuidString)", isDirectory: true)
        calls = 0
    }

    override func tearDown() {
        try? FileManager.default.removeItem(at: dir)
    }

    private static func png(_ color: CGColor) -> Data {
        let out = NSMutableData()
        guard let ctx = CGContext(data: nil, width: 4, height: 4, bitsPerComponent: 8, bytesPerRow: 0,
                                  space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue),
              let dest = CGImageDestinationCreateWithData(out, "public.png" as CFString, 1, nil) else { return Data() }
        ctx.setFillColor(color)
        ctx.fill(CGRect(x: 0, y: 0, width: 4, height: 4))
        guard let image = ctx.makeImage() else { return Data() }
        CGImageDestinationAddImage(dest, image, nil)
        CGImageDestinationFinalize(dest)
        return out as Data
    }

    private func store(_ reply: @escaping @Sendable (URL) throws -> (Data, URLResponse)) -> AccountAvatarStore {
        AccountAvatarStore(directory: dir, fetch: { [self] url in
            await MainActor.run { self.calls += 1 }
            return try reply(url)
        }, now: { [unowned self] in self.clock })
    }

    private func ok(_ data: Data, type: String = "image/png", status: Int = 200) -> @Sendable (URL) throws -> (Data, URLResponse) {
        { url in
            guard let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: nil,
                                                 headerFields: ["Content-Type": type]) else { throw URLError(.badServerResponse) }
            return (data, response)
        }
    }

    func testDownloadsOnceAndKeepsItFor24Hours() async throws {
        XCTAssertFalse(Self.png(CGColor(red: 1, green: 0, blue: 0, alpha: 1)).isEmpty)
        let s = store(ok(Self.png(CGColor(red: 1, green: 0, blue: 0, alpha: 1))))
        XCTAssertNil(s.image(for: url))
        await s.refreshIfNeeded(url)
        XCTAssertNotNil(s.image(for: url))
        XCTAssertEqual(calls, 1)
        clock = clock.addingTimeInterval(AccountAvatarStore.maxAge - 1)
        await s.refreshIfNeeded(url)
        XCTAssertEqual(calls, 1)
        clock = clock.addingTimeInterval(2)
        await s.refreshIfNeeded(url)
        XCTAssertEqual(calls, 2)
    }

    func testAnotherLaunchDrawsTheKeptCopyFromDisk() async throws {
        await store(ok(Self.png(CGColor(red: 0, green: 1, blue: 0, alpha: 1)))).refreshIfNeeded(url)
        let relaunched = store(ok(Data()))
        XCTAssertNotNil(relaunched.image(for: url), "drawn at once, no download")
        XCTAssertFalse(relaunched.needsRefresh(url))
        await relaunched.refreshIfNeeded(url)
        XCTAssertEqual(calls, 1)
    }

    func testAFailedOrBadRefreshKeepsTheOldPicture() async throws {
        let first = store(ok(Self.png(CGColor(red: 0, green: 0, blue: 1, alpha: 1))))
        await first.refreshIfNeeded(url)
        clock = clock.addingTimeInterval(AccountAvatarStore.maxAge + 1)
        for reply in [ok(Data("<html>".utf8), type: "text/html"), ok(Self.png(CGColor(gray: 0, alpha: 1)), status: 404),
                      ok(Data("not an image".utf8)), { _ in throw URLError(.notConnectedToInternet) }] as [@Sendable (URL) throws -> (Data, URLResponse)] {
            let s = store(reply)
            await s.refreshIfNeeded(url)
            XCTAssertNotNil(s.image(for: url))
            XCTAssertTrue(s.needsRefresh(url), "still stale: the next visit tries again")
        }
    }

    func testAClockThatWentBackRefreshes() async throws {
        let s = store(ok(Self.png(CGColor(red: 1, green: 1, blue: 0, alpha: 1))))
        await s.refreshIfNeeded(url)
        clock = clock.addingTimeInterval(-60)
        XCTAssertTrue(s.needsRefresh(url))
    }

    func testOneDownloadForConcurrentViews() async throws {
        let s = store(ok(Self.png(CGColor(red: 1, green: 0, blue: 1, alpha: 1))))
        async let a: Void = s.refreshIfNeeded(url)
        async let b: Void = s.refreshIfNeeded(url)
        _ = await (a, b)
        XCTAssertEqual(calls, 1)
    }

    func testAPictureArrivingRedrawsViews() async throws {
        let s = store(ok(Self.png(CGColor(red: 0, green: 1, blue: 1, alpha: 1))))
        let redraw = expectation(description: "views reading image(for:) are invalidated")
        withObservationTracking { _ = s.image(for: url) } onChange: { redraw.fulfill() }
        await s.refreshIfNeeded(url)
        await fulfillment(of: [redraw], timeout: 2)
    }

    func testClearForgetsEverything() async throws {
        let s = store(ok(Self.png(CGColor(red: 0.5, green: 0.5, blue: 0, alpha: 1))))
        await s.refreshIfNeeded(url)
        s.clear()
        XCTAssertNil(s.image(for: url))
        XCTAssertFalse(FileManager.default.fileExists(atPath: dir.path))
        XCTAssertTrue(s.needsRefresh(url))
    }

    func testOtherAccountsHaveNoPicture() {
        let user = UserInfo(id: "1", login: "pat", provider: "apikey", email: nil, preferences: nil)
        XCTAssertNil(AccountAvatar.url(for: user, size: 40))
    }
}

@MainActor
final class AccountAvatarSignOutTests: XCTestCase {
    func testSigningOutDropsTheKeptPicture() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("avatar-signout-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let app = AppState(testDatabase: try MessageDatabase(databaseURL: root.appendingPathComponent("m.sqlite")))
        let url = URL(string: "https://avatars.githubusercontent.com/octocat?s=120")!
        let dir = KrakiDataPaths.attachmentCacheDirectory().appendingPathComponent("account-avatar", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let marker = dir.appendingPathComponent("marker")
        try Data("x".utf8).write(to: marker)
        _ = AccountAvatarStore.shared.image(for: url)
        app.resetIdentity(clearRelayURL: false)
        XCTAssertFalse(FileManager.default.fileExists(atPath: marker.path))
    }
}
