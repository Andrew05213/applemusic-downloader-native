import SwiftUI

extension View {
    @ViewBuilder func nativeGlass() -> some View {
        #if compiler(>=6.2)
        if #available(macOS 26.0, *) {
            self.glassEffect(.regular, in: Capsule())
        } else {
            self.background(.regularMaterial, in: Capsule())
        }
        #else
        self.background(.regularMaterial, in: Capsule())
        #endif
    }
}

private struct PlaybackKeys: View {
    @ObservedObject var library: Library
    @ObservedObject var player: Player
    let large: Bool

    var body: some View {
        HStack(spacing: large ? 30 : 4) {
            Button { library.move(-1) } label: {
                Image(systemName: "backward.fill").frame(width: large ? 49 : 27, height: 34)
            }.help("上一首")
            Button { library.toggle() } label: {
                Image(systemName: player.failure != nil ? "arrow.clockwise" :
                      (player.playing ? "pause.fill" : "play.fill"))
                    .font(.system(size: large ? 34 : 19, weight: .semibold, design: .rounded))
                    .frame(width: large ? 54 : 32, height: large ? 48 : 32)
            }.keyboardShortcut(.space, modifiers: [])
                .disabled(!player.ready && player.failure == nil)
                .help(player.failure != nil ? "重试" : "播放或暂停")
            Button { library.move(1) } label: {
                Image(systemName: "forward.fill").frame(width: large ? 49 : 27, height: 34)
            }.help("下一首")
        }.font(.system(size: large ? 24 : 14, weight: .medium, design: .rounded))
            .buttonStyle(.plain)
    }
}

// Only the line is drawn. The entire 28 pt strip accepts clicks and drags.
private struct PlaybackLine: View {
    let fraction: Double
    var expandedProgress = false
    @Environment(\.colorScheme) private var scheme

    static func fraction(at x: CGFloat, width: CGFloat) -> Double {
        min(1, max(0, Double(x / max(1, width))))
    }

    var body: some View {
        GeometryReader { proxy in
            let ink: Color = scheme == .dark ? .white : .black
            ink.opacity(expandedProgress ? 0.26 : 0.22)
                .overlay(alignment: .leading) {
                    LinearGradient(colors: [ink.opacity(expandedProgress ? 0.75 : 1), ink],
                                   startPoint: .leading, endPoint: .trailing)
                        .frame(width: proxy.size.width * CGFloat(min(1, max(0, fraction))))
                }
                .frame(height: expandedProgress ? 6 : 4)
                .clipShape(Capsule())
                .frame(width: proxy.size.width, height: 28)
                .contentShape(Rectangle())
        }.frame(height: 28)
    }
}

private struct Timeline: View {
    @ObservedObject var player: Player
    let large: Bool
    @GestureState private var scrub: Double? = nil

    private var elapsed: Double { scrub ?? player.position }

    private var progress: some View {
        GeometryReader { geometry in
            let duration = player.duration
            let timeAt: (CGFloat) -> Double = { x in
                PlaybackLine.fraction(at: x, width: geometry.size.width) * duration
            }
            PlaybackLine(fraction: duration > 0 ? elapsed / duration : 0, expandedProgress: large)
                .gesture(DragGesture(minimumDistance: 0)
                    .updating($scrub) { event, value, _ in value = timeAt(event.location.x) }
                    .onEnded { event in player.seek(to: timeAt(event.location.x)) })
        }
        .frame(height: 28)
        .focusable()
        .onKeyPress(.leftArrow) { player.seek(to: elapsed - 5); return .handled }
        .onKeyPress(.rightArrow) { player.seek(to: elapsed + 5); return .handled }
        .accessibilityElement()
        .accessibilityLabel("播放进度")
        .accessibilityValue(Text(clockText(elapsed) + " / " + clockText(player.duration)))
        .accessibilityAdjustableAction { direction in
            player.seek(to: elapsed + (direction == .increment ? 5 : -5))
        }
        .disabled(!player.ready || player.duration <= 0)
    }

