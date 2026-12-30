import SwiftUI

// Reproduce the mainline demo cover as vector artwork at any window scale.
struct SolsticeArt: View {
    var body: some View {
        GeometryReader { proxy in
            let side = min(proxy.size.width, proxy.size.height)
            ZStack {
                LinearGradient(colors: [Color(rgb: 0x413566), Color(rgb: 0xf18a78), Color(rgb: 0xe39782)],
                               startPoint: .top, endPoint: .bottom)
                Circle().fill(Color(rgb: 0xffe6ae)).frame(width: side * 0.47)
                    .offset(y: side * 0.115)
                Canvas { context, size in
                    let rows: [[CGFloat]] = [
                        [0,0.56, 0.16,0.53, 0.42,0.67, 0.81,0.46, 1,0.57],
                        [0,0.62, 0.12,0.59, 0.51,0.78, 0.74,0.71, 1,0.56],
                        [0,0.73, 0.30,0.84, 0.77,0.74, 1,0.82]
                    ]
                    for (index, points) in rows.enumerated() {
                        var path = Path()
                        path.move(to: CGPoint(x: 0, y: size.height))
                        for k in stride(from: 0, to: points.count, by: 2) {
                            path.addLine(to: CGPoint(x: points[k]*size.width, y: points[k+1]*size.height))
                        }
                        path.addLine(to: CGPoint(x: size.width, y: size.height))
                        path.closeSubpath()
                        context.fill(path, with: .color(Color(rgb: [0x9e5069, 0x45365d, 0x201e3d][index])))
                    }
                }
                Text("SOLSTICE").font(.system(size: side * 0.078, design: .serif))
                    .tracking(side * 0.017).foregroundStyle(.white).offset(y: -side * 0.33)
            }.frame(width: side, height: side)
        }.aspectRatio(1, contentMode: .fit)
    }
}

struct Cover: View {
    let song: Song
    var body: some View {
        Group {
            if song.isPreview { Artwork(url: song.image) }
            else if song.local { Landscape(index: song.cover % 5) }
            else { SolsticeArt() }
        }.aspectRatio(1, contentMode: .fit)
    }
}

struct CollectionView: View {
    @ObservedObject var library: Library
    @ObservedObject var player: Player
    @Environment(\.colorScheme) private var appearance
    @State private var hover: URL?

