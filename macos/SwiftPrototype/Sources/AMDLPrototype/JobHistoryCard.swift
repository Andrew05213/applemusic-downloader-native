import SwiftUI

struct JobHistoryCard: View {
    @ObservedObject var online: Online
    let job: QueueEntry
    let cancel: () -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var expanded: Bool { online.expandedJobID == job.id }
    private var status: String { job.waitingForSession == true ? "等待会话恢复" : job.label }
    private var operation: String? {
        if online.cancelling == job.id { return "正在取消…" }
        return online.operation?.id == job.id ? online.operation?.label : nil
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 9) {
            HStack(spacing: 10) {
                Circle().fill(job.statusInk).frame(width: 9, height: 9)
                Button { online.openJob(job) } label: {
                    HStack(spacing: 6) {
                        Text(online.heading(job)).font(.system(size: 16, weight: .semibold)).lineLimit(1)
                        Image(systemName: "chevron.right").foregroundStyle(.secondary)
                    }.contentShape(Rectangle())
                }.buttonStyle(.plain).help("查看完整任务详情")
                Spacer(minLength: 0)
                JobCommands(online: online, job: job)
                if job.canCancel {
                    Button("取消任务", action: cancel).controlSize(.small)
                        .disabled(online.cancelling != nil || online.changingJobs || online.operation != nil ||
                                  online.refreshing || online.creating || PreferencesStore.smoke)
                }
            }
            HStack(spacing: 10) {
                Text(status).fontWeight(.medium)
                Text(job.counts).foregroundStyle(.secondary).lineLimit(1)
                Spacer(minLength: 0)
                Text(job.qualityLabel).foregroundStyle(.secondary).help(job.policyLabel)
                if max(job.itemCount ?? 0, job.total) > 0 {
                    Button {
                        withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.16)) {
                            online.expandedJobID = expanded ? nil : job.id
                        }
                    } label: {
                        Label(expanded ? "收起" : "曲目", systemImage: expanded ? "chevron.up" : "chevron.down")
                    }.buttonStyle(.borderless).fixedSize()
                }
            }.font(.system(size: 13)).monospacedDigit()
            if job.active {
                TimelineView(.periodic(from: .now, by: 1)) { tick in
                    transfer(at: Int64(tick.date.timeIntervalSince1970 * 1000))
                }
            }
            if let operation {
                HStack { ProgressView().controlSize(.small); Text(operation) }
            } else if let feedback = online.feedback, feedback.id == job.id {
                Text(feedback.text).foregroundStyle(.secondary).lineLimit(2)
            } else if let reason = job.problemText {
                Text(reason).foregroundStyle(.orange).lineLimit(2)
            }
            if expanded {
                DownloadDetailView(online: online, initial: job, inline: true).frame(height: 248)
            }
        }
        .padding(.horizontal, 14).padding(.vertical, 11)
        .background(Color.primary.opacity(0.04), in: RoundedRectangle(cornerRadius: 14))
    }

    private func transfer(at now: Int64) -> some View {
        let progress = online.progressHistory.progress(job, at: now)
        let phase = job.phaseLabel(at: now)
        return VStack(spacing: 6) {
            if progress.known {
                ProgressView(value: progress.fraction).tint(job.statusInk)
            } else {
                ProgressView().progressViewStyle(.linear).tint(job.statusInk)
            }
            HStack(spacing: 12) {
                if progress.known { Text(progress.percent + "%").fontWeight(.semibold) }
                if phase != status { Text(phase).foregroundStyle(.secondary) }
                if let amount = job.received(at: now) { Text(amount).foregroundStyle(.secondary) }
                Spacer()
                if let speed = job.realtimeSpeed(at: now) { Text(speed).font(.system(size: 15, weight: .bold)) }
            }.monospacedDigit().lineLimit(1)
        }
    }
}
