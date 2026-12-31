import Foundation
import XCTest
@testable import AMDLPrototype

final class DesktopPolishTests: XCTestCase {
    @MainActor
    func testShippingLibraryAndNavigation() async {
        let library = Library(player: Player(), folder: FileManager.default.temporaryDirectory,
                              silent: true, includeStudies: false)
        XCTAssertTrue(library.tracks.isEmpty)
        XCTAssertTrue(library.queue.isEmpty)
        XCTAssertFalse(library.hasSelection)
        library.page = .discover
        library.openCatalog(.albums, id: "42")
        library.navigate(true)
        XCTAssertEqual(library.page, .discover)
        XCTAssertTrue(library.goingBack)
        library.navigate(false)
        XCTAssertEqual(library.location.detail?.id, "42")
        XCTAssertFalse(library.goingBack)
    }

    func testBoundedScrollMemory() {
        let positions = ScrollMemory()
        for n in 1...33 { positions.save(CGFloat(n), for: String(n)) }
        XCTAssertEqual(positions.offset("1"), 0)
        positions.save(.infinity, for: "33")
        XCTAssertEqual(positions.offset("33"), 33)
        positions.save(-30, for: "33")
        XCTAssertEqual(positions.offset("33"), 0)
    }

    func testCacheReplacementAndClear() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let cache = BrowseCache(root: root, limit: 1)
        defer { try? FileManager.default.removeItem(at: root) }
        let key = "discover/us"
        await cache.insert(Data(repeating: 0, count: 600000), for: key)
        await cache.insert(Data(repeating: 7, count: 600000), for: key)
        let bytes = try await cache.prune()
        XCTAssertEqual(bytes, 600000)
        let value = await cache.read(key, age: 30)
        XCTAssertEqual(value?.first, 7)
        let stale = await cache.read(key, age: -1)
        XCTAssertNil(stale)
        _ = try await cache.prune(clear: true)
        let removed = await cache.read(key, age: 30)
        XCTAssertNil(removed)
    }

    func testMacUpdateAssets() {
        XCTAssertTrue(AppVersion.Asset(name: "AMDL-1.1.0-macOS-arm64.dmg").matches)
        for name in ["AMDL-win64.exe","AMDL-macOS-x64.dmg","AMDL-macOS-arm64-guest.dmg",
                     "AMDL-macOS-arm64-trial.dmg","AMDL-macOS-arm64.dmg.sha256"] {
            XCTAssertFalse(AppVersion.Asset(name: name).matches)
        }
    }
}
