import CoreGraphics
import CoreVideo
import Foundation
import ImageIO

/// Zeroes memory that is about to be freed or handed back, in a way the optimiser may not drop as a dead store
/// (memset_s, C11 Annex K), unlike a plain memset before deallocation.
@inline(never)
func traceBuddyZero(_ bytes: UnsafeMutableRawPointer, _ count: Int) {
  guard count > 0 else { return }
  _ = memset_s(bytes, count, 0, count)
}

/// A bitmap the paper review owns in memory (#128): the photo, or a preview made from it. Nothing here touches the
/// disk, a cache, a codec or the photo library. The bytes are this object's own, so `wipe` can zero them the moment a
/// request ends, before the last reference (a layer still drawing them) lets them go. Every bitmap made from the photo
/// is one of these: there are no other app-held copies.
final class TraceBuddyPaperPixels: TraceBuddyWipeable, @unchecked Sendable {
  let width: Int
  let height: Int
  let image: CGImage
  private let bytes: UnsafeMutableRawPointer
  private let count: Int
  private let lock = NSLock()
  private(set) var wiped = false
  /// Set before `wipe` waits for `lock`, so a reader (the crop, between rows) stops taking it: a lock is not fair,
  /// and a reader taking it back row after row could otherwise keep the wipe waiting for the whole crop.
  private let wantedLock = NSLock()
  private var wipeWanted = false

  private static let colorSpace = CGColorSpace(name: CGColorSpace.sRGB)!
  private static let bitmapInfo = CGImageAlphaInfo.premultipliedLast.rawValue

  /// RGBA, premultiplied, `width * 4` bytes a row. `fill` writes every pixel; nil (and the bytes zeroed) if it says no.
  init?(width: Int, height: Int, fill: (UnsafeMutablePointer<UInt8>, Int) -> Bool) {
    guard width > 0, height > 0, width <= 8192, height <= 8192 else { return nil }
    let rowBytes = width * 4
    let count = rowBytes * height
    let bytes = UnsafeMutableRawPointer.allocate(byteCount: count, alignment: 16)
    bytes.initializeMemory(as: UInt8.self, repeating: 0, count: count)
    // The image releases the bytes when the last reference to it goes, zeroed again first.
    guard fill(bytes.assumingMemoryBound(to: UInt8.self), rowBytes),
          let provider = CGDataProvider(dataInfo: nil, data: bytes, size: count, releaseData: { _, data, size in
            let bytes = UnsafeMutableRawPointer(mutating: data)
            traceBuddyZero(bytes, size)
            bytes.deallocate()
          }) else {
      traceBuddyZero(bytes, count)
      bytes.deallocate()
      return nil
    }
    guard let image = CGImage(width: width, height: height, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: rowBytes,
                              space: Self.colorSpace, bitmapInfo: CGBitmapInfo(rawValue: Self.bitmapInfo), provider: provider,
                              decode: nil, shouldInterpolate: true, intent: .defaultIntent) else {
      // The provider owns the bytes now and zeroes them before it lets them go.
      traceBuddyZero(bytes, count)
      return nil
    }
    self.width = width
    self.height = height
    self.bytes = bytes
    self.count = count
    self.image = image
  }

  /// Zero the pixels. Whatever still shows them shows nothing from now on.
  func wipe() {
    wantedLock.lock()
    wipeWanted = true
    wantedLock.unlock()
    lock.lock()
    defer { lock.unlock() }
    guard !wiped else { return }
    wiped = true
    traceBuddyZero(bytes, count)
  }

  /// Reads the pixels (tests and the resampler), holding off `wipe` only while `read` runs. Nil once wiped.
  func withPixels<T>(_ read: (UnsafePointer<UInt8>) -> T) -> T? {
    wantedLock.lock()
    let wanted = wipeWanted
    wantedLock.unlock()
    if wanted { return nil }
    lock.lock()
    defer { lock.unlock() }
    return wiped ? nil : read(UnsafePointer(bytes.assumingMemoryBound(to: UInt8.self)))
  }

