import SwiftUI

struct CollectionView: View {
    @ObservedObject var library: Library
    @ObservedObject var player: Player
    @FocusState private var searching: Bool
    @State private var hover: URL?

    var body: some View {
        GeometryReader { proxy in
            content(compact: proxy.size.height < 646)
        }
    }

    private func content(compact: Bool) -> some View {
        VStack(spacing: 0) {
            HStack {
                Text(library.page.rawValue).font(.system(size: 26, weight: .bold))
                Spacer()
                HStack(spacing: 7) {
                    Image(systemName: "magnifyingglass")
                    TextField("搜索歌曲或风格", text: $library.query)
                        .textFieldStyle(.plain).focused($searching)
                    if !library.query.isEmpty {
                        Button { library.query = "" } label: { Image(systemName: "xmark.circle.fill") }
                            .buttonStyle(.plain)
                    }
                }
                .foregroundStyle(.secondary)
                .padding(.horizontal, 11).frame(width: 207, height: 32)
                .background(.primary.opacity(0.055), in: RoundedRectangle(cornerRadius: 9))
                .overlay(RoundedRectangle(cornerRadius: 9).stroke(searching && !library.query.isEmpty ? Color.rose : .clear))
            }.padding(.top, compact ? 23 : 29).padding(.bottom, compact ? 16 : 21)
            ScrollView {
                VStack(spacing: 0) {
                    if library.page == .music && library.query.isEmpty { feature(compact: compact).padding(.bottom, compact ? 16 : 22) }
                    let list = library.visible
                    HStack(spacing: 8) {
                        Text(library.query.isEmpty ? "歌曲" : "搜索结果").font(.system(size: 18, weight: .bold))
                        Text("\(list.count) 首").foregroundStyle(.secondary).font(.callout)
                        Spacer()
                        if !list.isEmpty {
                            Button {
                                if let first = list.first { library.select(first, list: list) }
                            } label: { Label("播放全部", systemImage: "play.fill").font(.callout) }
                                .buttonStyle(.plain).foregroundStyle(Color.rose)
                        }
                    }.padding(.bottom, 11)
                    if list.isEmpty {
                        ContentUnavailableView(library.query.isEmpty ? "暂无歌曲" : "没有匹配的歌曲",
                            systemImage: library.query.isEmpty ? library.page.icon : "magnifyingglass",
                            description: Text(emptyHint)).frame(height: 268)
                    } else {
                        header
                        LazyVStack(spacing: 0) {
                            ForEach(Array(list.enumerated()), id: \.element.id) { index, song in
                                row(index, song, list, compact: compact)
                            }
                        }
                    }
                }.padding(.bottom, compact ? 9 : 16)
            }.scrollBounceBehavior(.basedOnSize)
        }.padding(.horizontal, 32)
    }

    private var emptyHint: String {
        if !library.query.isEmpty { return "试试其他歌名或风格。" }
        return library.page == .favorites ? "点击歌曲旁的爱心即可收藏。" : "播放过的歌曲会显示在这里。"
    }

    private func feature(compact: Bool) -> some View {
        ZStack(alignment: .leading) {
            Landscape(wide: true)
            VStack(alignment: .leading, spacing: 0) {
                Text("AMDL ORIGINALS").tracking(2.4).font(.system(size: 10, weight: .bold))
                    .foregroundStyle(.white.opacity(0.82))
                Text("日落慢调").font(.system(size: 34, weight: .bold)).padding(.top, 7)
                Text("从黄昏到入夜，五首合成器小品。").font(.system(size: 13))
                    .foregroundStyle(.white.opacity(0.87)).padding(.top, 5)
                Button {
                    let set = library.tracks.filter { !$0.local }
                    if let first = set.first { library.select(first, list: set) }
                } label: {
                    HStack(spacing: 6) {
                        Image(systemName: "play.fill").font(.system(size: 10))
                        Text("播放精选").font(.system(size: 12, weight: .semibold))
                    }.foregroundStyle(Color(rgb: 0x271f44)).padding(.horizontal, 16)
                        .frame(height: 30).background(.white, in: Capsule())
                }.buttonStyle(.plain).padding(.top, 19)
            }.foregroundStyle(.white).padding(.leading, 28)
        }
        .frame(height: compact ? 166 : 190)
        .clipShape(RoundedRectangle(cornerRadius: 15, style: .continuous))
    }

    private var header: some View {
        HStack(spacing: 12) {
            Text("#").frame(width: 24)
            Text("标题").frame(maxWidth: .infinity, alignment: .leading)
            Text("来源").frame(width: 122, alignment: .leading)
            Text("风格 / 格式").frame(width: 99, alignment: .leading)
            Color.clear.frame(width: 26)
            Text("时长").frame(width: 46, alignment: .trailing)
        }.font(.system(size: 11)).foregroundStyle(.secondary)
            .padding(.horizontal, 12).frame(height: 27)
            .overlay(alignment: .bottom) { Divider() }
    }

