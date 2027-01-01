import SwiftUI

enum QueueFocus {
    static func neighbor(_ entries: [UUID], at index: Int) -> UUID? {
        guard !entries.isEmpty else { return nil }
        return entries[min(max(0, index), entries.count - 1)]
    }
}

struct QueueEditor: View {
    @ObservedObject var library: Library
    @ObservedObject var player: Player
    var floating = false
    @State private var hovered: UUID?
    @FocusState private var focusedEntry: UUID?
    @State private var destination: UUID?

    private func remove(_ id: UUID, at index: Int) {
        edit { library.removeEntry(id) }
        destination = QueueFocus.neighbor(library.order.entries.map(\.id), at: index)
    }

    private func promote(_ id: UUID) {
        edit { library.moveUpNext(id) }
        destination = id
    }
    @Environment(\.accessibilityReduceMotion) private var reduced
    private func edit(_ action: () -> Void) {
        withAnimation(reduced ? nil : .spring(duration: 0.32, bounce: 0.06)) { action() }
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 13) {
                Text("播放队列").font(.system(size: floating ? 19 : 28, weight: .bold))
                Text("\(library.order.entries.count)").foregroundStyle(.secondary).monospacedDigit()
                Spacer()
                Button("清空待播") {
                    edit { library.clearUpcoming() }
                    destination = library.order.currentID
                }
                    .foregroundStyle(Color.rose).disabled(!library.order.hasNext)
                    .help("保留当前及之前的曲目")
                if floating {
                    if !library.expanded {
                        Button {
                            library.transportPanel = nil
                            library.page = .queue
                        } label: { Image(systemName: "arrow.up.left.and.arrow.down.right") }
                            .help("展开队列")
                    }
                    Button { library.transportPanel = nil } label: {
                        Image(systemName: "xmark").frame(width: 21, height: 26)
                    }.help("关闭队列").keyboardShortcut(.escape, modifiers: [])
                }
            }.buttonStyle(.plain).font(.system(size: 14, weight: .medium))
                .padding(.horizontal, floating ? 16 : 0).padding(.vertical, 14)
            Divider()
            if library.order.entries.isEmpty {
                ContentUnavailableView("播放队列为空", systemImage: "music.note.list")
            } else {
                ScrollViewReader { scroll in
                    List {
                        ForEach(Array(library.order.entries.enumerated()), id: \.element.id) { index, entry in
                            row(entry, at: index)
                                .id(entry.id)
                                .listRowBackground(Color.clear)
                                .listRowInsets(EdgeInsets(top: 1, leading: 3, bottom: 1, trailing: 3))
                                .listRowSeparator(.hidden)
                        }.onMove { offsets, to in
                            let moved = offsets.first.map { library.order.entries[$0].id }
                            edit { library.reorder(offsets, to: to) }
                            destination = moved
                        }
                    }
                    .listStyle(.plain).scrollContentBackground(.hidden)
                    .onAppear {
                        if let id = library.order.currentID { scroll.scrollTo(id, anchor: .center) }
                    }
                    .task(id: destination) {
                        guard let id = destination else { return }
                        scroll.scrollTo(id, anchor: .center)
                        await Task.yield()
                        guard !Task.isCancelled else { return }
                        focusedEntry = id
                        destination = nil
                    }
                    .onChange(of: library.order.currentID) { _, id in
                        if let id { edit { scroll.scrollTo(id, anchor: .center) } }
                    }
                }.padding(.horizontal, floating ? 6 : 0).padding(.vertical, 6)
            }
        }
        .padding(.horizontal, floating ? 0 : 26)
    }

    private func row(_ entry: PlaybackOrder.Entry, at index: Int) -> some View {
        let song = entry.song
        let active = library.order.currentID == entry.id
        let canPromote = index > library.order.position + 1
        return HStack(spacing: 10) {
            Button { library.playEntry(entry.id) } label: {
                HStack(spacing: 10) {
                    Cover(song: song).frame(width: 39, height: 39)
                        .clipShape(RoundedRectangle(cornerRadius: 6))
                        .overlay {
                            if active || hovered == entry.id {
                                ZStack {
                                    RoundedRectangle(cornerRadius: 6).fill(.black.opacity(0.46))
                                    Image(systemName: active && player.playing ?
                                          (hovered == entry.id ? "pause.fill" : "waveform") : "play.fill")
                                        .foregroundStyle(.white)
                                }
                            }
                        }
                    VStack(alignment: .leading, spacing: 3) {
                        Text(song.title).font(.system(size: 15, weight: .semibold))
                            .foregroundStyle(active ? Color.rose : Color.primary)
                        Text(active ? song.transportCredit(mode: player.mode) : (song.artist ?? song.credit))
                            .font(.system(size: 14)).foregroundStyle(.secondary)
                    }.lineLimit(1).frame(maxWidth: .infinity, alignment: .leading)
                }.contentShape(Rectangle())
            }
            .focused($focusedEntry, equals: entry.id)
            .help(active ? "播放或暂停" : "播放 " + song.title)
            if !floating && song.duration > 0 {
                Text(clockText(song.duration)).monospacedDigit().foregroundStyle(.secondary)
            }
            if active {
                Text("当前").foregroundStyle(Color.rose).font(.system(size: 14, weight: .medium))
            } else {
                if canPromote {
                    Button { promote(entry.id) } label: {
                        Image(systemName: "arrow.up.to.line").frame(width: 25, height: 30)
                    }.help("下一首播放").accessibilityLabel("下一首播放 " + song.title)
                }
                Button { remove(entry.id, at: index) } label: {
                    Image(systemName: "minus.circle").frame(width: 24, height: 30)
                }.help("移除").accessibilityLabel("移除 " + song.title)
            }
        }.buttonStyle(.plain).font(.system(size: 15)).foregroundStyle(.secondary)
            .padding(.horizontal, 10).frame(height: 54)
            .background(active ? Color.rose.opacity(0.105) : Color.primary.opacity(hovered == entry.id ? 0.06 : 0),
                        in: RoundedRectangle(cornerRadius: 9))
            .onHover { inside in
                if inside { hovered = entry.id }
                else if hovered == entry.id { hovered = nil }
            }
            .contextMenu {
                Button(active ? "播放或暂停" : "播放") { library.playEntry(entry.id) }
                if canPromote { Button("下一首播放") { promote(entry.id) } }
                if !active { Button("从队列移除") { remove(entry.id, at: index) } }
            }
    }
}

