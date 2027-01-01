import SwiftUI

// Only public catalog identifiers and display titles. Never persist a private
// playlist, a share URL, a query string or the account's local file paths.
struct JobTitleCache {
    let defaults: UserDefaults?
    private let key = "publicJobTitles.v1"

    private func identifier(_ raw: String) -> String? {
        guard let item = SharedMusicLink.destination(raw) else { return nil }
        return "\(item.region)/\(item.kind.rawValue)/\(item.id)"
    }

    private var entries: [[String]] {
        guard let defaults, defaults.object(forKey: BrowseCache.key) as? Int != 0 else { return [] }
        return defaults.array(forKey: key) as? [[String]] ?? []
    }

    func title(_ url: String) -> String? {
        guard let id = identifier(url) else { return nil }
        return entries.first { $0.count == 2 && $0[0] == id }?.last
    }

    func save(_ title: String, url: String) {
        let name = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let defaults, defaults.object(forKey: BrowseCache.key) as? Int != 0,
              !name.isEmpty, let id = identifier(url) else { return }
        let remaining = entries.filter { $0.first != id }
        defaults.set([[id, String(name.prefix(300))]] + Array(remaining.prefix(255)), forKey: key)
    }

    func remove(_ url: String) {
        guard let id = identifier(url) else { return }
        defaults?.set(entries.filter { $0.first != id }, forKey: key)
    }

    func clear() { defaults?.removeObject(forKey: key) }
}

extension QueueEntry {
    var statusInk: Color {
        switch status {
        case "running": return waitingForSession == true ? .orange : .rose
        case "succeeded": return .green
        case "partial", "interrupted", "cancelling": return .orange
        case "failed": return .red
        default: return .secondary
        }
    }

    var counts: String {
        var values: [String] = []
        if total > 0 { values.append("\(total) 首") }
        if succeeded > 0 && succeeded != total { values.append("成功 \(succeeded)") }
        if failed > 0 { values.append("失败 \(failed)") }
        if skipped > 0 { values.append("跳过 \(skipped)") }
        if unavailable > 0 { values.append("不可用 \(unavailable)") }
        return values.joined(separator: " · ")
    }

    var problemText: String? {
        guard ["failed", "partial", "interrupted"].contains(status) else { return nil }
        let problem = errorCode == nil || errorCode == "execution_failed" ? firstFailedItem : nil
        guard problem != nil || errorCode != nil || errorMessage != nil else { return nil }
        return DownloadFormat.failure(code: problem?.errorCode ?? errorCode, message: problem?.errorMessage ?? errorMessage)
    }

    func received(at now: Int64) -> String? {
        if let value = transferAmount(at: now) { return value }
        guard active, let transfer, transfer.isFresh(at: now) else { return nil }
        return "本次已接收 " + DownloadFormat.bytes(transfer.bytes)
    }
}

struct QuickJobBar: View {
    @ObservedObject var online: Online
    @EnvironmentObject private var settings: PreferencesStore
    @ObservedObject var library: Library
    private var link: String { online.quickLink }
    @State private var error = ""

    private var request: CreateJobRequest {
        CreateJobRequest(urlText: link, quality: settings.saved.quality, existingPolicy: settings.saved.existing)
    }

    private var issue: String? {
        if request.urls.count > 1 { return "多个链接请使用批量添加" }
        return request.validationMessage ?? online.creationIssue(for: request.quality)
    }

    private var busy: Bool {
        online.creating || online.operation != nil || online.changingJobs || online.cancelling != nil || online.refreshing
    }

    var body: some View {
        HStack(spacing: 10) {
            HStack(spacing: 7) {
                Image(systemName: "link").foregroundStyle(.secondary)
                TextField("粘贴歌曲、专辑或歌单链接", text: $online.quickLink)
                    .textFieldStyle(.plain).autocorrectionDisabled().disabled(online.creating)
                    .onSubmit { submit() }
                    .onChange(of: link) { _, _ in error = "" }
                if !link.isEmpty {
                    Button { online.quickLink = "" } label: { Image(systemName: "xmark.circle.fill") }
                        .buttonStyle(.plain).foregroundStyle(.secondary).accessibilityLabel("清空链接")
                }
            }.padding(.horizontal, 12).frame(height: 34)
                .background(.primary.opacity(0.055), in: Capsule())
            if online.needsAccount {
                Button(online.session.state == "needs_login" ? "登录后添加" : "继续验证") { library.page = .account }
                    .buttonStyle(.borderedProminent)
            } else {
                Button { submit() } label: { Label("加入任务", systemImage: "plus") }
                    .buttonStyle(.borderedProminent).disabled(busy || issue != nil || PreferencesStore.smoke)
                    .help(issue ?? "使用设置中的默认音质和已有文件策略")
            }
        }
        .font(.system(size: 14)).frame(maxWidth: 495)
        .alert("无法加入任务", isPresented: Binding(get: { !error.isEmpty }, set: { if !$0 { error = "" } })) {
            Button("好") { error = "" }
        } message: { Text(error) }
    }

    private func submit() {
        if online.needsAccount { library.page = .account; return }
        guard !busy, !PreferencesStore.smoke else { return }
        if let issue { error = issue; return }
        let input = request
        Task {
            do {
                _ = try await online.create(input)
                online.quickLink = ""
                online.jobNotice = "已加入下载队列"
            } catch {
                self.error = (error as? ProbeError)?.message ?? "提交未确认，请先刷新任务列表"
            }
        }
    }
}
