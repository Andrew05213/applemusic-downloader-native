import Darwin
import Foundation

final class ClientProfile {
    let root: URL
    let temporary: Bool
    private var lockFD: Int32 = -1

    init(temporary: Bool) {
        self.temporary = temporary
        root = temporary
            ? FileManager.default.temporaryDirectory.appendingPathComponent("amdl-swift-" + UUID().uuidString, isDirectory: true)
            : URL.applicationSupportDirectory.appendingPathComponent("AMDL SwiftUI", isDirectory: true)
    }

    func acquire() throws {
        guard lockFD < 0 else { return }
        let fm = FileManager.default
        try fm.createDirectory(at: root, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let attrs = try fm.attributesOfItem(atPath: root.path)
        guard attrs[.type] as? FileAttributeType == .typeDirectory,
              (attrs[.ownerAccountID] as? NSNumber)?.uint32Value == getuid() else {
            throw ProbeError("无法安全访问应用数据目录")
        }
        try fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: root.path)
        let fd = Darwin.open(root.appendingPathComponent("client.lock").path, O_RDWR | O_CREAT | O_CLOEXEC | O_NOFOLLOW, 0o600)
        guard fd >= 0 else { throw ProbeError("无法打开应用数据目录") }
        guard flock(fd, LOCK_EX | LOCK_NB) == 0 else {
            Darwin.close(fd)
            throw ProbeError("另一个 SwiftUI 窗口正在使用此资料库")
        }
        lockFD = fd
    }

    func discardTemporary() {
        guard temporary, lockFD >= 0 else { return }
        try? FileManager.default.removeItem(at: root)
        Darwin.close(lockFD)
        lockFD = -1
    }

    deinit { if lockFD >= 0 { Darwin.close(lockFD) } }
}

struct LocalState: Codable {
    struct FileEntry: Codable {
        let url: URL
        let duration: Double
        let cover: Int
        var song: Song? {
            guard url.isFileURL, url.host == nil || url.host == "" || url.host == "localhost",
                  duration.isFinite, duration > 0, duration < 864000,
                  FileManager.default.isReadableFile(atPath: url.path),
                  (try? url.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true else { return nil }
            return Song(id: url, title: url.deletingPathExtension().lastPathComponent,
                        style: url.pathExtension.uppercased(), cover: max(0, cover % 5), local: true, duration: duration)
        }
    }
    var files: [FileEntry]
    var favorites, history, queue: [String]
    var position: Int
    var speed: Float
    var volume: Double
    var repeatOne: Bool
    var region: String
    var stopped: Bool
    var selectedStorefront: String? = nil

    static func key(_ song: Song) -> String? {
        guard song.id.isFileURL, song.authorizedTrack == nil else { return nil }
        return song.local ? song.id.path : "study-\(song.cover)"
    }

    func write(to url: URL) throws {
        try JSONEncoder().encode(self).write(to: url, options: .atomic)
    }

    static func read(_ url: URL) throws -> Self {
        guard let size = try url.resourceValues(forKeys: [.fileSizeKey]).fileSize, size < 16 << 20 else {
            throw ProbeError("本地音乐记录过大")
        }
        return try JSONDecoder().decode(Self.self, from: Data(contentsOf: url))
    }
}

struct RetryPolicy {
    private(set) var failures = 0
    mutating func next() -> Int? {
        guard failures < 2 else { return nil }
        failures += 1
        return failures == 1 ? 2 : 8
    }
    mutating func reset() { failures = 0 }
}
