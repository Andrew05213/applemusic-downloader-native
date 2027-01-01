import Foundation

// The original Mac ARM64 images inherited the x64 ext4 ID. Never infer the
// owner of an unmarked shared-ID disk from the host CPU or its length.
struct GuestDisk {
    enum Format: String {
        case shared = "5d3be52649264d35b4f52b8ec0784c01"
        case arm64 = "5d3be52649264d35b4f52b8ec0784c02"
    }
    struct Identity: Equatable {
        let format: Format
        let inode: UInt64
        var stamp: Data { Data("mac-arm64-v1 \(format.rawValue) \(inode)\n".utf8) }
    }

    let directory: URL
    let template: URL
    private var image: URL { directory.appendingPathComponent("data.img") }
    private var marker: URL { directory.appendingPathComponent("data.img.mac-arm64") }

    private static func attributes(_ url: URL) throws -> [FileAttributeKey: Any]? {
        do { return try FileManager.default.attributesOfItem(atPath: url.path) }
        catch let error as CocoaError where error.code == .fileReadNoSuchFile || error.code == .fileNoSuchFile {
            return nil
        }
    }

    static func identify(_ url: URL) throws -> Identity? {
        guard let info = try attributes(url) else { return nil }
        let invalid = ProbeError("数据盘格式或大小异常，未覆盖原文件。请检查备份。")
        guard info[.type] as? FileAttributeType == .typeRegular,
              (info[.size] as? NSNumber)?.int64Value == 64 * 1024 * 1024,
              (info[.referenceCount] as? NSNumber)?.intValue == 1,
              let inode = (info[.systemFileNumber] as? NSNumber)?.uint64Value else { throw invalid }
        let file = try FileHandle(forReadingFrom: url)
        defer { try? file.close() }
        try file.seek(toOffset: 1024)
        guard let block = try file.read(upToCount: 136), block.count == 136,
              block[0x38] == 0x53, block[0x39] == 0xef,
              Array(block[0x78...]) == Array("AMDLV2".utf8) + [UInt8](repeating: 0, count: 10),
              let format = Format(rawValue: block[0x68..<0x78].map { String(format: "%02x", $0) }.joined())
        else { throw invalid }
        return Identity(format: format, inode: inode)
    }

    // Called with client.lock held, before the Go process can open data.img.
    func inspect() throws -> Identity? {
        for folder in [directory.deletingLastPathComponent(), directory] {
            if let info = try Self.attributes(folder), info[.type] as? FileAttributeType != .typeDirectory {
                throw ProbeError("数据目录异常，已停止启动")
            }
        }
        guard let source = try Self.identify(template) else { throw ProbeError("缺少 Guest 数据盘模板") }
        for name in ["data-amd64.img", "data-arm64.img"] {
            if try Self.attributes(directory.appendingPathComponent(name)) != nil {
                throw ProbeError("发现其他架构或重复的数据盘，请将不同客户端的数据目录分开。原文件已保留。")
            }
        }
        let disk = try Self.identify(image)
        if let meta = try Self.attributes(marker) {
            guard let disk, meta[.type] as? FileAttributeType == .typeRegular,
                  (meta[.size] as? NSNumber)?.intValue == disk.stamp.count,
                  try Data(contentsOf: marker) == disk.stamp else {
                throw ProbeError("数据盘与 Mac 架构记录不匹配，请检查原始资料库。")
            }
            return nil
        }
        guard let disk else { return nil }
        guard disk.format == .shared else { return nil }
        guard source.format == .shared else { throw ProbeError("数据盘属于其他架构，已保留原文件。") }
        return disk
    }

    func record(expected: Identity? = nil) throws {
        guard let disk = try Self.identify(image), expected == nil || expected == disk else {
            throw ProbeError("数据盘已发生变化，请重新启动检查")
        }
        if try Self.attributes(marker) == nil {
            try disk.stamp.write(to: marker, options: .withoutOverwriting)
        }
        guard try inspect() == nil else { throw ProbeError("无法确认数据盘架构") }
    }
}
