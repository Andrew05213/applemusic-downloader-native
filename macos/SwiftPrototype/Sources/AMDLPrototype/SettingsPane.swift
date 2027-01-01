import AppKit
import SwiftUI
import UniformTypeIdentifiers

private extension SettingsPage {
    var symbol: String {
        switch self {
        case .general: "slider.horizontal.3"
        case .download: "arrow.down"
        case .artwork: "music.note"
        case .naming: "textformat"
        case .cache: "internaldrive"
        case .account: "person.fill"
        case .about: "info"
        }
    }
    var color: Color {
        switch self {
        case .general: .gray
        case .download: .blue
        case .artwork: .rose
        case .naming: .orange
        case .cache: .purple
        case .account: .teal
        case .about: .indigo
        }
    }
}

struct SettingsPane: View {
    @ObservedObject var service: Service
    @ObservedObject var player: Player
    @ObservedObject var library: Library
    @ObservedObject var settings: PreferencesStore
    @State private var confirmReset = false
    @State private var exportResult = ""

    private var editing: Bool { settings.page?.editsPlan == true }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 12) {
                if settings.page != nil {
                    Button { settings.page = nil } label: {
                        Label("返回设置", systemImage: "chevron.left").labelStyle(.iconOnly)
                            .frame(width: 30, height: 32).contentShape(Rectangle())
                    }.buttonStyle(.plain).help("返回设置")
                }
                Text(settings.page?.rawValue ?? "设置与状态").font(.system(size: 27, weight: .bold))
                Spacer()
                if editing {
                    Button("恢复默认") { confirmReset = true }
                    Button("保存设置") { Task { await settings.save() } }
                        .buttonStyle(.borderedProminent).disabled(!settings.dirty)
                        .keyboardShortcut("s", modifiers: .command)
                } else if settings.dirty {
                    Button("保存设置") { Task { await settings.save() } }.buttonStyle(.borderedProminent)
                }
            }
            .controlSize(.large).disabled(settings.busy).padding(.horizontal, 26).frame(height: 58)
            if let issue = settings.problem {
                HStack {
                    Label(issue, systemImage: "exclamationmark.circle").foregroundStyle(.red)
                    Spacer()
                    Button("关闭") { settings.problem = nil }
                }.padding(.horizontal, 26)
            }
            if settings.page == .artwork || settings.page == .download {
                Picker("分类", selection: $settings.secondary) {
                    Text(settings.page == .download ? "下载选项" : "歌词").tag(false)
                    Text(settings.page == .download ? "地区与标签" : "封面").tag(true)
                }.labelsHidden().pickerStyle(.segmented).controlSize(.large).frame(width: 295)
                    .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 24).padding(.top, 5)
            }
            Form {
                switch settings.page {
                case nil:
                    Section {
                        ForEach(SettingsPage.allCases) { page in
                            Button { settings.page = page } label: {
                                HStack(spacing: 14) {
                                    Image(systemName: page.symbol).font(.system(size: 16, weight: .semibold))
                                        .foregroundStyle(.white).frame(width: 30, height: 30)
                                        .background(page.color.gradient, in: RoundedRectangle(cornerRadius: 8))
                                    Text(page.rawValue).font(.system(size: 16, weight: .medium))
                                    Spacer()
                                    if page == .account {
                                        Circle().fill(service.online != nil ? Color.green : .secondary)
                                            .frame(width: 8, height: 8)
                                    }
                                    Image(systemName: "chevron.right").foregroundStyle(.secondary)
                                }.frame(minHeight: 32).contentShape(Rectangle())
                            }.buttonStyle(.plain)
                        }
                    }
                case .general:
                    Section {
                        Picker("外观", selection: $library.dark) {
                            Text("自动").tag(nil as Bool?)
                            Text("浅色").tag(false as Bool?)
                            Text("深色").tag(true as Bool?)
                        }.pickerStyle(.segmented)
                        AccentPicker()
                        Toggle("自动播放动态封面", isOn: $settings.motion)
                    }
                case .download:
                    if settings.secondary { regionOptions } else { download }
                case .artwork:
                    if settings.secondary { artwork } else { lyrics }
                case .naming:
                    TemplateEditor(title: "单曲文件名", value: $settings.draft.preferences.songFileFormat, folder: false)
                    TemplateEditor(title: "下载文件夹名称", value: Binding(
                        get: { settings.draft.preferences.folderFormat ?? "" },
                        set: { settings.draft.preferences.folderFormat = $0.isEmpty ? nil : $0 }), folder: true)
                case .cache: CacheControls()
                case .account: account
                case .about: AboutControls(preview: settings.updatePreview)
                }
            }
            .id(settings.page)
            .formStyle(.grouped).scrollContentBackground(.hidden)
            .font(.system(size: 16)).controlSize(.large).toggleStyle(.switch)
            .disabled(settings.busy && editing)
        }
        .confirmationDialog("恢复下载、歌词与封面、文件命名的默认值？", isPresented: $confirmReset) {
            Button("恢复默认", role: .destructive) { Task { await settings.save(reset: true) } }
            Button("取消", role: .cancel) {}
        } message: { Text("保留当前下载位置。") }
    }

    private let regions = [("", "自动"), ("us", "美国"), ("cn", "中国大陆"), ("hk", "香港"),
                           ("tw", "台湾"), ("jp", "日本"), ("kr", "韩国"), ("gb", "英国")]

    private func choices(_ title: String, _ value: Binding<String>, _ options: [(String, String)]) -> some View {
        Picker(title, selection: value) {
            ForEach(options, id: \.0) { entry in Text(entry.1).tag(entry.0) }
            if !options.contains(where: { $0.0 == value.wrappedValue }) {
                Text(value.wrappedValue).tag(value.wrappedValue)
            }
        }.pickerStyle(.menu)
    }

    private var download: some View {
        Section {
            LabeledContent("下载位置") {
                let path = settings.draft.directory ?? settings.defaultDirectory.path
                Text(settings.draft.directory == nil ? "下载 / AMDL" : path)
                    .foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle).help(path)
                Button("选择文件夹…") {
                    let panel = NSOpenPanel()
                    panel.canChooseFiles = false
                    panel.canChooseDirectories = true
                    panel.canCreateDirectories = true
                    panel.allowsMultipleSelection = false
                    panel.prompt = "选择"
                    if panel.runModal() == .OK, let url = panel.url {
                        Task { await settings.chooseDirectory(url.resolvingSymlinksInPath().path) }
                    }
                }
            }
            choices("默认音质", $settings.draft.quality,
                    [("alac", "ALAC 无损"), ("flac", "FLAC 无损"), ("mp3", "MP3 · 320 kbps"),
                     ("aac-lc", "AAC-LC"), ("atmos", "Dolby Atmos")])
            Picker("ALAC 采样率上限", selection: $settings.draft.preferences.alacMax) {
                Text("44.1 kHz").tag(44100)
                Text("48 kHz").tag(48000)
                Text("96 kHz").tag(96000)
                Text("192 kHz").tag(192000)
            }
            choices("已有文件", $settings.draft.existing, [("skip", "跳过"), ("overwrite", "覆盖"), ("fail", "报告冲突")])
            LabeledContent("并行下载") {
                Text("\(settings.draft.concurrency)").monospacedDigit()
                Stepper("并行下载", value: $settings.draft.concurrency, in: 1...8).labelsHidden()
            }
        }
    }

    private var regionOptions: some View {
        Section {
            choices("下载地区", $settings.draft.preferences.downloadRegion, regions)
            choices("元数据地区", $settings.draft.preferences.metadataRegion, regions)
            choices("元数据语言", $settings.draft.preferences.language,
                    [("", "自动"), ("zh-CN", "简体中文"), ("zh-TW", "繁体中文"), ("en-US", "英语"), ("ja", "日语")])
            Toggle("歌单保留原专辑标签和曲序", isOn: $settings.draft.preferences.useSongInfoForPlaylist)
                .help("开启时沿用原专辑名、艺人和曲序。关闭时按歌单名称和顺序整理。")
        }
    }

    private var lyrics: some View {
        Section {
            Toggle("保存歌词文件", isOn: $settings.draft.preferences.saveLyrics)
            Toggle("嵌入歌词", isOn: $settings.draft.preferences.embedLyrics)
            choices("歌词类型", $settings.draft.preferences.lyricsType, [("lyrics", "逐行"), ("syllable-lyrics", "逐字")])
            choices("歌词格式", $settings.draft.preferences.lyricsFormat, [("lrc", "LRC"), ("ttml", "TTML")])
            choices("歌词地区", $settings.draft.preferences.lyricsRegion, regions)
        }
    }

    private var artwork: some View {
        Section {
            Toggle("嵌入封面", isOn: $settings.draft.preferences.embedCover)
            choices("封面格式", $settings.draft.preferences.coverFormat, [("jpg", "JPG"), ("png", "PNG")])
            choices("封面尺寸", $settings.draft.preferences.coverSize,
                    [500, 1000, 3000, 5000].map { ("\($0)x\($0)", "\($0) × \($0)") })
            Toggle("保存艺人封面", isOn: $settings.draft.preferences.saveArtistCover)
            Toggle("保存动态封面", isOn: $settings.draft.preferences.saveAnimatedArtwork)
        }
    }

    @ViewBuilder private var account: some View {
        Section {
            LabeledContent("本地服务") {
                Circle().fill(service.online != nil ? Color.green : .secondary).frame(width: 8, height: 8)
                Text(service.status).foregroundStyle(.secondary)
                Button(service.running ? "停止服务" : "启动服务") {
                    if service.running { service.stop() } else { service.start(resources: AppDelegate.resources) }
                }.disabled(service.stopping || settings.busy)
                    .help("停止服务会退出登录并清理临时资料")
            }
            if let failure = service.failure { Text(failure).foregroundStyle(.red) }
            if let online = service.online {
                AccountControls(online: online, library: library)
            } else {
                LabeledContent("Apple Music", value: "未连接")
            }
        }
        Section {
            LabeledContent("诊断日志") {
                if !exportResult.isEmpty { Text(exportResult).foregroundStyle(.secondary) }
                Button("导出…") {
                    let panel = NSSavePanel()
                    panel.allowedContentTypes = [.json]
                    panel.nameFieldStringValue = "AMDL-Diagnostics.json"
                    guard panel.runModal() == .OK, let target = panel.url else { return }
                    Task {
                        do {
                            let data = try await service.diagnostics()
                            try data.write(to: target, options: .atomic)
                            exportResult = "已导出"
                        } catch { exportResult = "导出失败" }
                    }
                }
            }
            ActivityList(journal: service.journal)
            DisclosureGroup("运行详情", isExpanded: $settings.showRuntime) {
                if let ms = service.startupMS["handshake"] { LabeledContent("服务握手", value: "\(ms) ms") }
                if let runtime = service.snapshot?.runtime, runtime.timings.count == 3 {
                    LabeledContent("资源校验", value: "\(runtime.timings["bundleVerify"] ?? 0) ms")
                    LabeledContent("准备环境", value: "\(runtime.timings["statePrepare"] ?? 0) ms")
                    LabeledContent("启动 Guest", value: "\(runtime.timings["guestBoot"] ?? 0) ms")
                } else if let ms = service.startupMS["guestWait"] {
                    LabeledContent("等待 Guest", value: "\(ms) ms")
                }
                if let ms = service.startupMS["preferences"] { LabeledContent("同步设置", value: "\(ms) ms") }
                LabeledContent("虚拟机架构", value: service.snapshot?.runtime.guestMachine ?? "—")
                LabeledContent("加速器", value: service.snapshot?.runtime.accelerator?.uppercased() ?? "—")
                LabeledContent("启动用时", value: service.readyMS.map { String(format: "%.2f 秒", Double($0) / 1000) } ?? "—")
                LabeledContent("上次退出码", value: service.exitCode.map { String($0) } ?? "—")
                if let fallback = service.snapshot?.runtime.acceleratorFallback {
                    LabeledContent("加速回退原因", value: fallback)
                }
                if player.count > 0 { LabeledContent("已读取分片", value: "\(player.served.count) / \(player.count)") }
            }
        }
    }
}

