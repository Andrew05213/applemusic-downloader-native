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
        .commands {
            CommandGroup(after: .sidebar) {
                Button("切换侧边栏") { delegate.library.sidebar.toggle() }
                    .keyboardShortcut("s", modifiers: [.control, .command])
                Button("搜索音乐") {
                    delegate.library.focusSearch()
                }.keyboardShortcut("k", modifiers: .command)
                Button("打开本地音频…") { delegate.library.openFiles() }.keyboardShortcut("o")
            }
        }
    }
}

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    let service = Service()
    let player = Player()
    lazy var library = Library(player: player, folder: AppDelegate.fixture, silent: PreferencesStore.smoke, includeStudies: false)
    static let resources = Bundle.main.resourceURL!
    static var fixture: URL {
        if PreferencesStore.smoke, let path = ProcessInfo.processInfo.environment["AMDL_FIXTURE_DIR"] {
            return URL(fileURLWithPath: path, isDirectory: true)
        }
        return resources.appendingPathComponent("AudioFixture")
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        let smoke = CommandLine.arguments.contains("--smoke")
        NSApp.activate(ignoringOtherApps: true)
        if smoke {
            player.load(Self.fixture, silent: true)
            Task { await Smoke.run(service: service, player: player, resources: Self.resources, library: library) }
        } else {
            library.restore(service.profile)
            service.start(resources: Self.resources)
        }
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        library.saveState()
        player.close()
        service.stop()
        guard service.running else { return .terminateNow }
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
    @Environment(\.accessibilityReduceMotion) private var reduced
    @Namespace private var playerMotion

    private var pageTransition: AnyTransition {
        guard !reduced else { return .identity }
        let distance: CGFloat = library.goingBack ? -24 : 24
        return .asymmetric(insertion: .offset(x: distance).combined(with: .opacity),
                           removal: .offset(x: -distance).combined(with: .opacity))
    }

    private var pageBody: some View {
        ZStack {
            content.id(library.location).transition(pageTransition)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .clipped()
        .animation(reduced ? nil : Animation.easeOut(duration: 0.18), value: library.location)
    }

    private var browser: some View {
        HStack(spacing: 0) {
            if library.sidebar { Sidebar(library: library, service: service) }
            else { CompactRail(library: library, service: service) }
            VStack(spacing: 0) {
                Chrome(library: library, service: service)
                if library.compactSearch && !library.sidebar {
                    CompactSearch(library: library, service: service)
                }
                pageBody
                if library.hasSelection { Transport(library: library, player: player, motion: playerMotion) }
            }
            .background {
                if let destination = library.location.detail, let online = service.online,
                   destination.kind == .albums || destination.kind == .playlists {
                    ReleaseBackground(reader: online.reader, destination: destination)
                }
            }
        }
    }

    private var darkAppearance: Bool { library.dark ?? (system == .dark) }

    @ViewBuilder private var layout: some View {
        if library.expanded {
            let api: DesktopAPI? = service.snapshot?.session.state == "authenticated" ? service.online?.api : nil
            NowPlaying(library: library, player: player, api: api, motion: playerMotion, activity: library.playerActivity)
        } else {
            browser
        }
    }

    private var workspace: some View {
        layout
            .frame(minWidth: 760, minHeight: 560)
            .environment(\.browseService, service.online?.api)
            .environment(\.browseMemory, library.scrollMemory)
            .onGeometryChange(for: Bool.self, of: { proxy in proxy.size.width < 965 },
                              action: { narrow in
                                  let retainFocus = library.compactSearch
                                  if narrow && library.sidebarSearchFocused { library.compactSearch = true }
                                  library.narrow = narrow
                                  if retainFocus && library.sidebar { library.transferSearchFocus = true; library.focusSearch() }
                              })
            .animation(reduced ? nil : Animation.easeInOut(duration: 0.2), value: library.sidebar)
            .animation(reduced ? nil : Animation.spring(duration: 0.45, bounce: 0.08), value: library.expanded)
            .background(darkAppearance ? Color(rgb: 0x1d1c1f) : Color(rgb: 0xfcfcfd))
    }

    private var windowContent: some View {
        workspace
            .background {
                if let online = service.online {
                    VerificationRoute(online: online, library: library)
                    PlaylistSync(online: online, library: library, store: online.playlists)
                        .id(ObjectIdentifier(online))
                        .task { await online.monitor() }
                    .task { await online.watchCapabilities() }
                }
            }
            .onChange(of: service.online == nil) { _, offline in
                if offline { library.forgetPlaylists(); library.endOnlineSession() }
            }
            .overlay {
                TransportOverlay(library: library, player: player)
                    .environment(\.colorScheme, (library.expanded || darkAppearance) ? ColorScheme.dark : ColorScheme.light)
            }
            .onChange(of: library.location) { _, _ in
                library.transportPanel = nil
                library.compactSearch = false
            }
            .onChange(of: library.expanded) { _, _ in library.transportPanel = nil }
            .environmentObject(service.settings)
            .ignoresSafeArea()
            .tint(Color.rose)
            .preferredColorScheme(library.dark.map { $0 ? .dark : .light })
    }

    var body: some View {
        windowContent
            .onChange(of: player.speed) { _, _ in library.scheduleSave() }
            .onChange(of: player.volume) { _, _ in library.scheduleSave() }
            .onChange(of: player.playing) { _, playing in
                if playing && !player.ended { library.recordPlay() }
            }
            .onChange(of: player.ended) { _, ended in
                if ended && !CommandLine.arguments.contains("--smoke") { library.move(1, automatic: true) }
            }
            .alert("播放地区不同", isPresented: Binding(get: { !library.queueNotice.isEmpty },
                                                  set: { if !$0 { library.queueNotice = "" } })) {
                Button("好") { library.queueNotice = "" }
            } message: { Text(library.queueNotice) }
            .alert("本地音乐", isPresented: Binding(get: { !library.importNotice.isEmpty },
                                                   set: { if !$0 { library.importNotice = "" } })) {
                Button("好") { library.importNotice = "" }
            } message: { Text(library.importNotice) }
    }

    @ViewBuilder private var content: some View {
        switch library.page {
        case .queue: QueueEditor(library: library, player: player)
        case .service: SettingsPane(service: service, player: player, library: library, settings: service.settings)
        case .home, .discover, .account, .search, .playlists, .downloads:
            if library.page == .downloads && (service.online == nil || (PreferencesStore.smoke && service.smokeHistory != nil)) {
                RecoveryHistory(service: service, library: library)
            } else if let online = service.online {
                OnlinePage(online: online, library: library, player: player)
                    .id(ObjectIdentifier(online))
            } else {
                StartupView(service: service, library: library)
            }
        default: CollectionView(library: library, player: player)
        }
    }
}

private struct Chrome: View {
    @ObservedObject var library: Library
    @ObservedObject var service: Service
    @Environment(\.colorScheme) private var scheme
    private let regions = ["us": "美国", "cn": "中国大陆", "hk": "中国香港", "tw": "台湾", "kr": "韩国", "jp": "日本", "gb": "英国"]
    var body: some View {
        HStack(spacing: 17) {
            HStack(spacing: 0) {
                Button { library.navigate(true) } label: {
                    Image(systemName: "chevron.left").frame(width: 35, height: 31)
                }.disabled(library.back.isEmpty).keyboardShortcut("[", modifiers: .command).accessibilityLabel("返回").help("返回 ⌘[")
                Button { library.navigate(false) } label: {
                    Image(systemName: "chevron.right").frame(width: 35, height: 31)
                }.disabled(library.forward.isEmpty).keyboardShortcut("]", modifiers: .command).accessibilityLabel("前进").help("前进 ⌘]")
            }.padding(.horizontal, 3).nativeGlass()
            Spacer()
            if let online = service.online, library.location.detail != nil {
                Button { Task { await online.refreshCatalog(library) } } label: {
                    Image(systemName: "arrow.clockwise")
                }.help("刷新详情").keyboardShortcut("r", modifiers: .command)
            }
            if let online = service.online { PlaylistPreviewBadge(store: online.playlists) }
            if let online = service.online { TransferPulse(online: online, library: library) }
            Button { service.online?.closeJob(); library.page = .downloads } label: {
                Label("下载任务", systemImage: "arrow.down.to.line").labelStyle(.iconOnly)
                    .frame(width: 30, height: 30).contentShape(Rectangle())
            }.help("下载任务")
            Menu {
                Button { library.chooseStorefront(nil, online: service.online) } label: {
                    if library.selectedStorefront == nil { Label("跟随账号", systemImage: "checkmark") }
                    else { Text("跟随账号") }
                }
                Divider()
                ForEach(library.storefrontOptions, id: \.self) { code in
                    Button { library.chooseStorefront(code, online: service.online) } label: {
                        if code == library.selectedStorefront { Label(regions[code] ?? code, systemImage: "checkmark") }
                        else { Text(regions[code] ?? code) }
                    }
                }
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: "globe")
                    Text(regions[library.storefront] ?? library.storefront.uppercased())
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
            .padding(.leading, library.sidebar ? 24 : 44).padding(.trailing, 23).frame(height: 54)
    }
}

private struct Sidebar: View {
    @ObservedObject var library: Library
    @ObservedObject var service: Service
    @Environment(\.colorScheme) var scheme
    @FocusState private var focused: Bool
    @Namespace private var selection
    @State private var searchSelection: TextSelection?
    @Environment(\.accessibilityReduceMotion) private var reduced

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 7) {
                AppMark(size: 26)
                Text("Music 下载器").font(.system(size: 16, weight: .semibold))
                Spacer(minLength: 0)
                Button { library.sidebar = false } label: { Image(systemName: "sidebar.left") }
                    .buttonStyle(.plain).foregroundStyle(.secondary).help("收起侧边栏")
            }.padding(.horizontal, 8).padding(.top, 42).padding(.bottom, 17)
            HStack(spacing: 6) {
                Button { focused = true } label: { Image(systemName: "magnifyingglass") }
                    .buttonStyle(.plain).accessibilityLabel("搜索音乐").help("搜索音乐 ⌘K")
                TextField("搜索音乐", text: $library.searchTerm, selection: $searchSelection).textFieldStyle(.plain).focused($focused)
                    .onChange(of: focused) { _, value in library.sidebarSearchFocused = value }
                    .onDisappear { library.sidebarSearchFocused = false }
                    .onChange(of: library.searchFocus) { _, _ in
                        guard library.sidebar else { return }
                        focused = true
                        let text = library.searchTerm
                        searchSelection = TextSelection(range: text.startIndex..<text.endIndex)
                    }
                    .onAppear { if library.transferSearchFocus { focused = true; library.transferSearchFocus = false } }
                    .onSubmit {
                        library.page = library.searchTerm.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? .discover : .search
                        service.online?.region = library.storefront
                        service.online?.term = library.searchTerm
                        service.online?.search()
                        focused = false
                    }
                if !library.searchTerm.isEmpty {
                    Button {
                        library.searchTerm = ""
                        focused = true
                    } label: { Image(systemName: "xmark.circle.fill") }.buttonStyle(.plain)
                }
            }.foregroundStyle(.secondary).padding(.horizontal, 11).frame(height: 38)
                .background(Color.primary.opacity(0.055), in: Capsule())
                .overlay(Capsule().stroke(focused ? Color.rose.opacity(0.7) : Color.clear))
                .padding(.bottom, 13)
            ScrollView {
                VStack(alignment: .leading, spacing: 3) {
                    nav(.home)
                    nav(.discover)
                    nav(.playlists)
                    sectionDivider
                    nav(.downloads)
                    nav(.service).keyboardShortcut(",", modifiers: .command)
                    if let online = service.online {
                        PlaylistSidebar(store: online.playlists, library: library)
                    }
                    sectionDivider
                    nav(.music)
                    nav(.favorites)
                    nav(.history)
                    Button { library.openFiles() } label: {
                        HStack(spacing: 10) {
                            Image(systemName: "folder.badge.plus").frame(width: 20)
                            Text("打开本地音频")
                            Spacer()
                        }.padding(.horizontal, 10).frame(height: 39).contentShape(Rectangle())
                    }.buttonStyle(.plain).help("打开音频 ⌘O").foregroundStyle(.secondary)
                }
            }.scrollIndicators(.hidden)
            .animation(reduced ? nil : .spring(duration: 0.34, bounce: 0.08), value: library.page)
            Divider().padding(.horizontal, 7).padding(.vertical, 10)
            Group {
                if let online = service.online { AccountButton(online: online, library: library) }
                else {
                    Button { library.page = .account } label: {
                        HStack(spacing: 10) {
                            Image(systemName: "person.crop.circle").font(.system(size: 28, weight: .light))
                                .overlay(alignment: .bottomTrailing) {
                                    Circle().fill(Color.gray).frame(width: 9, height: 9)
                                }
                            Text("账号与服务").fontWeight(.medium)
                            Spacer()
                            Image(systemName: "chevron.right").font(.caption).foregroundStyle(.secondary)
                        }.padding(7).contentShape(Rectangle())
                    }.buttonStyle(.plain).help(service.status)
                }
            }.padding(.bottom, 10)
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


    private var sectionDivider: some View {
        Divider().padding(.horizontal, 10).padding(.vertical, 9)
    }

    private func nav(_ page: SectionID) -> some View {
        let active = library.page == page && library.location.playlistID == nil
        return Button {
            if page == .service { service.settings.page = nil }
            if page == .downloads { service.online?.closeJob() }
            library.page = page
            focused = false
        } label: {
            HStack(spacing: 10) {
                Image(systemName: page.icon).font(.system(size: 15)).frame(width: 20)
                    .foregroundStyle(active ? Color.rose : Color.secondary)
                Text(page.rawValue).fontWeight(active ? .semibold : .regular)
                Spacer()
                if page == .downloads, let online = service.online { TransferCount(online: online) }
            }
            .padding(.horizontal, 10).frame(height: 39).contentShape(Rectangle())
            .modifier(NavigationHighlight(selected: active, namespace: selection))
        }.buttonStyle(.plain).feedHint(page, library: library)
    }
}
