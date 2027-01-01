import Foundation
import XCTest
@testable import AMDLPrototype

final class PlayerPresentationTests: XCTestCase {
    func testPaletteRestorationAndFallback() throws {
        let suite = "AMDL.Palette." + UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let appearance = MusicAppearance(defaults: defaults)
        XCTAssertEqual(appearance.accent, .red)
        appearance.accent = .ice
        XCTAssertEqual(MusicAppearance(defaults: defaults).accent, .ice)
        defaults.set("other", forKey: "musicAccent")
        XCTAssertEqual(MusicAppearance(defaults: defaults).accent, .red)
    }

    @MainActor
    func testCompactNavigationKeepsManualPreferenceAndQuery() async {
        let library = Library(player: Player(), folder: FileManager.default.temporaryDirectory,
                              silent: true, includeStudies: false)
        XCTAssertTrue(library.sidebar)
        library.narrow = true
        XCTAssertFalse(library.sidebar)
        library.sidebar = false
        library.searchTerm = "夏至"
        library.focusSearch()
        XCTAssertTrue(library.compactSearch)
        library.narrow = false
        XCTAssertTrue(library.sidebar)
        library.sidebar = false
        library.narrow = true
        library.narrow = false
        XCTAssertFalse(library.sidebar)
        XCTAssertEqual(library.searchTerm, "夏至")
        library.expanded = true
        library.lyricsVisible = false
        library.focusSearch()
        XCTAssertFalse(library.expanded)
        XCTAssertTrue(library.lyricsVisible && library.compactSearch)
    }

    func testIdleThresholdAndInteraction() {
        var timer = PlayerIdle()
        timer.wake(at: 5)
        XCTAssertFalse(timer.shouldHide(at: 7.99, blocked: false))
        XCTAssertFalse(timer.shouldHide(at: 9, blocked: true))
        XCTAssertTrue(timer.shouldHide(at: 8, blocked: false))
        timer.wake(at: 10)
        XCTAssertFalse(timer.shouldHide(at: 11, blocked: false))
    }

    func testLayoutModes() {
        let portrait = CGSize(width: 760, height: 900)
        XCTAssertTrue(PlayerLayout(size: portrait, lyrics: true).portrait)
        XCTAssertFalse(PlayerLayout(size: portrait, lyrics: false).portrait)
        let compact = PlayerLayout(size: CGSize(width: 760, height: 560), lyrics: true)
        XCTAssertFalse(compact.portrait)
        XCTAssertLessThan(compact.artwork + 230, 560)
        XCTAssertGreaterThanOrEqual(compact.column, 305)
    }

    func testLyricVelocityAndReversals() {
        let first = LyricGlide(from: 20, to: 300, start: 0, duration: 0.5, velocity: 0)
        let point = first.sample(at: 0.1)
        XCTAssertGreaterThan(point.speed, 0)
        let next = LyricGlide(from: point.y, to: 700, start: 0.1, duration: 0.52, velocity: point.speed)
        XCTAssertEqual(next.sample(at: 0.1).speed, point.speed, accuracy: 0.001)
        let back = LyricGlide(from: point.y, to: 0, start: 0.1, duration: 0.4, velocity: point.speed)
        XCTAssertEqual(back.sample(at: 0.1).speed, 0)
        XCTAssertLessThan(back.sample(at: 0.15).y, point.y)
        XCTAssertEqual(back.sample(at: 0.6).y, 0)
        XCTAssertEqual(next.sample(at: 1).y, 700)
        XCTAssertEqual(next.sample(at: 1).speed, 0)
    }

    func testLyricDurationTracksPhraseAndPlaybackRate() {
        XCTAssertLessThan(LyricGlide.phrase(seconds: 0.6, rate: 2), LyricGlide.phrase(seconds: 0.6, rate: 1))
        XCTAssertEqual(LyricGlide.phrase(seconds: 0.01, rate: 1), 0.19)
        XCTAssertEqual(LyricGlide.phrase(seconds: 5, rate: 0.5), 0.61)
    }
}
