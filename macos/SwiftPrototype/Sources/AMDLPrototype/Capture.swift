import AppKit
import ScreenCaptureKit

@MainActor
enum Capture {
    // Capture only the live app window, never a display or another process.
    static func save(_ name: String, in folder: URL) async throws {
        guard let window = NSApp.windows.first(where: {
            $0.isVisible && $0.canBecomeMain && $0.contentView != nil && $0.frame.width >= 850
        }) else { throw ProbeError("找不到 AMDL 主窗口") }
        window.makeKeyAndOrderFront(nil)
        window.makeFirstResponder(nil)
        window.displayIfNeeded()
        try await Task.sleep(nanoseconds: 850_000_000)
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
        guard image.pixelsWide >= 850, image.pixelsHigh >= 600,
              let interior = image.colorAt(x: image.pixelsWide * 9 / 10, y: image.pixelsHigh / 2),
              interior.alphaComponent > 0.9,
              let png = image.representation(using: .png, properties: [:]), png.count > 15000
        else { throw ProbeError("窗口截图为空或尺寸过小") }
        try png.write(to: folder.appendingPathComponent(name + ".png"), options: .atomic)
    }
}