struct TransportOverlay: View {
    @ObservedObject var library: Library
    @ObservedObject var player: Player

    var body: some View {
        if let panel = library.transportPanel {
            ZStack(alignment: .bottomTrailing) {
                Color.clear.contentShape(Rectangle()).onTapGesture { library.transportPanel = nil }
                Group {
                    if panel == .queue {
                        QueueEditor(library: library, player: player, floating: true)
                            .frame(width: 396, height: min(437, 77 + CGFloat(library.order.entries.count) * 60))
                    } else {
                        speedPicker.frame(width: 164)
                    }
                }
                .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 18))
                .overlay(RoundedRectangle(cornerRadius: 18).strokeBorder(.primary.opacity(0.1), lineWidth: 1))
                .shadow(color: .black.opacity(0.17), radius: 18, y: 7)
                .padding(.trailing, panel == .queue || library.expanded ? 21 : 75)
            }
            .padding(.bottom, library.expanded ? 46 : 84)
            .onExitCommand { library.transportPanel = nil }
        }
    }

    private var speedPicker: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text("播放速度").font(.system(size: 15, weight: .semibold))
                Spacer()
                Button { library.transportPanel = nil } label: { Image(systemName: "xmark") }
                    .buttonStyle(.plain).help("关闭").keyboardShortcut(.escape, modifiers: [])
            }.padding(.horizontal, 6)
            Divider()
            Picker("播放速度", selection: Binding(get: { player.speed }, set: { value in
                player.setSpeed(value)
                library.transportPanel = nil
            })) {
                ForEach(Player.speeds, id: \.self) { value in
                    Text(Player.rateLabel(value)).monospacedDigit().tag(value)
                }
            }.labelsHidden().pickerStyle(.radioGroup).controlSize(.large)
        }.padding(14)
    }
}
