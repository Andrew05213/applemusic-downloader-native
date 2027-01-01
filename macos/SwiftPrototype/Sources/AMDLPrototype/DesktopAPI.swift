import Foundation

struct CatalogItem: Decodable, Identifiable {
    let id, type, title, artist: String
    let albumTitle, artwork, previewUrl, url: String?
    let duration: Int?
    struct Credit: Decodable, Identifiable { let id, name: String }
    let artists: [Credit]?
    let artistId, relatedArtist, description, releaseDate, copyright, recordLabel: String?
    let contentRating, editorialLabel, playlistType: String?
    let coverPlaylistId: String?
    let audioVariants, genres: [String]?
    let trackCount, trackNumber, discNumber: Int?
    let downloadable: Bool?
    let unavailableReason: String?

    enum Asset { case preview, artwork, music }
    static func checked(_ raw: String?, as kind: Asset) -> URL? {
        guard let raw, raw.utf8.count <= 2048,
              let url = URL(string: raw, encodingInvalidCharacters: false),
              url.scheme == "https", let host = url.host?.lowercased(),
              url.user == nil, url.password == nil, url.port == nil, url.fragment == nil else { return nil }
        switch kind {
        case .music: return host == "music.apple.com" ? url : nil
        case .artwork: return host.hasSuffix(".mzstatic.com") ? url : nil
        case .preview:
            return host.hasSuffix(".mzstatic.com") || host == "audio-ssl.itunes.apple.com" ? url : nil
        }
    }
    var clip: URL? { Self.checked(previewUrl, as: .preview) }
    var image: URL? { Self.checked(artwork, as: .artwork) }
    var link: URL? { Self.checked(url, as: .music) }

    func previewSong(index: Int) -> Song? {
        guard let clip else { return nil }
        return Song(id: clip, title: title, style: "试听", cover: index % 5, local: false,
                    duration: 0, artist: artist, image: image, catalogID: id, catalogRegion: link?.pathComponents.dropFirst().first)
    }
}

struct CatalogResult: Decodable {
    struct Group: Decodable {
        let items: [CatalogItem]?
        let nextOffset: Int?
        let type: String
        let title, layout, recommendationId: String?
    }
    let feed, storefront: String?
    let bestResults: [CatalogItem]?
    let groups: [Group]?
    let nextOffset: Int?
    struct ArtistHome: Decodable {
        let latestRelease: CatalogItem?
        let topSongs: [CatalogItem]?
    }
    let artistHome: ArtistHome?
    let resource: CatalogItem?
    let tracks: [CatalogItem]?
    func items(_ kind: CatalogKind) -> [CatalogItem] {
        (groups ?? []).filter { $0.type == kind.rawValue }.flatMap { $0.items ?? [] }
            .filter { $0.type == kind.rawValue && kind.accepts($0.id) }
    }
    var songs: [CatalogItem] {
        (groups ?? []).flatMap { $0.items ?? [] }.filter { $0.type == "songs" && !$0.id.isEmpty }
    }
    var more: Int? { nextOffset ?? groups?.first(where: { $0.type == "songs" })?.nextOffset }
}

struct JobProblem: Decodable, Equatable {
    let errorCode, errorMessage: String?
}

struct TransferTotals: Decodable, Equatable {
    let bytes, totalBytes, processedBytes: Int64
    let items, unknownItems: Int
    let estimated: Bool
    let progress: Double

    var isValid: Bool {
        items > 0 && items <= 100_000 && unknownItems >= 0 && unknownItems <= items &&
            bytes >= 0 && totalBytes >= 0 && bytes <= totalBytes && processedBytes >= 0 &&
            processedBytes <= totalBytes && progress.isFinite && (0...0.99).contains(progress) &&
            (unknownItems == 0 || estimated)
    }
}

struct TransferItem: Decodable, Equatable {
    let sourceId: String
    let bytes, totalBytes: Int64
    let estimated: Bool?
    let processedBytes: Int64
    let progress: Double
    let phase: String

    var isValid: Bool {
        !sourceId.isEmpty && sourceId.utf8.count <= 200 && bytes >= 0 && totalBytes >= 0 &&
            processedBytes >= 0 && progress.isFinite && progress >= 0 && progress <= 0.99 &&
            Self.phases.contains(phase) && (estimated != true || totalBytes > 0)
    }
    static let phases: Set<String> = ["preparing", "downloading", "processing", "decrypting", "tagging", "publish"]
}

struct JobTransfer: Decodable, Equatable {
    let bytes, bytesPerSecond, at: Int64
    let phase: String
    let items: [TransferItem]?
    let totals: TransferTotals?

