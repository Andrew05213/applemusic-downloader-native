import AppKit
import ScreenCaptureKit
import SwiftUI

// A titled NSWindow is clamped to the runner's short desktop. Host the same
// player in a temporary app-owned window at the actual requested point size.
private final class PortraitWindow: NSWindow {
    override func constrainFrameRect(_ frameRect: NSRect, to screen: NSScreen?) -> NSRect { frameRect }
}

private struct PortraitPlayer: View {
    @Namespace private var motion
    @ObservedObject var library: Library
    @ObservedObject var player: Player
    @StateObject private var activity = PlayerActivity()
    var body: some View {
        NowPlaying(library: library, player: player, api: nil, motion: motion, activity: activity)
    }
}

@MainActor
enum Capture {
    // Capture only the live app window, never a display or another process.
    static func save(_ name: String, in folder: URL) async throws {
        guard let window = mainWindow() else { throw ProbeError("找不到 AMDL 主窗口") }
        window.makeKeyAndOrderFront(nil)
        window.makeFirstResponder(nil)
        window.displayIfNeeded()
        try await Task.sleep(nanoseconds: 850_000_000)
        try await capture(window, name: name, in: folder, minWidth: 760, minHeight: 560)
    }

    static func portrait(_ library: Library, player: Player, settings: PreferencesStore, in folder: URL) async throws {
        let bounds = NSRect(x: 0, y: 0, width: 760, height: 900)
        let window = PortraitWindow(contentRect: bounds, styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        defer { window.orderOut(nil); window.contentView = nil; window.close() }
        let host = NSHostingView(rootView: PortraitPlayer(library: library, player: player)
            .environmentObject(settings).frame(width: bounds.width, height: bounds.height))
        window.contentView = host
        window.setFrame(bounds, display: true)
        window.orderFront(nil)
        try await Task.sleep(for: .seconds(1))
        guard host.bounds.size == bounds.size, PlayerLayout(size: host.bounds.size, lyrics: library.lyricsVisible).portrait
        else { throw ProbeError("竖向播放页尺寸不符") }
        try await capture(window, name: "player-portrait", in: folder, minWidth: 760, minHeight: 900)
    }

    static func resize(_ size: CGSize, perform: () async throws -> Void) async throws {
        guard let window = mainWindow() else { throw ProbeError("主窗口不可用") }
        let frame = window.frame
        defer { window.setFrame(frame, display: true) }
        window.setFrame(NSRect(origin: frame.origin, size: size), display: true)
        try await Task.sleep(for: .milliseconds(450))
        try await perform()
    }

    static func compact(_ name: String, in folder: URL) async throws {
        guard let window = mainWindow() else { throw ProbeError("主窗口不可用") }
        let frame = window.frame
        defer { window.setFrame(frame, display: true) }
        window.setFrame(NSRect(x: frame.minX, y: frame.minY, width: 900, height: frame.height), display: true)
        try await save(name, in: folder)
    }

    static func saveSheet(_ name: String, in folder: URL) async throws {
        guard let host = mainWindow() else { throw ProbeError("找不到承载 Sheet 的 AMDL 主窗口") }
        var sheet: NSWindow?
        for _ in 0..<40 {
            sheet = host.attachedSheet ?? NSApp.windows.first(where: { $0.isVisible && $0.sheetParent != nil })
            if sheet != nil { break }
            try await Task.sleep(nanoseconds: 100_000_000)
        }
        guard let sheet else { throw ProbeError("找不到 AMDL 确认窗口") }
        sheet.displayIfNeeded()
        try await Task.sleep(nanoseconds: 400_000_000)
        try await capture(sheet, name: name, in: folder, minWidth: 420, minHeight: 260)
    }

    private static func mainWindow() -> NSWindow? {
        NSApp.windows.first(where: {
            $0.isVisible && $0.canBecomeMain && $0.contentView != nil && $0.frame.width >= 760
        })
    }

    private static func capture(_ window: NSWindow, name: String, in folder: URL,
                                minWidth: Int, minHeight: Int) async throws {
        let image: NSBitmapImageRep
        do {
            let content = try await SCShareableContent.currentProcess
            guard let own = content.windows.first(where: { Int($0.windowID) == window.windowNumber })
            else { throw ProbeError("窗口未出现在当前进程列表") }
            let config = SCStreamConfiguration()
            config.width = Int(own.frame.width * window.backingScaleFactor)
            config.height = Int(own.frame.height * window.backingScaleFactor)
            config.showsCursor = false
            config.ignoreShadowsSingleWindow = true
            let cg = try await SCScreenshotManager.captureImage(
                contentFilter: SCContentFilter(desktopIndependentWindow: own), configuration: config)
            image = NSBitmapImageRep(cgImage: cg)
        } catch {
            // Runners may deny ScreenCaptureKit. Render the existing NSWindow hierarchy in place.
            guard let view = window.contentView?.superview ?? window.contentView,
                  let bitmap = view.bitmapImageRepForCachingDisplay(in: view.bounds)
            else { throw ProbeError("无法读取 AMDL 窗口") }
            view.cacheDisplay(in: view.bounds, to: bitmap)
            image = bitmap
            FileHandle.standardError.write(Data("Using AppKit window cache for \(name)\n".utf8))
        }
        let centerX = Int(Double(image.pixelsWide) * 0.9)
        let centerY = Int(Double(image.pixelsHigh) * 0.5)
        guard image.pixelsWide >= minWidth, image.pixelsHigh >= minHeight,
              let interior = image.colorAt(x: centerX, y: centerY), interior.alphaComponent > 0.9,
              let png = image.representation(using: .png, properties: [:]), png.count > 15_000
        else { throw ProbeError("窗口截图为空或尺寸过小") }
        try png.write(to: folder.appendingPathComponent(name + ".png"), options: .atomic)
    }
}
