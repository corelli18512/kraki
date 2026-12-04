# macOS Auto Updates

Kraki's signed production macOS GUI uses Sparkle 2 for in-app updates.

## Bootstrap

`0.2.0` predates Sparkle, so it cannot update itself. The first release containing this updater is `0.2.1` and must be installed once through the existing GitHub Release download. Every later `mac-v*` release can then be installed from inside the app.

## User behavior

- Production builds check the stable appcast after launch and then on Sparkle's 24-hour schedule.
- `Kraki > Check for Updates...` starts an explicit check and shows Sparkle's standard update UI.
- Updates are downloaded only after the user chooses to install them. The app is then relaunched by Sparkle.
- Debug and `Kraki Dev.app` builds do not start Sparkle and cannot consume the production feed (except with `KRAKI_UPDATE_TEST_FEEDS`, below).

### Scheduled updates must be seen (gentle reminders)

Kraki mostly runs in the menu bar without a window. For such an app Sparkle's standard driver shows a scheduled update alert behind other apps, so nobody saw it (pre-launch QA 2026-12-03, p11 F-M3). Kraki implements Sparkle's gentle reminders (`MacUpdateReminder.swift`):

- Sparkle shows the alert itself only when it would be in immediate focus (right after launch), and never on top of first-run setup.
- Otherwise Kraki shows it: the menu bar menu offers **Update to Kraki 0.2.97…** until the update session ends, a notification "Kraki 0.2.97 is available" is posted (when notifications are on), and the alert comes up in front of the window the next time Kraki comes forward (once). The menu item and the notification bring it forward at once.

### Feeds

Stable is read from two copies of the same signed appcast, in this order:

1. `https://kraki.chat/mac/appcast.xml`: kraki.chat copies the appcast byte for byte every 5 minutes (`deploy/kraki-download-links.sh` in the kraki-landing repo). raw.githubusercontent.com times out from mainland China without a proxy (QA w0 P1-5).
2. `https://raw.githubusercontent.com/corelli18512/kraki/mac-updates/appcast.xml`: the original, which release.yml publishes.

Sparkle's own modal alerts (a failed update download, "You're up to date") bring Kraki forward, and a modal alert keeps the Dock icon while it is up: a menu-bar-only Kraki used to hide the download error while it blocked the app.

When a copy can't be fetched or isn't a valid signed feed (`SUDownloadError`, `SUAppcastParseError`, `SUAppcastError`), the next check uses the other copy, and a scheduled check is retried at once with it. The working copy is kept for the rest of the run. A failed download of the update itself (also `SUDownloadError`) doesn't count: the feed was read in that cycle. A copy that stops refreshing is still a valid feed and can't be detected by the app, so the release job checks that kraki.chat serves the new appcast and warns if it doesn't. `SURequireSignedFeed` makes a tampered copy fail like an unreachable one. Kraki's built-in tentacle reads the copies in the same order when it reports "Kraki for Mac x is available" to other devices (`update-status.ts`).

The `mac-updates` branch contains only the generated appcast. Release archives remain GitHub Release assets.

Debug builds can run the whole flow against test feeds: `KRAKI_UPDATE_TEST_FEEDS=<url>,<url>` turns Sparkle on and replaces the channel's feeds (they must be signed with the key in the app's `SUPublicEDKey`, so a test copy of the app needs its own key).

A Mac switched to Dogfood in Settings › General › Updates (internal accounts) reads the dogfood feed instead; see `docs/dogfood.md`.

## Release flow

A `mac-v*` tag runs the normal signed universal Mac archive pipeline. The archive is Developer ID signed, notarized, stapled, and uploaded as the `Kraki.dmg` download for new users, the existing `.tar.gz` distribution asset and a `Kraki.app.zip` Sparkle update asset.

After the GitHub Release is created, a macOS release job downloads `Kraki.app.zip`, runs Sparkle's `generate_appcast`, signs the feed with the Ed25519 key, and pushes the updated `appcast.xml` to `mac-updates`.
Then it adds the release to the dogfood feed (`appcast-dogfood.xml` of the `dogfood-mac` release), so Macs on Dogfood are offered it too.

The public Sparkle key is embedded in the production `Info.plist` as `SUPublicEDKey`. The matching private key is stored only in the GitHub Actions secret `SPARKLE_ED25519_PRIVATE_KEY`. It must never be committed, printed in logs, or placed in a release asset.

## Safety boundaries

Sparkle verifies the Ed25519 update signature before installation. Apple Developer ID signing, notarization, and Gatekeeper validation remain required for every archive. 

The app embeds the tentacle built from the same commit (see `docs/mac-builtin-tentacle.md`), so a Sparkle update also updates the built-in daemon: after relaunch the app notices the running daemon reports an older version and restarts it in place. A standalone CLI install is not touched by the GUI updater and keeps updating itself.

The appcast publisher is serialized with the `mac-updates-appcast` workflow concurrency group so two Mac tags cannot overwrite the feed concurrently.
