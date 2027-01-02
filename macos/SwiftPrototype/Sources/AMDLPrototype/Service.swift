import Darwin
import Foundation
import Combine

struct ProbeError: LocalizedError {
    let message: String
    init(_ message: String) { self.message = message }
    var errorDescription: String? { message }
}

private struct Receipt: Decodable {
    let nativeServer: Bool
    let port: UInt16?
    let version: String?
    let code: String?
}

struct Snapshot: Decodable {
    struct Runtime: Decodable {
        let phase: String
        let guestMachine: String?
        let accelerator: String?
        let acceleratorFallback: String?
        var stage, guestBootEvent: String?
        var processExitCode: Int?
        var bundleVerifyMs, statePrepareMs, guestBootMs: Int?
        var timings: [String: Int] {
            ["bundleVerify": bundleVerifyMs, "statePrepare": statePrepareMs, "guestBoot": guestBootMs].compactMapValues { $0 }
        }
        let code: String?
    }
    struct Session: Decodable {
        let state: String
        let region, code: String?
        var stage: String? = nil
        var diagnostics: SessionDiagnostics? = nil
    }
    let runtime: Runtime
    let downloadDirectory: String?
    let session: Session
}

final class NoRedirect: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest,
                    completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

private func sparePort() throws -> UInt16 {
    let fd = socket(AF_INET, SOCK_STREAM, 0)
    guard fd >= 0 else { throw ProbeError("无法创建本地端口") }
    defer { Darwin.close(fd) }
    var address = sockaddr_in()
    var length = socklen_t(MemoryLayout<sockaddr_in>.size)
    address.sin_len = UInt8(length)
    address.sin_family = sa_family_t(AF_INET)
    address.sin_addr = in_addr(s_addr: inet_addr("127.0.0.1"))
    let success = withUnsafeMutablePointer(to: &address) {
        $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
            Darwin.bind(fd, $0, length) == 0 && getsockname(fd, $0, &length) == 0
        }
    }
    guard success else { throw ProbeError("无法分配 Guest 端口") }
    return UInt16(bigEndian: address.sin_port)
}

@MainActor
final class Service: ObservableObject {
    let settings = PreferencesStore()
    let journal = ActivityHistory()
    private(set) var loginTimeline = SessionTimeline()
    private(set) var runtimeHistory: [RuntimeReport] = []
    private func recordRuntime(_ event: RuntimeReport) {
        runtimeHistory = Array(runtimeHistory.suffix(31)) + [event]
    }
    @Published private(set) var startupMS: [String: Int] = [:]
    @Published private(set) var status = "未启动"
    @Published private(set) var snapshot: Snapshot?
    @Published private(set) var readyMS: Int?
    @Published private(set) var running = false
    @Published private(set) var stopping = false
    @Published private(set) var exitCode: Int32?
    @Published private(set) var failure: String?
    @Published private(set) var online: Online?
    // Local history can be read after the service handshake, before the guest is ready.
    @Published private(set) var historyAPI: DesktopAPI?
    private(set) var lastHistory: [QueueEntry]?
    @Published var smokeHistory: [QueueEntry]?

    private func disconnectOnline() {
        if let online {
            if online.jobsRead && online.page == HistoryPage() {
                lastHistory = online.jobs
            } else if !online.activeJobs.isEmpty {
                lastHistory = online.activeJobs
            }
            online.close()
        }
        online = nil
        settings.detach()
    }

    private var child: Process?
    var smokeProcessID: Int32? {
        guard PreferencesStore.smoke, let child, child.isRunning else { return nil }
        return child.processIdentifier
    }
    private var input: Pipe?
    let profile = ClientProfile(temporary: PreferencesStore.smoke)
    private var retry = RetryPolicy()
    private var restart: Task<Void, Never>?
    private var restartResources: URL?
    private var automatic = false
    @Published private(set) var legacyDisk: GuestDisk.Identity?
    private var disk: GuestDisk?
    private var stable: Task<Void, Never>?
    @Published private(set) var retryDelay: Int?
    var retryCount: Int { retry.failures }
    var canDiscardTemporary: Bool { !running && child == nil && exitCode == 0 }
    private var monitor: Task<Void, Never>?
    private var deadline: Task<Void, Never>?
    private var forceStop: Task<Void, Never>?
    private var session: URLSession?

    func start(resources: URL, recovering: Bool = false, confirmedDisk: GuestDisk.Identity? = nil) {
        guard !running else { return }
        if !recovering {
            restart?.cancel()
            retry.reset()
        }
        retryDelay = nil
        automatic = !PreferencesStore.smoke
        restartResources = resources
        snapshot = nil
        readyMS = nil
        failure = nil
        exitCode = nil
        legacyDisk = nil
        do {
            try launch(resources: resources, confirmedDisk: confirmedDisk)
        } catch {
            recordRuntime(RuntimeReport(nil, failedAt: "desktop_service"))
            failure = (error as? ProbeError)?.message ?? "无法启动 amdl-service"
            if running { shutdown() } else { status = "启动失败" }
        }
    }