    private func row(_ index: Int, _ song: Song, _ list: [Song], compact: Bool) -> some View {
        let active = song == library.current
        let hovered = hover == song.id
        return HStack(spacing: 12) {
            Button {
                if active && player.playing { player.pause() }
                else if active && player.ready { library.resume(in: list) }
                else { library.select(song, list: list) }
            } label: {
                HStack(spacing: 12) {
                    Group {
                        if hovered {
                            Image(systemName: active && player.playing ? "pause.fill" : "play.fill")
                        } else if active {
                            Image(systemName: "waveform").foregroundStyle(Color.rose)
                        } else {
                            Text("\(index + 1)").foregroundStyle(.secondary).monospacedDigit()
                        }
                    }.frame(width: 24)
                    Landscape(index: song.cover).frame(width: 37, height: 37)
                        .clipShape(RoundedRectangle(cornerRadius: 6))
                    Text(song.title).font(.system(size: 14, weight: .medium))
                        .foregroundStyle(active ? Color.rose : Color.primary)
                        .lineLimit(1).frame(maxWidth: .infinity, alignment: .leading)
                    Text(song.local ? "本地文件" : "AMDL Originals")
                        .frame(width: 122, alignment: .leading).foregroundStyle(.secondary)
                    Text(song.style).frame(width: 99, alignment: .leading).foregroundStyle(.secondary)
                }.contentShape(Rectangle())
            }.buttonStyle(.plain)
            Favorite(library: library, song: song)
            Text(clockText(song.duration)).monospacedDigit().foregroundStyle(.secondary)
                .frame(width: 46, alignment: .trailing)
        }.padding(.horizontal, 12).frame(height: compact ? 49 : 54)
            .background(active ? Color.rose.opacity(0.075) : Color.primary.opacity(hovered ? 0.045 : 0),
                        in: RoundedRectangle(cornerRadius: 8))
            .onHover { inside in
                if inside { hover = song.id } else if hovered { hover = nil }
            }
    }
}

struct Favorite: View {
    @ObservedObject var library: Library
    let song: Song

    var body: some View {
        let liked = library.favorites.contains(song.id)
        Button { library.toggleFavorite(song) } label: {
            Image(systemName: liked ? "heart.fill" : "heart").font(.system(size: 14))
                .foregroundStyle(liked ? Color.rose : Color.secondary)
                .frame(width: 26, height: 26).contentShape(Rectangle())
        }.buttonStyle(.plain).help(liked ? "取消收藏" : "收藏")
    }
}

struct Transport: View {
    @ObservedObject var library: Library
    @ObservedObject var player: Player
    @State private var dragTime: Double?
    @State private var previousVolume = 0.25

    var body: some View {
        HStack(spacing: 18) {
            HStack(spacing: 12) {
                Group {
                    if library.current.isPreview {
                        Artwork(url: library.current.image)
                    } else { Landscape(index: library.current.cover) }
                }.frame(width: 52, height: 52)
                    .clipShape(RoundedRectangle(cornerRadius: 8))
                VStack(alignment: .leading, spacing: 5) {
                    Text(library.current.title).font(.system(size: 14, weight: .semibold))
                    if let error = player.failure {
                        Text(error).foregroundStyle(.red).help(error)
                    } else {
                        Text(library.current.credit).foregroundStyle(.secondary)
                    }
                }.lineLimit(1)
                if !library.current.isPreview { Favorite(library: library, song: library.current) }
            }.frame(width: 219, alignment: .leading)
            VStack(spacing: 6) {
                HStack(spacing: 27) {
                    control("backward.fill", "上一首") { library.move(-1) }
                    Button { library.toggle() } label: {
                        Image(systemName: player.failure != nil ? "arrow.clockwise.circle.fill" :
                                (player.playing ? "pause.circle.fill" : "play.circle.fill"))
                            .font(.system(size: 36))
                    }.buttonStyle(.plain).keyboardShortcut(.space, modifiers: [])
                        .disabled(!player.ready && player.failure == nil)
                        .help(player.failure != nil ? "重新载入" : "播放或暂停")
                    control("forward.fill", "下一首") { library.move(1) }
                }
                HStack(spacing: 8) {
                    Text(clockText(dragTime ?? player.position))
                    Slider(value: Binding(get: { dragTime ?? player.position }, set: { dragTime = $0 }),
                           in: 0...max(1, player.duration), onEditingChanged: { editing in
                        if !editing, let time = dragTime { player.seek(to: time); dragTime = nil }
                    }).accessibilityLabel("播放进度").disabled(!player.ready)
                    Text(clockText(player.duration))
                }.font(.caption.monospacedDigit()).foregroundStyle(.secondary).controlSize(.small)
            }.frame(maxWidth: 440).frame(maxWidth: .infinity)
            HStack(spacing: 12) {
                control(library.repeatOne ? "repeat.1" : "repeat", "单曲循环") { library.repeatOne.toggle() }
                    .foregroundStyle(library.repeatOne ? Color.rose : Color.secondary)
                Divider().frame(height: 16)
                control(player.volume == 0 ? "speaker.slash.fill" : "speaker.wave.2.fill", "静音或恢复音量") {
                    if player.volume > 0 { previousVolume = player.volume; player.volume = 0 }
                    else { player.volume = previousVolume }
                }
                Slider(value: $player.volume, in: 0...1).controlSize(.small)
                    .frame(width: 94).accessibilityLabel("音量")
            }.frame(width: 219, alignment: .trailing)
        }.padding(.horizontal, 24).frame(height: 87)
            .onChange(of: library.current) { _, _ in dragTime = nil }
    }

    private func control(_ icon: String, _ help: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: icon).font(.system(size: 16, weight: .medium)).frame(width: 23, height: 23)
        }.buttonStyle(.plain).help(help)
    }
}
