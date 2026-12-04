/// MacUpdateReminder — an update Sparkle finds on its own schedule must
/// reach the person, and the feed must be reachable from mainland China.
///
/// Kraki mostly lives in the menu bar with no window. For such an app
/// Sparkle's standard driver puts a scheduled update alert behind other
/// apps (and behind Kraki's own window when Kraki is in front), so nobody
/// saw it (pre-launch QA 2026-12-03, p11 F-M3). With Sparkle's gentle
/// reminders Kraki shows it instead:
///   • the menu bar menu offers "Update to Kraki 0.2.97…" until the update
///     session ends (installed, skipped, Remind Me Later);
///   • a notification "Kraki 0.2.97 is available" (when notifications are on);
///   • the next time Kraki comes to the front (Open Kraki, Dock, ⌘-Tab, the
///     notification) the update alert comes up in front of the window.
/// Sparkle still shows the alert itself when it would be in immediate focus
/// (right after launch), but never on top of first-run setup (F-M1).
///
/// The stable feed is read from kraki.chat first: raw.githubusercontent.com
/// times out from mainland China (w0 P1-5). kraki.chat mirrors the signed
/// appcast byte for byte (SURequireSignedFeed), and GitHub stays the fallback
/// (`MacUpdateFeedFailover`).

#if os(macOS)
import Foundation
import UserNotifications

/// Which feed URL Sparkle reads. A channel may list several copies of the
/// same signed feed; when one can't be fetched or read, the next check uses
/// the next copy, and a scheduled check is retried at once with it, so a
/// blocked host costs one failed request, not a day.
struct MacUpdateFeedFailover {
    enum NextStep: Equatable {
        case none
        /// Check again now in the background, with the next feed.
        case retryInBackground
    }

    /// Sparkle's codes for "the feed couldn't be fetched or read":
    /// SUDownloadError (fetch failed, e.g. timed out), SUAppcastParseError
    /// (not a feed, or not signed with our key), SUAppcastError.
    static let feedErrorCodes: Set<Int> = [2001, 1000, 1002]
    static let sparkleErrorDomain = "SUSparkleErrorDomain"

    private var index: [MacUpdateChannel: Int] = [:]
    private var retried = false

    func url(for channel: MacUpdateChannel) -> String {
        let urls = channel.feedURLs
        return urls[(index[channel] ?? 0) % urls.count]
    }

    /// `feedLoaded`: the feed was read in this cycle. SUDownloadError also
    /// reports a failed download of the update itself, which says nothing
    /// about the feed.
    static func isFeedError(_ error: NSError?, feedLoaded: Bool = false) -> Bool {
        guard let error, !feedLoaded else { return false }
        return error.domain == sparkleErrorDomain && feedErrorCodes.contains(error.code)
    }

    /// Sparkle finished a check. A working feed is kept for later checks.
    mutating func cycleFinished(channel: MacUpdateChannel, error: NSError?, background: Bool, feedLoaded: Bool = false) -> NextStep {
        guard Self.isFeedError(error, feedLoaded: feedLoaded) else {
            retried = false
            return .none
        }
        let count = channel.feedURLs.count
        guard count > 1 else { return .none }
        index[channel] = ((index[channel] ?? 0) + 1) % count
        // One immediate retry per failure: if every copy fails, wait for the
        // next scheduled check instead of looping.
        guard background, !retried else {
            retried = false
            return .none
        }
        retried = true
        return .retryInBackground
    }
}

enum MacUpdateReminderPolicy {
    /// Sparkle shows a scheduled update itself only when it would be in
    /// immediate focus, and never on top of first-run setup.
    static func sparkleShowsScheduledUpdate(immediateFocus: Bool, inSetup: Bool) -> Bool {
        immediateFocus && !inSetup
    }
}

@Observable
@MainActor
final class MacUpdateReminder {
    static let shared = MacUpdateReminder()
    nonisolated static let notificationIdentifier = "kraki-update-available"
    nonisolated static let notificationKind = "update"

    /// The update waiting for the person (menu bar item), as Sparkle displays it.
    private(set) var availableVersion: String?

    /// Kraki shows it (not Sparkle) and the alert hasn't been in front yet.
    @ObservationIgnored private(set) var awaitingAttention = false
    /// First-run setup is on screen (signed out, or the "Connect your phone"
    /// step after sign-in): no update alert on top of it. Asked when needed,
    /// so it is right also while the window is closed (MacApp wires it).
    @ObservationIgnored var isInSetup: () -> Bool = {
        UserDefaults.standard.bool(forKey: MacConnectPhoneStep.pendingKey)
    }
    var inSetup: Bool { isInSetup() }
    /// Brings Sparkle's update alert to the front (MacUpdateController).
    @ObservationIgnored var showUpdate: (() -> Void)?
    /// Posts the notification; tests replace it.
    @ObservationIgnored var postNotification: (String) -> Void = MacUpdateReminder.postSystemNotification
    @ObservationIgnored var removeNotification: () -> Void = {
        UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: [MacUpdateReminder.notificationIdentifier])
    }

    /// Sparkle is about to show `version` (`shownBySparkle`), or leaves it to us.
    func updateFound(version: String, shownBySparkle: Bool, userInitiated: Bool) {
        availableVersion = version
        guard !shownBySparkle, !userInitiated else { return }
        awaitingAttention = true
        KLog.diag("[Updates] \(version) available; reminder in the menu bar")
        if notificationsEnabled() { postNotification(version) }
    }

    /// The alert was in front, or the person chose Install / Skip.
    func userSawUpdate() {
        awaitingAttention = false
        removeNotification()
    }

    /// Sparkle's update session ended (installed, skipped, later, error).
    func sessionFinished() {
        availableVersion = nil
        awaitingAttention = false
        removeNotification()
    }

    /// Menu bar item or notification: show the alert now.
    func bringToFront() {
        awaitingAttention = false
        showUpdate?()
    }

    /// Kraki came to the front: the waiting alert comes with it, once.
    func appBecameActive() {
        guard awaitingAttention, !inSetup else { return }
        bringToFront()
    }

    /// Preferences › Notifications (MacNotifications.enabledKey, default on).
    @ObservationIgnored var notificationsEnabled: () -> Bool = {
        UserDefaults.standard.object(forKey: MacNotifications.enabledKey) as? Bool ?? true
    }

    private static func postSystemNotification(_ version: String) {
        let content = UNMutableNotificationContent()
        content.title = String(localized: "Kraki \(version) is available")
        content.body = String(localized: "Click to see what’s new and install it.")
        content.userInfo = ["kind": notificationKind]
        let request = UNNotificationRequest(identifier: notificationIdentifier, content: content, trigger: nil)
        UNUserNotificationCenter.current().add(request)
    }
}
#endif