  /// The camera's uncompressed BGRA still, copied upright into a bitmap of our own. The framework's buffer is zeroed
  /// before this returns, whether or not the copy worked, so the only remaining copy is the one `wipe` controls. No
  /// codec, metadata or embedded preview is involved.
  static func take(_ buffer: CVPixelBuffer, orientation: CGImagePropertyOrientation) -> TraceBuddyPaperPixels? {
    guard CVPixelBufferLockBaseAddress(buffer, []) == kCVReturnSuccess else { return nil }
    defer {
      zeroPlanes(buffer)
      CVPixelBufferUnlockBaseAddress(buffer, [])
    }
    guard CVPixelBufferGetPixelFormatType(buffer) == kCVPixelFormatType_32BGRA, !CVPixelBufferIsPlanar(buffer),
          let base = CVPixelBufferGetBaseAddress(buffer) else { return nil }
    let sourceWidth = CVPixelBufferGetWidth(buffer), sourceHeight = CVPixelBufferGetHeight(buffer)
    let sourceRow = CVPixelBufferGetBytesPerRow(buffer)
    let source = base.assumingMemoryBound(to: UInt8.self)
    let turned: Bool
    switch orientation {
    case .left, .leftMirrored, .right, .rightMirrored: turned = true
    default: turned = false
    }
    let width = turned ? sourceHeight : sourceWidth, height = turned ? sourceWidth : sourceHeight
    return TraceBuddyPaperPixels(width: width, height: height) { out, rowBytes in
      for y in 0..<height {
        for x in 0..<width {
          // Which stored pixel shows at (x, y) once the picture is turned the way EXIF `orientation` says.
          let (sx, sy): (Int, Int)
          switch orientation {
          case .upMirrored: (sx, sy) = (sourceWidth - 1 - x, y)
          case .down: (sx, sy) = (sourceWidth - 1 - x, sourceHeight - 1 - y)
          case .downMirrored: (sx, sy) = (x, sourceHeight - 1 - y)
          case .leftMirrored: (sx, sy) = (y, x)
          case .right: (sx, sy) = (y, sourceHeight - 1 - x)
          case .rightMirrored: (sx, sy) = (sourceWidth - 1 - y, sourceHeight - 1 - x)
          case .left: (sx, sy) = (sourceWidth - 1 - y, x)
          default: (sx, sy) = (x, y)
          }
          let from = source + sy * sourceRow + sx * 4
          let to = out + y * rowBytes + x * 4
          let alpha = from[3]
          // BGRA, straight alpha (camera stills are opaque) to RGBA premultiplied.
          to[0] = UInt8((Int(from[2]) * Int(alpha) + 127) / 255)
          to[1] = UInt8((Int(from[1]) * Int(alpha) + 127) / 255)
          to[2] = UInt8((Int(from[0]) * Int(alpha) + 127) / 255)
          to[3] = alpha
        }
      }
      return true
    }
  }

  /// Zeroes every plane of a locked buffer: one for BGRA, two for a planar format such as NV12 (each with its own
  /// base address, row length and height), so a buffer refused for its format keeps nothing either.
  static func zeroPlanes(_ buffer: CVPixelBuffer) {
    if CVPixelBufferIsPlanar(buffer) {
      for plane in 0..<CVPixelBufferGetPlaneCount(buffer) {
        guard let base = CVPixelBufferGetBaseAddressOfPlane(buffer, plane) else { continue }
        traceBuddyZero(base, CVPixelBufferGetBytesPerRowOfPlane(buffer, plane) * CVPixelBufferGetHeightOfPlane(buffer, plane))
      }
    } else if let base = CVPixelBufferGetBaseAddress(buffer) {
      traceBuddyZero(base, CVPixelBufferGetDataSize(buffer))
    }
  }

