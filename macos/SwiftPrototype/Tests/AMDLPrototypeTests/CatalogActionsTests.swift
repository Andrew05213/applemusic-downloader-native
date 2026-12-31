import Foundation
import XCTest
@testable import AMDLPrototype

private final class MainActionStub: URLProtocol {
    static let playbackID = String(repeating: "a", count: 32)
    static let playbackPath = "/api/native/playback/" + playbackID

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}

    override func startLoading() {
        guard let url = request.url, url.host == "127.0.0.1", url.port == 4321,
              request.value(forHTTPHeaderField: "Authorization") == "Bearer test-only" else {
            client?.urlProtocol(self, didFailWithError: URLError(.badURL)); return
        }
        let method = request.httpMethod ?? "GET"
        switch (method, url.path) {
        case ("POST", "/api/native/playback"):
            let stream: [String: Any] = ["mime": "audio/mp4; codecs=\"mp4a.40.2\"", "duration": 4.0,
                                         "timestampOffset": 0.0,
                                         "segments": [["start": 0.0, "duration": 2.0],
                                                      ["start": 2.0, "duration": 2.0]]]
            let receipt: [String: Any] = ["ok": true, "mode": "stream", "streamPath": Self.playbackPath,
                                          "stream": stream]
            sendJSON(receipt)
        case ("DELETE", "/api/native/playback"):
            sendJSON(["ok": true])
        case ("GET", Self.playbackPath + "/init"):
            send(status: 200, type: "audio/mp4", data: Data([1, 2, 3]))
        case ("GET", Self.playbackPath + "/segment/0"):
            send(status: 200, type: "audio/mp4", data: Data([4, 5, 6, 7]))
        case ("GET", "/api/v1/capabilities"):
            let qualities: [String: Any] = ["alac": ["available": true], "flac": ["available": false],
                                            "aac-lc": ["available": true], "atmos": ["available": true],
                                            "mp3": ["available": true]]
            sendJSON(["queue": ["state": "ready"], "jobExecutorConfigured": true,
                      "qualities": qualities] as [String: Any])
        case ("POST", "/api/v1/browser-download/resolve"):
            guard let object = try? JSONSerialization.jsonObject(with: requestBody(request)),
                  let body = object as? [String: Any], let raw = body["url"] as? String else {
                sendJSON(["error": ["code": "invalid_request"]] as [String: Any]); return
            }
            sendJSON(["schemaVersion": 1, "url": raw, "sourceStorefront": "us",
                      "targetStorefront": "us", "converted": false] as [String: Any])
        case ("POST", "/api/v1/jobs"):
            guard let object = try? JSONSerialization.jsonObject(with: requestBody(request)),
                  let body = object as? [String: Any], let urls = body["urls"] as? [String], !urls.isEmpty else {
                sendJSON(["error": ["code": "invalid_request"]] as [String: Any]); return
            }
            let quality = body["quality"] as? String ?? "alac"
            let jobs = urls.enumerated().map { index, raw -> [String: Any] in
                ["id": "job-\(index)", "url": raw, "quality": quality, "status": "queued",
                 "total": 1, "succeeded": 0, "failed": 0, "skipped": 0, "unavailable": 0]
            }
            sendJSON(["jobs": jobs] as [String: Any])
        default:
            client?.urlProtocol(self, didFailWithError: URLError(.unsupportedURL))
        }
    }

    private func requestBody(_ request: URLRequest) -> Data {
        if let body = request.httpBody { return body }
        guard let stream = request.httpBodyStream else { return Data() }
        stream.open()
        defer { stream.close() }
        var result = Data()
        var buffer = [UInt8](repeating: 0, count: 4096)
        while stream.hasBytesAvailable {
            let count = buffer.withUnsafeMutableBytes { raw -> Int in
                guard let base = raw.bindMemory(to: UInt8.self).baseAddress else { return 0 }
                return stream.read(base, maxLength: raw.count)
            }
            if count <= 0 { break }
            result.append(contentsOf: buffer.prefix(count))
        }
        return result
    }

    private func sendJSON(_ value: Any, status: Int = 200) {
        guard let data = try? JSONSerialization.data(withJSONObject: value) else {
            client?.urlProtocol(self, didFailWithError: URLError(.cannotParseResponse)); return
        }
        send(status: status, type: "application/json", data: data)
    }

    private func send(status: Int, type: String, data: Data) {
        guard let url = request.url,
              let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: nil,
                                             headerFields: ["Content-Type": type, "Content-Length": String(data.count)]) else { return }
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: data)
        client?.urlProtocolDidFinishLoading(self)
    }
}

final class CatalogActionsTests: XCTestCase {
    private func api() -> DesktopAPI {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [MainActionStub.self]
        return DesktopAPI(session: URLSession(configuration: config), port: 4321, key: "test-only")
    }

    private func item(_ json: String) throws -> CatalogItem {
        try JSONDecoder().decode(CatalogItem.self, from: Data(json.utf8))
    }

