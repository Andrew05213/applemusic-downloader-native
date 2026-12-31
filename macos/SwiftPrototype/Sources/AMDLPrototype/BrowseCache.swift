import Foundation
import CryptoKit
import AppKit

// Isolated from the service session, audio files and the Electron cache.
actor BrowseCache {
    static let shared = BrowseCache()
    static let key = "browseLimitMB"
    static let testRoot = FileManager.default.temporaryDirectory.appendingPathComponent("amdl-cache-" + UUID().uuidString)
    private let root: URL
    private let fm = FileManager.default
    private(set) var limit: Int

    init(root: URL? = nil, limit: Int? = nil) {
        self.root = root ?? (PreferencesStore.smoke ? Self.testRoot :
            URL.cachesDirectory.appendingPathComponent("io.github.andrew05213.amdl.swiftprobe/Browse"))
        self.limit = limit ?? (PreferencesStore.smoke ? 500 : UserDefaults.standard.object(forKey: Self.key) as? Int ?? 500)
    }

    private func file(_ key: String) -> URL {
        let name = SHA256.hash(data: Data(key.utf8)).map { String(format: "%02x", $0) }.joined()
        return root.appendingPathComponent(name + ".entry")
    }

    func read(_ key: String, age: TimeInterval) -> Data? {
        guard limit > 0 else { return nil }
        let url = file(key)
        guard let info = try? url.resourceValues(forKeys: [.contentModificationDateKey, .isRegularFileKey, .fileSizeKey]),
              info.isRegularFile == true, (info.fileSize ?? 0) <= 8 << 20,
              let date = info.contentModificationDate, -date.timeIntervalSinceNow < age else { return nil }
        return try? Data(contentsOf: url)
    }

    func insert(_ data: Data, for key: String) {
        guard !data.isEmpty, data.count <= min(limit << 20, 8 << 20) else { return }
        do {
            try fm.createDirectory(at: root, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
            try data.write(to: file(key), options: .atomic)
            _ = try prune()
        } catch { /* A full or unavailable cache must not block browsing. */ }
    }

    func configure(_ mb: Int) throws -> Int {
        guard (0...10240).contains(mb) else { throw ProbeError("请输入 0 到 10240 MB") }
        let previous = limit
        limit = mb
        do { return try prune() } catch { limit = previous; throw error }
    }

    func prune(clear: Bool = false) throws -> Int {
        guard fm.fileExists(atPath: root.path) else { return 0 }
        let keys: Set<URLResourceKey> = [.contentModificationDateKey, .fileSizeKey, .isRegularFileKey, .isSymbolicLinkKey]
        let urls = try fm.contentsOfDirectory(at: root, includingPropertiesForKeys: Array(keys))
        var entries = [(url: URL, date: Date, bytes: Int)]()
        var used = 0
        for url in urls where url.pathExtension == "entry" {
            guard let info = try? url.resourceValues(forKeys: keys), info.isRegularFile == true,
                  info.isSymbolicLink != true, let bytes = info.fileSize else { continue }
            used += bytes
            entries.append((url, info.contentModificationDate ?? .distantPast, bytes))
        }
        for entry in entries.sorted(by: { $0.date < $1.date }) {
            if !clear && used <= limit << 20 { break }
            try fm.removeItem(at: entry.url)
            used -= entry.bytes
        }
        return used
    }

    private static let imageSession: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.urlCache = nil
        config.httpCookieStorage = nil
        return URLSession(configuration: config)
    }()

    static func image(_ url: URL, cache: Bool = true) async throws -> Data {
        let key = "cover/" + url.absoluteString
        if cache, let hit = await shared.read(key, age: 7 * 86400) { return hit }
        let (data, response) = try await imageSession.data(for: URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData))
        guard let http = response as? HTTPURLResponse, http.statusCode == 200,
              http.mimeType?.hasPrefix("image/") == true, data.count <= 8 << 20 else { throw ProbeError("无法读取封面") }
        try Task.checkCancellation()
        if cache { await shared.insert(data, for: key) }
        return data
    }
}
