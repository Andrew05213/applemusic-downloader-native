import SwiftUI

extension Color {
    init(rgb v: Int) {
        self.init(red: Double(v >> 16 & 255)/255, green: Double(v >> 8 & 255)/255,
                  blue: Double(v & 255)/255)
    }

    static var rose: Color { MusicAppearance.shared.accent.color }
    static var accentHighlight: Color { MusicAppearance.shared.accent.highlight }
}

// Original layered coastlines. The square covers and the panorama share a horizon.
struct Landscape: View {
    var index = 0
    var wide = false

    private static let colors = [
        [0x584484, 0xfa7680, 0xffc787, 0xffeca5, 0xb74871, 0x683a73, 0x302456, 0x171737],
        [0x26749b, 0x76d2c4, 0xffedb9, 0xfff9d6, 0x519d96, 0x217881, 0x13495d, 0x0d2c43],
        [0x252565, 0x507ce1, 0xe4a5da, 0xffeff4, 0x635ac1, 0x404194, 0x232264, 0x171337],
        [0x2a1848, 0x984293, 0xff887e, 0xffdfac, 0xb54786, 0x66267a, 0x35194f, 0x1d112f],
        [0x12234d, 0x3268a4, 0x72d9f0, 0xe2ffff, 0x1c80ae, 0x17558b, 0x112f63, 0x101d3c]
    ]

    var body: some View {
        Canvas { ctx, size in
            let palette = Self.colors[index].map { Color(rgb: $0) }
            let w = size.width, h = size.height, sea = h * 0.636
            let center = CGPoint(x: w * (wide ? 0.713 : 0.59), y: h * (wide ? 0.454 : 0.39))
            let r = h * (wide ? 0.151 : 0.173)
            let bounds = CGRect(origin: .zero, size: size)
            ctx.fill(Path(bounds), with: .linearGradient(Gradient(colors: Array(palette.prefix(3))),
                     startPoint: .zero, endPoint: CGPoint(x: 0, y: sea)))
            ctx.fill(Path(bounds), with: .radialGradient(
                Gradient(colors: [palette[2], palette[2].opacity(0)]), center: center,
                startRadius: r, endRadius: h * 0.73))
            ctx.fill(Path(ellipseIn: CGRect(x: center.x-r, y: center.y-r, width: r*2, height: r*2)),
                     with: .color(palette[3]))
            ctx.fill(Path(CGRect(x: 0, y: sea, width: w, height: h-sea)),
                     with: .linearGradient(Gradient(colors: [palette[2], palette[1], palette[5]]),
                     startPoint: CGPoint(x: 0, y: sea), endPoint: CGPoint(x: 0, y: h)))
            var seed = UInt64(47 + index)
            func random() -> CGFloat {
                seed = seed &* 6364136223846793005 &+ 1
                return CGFloat(seed >> 40) / 16777216
            }
            for _ in 0..<(wide ? 320 : 24) {
                let depth = random()
                let x = center.x + (random()-0.5)*h*(0.24 + depth*0.85)
                let rect = CGRect(x: x, y: sea+depth*(h-sea), width: h*random()*0.15, height: h*0.006)
                ctx.fill(Path(rect), with: .color(palette[3].opacity(0.65*(1-depth))))
            }
            // Irregular overlapping headlands on the two sides of the bay.
            for level in 0..<4 {
                for side in [-1, 1] {
                    let sign = CGFloat(side)
                    let offset: CGFloat = side == 1 ? 0.03 : 0.08
                    let start = center.x + sign * h * (offset + CGFloat(level)*0.15)
                    let base = sea + CGFloat(level*level)*h*0.041
                    var ridge = Path()
                    ridge.move(to: CGPoint(x: start, y: base))
                    let steps = wide ? 260 : 38
                    let edge: CGFloat = side == 1 ? w : 0
                    var noise = CGFloat.zero
                    for j in 0...steps {
                        let x = start + (edge-start)*CGFloat(j)/CGFloat(steps)
                        let u = abs(x-start)/h
                        let phase = CGFloat(level+index) * 1.7
                        noise = noise * 0.8 + (random()-0.5)*0.024
                        let slope = u * (side == 1 ? 0.54 : 0.27) + 0.061*sin(11*u+phase)
                        let detail = 0.025*sin(27*u+phase) + 0.011*cos(57*u) + noise
                        let rise = min(side == 1 ? 0.78 : 0.45 + 0.03*sin(u*12), max(0.01, slope+detail) * min(1, u*6))
                        let y = base - h*rise
                        ridge.addLine(to: CGPoint(x: x, y: y))
                        if wide && level >= 2 && u > 0.18 && random() > 0.33 {
                            let tall = h * (0.016 + random()*0.14*min(1, u))
                            ridge.addLine(to: CGPoint(x: x+sign*1.5, y: y-tall))
                            ridge.addLine(to: CGPoint(x: x+sign*3, y: y+1))
                        }
                    }
                    ridge.addLine(to: CGPoint(x: edge, y: base))
                    ridge.closeSubpath()
                    ctx.fill(ridge, with: .color(palette[level+4]))
                }
            }
            if wide {
                for i in 0..<7 {
                    let x = center.x - h*(0.24+CGFloat(i)*0.087)
                    let y = h*(0.19+random()*0.15)
                    let s = 2 + random()*4
                    var bird = Path()
                    bird.move(to: CGPoint(x: x-s, y: y-1))
                    bird.addQuadCurve(to: CGPoint(x: x, y: y+2), control: CGPoint(x: x-1, y: y-1))
                    bird.addQuadCurve(to: CGPoint(x: x+s, y: y-2), control: CGPoint(x: x+1, y: y-2))
                    ctx.stroke(bird, with: .color(palette[7].opacity(0.8)), lineWidth: 1.2)
                }
                ctx.fill(Path(bounds), with: .linearGradient(
                    Gradient(colors: [palette[7], palette[7].opacity(0.72), palette[7].opacity(0)]),
                    startPoint: .zero, endPoint: CGPoint(x: w*0.63, y: 0)))
            }
        }.accessibilityHidden(true)
    }
}
