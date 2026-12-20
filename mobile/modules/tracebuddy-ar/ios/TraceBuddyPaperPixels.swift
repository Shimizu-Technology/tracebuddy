import CoreGraphics
import CoreImage
import Foundation
import ImageIO

/// A bitmap the paper review owns in memory (#128): the photo, or a preview made from it. Nothing here touches the
/// disk, a cache or the photo library. The bytes are this object's own, so `wipe` can zero them the moment a request
/// ends, before the last reference (a layer still on screen) lets them go.
final class TraceBuddyPaperPixels: @unchecked Sendable {
  let width: Int
  let height: Int
  let image: CGImage
  private let bytes: UnsafeMutableRawPointer
  private let count: Int
  private let lock = NSLock()
  private var wiped = false

  private static let colorSpace = CGColorSpace(name: CGColorSpace.sRGB)!
  private static let bitmapInfo = CGImageAlphaInfo.premultipliedLast.rawValue
  /// Long side of the kept photo: enough to read a pencil line at the page edges, small enough to hold in memory.
  static let maxSide = 3024

  private init?(width: Int, height: Int, fill: (UnsafeMutableRawPointer, Int) -> Bool) {
    guard width > 0, height > 0, width <= 8192, height <= 8192 else { return nil }
    let rowBytes = width * 4
    let count = rowBytes * height
    let bytes = UnsafeMutableRawPointer.allocate(byteCount: count, alignment: 16)
    bytes.initializeMemory(as: UInt8.self, repeating: 0, count: count)
    // The image releases the bytes when the last reference to it goes.
    guard fill(bytes, rowBytes),
          let provider = CGDataProvider(dataInfo: nil, data: bytes, size: count, releaseData: { _, data, _ in
            UnsafeMutableRawPointer(mutating: data).deallocate()
          }) else {
      bytes.initializeMemory(as: UInt8.self, repeating: 0, count: count)
      bytes.deallocate()
      return nil
    }
    guard let image = CGImage(width: width, height: height, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: rowBytes,
                              space: Self.colorSpace, bitmapInfo: CGBitmapInfo(rawValue: Self.bitmapInfo), provider: provider,
                              decode: nil, shouldInterpolate: true, intent: .defaultIntent) else { return nil }
    self.width = width
    self.height = height
    self.bytes = bytes
    self.count = count
    self.image = image
  }

  /// Zero the pixels. Whatever still shows them shows black from now on.
  func wipe() {
    lock.lock()
    defer { lock.unlock() }
    guard !wiped else { return }
    wiped = true
    memset(bytes, 0, count)
  }

  private static func drawn(width: Int, height: Int, draw: (CGContext) -> Void) -> TraceBuddyPaperPixels? {
    TraceBuddyPaperPixels(width: width, height: height) { bytes, rowBytes in
      guard let context = CGContext(data: bytes, width: width, height: height, bitsPerComponent: 8, bytesPerRow: rowBytes,
                                    space: colorSpace, bitmapInfo: bitmapInfo) else { return false }
      draw(context)
      return true
    }
  }

  /// The camera's encoded still, decoded in memory and turned upright once. Only pixels are kept: no metadata, no
  /// embedded thumbnail or preview, and the source is never cached.
  static func decode(_ data: Data) -> TraceBuddyPaperPixels? {
    let noCache = [kCGImageSourceShouldCache: false] as CFDictionary
    guard let source = CGImageSourceCreateWithData(data as CFData, noCache) else { return nil }
    let options = [
      kCGImageSourceCreateThumbnailFromImageAlways: true,
      kCGImageSourceCreateThumbnailWithTransform: true,
      kCGImageSourceThumbnailMaxPixelSize: maxSide,
      kCGImageSourceShouldCache: false,
    ] as CFDictionary
    guard let upright = CGImageSourceCreateThumbnailAtIndex(source, 0, options) else { return nil }
    return drawn(width: upright.width, height: upright.height) { context in
      context.draw(upright, in: CGRect(x: 0, y: 0, width: upright.width, height: upright.height))
    }
  }

  private static let renderer = CIContext(options: [.cacheIntermediates: false, .workingColorSpace: colorSpace])

  /// The page inside `quad`, drawn flat into a new bitmap no longer than `maxSide` on its long side.
  func page(_ quad: TraceBuddyPaperQuad, maxSide: Int = 2048) -> TraceBuddyPaperPixels? {
    let size = CGSize(width: width, height: height)
    // Core Image counts up from the bottom.
    let vector = { (point: CGPoint) in CIVector(x: point.x * size.width, y: (1 - point.y) * size.height) }
    guard let filter = CIFilter(name: "CIPerspectiveCorrection") else { return nil }
    filter.setValue(CIImage(cgImage: image), forKey: kCIInputImageKey)
    filter.setValue(vector(quad.points[0]), forKey: "inputTopLeft")
    filter.setValue(vector(quad.points[1]), forKey: "inputTopRight")
    filter.setValue(vector(quad.points[2]), forKey: "inputBottomRight")
    filter.setValue(vector(quad.points[3]), forKey: "inputBottomLeft")
    guard var output = filter.outputImage, output.extent.width >= 1, output.extent.height >= 1, output.extent.width.isFinite else { return nil }
    let scale = min(1, CGFloat(maxSide) / max(output.extent.width, output.extent.height))
    output = output.transformed(by: CGAffineTransform(scaleX: scale, y: scale))
    output = output.transformed(by: CGAffineTransform(translationX: -output.extent.minX, y: -output.extent.minY))
    let outWidth = max(1, Int(output.extent.width.rounded(.down)))
    let outHeight = max(1, Int(output.extent.height.rounded(.down)))
    return TraceBuddyPaperPixels(width: outWidth, height: outHeight) { bytes, rowBytes in
      Self.renderer.render(output, toBitmap: bytes, rowBytes: rowBytes,
                           bounds: CGRect(x: 0, y: 0, width: outWidth, height: outHeight), format: .RGBA8, colorSpace: Self.colorSpace)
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
    }
  }
  #endif
}
