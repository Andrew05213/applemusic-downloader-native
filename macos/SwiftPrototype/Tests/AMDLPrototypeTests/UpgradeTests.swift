import Foundation
import XCTest
@testable import AMDLPrototype

final class UpgradeTests: XCTestCase {
    @MainActor
    func testPreviousProfile() async throws {
        let env = ProcessInfo.processInfo.environment
        if let path = env["AMDL_WRITE_BASELINE"] {
            let folder = URL(fileURLWithPath: path)
            let state = LocalState(files: [], favorites: ["study-2"], history: ["study-1"],
                                   queue: ["study-1", "study-2", "study-1"], position: 1,
                                   speed: 1.25, volume: 0.4, repeatOne: true, region: "us", stopped: true)
            try state.write(to: folder.appendingPathComponent("library.json"))
            var plan = DownloadPlan()
            plan.concurrency = 5
            plan.directory = folder.path
            try JSONEncoder().encode(plan).write(to: folder.appendingPathComponent("downloadPlan.v1"))
            return
        }
        guard let path = env["AMDL_READ_BASELINE"] else {
            throw XCTSkip("Run upgrade-test.sh before the current suite to load the 1.0.5 fixture")
        }
        let folder = URL(fileURLWithPath: path)
        let state = try LocalState.read(folder.appendingPathComponent("library.json"))
        XCTAssertEqual(state.queue, ["study-1", "study-2", "study-1"])
        XCTAssertEqual(state.position, 1)
        XCTAssertEqual(state.favorites, ["study-2"])
        XCTAssertEqual(state.history, ["study-1"])
        XCTAssertEqual(state.speed, 1.25)
        XCTAssertEqual(state.volume, 0.4)
        XCTAssertTrue(state.repeatOne && state.stopped)
        XCTAssertEqual(state.region, "us")
        let suite = "AMDL.Upgrade." + UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        defaults.set(try Data(contentsOf: folder.appendingPathComponent("downloadPlan.v1")), forKey: "downloadPlan.v1")
        let plan = PreferencesStore(defaults: defaults).saved
        XCTAssertEqual(plan.concurrency, 5)
        XCTAssertEqual(plan.directory, path)
    }
}
