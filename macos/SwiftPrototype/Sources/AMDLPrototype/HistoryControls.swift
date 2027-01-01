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
                .disabled(PreferencesStore.smoke || online.operation != nil || online.changingJobs || online.cancelling != nil)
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
        HStack(spacing: 8) {
            if job.active && job.waitingForSession == true {
                Button("继续") { online.submit(.recheck, forJob: job.id) }.disabled(online.signing)
            } else if job.status == "interrupted" {
                Button(JobCommand.resume.rawValue) { action = .resume }
            } else if ["partial", "failed", "cancelled"].contains(job.status) {
                Button(JobCommand.retry.rawValue) { action = .retry }
            }
            Button { Task { await online.reveal(job) } } label: {
                Label("在 Finder 中显示", systemImage: "folder").labelStyle(.iconOnly)
                    .font(.system(size: 16)).frame(width: 26, height: 26).contentShape(Rectangle())
            }.buttonStyle(.plain).help("在 Finder 中显示")
            if !job.active {
                Menu {
                    option(.record, "minus.circle")
                    option(.files, "trash")
                } label: {
                    Image(systemName: "ellipsis.circle").font(.system(size: 17)).frame(width: 26, height: 26)
                }.menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize().help("任务操作")
            }
        }.controlSize(.small)
        .disabled(online.operation != nil || online.changingJobs || online.cancelling != nil || PreferencesStore.smoke)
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
        TimelineView(.periodic(from: .now, by: 1)) { tick in
            let now = Int64(tick.date.timeIntervalSince1970 * 1000)
            if online.monitorUnavailable || (online.monitorAt > 0 && now - online.monitorAt > 4500) {
                Label("等待更新", systemImage: "clock").foregroundStyle(.secondary)
                    .help("下载状态暂不可用，正在重试")
            } else if let job = online.currentTransfer {
                indicator(job, now: now)
            }
        }
    }

    private func indicator(_ job: QueueEntry, now: Int64) -> some View {
        let progress = online.progressHistory.progress(job, at: now)
        let speed = ProgressHistory.combinedSpeed(online.activeJobs, at: now)
        let detail = job.received(at: now) ?? "已处理 \(progress.done) / \(progress.total) 首"
        return Button {
            online.openJob(job)
            library.page = .downloads
        } label: {
            HStack(spacing: 8) {
                Image(systemName: "arrow.down.circle.fill").foregroundStyle(Color.rose).font(.title3)
                VStack(alignment: .leading, spacing: 3) {
                    Text(online.heading(job)).fontWeight(.medium).lineLimit(1)
                    Text(detail).foregroundStyle(.secondary).lineLimit(1).minimumScaleFactor(0.8)
                    if progress.known {
                        ProgressView(value: progress.fraction).tint(Color.rose).controlSize(.small)
                    } else {
                        ProgressView().progressViewStyle(.linear).controlSize(.small)
                    }
                }.frame(maxWidth: 210)
                VStack(alignment: .trailing, spacing: 3) {
                    Text(speed.map { DownloadFormat.bytes($0) + "/s" } ?? job.phaseLabel(at: now)).bold()
                    HStack(spacing: 6) {
                        if progress.known { Text(progress.percent + "%") }
                        if online.activeJobs.count > 1 { Text("\(online.activeJobs.count) 项") }
                    }.foregroundStyle(.secondary)
                }.fixedSize()
            }.font(.system(size: 13)).monospacedDigit().lineLimit(1).contentShape(Rectangle())
        }.buttonStyle(.plain).help("\(detail) · \(online.activeJobs.count) 项活动任务")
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
