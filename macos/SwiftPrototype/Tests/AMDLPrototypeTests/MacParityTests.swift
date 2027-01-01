import Foundation
import XCTest
@testable import AMDLPrototype

final class MacParityTests: XCTestCase {
    func testVisibleCoverPriorityAndScrollOut() {
        let card = UUID(), release = UUID(), player = UUID()
        var state = CoverPriority()
        XCTAssertNil(state.winner)
        state.set(release, role: .detail)
        state.set(card, role: .preview)
        XCTAssertEqual(state.winner, release)
        state.set(player, role: .player)
        XCTAssertEqual(state.winner, player)
        state.set(player, role: nil)
        XCTAssertEqual(state.winner, release)
        state.set(release, role: nil)
        XCTAssertEqual(state.winner, card)
        state.set(card, role: nil)
        XCTAssertNil(state.winner)
    }

    func testChangingCoverPriorityDoesNotLeaveDuplicate() {
        let id = UUID()
        var state = CoverPriority()
        state.set(id, role: .preview)
        state.set(id, role: .detail)
        state.set(id, role: nil)
        XCTAssertNil(state.winner)
    }

    func testQueueRemovalRestoresNeighborOrLast() {
        let remaining = [UUID(), UUID(), UUID()]
        XCTAssertEqual(QueueFocus.neighbor(remaining, at: 1), remaining[1])
        XCTAssertEqual(QueueFocus.neighbor(remaining, at: 3), remaining[2])
        XCTAssertNil(QueueFocus.neighbor([], at: 0))
    }

    func testArtistWithoutLatestDoesNotStartPlayback() throws {
        let data = Data(#"{"resource":{"type":"artists","id":"23","title":"Artist","artist":"Artist"}}"#.utf8)
        let page = try CatalogPage(CatalogDestination(kind: .artists, id: "23", region: "jp"),
                                   JSONDecoder().decode(CatalogResult.self, from: data))
        XCTAssertNil(page.fallbackAlbum(hasPlayableHit: false))
    }

    @MainActor func testOfflineDiagnosticShape() async throws {
        let service = Service()
        let data = try await service.diagnostics()
        let root = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        XCTAssertEqual((root["runtime"] as? [String: Any])?["phase"] as? String, "unavailable")
        XCTAssertEqual((root["session"] as? [String: Any])?["state"] as? String, "runtime_unavailable")
        XCTAssertEqual((root["downloadTasks"] as? [String: Any])?["available"] as? Bool, false)
        XCTAssertNotNil((root["diagnostics"] as? [String: Any])?["events"])
        XCTAssertFalse(String(decoding: data, as: UTF8.self).contains(NSHomeDirectory()))
    }
}
