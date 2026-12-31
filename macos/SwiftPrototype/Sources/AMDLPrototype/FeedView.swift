import SwiftUI

struct FeedView: View {
    let source: FeedSource
    @ObservedObject var feed: CatalogFeed
    @ObservedObject var online: Online
    @ObservedObject var library: Library

    private var key: CatalogFeed.Key {
        .init(source: source, region: library.storefront,
              session: source == .home ? online.session.state + "/" + (online.session.region ?? "") : "")
    }

    var body: some View {
        Group {
            if feed.key != key || (!feed.ready && feed.errorText.isEmpty) {
                ProgressView()
            } else if feed.shelves.isEmpty && !feed.loading && feed.next == nil {
                ContentUnavailableView {
                    Label(feed.errorText.isEmpty ? "当前地区暂无内容" : "未能加载" + library.page.rawValue,
                          systemImage: "music.note.list")
                } description: {
                    if !feed.errorText.isEmpty { Text(feed.errorText) }
                } actions: {
                    Button("重新加载") { Task { await feed.load(key, api: online.api, refresh: true) } }
                }
            } else {
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 24) {
                        ForEach(feed.shelves) { shelf in
                            if !shelf.items.isEmpty {
                                if source == .home && shelf.layout == "mix" {
                                    PersonalMixShelf(shelf: shelf, region: feed.storefront, online: online, library: library)
                                } else {
                                    CatalogShelf(items: shelf.items, title: shelf.title, layout: shelf.layout,
                                                 region: feed.storefront, library: library)
                                }
                            }
                            if let offset = shelf.next, shelf.recommendation != nil {
                                Button("载入更多推荐") {
                                    Task { await feed.load(key, api: online.api, offset: offset, shelf: shelf.id) }
                                }.disabled(feed.loading)
                            }
                        }
                        if !feed.errorText.isEmpty {
                            HStack {
                                Text(feed.errorText)
                                Button("重试") { Task { await feed.retry(key, api: online.api) } }
                            }
                        } else if feed.loading {
                            ProgressView().frame(maxWidth: .infinity)
                        } else if let next = feed.next {
                            Button("载入更多") { Task { await feed.load(key, api: online.api, offset: next) } }
                                .frame(maxWidth: .infinity)
                        }
                    }.padding(.bottom, 18)
                }.rememberScroll("feed/" + source.rawValue + "/" + library.storefront, in: library.scrollMemory)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .task(id: key) { await feed.load(key, api: online.api) }
    }
}

struct CatalogShelf: View {
    let items: [CatalogItem]
    let title, layout, region: String
    @ObservedObject var library: Library
    var showAll: (() -> Void)? = nil
    @Environment(\.accessibilityReduceMotion) private var reduced
    @State private var position: Int? = 0

    private var tracks: Bool { layout == "tracks" }
    private var featured: Bool { layout == "featured" }
    private var strideCount: Int { tracks ? 3 : 1 }
    private var count: Int { (items.count + strideCount - 1) / strideCount }
    private var width: CGFloat { featured ? 344 : tracks ? 336 : 166 }

    var body: some View {
        VStack(alignment: .leading, spacing: 11) {
            HStack(spacing: 12) {
                Text(title).font(.system(size: 21, weight: .bold)).lineLimit(1)
                Spacer()
                if let showAll {
                    Button("显示全部", action: showAll).buttonStyle(.plain).foregroundStyle(Color.rose)
                }
                if count > (featured || tracks ? 2 : 4) {
                    Button { move(-1) } label: { Image(systemName: "chevron.left") }
                        .disabled((position ?? 0) == 0).help("向左滚动")
                    Button { move(1) } label: { Image(systemName: "chevron.right") }
                        .disabled((position ?? 0) >= count - 1).help("向右滚动")
                }
            }.buttonStyle(.plain).padding(.trailing, 6)
            ScrollView(.horizontal, showsIndicators: false) {
                LazyHStack(alignment: .top, spacing: 17) {
                    ForEach(0..<count, id: \.self) { column in
                        if tracks {
                            VStack(spacing: 0) {
                                ForEach(column * 3..<min(items.count, column * 3 + 3), id: \.self) { index in
                                    track(items[index], index)
                                }
                            }.frame(width: width).id(column)
                        } else {
                            card(items[column]).frame(width: width).id(column)
                        }
                    }
                }.scrollTargetLayout()
            }
            .scrollTargetBehavior(.viewAligned)
            .scrollPosition(id: $position, anchor: .leading)
            .frame(height: tracks ? CGFloat(min(3, items.count)) * 64 : featured ? 198 : 218, alignment: .top)
        }
    }

    private func move(_ direction: Int) {
        withAnimation(reduced ? nil : .easeInOut(duration: 0.23)) {
            position = min(count - 1, max(0, (position ?? 0) + direction))
        }
    }

    private func open(_ item: CatalogItem) {
        if let kind = item.kind { library.openCatalog(kind, id: item.id, region: region) }
    }

    private func track(_ item: CatalogItem, _ index: Int) -> some View {
        Button { open(item) } label: {
            HStack(spacing: 11) {
                Artwork(url: item.image).frame(width: 48, height: 48).clipShape(RoundedRectangle(cornerRadius: 7))
                Text("\(index + 1)").font(.system(size: 15, weight: .semibold)).monospacedDigit()
                    .foregroundStyle(.secondary)
                VStack(alignment: .leading, spacing: 3) {
                    Text(item.title).font(.system(size: 16, weight: .medium))
                    Text(item.artist).foregroundStyle(.secondary)
                }.lineLimit(1).frame(maxWidth: .infinity, alignment: .leading)
            }.frame(height: 64).contentShape(Rectangle())
        }.buttonStyle(.plain).help(item.title).browseHint(item, region: region)
    }

    private func card(_ item: CatalogItem) -> some View {
        Button { open(item) } label: {
            if featured {
                Artwork(url: item.image)
                    .frame(width: width, height: 198)
                    .overlay(LinearGradient(colors: [.clear, .black.opacity(0.12), .black.opacity(0.82)],
                                            startPoint: .top, endPoint: .bottom))
                    .overlay(alignment: .bottomLeading) {
                        VStack(alignment: .leading, spacing: 4) {
                            if let label = item.editorialLabel, !label.isEmpty {
                                Text(label).font(.system(size: 14, weight: .semibold))
                            }
                            Text(item.title).font(.system(size: 23, weight: .bold))
                            if !item.artist.isEmpty { Text(item.artist).font(.system(size: 16)) }
                        }.lineLimit(1).foregroundStyle(.white).padding(15)
                    }.clipShape(RoundedRectangle(cornerRadius: 13))
            } else {
                VStack(alignment: item.kind == .artists ? .center : .leading, spacing: 5) {
                    Artwork(url: item.image)
                        .frame(width: width, height: width)
                        .overlay {
                            if let kind = item.kind, kind == .albums || kind == .playlists {
                                MotionCover(region: region, songID: item.id, hoverOnly: true, kind: kind)
                            }
                        }
                        .clipShape(RoundedRectangle(cornerRadius: item.kind == .artists ? width / 2 : 10))
                    Text(item.title).font(.system(size: 16, weight: .medium))
                    if item.kind != .artists && !item.artist.isEmpty {
                        Text(item.artist).foregroundStyle(.secondary)
                    }
                }.lineLimit(1).contentShape(Rectangle())
            }
        }.buttonStyle(.plain).help(item.title).browseHint(item, region: region)
    }
}
