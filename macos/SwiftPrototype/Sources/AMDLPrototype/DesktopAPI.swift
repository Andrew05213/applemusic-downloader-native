import Foundation

struct CatalogItem: Decodable, Identifiable {
    let id, type, title, artist: String
    let albumTitle, artwork, previewUrl, url: String?
    let duration: Int?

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
    }
    let groups: [Group]?
    let nextOffset: Int?
    var songs: [CatalogItem] {
        (groups ?? []).flatMap { $0.items ?? [] }.filter { $0.type == "songs" && !$0.id.isEmpty }
    }
    var more: Int? { nextOffset ?? groups?.first(where: { $0.type == "songs" })?.nextOffset }
}

struct QueueEntry: Decodable, Identifiable {
    let id, status, quality: String
    let title: String?
    let total, succeeded, skipped, failed, unavailable: Int
    var canCancel: Bool { ["queued", "running"].contains(status) }
    var active: Bool { canCancel || status == "cancelling" }
    var done: Int { succeeded + skipped + failed + unavailable }
    var label: String {
        ["queued": "等待中", "running": "下载中", "cancelling": "取消中", "succeeded": "已完成",
         "partial": "部分完成", "failed": "失败", "cancelled": "已取消", "interrupted": "已中断"][status] ?? "未知状态"
    }
}
struct QueueResult: Decodable { let jobs: [QueueEntry]? }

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
}

struct CreateJobRequest: Encodable, Equatable {
    let urls: [String]
    let quality, existingPolicy: String

    enum CodingKeys: String, CodingKey {
        case urls, quality, existingPolicy, legacyExistingPolicy = "existing_policy"
    }

    init(urlText: String, quality: String, existingPolicy: String) {
        urls = urlText.components(separatedBy: .newlines)
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        self.quality = quality
        self.existingPolicy = existingPolicy
    }

    init(urls: [String], quality: String, existingPolicy: String) {
        self.urls = urls
        self.quality = quality
        self.existingPolicy = existingPolicy
    }

    var validationMessage: String? {
        if urls.isEmpty { return "请输入至少一个 Apple Music 链接" }
        if urls.count > 100 { return "最多输入 100 个 Apple Music 链接" }
        if !DownloadChoice.qualities.contains(where: { $0.id == quality }) { return "请选择有效音质" }
        if !DownloadChoice.policies.contains(where: { $0.id == existingPolicy }) { return "请选择有效的已有文件策略" }
        return nil
    }

    // main sends the old spelling alongside the canonical v1 field so a rolled
    // back backend keeps accepting requests from this experimental client.
    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(urls, forKey: .urls)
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
                                    invalidRequest: String? = nil) async throws -> T {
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
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 25)
        request.setValue("Bearer " + key, forHTTPHeaderField: "Authorization")
        request.httpMethod = method ?? (body == nil ? "GET" : "POST")
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = body
        }
        if let cacheKey, let cached = await BrowseCache.shared.read(cacheKey, age: 300),
           let value = try? JSONDecoder().decode(T.self, from: cached) { return value }
        let (data, response) = try await session.data(for: request)
        try Task.checkCancellation()
        guard data.count <= 8 << 20, let http = response as? HTTPURLResponse else {
            throw ProbeError("本地服务返回内容异常")
        }
        guard (200...299).contains(http.statusCode) else {
            if let failure = try? JSONDecoder().decode(Failure.self, from: data) {
                switch failure.error.code {
                case "native_runtime_isolated": throw ProbeError("当前运行包仅支持离线模式")
                case "job_active": throw ProbeError("请先完成或取消下载任务")
                case "catalog_timeout": throw ProbeError("曲库请求超时，请稍后重试")
                case "native_interaction_rejected": throw ProbeError("验证请求已过期，请重新确认")
                case "invalid_request":
                    if let invalidRequest { throw ProbeError(invalidRequest) }
                case "service_maintenance": throw ProbeError("本地服务正在维护，请稍后重试")
                default: break
                }
            }
            throw ProbeError("请求未完成（HTTP \(http.statusCode)），请刷新后重试")
        }
        let result = try JSONDecoder().decode(T.self, from: data)
        if let cacheKey { await BrowseCache.shared.insert(data, for: cacheKey) }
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

    func search(_ term: String, region: String, offset: Int = 0, publicCache: Bool = false) async throws -> CatalogResult {
        let text = term.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, text.unicodeScalars.count <= 200, offset >= 0 else {
            throw ProbeError("请输入 1 至 200 个字符")
        }
        return try await send("/api/v1/catalog/search", query: [
            URLQueryItem(name: "region", value: region), URLQueryItem(name: "type", value: "songs"),
            URLQueryItem(name: "term", value: text), URLQueryItem(name: "offset", value: String(offset))
        ], cacheKey: publicCache ? "songs/\(region)/\(offset)/\(text)" : nil)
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

    func directory(_ path: String) async throws -> DirectoryReply {
        try await send("/api/native/download-directory",
                       body: JSONEncoder().encode(["directory": path]), method: "PUT")
    }

    func motionCover(region: String, id: String) async throws -> Data {
        guard region.range(of: "^[a-z]{2}$", options: .regularExpression) != nil,
              id.range(of: "^[0-9]{1,20}$", options: .regularExpression) != nil,
              let url = URL(string: "http://127.0.0.1:\(port)/api/native/motion-cover/\(region)/songs/\(id)")
        else { throw ProbeError("封面不可用") }
        var request = URLRequest(url: url, timeoutInterval: 18)
        request.setValue("Bearer " + key, forHTTPHeaderField: "Authorization")
        let (data, response) = try await session.data(for: request)
        guard (response as? HTTPURLResponse)?.statusCode == 200, response.mimeType == "video/mp4",
              !data.isEmpty, data.count <= 24 << 20 else { throw ProbeError("无动态封面") }
        return data
    }

    func jobs() async throws -> QueueResult { try await send("/api/v1/jobs") }

    func capabilities() async throws -> Capabilities { try await send("/api/v1/capabilities") }

    func createJobs(_ request: CreateJobRequest) async throws -> QueueResult {
        if let issue = request.validationMessage { throw ProbeError(issue) }
        return try await send("/api/v1/jobs", body: try JSONEncoder().encode(request), method: "POST",
                              invalidRequest: "请检查 Apple Music 链接，或确认音质和已有文件策略有效")
    }

    func cancelJob(_ id: String) async throws -> QueueEntry {
        guard !id.isEmpty, id.utf8.count <= 128, id.utf8.allSatisfy({
            (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0) || $0 == 45 || $0 == 95
        }) else { throw ProbeError("任务编号无效") }
        return try await send("/api/v1/jobs/" + id + "/cancel", body: Data("{}".utf8))
    }
}
