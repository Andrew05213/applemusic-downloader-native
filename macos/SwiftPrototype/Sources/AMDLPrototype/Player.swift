import AVFoundation
import SignalMeter
import Combine
import Foundation

@MainActor
final class Player: ObservableObject {
    @Published private(set) var state = "未载入"
    @Published private(set) var position = 0.0
    @Published var lyricPreview: Double?
    @Published private(set) var seekRevision = 0
    @Published private(set) var ready = false
    @Published private(set) var playing = false
    @Published private(set) var served = Set<Int>()
    @Published private(set) var count = 0
    @Published private(set) var duration = 0.0
    @Published private(set) var ended = false
    @Published private(set) var failure: String?
    @Published private(set) var mode = "本地"
    private var server: FixtureServer?
    private var authorizedServer: AuthorizedStreamServer?
    private var activeAPI: DesktopAPI?
    private var deletionTask: Task<Void, Never>?
    private var playbackToken = UUID()
    private var fullAttempted = false
    private var audio = AVPlayer()
    private var meter: SignalMeter?
    private var meterTask: Task<Void, Never>?
    private var envelope: [Float] = []
    var level: Double? {
        let index = Int(position * 20)
        if envelope.indices.contains(index) { return Double(envelope[index]) }
        return meter.map { Double($0.level) }
    }

    private func observeLevel(_ item: AVPlayerItem, file: Bool, source: URL) {
        if !file {
            if let data = try? Data(contentsOf: source.appendingPathComponent("levels.json")) {
                envelope = (try? JSONDecoder().decode([Float].self, from: data)) ?? []
            }
            return
        }
        guard source.pathExtension.lowercased() != "m3u8" else { return }
        meterTask = Task { [weak self, weak item] in
            guard let item, let track = try? await item.asset.loadTracks(withMediaType: .audio).first,
                  !Task.isCancelled, self?.audio.currentItem === item else { return }
            let tap = SignalMeter()
            tap.observe(item, track: track)
            self?.meter = tap
        }
    }
    static let speeds: [Float] = [0.5, 0.75, 1, 1.25, 1.5, 2]
    static func rateLabel(_ rate: Float) -> String {
        String(format: "%g×", Double(rate))
    }

    @Published private(set) var speed: Float = 1
    var effectiveSpeed: Float { audio.rate }
    private var previousVolume = 0.25
    @Published var volume: Double = 0.25 {
        didSet {
            if volume > 0 { previousVolume = volume }
            audio.volume = Float(volume)
        }
    }

    func toggleMute() { volume = volume > 0 ? 0 : previousVolume }

    func setSpeed(_ value: Float) {
        guard Self.speeds.contains(value) else { return }
        speed = value
        let active = audio.rate > 0
        audio.defaultRate = value
        if active { audio.rate = value }
    }

    private func beginPlayback() {
        audio.defaultRate = speed
        if server != nil {
            // All synthetic parts are on disk and available immediately.
            audio.playImmediately(atRate: speed)
        } else {
            audio.play()
        }
    }

    var fixtureObservation: String {
        let status = audio.currentItem?.status.rawValue ?? -1
        return "item=\(status) control=\(audio.timeControlStatus.rawValue) " +
               "ready=\(ready) init=\(initServed) parts=\(served.count) " +
               "positionMS=\(Int(position * 1000)) failed=\(failure != nil)"
    }

    func stop() {
        close()
        position = 0
        duration = 0
        ended = false
        failure = nil
        state = "已停止"
        mode = "本地"
    }
    private var loop: Task<Void, Never>?
    private var endNote: AnyCancellable?
    var initServed: Bool { server?.servedInit ?? false }

