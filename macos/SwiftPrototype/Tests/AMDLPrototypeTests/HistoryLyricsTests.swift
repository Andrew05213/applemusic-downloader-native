import Foundation
import XCTest
@testable import AMDLPrototype

private final class HistoryResponse: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}
    override func startLoading() {
        let url = request.url!
        let body: String
        switch (request.httpMethod ?? "", url.path, url.query ?? "") {
        case ("GET", "/api/native/lyrics/us/1", ""):
            body = #"{"lines":[{"text":"晴天","start":1000,"end":2600,"words":[{"text":"晴","start":1000,"end":1900},{"text":"天","start":1900,"end":2600}]}]}"#
        case ("GET", "/api/native/lyrics/us/2", ""): body = ""
        case ("GET", "/api/v1/jobs", "limit=30&summary=true&offset=30&filter=failed"):
            body = #"{"jobs":[],"hasMore":true}"#
        case ("GET", "/api/v1/jobs", "active=true&limit=100&summary=true"):
            body = #"{"jobs":[],"hasMore":false}"#
        case ("GET", "/api/v1/jobs", "retryTargets=true"):
            body = #"{"targets":[{"id":"a1","attempt":4}]}"#
        case ("POST", "/api/v1/jobs/a1/retry", "failedOnlyAttempt=4"),
             ("POST", "/api/v1/jobs/a1/retry", ""): body = #"{"id":"a1"}"#
        case ("DELETE", "/api/v1/jobs/a1/record", ""), ("DELETE", "/api/v1/jobs/a2", ""): body = ""
        default: client?.urlProtocol(self, didFailWithError: URLError(.unsupportedURL)); return
        }
        let reply = HTTPURLResponse(url: url, statusCode: body.isEmpty ? 204 : 200, httpVersion: nil, headerFields: nil)!
        client?.urlProtocol(self, didReceive: reply, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
}

final class HistoryLyricsTests: XCTestCase {
    private func stub() -> DesktopAPI {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [HistoryResponse.self]
        return DesktopAPI(session: URLSession(configuration: config), port: 4321, key: "test-only")
    }

    func testWordTimingAndNoContent() async throws {
        let api = stub()
        let timed = try await api.lyrics(region: "us", id: "1")
        XCTAssertEqual(timed.first?.words?.last?.start, 1900)
        let empty = try await api.lyrics(region: "us", id: "2")
        XCTAssertTrue(empty.isEmpty)
        do { _ = try await api.lyrics(region: "../", id: "1"); XCTFail() } catch is ProbeError {}
    }

    func testLRCAndPlainText() {
        let lines = LyricLine.parse("[offset:-50]\n[00:04.2][01:02.35] Hello\n[00:01]One")
        XCTAssertEqual(lines.map(\.start), [950, 4150, 62300])
        XCTAssertEqual(lines.map(\.text), ["One", "Hello", "Hello"])
        XCTAssertEqual(LyricLine.parse("A\n\nB").map(\.start), [-1, -1])
        XCTAssertEqual(LyricLine.arranged(LyricLine.sample).filter(\.interlude).count, 1)
    }

    func testHistoryQueryAndBatch() async throws {
        let api = stub()
        let result = try await api.history(HistoryPage(filter: .failed, offset: 30))
        XCTAssertEqual(result.hasMore, true)
        let active = try await api.activeJobs()
        XCTAssertTrue(active.jobs?.isEmpty == true)
        let targets = try await api.retryTargets()
        XCTAssertEqual(targets, [RetryTarget(id: "a1", attempt: 4)])
        try await api.retry("a1", attempt: 4)
        try await api.retry("a1")
    }

    func testRecordOnlyAndFilesHaveSeparateRoutes() async throws {
        let api = stub()
        try await api.removeJob("a1", includingFiles: false)
        try await api.removeJob("a2", includingFiles: true)
        do { try await api.removeJob("../a2", includingFiles: true); XCTFail() } catch is ProbeError {}
    }

    func testLinkCleaningPreservesSong() {
        let raw = "分享 https://music.apple.com/us/album/name/77?i=88&ls=1&ct=test#foo"
        XCTAssertEqual(SharedMusicLink.clean(raw), "https://music.apple.com/us/album/name/77?i=88")
        XCTAssertEqual(SharedMusicLink.destination(raw), CatalogDestination(kind: .songs, id: "88", region: "us"))
        XCTAssertNil(SharedMusicLink.destination("https://example.org/us/song/1"))
    }

    func testPersistentLibraryAndFolderBoundary() throws {
        let profile = ClientProfile(temporary: true)
        try profile.acquire()
        defer { profile.discardTemporary() }
        let url = profile.root.appendingPathComponent("library.json")
        let state = LocalState(files: [], favorites: ["study-2"], history: ["study-2"],
                               queue: ["study-2","study-2"], position: 1, speed: 1.25, volume: 0.4,
                               repeatOne: true, region: "us", stopped: false)
        try state.write(to: url)
        let restored = try LocalState.read(url)
        XCTAssertEqual(restored.queue, state.queue)
        XCTAssertEqual(restored.position, 1)
        XCTAssertEqual(restored.speed, 1.25)
        let location = try JobLocation(directory: profile.root.path, file: url.path).validated()
        XCTAssertEqual(location.file?.lastPathComponent, "library.json")
        XCTAssertThrowsError(try JobLocation(directory: profile.root.path, file: "/etc/hosts").validated())
        try Data("broken".utf8).write(to: url)
        XCTAssertThrowsError(try LocalState.read(url))
    }

    @MainActor
    func testRelaunchRestoresLocalQueueAndPreferencesPaused() async throws {
        let profile = ClientProfile(temporary: true)
        try profile.acquire()
        defer { profile.discardTemporary() }
        let player = Player()
        let library = Library(player: player, folder: profile.root, silent: false)
        library.restore(profile)
        library.toggleFavorite(library.tracks[2])
        library.select(library.tracks[2], list: library.tracks, play: false)
        library.moveUpNext(library.order.entries[5].id)
        library.storefront = "jp"
        player.setSpeed(1.5)
        player.volume = 0.51
        library.saveState()
        player.close()
        let newPlayer = Player()
        let restored = Library(player: newPlayer, folder: profile.root, silent: false)
        restored.restore(profile)
        XCTAssertEqual(restored.favorites, library.favorites)
        XCTAssertEqual(restored.queue, library.queue)
        XCTAssertEqual(restored.order.position, 2)
        XCTAssertEqual(restored.storefront, "jp")
        XCTAssertEqual(newPlayer.speed, 1.5)
        XCTAssertEqual(newPlayer.volume, 0.51)
        XCTAssertFalse(newPlayer.playing)
        newPlayer.close()
    }

    func testBoundedRecovery() {
        var retry = RetryPolicy()
        XCTAssertEqual(retry.next(), 2)
        XCTAssertEqual(retry.next(), 8)
        XCTAssertNil(retry.next())
        retry.reset()
        XCTAssertEqual(retry.next(), 2)
    }
}
