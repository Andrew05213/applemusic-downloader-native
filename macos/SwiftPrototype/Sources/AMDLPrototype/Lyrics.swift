import SwiftUI
import AVFoundation

struct LyricsReply: Decodable {
    let lines: [LyricLine]
}

struct LyricLine: Decodable, Equatable {
    struct Word: Decodable, Equatable {
        let start, end: Int
        let text: String
    }
    let start: Int
    let end: Int?
    let text: String
    let words: [Word]?
    var interlude: Bool { text.isEmpty }

    static func arranged(_ input: [Self]) -> [Self] {
        var lines = [Self]()
        var end: Int? = 0
        for line in input where !line.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            if let previous = end, line.start >= 5000, previous <= line.start - 5000 {
                lines.append(Self(start: previous, end: line.start, text: "", words: nil))
            }
            if let stop = line.end, line.start >= 0, stop > line.start { end = max(end ?? 0, stop) }
            else { end = nil }
            lines.append(line)
        }
        return lines
    }

    static func parse(_ raw: String) -> [Self] {
        var timed = [Self](), plain = [Self]()
        var offset = 0
        let stamp = try! NSRegularExpression(pattern: #"^\[(\d{1,3}):([0-5]\d(?:[.]\d{1,3})?)\]"#)
        for original in raw.components(separatedBy: .newlines) {
            var text = original.trimmingCharacters(in: .whitespacesAndNewlines)
            if text.hasPrefix("[offset:"), text.hasSuffix("]") {
                offset = max(-600000, min(600000, Int(text.dropFirst(8).dropLast()) ?? 0))
                continue
            }
            var times = [Int]()
            while let match = stamp.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)),
                  let m = Range(match.range(at: 1), in: text), let s = Range(match.range(at: 2), in: text),
                  let minutes = Int(text[m]), let seconds = Double(text[s]) {
                times.append(minutes * 60000 + Int((seconds * 1000).rounded()))
                text.removeFirst(match.range.length)
            }
            text = text.trimmingCharacters(in: .whitespaces)
            guard !text.isEmpty else { continue }
            if times.isEmpty {
                plain.append(Self(start: -1, end: nil, text: text, words: nil))
            }
            for time in times { timed.append(Self(start: time, end: nil, text: text, words: nil)) }
        }
        if timed.isEmpty { return plain }
        return timed.sorted { $0.start < $1.start }.map {
            Self(start: max(0, $0.start + offset), end: nil, text: $0.text, words: nil)
        }
    }

    static func local(_ file: URL) async -> [Self] {
        for ext in ["lrc", "txt"] {
            let url = file.deletingPathExtension().appendingPathExtension(ext)
            if let size = try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize, size <= 2 << 20,
               let raw = try? String(contentsOf: url, encoding: .utf8) {
                let lines = parse(raw)
                if !lines.isEmpty { return lines }
            }
        }
        let metadata = try? await AVURLAsset(url: file).load(.lyrics)
        return metadata.map(parse) ?? []
    }

    static let sample: [Self] = {
        let rows = ["云从山的那边来", "把清晨铺成一片海", "风穿过长长的街", "带着夏日的回声", "一路向南", "在天黑之前", "再出发"]
        let starts = [0, 6000, 11000, 17000, 23000, 29000, 38000]
        return rows.enumerated().map { i, text in
            let start = starts[i], step = 3900 / text.count
            let words = text.enumerated().map { j, c in
                Word(start: start + j * step, end: start + (j + 1) * step, text: String(c))
            }
            return Self(start: start, end: start + 3900, text: text, words: words)
        }
    }()

    func highlighted(at ms: Int, reduced: Bool) -> Text {
        guard let words, !words.isEmpty else { return Text(text) }
        return words.reduce(Text("")) { result, word in
            let sung = word.start < 0 || word.end <= word.start || ms >= word.end
            let active = ms >= word.start && !sung
            let opacity: Double
            if sung { opacity = 1 }
            else if active && !reduced { opacity = 0.7 + 0.3 * Double(ms - word.start) / Double(word.end - word.start) }
            else { opacity = active ? 1 : 0.43 }
            return result + Text(word.text).foregroundColor(.white.opacity(opacity))
        }
    }
}

