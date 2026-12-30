import AppKit
import SwiftUI

struct OnlinePage: View {
    @ObservedObject var online: Online
    @ObservedObject var library: Library
    @ObservedObject var player: Player

    var body: some View {
        VStack(alignment: .leading, spacing: 20) {
            HStack {
                Text(library.page.rawValue).font(.system(size: 26, weight: .bold))
                Spacer()
                if library.page != .account {
                    Button { library.page = .account } label: {
                        Label(online.session.state == "authenticated" ? "已登录" : "账号",
                              systemImage: "person.crop.circle").foregroundStyle(.secondary)
                    }.buttonStyle(.plain)
                }
            }
            switch library.page {
            case .account: AccountView(online: online)
            case .search: SearchView(online: online, library: library, player: player)
            case .downloads: QueueView(online: online)
            default: EmptyView()
            }
        }
        .padding(.horizontal, 32).padding(.top, 26)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }
}

struct Artwork: View {
    let url: URL?
    var body: some View {
        AsyncImage(url: url) { phase in
            if let image = phase.image {
                image.resizable().scaledToFill()
            } else {
                ZStack {
                    LinearGradient(colors: [Color(rgb: 0x503871), Color(rgb: 0xe55c7a)],
                                   startPoint: .topLeading, endPoint: .bottomTrailing)
                    Image(systemName: "music.note").foregroundStyle(.white)
                }
            }
        }.clipped()
    }
}

private struct SearchView: View {
    @ObservedObject var online: Online
    @ObservedObject var library: Library
    @ObservedObject var player: Player
    private let suggestions = ["Clair de lune", "巴赫", "夜曲", "钢琴"]

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 12) {
                HStack(spacing: 8) {
                    Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
                    TextField("歌曲、歌手或专辑", text: $online.term)
                        .textFieldStyle(.plain).onSubmit { online.search() }
                    if !online.term.isEmpty {
                        Button { online.term = ""; online.clearSearch() } label: {
                            Image(systemName: "xmark.circle.fill").foregroundStyle(.secondary)
                        }.buttonStyle(.plain)
                    }
                }.padding(.horizontal, 13).frame(height: 36)
                    .background(.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: 9))
                Picker("地区", selection: $online.region) {
                    Text("美国").tag("us")
                    Text("中国大陆").tag("cn")
                    Text("中国香港").tag("hk")
                    Text("日本").tag("jp")
                    Text("英国").tag("gb")
                }.labelsHidden().frame(width: 110)
                    .onChange(of: online.region) { _, _ in online.clearSearch() }
                Button("搜索") { online.search() }
                    .controlSize(.large).buttonStyle(.borderedProminent)
                    .disabled(online.term.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
            if online.searched.isEmpty {
                suggestionsView
            } else {
                HStack {
                    Text("“\(online.searched)”").font(.headline).lineLimit(1)
                    if !online.songs.isEmpty { Text("\(online.songs.count) 首").foregroundStyle(.secondary) }
                    if online.searching { ProgressView().controlSize(.small) }
                    Spacer()
                    Text("点击试听片段，完整歌曲在 Apple Music 中打开")
                        .font(.caption).foregroundStyle(.secondary)
                }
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
        VStack(alignment: .leading, spacing: 14) {
            Text("试试搜索").font(.headline)
            LazyVGrid(columns: [GridItem(.flexible()), GridItem(.flexible())], spacing: 12) {
                ForEach(Array(suggestions.enumerated()), id: \.offset) { i, term in
                    Button {
                        online.term = term
                        online.search()
                    } label: {
                        ZStack(alignment: .leading) {
                            Landscape(index: i, wide: true)
                            Text(term).font(.system(size: 20, weight: .bold))
                                .foregroundStyle(.white).padding(.leading, 18)
                        }.frame(height: 103).clipShape(RoundedRectangle(cornerRadius: 10))
                    }.buttonStyle(.plain)
                }
            }
        }.padding(.top, 7)
    }

    private func result(_ item: CatalogItem, _ index: Int) -> some View {
        let active = item.clip == library.current.id
        return HStack(spacing: 12) {
            Artwork(url: item.image).frame(width: 44, height: 44).clipShape(RoundedRectangle(cornerRadius: 6))
            VStack(alignment: .leading, spacing: 5) {
                Text(item.title).font(.system(size: 14, weight: .medium))
                    .foregroundStyle(active ? Color.rose : Color.primary)
                Text(item.artist).font(.callout).foregroundStyle(.secondary)
            }.lineLimit(1).frame(maxWidth: .infinity, alignment: .leading)
            Text(item.albumTitle ?? "").foregroundStyle(.secondary).lineLimit(1)
                .frame(maxWidth: .infinity, alignment: .leading)
            Text(item.duration.map { clockText(Double($0) / 1000) } ?? "—")
                .font(.callout.monospacedDigit()).foregroundStyle(.secondary).frame(width: 45)
            Button {
                if active { library.toggle() }
                else if let song = item.previewSong(index: index) {
                    let clips = online.songs.enumerated().compactMap { $0.element.previewSong(index: $0.offset) }
                    library.select(song, list: clips)
                }
            } label: {
                let pause = active && player.playing
                Label(pause ? "暂停" : "试听", systemImage: pause ? "pause.fill" : "play.fill")
                    .font(.callout).frame(width: 54)
            }.buttonStyle(.bordered).disabled(item.clip == nil)
            Button {
                if let url = item.link { NSWorkspace.shared.open(url) }
            } label: {
                Image(systemName: "arrow.up.right.square").font(.system(size: 15))
            }.buttonStyle(.plain).help("在 Apple Music 中打开").disabled(item.link == nil)
        }.frame(height: 62).padding(.horizontal, 8)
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
                    Text("全部 \(online.jobs.count)").tag(0)
                    Text("进行中").tag(1)
                    Text("已结束").tag(2)
                }.labelsHidden().pickerStyle(.segmented).frame(width: 255)
                Spacer()
                Button { Task { await online.refresh() } } label: {
                    Label("刷新", systemImage: "arrow.clockwise")
                }.disabled(online.refreshing)
            }
            Divider()
            if !online.jobError.isEmpty {
                Label(online.jobError, systemImage: "exclamationmark.triangle").foregroundStyle(.orange)
            }
            if entries.isEmpty {
                if online.jobsRead {
                    ContentUnavailableView("暂无下载任务", systemImage: "arrow.down.circle",
                        description: Text("这里显示本次本地服务会话中的任务。"))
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
                                    Text("\(entry.quality.uppercased())   ·   \(entry.label)   ·   已处理 \(entry.done) / \(entry.total)")
                                        .font(.caption).foregroundStyle(.secondary)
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
            Label("最近 50 条任务，每 5 秒自动刷新", systemImage: "clock")
                .font(.callout).foregroundStyle(.secondary).padding(.bottom, 22)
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
