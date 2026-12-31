import SwiftUI

enum TransportPanel { case queue, speed }

struct PlaybackOrder {
    struct Entry: Identifiable {
        let id = UUID()
        let song: Song
    }

    private(set) var entries: [Entry]
    private(set) var position: Int

    init(_ songs: [Song] = [], at index: Int = 0) {
        entries = songs.map { Entry(song: $0) }
        position = min(max(0, index), max(0, songs.count - 1))
    }

    var currentID: UUID? { entries.isEmpty ? nil : entries[position].id }
    var hasNext: Bool { position + 1 < entries.count }
    var hasPrevious: Bool { position > 0 }

    mutating func insert(_ song: Song, next: Bool) {
        entries.insert(Entry(song: song), at: next ? min(position + 1, entries.count) : entries.count)
    }

    mutating func select(_ id: UUID) -> Song? {
        guard let index = entries.firstIndex(where: { $0.id == id }) else { return nil }
        position = index
        return entries[index].song
    }

    mutating func promote(_ id: UUID) {
        guard let index = entries.firstIndex(where: { $0.id == id }), index > position + 1 else { return }
        let entry = entries.remove(at: index)
        entries.insert(entry, at: position + 1)
    }

    mutating func remove(_ id: UUID) {
        guard let index = entries.firstIndex(where: { $0.id == id }), index != position else { return }
        entries.remove(at: index)
        if index < position { position -= 1 }
    }

    mutating func move(_ offsets: IndexSet, to destination: Int) {
        guard let current = currentID, offsets.allSatisfy(entries.indices.contains),
              (0...entries.count).contains(destination) else { return }
        entries.move(fromOffsets: offsets, toOffset: destination)
        if let index = entries.firstIndex(where: { $0.id == current }) { position = index }
    }

    mutating func clearUpcoming() {
        guard hasNext else { return }
        entries.removeSubrange((position + 1)...)
    }
}
