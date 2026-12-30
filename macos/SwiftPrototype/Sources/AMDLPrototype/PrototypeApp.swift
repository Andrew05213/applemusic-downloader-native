import AppKit
import SwiftUI

@main
struct PrototypeApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var delegate

    var body: some Scene {
        Window("AMDL", id: "prototype") {
            Dashboard(library: delegate.library, service: delegate.service, player: delegate.player)
        }
        .windowStyle(.hiddenTitleBar)
        .defaultSize(width: 1060, height: 760)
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
        VStack(spacing: 0) {
            HStack(spacing: 0) {
                Sidebar(library: library, service: service)
                Divider()
                switch library.page {
                case .service: ServiceView(service: service, player: player)
                case .account, .search, .downloads:
                    if let online = service.online {
                        OnlinePage(online: online, library: library, player: player)
                            .id(ObjectIdentifier(online))
                    } else {
                        ContentUnavailableView {
                            Label(library.page.rawValue, systemImage: library.page.icon)
                        } description: {
                            Text(service.failure ?? (service.running ? service.status : "启动本地服务后即可使用此功能。"))
                        } actions: {
                            if service.running { ProgressView().controlSize(.small) }
                            else {
                                Button("启动本地服务") { service.start(resources: AppDelegate.resources) }
                                    .buttonStyle(.borderedProminent)
                            }
                        }.frame(maxWidth: .infinity, maxHeight: .infinity)
                    }
                default: CollectionView(library: library, player: player)
                }
            }
            Divider()
            Transport(library: library, player: player)
        }
        .frame(minWidth: 880, minHeight: 620)
        .background((library.dark ?? (system == .dark)) ? Color(rgb: 0x1c1c20) : Color.white)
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
}

private struct Sidebar: View {
    @ObservedObject var library: Library
    @ObservedObject var service: Service
    @Environment(\.colorScheme) var scheme

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 10) {
                Image(systemName: "waveform")
                    .font(.system(size: 19, weight: .bold)).foregroundStyle(.white)
                    .frame(width: 34, height: 34)
                    .background(LinearGradient(colors: [Color(rgb: 0xff6c77), Color(rgb: 0xec1352)],
                                               startPoint: .top, endPoint: .bottom), in: RoundedRectangle(cornerRadius: 9))
                Text("AMDL").font(.system(size: 21, weight: .bold, design: .rounded))
            }.padding(.leading, 10).padding(.bottom, 14)
            caption("音乐")
            nav(.search)
            nav(.music)
            nav(.favorites)
            nav(.history)
            caption("管理").padding(.top, 9)
            nav(.downloads)
            nav(.account)
            nav(.service)
            Button { library.openFiles() } label: {
                HStack(spacing: 11) {
                    Image(systemName: "folder.badge.plus").frame(width: 20).foregroundStyle(Color.rose)
                    Text("打开本地音频")
                    Spacer()
                }.padding(.horizontal, 11).frame(height: 33).contentShape(Rectangle())
            }.buttonStyle(.plain).keyboardShortcut("o").help("打开本机音频文件，仅在本次会话中保留")
            Spacer()
            Divider().padding(.horizontal, 9).padding(.bottom, 11)
            HStack(spacing: 9) {
                Circle().fill(service.readyMS != nil && service.running && !service.stopping ? Color.green : Color.secondary)
                    .frame(width: 8, height: 8)
                Text(service.running && service.readyMS != nil && !service.stopping ? "服务已连接" : service.status)
                    .font(.system(size: 12)).lineLimit(1)
                Spacer()
                Button { library.dark = scheme != .dark } label: {
                    Image(systemName: scheme == .dark ? "sun.max" : "moon")
                        .frame(width: 24, height: 24)
                }.buttonStyle(.plain).help("切换外观")
            }.foregroundStyle(.secondary).padding(.horizontal, 12)
        }
        .font(.system(size: 14))
        .padding(.horizontal, 13).padding(.top, 50).padding(.bottom, 20)
        .frame(width: 199)
        .background(scheme == .dark ? Color(rgb: 0x25252b) : Color(rgb: 0xf5f5f8))
    }

    private func caption(_ title: String) -> some View {
        Text(title).font(.system(size: 11, weight: .medium)).foregroundStyle(.secondary)
            .padding(.leading, 12).padding(.bottom, 4)
    }

    private func nav(_ page: SectionID) -> some View {
        let active = library.page == page
        return Button { library.page = page } label: {
            HStack(spacing: 11) {
                Image(systemName: page.icon).frame(width: 20).foregroundStyle(Color.rose)
                Text(page.rawValue).fontWeight(active ? .semibold : .regular)
                Spacer()
                if page == .account && service.snapshot?.session.state == "authenticated" && service.running {
                    Circle().fill(Color.green).frame(width: 7, height: 7)
                }
                if page == .favorites && !library.favorites.isEmpty {
                    Text("\(library.favorites.count)").font(.caption).foregroundStyle(.secondary)
                }
            }
            .padding(.horizontal, 11).frame(height: 33)
            .background(active ? Color.rose.opacity(0.12) : .clear, in: RoundedRectangle(cornerRadius: 8))
            .contentShape(Rectangle())
        }.buttonStyle(.plain)
    }
}

