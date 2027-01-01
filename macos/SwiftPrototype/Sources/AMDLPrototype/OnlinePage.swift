import AppKit
import SwiftUI

struct OnlinePage: View {
    @ObservedObject var online: Online
    @ObservedObject var library: Library
    @ObservedObject var player: Player
    @EnvironmentObject private var settings: PreferencesStore

    var body: some View {
        VStack(alignment: .leading, spacing: 20) {
            if library.location.detail == nil && library.location.playlistID == nil && library.page != .account && !(library.page == .downloads && online.selectedJobID != nil) {
                HStack(spacing: 12) {
                    if library.page == .search && !online.searched.isEmpty {
                        Text(online.searched).lineLimit(1).help(online.searched)
                        if online.searching { ProgressView().controlSize(.small) }
                    } else {
                        Text(library.page.rawValue)
                    }
                    Spacer()
                    if library.page == .playlists {
                        PlaylistRefresh(online: online, library: library, store: online.playlists)
                    }
                    if [.home, .discover, .search].contains(library.page) {
                        Button {
                            if library.page == .search {
                                online.term = online.searched
                                online.search(kind: online.scope, refresh: true)
                            } else {
                                let feed = library.page == .home ? online.home : online.discovery
                                if let key = feed.key { Task { await feed.load(key, api: online.api, refresh: true) } }
                            }
                        } label: {
                            Image(systemName: "arrow.clockwise").font(.system(size: 16, weight: .medium))
                        }.buttonStyle(.plain).help("刷新当前目录").keyboardShortcut("r", modifiers: .command)
                    }
                    if !library.sidebar {
                        Button { library.page = .account } label: {
                            Label("账号与服务", systemImage: "person.crop.circle")
                                .labelStyle(.iconOnly).font(.system(size: 21)).foregroundStyle(.secondary)
                        }.buttonStyle(.plain).help("账号与服务")
                    }
                }.font(.system(size: 28, weight: .bold))
            }
            switch library.page {
            case .account: AccountView(online: online)
            case .home, .discover, .search, .playlists:
                if let destination = library.location.detail {
                    CatalogDetailView(destination: destination, reader: online.reader,
                                      library: library, player: player, online: online)
                        .id(destination)
                } else if library.page == .playlists {
                    PlaylistLibraryView(online: online, library: library, store: online.playlists, player: player)
                } else if library.page != .search {
                    FeedView(source: library.page == .home ? .home : .discover,
                             feed: library.page == .home ? online.home : online.discovery,
                             online: online, library: library)
                } else {
                    SearchView(online: online, library: library, player: player)
                }
            case .downloads: QueueView(online: online)
            default: EmptyView()
            }
        }
        .font(.system(size: 15))
        .padding(.horizontal, 26).padding(.top, 15)
        .onAppear {
            online.region = library.storefront
            if library.page == .search && library.location.detail == nil && !library.searchTerm.isEmpty && online.searched.isEmpty {
                online.term = library.searchTerm
                online.search()
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .task { await online.loadCapabilities() }
        .sheet(item: $online.downloadDraft) { draft in
            CatalogDownloadSheet(draft: draft, online: online, settings: settings)
        }
    }
}

struct Artwork: View {
    let url: URL?
    var cache = true
    @State private var thumbnail: NSImage?
    @Environment(\.accessibilityReduceMotion) private var reduced

    var body: some View {
        ZStack {
            LinearGradient(colors: [Color(rgb: 0x503871), Color(rgb: 0xe55c7a)],
                           startPoint: .topLeading, endPoint: .bottomTrailing)
            if let thumbnail { Image(nsImage: thumbnail).resizable().scaledToFill() }
            else { Image(systemName: "music.note").foregroundStyle(.white) }
        }.clipped().task(id: url) {
            thumbnail = nil
            guard let url, let data = try? await BrowseCache.image(url, cache: cache), !Task.isCancelled else { return }
            withAnimation(reduced ? nil : .easeOut(duration: 0.14)) { thumbnail = NSImage(data: data) }
        }
    }
}

private struct SearchView: View {
    @FocusState private var focused: Bool
    @ObservedObject var online: Online
    @ObservedObject var library: Library
    @ObservedObject var player: Player

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            if !library.sidebar {
                TextField("搜索音乐", text: $library.searchTerm).textFieldStyle(.roundedBorder)
                    .focused($focused)
                    .onChange(of: library.searchFocus, initial: true) { _, value in if value > 0 { focused = true } }
                    .onSubmit { online.term = library.searchTerm; online.search() }
            }
            Picker("搜索分类", selection: Binding(get: { online.scope }, set: { online.selectScope($0) })) {
                Text("综合").tag(Optional<CatalogKind>.none)
                ForEach(CatalogKind.allCases, id: \.self) { kind in Text(kind.title).tag(Optional(kind)) }
            }.pickerStyle(.segmented).controlSize(.large).labelsHidden().fixedSize()
            if !online.searchError.isEmpty {
                HStack {
                    Text(online.searchError).foregroundStyle(.secondary)
                    Button("重试") {
                        online.term = online.searched
                        online.search(next: online.more != nil, kind: online.scope, refresh: true)
                    }
                }
            }
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    if let kind = online.scope {
                        if online.matches.isEmpty { empty }
                        else if kind == .songs { songs }
                        else { CatalogGrid(items: online.matches, kind: kind, library: library) }
                        if online.more != nil {
                            Button("载入更多") { online.search(next: true) }
                                .frame(maxWidth: .infinity).padding(.vertical, 12).disabled(online.searching)
                        }
                    } else {
                        combined
                    }
                }.padding(.bottom, 12)
            }.rememberScroll("search/" + online.region + "/" + (online.scope?.rawValue ?? "all") + "/" + online.searched, in: library.scrollMemory)
                .id((online.scope?.rawValue ?? "all") + online.searched)
        }.frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }

    @ViewBuilder private var empty: some View {
        if !online.searching && online.searchError.isEmpty {
            ContentUnavailableView(online.searched.isEmpty ? "搜索音乐" : "没有匹配的结果",
                                   systemImage: "magnifyingglass")
        }
    }

    private var songs: some View {
        ForEach(Array(online.songs.enumerated()), id: \.element.id) { index, item in result(item, index) }
    }

    @ViewBuilder private var combined: some View {
        let index = online.results
        if index.order.isEmpty && index.best.isEmpty { empty }
        if !index.best.isEmpty {
            Text("最佳结果").font(.system(size: 21, weight: .bold)).padding(.bottom, 10)
            LazyVGrid(columns: [GridItem(.flexible()), GridItem(.flexible())], spacing: 9) {
                ForEach(index.best, id: \.catalogKey) { item in
                    if let kind = item.kind {
                        Button { library.openCatalog(kind, id: item.id) } label: {
                            HStack(spacing: 12) {
                                Artwork(url: item.image).frame(width: 54, height: 54)
                                    .clipShape(RoundedRectangle(cornerRadius: kind == .artists ? 27 : 7))
                                VStack(alignment: .leading, spacing: 4) {
                                    Text(item.title).font(.system(size: 16, weight: .semibold))
                                    Text(kind.title + (kind == .artists || item.artist.isEmpty ? "" : " · " + item.artist))
                                        .foregroundStyle(.secondary)
                                }.lineLimit(1).frame(maxWidth: .infinity, alignment: .leading)
                            }.padding(8).background(Color.primary.opacity(0.048), in: RoundedRectangle(cornerRadius: 11))
                        }.buttonStyle(.plain).help(item.title).browseHint(item, region: online.region)
                    }
                }
            }.padding(.bottom, 20)
        }
        ForEach(index.order, id: \.self) { kind in
            if kind == .songs {
                HStack {
                    Text(kind.title).font(.system(size: 21, weight: .bold))
                    Spacer()
                    Button("显示全部") { online.selectScope(kind) }.buttonStyle(.plain).foregroundStyle(Color.rose)
                }
                ForEach(Array(online.songs.prefix(5).enumerated()), id: \.element.id) { i, item in result(item, i) }
                Color.clear.frame(height: 20)
            } else {
                CatalogShelf(items: index.groups[kind] ?? [], title: kind.title, layout: "shelf",
                             region: library.storefront, library: library,
                             showAll: { online.selectScope(kind) }).padding(.bottom, 20)
            }
        }
    }

    private func result(_ item: CatalogItem, _ index: Int) -> some View {
        let active = library.hasSelection && library.current.catalogID == item.id &&
            (library.current.authorizedTrack?.region ?? library.current.catalogRegion) == online.region
        let playable = CatalogActionPolicy.canPlay(item, sessionState: online.session.state)
        let downloadable = online.canStartCatalogDownload(item)
        let quality = DownloadChoice.nativeQualities.first(where: { online.catalogQualityAvailable($0.id) })?.id ?? "alac"
        let downloadHint = downloadable ? "下载 \(item.title)" :
            (online.catalogDownloadIssue(for: item, quality: quality) ?? "此内容不可下载")
        return HStack(spacing: 12) {
            Button { library.openCatalog(.songs, id: item.id) } label: {
                HStack(spacing: 12) {
                    Artwork(url: item.image).frame(width: 44, height: 44)
                        .overlay { MotionCover(region: online.region, songID: item.id, hoverOnly: true) }
                        .clipShape(RoundedRectangle(cornerRadius: 6))
                    VStack(alignment: .leading, spacing: 5) {
                        Text(item.title).font(.system(size: 16, weight: .medium))
                            .foregroundStyle(active ? Color.rose : Color.primary)
                        Text(item.artist).font(.system(size: 14)).foregroundStyle(.secondary)
                    }.lineLimit(1).frame(maxWidth: .infinity, alignment: .leading)
                }.contentShape(Rectangle())
            }.buttonStyle(.plain).help("查看 " + item.title + " 详情").browseHint(item, region: online.region)
            Text(item.duration.map { clockText(Double($0) / 1000) } ?? "—")
                .font(.system(size: 14).monospacedDigit()).foregroundStyle(.secondary).frame(width: 58)
            Button {
                if active { library.toggle() }
                else {
                    library.playCatalog(online.songs, startingAt: index, region: online.region, api: online.api,
                                        allowFullPlayback: online.session.state == "authenticated")
                }
            } label: {
                let pause = active && player.playing
                Label(pause ? "暂停" : "播放", systemImage: pause ? "pause.fill" : "play.fill")
                    .labelStyle(.iconOnly).foregroundStyle(playable ? Color.rose : Color.secondary)
                    .frame(width: 34, height: 34).contentShape(Rectangle())
            }.buttonStyle(.plain).disabled(!playable)
                .help(active && player.playing ? "暂停" :
                        (online.session.state == "authenticated" ? "播放完整歌曲" : "播放公开试听"))
            Button { openDownload(item, index: index) } label: {
                Image(systemName: "arrow.down.circle").font(.system(size: 15))
                    .frame(width: 28, height: 34).contentShape(Rectangle())
            }.buttonStyle(.plain).disabled(!downloadable).help(downloadHint)
                .accessibilityLabel("下载 \(item.title)")
            Menu {
                Button {
                    library.playCatalog(online.songs, startingAt: index, region: online.region, api: online.api,
                                        allowFullPlayback: online.session.state == "authenticated")
                } label: { Label("播放", systemImage: "play.fill") }.disabled(!playable)
                if let song = item.catalogSong(index: index, region: online.region) {
                    Button { library.playNext(song, api: online.api, allowFullPlayback: online.session.state == "authenticated") } label: {
                        Label("下一首播放", systemImage: "forward.end")
                    }.disabled(!playable)
                    Button { library.appendToQueue(song, api: online.api, allowFullPlayback: online.session.state == "authenticated") } label: {
                        Label("添加到播放队列", systemImage: "text.badge.plus")
                    }.disabled(!playable)
                }
                Divider()
                Button { openDownload(item, index: index) } label: { Label("下载…", systemImage: "arrow.down.circle") }
                    .disabled(!downloadable)
                if let url = item.link {
                    Divider()
                    Link(destination: url) { Label("在 Apple Music 打开", systemImage: "arrow.up.right.square") }
                }
            } label: {
                Image(systemName: "ellipsis").frame(width: 24, height: 34).contentShape(Rectangle())
            }.menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize().foregroundStyle(.secondary)
                .help("单曲操作")
        }.frame(height: 68).padding(.horizontal, 8)
            .background(active ? Color.rose.opacity(0.075) : .clear, in: RoundedRectangle(cornerRadius: 8))
            .overlay(alignment: .bottom) { Divider() }
    }

    private func openDownload(_ item: CatalogItem, index: Int) {
        guard let target = CatalogDownloadTarget(item: item, key: "search-\(online.region)-\(index)-\(item.id)") else { return }
        online.presentDownload(CatalogDownloadDraft(heading: "下载单曲", detail: item.title, targets: [target]))
    }
}

