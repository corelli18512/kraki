import XCTest
#if os(macOS)
@testable import Kraki_Dev
#else
@testable import Kraki
#endif

/// QA p12 F1 (native side): a device whose local data belongs to one account
/// must not show it to another account that signs in on it. On the Mac the
/// local Kraki can sign in as someone else (`kraki connect` with another
/// account) after this device was removed from its account, and the quiet
/// fallback from the stored device's challenge keeps this Mac's data.
@MainActor
final class AccountSwitchDataTests: XCTestCase {
    private var root: URL!

    override func setUp() {
        super.setUp()
        root = FileManager.default.temporaryDirectory.appendingPathComponent("kraki-account-switch-\(UUID())")
    }

    override func tearDown() {
        try? FileManager.default.removeItem(at: root)
        super.tearDown()
    }

    private func makeApp() throws -> (AppState, AuthManager) {
        let app = AppState(testDatabase: MessageDatabase(inMemory: ()))
        app.relayURL = "ws://127.0.0.1:9"
        app.setupNetworking(outboxURL: root.appendingPathComponent("outbox.json"))
        let auth = try XCTUnwrap(app.authManager)
        auth.debugIsolatedIdentity = true
        #if os(macOS)
        AuthManager.debugCLICredentialLoader = { _ in nil }
        addTeardownBlock { AuthManager.debugCLICredentialLoader = nil }
        #endif
        return (app, auth)
    }

    private func signIn(_ auth: AuthManager, as user: String) {
        auth.handleAuthOk(message: [
            "deviceId": "dev-shared-mac",
            "user": ["id": user, "login": user, "provider": "github"],
            "devices": [[String: Any]](),
        ])
    }

    private func seedAccountData(_ app: AppState) throws {
        let digest = try XCTUnwrap(SessionDigest(json: ["id": "s-lin", "agent": "pi", "title": "Lin's work", "state": "idle"]))
        app.sessionStore.upsertSession(digest, deviceId: "pc-lin", deviceName: "Lin's PC")
        app.sessionStore.setDraft("s-lin", "林晓草稿 不要给同事看")
        let sender = try XCTUnwrap(app.commandSender)
        XCTAssertTrue(sender.sendInput(sessionId: "s-lin", text: "queued for Lin's PC"))
    }

    func testAnotherAccountSigningInClearsThePreviousAccountsData() throws {
        let (app, auth) = try makeApp()
        defer { app.disconnect() }
        signIn(auth, as: "user-lin")
        try seedAccountData(app)

        signIn(auth, as: "user-colleague")

        XCTAssertTrue(app.sessionStore.drafts.isEmpty, "the previous account's drafts are gone")
        XCTAssertNil(app.sessionStore.sessions["s-lin"])
        XCTAssertEqual(app.commandSender?.unsentMessageCount, 0)
        XCTAssertTrue(app.hasStoredCredentials, "the new sign-in stays")
        XCTAssertEqual(app.user?.id, "user-colleague")
    }

    func testTheSameAccountSigningInAgainKeepsItsData() throws {
        let (app, auth) = try makeApp()
        defer { app.disconnect() }
        signIn(auth, as: "user-lin")
        try seedAccountData(app)

        signIn(auth, as: "user-lin")

        XCTAssertEqual(app.sessionStore.drafts["s-lin"], "林晓草稿 不要给同事看")
        XCTAssertNotNil(app.sessionStore.sessions["s-lin"])
        XCTAssertEqual(app.commandSender?.unsentMessageCount, 1)
    }

    /// Signed out (or removed): the data is already gone, so whoever signs in
    /// next starts from nothing without another wipe.
    func testSignInAfterSignOutAdoptsTheNewAccount() throws {
        let (app, auth) = try makeApp()
        defer { app.disconnect() }
        signIn(auth, as: "user-lin")
        app.resetIdentity(clearRelayURL: false)
        app.sessionStore.setDraft("new", "typed after signing out")

        signIn(auth, as: "user-colleague")

        XCTAssertEqual(app.sessionStore.drafts["new"], "typed after signing out")
    }
}
