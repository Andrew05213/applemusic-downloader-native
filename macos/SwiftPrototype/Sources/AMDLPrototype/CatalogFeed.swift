import Combine
import Foundation

extension CatalogItem {
    var kind: CatalogKind? {
        guard let kind = CatalogKind(rawValue: type), kind.accepts(id) else { return nil }
        return kind
    }
    var catalogKey: String { type + "/" + id }
}

struct SearchIndex {
    private(set) var best = [CatalogItem]()
    private(set) var groups = [CatalogKind: [CatalogItem]]()
    private(set) var cursors = [CatalogKind: Int]()
    private(set) var combined = false

    var order: [CatalogKind] {
        let kinds: [CatalogKind] = best.first?.kind == .artists
            ? [.artists, .albums, .songs, .playlists, .videos]
            : [.albums, .songs, .artists, .playlists, .videos]
        return kinds.filter { groups[$0]?.isEmpty == false }
    }

    mutating func receive(_ result: CatalogResult, kind: CatalogKind?, offset: Int) {
        if kind == nil {
            self = SearchIndex()
            combined = true
            best = Array((result.bestResults ?? []).filter { $0.kind != nil }.prefix(8))
        }
        for category in kind.map({ [$0] }) ?? CatalogKind.allCases {
            let batch = result.items(category)
            var rows = offset == 0 ? [] : (groups[category] ?? [])
            var seen = Set(rows.map(\.id))
            rows += batch.filter { seen.insert($0.id).inserted }
            groups[category] = rows
            let groupNext = result.groups?.first(where: { $0.type == category.rawValue })?.nextOffset
            let next = groupNext ?? (kind != nil ? result.nextOffset : nil)
            cursors[category] = next.flatMap { $0 > offset && $0 <= 100000 ? $0 : nil }
        }
    }
}

enum FeedSource: String { case home, discover }

struct FeedShelf: Identifiable {
    let id = UUID()
    let title: String
    let layout: String
    var items: [CatalogItem]
    let type: String
    let recommendation: String?
    var next: Int?

    init?(_ group: CatalogResult.Group, offset: Int) {
        type = group.type
        let valid = (group.items ?? []).filter { $0.kind != nil }
        items = valid
        recommendation = group.recommendationId.flatMap {
            $0.range(of: #"^[A-Za-z0-9_-]{1,256}\z"#, options: .regularExpression) == nil ? nil : $0
        }
        next = group.nextOffset.flatMap { $0 > offset && $0 <= 100000 ? $0 : nil }
        guard !items.isEmpty || (recommendation != nil && next != nil) else { return nil }
        let heading = (group.title ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let mixTitles = ["playlists made for you", "made for you", "专属推荐歌单", "專屬推薦歌單", "为你打造的歌单", "為你打造的播放列表"]
        let isMix = group.type == "playlists" && !valid.isEmpty &&
            (valid.allSatisfy { $0.playlistType == "personal-mix" } || mixTitles.contains(heading.lowercased()))
        layout = isMix ? "mix" : (group.layout ?? (group.type == "songs" ? "tracks" : "shelf"))
        if isMix {
            title = "专属推荐歌单"
        } else if heading == "热门推荐", let kind = CatalogKind(rawValue: group.type) {
            title = "热门" + kind.title
        } else if !heading.isEmpty { title = heading }
        else if layout == "featured" { title = "编辑精选" }
        else if layout == "tracks" { title = "新歌" }
        else { title = "新发行与歌单" }
    }
}

@MainActor
final class CatalogFeed: ObservableObject {
    struct Key: Equatable {
        let source: FeedSource
        let region, session: String
    }

    @Published private(set) var shelves = [FeedShelf]()
    @Published private(set) var loading = false
    @Published private(set) var errorText = ""
    @Published private(set) var next: Int?
    @Published private(set) var key: Key?
    private(set) var storefront = ""
    var mixPositions = [UUID: String]()
    private(set) var ready = false
    private var generation = UUID()
    private var failedShelf: UUID?
    private var failedOffset = 0

    func reset() {
        generation = UUID()
        key = nil
        loading = false
        ready = false
        shelves = []
        mixPositions = [:]
        next = nil
        errorText = ""
    }

    func installPreview(_ result: CatalogResult, for key: Key) {
        guard CommandLine.arguments.contains("--smoke") else { return }
        reset()
        self.key = key
        storefront = key.region
        shelves = (result.groups ?? []).compactMap { FeedShelf($0, offset: 0) }
        ready = true
    }

    func load(_ key: Key, api: DesktopAPI, refresh: Bool = false,
              offset: Int = 0, shelf: UUID? = nil) async {
        if offset > 0 && self.key != key { return }
        if self.key != key || refresh {
            reset()
            self.key = key
        } else if offset == 0 && ready { return }
        let group = shelves.first(where: { $0.id == shelf })
        if offset > 0 {
            guard !loading, (shelf == nil ? next : group?.next) == offset,
                  shelf == nil || group?.recommendation != nil else { return }
        }
        let token = UUID()
        generation = token
        loading = true
        errorText = ""
        defer { if generation == token { loading = false } }
        do {
            let result: CatalogResult
            if !refresh, offset == 0, group == nil,
               let prefetched = await api.hints.result(.feed(key.source, key.region)) {
                result = prefetched
            } else {
                result = try await api.catalogFeed(key.source, region: key.region, offset: offset,
                                                   recommendation: group?.recommendation, refresh: refresh)
            }
            guard generation == token, !Task.isCancelled else { return }
            let batch = (result.groups ?? []).compactMap { FeedShelf($0, offset: offset) }
            storefront = result.storefront ?? key.region
            if let shelf, let index = shelves.firstIndex(where: { $0.id == shelf }) {
                shelves[index].next = nil
                var additions = [FeedShelf]()
                for part in batch {
                    if part.recommendation == shelves[index].recommendation && part.type == shelves[index].type {
                        var seen = Set(shelves[index].items.map(\.catalogKey))
                        shelves[index].items += part.items.filter { seen.insert($0.catalogKey).inserted }
                        shelves[index].next = part.next
                    } else { additions.append(part) }
                }
                shelves.insert(contentsOf: additions, at: index + 1)
            } else {
                shelves.append(contentsOf: batch)
                next = result.nextOffset.flatMap { $0 > offset && $0 <= 100000 ? $0 : nil }
            }
            ready = true
        } catch {
            guard generation == token, !Task.isCancelled else { return }
            failedShelf = shelf
            failedOffset = offset
            errorText = (error as? ProbeError)?.message ?? "暂时无法加载，请稍后重试"
        }
    }

    func retry(_ key: Key, api: DesktopAPI) async {
        await load(key, api: api, offset: failedOffset, shelf: failedShelf)
    }
}
