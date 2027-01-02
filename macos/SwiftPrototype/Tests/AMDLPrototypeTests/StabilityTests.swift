import Foundation
import XCTest
@testable import AMDLPrototype

final class StabilityTests: XCTestCase {
    func testDurationIsBounded() throws {
        XCTAssertEqual(try StabilityPolicy.count(nil), 12)
        XCTAssertEqual(try StabilityPolicy.count("180"), 180)
        for raw in ["", "0", "11", "179", "181", "3600"] {
            XCTAssertThrowsError(try StabilityPolicy.count(raw))
        }
    }

    func testMemoryIsScopedToTheInstalledProcessTree() throws {
        let table = """
           20   1 12000 /tmp/Apple Music Downloader.app/Contents/MacOS/AMDL
           31  20  3000 /tmp/Apple Music Downloader.app/Contents/Resources/bin/amdl-service
           32  31  4000 /tmp/Apple Music Downloader.app/qemu-system-aarch64
           42  41 55000 qemu-system-aarch64
           33  31  5000 ffmpeg
        """
        XCTAssertEqual(try StabilityPolicy.memory(table, app: 20, service: 31), [12000, 3000, 4000])
        XCTAssertThrowsError(try StabilityPolicy.memory(table, app: 20, service: 41))
        XCTAssertThrowsError(try StabilityPolicy.memory("20 1 10 AMDL\n31 20 50 service", app: 20, service: 31))
    }
}
