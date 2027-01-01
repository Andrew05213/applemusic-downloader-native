import XCTest
import Foundation
@testable import AMDLPrototype

final class GuestDiskTests: XCTestCase {
    private func fixture() throws -> GuestDisk {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let directory = root.appendingPathComponent("data/runtime")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        addTeardownBlock { try FileManager.default.removeItem(at: root) }
        let disk = GuestDisk(directory: directory, template: root.appendingPathComponent("template"))
        try image(disk.template)
        return disk
    }

    private func image(_ url: URL, last: UInt8 = 1) throws {
        var header = Data(repeating: 0, count: 1160)
        header[1080] = 0x53
        header[1081] = 0xef
        header.replaceSubrange(1128..<1144, with: [0x5d,0x3b,0xe5,0x26,0x49,0x26,0x4d,0x35,
                                                 0xb4,0xf5,0x2b,0x8e,0xc0,0x78,0x4c,last])
        header.replaceSubrange(1144..<1150, with: "AMDLV2".utf8)
        try header.write(to: url)
        let handle = try FileHandle(forWritingTo: url)
        defer { try? handle.close() }
        try handle.truncate(atOffset: 64 * 1024 * 1024)
    }

    func testOldMacDiskRequiresExplicitConfirmationAndKeepsIdentity() throws {
        let disk = try fixture()
        XCTAssertNil(try disk.inspect())
        let file = disk.directory.appendingPathComponent("data.img")
        try image(file)
        let legacy = try XCTUnwrap(disk.inspect())
        XCTAssertEqual(legacy.format, .shared)
        try disk.record(expected: legacy)
        XCTAssertNil(try disk.inspect())
        XCTAssertEqual(try GuestDisk.identify(file), legacy)
        try FileManager.default.moveItem(at: file, to: disk.directory.appendingPathComponent("saved"))
        XCTAssertThrowsError(try disk.inspect())
        try image(file)
        XCTAssertThrowsError(try disk.inspect())
        XCTAssertThrowsError(try disk.record(expected: legacy))
    }

    func testRejectUnknownDiskDuplicateAndLink() throws {
        let disk = try fixture()
        let file = disk.directory.appendingPathComponent("data.img")
        try image(file, last: 9)
        XCTAssertThrowsError(try disk.inspect())
        try image(file, last: 2)
        XCTAssertNil(try disk.inspect())
        try image(disk.directory.appendingPathComponent("data-amd64.img"))
        XCTAssertThrowsError(try disk.inspect())
        let other = try fixture()
        let link = other.directory.appendingPathComponent("data.img")
        try FileManager.default.createSymbolicLink(at: link, withDestinationURL: other.template)
        XCTAssertThrowsError(try other.inspect())
        let short = try fixture()
        try Data([0]).write(to: short.directory.appendingPathComponent("data.img"))
        XCTAssertThrowsError(try short.inspect())
    }
}
