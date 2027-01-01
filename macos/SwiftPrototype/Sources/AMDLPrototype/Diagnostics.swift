import Foundation
import SwiftUI

struct SessionDiagnostics: Decodable {
    struct Failure: Decodable {
        let stage, code: String?
        let at: Int64?
        var attempt, seq, httpStatus: Int?
        var outcome: String?
    }
    let lastFailure: Failure?
    var events: [Failure]?
}

enum LoginFeedback {
    static func step(_ stage: String?) -> String? {
        switch stage {
        case "restore_session", "desktop_recheck": return "正在检查已有会话"
        case "login_start", "desktop_login_submit": return "正在连接账户服务"
        case "device_login", "gsa_authenticate": return "正在验证 Apple 账户"
        case "device_code", "desktop_code": return "正在验证设备验证码"
        case "music_service_start": return "正在启动音乐服务"
        case "music_tokens": return "正在获取音乐会话"
        case "music_storefront": return "正在确认账户地区"
        default: return nil
        }
    }

    static func reason(_ code: String?) -> DiagnosticReason {
        switch code {
        case "native_music_developer_rejected": return .catalog
        case "native_music_user_rejected", "native_session_unverified": return .session
        case "native_network_dns_failed", "native_network_connection_failed", "native_network_timeout",
             "native_music_upstream_failed", "native_api_timeout": return .network
        case "native_login_store_response_failed": return .account
        case "native_login_process_exited", "native_login_process_start_failed", "native_service_closed": return .runtime
        case "native_login_failed": return .verification
        default: return .unknown
        }
    }

    static func problem(_ session: Snapshot.Session) -> DiagnosticReason? {
        guard ["needs_login", "unverified"].contains(session.state),
              let code = session.code, !["native_auth_required", "native_auth_cancelled", ""].contains(code) else { return nil }
        if let failure = session.diagnostics?.lastFailure, failure.stage != nil, failure.stage == session.stage,
           ["native_login_failed", "native_session_unverified"].contains(code), let detail = failure.code {
            return reason(detail)
        }
        return reason(code)
    }
}

// Keep only aggregates in the user's export, including failures past the detail limit.
struct DiagnosticJobs: Decodable {
    struct Job: Decodable {
        struct Item: Decodable {
            let status, errorCode, firstErrorCode: String?
            let position: Int?
            let timing: TrackMetrics?
            private enum CodingKeys: String, CodingKey { case status, errorCode, firstErrorCode, position, timing }
            init(from decoder: Decoder) throws {
                let data = try decoder.container(keyedBy: CodingKeys.self)
                status = try data.decodeIfPresent(String.self, forKey: .status)
                errorCode = try data.decodeIfPresent(String.self, forKey: .errorCode)
                firstErrorCode = try data.decodeIfPresent(String.self, forKey: .firstErrorCode)
                position = try data.decodeIfPresent(Int.self, forKey: .position)
                timing = try? data.decode(TrackMetrics.self, forKey: .timing)
            }
        }
        let status: String?
        let total, succeeded, failed, skipped, unavailable: Int
        let errorCode: String?
        let items: [Item]?
        let omittedReasons: [String: Int]?
        let omittedTimings: Int?
    }
    let jobs: [Job]

    var summary: [[String: Any]] {
        var budget = 3072
        return jobs.prefix(32).map { job in
            var counts = [String: Int](), first = [String: Int]()
            var details = [[String: Any]](), metrics = [[String: Int]]()
            var omitted = 0, skipped = job.omittedTimings ?? 0
            for (index, item) in (job.items ?? []).enumerated() {
                let position = max(1, item.position ?? index + 1)
                if let timing = item.timing {
                    if timing.valid && metrics.count < 1024 && budget > 0 {
                        metrics.append(timing.fields(position: position))
                        budget -= 1
                    } else { skipped += 1 }
                }
                guard let status = item.status, ["failed", "interrupted", "unavailable", "skipped"].contains(status) else { continue }
                let reason = DiagnosticReason.download(item.errorCode).rawValue
                counts[reason, default: 0] += 1
                guard details.count < 64 else { omitted += 1; continue }
                var detail: [String: Any] = ["position": position, "status": status, "reason": reason]
                if let code = item.firstErrorCode {
                    let category = DiagnosticReason.download(code).rawValue
                    first[category, default: 0] += 1
                    detail["firstReason"] = category
                }
                details.append(detail)
            }
            for (code, count) in job.omittedReasons ?? [:] where count > 0 && count <= 100_000_000 {
                counts[DiagnosticReason.download(code).rawValue, default: 0] += count
                omitted += count
            }
            var row: [String: Any] = ["total": job.total, "succeeded": job.succeeded, "failed": job.failed,
                                      "skipped": job.skipped, "unavailable": job.unavailable, "reasons": counts,
                                      "sampleFirstReasons": first, "omittedTimings": skipped,
                                      "items": details, "omittedItems": omitted, "trackTimings": metrics]
            row["status"] = ReportField.allow(job.status, "queued running cancelling cancelled failed partial interrupted succeeded")
            if let code = job.errorCode { row["reason"] = DiagnosticReason.download(code).rawValue }
            return row
        }
    }
}

