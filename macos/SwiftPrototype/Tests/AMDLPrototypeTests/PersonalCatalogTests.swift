import Foundation
import XCTest
@testable import AMDLPrototype

private final class PersonalStub: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}
    override func startLoading() {
        let url = request.url!
        let json: String
        switch url.path + "?" + (url.query ?? "") {
        case "/api/v1/catalog/library?region=us&offset=0":
            json = #"{"storefront":"jp","groups":[{"type":"library-playlists","items":[{"type":"library-playlists","id":"p.first","title":"First","artist":"Me"}]}],"nextOffset":25}"#
        case "/api/v1/catalog/library?region=us&offset=25":
            json = #"{"storefront":"jp","groups":[{"type":"library-playlists","items":[{"type":"library-playlists","id":"p.first","title":"First","artist":"Me"},{"type":"library-playlists","id":"p.second","title":"Second","artist":"Me"}]}]}"#
        case "/api/v1/catalog/library-detail?region=us&offset=0&id=p.first":
            json = #"{"storefront":"jp","resource":{"type":"library-playlists","id":"p.first","title":"First","artist":"Me","coverPlaylistId":"pl.demo"},"tracks":[{"type":"songs","id":"1","title":"A","artist":"B"}],"nextOffset":1}"#
        case "/api/v1/catalog/library-detail?region=us&offset=1&id=p.first":
            json = #"{"storefront":"jp","tracks":[{"type":"songs","id":"","title":"Local","artist":"B"},{"type":"songs","id":"1","title":"A","artist":"B"}]}"#
        case "/api/v1/catalog/home?region=us&offset=0":
            json = #"{"feed":"personal","storefront":"jp","groups":[{"type":"playlists","title":"Made for You","items":[{"type":"playlists","id":"pl.one","title":"One","artist":"Music"}],"recommendationId":"mix1","nextOffset":1}]}"#
        case "/api/v1/catalog/recommendation?region=us&offset=1&id=mix1":
            json = #"{"feed":"personal","storefront":"jp","groups":[{"type":"playlists","items":[{"type":"playlists","id":"pl.two","title":"Two","artist":"Music"}],"recommendationId":"mix1"}]}"#
        default:
            client?.urlProtocol(self, didFailWithError: URLError(.badURL))
            return
        }
        let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(json.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
}

final class PersonalCatalogTests: XCTestCase {
    @MainActor
    private func makeOnline() -> Online {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [PersonalStub.self]
        let api = DesktopAPI(session: URLSession(configuration: config), port: 4321, key: "test-only")
        return Online(api: api, session: Snapshot.Session(state: "authenticated", region: "us", code: nil))
    }

    @MainActor
    func testSharedLibraryAndLogout() async {
        let online = makeOnline()
        let store = online.playlists
        await store.load(online, region: "us")
        XCTAssertEqual(store.list.region, "jp")
        XCTAssertEqual(store.list.next, 25)
        await store.load(online, region: "us", more: true)
        XCTAssertEqual(store.list.rows.map(\.id), ["p.first", "p.second"])
        XCTAssertNil(store.list.next)
        online.observe(Snapshot.Session(state: "needs_login", region: nil, code: nil))
        await store.load(online, region: "us")
        XCTAssertTrue(store.list.rows.isEmpty)
        XCTAssertFalse(store.list.loaded)
    }

    @MainActor
    func testLibraryTrackPaginationRetainsDuplicatesAndUnavailableRows() async {
        let online = makeOnline()
        let store = online.playlists
        await store.load(online, region: "us", id: "p.first")
        XCTAssertEqual(store.detail.resource?.coverPlaylistId, "pl.demo")
        await store.load(online, region: "us", id: "p.first", more: true)
        XCTAssertEqual(store.detail.rows.map(\.id), ["1", "", "1"])
        XCTAssertNil(store.detail.rows.first(where: { $0.id.isEmpty })?.kind)
        XCTAssertNil(store.detail.next)
    }

    @MainActor
    func testRecommendationPageExtendsSameShelf() async throws {
        let online = makeOnline()
        let key = CatalogFeed.Key(source: .home, region: "us", session: "authenticated/us")
        await online.home.load(key, api: online.api)
        let shelf = try XCTUnwrap(online.home.shelves.first)
        XCTAssertEqual(shelf.layout, "mix")
        await online.home.load(key, api: online.api, offset: 1, shelf: shelf.id)
        XCTAssertEqual(online.home.shelves.count, 1)
        XCTAssertEqual(online.home.shelves.first?.items.map(\.id), ["pl.one", "pl.two"])
        XCTAssertNil(online.home.shelves.first?.next)
        online.close()
        XCTAssertTrue(online.home.shelves.isEmpty)
    }

    @MainActor
    func testPrivateNavigationIsSeparateFromPublicCatalog() async {
        let library = Library(player: Player(), folder: FileManager.default.temporaryDirectory, silent: true)
        library.page = .playlists
        for id in ["pl.test", "p.", "p.test/path", "p.x\n"] { library.openPlaylist(id) }
        XCTAssertNil(library.location.playlistID)
        library.openPlaylist("p.first")
        library.openCatalog(.songs, id: "1")
        library.navigate(true)
        XCTAssertEqual(library.location.playlistID, "p.first")
        library.forgetPlaylists()
        XCTAssertNil(library.location.playlistID)
        XCTAssertFalse(library.back.contains { $0.playlistID != nil })
    }
}
