import SwiftUI

struct HistoryControls: View {
    @ObservedObject var online: Online
    var body: some View {
        HStack(spacing: 10) {
            Text("下载历史").font(.system(size: 18, weight: .semibold))
            Picker("状态", selection: Binding(get: { online.page.filter }, set: { online.changePage($0) })) {
                ForEach(HistoryFilter.allCases, id: \.self) { filter in Text(filter.title).tag(filter) }
            }.labelsHidden().frame(width: 113)
            Button { online.changePage(online.page.filter, offset: online.page.offset - 30) } label: {
                Image(systemName: "chevron.left")
            }.disabled(online.page.offset == 0).help("上一页")
            Text("第 \(online.page.offset / 30 + 1) 页").monospacedDigit()
            Button { online.changePage(online.page.filter, offset: online.page.offset + 30) } label: {
                Image(systemName: "chevron.right")
            }.disabled(!online.hasMore).help("下一页")
            Spacer()
            Button("重试全部失败项") { Task { await online.prepareBatch() } }
                .disabled(PreferencesStore.smoke || online.changingJobs || online.cancelling != nil)
        }
        .alert("重试全部历史记录中 \(online.retrySelection.count) 个任务的失败曲目？",
               isPresented: Binding(get: { !online.retrySelection.isEmpty },
                                    set: { if !$0 { online.retrySelection = [] } }),
               presenting: online.retrySelection) { targets in
            Button("重试") { Task { await online.retryBatch(targets) } }
            Button("取消", role: .cancel) {}
        } message: { _ in Text("保留已成功的曲目，已中断的任务保持暂停。") }
    }
}

struct JobCommands: View {
    @ObservedObject var online: Online
    let job: QueueEntry
    @State private var action: JobCommand?
    var body: some View {
        Menu {
            Button("在 Finder 中显示", systemImage: "folder") { Task { await online.reveal(job) } }
            if job.active {
                if job.waitingForSession == true {
                    Button("继续", systemImage: "play") { online.submit(.recheck) }.disabled(online.signing)
                }
            } else {
                if job.status == "interrupted" { option(.resume, "play") }
                if ["partial","failed","cancelled"].contains(job.status) { option(.retry, "arrow.clockwise") }
                Divider()
                option(.record, "minus.circle")
                option(.files, "trash")
            }
        } label: {
            Image(systemName: "ellipsis.circle").font(.system(size: 17)).frame(width: 27, height: 28)
        }.menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize()
            .disabled(online.changingJobs || online.cancelling != nil || PreferencesStore.smoke)
            .help("任务操作")
            .alert(action?.rawValue ?? "确认操作", isPresented: Binding(
                get: { action != nil }, set: { if !$0 { action = nil } }
            ), presenting: action) { choice in
                Button(choice.rawValue, role: choice.deleting ? .destructive : nil) {
                    Task { await online.perform(choice, on: job) }
                }
                Button("取消", role: .cancel) {}
            } message: { choice in Text(online.heading(job) + "\n" + choice.explanation) }
    }

    private func option(_ option: JobCommand, _ symbol: String) -> some View {
        Button(role: option.deleting ? .destructive : nil) { action = option } label: {
            Label(option.rawValue, systemImage: symbol)
        }
    }
}

struct TransferPulse: View {
    @ObservedObject var online: Online
    @ObservedObject var library: Library
    var body: some View {
        if let job = online.currentTransfer {
            let now = Int64(Date().timeIntervalSince1970 * 1000)
            let progress = job.progress(at: now)
            Button {
                online.openJob(job)
                library.page = .downloads
            } label: {
                HStack(spacing: 9) {
                    Image(systemName: "arrow.down.circle.fill").foregroundStyle(Color.rose).font(.title3)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(online.heading(job)).lineLimit(1).font(.system(size: 13, weight: .medium))
                        ProgressView(value: progress.fraction).tint(Color.rose).controlSize(.small)
                    }.frame(maxWidth: 125)
                    if progress.known { Text(progress.percent + "%") }
                    Text(job.realtimeSpeed(at: now) ?? job.phaseLabel(at: now))
                        .foregroundStyle(.secondary)
                }.font(.system(size: 13)).monospacedDigit().lineLimit(1).contentShape(Rectangle())
            }.buttonStyle(.plain).help("打开下载任务 · " + online.heading(job))
        } else if online.monitorUnavailable {
            Image(systemName: "exclamationmark.circle").foregroundStyle(.orange).help("下载状态暂不可用")
        }
    }
}

struct TransferCount: View {
    @ObservedObject var online: Online
    var body: some View {
        if !online.activeJobs.isEmpty {
            Text(online.activeJobs.count >= 100 ? "100+" : String(online.activeJobs.count))
                .font(.system(size: 13, weight: .medium)).foregroundStyle(Color.rose)
        }
    }
}
