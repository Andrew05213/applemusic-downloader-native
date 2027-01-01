import Foundation
import SwiftUI

struct CatalogDownloadTarget: Identifiable, Equatable {
    let id, url, title: String

    init?(item: CatalogItem, key: String? = nil) {
        guard let link = item.link else { return nil }
        id = key ?? item.id
        url = link.absoluteString
        title = item.title
    }
}

struct CatalogDownloadDraft: Identifiable, Equatable {
    let id = UUID()
    let heading, detail: String
    let targets: [CatalogDownloadTarget]

    init(heading: String, detail: String, targets: [CatalogDownloadTarget]) {
        self.heading = heading
        self.detail = detail
        self.targets = Array(targets.prefix(100))
    }

    static func whole(_ item: CatalogItem) -> CatalogDownloadDraft? {
        guard let target = CatalogDownloadTarget(item: item) else { return nil }
        let heading: String
        switch item.type {
        case "albums": heading = "下载整张专辑"
        case "playlists", "library-playlists": heading = "下载整个歌单"
        default: heading = "下载单曲"
        }
        return CatalogDownloadDraft(heading: heading, detail: item.title, targets: [target])
    }
}

enum CatalogActionPolicy {
    static func canPlayFull(_ item: CatalogItem, sessionState: String) -> Bool {
        sessionState == "authenticated" && item.type == "songs" && CatalogKind.songs.accepts(item.id) &&
            (item.unavailableReason ?? "").isEmpty
    }

    static func canPlay(_ item: CatalogItem, sessionState: String) -> Bool {
        canPlayFull(item, sessionState: sessionState) || item.clip != nil
    }

    static func qualityAvailable(_ quality: String, capabilities: Capabilities?) -> Bool {
        capabilities?.qualities?[quality]?.available == true
    }

    static func downloadIssue(sessionState: String, capabilities: Capabilities?, capabilitiesError: String,
                              quality: String) -> String? {
        guard sessionState == "authenticated" else { return "请先登录后再下载" }
        if !capabilitiesError.isEmpty { return capabilitiesError }
        guard let capabilities else { return "下载能力尚未就绪，请刷新" }
        guard capabilities.queue?.state == "ready" else { return "下载队列暂不可用，请检查本地服务" }
        guard capabilities.jobExecutorConfigured == true else { return "下载执行器尚未就绪，请检查登录与运行配置" }
        guard qualityAvailable(quality, capabilities: capabilities) else { return "所选音质暂不可用" }
        return nil
    }

    static func downloadIssue(for item: CatalogItem, sessionState: String, capabilities: Capabilities?,
                              capabilitiesError: String, quality: String) -> String? {
        guard item.downloadable == true, item.link != nil,
              ["songs", "albums", "playlists", "library-playlists"].contains(item.type) else { return "此内容不可下载" }
        return downloadIssue(sessionState: sessionState, capabilities: capabilities,
                             capabilitiesError: capabilitiesError, quality: quality)
    }

    static func anyDownloadAvailable(sessionState: String, capabilities: Capabilities?,
                                     capabilitiesError: String) -> Bool {
        sessionState == "authenticated" && capabilitiesError.isEmpty && capabilities?.queue?.state == "ready" &&
            capabilities?.jobExecutorConfigured == true &&
            DownloadChoice.nativeQualities.contains { qualityAvailable($0.id, capabilities: capabilities) }
    }
}

struct CatalogDownloadSheet: View {
    let draft: CatalogDownloadDraft
    @ObservedObject var online: Online
    @ObservedObject var settings: PreferencesStore
    @Environment(\.dismiss) private var dismiss
    @State private var quality: String
    @State private var existingPolicy: String
    @State private var feedback = ""
    @State private var feedbackIsError = false
    @State private var submitted = false

    init(draft: CatalogDownloadDraft, online: Online, settings: PreferencesStore) {
        self.draft = draft
        _online = ObservedObject(wrappedValue: online)
        _settings = ObservedObject(wrappedValue: settings)
        let savedQuality = settings.saved.quality
        _quality = State(initialValue: DownloadChoice.nativeQualities.contains(where: { $0.id == savedQuality })
                         ? savedQuality : "alac")
        let savedPolicy = settings.saved.existing
        _existingPolicy = State(initialValue: DownloadChoice.policies.contains(where: { $0.id == savedPolicy })
                                ? savedPolicy : "skip")
    }

