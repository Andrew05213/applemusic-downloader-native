import AppKit
import SwiftUI

struct CacheControls: View {
    @State private var limit = 500
    @State private var amount = "500"
    @State private var used = 0
    @State private var entries = 0
    @State private var notice = ""
    @State private var clearing = false
    @State private var busy = false

    var body: some View {
        Section {
            LabeledContent("曲库与封面", value: ByteCountFormatter.string(fromByteCount: Int64(used), countStyle: .file) + " · \(entries) 项")
            LabeledContent("缓存上限") {
                TextField("容量", text: $amount).labelsHidden().textFieldStyle(.roundedBorder)
                    .multilineTextAlignment(.trailing).frame(width: 95)
                Text("MB")
                Button("应用") { update() }.disabled(amount == String(limit))
            }.help("0–10240 MB，设为 0 关闭并清空缓存")
            LabeledContent("本地缓存") {
                if !notice.isEmpty { Text(notice).foregroundStyle(.secondary) }
                Button("清理缓存…") { clearing = true }
            }
        }
        .disabled(busy)
        .task {
            limit = await BrowseCache.shared.limit
            amount = String(limit)
            do {
                used = try await BrowseCache.shared.prune()
                entries = await BrowseCache.shared.count
            } catch { notice = "缓存不可用" }
        }
        .confirmationDialog("清理曲库和封面缓存？", isPresented: $clearing) {
            Button("清理缓存", role: .destructive) { update(clear: true) }
        } message: { Text("不影响下载文件和登录状态。") }
    }

    private func update(clear: Bool = false) {
        guard let mb = Int(clear ? String(limit) : amount), (0...10240).contains(mb) else {
            notice = "请输入 0 到 10240 MB"; return
        }
        busy = true
        Task {
            defer { busy = false }
            do {
                if clear {
                    used = try await BrowseCache.shared.prune(clear: true)
                    if !PreferencesStore.smoke { JobTitleCache(defaults: .standard).clear() }
                    notice = "已清理"
                } else {
                    used = try await BrowseCache.shared.configure(mb)
                    if !PreferencesStore.smoke { UserDefaults.standard.set(mb, forKey: BrowseCache.key) }
                    if mb == 0, !PreferencesStore.smoke { JobTitleCache(defaults: .standard).clear() }
                    limit = mb
                    amount = String(mb)
                    notice = mb == 0 ? "已关闭" : "已调整"
                }
                entries = await BrowseCache.shared.count
            } catch { notice = "缓存不可用" }
        }
    }
}

enum AppVersion {
    // The CLI test executable does not have the app bundle's Info.plist.
    static var current: String {
        if let version = Bundle.main.object(forInfoDictionaryKey: "AMDLVersion") as? String { return version }
        let file = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("Info.plist")
        guard let data = try? Data(contentsOf: file),
              let info = try? PropertyListDecoder().decode(BuildVersion.self, from: data) else { return "" }
        return info.AMDLVersion
    }
    private struct BuildVersion: Decodable { let AMDLVersion: String }
    static let project = "Andrew05213/applemusic-downloader-native"
    static func installer(_ version: String) -> String {
        "AppleMusicDownloader-\(version)-macOS-arm64.dmg"
    }

    struct Asset: Decodable {
        let name: String
        let state: String?
        let size: Int64?
        var uploaded: Bool {
            guard state == "uploaded", let size else { return false }
            return (1...9_007_199_254_740_991).contains(size)
        }
    }
    struct Release: Decodable {
        var assets: [Asset]? = nil
        let tag_name: String
        let draft, prerelease: Bool

        func containsPair(for version: String) -> Bool {
            guard let assets else { return false }
            let image = AppVersion.installer(version)
            return [image, image + ".sha256"].allSatisfy { expected in
                let matches = assets.filter { $0.name == expected }
                return matches.count == 1 && matches[0].uploaded
            }
        }
    }

