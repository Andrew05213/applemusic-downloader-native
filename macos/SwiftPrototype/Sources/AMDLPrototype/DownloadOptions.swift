import Foundation
import Combine

struct DownloadOptions: Codable, Equatable {
    var downloadRegion = "", metadataRegion = "", lyricsRegion = "", language = ""
    var saveLyrics = true, embedLyrics = true, lyricsType = "lyrics", lyricsFormat = "lrc"
    var embedCover = true, coverFormat = "jpg", coverSize = "5000x5000"
    var saveArtistCover = false, saveAnimatedArtwork = false, useSongInfoForPlaylist = true
    var alacMax = 192000, mvMax = 2160
    var songFileFormat = "{SongNumer}. {SongName}"
    var folderFormat: String?

    static let songTokens = ["tracknum:02d", "disk", "title", "artist", "album", "album_artist", "year", "song_id"]
    static let folderTokens = ["artist", "album", "year", "id", "codec"]
    static func templateIssue(_ value: String, folder: Bool) -> String? {
        guard !validTemplate(value, folder: folder) else { return nil }
        if value.utf8.count > 256 { return "模板不能超过 256 字节" }
        if value.trimmingCharacters(in: CharacterSet(charactersIn: ". ")).isEmpty { return "请输入有效名称" }
        if !folder && value.lowercased().hasSuffix(".m4a") { return "请去掉文件扩展名" }
        if value.contains("/") || value.contains("\\") { return "请输入单个名称，不能包含路径" }
        let fields = value.replacingOccurrences(of: #"\{[^{}]+\}"#, with: "", options: .regularExpression)
        if fields.contains("{") || fields.contains("}") { return "请检查大括号是否成对" }
        if fields.rangeOfCharacter(from: CharacterSet(charactersIn: "<>:\"|?*").union(.controlCharacters)) != nil {
            return "名称含有禁用字符"
        }
        return "模板含有未知字段，请从菜单插入"
    }

    static func validTemplate(_ value: String, folder: Bool) -> Bool {
        if folder && value.isEmpty { return true }
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard value.utf8.count <= 256, !trimmed.isEmpty,
              !trimmed.allSatisfy({ $0 == "." || $0 == " " }),
              folder || !value.lowercased().hasSuffix(".m4a"),
              value.rangeOfCharacter(from: .controlCharacters) == nil else { return false }
        let tokens = folder ? folderTokens.joined(separator: "|") :
            #"title|artist|album|album_artist|composer|genre|codec|song_id|album_id|artist_id|SongId|SongNumer|SongName|DiscNumber|TrackNumber|Quality|Tag|Codec|(?:disk|year|tracknum)(?::0?[1-9]d)?"#
        let rest = value.replacingOccurrences(of: "\\{(?:" + tokens + ")\\}", with: "", options: .regularExpression)
        return rest.rangeOfCharacter(from: CharacterSet(charactersIn: "/\\<>:\"|?*{}")) == nil
    }
}

struct DownloadPlan: Codable, Equatable {
    var preferences = DownloadOptions()
    var concurrency = 3
    var quality = "alac", existing = "skip"
    var directory: String?
    var validationError: String? {
        if !DownloadOptions.validTemplate(preferences.songFileFormat, folder: false) { return "请检查单曲文件名模板" }
        if !DownloadOptions.validTemplate(preferences.folderFormat ?? "", folder: true) { return "请检查文件夹名称模板" }
        if !(1...8).contains(concurrency) { return "并行数应为 1 到 8" }
        return nil
    }
}

struct PreferencesReply: Decodable {
    let settings, defaults: DownloadOptions
    let overridden: Bool
}
struct ConcurrencyReply: Decodable {
    let downloadConcurrency, defaultDownloadConcurrency: Int
    let overridden: Bool
}
struct DirectoryReply: Decodable { let directory: String }

enum SettingsPage: String, CaseIterable, Identifiable {
    case general = "通用", download = "下载", artwork = "歌词与封面", naming = "文件命名"
    case cache = "缓存", account = "账号与服务", about = "关于"
    var id: String { rawValue }
    var editsPlan: Bool { self == .download || self == .artwork || self == .naming }
}

@MainActor
final class PreferencesStore: ObservableObject {
    nonisolated static let smoke = CommandLine.arguments.contains("--smoke")
    private let defaults: UserDefaults?
    private let storageKey = "downloadPlan.v1"
    @Published var page: SettingsPage? { didSet { secondary = false } }
    @Published var secondary = false
    @Published var showRuntime = false
    @Published var updatePreview: String?
    @Published var draft: DownloadPlan
    @Published private(set) var saved: DownloadPlan
    @Published private(set) var busy = false
    @Published var problem: String?
    @Published var motion: Bool { didSet { defaults?.set(motion, forKey: "motion") } }
    private var factory = DownloadPlan()
    @Published private(set) var connectedAPI: DesktopAPI?
    var dirty: Bool { draft != saved }
    var defaultDirectory: URL {
        if Self.smoke { return FileManager.default.temporaryDirectory.appendingPathComponent("AMDL-Test", isDirectory: true) }
        return URL.downloadsDirectory.appendingPathComponent("AMDL", isDirectory: true)
    }