private struct AccountControls: View {
    @ObservedObject var online: Online
    @ObservedObject var library: Library
    @State private var confirm = false
    var body: some View {
        LabeledContent("Apple Music") {
            if online.session.state == "authenticated" || online.session.state == "unverified" {
                Text(online.session.state == "authenticated" ? "已登录" : "待验证")
                Button("退出登录") { confirm = true }
            } else {
                Button(online.session.state == "needs_login" ? "登录" : "继续登录") { library.page = .account }
            }
            Button("重新验证") { online.submit(.recheck) }
        }
        .disabled(online.signing)
        .confirmationDialog("退出当前账号？", isPresented: $confirm) {
            Button("退出登录", role: .destructive) { online.submit(.signOut) }
        }
        if !online.authError.isEmpty { Text(online.authError).foregroundStyle(.red) }
    }
}

private struct TemplateEditor: View {
    let title: String
    @Binding var value: String
    let folder: Bool
    @State private var selection: TextSelection?
    @FocusState private var focused: Bool
    var body: some View {
        Section {
            HStack {
                Text(title).fontWeight(.medium)
                Spacer()
                Menu("插入字段") {
                    ForEach(folder ? DownloadOptions.folderTokens : DownloadOptions.songTokens, id: \.self) { field in
                        Button("{\(field)}") { insert("{\(field)}") }
                    }
                    if !folder {
                        Divider()
                        Button("空格与短横线") { insert(" - ") }
                        Button("句点与空格") { insert(". ") }
                    }
                }.fixedSize()
            }
            TextField(folder ? "留空沿用原目录" : "文件名模板", text: $value, selection: $selection)
                .labelsHidden().textFieldStyle(.roundedBorder).focused($focused)
                .accessibilityLabel(Text(title))
            if let issue = DownloadOptions.templateIssue(value, folder: folder) {
                Text(issue).foregroundStyle(.red)
            }
        }
    }

    private func insert(_ text: String) {
        var updated = value
        var range = updated.endIndex..<updated.endIndex
        if let selection, case .selection(let current) = selection.indices,
           current.upperBound <= updated.endIndex { range = current }
        let offset = updated.distance(from: updated.startIndex, to: range.lowerBound)
        updated.replaceSubrange(range, with: text)
        value = updated
        selection = TextSelection(insertionPoint: updated.index(updated.startIndex, offsetBy: offset + text.count))
        focused = true
    }
}
