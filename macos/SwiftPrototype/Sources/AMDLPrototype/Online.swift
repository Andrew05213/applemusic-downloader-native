import Combine
import AppKit
import Foundation

@MainActor
final class Online: ObservableObject {
    let api: DesktopAPI
    let journal: ActivityHistory
    @Published private(set) var session: Snapshot.Session {
        didSet {
            journal.observe(session)
            if oldValue.state != session.state || oldValue.region != session.region {
                api.hints.invalidate()
                home.reset()
                playlists.reset()
                titleTask?.cancel()
                titles.removeAll()
                lookedUp.removeAll()
                downloadDraft = nil
            }
            if oldValue.state != session.state { Task { [weak self] in await self?.loadCapabilities() } }
        }
    }
    @Published private(set) var signing = false
    @Published var authError = ""
    @Published var accountPreview: AccountPreview?
    var accountState: String {
        PreferencesStore.smoke && accountPreview == .verification ? "needs_2fa" : session.state
    }
    @Published var prompt: AuthPrompt?
    @Published var term = ""
    @Published var region = "us" {
        didSet { if region != oldValue { api.hints.invalidate() } }
    }
    let reader = CatalogReader()
    let home = CatalogFeed()
    let discovery = CatalogFeed()
    let playlists = PlaylistStore()
    @Published private(set) var scope: CatalogKind?
    @Published private(set) var results = SearchIndex()
    var matches: [CatalogItem] { results.groups[scope ?? .songs] ?? [] }
    var songs: [CatalogItem] { results.groups[.songs] ?? [] }
    @Published private(set) var searched = ""
    @Published private(set) var searchError = ""
    @Published private(set) var searching = false
    var more: Int? { scope.flatMap { results.cursors[$0] } }
    @Published private(set) var page = HistoryPage()
    @Published private(set) var hasMore = false
    private(set) var progressHistory = ProgressHistory()
    private(set) var monitorAt: Int64 = 0
    private var clockMS: Int64 { Int64(Date().timeIntervalSince1970 * 1000) }
    @Published private(set) var activeJobs = [QueueEntry]() {
        didSet { progressHistory.observe(activeJobs, at: clockMS) }
    }
    @Published private(set) var monitorUnavailable = false
    @Published private(set) var changingJobs = false
    @Published var jobNotice = ""
    @Published var quickLink = ""
    var needsAccount: Bool { ["needs_login", "unverified", "needs_2fa", "needs_interaction"].contains(session.state) }

    func watchCapabilities() async {
        while !closed && !Task.isCancelled {
            do { try await Task.sleep(for: .seconds(2)) } catch { return }
            if session.state == "authenticated", !capabilitiesLoading, smokePreviewJobs == nil {
                await loadCapabilities()
            }
        }
    }
    @Published var expandedJobID: String?
    @Published private(set) var operation: (id: String, label: String)?
    @Published private(set) var feedback: (id: String, text: String)?
    private let titleCache = JobTitleCache(defaults: PreferencesStore.smoke ? nil : .standard)

    private func report(_ message: String, for id: String) {
        feedback = (id, message)
        if selectedJobID == id || !jobs.contains(where: { $0.id == id }) { jobNotice = message }
    }
    @Published var retrySelection = [RetryTarget]()
    @Published private var titles = [String: String]()
    private var lookedUp = Set<String>()
    private var historyVersion = 0
    private var titleTask: Task<Void, Never>?
    @Published private(set) var jobs = [QueueEntry]() {
        didSet {
            progressHistory.observe(jobs, at: clockMS)
            if smokePreviewJobs == nil { journal.observe(jobs) }
        }
    }
    @Published private(set) var jobsRead = false
    @Published private(set) var jobError = ""
    @Published private(set) var refreshing = false
    @Published private(set) var cancelling: String?
    @Published private(set) var capabilities: Capabilities?
    @Published private(set) var capabilitiesLoading = false
    @Published private(set) var capabilitiesError = ""
    @Published private(set) var creating = false
    @Published private(set) var selectedJobID: String?
    @Published var downloadDraft: CatalogDownloadDraft?
    @Published private(set) var smokeActionMenu: CatalogKind?
    private var catalogTask: Task<Void, Never>?
    private var interactionTask: Task<Void, Never>?
    private var selectedJobCache: QueueEntry?
    private var smokePreviewJobs: [QueueEntry]?
    private var smokePreviewItems: [JobItem]?
    private var smokeCatalogActionsReady = false
    private var capabilitiesGeneration = 0
    private var lastRegion = ""
    private var closed = false

