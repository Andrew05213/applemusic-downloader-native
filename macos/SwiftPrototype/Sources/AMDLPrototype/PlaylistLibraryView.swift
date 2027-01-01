import SwiftUI

struct PlaylistPreviewBadge: View {
    @ObservedObject var store: PlaylistStore
    var body: some View {
        if store.preview {
            Label("模拟资料库", systemImage: "photo.on.rectangle")
                .font(.system(size: 14, weight: .medium))
        }
    }
}

struct PlaylistSync: View {
    @ObservedObject var online: Online
    @ObservedObject var library: Library
    @ObservedObject var store: PlaylistStore

    var body: some View {
        Color.clear.frame(width: 0, height: 0)
            .onChange(of: online.session.state) { previous, state in
                if state == "needs_login" && previous != state { library.endOnlineSession() }
            }
            .task(id: online.session.state + "/" + (online.session.region ?? "") + "/" + library.storefront) {
                guard !store.preview else { return }
                let prior = library.storefront
                library.followAccount(online.session.state == "authenticated" ? online.session.region : nil, online: online)
                if prior != library.storefront { return }
                library.forgetPlaylists()
                guard online.session.state == "authenticated" else { store.reset(); return }
                await store.load(online, region: library.storefront)
            }
    }
}

struct PlaylistRefresh: View {
    @ObservedObject var online: Online
    @ObservedObject var library: Library
    @ObservedObject var store: PlaylistStore

    var body: some View {
        if online.session.state == "authenticated" && !store.preview {
            Button { Task { await online.refreshCatalog(library) } } label: {
                Image(systemName: "arrow.clockwise").font(.system(size: 16, weight: .medium))
            }.buttonStyle(.plain).help("刷新歌单").disabled(store.list.loading)
                .keyboardShortcut("r", modifiers: .command)
        }
    }
}

struct PlaylistSidebar: View {
    @ObservedObject var store: PlaylistStore
    @ObservedObject var library: Library
    @State private var expanded = true

    var body: some View {
        if !store.list.rows.isEmpty {
            DisclosureGroup(isExpanded: $expanded) {
                ForEach(store.list.rows.prefix(25)) { item in
                    Button { library.openPlaylist(item.id) } label: {
                        HStack(spacing: 9) {
                            Artwork(url: item.image, cache: false)
                                .frame(width: 29, height: 29).clipShape(RoundedRectangle(cornerRadius: 5))
                            Text(item.title).lineLimit(1)
                            Spacer(minLength: 0)
                        }
                        .padding(.horizontal, 6).frame(height: 37).contentShape(Rectangle())
                        .background(library.location.playlistID == item.id ? Color.rose.opacity(0.13) : .clear,
                                    in: RoundedRectangle(cornerRadius: 8))
                    }.buttonStyle(.plain).help(item.title)
                }
            } label: {
                Text("播放列表").font(.system(size: 14, weight: .semibold)).foregroundStyle(.secondary)
            }.padding(.horizontal, 5).padding(.vertical, 4)
        }
    }
}

struct PlaylistLibraryView: View {
    @ObservedObject var online: Online
    @ObservedObject var library: Library
    @ObservedObject var store: PlaylistStore
    @ObservedObject var player: Player