  /// The page inside `quad` drawn flat into a new bitmap no longer than `maxSide`. Only source pixels whose centres lie
  /// inside the quad are ever read: each output pixel averages a few samples, each a bilinear blend of just the inside
  /// neighbours of its point, so no interpolation or downsampling footprint can carry anything from outside the
  /// approved crop. A sample with no inside neighbour (at a corner) is transparent, with no colour underneath.
  ///
  /// It runs off the main thread and reads the photo one output row at a time, so `wipe` never waits for more than a
  /// row. A cancelled `ticket` or a wiped photo stops it between rows; the half-made page is zeroed and nil returned.
  /// `row`, for the checks, hears each output row as it starts, before the ticket is looked at.
  func page(_ quad: TraceBuddyPaperQuad, maxSide: Int = 1600, ticket: TraceBuddyPaperCropTicket<TraceBuddyPaperPixels>? = nil,
            opaque: Bool = false, row: ((Int) -> Void)? = nil) -> TraceBuddyPaperPixels? {
    let w = Double(width), h = Double(height)
    let p = quad.points.map { (x: Double($0.x) * w, y: Double($0.y) * h) }
    let span = { (a: Int, b: Int) in hypot(p[a].x - p[b].x, p[a].y - p[b].y) }
    let natural = (width: (span(0, 1) + span(3, 2)) / 2, height: (span(0, 3) + span(1, 2)) / 2)
    guard natural.width >= 1, natural.height >= 1, let map = Self.squareToQuad(p) else { return nil }
    let scale = min(1, Double(maxSide) / max(natural.width, natural.height))
    let outWidth = max(1, Int((natural.width * scale).rounded())), outHeight = max(1, Int((natural.height * scale).rounded()))
    // Enough samples per output pixel to cover the source pixels it shrinks.
    let k = min(4, max(1, Int((1 / scale).rounded(.up))))
    // Edges as (x, y, dx, dy): a point is inside when it is on the inner side of all four (or on one).
    let edges = (0..<4).map { (x: p[$0].x, y: p[$0].y, dx: p[($0 + 1) % 4].x - p[$0].x, dy: p[($0 + 1) % 4].y - p[$0].y) }
    let rowBytes = width * 4
    let sourceWidth = width, sourceHeight = height
    // One source pixel: its premultiplied RGBA added in with `weight`, only if its centre is inside the crop.
    func add(_ source: UnsafePointer<UInt8>, _ nx: Int, _ ny: Int, _ weight: Double, _ acc: inout (Double, Double, Double, Double, Double)) {
      guard weight > 0, nx >= 0, ny >= 0, nx < sourceWidth, ny < sourceHeight else { return }
      let cx = Double(nx) + 0.5, cy = Double(ny) + 0.5
      for edge in edges where edge.dx * (cy - edge.y) - edge.dy * (cx - edge.x) < 0 { return }
      let at = source + ny * rowBytes + nx * 4
      acc.0 += Double(at[0]) * weight
      acc.1 += Double(at[1]) * weight
      acc.2 += Double(at[2]) * weight
      acc.3 += Double(at[3]) * weight
      acc.4 += weight
    }
    return TraceBuddyPaperPixels(width: outWidth, height: outHeight) { out, outRow in
      let samples = Double(k * k)
      for oy in 0..<outHeight {
        row?(oy)
        if ticket?.isCancelled == true { return false }
        let drawn = withPixels { source -> Bool in
          for ox in 0..<outWidth {
            var sum = (0.0, 0.0, 0.0, 0.0)
            for sy in 0..<k {
              for sx in 0..<k {
                let u = (Double(ox) + (Double(sx) + 0.5) / Double(k)) / Double(outWidth)
                let v = (Double(oy) + (Double(sy) + 0.5) / Double(k)) / Double(outHeight)
                let (x, y) = map(u, v)
                let fx = x - 0.5, fy = y - 0.5
                let ix = Int(fx.rounded(.down)), iy = Int(fy.rounded(.down))
                let tx = fx - Double(ix), ty = fy - Double(iy)
                var acc = (0.0, 0.0, 0.0, 0.0, 0.0)
                add(source, ix, iy, (1 - tx) * (1 - ty), &acc)
                add(source, ix + 1, iy, tx * (1 - ty), &acc)
                add(source, ix, iy + 1, (1 - tx) * ty, &acc)
                add(source, ix + 1, iy + 1, tx * ty, &acc)
                guard acc.4 > 0 else { continue }
                sum.0 += acc.0 / acc.4
                sum.1 += acc.1 / acc.4
                sum.2 += acc.2 / acc.4
                sum.3 += acc.3 / acc.4
              }
            }
            let to = out + oy * outRow + ox * 4
            let byte = { (value: Double) in UInt8(min(255, max(0, (value / samples).rounded()))) }
            let white = opaque ? 255 * samples - sum.3 : 0
            to[0] = byte(sum.0 + white)
            to[1] = byte(sum.1 + white)
            to[2] = byte(sum.2 + white)
            to[3] = opaque ? 255 : byte(sum.3)
          }
          return true
        }
        // The photo was wiped meanwhile: the request ended.
        if drawn != true { return false }
      }
      return ticket?.isCancelled != true
    }
  }

