import AppKit
import SwiftUI

struct OnlinePage: View {
    @ObservedObject var online: Online
    @ObservedObject var library: Library
    @ObservedObject var player: Player

    var body: some View {
        VStack(alignment: .leading, spacing: 20) {
            if library.location.detail == nil && library.page != .account && !(library.page == .downloads && online.selectedJobID != nil) {
                HStack(spacing: 12) {
                    if library.page == .search && !online.searched.isEmpty {
                        Text(online.searched).lineLimit(1).help(online.searched)
                        if online.searching { ProgressView().controlSize(.small) }
                    } else {
                        Text(library.page.rawValue)
                    }
                    Spacer()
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
            case .search:
                if let destination = library.location.detail {
                    CatalogDetailView(destination: destination, reader: online.reader,
                                      library: library, player: player, api: online.api)
                        .id(destination)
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
    }
}

struct Artwork: View {
    let url: URL?
    @State private var thumbnail: NSImage?

    var body: some View {
        ZStack {
            LinearGradient(colors: [Color(rgb: 0x503871), Color(rgb: 0xe55c7a)],
                           startPoint: .topLeading, endPoint: .bottomTrailing)
            if let thumbnail { Image(nsImage: thumbnail).resizable().scaledToFill() }
            else { Image(systemName: "music.note").foregroundStyle(.white) }
        }.clipped().task(id: url) {
            thumbnail = nil
            guard let url, let data = try? await BrowseCache.image(url), !Task.isCancelled else { return }
            thumbnail = NSImage(data: data)
        }
    }
}

private struct SearchView: View {
    @ObservedObject var online: Online
    @ObservedObject var library: Library
    @ObservedObject var player: Player
    private let suggestions = ["Clair de lune", "巴赫", "夜曲", "钢琴"]

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            if !library.sidebar {
                TextField("搜索音乐", text: $library.searchTerm).textFieldStyle(.roundedBorder)
                    .onSubmit { online.term = library.searchTerm; online.search() }
            }
            if online.searched.isEmpty {
                suggestionsView
            } else {
                Picker("搜索分类", selection: Binding(get: { online.scope }, set: { kind in
                    online.term = online.searched
                    online.search(kind: kind)
                })) {
                    ForEach(CatalogKind.allCases, id: \.self) { kind in Text(kind.title).tag(kind) }
                }.pickerStyle(.segmented).controlSize(.large).labelsHidden().fixedSize()
                if !online.searchError.isEmpty {
                    Label(online.searchError, systemImage: "exclamationmark.circle")
                        .foregroundStyle(.secondary)
                }
                if online.matches.isEmpty && !online.searching {
                    if online.searchError.isEmpty {
                        ContentUnavailableView("没有匹配的\(online.scope.title)", systemImage: "magnifyingglass",
                                               description: Text("尝试其他搜索词或切换地区。"))
                    } else { suggestionsView }
                } else {
                    ScrollView {
                        LazyVStack(spacing: 0) {
                            if online.scope == .songs {
                                ForEach(Array(online.songs.enumerated()), id: \.element.id) { index, item in
                                    result(item, index)
                                }
                            } else {
                                CatalogGrid(items: online.matches, kind: online.scope, library: library)
                            }
                            if online.more != nil {
                                Button("载入更多") { online.search(next: true) }
                                    .padding(.vertical, 12).disabled(online.searching)
                            }
                        }
                    }.id(online.scope.rawValue + online.searched)
                }
            }
        }.frame(maxHeight: .infinity, alignment: .top)
    }

    private var suggestionsView: some View {
        LazyVGrid(columns: [GridItem(.flexible()), GridItem(.flexible())], spacing: 12) {
            ForEach(Array(suggestions.enumerated()), id: \.offset) { i, term in
                Button {
                    library.searchTerm = term
                    online.term = term
                    online.search()
                } label: {
                    ZStack(alignment: .leading) {
                        Landscape(index: i, wide: true)
                        Text(term).font(.system(size: 20, weight: .bold))
                            .foregroundStyle(.white).padding(.leading, 18)
                    }.frame(height: 125).clipShape(RoundedRectangle(cornerRadius: 10))
                }.buttonStyle(.plain)
            }
        }.padding(.top, 7)
    }

    private func result(_ item: CatalogItem, _ index: Int) -> some View {
        let active = item.clip == library.current.id
        return HStack(spacing: 12) {
            Artwork(url: item.image).frame(width: 44, height: 44)
                .overlay { MotionCover(region: online.region, songID: item.id, hoverOnly: true) }
                .clipShape(RoundedRectangle(cornerRadius: 6))
            VStack(alignment: .leading, spacing: 5) {
                Text(item.title).font(.system(size: 16, weight: .medium))
                    .foregroundStyle(active ? Color.rose : Color.primary)
                Text(item.artist).font(.system(size: 14)).foregroundStyle(.secondary)
            }.lineLimit(1).frame(maxWidth: .infinity, alignment: .leading)
                .help([item.title, item.artist, item.albumTitle ?? ""].filter { !$0.isEmpty }.joined(separator: " · "))
                .accessibilityHint(Text(item.albumTitle ?? ""))
            Text(item.duration.map { clockText(Double($0) / 1000) } ?? "—")
                .font(.system(size: 14).monospacedDigit()).foregroundStyle(.secondary).frame(width: 58)
            Button {
                if active { library.toggle() }
                else if let song = item.previewSong(index: index) {
                    let clips = online.songs.enumerated().compactMap { $0.element.previewSong(index: $0.offset) }
                    library.select(song, list: clips)
                }
            } label: {
                let pause = active && player.playing
                Label(pause ? "暂停" : "试听", systemImage: pause ? "pause.fill" : "play.fill")
                    .labelStyle(.iconOnly).foregroundStyle(Color.rose)
                    .frame(width: 34, height: 34).contentShape(Rectangle())
            }.buttonStyle(.plain).disabled(item.clip == nil)
                .help(active && player.playing ? "暂停" : "试听片段")
            Button {
                if let url = item.link { NSWorkspace.shared.open(url) }
            } label: {
                Image(systemName: "arrow.up.right.square").font(.system(size: 15))
            }.buttonStyle(.plain).help("在 Apple Music 中打开").disabled(item.link == nil)
        }.frame(height: 68).padding(.horizontal, 8)
            .background(active ? Color.rose.opacity(0.075) : .clear, in: RoundedRectangle(cornerRadius: 8))
            .overlay(alignment: .bottom) { Divider() }
    }
}

private struct QueueView: View {
    @ObservedObject var online: Online
    @EnvironmentObject private var settings: PreferencesStore
    @State private var filter = 0
    @State private var target: QueueEntry?
    @State private var urlText = ""
    @State private var quality = "alac"
    @State private var existingPolicy = "skip"
    @State private var notice = ""
    @State private var noticeIsError = false
    private var entries: [QueueEntry] {
        online.jobs.filter { filter == 0 || (filter == 1 ? $0.active : !$0.active) }
    }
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
            if let job = online.selectedJob {
                DownloadDetailView(online: online, initial: job)
            } else {
                queueList
            }
        }
        .onAppear {
            if DownloadChoice.qualities.contains(where: { $0.id == settings.saved.quality }) {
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
            creator
            Divider()
            HStack {
                Picker("任务", selection: $filter) {
                    Text("全部").tag(0)
                    Text("进行中").tag(1)
                    Text("已结束").tag(2)
                }.labelsHidden().pickerStyle(.segmented).controlSize(.large).frame(width: 255)
                Spacer()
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
                    .help("刷新最近 50 条任务，每秒自动更新")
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
        let progress = entry.progress(at: now)
        let progressText: String
        if progress.known {
            progressText = progress.percent + "%"
        } else {
            progressText = "\(entry.label) · \(entry.done)/\(entry.total)"
        }
        let barValue = progress.known ? progress.value : Double(progress.done)
        let barColor: Color = entry.active ? .rose : .green
        let speedText = entry.realtimeSpeed(at: now) ?? "—"
        let phaseText = entry.phaseLabel(at: now)
        return HStack(spacing: 12) {
            Button { online.openJob(entry) } label: {
                HStack(spacing: 12) {
                    Image(systemName: entry.active ? "arrow.down.circle" : "music.note")
                        .font(.title2).foregroundStyle(entry.active ? Color.rose : Color.secondary)
                    VStack(alignment: .leading, spacing: 5) {
                        HStack(spacing: 6) {
                            Text(entry.heading).font(.system(size: 14, weight: .medium)).lineLimit(1)
                            Spacer(minLength: 4)
                            Text(progressText)
                                .font(.system(size: 12)).monospacedDigit().foregroundStyle(.secondary)
                        }
                        Text("\(entry.qualityLabel) · \(entry.policyLabel)")
                            .font(.system(size: 12)).foregroundStyle(.secondary).lineLimit(1)
                        if progress.total > 0 {
                            ProgressView(value: barValue, total: Double(progress.total)).tint(barColor)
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
            if entry.canCancel {
                Button("取消任务") { target = entry }
                    .controlSize(.small).disabled(online.cancelling != nil || online.refreshing)
            }
        }.padding(.vertical, 8)
    }

    private var creator: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .firstTextBaseline) {
                Text("新建下载任务").font(.system(size: 18, weight: .semibold))
                Spacer()
                Text("最多 100 个链接").font(.system(size: 12)).foregroundStyle(.secondary)
            }
            HStack(alignment: .top, spacing: 14) {
                VStack(alignment: .leading, spacing: 5) {
                    Text("Apple Music 链接").font(.system(size: 12, weight: .medium))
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
                    Text("支持单曲、专辑和歌单；个人资料库歌单需要 Media-User-Token。多个链接请每行填写一个。")
                        .font(.system(size: 11.5)).foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                VStack(alignment: .leading, spacing: 7) {
                    option("音质") {
                        Picker("音质", selection: $quality) {
                            ForEach(DownloadChoice.qualities) { choice in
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
                notice = "已将 \(count) 个链接加入下载队列。"
                noticeIsError = false
            } catch {
                notice = "创建任务失败：" + ((error as? ProbeError)?.message ?? "请稍后重试")
                noticeIsError = true
            }
        }
    }
}