    var body: some View {
        Group {
            if large {
                VStack(spacing: 0) {
                    progress
                    HStack { Text(clockText(elapsed)); Spacer(); Text(clockText(player.duration)) }
                }
            } else {
                HStack(spacing: 6) {
                    Text(clockText(elapsed))
                    progress
                    Text(clockText(player.duration))
                }
            }
        }.font(.system(size: large ? 11 : 13).monospacedDigit()).foregroundStyle(.secondary)
    }
}

private struct Volume: View {
    @ObservedObject var player: Player
    @State private var previousVolume = 0.25

    private func adjust(_ amount: Double) {
        player.volume = min(1, max(0, player.volume + amount))
    }

    var body: some View {
        HStack(spacing: 6) {
            Button {
                if player.volume > 0 { previousVolume = player.volume; player.volume = 0 }
                else { player.volume = previousVolume }
            } label: {
                Image(systemName: player.volume == 0 ? "speaker.slash.fill" : "speaker.wave.2.fill")
                    .frame(width: 22, height: 25)
            }.buttonStyle(.plain).help("静音或恢复音量")
            GeometryReader { geometry in
                PlaybackLine(fraction: player.volume)
                    .gesture(DragGesture(minimumDistance: 0).onChanged { event in
                        player.volume = PlaybackLine.fraction(at: event.location.x, width: geometry.size.width)
                    })
            }
            .frame(height: 28)
            .focusable()
            .onKeyPress(.leftArrow) { adjust(-0.05); return .handled }
            .onKeyPress(.rightArrow) { adjust(0.05); return .handled }
            .accessibilityElement()
            .accessibilityLabel("音量")
            .accessibilityValue(Text(player.volume, format: .percent.precision(.fractionLength(0))))
            .accessibilityAdjustableAction { direction in
                adjust(direction == .increment ? 0.05 : -0.05)
            }
        }
    }
}

struct Transport: View {
    @ObservedObject var library: Library
    @ObservedObject var player: Player
    @Environment(\.colorScheme) private var appearance

    var body: some View {
        HStack(spacing: 13) {
            Button { library.expanded = true } label: {
                HStack(spacing: 9) {
                    Cover(song: library.current).frame(width: 40, height: 40)
                        .clipShape(RoundedRectangle(cornerRadius: 8))
                    VStack(alignment: .leading, spacing: 3) {
                        Text(library.current.title).font(.system(size: 15, weight: .semibold))
                        Text(player.failure ?? library.current.transportCredit(mode: player.mode)).font(.system(size: 13))
                            .foregroundStyle(player.failure == nil ? Color.secondary : Color.red)
                    }.lineLimit(1)
                }.frame(minWidth: 116, idealWidth: 167, maxWidth: 199, alignment: .leading).contentShape(Rectangle())
            }.buttonStyle(.plain).help("展开播放页")
            PlaybackKeys(library: library, player: player, large: false)
            Timeline(player: player, large: false).frame(minWidth: 125, maxWidth: .infinity)
            Volume(player: player).frame(width: 98)
            Button { library.repeatOne.toggle() } label: {
                Image(systemName: library.repeatOne ? "repeat.1" : "repeat")
                    .foregroundStyle(library.repeatOne ? Color.rose : Color.secondary)
            }.help("单曲循环")
            Button { library.expanded = true } label: { Image(systemName: "quote.bubble") }.help("歌词")
            Button { library.page = .queue } label: { Image(systemName: "list.bullet") }.help("播放队列")
        }
        .font(.system(size: 14)).buttonStyle(.plain)
        .tint(appearance == .dark ? Color.white : Color.gray)
        .padding(.leading, 11).padding(.trailing, 19).frame(height: 60)
        .nativeGlass().shadow(color: .black.opacity(0.14), radius: 9, y: 4)
        .padding(.horizontal, 18).padding(.vertical, 12)
    }
}

// Timings belong only to the synthetic title track. No lyric text is inferred for other files.
struct NowPlaying: View {
    @ObservedObject var library: Library
    @ObservedObject var player: Player
    private let words = ["云从山的那边来", "把清晨铺成一片海", "风穿过长长的街",
                         "带着夏日的回声", "一路向南", "在天黑之前", "再出发"]
    private let starts: [Double] = [0, 6, 11, 17, 23, 29, 36]
    private var current: Int { starts.lastIndex { player.position >= $0 } ?? 0 }
    private var hasDemo: Bool {
        !library.current.local && !library.current.isPreview && library.current.authorizedTrack == nil && library.current.cover == 2
    }

