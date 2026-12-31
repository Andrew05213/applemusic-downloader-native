import SwiftUI

struct CatalogGrid: View {
    let items: [CatalogItem]
    let kind: CatalogKind
    @ObservedObject var library: Library

    var body: some View {
        LazyVGrid(columns: [GridItem(.adaptive(minimum: 138, maximum: 210), spacing: 18)],
                  alignment: .leading, spacing: 21) {
            ForEach(items) { item in
                Button { library.openCatalog(kind, id: item.id) } label: {
                    VStack(alignment: kind == .artists ? .center : .leading, spacing: 6) {
                        Color.clear.aspectRatio(1, contentMode: .fit)
                            .overlay {
                                Artwork(url: item.image)
                                    .overlay {
                                        if kind == .playlists || kind == .albums {
                                            MotionCover(region: library.storefront, songID: item.id,
                                                        hoverOnly: true, kind: kind)
                                        }
                                    }
                            }
                            .clipShape(RoundedRectangle(cornerRadius: kind == .artists ? 150 : 10))
                        Text(item.title).font(.system(size: 16, weight: .medium)).lineLimit(1)
                        if kind != .artists && !item.artist.isEmpty {
                            Text(item.artist).font(.system(size: 14)).foregroundStyle(.secondary).lineLimit(1)
                        }
                    }.contentShape(Rectangle())
                }.buttonStyle(.plain).help(item.title)
            }
        }.padding(.vertical, 4)
    }
}

struct CatalogDetailView: View {
    let destination: CatalogDestination
    @ObservedObject var reader: CatalogReader
    @ObservedObject var library: Library
    @ObservedObject var player: Player
    let api: DesktopAPI
    @State private var expanded = false
    @State private var info = false

    var body: some View {
        Group {
            if let page = reader.page, page.destination == destination {
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 16) {
                        if destination.kind == .artists {
                            artist(page)
                        } else {
                            release(page)
                            if page.tracks.isEmpty && page.next == nil && destination.kind != .videos {
                                ContentUnavailableView("暂无曲目", systemImage: "music.note")
                            }
                            tracks(page)
                            if destination.kind == .songs || destination.kind == .albums {
                                metadata(page)
                            }
                        }
                        if !reader.issue.isEmpty { retry }
                        else if reader.loading { progress }
                        else if page.next != nil {
                            Button("载入更多") { load(more: true) }
                                .controlSize(.large).frame(maxWidth: .infinity)
                        }
                        if page.next == nil, let id = page.resource.artistId,
                           CatalogKind.artists.accepts(id), destination.kind == .albums || destination.kind == .songs {
                            RelatedAlbums(artistID: id, item: page.resource, region: destination.region,
                                          api: api, library: library)
                        }
                    }.padding(.bottom, 18)
                }
            } else if reader.target == destination && !reader.issue.isEmpty && !reader.loading {
                retry
            } else {
                progress
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .task(id: destination) { await reader.load(destination, api: api) }
    }

    private var progress: some View {
        ProgressView().frame(maxWidth: .infinity).padding(.vertical, 20)
    }

    private var retry: some View {
        VStack(spacing: 12) {
            Text(reader.issue).foregroundStyle(.secondary)
            Button("重试") { load(more: reader.page?.destination == destination && reader.page?.next != nil) }
                .disabled(reader.loading)
        }.frame(maxWidth: .infinity).padding()
    }

    private func load(more: Bool) {
        Task { await reader.load(destination, api: api, more: more, refresh: !more) }
    }

    private func start(_ songs: [CatalogItem], at index: Int? = nil) {
        let clips = songs.enumerated().compactMap { $0.element.previewSong(index: $0.offset) }
        if let index, let selected = songs[index].previewSong(index: index) {
            if selected.id == library.current.id { library.toggle() }
            else { library.select(selected, list: clips) }
        } else if let first = clips.first { library.select(first, list: clips) }
    }