    var body: some View {
        Group {
            if online.session.state != "authenticated" && !store.preview {
                ContentUnavailableView {
                    Label("登录后查看我的歌单", systemImage: "music.note.list")
                } actions: {
                    Button("账号与服务") { library.page = .account }
                        .buttonStyle(.borderedProminent).controlSize(.large)
                }
            } else if let id = library.location.playlistID {
                listing(id: id, page: store.detail)
                    .task(id: id) { await store.load(online, region: library.storefront, id: id) }
            } else {
                listing(id: nil, page: store.list)
            }
        }.frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    @ViewBuilder private func listing(id: String?, page: PlaylistPage) -> some View {
        if page.playlistID != id || (!page.loaded && page.issue.isEmpty) {
            ProgressView()
        } else {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 14) {
                    if let item = page.resource {
                        hero(item, page: page)
                        LazyVStack(spacing: 0) {
                            ForEach(Array(page.rows.enumerated()), id: \.offset) { index, song in
                                track(song, index: index, page: page)
                            }
                        }
                    } else if id == nil { grid(page.rows) }
                    if !page.issue.isEmpty {
                        HStack {
                            Text(page.issue)
                            Button("重试") { load(id: id, more: page.loaded && page.next != nil) }
                            Button("账号与服务") { library.page = .account }
                        }.padding(.vertical, 10)
                    } else if page.loading {
                        ProgressView().frame(maxWidth: .infinity)
                    } else if page.next != nil {
                        Button("载入更多") { load(id: id, more: true) }.frame(maxWidth: .infinity)
                    } else if page.rows.isEmpty {
                        ContentUnavailableView(id == nil ? "暂无歌单" : "暂无曲目", systemImage: "music.note.list")
                    }
                }.padding(.bottom, 16)
            }.rememberScroll("library/" + page.region + "/" + (id ?? "list"), in: library.scrollMemory).id(id)
        }
    }

    private func load(id: String?, more: Bool) {
        Task { await store.load(online, region: library.storefront, id: id, more: more, refresh: !more) }
    }

    private func grid(_ rows: [CatalogItem]) -> some View {
        LazyVGrid(columns: [GridItem(.adaptive(minimum: 146, maximum: 220), spacing: 18)],
                  alignment: .leading, spacing: 22) {
            ForEach(rows) { item in
                Button { library.openPlaylist(item.id) } label: {
                    VStack(alignment: .leading, spacing: 6) {
                        Color.clear.aspectRatio(1, contentMode: .fit)
                            .overlay { cover(item, region: store.list.region, hover: true) }
                            .clipShape(RoundedRectangle(cornerRadius: 11))
                        Text(item.title).font(.system(size: 16, weight: .semibold)).lineLimit(1)
                        if let count = item.trackCount, count > 0 {
                            Text("\(count) 首").foregroundStyle(.secondary)
                        } else if !item.artist.isEmpty { Text(item.artist).foregroundStyle(.secondary).lineLimit(1) }
                    }.contentShape(Rectangle())
                }.buttonStyle(.plain).help(item.title)
            }
        }
    }

    private func cover(_ item: CatalogItem, region: String, hover: Bool) -> some View {
        Artwork(url: item.image, cache: false)
            .overlay {
                if let id = item.coverPlaylistId, CatalogKind.playlists.accepts(id) {
                    MotionCover(region: region, songID: id, hoverOnly: hover, kind: .playlists)
                }
            }
    }

    private func playlistCaption(_ item: CatalogItem, _ page: PlaylistPage) -> String {
        let count = item.trackCount ?? page.rows.count
        var caption = count > 0 ? "歌单 · \(count) 首" : "我的歌单"
        if page.next == nil, page.rows.count >= count {
            let minutes = page.rows.reduce(0) { $0 + ($1.duration ?? 0) } / 60000
            if minutes > 0 { caption += " · \(minutes) 分钟" }
        }
        return caption
    }

    private func hero(_ item: CatalogItem, page: PlaylistPage) -> some View {
        HStack(spacing: 24) {
            cover(item, region: page.region, hover: false)
                .frame(width: 164, height: 164).clipShape(RoundedRectangle(cornerRadius: 12))
                .shadow(color: .black.opacity(0.25), radius: 9, y: 5)
            VStack(alignment: .leading, spacing: 9) {
                Text(playlistCaption(item, page)).foregroundStyle(.white.opacity(0.85))
                Text(item.title).font(.system(size: 29, weight: .bold)).lineLimit(2)
                if !item.artist.isEmpty { Text(item.artist).font(.system(size: 17, weight: .medium)).lineLimit(1) }
                HStack(spacing: 12) {
                    Button { play(page, at: nil) } label: { Label("播放", systemImage: "play.fill") }
                        .buttonStyle(.borderedProminent).tint(Color.rose)
                        .disabled(!page.rows.contains(where: playable))
                    Button { download(item) } label: { Image(systemName: "arrow.down.circle") }
                        .disabled(!online.canStartCatalogDownload(item)).help("下载整个歌单")
                    if let url = item.link, !store.preview {
                        Link(destination: url) { Image(systemName: "arrow.up.right.square") }.help("Apple Music")
                    }
                    if !store.preview {
                        Button { Task { await online.refreshCatalog(library) } } label: { Image(systemName: "arrow.clockwise") }
                            .keyboardShortcut("r", modifiers: .command)
                            .buttonStyle(.plain).help("刷新歌单").disabled(page.loading)
                    }
                }.controlSize(.large).padding(.top, 6)
            }.frame(maxWidth: .infinity, alignment: .leading)
        }.foregroundStyle(.white).padding(21)
        .background {
            Artwork(url: item.image, cache: false).blur(radius: 40).saturation(1.45)
                .overlay(LinearGradient(colors: [.black.opacity(0.2), .black.opacity(0.7)],
                                        startPoint: .leading, endPoint: .trailing))
                .background(Color(rgb: 0x232328))
        }.clipShape(RoundedRectangle(cornerRadius: 16)).environment(\.colorScheme, .dark)
    }

    private func playable(_ item: CatalogItem) -> Bool {
        item.catalogSong(index: 0, region: store.detail.region) != nil &&
            CatalogActionPolicy.canPlay(item, sessionState: online.session.state)
    }

    private func play(_ page: PlaylistPage, at index: Int?) {
        if let index, library.hasSelection, library.current.catalogID == page.rows[index].id,
           library.current.catalogRegion == page.region, library.order.position == index {
            library.toggle()
            return
        }
        library.playCatalog(page.rows, startingAt: index, region: page.region,
                            api: online.api, allowFullPlayback: online.session.state == "authenticated")
    }

    private func download(_ item: CatalogItem) {
        if online.canStartCatalogDownload(item), let draft = CatalogDownloadDraft.whole(item) {
            online.presentDownload(draft)
        }
    }

    private func track(_ song: CatalogItem, index: Int, page: PlaylistPage) -> some View {
        HStack(spacing: 12) {
            Text("\(index + 1)").monospacedDigit().foregroundStyle(.secondary).frame(width: 28)
            Button {
                if let kind = song.kind { library.openCatalog(kind, id: song.id, region: page.region) }
            } label: {
                HStack(spacing: 11) {
                    Artwork(url: song.image, cache: false).frame(width: 40, height: 40).clipShape(RoundedRectangle(cornerRadius: 6))
                    VStack(alignment: .leading, spacing: 3) {
                        Text(song.title).font(.system(size: 16, weight: .medium))
                        Text(song.artist).foregroundStyle(.secondary)
                    }.lineLimit(1).frame(maxWidth: .infinity, alignment: .leading)
                }.contentShape(Rectangle())
            }.buttonStyle(.plain).disabled(song.kind == nil)
            if let ms = song.duration { Text(clockText(Double(ms) / 1000)).monospacedDigit().foregroundStyle(.secondary) }
            if song.kind == nil { Text("暂不可用").foregroundStyle(.secondary) }
            else {
                Button { play(page, at: index) } label: {
                    Image(systemName: library.current.catalogID == song.id && player.playing ? "pause.fill" : "play.fill")
                        .frame(width: 28, height: 30)
                }.buttonStyle(.plain).foregroundStyle(Color.rose).disabled(!playable(song)).help("播放")
                Button { download(song) } label: { Image(systemName: "arrow.down.circle") }
                    .buttonStyle(.plain).help("下载单曲").disabled(!online.canStartCatalogDownload(song))
                Menu {
                    if let entry = song.catalogSong(index: index, region: page.region), playable(song) {
                        Button("下一首播放") {
                            library.playNext(entry, api: online.api, allowFullPlayback: online.session.state == "authenticated")
                        }
                        Button("添加到播放队列") {
                            library.appendToQueue(entry, api: online.api, allowFullPlayback: online.session.state == "authenticated")
                        }
                    }
                    if let url = song.link { Link("在 Apple Music 打开", destination: url) }
                } label: { Image(systemName: "ellipsis") }
                .menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize()
            }
        }.padding(.horizontal, 10).frame(height: 57)
            .background(Color.primary.opacity(index.isMultiple(of: 2) ? 0.045 : 0), in: RoundedRectangle(cornerRadius: 8))
    }
}
