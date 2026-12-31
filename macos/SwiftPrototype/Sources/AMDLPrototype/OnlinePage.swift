import AppKit
import SwiftUI

struct OnlinePage: View {
    @ObservedObject var online: Online
    @ObservedObject var library: Library
    @ObservedObject var player: Player

    var body: some View {
        VStack(alignment: .leading, spacing: 20) {
            if library.page != .account {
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
            case .search: SearchView(online: online, library: library, player: player)
            case .downloads: QueueView(online: online)
            default: EmptyView()
            }
        }
        .font(.system(size: 15))
        .padding(.horizontal, 26).padding(.top, 15)
        .onAppear {
            online.region = library.storefront
            if library.page == .search && !library.searchTerm.isEmpty && online.searched.isEmpty {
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
                if !online.searchError.isEmpty {
                    Label(online.searchError, systemImage: "exclamationmark.circle")
                        .foregroundStyle(.secondary)
                }
                if online.songs.isEmpty && !online.searching {
                    if online.searchError.isEmpty {
                        ContentUnavailableView("没有匹配的歌曲", systemImage: "music.note",
                                               description: Text("尝试其他搜索词或切换地区。"))
                    } else { suggestionsView }
                } else {
                    ScrollView {
                        LazyVStack(spacing: 0) {
                            ForEach(Array(online.songs.enumerated()), id: \.element.id) { index, item in
                                result(item, index)
                            }
                            if online.more != nil {
                                Button("载入更多") { online.search(next: true) }
                                    .padding(.vertical, 12).disabled(online.searching)
                            }
                        }
                    }.id(online.searched)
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
    @State private var filter = 0
    @State private var target: QueueEntry?
    private var entries: [QueueEntry] {
        online.jobs.filter { filter == 0 || (filter == 1 ? $0.active : !$0.active) }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack {
                Picker("任务", selection: $filter) {
                    Text("全部").tag(0)
                    Text("进行中").tag(1)
                    Text("已结束").tag(2)
                }.labelsHidden().pickerStyle(.segmented).controlSize(.large).frame(width: 255)
                Spacer()
                Button { Task { await online.refresh() } } label: {
                    Label("刷新", systemImage: "arrow.clockwise").labelStyle(.iconOnly)
                        .frame(width: 32, height: 32).contentShape(Rectangle())
                }.buttonStyle(.plain).disabled(online.refreshing)
                    .help("刷新最近 50 条任务，每 5 秒自动更新")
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
                            HStack(spacing: 14) {
                                Image(systemName: entry.active ? "arrow.down.circle" : "music.note")
                                    .font(.title2).foregroundStyle(Color.rose)
                                VStack(alignment: .leading, spacing: 6) {
                                    Text(entry.title ?? "任务 " + String(entry.id.prefix(8))).lineLimit(1)
                                    Text("\(entry.quality.uppercased()) · \(entry.label) · \(entry.done)/\(entry.total)")
                                        .font(.system(size: 14)).foregroundStyle(.secondary)
                                    if entry.total > 0 {
                                        ProgressView(value: Double(min(entry.total, max(0, entry.done))),
                                                     total: Double(entry.total))
                                    }
                                }
                                Spacer()
                                if entry.canCancel {
                                    Button("取消任务") { target = entry }
                                        .disabled(online.cancelling != nil || online.refreshing)
                                }
                            }.padding(.vertical, 10)
                            Divider()
                        }
                    }
                }
            }
        }
        .task {
            while !Task.isCancelled {
                await online.refresh()
                do { try await Task.sleep(nanoseconds: 5_000_000_000) } catch { return }
            }
        }
        .confirmationDialog("确定取消此下载任务？", isPresented: Binding(
            get: { target != nil }, set: { if !$0 { target = nil } }
        ), presenting: target) { job in
            Button("取消任务", role: .destructive) { Task { await online.cancel(job) } }
            Button("保留任务", role: .cancel) {}
        } message: { job in Text(job.title ?? "当前任务") }
    }
}
