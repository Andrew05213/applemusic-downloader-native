import XCTest
@testable import AMDLPrototype

final class FixtureTests: XCTestCase {
    private func withFixture(offset: Double = 0, start: Double = 2,
                             body: (AudioFixture) throws -> Void) throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: dir) }
        let stream: [String: Any] = [
            "mime": "audio/mp4; codecs=\"mp4a.40.2\"", "duration": 4, "timestampOffset": offset,
            "segments": [["start": 0.0, "duration": 2.0], ["start": start, "duration": 2.0]]
        ]
        let reply: [String: Any] = ["ok": true, "mode": "stream", "stream": stream]
        try JSONSerialization.data(withJSONObject: reply).write(to: dir.appendingPathComponent("receipt.json"))
        try body(AudioFixture(directory: dir))
    }

    func testVODUsesSeparatedPartsOnly() throws {
        try withFixture { fixture in
            let hls = String(decoding: fixture.playlist, as: UTF8.self)
            XCTAssertTrue(hls.contains("#EXT-X-MAP:URI=\"init.mp4\""))
            XCTAssertTrue(hls.contains("#EXTINF:2.000000,\nsegment-1.m4s"))
            XCTAssertTrue(hls.hasSuffix("#EXT-X-ENDLIST\n"))
            XCTAssertFalse(hls.contains("complete.m4a"))
            for bad in ["../receipt.json", "segment-2.m4s", "segment-01.m4s", "complete.m4a"] {
                XCTAssertThrowsError(try fixture.part(bad))
            }
            let bytes = Data([1, 2, 3])
            try bytes.write(to: fixture.directory.appendingPathComponent("segment-1.m4s"))
            XCTAssertEqual(try fixture.part("segment-1.m4s").data, bytes)
        }
    }

    func testRejectsGapsAndUnverifiedTimeOffsets() {
        XCTAssertThrowsError(try withFixture(start: 2.5) { _ in })
        XCTAssertThrowsError(try withFixture(offset: -1) { _ in })
    }

    func testSingleByteRanges() {
        XCTAssertEqual(FixtureServer.byteRange("bytes=0-1", count: 99), 0..<2)
        XCTAssertEqual(FixtureServer.byteRange("bytes=12-", count: 99), 12..<99)
        XCTAssertEqual(FixtureServer.byteRange("bytes=-4", count: 99), 95..<99)
        XCTAssertEqual(FixtureServer.byteRange("bytes=98-120", count: 99), 98..<99)
        for invalid in ["bytes=99-", "bytes=2-1", "bytes=1-3,5-6", "bytes=-0", "bytes=-"] {
            XCTAssertNil(FixtureServer.byteRange(invalid, count: 99))
        }
    }

    func testRuntimeReportsFallback() throws {
        let json = """
        {"runtime":{"phase":"ready","guestMachine":"aarch64","accelerator":"tcg",
        "acceleratorFallback":"native_guest_exited"},"session":{"state":"needs_login"}}
        """
        let state = try JSONDecoder().decode(Snapshot.self, from: Data(json.utf8))
        XCTAssertEqual(state.runtime.acceleratorFallback, "native_guest_exited")
        XCTAssertEqual(state.runtime.guestMachine, "aarch64")
        XCTAssertEqual(state.session.state, "needs_login")
    }
}
