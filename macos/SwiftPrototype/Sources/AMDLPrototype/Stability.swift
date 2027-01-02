import Foundation

struct StabilitySample: Codable {
    let elapsedMS, requestMS, positionMS, appKiB, serviceKiB, guestKiB: Int
    let startMS: Int?
}

enum StabilityPolicy {
    static func count(_ requested: String?) throws -> Int {
        guard let count = Int(requested ?? "12"), [12, 180].contains(count) else {
            throw ProbeError("持续运行检查次数无效")
        }
        return count
    }

    // Read resident memory only. No command arguments or process list are retained.
    static func memory(_ table: String, app: Int32, service: Int32) throws -> [Int] {
        var values = [0, 0, 0]
        for line in table.split(separator: "\n") {
            let fields = line.split(maxSplits: 3, whereSeparator: { $0.isWhitespace })
            guard fields.count == 4, let pid = Int32(fields[0]), let parent = Int32(fields[1]),
                  let rss = Int(fields[2]), rss > 0 else { continue }
            if pid == app { values[0] = rss }
            if pid == service && parent == app { values[1] = rss }
            if parent == service && fields[3].contains("qemu-system") { values[2] += rss }
        }
        guard values.allSatisfy({ $0 > 0 }) else { throw ProbeError("未能采集应用、服务与 Guest 的内存") }
        return values
    }

    static func readMemory(service: Int32) throws -> [Int] {
        let process = Process(), output = Pipe()
        process.executableURL = URL(fileURLWithPath: "/bin/ps")
        process.arguments = ["-axww", "-o", "pid,ppid,rss,comm"]
        process.standardOutput = output
        try process.run()
        let bytes = output.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        guard process.terminationStatus == 0 else { throw ProbeError("资源采样失败") }
        return try memory(String(decoding: bytes, as: UTF8.self),
                          app: ProcessInfo.processInfo.processIdentifier, service: service)
    }
}

extension Smoke {
    static func stability(_ service: Service, api: DesktopAPI, library: Library,
                          player: Player) async throws -> [String: Any] {
        let env = ProcessInfo.processInfo.environment
        let count = try StabilityPolicy.count(env["AMDL_SOAK_SAMPLES"])
        let songs = library.tracks
        guard let pid = service.smokeProcessID, let dir = env["AMDL_CAPTURE_DIR"],
              service.profile.temporary, songs.count == 6,
              songs.allSatisfy({ !$0.local && $0.id.isFileURL && $0.duration > 25 }) else {
            throw ProbeError("缺少隔离的持续运行环境")
        }
        let trace = URL(fileURLWithPath: dir).appendingPathComponent("stability.json")
        let pages: [SectionID] = [.music, .queue, .downloads, .favorites, .history, .service]
        var samples = [StabilitySample]()
        var loads = 0, resumes = 0, seeks = 0
        let activity = ProcessInfo.processInfo.beginActivity(options: .userInitiated,
                                                             reason: "Mac ARM64 playback regression")
        defer { ProcessInfo.processInfo.endActivity(activity) }
        let start = ProcessInfo.processInfo.systemUptime
        func elapsed() -> Double { ProcessInfo.processInfo.systemUptime - start }
        defer {
            library.stopPlayback()
            player.setSpeed(1)
        }

        for i in 0..<count {
            let row = (i / 2) % songs.count
            var startMS: Int?
            if i.isMultiple(of: 2) {
                library.page = pages[row]
                player.setSpeed(1)
                let loadStart = elapsed()
                library.select(songs[row], list: songs)
                do {
                    try await wait(8, "持续运行起播") {
                        if player.failure != nil { throw ProbeError("合成音频载入失败") }
                        return player.playing && player.position > 0.2
                    }
                } catch {
                    throw ProbeError("起播失败 #\(loads + 1) 样本 \(row) \(player.fixtureObservation)")
                }
                startMS = Int((elapsed() - loadStart) * 1000)
                loads += 1
            } else {
                player.pause()
                try await wait(3, "持续运行暂停") { !player.playing }
                player.setSpeed(i % 4 == 1 ? 0.75 : 1.25)
                player.seek(to: 3)
                try await wait(4, "持续运行定位") { abs(player.position - 3) < 0.5 }
                seeks += 1
                player.play()
                try await wait(4, "持续运行恢复") { player.playing && player.position > 3.2 }
                resumes += 1
            }
            let before = player.position
            let due = Double(i + 1) * 10
            let delay = due - elapsed()
            guard delay > 1 else { throw ProbeError("持续运行操作超时") }
            try await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
            let requestStart = elapsed()
            let active = try await api.activeJobs()
            let history = try await api.history(HistoryPage())
            let state = try await api.settingsSnapshot()
            let latency = Int((elapsed() - requestStart) * 1000)
            guard service.running, service.smokeProcessID == pid, service.online?.api === api,
                  service.failure == nil, state.runtime.phase == "ready", state.runtime.guestMachine == "aarch64",
                  state.session.state == "needs_login", active.jobs?.isEmpty == true, history.jobs?.isEmpty == true,
                  library.current == songs[row], player.failure == nil, player.playing, player.initServed,
                  player.position > before + 0.5 else {
                throw ProbeError("持续检查第 \(i + 1) 次播放或服务状态异常")
            }
            let rss = try await Task.detached { try StabilityPolicy.readMemory(service: pid) }.value
            samples.append(StabilitySample(elapsedMS: Int(elapsed() * 1000), requestMS: latency,
                                           positionMS: Int(player.position * 1000), appKiB: rss[0],
                                           serviceKiB: rss[1], guestKiB: rss[2], startMS: startMS))
            try JSONEncoder().encode(samples).write(to: trace, options: .atomic)
            if samples.count == 1 || samples.count.isMultiple(of: 6) {
                let status = "Stability \(samples.count)/\(count), API \(latency) ms, RSS KiB \(rss)\n"
                FileHandle.standardError.write(Data(status.utf8))
            }
        }
        return ["samples": samples.count, "seconds": Int(elapsed()), "loads": loads, "resumes": resumes,
                "seeks": seeks, "pages": pages.count, "intervalSeconds": 10]
    }
}
