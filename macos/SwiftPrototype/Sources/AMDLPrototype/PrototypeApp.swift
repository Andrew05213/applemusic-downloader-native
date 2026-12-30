import AppKit
import SwiftUI

@main
struct PrototypeApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var delegate

    var body: some Scene {
        Window("Music 下载器", id: "prototype") {
            Dashboard(library: delegate.library, service: delegate.service, player: delegate.player)
        }
        .windowStyle(.hiddenTitleBar)
        .defaultSize(width: 1170, height: 780)
        .windowResizability(.contentMinSize)
    }
}

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    let service = Service()
    let player = Player()
    lazy var library = Library(player: player, folder: AppDelegate.fixture, silent: CommandLine.arguments.contains("--smoke"))
    static let resources = Bundle.main.resourceURL!
    static let fixture = resources.appendingPathComponent("AudioFixture")

    func applicationDidFinishLaunching(_ notification: Notification) {
        let smoke = CommandLine.arguments.contains("--smoke")
        NSApp.activate(ignoringOtherApps: true)
        if smoke {
            player.load(Self.fixture, silent: true)
            Task { await Smoke.run(service: service, player: player, resources: Self.resources, library: library) }
        } else {
            library.select(library.current, list: library.tracks, play: false)
        }
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        player.close()
        guard service.running else { return .terminateNow }
        service.stop()
        Task {
            while service.running { try? await Task.sleep(nanoseconds: 100_000_000) }
            sender.reply(toApplicationShouldTerminate: true)
        }
        return .terminateLater
    }
}


private struct Dashboard: View {
    @ObservedObject var library: Library
    @ObservedObject var service: Service
    @ObservedObject var player: Player
    @Environment(\.colorScheme) var system

    var body: some View {
        Group {
            if library.expanded {
                NowPlaying(library: library, player: player)
            } else {
                HStack(spacing: 0) {
                    if library.sidebar { Sidebar(library: library, service: service) }
                    VStack(spacing: 0) {
                        Chrome(library: library, service: service)
                        content.frame(maxWidth: .infinity, maxHeight: .infinity)
                        Transport(library: library, player: player)
                    }
                }
            }
        }
        .frame(minWidth: 900, minHeight: 630)
        .background((library.dark ?? (system == .dark)) ? Color(rgb: 0x1d1c1f) : Color(rgb: 0xfcfcfd))
        .ignoresSafeArea()
        .tint(Color.rose)
        .preferredColorScheme(library.dark.map { $0 ? .dark : .light })
        .onChange(of: player.playing) { _, playing in
            if playing && !player.ended { library.recordPlay() }
        }
        .onChange(of: player.ended) { _, ended in
            if ended && !CommandLine.arguments.contains("--smoke") { library.move(1, automatic: true) }
        }
        .alert("打开音频", isPresented: Binding(get: { !library.importNotice.isEmpty },
                                               set: { if !$0 { library.importNotice = "" } })) {
            Button("好") { library.importNotice = "" }
        } message: { Text(library.importNotice) }
    }

    @ViewBuilder private var content: some View {
        switch library.page {
        case .service: ServiceView(service: service, player: player, library: library)
        case .account, .search, .downloads:
            if let online = service.online {
                OnlinePage(online: online, library: library, player: player)
                    .id(ObjectIdentifier(online))
            } else {
                ContentUnavailableView {
                    Label(library.page.rawValue, systemImage: library.page.icon)
                } description: {
                    if let failure = service.failure { Text(failure) }
                    else if service.running { Text(service.status) }
                } actions: {
                    if service.running { ProgressView().controlSize(.small) }
                    else {
                        Button("启动本地服务") { service.start(resources: AppDelegate.resources) }
                            .buttonStyle(.borderedProminent)
                    }
                }
            }
        default: CollectionView(library: library, player: player)
        }
    }
}

