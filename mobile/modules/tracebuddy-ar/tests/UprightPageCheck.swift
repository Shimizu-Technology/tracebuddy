// The upright page (#115) on this Mac's GPU: the app's own shader draws each of nine points where uprightGeometry.ts
// says it goes, for both paper sizes, tall and wide, in a tall and a sideways picture. upright-pages.json holds the
// TypeScript side's numbers; scripts/side-fit-check.ts fails if they go out of date. Not part of the pod. Run on a Mac:
//   xcrun swiftc -parse-as-library -o /tmp/upright-page-check \
//     mobile/modules/tracebuddy-ar/ios/TraceBuddyUprightRenderer.swift \
//     mobile/modules/tracebuddy-ar/tests/UprightPageCheck.swift \
//     && /tmp/upright-page-check mobile/modules/tracebuddy-ar/tests/upright-pages.json
import CoreVideo
import Foundation
import Metal

private struct Case: Decodable {
  struct Spot: Decodable { let picture: [Double]; let view: [Double] }
  let name: String
  let aspect: Double
  let millimetres: Double
  let rect: [Double]
  let transform: [Double]
  let points: [Spot]
}

@main
struct UprightPageCheck {
  static let scale = 3.0
  /// On the paper. A pencil line is about half of this.
  static let tolerance = 1.0

  static func expect(_ condition: Bool, _ message: String) {
    if !condition {
      FileHandle.standardError.write(Data("FAILED: \(message)\n".utf8))
      exit(1)
    }
  }

  /// A black camera frame with one white spot.
  static func frame(aspect: Double, spot: [Double]) -> CVPixelBuffer {
    let width = aspect > 1 ? 1440 : 1080, height = aspect > 1 ? 1080 : 1440
    let options = [kCVPixelBufferMetalCompatibilityKey: true, kCVPixelBufferIOSurfacePropertiesKey: [:]] as [CFString: Any]
    var made: CVPixelBuffer?
    expect(CVPixelBufferCreate(nil, width, height, kCVPixelFormatType_32BGRA, options as CFDictionary, &made) == kCVReturnSuccess, "a frame")
    let buffer = made!
    CVPixelBufferLockBaseAddress(buffer, [])
    defer { CVPixelBufferUnlockBaseAddress(buffer, []) }
    let bytes = CVPixelBufferGetBaseAddress(buffer)!.assumingMemoryBound(to: UInt8.self)
    let stride = CVPixelBufferGetBytesPerRow(buffer)
    memset(bytes, 0, stride * height)
    let x = spot[0] * Double(width), y = spot[1] * Double(height)
    for row in max(0, Int(y) - 6)...min(height - 1, Int(y) + 6) {
      for column in max(0, Int(x) - 6)...min(width - 1, Int(x) + 6) where hypot(Double(column) + 0.5 - x, Double(row) + 0.5 - y) <= 5 {
        for channel in 0..<4 { bytes[row * stride + column * 4 + channel] = 255 }
      }
    }
    return buffer
  }

  /// The middle of the light in the drawn page, in view points.
  static func drawn(_ renderer: TraceBuddyUprightRenderer, _ frame: CVPixelBuffer, _ page: TraceBuddyUprightPage) -> (x: Double, y: Double) {
    let width = Int((page.rect.width * scale).rounded()), height = Int((page.rect.height * scale).rounded())
    let descriptor = MTLTextureDescriptor.texture2DDescriptor(pixelFormat: TraceBuddyUprightRenderer.pixelFormat, width: width, height: height, mipmapped: false)
    descriptor.usage = [.renderTarget, .shaderRead]
    descriptor.storageMode = .shared
    let target = renderer.device.makeTexture(descriptor: descriptor)!
    let pass = MTLRenderPassDescriptor()
    pass.colorAttachments[0].texture = target
    pass.colorAttachments[0].loadAction = .clear
    pass.colorAttachments[0].storeAction = .store
    let done = DispatchSemaphore(value: 0)
    expect(renderer.draw(frame, page: page, pass: pass, drawable: nil) { drew in
      expect(drew, "the GPU finished the pass")
      done.signal()
    }, "the pass was sent")
    done.wait()
    var bytes = [UInt8](repeating: 0, count: width * height * 4)
    target.getBytes(&bytes, bytesPerRow: width * 4, from: MTLRegionMake2D(0, 0, width, height), mipmapLevel: 0)
    var light = 0.0, x = 0.0, y = 0.0
    for row in 0..<height {
      for column in 0..<width {
        let value = Double(bytes[(row * width + column) * 4])
        light += value
        x += value * (Double(column) + 0.5)
        y += value * (Double(row) + 0.5)
      }
    }
    expect(light > 0, "the spot is on the page")
    return (page.rect.minX + x / light / scale, page.rect.minY + y / light / scale)
  }

  static func main() throws {
    let cases = try JSONDecoder().decode([Case].self, from: Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[1])))
    guard let device = MTLCreateSystemDefaultDevice() else { return expect(false, "this Mac has no GPU to check with") }
    let renderer = try TraceBuddyUprightRenderer(device: device)
    var worst = 0.0
    for item in cases {
      let rect = CGRect(x: item.rect[0], y: item.rect[1], width: item.rect[2], height: item.rect[3])
      guard let page = TraceBuddyUprightPage(rect: rect, rowMajor: item.transform) else { return expect(false, "\(item.name) is a page") }
      for (index, point) in item.points.enumerated() {
        let seen = page.picturePoint(CGPoint(x: point.view[0], y: point.view[1]))
        expect(hypot(seen.x - point.picture[0], seen.y - point.picture[1]) < 1e-4, "\(item.name), point \(index + 1): where the camera sees it")
        let back = page.viewPoint(CGPoint(x: point.picture[0], y: point.picture[1]))
        expect(hypot(back.x - point.view[0], back.y - point.view[1]) < 0.05, "\(item.name), point \(index + 1): and back")
        let spot = drawn(renderer, frame(aspect: item.aspect, spot: point.picture), page)
        let off = hypot(spot.x - point.view[0], spot.y - point.view[1]) * item.millimetres / Double(rect.width)
        worst = max(worst, off)
        expect(off < tolerance, "\(item.name), point \(index + 1) is drawn \(off) mm away")
      }
      // Mirrored, behind the camera, flat or damaged: never drawn.
      var mirrored = item.transform
      for row in 0..<3 { mirrored.swapAt(row * 3, row * 3 + 1) }
      expect(TraceBuddyUprightPage(rect: rect, rowMajor: mirrored) == nil, "\(item.name): a mirror image is refused")
    }
    let rect = CGRect(x: 0, y: 0, width: 100, height: 100)
    for bad in [[], [1, 0, 0, 0, 1, 0, 0, 0], [1, 0, 0, 0, 1, 0, 0, 0, .nan], [1, 0, 0, 0, 1, 0, -2, 0, 1], [1, 1, 0, 1, 1, 0, 0, 0, 1]] as [[Double]] {
      expect(TraceBuddyUprightPage(rect: rect, rowMajor: bad) == nil, "\(bad) is refused")
    }
    expect(TraceBuddyUprightPage(rect: .zero, rowMajor: [1, 0, 0, 0, 1, 0, 0, 0, 1]) == nil, "nowhere to draw is refused")
    print("Upright page checks passed: \(cases.count) pages, worst point \(String(format: "%.2f", worst)) mm")
  }
}
