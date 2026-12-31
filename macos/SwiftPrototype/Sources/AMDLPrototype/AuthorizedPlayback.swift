import Foundation
import Network

struct PlaybackStop: Decodable { let ok: Bool }

struct PlaybackReceipt: Decodable {
    struct Stream: Decodable {
        struct Segment: Decodable, Equatable {
            let start, duration: Double
        }
        let mime: String
        let duration, timestampOffset: Double
        let segments: [Segment]
    }

    let ok: Bool
    let mode: String
    let streamPath: String?
    let stream: Stream?
}

struct AuthorizedStreamDescriptor: Equatable {
    let path: String
    let duration: Double
    let segments: [PlaybackReceipt.Stream.Segment]
    let playlist: Data

    init(_ receipt: PlaybackReceipt) throws {
        guard receipt.ok, receipt.mode == "stream", let path = receipt.streamPath,
              path.range(of: #"^/api/native/playback/[a-f0-9]{32}\z"#, options: .regularExpression) != nil,
              let stream = receipt.stream else { throw ProbeError("播放服务返回的完整音频回执无效") }
        guard stream.mime == "audio/mp4; codecs=\"mp4a.40.2\"",
              stream.duration.isFinite, stream.duration > 0, stream.duration <= 86_400,
              stream.timestampOffset.isFinite, stream.timestampOffset <= 0, stream.timestampOffset >= -86_400,
              (1...4096).contains(stream.segments.count) else { throw ProbeError("播放服务返回的完整音频格式不受支持") }
        var end = 0.0, longest = 0.0
        var entries = [String]()
        for (index, part) in stream.segments.enumerated() {
            guard part.start.isFinite, abs(part.start - end) <= 0.001,
                  part.duration.isFinite, part.duration > 0, part.duration <= 120 else {
                throw ProbeError("播放服务返回的分片时间轴不连续")
            }
            end += part.duration
            longest = max(longest, part.duration)
            let seconds = String(format: "%.6f", locale: Locale(identifier: "en_US_POSIX"), part.duration)
            entries.append("#EXTINF:\(seconds),\nsegment-\(index).m4s")
        }
        guard abs(end - stream.duration) <= 0.001, end > 0, end <= 86_400 else {
            throw ProbeError("播放服务返回的分片总时长不匹配")
        }
        self.path = path
        duration = end
        segments = stream.segments
        let lines = ["#EXTM3U", "#EXT-X-VERSION:7", "#EXT-X-PLAYLIST-TYPE:VOD",
                     "#EXT-X-TARGETDURATION:\(Int(ceil(longest)))", "#EXT-X-MEDIA-SEQUENCE:0",
                     "#EXT-X-MAP:URI=\"init.mp4\""] + entries + ["#EXT-X-ENDLIST", ""]
        playlist = Data(lines.joined(separator: "\n").utf8)
    }
}

struct AuthorizedTrack: Equatable {
    let id, region: String
    let preview: URL?
}

// A loopback-only HLS shim. The bearer-protected wrapper owns the playback
// session; AVPlayer only sees random local part names and never an API token.
final class AuthorizedStreamServer {
    private let descriptor: AuthorizedStreamDescriptor
    private let api: DesktopAPI
    private let listener: NWListener
    private let prefix = "/" + UUID().uuidString.lowercased() + "/"
    private var connections = [ObjectIdentifier: NWConnection]()
    private var tasks = [UUID: Task<Void, Never>]()
    private var cache = [String: Data]()
    private var cacheBytes = 0
    private var stopped = false
    private(set) var url: URL?
    private(set) var failed = false

    init(_ descriptor: AuthorizedStreamDescriptor, api: DesktopAPI) throws {
        self.descriptor = descriptor
        self.api = api
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        listener = try NWListener(using: parameters)
        listener.stateUpdateHandler = { [weak self] state in
            guard let self, !self.stopped else { return }
            switch state {
            case .ready:
                guard let port = self.listener.port else { self.failed = true; return }
                self.url = URL(string: "http://127.0.0.1:\(port.rawValue)\(self.prefix)index.m3u8")
            case .failed: self.failed = true
            default: break
            }
        }
        listener.newConnectionHandler = { [weak self] connection in
            guard let self, !self.stopped, self.connections.count < 16 else { connection.cancel(); return }
            let id = ObjectIdentifier(connection)
            self.connections[id] = connection
            connection.start(queue: .main)
            self.receive(connection, header: Data())
            DispatchQueue.main.asyncAfter(deadline: .now() + 30) { [weak self, weak connection] in
                if let connection { self?.close(connection) }
            }
        }
        listener.start(queue: .main)
    }

    func stop() {
        guard !stopped else { return }
        stopped = true
        listener.cancel()
        connections.values.forEach { $0.cancel() }
        connections.removeAll()
        tasks.values.forEach { $0.cancel() }
        tasks.removeAll()
        cache.removeAll()
        cacheBytes = 0
    }