    var isValid: Bool {
        bytes >= 0 && bytesPerSecond >= 0 && at > 0 && TransferItem.phases.contains(phase) &&
            (items?.count ?? 0) <= 64 && (totals?.isValid ?? true)
    }
    func isFresh(at now: Int64) -> Bool {
        isValid && now - at <= 4_000 && at - now <= 2_000
    }
}

struct QueueProgress: Equatable {
    let total, done: Int
    let value: Double
    let known, weighted: Bool

    var fraction: Double { total > 0 ? max(0, min(1, value / Double(total))) : 0 }
    var percent: String {
        guard total > 0 else { return "0" }
        let text = String(format: "%.1f", value / Double(total) * 100)
        return text.hasSuffix(".0") ? String(text.dropLast(2)) : text
    }
}

struct QueueEntry: Decodable, Identifiable {
    let id, status, quality: String
    let url, title, existingPolicy: String?
    let total, succeeded, skipped, failed, unavailable: Int
    let attempt: Int?
    var startedAt: String? = nil
    var items: [JobItem]? = nil
    let errorCode, errorMessage: String?
    let transfer: JobTransfer?
    let itemCount: Int?
    let itemsRevision: String?
    let waitingForSession: Bool?
    let firstFailedItem: JobProblem?

    var canCancel: Bool { ["queued", "running"].contains(status) }
    var active: Bool { canCancel || status == "cancelling" }
    var done: Int { succeeded + skipped + failed + unavailable }
    var label: String {
        ["queued": "排队中", "running": "下载中", "cancelling": "正在取消", "succeeded": "已完成",
         "partial": "部分完成", "failed": "失败", "cancelled": "已取消", "interrupted": "已中断"][status] ?? "未知状态"
    }
    var qualityLabel: String { DownloadChoice.qualities.first(where: { $0.id == quality })?.title ?? quality.uppercased() }
    var policyLabel: String {
        DownloadChoice.policies.first(where: { $0.id == (existingPolicy ?? "skip") })?.title ?? "跳过已有文件"
    }
    var heading: String {
        if let title = title?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty { return title }
        if let url, let link = URL(string: url) {
            let parts = link.pathComponents.filter { $0 != "/" }
            let selected = URLComponents(url: link, resolvingAgainstBaseURL: false)?.queryItems?
                .first(where: { $0.name == "i" })?.value
            let kind = ["album": "专辑", "song": "歌曲", "playlist": "歌单", "library": "私人歌单",
                        "music-video": "音乐视频"][parts.count > 1 ? parts[1] : ""]
            if let kind, let identifier = selected ?? parts.last, !identifier.isEmpty { return kind + " · " + identifier }
        }
        return "下载任务 · " + String(id.prefix(8))
    }

    private func transferItems(at now: Int64, excluding finished: Set<String> = []) -> [TransferItem] {
        guard active, let value = transfer, value.isFresh(at: now) else { return [] }
        var seen = Set<String>()
        let terminal = finished.union((items ?? []).filter(\.terminal).map(\.sourceId))
        return (value.items ?? []).filter { item in
            !terminal.contains(item.sourceId) && item.isValid && item.progress < 0.99 && seen.insert(item.sourceId).inserted
        }
    }

    func liveProgress(for sourceId: String, at now: Int64) -> TransferItem? {
        transferItems(at: now).first(where: { $0.sourceId == sourceId })
    }

    func progress(at now: Int64, excluding finished: Set<String> = []) -> QueueProgress {
        let fresh = transfer?.isFresh(at: now) == true
        let budget = fresh ? transfer?.totals : nil
        let total = max(self.total, budget?.items ?? 0)
        let done = min(total, self.done)
        let activeItems = transferItems(at: now, excluding: finished)
        let weighted = budget != nil || !activeItems.isEmpty
        var value = Double(done) + activeItems.reduce(0) { $0 + $1.progress }
        if active, let budget, budget.items == total, budget.totalBytes > 0, budget.unknownItems == 0 {
            value = Double(total) * budget.progress
        }
        if active { value = min(value, Double(total) * 0.99) }
        value = max(0, min(Double(total), value))
        let unknown = budget.map { $0.unknownItems > 0 } ??
            activeItems.contains(where: { $0.totalBytes <= 0 && $0.progress == 0 })
        return QueueProgress(total: total, done: done, value: value,
                             known: total > 0 && !unknown && !(active && weighted && !fresh), weighted: weighted)
    }

