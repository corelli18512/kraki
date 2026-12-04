/// MacUpdateController — Sparkle 2 lifecycle for the signed production GUI.
///
/// Debug/Dev builds intentionally do not start an updater. The bundle identity
/// check also prevents a copied Dev build from ever consuming the production
/// appcast or replacing the production app.
///
/// The feed follows `MacUpdateChannel` (Stable or Dogfood), read at every
/// check, so a switch applies to the next check and all scheduled ones.
/// Scheduled updates are shown through `MacUpdateReminder` (gentle
/// reminders), and a feed that can't be reached fails over to the next copy.

#if os(macOS)
import AppKit
import Sparkle

@MainActor
final class MacUpdateController: NSObject, SPUUpdaterDelegate, @preconcurrency SPUStandardUserDriverDelegate {
    nonisolated static let productionBundleIdentifier = "chat.kraki.mac"

    private var started = false
    private var feeds = MacUpdateFeedFailover()
    /// The feed was read in the current update cycle.
    private var feedLoadedThisCycle = false

    private(set) lazy var controller: SPUStandardUpdaterController = {
        SPUStandardUpdaterController(
            startingUpdater: false,
            updaterDelegate: self,
            userDriverDelegate: self
        )
    }()

    /// Only the production app has an updater; Dev and test builds disable
    /// "Check for Updates…" instead of offering a command that does nothing.
    nonisolated static func updatesAvailable(bundleIdentifier: String? = Bundle.main.bundleIdentifier) -> Bool {
        #if DEBUG
        if MacUpdateTestFeeds.urls != nil { return true }
        #endif
        return bundleIdentifier == productionBundleIdentifier
    }

    static func makeIfProduction() -> MacUpdateController? {
        guard updatesAvailable() else {
            return nil
        }
        return MacUpdateController()
    }

    override init() {
        super.init()

        // Sparkle keeps these values in UserDefaults. Set the initial policy
        // through Info.plist and only use this object for lifecycle/actions.
        MacUpdateReminder.shared.showUpdate = { [weak self] in self?.checkForUpdates() }
    }

    func start() {
        guard !started else { return }
        started = true
        controller.startUpdater()
        KLog.diag("[Updates] Sparkle started; channel \(MacUpdateChannel.stored().rawValue)")
    }

    /// Settings › General › Updates. Checks the new channel's feed right
    /// away with the update window, so Dogfood offers the newest dogfood
    /// build at once. Stable never downgrades: a dogfood build stays until
    /// a formal release with a higher build is published.
    func switchChannel(to channel: MacUpdateChannel) {
        let previous = MacUpdateChannel.stored()
        guard channel != previous else { return }
        MacUpdateChannel.store(channel)
        KLog.diag("[Updates] channel \(previous.rawValue) -> \(channel.rawValue)")
        start()
        controller.updater.resetUpdateCycle()
        controller.checkForUpdates(nil)
    }

    /// Kraki › Check for Updates…, the menu bar's "Update to Kraki …", the
    /// update notification. While an update is waiting this brings its alert
    /// to the front; a menu-bar-only Kraki has to come forward for that.
    func checkForUpdates() {
        NSApp.activate(ignoringOtherApps: true)
        controller.checkForUpdates(nil)
    }

    func feedURLString(for updater: SPUUpdater) -> String? {
        feeds.url(for: MacUpdateChannel.stored())
    }

    func updater(_ updater: SPUUpdater, didFinishLoading appcast: SUAppcast) {
        feedLoadedThisCycle = true
    }

    func updater(_ updater: SPUUpdater, didFinishUpdateCycleFor updateCheck: SPUUpdateCheck, error: (any Error)?) {
        let nsError = error as NSError?
        let channel = MacUpdateChannel.stored()
        let feedLoaded = feedLoadedThisCycle
        feedLoadedThisCycle = false
        let next = feeds.cycleFinished(
            channel: channel, error: nsError, background: updateCheck == .updatesInBackground, feedLoaded: feedLoaded
        )
        if MacUpdateFeedFailover.isFeedError(nsError, feedLoaded: feedLoaded) {
            KLog.diag("[Updates] feed failed (\(nsError?.code ?? 0)); next feed \(feeds.url(for: channel))")
        }
        if next == .retryInBackground {
            checkInBackgroundWhenIdle(updater)
        }
    }

    /// Right after a cycle ends Sparkle may still (or again) have a session
    /// in progress and refuses a new check then (seen with 2.9.5 in a VM):
    /// wait until it is idle.
    private func checkInBackgroundWhenIdle(_ updater: SPUUpdater, attemptsLeft: Int = 20) {
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { [weak self] in
            guard let self else { return }
            if updater.sessionInProgress {
                if attemptsLeft > 1 { checkInBackgroundWhenIdle(updater, attemptsLeft: attemptsLeft - 1) }
                return
            }
            KLog.diag("[Updates] checking again with \(feeds.url(for: MacUpdateChannel.stored()))")
            updater.checkForUpdatesInBackground()
        }
    }

    func updaterShouldPromptForPermissionToCheck(forUpdates updater: SPUUpdater) -> Bool {
        false
    }

    func allowedChannels(for updater: SPUUpdater) -> Set<String> {
        []
    }

    // Installing an update quits Kraki to replace it. That is not a person
    // quitting: no "take this Mac offline?" question, and this Mac comes back
    // online with the new version.
    func updater(_ updater: SPUUpdater, willInstallUpdate item: SUAppcastItem) {
        MacPresenceController.shared.beginInstallingUpdate()
    }

    func updaterWillRelaunchApplication(_ updater: SPUUpdater) {
        MacPresenceController.shared.beginInstallingUpdate()
    }

    // MARK: Gentle reminders (MacUpdateReminder)

    var supportsGentleScheduledUpdateReminders: Bool { true }

    func standardUserDriverShouldHandleShowingScheduledUpdate(
        _ update: SUAppcastItem,
        andInImmediateFocus immediateFocus: Bool
    ) -> Bool {
        MacUpdateReminderPolicy.sparkleShowsScheduledUpdate(
            immediateFocus: immediateFocus,
            inSetup: MacUpdateReminder.shared.inSetup
        )
    }

    func standardUserDriverWillHandleShowingUpdate(
        _ handleShowingUpdate: Bool,
        forUpdate update: SUAppcastItem,
        state: SPUUserUpdateState
    ) {
        MacUpdateReminder.shared.updateFound(
            version: update.displayVersionString,
            shownBySparkle: handleShowingUpdate,
            userInitiated: state.userInitiated
        )
    }

    func standardUserDriverDidReceiveUserAttention(forUpdate update: SUAppcastItem) {
        MacUpdateReminder.shared.userSawUpdate()
    }

    func standardUserDriverWillFinishUpdateSession() {
        MacUpdateReminder.shared.sessionFinished()
    }

    // Sparkle's modal alerts ("An error occurred while downloading the
    // update", "You're up to date") follow something the person did. A
    // menu-bar-only Kraki would keep them out of sight while they block the
    // app: bring Kraki forward for them, and let the Dock icon follow the
    // windows again afterwards.
    func standardUserDriverWillShowModalAlert() {
        if NSApp.activationPolicy() == .accessory { NSApp.setActivationPolicy(.regular) }
        NSApp.activate(ignoringOtherApps: true)
    }

    func standardUserDriverDidShowModalAlert() {
        MacPresenceController.shared.updateActivationPolicy()
    }
}
#endif
