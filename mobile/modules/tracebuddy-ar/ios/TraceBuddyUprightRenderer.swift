import CoreGraphics
import CoreVideo
import Foundation
import Metal
import simd

// The upright page's geometry and GPU pass, without UIKit or a camera, so tests/UprightPageCheck.swift runs this exact
// shader on a Mac. The transform itself is made once, in uprightGeometry.ts, from the same corners Angled uses.

/// Where the page goes in the view, and how to find each of its points in the camera picture.
struct TraceBuddyUprightPage: Equatable, Sendable {
  let rect: CGRect
  /// Takes the page (0 to 1, from its top left) to the whole picture (0 to 1, from its top left as it is shown).
  let transform: simd_float3x3

  /// `rowMajor` holds nine numbers. Nil for anything that can't be a page seen from in front.
  init?(rect: CGRect, rowMajor m: [Double]) {
    guard [rect.minX, rect.minY, rect.width, rect.height].allSatisfy(\.isFinite), rect.width > 1, rect.height > 1,
          m.count == 9, m.allSatisfy(\.isFinite) else { return nil }
    // Every corner lies in front of the camera, and the page isn't a line or a mirror image.
    let depths = [m[8], m[6] + m[8], m[7] + m[8], m[6] + m[7] + m[8]]
    let determinant = m[0] * (m[4] * m[8] - m[5] * m[7]) - m[1] * (m[3] * m[8] - m[5] * m[6]) + m[2] * (m[3] * m[7] - m[4] * m[6])
    guard depths.allSatisfy({ $0 > 1e-6 }), determinant > 1e-9 else { return nil }
    self.rect = rect
    let row = { (at: Int) in SIMD3<Float>(Float(m[at]), Float(m[at + 1]), Float(m[at + 2])) }
    transform = simd_float3x3(rows: [row(0), row(3), row(6)])
  }

  /// A point of the view to the picture: what the shader does for each pixel.
  func picturePoint(_ point: CGPoint) -> CGPoint {
    let unit = SIMD3<Float>(Float((point.x - rect.minX) / rect.width), Float((point.y - rect.minY) / rect.height), 1)
    let seen = transform * unit
    return CGPoint(x: CGFloat(seen.x / seen.z), y: CGFloat(seen.y / seen.z))
  }

  /// And back.
  func viewPoint(_ point: CGPoint) -> CGPoint {
    let unit = transform.inverse * SIMD3<Float>(Float(point.x), Float(point.y), 1)
    return CGPoint(x: rect.minX + CGFloat(unit.x / unit.z) * rect.width, y: rect.minY + CGFloat(unit.y / unit.z) * rect.height)
  }
}

enum TraceBuddyUprightError: Error { case unavailable }

/// One textured pass: each pixel of the page samples the camera frame where the page's transform says it is. The frame
/// stays on the GPU (CVMetalTextureCache) and is never copied. TraceBuddyUprightPipeline decides when passes run.
final class TraceBuddyUprightRenderer: @unchecked Sendable {
  static let pixelFormat = MTLPixelFormat.bgra8Unorm

  // Compiled when the page is first asked for, so the pod needs no Metal build step.
  private static let shader = """
  #include <metal_stdlib>
  using namespace metal;

  struct Corner { float4 position [[position]]; float2 page; };

  vertex Corner uprightCorner(uint id [[vertex_id]]) {
    float2 page = float2(id & 1, id >> 1);
    return { float4(page.x * 2 - 1, 1 - page.y * 2, 0, 1), page };
  }

  fragment float4 uprightPixel(Corner in [[stage_in]], texture2d<float> picture [[texture(0)]], constant float3x3 &transform [[buffer(0)]]) {
    constexpr sampler smooth(filter::linear, address::clamp_to_edge);
    float3 seen = transform * float3(in.page, 1);
    return float4(picture.sample(smooth, seen.xy / seen.z).rgb, 1);
  }
  """

  let device: MTLDevice
  private let queue: MTLCommandQueue
  private let pipeline: MTLRenderPipelineState
  private let cache: CVMetalTextureCache

