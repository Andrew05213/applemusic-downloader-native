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

    func highlighted(at ms: Int, reduced: Bool) -> some View {
        let text = (words ?? []).reduce(Text("")) { result, word in
            result + Text(verbatim: word.text).customAttribute(WordTiming(start: word.start, end: word.end))
        }
        return Group {
            if words?.isEmpty != false { Text(self.text) }
            else { text.textRenderer(LyricSweep(ms: ms, reduced: reduced)) }
        }
    }
}

struct WordTiming: TextAttribute {
    let start, end: Int
    func fraction(at ms: Int, reduced: Bool) -> CGFloat {
        if start < 0 || end <= start || ms >= end { return 1 }
        if ms < start { return 0 }
        if reduced { return 1 }
        return CGFloat(ms - start) / CGFloat(end - start)
    }
}

private struct LyricSweep: TextRenderer {
    let ms: Int
    let reduced: Bool

    func draw(layout: Text.Layout, in context: inout GraphicsContext) {
        for line in layout {
            for run in line {
                let amount = run[WordTiming.self]?.fraction(at: ms, reduced: reduced) ?? 1
                if amount >= 1 { context.draw(run); continue }
                var dim = context
                dim.opacity *= 0.42
                dim.draw(run)
                if amount > 0 {
                    var lit = context
                    var rect = run.typographicBounds.rect
                    rect.size.width *= amount
                    lit.clip(to: Path(rect.insetBy(dx: 0, dy: -5)))
                    lit.draw(run)
                }
            }
        }
    }
}

// A spring follows each new target, retaining its velocity on rapid phrases.
private struct LyricDepth: AnimatableModifier {
    var center: Double
    let index: Int
    let target: Int
    var animatableData: Double {
        get { center }
        set { center = newValue }
    }
    func body(content: Content) -> some View {
        let depth = min(4, abs(Double(index) - center))
        let lag = max(-1, min(1, Double(target) - center))
        return content.offset(y: CGFloat(lag * depth * 4))
            .blur(radius: CGFloat(max(0, depth - 1) * 0.86))
    }
}

struct LyricGlide {
    let origin, target, duration, start: Double
    private let velocity: Double

    static func phrase(seconds: Double, rate: Float) -> Double {
        min(0.61, max(0.19, seconds * 0.82 / max(0.5, Double(rate))))
    }

    init(from: Double, to: Double, start: Double, duration: Double, velocity: Double) {
        self.origin = from
        self.target = to
        self.start = start
        self.duration = duration
        let distance = to - from
        let limit = abs(distance) * 8 / duration
        self.velocity = velocity * distance > 0 ? min(limit, max(-limit, velocity)) : 0
    }

    // Retarget a critically damped spring without restarting at zero speed.
    func sample(at time: Double) -> (y: Double, speed: Double) {
        let age = max(0, time - start)
        if age >= duration { return (target, 0) }
        let rate = 8 / duration
        let delta = origin - target
        let slope = velocity + rate * delta
        let decay = exp(-rate * age)
        return (target + (delta + slope * age) * decay, (velocity - rate * slope * age) * decay)
    }
}

private struct LyricCenter: PreferenceKey {
    static let defaultValue: CGFloat? = nil
    static func reduce(value: inout CGFloat?, nextValue: () -> CGFloat?) {
        value = nextValue() ?? value
    }
}

