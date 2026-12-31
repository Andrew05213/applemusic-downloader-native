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
}