private struct Chrome: View {
    @ObservedObject var library: Library
    @ObservedObject var service: Service
    @Environment(\.colorScheme) private var scheme
    private let regions = ["us": "美国", "cn": "中国大陆", "hk": "中国香港", "jp": "日本", "gb": "英国"]
    var body: some View {
        HStack(spacing: 17) {
            if !library.sidebar {
                Button { library.sidebar = true } label: { Image(systemName: "sidebar.left") }
            }
            HStack(spacing: 0) {
                Button { library.navigate(true) } label: {
                    Image(systemName: "chevron.left").frame(width: 35, height: 31)
                }.disabled(library.back.isEmpty).help("返回")
                Button { library.navigate(false) } label: {
                    Image(systemName: "chevron.right").frame(width: 35, height: 31)
                }.disabled(library.forward.isEmpty).help("前进")
            }.padding(.horizontal, 3).nativeGlass()
            Spacer()
            Button { library.page = .downloads } label: {
                Label("下载任务", systemImage: "arrow.down.to.line").labelStyle(.iconOnly)
                    .frame(width: 30, height: 30).contentShape(Rectangle())
            }.help("下载任务")
            Menu {
                ForEach(["us", "cn", "hk", "jp", "gb"], id: \.self) { code in
                    Button {
                        library.storefront = code
                        if let online = service.online {
                            online.region = code
                            online.clearSearch()
                            if library.page == .search { online.search() }
                        }
                    } label: {
                        if code == library.storefront { Label(regions[code] ?? code, systemImage: "checkmark") }
                        else { Text(regions[code] ?? code) }
                    }
                }
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: "globe")
                    Text(regions[library.storefront] ?? "美国")
                    Image(systemName: "chevron.down").font(.caption)
                }
            }.menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize()
            Button {
                library.dark = scheme != .dark
            } label: {
                Image(systemName: scheme == .dark ? "sun.max" : "moon")
                    .frame(width: 32, height: 32).nativeGlass()
            }.help("切换外观")
        }.buttonStyle(.plain).foregroundStyle(.secondary).font(.system(size: 15))
            .padding(.leading, library.sidebar ? 24 : 94).padding(.trailing, 23).frame(height: 54)
    }
}

private struct Sidebar: View {
    @ObservedObject var library: Library
    @ObservedObject var service: Service
    @Environment(\.colorScheme) var scheme
    @FocusState private var focused: Bool
    private var connected: Bool { service.online != nil }
    private var loggedIn: Bool { connected && service.snapshot?.session.state == "authenticated" }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 7) {
                Image(systemName: "music.note").font(.system(size: 16, weight: .bold)).foregroundStyle(.white)
                    .frame(width: 25, height: 25).background(Color.rose.gradient, in: RoundedRectangle(cornerRadius: 7))
                Text("Music 下载器").font(.system(size: 16, weight: .semibold))
                Spacer(minLength: 0)
                Button { library.sidebar = false } label: { Image(systemName: "sidebar.left") }
                    .buttonStyle(.plain).foregroundStyle(.secondary).help("收起侧边栏")
            }.padding(.horizontal, 8).padding(.top, 42).padding(.bottom, 17)
            HStack(spacing: 6) {
                Button { focused = true } label: { Image(systemName: "magnifyingglass") }
                    .buttonStyle(.plain).keyboardShortcut("k", modifiers: .command).help("搜索音乐 ⌘K")
                TextField("搜索音乐", text: $library.searchTerm).textFieldStyle(.plain).focused($focused)
                    .onSubmit {
                        library.page = .search
                        service.online?.region = library.storefront
                        service.online?.term = library.searchTerm
                        service.online?.search()
                        focused = false
                    }
                if !library.searchTerm.isEmpty {
                    Button {
                        library.searchTerm = ""
                        service.online?.term = ""
                        service.online?.clearSearch()
                    } label: { Image(systemName: "xmark.circle.fill") }.buttonStyle(.plain)
                }
            }.foregroundStyle(.secondary).padding(.horizontal, 11).frame(height: 38)
                .background(Color.primary.opacity(0.055), in: Capsule())
                .overlay(Capsule().stroke(focused ? Color.rose.opacity(0.7) : Color.clear))
                .padding(.bottom, 13)
            ScrollView {
                VStack(alignment: .leading, spacing: 3) {
                    nav(.music)
                    nav(.search)
                    nav(.playlists)
                    sectionDivider
                    nav(.downloads)
                    nav(.service)
                    sectionDivider
                    nav(.favorites)
                    nav(.history)
                    Button { library.openFiles() } label: {
                        HStack(spacing: 10) {
                            Image(systemName: "folder.badge.plus").frame(width: 20)
                            Text("打开本地音频")
                            Spacer()
                        }.padding(.horizontal, 10).frame(height: 39).contentShape(Rectangle())
                    }.buttonStyle(.plain).keyboardShortcut("o").foregroundStyle(.secondary)
                }
            }.scrollIndicators(.hidden)
            Divider().padding(.horizontal, 7).padding(.vertical, 10)
            Button { library.page = .account } label: {
                HStack(spacing: 10) {
                    Image(systemName: "person.crop.circle").font(.system(size: 28, weight: .light))
                        .overlay(alignment: .bottomTrailing) {
                            Circle().fill(connected ? Color.green : Color.gray).frame(width: 9, height: 9)
                        }
                    Text(loggedIn ? "我的账号" : "账号与服务").fontWeight(.medium)
                    Spacer()
                    Image(systemName: "chevron.right").font(.caption).foregroundStyle(.secondary)
                }.padding(7).contentShape(Rectangle())
            }.buttonStyle(.plain).padding(.bottom, 10)
                .help(accountStatus).accessibilityValue(Text(accountStatus))
        }
        .font(.system(size: 15))
        .padding(.horizontal, 12).frame(width: 215)
        .background {
            LinearGradient(colors: scheme == .dark ? [Color(rgb: 0x382c33), Color(rgb: 0x28272c), Color(rgb: 0x29262b)]
                                                    : [Color(rgb: 0xf3eaed), Color(rgb: 0xf1eff4), Color(rgb: 0xf3f2f4)],
                           startPoint: .topLeading, endPoint: .bottomTrailing)
        }
        .overlay(alignment: .trailing) { Divider() }
    }

    private var accountStatus: String {
        connected ? (loggedIn ? "已登录" : "已连接 · 未登录") : service.status
    }

    private var sectionDivider: some View {
        Divider().padding(.horizontal, 10).padding(.vertical, 9)
    }

    private func nav(_ page: SectionID) -> some View {
        let active = library.page == page
        return Button {
            library.page = page
            if page == .search {
                library.searchTerm = ""
                service.online?.term = ""
                service.online?.clearSearch()
                focused = false
            }
        } label: {
            HStack(spacing: 10) {
                Image(systemName: page.icon).font(.system(size: 15)).frame(width: 20)
                    .foregroundStyle(active ? Color.rose : Color.secondary)
                Text(page.rawValue).fontWeight(active ? .semibold : .regular)
                Spacer()
            }
            .padding(.horizontal, 10).frame(height: 39).contentShape(Rectangle())
            .background { if active { Color.clear.nativeGlass() } }
        }.buttonStyle(.plain)
    }
}

