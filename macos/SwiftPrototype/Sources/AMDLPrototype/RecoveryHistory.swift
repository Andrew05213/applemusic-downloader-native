import SwiftUI
import UniformTypeIdentifiers

struct ExportDiagnostics: View {
    @ObservedObject var service: Service
    let title: String
    @State private var busy = false
    @State private var result = ""

    var body: some View {
        HStack {
            if !result.isEmpty { Text(result).foregroundStyle(.secondary) }
            Button(busy ? "正在导出…" : title) {
                let panel = NSSavePanel()
                panel.allowedContentTypes = [.json]
                panel.nameFieldStringValue = "AMDL-Diagnostics.json"
                guard panel.runModal() == .OK, let url = panel.url else { return }
                busy = true
                Task {
                    defer { busy = false }
                    do {
                        let data = try await service.diagnostics()
                        try data.write(to: url, options: .atomic)
                        result = "已导出"
                    } catch { result = "导出失败" }
                }
            }.disabled(busy)
        }
    }
}

struct RecoveryHistory: View {
    @ObservedObject var service: Service
    @ObservedObject var library: Library
    @State private var snapshot: [QueueEntry]?
    @State private var live = false
    @State private var loading = false
    @State private var refresh = 0

    private var entries: [QueueEntry]? {
        if PreferencesStore.smoke, let sample = service.smokeHistory { return sample }
        return snapshot ?? service.lastHistory
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            HStack {
                Text("下载任务").font(.system(size: 28, weight: .bold))
                Spacer()
                if service.historyAPI != nil && service.smokeHistory == nil {
                    Button("刷新", systemImage: "arrow.clockwise") { refresh += 1 }
                        .disabled(loading)
                }
                Button("账号与服务") { service.settings.page = .account; library.page = .service }
            }
            Label(live ? "音乐服务未就绪 · 只读" : (entries == nil ? "正在等待音乐服务" : "音乐服务未就绪 · 上次记录，仅供参考"),
                  systemImage: "clock.arrow.circlepath").foregroundStyle(.secondary)
            if let entries, !entries.isEmpty {
                List(entries) { job in
                    HStack(spacing: 12) {
                        Circle().fill(job.statusInk).frame(width: 8, height: 8)
                        Text(job.heading).font(.headline).lineLimit(1)
                        Spacer()
                        Text(job.counts).monospacedDigit().foregroundStyle(.secondary)
                        Text(job.label)
                    }.padding(.vertical, 8)
                }.listStyle(.inset)
            } else if loading {
                ProgressView()
            } else {
                ContentUnavailableView(entries == nil ? "暂时无法读取记录" : "暂无下载任务",
                                       systemImage: "tray")
            }
            Spacer(minLength: 0)
        }
        .padding(28)
        .task(id: service.historyAPI.map { ObjectIdentifier($0) }) {
            live = false
            refresh += 1
        }
        .task(id: refresh) {
            guard let api = service.historyAPI, service.smokeHistory == nil else { loading = false; return }
            loading = true
            let page = try? await api.history(HistoryPage())
            guard !Task.isCancelled, service.historyAPI === api else { return }
            loading = false
            live = page != nil
            if let page { snapshot = page.jobs ?? [] }
        }
    }
}
