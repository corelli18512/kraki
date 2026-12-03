#if os(iOS)
import Network
import XCTest
@testable import Kraki

/// Minimal relay for the sign-in options: answers `auth_info` with a GitHub
/// client id, signs a pairing token in, and deletes the account on request.
@MainActor
private final class SignInOptionsRelay {
    static let githubClientId = "qagithub"
    private let listener: NWListener
    private var connections: [NWConnection] = []
    private(set) var authInfoRequests = 0
    private(set) var port: UInt16 = 0

    init() throws {
        let parameters = NWParameters.tcp
        parameters.defaultProtocolStack.applicationProtocols.insert(NWProtocolWebSocket.Options(), at: 0)
        listener = try NWListener(using: parameters, on: .any)
        listener.newConnectionHandler = { [weak self] connection in
            MainActor.assumeIsolated { self?.accept(connection) }
        }
    }

    var url: String { "ws://127.0.0.1:\(port)" }

    func start() async throws {
        listener.start(queue: .main)
        let end = Date().addingTimeInterval(5)
        while true {
            if let ready = listener.port, listener.state == .ready { port = ready.rawValue; return }
            if Date() > end { throw URLError(.cannotConnectToHost) }
            try await Task.sleep(for: .milliseconds(20))
        }
    }

    func stop() {
        connections.forEach { $0.cancel() }
        listener.cancel()
    }

    private func accept(_ connection: NWConnection) {
        connections.append(connection)
        connection.start(queue: .main)
        receive(connection)
    }

    private func receive(_ connection: NWConnection) {
        connection.receiveMessage { [weak self] data, _, _, error in
            MainActor.assumeIsolated {
                guard let self, error == nil else { return }
                if let data, let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                    self.handle(json, on: connection)
                }
                self.receive(connection)
            }
        }
    }

    private func handle(_ message: [String: Any], on connection: NWConnection) {
        switch message["type"] as? String {
        case "auth_info":
            authInfoRequests += 1
            send(["type": "auth_info_response", "methods": ["github_oauth", "pairing"],
                  "githubClientId": Self.githubClientId], on: connection)
        case "auth":
            send(["type": "auth_ok", "deviceId": "dev_signin_options",
                  "user": ["id": "u1", "login": "linxiao", "provider": "github"], "devices": []], on: connection)
        case "delete_account":
            send(["type": "account_deleted"], on: connection)
        default:
            break
        }
    }

    private func send(_ object: [String: Any], on connection: NWConnection) {
        guard let data = try? JSONSerialization.data(withJSONObject: object) else { return }
        let metadata = NWProtocolWebSocket.Metadata(opcode: .text)
        let context = NWConnection.ContentContext(identifier: "text", metadata: [metadata])
        connection.send(content: data, contentContext: context, isComplete: true, completion: .idempotent)
    }
}

/// P12 F2: after "Log Out" or "Delete Account" the Welcome screen lost
/// "Sign in with GitHub" until the app was relaunched, because the relay's
/// `auth_info` answer was forgotten and never asked for again.
@MainActor
final class SignOutSignInOptionsTests: XCTestCase {
    private var relay: SignInOptionsRelay!
    private var app: AppState!
    private var tree: AccessibilityTreeHost?
    private var root: URL!

    override func setUp() async throws {
        relay = try SignInOptionsRelay()
        try await relay.start()
        // Logging out returns to the relay a cold launch would use: this one.
        setenv("KRAKI_RELAY_URL", relay.url, 1)
        root = FileManager.default.temporaryDirectory.appendingPathComponent("kraki-signin-options-\(UUID())")
        app = AppState(testDatabase: MessageDatabase(inMemory: ()))
        app.relayURL = relay.url
        app.hasCompletedInitialConnect = false
        app.connectionStatus = .awaitingLogin
        app.setupNetworking(outboxURL: root.appendingPathComponent("outbox.json"))
        let auth = try XCTUnwrap(app.authManager)
        auth.debugIsolatedIdentity = true
        auth.debugSetStoredDeviceId(nil)
    }

    override func tearDown() async throws {
        tree?.tearDown()
        tree = nil
        app?.disconnect()
        relay?.stop()
        unsetenv("KRAKI_RELAY_URL")
        if let root { try? FileManager.default.removeItem(at: root) }
    }

    private func wait(_ what: String, timeout: TimeInterval = 8, until condition: () -> Bool) {
        let end = Date().addingTimeInterval(timeout)
        while !condition(), Date() < end { RunLoop.main.run(until: Date().addingTimeInterval(0.05)) }
        XCTAssertTrue(condition(), what)
    }

    /// Signs in with a pairing code, as a scanned QR does.
    private func signIn() throws {
        let auth = try XCTUnwrap(app.authManager)
        auth.pairingToken = "pt_signin_options"
        app.connect()
        wait("signed in") { app.connectionStatus == .connected && app.hasStoredCredentials }
    }

    /// The Welcome screen as RootView shows it once signed out.
    private func showWelcomeScreen() throws {
        let tree = try AccessibilityTreeHost()
        self.tree = tree
        _ = try tree.show(LoginView().environment(app))
    }

    private func assertWelcomeOffersGitHubSignIn(file: StaticString = #filePath, line: UInt = #line) throws {
        wait("the relay is asked for its sign-in options again") { app.githubClientId == SignInOptionsRelay.githubClientId }
        XCTAssertEqual(app.connectionStatus, .awaitingLogin, file: file, line: line)
        let tree = try XCTUnwrap(tree)
        let identifier = "login.github.\(SignInOptionsRelay.githubClientId)"
        wait("Sign in with GitHub is on the Welcome screen") { !tree.nodes(identifier: identifier).isEmpty }
    }

    /// What the Welcome screen does when it appears, without a window.
    func testSignedOutWelcomeAsksTheRelayForItsSignInOptions() throws {
        try signIn()
        app.logout()
        XCTAssertNil(app.githubClientId)

        app.requestSignInOptionsIfNeeded()
        wait("the relay is asked for its sign-in options again") { app.githubClientId == SignInOptionsRelay.githubClientId }
        XCTAssertEqual(relay.authInfoRequests, 1)
        XCTAssertEqual(app.connectionStatus, .awaitingLogin)
        XCTAssertFalse(app.hasStoredCredentials)
    }

    /// A pairing started from the Welcome screen owns the connection.
    func testNoSignInOptionsRequestWhileAPairingIsInFlight() throws {
        try signIn()
        app.logout()
        app.pairingInFlightSince = Date()
        app.requestSignInOptionsIfNeeded()
        XCTAssertEqual(app.wsClient?.state, .disconnected)
        app.pairingInFlightSince = nil
        app.hasStoredCredentials = true
        app.requestSignInOptionsIfNeeded()
        XCTAssertEqual(app.wsClient?.state, .disconnected)
    }

    func testLogOutKeepsGitHubSignInOnTheWelcomeScreen() throws {
        try requireForegroundUITests()
        try signIn()
        let asked = relay.authInfoRequests

        app.logout()
        XCTAssertFalse(app.hasStoredCredentials)
        try showWelcomeScreen()

        try assertWelcomeOffersGitHubSignIn()
        XCTAssertGreaterThan(relay.authInfoRequests, asked)
    }

    func testDeletingTheAccountKeepsGitHubSignInOnTheWelcomeScreen() throws {
        try requireForegroundUITests()
        try signIn()

        app.requestAccountDeletion()
        wait("the account is deleted and this device signed out") { app.accountDeletedNotice }
        XCTAssertFalse(app.hasStoredCredentials)
        try showWelcomeScreen()

        try assertWelcomeOffersGitHubSignIn()
    }
}
#endif
