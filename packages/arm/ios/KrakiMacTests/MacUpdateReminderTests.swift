import XCTest
@testable import Kraki_Dev

/// Pre-launch QA 2026-12-03: a scheduled update stayed invisible for a
/// menu-bar Kraki (p11 F-M3) and the stable feed host times out from
/// mainland China (w0 P1-5). `MacUpdateReminder` makes the update visible,
/// `MacUpdateFeedFailover` moves to the next copy of the feed.
@MainActor
final class MacUpdateReminderTests: XCTestCase {
    private func sparkleError(_ code: Int) -> NSError {
        NSError(domain: "SUSparkleErrorDomain", code: code)
    }

    // MARK: Feed failover

    func testStableStartsWithTheKrakiChatCopy() {
        let feeds = MacUpdateFeedFailover()
        XCTAssertEqual(feeds.url(for: .stable), "https://kraki.chat/mac/appcast.xml")
        XCTAssertEqual(feeds.url(for: .dogfood), MacUpdateChannel.dogfoodFeedURL)
    }

    /// A scheduled check whose feed can't be fetched (SUDownloadError, e.g.
    /// a timeout) is retried at once with the next copy, which then stays.
    func testScheduledCheckFailsOverAndRetriesOnce() {
        var feeds = MacUpdateFeedFailover()
        XCTAssertEqual(feeds.cycleFinished(channel: .stable, error: sparkleError(2001), background: true), .retryInBackground)
        XCTAssertEqual(feeds.url(for: .stable), MacUpdateChannel.stableFeedURL)
        // The retry worked (no update): the working copy is kept.
        XCTAssertEqual(feeds.cycleFinished(channel: .stable, error: sparkleError(1001), background: true), .none)
        XCTAssertEqual(feeds.url(for: .stable), MacUpdateChannel.stableFeedURL)
        XCTAssertEqual(feeds.cycleFinished(channel: .stable, error: nil, background: true), .none)
        XCTAssertEqual(feeds.url(for: .stable), MacUpdateChannel.stableFeedURL)
    }

    /// Every copy failing waits for the next scheduled check, no loop.
    func testEveryCopyFailingDoesNotLoop() {
        var feeds = MacUpdateFeedFailover()
        XCTAssertEqual(feeds.cycleFinished(channel: .stable, error: sparkleError(2001), background: true), .retryInBackground)
        XCTAssertEqual(feeds.cycleFinished(channel: .stable, error: sparkleError(1000), background: true), .none)
        XCTAssertEqual(feeds.url(for: .stable), MacUpdateChannel.stableMirrorFeedURL)
        // The next scheduled check may fail over again.
        XCTAssertEqual(feeds.cycleFinished(channel: .stable, error: sparkleError(1002), background: true), .retryInBackground)
    }

    /// Sparkle has already shown its error for a check the person started;
    /// the next one uses the other copy.
    func testUserCheckFailsOverWithoutRetry() {
        var feeds = MacUpdateFeedFailover()
        XCTAssertEqual(feeds.cycleFinished(channel: .stable, error: sparkleError(1000), background: false), .none)
        XCTAssertEqual(feeds.url(for: .stable), MacUpdateChannel.stableFeedURL)
    }

    /// Not a feed problem (no update, cancelled install, archive download):
    /// the feed stays.
    func testOtherOutcomesKeepTheFeed() {
        var feeds = MacUpdateFeedFailover()
        for error in [nil, sparkleError(1001), sparkleError(4007), NSError(domain: NSURLErrorDomain, code: -1001)] {
            XCTAssertEqual(feeds.cycleFinished(channel: .stable, error: error, background: true), .none)
            XCTAssertEqual(feeds.url(for: .stable), MacUpdateChannel.stableMirrorFeedURL)
        }
    }

    /// Review of #719: SUDownloadError also reports a failed download of the
    /// update archive. The feed was read then, so it stays.
    func testFailedArchiveDownloadKeepsTheFeed() {
        var feeds = MacUpdateFeedFailover()
        XCTAssertEqual(feeds.cycleFinished(channel: .stable, error: sparkleError(2001), background: true, feedLoaded: true), .none)
        XCTAssertEqual(feeds.url(for: .stable), MacUpdateChannel.stableMirrorFeedURL)
        XCTAssertFalse(MacUpdateFeedFailover.isFeedError(sparkleError(2001), feedLoaded: true))
        XCTAssertTrue(MacUpdateFeedFailover.isFeedError(sparkleError(2001), feedLoaded: false))
    }

    func testSingleFeedChannelNeverRetries() {
        var feeds = MacUpdateFeedFailover()
        XCTAssertEqual(feeds.cycleFinished(channel: .dogfood, error: sparkleError(2001), background: true), .none)
        XCTAssertEqual(feeds.url(for: .dogfood), MacUpdateChannel.dogfoodFeedURL)
    }

    /// A modal alert keeps the Dock icon (and Kraki in front): Sparkle's
    /// download error was hidden while it blocked a menu-bar-only Kraki.
    func testModalAlertKeepsTheDockIcon() {
        XCTAssertEqual(MacPresenceController.activationPolicy(appWindows: 0, modalWindowShown: false), .accessory)
        XCTAssertEqual(MacPresenceController.activationPolicy(appWindows: 0, modalWindowShown: true), .regular)
        XCTAssertEqual(MacPresenceController.activationPolicy(appWindows: 1, modalWindowShown: false), .regular)
    }

