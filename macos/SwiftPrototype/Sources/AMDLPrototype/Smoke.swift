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

    private static func cycle(_ service: Service, _ resources: URL, attempt: Int,
                              whileReady: () async throws -> Void) async throws -> [String: Any] {
        if attempt != 3 { service.start(resources: resources) }
        if let output = ProcessInfo.processInfo.environment["AMDL_CAPTURE_DIR"],
           !FileManager.default.fileExists(atPath: URL(fileURLWithPath: output).appendingPathComponent("startup.png").path) {
            try await Capture.save("startup", in: URL(fileURLWithPath: output, isDirectory: true))
        }
        try await wait(215, "Guest") {
            if attempt == 3 && service.retryDelay != nil { return false }
            if let reason = service.failure { throw ProbeError(reason) }
            return service.readyMS != nil && service.snapshot?.session.state == "needs_login"
        }
        guard let runtime = service.snapshot?.runtime, let ms = service.readyMS,
              runtime.phase == "ready", runtime.guestMachine == "aarch64",
              let accelerator = runtime.accelerator else { throw ProbeError("Guest 状态不完整") }
        try await whileReady()
        if attempt == 2 {
            try service.interruptSmokeConnection()
            try await wait(68, "异常退出重试") { service.retryDelay != nil && !service.running }
            guard service.retryCount == 1, service.exitCode == 0, service.failure != nil
            else { throw ProbeError("服务没有进入预期的重试状态") }
        } else {
            service.stop()
            try await wait(68, "EOF 关闭") { !service.running }
            guard service.failure == nil, service.exitCode == 0 else { throw ProbeError("服务退出异常") }
        }
        var result: [String: Any] = ["guestMachine": "aarch64", "accelerator": accelerator,
                                     "readyMS": ms, "exitCode": 0, "session": "needs_login"]
        result["start"] = attempt == 3 ? "automatic" : "manual"
        result["stop"] = attempt == 2 ? "unexpectedEOF" : "manual"
        result["runtimeMS"] = runtime.timings
        if let fallback = runtime.acceleratorFallback { result["acceleratorFallback"] = fallback }
        return result
    }

    private static func preview(_ library: Library, _ player: Player, _ folder: URL, settings: PreferencesStore) async throws {
        guard library.tracks.isEmpty, !library.hasSelection,
              !FileManager.default.fileExists(atPath: AppDelegate.resources.appendingPathComponent("AudioFixture").path)
        else { throw ProbeError("安装包不应包含演示资料库") }
        library.page = .music
        library.dark = false
        try await Capture.save("local-empty", in: folder)
        library.installTestAudio(AppDelegate.fixture)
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
        let firstLevel = player.level
        try await wait(3, "音量采样") { player.level != nil && player.level != firstLevel && (player.level ?? 0) > 0 }
        try await Capture.save("lyrics", in: folder)
        library.lyricsVisible = false
        try await Capture.save("player-cover", in: folder)
        library.lyricsVisible = true
        player.seek(to: 11)
        try await Capture.portrait(library, player: player, settings: settings, in: folder)
        library.playerActivity.wake()
        try await wait(8, "播放页闲置") { library.playerActivity.idle }
        try await Capture.save("player-idle", in: folder)
        library.playerActivity.wake()
        guard !library.playerActivity.idle else { throw ProbeError("播放页唤醒失败") }
        player.seek(to: 35)
        try await wait(6, "间奏定位") { player.position > 34 }
        try await Capture.save("interlude", in: folder)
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

    private static func transportCheck(_ library: Library, _ player: Player, _ folder: URL) async throws -> [String: Any] {
        let songs = library.tracks
        guard songs.count == 6 else { throw ProbeError("缺少队列验收曲目") }
        library.page = .music
        library.dark = false
        library.select(songs[2], list: songs)
        try await wait(20, "队列起播") { player.playing && player.position > 0.5 }
        player.seek(to: 10)
        try await wait(10, "队列定位") { player.position > 9 }
        let current = library.order.currentID
        let promoted = library.order.entries[5].id
        let start = player.position
        library.moveUpNext(promoted)
        player.setSpeed(1.25)
        try await wait(6, "播放中切换倍速") { player.effectiveSpeed == 1.25 && player.position > start }
        library.transportPanel = .queue
        try await Capture.save("player-queue", in: folder)
        guard current == library.order.currentID, library.order.entries[3].id == promoted,
              player.playing && player.position > start else { throw ProbeError("编辑队列中断了当前播放") }
        library.transportPanel = .speed
        try await Capture.save("player-speed", in: folder)
        library.transportPanel = nil
        player.pause()
        try await wait(4, "倍速暂停") { !player.playing }
        player.setSpeed(0.75)
        try await Task.sleep(nanoseconds: 300_000_000)
        guard player.effectiveSpeed == 0 && !player.playing else { throw ProbeError("调整倍速意外起播") }
        player.play()
        try await wait(5, "倍速恢复") { player.playing && player.effectiveSpeed == 0.75 }
        library.expanded = true
        try await Task.sleep(nanoseconds: 400_000_000)
        library.transportPanel = .queue
        try await Capture.save("player-expanded-queue", in: folder)
        library.transportPanel = nil
        library.expanded = false
        library.removeEntry(library.order.entries[0].id)
        guard library.order.position == 1 && current == library.order.currentID else {
            throw ProbeError("移除之前的曲目导致队列定位错误")
        }
        library.move(1)
        try await wait(20, "切歌保留倍速") {
            library.order.currentID == promoted && player.playing && player.effectiveSpeed == 0.75
        }
        library.clearUpcoming()
        guard library.queue.count == 3 && !library.order.hasNext && player.playing else {
            throw ProbeError("清空待播失败")
        }
        library.stopPlayback()
        guard !library.hasSelection && !player.playing && !player.ready && player.position == 0 else {
            throw ProbeError("未能停止播放")
        }
        player.setSpeed(1)
        library.select(songs[2], list: songs, play: false)
        try await wait(20, "停止后重新载入") { player.ready && !player.playing }
        library.page = .service
        return ["editing": true, "activeRate": 1.25, "resumedRate": 0.75, "nextRate": 0.75,
                "pausedStayedPaused": true, "stopped": true, "reloaded": true]
    }

    private static func settingsCheck(_ service: Service, _ library: Library, _ folder: URL) async throws {
        let store = service.settings
        guard let api = service.online?.api else { throw ProbeError("设置服务不可用") }
        let views: [(SettingsPage, Bool, String)] = [
            (.general, false, "settings-general"), (.download, false, "settings-download"),
            (.download, true, "settings-regions"), (.artwork, false, "settings-lyrics"),
            (.artwork, true, "settings-artwork"), (.naming, false, "settings-naming"),
            (.cache, false, "settings-cache"), (.account, false, "settings-account"),
            (.about, false, "settings-about")
        ]
        for (page, secondary, name) in views {
            store.page = page
            store.secondary = secondary
            try await Capture.save(name, in: folder)
            if page == .download && secondary {
                let original = store.draft.preferences.useSongInfoForPlaylist
                store.draft.preferences.useSongInfoForPlaylist = false
                try await Capture.save("playlist-tag-warning", in: folder)
                store.draft.preferences.useSongInfoForPlaylist = original
            }
            if page == .general {
                MusicAppearance.shared.accent = .ice
                try await Capture.save("accent-ice", in: folder)
                MusicAppearance.shared.accent = .red
            }
            if page == .about {
                let image = AppVersion.installer("1.2.0")
                let candidate = AppVersion.Release(assets: [.init(name: image, state: "uploaded", size: 128), .init(name: image + ".sha256", state: "uploaded", size: 128)],
                                                   tag_name: "v1.2.0", draft: false, prerelease: false)
                store.updatePreview = try AppVersion.newest([candidate], current: AppVersion.current)
                defer { store.updatePreview = nil }
                guard store.updatePreview == "1.2.0" else { throw ProbeError("模拟更新匹配失败") }
                try await Capture.save("update-preview", in: folder)
            }
            if page == .account {
                store.showRuntime = true
                try await Capture.save("settings-runtime", in: folder)
                store.showRuntime = false
            }
        }
        store.page = nil
        library.dark = true
        try await Capture.save("settings-dark", in: folder)
        library.dark = false
        let testOutput = folder.appendingPathComponent("Test Output", isDirectory: true)
        try FileManager.default.createDirectory(at: testOutput, withIntermediateDirectories: true)
        let originalCover = store.saved.preferences.embedCover
        store.draft.preferences.embedCover = !originalCover
        await store.chooseDirectory(testOutput.path)
        guard store.saved.directory != nil, store.draft.preferences.embedCover != originalCover, store.saved.preferences.embedCover == originalCover,
              service.startupMS.count == 3 else { throw ProbeError("目录独立保存或启动计时检查失败") }
        store.draft.preferences.embedCover = false
        store.draft.preferences.songFileFormat = "{tracknum:02d} - {title}"
        store.draft.preferences.folderFormat = "{year} - {album}"
        store.draft.preferences.lyricsFormat = "ttml"
        store.draft.preferences.metadataRegion = "jp"
        store.draft.concurrency = 5
        store.draft.quality = "flac"
        store.draft.existing = "fail"
        let expected = store.draft
        await store.save()
        let fetched = try await api.preferences()
        let counts = try await api.concurrency()
        guard store.problem == nil, store.saved.preferences == expected.preferences,
              fetched.settings == expected.preferences, counts.downloadConcurrency == 5,
              store.saved.directory == testOutput.resolvingSymlinksInPath().path,
              store.saved.quality == "flac", store.saved.existing == "fail"
        else { throw ProbeError("下载设置回读失败") }
        try await wait(8, "设置目录") {
            service.snapshot?.downloadDirectory == store.saved.directory
        }
        await store.reload()
        guard store.problem == nil, store.saved.preferences == fetched.settings, store.saved.concurrency == 5,
              store.saved.directory == testOutput.resolvingSymlinksInPath().path else { throw ProbeError("设置刷新失败") }
        let summary = try await service.diagnostics()
        guard let exported = try JSONSerialization.jsonObject(with: summary) as? [String: Any],
              exported["schemaVersion"] as? Int == 2, exported["exportedAt"] is String,
              exported["loginTimeline"] is [Any],
              (exported["runtime"] as? [String: Any])?["phase"] as? String == "ready",
              (exported["diagnostics"] as? [String: Any])?["events"] is [Any],
              let download = exported["downloadTasks"] as? [String: Any],
              download["available"] as? Bool == true, (download["jobs"] as? [Any])?.isEmpty == true,
              let events = exported["runtimeEvents"] as? [[String: Any]],
              events.contains(where: { $0["phase"] as? String == "ready" }),
              let jobs = exported["downloadDiagnostics"] as? [Any], jobs.isEmpty else {
            throw ProbeError("诊断统计检查失败")
        }
        guard !String(decoding: summary, as: UTF8.self).contains(testOutput.path) else {
            throw ProbeError("诊断包含下载位置")
        }
    }

    private static func checkRestoredSettings(_ service: Service) async throws {
        guard let api = service.online?.api else { throw ProbeError("设置服务不可用") }
        let restored = try await api.preferences()
        let count = try await api.concurrency()
        guard restored.settings == service.settings.saved.preferences, count.downloadConcurrency == 5,
              restored.settings.folderFormat == "{year} - {album}" else { throw ProbeError("设置恢复失败") }
        await service.settings.save(reset: true)
        let reset = try await api.preferences()
        let resetCount = try await api.concurrency()
        guard service.settings.problem == nil, !reset.overridden, !resetCount.overridden,
              reset.settings == reset.defaults, resetCount.downloadConcurrency == resetCount.defaultDownloadConcurrency,
              service.settings.saved.quality == "alac", service.settings.saved.existing == "skip" else {
            throw ProbeError("重置失败")
        }
    }

    private static func onlineCheck(_ service: Service, _ library: Library, _ player: Player,
                                    _ folder: URL) async throws -> [String: Any] {
        guard let online = service.online, online.session.state == "needs_login"
        else { throw ProbeError("未获得独立的未登录会话") }
        library.dark = false
        library.page = .account
        try await Capture.save("account", in: folder)
        for (preview, name) in [(AccountPreview.phone, "account-phone"), (.custom, "account-custom"),
                                (.email, "account-email")] {
            online.accountPreview = preview
            try await Capture.save(name, in: folder)
        }
        library.page = .music
        library.dark = true
        online.accountPreview = .verification
        try await wait(6, "自动定位双重认证") { library.page == .account && !library.expanded }
        try await Capture.save("account-verification", in: folder)
        online.accountPreview = nil
        library.dark = false
        guard online.session.state == "needs_login" else { throw ProbeError("账号预览影响了实际会话") }
        await online.refresh()
        await online.loadCapabilities()
        guard online.jobsRead, online.jobError.isEmpty, online.jobs.isEmpty else {
            throw ProbeError("新会话队列检查失败")
        }
        guard online.capabilities != nil, online.capabilitiesError.isEmpty else {
            throw ProbeError("下载能力检查失败")
        }
        let request = CreateJobRequest(
            urlText: "https://music.apple.com/us/album/example/123\nhttps://music.apple.com/us/song/example/456",
            quality: "aac", existingPolicy: "overwrite")
        guard request.validationMessage == nil else { throw ProbeError("新建任务校验失败") }
        let blocked = online.creationIssue(for: request.quality) != nil
        guard blocked else { throw ProbeError("匿名会话不应允许提交下载任务") }
        library.page = .downloads
        library.dark = true
        try await Capture.save("downloads", in: folder)
        let fixture = try detailFixture()
        service.smokeHistory = [fixture.job]
        try await Capture.save("recovery-history", in: folder)
        service.smokeHistory = nil
        online.installSmokePreview(job: fixture.job, items: fixture.items)
        try await Task.sleep(nanoseconds: 350_000_000)
        try await Capture.save("job-detail", in: folder)
        let failed = try detailFixture(failures: true)
        online.installSmokePreview(job: failed.job, items: failed.items)
        try await Task.sleep(for: .milliseconds(500))
        try await Capture.save("failure-reasons", in: folder)
        let history = try detailFixture()
        online.installSmokePreview(job: history.job, items: history.items)
        try online.showHistoryFixture()
        try await Capture.save("download-history", in: folder)
        online.expandedJobID = history.job.id
        try await Capture.save("download-inline", in: folder)
        online.expandedJobID = nil
        library.dark = false
        try await Capture.save("download-light", in: folder)
        library.dark = true
        let monitor = try detailFixture()
        online.installSmokePreview(job: monitor.job, items: monitor.items)
        try online.showHistoryFixture()
        library.page = .music
        try await Capture.save("download-monitor", in: folder)
        online.clearSmokePreview()
        await online.refresh()
        guard online.selectedJobID == nil, online.jobs.isEmpty else { throw ProbeError("详情夹具清理失败") }
        let live = try await browseCheck(online, library, folder)
        online.selectScope(.songs)
        var result: [String: Any] = ["account": "needs_login", "jobs": online.jobs.count,
                                    "songCount": online.songs.count, "preview": "unavailable",
                                    "catalog": online.searchError.isEmpty ? "ok" : "unavailable",
                                    "detailFixture": "synthetic-running-six-tracks",
                                    "catalogActionFixtures": "confirmation-sheets",
                                    "creation": ["validation": "passed", "anonymousBlocked": true]]
        result["browse"] = live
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
        player.pause()
        result["catalogDetails"] = try await catalogCheck(online, library, folder)
        result["personalPreview"] = try await PersonalPreview.capture(online, library, folder: folder)
        guard online.session.state == "needs_login" else { throw ProbeError("登录状态变化") }
        player.close()
        return result
    }

    private static func browseCheck(_ online: Online, _ library: Library, _ folder: URL) async throws -> [String: Int] {
        var counts = [String: Int]()
        for source in [FeedSource.home, .discover] {
            let feed = source == .home ? online.home : online.discovery
            library.dark = source == .discover
            library.page = source == .home ? .home : .discover
            try await wait(35, source.rawValue) {
                feed.key?.source == source && !feed.loading && (feed.ready || !feed.errorText.isEmpty)
            }
            if feed.shelves.isEmpty, let key = feed.key {
                await feed.load(key, api: online.api, refresh: true)
            }
            guard !feed.shelves.isEmpty else {
                throw ProbeError(source.rawValue + " 没有返回曲库内容 " + feed.errorText)
            }
            counts[source.rawValue] = feed.shelves.count
            try await Task.sleep(nanoseconds: 2_000_000_000)
            try await Capture.save(source == .home ? "catalog-home" : "discover", in: folder)
            if source == .discover {
                try await Capture.compact("compact-discover", in: folder)
                MusicAppearance.shared.accent = .ice
                try await Capture.save("ice-discover", in: folder)
                try await Capture.resize(CGSize(width: 760, height: 560)) {
                    library.focusSearch()
                    try await Capture.save("compact-search", in: folder)
                    guard !library.sidebar, library.compactSearch else { throw ProbeError("窄窗口搜索未展开") }
                    library.compactSearch = false
                }
                MusicAppearance.shared.accent = .red
            }
        }
        library.dark = false
        library.page = .search
        for term in ["Daft Punk", "Coldplay"] {
            library.searchTerm = term
            online.term = term
            online.search()
            try await wait(35, "综合搜索") { !online.searching }
            if !online.results.best.isEmpty && !online.songs.isEmpty && online.results.order.count >= 3 { break }
        }
        guard let song = online.songs.first, !online.results.best.isEmpty, online.results.order.count >= 3
        else { throw ProbeError("综合搜索结果不完整 " + online.searchError) }
        counts["best"] = online.results.best.count
        counts["categories"] = online.results.order.count
        try await Task.sleep(nanoseconds: 2_000_000_000)
        try await Capture.save("catalog-all", in: folder)
        library.openCatalog(.songs, id: song.id)
        guard let target = library.location.detail else { throw ProbeError("单曲导航失败") }
        let reader = online.reader
        try await wait(35, "单曲详情") {
            reader.target == target && !reader.loading && (reader.page?.destination == target || !reader.issue.isEmpty)
        }
        guard let page = reader.page, page.destination == target, page.tracks.first?.id == song.id
        else { throw ProbeError("单曲详情不匹配 " + reader.issue) }
        counts["song"] = page.tracks.count
        try await Task.sleep(nanoseconds: 2_800_000_000)
        try await Capture.save("catalog-song", in: folder)
        library.navigate(true)
        guard library.location.detail == nil, library.page == .search, online.scope == nil,
              online.songs.first?.id == song.id else { throw ProbeError("返回综合搜索失败") }
        return counts
    }

    private static func catalogCheck(_ online: Online, _ library: Library, _ folder: URL) async throws -> [String: Int] {
        let checks: [(CatalogKind, String, [String])] = [
            (.albums, "catalog-album", ["Random Access Memories", "Parachutes Coldplay"]),
            (.artists, "catalog-artist", ["Daft Punk", "Coldplay"]),
            (.playlists, "catalog-playlist", ["Daft Punk Essentials", "Coldplay Essentials"])
        ]
        var counts = [String: Int]()
        for (kind, filename, queries) in checks {
            library.dark = kind == .playlists
            for query in queries {
                library.searchTerm = query
                online.term = query
                online.search(kind: kind)
                try await wait(32, kind.title + "搜索") { !online.searching }
                guard let match = online.matches.first else { continue }
                if kind == .albums {
                    try await Task.sleep(nanoseconds: 1_200_000_000)
                    try await Capture.save("catalog-results", in: folder)
                }
                library.openCatalog(kind, id: match.id)
                guard let target = library.location.detail else { throw ProbeError("详情导航失败") }
                let reader = online.reader
                try await wait(40, kind.title + "详情") {
                    reader.target == target && !reader.loading && (reader.page?.destination == target || !reader.issue.isEmpty)
                }
                if let page = reader.page, page.destination == target {
                    let count = kind == .artists ? page.albums.count : page.tracks.count
                    if count > 0 && (kind != .artists || !page.hits.isEmpty) {
                        counts[kind.rawValue] = count
                        try await Task.sleep(nanoseconds: 1_800_000_000)
                        try await Capture.save(filename, in: folder)
                        online.installSmokeActionMenu(kind)
                        try await Capture.save("\(filename)-actions", in: folder)
                        online.clearSmokeActionMenu()
                        guard let draft = catalogDownloadDraft(kind, page) else {
                            throw ProbeError("无法建立下载确认夹具：\(kind.title)")
                        }
                        online.installSmokeCatalogActions()
                        online.presentDownload(draft)
                        try await Capture.saveSheet("\(filename)-download", in: folder)
                        online.clearSmokeCatalogActions()
                        try await Task.sleep(nanoseconds: 350_000_000)
                    }
                }
                library.navigate(true)
                guard library.location.detail == nil, library.page == .search, online.matches.first?.id == match.id,
                      online.scope == kind else { throw ProbeError("返回搜索结果失败") }
                if counts[kind.rawValue] != nil { break }
            }
            guard counts[kind.rawValue] != nil else {
                throw ProbeError(kind.title + "未返回可展示的作品：" + online.searchError + online.reader.issue)
            }
        }
        library.dark = false
        return counts
    }

    private static func catalogDownloadDraft(_ kind: CatalogKind, _ page: CatalogPage) -> CatalogDownloadDraft? {
        if kind != .artists { return CatalogDownloadDraft.whole(page.resource) }
        let targets = page.hits.prefix(4).enumerated().compactMap { index, item -> CatalogDownloadTarget? in
            guard item.downloadable == true, item.link != nil else { return nil }
            return CatalogDownloadTarget(item: item, key: "smoke-artist-\(index)-\(item.id)")
        }
        guard !targets.isEmpty else { return nil }
        return CatalogDownloadDraft(heading: "下载热门歌曲",
                                    detail: "\(page.resource.title) · \(targets.count) 首", targets: targets)
    }

    private static func detailFixture(failures: Bool = false) throws -> (job: QueueEntry, items: [JobItem]) {
        let at = Int64(Date().timeIntervalSince1970 * 1000) + 1_000
        let jobJSON = """
        {
          "id":"a7c3e912",
          "url":"https://music.apple.com/us/album/solstice/123456789",
          "title":"夏至 · Solstice",
          "existingPolicy":"skip",
          "quality":"alac",
          "status":"running",
          "attempt":1,
          "total":6,
          "succeeded":\(failures ? 0 : 2),
          "failed":\(failures ? 2 : 0),
          "skipped":0,
          "unavailable":0,
          "itemCount":6,
          "itemsRevision":"\(failures ? 8 : 7)",
          "waitingForSession":false,
          "transfer":{
            "bytes":67108864,
            "bytesPerSecond":8179712,
            "at":\(at),
            "phase":"downloading",
            "items":[
              {"sourceId":"solstice-03","bytes":15938355,"totalBytes":33554432,"processedBytes":18874368,"progress":0.68,"phase":"downloading"},
              {"sourceId":"solstice-04","bytes":12058624,"totalBytes":33554432,"processedBytes":13631488,"progress":0.36,"phase":"downloading"}
            ],
            "totals":{"bytes":67108864,"totalBytes":201326592,"processedBytes":88080384,"items":6,"unknownItems":0,"estimated":false,"progress":0.4375}
          }
        }
        """
        let itemsJSON = """
        [
          {"id":"item-01","sourceId":"solstice-01","name":"第一束光","status":"succeeded"},
          {"id":"item-02","sourceId":"solstice-02","name":"在海风里","status":"succeeded"},
          {"id":"item-03","sourceId":"solstice-03","name":"夏至 · Solstice","status":"running"},
          {"id":"item-04","sourceId":"solstice-04","name":"逆光航线","status":"running"},
          {"id":"item-05","sourceId":"solstice-05","name":"橙色地平线","status":"queued"},
          {"id":"item-06","sourceId":"solstice-06","name":"余晖","status":"queued"}
        ]
        """
        var rows = try JSONDecoder().decode([JobItem].self, from: Data(itemsJSON.utf8))
        if failures {
            for (index, code) in [(0, "media_resume_exhausted"), (1, "metadata_dns_transient")] {
                let previous = rows[index]
                rows[index] = JobItem(id: previous.id, sourceId: previous.sourceId, status: "failed",
                                      name: previous.name, errorCode: code, errorMessage: nil,
                                      firstErrorCode: index == 0 ? "media_timeout_transient" : code)
            }
        }
        return (try JSONDecoder().decode(QueueEntry.self, from: Data(jobJSON.utf8)), rows)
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
            let database = service.profile.root.appendingPathComponent("data/jobs.db")
            var originalFile: NSNumber?
            if let output = ProcessInfo.processInfo.environment["AMDL_CAPTURE_DIR"] {
                library.page = .home
                service.start(resources: resources.appendingPathComponent("missing-fixture"))
                guard service.failure != nil, !service.running else { throw ProbeError("启动失败状态未呈现") }
                try await Capture.save("recovery", in: URL(fileURLWithPath: output, isDirectory: true))
            }
            for attempt in 1...3 {
                let evidence = try await cycle(service, resources, attempt: attempt) {
                    guard let api = service.online?.api,
                          let fileID = try FileManager.default.attributesOfItem(atPath: database.path)[.systemFileNumber] as? NSNumber
                    else { throw ProbeError("找不到持久化任务库") }
                    if attempt == 1 {
                        originalFile = fileID
                        let active = try await api.activeJobs()
                        let history = try await api.history(HistoryPage(filter: .failed, offset: 30))
                        let targets = try await api.retryTargets()
                        let lyrics = try await api.lyrics(region: "us", id: "123")
                        guard active.jobs?.isEmpty == true, history.jobs?.isEmpty == true, history.hasMore == false,
                              targets.isEmpty, lyrics.isEmpty else { throw ProbeError("匿名历史与歌词检查失败") }
                        report["historyAPI"] = true
                        report["anonymousLyricsEmpty"] = true
                    } else {
                        guard originalFile == fileID else { throw ProbeError("任务库在重启后被替换") }
                        report["databaseReused"] = true
                    }
                    if attempt == 1, let output = ProcessInfo.processInfo.environment["AMDL_CAPTURE_DIR"] {
                        let folder = URL(fileURLWithPath: output, isDirectory: true)
                        if let online = service.online {
                            try await wait(45, "主页初始化") { online.home.ready || !online.home.errorText.isEmpty }
                            try await Task.sleep(for: .seconds(2))
                            try await Capture.save("home-installed", in: folder)
                        }
                        try await preview(library, player, folder, settings: service.settings)
                        report["installedApp"] = Bundle.main.bundleURL.deletingLastPathComponent().lastPathComponent == "installed"
                        report["emptyInitialLibrary"] = true
                        report["audioLevelChanged"] = true
                        report["transport"] = try await transportCheck(library, player, folder)
                        try await settingsCheck(service, library, folder)
                        report["diagnosticsSchema"] = 2
                        report["startupMS"] = service.startupMS
                        report["independentDirectory"] = true
                        report["online"] = try await onlineCheck(service, library, player, folder)
                        report["screenshots"] = ["library-light", "library-dark", "service", "account",
                                                 "downloads", "job-detail", "failure-reasons", "discover", "search", "lyrics",
                                                 "playlists", "favorites", "history", "queue",
                                                 "settings-general", "settings-download", "settings-regions", "settings-lyrics", "settings-artwork", "settings-naming", "settings-cache", "settings-account", "settings-about", "update-preview", "settings-dark",
                                                 "catalog-results", "catalog-album", "catalog-album-actions", "catalog-album-download",
                                                 "catalog-artist", "catalog-artist-actions", "catalog-artist-download",
                                                 "catalog-playlist", "catalog-playlist-actions", "catalog-playlist-download",
                                                 "catalog-home", "catalog-all", "catalog-song",
                                                 "player-queue", "player-speed", "player-expanded-queue",
                                                 "interlude", "download-history", "download-monitor", "startup", "recovery",
                                                 "local-empty", "home-installed", "compact-discover", "my-playlist-download", "settings-runtime",
                                                 "accent-ice", "ice-discover", "compact-search", "player-cover", "player-portrait", "player-idle",
                                             "download-inline", "download-light",
                                             "account-phone", "account-custom", "account-email", "account-verification", "recovery-history", "playlist-tag-warning"]
                    } else if attempt == 2 {
                        try await checkRestoredSettings(service)
                        report["settings"] = ["roundTrip": true, "restored": true, "reset": true]
                        let start = ProcessInfo.processInfo.systemUptime
                        for _ in 0..<12 {
                            try await Task.sleep(for: .seconds(10))
                            let active = try await api.activeJobs()
                            guard service.running, service.online?.api === api, service.failure == nil,
                                  service.snapshot?.runtime.phase == "ready", active.jobs?.isEmpty == true
                            else { throw ProbeError("持续运行检查失败") }
                        }
                        report["soak"] = ["samples": 12, "seconds": Int(ProcessInfo.processInfo.systemUptime - start)]
                    } else if attempt == 3 {
                        let active = try await api.activeJobs()
                        guard active.jobs?.isEmpty == true, service.retryCount == 1 else {
                            throw ProbeError("自动恢复后任务状态异常")
                        }
                        report["recoveredAfterEOF"] = true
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
        _ = try? await BrowseCache.shared.prune(clear: true)
        if service.canDiscardTemporary { service.profile.discardTemporary() }
        report["serviceCycles"] = cycles
        report["errors"] = errors
        report["passed"] = errors.isEmpty
        guard let data = try? JSONSerialization.data(withJSONObject: report, options: [.prettyPrinted, .sortedKeys])
        else { exit(2) }
        FileHandle.standardOutput.write(data + Data([10]))
        exit(errors.isEmpty ? 0 : 1)
    }
}
