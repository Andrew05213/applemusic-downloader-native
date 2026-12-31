import Foundation
import XCTest
@testable import AMDLPrototype

private final class Stub: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}
    override func startLoading() {
        let url = request.url!
        guard url.host == "127.0.0.1", url.port == 4321,
              request.value(forHTTPHeaderField: "Authorization") == "Bearer test-only" else {
            client?.urlProtocol(self, didFailWithError: URLError(.badURL)); return
        }
        let json: String
        let status: Int
        switch (request.httpMethod ?? "", url.path) {
        case ("POST", "/api/native/login"):
            status = 200; json = #"{"state":"needs_2fa"}"#
        case ("POST", "/api/native/two-factor"):
            status = 200; json = #"{"state":"authenticated","region":"us"}"#
        case ("POST", "/api/native/sign-out"):
            status = 200; json = #"{"state":"needs_login"}"#
        case ("GET", "/api/v1/catalog/search"):
            status = 200
            guard url.query?.contains("C%2B%2B%20%26") == true else {
                client?.urlProtocol(self, didFailWithError: URLError(.badURL)); return
            }
            json = #"{"groups":[{"type":"songs","items":[{"id":"1","type":"songs","artist":"Artist","title":"Song","previewUrl":"https://audio-ssl.itunes.apple.com/preview.m4a"}],"nextOffset":25}]}"#
        case ("GET", "/api/v1/jobs"):
            status = 200
            json = #"{"jobs":[{"id":"a-1","quality":"aac","status":"running","total":3,"succeeded":1,"failed":0,"skipped":1,"unavailable":0}]}"#
        case ("GET", "/api/v1/capabilities"):
            status = 200
            json = #"{"queue":{"state":"ready"},"jobExecutorConfigured":true,"qualities":{"alac":{"available":true},"aac-lc":{"available":false,"action":"Configure MEDIA_USER_TOKEN."}}}"#
        case ("POST", "/api/v1/jobs"):
            status = 202
            json = #"{"jobs":[{"id":"b-2","quality":"alac","status":"queued","total":1,"succeeded":0,"failed":0,"skipped":0,"unavailable":0}]}"#
        case ("POST", "/api/v1/jobs/a-1/cancel"):
            status = 200
            json = #"{"id":"a-1","quality":"aac","status":"cancelled","total":3,"succeeded":1,"failed":0,"skipped":1,"unavailable":0}"#
        default: client?.urlProtocol(self, didFailWithError: URLError(.unsupportedURL)); return
        }
        let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: nil)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(json.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
}

final class OnlineTests: XCTestCase {
    private func stub() -> DesktopAPI {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [Stub.self]
        return DesktopAPI(session: URLSession(configuration: config), port: 4321, key: "test-only")
    }

    func testAccountFlowWithoutNetwork() async throws {
        let api = stub()
        let credentials = AccountAction.login("  example.invalid ", " test ")
        let json = try JSONDecoder().decode([String: String].self, from: credentials.body())
        XCTAssertEqual(json, ["appleEmail": "example.invalid", "applePassword": " test "])
        XCTAssertThrowsError(try AccountAction.verify("12 456").body())
        let first = try await api.account(credentials)
        XCTAssertEqual(first?.state, "needs_2fa")
        let second = try await api.account(.verify("000000"))
        XCTAssertEqual(second?.state, "authenticated")
        let final = try await api.account(.signOut)
        XCTAssertEqual(final?.state, "needs_login")
    }

    func testCatalogQueryAndLinks() async throws {
        let result = try await stub().search("C++ & 雨", region: "cn")
        XCTAssertEqual(result.more, 25)
        XCTAssertEqual(result.songs.first?.previewSong(index: 0)?.isPreview, true)
        XCTAssertNil(CatalogItem.checked("http://music.apple.com/us", as: .music))
        XCTAssertNil(CatalogItem.checked("https://music.apple.com.invalid/", as: .music))
        XCTAssertNil(CatalogItem.checked("https://a.mzstatic.com@localhost/", as: .artwork))
        XCTAssertNil(CatalogItem.checked("file:///tmp/test", as: .preview))
        XCTAssertNil(CatalogItem.checked("https://127.0.0.1:4321/", as: .preview))
    }