enum DiagnosticReason: String, Codable {
    case catalog, session, network, account, runtime, verification, unknown
    case storage, metadata, permission, unavailable, format, accepted, failed, ready
    var title: String {
        switch self {
        case .catalog: "目录授权被拒绝，请重新验证会话"
        case .session: "音乐会话未通过验证，请重新登录"
        case .network: "网络连接失败，请检查网络后重新验证"
        case .account: "Apple 未通过本次账户验证"
        case .runtime: "本地服务连接中断"
        case .verification: "账户验证未完成"
        case .storage: "存储空间不足"
        case .permission: "写入权限不足"
        case .metadata: "曲目信息不完整"
        case .unavailable: "曲目不可用"
        case .format: "音频校验失败"
        case .accepted: "已重新排队"
        case .failed: "操作失败"
        case .ready: "服务就绪"
        case .unknown: "操作未完成，请导出诊断"
        }
    }

    static func download(_ code: String?) -> Self {
        switch code {
        case "media_resume_exhausted", "media_resume_rejected": return .network
        case "disk_full": return .storage
        case "permission_denied", "file_access_denied", "output_failed": return .permission
        case "metadata_failed", "catalog_track_missing", "track_source_missing": return .metadata
        case "track_unavailable", "resource_not_found", "quality_unavailable": return .unavailable
        case "muxing_failed", "validation_failed": return .format
        case "session_rejected", "session_verification_pending": return .session
        case let value? where value.hasSuffix("_transient"): return .network
        default: return .unknown
        }
    }
}

struct ActivityRecord: Codable, Identifiable {
    enum Kind: String, Codable {
        case login, download, retry, service
        var title: String {
            switch self {
            case .login: "登录"
            case .download: "下载"
            case .retry: "重试"
            case .service: "服务"
            }
        }
    }
    let id: UUID
    let date: Date
    let kind: Kind
    let reason: DiagnosticReason
    let count: Int
}

@MainActor
final class ActivityHistory: ObservableObject {
    @Published private(set) var events: [ActivityRecord] = []
    @Published private(set) var writeFailed = false
    private var file: URL?
    // Identifiers are used for deduplication in memory only.
    private var observed: Set<String> = []
    private var lastLogin: DiagnosticReason?

    func open(_ root: URL) {
        let url = root.appendingPathComponent("events.json")
        guard file != url else { return }
        file = url
        guard let size = try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize, size < 131072,
              let data = try? Data(contentsOf: url),
              let saved = try? JSONDecoder().decode([ActivityRecord].self, from: data) else { return }
        events = Array(saved.suffix(256))
    }

    func record(_ kind: ActivityRecord.Kind, _ reason: DiagnosticReason, count: Int = 1) {
        guard count > 0 else { return }
        events = Array(events.suffix(255)) + [ActivityRecord(id: UUID(), date: Date(), kind: kind,
                                                               reason: reason, count: count)]
        guard let file else { return }
        do {
            try JSONEncoder().encode(events).write(to: file, options: .atomic)
            writeFailed = false
        } catch { writeFailed = true }
    }

    func observe(_ state: Snapshot.Session) {
        let reason = LoginFeedback.problem(state)
        if let reason, reason != lastLogin { record(.login, reason) }
        lastLogin = reason
    }

    func observe(_ jobs: [QueueEntry]) {
        for job in jobs where !job.active && (job.failed > 0 || job.status == "failed" || job.unavailable > 0) {
            let key = "\(job.id)/\(job.attempt ?? 0)/\(job.status)/\(job.failed)/\(job.unavailable)"
            guard observed.insert(key).inserted else { continue }
            if observed.count > 1024 { observed = [key] }
            let reason = DiagnosticReason.download(job.firstFailedItem?.errorCode ?? job.errorCode)
            record(.download, reason, count: max(1, job.failed + job.unavailable))
        }
    }
}

struct ActivityList: View {
    @ObservedObject var journal: ActivityHistory
    var loginOnly = false
    var body: some View {
        let rows = journal.events.filter { !loginOnly || $0.kind == .login }
        if !rows.isEmpty {
            DisclosureGroup(loginOnly ? "最近登录异常" : "最近事件") {
                ForEach(Array(rows.suffix(12).reversed())) { event in
                    HStack {
                        if !loginOnly { Text(event.kind.title).foregroundStyle(.secondary) }
                        Text(event.reason.title)
                        if event.count > 1 { Text("× \(event.count)").monospacedDigit() }
                        Spacer()
                        Text(event.date, format: .dateTime.month().day().hour().minute()).foregroundStyle(.secondary)
                    }.font(.callout)
                }
            }
        }
        if journal.writeFailed { Text("诊断记录仅保留在本次会话").foregroundStyle(.secondary) }
    }
}
