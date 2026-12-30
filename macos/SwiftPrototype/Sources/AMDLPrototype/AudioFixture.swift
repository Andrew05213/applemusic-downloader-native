import Foundation
import Network

// The only inputs are TestStreamGeneratedAACFixture's receipt and its local AAC parts.
// No account, service URL or API key is exposed to the player.
struct AudioFixture {
    struct Receipt: Decodable {
        struct Stream: Decodable {
            struct Part: Decodable {
                let start: Double
                let duration: Double
            }
            let duration: Double
            let mime: String
            let timestampOffset: Double
            let segments: [Part]
        }
        let ok: Bool
        let mode: String
        let stream: Stream
    }

    let playlist: Data
    let directory: URL
    let count: Int
    let duration: Double

    init(directory: URL) throws {
        let raw = try Data(contentsOf: directory.appendingPathComponent("receipt.json"))
        let receipt = try JSONDecoder().decode(Receipt.self, from: raw)
        let stream = receipt.stream
        guard receipt.ok, receipt.mode == "stream", stream.mime == "audio/mp4; codecs=\"mp4a.40.2\"",
              (1...4096).contains(stream.segments.count), stream.timestampOffset == 0 else {
            throw ProbeError("需要零起点的 AAC-LC 合成分片")
        }
        var end = 0.0, longest = 0.0
        var entries = [String]()
        for (i, part) in stream.segments.enumerated() {
            guard abs(part.start - end) < 0.001, part.duration > 0, part.duration <= 120 else {
                throw ProbeError("分片时间轴不连续")
            }
            end += part.duration
            longest = max(longest, part.duration)
            let seconds = String(format: "%.6f", locale: Locale(identifier: "en_US_POSIX"), part.duration)
            entries.append("#EXTINF:\(seconds),\nsegment-\(i).m4s")
        }
        guard abs(end - stream.duration) < 0.001, end <= 86400 else {
            throw ProbeError("分片总时长不匹配")
        }
        self.directory = directory
        count = entries.count
        duration = end
        let lines = ["#EXTM3U", "#EXT-X-VERSION:7", "#EXT-X-PLAYLIST-TYPE:VOD",
                     "#EXT-X-TARGETDURATION:\(Int(ceil(longest)))", "#EXT-X-MEDIA-SEQUENCE:0",
                     "#EXT-X-MAP:URI=\"init.mp4\""] + entries + ["#EXT-X-ENDLIST", ""]
        playlist = Data(lines.joined(separator: "\n").utf8)
    }

    func part(_ name: String) throws -> (data: Data, type: String, index: Int?) {
        if name == "index.m3u8" { return (playlist, "application/vnd.apple.mpegurl", nil) }
        let index: Int?
        if name == "init.mp4" {
            index = nil
        } else {
            guard name.hasPrefix("segment-"), name.hasSuffix(".m4s"),
                  let i = Int(name.dropFirst(8).dropLast(4)), (0..<count).contains(i),
                  name == "segment-\(i).m4s" else { throw ProbeError("未知分片") }
            index = i
        }
        let file = directory.appendingPathComponent(name)
        let attributes = try file.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey])
        guard attributes.isRegularFile == true, attributes.isSymbolicLink != true, let size = attributes.fileSize,
              size > 0, size <= (index == nil ? 2 : 8) * 1024 * 1024 else {
            throw ProbeError("无效的音频分片")
        }
        return (try Data(contentsOf: file), "audio/mp4", index)
    }
}

// One nonpersistent HTTP request per connection, on IPv4 loopback only.
// All callbacks execute on the main queue. The tiny tone fixture is read one part at a time.
final class FixtureServer {
    private let fixture: AudioFixture
    private let listener: NWListener
    private let prefix = "/" + UUID().uuidString + "/"
    private var connections: [ObjectIdentifier: NWConnection] = [:]
    private(set) var served = Set<Int>()
    private(set) var servedInit = false
    private(set) var url: URL?
    private(set) var failed = false

