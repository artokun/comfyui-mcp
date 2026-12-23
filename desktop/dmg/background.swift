// Draws the picture behind the icons in the Mac download's window. Run it after a change:
//   swift desktop/dmg/background.swift
// It writes background.tiff beside this file, with a normal and a Retina version inside.
// The positions belong to the ones in layout.py.
import AppKit

let size = CGSize(width: 660, height: 400)

func grey(_ v: Int) -> CGColor { CGColor(srgbRed: CGFloat(v) / 255, green: CGFloat(v) / 255, blue: CGFloat(v) / 255, alpha: 1) }
let ground = grey(0x1e)
// Finder writes the names over it, in black on macOS 15 and 26, also in dark mode. On this grey
// black and white both have a contrast of at least 4.5, should another version choose white.
let node = grey(0x76)
let blue = CGColor(srgbRed: 0x0b / 255, green: 0x78 / 255, blue: 0xc9 / 255, alpha: 1)

func draw(_ c: CGContext) {
  c.setFillColor(ground)
  c.fill(CGRect(origin: .zero, size: size))

  // A node under each icon and its name.
  for x in [75.0, 405.0] {
    c.addPath(CGPath(roundedRect: CGRect(x: x, y: 92, width: 180, height: 180), cornerWidth: 12, cornerHeight: 12, transform: nil))
    c.setFillColor(node)
    c.fillPath()
  }

  // The link, curved the way ComfyUI curves its own.
  let from = CGPoint(x: 255, y: 204), to = CGPoint(x: 405, y: 156)
  let link = CGMutablePath()
  link.move(to: from)
  link.addCurve(to: to, control1: CGPoint(x: from.x + 85, y: from.y), control2: CGPoint(x: to.x - 85, y: to.y))
  c.setLineCap(.round)
  c.addPath(link); c.setStrokeColor(blue); c.setLineWidth(6); c.strokePath()

  // Its arrowhead, halfway, along the curve.
  let middle = CGPoint(x: (from.x + to.x) / 2, y: (from.y + to.y) / 2)
  c.saveGState()
  c.translateBy(x: middle.x, y: middle.y)
  c.rotate(by: atan2(to.y - from.y, to.x - from.x - 85))
  c.move(to: CGPoint(x: 17, y: 0)); c.addLine(to: CGPoint(x: -12, y: -15)); c.addLine(to: CGPoint(x: -12, y: 15)); c.closePath()
  c.setLineJoin(.round); c.setLineWidth(4); c.setFillColor(blue)
  c.drawPath(using: .fillStroke)
  c.restoreGState()

  // The output and the input.
  for p in [from, to] {
    c.addEllipse(in: CGRect(x: p.x - 9, y: p.y - 9, width: 18, height: 18))
    c.setFillColor(blue); c.setStrokeColor(ground); c.setLineWidth(3)
    c.drawPath(using: .fillStroke)
  }
}

let pictures = [1, 2].map { scale in
  let c = CGContext(data: nil, width: Int(size.width) * scale, height: Int(size.height) * scale, bitsPerComponent: 8, bytesPerRow: 0,
                    space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
  // Counted from the top, like Finder does.
  c.translateBy(x: 0, y: size.height * CGFloat(scale)); c.scaleBy(x: CGFloat(scale), y: -CGFloat(scale))
  draw(c)
  let picture = NSBitmapImageRep(cgImage: c.makeImage()!)
  picture.size = size
  return picture
}
let file = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("background.tiff")
try! NSBitmapImageRep.representationOfImageReps(in: pictures, using: .tiff, properties: [.compressionMethod: NSBitmapImageRep.TIFFCompression.lzw.rawValue])!.write(to: file)