    var body: some View {
        GeometryReader { proxy in
            let width = min(proxy.size.width * 0.357, proxy.size.height - 259)
            ZStack(alignment: .topLeading) {
                LinearGradient(colors: [Color(rgb: 0x5c334e), Color(rgb: 0x74394c), Color(rgb: 0x271836)],
                               startPoint: .topLeading, endPoint: .bottomTrailing)
                Cover(song: library.current).frame(width: proxy.size.width, height: proxy.size.width)
                    .blur(radius: 99).opacity(0.53)
                    .frame(width: proxy.size.width, height: proxy.size.height).clipped()
                LinearGradient(colors: [.clear, .black.opacity(0.27)], startPoint: .leading, endPoint: .trailing)
                HStack(spacing: proxy.size.width * 0.095) {
                    VStack(alignment: .leading, spacing: 13) {
                        Cover(song: library.current).frame(width: width, height: width)
                            .overlay {
                                MotionCover(region: library.current.catalogRegion ?? library.storefront,
                                            songID: library.current.catalogID)
                            }
                            .clipShape(RoundedRectangle(cornerRadius: 17))
                            .shadow(color: .black.opacity(0.32), radius: 24, y: 13)
                        HStack {
                            VStack(alignment: .leading, spacing: 4) {
                                Text(library.current.title).font(.system(size: 20, weight: .bold))
                                Text(library.current.transportCredit(mode: player.mode)).font(.system(size: 14)).foregroundStyle(.secondary)
                            }.lineLimit(1)
                            Spacer()
                            if !library.current.isPreview { Favorite(library: library, song: library.current) }
                        }.padding(.top, 7)
                        Timeline(player: player, large: true)
                        PlaybackKeys(library: library, player: player, large: true).frame(maxWidth: .infinity)
                        HStack(spacing: 20) {
                            Volume(player: player)
                            Button { library.repeatOne.toggle() } label: {
                                Image(systemName: library.repeatOne ? "repeat.1" : "repeat")
                                    .frame(width: 49, height: 30).contentShape(Rectangle())
                            }.buttonStyle(.plain).help("单曲循环")
                        }
                    }.frame(width: width)
                    if hasDemo {
                        VStack(alignment: .leading, spacing: 0) {
                            ForEach(words.indices, id: \.self) { i in
                                if i == 6 {
                                    Text("•••").tracking(5).font(.title2).foregroundStyle(.tertiary)
                                        .frame(height: proxy.size.height * 0.065)
                                }
                                Button { player.seek(to: starts[i]) } label: {
                                    Text(words[i]).font(.system(size: min(34, proxy.size.width * 0.026), weight: .bold))
                                        .foregroundStyle(Color.white.opacity(i == current ? 1 : max(0.22, 0.67-Double(abs(i-current))*0.1)))
                                        .scaleEffect(i == current ? 1.065 : 1, anchor: .leading)
                                        .lineLimit(1).minimumScaleFactor(0.82)
                                        .frame(height: proxy.size.height * 0.093)
                                }.buttonStyle(.plain)
                            }
                        }.animation(.easeInOut(duration: 0.24), value: current)
                    } else {
                        VStack(alignment: .leading, spacing: 12) {
                            Text(library.current.title).font(.largeTitle.bold())
                            Text(library.current.transportCredit(mode: player.mode)).font(.title3).foregroundStyle(.secondary)
                            Text("暂无歌词").foregroundStyle(.secondary).padding(.top, 24)
                        }
                    }
                    Spacer(minLength: 0)
                }.padding(.leading, proxy.size.width * 0.09)
                    .frame(width: proxy.size.width, height: proxy.size.height)
                Button { library.expanded = false } label: {
                    Image(systemName: "chevron.down").font(.headline).frame(width: 36, height: 36).contentShape(Rectangle())
                }.buttonStyle(.plain).padding(.leading, 24).padding(.top, 46).help("收起")
                    .keyboardShortcut(.escape, modifiers: [])
            }
        }.environment(\.colorScheme, .dark).foregroundStyle(.white).tint(.white)
    }
}
