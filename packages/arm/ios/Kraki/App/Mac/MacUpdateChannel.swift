/// MacUpdateChannel — which Sparkle feed this Mac follows.
///
/// Settings › General › Updates switches it (internal accounts only, see
/// `isSwitchVisible`). Stored per machine in the app's own defaults domain;
/// Stable is the default. Stable reads the production appcast on
/// `mac-updates`, through its kraki.chat mirror first (GitHub's raw host is
/// blocked in mainland China, see MacUpdateReminder.swift). Dogfood reads
/// the feed of the rolling `dogfood-mac`
/// release, which also lists the newest formal release, so a dogfood Mac
/// moves on to a formal release that is newer than its build
/// (docs/dogfood.md).

#if os(macOS)
import Foundation

enum MacUpdateChannel: String, CaseIterable, Identifiable {
    case stable
    case dogfood

    static let defaultsKey = "mac.updateChannel"
    /// The production appcast, as release.yml publishes it.
    static let stableFeedURL = "https://raw.githubusercontent.com/corelli18512/kraki/mac-updates/appcast.xml"
    /// The same signed file, copied by kraki.chat every 5 minutes
    /// (kraki-landing deploy/kraki-download-links.sh).
    static let stableMirrorFeedURL = "https://kraki.chat/mac/appcast.xml"
    static let dogfoodFeedURL = "https://github.com/corelli18512/kraki/releases/download/dogfood-mac/appcast-dogfood.xml"

    var id: String { rawValue }

    /// The copies of this channel's feed, in the order they are tried
    /// (MacUpdateFeedFailover).
    var releaseFeedURLs: [String] {
        switch self {
        case .stable: [Self.stableMirrorFeedURL, Self.stableFeedURL]
        case .dogfood: [Self.dogfoodFeedURL]
        }
    }

    /// What Sparkle reads: `releaseFeedURLs`, or a Debug build's test feeds.
    var feedURLs: [String] {
        #if DEBUG
        if let urls = MacUpdateTestFeeds.urls { return urls }
        #endif
        return releaseFeedURLs
    }

    var feedURL: String { releaseFeedURLs[0] }

    static func stored(in defaults: UserDefaults = .standard) -> MacUpdateChannel {
        defaults.string(forKey: defaultsKey).flatMap(MacUpdateChannel.init(rawValue:)) ?? .stable
    }

    static func store(_ channel: MacUpdateChannel, in defaults: UserDefaults = .standard) {
        defaults.set(channel.rawValue, forKey: defaultsKey)
    }

    /// Internal accounts see the switch. A Mac already on Dogfood keeps
    /// seeing it without the account flag (signed out, or the flag was
    /// removed), so it can always switch back.
    static func isSwitchVisible(accountIsInternal: Bool, current: MacUpdateChannel) -> Bool {
        accountIsInternal || current == .dogfood
    }

    /// A dogfood build's CFBundleVersion is `<formal build>.<N>`; a formal
    /// build's is a plain integer (docs/dogfood.md).
    static func isDogfoodBuild(_ bundleVersion: String) -> Bool {
        bundleVersion.contains(".")
    }

    /// What the line under the switch says.
    enum Note: Equatable {
        /// Dogfood: every new dogfood build, and a newer formal release.
        case followsDogfood
        /// Stable on a dogfood build: Sparkle never downgrades, so this
        /// build stays until the next formal release (a higher build).
        case staysUntilNextFormalRelease(build: String)
        /// Stable on a formal build.
        case formalReleasesOnly
    }

    static func note(for channel: MacUpdateChannel, bundleVersion: String) -> Note {
        switch channel {
        case .dogfood: .followsDogfood
        case .stable where isDogfoodBuild(bundleVersion): .staysUntilNextFormalRelease(build: bundleVersion)
        case .stable: .formalReleasesOnly
        }
    }
}

#if DEBUG
/// `KRAKI_UPDATE_TEST_FEEDS=<url>,<url>` (Debug builds only): Sparkle runs in
/// a Debug build and reads these feeds, in order, instead of the channel's,
/// to check update reminders and feed failover end to end without the
/// production app. They must be signed with the app's SUPublicEDKey.
enum MacUpdateTestFeeds {
    static let urls: [String]? = ProcessInfo.processInfo.environment["KRAKI_UPDATE_TEST_FEEDS"]
        .map { $0.split(separator: ",").map(String.init) }
        .flatMap { $0.isEmpty ? nil : $0 }
}
#endif
#endif