struct LyricPane: View {
    let song: Song
    let api: DesktopAPI?
    @ObservedObject var player: Player
    @Environment(\.accessibilityReduceMotion) private var reduced
    @State private var lines = [LyricLine]()
    @State private var loading = true
    @State private var browsing = false
    @State private var followTask: Task<Void, Never>?
    private var ms: Int { Int(player.position * 1000) }
    private var active: Int? { lines.lastIndex { $0.start >= 0 && $0.start <= ms } }
    private var timed: Bool { lines.contains { $0.start >= 0 } }

    var body: some View {
        GeometryReader { geo in
            if lines.isEmpty {
                VStack(alignment: .leading, spacing: 14) {
                    Text(song.title).font(.largeTitle.bold())
                    Text(loading ? "正在载入歌词…" : "暂无歌词").font(.title3).foregroundStyle(.secondary)
                }.frame(maxHeight: .infinity, alignment: .center)
            } else {
                ScrollViewReader { proxy in
                    ScrollView {
                        VStack(alignment: .leading, spacing: 25) {
                            let selected = active
                            ForEach(lines.indices, id: \.self) { index in
                                line(index, current: selected == index).id(index)
                            }
                        }
                        .font(.system(size: min(31, max(23, geo.size.width * 0.071)), weight: .bold))
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.vertical, geo.size.height * (timed ? 0.44 : 0.14))
                    }
                    .scrollIndicators(.never)
                    .mask(LinearGradient(colors: [.clear,.black,.black,.clear], startPoint: .top, endPoint: .bottom))
                    .onScrollPhaseChange { _, phase in
                        guard timed else { return }
                        if phase == .interacting || phase == .tracking || phase == .decelerating {
                            browsing = true
                            followTask?.cancel()
                        } else if phase == .idle && browsing {
                            followTask?.cancel()
                            followTask = Task {
                                do { try await Task.sleep(for: .seconds(5)) } catch { return }
                                browsing = false
                            }
                        }
                    }
                    .onChange(of: active, initial: true) { _, i in
                        if !browsing { center(i, in: proxy) }
                    }
                    .onChange(of: browsing) { _, manual in if !manual { center(active, in: proxy) } }
                    .overlay(alignment: .bottom) {
                        if browsing {
                            Button("回到当前歌词") { browsing = false }
                                .buttonStyle(.bordered).controlSize(.large).padding(.bottom, 33)
                        }
                    }
                }
            }
        }
        .task(id: api.map { ObjectIdentifier($0) }) {
            loading = true
            lines = []
            let result: [LyricLine]
            if song.local { result = await LyricLine.local(song.id) }
            else if let id = song.catalogID, let region = song.catalogRegion, let api {
                result = (try? await api.lyrics(region: region, id: id)) ?? []
            } else if song.id.isFileURL && song.cover == 2 { result = LyricLine.sample }
            else { result = [] }
            guard !Task.isCancelled else { return }
            lines = LyricLine.arranged(result)
            loading = false
        }.onDisappear { followTask?.cancel() }
    }

    private func center(_ i: Int?, in proxy: ScrollViewProxy) {
        guard let i else { return }
        withAnimation(reduced ? nil : .easeInOut(duration: 0.32)) { proxy.scrollTo(i, anchor: .center) }
    }

    @ViewBuilder private func line(_ index: Int, current: Bool) -> some View {
        let row = lines[index]
        if row.interlude {
            HStack(spacing: 9) {
                ForEach(0..<3, id: \.self) { i in
                    Circle().frame(width: 9, height: 9)
                        .opacity(current && (reduced || (ms - row.start) / 440 % 3 == i) ? 1 : 0.34)
                }
            }.accessibilityLabel("间奏")
        } else if row.start < 0 {
            Text(row.text).fixedSize(horizontal: false, vertical: true)
        } else {
            Button {
                let time = Double(row.start) / 1000
                if time < player.duration { browsing = false; player.seek(to: time) }
            } label: {
                Group {
                    if current { row.highlighted(at: ms, reduced: reduced) }
                    else { Text(row.text).foregroundColor(.white.opacity(0.52)) }
                }.multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
            }.buttonStyle(.plain)
        }
    }
}