    init(api: DesktopAPI, session: Snapshot.Session, history: ActivityHistory? = nil) {
        journal = history ?? ActivityHistory()
        self.api = api
        self.session = session
        _ = api.hints
        journal.observe(session)
    }

    var selectedJob: QueueEntry? {
        guard let selectedJobID else { return nil }
        return jobs.first(where: { $0.id == selectedJobID }) ?? activeJobs.first(where: { $0.id == selectedJobID }) ?? selectedJobCache
    }

    func openJob(_ job: QueueEntry) {
        selectedJobCache = job
        selectedJobID = job.id
    }

    func closeJob() {
        selectedJobID = nil
        selectedJobCache = nil
    }

    func close() {
        closed = true
        api.hints.invalidate()
        reader.reset()
        titleTask?.cancel()
        home.reset()
        discovery.reset()
        playlists.reset()
        catalogTask?.cancel()
        interactionTask?.cancel()
        prompt = nil
        downloadDraft = nil
        smokeActionMenu = nil
    }

    func observe(_ state: Snapshot.Session) {
        guard !closed, !signing else { return }
        if session.state != state.state || session.code != state.code || session.region != state.region ||
            session.stage != state.stage || session.diagnostics?.lastFailure?.at != state.diagnostics?.lastFailure?.at {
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

    func submit(_ action: AccountAction, forJob jobID: String? = nil) {
        guard !closed, !signing, jobID == nil || operation == nil, !CommandLine.arguments.contains("--smoke") else { return }
        signing = true
        if let jobID {
            operation = (jobID, "正在重新验证会话…")
            feedback = nil
        }
        authError = ""
        Task {
            defer {
                signing = false
                if jobID != nil { operation = nil }
            }
            do {
                let result = try await api.account(action)
                guard !closed else { return }
                prompt = nil
                if let result { session = result }
                if let jobID {
                    switch result?.state {
                    case "authenticated": report("验证通过，未完成的曲目将继续下载", for: jobID)
                    case "needs_login": report("请前往「账号与服务」重新登录", for: jobID)
                    default: report("仍在等待会话恢复，验证通过后将自动继续", for: jobID)
                    }
                    await refresh()
                }
            } catch {
                authError = (error as? ProbeError)?.message ?? "无法完成账号操作，请稍后重试"
                if let jobID { report(authError, for: jobID) }
            }
        }
    }

    @Published private(set) var pendingGroup: CatalogKind?
    @Published private(set) var failedGroup: CatalogKind?

    func appendGroup(_ kind: CatalogKind) {
        guard !closed, !searching, results.combined, scope == nil,
              let cursor = results.cursors[kind], lastRegion == region else { return }
        pendingGroup = kind
        failedGroup = nil
        searchError = ""
        searching = true
        let query = searched, storefront = region
        catalogTask = Task {
            defer { if !Task.isCancelled { searching = false; pendingGroup = nil } }
            do {
                let result = try await api.search(query, region: storefront, offset: cursor,
                                                  publicCache: session.state == "needs_login", kind: kind)
                guard !Task.isCancelled, region == storefront, searched == query else { return }
                results.receive(result, kind: kind, offset: cursor)
            } catch {
                if !Task.isCancelled { failedGroup = kind }
            }
        }
    }

    @Published private(set) var catalogRefresh = 0
    func refreshCatalog(_ library: Library) async {
        let location = library.location, current = library.page, code = library.storefront
        try? await BrowseCache.shared.refreshCatalog()
        guard !closed, location == library.location, code == library.storefront else { return }
        api.hints.invalidate()
        catalogRefresh += 1
        let key = current == .home ? home.key : discovery.key
        home.reset()
        discovery.reset()
        reader.reset()
        let previous = searched, category = scope
        clearSearch()
        if !playlists.preview {
            playlists.reset()
            if session.state == "authenticated" {
                Task { await playlists.load(self, region: code, refresh: true) }
            }
        }
        if let detail = location.detail {
            if current == .search && !previous.isEmpty {
                term = previous
                search(kind: category, refresh: true)
            }
            await reader.load(detail, api: api, refresh: true)
        } else if let id = location.playlistID {
            await playlists.load(self, region: code, id: id, refresh: true)
        } else if current == .search && !previous.isEmpty {
            term = previous
            search(kind: category, refresh: true)
        } else if (current == .home || current == .discover), let key {
            await (current == .home ? home : discovery).load(key, api: api, refresh: true)
        }
    }

    func clearSearch() {
        pendingGroup = nil
        failedGroup = nil
        catalogTask?.cancel()
        results = SearchIndex()
        scope = nil
        searched = ""
        searchError = ""
        searching = false
    }

    func selectScope(_ selected: CatalogKind?) {
        if results.combined || selected.map({ results.groups[$0] != nil }) == true {
            catalogTask?.cancel()
            pendingGroup = nil
            failedGroup = nil
            searching = false
            searchError = ""
            scope = selected
        } else {
            term = searched
            search(kind: selected)
        }
    }

    func search(next: Bool = false, kind: CatalogKind? = nil, refresh: Bool = false) {
        guard !closed else { return }
        let query = next ? searched : term.trimmingCharacters(in: .whitespacesAndNewlines)
        let storefront = next ? lastRegion : region
        let offset = next ? (more ?? 0) : 0
        if next && more == nil { return }
        if !next { clearSearch(); scope = kind }
        let selected = scope
        guard !query.isEmpty, !searching else { return }
        searching = true
        searched = query
        lastRegion = storefront
        searchError = ""
        catalogTask = Task {
            defer { if !Task.isCancelled { searching = false } }
            do {
                let result = try await api.search(query, region: storefront, offset: offset, publicCache: session.state == "needs_login", kind: selected, refresh: refresh)
                guard !Task.isCancelled else { return }
                results.receive(result, kind: selected, offset: offset)
            } catch {
                guard !Task.isCancelled else { return }
                searchError = (error as? ProbeError)?.message ?? "无法连接在线曲库，请稍后再试"
            }
        }
    }

    var currentTransfer: QueueEntry? {
        activeJobs.first { $0.status == "running" } ?? activeJobs.first { $0.status == "cancelling" } ?? activeJobs.first
    }

    func monitor() async {
        while !closed && !Task.isCancelled {
            if smokePreviewJobs == nil && !changingJobs {
                let version = historyVersion
                do {
                    let result = try await api.activeJobs()
                    if !closed && smokePreviewJobs == nil && version == historyVersion {
                        monitorAt = clockMS
                        activeJobs = (result.jobs ?? []).filter(\.active)
                        monitorUnavailable = false
                    }
                } catch {
                    if !Task.isCancelled { monitorUnavailable = true; activeJobs = [] }
                }
            }
            do { try await Task.sleep(for: .seconds(activeJobs.isEmpty ? 3 : 1)) } catch { return }
        }
    }

    func changePage(_ filter: HistoryFilter, offset: Int = 0) {
        historyVersion += 1
        expandedJobID = nil
        feedback = nil
        page = HistoryPage(filter: filter, offset: max(0, offset))
        jobs.removeAll()
        jobsRead = false
        hasMore = false
        jobNotice = ""
        Task { await refresh() }
    }

    func heading(_ entry: QueueEntry) -> String {
        if let name = entry.title?.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty { return name }
        return titles[entry.id] ?? entry.heading
    }

    private func resolveTitles() {
        guard titleTask == nil, !PreferencesStore.smoke else { return }
        let missing = jobs.filter { ($0.title ?? "").isEmpty && !lookedUp.contains($0.id) }
        guard !missing.isEmpty else { return }
        titleTask = Task {
            defer { titleTask = nil }
            for job in missing {
                guard !Task.isCancelled, !closed, jobs.contains(where: { $0.id == job.id }) else { return }
                lookedUp.insert(job.id)
                let raw = job.url ?? ""
                if let name = titleCache.title(raw) { titles[job.id] = name; continue }
                let result: CatalogResult?
                if let target = SharedMusicLink.libraryTarget(raw) {
                    guard session.state == "authenticated" else { continue }
                    result = try? await api.libraryPlaylists(region: target.region, playlist: target.id)
                } else if let destination = SharedMusicLink.destination(raw) {
                    result = try? await api.catalogDetail(destination)
                } else { continue }
                if let title = result?.resource?.title, !title.isEmpty, !Task.isCancelled, !closed,
                   jobs.contains(where: { $0.id == job.id }) {
                    titles[job.id] = title
                    titleCache.save(title, url: raw)
                }
            }
        }
    }

    func reveal(_ job: QueueEntry) async {
        guard !PreferencesStore.smoke, !closed else { return }
        guard operation == nil else { return }
        operation = (job.id, "正在定位…")
        feedback = nil
        defer { operation = nil }
        do {
            let location = try await api.location(job.id).validated()
            guard !closed else { return }
            if let file = location.file { NSWorkspace.shared.activateFileViewerSelecting([file]) }
            else { NSWorkspace.shared.selectFile(nil, inFileViewerRootedAtPath: location.directory.path) }
        } catch { report("无法在 Finder 中定位，请检查目录是否存在", for: job.id) }
    }

    func prepareBatch() async {
        guard operation == nil, cancelling == nil, !closed, !PreferencesStore.smoke, !changingJobs else { return }
        changingJobs = true
        defer { changingJobs = false }
        do {
            let targets = try await api.retryTargets()
            guard !closed else { return }
            retrySelection = targets
            jobNotice = targets.isEmpty ? "没有可重试的失败曲目" : ""
        } catch { jobNotice = "无法读取全部历史任务" }
    }

    func retryBatch(_ targets: [RetryTarget]) async {
        guard !closed, !PreferencesStore.smoke, !changingJobs, !targets.isEmpty else { return }
        changingJobs = true
        historyVersion += 1
        var done = 0
        for (index, target) in targets.enumerated() {
            if closed || Task.isCancelled { break }
            jobNotice = "正在重新排队 \(index + 1) / \(targets.count)"
            do { try await api.retry(target.id, attempt: target.attempt); done += 1 }
            catch { continue }
        }
        journal.record(.retry, .accepted, count: done)
        journal.record(.retry, .failed, count: targets.count - done)
        jobNotice = "已重新排队 \(done) 项" + (done < targets.count ? "，\(targets.count - done) 项已变化或未能加入" : "")
        changingJobs = false
        await refresh()
    }

    func perform(_ action: JobCommand, on job: QueueEntry) async {
        guard !PreferencesStore.smoke, !closed, !changingJobs, cancelling == nil, !creating, operation == nil, !job.active else { return }
        operation = (job.id, action.deleting ? "正在删除…" : "正在重新排队…")
        feedback = nil
        defer { operation = nil }
        changingJobs = true
        historyVersion += 1
        jobNotice = ""
        do {
            if action.deleting {
                try await api.removeJob(job.id, includingFiles: action == .files)
                jobs.removeAll { $0.id == job.id }
                titleCache.remove(job.url ?? "")
                titles[job.id] = nil
                if expandedJobID == job.id { expandedJobID = nil }
                if selectedJobID == job.id { closeJob() }
                jobNotice = action == .files ? "已删除任务及文件" : "已删除记录，文件已保留"
            } else {
                try await api.retry(job.id)
                journal.record(.retry, .accepted)
                report("已重新排队", for: job.id)
            }
        } catch {
            if !action.deleting { journal.record(.retry, .failed) }
            report((error as? ProbeError)?.message ?? "操作未完成，请刷新任务状态", for: job.id)
        }
        changingJobs = false
        await refresh()
    }

    func refresh() async {
        guard !closed, !refreshing, !creating, !changingJobs, cancelling == nil else { return }
        if let smokePreviewJobs {
            jobs = smokePreviewJobs
            jobsRead = true
            jobError = ""
            return
        }
        refreshing = true
        let version = historyVersion
        defer {
            refreshing = false
            if version != historyVersion && !closed { Task { await refresh() } }
        }
        do {
            let result = try await api.history(page)
            guard !closed, !Task.isCancelled, version == historyVersion, smokePreviewJobs == nil else { return }
            jobs = result.jobs ?? []
            hasMore = result.hasMore == true
            if jobs.isEmpty && page.offset > 0 { changePage(page.filter, offset: page.offset - 30); return }
            resolveTitles()
            if let id = selectedJobID {
                if let current = jobs.first(where: { $0.id == id }) { selectedJobCache = current }
                else if !activeJobs.contains(where: { $0.id == id }) {
                    let current = try await api.job(id)
                    guard !closed, version == historyVersion, id == selectedJobID else { return }
                    selectedJobCache = current
                }
            }
            jobsRead = true
            jobError = ""
        } catch {
            if !Task.isCancelled { jobError = "任务列表刷新失败，请检查本地服务" }
        }
    }

    func recordItems(_ page: JobItemsPage, for job: QueueEntry) {
        guard (selectedJobID ?? expandedJobID) == job.id else { return }
        progressHistory.record(page, for: job)
    }

    func jobItems(_ id: String, offset: Int, limit: Int = 50) async throws -> JobItemsPage {
        guard !closed else { throw ProbeError("本地服务已停止，请重新连接后再试") }
        if let smokePreviewJobs, smokePreviewJobs.contains(where: { $0.id == id }) {
            let all = smokePreviewItems ?? []
            let start = min(max(0, offset), all.count)
            let end = min(all.count, start + max(1, limit))
            let revision = smokePreviewJobs.first(where: { $0.id == id })?.itemsRevision ?? "preview"
            return JobItemsPage(items: Array(all[start..<end]), total: all.count, revision: revision)
        }
        return try await api.jobItems(id, offset: offset, limit: limit)
    }

    func installSmokePreview(job: QueueEntry, items: [JobItem]) {
        guard CommandLine.arguments.contains("--smoke") else { return }
        historyVersion += 1
        monitorAt = clockMS
        activeJobs = [job]
        smokePreviewJobs = [job]
        smokePreviewItems = items
        jobs = [job]
        jobsRead = true
        jobError = ""
        openJob(job)
    }

    func showHistoryFixture() throws {
        guard PreferencesStore.smoke, let current = smokePreviewJobs?.first else { return }
        let extra = """
        [
          {"id":"demo2","title":"城市夜行","quality":"aac","status":"interrupted","total":8,"succeeded":3,"failed":0,"skipped":0,"unavailable":0},
          {"id":"demo3","title":"海岸线","quality":"alac","status":"partial","total":10,"succeeded":9,"failed":1,"skipped":0,"unavailable":0},
          {"id":"demo4","title":"周末精选","quality":"alac","status":"succeeded","total":16,"succeeded":16,"failed":0,"skipped":0,"unavailable":0},
          {"id":"demo5","title":"午后钢琴","quality":"aac","status":"failed","total":1,"succeeded":0,"failed":1,"skipped":0,"unavailable":0}
        ]
        """
        jobs = [current] + (try JSONDecoder().decode([QueueEntry].self, from: Data(extra.utf8)))
        smokePreviewJobs = jobs
        closeJob()
    }

    func clearSmokePreview() {
        guard CommandLine.arguments.contains("--smoke") else { return }
        historyVersion += 1
        activeJobs = []
        smokePreviewJobs = nil
        smokePreviewItems = nil
        expandedJobID = nil
        closeJob()
        jobs = []
        jobError = ""
    }

    func catalogDownloadIssue(for item: CatalogItem, quality: String) -> String? {
        if smokeCatalogActionsReady { return nil }
        return CatalogActionPolicy.downloadIssue(for: item, sessionState: session.state,
                                                 capabilities: capabilities, capabilitiesError: capabilitiesError,
                                                 quality: quality)
    }

    func catalogDownloadIssue(for quality: String) -> String? {
        if smokeCatalogActionsReady { return nil }
        return CatalogActionPolicy.downloadIssue(sessionState: session.state, capabilities: capabilities,
                                                 capabilitiesError: capabilitiesError, quality: quality)
    }

    func catalogQualityAvailable(_ quality: String) -> Bool {
        smokeCatalogActionsReady || CatalogActionPolicy.qualityAvailable(quality, capabilities: capabilities)
    }

    func canStartCatalogDownload(_ item: CatalogItem) -> Bool {
        item.downloadable == true && item.link != nil && ["songs", "albums", "playlists", "library-playlists"].contains(item.type) &&
            (smokeCatalogActionsReady || CatalogActionPolicy.anyDownloadAvailable(
                sessionState: session.state, capabilities: capabilities, capabilitiesError: capabilitiesError))
    }

    func presentDownload(_ draft: CatalogDownloadDraft) {
        guard !draft.targets.isEmpty else { return }
        downloadDraft = draft
    }

    func dismissDownload() { downloadDraft = nil }

    func installSmokeCatalogActions() {
        guard CommandLine.arguments.contains("--smoke") else { return }
        smokeCatalogActionsReady = true
    }

    func installSmokeActionMenu(_ kind: CatalogKind) {
        guard CommandLine.arguments.contains("--smoke"), [.albums, .artists, .playlists].contains(kind) else { return }
        smokeActionMenu = kind
    }

    func clearSmokeActionMenu() {
        guard CommandLine.arguments.contains("--smoke") else { return }
        smokeActionMenu = nil
    }

    func clearSmokeCatalogActions() {
        guard CommandLine.arguments.contains("--smoke") else { return }
        smokeCatalogActionsReady = false
        downloadDraft = nil
    }

    func loadCapabilities() async {
        guard !closed else { return }
        capabilitiesGeneration += 1
        guard !capabilitiesLoading else { return }
        capabilitiesLoading = true
        defer { capabilitiesLoading = false }
        var generation = capabilitiesGeneration
        while !closed, !Task.isCancelled {
            do {
                let result = try await api.capabilities()
                guard !closed, !Task.isCancelled else { return }
                if generation == capabilitiesGeneration {
                    capabilities = result
                    capabilitiesError = ""
                    return
                }
            } catch {
                guard !Task.isCancelled else { return }
                if generation == capabilitiesGeneration {
                    capabilitiesError = "下载能力刷新失败，请检查本地服务"
                    return
                }
            }
            generation = capabilitiesGeneration
        }
    }

    func creationIssue(for quality: String) -> String? {
        if session.state != "authenticated" { return "请先登录后再下载" }
        if capabilitiesLoading && capabilities == nil { return "正在检查下载能力…" }
        if !capabilitiesError.isEmpty { return capabilitiesError }
        guard let capabilities else { return "下载能力尚未就绪，请刷新" }
        guard capabilities.queue?.state == "ready" else { return "下载队列暂不可用，请检查本地服务" }
        guard capabilities.jobExecutorConfigured == true else { return "下载执行器尚未就绪，请检查登录与运行配置" }
        guard capabilities.qualities?[quality]?.available == true else {
            return "所选音质暂不可用，请先完成登录或配置所需凭据"
        }
        return nil
    }

    private func applyCreated(_ created: [QueueEntry]) {
        historyVersion += 1
        page = HistoryPage()
        let ids = Set(created.map(\.id))
        jobs = Array((created + jobs.filter { !ids.contains($0.id) }).prefix(30))
        activeJobs = created.filter(\.active) + activeJobs.filter { !ids.contains($0.id) }
        jobsRead = true
        jobError = ""
    }

    func create(_ request: CreateJobRequest) async throws -> Int {
        guard !closed else { throw ProbeError("本地服务已停止，请重新连接后再试") }
        guard !creating else { throw ProbeError("已有任务正在提交，请稍候") }
        guard !refreshing, !changingJobs, operation == nil, cancelling == nil else { throw ProbeError("任务状态正在刷新，请稍后再试") }
        guard !CommandLine.arguments.contains("--smoke") else {
            throw ProbeError("自动验收不会创建真实下载任务")
        }
        if let issue = request.validationMessage { throw ProbeError(issue) }
        creating = true
        defer { creating = false }
        return try await submitResolved(request)
    }

    private func submitResolved(_ input: CreateJobRequest) async throws -> Int {
        if let issue = input.validationMessage { throw ProbeError(issue) }
        var urls = [String]()
        for raw in input.urls {
            guard !closed, session.state == "authenticated", let url = SharedMusicLink.validated(raw) else {
                throw ProbeError("请检查登录状态及分享链接")
            }
            if SharedMusicLink.isLibrary(url) { urls.append(url) }
            else {
                do { urls.append(try await api.resolveDownload(url).url) }
                catch let error as URLError {
                    throw ProbeError(error.code == .timedOut ? "解析链接超时，请稍后再试" : "无法连接本地服务，链接尚未提交")
                }
            }
        }
        try Task.checkCancellation()
        if let issue = creationIssue(for: input.quality) { throw ProbeError(issue) }
        guard !closed else { throw ProbeError("本机服务已停止") }
        let request = CreateJobRequest(urls: urls, titles: input.titles, quality: input.quality, existingPolicy: input.existingPolicy)
        let result: QueueResult
        do { result = try await api.createJobs(request) }
        catch is URLError { throw ProbeError("提交中断，请先刷新任务列表，避免重复提交") }
        catch is DecodingError { throw ProbeError("回执格式无效，请先刷新任务列表") }
        guard !closed else { throw ProbeError("连接已断开，请重新连接后刷新队列核对任务") }
        let created = try request.verified(result.jobs)
        if let labels = input.titles {
            for (url, label) in zip(urls, labels) { titleCache.save(label, url: url) }
        }
        applyCreated(created)
        return created.count
    }

    func createCatalogJobs(draft: CatalogDownloadDraft, quality: String, existingPolicy: String) async throws -> Int {
        guard !closed else { throw ProbeError("本地服务已停止，请重新连接后再试") }
        guard !creating else { throw ProbeError("已有任务正在提交，请稍候") }
        guard !CommandLine.arguments.contains("--smoke") else {
            throw ProbeError("自动验收不会创建真实下载任务")
        }
        guard !draft.targets.isEmpty, draft.targets.count <= 100 else { throw ProbeError("请选择 1 至 100 首曲目") }
        if let issue = CatalogActionPolicy.downloadIssue(sessionState: session.state, capabilities: capabilities,
                                                         capabilitiesError: capabilitiesError, quality: quality) {
            throw ProbeError(issue)
        }
        creating = true
        defer { creating = false }
        return try await submitResolved(CreateJobRequest(urls: draft.targets.map(\.url),
            titles: draft.targets.map(\.title), quality: quality, existingPolicy: existingPolicy))
    }

    func cancel(_ job: QueueEntry) async {
        guard !closed, cancelling == nil, !refreshing, !creating, job.canCancel,
              !CommandLine.arguments.contains("--smoke") else { return }
        guard operation == nil, !changingJobs else { return }
        cancelling = job.id
        feedback = nil
        defer { cancelling = nil }
        do {
            let result = try await api.cancelJob(job.id)
            if result.id == job.id, let i = jobs.firstIndex(where: { $0.id == job.id }) { jobs[i] = result }
            jobError = ""
        } catch { report("取消未确认，请刷新任务状态", for: job.id) }
    }
}
