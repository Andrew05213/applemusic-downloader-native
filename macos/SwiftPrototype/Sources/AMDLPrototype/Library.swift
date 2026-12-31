import AppKit
import SwiftUI
import UniformTypeIdentifiers
import AVFoundation

enum SectionID: String, CaseIterable {
    case home = "主页", discover = "新发现", music = "本地音乐", favorites = "我的收藏", history = "最近播放", service = "设置与状态"
    case playlists = "我的歌单", queue = "播放队列"
    case account = "账号与服务", search = "搜索", downloads = "下载任务"
    var icon: String {
        switch self {
        case .home: "house"
        case .music: "music.note"
        case .discover: "square.grid.2x2"
        case .playlists: "music.note.list"
        case .queue: "list.bullet"
        case .favorites: "heart"
        case .history: "clock"
        case .service: "gearshape"
        case .account: "person.crop.circle"
        case .search: "magnifyingglass"
        case .downloads: "arrow.down.circle"
        }
    }
}

struct Song: Identifiable, Equatable {
    let id: URL
    let title: String
    let style: String
    let cover: Int
    let local: Bool
    let duration: Double
    var artist: String? = nil
    var image: URL? = nil
    var catalogID: String? = nil
    var catalogRegion: String? = nil
    var authorizedTrack: AuthorizedTrack? = nil
    var isPreview: Bool { authorizedTrack == nil && !id.isFileURL }
    var credit: String {
        if authorizedTrack != nil {
            let performer = artist?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return performer.isEmpty ? "完整播放" : performer + " · 完整播放"
        }
        return isPreview ? (artist ?? "") + " · 试听" : (local ? "本地文件" : "林间回声")
    }

    func transportCredit(mode: String) -> String {
        guard let authorizedTrack else { return credit }
        let performer = artist?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return performer.isEmpty ? mode : performer + " · " + mode
    }

    static func studies(at folder: URL) -> [Song] {
        let names = ["第一束光", "在海风里", "夏至 · Solstice", "逆光航线", "橙色地平线", "余晖"]
        let styles = ["氛围电子", "轻电子", "氛围音乐", "电子乐", "极简音乐", "轻音乐"]
        return names.indices.map { index in
            let dir = folder.appendingPathComponent("study-\(index)")
            let duration = (try? AudioFixture(directory: dir).duration) ?? 0
            return Song(id: dir, title: names[index], style: styles[index],
                        cover: index, local: false, duration: duration)
        }
    }
}

extension CatalogItem {
    func catalogSong(index: Int, region: String) -> Song? {
        guard type == "songs", CatalogKind.songs.accepts(id),
              (unavailableReason ?? "").isEmpty,
              region.range(of: #"^[a-z]{2}\z"#, options: .regularExpression) != nil else { return nil }
        let identity = link ?? URL(string: "amdl-catalog://song/\(region)/\(id)")!
        return Song(id: identity, title: title, style: albumTitle ?? "Apple Music", cover: index % 5,
                    local: false, duration: Double(duration ?? 0) / 1000, artist: artist, image: image,
                    catalogID: id, catalogRegion: region,
                    authorizedTrack: AuthorizedTrack(id: id, region: region, preview: clip))
    }
}

struct CatalogPlaylistPlan {
    var songs: [Song]
    var start: Int
}

enum CatalogPlaylistBuilder {
    static func ordered(_ items: [CatalogItem], startingAt: Int? = nil, region: String,
                        allowFullPlayback: Bool) -> CatalogPlaylistPlan {
        var songs = [Song]()
        var start = 0
        let requested = startingAt ?? 0
        for (index, item) in items.enumerated() {
            guard let song = item.catalogSong(index: index, region: region),
                  allowFullPlayback || item.clip != nil else { continue }
            if index == requested { start = songs.count }
            songs.append(song)
        }
        return CatalogPlaylistPlan(songs: songs, start: songs.isEmpty ? 0 : min(start, songs.count - 1))
    }
}

@MainActor
final class Library: ObservableObject {
    struct Visit: Equatable {
        let page: SectionID
        var detail: CatalogDestination? = nil
        var playlistID: String? = nil
    }
    @Published private(set) var location = Visit(page: .home)
    @Published private(set) var back = [Visit]()
    @Published private(set) var forward = [Visit]()
    var page: SectionID {
        get { location.page }
        set { visit(Visit(page: newValue)) }
    }