    func transferAmount(at now: Int64) -> String? {
        guard let transfer, transfer.isFresh(at: now) else { return nil }
        if let budget = transfer.totals, budget.isValid {
            let received = DownloadFormat.bytes(budget.bytes)
            if budget.unknownItems > 0 { return "已下载 \(received) · 总量待确认" }
            return "已下载 \(received) / " + (budget.estimated ? "预计总量 " : "总量 ") +
                DownloadFormat.bytes(budget.totalBytes)
        }
        let items = transferItems(at: now)
        guard !items.isEmpty else { return nil }
        let received = items.reduce(Int64(0)) { $0 + $1.bytes }
        let unknown = items.contains(where: { $0.totalBytes == 0 })
        if unknown { return "当前已接收 \(DownloadFormat.bytes(received)) · 总量待确认" }
        let total = items.reduce(Int64(0)) { $0 + $1.totalBytes }
        return "当前已接收 \(DownloadFormat.bytes(received)) / \(DownloadFormat.bytes(total))"
    }

    func realtimeSpeed(at now: Int64) -> String? {
        guard active, let transfer, transfer.isFresh(at: now), transfer.phase == "downloading" else { return nil }
        return DownloadFormat.bytes(max(0, transfer.bytesPerSecond)) + "/s"
    }

    func phaseLabel(at now: Int64) -> String {
        if status == "queued" { return label }
        if status == "cancelling" { return label }
        guard active else { return label }
        guard let transfer, transfer.isFresh(at: now) else { return "等待传输状态" }
        return DownloadFormat.phase(transfer.phase)
    }
}
struct QueueResult: Decodable {
    let jobs: [QueueEntry]?
    let hasMore: Bool?
}

struct JobItem: Decodable, Identifiable, Equatable {
    let id, sourceId, status: String
    let name, errorCode, errorMessage, firstErrorCode: String?
    var terminal: Bool {
        ["succeeded", "failed", "skipped", "unavailable", "cancelled", "interrupted"].contains(status)
    }

    var title: String {
        if let name = name?.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty { return name }
        return sourceId.isEmpty ? "未命名曲目" : sourceId
    }
    var label: String {
        ["queued": "等待中", "running": "下载中", "succeeded": "已完成", "failed": "失败",
         "skipped": "已跳过", "unavailable": "不可用", "interrupted": "已中断", "cancelled": "已取消"][status]
            ?? "未知状态"
    }
}

struct JobItemsPage: Decodable {
    let items: [JobItem]
    let total: Int
    let revision: String
}

struct DownloadChoice: Identifiable, Equatable {
    let id, title: String

    static let qualities = [
        DownloadChoice(id: "aac-lc", title: "AAC-LC 256kbps"),
        DownloadChoice(id: "alac", title: "ALAC 无损"),
        DownloadChoice(id: "aac", title: "AAC 256kbps"),
        DownloadChoice(id: "atmos", title: "Dolby Atmos")
    ]
    static let policies = [
        DownloadChoice(id: "skip", title: "跳过有效文件（推荐）"),
        DownloadChoice(id: "overwrite", title: "验证后覆盖"),
        DownloadChoice(id: "fail", title: "遇到已有文件即失败")
    ]
    static let nativeQualities = [
        DownloadChoice(id: "alac", title: "ALAC 无损"),
        DownloadChoice(id: "flac", title: "FLAC 无损（由 ALAC 转换）"),
        DownloadChoice(id: "mp3", title: "MP3 · 320 kbps（由 ALAC 转换）"),
        DownloadChoice(id: "aac-lc", title: "AAC-LC"),
        DownloadChoice(id: "atmos", title: "Dolby Atmos")
    ]
    static let allQualities: [DownloadChoice] = {
        var seen = Set<String>()
        return (qualities + nativeQualities).filter { seen.insert($0.id).inserted }
    }()
}

struct CreateJobRequest: Encodable, Equatable {
    let urls: [String]
    let titles: [String]?
    let quality, existingPolicy: String

    enum CodingKeys: String, CodingKey {
        case urls, titles, quality, existingPolicy, legacyExistingPolicy = "existing_policy"
    }