  /// Off the main thread: it compiles the shader.
  init(device: MTLDevice) throws {
    self.device = device
    let library = try device.makeLibrary(source: Self.shader, options: nil)
    let descriptor = MTLRenderPipelineDescriptor()
    descriptor.vertexFunction = library.makeFunction(name: "uprightCorner")
    descriptor.fragmentFunction = library.makeFunction(name: "uprightPixel")
    descriptor.colorAttachments[0].pixelFormat = Self.pixelFormat
    pipeline = try device.makeRenderPipelineState(descriptor: descriptor)
    var made: CVMetalTextureCache?
    guard let queue = device.makeCommandQueue(),
          CVMetalTextureCacheCreate(nil, nil, device, nil, &made) == kCVReturnSuccess, let cache = made else {
      throw TraceBuddyUprightError.unavailable
    }
    self.queue = queue
    self.cache = cache
  }

  /// A BGRA camera frame as a texture the GPU samples in place. Nil if Core Video can't make one.
  func picture(of frame: CVPixelBuffer) -> TraceBuddyUprightPicture? {
    var wrapped: CVMetalTexture?
    let made = CVMetalTextureCacheCreateTextureFromImage(
      nil, cache, frame, nil, Self.pixelFormat, CVPixelBufferGetWidth(frame), CVPixelBufferGetHeight(frame), 0, &wrapped)
    guard made == kCVReturnSuccess, let wrapped, let texture = CVMetalTextureGetTexture(wrapped) else { return nil }
    return TraceBuddyUprightPicture(texture: texture, wrapped: wrapped)
  }

  /// Encodes one pass and presents `drawable`, without committing: whoever commits decides whether it may still run.
  /// `finished` runs once, on a Metal thread, with whether the GPU drew it, if the buffer is committed. Nil if the pass
  /// couldn't be encoded.
  func encode(_ picture: TraceBuddyUprightPicture, page: TraceBuddyUprightPage, pass: MTLRenderPassDescriptor, drawable: MTLDrawable?,
              finished: @escaping @Sendable (Bool) -> Void) -> MTLCommandBuffer? {
    guard let commands = queue.makeCommandBuffer(), let encoder = commands.makeRenderCommandEncoder(descriptor: pass) else { return nil }
    var transform = page.transform
    encoder.setRenderPipelineState(pipeline)
    encoder.setFragmentTexture(picture.texture, index: 0)
    encoder.setFragmentBytes(&transform, length: MemoryLayout<simd_float3x3>.stride, index: 0)
    encoder.drawPrimitives(type: .triangleStrip, vertexStart: 0, vertexCount: 4)
    encoder.endEncoding()
    if let drawable { commands.present(drawable) }
    // The frame's texture must outlive the pass.
    commands.addCompletedHandler { buffer in
      withExtendedLifetime(picture) { finished(buffer.status == .completed) }
    }
    return commands
  }

  /// Draws one BGRA frame and commits it. False if it couldn't be sent to the GPU; `finished` then never runs.
  func draw(_ frame: CVPixelBuffer, page: TraceBuddyUprightPage, pass: MTLRenderPassDescriptor, drawable: MTLDrawable?,
            finished: @escaping @Sendable (Bool) -> Void) -> Bool {
    guard let picture = picture(of: frame), let commands = encode(picture, page: page, pass: pass, drawable: drawable, finished: finished) else {
      return false
    }
    commands.commit()
    return true
  }

  /// Lets go of textures for frames that are gone.
  func flush() {
    CVMetalTextureCacheFlush(cache, 0)
  }
}

/// A camera frame on the GPU. Holding it holds the frame: the last one drawn is kept for Pause.
final class TraceBuddyUprightPicture: @unchecked Sendable {
  let texture: MTLTexture
  private let wrapped: CVMetalTexture

  init(texture: MTLTexture, wrapped: CVMetalTexture) {
    self.texture = texture
    self.wrapped = wrapped
  }
}

/// Keeps a Core Video object alive across threads. Nothing reads it there.
final class TraceBuddyHeld<Value>: @unchecked Sendable {
  let value: Value
  init(_ value: Value) { self.value = value }
}
