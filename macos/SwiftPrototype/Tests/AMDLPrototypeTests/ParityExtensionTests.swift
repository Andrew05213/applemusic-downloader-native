import XCTest
@testable import AMDLPrototype

final class ParityExtensionTests: XCTestCase {
    private func decode<T: Decodable>(_ type: T.Type, _ json: String) throws -> T {
        try JSONDecoder().decode(T.self, from: Data(json.utf8))
    }

    @MainActor
    func testStorefrontFollowAndManualOverride() async throws {
        let api = DesktopAPI(session: .shared, port: 4321, key: "fixture")
        let online = Online(api: api, session: .init(state: "needs_login", region: nil, code: nil))
        let library = Library(player: Player(), folder: FileManager.default.temporaryDirectory, silent: true)
        library.followAccount("ca", online: online)
        XCTAssertEqual(library.storefront, "ca")
        XCTAssertTrue(library.storefrontOptions.contains("ca"))
        library.chooseStorefront("jp", online: online)
        library.followAccount("de", online: online)
        XCTAssertEqual(online.region, "jp")
        library.chooseStorefront(nil, online: online)
        XCTAssertEqual(online.region, "de")
        library.followAccount("unknown", online: online)
        XCTAssertEqual(library.storefront, "us")
    }

    @MainActor
    func testCrossRegionAndLogoutKeepLocalQueue() async throws {
        let library = Library(player: Player(), folder: FileManager.default.temporaryDirectory, silent: true)
        let api = DesktopAPI(session: .shared, port: 4321, key: "fixture")
        let initial = library.queue
        let item = try decode(CatalogItem.self, #"{"id":"23","type":"songs","title":"A","artist":"B"}"#)
        let us = try XCTUnwrap(item.catalogSong(index: 0, region: "us"))
        let jp = try XCTUnwrap(item.catalogSong(index: 0, region: "jp"))
        library.appendToQueue(us, api: api, allowFullPlayback: false)
        library.playNext(jp, api: api, allowFullPlayback: false)
        XCTAssertEqual(library.queue, initial + [us])
        XCTAssertFalse(library.queueNotice.isEmpty)
        library.endOnlineSession()
        XCTAssertEqual(library.queue, initial)
    }

    func testCombinedPageKeepsOtherGroupsAndCursors() throws {
        var search = SearchIndex()
        let start = try decode(CatalogResult.self, """
        {"groups":[{"type":"songs","nextOffset":1,"items":[{"type":"songs","id":"1","title":"A","artist":"X"}]},
        {"type":"albums","nextOffset":10,"items":[{"type":"albums","id":"3","title":"C","artist":"Y"}]}]}
        """)
        search.receive(start, kind: nil, offset: 0)
        let next = try decode(CatalogResult.self, """
        {"groups":[{"type":"songs","items":[{"type":"songs","id":"2","title":"B","artist":"Z"}]}]}
        """)
        search.receive(next, kind: .songs, offset: 1)
        XCTAssertTrue(search.combined)
        XCTAssertEqual(search.groups[.songs]?.map(\.id), ["1","2"])
        XCTAssertNil(search.cursors[.songs])
        XCTAssertEqual(search.cursors[.albums], 10)
    }

    func testPrivateHistoryAndFirstFailure() throws {
        let target = try XCTUnwrap(SharedMusicLink.libraryTarget("https://music.apple.com/ca/library/playlist/p.AB12"))
        XCTAssertEqual(target.region, "ca")
        XCTAssertEqual(target.id, "p.AB12")
        XCTAssertNil(SharedMusicLink.libraryTarget("https://example.org/ca/library/playlist/p.AB12"))
        let failure = try decode(JobItem.self, """
        {"id":"1","sourceId":"2","status":"failed","errorCode":"media_resume_exhausted","firstErrorCode":"metadata_dns_transient"}
        """)
        let note = DownloadFormat.failure(failure)
        XCTAssertTrue(note.contains("DNS") && note.contains("首次失败") && note.contains("上限"))
        XCTAssertTrue(DownloadFormat.failure(code: "media_http_transient", message: "HTTP 429").contains("429"))
    }

    func testTerminalProgressAndNewStart() throws {
        let json = """
        {"id":"j","quality":"alac","status":"running","total":2,"succeeded":1,"failed":0,"unavailable":0,"skipped":0,
        "itemsRevision":"7","startedAt":"old","transfer":{"at":1000,"bytes":9,"bytesPerSecond":2,"phase":"downloading",
        "items":[{"sourceId":"a","phase":"downloading","bytes":9,"processedBytes":9,"totalBytes":10,"progress":0.9}]}}
        """
        let job = try decode(QueueEntry.self, json)
        var history = ProgressHistory()
        history.observe([job], at: 1000)
        let restarted = try decode(QueueEntry.self, json.replacingOccurrences(of: "old", with: "new")
            .replacingOccurrences(of: "0.9", with: "0.2"))
        XCTAssertEqual(history.progress(restarted, at: 1000).value, 1.2, accuracy: 0.001)
        let page = try decode(JobItemsPage.self, #"{"items":[{"id":"1","sourceId":"a","status":"succeeded"}],"total":2,"revision":"7"}"#)
        history.record(page, for: job)
        XCTAssertEqual(history.progress(job, at: 1000).value, 1)
    }

    func testLRUAndCatalogInvalidation() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let cache = BrowseCache(root: root, limit: 1)
        let payload = Data(repeating: 1, count: 400000)
        await cache.insert(payload, for: "cover/a")
        await cache.insert(payload, for: "b")
        _ = await cache.read("cover/a", age: 30)
        await cache.insert(payload, for: "c")
        let removed = await cache.read("b", age: 30)
        XCTAssertNil(removed)
        let old = await cache.catalogGeneration
        try await cache.refreshCatalog()
        await cache.saveResponse(payload, key: "old-response", generation: old)
        let count = await cache.count
        let retained = await cache.read("cover/a", age: 30)
        XCTAssertEqual(count, 1)
        XCTAssertEqual(retained, payload)
    }

    func testDiskEntryBound() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let cache = BrowseCache(root: root, limit: 1)
        for i in 0...2048 { await cache.insert(Data([1]), for: "key-\(i)") }
        let count = await cache.count
        XCTAssertEqual(count, 2048)
        let first = await cache.read("key-0", age: 60)
        XCTAssertNil(first)
    }