    var body: some View {
        GeometryReader { proxy in
            let side = max(153, min(258, proxy.size.height - 363))
            let list = library.visible
            let showCredits = list.contains { $0.credit != list.first?.credit }
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    if library.page == .music {
                        album(side, list).padding(.bottom, 18)
                    } else {
                        HStack {
                            Text(library.page.rawValue).font(.system(size: 28, weight: .bold))
                                .accessibilityValue(Text("\(list.count) 首"))
                            Spacer()
                            if library.page != .queue {
                                TextField("筛选歌曲", text: $library.query).frame(width: 148)
                                    .textFieldStyle(.roundedBorder).controlSize(.large)
                            }
                        }.padding(.bottom, 20)
                        if library.page == .playlists { playlists.padding(.bottom, 17) }
                    }
                    if list.isEmpty {
                        ContentUnavailableView(library.query.isEmpty ? "暂无歌曲" : "没有匹配的歌曲",
                                               systemImage: library.page.icon)
                            .frame(height: 188)
                    }
                    LazyVStack(spacing: 0) {
                        ForEach(Array(list.enumerated()), id: \.offset) { index, song in
                            row(index, song, list, showCredits: showCredits)
                        }
                    }
                }.font(.system(size: 15)).padding(.horizontal, 26).padding(.top, 15).padding(.bottom, 12)
            }.scrollBounceBehavior(.basedOnSize)
        }
    }

    private var playlists: some View {
        HStack(spacing: 14) {
            shelf(.favorites, "heart.fill", library.favorites.count, 0xd54b6c)
            shelf(.history, "clock.fill", library.history.count, 0x8865b6)
            shelf(.queue, "music.note.list", library.queue.count, 0x497e93)
        }
    }

    private func shelf(_ page: SectionID, _ symbol: String, _ count: Int, _ tint: Int) -> some View {
        Button { library.page = page } label: {
            HStack(spacing: 12) {
                Image(systemName: symbol).font(.system(size: 20)).foregroundStyle(.white)
                    .frame(width: 48, height: 48).background(Color(rgb: tint).gradient, in: RoundedRectangle(cornerRadius: 10))
                Text(page.rawValue).fontWeight(.semibold)
                Spacer(minLength: 0)
            }.padding(11).background(Color.primary.opacity(0.045), in: RoundedRectangle(cornerRadius: 14))
        }.buttonStyle(.plain).help("\(page.rawValue) · \(count) 首").accessibilityValue(Text("\(count) 首"))
    }

    private func album(_ side: CGFloat, _ songs: [Song]) -> some View {
        let dark = appearance == .dark
        return HStack(spacing: 29) {
            SolsticeArt().frame(width: side, height: side)
                .clipShape(RoundedRectangle(cornerRadius: 12)).shadow(color: .black.opacity(0.26), radius: 12, y: 6)
            VStack(alignment: .leading, spacing: 7) {
                Text("夏至 · Solstice").font(.system(size: 32, weight: .bold)).tracking(-0.7)
                    .help("合成演示专辑 · \(songs.count) 首")
                Text("林间回声").font(.system(size: 18, weight: .medium)).foregroundStyle(Color.rose)
                HStack(spacing: 10) {
                    Button {
                        if let first = songs.first { library.select(first, list: songs) }
                    } label: {
                        Label("播放", systemImage: "play.fill").font(.system(size: 15, weight: .semibold))
                            .padding(.horizontal, 19).frame(height: 38)
                            .foregroundStyle(.white).background(Color.rose, in: Capsule())
                    }
                    Button {
                        if let first = songs.randomElement() {
                            library.select(first, list: [first] + songs.filter { $0 != first }.shuffled())
                        }
                    } label: {
                        Label("随机播放", systemImage: "shuffle").font(.system(size: 15, weight: .semibold))
                            .padding(.horizontal, 16).frame(height: 38).nativeGlass()
                    }
                }.buttonStyle(.plain).padding(.top, side < 184 ? 12 : 22)
            }
            Spacer(minLength: 0)
        }
        .padding(20)
        .background {
            ZStack {
                LinearGradient(colors: dark ? [Color(rgb: 0x593942), Color(rgb: 0x31242c), Color(rgb: 0x211e25)]
                                             : [Color(rgb: 0xeacdd5), Color(rgb: 0xf6e6e4), Color(rgb: 0xf2edf4)],
                               startPoint: .topLeading, endPoint: .bottomTrailing)
                RadialGradient(colors: [Color(rgb: 0xffcc83).opacity(dark ? 0.26 : 0.42), .clear],
                               center: UnitPoint(x: 0.32, y: 0.61), startRadius: 1, endRadius: side * 1.4)
            }.clipShape(RoundedRectangle(cornerRadius: 17))
        }
    }

    private func row(_ index: Int, _ song: Song, _ list: [Song], showCredits: Bool) -> some View {
        let active = song.id == library.current.id
        let hovered = hover == song.id
        return HStack(spacing: 10) {
            Button {
                if active && player.playing { player.pause() }
                else if active && player.ready { library.resume(in: list) }
                else { library.select(song, list: list) }
            } label: {
                HStack(spacing: 12) {
                    Group {
                        if active {
                            Image(systemName: "waveform").foregroundStyle(Color.rose)
                        } else { Text("\(index + 1)").foregroundStyle(.secondary).monospacedDigit() }
                    }.frame(width: 19)
                    if library.page != .music {
                        Cover(song: song).frame(width: 34, height: 34).clipShape(RoundedRectangle(cornerRadius: 5))
                    }
                    Text(song.title).font(.system(size: 16, weight: .medium))
                        .foregroundStyle(active ? Color.rose : Color.primary)
                        .lineLimit(1).frame(maxWidth: .infinity, alignment: .leading)
                    if showCredits {
                        Text(song.credit).lineLimit(1).foregroundStyle(.secondary)
                            .frame(width: 150, alignment: .leading)
                    }
                    Text(song.isPreview ? "试听" : clockText(song.duration)).font(.system(size: 14).monospacedDigit())
                        .foregroundStyle(.secondary).frame(width: 58, alignment: .trailing)
                    Image(systemName: active && player.playing ? "pause.fill" : "play.fill")
                        .foregroundStyle(Color.rose).font(.system(size: 13)).frame(width: 30)
                }.contentShape(Rectangle())
            }.buttonStyle(.plain).help("\(song.title) · \(song.credit)")
            if !song.isPreview { Favorite(library: library, song: song) }
        }.padding(.horizontal, 11).frame(height: library.page == .music ? 44 : 52)
            .background(Color.primary.opacity(hovered ? 0.075 : index.isMultiple(of: 2) ? 0.032 : 0),
                        in: RoundedRectangle(cornerRadius: 7))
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