    private func close(_ connection: NWConnection) {
        connections.removeValue(forKey: ObjectIdentifier(connection))
        connection.cancel()
    }

    private func receive(_ connection: NWConnection, header: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 8192) { [weak self] data, _, done, error in
            guard let self, !self.stopped else { connection.cancel(); return }
            guard let data, error == nil, header.count + data.count <= 16384 else {
                self.close(connection)
                return
            }
            let combined = header + data
            if let range = combined.range(of: Data("\r\n\r\n".utf8)) {
                self.deliver(connection, request: String(decoding: combined[..<range.lowerBound], as: UTF8.self))
            } else if done {
                self.close(connection)
            } else {
                self.receive(connection, header: combined)
            }
        }
    }

    private func deliver(_ connection: NWConnection, request: String) {
        let lines = request.components(separatedBy: "\r\n")
        let parts = lines[0].split(separator: " ")
        guard parts.count == 3, parts[0] == "GET" || parts[0] == "HEAD", String(parts[1]).hasPrefix(prefix) else {
            send(connection, method: "GET", status: "404 Not Found", type: "text/plain", data: Data(), range: nil)
            return
        }
        let method = String(parts[0])
        let name = String(parts[1].dropFirst(prefix.count))
        if name == "index.m3u8" {
            send(connection, method: method, status: "200 OK", type: "application/vnd.apple.mpegurl",
                 data: descriptor.playlist, range: rangeHeader(lines))
            return
        }
        let part: String
        if name == "init.mp4" {
            part = "/init"
        } else if name.hasPrefix("segment-"), name.hasSuffix(".m4s"),
                  let index = Int(name.dropFirst(8).dropLast(4)),
                  (0..<descriptor.segments.count).contains(index), name == "segment-\(index).m4s" {
            part = "/segment/\(index)"
        } else {
            send(connection, method: method, status: "404 Not Found", type: "text/plain", data: Data(), range: nil)
            return
        }
        if let data = cache[name] {
            send(connection, method: method, status: "200 OK", type: "audio/mp4", data: data, range: rangeHeader(lines))
            return
        }
        let taskID = UUID(), connectionID = ObjectIdentifier(connection)
        let apiPath = descriptor.path + part
        let requestedRange = rangeHeader(lines)
        tasks[taskID] = Task { [weak self] in
            do {
                let data = try await api.playbackChunk(apiPath)
                guard !Task.isCancelled else { return }
                DispatchQueue.main.async {
                    self?.complete(taskID, connectionID, name, method, data, requestedRange)
                }
            } catch {
                guard !Task.isCancelled else { return }
                DispatchQueue.main.async { self?.chunkFailed(taskID, connectionID) }
            }
        }
    }

    private func complete(_ taskID: UUID, _ connectionID: ObjectIdentifier, _ name: String, _ method: String,
                          _ data: Data, _ range: String?) {
        tasks.removeValue(forKey: taskID)
        guard !stopped, let connection = connections[connectionID] else { return }
        cacheBytes += data.count
        if cacheBytes > 64 << 20 {
            cache.removeAll()
            cacheBytes = data.count
        }
        cache[name] = data
        send(connection, method: method, status: "200 OK", type: "audio/mp4", data: data, range: range)
    }

    private func chunkFailed(_ taskID: UUID, _ connectionID: ObjectIdentifier) {
        tasks.removeValue(forKey: taskID)
        guard !stopped, let connection = connections[connectionID] else { return }
        failed = true
        send(connection, method: "GET", status: "503 Service Unavailable", type: "text/plain", data: Data(), range: nil)
        close(connection)
    }

    private func rangeHeader(_ lines: [String]) -> String? {
        lines.first(where: { $0.lowercased().hasPrefix("range:") })
            .map { String($0.dropFirst(6)).trimmingCharacters(in: .whitespaces) }
    }

    private func send(_ connection: NWConnection, method: String, status: String, type: String,
                      data: Data, range: String?) {
        let size = data.count
        var selected = 0..<size, selectedStatus = status, extra = ""
        if let range, size > 0 {
            guard let requested = FixtureServer.byteRange(range, count: size) else {
                let message = "HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */\(size)\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                connection.send(content: Data(message.utf8), completion: .contentProcessed { _ in self.close(connection) })
                return
            }
            selected = requested
            selectedStatus = "206 Partial Content"
            extra = "Content-Range: bytes \(requested.lowerBound)-\(requested.upperBound - 1)/\(size)\r\n"
        }
        let headers = "HTTP/1.1 \(selectedStatus)\r\nContent-Type: \(type)\r\nContent-Length: \(selected.count)\r\n"
            + extra + "Accept-Ranges: bytes\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n"
        var response = Data(headers.utf8)
        if method == "GET", selected.count > 0 { response.append(contentsOf: data[selected]) }
        connection.send(content: response, completion: .contentProcessed { [weak self] _ in self?.close(connection) })
    }
}
