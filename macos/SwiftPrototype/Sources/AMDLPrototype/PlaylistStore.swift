import Foundation
import Combine

struct PlaylistPage {
    var playlistID: String?
    private(set) var resource: CatalogItem?
    private(set) var rows = [CatalogItem]()
    private(set) var next: Int?
    private(set) var loaded = false
    var issue = ""
    var loading = false
    var region = ""

    init(playlistID: String? = nil) { self.playlistID = playlistID }

    mutating func receive(_ result: CatalogResult, offset: Int) throws {
        guard !loaded || next == offset else { return }
        if let id = playlistID {
            if offset == 0 || result.resource != nil {
                guard let item = result.resource, item.type == "library-playlists", item.id == id
                else { throw ProbeError("返回的歌单与所选歌单不匹配") }
                resource = item
            }
            // Keep occurrences and unmatched local tracks in their original positions.
            rows += result.tracks ?? []
        } else {
            var seen = Set(rows.map(\.id))
            for group in result.groups ?? [] where group.type == "library-playlists" {
                rows += (group.items ?? []).filter {
                    $0.type == "library-playlists" && PlaylistStore.validID($0.id) && seen.insert($0.id).inserted
                }
            }
        }
        region = result.storefront ?? region
        next = result.nextOffset.flatMap { $0 > offset && $0 <= 100000 ? $0 : nil }
        loaded = true
        issue = ""
    }
}

@MainActor
final class PlaylistStore: ObservableObject {
    @Published private(set) var list = PlaylistPage()
    @Published private(set) var detail = PlaylistPage()
    @Published private(set) var preview = false
    private var region: String?
    private var listRequest = UUID()
    private var detailRequest = UUID()

    nonisolated static func validID(_ id: String) -> Bool {
        id.range(of: #"^p\.[a-zA-Z0-9_-]{1,510}\z"#, options: .regularExpression) != nil
    }

    func reset() {
        listRequest = UUID()
        detailRequest = UUID()
        list = PlaylistPage()
        detail = PlaylistPage()
        region = nil
        preview = false
    }

    func load(_ online: Online, region: String, id: String? = nil, more: Bool = false,
              refresh: Bool = false) async {
        guard !preview, online.session.state == "authenticated" else { return }
        if self.region != region {
            reset()
            self.region = region
        }
        let isList = id == nil
        var page = isList ? list : detail
        if page.playlistID != id { page = PlaylistPage(playlistID: id) }
        if !refresh && !more && page.loaded { return }
        if more && (page.next == nil || page.loading) { return }
        let offset = more ? (page.next ?? 0) : 0
        let token = UUID()
        page.loading = true
        page.issue = ""
        if isList { listRequest = token; list = page }
        else { detailRequest = token; detail = page }
        do {
            let reply = try await online.api.libraryPlaylists(region: region, playlist: id, offset: offset)
            try Task.checkCancellation()
            var updated = more ? page : PlaylistPage(playlistID: id)
            try updated.receive(reply, offset: offset)
            page = updated
        } catch {
            if !Task.isCancelled {
                page.issue = (error as? ProbeError)?.message ?? "暂时无法读取资料库"
            }
        }
        page.loading = false
        if isList && listRequest == token { list = page }
        if !isList && detailRequest == token { detail = page }
    }

    func installPreview(_ playlists: CatalogResult, tracks: CatalogResult) throws {
        guard CommandLine.arguments.contains("--smoke"), let id = tracks.resource?.id else {
            throw ProbeError("仅限界面验收")
        }
        reset()
        var grid = PlaylistPage()
        var selected = PlaylistPage(playlistID: id)
        try grid.receive(playlists, offset: 0)
        try selected.receive(tracks, offset: 0)
        list = grid
        detail = selected
        preview = true
    }
}