private struct QueueView: View {
    @ObservedObject var online: Online
    @EnvironmentObject private var settings: PreferencesStore
    @State private var creatorChoice: Bool?
    private var creatingVisible: Binding<Bool> {
        Binding(get: {
            creatorChoice ?? (online.jobs.isEmpty && online.page.filter == .all && online.page.offset == 0)
        }, set: { creatorChoice = $0 })
    }
    @State private var target: QueueEntry?
    @State private var urlText = ""
    @State private var quality = "alac"
    @State private var existingPolicy = "skip"
    @State private var notice = ""
    @State private var noticeIsError = false
    private var entries: [QueueEntry] { online.jobs }
    private var now: Int64 { Int64(Date().timeIntervalSince1970 * 1000) }
    private var request: CreateJobRequest {
        CreateJobRequest(urlText: urlText, quality: quality, existingPolicy: existingPolicy)
    }
    private var canSubmit: Bool {
        request.validationMessage == nil && online.creationIssue(for: quality) == nil &&
            !online.creating && !online.refreshing && online.cancelling == nil
    }
    private var statusText: String {
        if !notice.isEmpty { return notice }
        if online.creating { return "正在提交下载任务…" }
        if request.urls.isEmpty {
            return online.creationIssue(for: quality) ?? "输入 Apple Music 链接后即可加入队列"
        }
        if let issue = request.validationMessage { return issue }
        if let issue = online.creationIssue(for: quality) { return issue }
        return "已就绪，可加入下载队列"
    }
    private var statusIsError: Bool {
        if !notice.isEmpty { return noticeIsError }
        if let issue = request.validationMessage { return !request.urls.isEmpty && issue != "" }
        return online.creationIssue(for: quality) != nil
    }
    private var statusIsReady: Bool {
        notice.isEmpty && !online.creating && request.validationMessage == nil &&
            online.creationIssue(for: quality) == nil
    }

