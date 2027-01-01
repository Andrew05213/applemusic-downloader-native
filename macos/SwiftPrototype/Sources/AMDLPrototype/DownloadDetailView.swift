import Foundation
import SwiftUI

enum DownloadFormat {
    static func bytes(_ raw: Int64) -> String {
        var value = Double(max(0, raw))
        let units = ["B", "KiB", "MiB", "GiB"]
        var unit = 0
        while value >= 1024 && unit < units.count - 1 {
            value /= 1024
            unit += 1
        }
        return String(format: unit == 0 ? "%.0f %@" : "%.1f %@", value, units[unit] as NSString)
    }

    static func phase(_ raw: String) -> String {
        ["preparing": "正在解析", "downloading": "正在下载", "processing": "正在处理",
         "decrypting": "正在解密", "tagging": "正在写入标签", "publish": "正在保存"][raw] ?? "正在处理"
    }

    static func failure(_ item: JobItem) -> String {
        let last = failure(code: item.errorCode ?? item.firstErrorCode, message: item.errorMessage)
        guard item.status == "failed", let first = item.firstErrorCode, !first.isEmpty,
              let final = item.errorCode, first != final else { return last }
        return last + " 首次失败：" + failure(code: first, message: nil)
    }

    static func failure(code: String?, message: String?) -> String {
        switch code ?? "" {
        case "retry_item_not_observed": return "未收到曲目处理记录，请导出诊断。"
        case "retry_source_missing": return "歌单已更新，未找到原曲目。"
        case "duplicate_track": return "歌单中已有同一目录曲目，本条已跳过。"
        case "session_verification_pending": return "等待 Music 会话恢复后自动续跑。"
        case "license_failed": return "解密许可获取失败，请检查登录、地区与订阅权限。"
        case "session_rejected": return "授权被拒绝，请在“账号与服务”重新验证会话。"
        case "resource_forbidden": return "资源访问被拒绝，请检查账号地区和订阅权限。"
        case "resource_not_found", "track_unavailable": return "当前地区找不到可下载版本。"
        case "catalog_token_failed": return "目录令牌获取失败，请检查服务与网络。"
        case "disk_full": return "下载盘空间不足，请清理空间后重试。"
        case "permission_denied", "output_failed": return "无法写入下载位置，请检查目录权限和文件占用。"
        case "decryption_failed": return "媒体解密失败，请检查解密服务后重试。"
        case "validation_failed": return "音频完整性校验失败，当前文件未视为完成。"
        case "quality_unavailable": return "此曲暂不提供所选音质。"
        case "metadata_failed": return "目录元数据解析失败，请检查地区和网络后重试。"
        case "manifest_failed", "manifest_empty_transient": return "媒体地址暂不可用，请稍后重试。"
        case "media_resume_rejected": return "媒体版本或范围已变化，已停止续传，请重新下载此曲。"
        case "muxing_failed": return "音频封装失败，未保存最终文件。请导出诊断。"
        case "manifest_response_invalid", "manifest_lookup_rejected": return "媒体地址响应无效，请检查服务状态。"
        case "manifest_read_failed", "manifest_lookup_failed": return "无法读取媒体清单，请检查网络后重试。"
        case "manifest_queue_timeout_transient": return "媒体地址请求排队超时，请稍后重试。"
        case "playlist_pagination_failed": return "未能读取完整歌单，请刷新后重试。"
        case "catalog_track_missing", "track_source_missing": return "未匹配到对应曲目，请检查歌单与地区。"
        case "track_type_unsupported": return "当前曲目类型不支持下载。"
        case "media_http2_transient": return "服务器中断了 HTTP/2 传输，请检查网络后重试。"
        case "media_resume_unavailable_transient": return "服务器未提供续传信息，请重新下载此曲。"
        case "media_resume_exhausted": return "传输反复中断，已达到续传次数上限。"
        case "playlist_not_found": return "歌单不存在或在当前地区不可用。"
        case "playlist_no_downloadable_tracks": return "歌单没有可下载的曲目，请查看明细。"
        case "download_result_missing": return "下载结果未确认，请检查文件后重试失败项。"
        default:
            if let code, code.hasSuffix("_transient") {
                let stage = code.hasPrefix("metadata_") ? "目录解析" :
                    (code.hasPrefix("manifest_") ? "媒体地址解析" : (code.hasPrefix("media_") ? "媒体传输" : "下载"))
                if code.hasSuffix("_dns_transient") { return stage + "无法解析服务器地址，请检查 DNS 或代理。" }
                if code.hasSuffix("_timeout_transient") { return stage + "超时，请检查网络或本地服务。" }
                if code.hasSuffix("_connection_transient") { return stage + "连接中断，请检查网络后重试。" }
                if message?.contains("HTTP 429") == true { return "请求过于频繁，请稍后重试（HTTP 429）。" }
                if message?.range(of: #"HTTP 5([0-9]{2}|xx)"#, options: .regularExpression) != nil {
                    return "服务器暂时不可用，请稍后重试（HTTP 5xx）。"
                }
                return stage + "暂时遇到网络问题，请稍后重试。"
            }
            if let message = message?.trimmingCharacters(in: .whitespacesAndNewlines), !message.isEmpty {
                return "失败原因：" + String(message.prefix(400))
            }
            return "未获得明确失败原因，请导出诊断以便排查。"
        }
    }
}

