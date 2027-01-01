import Foundation
import XCTest
@testable import AMDLPrototype

final class BrowseHistoryTests: XCTestCase {
    func testPreloadRequiresNetworkAndEnabledCache() {
        var gate = IntentGate()
        let home = CatalogIntent.feed(.home, "us")
        XCTAssertFalse(gate.start(home, connected: false, constrained: false, limit: 1))
        XCTAssertFalse(gate.start(home, connected: true, constrained: true, limit: 1))
        XCTAssertFalse(gate.start(home, connected: true, constrained: false, limit: 0))
        XCTAssertTrue(gate.start(home, connected: true, constrained: false, limit: 1))
    }

    func testFeedAndDetailShareTwoPreloadSlots() {
        var gate = IntentGate()
        let one = CatalogIntent.feed(.discover, "us")
        let two = CatalogIntent.detail(CatalogDestination(kind: .albums, id: "1234", region: "us"))
        let three = CatalogIntent.feed(.discover, "jp")
        XCTAssertEqual(CatalogIntent(page: .discover, region: "us"), one)
        XCTAssertNil(CatalogIntent(page: .downloads, region: "us"))
        XCTAssertTrue(gate.start(one, connected: true, constrained: false, limit: 5))
        XCTAssertFalse(gate.start(one, connected: true, constrained: false, limit: 5))
        XCTAssertTrue(gate.start(two, connected: true, constrained: false, limit: 5))
        XCTAssertFalse(gate.start(three, connected: true, constrained: false, limit: 5))
        gate.finish(two)
        XCTAssertTrue(gate.start(three, connected: true, constrained: false, limit: 5))
    }

    func testReleaseCreditsKeepGuestsAndPlaylistArtists() {
        XCTAssertFalse(CatalogPage.showsArtist(kind: .albums, release: "A", track: " A "))
        XCTAssertTrue(CatalogPage.showsArtist(kind: .albums, release: "A", track: "A & B"))
        XCTAssertTrue(CatalogPage.showsArtist(kind: .playlists, release: "A", track: "A"))
        XCTAssertFalse(CatalogPage.showsArtist(kind: .playlists, release: "A", track: " "))
    }

    func testPublicJobTitleSurvivesReopenAndRespectsCacheControls() throws {
        let suite = "AMDL.tests." + UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let cache = JobTitleCache(defaults: defaults)
        let album = "https://music.apple.com/us/album/example/123456789"
        let privateList = "https://music.apple.com/us/library/playlist/p.abc"
        cache.save("Private", url: privateList)
        XCTAssertNil(cache.title(privateList))
        cache.save(" Album ", url: album + "?ls=1")
        XCTAssertEqual(JobTitleCache(defaults: defaults).title(album), "Album")
        XCTAssertNil(cache.title(album + "?i=987654321"))
        XCTAssertNil(cache.title(album.replacingOccurrences(of: "/us/", with: "/jp/")))
        cache.remove(album)
        XCTAssertNil(cache.title(album))
        cache.save("New", url: album)
        cache.clear()
        XCTAssertNil(cache.title(album))
        defaults.set(0, forKey: BrowseCache.key)
        cache.save("Disabled", url: album)
        defaults.set(5, forKey: BrowseCache.key)
        XCTAssertNil(cache.title(album))
    }

    func testQueueCountsAndFreshReceivedAmount() throws {
        let data = Data("""
        {"id":"job","quality":"alac","status":"running","total":6,"succeeded":2,
         "skipped":1,"failed":1,"unavailable":1,
         "transfer":{"bytes":4096,"at":10000,"bytesPerSecond":2048,"phase":"downloading"}}
        """.utf8)
        let job = try JSONDecoder().decode(QueueEntry.self, from: data)
        XCTAssertEqual(job.counts, "6 首 · 成功 2 · 失败 1 · 跳过 1 · 不可用 1")
        XCTAssertEqual(job.received(at: 11000), "本次已接收 " + DownloadFormat.bytes(4096))
        XCTAssertNil(job.received(at: 14001))
        XCTAssertNil(job.realtimeSpeed(at: 14001))
    }
}
