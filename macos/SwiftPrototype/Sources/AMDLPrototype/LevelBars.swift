import SwiftUI

struct LevelBars: View {
    @ObservedObject var player: Player
    @Environment(\.accessibilityReduceMotion) var reduced
    @State private var samples = Array(repeating: 0.0, count: 13)
    var body: some View {
        // Smoke previews the regular motion setting without changing the runner.
        if (!reduced || PreferencesStore.smoke) && player.level != nil {
            HStack(spacing: 2) {
                ForEach(samples.indices, id: \.self) { i in
                    Capsule().fill(Color.white.opacity(0.85)).frame(width: 2.5, height: 3 + 18 * samples[i])
                }
            }
            .frame(width: 57, height: 24).fixedSize()
            .animation(.linear(duration: 0.1), value: samples)
            .onChange(of: player.position) { _, _ in
                guard player.playing else { return }
                samples = Array(samples.dropFirst()) + [player.level ?? 0]
            }
            .onChange(of: player.playing) { _, value in
                if !value { samples = Array(repeating: 0, count: 13) }
            }
            .accessibilityHidden(true)
        }
    }
}