    init(_ fixture: AudioFixture) throws {
        self.fixture = fixture
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        listener = try NWListener(using: parameters)
        listener.stateUpdateHandler = { [weak self] state in
            guard let self else { return }
            switch state {
            case .ready:
                guard let port = self.listener.port else { self.failed = true; return }
                self.url = URL(string: "http://127.0.0.1:\(port.rawValue)\(self.prefix)index.m3u8")
            case .failed: self.failed = true
            default: break
            }
        }
        listener.newConnectionHandler = { [weak self] connection in
            guard let self, self.connections.count < 16 else { connection.cancel(); return }
            let id = ObjectIdentifier(connection)
            self.connections[id] = connection
            connection.start(queue: .main)
            self.receive(connection, header: Data())
            DispatchQueue.main.asyncAfter(deadline: .now() + 8) { [weak self, weak connection] in
                if let connection { self?.close(connection) }
            }
        }
        listener.start(queue: .main)
    }

    func stop() {
        listener.cancel()
        connections.values.forEach { $0.cancel() }
        connections.removeAll()
    }

    private func close(_ connection: NWConnection) {
        connections.removeValue(forKey: ObjectIdentifier(connection))
        connection.cancel()
    }

    private func receive(_ connection: NWConnection, header: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 8192) { [weak self] data, _, done, error in
            guard let self else { connection.cancel(); return }
            guard let data, error == nil, header.count + data.count <= 16384 else {
                self.close(connection)
                return
            }
            let combined = header + data
            if let range = combined.range(of: Data("\r\n\r\n".utf8)) {
                let head = String(decoding: combined[..<range.lowerBound], as: UTF8.self)
                let content = self.response(head)
                connection.send(content: content, completion: .contentProcessed { [weak self] _ in
                    self?.close(connection)
                })
            } else if done {
                self.close(connection)
            } else {
                self.receive(connection, header: combined)
            }
        }
    }

    static func byteRange(_ value: String, count: Int) -> Range<Int>? {
        guard count > 0, value.hasPrefix("bytes=") else { return nil }
        let fields = value.dropFirst(6).split(separator: "-", omittingEmptySubsequences: false)
        guard fields.count == 2 else { return nil }
        if fields[0].isEmpty {
            guard let suffix = Int(fields[1]), suffix > 0 else { return nil }
            return max(0, count - suffix)..<count
        }
        guard let start = Int(fields[0]), start >= 0, start < count else { return nil }
        if fields[1].isEmpty { return start..<count }
        guard let end = Int(fields[1]), end >= start else { return nil }
        return start..<(min(end, count - 1) + 1)
    }

    private func response(_ request: String) -> Data {
        let lines = request.components(separatedBy: "\r\n")
        let parts = lines[0].split(separator: " ")
        guard parts.count == 3, parts[0] == "GET" || parts[0] == "HEAD",
              parts[1].hasPrefix(prefix),
              let file = try? fixture.part(String(parts[1].dropFirst(prefix.count))) else {
            return Data("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".utf8)
        }
        let size = file.data.count
        var range = 0..<size
        var status = "200 OK", extra = ""
        if let header = lines.first(where: { $0.lowercased().hasPrefix("range:") }) {
            let value = String(header.dropFirst(6)).trimmingCharacters(in: .whitespaces)
            guard let requested = Self.byteRange(value, count: size) else {
                return Data("HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */\(size)\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".utf8)
            }
            range = requested
            status = "206 Partial Content"
            extra = "Content-Range: bytes \(range.lowerBound)-\(range.upperBound - 1)/\(size)\r\n"
        }
        let headers = "HTTP/1.1 \(status)\r\nContent-Type: \(file.type)\r\nContent-Length: \(range.count)\r\n"
            + extra + "Accept-Ranges: bytes\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n"
        var result = Data(headers.utf8)
        if parts[0] == "GET" {
            result.append(file.data[range])
            if let index = file.index { served.insert(index) }
            else if file.type == "audio/mp4" { servedInit = true }
        }
        return result
    }
}