    private var issue: String? { online.catalogDownloadIssue(for: quality) }
    private var canSubmit: Bool { issue == nil && !online.creating && !submitted && !draft.targets.isEmpty }
    private var statusMessage: (text: String, isError: Bool)? {
        if !feedback.isEmpty { return (feedback, feedbackIsError) }
        if let issue { return (issue, true) }
        return nil
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 15) {
            header
            Divider()
            selected
            HStack(alignment: .top, spacing: 14) {
                field("音质") {
                    Picker("音质", selection: $quality) {
                        ForEach(DownloadChoice.nativeQualities) { choice in
                            Text(choice.title + (online.catalogQualityAvailable(choice.id) ? "" : " · 暂不可用"))
                                .tag(choice.id).disabled(!online.catalogQualityAvailable(choice.id))
                        }
                    }.labelsHidden().pickerStyle(.menu)
                }
                field("已有文件") {
                    Picker("已有文件", selection: $existingPolicy) {
                        ForEach(DownloadChoice.policies) { choice in Text(choice.title).tag(choice.id) }
                    }.labelsHidden().pickerStyle(.menu)
                }
            }.controlSize(.large)
            if let status = statusMessage {
                Label(status.text, systemImage: status.isError ? "exclamationmark.circle" : "checkmark.circle.fill")
                    .font(.system(size: 12.5))
                    .foregroundStyle(status.isError ? Color.orange : Color.green)
                    .lineLimit(2)
            }
            Spacer(minLength: 0)
            HStack {
                Spacer()
                Button("取消") { dismiss() }.keyboardShortcut(.cancelAction)
                Button { submit() } label: {
                    HStack(spacing: 6) {
                        if online.creating { ProgressView().controlSize(.small) }
                        else { Image(systemName: "arrow.down.circle.fill") }
                        Text(online.creating ? "正在加入…" : submitted ? "已加入" : "加入下载队列")
                    }.frame(minWidth: 112)
                }.buttonStyle(.borderedProminent).tint(Color.rose).disabled(!canSubmit)
                    .keyboardShortcut(.defaultAction)
            }.controlSize(.large)
        }
        .padding(22).frame(width: 520, height: 390)
        .onAppear { reconcileQuality() }
        .onChange(of: online.capabilities) { _, _ in reconcileQuality() }
        .onChange(of: quality) { _, _ in feedback = "" }
    }

    private var header: some View {
        HStack(spacing: 12) {
            Image(systemName: "arrow.down.circle.fill").font(.system(size: 34)).foregroundStyle(Color.rose)
            VStack(alignment: .leading, spacing: 3) {
                Text(draft.heading).font(.system(size: 21, weight: .bold))
                Text(draft.detail).font(.system(size: 13)).foregroundStyle(.secondary).lineLimit(1)
            }
            Spacer()
            Button { dismiss() } label: { Image(systemName: "xmark.circle.fill") }
                .buttonStyle(.plain).font(.title2).foregroundStyle(.secondary).help("关闭")
        }
    }

    private var selected: some View {
        VStack(alignment: .leading, spacing: 7) {
            HStack {
                Text(draft.targets.count == 1 ? "下载内容" : "已选曲目")
                    .font(.system(size: 13, weight: .semibold))
                Spacer()
                Text(draft.targets.count == 1 ? "1 个任务" : "\(draft.targets.count) 首 · 同一批任务")
                    .font(.system(size: 12)).foregroundStyle(.secondary)
            }
            ScrollView {
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(draft.targets) { target in
                        HStack(spacing: 8) {
                            Image(systemName: "music.note").font(.system(size: 11)).foregroundStyle(Color.rose)
                            Text(target.title).font(.system(size: 13)).lineLimit(1)
                            Spacer()
                            Image(systemName: "checkmark.circle.fill").font(.system(size: 13)).foregroundStyle(.green)
                        }
                    }
                }
            }.frame(maxHeight: 90)
        }
        .padding(.horizontal, 12).padding(.vertical, 10)
        .background(Color.primary.opacity(0.04), in: RoundedRectangle(cornerRadius: 10))
        .overlay(RoundedRectangle(cornerRadius: 10).stroke(Color.primary.opacity(0.06)))
    }

    private func field<Content: View>(_ label: String, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(label).font(.system(size: 12, weight: .medium)).foregroundStyle(.secondary)
            content().frame(maxWidth: .infinity, alignment: .leading)
        }.frame(maxWidth: .infinity, alignment: .leading)
    }

    private func reconcileQuality() {
        guard !online.catalogQualityAvailable(quality) else { return }
        if let next = DownloadChoice.nativeQualities.first(where: { online.catalogQualityAvailable($0.id) }) {
            quality = next.id
        }
    }

    private func submit() {
        guard canSubmit else { return }
        submitted = true
        feedback = ""
        feedbackIsError = false
        Task {
            do {
                let count = try await online.createCatalogJobs(draft: draft, quality: quality,
                                                                existingPolicy: existingPolicy)
                feedback = count == 1 ? "已加入下载队列。" : "已将 \(count) 首加入下载队列。"
                feedbackIsError = false
                do { try await Task.sleep(nanoseconds: 500_000_000) } catch { return }
                online.dismissDownload()
                dismiss()
            } catch {
                submitted = false
                feedback = (error as? ProbeError)?.message ?? "创建任务失败，请稍后重试"
                feedbackIsError = true
            }
        }
    }
}