    private func song(_ id: String, title: String, preview: Bool = true) throws -> CatalogItem {
        let previewURL = preview ? #","previewUrl":"https://audio-ssl.itunes.apple.com/preview.m4a""# : ""
        return try item("{\"type\":\"songs\",\"id\":\"\(id)\",\"title\":\"\(title)\",\"artist\":\"Artist\",\"artwork\":\"https://is1.mzstatic.com/a.jpg\",\"url\":\"https://music.apple.com/us/song/\(id)\",\"duration\":201000,\"downloadable\":true\(previewURL)}")
    }

    private func capabilities() throws -> Capabilities {
        try JSONDecoder().decode(Capabilities.self, from: Data(#"{"queue":{"state":"ready"},"jobExecutorConfigured":true,"qualities":{"alac":{"available":true},"flac":{"available":false},"aac-lc":{"available":true},"atmos":{"available":false},"mp3":{"available":true}}}"#.utf8))
    }

    func testAuthorizedPlaybackReceiptAndChunkAPI() async throws {
        let api = api()
        let receipt = try await api.preparePlayback(id: "42", region: "us")
        let descriptor = try AuthorizedStreamDescriptor(receipt)
        XCTAssertEqual(descriptor.path, MainActionStub.playbackPath)
        XCTAssertEqual(descriptor.duration, 4)
        XCTAssertEqual(descriptor.segments.count, 2)
        let playlist = String(decoding: descriptor.playlist, as: UTF8.self)
        XCTAssertTrue(playlist.contains("#EXT-X-MAP:URI=\"init.mp4\""))
        XCTAssertTrue(playlist.contains("segment-1.m4s"))
        let initData = try await api.playbackChunk(descriptor.path + "/init")
        let segment = try await api.playbackChunk(descriptor.path + "/segment/0")
        XCTAssertEqual(initData, Data([1, 2, 3]))
        XCTAssertEqual(segment, Data([4, 5, 6, 7]))
        try await api.stopPlayback()
        do {
            _ = try await api.playbackChunk("/api/native/playback/../secret")
            XCTFail("Unsafe playback path")
        } catch { XCTAssertTrue(error is ProbeError) }
    }

    func testRejectsInvalidAuthorizedStreams() throws {
        let base = #"{"ok":true,"mode":"stream","streamPath":"/api/native/playback/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","stream":{"mime":"audio/mp4; codecs=\"mp4a.40.2\"","duration":4,"timestampOffset":0,"segments":[{"start":0,"duration":2},{"start":2,"duration":2}]}}"#
        XCTAssertNoThrow(try AuthorizedStreamDescriptor(JSONDecoder().decode(PlaybackReceipt.self, from: Data(base.utf8))))
        for bad in [
            base.replacingOccurrences(of: MainActionStub.playbackID, with: "../escape"),
            base.replacingOccurrences(of: "mp4a.40.2", with: "opus"),
            base.replacingOccurrences(of: "\"start\":2", with: "\"start\":2.5")
        ] {
            let receipt = try JSONDecoder().decode(PlaybackReceipt.self, from: Data(bad.utf8))
            XCTAssertThrowsError(try AuthorizedStreamDescriptor(receipt))
        }
    }

    func testCatalogPlaylistAndQueueOperations() throws {
        let first = try song("1", title: "First")
        let noPreview = try song("2", title: "No preview", preview: false)
        let third = try song("3", title: "Third")
        let list = [first, noPreview, third, first]
        let fallback = CatalogPlaylistBuilder.ordered(list, startingAt: 2, region: "us", allowFullPlayback: false)
        XCTAssertEqual(fallback.songs.compactMap(\.catalogID), ["1", "3", "1"])
        XCTAssertEqual(fallback.start, 1)
        let full = CatalogPlaylistBuilder.ordered(list, startingAt: 1, region: "us", allowFullPlayback: true)
        XCTAssertEqual(full.songs.compactMap(\.catalogID), ["1", "2", "3", "1"])
        XCTAssertEqual(full.start, 1)
        let authorized = try XCTUnwrap(first.catalogSong(index: 0, region: "us"))
        XCTAssertFalse(authorized.isPreview)
        XCTAssertEqual(authorized.authorizedTrack, AuthorizedTrack(id: "1", region: "us", preview: first.clip))
        XCTAssertEqual(authorized.transportCredit(mode: "完整播放"), "Artist · 完整播放")
        XCTAssertEqual(authorized.transportCredit(mode: "试听"), "Artist · 试听")
        let queued = try XCTUnwrap(third.catalogSong(index: 2, region: "us"))
        XCTAssertEqual(queued.catalogID, "3")
    }

    @MainActor
    func testPlayNextAndAppendKeepCatalogEntries() throws {
        let library = Library(player: Player(), folder: FileManager.default.temporaryDirectory, silent: true)
        let initialCount = library.queue.count
        let first = try XCTUnwrap(try song("1", title: "First").catalogSong(index: 0, region: "us"))
        let second = try XCTUnwrap(try song("2", title: "Second").catalogSong(index: 1, region: "us"))
        let third = try XCTUnwrap(try song("3", title: "Third").catalogSong(index: 2, region: "us"))
        library.playNext(first, api: api(), allowFullPlayback: true)
        library.playNext(second, api: api(), allowFullPlayback: true)
        library.appendToQueue(third, api: api(), allowFullPlayback: true)
        XCTAssertEqual(library.queue.count, initialCount + 3)
        XCTAssertEqual(library.queue[1].catalogID, "2")
        XCTAssertEqual(library.queue[2].catalogID, "1")
        XCTAssertEqual(library.queue.last?.catalogID, "3")
    }

    func testCatalogPermissionPolicyAndNativeQualities() throws {
        let playable = try song("1", title: "First")
        let previewOnly = try song("2", title: "Offline", preview: false)
        let caps = try capabilities()
        XCTAssertFalse(CatalogActionPolicy.canPlayFull(playable, sessionState: "needs_login"))
        XCTAssertTrue(CatalogActionPolicy.canPlay(playable, sessionState: "needs_login"))
        XCTAssertFalse(CatalogActionPolicy.canPlay(previewOnly, sessionState: "needs_login"))
        XCTAssertEqual(CatalogActionPolicy.downloadIssue(for: playable, sessionState: "needs_login",
                                                          capabilities: caps, capabilitiesError: "", quality: "alac"),
                       "请先登录后再下载")
        XCTAssertTrue(CatalogActionPolicy.canPlayFull(playable, sessionState: "authenticated"))
        XCTAssertNil(CatalogActionPolicy.downloadIssue(for: playable, sessionState: "authenticated",
                                                       capabilities: caps, capabilitiesError: "", quality: "alac"))
        XCTAssertEqual(CatalogActionPolicy.downloadIssue(for: playable, sessionState: "authenticated",
                                                          capabilities: caps, capabilitiesError: "", quality: "flac"),
                       "所选音质暂不可用")
        XCTAssertTrue(CatalogActionPolicy.anyDownloadAvailable(sessionState: "authenticated", capabilities: caps,
                                                               capabilitiesError: ""))
        let blocked = try item(#"{"type":"albums","id":"9","title":"Blocked","artist":"A","url":"https://music.apple.com/us/album/blocked/9","downloadable":false}"#)
        XCTAssertEqual(CatalogActionPolicy.downloadIssue(for: blocked, sessionState: "authenticated",
                                                          capabilities: caps, capabilitiesError: "", quality: "alac"),
                       "此内容不可下载")
        let album = try item(#"{"type":"albums","id":"9","title":"Album","artist":"A","url":"https://music.apple.com/us/album/album/9","downloadable":true}"#)
        let whole = try XCTUnwrap(CatalogDownloadDraft.whole(album))
        XCTAssertEqual(whole.heading, "下载整张专辑")
        XCTAssertEqual(whole.detail, "Album")
        XCTAssertEqual(whole.targets.map(\.url), ["https://music.apple.com/us/album/album/9"])
        let request = CreateJobRequest(urls: [playable.link!.absoluteString], titles: [playable.title],
                                       quality: "flac", existingPolicy: "skip")
        XCTAssertNil(request.validationMessage)
        XCTAssertNotNil(CreateJobRequest(urls: [playable.link!.absoluteString], titles: [],
                                         quality: "alac", existingPolicy: "skip").validationMessage)
        let body = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(request)) as? [String: Any])
        XCTAssertEqual(body["titles"] as? [String], [playable.title])
        XCTAssertEqual(body["quality"] as? String, "flac")
        XCTAssertEqual(DownloadChoice.allQualities.filter { ["flac", "mp3", "aac"].contains($0.id) }.count, 3)
        XCTAssertEqual(DownloadChoice.nativeQualities.map(\.id), ["alac", "flac", "mp3", "aac-lc", "atmos"])
    }

    @MainActor
    func testOnlineSessionStateAndBatchDownloadReceipt() async throws {
        let online = Online(api: api(), session: Snapshot.Session(state: "needs_login", region: nil, code: nil))
        defer { online.close() }
        await online.loadCapabilities()
        let first = try song("1", title: "First")
        let second = try song("2", title: "Second")
        XCTAssertFalse(online.canStartCatalogDownload(first))
        XCTAssertEqual(online.catalogDownloadIssue(for: first, quality: "alac"), "请先登录后再下载")
        online.observe(Snapshot.Session(state: "authenticated", region: "us", code: nil))
        XCTAssertTrue(online.canStartCatalogDownload(first))
        XCTAssertNil(online.catalogDownloadIssue(for: first, quality: "alac"))
        let targets = [CatalogDownloadTarget(item: first, key: "1"), CatalogDownloadTarget(item: second, key: "2")].compactMap { $0 }
        let draft = CatalogDownloadDraft(heading: "下载所选曲目", detail: "Two tracks", targets: targets)
        online.presentDownload(draft)
        let count = try await online.createCatalogJobs(draft: draft, quality: "alac", existingPolicy: "skip")
        XCTAssertEqual(count, 2)
        XCTAssertEqual(online.downloadDraft?.id, draft.id)
        XCTAssertEqual(online.jobs.map(\.id), ["job-0", "job-1"])
    }
}
