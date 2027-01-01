import Foundation
import XCTest
@testable import AMDLPrototype

final class SettingsTests: XCTestCase {
    func testNaming() {
        for name in ["{tracknum:02d} - {title}", "{SongNumer}. {SongName}", "{artist} - {album_artist}"] {
            XCTAssertTrue(DownloadOptions.validTemplate(name, folder: false))
        }
        XCTAssertTrue(DownloadOptions.validTemplate("{year} - {album}", folder: true))
        XCTAssertTrue(DownloadOptions.validTemplate("", folder: true))
        for input in ["../name", "{oops}", "a/b", "a\\b", "a:b", ".", "..", "{year", String(repeating: "字", count: 86)] {
            XCTAssertFalse(DownloadOptions.validTemplate(input, folder: true))
            XCTAssertFalse(DownloadOptions.validTemplate(input, folder: false))
        }
        XCTAssertFalse(DownloadOptions.validTemplate("{title}", folder: true))
        XCTAssertFalse(DownloadOptions.validTemplate("{artist:02d}", folder: false))
        XCTAssertFalse(DownloadOptions.validTemplate("song.m4a", folder: false))
    }

    @MainActor func testPersistenceAndValidation() async throws {
        let key = "amdl.test." + UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: key))
        defer { defaults.removePersistentDomain(forName: key) }
        let a = PreferencesStore(defaults: defaults)
        a.motion = false
        a.draft.concurrency = 9
        await a.save()
        XCTAssertNotNil(a.problem)
        XCTAssertEqual(a.saved.concurrency, 3)
        a.draft.concurrency = 7
        a.draft.preferences.folderFormat = "{album} - {year}"
        a.draft.preferences.embedLyrics = false
        a.draft.quality = "aac-lc"
        a.draft.existing = "overwrite"
        a.draft.directory = "/tmp/AMDL Test"
        await a.save()
        let b = PreferencesStore(defaults: defaults)
        XCTAssertFalse(b.motion)
        XCTAssertEqual(a.draft, b.saved)
        await b.save(reset: true)
        XCTAssertEqual(b.saved.preferences, DownloadOptions())
        XCTAssertEqual(b.saved.directory, a.saved.directory)
        XCTAssertEqual(b.saved.quality, "alac")
    }

    func testCacheSizeAndIsolation() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let cache = BrowseCache(root: root, limit: 2)
        defer { try? FileManager.default.removeItem(at: root) }
        let bytes = Data(repeating: 5, count: 700000)
        await cache.insert(bytes, for: "first")
        await cache.insert(bytes, for: "second")
        let read = await cache.read("second", age: 60)
        XCTAssertEqual(read, bytes)
        let limited = try await cache.configure(1)
        XCTAssertEqual(limited, bytes.count)
        let keep = root.appendingPathComponent("song.m4a")
        try Data([1]).write(to: keep)
        let cleared = try await cache.configure(0)
        XCTAssertEqual(cleared, 0)
        await cache.insert(bytes, for: "disabled")
        let disabled = await cache.read("disabled", age: 60)
        XCTAssertNil(disabled)
        XCTAssertTrue(FileManager.default.fileExists(atPath: keep.path))
    }

    func testUpdateChannel() throws {
        func release(_ version: String, beta: Bool = false, draft: Bool = false) -> AppVersion.Release {
            let name = AppVersion.installer(version)
            return .init(assets: [.init(name: name, state: "uploaded", size: 128), .init(name: name + ".sha256", state: "uploaded", size: 128)],
                         tag_name: "v" + version, draft: draft, prerelease: beta)
        }
        let items = [release("1.0.6"), release("1.1.0-beta.2", beta: true),
                     release("5.0.0", draft: true), release("8.0.0/redirect"),
                     release("3.1.0-beta.1"), release("3.2.0", beta: true)]
        XCTAssertEqual(try AppVersion.newest(items, current: "1.0.5"), "1.0.6")
        XCTAssertEqual(try AppVersion.newest(items, current: "1.0.5-beta.1"), "1.1.0-beta.2")
        XCTAssertNil(try AppVersion.newest(items, current: "1.0.6"))
        XCTAssertEqual(try AppVersion.newest(items + [release("1.1.0")], current: "1.1.0-beta.2"), "1.1.0")
        XCTAssertEqual(try AppVersion.newest(items + [release("1.1.0-beta.10", beta: true)],
                                             current: "1.1.0-beta.9"), "1.1.0-beta.10")
        XCTAssertThrowsError(try AppVersion.newest(items, current: "1.1.0-beta.0"))
    }
}