    func testLoginAndRuntimeReportsDoNotExportUntrustedText() throws {
        let login = try decode(SessionDiagnostics.self, """
        {"events":[{"stage":"device_login","at":12,"attempt":1,"seq":1,"outcome":"started","traceId":"private-marker"},
        {"stage":"private-marker","at":13,"outcome":"failed","code":"private-marker"}]}
        """)
        var timeline = SessionTimeline()
        timeline.observe(login)
        timeline.observe(login)
        XCTAssertEqual(timeline.steps.count, 2)
        let runtime = try decode(Snapshot.Runtime.self, """
        {"phase":"failed","stage":"runtime_boot","guestBootEvent":"service_exited","processExitCode":9,"code":"private-marker"}
        """)
        let event = RuntimeReport(runtime)
        XCTAssertEqual(event.guestBootEvent, "service_exited")
        XCTAssertEqual(event.processExitCode, 9)
        let safe = try JSONSerialization.data(withJSONObject: [ReportField.json(event), ReportField.json(timeline.steps)])
        XCTAssertFalse(String(decoding: safe, as: UTF8.self).contains("private-marker"))
    }

    func testTransferMetricsAndRedaction() throws {
        let report = try decode(DiagnosticJobs.self, """
        {"jobs":[{"status":"failed","total":1,"succeeded":0,"failed":1,"skipped":0,"unavailable":0,"items":[
        {"position":4,"status":"failed","sourceId":"private-marker","firstErrorCode":"disk_full",
        "timing":{"requests":4,"queuedRequests":0,"fragments":2,"readMs":7,"queueMs":0,"replyMs":8,"muxWriteMs":3,
        "resumeAttempts":2,"resumes":1,"resumeStatus":206,"http2Resets":1,"resumeOffset":99}}]}]}
        """).summary
        let rows = try XCTUnwrap(report.first?["trackTimings"] as? [[String: Int]])
        XCTAssertEqual(rows.first?["resumeOffset"], 99)
        XCTAssertEqual(rows.first?["position"], 4)
        let data = try JSONSerialization.data(withJSONObject: report)
        XCTAssertFalse(String(decoding: data, as: UTF8.self).contains("private-marker"))
    }
}