    static func parse(_ text: String) -> [Int]? {
        let parts = text.components(separatedBy: "-beta.")
        guard parts.count <= 2 else { return nil }
        let core = parts[0].components(separatedBy: ".")
        guard core.count == 3 else { return nil }
        var values: [Int] = []
        for number in core + Array(parts.dropFirst()) {
            guard number.count <= 9, let n = Int(number), n >= 0, String(n) == number else { return nil }
            values.append(n)
        }
        if values.count == 3 { values.append(Int.max) }
        return values[3] == 0 ? nil : values
    }

    static func newest(_ releases: [Release], current: String) throws -> String? {
        guard let local = parse(current) else { throw ProbeError("版本号无效") }
        var best: (String, [Int])?
        for release in releases where !release.draft && release.tag_name.hasPrefix("v") {
            let version = String(release.tag_name.dropFirst())
            guard let parts = parse(version), release.prerelease == (parts[3] != Int.max),
                  !release.prerelease || local[3] != Int.max,
                  release.containsPair(for: version) else { continue }
            if best == nil || best!.1.lexicographicallyPrecedes(parts) { best = (version, parts) }
        }
        guard let best else { throw ProbeError("未找到带校验文件的 Apple Silicon 版本") }
        return local.lexicographicallyPrecedes(best.1) ? best.0 : nil
    }

    private static let requests = UpdateRequests()

    static func check() async throws -> String? {
        try await requests.check { try await lookup(current: current, fetch: fetch) }
    }

    static func lookup(current: String, fetch: (String) async throws -> Data) async throws -> String? {
        guard let local = parse(current) else { throw ProbeError("版本号无效") }
        let decoder = JSONDecoder()
        if local[3] == Int.max {
            let latest = try decoder.decode(Release.self, from: await fetch("/latest"))
            guard !latest.draft, !latest.prerelease, latest.tag_name.hasPrefix("v"),
                  let version = parse(String(latest.tag_name.dropFirst())), version[3] == Int.max
            else { throw ProbeError("正式版信息无效") }
            guard local.lexicographicallyPrecedes(version) else { return nil }
            let label = String(latest.tag_name.dropFirst())
            if latest.containsPair(for: label) { return label }
        }
        let releases = try decoder.decode([Release].self, from: await fetch("?per_page=30"))
        return try newest(releases, current: current)
    }

    private static func fetch(_ suffix: String) async throws -> Data {
        let url = URL(string: "https://api.github.com/repos/\(project)/releases\(suffix)")!
        var request = URLRequest(url: url, timeoutInterval: 10)
        request.setValue("AMDL-SwiftUI", forHTTPHeaderField: "User-Agent")
        request.setValue("application/vnd.github+json", forHTTPHeaderField: "Accept")
        let session = URLSession(configuration: .ephemeral, delegate: NoRedirect(), delegateQueue: nil)
        defer { session.finishTasksAndInvalidate() }
        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse else { throw ProbeError("检查失败") }
        if [403, 429].contains(http.statusCode) { throw ProbeError("请求过于频繁，请稍后重试") }
        guard http.statusCode == 200, data.count <= 8 << 20 else { throw ProbeError("暂时无法检查更新") }
        return data
    }
}

actor UpdateRequests {
    private var pending: Task<String?, Error>?

    func check(_ lookup: @escaping @Sendable () async throws -> String?) async throws -> String? {
        if let pending { return try await pending.value }
        let request = Task { try await lookup() }
        pending = request
        defer { pending = nil }
        return try await request.value
    }
}