    private func launch(resources: URL, confirmedDisk: GuestDisk.Identity?) throws {
        struct Manifest: Decodable { let guestArch: String; let controlProtocol: Int }
        let manifest = resources.appendingPathComponent("native-runtime/bundle.json")
        guard FileManager.default.isReadableFile(atPath: manifest.path) else { throw ProbeError("缺少运行组件，请检查应用是否完整。") }
        let config = try JSONDecoder().decode(Manifest.self, from: Data(contentsOf: manifest))
        guard config.guestArch == "arm64", config.controlProtocol == 1 else {
            throw ProbeError("需要 ARM64 Guest 运行包")
        }
        let fm = FileManager.default
        try profile.acquire()
        journal.open(profile.root)
        startupMS = [:]
        let root = profile.root
        let guardDisk = GuestDisk(directory: root.appendingPathComponent("data/runtime"),
                                  template: resources.appendingPathComponent("native-runtime/guest/data.img"))
        if let legacy = try guardDisk.inspect() {
            guard confirmedDisk == legacy else {
                legacyDisk = legacy
                throw ProbeError("旧版 Mac 和 x64 数据盘使用相同标识。仅在确认此盘来自旧版 Mac ARM64 时继续。")
            }
            try guardDisk.record(expected: legacy)
        }
        disk = guardDisk
        let bin = resources.appendingPathComponent("bin")
        let proc = Process()
        proc.executableURL = bin.appendingPathComponent("amdl-service")
        proc.arguments = ["__native-desktop", "--manifest", manifest.path,
                          "--data-dir", root.appendingPathComponent("data").path,
                          "--output-dir", (PreferencesStore.smoke ? root.appendingPathComponent("output") : settings.defaultDirectory).path,
                          "--guest-port", String(try sparePort())]
        proc.currentDirectoryURL = root
        proc.environment = ["HOME": root.path, "TMPDIR": fm.temporaryDirectory.path, "PATH": bin.path]
        let writer = Pipe(), reader = Pipe()
        proc.standardInput = writer
        proc.standardOutput = reader
        proc.standardError = FileHandle.nullDevice
        proc.terminationHandler = { [weak self] process in
            Task { @MainActor in self?.didExit(process) }
        }
        let started = ProcessInfo.processInfo.systemUptime
        try proc.run()
        child = proc
        running = true
        status = "等待服务握手"
        input = writer
        let key = (0..<32).map { _ in String(format: "%02x", UInt8.random(in: 0...255)) }.joined()
        var startup = try JSONEncoder().encode(["apiAccessToken": key])
        startup.append(10)
        try writer.fileHandleForWriting.write(contentsOf: startup)
        setDeadline(30, message: "服务握手超时")
        monitor = Task {
            do {
                for try await line in reader.fileHandleForReading.bytes.lines {
                    try Task.checkCancellation()
                    guard line.utf8.count <= 131072 else { throw ProbeError("无效的服务回执") }
                    let reply = try JSONDecoder().decode(Receipt.self, from: Data(line.utf8))
                    guard reply.nativeServer, let port = reply.port, port > 0 else {
                        throw ProbeError(reply.code ?? "服务未就绪")
                    }
                    guard reply.version == AppVersion.current else { throw ProbeError("需要 \(AppVersion.current) 后端") }
                    setDeadline(180, message: "Guest 就绪超时")
                    startupMS["handshake"] = Int((ProcessInfo.processInfo.systemUptime - started) * 1000)
                    status = "正在启动 ARM64 Guest"
                    try await poll(port: port, key: key, started: started)
                    return
                }
                throw ProbeError("握手前服务已退出")
            } catch {
                guard !Task.isCancelled, child === proc, !stopping else { return }
                journal.record(.service, .runtime)
                failure = (error as? ProbeError)?.message ?? "服务连接失败"
                shutdown()
            }
        }
    }

