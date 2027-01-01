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
                }.buttonStyle(.plain).help(item.title).browseHint(item, region: library.storefront)
            }
        }.padding(.vertical, 4)
    }
}

struct CatalogDetailView: View {
    let destination: CatalogDestination
    @ObservedObject var reader: CatalogReader
    @ObservedObject var library: Library
    @ObservedObject var player: Player
    @ObservedObject var online: Online
    @EnvironmentObject private var settings: PreferencesStore
    @State private var expanded = false
    @State private var releaseRequest: Task<Void, Never>?
    @State private var releaseIssue = ""
    @State private var info = false
    @State private var selectingTracks = false
    @FocusState private var focusedTrack: Int?
    @State private var hoveredTrack: Int?
    @State private var selectedTracks = Set<Int>()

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
                        if let id = page.resource.artistId,
                           CatalogKind.artists.accepts(id), destination.kind == .albums || destination.kind == .songs {
                            RelatedAlbums(artistID: id, item: page.resource, region: destination.region,
                                          api: online.api, library: library).id(online.catalogRefresh)
                        }
                    }.padding(.bottom, 18)
                }
                .rememberScroll("detail/" + destination.kind.rawValue + "/" + destination.region + "/" + destination.id,
                                in: library.scrollMemory)
                .overlay(alignment: .topTrailing) {
                    if online.smokeActionMenu == destination.kind {
                        smokeActionPanel(page)
                            .padding(.top, 6).padding(.trailing, 8)
                    }
                }
            } else if reader.target == destination && !reader.issue.isEmpty && !reader.loading {
                retry
            } else {
                progress
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .task(id: destination) { await reader.load(destination, api: online.api) }
        .onDisappear { releaseRequest?.cancel(); releaseRequest = nil }
        .background {
            if online.downloadDraft == nil && library.transportPanel == nil && !library.compactSearch {
                Button("返回上一级") {
                    if selectingTracks { selectingTracks = false; selectedTracks.removeAll() }
                    else if info { info = false }
                    else { library.navigate(true) }
                }.keyboardShortcut(.cancelAction).opacity(0).frame(width: 0, height: 0)
                    .accessibilityHidden(true)
            }
        }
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
        Task { await reader.load(destination, api: online.api, more: more, refresh: !more) }
    }

    private var authenticated: Bool { online.session.state == "authenticated" }
    private var preferredQuality: String {
        DownloadChoice.nativeQualities.first(where: { online.catalogQualityAvailable($0.id) })?.id ?? settings.saved.quality
    }

    private func canPlay(_ item: CatalogItem) -> Bool {
        CatalogActionPolicy.canPlay(item, sessionState: online.session.state)
    }

    private func playHelp(_ item: CatalogItem) -> String {
        if canPlay(item) { return CatalogActionPolicy.canPlayFull(item, sessionState: online.session.state) ? "播放完整歌曲" : "播放公开试听" }
        if CatalogActionPolicy.canPlayFull(item, sessionState: "authenticated") { return "请先登录后播放完整歌曲" }
        if !(item.unavailableReason ?? "").isEmpty { return "此歌曲在当前地区不可用" }
        return "此歌曲没有可用的播放资源"
    }

    private func play(_ items: [CatalogItem], at index: Int? = nil, shuffled: Bool = false) {
        library.playCatalog(items, startingAt: index, region: destination.region, api: online.api,
                            allowFullPlayback: authenticated, shuffled: shuffled)
    }

    private func song(_ item: CatalogItem, index: Int = 0) -> Song? {
        item.catalogSong(index: index, region: destination.region)
    }

    private func queueNext(_ item: CatalogItem, index: Int = 0) {
        guard let song = song(item, index: index), canPlay(item) else { return }
        library.playNext(song, api: online.api, allowFullPlayback: authenticated)
    }

    private func addToQueue(_ item: CatalogItem, index: Int = 0) {
        guard let song = song(item, index: index), canPlay(item) else { return }
        library.appendToQueue(song, api: online.api, allowFullPlayback: authenticated)
    }

    private func isCurrent(_ item: CatalogItem) -> Bool {
        library.hasSelection && library.current.catalogID == item.id &&
            (library.current.authorizedTrack?.region ?? library.current.catalogRegion) == destination.region
    }

    private func wholeDownload(_ item: CatalogItem) {
        guard let draft = CatalogDownloadDraft.whole(item) else { return }
        online.presentDownload(draft)
    }

    private func singleDownload(_ item: CatalogItem, index: Int) {
        guard let target = CatalogDownloadTarget(item: item, key: "\(destination.id)-\(index)-\(item.id)") else { return }
        online.presentDownload(CatalogDownloadDraft(heading: "下载单曲", detail: item.title, targets: [target]))
    }

    private func downloadHelp(_ item: CatalogItem) -> String {
        if online.canStartCatalogDownload(item) { return "选择音质和已有文件策略" }
        return online.catalogDownloadIssue(for: item, quality: preferredQuality) ?? "此内容不可下载"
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
        if item.audioVariants?.contains(where: { $0 == "dolby-atmos" || $0 == "atmos" }) == true { parts.append("Dolby Atmos") }
        if item.contentRating == "explicit" { parts.append("E") }
        return parts.joined(separator: " · ")
    }

    private func metadata(_ page: CatalogPage) -> some View {
        let item = page.resource
        let duration = page.tracks.reduce(0) { $0 + ($1.duration ?? 0) }
        var parts = [String]()
        if let album = item.albumTitle, !album.isEmpty && destination.kind == .songs { parts.append(album) }
        if let date = item.releaseDate, date.count >= 10 { parts.append(String(date.prefix(10))) }
        if [.albums, .playlists].contains(destination.kind), page.next == nil, duration >= 60000 {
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
                releaseActions(page)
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

    private func releaseActions(_ page: CatalogPage) -> some View {
        let item = page.resource
        let playable = page.tracks.contains(where: canPlay)
        let downloadable = online.canStartCatalogDownload(item)
        let downloadLabel = destination.kind == .albums ? "下载整张专辑" :
            (destination.kind == .playlists ? "下载整个歌单" : "下载歌曲")
        return HStack(spacing: 10) {
            if destination.kind != .videos {
                Button { play(page.tracks) } label: {
                    Label("播放", systemImage: "play.fill").font(.system(size: 15, weight: .semibold))
                        .padding(.horizontal, 10)
                }.buttonStyle(.borderedProminent).tint(Color.rose)
                    .disabled(!playable).help(playable ? "按原顺序播放" : "暂无可用播放资源")
                Button { play(page.tracks, shuffled: true) } label: { Image(systemName: "shuffle") }
                    .buttonStyle(.plain).font(.system(size: 17, weight: .semibold)).frame(width: 30, height: 30)
                    .disabled(!playable).help("随机播放").accessibilityLabel("随机播放")
            }
            Button { wholeDownload(item) } label: { Image(systemName: "arrow.down.circle") }
                .buttonStyle(.plain).font(.system(size: 18, weight: .medium)).frame(width: 30, height: 30)
                .disabled(!downloadable).help(downloadHelp(item))
                .accessibilityLabel(downloadLabel)
            if let url = item.link {
                Link(destination: url) { Label("Apple Music", systemImage: "arrow.up.right") }
                    .buttonStyle(.bordered).tint(.white)
            }
            Button { info.toggle() } label: { Image(systemName: "info.circle").font(.system(size: 18)) }
                .buttonStyle(.plain).help("作品信息").popover(isPresented: $info) { infoPopover(item, page: page) }
            collectionMenu(page)
        }.controlSize(.large).padding(.top, 7)
    }

    private func infoPopover(_ item: CatalogItem, page: CatalogPage) -> some View {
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

    private func collectionMenu(_ page: CatalogPage) -> some View {
        let item = page.resource
        let playable = page.tracks.contains(where: canPlay)
        let downloadable = page.tracks.contains(where: { $0.downloadable == true && $0.link != nil }) &&
            online.canStartCatalogDownload(item)
        let collection = destination.kind == .albums || destination.kind == .playlists
        let downloadLabel = destination.kind == .albums ? "下载整张专辑…" :
            (destination.kind == .playlists ? "下载整个歌单…" : "下载歌曲…")
        return Menu {
            Button { play(page.tracks) } label: { Label("按顺序播放", systemImage: "play.fill") }
                .disabled(!playable)
            Button { play(page.tracks, shuffled: true) } label: { Label("随机播放", systemImage: "shuffle") }
                .disabled(!playable)
            Divider()
            Button { wholeDownload(item) } label: {
                Label(downloadLabel, systemImage: "arrow.down.circle")
            }.disabled(!downloadable)
            if collection {
                Button { selectingTracks = true; selectedTracks.removeAll() } label: {
                    Label("选择曲目…", systemImage: "checklist")
                }.disabled(!downloadable)
            }
            if let url = item.link {
                Divider()
                Link(destination: url) { Label("在 Apple Music 打开", systemImage: "arrow.up.right.square") }
            }
        } label: {
            Image(systemName: "ellipsis").font(.system(size: 17, weight: .semibold))
                .frame(width: 30, height: 30).contentShape(Rectangle())
        }.menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize()
            .help("更多操作").accessibilityLabel("详情页操作菜单")
    }

    @ViewBuilder private func credits(_ item: CatalogItem) -> some View {
        let refs = (item.artists ?? []).filter { CatalogKind.artists.accepts($0.id) }
        if !refs.isEmpty {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 12) {
                    ForEach(refs) { ref in
                        Button(ref.name.isEmpty ? item.artist : ref.name) { library.openCatalog(.artists, id: ref.id) }
                            .browseHint(CatalogDestination(kind: .artists, id: ref.id, region: destination.region))
                    }
                }.buttonStyle(.plain).font(.system(size: 18, weight: .medium))
                    .foregroundStyle(Color.accentHighlight)
            }.fixedSize(horizontal: false, vertical: true)
        } else if let id = item.artistId, CatalogKind.artists.accepts(id) {
            Button(item.relatedArtist ?? item.artist) { library.openCatalog(.artists, id: id) }
                .browseHint(CatalogDestination(kind: .artists, id: id, region: destination.region))
                .buttonStyle(.plain).font(.system(size: 18, weight: .medium)).foregroundStyle(Color.accentHighlight)
        } else if !item.artist.isEmpty {
            Text(item.artist).font(.system(size: 18, weight: .medium)).lineLimit(1)
        }
    }

    private func tracks(_ page: CatalogPage) -> some View {
        let list = page.tracks
        let playlist = destination.kind == .playlists
        let multiDisc = list.contains { ($0.discNumber ?? 1) > 1 }
        return LazyVStack(spacing: 0) {
            if selectingTracks { selectionBar(page) }
            ForEach(Array(list.enumerated()), id: \.offset) { index, song in
                if !playlist && multiDisc && (index == 0 || list[index - 1].discNumber != song.discNumber) {
                    Text("光盘 \(song.discNumber ?? 1)").font(.system(size: 17, weight: .semibold))
                        .frame(maxWidth: .infinity, alignment: .leading).padding(.vertical, 10)
                }
                row(song, index: index, list: list, cover: playlist, releaseArtist: page.resource.artist)
            }
        }
    }

    private func selectionBar(_ page: CatalogPage) -> some View {
        let allowed = page.tracks.indices.filter { isDownloadable(page.tracks[$0]) }
        let ready = allowed.contains { online.canStartCatalogDownload(page.tracks[$0]) }
        return HStack(spacing: 10) {
            Text(selectedTracks.count >= 100 ? "已选 100 首（上限）" : "已选 \(selectedTracks.count) 首")
                .font(.system(size: 13, weight: .semibold))
            Spacer()
            Button(allowed.count > 100 ? "全选前 100 首" : "全选") { selectedTracks.formUnion(allowed.prefix(100)) }
                .disabled(allowed.isEmpty)
            Button("取消选择") { selectingTracks = false; selectedTracks.removeAll() }
            Button("下载已选…") { downloadSelected(page) }
                .buttonStyle(.borderedProminent).tint(Color.rose)
                .disabled(selectedTracks.isEmpty || !ready)
        }.controlSize(.small).padding(.horizontal, 9).padding(.vertical, 6)
            .background(Color.rose.opacity(0.08), in: RoundedRectangle(cornerRadius: 8))
            .padding(.bottom, 4)
    }

    private func isDownloadable(_ item: CatalogItem) -> Bool {
        item.downloadable == true && item.link != nil && ["songs", "albums", "playlists"].contains(item.type)
    }

    private func downloadSelected(_ page: CatalogPage) {
        let targets = selectedTracks.sorted().compactMap { index -> CatalogDownloadTarget? in
            guard page.tracks.indices.contains(index), isDownloadable(page.tracks[index]) else { return nil }
            let item = page.tracks[index]
            return CatalogDownloadTarget(item: item, key: "\(destination.id)-\(index)-\(item.id)")
        }
        guard !targets.isEmpty else { return }
        online.presentDownload(CatalogDownloadDraft(heading: "下载所选曲目",
                                                    detail: "\(page.resource.title) · \(targets.count) 首", targets: targets))
        selectingTracks = false
        selectedTracks.removeAll()
    }

    private func row(_ song: CatalogItem, index: Int, list: [CatalogItem], cover: Bool, releaseArtist: String = "") -> some View {
        let active = isCurrent(song)
        let number = cover ? index + 1 : song.trackNumber ?? index + 1
        let playable = canPlay(song)
        let downloadable = isDownloadable(song)
        let chosen = selectedTracks.contains(index)
        let rowEnabled = selectingTracks ? downloadable : playable
        return HStack(spacing: 8) {
            Button {
                if selectingTracks {
                    guard downloadable else { return }
                    if selectedTracks.contains(index) { selectedTracks.remove(index) }
                    else if selectedTracks.count < 100 { selectedTracks.insert(index) }
                } else if active {
                    library.toggle()
                } else {
                    play(list, at: index)
                }
            } label: {
                HStack(spacing: 12) {
                    Group {
                        if selectingTracks {
                            Image(systemName: chosen ? "checkmark.circle.fill" : "circle")
                                .foregroundStyle(chosen ? Color.rose : Color.secondary)
                        } else if active {
                            Image(systemName: "waveform").foregroundStyle(Color.rose)
                        } else {
                            if hoveredTrack == index && playable { Image(systemName: "play.fill").foregroundStyle(Color.rose) }
                            else { Text("\(number)").monospacedDigit().foregroundStyle(.secondary) }
                        }
                    }.frame(width: 30)
                    if cover {
                        Artwork(url: song.image).frame(width: 38, height: 38).clipShape(RoundedRectangle(cornerRadius: 6))
                    }
                    VStack(alignment: .leading, spacing: 3) {
                        Text(song.title).font(.system(size: 16, weight: .medium))
                            .foregroundStyle(active ? Color.rose : .primary)
                        if CatalogPage.showsArtist(kind: destination.kind, release: releaseArtist, track: song.artist) {
                            Text(song.artist).font(.system(size: 14)).foregroundStyle(.secondary)
                        }
                    }.lineLimit(1).frame(maxWidth: .infinity, alignment: .leading)
                    if let duration = song.duration {
                        Text(clockText(Double(duration) / 1000)).monospacedDigit().foregroundStyle(.secondary)
                    }
                    if !selectingTracks {
                        Image(systemName: active && player.playing ? "pause.fill" : "play.fill")
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(playable ? Color.rose : Color.secondary).frame(width: 24)
                    }
                }.contentShape(Rectangle())
            }.buttonStyle(.plain).disabled(!rowEnabled)
                .help(selectingTracks ? (downloadable ? "选择或取消" : "此曲目不可下载") : playHelp(song))
            if !selectingTracks {
                HStack(spacing: 8) {
                    if destination.kind != .songs && song.kind == .songs {
                        Button { library.openCatalog(.songs, id: song.id) } label: {
                            Image(systemName: "info.circle").font(.system(size: 15))
                                .frame(width: 24, height: 30).contentShape(Rectangle())
                        }.buttonStyle(.plain).foregroundStyle(.secondary).help("查看单曲详情").accessibilityLabel("查看 " + song.title + " 详情")
                            .browseHint(song, region: destination.region)
                    }
                    Button { singleDownload(song, index: index) } label: {
                        Image(systemName: "arrow.down.circle").font(.system(size: 17))
                            .frame(width: 28, height: 30).contentShape(Rectangle())
                    }.buttonStyle(.plain).foregroundStyle(online.canStartCatalogDownload(song) ? Color.rose : Color.secondary)
                        .disabled(!online.canStartCatalogDownload(song)).help(downloadHelp(song))
                        .accessibilityLabel("下载 \(song.title)")
                    trackMenu(song, index: index, list: list)
                }.opacity(hoveredTrack == index || focusedTrack == index || active || online.smokeActionMenu != nil ? 1 : 0)
            }
        }
        .padding(.horizontal, 9).frame(height: cover ? 54 : 44)
        .background(Color.primary.opacity(hoveredTrack == index ? 0.085 : index.isMultiple(of: 2) ? 0.04 : 0),
                    in: RoundedRectangle(cornerRadius: 8))
        .focused($focusedTrack, equals: index)
        .onHover { inside in
            if inside { hoveredTrack = index } else if hoveredTrack == index { hoveredTrack = nil }
        }
    }

    private func trackMenu(_ song: CatalogItem, index: Int, list: [CatalogItem]) -> some View {
        let playable = canPlay(song), downloadable = online.canStartCatalogDownload(song)
        return Menu {
            Button { play(list, at: index) } label: { Label("播放", systemImage: "play.fill") }.disabled(!playable)
            Button { queueNext(song, index: index) } label: { Label("下一首播放", systemImage: "forward.end") }.disabled(!playable)
            Button { addToQueue(song, index: index) } label: { Label("添加到播放队列", systemImage: "text.badge.plus") }.disabled(!playable)
            Divider()
            Button { singleDownload(song, index: index) } label: { Label("下载…", systemImage: "arrow.down.circle") }
                .disabled(!downloadable)
            if let url = song.link {
                Divider()
                Link(destination: url) { Label("在 Apple Music 打开", systemImage: "arrow.up.right.square") }
            }
        } label: {
            Image(systemName: "ellipsis").frame(width: 26, height: 30).contentShape(Rectangle())
        }.menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize().foregroundStyle(.secondary)
            .help("单曲操作").accessibilityLabel("\(song.title) 操作菜单")
    }

    @ViewBuilder private func artist(_ page: CatalogPage) -> some View {
        let item = page.resource
        HStack(spacing: 22) {
            Artwork(url: item.image).frame(width: 110, height: 110).clipShape(Circle())
                .shadow(color: .black.opacity(0.14), radius: 8, y: 4)
            VStack(alignment: .leading, spacing: 10) {
                Text(item.title).font(.system(size: 32, weight: .bold)).lineLimit(2)
                artistActions(page)
                if !releaseIssue.isEmpty { Text(releaseIssue).foregroundStyle(.secondary) }
            }
            Spacer()
        }.padding(18).background(.primary.opacity(0.045), in: RoundedRectangle(cornerRadius: 16))

        if page.latest != nil || !page.hits.isEmpty {
            HStack(alignment: .top, spacing: 25) {
                if let latest = page.latest {
                    VStack(alignment: .leading, spacing: 9) {
                        Text("最新发布").font(.system(size: 20, weight: .bold))
                        Button { library.openCatalog(.albums, id: latest.id) } label: {
                            VStack(alignment: .leading, spacing: 7) {
                                Artwork(url: latest.image).frame(width: 168, height: 168)
                                    .overlay { MotionCover(region: destination.region, songID: latest.id,
                                                           hoverOnly: true, kind: .albums) }
                                    .clipShape(RoundedRectangle(cornerRadius: 10))
                                Text(latest.title).font(.system(size: 15, weight: .medium)).lineLimit(2)
                                let metadata = [latest.releaseDate.map { String($0.prefix(10)) },
                                                latest.trackCount.map { "\($0) 首" }].compactMap { $0 }
                                if !metadata.isEmpty {
                                    Text(metadata.joined(separator: " · ")).foregroundStyle(.secondary).lineLimit(1)
                                }
                            }.frame(width: 168, alignment: .leading)
                        }.buttonStyle(.plain).help(latest.title).browseHint(latest, region: destination.region)
                        Button { wholeDownload(latest) } label: { Label("下载专辑", systemImage: "arrow.down.circle") }
                            .buttonStyle(.plain).foregroundStyle(online.canStartCatalogDownload(latest) ? Color.rose : Color.secondary)
                            .disabled(!online.canStartCatalogDownload(latest)).help(downloadHelp(latest))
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

    private func playLatest(_ album: CatalogDestination) {
        let current = library.current
        releaseIssue = ""
        releaseRequest = Task {
            defer { if !Task.isCancelled { releaseRequest = nil } }
            do {
                let reply = try await online.api.catalogDetail(album)
                guard !Task.isCancelled, current == library.current,
                      library.location.detail == destination, reader.page?.latest?.id == album.id else { return }
                let tracks = try CatalogPage(album, reply).tracks
                guard tracks.contains(where: canPlay) else {
                    releaseIssue = "最新专辑暂无可播放的歌曲"
                    return
                }
                play(tracks)
            } catch {
                if !Task.isCancelled { releaseIssue = "暂时无法加载最新专辑，请重试" }
            }
        }
    }

    private func artistActions(_ page: CatalogPage) -> some View {
        let playable = page.hits.contains(where: canPlay)
        let downloadable = page.hits.contains { isDownloadable($0) } &&
            page.hits.contains { online.canStartCatalogDownload($0) }
        return HStack(spacing: 10) {
            if let album = page.fallbackAlbum(hasPlayableHit: playable) {
                Button { playLatest(album) } label: {
                    Label(releaseRequest == nil ? "播放最新专辑" : "加载中…", systemImage: "play.fill")
                }.buttonStyle(.borderedProminent).disabled(releaseRequest != nil)
            } else if !page.hits.isEmpty {
                Button { play(page.hits) } label: { Label("播放热门歌曲", systemImage: "play.fill") }
                    .buttonStyle(.borderedProminent).disabled(!playable)
                    .help(playable ? "播放热门歌曲" : "请先登录或检查播放权限")
            }
            if !page.hits.isEmpty {
                Button { play(page.hits, shuffled: true) } label: { Image(systemName: "shuffle") }
                    .buttonStyle(.plain).font(.system(size: 17, weight: .semibold)).frame(width: 30, height: 30)
                    .disabled(!playable).help("随机播放热门歌曲").accessibilityLabel("随机播放热门歌曲")
                Button { downloadHits(page) } label: { Image(systemName: "arrow.down.circle") }
                    .buttonStyle(.plain).font(.system(size: 18)).frame(width: 30, height: 30)
                    .disabled(!downloadable).help(downloadable ? "下载热门歌曲" : "当前无法下载热门歌曲")
                    .accessibilityLabel("下载热门歌曲")
            }
            if let url = page.resource.link {
                Link(destination: url) { Label("Apple Music", systemImage: "arrow.up.right") }
            }
            artistMenu(page)
        }.controlSize(.large)
    }

    private func artistMenu(_ page: CatalogPage) -> some View {
        let playable = page.hits.contains(where: canPlay)
        let downloadable = page.hits.contains { isDownloadable($0) } && page.hits.contains { online.canStartCatalogDownload($0) }
        return Menu {
            Button { play(page.hits) } label: { Label("播放热门歌曲", systemImage: "play.fill") }.disabled(!playable)
            Button { play(page.hits, shuffled: true) } label: { Label("随机播放", systemImage: "shuffle") }.disabled(!playable)
            Divider()
            Button { downloadHits(page) } label: { Label("下载热门歌曲…", systemImage: "arrow.down.circle") }.disabled(!downloadable)
            if let url = page.resource.link {
                Divider()
                Link(destination: url) { Label("在 Apple Music 打开", systemImage: "arrow.up.right.square") }
            }
        } label: {
            Image(systemName: "ellipsis").font(.system(size: 17, weight: .semibold)).frame(width: 30, height: 30)
        }.menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize().help("歌手页操作菜单")
            .accessibilityLabel("歌手页操作菜单")
    }

    private func downloadHits(_ page: CatalogPage) {
        let targets = page.hits.enumerated().compactMap { index, item -> CatalogDownloadTarget? in
            guard isDownloadable(item) else { return nil }
            return CatalogDownloadTarget(item: item, key: "artist-\(destination.id)-\(index)-\(item.id)")
        }
        guard !targets.isEmpty else { return }
        online.presentDownload(CatalogDownloadDraft(heading: "下载热门歌曲",
                                                    detail: "\(page.resource.title) · \(targets.count) 首", targets: targets))
    }

    private func smokeActionPanel(_ page: CatalogPage) -> some View {
        let item = page.resource
        let playable = destination.kind == .artists ? page.hits.contains(where: canPlay) : page.tracks.contains(where: canPlay)
        let downloadable = destination.kind == .artists
            ? page.hits.contains(where: isDownloadable) && page.hits.contains(where: { online.canStartCatalogDownload($0) })
            : online.canStartCatalogDownload(item)
        return VStack(alignment: .leading, spacing: 2) {
            if destination.kind == .artists {
                smokeMenuButton("播放热门歌曲", "play.fill", disabled: !playable) { play(page.hits) }
                smokeMenuButton("随机播放", "shuffle", disabled: !playable) { play(page.hits, shuffled: true) }
                Divider().padding(.vertical, 3)
                smokeMenuButton("下载热门歌曲…", "arrow.down.circle", disabled: !downloadable) { downloadHits(page) }
            } else {
                let album = destination.kind == .albums
                smokeMenuButton("按顺序播放", "play.fill", disabled: !playable) { play(page.tracks) }
                smokeMenuButton("随机播放", "shuffle", disabled: !playable) { play(page.tracks, shuffled: true) }
                Divider().padding(.vertical, 3)
                smokeMenuButton(album ? "下载整张专辑…" : "下载整个歌单…", "arrow.down.circle", disabled: !downloadable) {
                    wholeDownload(item)
                }
                smokeMenuButton("选择曲目…", "checklist", disabled: !downloadable) {
                    selectingTracks = true; selectedTracks.removeAll()
                }
            }
            if let url = item.link {
                Divider().padding(.vertical, 3)
                Link(destination: url) {
                    Label("在 Apple Music 打开", systemImage: "arrow.up.right.square")
                        .font(.system(size: 13)).frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, 8).frame(height: 28)
                }.buttonStyle(.plain)
            }
        }
        .padding(5).frame(width: 232)
        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 9))
        .overlay(RoundedRectangle(cornerRadius: 9).stroke(Color.primary.opacity(0.14)))
        .shadow(color: .black.opacity(0.24), radius: 12, y: 5)
        .accessibilityElement(children: .contain).accessibilityLabel("展开的操作菜单")
    }

    private func smokeMenuButton(_ title: String, _ symbol: String, disabled: Bool,
                                 action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Label(title, systemImage: symbol).font(.system(size: 13))
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 8).frame(height: 28).contentShape(Rectangle())
        }.buttonStyle(.plain).disabled(disabled)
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
                             layout: "related", region: region, library: library)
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