    private func visit(_ next: Visit) {
        guard location != next else { return }
        back.append(location)
        forward.removeAll()
        location = next
        query = ""
    }

    func openPlaylist(_ id: String) {
        guard PlaylistStore.validID(id) else { return }
        visit(Visit(page: .playlists, playlistID: id))
    }

    func forgetPlaylists() {
        if location.playlistID != nil { location = Visit(page: .playlists) }
        back.removeAll { $0.playlistID != nil }
        forward.removeAll { $0.playlistID != nil }
    }

    func openCatalog(_ kind: CatalogKind, id: String, region: String? = nil) {
        guard kind.accepts(id) else { return }
        let source: SectionID = [.home, .discover, .playlists].contains(page) ? page : .search
        visit(Visit(page: source, detail: CatalogDestination(kind: kind, id: id,
                    region: region ?? location.detail?.region ?? storefront)))
    }

    @Published var expanded = false
    @Published var sidebar = true
    @Published var searchTerm = ""
    @Published var storefront = "us" {
        didSet {
            guard oldValue != storefront else { return }
            if let current = location.detail {
                location.detail = CatalogDestination(kind: current.kind, id: current.id, region: storefront)
            }
            back.removeAll { $0.detail != nil }
            forward.removeAll { $0.detail != nil }
        }
    }

    func navigate(_ previous: Bool) {
        if previous, let dest = back.popLast() {
            forward.append(location)
            location = dest
        } else if !previous, let dest = forward.popLast() {
            back.append(location)
            location = dest
        } else { return }
        query = ""
    }
    @Published var query = ""
    @Published var tracks: [Song]
    @Published var current: Song
    @Published var favorites = Set<URL>()
    @Published var history = [Song]()
    @Published var dark: Bool? = CommandLine.arguments.contains("--smoke") ? nil : UserDefaults.standard.object(forKey: "dark") as? Bool {
        didSet {
            if !silent { UserDefaults.standard.set(dark, forKey: "dark") }
        }
    }
    @Published var repeatOne = false
    @Published var importNotice = ""
    @Published private(set) var queue = [Song]()
    private let player: Player
    private let silent: Bool
    private var catalogAPI: DesktopAPI?
    private var allowAuthorizedPlayback = false
    private var queuePosition = 0

    init(player: Player, folder: URL, silent: Bool) {
        let songs = Song.studies(at: folder)
        self.player = player
        self.silent = silent
        tracks = songs
        current = songs[0]
        queue = songs
        queuePosition = 0
    }

    var visible: [Song] {
        let candidates: [Song]
        switch page {
        case .favorites: candidates = tracks.filter { favorites.contains($0.id) }
        case .history: candidates = history
        case .queue: candidates = queue
        case .music: candidates = tracks.filter { !$0.local }
        default: candidates = tracks
        }
        let search = query.trimmingCharacters(in: .whitespacesAndNewlines)
        return candidates.filter { search.isEmpty || $0.title.localizedCaseInsensitiveContains(search)
            || $0.style.localizedCaseInsensitiveContains(search) }
    }

    func toggleFavorite(_ song: Song) {
        if !favorites.insert(song.id).inserted { favorites.remove(song.id) }
    }

    func select(_ song: Song, list: [Song], play: Bool = true) {
        catalogAPI = nil
        allowAuthorizedPlayback = false
        loadSelection(song, list: list, play: play, at: list.firstIndex(of: song) ?? 0)
    }

