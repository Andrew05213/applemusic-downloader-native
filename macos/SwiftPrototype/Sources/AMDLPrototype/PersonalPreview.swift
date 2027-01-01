import Foundation

@MainActor
enum PersonalPreview {
    private static func decode(_ value: [String: Any]) throws -> CatalogResult {
        try JSONDecoder().decode(CatalogResult.self, from: JSONSerialization.data(withJSONObject: value))
    }

    static func capture(_ online: Online, _ library: Library, folder: URL) async throws -> [String: Int] {
        guard CommandLine.arguments.contains("--smoke"), online.session.state == "needs_login",
              online.playlists.list.rows.isEmpty, let key = online.home.key else {
            throw ProbeError("模拟资料库需要独立的匿名会话")
        }
        let albums = online.home.shelves.flatMap(\.items).filter { $0.kind == .albums }
        let editorial = online.discovery.shelves.filter { $0.layout == "shelf" }.flatMap(\.items)
        let covers = (editorial + albums).compactMap { $0.image?.absoluteString }
        let tracks = Array((online.reader.page?.tracks ?? []).prefix(8))
        guard !covers.isEmpty, !tracks.isEmpty else { throw ProbeError("缺少公开封面或歌单样本") }
        let rows: [[String: Any]] = tracks.map { song in
            ["type": "songs", "id": song.id, "title": song.title, "artist": song.artist,
             "duration": song.duration ?? 0, "artwork": song.image?.absoluteString ?? "",
             "downloadable": true, "previewUrl": song.clip?.absoluteString ?? "", "url": song.link?.absoluteString ?? ""]
        }
        let names = ["午夜电台", "沿海公路", "周五放送", "公园漫步", "雨天来信", "日落之前", "不插电现场", "回到夏天"]
        let cards: [[String: Any]] = names.enumerated().map { index, name in
            ["id": "p.sample\(index)", "type": "library-playlists", "artist": "我的歌单",
             "url": "https://music.apple.com/us/library/playlist/p.sample\(index)", "downloadable": true,
             "title": name, "trackCount": index == 0 ? rows.count : 12 + index * 7,
             "artwork": covers[index % covers.count]]
        }
        let playlist = try decode(["storefront": "us", "resource": cards[0], "tracks": rows])
        let grid = try decode(["storefront": "us", "groups": [["type": "library-playlists", "items": cards]]])
        let mixes = [("最爱精选", "最近常听的好歌"), ("新歌推荐", "本周值得一听的新作"),
                     ("轻松时刻", "让生活慢下来"), ("活力精选", "给今天加点节奏")]
        let featured: [[String: Any]] = mixes.enumerated().map { index, pair in
            ["id": "pl.sample\(index)", "type": "playlists", "artist": "Apple Music", "title": pair.0,
             "description": pair.1, "playlistType": "personal-mix", "artwork": covers[(index + 8) % covers.count]]
        }
        let works = albums.map {
            ["id": $0.id, "type": "albums", "artist": $0.artist, "title": $0.title, "artwork": $0.artwork ?? ""]
        }
        let groups: [[String: Any]] = [
            ["type": "playlists", "title": "Made for You", "items": featured],
            ["type": "albums", "title": "为你推荐的专辑", "items": works]
        ]
        let personal = try decode(["feed": "personal", "storefront": "us", "groups": groups])
        try online.playlists.installPreview(grid, tracks: playlist)
        defer {
            library.page = .search
            library.dark = false
            library.forgetPlaylists()
            online.playlists.reset()
            online.home.reset()
        }
        library.searchTerm = ""
        library.dark = false
        library.page = .playlists
        try await Task.sleep(nanoseconds: 1_800_000_000)
        try await Capture.save("my-playlists", in: folder)
        library.openPlaylist("p.sample0")
        guard library.location.playlistID == online.playlists.detail.resource?.id else {
            throw ProbeError("选择的私人歌单不匹配")
        }
        library.dark = true
        try await Task.sleep(nanoseconds: 1_500_000_000)
        guard let item = online.playlists.detail.resource, let draft = CatalogDownloadDraft.whole(item),
              SharedMusicLink.isLibrary(draft.targets.first?.url ?? "") else { throw ProbeError("歌单确认窗口数据无效") }
        online.installSmokeCatalogActions()
        defer { online.clearSmokeCatalogActions() }
        try await Capture.save("my-playlist-detail", in: folder)
        online.presentDownload(draft)
        try await Capture.saveSheet("my-playlist-download", in: folder)
        online.clearSmokeCatalogActions()
        try await Task.sleep(for: .milliseconds(400))
        library.navigate(true)
        guard library.location.playlistID == nil, library.page == .playlists else { throw ProbeError("返回歌单失败") }
        online.home.installPreview(personal, for: key)
        library.dark = false
        library.page = .home
        try await Task.sleep(nanoseconds: 1_800_000_000)
        guard online.home.shelves.first?.layout == "mix" else { throw ProbeError("专属推荐样本无效") }
        try await Capture.save("personal-home", in: folder)
        return ["playlists": online.playlists.list.rows.count, "tracks": online.playlists.detail.rows.count,
                "mixes": online.home.shelves[0].items.count]
    }
}
