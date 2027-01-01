import SwiftUI
import AVFoundation
import AppKit
import Network

struct CoverPriority {
    enum Role: Int { case preview, detail, player }
    private var visible = [(UUID, Role)]()
    var winner: UUID? { visible.max { $0.1.rawValue < $1.1.rawValue }?.0 }
    mutating func set(_ id: UUID, role: Role?) {
        visible.removeAll { $0.0 == id }
        if let role { visible.append((id, role)) }
    }
}

@MainActor private final class CoverCoordinator: ObservableObject {
    static let shared = CoverCoordinator()
    @Published private(set) var winner: UUID?
    @Published private(set) var available = false
    private var candidates = CoverPriority()
    private let network = NWPathMonitor()
    private var pauses = [String]()

    private init() {
        network.pathUpdateHandler = { [weak self] path in
            let enabled = path.status == .satisfied && !path.isConstrained
            Task { @MainActor in self?.available = enabled }
        }
        network.start(queue: DispatchQueue(label: "AMDL.Covers.Network"))
    }

    func offer(_ id: UUID, _ role: CoverPriority.Role?) {
        candidates.set(id, role: role)
        if winner != candidates.winner { winner = candidates.winner }
    }

    func isPaused(_ key: String) -> Bool { pauses.contains(key) }
    func remember(_ key: String, paused: Bool) {
        pauses.removeAll { $0 == key }
        if paused { pauses.append(key) }
        if pauses.count > 64 { pauses.removeFirst() }
    }
}

struct MotionCover: View {
    @EnvironmentObject private var settings: PreferencesStore
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.controlActiveState) private var active
    let region: String
    let songID: String?
    var hoverOnly = false
    var kind: CatalogKind = .songs
    var playerCover = false
    @ObservedObject private var coordinator = CoverCoordinator.shared
    @State private var token = UUID()
    @State private var visible = false
    @State private var paused = false
    @Environment(\.coverFocus) private var focused
    @State private var hovered = false
    @State private var movie: URL?

    init(region: String, songID: String?, hoverOnly: Bool = false, kind: CatalogKind = .songs,
         playerCover: Bool = false) {
        self.region = region
        self.songID = songID
        self.hoverOnly = hoverOnly
        self.kind = kind
        self.playerCover = playerCover
    }

    private var key: String? {
        guard settings.motion, !reduceMotion, active != .inactive,
              coordinator.available, playerCover || visible,
              !hoverOnly || hovered || focused, let songID, settings.connectedAPI != nil else { return nil }
        return region + "/" + kind.rawValue + "/" + songID
    }

    private var grant: String? { coordinator.winner == token ? key : nil }

    private func offer() {
        let role: CoverPriority.Role = playerCover ? .player : (hoverOnly ? .preview : .detail)
        coordinator.offer(token, key == nil ? nil : role)
    }

    var body: some View {
        ZStack {
            Color.clear
            if let movie, let grant {
                SilentCover(url: movie, paused: paused).id(movie)
                if !hoverOnly {
                    VStack {
                        Spacer()
                        HStack {
                            Spacer()
                            Button {
                                paused.toggle()
                                coordinator.remember(grant, paused: paused)
                            } label: {
                                Label(paused ? "播放动态封面" : "暂停动态封面", systemImage: paused ? "play.fill" : "pause.fill")
                                    .labelStyle(.iconOnly).font(.system(size: 13)).foregroundStyle(.white)
                                    .frame(width: 30, height: 30).background(.black.opacity(0.45), in: Circle())
                            }.buttonStyle(.plain)
                        }
                    }.padding(9)
                }
            }
        }
        .contentShape(Rectangle())
        .onHover { hovered = $0 }
        .onScrollVisibilityChange(threshold: 0.15) { visible = $0 }
        .onAppear { offer() }
        .onChange(of: key) { _, _ in offer() }
        .task(id: grant) {
            discard()
            guard let grant, let songID, let api = settings.connectedAPI else { return }
            paused = coordinator.isPaused(grant)
            do {
                if hoverOnly { try await Task.sleep(nanoseconds: 450_000_000) }
                let bytes = try await BrowseCache.shared.motion(api: api, region: region, id: songID, kind: kind)
                try Task.checkCancellation()
                let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".mp4")
                try bytes.write(to: url, options: .atomic)
                movie = url
            } catch { /* Keep the static cover when the catalog has no preview. */ }
        }.onDisappear { coordinator.offer(token, nil); discard() }
    }

    private func discard() {
        if let movie { try? FileManager.default.removeItem(at: movie) }
        movie = nil
    }
}

private struct SilentCover: NSViewRepresentable {
    let url: URL
    let paused: Bool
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
        if !paused { view.queue.play() }
        return view
    }
    func updateNSView(_ nsView: CanvasView, context: Context) {
        if paused { nsView.queue.pause() } else { nsView.queue.play() }
    }
    static func dismantleNSView(_ view: CanvasView, coordinator: ()) {
        view.queue.pause()
        view.loop?.disableLooping()
        view.queue.removeAllItems()
    }
}