    var body: some View {
        Group {
            if !online.jobNotice.isEmpty { Text(online.jobNotice).foregroundStyle(.secondary).lineLimit(2) }
            if let job = online.selectedJob {
                DownloadDetailView(online: online, initial: job)
            } else {
                queueList
            }
        }
        .onAppear {
            if DownloadChoice.nativeQualities.contains(where: { $0.id == settings.saved.quality }) {
                quality = settings.saved.quality
            }
            if DownloadChoice.policies.contains(where: { $0.id == settings.saved.existing }) {
                existingPolicy = settings.saved.existing
            }
        }
        .task(id: online.selectedJobID) {
            await online.loadCapabilities()
            while !Task.isCancelled {
                await online.refresh()
                do { try await Task.sleep(nanoseconds: 1_000_000_000) } catch { return }
            }
        }
        .confirmationDialog("确定取消此下载任务？", isPresented: Binding(
            get: { target != nil }, set: { if !$0 { target = nil } }
        ), presenting: target) { job in
            Button("取消任务", role: .destructive) { Task { await online.cancel(job) } }
            Button("保留任务", role: .cancel) {}
        } message: { job in Text(job.title ?? "当前任务") }
    }

    private var queueList: some View {
        VStack(alignment: .leading, spacing: 12) {
            DisclosureGroup(isExpanded: creatingVisible) {
                creator
            } label: {
                Label("新建下载任务", systemImage: "plus.circle").font(.system(size: 17, weight: .semibold))
            }
            Divider()
            HStack {
                HistoryControls(online: online)
                if online.refreshing { ProgressView().controlSize(.small) }
                Button {
                    Task {
                        await online.loadCapabilities()
                        await online.refresh()
                    }
                } label: {
                    Label("刷新", systemImage: "arrow.clockwise").labelStyle(.iconOnly)
                        .frame(width: 32, height: 32).contentShape(Rectangle())
                }.buttonStyle(.plain).disabled(online.refreshing || online.creating)
                    .help("刷新当前页")
            }
            Divider()
            if !online.jobError.isEmpty {
                Label(online.jobError, systemImage: "exclamationmark.triangle").foregroundStyle(.orange)
            }
            if entries.isEmpty {
                if online.jobsRead {
                    ContentUnavailableView("暂无下载任务", systemImage: "arrow.down.circle")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if online.refreshing {
                    ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
                } else { Spacer() }
            } else {
                ScrollView {
                    LazyVStack {
                        ForEach(entries) { entry in
                            queueRow(entry)
                            Divider()
                        }
                    }
                }
            }
        }
    }

    private func queueRow(_ entry: QueueEntry) -> some View {
        let progress = online.progressHistory.progress(entry, at: now)
        let progressText: String
        if progress.known {
            progressText = entry.label + " · " + progress.percent + "%"
        } else {
            progressText = "\(entry.label) · \(entry.done)/\(entry.total)"
        }
        let barValue = progress.known ? progress.value : Double(progress.done)
        let barColor: Color = entry.active ? .rose : (entry.status == "succeeded" ? .green : .orange)
        let speedText = entry.realtimeSpeed(at: now) ?? "—"
        let phaseText = entry.phaseLabel(at: now)
        return HStack(spacing: 12) {
            Button { online.openJob(entry) } label: {
                HStack(spacing: 12) {
                    Image(systemName: entry.active ? "arrow.down.circle" : "music.note")
                        .font(.title2).foregroundStyle(entry.active ? Color.rose : Color.secondary)
                    VStack(alignment: .leading, spacing: 5) {
                        HStack(spacing: 6) {
                            Text(online.heading(entry)).font(.system(size: 14, weight: .medium)).lineLimit(1)
                            Spacer(minLength: 4)
                            Text(progressText)
                                .font(.system(size: 12)).monospacedDigit().foregroundStyle(.secondary)
                        }
                        Text("\(entry.qualityLabel) · \(entry.policyLabel)")
                            .font(.system(size: 12)).foregroundStyle(.secondary).lineLimit(1)
                        if progress.known && progress.total > 0 {
                            ProgressView(value: barValue, total: Double(progress.total)).tint(barColor)
                        } else if entry.active {
                            ProgressView().progressViewStyle(.linear).tint(barColor)
                        }
                    }.frame(maxWidth: .infinity, alignment: .leading)
                    if entry.active {
                        VStack(alignment: .trailing, spacing: 2) {
                            Text(speedText).font(.system(size: 12, weight: .semibold)).monospacedDigit()
                            Text(phaseText).font(.system(size: 11)).foregroundStyle(.secondary).lineLimit(1)
                        }.frame(width: 82, alignment: .trailing)
                    }
                    Image(systemName: "chevron.right").font(.system(size: 11, weight: .semibold)).foregroundStyle(.tertiary)
                }.contentShape(Rectangle())
            }.buttonStyle(.plain).help("查看任务详情、实时速度和曲目明细")
            JobCommands(online: online, job: entry)
            if entry.canCancel {
                Button("取消任务") { target = entry }
                    .controlSize(.small).disabled(online.cancelling != nil || online.refreshing)
            }
        }.padding(.vertical, 8)
    }

    private var creator: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .top, spacing: 14) {
                VStack(alignment: .leading, spacing: 5) {
                    Text("每行一个 Apple Music 链接，最多 100 个").font(.system(size: 13, weight: .medium))
                        .foregroundStyle(.secondary)
                    ZStack(alignment: .topLeading) {
                        if urlText.isEmpty {
                            Text(verbatim: "https://music.apple.com/cn/album/…")
                                .font(.system(size: 13)).foregroundStyle(.secondary)
                                .padding(.leading, 9).padding(.top, 7).allowsHitTesting(false)
                        }
                        TextEditor(text: $urlText)
                            .font(.system(size: 13)).autocorrectionDisabled()
                            .accessibilityLabel("Apple Music 链接")
                            .scrollContentBackground(.hidden)
                            .padding(.horizontal, 2).padding(.vertical, 1)
                    }
                    .frame(height: 68)
                    .background(Color.primary.opacity(0.045), in: RoundedRectangle(cornerRadius: 8))
                    .overlay(RoundedRectangle(cornerRadius: 8).stroke(Color.primary.opacity(0.09)))
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                VStack(alignment: .leading, spacing: 7) {
                    option("音质") {
                        Picker("音质", selection: $quality) {
                            ForEach(DownloadChoice.nativeQualities) { choice in
                                Text(choice.title + (online.creationIssue(for: choice.id) == nil ? "" : " · 暂不可用"))
                                    .tag(choice.id)
                                    .disabled(online.creationIssue(for: choice.id) != nil)
                            }
                        }.labelsHidden().pickerStyle(.menu).frame(maxWidth: .infinity, alignment: .leading)
                    }
                    option("已有文件") {
                        Picker("已有文件", selection: $existingPolicy) {
                            ForEach(DownloadChoice.policies) { choice in
                                Text(choice.title).tag(choice.id)
                            }
                        }.labelsHidden().pickerStyle(.menu).frame(maxWidth: .infinity, alignment: .leading)
                    }
                    Button { submit() } label: {
                        HStack(spacing: 6) {
                            if online.creating { ProgressView().controlSize(.small) }
                            else { Image(systemName: "plus") }
                            Text(online.creating ? "正在加入…" : "加入队列")
                        }.frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.borderedProminent).controlSize(.large).disabled(!canSubmit)
                    .help(canSubmit ? "将以上链接加入下载队列" : statusText)
                }.frame(width: 190)
            }
            HStack(spacing: 6) {
                if online.creating {
                    ProgressView().controlSize(.mini)
                } else {
                    Image(systemName: statusIsError ? "exclamationmark.circle" : statusIsReady ? "checkmark.circle.fill" : "info.circle")
                }
                Text(statusText).lineLimit(2).fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
            }
            .font(.system(size: 12))
            .foregroundStyle(statusIsError ? Color.orange : statusIsReady ? Color.green : Color.secondary)
            .frame(minHeight: 16, alignment: .leading)
        }
        .padding(13)
        .background(Color.primary.opacity(0.035), in: RoundedRectangle(cornerRadius: 13))
        .overlay(RoundedRectangle(cornerRadius: 13).stroke(Color.primary.opacity(0.065)))
        .onChange(of: urlText) { _, value in if !value.isEmpty { notice = "" } }
        .onChange(of: quality) { _, _ in notice = "" }
        .onChange(of: existingPolicy) { _, _ in notice = "" }
    }

    private func option<Content: View>(_ title: String, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(title).font(.system(size: 12, weight: .medium)).foregroundStyle(.secondary)
            content()
        }
    }

    private func submit() {
        let current = request
        if let issue = current.validationMessage ?? online.creationIssue(for: current.quality) {
            notice = issue
            noticeIsError = true
            return
        }
        guard !online.creating else { return }
        notice = ""
        noticeIsError = false
        Task {
            do {
                let count = try await online.create(current)
                urlText = ""
                creatorChoice = false
                online.jobNotice = "已将 \(count) 个链接加入下载队列。"
                noticeIsError = false
            } catch {
                notice = "创建任务失败：" + ((error as? ProbeError)?.message ?? "请稍后重试")
                noticeIsError = true
            }
        }
    }
}
