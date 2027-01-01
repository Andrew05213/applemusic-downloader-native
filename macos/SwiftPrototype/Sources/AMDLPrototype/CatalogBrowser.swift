import Foundation
import Combine

enum CatalogKind: String, CaseIterable {
    case songs, albums, artists, playlists, videos = "music-videos"

    var title: String {
        switch self {
        case .songs: "歌曲"
        case .albums: "专辑"
        case .artists: "歌手"
        case .playlists: "歌单"
        case .videos: "音乐视频"
        }
    }

    func accepts(_ id: String) -> Bool {
        let pattern = self == .playlists ? #"^pl\.[a-zA-Z0-9_-]{1,509}\z"# : #"^[1-9][0-9]{0,19}\z"#
        return id.range(of: pattern, options: .regularExpression) != nil
    }
}

struct CatalogDestination: Hashable {
    let kind: CatalogKind
    let id, region: String
}

struct CatalogPage {
    let destination: CatalogDestination
    let resource: CatalogItem
    let latest: CatalogItem?
    let hits: [CatalogItem]
    private(set) var tracks = [CatalogItem]()
    private(set) var albums = [CatalogItem]()
    private(set) var next: Int?

    init(_ destination: CatalogDestination, _ reply: CatalogResult) throws {
        guard let item = reply.resource, item.type == destination.kind.rawValue, item.id == destination.id else {
            throw ProbeError("曲库条目不匹配，请重试")
        }
        self.destination = destination
        resource = item
        let release = reply.artistHome?.latestRelease
        latest = release?.type == "albums" ? release : nil
        hits = Array((reply.artistHome?.topSongs ?? []).filter { $0.type == "songs" }.prefix(9))
        append(reply, offset: 0)
        if destination.kind == .songs && tracks.isEmpty { tracks = [item] }
    }

    func fallbackAlbum(hasPlayableHit: Bool) -> CatalogDestination? {
        guard !hasPlayableHit, destination.kind == .artists, let latest, latest.kind == .albums else { return nil }
        return CatalogDestination(kind: .albums, id: latest.id, region: destination.region)
    }

    static func showsArtist(kind: CatalogKind, release: String, track: String) -> Bool {
        let name = track.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty else { return false }
        return kind == .playlists || (kind == .albums && name != release.trimmingCharacters(in: .whitespacesAndNewlines))
    }

    mutating func append(_ reply: CatalogResult, offset: Int) {
        guard offset == (next ?? 0) else { return }
        if destination.kind == .artists {
            var seen = Set(albums.map(\.id))
            albums += reply.items(.albums).filter { seen.insert($0.id).inserted }
        } else {
            // Playlists may intentionally contain the same song more than once.
            tracks += reply.tracks ?? []
        }
        next = reply.nextOffset.flatMap { $0 > offset && $0 <= 100000 ? $0 : nil }
    }
}

@MainActor
final class CatalogReader: ObservableObject {
    @Published private(set) var page: CatalogPage?
    @Published private(set) var loading = false
    @Published private(set) var issue = ""
    @Published private(set) var target: CatalogDestination?
    private var generation = UUID()
    private var recent = [(page: CatalogPage, date: Date)]()

    func reset() {
        generation = UUID()
        page = nil
        target = nil
        recent.removeAll()
        issue = ""
        loading = false
    }

    func load(_ destination: CatalogDestination, api: DesktopAPI, more: Bool = false, refresh: Bool = false) async {
        let offset: Int
        if more {
            guard !loading, page?.destination == destination, let cursor = page?.next else { return }
            offset = cursor
        } else {
            if !refresh && page?.destination == destination && !loading { return }
            if let previous = page, previous.destination != destination {
                recent.removeAll { $0.page.destination == previous.destination || -$0.date.timeIntervalSinceNow > 300 }
                if previous.tracks.count + previous.albums.count <= 2000 {
                    recent.insert((previous, Date()), at: 0)
                    if recent.count > 6 { recent.removeLast() }
                }
                page = nil
            }
            if !refresh, let index = recent.firstIndex(where: { $0.page.destination == destination && -$0.date.timeIntervalSinceNow <= 300 }) {
                generation = UUID()
                target = destination
                loading = false
                issue = ""
                page = recent.remove(at: index).page
                return
            }
            offset = 0
        }
        let request = UUID()
        generation = request
        target = destination
        loading = true
        issue = ""
        defer { if generation == request { loading = false } }
        do {
            let result: CatalogResult
            if !more, !refresh, let prefetched = await api.hints.result(.detail(destination)) {
                result = prefetched
            } else {
                result = try await api.catalogDetail(destination, offset: offset, cached: !refresh)
            }
            guard !Task.isCancelled, generation == request else { return }
            if more { page?.append(result, offset: offset) }
            else { page = try CatalogPage(destination, result) }
        } catch {
            guard !Task.isCancelled, generation == request else { return }
            issue = (error as? ProbeError)?.message ?? "无法加载曲库，请稍后重试"
        }
    }
}