private struct ServiceView: View {
    @ObservedObject var service: Service
    @ObservedObject var player: Player
    @ObservedObject var library: Library
    private var online: Bool { service.readyMS != nil && service.running && !service.stopping }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                Text("设置与状态").font(.system(size: 28, weight: .bold))
                    .padding(.bottom, 6)
                HStack(spacing: 16) {
                    Image(systemName: "circle.lefthalf.filled").font(.system(size: 24))
                        .frame(width: 56)
                    Text("外观").font(.system(size: 17, weight: .semibold))
                    Spacer()
                    Picker("外观", selection: $library.dark) {
                        Text("自动").tag(nil as Bool?)
                        Text("浅色").tag(false as Bool?)
                        Text("深色").tag(true as Bool?)
                    }.labelsHidden().pickerStyle(.segmented).controlSize(.large).frame(width: 215)
                }.padding(19).background(.primary.opacity(0.045), in: RoundedRectangle(cornerRadius: 14))
                HStack(spacing: 16) {
                    Image(systemName: "cpu").font(.system(size: 28)).foregroundStyle(Color.rose)
                        .frame(width: 56, height: 56).background(Color.rose.opacity(0.1), in: RoundedRectangle(cornerRadius: 14))
                    VStack(alignment: .leading, spacing: 6) {
                        Text("本地服务").font(.system(size: 17, weight: .semibold))
                        HStack(spacing: 6) {
                            Circle().fill(online ? Color.green : Color.secondary).frame(width: 7, height: 7)
                            Text(service.status)
                        }
                    }
                    Spacer()
                    Button(service.running ? "停止服务" : "启动服务") {
                        if service.running { service.stop() } else { service.start(resources: AppDelegate.resources) }
                    }.buttonStyle(.borderedProminent).controlSize(.large).disabled(service.stopping)
                        .help(service.running ? "停止服务会退出登录并清理临时资料" : "启动本地服务")
                }.padding(19).background(.primary.opacity(0.045), in: RoundedRectangle(cornerRadius: 14))
                if let failure = service.failure { Text(failure).foregroundStyle(.red) }
                DisclosureGroup("运行详情") {
                    VStack(spacing: 0) {
                        row("AMDL 版本", "1.0.5")
                        row("虚拟机架构", service.snapshot?.runtime.guestMachine ?? "—")
                        row("加速器", service.snapshot?.runtime.accelerator?.uppercased() ?? "—")
                        row("启动用时", service.readyMS.map { String(format: "%.3f 秒", Double($0)/1000) } ?? "—")
                        row("上次退出码", service.exitCode.map { String($0) } ?? "—")
                        if let fallback = service.snapshot?.runtime.acceleratorFallback {
                            row("加速回退原因", fallback)
                        }
                        if player.count > 0 { row("AVPlayer 已读取分片", "\(player.served.count) / \(player.count)") }
                    }.padding(.top, 8)
                }.padding(19).background(.primary.opacity(0.045), in: RoundedRectangle(cornerRadius: 14))
            }.font(.system(size: 15)).padding(.horizontal, 28).padding(.vertical, 15)
        }.frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private func row(_ name: String, _ value: String) -> some View {
        VStack(spacing: 0) {
            HStack { Text(name); Spacer(); Text(value).foregroundStyle(.secondary).monospacedDigit() }
                .frame(minHeight: 42)
            Divider()
        }
    }
}
