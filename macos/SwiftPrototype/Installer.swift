import AppKit

// Finder draws the app and Applications icons over this 680 x 400 canvas.
let size = NSSize(width: 680, height: 400)
let image = NSImage(size: size)
image.lockFocus()
let canvas = NSRect(origin: .zero, size: size)
NSGradient(starting: NSColor(srgbRed: 1, green: 0.93, blue: 0.94, alpha: 1),
           ending: NSColor(srgbRed: 0.92, green: 0.94, blue: 1, alpha: 1))!.draw(in: canvas, angle: -32)
func label(_ string: String, y: CGFloat, font: NSFont, color: NSColor) {
    let attrs: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: color]
    let width = (string as NSString).size(withAttributes: attrs).width
    (string as NSString).draw(at: CGPoint(x: (size.width - width) / 2, y: y), withAttributes: attrs)
}
let ink = NSColor(srgbRed: 0.16, green: 0.12, blue: 0.22, alpha: 1)
label("Apple Music Downloader", y: 316, font: .systemFont(ofSize: 28, weight: .semibold), color: ink)
label("将应用拖入右侧的「应用程序」文件夹", y: 277, font: .systemFont(ofSize: 16), color: ink.withAlphaComponent(0.76))
let arrow = NSBezierPath()
arrow.lineWidth = 5
arrow.lineCapStyle = .round
arrow.lineJoinStyle = .round
arrow.move(to: CGPoint(x: 307, y: 175))
arrow.line(to: CGPoint(x: 373, y: 175))
arrow.move(to: CGPoint(x: 354, y: 194))
arrow.line(to: CGPoint(x: 373, y: 175))
arrow.line(to: CGPoint(x: 354, y: 156))
NSColor(srgbRed: 0.9, green: 0.18, blue: 0.35, alpha: 1).setStroke()
arrow.stroke()
image.unlockFocus()
let bitmap = NSBitmapImageRep(data: image.tiffRepresentation!)!
try bitmap.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: CommandLine.arguments[1]))
