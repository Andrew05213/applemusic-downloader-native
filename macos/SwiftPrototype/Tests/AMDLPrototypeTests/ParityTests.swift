import XCTest
@testable import AMDLPrototype

final class ParityTests: XCTestCase {
    func testDiagnosticExportCountsTruncatedReasonsWithoutRawFields() throws {
        let json = """
        {"jobs":[{"total":89,"succeeded":1,"failed":88,"skipped":0,"unavailable":0,
         "items":[{"status":"failed","errorCode":"disk_full","firstErrorCode":"private-marker"},
                  {"timing":{}}],"omittedReasons":{"disk_full":86,"private-marker":1}}]}
        """
        let report = try JSONDecoder().decode(DiagnosticJobs.self, from: Data(json.utf8)).summary
        XCTAssertEqual(report.first?["reasons"] as? [String: Int], ["storage": 87, "unknown": 1])
        let data = try JSONSerialization.data(withJSONObject: report)
        XCTAssertFalse(String(decoding: data, as: UTF8.self).contains("private-marker"))
    }

    private func job(_ value: Double = 0.6, attempt: Int = 1, phase: String = "downloading") throws -> QueueEntry {
        let json = """
        {"id":"j","status":"running","url":"https://music.apple.com/us/song/45","quality":"flac",
        "total":2,"attempt":\(attempt),"succeeded":0,"failed":0,"skipped":0,"unavailable":0,
        "transfer":{"at":10000,"bytes":30,"bytesPerSecond":250,"phase":"\(phase)",
        "totals":{"bytes":30,"totalBytes":100,"processedBytes":20,"items":2,
        "unknownItems":0,"estimated":true,"progress":\(value)}}}
        """
        return try JSONDecoder().decode(QueueEntry.self, from: Data(json.utf8))
    }

    func testStrictShareLinksAndPrivatePlaylists() {
        let root = "https://music.apple.com/us/album/test/23"
        XCTAssertEqual(SharedMusicLink.validated(root + "?l=en-US&i=12&ls=1"), root + "?i=12")
        XCTAssertEqual(SharedMusicLink.validated("https://classical.music.apple.com/us/album/test/23"), root)
        for suffix in ["?i=2&i=3", "?i=xyz", "?ct=testing&debug=1", "?ls=x", "#bad", "?at="] {
            XCTAssertNil(SharedMusicLink.validated(root + suffix))
        }
        let personal = "https://music.apple.com/us/library/playlist/p.12Ab3"
        XCTAssertEqual(SharedMusicLink.validated(personal), personal)
        XCTAssertNil(SharedMusicLink.validated(personal + "/extra"))
        XCTAssertFalse(SharedMusicLink.isLibrary(root))
        XCTAssertNil(SharedMusicLink.validated("https://invalid.example/" + root))
    }

    func testNativeQualityAndBatchValidation() throws {
        let url = "https://music.apple.com/us/song/45"
        for quality in ["flac", "mp3"] {
            XCTAssertTrue(DownloadChoice.nativeQualities.contains { $0.id == quality })
            let one = CreateJobRequest(urlText: url, quality: quality, existingPolicy: "skip")
            XCTAssertNil(one.validationMessage)
            XCTAssertEqual(try one.verified([job()]).count, 1)
            let two = CreateJobRequest(urlText: url + "\n" + url, quality: quality, existingPolicy: "skip")
            XCTAssertThrowsError(try two.verified([job()]))
            XCTAssertThrowsError(try two.verified([job(), job()]))
            XCTAssertNotNil(CreateJobRequest(urlText: url + "?bad=yes", quality: quality, existingPolicy: "skip").validationMessage)
        }
    }

    func testEstimateCannotRewindAndRetryResets() throws {
        var history = ProgressHistory()
        history.observe([try job()], at: 10000)
        XCTAssertEqual(try history.progress(job(0.2), at: 10100).fraction, 0.6, accuracy: 0.0001)
        XCTAssertEqual(try history.progress(job(0.2, attempt: 2), at: 10100).fraction, 0.2, accuracy: 0.0001)
        XCTAssertFalse(try history.progress(job(), at: 15000).known)
    }

    func testMonitorCountsOnlyFreshTransfers() throws {
        let jobs = [try job(), try job(), try job(phase: "processing")]
        XCTAssertEqual(ProgressHistory.combinedSpeed(jobs, at: 10000), 500)
        XCTAssertNil(ProgressHistory.combinedSpeed(jobs, at: 14500))
    }

    func testLyricSweepTiming() {
        let word = WordTiming(start: 200, end: 600)
        XCTAssertEqual(word.fraction(at: 400, reduced: false), 0.5)
        XCTAssertEqual(word.fraction(at: 400, reduced: true), 1)
        XCTAssertEqual(word.fraction(at: 100, reduced: false), 0)
        XCTAssertEqual(word.fraction(at: 600, reduced: false), 1)
    }

    func testAccountFailureAndStage() throws {
        let json = #"{"state":"needs_login","code":"native_login_failed","stage":"device_login","diagnostics":{"lastFailure":{"stage":"device_login","code":"native_music_developer_rejected"}}}"#
        var snapshot = try JSONDecoder().decode(Snapshot.Session.self, from: Data(json.utf8))
        XCTAssertEqual(LoginFeedback.problem(snapshot), .catalog)
        snapshot.stage = "device_code"
        XCTAssertEqual(LoginFeedback.problem(snapshot), .verification)
        XCTAssertNotNil(LoginFeedback.step(snapshot.stage))
        XCTAssertNil(LoginFeedback.problem(Snapshot.Session(state: "authenticated", region: nil, code: nil)))
    }

    @MainActor
    func testBoundedHistoryAndRedaction() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let journal = ActivityHistory()
        for _ in 0..<270 { journal.record(.retry, .accepted) }
        journal.open(root)
        let state = Snapshot.Session(state: "needs_login", region: nil, code: "private@example.test")
        journal.observe(state)
        journal.observe(state)
        let restored = ActivityHistory()
        restored.open(root)
        XCTAssertEqual(restored.events.count, 256)
        XCTAssertEqual(restored.events.filter { $0.kind == .login }.count, 1)
        XCTAssertFalse(try String(contentsOf: root.appendingPathComponent("events.json"), encoding: .utf8).contains("private@example"))
    }

    func testTemplateErrorCategories() {
        XCTAssertNil(DownloadOptions.templateIssue("{year} - {album}", folder: true))
        let errors = ["../a", "{unknown}", "{album", String(repeating: "X", count: 257)]
        XCTAssertEqual(Set(errors.compactMap { DownloadOptions.templateIssue($0, folder: true) }).count, 4)
    }
}
