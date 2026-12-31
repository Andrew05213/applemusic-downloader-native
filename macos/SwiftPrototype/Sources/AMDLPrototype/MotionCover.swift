import SwiftUI
import AVFoundation
import AppKit

struct MotionCover: View {
    @EnvironmentObject private var settings: PreferencesStore
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.controlActiveState) private var active
    let region: String
    let songID: String?
    var hoverOnly = false
    @State private var hovered = false
    @State private var movie: URL?

    private var key: String? {
        guard settings.motion, !reduceMotion, active != .inactive,
              !hoverOnly || hovered, let songID, settings.connectedAPI != nil else { return nil }
        return region + "/" + songID
    }

    var body: some View {
        ZStack {
            Color.clear
            if let movie { SilentCover(url: movie).id(movie) }
        }
        .contentShape(Rectangle())
        .onHover { hovered = $0 }
        .task(id: key) {
            discard()
            guard key != nil, let songID, let api = settings.connectedAPI else { return }
            do {
                if hoverOnly { try await Task.sleep(nanoseconds: 450_000_000) }
                let bytes = try await api.motionCover(region: region, id: songID)
                try Task.checkCancellation()
                let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".mp4")
                try bytes.write(to: url, options: .atomic)
                movie = url
            } catch { /* Keep the static cover when the catalog has no preview. */ }
        }.onDisappear { discard() }
    }

    private func discard() {
        if let movie { try? FileManager.default.removeItem(at: movie) }
        movie = nil
    }
}

private struct SilentCover: NSViewRepresentable {
    let url: URL
    final class CanvasView: NSView {
        let queue = AVQueuePlayer()
        var loop: AVPlayerLooper?
        override func makeBackingLayer() -> CALayer {
            let layer = AVPlayerLayer(player: queue)
            layer.videoGravity = .resizeAspectFill
            return layer
        }
    }
    func makeNSView(context: Context) -> CanvasView {
        let view = CanvasView()
        view.queue.isMuted = true
        view.wantsLayer = true
        view.loop = AVPlayerLooper(player: view.queue, templateItem: AVPlayerItem(url: url))
        view.queue.play()
        return view
    }
    func updateNSView(_ nsView: CanvasView, context: Context) {}
    static func dismantleNSView(_ view: CanvasView, coordinator: ()) {
        view.queue.pause()
        view.loop?.disableLooping()
        view.queue.removeAllItems()
    }
}
