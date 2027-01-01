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

    static func validated(_ input: String) -> String? {
        let text = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard text.utf8.count <= 2048, !text.contains("#"), !text.contains("\\"),
              !text.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains),
              let range = text.range(of: #"https://(?:(?:beta|classical)\.)?music\.apple\.com/[^\s<>「」“”，。]+"#,
                                     options: [.regularExpression, .caseInsensitive]),
              !text[..<range.lowerBound].contains("://"), !text[range.upperBound...].contains("://"),
              var parts = URLComponents(string: String(text[range])),
              parts.path.range(of: #"^/[a-zA-Z]{2}/(album|song|playlist|library/playlists?)/"#, options: .regularExpression) != nil,
              !parts.path.contains("/../") else { return nil }
        parts.scheme = "https"
        parts.host = "music.apple.com"
        var seen = Set<String>(), selected: URLQueryItem?
        for entry in parts.queryItems ?? [] {
            guard seen.insert(entry.name).inserted else { return nil }
            let value = entry.value ?? ""
            switch entry.name {
            case "i":
                guard parts.path.contains("/album/"),
                      value.range(of: #"^[0-9]{1,20}\z"#, options: .regularExpression) != nil else { return nil }
                selected = entry
            case "ls":
                guard ["", "0", "1", "true", "false"].contains(value) else { return nil }
            case "itsct", "itscg", "uo", "at", "ct", "mt", "app", "l":
                guard value.range(of: #"^[a-zA-Z0-9._~-]{1,128}\z"#, options: .regularExpression) != nil,
                      entry.name != "l" || value.count <= 32 else { return nil }
            default: return nil
            }
        }
        parts.queryItems = selected.map { [$0] }
        guard let result = parts.string else { return nil }
        if parts.path.contains("/library/") { return isLibrary(result) ? result : nil }
        guard destination(result) != nil else { return nil }
        return result
    }

    static func isLibrary(_ url: String) -> Bool {
        url.range(of: #"^https://music\.apple\.com/[a-z]{2}/library/playlists?/p\.[a-zA-Z0-9_-]{1,510}\z"#,
                  options: .regularExpression) != nil
    }

    static func libraryTarget(_ raw: String) -> (region: String, id: String)? {
        let value = clean(raw)
        guard isLibrary(value), let url = URL(string: value), url.pathComponents.count == 5 else { return nil }
        return (url.pathComponents[1], url.lastPathComponent)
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

struct ProgressHistory {
    private struct Reading {
        let startedAt: String?
        let attempt, total: Int
        let value: Double
        let weighted: Bool
    }
    private var readings: [String: Reading] = [:]
    private var detailID: String?
    private var revision: String?
    private var finished = Set<String>()

    mutating func record(_ page: JobItemsPage, for job: QueueEntry) {
        guard page.revision == job.itemsRevision else { return }
        if detailID != job.id || revision != page.revision {
            finished.removeAll()
            detailID = job.id
            revision = page.revision
        }
        let previous = finished.count
        finished.formUnion(page.items.filter(\.terminal).map(\.sourceId))
        if finished.count != previous { readings[job.id] = nil }
    }

    mutating func observe(_ jobs: [QueueEntry], at now: Int64) {
        for job in jobs {
            guard job.active else { readings[job.id] = nil; continue }
            let p = progress(job, at: now)
            guard job.transfer?.isFresh(at: now) == true else { continue }
            if readings.count >= 256, readings[job.id] == nil, let first = readings.keys.first {
                readings.removeValue(forKey: first)
            }
            readings[job.id] = Reading(startedAt: job.startedAt, attempt: job.attempt ?? 0, total: p.total, value: p.value, weighted: p.weighted)
        }
    }

    func progress(_ job: QueueEntry, at now: Int64) -> QueueProgress {
        let excluded = detailID == job.id && revision == job.itemsRevision ? finished : []
        let p = job.progress(at: now, excluding: excluded)
        guard job.active, let old = readings[job.id], old.attempt == (job.attempt ?? 0),
              old.startedAt == job.startedAt, old.total == p.total else { return p }
        let fresh = job.transfer?.isFresh(at: now) == true
        return QueueProgress(total: p.total, done: p.done, value: fresh ? max(old.value, p.value) : p.value,
                             known: p.known && (fresh || !old.weighted), weighted: p.weighted || old.weighted)
    }

    static func combinedSpeed(_ jobs: [QueueEntry], at now: Int64) -> Int64? {
        var speed: Int64?
        for job in jobs where ["running", "cancelling"].contains(job.status) {
            guard let t = job.transfer, t.phase == "downloading", t.isFresh(at: now) else { continue }
            let result = (speed ?? 0).addingReportingOverflow(t.bytesPerSecond)
            guard !result.overflow else { return nil }
            speed = result.partialValue
        }
        return speed
    }
}
