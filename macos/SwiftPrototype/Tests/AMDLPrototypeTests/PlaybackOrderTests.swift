import Foundation
import XCTest
@testable import AMDLPrototype

final class PlaybackOrderTests: XCTestCase {
    private func song(_ number: Int) -> Song {
        Song(id: URL(fileURLWithPath: "/tmp/demo-\(number)"), title: "\(number)",
             style: "", cover: 0, local: true, duration: 8)
    }

    func testRepeatedTrackHasIndependentPosition() throws {
        let a = song(1)
        var order = PlaybackOrder([a, song(2), a], at: 2)
        let first = order.entries[0].id
        let current = try XCTUnwrap(order.currentID)
        XCTAssertNotEqual(current, first)
        order.remove(first)
        XCTAssertEqual(order.position, 1)
        XCTAssertEqual(order.currentID, current)
        order.remove(current)
        XCTAssertEqual(order.entries.count, 2)
        XCTAssertNil(order.select(first))
        XCTAssertEqual(order.currentID, current)
    }

    func testPromoteAndClearOnlyUpcoming() {
        var order = PlaybackOrder((1...5).map(song), at: 1)
        let current = order.currentID
        order.promote(order.entries[4].id)
        order.promote(order.entries[0].id)
        XCTAssertEqual(order.entries.map(\.song.title), ["1", "2", "5", "3", "4"])
        XCTAssertEqual(order.currentID, current)
        order.clearUpcoming()
        XCTAssertEqual(order.entries.map(\.song.title), ["1", "2"])
        XCTAssertTrue(order.hasPrevious)
        XCTAssertFalse(order.hasNext)
    }

    func testReorderingKeepsCurrentOccurrence() {
        var order = PlaybackOrder((1...4).map(song), at: 2)
        let current = order.currentID
        order.move(IndexSet(integer: 0), to: 4)
        XCTAssertEqual(order.position, 1)
        order.move(IndexSet(integer: 1), to: 0)
        XCTAssertEqual(order.currentID, current)
        XCTAssertFalse(order.hasPrevious)
        XCTAssertEqual(order.entries.map(\.song.title), ["3", "2", "4", "1"])
    }

    func testInsertionAndEmptyQueue() {
        var order = PlaybackOrder()
        order.clearUpcoming()
        XCTAssertNil(order.currentID)
        order.insert(song(1), next: true)
        let current = order.currentID
        order.insert(song(3), next: false)
        order.insert(song(2), next: true)
        XCTAssertEqual(order.entries.map(\.song.title), ["1", "2", "3"])
        XCTAssertEqual(order.currentID, current)
        order.remove(order.entries[1].id)
        XCTAssertEqual(order.entries.map(\.song.title), ["1", "3"])
    }

    @MainActor
    func testSpeedMuteAndStopWhileIdle() async {
        let player = Player()
        XCTAssertEqual(Player.speeds.map(Player.rateLabel), ["0.5×","0.75×","1×","1.25×","1.5×","2×"])
        player.setSpeed(1.5)
        player.setSpeed(0)
        player.setSpeed(.nan)
        XCTAssertEqual(player.speed, 1.5)
        XCTAssertEqual(player.effectiveSpeed, 0)
        player.volume = 0.72
        player.toggleMute()
        XCTAssertEqual(player.volume, 0)
        player.toggleMute()
        XCTAssertEqual(player.volume, 0.72)
        player.stop()
        XCTAssertEqual(player.speed, 1.5)
        XCTAssertEqual(player.position, 0)
        XCTAssertFalse(player.ready)
    }
}
