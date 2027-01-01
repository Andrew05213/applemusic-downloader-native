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
    private var usedBytes: Int?
    private var covers = [String: Task<Data, Error>]()
    private var generation = 0
    private final class Entry {
        let data: Data
        let date: Date
        init(_ data: Data, _ date: Date) { self.data = data; self.date = date }
    }
    private let hot = NSCache<NSString, Entry>()
    private func resetMemory() {
        generation += 1
        hot.removeAllObjects()
        covers.removeAll()
        usedBytes = nil
    }

    init(root: URL? = nil, limit: Int? = nil) {
        self.root = root ?? (PreferencesStore.smoke ? Self.testRoot :
            URL.cachesDirectory.appendingPathComponent("io.github.andrew05213.amdl.swiftui/Browse"))
        self.limit = limit ?? (PreferencesStore.smoke ? 500 : UserDefaults.standard.object(forKey: Self.key) as? Int ?? 500)
        hot.totalCostLimit = 24 << 20
        hot.countLimit = 128
    }

    private func file(_ key: String) -> URL {
        let name = SHA256.hash(data: Data(key.utf8)).map { String(format: "%02x", $0) }.joined()
        return root.appendingPathComponent(name + ".entry")
    }

    func read(_ key: String, age: TimeInterval) -> Data? {
        guard limit > 0 else { return nil }
        let url = file(key)
        let name = url.lastPathComponent as NSString
        if let hit = hot.object(forKey: name), -hit.date.timeIntervalSinceNow < age { return hit.data }
        guard let info = try? url.resourceValues(forKeys: [.contentModificationDateKey, .isRegularFileKey, .fileSizeKey, .isSymbolicLinkKey]),
              info.isRegularFile == true, info.isSymbolicLink != true, (info.fileSize ?? 0) <= (key.hasPrefix("motion/") ? 24 : 8) << 20,
              let date = info.contentModificationDate, -date.timeIntervalSinceNow < age else { return nil }
        guard let data = try? Data(contentsOf: url) else { return nil }
        hot.setObject(Entry(data, date), forKey: name, cost: data.count)
        return data
    }

    func insert(_ data: Data, for key: String) {
        guard !data.isEmpty, data.count <= min(limit << 20, (key.hasPrefix("motion/") ? 24 : 8) << 20) else { return }
        do {
            try fm.createDirectory(at: root, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
            let url = file(key)
            let old = (try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
            try data.write(to: url, options: .atomic)
            hot.setObject(Entry(data, Date()), forKey: url.lastPathComponent as NSString, cost: data.count)
            if let usedBytes { self.usedBytes = usedBytes + data.count - old }
            if usedBytes == nil || (usedBytes ?? 0) > (limit << 20) { _ = try prune() }
        } catch { /* A full or unavailable cache must not block browsing. */ }
    }

    func configure(_ mb: Int) throws -> Int {
        guard (0...10240).contains(mb) else { throw ProbeError("请输入 0 到 10240 MB") }
        let previous = limit
        resetMemory()
        limit = mb
        do { return try prune() } catch { limit = previous; throw error }
    }

    func prune(clear: Bool = false) throws -> Int {
        if clear { resetMemory() }
        guard fm.fileExists(atPath: root.path) else { usedBytes = 0; return 0 }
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
            hot.removeObject(forKey: entry.url.lastPathComponent as NSString)
            used -= entry.bytes
        }
        usedBytes = used
        return used
    }

    private static let imageSession: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.urlCache = nil
        config.httpCookieStorage = nil
        return URLSession(configuration: config)
    }()

    static func image(_ url: URL, cache: Bool = true) async throws -> Data {
        if !cache { return try await fetch(url) }
        return try await shared.cover(url)
    }

    private func cover(_ url: URL) async throws -> Data {
        let key = "cover/" + url.absoluteString
        if let data = read(key, age: 7 * 86400) { return data }
        if let pending = covers[key] { return try await pending.value }
        let version = generation
        let pending = Task { try await Self.fetch(url) }
        covers[key] = pending
        defer { if generation == version { covers[key] = nil } }
        let data = try await pending.value
        if generation == version { insert(data, for: key) }
        return data
    }

    func motion(api: DesktopAPI, region: String, id: String, kind: CatalogKind) async throws -> Data {
        let key = "motion/" + region + "/" + kind.rawValue + "/" + id
        if let data = read(key, age: 86400) { return data }
        if let pending = covers[key] { return try await pending.value }
        let version = generation
        let pending = Task { try await api.motionCover(region: region, id: id, kind: kind) }
        covers[key] = pending
        defer { if generation == version { covers[key] = nil } }
        let data = try await pending.value
        if generation == version { insert(data, for: key) }
        return data
    }

    private static func fetch(_ url: URL) async throws -> Data {
        let (data, response) = try await imageSession.data(for: URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData))
        guard let http = response as? HTTPURLResponse, http.statusCode == 200,
              http.mimeType?.hasPrefix("image/") == true, data.count <= 8 << 20 else { throw ProbeError("无法读取封面") }
        try Task.checkCancellation()
        return data
    }
}
