import Foundation

#if os(macOS)
/// The local Kraki's own sign-in (`~/.kraki`, shared by the built-in Kraki
/// and a command-line install), which the Mac app reuses: the window is then
/// always the same account as this Mac's Kraki.
struct LocalKrakiSignIn: Equatable, Sendable {
    /// `config.json` `authMethod`.
    enum Method: String, Sendable {
        case githubToken = "github_token"
        case apikey
        case open

        /// Configs without a known method sign in with GitHub, as before.
        init(configValue: Any?) {
            self = (configValue as? String).flatMap(Method.init(rawValue:)) ?? .githubToken
        }
    }

    let relay: String
    /// The GitHub token, the relay's API key, or an open relay's shared key.
    let token: String
    var method: Method = .githubToken
}
#endif
