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

    private static func cycle(_ service: Service, _ resources: URL, whileReady: () async throws -> Void) async throws -> [String: Any] {
        service.start(resources: resources)
        try await wait(215, "Guest") {
            if let reason = service.failure { throw ProbeError(reason) }
            return service.readyMS != nil && service.snapshot?.session.state == "needs_login"
        }
        guard let runtime = service.snapshot?.runtime, let ms = service.readyMS,
              runtime.phase == "ready", runtime.guestMachine == "aarch64",
              let accelerator = runtime.accelerator else { throw ProbeError("Guest 状态不完整") }
        try await whileReady()
        service.stop()
        try await wait(68, "EOF 关闭") { !service.running }
        guard service.failure == nil, service.exitCode == 0 else { throw ProbeError("服务退出异常") }
        var result: [String: Any] = ["guestMachine": "aarch64", "accelerator": accelerator,
                                     "readyMS": ms, "exitCode": 0, "session": "needs_login"]
        if let fallback = runtime.acceleratorFallback { result["acceleratorFallback"] = fallback }
        return result
    }

    private static func preview(_ library: Library, _ player: Player, _ folder: URL) async throws {
        let songs = library.tracks
        guard songs.count == 6, songs.allSatisfy({ !$0.local && $0.duration > 25 })
        else { throw ProbeError("精选分片缺失") }
        library.page = .music
        library.query = "夏至"
        guard library.visible == [songs[2]] else { throw ProbeError("搜索结果错误") }
        library.toggleFavorite(songs[0])
        library.toggleFavorite(songs[2])
        library.page = .favorites
        guard library.visible == [songs[0], songs[2]] else { throw ProbeError("收藏结果错误") }
        library.page = .music
        library.dark = false
        library.select(songs[0], list: songs)
        try await wait(20, "精选起播") { player.playing && player.position > 0.5 }
        player.seek(to: 13)
        try await wait(10, "精选定位") { player.position > 12 && player.initServed }
        try await Capture.save("library-light", in: folder)
        library.dark = true
        library.move(1)
        try await wait(20, "切歌") {
            player.playing && player.position > 0.5 && library.history.first == songs[1]
        }
        player.seek(to: 7)
        try await wait(10, "第二首定位") { player.position > 6 && player.initServed }
        library.move(1)
        try await wait(20, "专辑同名曲") {
            player.playing && player.position > 0.4 && library.history.first == songs[2]
        }
        player.seek(to: 12)
        try await wait(10, "歌词定位") { player.position > 11 && player.initServed }
        try await Capture.save("library-dark", in: folder)
        library.expanded = true
        try await Capture.save("lyrics", in: folder)
        library.expanded = false
        for (page, name) in [(SectionID.playlists, "playlists"), (.favorites, "favorites"),
                             (.history, "history"), (.queue, "queue")] {
            library.page = page
            try await Capture.save(name, in: folder)
        }
        library.navigate(true)
        guard library.page == .history else { throw ProbeError("返回失败") }
        library.navigate(false)
        guard library.page == .queue else { throw ProbeError("前进失败") }
        library.dark = false
        library.page = .service
        try await Capture.save("service", in: folder)
    }

    private static func onlineCheck(_ service: Service, _ library: Library, _ player: Player,
                                    _ folder: URL) async throws -> [String: Any] {
        guard let online = service.online, online.session.state == "needs_login"
        else { throw ProbeError("未获得独立的未登录会话") }
        library.dark = false
        library.page = .account
        try await Capture.save("account", in: folder)
        await online.refresh()
        guard online.jobsRead, online.jobError.isEmpty, online.jobs.isEmpty else {
            throw ProbeError("新会话队列检查失败")
        }
        library.page = .downloads
        library.dark = true
        try await Capture.save("downloads", in: folder)
        library.page = .search
        library.dark = false
        try await Capture.save("discover", in: folder)
        library.searchTerm = "Clair de lune"
        online.term = library.searchTerm
        online.search()
        try await wait(30, "公共曲库") { !online.searching }
        var result: [String: Any] = ["account": "needs_login", "jobs": online.jobs.count,
                                    "songCount": online.songs.count, "preview": "unavailable",
                                    "catalog": online.searchError.isEmpty ? "ok" : "unavailable"]
        if let first = online.songs.firstIndex(where: { $0.clip != nil }),
           let song = online.songs[first].previewSong(index: first) {
            library.select(song, list: [song])
            try await wait(30, "公开试听") {
                player.failure != nil || (player.playing && player.position > 1)
            }
            if player.failure == nil {
                result["preview"] = "playing"
                result["position"] = player.position
            } else { result["preview"] = "failed" }
        }
        try await Capture.save("search", in: folder)
        guard online.session.state == "needs_login" else { throw ProbeError("登录状态变化") }
        player.close()
        return result
    }

    static func run(service: Service, player: Player, resources: URL, library: Library) async {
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
            for attempt in 1...2 {
                let evidence = try await cycle(service, resources) {
                    if attempt == 1, let output = ProcessInfo.processInfo.environment["AMDL_CAPTURE_DIR"] {
                        try await preview(library, player, URL(fileURLWithPath: output, isDirectory: true))
                        let folder = URL(fileURLWithPath: output, isDirectory: true)
                        report["online"] = try await onlineCheck(service, library, player, folder)
                        report["screenshots"] = ["library-light", "library-dark", "service", "account",
                                                 "downloads", "discover", "search", "lyrics",
                                                 "playlists", "favorites", "history", "queue"]
                    }
                }
                cycles.append(evidence)
            }
        } catch {
            errors.append(error.localizedDescription)
            service.stop()
            try? await wait(70, "清理") { !service.running }
        }
        player.close()
        report["serviceCycles"] = cycles
        report["errors"] = errors
        report["passed"] = errors.isEmpty
        guard let data = try? JSONSerialization.data(withJSONObject: report, options: [.prettyPrinted, .sortedKeys])
        else { exit(2) }
        FileHandle.standardOutput.write(data + Data([10]))
        exit(errors.isEmpty ? 0 : 1)
    }
}
