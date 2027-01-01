import Foundation
import XCTest
@testable import AMDLPrototype

final class CatalogTests: XCTestCase {
    private func decode(_ json: String) throws -> CatalogResult {
        try JSONDecoder().decode(CatalogResult.self, from: Data(json.utf8))
    }

    func testPlaylistKeepsDuplicateTracksAndRejectsStaleCursor() throws {
        let destination = CatalogDestination(kind: .playlists, id: "pl.demo", region: "us")
        let first = try decode("""
        {"resource":{"type":"playlists","id":"pl.demo","title":"Mix","artist":"DJ"},
         "tracks":[{"type":"songs","id":"42","title":"A","artist":"B"}],"nextOffset":1}
        """)
        var page = try CatalogPage(destination, first)
        page.append(first, offset: 2)
        XCTAssertEqual(page.tracks.count, 1)
        page.append(first, offset: 1)
        XCTAssertEqual(page.tracks.map(\.id), ["42", "42"])
        XCTAssertNil(page.next)
    }

    func testArtistHomeAndAlbumPagination() throws {
        let destination = CatalogDestination(kind: .artists, id: "17", region: "us")
        let first = try decode("""
        {"resource":{"type":"artists","id":"17","title":"B","artist":"B"},
         "artistHome":{"latestRelease":{"type":"albums","id":"4","title":"New","artist":"B"},
                       "topSongs":[{"type":"songs","id":"42","title":"A","artist":"B"}]},
         "groups":[{"type":"albums","items":[{"type":"albums","id":"4","title":"New","artist":"B"}]}],
         "nextOffset":1}
        """)
        var page = try CatalogPage(destination, first)
        XCTAssertEqual(page.latest?.title, "New")
        XCTAssertNil(page.fallbackAlbum(hasPlayableHit: true))
        XCTAssertEqual(page.fallbackAlbum(hasPlayableHit: false),
                       CatalogDestination(kind: .albums, id: "4", region: "us"))
        XCTAssertEqual(page.hits.first?.id, "42")
        page.append(try decode("""
        {"groups":[{"type":"albums","items":[{"type":"albums","id":"4","title":"New","artist":"B"},
            {"type":"albums","id":"2","title":"Old","artist":"B"}]}]}
        """), offset: 1)
        XCTAssertEqual(page.albums.map(\.id), ["4", "2"])
        XCTAssertNil(page.next)
    }

    func testIDsAndMismatchedAlbum() throws {
        XCTAssertTrue(CatalogKind.playlists.accepts("pl.A-1_b"))
        XCTAssertFalse(CatalogKind.playlists.accepts("pl.abc/def"))
        XCTAssertFalse(CatalogKind.artists.accepts("123\n"))
        XCTAssertFalse(CatalogKind.albums.accepts("0"))
        let destination = CatalogDestination(kind: .albums, id: "7", region: "us")
        let wrong = try decode(#"{"resource":{"type":"albums","id":"8","title":"New","artist":"B"}}"#)
        XCTAssertThrowsError(try CatalogPage(destination, wrong))
    }

    @MainActor
    func testNavigationAndRegionChange() async {
        let library = Library(player: Player(), folder: FileManager.default.temporaryDirectory, silent: true)
        library.page = .search
        library.searchTerm = "Artist"
        library.openCatalog(.albums, id: "8")
        library.openCatalog(.artists, id: "17")
        library.navigate(true)
        XCTAssertEqual(library.location.detail?.kind, .albums)
        library.navigate(true)
        XCTAssertNil(library.location.detail)
        XCTAssertEqual(library.searchTerm, "Artist")
        library.navigate(false)
        library.storefront = "jp"
        XCTAssertEqual(library.location.detail?.region, "jp")
        XCTAssertTrue(library.forward.isEmpty)
    }

    func testCombinedRankingAndIndependentPages() throws {
        var index = SearchIndex()
        index.receive(try decode("""
        {"bestResults":[{"type":"artists","id":"7","title":"Artist","artist":""}],
         "groups":[{"type":"albums","nextOffset":2,"items":[{"type":"albums","id":"2","title":"Box","artist":"A"}]},
                   {"type":"artists","items":[{"type":"artists","id":"7","title":"Artist","artist":""}]},
                   {"type":"songs","nextOffset":1,"items":[{"type":"songs","id":"3","title":"Song","artist":"A"}]},
                   {"type":"music-videos","items":[{"type":"music-videos","id":"4","title":"Movie","artist":"A"}]}]}
        """), kind: nil, offset: 0)
        XCTAssertEqual(index.order, [.artists, .albums, .songs, .videos])
        XCTAssertEqual(index.cursors[.songs], 1)
        index.receive(try decode("""
        {"groups":[{"type":"songs","nextOffset":1,"items":[{"type":"songs","id":"3","title":"Song","artist":"A"},
                  {"type":"songs","id":"5","title":"B","artist":"A"}]}]}
        """), kind: .songs, offset: 1)
        XCTAssertEqual(index.groups[.songs]?.map(\.id), ["3", "5"])
        XCTAssertNil(index.cursors[.songs])
        XCTAssertEqual(index.cursors[.albums], 2)
        XCTAssertEqual(index.best.first?.id, "7")
    }

    func testEditorialCardsHonorItemKindAndOrder() throws {
        let result = try decode("""
        {"groups":[{"type":"editorial","layout":"featured","title":"精选","items":[
            {"type":"playlists","id":"pl.editor","title":"First","artist":"Editor"},
            {"type":"albums","id":"1","title":"Second","artist":"A"},
            {"type":"songs","id":"invalid","title":"Third","artist":"B"}]}]}
        """)
        let group = try XCTUnwrap(result.groups?.first)
        let shelf = try XCTUnwrap(FeedShelf(group, offset: 0))
        XCTAssertEqual(shelf.items.map(\.catalogKey), ["playlists/pl.editor", "albums/1"])
        XCTAssertEqual(shelf.layout, "featured")
        XCTAssertEqual(shelf.title, "精选")
    }

    func testHomeShelvesAndRecommendationCursor() throws {
        let data = try decode("""
        {"groups":[{"type":"songs","title":"热门推荐","items":[{"type":"songs","id":"3","title":"Song","artist":"A"}]},
            {"type":"playlists","recommendationId":"abc","nextOffset":10,"items":[
              {"type":"playlists","id":"pl.test","playlistType":"personal-mix","artist":"A","title":"Mix"}]}]}
        """)
        let shelves = (data.groups ?? []).compactMap { FeedShelf($0, offset: 0) }
        XCTAssertEqual(shelves.map(\.title), ["热门歌曲", "专属推荐歌单"])
        XCTAssertEqual(shelves.last?.next, 10)
        XCTAssertEqual(shelves.first?.layout, "tracks")
    }

    @MainActor
    func testSongMetadataAndReturnToFeed() async throws {
        let library = Library(player: Player(), folder: FileManager.default.temporaryDirectory, silent: true)
        let reply = try decode("""
        {"resource":{"type":"songs","id":"9","title":"Night","artist":"A","artistId":"12",
                     "albumTitle":"Blue","duration":201000,"contentRating":"explicit"}}
        """)
        XCTAssertEqual(library.page, .home)
        library.page = .discover
        library.openCatalog(.songs, id: "9")
        let route = try XCTUnwrap(library.location.detail)
        let page = try CatalogPage(route, reply)
        XCTAssertEqual(page.tracks.first?.albumTitle, "Blue")
        XCTAssertEqual(page.resource.contentRating, "explicit")
        library.navigate(true)
        XCTAssertNil(library.location.detail)
        XCTAssertEqual(library.page, .discover)
    }
}