struct DownloadDetailView: View {
    @ObservedObject var online: Online
    let initial: QueueEntry
    var inline = false
    @State private var items = [JobItem]()
    @State private var pageTotal = 0
    @State private var offset = 0
    @State private var loadingItems = false
    @State private var itemsError = ""
    @State private var reloadToken = 0
    @State private var confirmCancel = false
    private let pageSize = 50

    private var job: QueueEntry { inline ? initial : (online.selectedJob ?? initial) }
    private var now: Int64 { Int64(Date().timeIntervalSince1970 * 1000) }
    private var itemTotal: Int { max(pageTotal, job.itemCount ?? 0, items.count) }
    private var loadKey: String {
        "\(job.id)|\(job.itemsRevision ?? "")|\(job.itemCount ?? 0)|\(offset)|\(reloadToken)"
    }

    var body: some View {
        Group {
            if inline { tracksCard } else { fullDetail }
        }
        .task(id: loadKey) { await loadItems() }
        .onChange(of: job.id) { _, _ in
            offset = 0
            items = []
            pageTotal = 0
            itemsError = ""
        }
        .confirmationDialog("确定取消此下载任务？", isPresented: $confirmCancel) {
            Button("取消任务", role: .destructive) { Task { await online.cancel(job) } }
            Button("保留任务", role: .cancel) {}
        } message: { Text(online.heading(job)) }
    }

    private var fullDetail: some View {
        VStack(alignment: .leading, spacing: 11) {
            heading
            progressCard
            if let failure = jobFailure {
                Label(failure, systemImage: "exclamationmark.triangle.fill")
                    .font(.system(size: 12.5)).foregroundStyle(.orange).lineLimit(2)
                    .padding(.horizontal, 12).padding(.vertical, 7)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Color.orange.opacity(0.1), in: RoundedRectangle(cornerRadius: 9))
            }
            tracksCard
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }

    private var heading: some View {
        HStack(spacing: 10) {
            Button { online.closeJob() } label: {
                Label("下载任务", systemImage: "chevron.left")
                    .font(.system(size: 14, weight: .medium))
                    .padding(.horizontal, 9).frame(height: 30)
                    .contentShape(Rectangle())
            }.buttonStyle(.plain).help("返回下载任务")
            Divider().frame(height: 22)
            VStack(alignment: .leading, spacing: 2) {
                Text(online.heading(job)).font(.system(size: 22, weight: .bold)).lineLimit(1)
                    .help(job.url ?? job.heading)
                Text("\(job.qualityLabel) · \(job.policyLabel) · 任务 \(String(job.id.prefix(8)))")
                    .font(.system(size: 12)).foregroundStyle(.secondary).lineLimit(1)
            }
            Spacer(minLength: 8)
            if online.refreshing { ProgressView().controlSize(.small) }
            statusPill
            JobCommands(online: online, job: job)
            Button { Task { await online.refresh() } } label: {
                Image(systemName: "arrow.clockwise").frame(width: 28, height: 28)
                    .contentShape(Rectangle())
            }.buttonStyle(.plain).disabled(online.refreshing).help("立即刷新任务详情")
            if job.canCancel {
                Button("取消任务", role: .destructive) { confirmCancel = true }
                    .controlSize(.small).disabled(online.cancelling != nil)
            }
        }
    }