    init(urlText: String, quality: String, existingPolicy: String) {
        urls = urlText.components(separatedBy: .newlines)
            .map { SharedMusicLink.validated($0) ?? $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        titles = nil
        self.quality = quality
        self.existingPolicy = existingPolicy
    }

    init(urls: [String], titles: [String]? = nil, quality: String, existingPolicy: String) {
        self.urls = urls
        self.titles = titles
        self.quality = quality
        self.existingPolicy = existingPolicy
    }

    var validationMessage: String? {
        if urls.isEmpty { return "请输入至少一个 Apple Music 链接" }
        if urls.count > 100 { return "最多输入 100 个 Apple Music 链接" }
        if let i = urls.firstIndex(where: { SharedMusicLink.validated($0) == nil }) {
            return "第 \(i + 1) 个链接无效或含有不支持的参数"
        }
        if let titles, titles.count != urls.count { return "任务标题与链接数量不一致" }
        if !DownloadChoice.allQualities.contains(where: { $0.id == quality }) { return "请选择有效音质" }
        if !DownloadChoice.policies.contains(where: { $0.id == existingPolicy }) { return "请选择有效的已有文件策略" }
        return nil
    }

    func verified(_ jobs: [QueueEntry]?) throws -> [QueueEntry] {
        guard let jobs, jobs.count == urls.count, Set(jobs.map(\.id)).count == urls.count,
              zip(jobs, urls).allSatisfy({ pair in !pair.0.id.isEmpty && pair.0.url == pair.1 }) else {
            throw ProbeError("回执不完整，请先刷新任务列表，避免重复提交")
        }
        return jobs
    }

    // main sends the old spelling alongside the canonical v1 field so a rolled
    // back backend keeps accepting requests from this experimental client.
    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(urls, forKey: .urls)
        try container.encodeIfPresent(titles, forKey: .titles)
        try container.encode(quality, forKey: .quality)
        try container.encode(existingPolicy, forKey: .existingPolicy)
        try container.encode(existingPolicy, forKey: .legacyExistingPolicy)
    }
}

struct Capabilities: Decodable, Equatable {
    struct Queue: Decodable, Equatable {
        let state: String
        let errorCode: String?
    }
    struct Quality: Decodable, Equatable {
        let available: Bool
        let reason, action: String?
    }
    let queue: Queue?
    let qualities: [String: Quality]?
    let jobExecutorConfigured: Bool?
}

struct DownloadResolution: Decodable, Equatable {
    let schemaVersion: Int?
    let url: String
    let sourceStorefront, targetStorefront: String?
    let converted: Bool?
}

struct AuthPrompt: Decodable {
    struct Choice: Decodable, Identifiable {
        let id, label: String
        let enabled: Bool
        let unsupported, role: Int
    }
    struct Field: Decodable, Identifiable {
        let id, label: String
        let type, minBytes, maxBytes: Int
        let digitsOnly, required: Bool
        func accepts(_ input: String) -> Bool {
            if input.isEmpty { return !required }
            return type != 6 && input.utf8.count >= minBytes && input.utf8.count <= maxBytes &&
                (!digitsOnly || input.utf8.allSatisfy { (48...57).contains($0) })
        }
    }
    let protocolVersion, kind, unsupported: Int
    let scope, attemptId, requestId, title, message: String
    let buttons: [Choice]?
    let fields: [Field]?
    var identity: String { [scope, attemptId, requestId].joined(separator: ":") }
    var supported: Bool {
        protocolVersion == 1 && unsupported == 0 && kind != 6 &&
        !(fields ?? []).contains { $0.type == 6 && $0.required }
    }
    func answer(_ button: Choice, input: [String: String]) throws -> Data {
        guard supported, button.enabled, button.unsupported == 0 else { throw ProbeError("不支持此操作") }
        var values = [[String: String]]()
        if button.role != 3 {
            for field in fields ?? [] {
                let value = input[field.id] ?? ""
                guard field.accepts(value) else { throw ProbeError("请检查输入格式") }
                if !value.isEmpty { values.append(["fieldId": field.id, "value": value]) }
            }
        }
        return try JSONSerialization.data(withJSONObject: [
            "protocolVersion": protocolVersion, "scope": scope, "attemptId": attemptId,
            "requestId": requestId, "disposition": 1, "buttonId": button.id, "values": values
        ] as [String: Any])
    }
}
struct PromptResult: Decodable { let interaction: AuthPrompt? }

enum AccountAction {
    case login(String, String), verify(String), signOut, cancel, recheck, answer(Data)
    var route: String {
        switch self {
        case .login: "login"
        case .verify: "two-factor"
        case .signOut: "sign-out"
        case .cancel: "cancel-login"
        case .recheck: "recheck"
        case .answer: "interaction"
        }
    }
    func body() throws -> Data {
        switch self {
        case let .login(name, password):
            let email = name.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !email.isEmpty, email.utf8.count <= 512, !password.isEmpty, password.utf8.count <= 4096
            else { throw ProbeError("请检查账号和密码") }
            return try JSONEncoder().encode(["appleEmail": email, "applePassword": password])
        case let .verify(code):
            guard code.utf8.count == 6, code.utf8.allSatisfy({ (48...57).contains($0) })
            else { throw ProbeError("请输入六位数字") }
            return try JSONEncoder().encode(["code": code])
        case let .answer(data): return data
        default: return Data("{}".utf8)
        }
    }
}

