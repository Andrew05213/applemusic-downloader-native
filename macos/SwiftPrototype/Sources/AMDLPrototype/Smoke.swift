import Foundation
import Darwin

@MainActor
enum Smoke {
    private static func wait(_ seconds: Int, _ label: String,
                             until predicate: () throws -> Bool) async throws {
        let deadline = Date().addingTimeInterval(TimeInterval(seconds))
        while try !predicate() {
            guard Date() < deadline else { throw ProbeError(label + " 超时") }
            try await Task.sleep(nanoseconds: 100_000_000)
        }
    }

    private static func cycle(_ service: Service, _ resources: URL) async throws -> [String: Any] {
        service.start(resources: resources)
        try await wait(215, "Guest") {
            if let reason = service.failure { throw ProbeError(reason) }
            return service.readyMS != nil && service.snapshot?.session.state == "needs_login"
        }
        guard let runtime = service.snapshot?.runtime, let ms = service.readyMS,
              runtime.phase == "ready", runtime.guestMachine == "aarch64",
              let accelerator = runtime.accelerator else { throw ProbeError("Guest 状态不完整") }
        service.stop()
        try await wait(68, "EOF 关闭") { !service.running }
        guard service.failure == nil, service.exitCode == 0 else { throw ProbeError("服务退出异常") }
        var result: [String: Any] = ["guestMachine": "aarch64", "accelerator": accelerator,
                                     "readyMS": ms, "exitCode": 0, "session": "needs_login"]
        if let fallback = runtime.acceleratorFallback { result["acceleratorFallback"] = fallback }
        return result
    }

    static func run(service: Service, player: Player, resources: URL) async {
        var report: [String: Any] = ["passed": false, "realAccountsUsed": 0]
        var cycles = [[String: Any]]()
        var errors = [String]()
        do {
            try await wait(30, "加载") {
                if let problem = player.failure { throw ProbeError(problem) }
                return player.ready
            }
            player.play()
            try await wait(15, "首段") { player.playing && player.position > 0.5 }
            player.pause()
            try await wait(3, "暂停") { !player.playing }
            let paused = player.position
            try await Task.sleep(nanoseconds: 500_000_000)
            guard abs(player.position - paused) < 0.2 else { throw ProbeError("暂停后进度仍在变化") }
            player.seek(to: 11)
            try await wait(8, "向前定位") { abs(player.position - 11) < 0.4 }
            player.seek(to: 5)
            try await wait(8, "向后定位") { abs(player.position - 5) < 0.4 }
            player.play()
            try await wait(28, "播放结束") { player.ended }
            guard player.initServed, player.served.count >= 3, player.failure == nil,
                  player.position >= player.duration - 0.6 else { throw ProbeError("未完成分片播放") }
            report["playback"] = ["passed": true, "segmentsServed": player.served.sorted(),
                                  "duration": player.duration, "seekSeconds": [11, 5]] as [String: Any]
        } catch { errors.append(player.failure ?? error.localizedDescription) }
        player.close()

        do {
            for _ in 1...2 {
                let evidence = try await cycle(service, resources)
                cycles.append(evidence)
            }
        } catch {
            errors.append(error.localizedDescription)
            service.stop()
            try? await wait(70, "清理") { !service.running }
        }
        report["serviceCycles"] = cycles
        report["errors"] = errors
        report["passed"] = errors.isEmpty
        guard let data = try? JSONSerialization.data(withJSONObject: report, options: [.prettyPrinted, .sortedKeys])
        else { exit(2) }
        FileHandle.standardOutput.write(data + Data([10]))
        exit(errors.isEmpty ? 0 : 1)
    }
}