    private func summary(_ page: CatalogPage) -> String {
        let item = page.resource
        var parts = [destination.kind.title]
        if let count = item.trackCount, count > 0 { parts.append("\(count) 首") }
        else if !page.tracks.isEmpty && page.next == nil { parts.append("\(page.tracks.count) 首") }
        if let year = item.releaseDate?.prefix(4), year.count == 4, Int(year) != nil { parts.append(String(year)) }
        if let genre = item.genres?.first { parts.append(genre) }
        if item.audioVariants?.contains("hi-res-lossless") == true { parts.append("高解析度无损") }
        else if item.audioVariants?.contains("lossless") == true { parts.append("无损") }
        if item.audioVariants?.contains(where: { $0 == "dolby-atmos" || $0 == "atmos" }) == true {
            parts.append("Dolby Atmos")
        }
        if item.contentRating == "explicit" { parts.append("E") }
        return parts.joined(separator: " · ")
    }

    private func metadata(_ page: CatalogPage) -> some View {
        let item = page.resource
        let duration = page.tracks.reduce(0) { $0 + ($1.duration ?? 0) }
        var parts = [String]()
        if let album = item.albumTitle, !album.isEmpty && destination.kind == .songs { parts.append(album) }
        if let date = item.releaseDate, date.count >= 10 { parts.append(String(date.prefix(10))) }
        if destination.kind == .albums && page.next == nil && duration >= 60000 {
            parts.append("\(duration / 60000) 分钟")
        }
        return Text(parts.joined(separator: " · ")).font(.system(size: 15))
            .foregroundStyle(.secondary).lineLimit(2).padding(.horizontal, 8)
    }

    private func release(_ page: CatalogPage) -> some View {
        let item = page.resource
        return HStack(spacing: 26) {
            Artwork(url: item.image)
                .frame(width: 186, height: 186)
                .overlay {
                    if destination.kind != .videos {
                        MotionCover(region: destination.region, songID: item.id, kind: destination.kind)
                    }
                }
                .clipShape(RoundedRectangle(cornerRadius: 11))
                .shadow(color: .black.opacity(0.26), radius: 12, y: 6)
            VStack(alignment: .leading, spacing: 8) {
                Text(summary(page)).font(.system(size: 15, weight: .medium))
                    .foregroundStyle(.white.opacity(0.82)).lineLimit(1)
                Text(item.title).font(.system(size: 30, weight: .bold))
                    .lineLimit(2).minimumScaleFactor(0.82).help(item.title)
                credits(item)
                HStack(spacing: 12) {
                    if destination.kind != .videos {
                        Button { start(page.tracks) } label: {
                            Label("试听", systemImage: "play.fill").font(.system(size: 15, weight: .semibold))
                                .padding(.horizontal, 10)
                        }.buttonStyle(.borderedProminent).tint(Color.rose)
                            .disabled(!page.tracks.contains { $0.clip != nil })
                    }
                    if let url = item.link {
                        Link(destination: url) { Label("Apple Music", systemImage: "arrow.up.right") }
                            .buttonStyle(.bordered).tint(.white)
                    }
                    Button { info.toggle() } label: {
                        Label("详情", systemImage: "info.circle").labelStyle(.iconOnly).font(.system(size: 18))
                    }.buttonStyle(.plain).help("作品信息").popover(isPresented: $info) {
                        ScrollView {
                            VStack(alignment: .leading, spacing: 10) {
                                Text(item.title).font(.title2.bold())
                                Text(summary(page))
                                if let description = item.description { Text(description) }
                                if let label = item.recordLabel { Text(label) }
                                if let copyright = item.copyright { Text(copyright).foregroundStyle(.secondary) }
                            }.frame(maxWidth: .infinity, alignment: .leading).padding(20).textSelection(.enabled)
                        }.frame(width: 360, height: 235).foregroundStyle(.primary)
                    }
                }.controlSize(.large).padding(.top, 9)
            }.frame(maxWidth: .infinity, alignment: .leading)
        }
        .foregroundStyle(.white).padding(22)
        .background {
            GeometryReader { frame in
                Artwork(url: item.image)
                    .frame(width: frame.size.width, height: frame.size.height)
                    .blur(radius: 39).saturation(1.35)
                    .overlay(LinearGradient(colors: [.black.opacity(0.12), .black.opacity(0.58), .black.opacity(0.76)],
                                             startPoint: .leading, endPoint: .trailing))
            }.background(Color(rgb: 0x29292b))
        }
        .clipShape(RoundedRectangle(cornerRadius: 16))
        .environment(\.colorScheme, .dark)
    }