    func testQueueAndCancel() async throws {
        let api = stub()
        let list = try await api.jobs()
        let job = try XCTUnwrap(list.jobs?.first)
        XCTAssertTrue(job.canCancel)
        XCTAssertEqual(job.done, 2)
        let result = try await api.cancelJob(job.id)
        XCTAssertFalse(result.active)
        do {
            _ = try await api.cancelJob("../jobs")
            XCTFail("Invalid identifier")
        } catch { XCTAssertTrue(error is ProbeError) }
    }

    func testCreateJobPayloadAndCapabilities() async throws {
        let request = CreateJobRequest(urlText: "  https://music.apple.com/us/album/a/1  \r\n\nhttps://music.apple.com/us/song/b/2\n",
                                       quality: "alac", existingPolicy: "overwrite")
        XCTAssertNil(request.validationMessage)
        XCTAssertEqual(request.urls, ["https://music.apple.com/us/album/a/1", "https://music.apple.com/us/song/b/2"])
        let object = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(request)) as? [String: Any])
        XCTAssertEqual(object["quality"] as? String, "alac")
        XCTAssertEqual(object["existingPolicy"] as? String, "overwrite")
        XCTAssertEqual(object["existing_policy"] as? String, "overwrite")
        XCTAssertEqual(object["urls"] as? [String], request.urls)
        XCTAssertNotNil(CreateJobRequest(urlText: " \n ", quality: "alac", existingPolicy: "skip").validationMessage)
        XCTAssertNil(CreateJobRequest(urlText: request.urls.joined(separator: "\n"),
                                      quality: "alac", existingPolicy: "skip").validationMessage)
        XCTAssertNotNil(CreateJobRequest(urlText: request.urls.joined(separator: "\n"),
                                         quality: "unknown", existingPolicy: "skip").validationMessage)
        XCTAssertNotNil(CreateJobRequest(urlText: request.urls.joined(separator: "\n"),
                                         quality: "alac", existingPolicy: "unknown").validationMessage)
        let tooMany = Array(repeating: "https://music.apple.com/us/song/b/2", count: 101)
        XCTAssertNotNil(CreateJobRequest(urls: tooMany, quality: "alac", existingPolicy: "skip").validationMessage)

        let api = stub()
        let capabilities = try await api.capabilities()
        XCTAssertEqual(capabilities.queue?.state, "ready")
        XCTAssertEqual(capabilities.jobExecutorConfigured, true)
        XCTAssertEqual(capabilities.qualities?["alac"]?.available, true)
        XCTAssertEqual(capabilities.qualities?["aac-lc"]?.available, false)
        let result = try await api.createJobs(request)
        XCTAssertEqual(result.jobs?.first?.id, "b-2")
        XCTAssertEqual(result.jobs?.first?.label, "等待中")
    }

    @MainActor
    func testOnlineCreationUsesCapabilitiesAndPrependsReceipt() async throws {
        let online = Online(api: stub(), session: Snapshot.Session(state: "authenticated", region: "us", code: nil))
        defer { online.close() }
        await online.loadCapabilities()
        XCTAssertNil(online.creationIssue(for: "alac"))
        XCTAssertNotNil(online.creationIssue(for: "aac-lc"))
        let request = CreateJobRequest(urlText: "https://music.apple.com/us/album/a/1",
                                       quality: "alac", existingPolicy: "skip")
        let count = try await online.create(request)
        XCTAssertEqual(count, 1)
        XCTAssertEqual(online.jobs.first?.id, "b-2")
        XCTAssertTrue(online.jobsRead)
        XCTAssertTrue(online.jobError.isEmpty)
    }

    func testScopedPrompt() throws {
        let button = AuthPrompt.Choice(id: "1", label: "OK", enabled: true, unsupported: 0, role: 1)
        let field = AuthPrompt.Field(id: "1", label: "Code", type: 2, minBytes: 6, maxBytes: 6,
                                     digitsOnly: true, required: true)
        let prompt = AuthPrompt(protocolVersion: 1, kind: 1, unsupported: 0, scope: "test",
                                attemptId: "2", requestId: "3", title: "", message: "",
                                buttons: [button], fields: [field])
        XCTAssertThrowsError(try prompt.answer(button, input: ["1": "00000z"]))
        let body = try prompt.answer(button, input: ["1": "000000"])
        let decoded = try JSONSerialization.jsonObject(with: body) as? [String: Any]
        XCTAssertEqual(decoded?["scope"] as? String, "test")
        XCTAssertEqual(decoded?["requestId"] as? String, "3")
    }
}
