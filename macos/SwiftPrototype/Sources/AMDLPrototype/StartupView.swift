import SwiftUI

struct StartupView: View {
    @ObservedObject var service: Service
    @ObservedObject var library: Library
    @State private var confirmDisk = false
    private var failed: Bool { service.failure != nil && !service.running }
    var body: some View {
        VStack(spacing: 18) {
            Image(systemName: failed ? "exclamationmark.circle" : "music.note")
                .font(.system(size: 42, weight: .medium, design: .rounded))
                .foregroundStyle(.white)
                .frame(width: 78, height: 78)
                .background(LinearGradient(colors: [.pink, Color.rose], startPoint: .top, endPoint: .bottom),
                            in: RoundedRectangle(cornerRadius: 20))
            Text(failed ? "音乐服务暂不可用" : (service.running ? "正在启动音乐服务" : "音乐服务已停止"))
                .font(.system(size: 24, weight: .bold))
            if service.running {
                ProgressView().progressViewStyle(.linear).frame(width: 230)
                Text(service.status).foregroundStyle(.secondary)
            } else {
                if let reason = service.failure {
                    Text(reason).foregroundStyle(.secondary).multilineTextAlignment(.center)
                        .frame(maxWidth: 390)
                }
                if let delay = service.retryDelay {
                    Text("\(delay) 秒后自动重试").foregroundStyle(.secondary)
                }
                HStack {
                    Button("本地音乐") { library.page = .music }
                    if service.retryDelay != nil { Button("停止重试") { service.stop() } }
                    if let disk = service.legacyDisk {
                    Button("确认数据盘来源…") { confirmDisk = true }
                        .confirmationDialog("已确认这是旧版 Mac ARM64 数据盘？", isPresented: $confirmDisk) {
                            Button("确认并继续") { service.start(resources: AppDelegate.resources, confirmedDisk: disk) }
                            Button("取消", role: .cancel) {}
                        } message: { Text("将为此盘添加 Mac 标记。来源不明或来自 Windows 时请取消。") }
                } else {
                    Button(failed ? "立即重试" : "启动服务") { service.start(resources: AppDelegate.resources) }
                        .buttonStyle(.borderedProminent)
                }
                }.controlSize(.large)
            }
            HStack(spacing: 18) {
                ExportDiagnostics(service: service, title: "导出诊断")
                Button("设置与诊断") { service.settings.page = .account; library.page = .service }
            }.buttonStyle(.link)
        }.frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}
