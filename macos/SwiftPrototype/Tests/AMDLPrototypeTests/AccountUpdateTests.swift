import XCTest
import Foundation
@testable import AMDLPrototype

final class AccountUpdateTests: XCTestCase {
    func testDialSelectionAndInternationalNumbers() {
        XCTAssertEqual(AccountInput("138 0000-0000").value, "+8613800000000")
        XCTAssertEqual(AccountInput("86 (138) 0000 0000").value, "+8613800000000")
        XCTAssertEqual(AccountInput("00 44 7700 900123").value, "+447700900123")
        XCTAssertEqual(AccountInput("+1 (202) 555-0100", dial: "+").value, "+12025550100")
        XCTAssertEqual(AccountInput("12345678", dial: "+852").value, "+85212345678")
        XCTAssertEqual(AccountInput("12345678", dial: "+358").value, "+35812345678")
        XCTAssertTrue(AccountInput("00447700900123").explicit)
        let email = AccountInput(" listener+86@example.com ")
        XCTAssertTrue(email.email)
        XCTAssertEqual(email.value, "listener+86@example.com")
        XCTAssertEqual(AccountInput(" alias ").value, "alias")
    }

    func testLocalPrefixesAndBadInput() {
        XCTAssertEqual(AccountInput("07700 900123", dial: "+44").value, "+447700900123")
        XCTAssertEqual(AccountInput("090-1234-5678", dial: "+81").value, "+819012345678")
        XCTAssertEqual(AccountInput("0412 345 678", dial: "+61").value, "+61412345678")
        XCTAssertEqual(AccountInput("0612345678", dial: "+33").value, "+33612345678")
        XCTAssertNil(AccountInput("0612345678", dial: "+39").value)
        XCTAssertNil(AccountInput("12345678", dial: "+012").value)
        for invalid in ["+", "++44", "00", "+abc", "12+3456789", "+012345678", "+1234567890123456"] {
            XCTAssertNil(AccountInput(invalid).value)
        }
    }

    func testVerificationAndIndicators() {
        XCTAssertTrue(AccountInput.validCode("000000"))
        for sample in ["", "12345", "1234567", "12345 ", "12345x", "１２３４５６"] {
            XCTAssertFalse(AccountInput.validCode(sample))
        }
        XCTAssertEqual(AccountIndicator(state: nil, available: true), .offline)
        XCTAssertEqual(AccountIndicator(state: "needs_login", available: true), .connected)
        XCTAssertEqual(AccountIndicator(state: "needs_2fa", available: false), .checking)
        XCTAssertEqual(AccountIndicator(state: "authenticated", available: false), .limited)
        XCTAssertEqual(AccountIndicator(state: "authenticated", available: true), .ready)
    }

    private func release(_ version: String, state: String = "uploaded", size: Int = 1024) -> [String: Any] {
        let name = AppVersion.installer(version)
        return ["draft": false, "tag_name": "v" + version, "prerelease": version.contains("-beta."),
                "assets": [["name": name, "state": state, "size": size],
                           ["name": name + ".sha256", "state": "uploaded", "size": 100]]]
    }

    func testBothAssetsMustBeUploadedAndNonempty() throws {
        for index in 0...1 {
            for fields: [String: Any] in [[:], ["size": 1], ["size": 1, "state": "open"],
                                           ["state": "uploaded", "size": 0], ["state": "uploaded", "size": -1]] {
                var item = release("1.1.1")
                var files = try XCTUnwrap(item["assets"] as? [[String: Any]])
                files[index] = fields.merging(["name": files[index]["name"]!]) { old, _ in old }
                item["assets"] = files
                let data = try JSONSerialization.data(withJSONObject: item)
                let candidate = try JSONDecoder().decode(AppVersion.Release.self, from: data)
                XCTAssertFalse(candidate.containsPair(for: "1.1.1"))
            }
        }
    }

    func testStableFastPathAndMissingMacRelease() async throws {
        var routes = [String]()
        let current = try await AppVersion.lookup(current: "1.1.0") { route in
            routes.append(route)
            return try JSONSerialization.data(withJSONObject: self.release("1.1.0", size: 0))
        }
        XCTAssertNil(current)
        XCTAssertEqual(routes, ["/latest"])
        routes.removeAll()
        let available = try await AppVersion.lookup(current: "1.1.0") { route in
            routes.append(route)
            if route == "/latest" { return try JSONSerialization.data(withJSONObject: self.release("1.1.2", size: 0)) }
            return try JSONSerialization.data(withJSONObject: [self.release("1.1.1"), self.release("1.1.3-beta.1")])
        }
        XCTAssertEqual(routes, ["/latest", "?per_page=30"])
        XCTAssertEqual(available, "1.1.1")
        let direct = try await AppVersion.lookup(current: "1.1.0") { route in
            XCTAssertEqual(route, "/latest")
            return try JSONSerialization.data(withJSONObject: self.release("1.1.1"))
        }
        XCTAssertEqual(direct, "1.1.1")
        let beta = try await AppVersion.lookup(current: "1.1.0-beta.2") { route in
            XCTAssertEqual(route, "?per_page=30")
            return try JSONSerialization.data(withJSONObject: [self.release("1.1.0-beta.4")])
        }
        XCTAssertEqual(beta, "1.1.0-beta.4")
    }

    func testConcurrentChecksShareOnlyInFlightWork() async throws {
        let checks = UpdateRequests()
        let values = try await withThrowingTaskGroup(of: String?.self) { group in
            for _ in 0..<8 {
                group.addTask {
                    try await checks.check {
                        try await Task.sleep(for: .milliseconds(200))
                        return UUID().uuidString
                    }
                }
            }
            var replies = Set<String>()
            for try await value in group { if let value { replies.insert(value) } }
            return replies
        }
        XCTAssertEqual(values.count, 1)
        do {
            _ = try await checks.check { throw ProbeError("simulated") }
            XCTFail("Expected error")
        } catch is ProbeError { }
        let next = try await checks.check { "retry" }
        XCTAssertEqual(next, "retry")
    }
}
