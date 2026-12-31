import Combine
import Foundation

@MainActor
final class Online: ObservableObject {
    let api: DesktopAPI
    @Published private(set) var session: Snapshot.Session
    @Published private(set) var signing = false
    @Published var authError = ""
    @Published var prompt: AuthPrompt?
    @Published var term = ""
    @Published var region = "us"
    @Published private(set) var songs = [CatalogItem]()
    @Published private(set) var searched = ""
    @Published private(set) var searchError = ""
    @Published private(set) var searching = false
    @Published private(set) var more: Int?
    @Published private(set) var jobs = [QueueEntry]()
    @Published private(set) var jobsRead = false
    @Published private(set) var jobError = ""
    @Published private(set) var refreshing = false
    @Published private(set) var cancelling: String?
    private var catalogTask: Task<Void, Never>?
    private var interactionTask: Task<Void, Never>?
    private var lastRegion = ""
    private var closed = false

    init(api: DesktopAPI, session: Snapshot.Session) {
        self.api = api
        self.session = session
    }

    func close() {
        closed = true
        catalogTask?.cancel()
        interactionTask?.cancel()
        prompt = nil
    }

    func observe(_ state: Snapshot.Session) {
        guard !closed, !signing else { return }
        if session.state != state.state || session.code != state.code || session.region != state.region {
            session = state
            authError = ""
        }
        if state.state != "needs_interaction" {
            interactionTask?.cancel()
            interactionTask = nil
            prompt = nil
        } else if interactionTask == nil {
            interactionTask = Task {
                defer { interactionTask = nil }
                do {
                    let current = try await api.prompt().interaction
                    guard !Task.isCancelled, !signing, session.state == "needs_interaction" else { return }
                    if current?.identity != prompt?.identity { prompt = current }
                } catch {
                    if !Task.isCancelled { authError = "验证提示暂时不可用" }
                }
            }
        }
    }

    func submit(_ action: AccountAction) {
        guard !closed, !signing, !CommandLine.arguments.contains("--smoke") else { return }
        signing = true
        authError = ""
        Task {
            defer { signing = false }
            do {
                let result = try await api.account(action)
                guard !closed else { return }
                prompt = nil
                if let result { session = result }
            } catch { authError = (error as? ProbeError)?.message ?? "无法完成账号操作，请稍后重试" }
        }
    }

    func clearSearch() {
        catalogTask?.cancel()
        songs = []
        more = nil
        searched = ""
        searchError = ""
        searching = false
    }

    func search(next: Bool = false) {
        guard !closed else { return }
        let query = next ? searched : term.trimmingCharacters(in: .whitespacesAndNewlines)
        let storefront = next ? lastRegion : region
        let offset = next ? (more ?? 0) : 0
        if !next { clearSearch() }
        guard !query.isEmpty, !searching else { return }
        searching = true
        searched = query
        lastRegion = storefront
        searchError = ""
        catalogTask = Task {
            defer { if !Task.isCancelled { searching = false } }
            do {
                let result = try await api.search(query, region: storefront, offset: offset, publicCache: session.state == "needs_login")
                guard !Task.isCancelled else { return }
                var ids = Set(songs.map(\.id))
                songs += result.songs.filter { ids.insert($0.id).inserted }
                more = result.more.flatMap { $0 > offset ? $0 : nil }
            } catch {
                guard !Task.isCancelled else { return }
                searchError = (error as? ProbeError)?.message ?? "无法连接在线曲库，请稍后再试"
            }
        }
    }

    func refresh() async {
        guard !closed, !refreshing, cancelling == nil else { return }
        refreshing = true
        defer { refreshing = false }
        do {
            let result = try await api.jobs()
            guard !closed, !Task.isCancelled else { return }
            jobs = result.jobs ?? []
            jobsRead = true
            jobError = ""
        } catch {
            if !Task.isCancelled { jobError = "任务列表刷新失败，请检查本地服务" }
        }
    }

    func cancel(_ job: QueueEntry) async {
        guard !closed, cancelling == nil, !refreshing, job.canCancel,
              !CommandLine.arguments.contains("--smoke") else { return }
        cancelling = job.id
        defer { cancelling = nil }
        do {
            let result = try await api.cancelJob(job.id)
            if result.id == job.id, let i = jobs.firstIndex(where: { $0.id == job.id }) { jobs[i] = result }
            jobError = ""
        } catch { jobError = "取消未确认，请刷新任务状态" }
    }
}
