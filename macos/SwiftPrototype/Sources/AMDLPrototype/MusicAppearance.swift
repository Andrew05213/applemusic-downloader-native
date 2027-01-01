import SwiftUI
import Observation

enum MusicAccent: String, CaseIterable {
    case red, ice
    var title: String { self == .ice ? "冰蓝" : "苹果红" }
    var color: Color { Color(rgb: self == .ice ? 0x1677e1 : 0xf23760) }
    var highlight: Color { Color(rgb: self == .ice ? 0x83d9ff : 0xff839b) }
}

// Views reading the palette are invalidated without discarding navigation or playback.
@Observable final class MusicAppearance {
    static let shared = MusicAppearance(defaults: CommandLine.arguments.contains("--smoke") ? nil : .standard)
    private let defaults: UserDefaults?
    var accent: MusicAccent {
        didSet { defaults?.set(accent.rawValue, forKey: "musicAccent") }
    }

    init(defaults: UserDefaults?) {
        self.defaults = defaults
        accent = MusicAccent(rawValue: defaults?.string(forKey: "musicAccent") ?? "") ?? .red
    }
}

struct AccentPicker: View {
    @Bindable private var appearance = MusicAppearance.shared
    var body: some View {
        LabeledContent("强调色") {
            HStack(spacing: 10) {
                ForEach(MusicAccent.allCases, id: \.self) { choice in
                    let active = appearance.accent == choice
                    Button {
                        appearance.accent = choice
                    } label: {
                        HStack(spacing: 7) {
                            Circle().fill(choice.color).frame(width: 18, height: 18)
                                .overlay {
                                    if active { Image(systemName: "checkmark").font(.system(size: 10, weight: .bold)).foregroundStyle(.white) }
                                }
                            Text(choice.title).fontWeight(active ? .medium : .regular)
                        }.padding(.vertical, 6).padding(.horizontal, 10)
                            .background(active ? choice.color.opacity(0.1) : .clear, in: Capsule())
                            .overlay(Capsule().strokeBorder(active ? choice.color : .secondary.opacity(0.25)))
                            .contentShape(Capsule())
                    }.buttonStyle(.plain).accessibilityAddTraits(active ? .isSelected : [])
                }
            }
        }
    }
}

struct MusicGlass: ViewModifier {
    @Environment(\.accessibilityReduceTransparency) private var opaque
    @Environment(\.colorSchemeContrast) private var contrast
    @Environment(\.colorScheme) private var scheme
    @ViewBuilder private func surface(_ content: Content) -> some View {
        if opaque || contrast == .increased {
            content.background(scheme == .dark ? Color(rgb: 0x353538) : Color.white, in: Capsule())
        } else {
            #if compiler(>=6.2)
            if #available(macOS 26.0, *) {
                content.glassEffect(.regular, in: Capsule())
            } else {
                content.background(.regularMaterial, in: Capsule())
            }
            #else
            content.background(.regularMaterial, in: Capsule())
            #endif
        }
    }
    func body(content: Content) -> some View {
        surface(content)
            .overlay {
                if contrast == .increased { Capsule().strokeBorder(.primary, lineWidth: 1.5).allowsHitTesting(false) }
            }
    }
}

struct NavigationHighlight: ViewModifier {
    var selected: Bool
    var namespace: Namespace.ID
    @Environment(\.accessibilityReduceMotion) private var reduced
    @State private var hovering = false
    func body(content: Content) -> some View {
        content
            .background {
                if selected {
                    if reduced {
                        Color.clear.nativeGlass()
                    } else {
                        Color.clear.nativeGlass().matchedGeometryEffect(id: "selection", in: namespace)
                    }
                } else if hovering {
                    Capsule().fill(.primary.opacity(0.065))
                }
            }
            .onHover { hovering = $0 }
            .animation(reduced ? nil : .easeOut(duration: 0.14), value: hovering)
            .accessibilityAddTraits(selected ? .isSelected : [])
    }
}
