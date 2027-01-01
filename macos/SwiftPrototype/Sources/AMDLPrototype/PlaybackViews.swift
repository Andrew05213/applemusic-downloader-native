import SwiftUI

extension View {
    func nativeGlass() -> some View { modifier(MusicGlass()) }
}

private struct PlaybackKeys: View {
    @ObservedObject var library: Library
    @ObservedObject var player: Player
    let large: Bool

    var body: some View {
        HStack(spacing: large ? 30 : 4) {
            Button { library.move(-1) } label: {
                Image(systemName: "backward.fill").frame(width: large ? 49 : 27, height: 34)
            }.disabled(!library.order.hasPrevious).help("上一首")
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
            }.disabled(!library.order.hasNext).help("下一首")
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
        .onChange(of: scrub) { _, time in if large { player.lyricPreview = time } }
        .onDisappear { if large { player.lyricPreview = nil } }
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

    private func adjust(_ amount: Double) {
        player.volume = min(1, max(0, player.volume + amount))
    }

    var body: some View {
        HStack(spacing: 6) {
            Button { player.toggleMute() } label: {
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

private struct PlaybackOptions: View {
    @ObservedObject var library: Library
    @ObservedObject var player: Player
    var expanded = false

    @FocusState private var control: TransportPanel?
    @FocusState private var lyricsControl: Bool

    private func show(_ panel: TransportPanel) {
        library.transportPanel = library.transportPanel == panel ? nil : panel
    }

    var body: some View {
        HStack(spacing: expanded ? 10 : 5) {
            Button { show(.speed) } label: {
                Text(Player.rateLabel(player.speed))
                    .font(.system(size: 14, weight: .semibold)).monospacedDigit()
                    .foregroundStyle(player.speed == 1 ? Color.primary : Color.rose)
                    .frame(width: 45, height: 30).contentShape(Rectangle())
            }.focused($control, equals: .speed).help("播放速度").accessibilityLabel("播放速度 " + Player.rateLabel(player.speed))
            Button { library.repeatOne.toggle() } label: {
                Image(systemName: library.repeatOne ? "repeat.1" : "repeat")
                    .foregroundStyle(library.repeatOne ? Color.rose : Color.primary)
                    .frame(width: 24, height: 30).contentShape(Rectangle())
            }.help("单曲循环").accessibilityValue(library.repeatOne ? "开" : "关")
            Button {
                if expanded { library.lyricsVisible.toggle() }
                else { library.showPlayer(from: .lyrics) }
            } label: {
                Image(systemName: expanded && library.lyricsVisible ? "quote.bubble.fill" : "quote.bubble")
                    .frame(width: 24, height: 30).contentShape(Rectangle())
            }.focused($lyricsControl).help(expanded && library.lyricsVisible ? "隐藏歌词" : "显示歌词")
                .accessibilityLabel(expanded && library.lyricsVisible ? "隐藏歌词" : "显示歌词")
            Button { show(.queue) } label: {
                Image(systemName: "list.bullet").frame(width: 24, height: 30).contentShape(Rectangle())
                    .foregroundStyle(library.transportPanel == .queue ? Color.rose : Color.primary)
            }.focused($control, equals: .queue).help("播放队列").keyboardShortcut("j", modifiers: .command)
            Button { library.stopPlayback() } label: {
                Image(systemName: "xmark").frame(width: 22, height: 30).contentShape(Rectangle())
            }.help("停止播放").accessibilityLabel("停止播放")
        }.font(.system(size: expanded ? 16 : 14, weight: .medium)).buttonStyle(.plain)
        .onChange(of: library.transportPanel) { previous, next in
            if next == nil && !library.compactSearch { control = previous }
        }
        .onAppear {
            if !expanded && library.expansionSource == .lyrics {
                library.expansionSource = nil
                lyricsControl = true
            }
        }
    }
}

struct ChangingCover: View {
    let song: Song
    @Environment(\.accessibilityReduceMotion) private var reduced
    var body: some View {
        ZStack { Cover(song: song).id(song.id).transition(.opacity) }
            .animation(reduced ? nil : .easeInOut(duration: 0.38), value: song.id)
    }
}

struct Transport: View {
    @ObservedObject var library: Library
    @ObservedObject var player: Player
    let motion: Namespace.ID
    @Environment(\.colorScheme) private var appearance
    @FocusState private var artworkControl: Bool

    var body: some View {
        HStack(spacing: 9) {
            Button { library.showPlayer(from: .artwork) } label: {
                HStack(spacing: 9) {
                    ChangingCover(song: library.current).frame(width: 40, height: 40)
                        .clipShape(RoundedRectangle(cornerRadius: 8))
                        .matchedGeometryEffect(id: "album", in: motion)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(library.current.title).font(.system(size: 15, weight: .semibold))
                        Text(player.failure ?? library.current.transportCredit(mode: player.mode)).font(.system(size: 13))
                            .foregroundStyle(player.failure == nil ? Color.secondary : Color.red)
                    }.lineLimit(1)
                }.frame(minWidth: 117, idealWidth: 165, maxWidth: 205, alignment: .leading).contentShape(Rectangle())
            }.buttonStyle(.plain).help("展开播放页").focused($artworkControl)
                .onAppear {
                    if library.expansionSource == .artwork {
                        library.expansionSource = nil
                        artworkControl = true
                    }
                }
            PlaybackKeys(library: library, player: player, large: false)
            Timeline(player: player, large: false).frame(minWidth: 125, maxWidth: .infinity)
            Volume(player: player).frame(minWidth: 65, idealWidth: 94, maxWidth: 104)
            PlaybackOptions(library: library, player: player)
        }
        .font(.system(size: 14)).buttonStyle(.plain)
        .tint(appearance == .dark ? Color.white : Color.gray)
        .padding(.leading, 11).padding(.trailing, 14).frame(height: 60)
        .nativeGlass().shadow(color: .black.opacity(0.14), radius: 9, y: 4)
        .padding(.horizontal, 18).padding(.vertical, 12)
    }
}

struct NowPlaying: View {
    @ObservedObject var library: Library
    @ObservedObject var player: Player
    let api: DesktopAPI?
    let motion: Namespace.ID
    @ObservedObject var activity: PlayerActivity
    @Environment(\.accessibilityReduceMotion) private var reduced
    @Environment(\.accessibilityVoiceOverEnabled) private var voiceOver
    @Environment(\.controlActiveState) private var active
    @State private var reading = false
    @FocusState private var collapseControl: Bool

    private var idle: Bool {
        activity.idle && library.transportPanel == nil && !voiceOver && !reading && player.failure == nil
    }

    private func cover(_ layout: PlayerLayout) -> some View {
        ChangingCover(song: library.current).frame(width: layout.artwork, height: layout.artwork)
            .overlay {
                MotionCover(region: library.current.catalogRegion ?? library.storefront,
                            songID: library.current.catalogID, playerCover: true)
            }
            .clipShape(RoundedRectangle(cornerRadius: 17))
            .matchedGeometryEffect(id: "album", in: motion)
            .shadow(color: .black.opacity(0.32), radius: 24, y: 13)
    }

    private var controls: some View {
        VStack(spacing: 12) {
            HStack {
                VStack(alignment: .leading, spacing: 4) {
                    Text(library.current.title).font(.system(size: 20, weight: .bold))
                    Text(player.failure ?? library.current.transportCredit(mode: player.mode))
                        .font(.system(size: 14)).foregroundStyle(.secondary)
                }.lineLimit(1)
                Spacer()
                LevelBars(player: player)
                if !library.current.isPreview { Favorite(library: library, song: library.current) }
            }
            Timeline(player: player, large: true)
            PlaybackKeys(library: library, player: player, large: true).frame(maxWidth: .infinity)
            HStack(spacing: 15) {
                Volume(player: player).frame(minWidth: 62)
                PlaybackOptions(library: library, player: player, expanded: true)
            }
        }
    }

    private func stage(_ size: CGSize) -> some View {
        let layout = PlayerLayout(size: size, lyrics: library.lyricsVisible)
        let stack = layout.portrait ? AnyLayout(VStackLayout(spacing: 16)) : AnyLayout(HStackLayout(spacing: size.width * 0.072))
        return stack {
            VStack(spacing: 18) {
                cover(layout)
                    .offset(y: idle ? 104 : 0)
                controls.opacity(idle ? 0 : 1).allowsHitTesting(!idle).accessibilityHidden(idle)
            }
            .frame(width: layout.column)
            if library.lyricsVisible {
                LyricPane(song: library.current, api: api, player: player, browsing: $reading)
                    .id(library.current.id)
                    .frame(maxWidth: layout.portrait ? 490 : .infinity, maxHeight: .infinity)
            }
        }
        .padding(.horizontal, layout.portrait ? 30 : size.width * 0.072)
        .padding(.top, layout.portrait ? 48 : 0)
        .padding(.bottom, layout.portrait ? 20 : 0)
        .frame(width: size.width, height: size.height)
        .animation(reduced ? nil : .spring(duration: 0.42, bounce: 0.03), value: library.lyricsVisible)
        .animation(reduced ? nil : .easeInOut(duration: 0.32), value: idle)
    }

    var body: some View {
        GeometryReader { proxy in
            ZStack(alignment: .topLeading) {
                PlayerBackdrop(song: library.current, player: player)
                stage(proxy.size)
                Button {
                    if library.transportPanel != nil { library.transportPanel = nil }
                    else { library.expanded = false }
                } label: {
                    Image(systemName: "chevron.down").font(.headline).frame(width: 36, height: 36).contentShape(Rectangle())
                }.buttonStyle(.plain).padding(.leading, 24).padding(.top, 40).help("收起")
                    .focused($collapseControl)
                    .keyboardShortcut(.escape, modifiers: [])
                    .opacity(idle ? 0 : 1)
                    .animation(reduced ? nil : .easeOut(duration: 0.2), value: idle)
            }
        }
        .environment(\.colorScheme, .dark).foregroundStyle(.white).tint(.white)
        .onAppear { activity.start(); collapseControl = true }
        .onDisappear { activity.stop() }
        .onChange(of: library.transportPanel) { _, _ in activity.wake() }
        .onChange(of: library.lyricsVisible) { _, _ in reading = false; activity.wake() }
        .onChange(of: active) { _, _ in activity.wake() }
        .onChange(of: reading) { _, _ in activity.wake() }
        .onChange(of: player.seekRevision) { _, _ in activity.wake() }
        .task {
            while !Task.isCancelled {
                do { try await Task.sleep(for: .milliseconds(125)) } catch { return }
                activity.check(blocked: library.transportPanel != nil || reading || voiceOver || player.lyricPreview != nil)
            }
        }
    }
}
