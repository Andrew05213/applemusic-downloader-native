import SwiftUI

struct PersonalMixShelf: View {
    let shelf: FeedShelf
    let region: String
    @ObservedObject var online: Online
    @ObservedObject var library: Library
    @State private var position: String?
    @State private var pending: String?
    @State private var request: Task<Void, Never>?
    @State private var issue = ""
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var index: Int { shelf.items.firstIndex { $0.id == position } ?? 0 }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 15) {
                Text(shelf.title).font(.system(size: 21, weight: .bold))
                Spacer()
                if shelf.items.count > 2 {
                    Button { move(-1) } label: { Image(systemName: "chevron.left") }
                        .help("向左滚动").disabled(index == 0)
                    Button { move(1) } label: { Image(systemName: "chevron.right") }
                        .help("向右滚动").disabled(index >= shelf.items.count - 2)
                }
            }.buttonStyle(.plain).padding(.trailing, 7)
            ScrollView(.horizontal, showsIndicators: false) {
                LazyHStack(spacing: 16) {
                    ForEach(shelf.items) { item in
                        card(item).containerRelativeFrame(.horizontal, count: 2, spacing: 16).id(item.id)
                    }
                }.scrollTargetLayout()
            }
            .scrollTargetBehavior(.viewAligned)
            .scrollPosition(id: $position, anchor: .leading)
            .frame(height: 166)
            .onAppear { position = online.home.mixPositions[shelf.id] }
            .onChange(of: position) { _, id in
                if let id { online.home.mixPositions[shelf.id] = id }
            }
            if !issue.isEmpty { Text(issue).foregroundStyle(.secondary) }
        }
        .onDisappear { request?.cancel(); pending = nil }
    }

    private func move(_ direction: Int) {
        let next = min(shelf.items.count - 1, max(0, index + direction))
        withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.22)) { position = shelf.items[next].id }
    }

    private func card(_ item: CatalogItem) -> some View {
        ZStack(alignment: .bottomTrailing) {
            Button { library.openCatalog(.playlists, id: item.id, region: region) } label: {
                HStack(spacing: 14) {
                    Artwork(url: item.image, cache: false)
                        .frame(width: 118, height: 118)
                        .clipShape(RoundedRectangle(cornerRadius: 10))
                        .shadow(color: .black.opacity(0.24), radius: 9, y: 3)
                    VStack(alignment: .leading, spacing: 7) {
                        Text(item.title).font(.system(size: 21, weight: .bold)).lineLimit(2)
                        Text(item.description ?? (item.artist.isEmpty ? "Apple Music 为你精选" : item.artist))
                            .font(.system(size: 15)).foregroundStyle(.white.opacity(0.85)).lineLimit(2)
                        Spacer(minLength: 29)
                    }.frame(maxWidth: .infinity, alignment: .leading).padding(.vertical, 4)
                }.padding(16).frame(maxWidth: .infinity, maxHeight: .infinity).contentShape(Rectangle())
            }.buttonStyle(.plain).foregroundStyle(.white).help("查看 " + item.title).browseHint(item, region: region)
            Button { playMix(item) } label: {
                if pending == item.id { ProgressView().controlSize(.small).frame(width: 32, height: 32) }
                else { Image(systemName: "play.fill").frame(width: 32, height: 32) }
            }.buttonStyle(.plain).foregroundStyle(.white).background(.white.opacity(0.22), in: Circle())
                .padding(14).help("播放 " + item.title)
        }
        .background {
            Artwork(url: item.image, cache: false).blur(radius: 32).saturation(1.6)
                .overlay(LinearGradient(colors: [.black.opacity(0.16), .black.opacity(0.63)],
                                        startPoint: .leading, endPoint: .trailing))
                .background(Color(rgb: 0x3c304d))
        }.clipShape(RoundedRectangle(cornerRadius: 15))
    }

    private func playMix(_ item: CatalogItem) {
        request?.cancel()
        pending = item.id
        issue = ""
        let previous = library.current
        request = Task {
            defer { if !Task.isCancelled { pending = nil } }
            do {
                let target = CatalogDestination(kind: .playlists, id: item.id, region: region)
                let result = try await online.api.catalogDetail(target, cached: false)
                guard !Task.isCancelled, library.current == previous else { return }
                let tracks = try CatalogPage(target, result).tracks
                let full = online.session.state == "authenticated"
                guard tracks.contains(where: { CatalogActionPolicy.canPlay($0, sessionState: online.session.state) }) else {
                    issue = "暂无可播放的歌曲"; return
                }
                library.playCatalog(tracks, region: region, api: online.api, allowFullPlayback: full)
            } catch {
                if !Task.isCancelled { issue = "暂时无法播放，请稍后重试" }
            }
        }
    }
}
