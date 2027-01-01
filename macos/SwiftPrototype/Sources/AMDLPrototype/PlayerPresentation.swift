import AppKit
import SwiftUI

struct PlayerLayout {
    let portrait: Bool
    let artwork: CGFloat
    let column: CGFloat
    init(size: CGSize, lyrics: Bool) {
        portrait = lyrics && size.width < size.height && size.width <= 980
        let available = size.height - 263
        if portrait {
            artwork = min(352, max(175, size.height * 0.32))
            column = max(342, artwork)
        } else {
            artwork = min(available, size.width * (lyrics ? 0.357 : 0.46), 520)
            column = max(305, artwork)
        }
    }
}

struct PlayerIdle {
    private var lastInput: TimeInterval = 0
    mutating func wake(at time: TimeInterval) { lastInput = time }
    func shouldHide(at time: TimeInterval, blocked: Bool) -> Bool {
        !blocked && time - lastInput >= 3
    }
}

// Only track window activity and the Tab key for keyboard navigation.
@MainActor final class PlayerActivity: ObservableObject {
    @Published private(set) var idle = false
    private var clock = PlayerIdle()
    private var monitor: Any?
    private var keyboardNavigation = false
    private var pointerDown = false
    private var now: TimeInterval { ProcessInfo.processInfo.systemUptime }

    func wake() {
        clock.wake(at: now)
        if idle { idle = false }
    }

    func start() {
        stop()
        wake()
        monitor = NSEvent.addLocalMonitorForEvents(matching: [
            .mouseMoved, .leftMouseDown, .leftMouseUp, .leftMouseDragged, .rightMouseDown,
            .rightMouseUp, .scrollWheel, .keyDown, .keyUp
        ]) { [weak self] event in
            guard let self, event.window?.isMainWindow == true else { return event }
            switch event.type {
            case .leftMouseDown, .rightMouseDown: self.pointerDown = true
            case .leftMouseUp, .rightMouseUp: self.pointerDown = false
            case .keyDown: self.keyboardNavigation = self.keyboardNavigation || event.keyCode == 48
            default: break
            }
            if event.type != .keyDown && event.type != .keyUp { self.keyboardNavigation = false }
            self.wake()
            return event
        }
    }

    func check(blocked: Bool) {
        let focused = keyboardNavigation && (NSApp.mainWindow?.firstResponder is NSView)
        if !idle && clock.shouldHide(at: now, blocked: blocked || pointerDown || focused) { idle = true }
    }

    func stop() {
        if let monitor { NSEvent.removeMonitor(monitor) }
        monitor = nil
        pointerDown = false
        keyboardNavigation = false
    }
}

struct PlayerBackdrop: View {
    let song: Song
    @ObservedObject var player: Player
    @Environment(\.accessibilityReduceTransparency) private var opaque
    @Environment(\.accessibilityReduceMotion) private var reduced
    @Environment(\.colorSchemeContrast) private var contrast
    @Environment(\.controlActiveState) private var active
    @State private var energy = 0.0

    var body: some View {
        GeometryReader { frame in
            let size = frame.size
            let side = max(size.width, size.height)
            // Preview the normal background on CI without changing the Mac's accessibility settings.
            let regular = PreferencesStore.smoke || (!opaque && contrast != .increased)
            let live = !reduced && regular && active != .inactive && player.playing && player.level != nil
            let pulse = live ? energy : 0
            ZStack {
                Color(rgb: 0x1b1921)
                if regular {
                    LinearGradient(colors: [Color(rgb: 0x5c334e), Color(rgb: 0x74394c), Color(rgb: 0x271836)],
                                   startPoint: .topLeading, endPoint: .bottomTrailing)
                    ChangingCover(song: song).frame(width: side, height: side)
                        .blur(radius: 86).opacity(0.52 + pulse * 0.19)
                        .scaleEffect(1.08 + pulse * 0.16)
                        .offset(x: side * pulse * 0.05)
                        .animation(live ? .easeOut(duration: 0.18) : nil, value: pulse)
                    LinearGradient(colors: [.black.opacity(0.12), .black.opacity(0.35)],
                                   startPoint: .topLeading, endPoint: .bottomTrailing)
                }
            }
            .frame(width: size.width, height: size.height).clipped()
            .onChange(of: player.position) { _, _ in
                guard live, let sample = player.level, sample.isFinite else { return }
                energy += (max(0, min(1, sample)) - energy) * 0.45
            }
        }
        .accessibilityHidden(true).allowsHitTesting(false)
    }
}
