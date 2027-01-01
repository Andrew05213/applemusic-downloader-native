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
        guard authorizedTrack != nil else { return credit }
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
    struct Visit: Hashable {
        let page: SectionID
        var detail: CatalogDestination? = nil
        var playlistID: String? = nil
    }
    let scrollMemory = ScrollMemory()
    var goingBack = false
    @Published var searchFocus = 0
    var transferSearchFocus = false
    var sidebarSearchFocused = false
    enum ExpansionSource { case artwork, lyrics }
    var expansionSource: ExpansionSource?
    func showPlayer(from source: ExpansionSource) {
        expansionSource = source
        expanded = true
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
        goingBack = false
        scrollMemory.trigger = nil
        back.append(location)
        if back.count > 50 { back.removeFirst() }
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

    @Published var expanded = false {
        didSet {
            if !expanded { lyricsVisible = true }
            if expanded { compactSearch = false }
        }
    }
    let playerActivity = PlayerActivity()
    @Published var lyricsVisible = true
    @Published var compactSearch = false
    @Published var narrow = false
    @Published private var prefersSidebar = true
    var sidebar: Bool {
        get { prefersSidebar && !narrow }
        set {
            guard !narrow else { return }
            prefersSidebar = newValue
            compactSearch = false
            if !silent { UserDefaults.standard.set(!newValue, forKey: "sidebarCollapsed") }
        }
    }
    func focusSearch() {
        expansionSource = nil
        expanded = false
        compactSearch = !sidebar
        searchFocus += 1
    }
    @Published var searchTerm = ""
    @Published private(set) var accountStorefront: String?
    @Published private(set) var selectedStorefront: String?
    @Published var queueNotice = ""
    var storefrontOptions: [String] {
        var values = ["us", "cn", "hk", "tw", "jp", "kr", "gb"]
        for code in [accountStorefront, selectedStorefront].compactMap({ $0 }) where !values.contains(code) {
            values.append(code)
        }
        return values
    }

    static func validRegion(_ raw: String?) -> String? {
        guard let code = raw?.lowercased(), code.utf8.count == 2,
              code.utf8.allSatisfy({ (97...122).contains($0) }) else { return nil }
        return code
    }

    func followAccount(_ code: String?, online: Online) {
        accountStorefront = Self.validRegion(code)
        applyStorefront(online)
    }

    func chooseStorefront(_ code: String?, online: Online?) {
        selectedStorefront = Self.validRegion(code)
        applyStorefront(online)
        scheduleSave()
    }

    private func applyStorefront(_ online: Online?) {
        storefront = selectedStorefront ?? accountStorefront ?? "us"
        guard let online, online.region != storefront else { return }
        online.region = storefront
        if !online.searched.isEmpty {
            online.term = online.searched
            online.search(kind: online.scope)
        }
    }

    @Published var storefront = "us" {
        didSet {
            guard oldValue != storefront else { return }
            scheduleSave()
            if let current = location.detail {
                location.detail = CatalogDestination(kind: current.kind, id: current.id, region: storefront)
            }
            back.removeAll { $0.detail != nil }
            forward.removeAll { $0.detail != nil }
        }
    }

    func navigate(_ previous: Bool) {
        goingBack = previous
        if previous, let dest = back.popLast() {
            scrollMemory.trigger = location.detail
            forward.append(location)
            location = dest
        } else if !previous, let dest = forward.popLast() {
            scrollMemory.trigger = nil
            back.append(location)
            location = dest
        } else { return }
        query = ""
    }
    @Published var query = ""
    @Published var tracks: [Song] { didSet { scheduleSave() } }
    @Published var current: Song
    @Published var favorites = Set<URL>() { didSet { scheduleSave() } }
    @Published var history = [Song]() { didSet { scheduleSave() } }
    @Published var dark: Bool? = CommandLine.arguments.contains("--smoke") ? nil : UserDefaults.standard.object(forKey: "dark") as? Bool {
        didSet {
            if !silent { UserDefaults.standard.set(dark, forKey: "dark") }
        }
    }
    @Published var repeatOne = false { didSet { scheduleSave() } }
    @Published var importNotice = ""
    @Published var transportPanel: TransportPanel?
    @Published private(set) var order: PlaybackOrder { didSet { scheduleSave() } }
    var queue: [Song] { order.entries.map(\.song) }
    var hasSelection: Bool { order.currentID != nil }
    private let player: Player
    private let silent: Bool
    private var catalogAPI: DesktopAPI?
    private var allowAuthorizedPlayback = false

    init(player: Player, folder: URL, silent: Bool, includeStudies: Bool = true) {
        let songs = includeStudies ? Song.studies(at: folder) : []
        self.player = player
        self.silent = silent
        tracks = songs
        current = songs.first ?? Song(id: folder, title: "", style: "", cover: 0, local: true, duration: 0)
        order = PlaybackOrder(songs)
        if !silent { prefersSidebar = !UserDefaults.standard.bool(forKey: "sidebarCollapsed") }
    }

    func installTestAudio(_ folder: URL) {
        guard silent, PreferencesStore.smoke, tracks.isEmpty else { return }
        tracks = Song.studies(at: folder)
        current = tracks[0]
        order = PlaybackOrder(tracks)
    }

    private var stateURL: URL?
    private var pendingSave: Task<Void, Never>?

    func restore(_ profile: ClientProfile) {
        guard !silent else { return }
        do {
            try profile.acquire()
            let url = profile.root.appendingPathComponent("library.json")
            if FileManager.default.fileExists(atPath: url.path) {
                let state = try LocalState.read(url)
                var seen = Set<URL>()
                let imported = state.files.compactMap(\.song).filter { seen.insert($0.id).inserted }
                tracks.insert(contentsOf: imported, at: 0)
                var lookup = [String: Song]()
                for song in tracks { if let key = LocalState.key(song) { lookup[key] = song } }
                favorites = Set(state.favorites.compactMap { lookup[$0]?.id })
                history = state.history.compactMap { lookup[$0] }
                let playable = state.queue.compactMap { lookup[$0] }
                let before = state.queue.prefix(max(0, state.position)).compactMap { lookup[$0] }.count
                order = state.stopped ? PlaybackOrder() : PlaybackOrder(playable, at: before)
                if hasSelection { current = order.entries[order.position].song }
                player.setSpeed(state.speed)
                player.volume = min(1, max(0, state.volume))
                repeatOne = state.repeatOne
                // Empty means automatic. Old profiles only stored the selected region.
                selectedStorefront = Self.validRegion(state.selectedStorefront ?? (state.region == "us" ? "" : state.region))
                storefront = selectedStorefront ?? "us"
            }
            stateURL = url
        } catch {
            importNotice = "未能恢复本地资料库。本次不会覆盖原记录。"
        }
        if hasSelection { loadSelection(current, play: false) }
    }

    func scheduleSave() {
        guard stateURL != nil else { return }
        pendingSave?.cancel()
        pendingSave = Task { [weak self] in
            do { try await Task.sleep(for: .milliseconds(400)) } catch { return }
            self?.saveState()
        }
    }

    func saveState() {
        guard let stateURL else { return }
        let files = tracks.filter { $0.local && $0.id.isFileURL }.map {
            LocalState.FileEntry(url: $0.id, duration: $0.duration, cover: $0.cover)
        }
        let liked = tracks.filter { favorites.contains($0.id) }.compactMap(LocalState.key)
        let state = LocalState(files: files, favorites: liked, history: history.prefix(250).compactMap(LocalState.key),
                               queue: queue.compactMap(LocalState.key),
                               position: queue.prefix(order.position).compactMap(LocalState.key).count,
                               speed: player.speed, volume: player.volume, repeatOne: repeatOne,
                               region: storefront, stopped: !hasSelection, selectedStorefront: selectedStorefront ?? (accountStorefront == nil && storefront != "us" ? storefront : ""))
        do { try state.write(to: stateURL) }
        catch { importNotice = "未能保存本地音乐记录，请检查磁盘空间。" }
    }

    var visible: [Song] {
        let candidates: [Song]
        switch page {
        case .favorites: candidates = tracks.filter { favorites.contains($0.id) }
        case .history: candidates = history
        case .queue: candidates = queue
        case .music: candidates = tracks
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

    func endOnlineSession() {
        if hasSelection && current.catalogRegion != nil {
            stopPlayback()
        } else {
            for entry in order.entries where entry.song.catalogRegion != nil { order.remove(entry.id) }
            catalogAPI = nil
            allowAuthorizedPlayback = false
        }
        history.removeAll { $0.catalogRegion != nil }
        queueNotice = ""
    }

    private func accepts(_ song: Song) -> Bool {
        if let region = song.catalogRegion, let queued = queue.compactMap(\.catalogRegion).first, queued != region {
            queueNotice = "队列正在播放 " + queued.uppercased() + " 区的歌曲。请切换到该地区，或直接播放新地区的歌曲。"
            return false
        }
        return true
    }

    func playNext(_ song: Song, api: DesktopAPI, allowFullPlayback: Bool) {
        guard accepts(song) else { return }
        catalogAPI = api
        allowAuthorizedPlayback = allowFullPlayback
        enqueue(song, next: true)
    }

    func appendToQueue(_ song: Song, api: DesktopAPI, allowFullPlayback: Bool) {
        guard accepts(song) else { return }
        catalogAPI = api
        allowAuthorizedPlayback = allowFullPlayback
        enqueue(song, next: false)
    }

    private func enqueue(_ song: Song, next: Bool) {
        if hasSelection { order.insert(song, next: next) }
        else { loadSelection(song, list: [song], play: false, at: 0) }
    }

    private func loadSelection(_ song: Song, list: [Song]? = nil, play: Bool, at position: Int = 0) {
        if song.authorizedTrack == nil, song.isPreview {
            guard CatalogItem.checked(song.id.absoluteString, as: .preview) != nil else { return }
        }
        current = song
        if let list {
            order = list.indices.contains(position) && list[position] == song
                ? PlaybackOrder(list, at: position) : PlaybackOrder([song])
        }
        if let track = song.authorizedTrack {
            player.loadCatalog(id: track.id, region: track.region, preview: track.preview,
                               api: allowAuthorizedPlayback ? catalogAPI : nil, silent: silent, autoplay: play)
        } else {
            player.load(song.id, silent: silent, file: song.local || song.isPreview, autoplay: play)
        }
    }

    func resume(in list: [Song]) {
        if list != queue, let index = list.firstIndex(of: current) {
            order = PlaybackOrder(list, at: index)
        }
        player.play()
    }

    func toggle() {
        guard hasSelection else { return }
        if player.failure != nil { loadSelection(current, play: true) }
        else if player.playing { player.pause() }
        else { player.play() }
    }

    func recordPlay() {
        guard !current.isPreview, current.authorizedTrack == nil || player.mode == "完整播放" else { return }
        history.removeAll { $0.id == current.id }
        history.insert(current, at: 0)
        if history.count > 250 { history.removeLast(history.count - 250) }
    }

    func move(_ direction: Int, automatic: Bool = false) {
        guard hasSelection else { return }
        if automatic && repeatOne { player.play(); return }
        let target = order.position + direction
        guard order.entries.indices.contains(target) else { return }
        playEntry(order.entries[target].id)
    }

    func playEntry(_ id: UUID) {
        if id == order.currentID { toggle(); return }
        guard let song = order.select(id) else { return }
        loadSelection(song, play: true)
    }

    func moveUpNext(_ id: UUID) { order.promote(id) }
    func removeEntry(_ id: UUID) { order.remove(id) }
    func clearUpcoming() { order.clearUpcoming() }
    func reorder(_ offsets: IndexSet, to destination: Int) { order.move(offsets, to: destination) }

    func stopPlayback() {
        expansionSource = nil
        transportPanel = nil
        expanded = false
        player.stop()
        order = PlaybackOrder()
        catalogAPI = nil
        allowAuthorizedPlayback = false
    }

    func openFiles() {
        let panel = NSOpenPanel()
        panel.allowedContentTypes = [.audio]
        panel.allowsMultipleSelection = true
        panel.canChooseDirectories = false
        panel.prompt = "添加到本地音乐"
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
