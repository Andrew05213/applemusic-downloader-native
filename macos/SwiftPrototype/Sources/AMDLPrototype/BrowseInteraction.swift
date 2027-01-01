import SwiftUI

struct AppMark: View {
    let size: CGFloat
    var body: some View {
        Image(nsImage: NSApplication.shared.applicationIconImage)
            .resizable().scaledToFit().frame(width: size, height: size).accessibilityHidden(true)
    }
}

private struct BrowseServiceKey: EnvironmentKey {
    static let defaultValue: DesktopAPI? = nil
}
private struct BrowseMemoryKey: EnvironmentKey {
    static let defaultValue: ScrollMemory? = nil
}
private struct CoverFocusKey: EnvironmentKey { static let defaultValue = false }

extension EnvironmentValues {
    var browseMemory: ScrollMemory? {
        get { self[BrowseMemoryKey.self] }
        set { self[BrowseMemoryKey.self] = newValue }
    }
    var coverFocus: Bool {
        get { self[CoverFocusKey.self] }
        set { self[CoverFocusKey.self] = newValue }
    }
    var browseService: DesktopAPI? {
        get { self[BrowseServiceKey.self] }
        set { self[BrowseServiceKey.self] = newValue }
    }
}

// Memory belongs to this window. No search terms or scroll history are persisted.
final class ScrollMemory {
    var trigger: CatalogDestination?
    private var positions: [String: CGFloat] = [:]
    private var keys: [String] = []
    func save(_ y: CGFloat, for key: String) {
        guard y.isFinite else { return }
        keys.removeAll { $0 == key }
        keys.append(key)
        positions[key] = max(0, y)
        if keys.count > 32 { positions.removeValue(forKey: keys.removeFirst()) }
    }
    func offset(_ key: String) -> CGFloat { positions[key] ?? 0 }
}

private struct RememberScroll: ViewModifier {
    let key: String
    let memory: ScrollMemory
    @State private var scroll = ScrollPosition(edge: .top)
    @State private var ready = false

    func body(content: Content) -> some View {
        content.scrollPosition($scroll)
            .onScrollGeometryChange(for: CGFloat.self) { $0.contentOffset.y } action: { _, y in
                if ready { memory.save(y, for: key) }
            }
            .task(id: key) {
                ready = false
                let y = memory.offset(key)
                await Task.yield()
                guard !Task.isCancelled else { return }
                scroll.scrollTo(y: y)
                ready = true
            }
    }
}

private struct BrowseHint: ViewModifier {
    let destination: CatalogDestination?
    @Environment(\.browseService) private var api
    @Environment(\.accessibilityReduceMotion) private var reduced
    @Environment(\.browseMemory) private var memory
    @FocusState private var focused: Bool
    @State private var hovering = false
    func body(content: Content) -> some View {
        content.focused($focused)
            .environment(\.coverFocus, focused)
            .task(id: destination) {
                guard let destination, memory?.trigger == destination else { return }
                // Let the enclosing scroll view restore its position before focusing the link.
                do { try await Task.sleep(for: .milliseconds(80)) } catch { return }
                if !Task.isCancelled, memory?.trigger == destination {
                    memory?.trigger = nil
                    focused = true
                }
            }
            .scaleEffect(hovering && !reduced ? 1.012 : 1)
            .animation(reduced ? nil : .easeOut(duration: 0.14), value: hovering)
            .onHover { hovering = $0 }
            .task(id: hovering || focused ? destination : nil) {
                guard hovering || focused, let destination, let api else { return }
                await api.hints.warm(.detail(destination), api: api)
            }
    }
}

extension View {
    func rememberScroll(_ key: String, in memory: ScrollMemory) -> some View {
        modifier(RememberScroll(key: key, memory: memory))
    }
    func browseHint(_ destination: CatalogDestination) -> some View {
        modifier(BrowseHint(destination: destination))
    }
    func browseHint(_ item: CatalogItem, region: String) -> some View {
        modifier(BrowseHint(destination: item.kind.map { CatalogDestination(kind: $0, id: item.id, region: region) }))
    }
}