    init(defaults: UserDefaults? = PreferencesStore.smoke ? nil : .standard) {
        self.defaults = defaults
        motion = defaults?.object(forKey: "motion") as? Bool ?? true
        let prior = defaults?.data(forKey: storageKey).flatMap { try? JSONDecoder().decode(DownloadPlan.self, from: $0) }
        saved = prior ?? DownloadPlan()
        draft = prior ?? DownloadPlan()
    }

    func attach(_ api: DesktopAPI) async throws {
        busy = true
        defer { busy = false }
        let original = try await api.preferences()
        let counts = try await api.concurrency()
        factory.preferences = original.defaults
        factory.concurrency = counts.defaultDownloadConcurrency
        let pending = dirty
        if saved.preferences != original.settings { _ = try await api.preferences(saved.preferences) }
        if saved.concurrency != counts.downloadConcurrency { _ = try await api.concurrency(saved.concurrency) }
        if let path = saved.directory {
            do { _ = try await api.directory(path) }
            catch { problem = "下载位置不可用，请重新选择文件夹" }
        }
        try Task.checkCancellation()
        connectedAPI = api
        if !pending { draft = saved }
    }

    func detach() { connectedAPI = nil }

    func reload() async {
        guard !busy, !dirty, let api = connectedAPI else { return }
        busy = true
        problem = nil
        defer { busy = false }
        do {
            let options = try await api.preferences()
            let counts = try await api.concurrency()
            let state = try await api.settingsSnapshot()
            guard connectedAPI === api, !dirty else { return }
            var plan = saved
            plan.preferences = options.settings
            plan.concurrency = counts.downloadConcurrency
            plan.directory = state.downloadDirectory
            if let error = plan.validationError { throw ProbeError(error) }
            defaults?.set(try JSONEncoder().encode(plan), forKey: storageKey)
            factory.preferences = options.defaults
            factory.concurrency = counts.defaultDownloadConcurrency
            saved = plan
            draft = plan
        } catch { problem = "读取设置失败，已保留原设置" }
    }

    func chooseDirectory(_ path: String) async {
        guard !busy else { return }
        busy = true
        problem = nil
        defer { busy = false }
        do {
            var plan = saved
            if let api = connectedAPI {
                let directory = try await api.directory(path)
                guard api === connectedAPI else { throw ProbeError("服务已停止，请重试") }
                plan.directory = directory.directory
            } else {
                guard FileManager.default.isWritableFile(atPath: path) else { throw ProbeError("下载目录不可写") }
                plan.directory = path
            }
            defaults?.set(try JSONEncoder().encode(plan), forKey: storageKey)
            saved = plan
            draft.directory = plan.directory
        } catch { problem = (error as? ProbeError)?.message ?? "下载位置未保存，请检查权限" }
    }

    func save(reset: Bool = false) async {
        guard !busy else { return }
        var next = reset ? factory : draft
        if reset { next.directory = saved.directory }
        if let issue = next.validationError { problem = issue; return }
        busy = true
        problem = nil
        defer { busy = false }
        do {
            if let api = connectedAPI {
                var changedPrefs = false, changedCount = false
                do {
                    if reset || next.preferences != saved.preferences {
                        let reply = try await api.preferences(reset ? nil : next.preferences, reset: reset)
                        changedPrefs = true
                        next.preferences = reply.settings
                    }
                    if reset || next.concurrency != saved.concurrency {
                        let reply = try await api.concurrency(reset ? nil : next.concurrency, reset: reset)
                        changedCount = true
                        next.concurrency = reply.downloadConcurrency
                    }
                    if let path = next.directory {
                        next.directory = try await api.directory(path).directory
                    }
                    guard api === connectedAPI else { throw ProbeError("服务已停止，请重试") }
                } catch {
                    do {
                        if changedPrefs { _ = try await api.preferences(saved.preferences) }
                        if changedCount { _ = try await api.concurrency(saved.concurrency) }
                    } catch { throw ProbeError("设置未完全还原，请重启本地服务") }
                    throw error
                }
            }
            defaults?.set(try JSONEncoder().encode(next), forKey: storageKey)
            saved = next
            draft = next
        } catch { problem = (error as? ProbeError)?.message ?? "保存失败，请检查目录和模板" }
    }
}
