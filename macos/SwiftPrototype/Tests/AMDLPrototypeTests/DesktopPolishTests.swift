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

    func testProfileUpgradeAndDowngrade() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: root) }
        let marker = root.appendingPathComponent("profile-version")
        for version in ["1.0.5", "1.1.0-beta.2", "1.1.0-beta.10", "1.1.0", "1.1.0"] {
            try ClientProfile.checkVersion(in: root, current: version)
            XCTAssertEqual(try Data(contentsOf: marker), Data(version.utf8))
        }
        for version in ["1.1.0-beta.11", "1.0.5"] {
            XCTAssertThrowsError(try ClientProfile.checkVersion(in: root, current: version))
            XCTAssertEqual(try Data(contentsOf: marker), Data("1.1.0".utf8))
        }
        try Data("invalid".utf8).write(to: marker)
        XCTAssertThrowsError(try ClientProfile.checkVersion(in: root, current: "1.2.0"))
        XCTAssertEqual(try Data(contentsOf: marker), Data("invalid".utf8))
    }

    func testProfileLockReleasedAfterDowngradeRefusal() throws {
        let profile = ClientProfile(temporary: true)
        try FileManager.default.createDirectory(at: profile.root, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: profile.root) }
        let marker = profile.root.appendingPathComponent("profile-version")
        try Data("999.0.0".utf8).write(to: marker)
        XCTAssertThrowsError(try profile.acquire())
        try Data("1.0.5".utf8).write(to: marker)
        try profile.acquire()
        XCTAssertEqual(try Data(contentsOf: marker), Data(AppVersion.current.utf8))
        profile.discardTemporary()
    }

    func testMacUpdateAssets() throws {
        let name = "AppleMusicDownloader-1.1.0-macOS-arm64.dmg"
        let sum = name + ".sha256"
        func release(_ files: [String]) -> AppVersion.Release {
            .init(assets: files.map { .init(name: $0, state: "uploaded", size: 128) }, tag_name: "v1.1.0", draft: false, prerelease: false)
        }
        let wrongVersion = AppVersion.installer("1.1.1")
        for files: [String] in [[], [name], [sum], [name, name, sum], [name, sum, sum],
                      [wrongVersion, wrongVersion + ".sha256"], [name, wrongVersion + ".sha256"],
                      ["AppleMusicDownloader-1.1.0-macOS-x64.dmg", sum], ["trial-" + name, sum]] {
            XCTAssertThrowsError(try AppVersion.newest([release(files)], current: "1.0.5"))
        }
        XCTAssertEqual(try AppVersion.newest([release([sum, "win.exe", name])], current: "1.0.5"), "1.1.0")
    }
}