    private func poll(port: UInt16, key: String, started: Double) async throws {
        let config = URLSessionConfiguration.ephemeral
        config.urlCache = nil
        config.httpCookieStorage = nil
        config.urlCredentialStorage = nil
        config.connectionProxyDictionary = [:]
        let client = URLSession(configuration: config, delegate: NoRedirect(), delegateQueue: nil)
        session = client
        historyAPI = DesktopAPI(session: client, port: port, key: key)
        var request = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/api/native/state")!,
                                 timeoutInterval: 10)
        request.setValue("Bearer " + key, forHTTPHeaderField: "Authorization")
        var misses = 0
        while !Task.isCancelled {
            let data: Data
            let response: URLResponse
            do {
                (data, response) = try await client.data(for: request)
                misses = 0
            } catch {
                try Task.checkCancellation()
                misses += 1
                if misses >= 3 { throw error }
                status = "正在重新连接"
                try await Task.sleep(for: .seconds(1))
                continue
            }
            try Task.checkCancellation()
            guard (response as? HTTPURLResponse)?.statusCode == 200, data.count <= 4 << 20 else {
                throw ProbeError("状态接口响应无效")
            }
            let info = try JSONDecoder().decode(Snapshot.self, from: data)
            let runtime = info.runtime
            if snapshot?.runtime.phase != runtime.phase || snapshot?.runtime.stage != runtime.stage ||
               snapshot?.runtime.acceleratorFallback != runtime.acceleratorFallback {
                recordRuntime(RuntimeReport(runtime))
            }
            loginTimeline.observe(info.session.diagnostics)
            snapshot = info
            if runtime.phase == "failed" { throw ProbeError(runtime.code ?? "Guest 启动失败") }
            if runtime.phase != "ready", online != nil {
                disconnectOnline()
                readyMS = nil
                status = "正在恢复服务"
                setDeadline(180, message: "服务恢复超时")
            }
            if runtime.phase == "ready" {
                guard runtime.guestMachine == "aarch64",
                      ["hvf", "tcg"].contains(runtime.accelerator ?? "") else {
                    throw ProbeError("Guest 架构或加速器不匹配")
                }
                if online == nil {
                    try disk?.record()
                    let api = DesktopAPI(session: client, port: port, key: key)
                    let elapsed = Int((ProcessInfo.processInfo.systemUptime - started) * 1000)
                    startupMS["guestWait"] = max(0, elapsed - (startupMS["handshake"] ?? 0))
                    try await settings.attach(api)
                    try Task.checkCancellation()
                    startupMS["preferences"] = max(0, Int((ProcessInfo.processInfo.systemUptime - started) * 1000) - elapsed)
                    journal.record(.service, .ready)
                    online = Online(api: api, session: info.session, history: journal)
                } else {
                    online?.observe(info.session)
                }
                if readyMS == nil {
                    deadline?.cancel()
                    stable?.cancel()
                    stable = Task {
                        do { try await Task.sleep(for: .seconds(60)) } catch { return }
                        if online != nil { retry.reset() }
                    }
                    readyMS = Int((ProcessInfo.processInfo.systemUptime - started) * 1000)
                }
                status = "已就绪"
            }
            try await Task.sleep(nanoseconds: readyMS == nil ? 300_000_000 : 2_000_000_000)
        }
    }

    private func setDeadline(_ seconds: UInt64, message: String) {
        deadline?.cancel()
        deadline = Task {
            do { try await Task.sleep(nanoseconds: seconds * 1_000_000_000) } catch { return }
            failure = message
            shutdown()
        }
    }

    // Smoke only. Closing our private pipe without calling stop() exercises
    // unexpected child exit and the regular backoff without orphaning QEMU.
    func interruptSmokeConnection() throws {
        guard PreferencesStore.smoke, profile.temporary, running, !stopping, let input, online != nil
        else { throw ProbeError("无法测试断开连接") }
        automatic = true
        try input.fileHandleForWriting.close()
        self.input = nil
    }

    func stop() {
        automatic = false
        restart?.cancel()
        retryDelay = nil
        shutdown()
    }

    private func shutdown() {
        guard let proc = child, !stopping else { return }
        stopping = true
        status = "正在关闭"
        cancelRequests()
        // EOF is the Go parent's shutdown protocol. Allow time for QEMU and the DB.
        try? input?.fileHandleForWriting.close()
        input = nil
        forceStop = Task {
            do { try await Task.sleep(nanoseconds: 60_000_000_000) } catch { return }
            guard child === proc, proc.isRunning else { return }
            failure = "正常退出超时"
            proc.terminate()
        }
    }

    private func cancelRequests() {
        deadline?.cancel()
        monitor?.cancel()
        stable?.cancel()
        historyAPI = nil
        disconnectOnline()
        session?.invalidateAndCancel()
        session = nil
    }

    private func didExit(_ proc: Process) {
        guard child === proc else { return }
        forceStop?.cancel()
        cancelRequests()
        exitCode = proc.terminationStatus
        if !stopping || exitCode != 0 { failure = failure ?? "服务意外退出" }
        if failure != nil && snapshot?.runtime.phase != "failed" {
            recordRuntime(RuntimeReport(snapshot?.runtime, failedAt: snapshot?.runtime.stage ?? "desktop_service",
                                        exitCode: proc.terminationStatus))
        }
        child = nil
        input = nil
        snapshot = nil
        status = failure == nil ? "已停止" : "服务异常"
        stopping = false
        running = false
        guard automatic, failure != nil, let resources = restartResources, let delay = retry.next() else { return }
        retryDelay = delay
        restart = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(delay)) } catch { return }
            guard let self, self.automatic, !self.running else { return }
            self.start(resources: resources, recovering: true)
        }
    }
}
