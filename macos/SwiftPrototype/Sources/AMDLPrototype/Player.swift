import AVFoundation
import Combine
import Foundation

@MainActor
final class Player: ObservableObject {
    @Published private(set) var state = "未载入"
    @Published private(set) var position = 0.0
    @Published private(set) var ready = false
    @Published private(set) var playing = false
    @Published private(set) var served = Set<Int>()
    @Published private(set) var count = 0
    @Published private(set) var duration = 0.0
    @Published private(set) var ended = false
    @Published private(set) var failure: String?
    private var server: FixtureServer?
    private var audio = AVPlayer()
    @Published var volume: Double = 0.25 {
        didSet { audio.volume = Float(volume) }
    }
    private var loop: Task<Void, Never>?
    private var endNote: AnyCancellable?
    var initServed: Bool { server?.servedInit ?? false }

    func load(_ directory: URL, silent: Bool, file: Bool = false, autoplay: Bool = false) {
        close()
        failure = nil
        state = "正在载入分片"
        served = []
        ended = false
        position = 0
        count = 0
        duration = 0
        if audio.status == .failed { audio = AVPlayer() }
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
                                if autoplay { audio.play() }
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

    func play() {
        guard ready else { return }
        if ended { seek(to: 0) }
        audio.play()
    }

    func pause() { audio.pause() }

    func seek(to seconds: Double) {
        guard ready, seconds.isFinite else { return }
        ended = false
        let target = CMTime(seconds: min(max(0, seconds), duration), preferredTimescale: 48000)
        audio.currentItem?.cancelPendingSeeks()
        audio.seek(to: target, toleranceBefore: .zero, toleranceAfter: .zero)
    }

    private func fail(_ reason: String) {
        failure = reason
        state = "播放异常"
        close()
    }

    func close() {
        loop?.cancel()
        loop = nil
        endNote = nil
        audio.pause()
        audio.replaceCurrentItem(with: nil)
        server?.stop()
        server = nil
        ready = false
        playing = false
    }
}