    func playCatalog(_ items: [CatalogItem], startingAt: Int? = nil, region: String,
                     api: DesktopAPI, allowFullPlayback: Bool, shuffled: Bool = false) {
        var plan = CatalogPlaylistBuilder.ordered(items, startingAt: startingAt, region: region,
                                                  allowFullPlayback: allowFullPlayback)
        guard !plan.songs.isEmpty else { return }
        catalogAPI = api
        allowAuthorizedPlayback = allowFullPlayback
        if shuffled {
            plan.songs.shuffle()
            plan.start = 0
        }
        loadSelection(plan.songs[plan.start], list: plan.songs, play: true, at: plan.start)
    }

    func playNext(_ song: Song, api: DesktopAPI, allowFullPlayback: Bool) {
        catalogAPI = api
        allowAuthorizedPlayback = allowFullPlayback
        guard !queue.isEmpty else {
            queue = [song]
            queuePosition = 0
            return
        }
        queue.insert(song, at: min(queue.count, queuePosition + 1))
    }

    func appendToQueue(_ song: Song, api: DesktopAPI, allowFullPlayback: Bool) {
        catalogAPI = api
        allowAuthorizedPlayback = allowFullPlayback
        queue.append(song)
    }

    private func loadSelection(_ song: Song, list: [Song], play: Bool, at position: Int) {
        if song.authorizedTrack == nil, song.isPreview {
            guard CatalogItem.checked(song.id.absoluteString, as: .preview) != nil else { return }
        }
        current = song
        queue = list
        queuePosition = max(0, min(position, max(0, list.count - 1)))
        if let track = song.authorizedTrack {
            player.loadCatalog(id: track.id, region: track.region, preview: track.preview,
                               api: allowAuthorizedPlayback ? catalogAPI : nil, silent: silent, autoplay: play)
        } else {
            player.load(song.id, silent: silent, file: song.local || song.isPreview, autoplay: play)
        }
    }

    func resume(in list: [Song]) {
        queue = list
        player.play()
    }

    func toggle() {
        if player.failure != nil { loadSelection(current, list: queue, play: true, at: queuePosition) }
        else if player.playing { player.pause() }
        else { player.play() }
    }

    func recordPlay() {
        guard !current.isPreview, current.authorizedTrack == nil || player.mode == "完整播放" else { return }
        history.removeAll { $0.id == current.id }
        history.insert(current, at: 0)
    }

    func move(_ direction: Int, automatic: Bool = false) {
        if automatic && repeatOne { player.play(); return }
        guard !queue.isEmpty else { return }
        let next = min(queue.count - 1, max(0, queuePosition))
        if automatic && next == queue.count - 1 { return }
        let destination = (next + direction + queue.count) % queue.count
        loadSelection(queue[destination], list: queue, play: true, at: destination)
    }

    func openFiles() {
        let panel = NSOpenPanel()
        panel.allowedContentTypes = [.audio]
        panel.allowsMultipleSelection = true
        panel.canChooseDirectories = false
        panel.prompt = "添加到本次播放"
        guard panel.runModal() == .OK else { return }
        let urls = panel.urls
        Task {
            var fresh = [Song]()
            var rejected = 0
            for url in urls {
                if tracks.contains(where: { $0.id == url }) { continue }
                let asset = AVURLAsset(url: url)
                guard let time = try? await asset.load(.duration), time.seconds.isFinite, time.seconds > 0,
                      (try? await asset.load(.isPlayable)) == true else { rejected += 1; continue }
                fresh.append(Song(id: url, title: url.deletingPathExtension().lastPathComponent,
                                  style: url.pathExtension.uppercased(), cover: fresh.count % 5,
                                  local: true, duration: time.seconds))
            }
            if rejected > 0 { importNotice = "\(rejected) 个文件无法播放，已跳过。" }
            guard let first = fresh.first else { return }
            tracks.insert(contentsOf: fresh, at: 0)
            page = .music
            select(first, list: fresh)
        }
    }
}

func clockText(_ seconds: Double) -> String {
    let value = Int(max(0, seconds))
    return String(format: "%d:%02d", value / 60, value % 60)
}
