import Foundation
import Network
import SwiftUI

enum CatalogIntent: Hashable {
    case detail(CatalogDestination)
    case feed(FeedSource, String)

    init?(page: SectionID, region: String) {
        switch page {
        case .home: self = .feed(.home, region)
        case .discover: self = .feed(.discover, region)
        default: return nil
        }
    }
}

struct IntentGate {
    private var active = Set<CatalogIntent>()
    mutating func start(_ intent: CatalogIntent, connected: Bool, constrained: Bool, limit: Int) -> Bool {
        guard connected, !constrained, limit > 0, active.count < 2 else { return false }
        return active.insert(intent).inserted
    }
    mutating func finish(_ intent: CatalogIntent) { active.remove(intent) }
}

// One pool per desktop service. Home results stay in memory and never enter the public disk cache.
@MainActor final class CatalogPrefetch {
    private let monitor = NWPathMonitor()
    private var gate = IntentGate()
    private struct Flight {
        let id: UUID
        let revision: Int
        let task: Task<CatalogResult?, Never>
    }
    private var pending = [CatalogIntent: Flight]()
    private var recent = [CatalogIntent: (time: Date, revision: Int, reply: CatalogResult)]()

    init() { monitor.start(queue: DispatchQueue(label: "AMDL.CatalogNetwork")) }
    deinit { monitor.cancel() }

    func invalidate() {
        for flight in pending.values { flight.task.cancel() }
        gate = IntentGate()
        pending.removeAll()
        recent.removeAll()
    }

    func warm(_ intent: CatalogIntent, api: DesktopAPI) async {
        do { try await Task.sleep(for: .milliseconds(180)) } catch { return }
        let revision = await BrowseCache.shared.catalogGeneration
        let limit = await BrowseCache.shared.limit
        let path = monitor.currentPath
        recent = recent.filter { $0.value.revision == revision && -$0.value.time.timeIntervalSinceNow < 30 }
        guard !Task.isCancelled, recent[intent] == nil,
              gate.start(intent, connected: path.status == .satisfied, constrained: path.isConstrained, limit: limit)
        else { return }
        let id = UUID()
        let task = Task<CatalogResult?, Never> {
            guard !Task.isCancelled else { return nil }
            switch intent {
            case .detail(let destination): return try? await api.catalogDetail(destination)
            case .feed(let source, let region): return try? await api.catalogFeed(source, region: region)
            }
        }
        pending[intent] = Flight(id: id, revision: revision, task: task)
        let result = await task.value
        guard pending[intent]?.id == id else { return }
        pending[intent] = nil
        gate.finish(intent)
        if let result {
            if recent.count >= 8, let oldest = recent.min(by: { $0.value.time < $1.value.time }) {
                recent[oldest.key] = nil
            }
            recent[intent] = (Date(), revision, result)
        }
    }

    func result(_ intent: CatalogIntent) async -> CatalogResult? {
        guard await BrowseCache.shared.limit > 0 else { return nil }
        let revision = await BrowseCache.shared.catalogGeneration
        if let entry = recent[intent], entry.revision == revision, -entry.time.timeIntervalSinceNow < 30 {
            return entry.reply
        }
        guard let flight = pending[intent], flight.revision == revision else { return nil }
        let value = await flight.task.value
        guard !flight.task.isCancelled, await BrowseCache.shared.catalogGeneration == revision else { return nil }
        return value
    }
}

private struct FeedIntent: ViewModifier {
    let intent: CatalogIntent?
    @Environment(\.browseService) private var api
    @FocusState private var focused: Bool
    @State private var hover = false
    func body(content: Content) -> some View {
        content.onHover { hover = $0 }.focused($focused)
            .task(id: hover || focused ? intent : nil) {
                guard hover || focused, let api, let intent else { return }
                await api.hints.warm(intent, api: api)
            }
    }
}

extension View {
    @MainActor func feedHint(_ page: SectionID, library: Library) -> some View {
        modifier(FeedIntent(intent: library.page == page && library.location.detail == nil
                             ? nil : CatalogIntent(page: page, region: library.storefront)))
    }
}

struct ReleaseBackground: View {
    @ObservedObject var reader: CatalogReader
    let destination: CatalogDestination
    @Environment(\.colorScheme) private var scheme
    @Environment(\.colorSchemeContrast) private var contrast
    @Environment(\.accessibilityReduceMotion) private var reduced
    var body: some View {
        if let page = reader.page, page.destination == destination, let image = page.resource.image,
           contrast != .increased {
            GeometryReader { proxy in
                Artwork(url: image)
                    .frame(width: proxy.size.width, height: proxy.size.height)
                    .scaleEffect(1.2).blur(radius: 70).saturation(1.65)
                    .mask(LinearGradient(colors: [.black, .black.opacity(0.54), .black.opacity(0.16)],
                                         startPoint: .topLeading, endPoint: .bottomTrailing))
                    .opacity(scheme == .dark ? 0.39 : 0.24)
            }.clipped().id(image)
                .transition(reduced ? .identity : .opacity)
                .allowsHitTesting(false).accessibilityHidden(true)
        }
    }
}