struct AboutControls: View {
    let preview: String?
    @State private var result = ""
    @State private var available: String?
    @State private var checking = false
    var body: some View {
        Section {
            HStack(spacing: 16) {
                AppMark(size: 62)
                VStack(alignment: .leading, spacing: 5) {
                    Text("Apple Music Downloader Native").font(.system(size: 18, weight: .semibold))
                    Text("Apple Silicon · \(AppVersion.current) · \(AppVersion.current.contains("-beta.") ? "测试版" : "正式版")").foregroundStyle(.secondary)
                }
                Spacer()
                Button(checking ? "正在检查…" : "检查更新") {
                    checking = true
                    available = nil
                    result = ""
                    Task {
                        defer { checking = false }
                        do {
                            available = try await AppVersion.check()
                            result = available.map { "发现新版本 \($0)" } ?? "已是最新版本"
                        } catch { result = (error as? ProbeError)?.message ?? "暂时无法检查更新" }
                    }
                }.disabled(checking || preview != nil)
            }.padding(.vertical, 8)
            if !result.isEmpty || preview != nil {
                HStack {
                    Text(preview.map { "发现新版本 \($0)（模拟）" } ?? result).fontWeight(.medium)
                    Spacer()
                    if let version = available,
                       let url = URL(string: "https://github.com/\(AppVersion.project)/releases/tag/v\(version)") {
                        Link("查看发布页", destination: url)
                    }
                }
                if let version = preview ?? available {
                    Label(AppVersion.installer(version), systemImage: "externaldrive")
                        .textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                }
            }
        }
        Section {
            Button {
                NSWorkspace.shared.open(AppDelegate.resources.appendingPathComponent("THIRD-PARTY.html"))
            } label: {
                Label("第三方许可与声明", systemImage: "doc.text")
            }
            LabeledContent("交流 QQ 群") {
                Text(verbatim: "1131277036").textSelection(.enabled)
                Button {
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setString("1131277036", forType: .string)
                } label: { Label("复制群号", systemImage: "doc.on.doc").labelStyle(.iconOnly) }
                .help("复制群号")
            }
        }
    }
}

extension Service {
    // Export an allowlisted snapshot, never the raw service response, paths or account fields.
    func diagnostics() async throws -> Data {
        var info: [String: Any] = ["version": AppVersion.current,
                                   "os": ProcessInfo.processInfo.operatingSystemVersionString,
                                   "running": running, "ready": online != nil, "failed": failure != nil]
        info["schemaVersion"] = 2
        let state = snapshot?.session.state ?? "runtime_unavailable"
        info["session"] = ["state": ReportField.allow(state,
            "checking needs_login authenticating needs_2fa needs_interaction authenticated unverified runtime_unavailable")]
        var runtime: [String: Any] = ["phase": "unavailable"]
        if let event = runtimeHistory.last {
            runtime = try ReportField.json(event) as? [String: Any] ?? runtime
            for (key, ms) in event.timings where (0...300000).contains(ms) {
                runtime[key + "Ms"] = ms
            }
        }
        info["runtime"] = runtime
        info["diagnostics"] = ["events": try ReportField.json(loginTimeline.steps)]
        info["downloadTasks"] = ["available": false]
        info["exportedAt"] = ISO8601DateFormatter().string(from: Date())
        info["loginTimeline"] = try ReportField.json(loginTimeline.steps)
        info["runtimeEvents"] = try ReportField.json(runtimeHistory)
        info["liteProcessing"] = ["available": false]
        info["serviceRetries"] = retryCount
        info["startupMS"] = startupMS
        info["historyWriteFailed"] = journal.writeFailed
        info["events"] = try JSONSerialization.jsonObject(with: JSONEncoder().encode(journal.events))
        if let online {
            if let result = try? await online.api.diagnosticJobs(), self.online === online {
                let rows = result.summary
                info["downloadDiagnostics"] = rows
                info["downloadTasks"] = ["available": true, "jobs": rows] as [String: Any]
            } else {
                info["downloadDiagnosticsUnavailable"] = true
            }
            if self.online === online, let report = try? await online.api.processingReport(), self.online === online {
                info["liteProcessing"] = try report.summary()
            }
            info["activeJobCount"] = online.activeJobs.count
            info["monitorUnavailable"] = online.monitorUnavailable
            info["waitingForSession"] = online.activeJobs.filter { $0.waitingForSession == true }.count
        }
        if let readyMS { info["readyMS"] = readyMS }
        if let exitCode { info["exitCode"] = Int(exitCode) }
        if let runtime = snapshot?.runtime {
            info["runtimeMS"] = runtime.timings
            info["architecture"] = runtime.guestMachine == "aarch64" ? "aarch64" : "unknown"
            info["accelerator"] = ["hvf", "tcg"].contains(runtime.accelerator ?? "") ? runtime.accelerator : "unknown"
            info["fallback"] = runtime.acceleratorFallback != nil
        }
        return try JSONSerialization.data(withJSONObject: info, options: [.prettyPrinted, .sortedKeys])
    }
}