  /// The projective map from the unit square (top left, top right, bottom right, bottom left) to four points.
  static func squareToQuad(_ p: [(x: Double, y: Double)]) -> ((Double, Double) -> (Double, Double))? {
    guard p.count == 4 else { return nil }
    let dx1 = p[1].x - p[2].x, dx2 = p[3].x - p[2].x, dx3 = p[0].x - p[1].x + p[2].x - p[3].x
    let dy1 = p[1].y - p[2].y, dy2 = p[3].y - p[2].y, dy3 = p[0].y - p[1].y + p[2].y - p[3].y
    var g = 0.0, hh = 0.0
    if dx3 != 0 || dy3 != 0 {
      let den = dx1 * dy2 - dx2 * dy1
      guard abs(den) > 1e-12 else { return nil }
      g = (dx3 * dy2 - dx2 * dy3) / den
      hh = (dx1 * dy3 - dx3 * dy1) / den
    }
    let a = p[1].x - p[0].x + g * p[1].x, b = p[3].x - p[0].x + hh * p[3].x, c = p[0].x
    let d = p[1].y - p[0].y + g * p[1].y, e = p[3].y - p[0].y + hh * p[3].y, f = p[0].y
    return { u, v in
      let z = g * u + hh * v + 1
      return ((a * u + b * v + c) / z, (d * u + e * v + f) / z)
    }
  }

  /// Draws with Core Graphics into a bitmap of our own (the development test page).
  static func drawn(width: Int, height: Int, draw: (CGContext) -> Void) -> TraceBuddyPaperPixels? {
    TraceBuddyPaperPixels(width: width, height: height) { bytes, rowBytes in
      guard let context = CGContext(data: bytes, width: width, height: height, bitsPerComponent: 8, bytesPerRow: rowBytes,
                                    space: colorSpace, bitmapInfo: bitmapInfo) else { return false }
      draw(context)
      return true
    }
  }

  #if DEBUG
  /// Development builds only: a drawn test page on a desk, in memory, in place of the camera. A pencil crosses the
  /// right edge, so the magnified edges have something to catch.
  static func synthetic() -> TraceBuddyPaperPixels? {
    let width = 1200, height = 1600
    return drawn(width: width, height: height) { context in
      // Core Graphics counts up from the bottom; draw as the photo looks.
      context.translateBy(x: 0, y: CGFloat(height))
      context.scaleBy(x: 1, y: -1)
      context.setFillColor(CGColor(srgbRed: 0.55, green: 0.47, blue: 0.40, alpha: 1))
      context.fill(CGRect(x: 0, y: 0, width: width, height: height))
      let page = CGMutablePath()
      page.addLines(between: [CGPoint(x: 170, y: 210), CGPoint(x: 1040, y: 170), CGPoint(x: 1080, y: 1390), CGPoint(x: 140, y: 1420)])
      page.closeSubpath()
      context.addPath(page)
      context.setFillColor(CGColor(srgbRed: 0.98, green: 0.97, blue: 0.94, alpha: 1))
      context.fillPath()
      context.setLineWidth(14)
      context.setLineCap(.round)
      context.setStrokeColor(CGColor(srgbRed: 0.15, green: 0.42, blue: 0.85, alpha: 1))
      context.strokeEllipse(in: CGRect(x: 360, y: 640, width: 420, height: 260))
      context.move(to: CGPoint(x: 770, y: 770))
      context.addLine(to: CGPoint(x: 930, y: 650))
      context.addLine(to: CGPoint(x: 930, y: 890))
      context.closePath()
      context.strokePath()
      context.setFillColor(CGColor(srgbRed: 0.1, green: 0.1, blue: 0.1, alpha: 1))
      context.fillEllipse(in: CGRect(x: 450, y: 730, width: 36, height: 36))
      context.setFillColor(CGColor(srgbRed: 0.95, green: 0.75, blue: 0.2, alpha: 1))
      context.fill(CGRect(x: 980, y: 1000, width: 260, height: 28))
      // Privacy markers (#130), each a colour found nowhere else on the page, so a saved postcard can be searched for
      // them: magenta wholly outside the page, cyan across the top edge, orange over part of the drawing.
      for (color, rect) in syntheticMarkers {
        context.setFillColor(CGColor(srgbRed: CGFloat(color.0) / 255, green: CGFloat(color.1) / 255, blue: CGFloat(color.2) / 255, alpha: 1))
        context.fill(rect)
      }
    }
  }

  /// The test page's privacy markers (#130), in the page's own top-down pixels.
  static let syntheticMarkers: [((Int, Int, Int), CGRect)] = [
    ((255, 0, 255), CGRect(x: 20, y: 20, width: 90, height: 90)),
    ((0, 255, 255), CGRect(x: 520, y: 90, width: 120, height: 150)),
    ((255, 128, 0), CGRect(x: 600, y: 620, width: 110, height: 110)),
  ]
  #endif
}