private struct ServiceView: View {
    @ObservedObject var service: Service
    @ObservedObject var player: Player
    private var online: Bool { service.readyMS != nil && service.running && !service.stopping }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 23) {
                Text("本地服务").font(.system(size: 26, weight: .bold))
                HStack(spacing: 16) {
                    Image(systemName: "cpu").font(.system(size: 28)).foregroundStyle(Color.rose)
                        .frame(width: 56, height: 56).background(Color.rose.opacity(0.1), in: RoundedRectangle(cornerRadius: 14))
                    VStack(alignment: .leading, spacing: 6) {
                        Text("AMDL 服务").font(.title3.bold())
                        HStack(spacing: 6) {
                            Circle().fill(online ? Color.green : Color.secondary).frame(width: 7, height: 7)
                            Text(service.status)
                            Text("·  1.0.5").foregroundStyle(.secondary)
                        }
                    }
                    Spacer()
                    Button(service.running ? "停止服务" : "启动服务") {
                        if service.running { service.stop() } else { service.start(resources: AppDelegate.resources) }
                    }.buttonStyle(.borderedProminent).controlSize(.large).disabled(service.stopping)
                }.padding(19).background(.primary.opacity(0.045), in: RoundedRectangle(cornerRadius: 14))
                Text("运行详情").font(.headline)
                VStack(spacing: 0) {
                    row("虚拟机架构", service.snapshot?.runtime.guestMachine ?? "—")
                    row("加速器", service.snapshot?.runtime.accelerator?.uppercased() ?? "—")
                    row("启动用时", service.readyMS.map { String(format: "%.3f 秒", Double($0)/1000) } ?? "—")
                    row("上次退出码", service.exitCode.map { String($0) } ?? "—")
                    if let fallback = service.snapshot?.runtime.acceleratorFallback {
                        row("加速回退原因", fallback)
                    }
                }
                if let failure = service.failure { Text(failure).foregroundStyle(.red) }
                Label("本机音频可独立播放。服务使用临时资料目录，正常退出后自动清理。", systemImage: "info.circle")
                    .foregroundStyle(.secondary)
                if player.count > 0 { row("AVPlayer 已读取分片", "\(player.served.count) / \(player.count)") }
            }.padding(34)
        }.frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private func row(_ name: String, _ value: String) -> some View {
        VStack(spacing: 0) {
            HStack { Text(name); Spacer(); Text(value).foregroundStyle(.secondary).monospacedDigit() }
                .frame(height: 41)
            Divider()
        }
    }
}
