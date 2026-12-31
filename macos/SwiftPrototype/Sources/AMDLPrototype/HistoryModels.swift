import Foundation

enum HistoryFilter: String, CaseIterable {
    case all = "", active, succeeded, partial, failed, interrupted, cancelled
    var title: String {
        switch self {
        case .all: "全部"
        case .active: "进行中"
        case .succeeded: "已完成"
        case .partial: "部分完成"
        case .failed: "失败"
        case .interrupted: "已中断"
        case .cancelled: "已取消"
        }
    }
}

struct HistoryPage: Equatable {
    var filter: HistoryFilter = .all
    var offset = 0
}

struct RetryTarget: Decodable, Equatable {
    let id: String
    let attempt: Int
}

struct JobLocation: Decodable {
    let directory: String
    let file: String?

    func validated() throws -> (directory: URL, file: URL?) {
        let error = ProbeError("无法打开任务位置，请检查磁盘和目录")
        guard directory.hasPrefix("/") else { throw error }
        let root = URL(fileURLWithPath: directory).standardizedFileURL.resolvingSymlinksInPath()
        guard root.path != "/", (try? root.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) == true else { throw error }
        guard let file, !file.isEmpty else { return (root, nil) }
        guard file.hasPrefix("/") else { throw error }
        let target = URL(fileURLWithPath: file).standardizedFileURL.resolvingSymlinksInPath()
        guard target.path.hasPrefix(root.path + "/"),
              (try? target.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true else { throw error }
        return (root, target)
    }
}

enum SharedMusicLink {
    static func clean(_ text: String) -> String {
        let raw = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let range = raw.range(of: #"https://music\.apple\.com/[^\s<>「」“”，。]+"#, options: [.regularExpression, .caseInsensitive]),
              var c = URLComponents(string: String(raw[range])), c.host?.lowercased() == "music.apple.com" else { return raw }
        c.fragment = nil
        let keep = c.queryItems?.filter { !["at", "ct", "itsct", "itscg", "ls", "mt", "app", "l", "uo"].contains($0.name) }
        c.queryItems = keep?.isEmpty == false ? keep : nil
        return c.string ?? raw
    }

    static func destination(_ raw: String) -> CatalogDestination? {
        guard let url = CatalogItem.checked(clean(raw), as: .music) else { return nil }
        let parts = Array(url.pathComponents.dropFirst())
        guard parts.count > 2, let last = parts.last, parts[0].count == 2 else { return nil }
        let track = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "i" }?.value
        let kind: CatalogKind
        switch parts[1] {
        case "album": kind = track == nil ? .albums : .songs
        case "song": kind = .songs
        case "playlist": kind = .playlists
        case "music-video": kind = .videos
        default: return nil
        }
        let id = track ?? last
        guard kind.accepts(id) else { return nil }
        return CatalogDestination(kind: kind, id: id, region: parts[0].lowercased())
    }
}

enum JobCommand: String, Identifiable {
    case retry = "重试失败项", resume = "继续下载", record = "仅删除任务记录", files = "删除任务及文件"
    var id: String { rawValue }
    var deleting: Bool { self == .record || self == .files }
    var explanation: String {
        switch self {
        case .record: "保留已下载文件。"
        case .files: "同时删除此任务拥有的下载文件。此操作无法撤销。"
        case .retry: "已成功的曲目会保留。"
        case .resume: "继续处理未完成的曲目。"
        }
    }
}