    private var statusPill: some View {
        HStack(spacing: 5) {
            Circle().fill(statusColor).frame(width: 6, height: 6)
            Text(job.waitingForSession == true ? "等待会话恢复" : job.label)
                .font(.system(size: 12, weight: .semibold))
        }
        .foregroundStyle(statusColor)
        .padding(.horizontal, 9).frame(height: 25)
        .background(statusColor.opacity(0.13), in: Capsule())
    }

    private var progressCard: some View {
        let progress = online.progressHistory.progress(job, at: now)
        return VStack(spacing: 10) {
            HStack(alignment: .center, spacing: 16) {
                VStack(alignment: .leading, spacing: 6) {
                    HStack(alignment: .firstTextBaseline) {
                        Text(progress.weighted && progress.known ? "预估总体进度" : "下载进度")
                            .font(.system(size: 12, weight: .medium)).foregroundStyle(.secondary)
                        Spacer()
                        Text(progress.known ? progress.percent + "%" : "等待进度")
                            .font(.system(size: 24, weight: .bold)).monospacedDigit()
                            .foregroundStyle(progress.known ? Color.primary : Color.secondary)
                    }
                    progressBar(progress)
                    HStack(spacing: 6) {
                        Text("已处理 \(progress.done) / \(progress.total) 首")
                        if let amount = job.transferAmount(at: now) {
                            Text("· \(amount)").lineLimit(1).help(amount)
                        }
                    }.font(.system(size: 11.5)).foregroundStyle(.secondary).lineLimit(1)
                }.frame(maxWidth: .infinity)
                Divider().frame(height: 56)
                VStack(alignment: .leading, spacing: 3) {
                    Text("实时速度").font(.system(size: 12, weight: .medium)).foregroundStyle(.secondary)
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Text(job.realtimeSpeed(at: now) ?? "—")
                            .font(.system(size: 22, weight: .bold)).monospacedDigit()
                        if job.realtimeSpeed(at: now) != nil {
                            Image(systemName: "arrow.down").font(.system(size: 11, weight: .bold)).foregroundStyle(Color.rose)
                        }
                    }
                    Text(job.phaseLabel(at: now)).font(.system(size: 12)).foregroundStyle(.secondary)
                }.frame(width: 164, alignment: .leading)
            }
            Divider()
            HStack(spacing: 4) {
                statistic("成功", job.succeeded, .green)
                statistic("失败", job.failed, .red)
                statistic("跳过", job.skipped, .orange)
                statistic("不可用", job.unavailable, .secondary)
            }
        }
        .padding(.horizontal, 14).padding(.vertical, 11)
        .background(Color.primary.opacity(0.04), in: RoundedRectangle(cornerRadius: 13))
        .overlay(RoundedRectangle(cornerRadius: 13).stroke(Color.primary.opacity(0.07)))
    }

    @ViewBuilder private func progressBar(_ progress: QueueProgress) -> some View {
        if progress.known {
            GeometryReader { proxy in
                ZStack(alignment: .leading) {
                    Capsule().fill(Color.primary.opacity(0.1))
                    Capsule().fill(LinearGradient(colors: [Color.rose, Color.accentHighlight],
                                                  startPoint: .leading, endPoint: .trailing))
                        .frame(width: proxy.size.width * progress.fraction)
                }
            }.frame(height: 8)
            .accessibilityElement().accessibilityLabel("下载进度")
            .accessibilityValue(progress.percent + "%")
        } else {
            ProgressView().progressViewStyle(.linear).tint(Color.rose).frame(height: 8)
                .accessibilityLabel("等待有效进度")
        }
    }

    private func statistic(_ title: String, _ value: Int, _ color: Color) -> some View {
        HStack(spacing: 5) {
            Circle().fill(color.opacity(0.85)).frame(width: 6, height: 6)
            Text(title).foregroundStyle(.secondary)
            Text("\(value)").fontWeight(.semibold).monospacedDigit()
        }.font(.system(size: 12)).frame(maxWidth: .infinity, alignment: .leading)
    }

    private var tracksCard: some View {
        VStack(spacing: 0) {
            HStack(spacing: 5) {
                Text("曲目明细").font(.system(size: 16, weight: .semibold))
                Text("（\(itemTotal) 首）").font(.system(size: 13)).foregroundStyle(.secondary)
                Spacer()
                if loadingItems { ProgressView().controlSize(.mini) }
                if job.waitingForSession == true {
                    Label("等待会话恢复", systemImage: "pause.circle").font(.system(size: 12)).foregroundStyle(.orange)
                } else if job.active {
                    Label("实时更新", systemImage: "dot.radiowaves.left.and.right")
                        .font(.system(size: 12)).foregroundStyle(Color.rose)
                }
            }.padding(.horizontal, 12).frame(height: 36)
            Divider()
            trackContent
            if !inline || itemTotal > pageSize || offset > 0 {
                Divider()
                HStack {
                    Button("上一页") { offset = max(0, offset - pageSize) }
                        .disabled(offset == 0 || loadingItems)
                    Spacer()
                    Text(pageRange).font(.system(size: 12)).monospacedDigit().foregroundStyle(.secondary)
                    Spacer()
                    Button("下一页") { offset += pageSize }
                        .disabled(offset + pageSize >= itemTotal || loadingItems)
                }.controlSize(.small).padding(.horizontal, 10).frame(height: 34)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .background(Color.primary.opacity(0.035), in: RoundedRectangle(cornerRadius: 13))
        .overlay(RoundedRectangle(cornerRadius: 13).stroke(Color.primary.opacity(0.065)))
    }

    @ViewBuilder private var trackContent: some View {
        if !itemsError.isEmpty {
            VStack(spacing: 7) {
                Label(itemsError, systemImage: "exclamationmark.triangle").foregroundStyle(.orange)
                Button("重试加载") { reloadToken += 1 }.controlSize(.small)
            }.frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if items.isEmpty {
            VStack(spacing: 7) {
                if loadingItems || job.active { ProgressView().controlSize(.small) }
                else { Image(systemName: "music.note.list").font(.system(size: 24)).foregroundStyle(.tertiary) }
                Text(loadingItems || job.active ? "正在解析曲目…" : "暂无曲目明细")
                    .font(.system(size: 13)).foregroundStyle(.secondary)
            }.frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
            ScrollView {
                LazyVStack(spacing: 0) {
                    ForEach(Array(items.enumerated()), id: \.element.id) { index, item in
                        trackRow(item, index: offset + index)
                    }
                }
            }.scrollIndicators(.automatic)
        }
    }

    private func trackRow(_ item: JobItem, index: Int) -> some View {
        let paused = job.waitingForSession == true && item.status == "interrupted" && item.errorCode == "session_verification_pending"
        let live = item.status == "running" ? job.liveProgress(for: item.sourceId, at: now) : nil
        let failure = paused ? "恢复后自动续跑未完成的曲目。" : itemFailure(item)
        return VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 9) {
                Text(String(format: "%02d", index + 1)).font(.system(size: 11)).monospacedDigit()
                    .foregroundStyle(.tertiary).frame(width: 22, alignment: .trailing)
                Image(systemName: itemSymbol(item.status, paused: paused)).font(.system(size: 15))
                    .foregroundStyle(itemColor(item.status, paused: paused)).frame(width: 18)
                Text(item.title).font(.system(size: 14)).lineLimit(1).help(item.title)
                Spacer(minLength: 8)
                if let live {
                    Text("\(Int((live.progress * 100).rounded()))%").font(.system(size: 11)).monospacedDigit()
                        .foregroundStyle(Color.rose)
                    ProgressView(value: max(0, min(1, live.progress))).progressViewStyle(.linear)
                        .tint(Color.rose).frame(width: 58)
                }
                Text(paused ? "等待恢复" : item.label).font(.system(size: 12, weight: .medium))
                    .foregroundStyle(itemColor(item.status, paused: paused)).frame(width: 74, alignment: .trailing)
            }.frame(height: 28)
            if let failure {
                Text(failure).font(.system(size: 12)).foregroundStyle(.orange).lineLimit(2).help(failure)
                    .padding(.leading, 58).padding(.bottom, 5).padding(.trailing, 8)
            }
        }
        .padding(.horizontal, 10).padding(.vertical, 3)
        .overlay(alignment: .bottom) { Divider().padding(.leading, 52) }
    }

    private var pageRange: String {
        guard itemTotal > 0 else { return "0 首" }
        if items.isEmpty { return loadingItems ? "正在加载…" : "0 / \(itemTotal) 首" }
        return "\(offset + 1)–\(offset + items.count) / \(itemTotal) 首"
    }

    private var jobFailure: String? {
        if job.waitingForSession == true { return "等待 Music 会话恢复；完成重新验证后，未完成的曲目会自动继续。" }
        guard ["failed", "partial", "interrupted"].contains(job.status) else { return nil }
        let problem = job.errorCode == nil || job.errorCode == "execution_failed" ? job.firstFailedItem : nil
        return DownloadFormat.failure(code: problem?.errorCode ?? job.errorCode,
                                      message: problem?.errorMessage ?? job.errorMessage)
    }

    private func itemFailure(_ item: JobItem) -> String? {
        guard ["failed", "unavailable", "interrupted"].contains(item.status) ||
                (item.status == "skipped" && (item.errorCode == "duplicate_track" || item.firstErrorCode == "duplicate_track")) else { return nil }
        return DownloadFormat.failure(item)
    }

    private var statusColor: Color {
        switch job.status {
        case "running": .rose
        case "succeeded": .green
        case "partial", "interrupted", "cancelling": .orange
        case "failed": .red
        default: .secondary
        }
    }

    private func itemColor(_ status: String, paused: Bool) -> Color {
        if paused { return .orange }
        switch status {
        case "running": return .rose
        case "succeeded": return .green
        case "failed": return .red
        case "skipped", "interrupted", "unavailable": return .orange
        default: return .secondary
        }
    }

    private func itemSymbol(_ status: String, paused: Bool) -> String {
        if paused { return "pause.circle.fill" }
        switch status {
        case "running": return "arrow.down.circle.fill"
        case "succeeded": return "checkmark.circle.fill"
        case "failed": return "xmark.circle.fill"
        case "skipped": return "minus.circle.fill"
        case "interrupted": return "pause.circle.fill"
        case "unavailable": return "exclamationmark.circle.fill"
        case "cancelled": return "xmark.circle"
        default: return "circle"
        }
    }

    @MainActor private func loadItems() async {
        guard (job.itemCount ?? 0) > 0 || pageTotal > 0 || job.total > 0 else {
            items = []
            return
        }
        loadingItems = true
        defer { loadingItems = false }
        let id = job.id, start = offset
        do {
            let page = try await online.jobItems(id, offset: start, limit: pageSize)
            guard !Task.isCancelled, job.id == id, offset == start else { return }
            guard page.items.count <= pageSize, page.total >= 0, !page.revision.isEmpty else {
                throw ProbeError("曲目明细分页无效")
            }
            online.recordItems(page, for: job)
            items = page.items
            pageTotal = page.total
            if page.total > 0, start >= page.total {
                offset = max(0, ((page.total - 1) / pageSize) * pageSize)
                return
            }
            itemsError = ""
        } catch {
            if !Task.isCancelled, job.id == id, offset == start {
                itemsError = (error as? ProbeError)?.message ?? "曲目明细加载失败，请稍后重试"
            }
        }
    }
}