struct LyricPane: View {
    let song: Song
    let api: DesktopAPI?
    @ObservedObject var player: Player
    @Environment(\.accessibilityReduceMotion) private var reduced
    @State private var lines = [LyricLine]()
    @State private var loading = true
    @Binding var browsing: Bool
    @State private var scroll = ScrollPosition(edge: .top)
    @State private var offset: CGFloat = 0
    @State private var target: CGFloat?
    @State private var glide: LyricGlide?
    @State private var moving: Task<Void, Never>?
    @State private var viewport = CGSize.zero
    @State private var contentHeight: CGFloat = 0
    private var ms: Int { Int((player.lyricPreview ?? player.position) * 1000) }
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
                Group {
                    ScrollView {
                        VStack(alignment: .leading, spacing: 25) {
                            let selected = active
                            ForEach(lines.indices, id: \.self) { index in
                                styledLine(index, selected: selected)
                                    .background {
                                        if selected == index {
                                            GeometryReader { row in
                                                Color.clear.preference(key: LyricCenter.self,
                                                    value: row.frame(in: .named("lyricContent")).midY)
                                            }
                                        }
                                    }
                            }
                        }
                        .font(.system(size: min(31, max(23, geo.size.width * 0.071)), weight: .bold))
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.vertical, geo.size.height * (timed ? 0.5 : 0.14))
                        .coordinateSpace(name: "lyricContent")
                    }
                    .scrollPosition($scroll)
                    .onScrollGeometryChange(for: CGFloat.self) { $0.contentOffset.y } action: { _, y in offset = y }
                    .onScrollGeometryChange(for: CGFloat.self) { $0.contentSize.height } action: { _, h in contentHeight = h }
                    .focusable()
                    .accessibilityLabel("歌词")
                    .onKeyPress(keys: [.upArrow, .downArrow, .pageUp, .pageDown, .home, .end]) { key in
                        stopMoving()
                        if timed { browsing = true }
                        let height = geo.size.height
                        let bottom = max(0, contentHeight - height)
                        let next: CGFloat
                        switch key.key {
                        case .home: next = 0
                        case .end: next = bottom
                        case .upArrow: next = offset - 58
                        case .downArrow: next = offset + 58
                        case .pageUp: next = offset - height * 0.85
                        default: next = offset + height * 0.85
                        }
                        scroll.scrollTo(y: min(bottom, max(0, next)))
                        return .handled
                    }
                    .scrollIndicators(.never)
                    .mask(LinearGradient(colors: [.clear,.black,.black,.clear], startPoint: .top, endPoint: .bottom))
                    .onScrollPhaseChange { _, phase in
                        guard timed else { return }
                        if phase == .interacting || phase == .tracking || phase == .decelerating {
                            stopMoving()
                            browsing = true
                        }
                    }
                    .onPreferenceChange(LyricCenter.self) { center in
                        guard timed else { return }
                        let instant = target == nil || viewport != geo.size
                        viewport = geo.size
                        target = max(0, (center ?? 0) - geo.size.height * 0.5)
                        centerActive(instant: instant)
                    }
                    .onChange(of: geo.size) { _, size in
                        viewport = size
                        centerActive(instant: true)
                    }
                    .onChange(of: browsing) { _, manual in if !manual { centerActive() } }
                    .onChange(of: player.seekRevision) { _, _ in browsing = false }
                    .onChange(of: player.lyricPreview != nil) { _, scrubbing in
                        if scrubbing { browsing = false }
                    }
                    .onChange(of: reduced) { _, _ in centerActive(instant: true) }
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
        }.onDisappear { stopMoving(); browsing = false }
    }

    @ViewBuilder private func styledLine(_ index: Int, selected: Int?) -> some View {
        if let selected, !browsing, !reduced, timed {
            let depth = min(4, abs(selected - index))
            line(index, current: selected == index)
                .modifier(LyricDepth(center: Double(selected), index: index, target: selected))
                .animation(.spring(duration: phrase * (1 + Double(depth) * 0.055), bounce: 0.04)
                    .delay(player.lyricPreview == nil ? Double(depth) * phrase * 0.045 : 0), value: selected)
        } else {
            line(index, current: selected == index)
        }
    }

    private var phrase: Double {
        guard let i = active, lines.indices.contains(i + 1) else { return 0.43 }
        let seconds = (Double(lines[i + 1].start) - Double(lines[i].start)) / 1000
        return LyricGlide.phrase(seconds: seconds, rate: player.speed)
    }

    private func stopMoving() {
        moving?.cancel()
        moving = nil
        glide = nil
    }

    private func centerActive(instant: Bool = false) {
        guard !browsing, let target else { return }
        let now = ProcessInfo.processInfo.systemUptime
        let previous = glide?.sample(at: now)
        stopMoving()
        let origin = previous?.y ?? Double(offset)
        let distance = abs(origin - Double(target))
        guard !instant, !reduced, distance > 0.5 else {
            scroll.scrollTo(y: target)
            return
        }
        let seeking = player.lyricPreview != nil || distance > Double(viewport.height) / 3
        let travel = seeking ? min(0.62, 0.33 + sqrt(distance) * 0.01) : phrase
        let motion = LyricGlide(from: origin, to: Double(target), start: now,
                                duration: travel, velocity: previous?.speed ?? 0)
        glide = motion
        moving = Task { @MainActor in
            while !Task.isCancelled {
                let time = ProcessInfo.processInfo.systemUptime
                scroll.scrollTo(y: CGFloat(motion.sample(at: time).y))
                if time - now >= travel { glide = nil; return }
                do { try await Task.sleep(for: .milliseconds(16)) } catch { return }
            }
        }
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