    @ViewBuilder private func credits(_ item: CatalogItem) -> some View {
        let refs = (item.artists ?? []).filter { CatalogKind.artists.accepts($0.id) }
        if !refs.isEmpty {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 12) {
                    ForEach(refs) { ref in
                        Button(ref.name.isEmpty ? item.artist : ref.name) { library.openCatalog(.artists, id: ref.id) }
                    }
                }.buttonStyle(.plain).font(.system(size: 18, weight: .medium))
                    .foregroundStyle(Color(rgb: 0xff839b))
            }.fixedSize(horizontal: false, vertical: true)
        } else if let id = item.artistId, CatalogKind.artists.accepts(id) {
            Button(item.relatedArtist ?? item.artist) { library.openCatalog(.artists, id: id) }
                .buttonStyle(.plain).font(.system(size: 18, weight: .medium)).foregroundStyle(Color(rgb: 0xff839b))
        } else if !item.artist.isEmpty {
            Text(item.artist).font(.system(size: 18, weight: .medium)).lineLimit(1)
        }
    }

    private func tracks(_ page: CatalogPage) -> some View {
        let list = page.tracks
        let playlist = destination.kind == .playlists
        let multiDisc = list.contains { ($0.discNumber ?? 1) > 1 }
        return LazyVStack(spacing: 0) {
            ForEach(Array(list.enumerated()), id: \.offset) { index, song in
                if !playlist && multiDisc && (index == 0 || list[index - 1].discNumber != song.discNumber) {
                    Text("光盘 \(song.discNumber ?? 1)").font(.system(size: 17, weight: .semibold))
                        .frame(maxWidth: .infinity, alignment: .leading).padding(.vertical, 10)
                }
                row(song, index: index, list: list, cover: playlist)
            }
        }
    }

    private func row(_ song: CatalogItem, index: Int, list: [CatalogItem], cover: Bool) -> some View {
        let active = song.clip == library.current.id
        let number = cover ? index + 1 : song.trackNumber ?? index + 1
        return HStack(spacing: 10) {
            Button { start(list, at: index) } label: {
                HStack(spacing: 12) {
                    Group {
                        if active { Image(systemName: "waveform").foregroundStyle(Color.rose) }
                        else { Text("\(number)").monospacedDigit().foregroundStyle(.secondary) }
                    }.frame(width: 30)
                    if cover {
                        Artwork(url: song.image).frame(width: 38, height: 38).clipShape(RoundedRectangle(cornerRadius: 6))
                    }
                    VStack(alignment: .leading, spacing: 3) {
                        Text(song.title).font(.system(size: 16, weight: .medium))
                            .foregroundStyle(active ? Color.rose : .primary)
                        if cover && !song.artist.isEmpty && destination.kind != .artists {
                            Text(song.artist).font(.system(size: 14)).foregroundStyle(.secondary)
                        }
                    }.lineLimit(1).frame(maxWidth: .infinity, alignment: .leading)
                    if let duration = song.duration {
                        Text(clockText(Double(duration) / 1000)).monospacedDigit().foregroundStyle(.secondary)
                    }
                    Image(systemName: song.clip == nil ? "minus" : active && player.playing ? "pause.fill" : "play.fill")
                        .font(.system(size: 13)).foregroundStyle(song.clip == nil ? Color.secondary : Color.rose)
                        .frame(width: 24)
                }.contentShape(Rectangle())
            }.buttonStyle(.plain).disabled(song.clip == nil)
                .help(song.title + (song.clip == nil ? " · 暂无试听" : " · 试听"))
            if destination.kind != .songs && song.kind == .songs {
                Button { library.openCatalog(.songs, id: song.id) } label: {
                    Image(systemName: "info.circle")
                }.buttonStyle(.plain).foregroundStyle(.secondary).help("查看单曲详情")
            }
            if let url = song.link {
                Link(destination: url) {
                    Label("在 Apple Music 打开", systemImage: "arrow.up.right.square").labelStyle(.iconOnly)
                }.buttonStyle(.plain).foregroundStyle(.secondary).help("在 Apple Music 打开")
            }
        }
        .padding(.horizontal, 9).frame(height: cover ? 54 : 44)
        .background(Color.primary.opacity(index.isMultiple(of: 2) ? 0.04 : 0), in: RoundedRectangle(cornerRadius: 8))
    }

    @ViewBuilder private func artist(_ page: CatalogPage) -> some View {
        let item = page.resource
        HStack(spacing: 22) {
            Artwork(url: item.image).frame(width: 110, height: 110).clipShape(Circle())
                .shadow(color: .black.opacity(0.14), radius: 8, y: 4)
            VStack(alignment: .leading, spacing: 10) {
                Text(item.title).font(.system(size: 32, weight: .bold)).lineLimit(2)
                HStack(spacing: 14) {
                    if page.hits.contains(where: { $0.clip != nil }) {
                        Button { start(page.hits) } label: { Label("试听热门歌曲", systemImage: "play.fill") }
                            .buttonStyle(.borderedProminent).controlSize(.large)
                    }
                    if let url = item.link {
                        Link(destination: url) { Label("Apple Music", systemImage: "arrow.up.right") }
                    }
                }
            }
            Spacer()
        }.padding(18).background(.primary.opacity(0.045), in: RoundedRectangle(cornerRadius: 16))

        if page.latest != nil || !page.hits.isEmpty {
            HStack(alignment: .top, spacing: 25) {
                if let latest = page.latest {
                    VStack(alignment: .leading, spacing: 10) {
                        Text("最新发布").font(.system(size: 20, weight: .bold))
                        Button { library.openCatalog(.albums, id: latest.id) } label: {
                            VStack(alignment: .leading, spacing: 7) {
                                Artwork(url: latest.image).frame(width: 168, height: 168)
                                    .overlay { MotionCover(region: destination.region, songID: latest.id,
                                                           hoverOnly: true, kind: .albums) }
                                    .clipShape(RoundedRectangle(cornerRadius: 10))
                                Text(latest.title).font(.system(size: 15, weight: .medium)).lineLimit(2)
                            }.frame(width: 168, alignment: .leading)
                        }.buttonStyle(.plain).help(latest.title)
                    }
                }
                if !page.hits.isEmpty {
                    VStack(alignment: .leading, spacing: 0) {
                        HStack {
                            Text("歌曲排行").font(.system(size: 20, weight: .bold))
                            Spacer()
                            if page.hits.count > 4 {
                                Button(expanded ? "收起" : "显示全部") { expanded.toggle() }.buttonStyle(.plain)
                                    .foregroundStyle(Color.rose)
                            }
                        }.padding(.bottom, 8)
                        ForEach(Array(page.hits.prefix(expanded ? 9 : 4).enumerated()), id: \.offset) { index, song in
                            row(song, index: index, list: page.hits, cover: true)
                        }
                    }
                }
            }
        }
        if !page.albums.isEmpty {
            Text("专辑").font(.system(size: 20, weight: .bold))
            CatalogGrid(items: page.albums, kind: .albums, library: library)
        } else if page.latest == nil && page.hits.isEmpty {
            ContentUnavailableView("暂无作品", systemImage: "music.note")
        }
    }
}

private struct RelatedAlbums: View {
    let artistID: String
    let item: CatalogItem
    let region: String
    let api: DesktopAPI
    @ObservedObject var library: Library
    @State private var albums = [CatalogItem]()
    @State private var failed = false
    @State private var attempt = 0

    var body: some View {
        VStack(alignment: .leading) {
            if failed {
                Button("重新载入相关作品") { attempt += 1 }
            } else if !albums.isEmpty {
                CatalogShelf(items: albums, title: "更多" + (item.relatedArtist ?? item.artist) + "的作品",
                             layout: "shelf", region: region, library: library)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .task(id: attempt) {
            failed = false
            do {
                let result = try await api.artistAlbums(region: region, id: artistID)
                guard !Task.isCancelled else { return }
                var ids = Set([item.id])
                albums = result.items(.albums).filter { ids.insert($0.id).inserted }
            } catch {
                if !Task.isCancelled { failed = true }
            }
        }
    }
}