    func load(_ directory: URL, silent: Bool, file: Bool = false, autoplay: Bool = false, mode: String? = nil) {
        close()
        failure = nil
        self.mode = mode ?? (file ? (directory.isFileURL ? "本地" : "试听") : "本地")
        state = "正在载入分片"
        served = []
        ended = false
        position = 0
        count = 0
        duration = 0
        // Each synthetic HLS origin has its own listener and lifetime. Don't carry
        // a previous item's buffering, pending seek or rate into a new fixture.
        if !file || audio.status == .failed { audio = AVPlayer() }
        audio.isMuted = silent
        audio.volume = Float(volume)
        do {
            let source: FixtureServer?
            if file {
                source = nil
            } else {
                let fixture = try AudioFixture(directory: directory)
                count = fixture.count
                duration = fixture.duration
                source = try FixtureServer(fixture)
                server = source
            }
            loop = Task {
                let until = Date().addingTimeInterval(25)
                while !Task.isCancelled {
                    if source?.failed == true || (!ready && Date() >= until) {
                        fail(file ? "音频载入超时" : "本地播放服务未就绪")
                        return
                    }
                    if let url = file ? directory : source?.url, audio.currentItem == nil {
                        let item = AVPlayerItem(url: url)
                        item.preferredForwardBufferDuration = 4
                        endNote = NotificationCenter.default.publisher(
                            for: AVPlayerItem.didPlayToEndTimeNotification, object: item
                        ).receive(on: DispatchQueue.main).sink { [weak self] _ in
                            if self?.audio.currentItem === item { self?.ended = true }
                        }
                        audio.replaceCurrentItem(with: item)
                        observeLevel(item, file: file, source: directory)
                    }
                    if let source, served != source.served { served = source.served }
                    if let item = audio.currentItem {
                        if item.status == .failed || audio.status == .failed {
                            fail(file ? "无法播放该音频" : "AVPlayer 无法播放该分片流")
                            return
                        }
                        if item.status == .readyToPlay {
                            if file, item.duration.seconds.isFinite {
                                duration = max(0, item.duration.seconds)
                            }
                            if !ready {
                                ready = true
                                if autoplay { beginPlayback() }
                            }
                            let seconds = audio.currentTime().seconds
                            if seconds.isFinite { position = max(0, min(seconds, duration)) }
                            playing = audio.timeControlStatus != .paused
                            if ended { playing = false; state = "播放完成" }
                            else if audio.timeControlStatus == .waitingToPlayAtSpecifiedRate { state = "缓冲中" }
                            else { state = playing ? "播放中" : "已暂停" }
                        }
                    }
                    do { try await Task.sleep(nanoseconds: 100_000_000) } catch { return }
                }
            }
        } catch { fail((error as? ProbeError)?.message ?? "缺少有效的合成音频") }
    }