// One process, one ephemeral session. Only these typed operations can reach the loopback service.
final class DesktopAPI {
    @MainActor lazy var hints = CatalogPrefetch()
    private let session: URLSession
    private let port: UInt16
    private let key: String

    init(session: URLSession, port: UInt16, key: String) {
        self.session = session
        self.port = port
        self.key = key
    }

    private func send<T: Decodable>(_ path: String, query: [URLQueryItem] = [],
                                    body: Data? = nil, method: String? = nil, cacheKey: String? = nil,
                                    invalidRequest: String? = nil, timeout: TimeInterval = 25, emptyResponse: T? = nil, refresh: Bool = false, retryCatalog: Bool = true) async throws -> T {
        var parts = URLComponents()
        parts.scheme = "http"
        parts.host = "127.0.0.1"
        parts.port = Int(port)
        parts.path = path
        if !query.isEmpty {
            parts.queryItems = query
            parts.percentEncodedQuery = parts.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        }
        guard let url = parts.url else { throw ProbeError("请求格式无效") }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: timeout)
        request.setValue("Bearer " + key, forHTTPHeaderField: "Authorization")
        request.httpMethod = method ?? (body == nil ? "GET" : "POST")
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = body
        }
        let revision = cacheKey == nil ? 0 : await BrowseCache.shared.catalogGeneration
        if !refresh, let cacheKey, let cached = await BrowseCache.shared.read(cacheKey, age: 300),
           let value = try? JSONDecoder().decode(T.self, from: cached) { return value }
        let (data, response) = try await session.data(for: request)
        try Task.checkCancellation()
        guard data.count <= 8 << 20, let http = response as? HTTPURLResponse else {
            throw ProbeError("本地服务返回内容异常")
        }
        guard (200...299).contains(http.statusCode) else {
            if let failure = try? JSONDecoder().decode(Failure.self, from: data) {
                switch failure.error.code {
                case "native_runtime_unavailable" where retryCatalog && request.httpMethod == "GET" && path.hasPrefix("/api/v1/catalog/"):
                    for _ in 0..<12 {
                        try await Task.sleep(for: .milliseconds(500))
                        guard let snapshot: Snapshot = try? await send("/api/native/state", timeout: 2, retryCatalog: false),
                              snapshot.runtime.phase == "ready" else { continue }
                        try Task.checkCancellation()
                        return try await send(path, query: query, cacheKey: cacheKey, timeout: timeout,
                                              refresh: true, retryCatalog: false)
                    }
                    throw ProbeError("音乐服务正在恢复，请稍后刷新")
                case "native_runtime_isolated": throw ProbeError("当前运行包仅支持离线模式")
                case "not_found": throw ProbeError("找不到任务或对应文件，请刷新列表")
                case "job_not_retryable": throw ProbeError("任务状态已改变，请刷新后再试")
                case "file_changed": throw ProbeError("文件已被修改，可选择仅删除任务记录")
                case "output_busy": throw ProbeError("下载或文件删除仍在进行，请稍后再试")
            case "file_in_use": throw ProbeError("文件正在使用，请关闭占用文件的应用后重试")
                case "file_access_denied": throw ProbeError("没有删除权限，文件已保留。可选择仅删除任务记录")
            case "job_deleting": throw ProbeError("任务正在删除，请稍后刷新")
            case "file_delete_failed": throw ProbeError("文件删除未完成，请检查访问权限")
                case "job_active": throw ProbeError("请先完成或取消下载任务")
                case "catalog_auth_required", "catalog_auth_invalid":
                    throw ProbeError("资料库暂时无法访问，请在账号与服务中重新验证")
                case "catalog_resource_missing": throw ProbeError("这张歌单已不可用，请刷新列表")
                case "catalog_timeout": throw ProbeError("曲库请求超时，请稍后重试")
                case "native_interaction_rejected": throw ProbeError("验证请求已过期，请重新确认")
                case "native_playback_unavailable": throw ProbeError("完整播放暂不可用，可尝试公开试听")
                case "native_playback_input_invalid": throw ProbeError("歌曲播放信息无效")
                case "playback_superseded": throw ProbeError("播放请求已取消，请重试")
                case "native_playback_segment_failed": throw ProbeError("完整播放分片暂不可用")
                case "browser_region_unavailable": throw ProbeError("未能在下载地区匹配此内容，请检查下载地区和网络")
                case "native_auth_required", "native_session_unverified": throw ProbeError("登录会话尚未验证，请重新登录")
                case "invalid_request":
                    if let invalidRequest { throw ProbeError(invalidRequest) }
                case "service_maintenance": throw ProbeError("本地服务正在维护，请稍后重试")
                default: break
                }
            }
            throw ProbeError("请求未完成（HTTP \(http.statusCode)），请刷新后重试")
        }
        if http.statusCode == 204, let empty = emptyResponse { return empty }
        let result = try JSONDecoder().decode(T.self, from: data)
        if let cacheKey { await BrowseCache.shared.saveResponse(data, key: cacheKey, generation: revision) }
        return result
    }

    private struct Failure: Decodable {
        struct Reason: Decodable { let code: String }
        let error: Reason
    }
    private struct Accepted: Decodable { let accepted: Bool }
    func account(_ action: AccountAction) async throws -> Snapshot.Session? {
        let path = "/api/native/" + action.route
        if case .answer = action {
            let reply: Accepted = try await send(path, body: action.body())
            guard reply.accepted else { throw ProbeError("验证请求未受理") }
            return nil
        }
        let state: Snapshot.Session = try await send(path, body: action.body())
        return state
    }
    func prompt() async throws -> PromptResult { try await send("/api/native/interaction") }

    func preparePlayback(id: String, region: String) async throws -> PlaybackReceipt {
        guard CatalogKind.songs.accepts(id), region.range(of: "^[a-z]{2}$", options: .regularExpression) != nil else {
            throw ProbeError("歌曲播放信息无效")
        }
        return try await send("/api/native/playback", body: try JSONEncoder().encode(["id": id, "region": region]),
                              method: "POST", timeout: 55)
    }

    func stopPlayback() async throws {
        let reply: PlaybackStop = try await send("/api/native/playback", method: "DELETE", timeout: 10)
        guard reply.ok else { throw ProbeError("未能停止完整播放") }
    }

    func playbackChunk(_ path: String) async throws -> Data {
        let pattern = #"^/api/native/playback/[a-f0-9]{32}/(?:init|segment/[0-9]{1,4})\z"#
        guard path.range(of: pattern, options: .regularExpression) != nil,
              let url = URL(string: "http://127.0.0.1:\(port)" + path) else { throw ProbeError("播放分片地址无效") }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 45)
        request.setValue("Bearer " + key, forHTTPHeaderField: "Authorization")
        let (data, response) = try await session.data(for: request)
        try Task.checkCancellation()
        guard let http = response as? HTTPURLResponse, http.statusCode == 200,
              http.value(forHTTPHeaderField: "Content-Type") == "audio/mp4",
              !data.isEmpty, data.count <= 8 << 20 else { throw ProbeError("完整播放分片暂不可用") }
        return data
    }

    func search(_ term: String, region: String, offset: Int = 0, publicCache: Bool = false,
                kind: CatalogKind? = .songs, refresh: Bool = false) async throws -> CatalogResult {
        let text = term.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, text.unicodeScalars.count <= 200, offset >= 0 else {
            throw ProbeError("请输入 1 至 200 个字符")
        }
        return try await send("/api/v1/catalog/search", query: [
            URLQueryItem(name: "region", value: region), URLQueryItem(name: "type", value: kind?.rawValue ?? ""),
            URLQueryItem(name: "term", value: text), URLQueryItem(name: "offset", value: String(offset))
        ], cacheKey: publicCache ? "\(kind?.rawValue ?? "all")/\(region)/\(offset)/\(text)" : nil, refresh: refresh)
    }

    func catalogFeed(_ source: FeedSource, region: String, offset: Int = 0,
                     recommendation: String? = nil, refresh: Bool = false) async throws -> CatalogResult {
        guard region.range(of: #"^[a-z]{2}\z"#, options: .regularExpression) != nil,
              (0...100000).contains(offset),
              source == .home || (offset == 0 && recommendation == nil) else { throw ProbeError("目录参数无效") }
        var query = [URLQueryItem(name: "region", value: region)]
        if source == .home { query.append(URLQueryItem(name: "offset", value: String(offset))) }
        if let recommendation { query.append(URLQueryItem(name: "id", value: recommendation)) }
        let route = recommendation == nil ? source.rawValue : "recommendation"
        return try await send("/api/v1/catalog/" + route, query: query,
                              cacheKey: source == .discover ? "discover/" + region : nil, refresh: refresh)
    }

    func libraryPlaylists(region: String, playlist: String? = nil, offset: Int = 0) async throws -> CatalogResult {
        guard region.range(of: #"^[a-z]{2}\z"#, options: .regularExpression) != nil,
              (0...100000).contains(offset) else { throw ProbeError("资料库参数无效") }
        var query = [URLQueryItem(name: "region", value: region), URLQueryItem(name: "offset", value: String(offset))]
        if let playlist {
            guard PlaylistStore.validID(playlist) else { throw ProbeError("歌单编号无效") }
            query.append(URLQueryItem(name: "id", value: playlist))
        }
        return try await send(playlist == nil ? "/api/v1/catalog/library" : "/api/v1/catalog/library-detail",
                              query: query)
    }

    func artistAlbums(region: String, id: String) async throws -> CatalogResult {
        guard CatalogKind.artists.accepts(id) else { throw ProbeError("歌手信息无效") }
        return try await send("/api/v1/catalog/artist-albums", query: [
            URLQueryItem(name: "region", value: region), URLQueryItem(name: "id", value: id),
            URLQueryItem(name: "offset", value: "0")
        ], cacheKey: "artist-albums/" + region + "/" + id)
    }

    func catalogDetail(_ destination: CatalogDestination, offset: Int = 0, cached: Bool = true) async throws -> CatalogResult {
        let kind = destination.kind
        guard kind.accepts(destination.id), destination.region.range(of: "^[a-z]{2}$", options: .regularExpression) != nil,
              (0...100000).contains(offset) else { throw ProbeError("无效的曲库条目") }
        return try await send("/api/v1/catalog/detail", query: [
            URLQueryItem(name: "region", value: destination.region),
            URLQueryItem(name: "type", value: kind.rawValue),
            URLQueryItem(name: "id", value: destination.id),
            URLQueryItem(name: "offset", value: String(offset))
        ], cacheKey: "detail/\(destination.region)/\(kind.rawValue)/\(destination.id)/\(offset)", refresh: !cached)
    }

    func resolveDownload(_ rawURL: String) async throws -> DownloadResolution {
        guard rawURL.utf8.count <= 2048, let url = URL(string: rawURL),
              url.scheme == "https", url.host == "music.apple.com" else { throw ProbeError("Apple Music 链接无效") }
        let result: DownloadResolution = try await send("/api/v1/browser-download/resolve",
            body: try JSONEncoder().encode(["url": rawURL]), method: "POST",
            invalidRequest: "链接无效或包含不支持的参数", timeout: 20)
        guard result.url.utf8.count <= 2048, let resolved = URL(string: result.url),
              resolved.scheme == "https", resolved.host == "music.apple.com" else { throw ProbeError("下载链接解析失败") }
        return result
    }

    func processingReport() async throws -> ProcessingReport {
        try await send("/api/native/processing", timeout: 3)
    }

    func diagnosticJobs() async throws -> DiagnosticJobs {
        try await send("/api/native/processing", query: [URLQueryItem(name: "scope", value: "jobs")], timeout: 5)
    }

    func preferences(_ options: DownloadOptions? = nil, reset: Bool = false) async throws -> PreferencesReply {
        try await send("/api/v1/settings/download", body: try options.map { try JSONEncoder().encode($0) },
                       method: reset ? "DELETE" : (options == nil ? "GET" : "PUT"))
    }

    func concurrency(_ count: Int? = nil, reset: Bool = false) async throws -> ConcurrencyReply {
        try await send("/api/v1/settings/download-concurrency",
                       body: try count.map { try JSONEncoder().encode(["downloadConcurrency": $0]) },
                       method: reset ? "DELETE" : (count == nil ? "GET" : "PUT"))
    }

    func settingsSnapshot() async throws -> Snapshot { try await send("/api/native/state") }

    func directory(_ path: String) async throws -> DirectoryReply {
        try await send("/api/native/download-directory",
                       body: JSONEncoder().encode(["directory": path]), method: "PUT")
    }

    func motionCover(region: String, id: String, kind: CatalogKind = .songs) async throws -> Data {
        guard region.range(of: "^[a-z]{2}$", options: .regularExpression) != nil,
              kind != .artists, kind != .videos, kind.accepts(id), id.utf8.count <= 128,
              let url = URL(string: "http://127.0.0.1:\(port)/api/native/motion-cover/\(region)/\(kind.rawValue)/\(id)")
        else { throw ProbeError("封面不可用") }
        var request = URLRequest(url: url, timeoutInterval: 18)
        request.setValue("Bearer " + key, forHTTPHeaderField: "Authorization")
        let (data, response) = try await session.data(for: request)
        guard (response as? HTTPURLResponse)?.statusCode == 200, response.mimeType == "video/mp4",
              !data.isEmpty, data.count <= 24 << 20 else { throw ProbeError("无动态封面") }
        return data
    }

    func lyrics(region: String, id: String) async throws -> [LyricLine] {
        guard CatalogKind.songs.accepts(id), region.range(of: #"^[a-z]{2}\z"#, options: .regularExpression) != nil else {
            throw ProbeError("歌曲信息无效")
        }
        let result: LyricsReply = try await send("/api/native/lyrics/" + region + "/" + id,
                                                 timeout: 13, emptyResponse: LyricsReply(lines: []))
        return result.lines
    }

    func history(_ page: HistoryPage) async throws -> QueueResult {
        guard page.offset >= 0 else { throw ProbeError("页码无效") }
        var query = [URLQueryItem(name: "limit", value: "30"), URLQueryItem(name: "summary", value: "true"),
                     URLQueryItem(name: "offset", value: String(page.offset))]
        if page.filter != .all { query.append(URLQueryItem(name: "filter", value: page.filter.rawValue)) }
        return try await send("/api/v1/jobs", query: query)
    }

    func activeJobs() async throws -> QueueResult {
        try await send("/api/v1/jobs", query: [URLQueryItem(name: "active", value: "true"),
            URLQueryItem(name: "limit", value: "100"), URLQueryItem(name: "summary", value: "true")])
    }

    func job(_ id: String) async throws -> QueueEntry {
        try await send("/api/v1/jobs/" + checkedJobID(id))
    }

    func location(_ id: String) async throws -> JobLocation {
        try await send("/api/native/jobs/" + checkedJobID(id) + "/location")
    }

    func retryTargets() async throws -> [RetryTarget] {
        struct Snapshot: Decodable { let targets: [RetryTarget] }
        let snapshot: Snapshot = try await send("/api/v1/jobs", query: [URLQueryItem(name: "retryTargets", value: "true")])
        var seen = Set<String>()
        for target in snapshot.targets {
            guard target.attempt >= 0, seen.insert(try checkedJobID(target.id)).inserted else {
                throw ProbeError("重试列表无效")
            }
        }
        return snapshot.targets
    }

    func retry(_ id: String, attempt: Int? = nil) async throws {
        struct Ticket: Decodable { let id: String }
        let query = attempt.map { [URLQueryItem(name: "failedOnlyAttempt", value: String($0))] } ?? []
        let ticket: Ticket = try await send("/api/v1/jobs/" + checkedJobID(id) + "/retry", query: query, method: "POST")
        guard ticket.id == id else { throw ProbeError("重试回执不匹配") }
    }

    func removeJob(_ id: String, includingFiles: Bool) async throws {
        let path = "/api/v1/jobs/" + (try checkedJobID(id)) + (includingFiles ? "" : "/record")
        let _: Accepted = try await send(path, method: "DELETE", timeout: 60, emptyResponse: Accepted(accepted: true))
    }

    func jobs() async throws -> QueueResult {
        try await send("/api/v1/jobs", query: [URLQueryItem(name: "summary", value: "true")])
    }

    func capabilities() async throws -> Capabilities { try await send("/api/v1/capabilities") }

    func createJobs(_ request: CreateJobRequest) async throws -> QueueResult {
        if let issue = request.validationMessage { throw ProbeError(issue) }
        return try await send("/api/v1/jobs", body: try JSONEncoder().encode(request), method: "POST",
                              invalidRequest: "请检查 Apple Music 链接，或确认音质和已有文件策略有效")
    }

    func jobItems(_ id: String, offset: Int, limit: Int = 50) async throws -> JobItemsPage {
        guard offset >= 0, (1...100).contains(limit) else { throw ProbeError("曲目分页无效") }
        let id = try checkedJobID(id)
        return try await send("/api/v1/jobs/" + id + "/items", query: [
            URLQueryItem(name: "offset", value: String(offset)),
            URLQueryItem(name: "limit", value: String(limit))
        ])
    }

    func cancelJob(_ id: String) async throws -> QueueEntry {
        let id = try checkedJobID(id)
        return try await send("/api/v1/jobs/" + id + "/cancel", body: Data("{}".utf8))
    }

    private func checkedJobID(_ id: String) throws -> String {
        guard !id.isEmpty, id.utf8.count <= 128, id.utf8.allSatisfy({
            (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0) || $0 == 45 || $0 == 95
        }) else { throw ProbeError("任务编号无效") }
        return id
    }
}
