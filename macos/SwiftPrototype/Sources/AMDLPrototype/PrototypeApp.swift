import AppKit
import SwiftUI

@main
struct PrototypeApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var delegate

    var body: some Scene {
        Window("AMDL · Mac 原型", id: "prototype") {
            Dashboard(service: delegate.service, player: delegate.player)
        }
        .windowResizability(.contentSize)
    }
}

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    let service = Service()
    let player = Player()
    static let resources = Bundle.main.resourceURL!
    static let fixture = resources.appendingPathComponent("AudioFixture")

    func applicationDidFinishLaunching(_ notification: Notification) {
        let smoke = CommandLine.arguments.contains("--smoke")
        player.load(Self.fixture, silent: smoke)
        if smoke {
            Task { await Smoke.run(service: service, player: player, resources: Self.resources) }
        } else {
            NSApp.activate(ignoringOtherApps: true)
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
    @ObservedObject var service: Service
    @ObservedObject var player: Player
    @State private var dragTime: Double?

    var body: some View {
        VStack(alignment: .leading, spacing: 22) {
            HStack(spacing: 12) {
                Image(systemName: "waveform.circle.fill")
                    .font(.system(size: 42)).foregroundStyle(.pink)
                VStack(alignment: .leading, spacing: 3) {
                    Text("运行与播放验证").font(.title2.bold())
                    Text("Apple Silicon   /   SwiftUI   /   1.0.5").foregroundStyle(.secondary)
                }
                Spacer()
                Label("无账号测试", systemImage: "person.crop.circle.badge.checkmark")
                    .foregroundStyle(.secondary)
            }
            GroupBox {
                VStack(alignment: .leading, spacing: 14) {
                    HStack {
                        Label("Go 服务", systemImage: "cpu").font(.headline)
                        Text(service.status).foregroundStyle(.secondary)
                        Spacer()
                        if service.running && (service.readyMS == nil || service.stopping) {
                            ProgressView().controlSize(.small)
                        }
                        Button(service.running ? "停止服务" : "启动服务") {
                            if service.running { service.stop() }
                            else { service.start(resources: AppDelegate.resources) }
                        }
                        .disabled(service.stopping)
                        .buttonStyle(.borderedProminent)
                    }
                    Divider()
                    HStack {
                        metric("Guest", service.snapshot?.runtime.guestMachine ?? "—")
                        metric("加速器", service.snapshot?.runtime.accelerator?.uppercased() ?? "—")
                        metric("启动耗时", service.readyMS.map { String(format: "%.3f s", Double($0)/1000) } ?? "—")
                        metric("退出码", service.exitCode.map { String($0) } ?? "—")
                    }
                    if let failure = service.failure { Text(failure).foregroundStyle(.red) }
                    else if let fallback = service.snapshot?.runtime.acceleratorFallback {
                        Text("启动回退 · " + fallback).foregroundStyle(.orange)
                    } else {
                        Text("使用独立的临时资料目录，停止服务后清理。").foregroundStyle(.secondary)
                    }
                }.padding(12)
            }
            GroupBox {
                VStack(alignment: .leading, spacing: 14) {
                    HStack {
                        Label("原生分片播放", systemImage: "waveform").font(.headline)
                        Text(player.state).foregroundStyle(.secondary)
                        Spacer()
                        Text("AVPlayer · AAC-LC · 48 kHz").font(.callout).foregroundStyle(.secondary)
                    }
                    HStack(spacing: 4) {
                        ForEach(0..<player.count, id: \.self) { i in
                            Capsule().fill(player.served.contains(i) ? Color.pink : Color.secondary.opacity(0.2))
                        }
                    }
                    .frame(height: 6)
                    .accessibilityHidden(true)
                    HStack(spacing: 12) {
                        Button {
                            if player.playing { player.pause() } else { player.play() }
                        } label: {
                            Image(systemName: player.playing ? "pause.circle.fill" : "play.circle.fill")
                                .font(.system(size: 32))
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(player.playing ? "暂停" : "播放")
                        .keyboardShortcut(.space, modifiers: [])
                        Text(clock(dragTime ?? player.position))
                        Slider(value: Binding(get: { dragTime ?? player.position }, set: { dragTime = $0 }),
                               in: 0...max(1, player.duration), onEditingChanged: { editing in
                            if !editing, let time = dragTime { player.seek(to: time); dragTime = nil }
                        })
                        .accessibilityLabel("播放进度")
                        Text(clock(player.duration))
                    }
                    .monospacedDigit()
                    .disabled(!player.ready)
                    HStack {
                        Text("440 Hz 合成音频   ·   已提供 \(player.served.count) / \(player.count) 段")
                            .foregroundStyle(.secondary)
                        Spacer()
                        Button("重新载入") { player.load(AppDelegate.fixture, silent: false) }
                    }
                    if let failure = player.failure { Text(failure).foregroundStyle(.red) }
                }.padding(12)
            }
        }
        .padding(26)
        .frame(width: 600)
        .tint(.pink)
        .disabled(CommandLine.arguments.contains("--smoke"))
    }

    private func metric(_ title: String, _ value: String) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(title).foregroundStyle(.secondary)
            Text(value).font(.system(.body, design: .monospaced).weight(.medium))
        }.frame(maxWidth: .infinity, alignment: .leading)
    }

    private func clock(_ time: Double) -> String {
        String(format: "%d:%02d", Int(time) / 60, Int(time) % 60)
    }
}
