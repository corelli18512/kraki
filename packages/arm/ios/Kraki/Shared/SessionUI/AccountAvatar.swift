import CryptoKit
import SwiftUI

/// The signed-in user's picture. GitHub accounts use their GitHub avatar
/// (the relay doesn't send a picture). Other accounts, or while it loads / if
/// it fails: initials.
///
/// Load from GitHub's avatar CDN by login, not `github.com/<login>.png`: that
/// is only a redirect to the same image, and github.com is often unreachable
/// from mainland China while avatars.githubusercontent.com is not.
struct AccountAvatar: View {
    let user: UserInfo
    let size: CGFloat
    var initials: String
    var store: AccountAvatarStore = .shared

    static func url(for user: UserInfo, size: CGFloat, scale: CGFloat = 3) -> URL? {
        guard user.provider == "github",
              user.login.range(of: #"^[A-Za-z0-9-]{1,39}$"#, options: .regularExpression) != nil else { return nil }
        return URL(string: "https://avatars.githubusercontent.com/\(user.login)?s=\(Int(size * scale))")
    }

    var body: some View {
        let url = Self.url(for: user, size: size)
        Group {
            if let url, let image = store.image(for: url) {
                platformImage(image).resizable().scaledToFill()
            } else {
                placeholder
            }
        }
        .frame(width: size, height: size)
        .clipShape(Circle())
        .accessibilityHidden(true)
        .task(id: url) {
            if let url { await store.refreshIfNeeded(url) }
        }
    }

    private func platformImage(_ image: PlatformImage) -> Image {
        #if canImport(UIKit)
        Image(uiImage: image)
        #else
        Image(nsImage: image)
        #endif
    }

    private var placeholder: some View {
        ZStack {
            Circle().fill(Color.krakiPrimary.opacity(0.15))
            Text(initials)
                .font(.system(size: size * 0.36, weight: .semibold, design: .rounded))
                .foregroundStyle(Color.krakiPrimary)
        }
    }
}

/// The account avatar kept on this device (web `lib/account-avatar.ts`).
///
/// GitHub's avatar CDN allows only 5 minutes of HTTP caching and `AsyncImage`
/// keeps nothing in memory, so every visit to Settings showed initials and
/// asked GitHub again. The kept copy is drawn at once (memory, else disk);
/// when it is older than `maxAge` it is refreshed in the background, and a
/// failed refresh keeps the old picture. Signing out drops it (`clear()`).
@MainActor
@Observable
final class AccountAvatarStore {
    static let shared = AccountAvatarStore()
    static let maxAge: TimeInterval = 24 * 60 * 60

    /// Bumped when a picture arrives: views reading `image(for:)` redraw.
    private(set) var revision = 0
    @ObservationIgnored private let directory: URL
    @ObservationIgnored private let fetch: @Sendable (URL) async throws -> (Data, URLResponse)
    @ObservationIgnored private let now: () -> Date
    @ObservationIgnored private var memory: [URL: PlatformImage] = [:]
    @ObservationIgnored private var inFlight: [URL: Task<Void, Never>] = [:]

    init(directory: URL = KrakiDataPaths.attachmentCacheDirectory().appendingPathComponent("account-avatar", isDirectory: true),
         fetch: @escaping @Sendable (URL) async throws -> (Data, URLResponse) = { try await URLSession.shared.data(from: $0) },
         now: @escaping () -> Date = Date.init) {
        self.directory = directory
        self.fetch = fetch
        self.now = now
    }

    /// The kept picture for `url`, whatever its age (memory, else disk).
    func image(for url: URL) -> PlatformImage? {
        _ = revision
        if let image = memory[url] { return image }
        guard let data = try? Data(contentsOf: file(for: url)),
              let image = AttachmentImageCache.decode(data) else { return nil }
        memory[url] = image
        return image
    }

    /// When the kept copy of `url` was downloaded, if there is one.
    func fetchedAt(_ url: URL) -> Date? {
        (try? FileManager.default.attributesOfItem(atPath: file(for: url).path))?[.modificationDate] as? Date
    }

    func needsRefresh(_ url: URL) -> Bool {
        guard let fetchedAt = fetchedAt(url) else { return true }
        let age = now().timeIntervalSince(fetchedAt)
        return age >= Self.maxAge || age < 0
    }

    /// Download `url` and keep it, unless the kept copy is still fresh. One
    /// download at a time per picture; a failure keeps the old copy.
    func refreshIfNeeded(_ url: URL) async {
        guard needsRefresh(url) else { return }
        if let running = inFlight[url] { return await running.value }
        let task = Task { [fetch] in
            defer { inFlight[url] = nil }
            guard let (data, response) = try? await fetch(url),
                  let http = response as? HTTPURLResponse, http.statusCode == 200,
                  (http.mimeType ?? "").hasPrefix("image/"),
                  let image = AttachmentImageCache.decode(data) else { return }
            try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            try? data.write(to: file(for: url), options: .atomic)
            // A rewrite of identical bytes still marks the copy as fresh.
            try? FileManager.default.setAttributes([.modificationDate: now()], ofItemAtPath: file(for: url).path)
            memory[url] = image
            revision &+= 1
        }
        inFlight[url] = task
        await task.value
    }

    /// Sign-out: forget every kept picture.
    func clear() {
        inFlight.values.forEach { $0.cancel() }
        inFlight = [:]
        memory = [:]
        try? FileManager.default.removeItem(at: directory)
        revision &+= 1
    }

    private func file(for url: URL) -> URL {
        let digest = SHA256.hash(data: Data(url.absoluteString.utf8)).map { String(format: "%02x", $0) }.joined()
        return directory.appendingPathComponent(digest)
    }
}