    func loadCatalog(id: String, region: String, preview: URL?, api: DesktopAPI?,
                     silent: Bool, autoplay: Bool) {
        close()
        failure = nil
        mode = api == nil ? "试听" : "完整播放"
        state = api == nil ? "正在载入试听" : "正在准备完整播放…"
        served = []
        ended = false
        position = 0
        count = 0
        duration = 0
        ready = false
        playing = false
        guard let api else {
            guard let preview else {
                failure = "请先登录后播放完整歌曲，此曲没有可用试听"
                state = "播放异常"
                return
            }
            load(preview, silent: silent, file: true, autoplay: autoplay, mode: "试听")
            return
        }
        if audio.status == .failed { audio = AVPlayer() }
        audio.isMuted = silent
        audio.volume = Float(volume)
        activeAPI = api
        fullAttempted = true
        let token = UUID()
        playbackToken = token
        let barrier = deletionTask
        loop = Task { [weak self] in
            guard let self else { return }
            if let barrier { _ = await barrier.value }
            guard !Task.isCancelled, self.playbackToken == token else { return }
            do {
                let receipt = try await api.preparePlayback(id: id, region: region)
                guard !Task.isCancelled, self.playbackToken == token else { return }
                let descriptor = try AuthorizedStreamDescriptor(receipt)
                let source = try AuthorizedStreamServer(descriptor, api: api)
                guard !Task.isCancelled, self.playbackToken == token else { source.stop(); return }
                self.authorizedServer = source
                self.count = descriptor.segments.count
                self.duration = descriptor.duration
                let until = Date().addingTimeInterval(25)
                while !Task.isCancelled, self.playbackToken == token {
                    if source.failed || (!self.ready && Date() >= until) {
                        self.fallbackAfterFullFailure(preview, silent: silent, autoplay: autoplay,
                                                      reason: "完整播放暂不可用，请检查登录、订阅、地区或网络后重试")
                        return
                    }
                    if let url = source.url, self.audio.currentItem == nil {
                        let item = AVPlayerItem(url: url)
                        item.preferredForwardBufferDuration = 4
                        self.endNote = NotificationCenter.default.publisher(
                            for: AVPlayerItem.didPlayToEndTimeNotification, object: item
                        ).receive(on: DispatchQueue.main).sink { [weak self] _ in
                            if self?.audio.currentItem === item { self?.ended = true }
                        }
                        self.audio.replaceCurrentItem(with: item)
                    }
                    if let item = self.audio.currentItem {
                        if item.status == .failed || self.audio.status == .failed {
                            self.fallbackAfterFullFailure(preview, silent: silent, autoplay: autoplay,
                                                          reason: "完整播放暂不可用，请检查登录、订阅、地区或网络后重试")
                            return
                        }
                        if item.status == .readyToPlay {
                            if !self.ready {
                                self.ready = true
                                if autoplay { self.beginPlayback() }
                            }
                            let seconds = self.audio.currentTime().seconds
                            if seconds.isFinite { self.position = max(0, min(seconds, self.duration)) }
                            self.playing = self.audio.timeControlStatus != .paused
                            if self.ended { self.playing = false; self.state = "播放完成" }
                            else if self.audio.timeControlStatus == .waitingToPlayAtSpecifiedRate {
                                self.state = "正在缓冲 · 完整播放"
                            } else {
                                self.state = self.playing ? "完整播放" : "已暂停"
                            }
                        }
                    }
                    do { try await Task.sleep(nanoseconds: 100_000_000) } catch { return }
                }
            } catch {
                guard !Task.isCancelled, self.playbackToken == token else { return }
                self.fallbackAfterFullFailure(preview, silent: silent, autoplay: autoplay,
                                              reason: "完整播放暂不可用，请检查登录、订阅、地区或网络后重试")
            }
        }
    }

    func play() {
        guard ready else { return }
        if ended { seek(to: 0) }
        beginPlayback()
    }

    func pause() { audio.pause() }

    func seek(to seconds: Double) {
        guard ready, seconds.isFinite else { return }
        ended = false
        seekRevision &+= 1
        let target = CMTime(seconds: min(max(0, seconds), duration), preferredTimescale: 48000)
        audio.currentItem?.cancelPendingSeeks()
        audio.seek(to: target, toleranceBefore: .zero, toleranceAfter: .zero)
    }

    private func queueFullStop(_ api: DesktopAPI) {
        let prior = deletionTask
        deletionTask = Task {
            if let prior { _ = await prior.value }
            _ = try? await api.stopPlayback()
        }
    }

    private func releaseFullSession() {
        authorizedServer?.stop()
        authorizedServer = nil
        let api = activeAPI
        let stop = fullAttempted
        activeAPI = nil
        fullAttempted = false
        if stop, let api { queueFullStop(api) }
    }

    private func fallbackAfterFullFailure(_ preview: URL?, silent: Bool, autoplay: Bool, reason: String) {
        releaseFullSession()
        playbackToken = UUID()
        if let preview {
            failure = nil
            load(preview, silent: silent, file: true, autoplay: autoplay, mode: "试听")
            return
        }
        loop?.cancel()
        loop = nil
        endNote = nil
        audio.pause()
        audio.replaceCurrentItem(with: nil)
        server?.stop()
        server = nil
        ready = false
        playing = false
        failure = reason
        state = "播放异常"
    }

    private func fail(_ reason: String) {
        failure = reason
        state = "播放异常"
        close()
    }

    func close() {
        meterTask?.cancel()
        meterTask = nil
        meter = nil
        envelope.removeAll()
        playbackToken = UUID()
        loop?.cancel()
        loop = nil
        endNote = nil
        audio.pause()
        if server != nil {
            audio.currentItem?.cancelPendingSeeks()
            audio.currentItem?.asset.cancelLoading()
        }
        audio.replaceCurrentItem(with: nil)
        server?.stop()
        server = nil
        releaseFullSession()
        ready = false
        playing = false
    }
}