    // MARK: Who shows a scheduled update

    func testSparkleShowsOnlyInImmediateFocusOutsideSetup() {
        XCTAssertTrue(MacUpdateReminderPolicy.sparkleShowsScheduledUpdate(immediateFocus: true, inSetup: false))
        XCTAssertFalse(MacUpdateReminderPolicy.sparkleShowsScheduledUpdate(immediateFocus: false, inSetup: false))
        XCTAssertFalse(MacUpdateReminderPolicy.sparkleShowsScheduledUpdate(immediateFocus: true, inSetup: true))
        XCTAssertFalse(MacUpdateReminderPolicy.sparkleShowsScheduledUpdate(immediateFocus: false, inSetup: true))
    }

    // MARK: Reminder

    private final class Probe {
        var posted: [String] = []
        var removed = 0
        var shown = 0
    }

    private func makeReminder(_ probe: Probe, notifications: Bool = true) -> MacUpdateReminder {
        let reminder = MacUpdateReminder()
        reminder.postNotification = { probe.posted.append($0) }
        reminder.removeNotification = { probe.removed += 1 }
        reminder.showUpdate = { probe.shown += 1 }
        reminder.notificationsEnabled = { notifications }
        reminder.isInSetup = { false }
        return reminder
    }

    /// F-M3: Kraki shows the update itself: menu bar item, notification, and
    /// the alert in front the next time Kraki comes forward (once).
    func testGentleReminderShowsMenuItemNotificationAndAlertOnActivation() {
        let probe = Probe()
        let reminder = makeReminder(probe)
        reminder.updateFound(version: "0.2.97", shownBySparkle: false, userInitiated: false)
        XCTAssertEqual(reminder.availableVersion, "0.2.97")
        XCTAssertTrue(reminder.awaitingAttention)
        XCTAssertEqual(probe.posted, ["0.2.97"])

        reminder.appBecameActive()
        XCTAssertEqual(probe.shown, 1)
        XCTAssertFalse(reminder.awaitingAttention)
        reminder.appBecameActive()
        XCTAssertEqual(probe.shown, 1, "the alert comes forward once, not on every activation")

        reminder.userSawUpdate()
        XCTAssertEqual(probe.removed, 1)
        XCTAssertEqual(reminder.availableVersion, "0.2.97", "the menu item stays until the session ends")

        reminder.sessionFinished()
        XCTAssertNil(reminder.availableVersion)
    }

    /// The menu item and the notification bring the alert forward at once.
    func testMenuItemBringsTheAlertForward() {
        let probe = Probe()
        let reminder = makeReminder(probe)
        reminder.updateFound(version: "0.2.97", shownBySparkle: false, userInitiated: false)
        reminder.bringToFront()
        XCTAssertEqual(probe.shown, 1)
        reminder.appBecameActive()
        XCTAssertEqual(probe.shown, 1)
    }

    /// F-M1: nothing pops over first-run setup; the menu item is there.
    func testNoAlertDuringSetup() {
        let probe = Probe()
        let reminder = makeReminder(probe)
        var inSetup = true
        reminder.isInSetup = { inSetup }
        reminder.updateFound(version: "0.2.97", shownBySparkle: false, userInitiated: false)
        reminder.appBecameActive()
        XCTAssertEqual(probe.shown, 0)
        XCTAssertEqual(reminder.availableVersion, "0.2.97")
        inSetup = false
        reminder.appBecameActive()
        XCTAssertEqual(probe.shown, 1)
    }

    /// Sparkle shows it (immediate focus, or the person asked): no
    /// notification and no second alert; the menu item still leads to it.
    func testSparkleShownOrUserInitiatedUpdateNeedsNoReminder() {
        for (shownBySparkle, userInitiated) in [(true, false), (true, true)] {
            let probe = Probe()
            let reminder = makeReminder(probe)
            reminder.updateFound(version: "0.2.97", shownBySparkle: shownBySparkle, userInitiated: userInitiated)
            XCTAssertEqual(reminder.availableVersion, "0.2.97")
            XCTAssertTrue(probe.posted.isEmpty)
            reminder.appBecameActive()
            XCTAssertEqual(probe.shown, 0)
        }
    }

    func testNoNotificationWhenNotificationsAreOff() {
        let probe = Probe()
        let reminder = makeReminder(probe, notifications: false)
        reminder.updateFound(version: "0.2.97", shownBySparkle: false, userInitiated: false)
        XCTAssertTrue(probe.posted.isEmpty)
        XCTAssertEqual(reminder.availableVersion, "0.2.97")
    }

    /// Remind Me Later / Skip / installed: everything goes away.
    func testSessionEndClearsEverything() {
        let probe = Probe()
        let reminder = makeReminder(probe)
        reminder.updateFound(version: "0.2.97", shownBySparkle: false, userInitiated: false)
        reminder.sessionFinished()
        XCTAssertNil(reminder.availableVersion)
        XCTAssertFalse(reminder.awaitingAttention)
        XCTAssertEqual(probe.removed, 1)
        reminder.appBecameActive()
        XCTAssertEqual(probe.shown, 0)
    }
}
