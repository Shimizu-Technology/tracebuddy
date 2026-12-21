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

  /// The same place with another look at the page: a followed sheet's transform for one frame (#119).
  init(rect: CGRect, transform: simd_float3x3) {
    self.rect = rect
    self.transform = transform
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

  // `ink`: the Fish's colour, and in its fourth number how much of it shows (the fade, or 0 for no Fish). The guide is
  // laid flat on the page, so it is sampled at the page's own point: the frame and its Fish are one pass.
  fragment float4 uprightPixel(Corner in [[stage_in]], texture2d<float> picture [[texture(0)]], texture2d<float> guide [[texture(1)]],
                               constant float3x3 &transform [[buffer(0)]], constant float4 &ink [[buffer(1)]]) {
    constexpr sampler smooth(filter::linear, address::clamp_to_edge);
    float3 seen = transform * float3(in.page, 1);
    float3 color = picture.sample(smooth, seen.xy / seen.z).rgb;
    float cover = guide.sample(smooth, in.page).r * ink.a;
    return float4(mix(color, ink.rgb, cover), 1);
  }

  // A followed pass (#119): the page with its Fish for the screen, and the same page without it, kept on the GPU so
  // the Fish can be taken away later without keeping the camera's frame.
  struct Followed { float4 shown [[color(0)]]; float4 plain [[color(1)]]; };

  fragment Followed uprightFollowed(Corner in [[stage_in]], texture2d<float> picture [[texture(0)]], texture2d<float> guide [[texture(1)]],
                                    constant float3x3 &transform [[buffer(0)]], constant float4 &ink [[buffer(1)]]) {
    constexpr sampler smooth(filter::linear, address::clamp_to_edge);
    float3 seen = transform * float3(in.page, 1);
    float3 color = picture.sample(smooth, seen.xy / seen.z).rgb;
    float cover = guide.sample(smooth, in.page).r * ink.a;
    return { float4(mix(color, ink.rgb, cover), 1), float4(color, 1) };
  }
  """

  let device: MTLDevice
  private let queue: MTLCommandQueue
  private let pipeline: MTLRenderPipelineState
  /// Two targets: the screen's, and the page kept without the Fish (#119).
  private let followed: MTLRenderPipelineState
  private let cache: CVMetalTextureCache
  /// The kept pages without the Fish, reused so none is made per frame.
  let plainPages = TraceBuddyPlainPages()
  /// Bound when a pass has no Fish.
  private let noGuide: TraceBuddyGuideLayer

  /// Off the main thread: it compiles the shader.
  init(device: MTLDevice) throws {
    self.device = device
    let library = try device.makeLibrary(source: Self.shader, options: nil)
    let descriptor = MTLRenderPipelineDescriptor()
    descriptor.vertexFunction = library.makeFunction(name: "uprightCorner")
    descriptor.fragmentFunction = library.makeFunction(name: "uprightPixel")
    descriptor.colorAttachments[0].pixelFormat = Self.pixelFormat
    pipeline = try device.makeRenderPipelineState(descriptor: descriptor)
    descriptor.fragmentFunction = library.makeFunction(name: "uprightFollowed")
    descriptor.colorAttachments[1].pixelFormat = Self.pixelFormat
    followed = try device.makeRenderPipelineState(descriptor: descriptor)
    var made: CVMetalTextureCache?
    guard let queue = device.makeCommandQueue(),
          CVMetalTextureCacheCreate(nil, nil, device, nil, &made) == kCVReturnSuccess, let cache = made,
          let none = TraceBuddyGuideLayer.empty(device: device) else {
      throw TraceBuddyUprightError.unavailable
    }
    self.queue = queue
    self.cache = cache
    noGuide = none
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
  /// `guide`: the Fish laid flat on the page, fit to this same frame, or nil for none.
  /// `plain`: where the same page is also drawn without the Fish (#119), the size of the pass. The camera's frame is
  /// let go once the GPU has run the pass; `plain` is what may be drawn again.
  func encode(_ picture: TraceBuddyUprightPicture, page: TraceBuddyUprightPage, pass: MTLRenderPassDescriptor, drawable: MTLDrawable?,
              guide: TraceBuddyGuidePass? = nil, plain: TraceBuddyUprightPicture? = nil,
              finished: @escaping @Sendable (Bool) -> Void) -> MTLCommandBuffer? {
    if let plain {
      pass.colorAttachments[1].texture = plain.texture
      pass.colorAttachments[1].loadAction = .dontCare
      pass.colorAttachments[1].storeAction = .store
    }
    guard let commands = queue.makeCommandBuffer(), let encoder = commands.makeRenderCommandEncoder(descriptor: pass) else { return nil }
    var transform = page.transform
    var ink = guide.map { SIMD4<Float>($0.ink, Float(max(0, min(1, $0.fade)))) } ?? SIMD4<Float>(0, 0, 0, 0)
    encoder.setRenderPipelineState(plain == nil ? pipeline : followed)
    encoder.setFragmentTexture(picture.texture, index: 0)
    encoder.setFragmentTexture((guide?.layer ?? noGuide).texture, index: 1)
    encoder.setFragmentBytes(&transform, length: MemoryLayout<simd_float3x3>.stride, index: 0)
    encoder.setFragmentBytes(&ink, length: MemoryLayout<SIMD4<Float>>.stride, index: 1)
    encoder.drawPrimitives(type: .triangleStrip, vertexStart: 0, vertexCount: 4)
    encoder.endEncoding()
    if let drawable { commands.present(drawable) }
    // The frame's texture, and the kept page being drawn, must outlive the pass.
    commands.addCompletedHandler { buffer in
      withExtendedLifetime((picture, plain)) { finished(buffer.status == .completed) }
    }
    return commands
  }

  /// Draws one BGRA frame and commits it. False if it couldn't be sent to the GPU; `finished` then never runs.
  func draw(_ frame: CVPixelBuffer, page: TraceBuddyUprightPage, pass: MTLRenderPassDescriptor, drawable: MTLDrawable?,
            guide: TraceBuddyGuidePass? = nil, finished: @escaping @Sendable (Bool) -> Void) -> Bool {
    guard let picture = picture(of: frame), let commands = encode(picture, page: page, pass: pass, drawable: drawable, guide: guide, finished: finished) else {
      return false
    }
    commands.commit()
    return true
  }

  /// `picture` drawn through `page` into a page of its own, the size of `width` by `height`, readable by the processor
  /// if `readable` (#218 review). Waits for the GPU: it runs only at a run's start or end, never per frame. Nil if it
  /// couldn't be drawn.
  func flatten(_ picture: TraceBuddyUprightPicture, page: TraceBuddyUprightPage, width: Int, height: Int, readable: Bool) -> TraceBuddyUprightPicture? {
    guard let target = plainPages.take(width: width, height: height, device: device, readable: readable) else { return nil }
    let pass = MTLRenderPassDescriptor()
    pass.colorAttachments[0].texture = target.texture
    pass.colorAttachments[0].loadAction = .clear
    pass.colorAttachments[0].clearColor = MTLClearColor(red: 0, green: 0, blue: 0, alpha: 1)
    pass.colorAttachments[0].storeAction = .store
    guard let commands = encode(picture, page: page, pass: pass, drawable: nil, finished: { _ in }) else { return nil }
    commands.commit()
    commands.waitUntilCompleted()
    return commands.status == .completed ? target : nil
  }

  /// A kept page copied as it is into a page of its own, readable by the processor if `readable`. Waits for the GPU,
  /// as `flatten` does. Nil if it couldn't be copied.
  func copy(_ picture: TraceBuddyUprightPicture, readable: Bool) -> TraceBuddyUprightPicture? {
    let source = picture.texture
    guard let target = plainPages.take(width: source.width, height: source.height, device: device, readable: readable),
          let commands = queue.makeCommandBuffer(), let blit = commands.makeBlitCommandEncoder() else { return nil }
    blit.copy(from: source, to: target.texture)
    blit.endEncoding()
    commands.addCompletedHandler { _ in withExtendedLifetime(picture) {} }
    commands.commit()
    commands.waitUntilCompleted()
    return commands.status == .completed ? target : nil
  }

  /// Lets go of textures for frames that are gone.
  func flush() {
    CVMetalTextureCacheFlush(cache, 0)
  }
}

/// A picture on the GPU: a camera frame (holding it holds the camera's buffer), or a page kept without its Fish (#119),
/// given back to its pool when let go.
final class TraceBuddyUprightPicture: @unchecked Sendable {
  let texture: MTLTexture
  private let wrapped: CVMetalTexture?
  private let recycle: (@Sendable (MTLTexture) -> Void)?

  init(texture: MTLTexture, wrapped: CVMetalTexture) {
    self.texture = texture
    self.wrapped = wrapped
    recycle = nil
  }

  init(kept texture: MTLTexture, recycle: @escaping @Sendable (MTLTexture) -> Void) {
    self.texture = texture
    wrapped = nil
    self.recycle = recycle
  }

  /// Whether this holds a camera buffer.
  var isCameraFrame: Bool { wrapped != nil }

  /// Whether the processor can read its pixels: a kept page where memory is shared, for the cover (#218 review).
  var isReadable: Bool { wrapped == nil && texture.storageMode == .shared }

  deinit { recycle?(texture) }
}

/// Pages kept without their Fish (#119), reused. One is kept for drawing again and for covering the screen; the rest
/// are passes on their way to the screen. Nothing is kept beyond the showing and nothing leaves the phone.
final class TraceBuddyPlainPages: @unchecked Sendable {
  /// More than are ever in use at once: the kept page and two passes in flight.
  static let spare = 3
  private let lock = NSLock()
  private var free: [MTLTexture] = []
  private(set) var made = 0
  /// Bumped by `purge`: a page handed out before it never comes back to the pool, so no page drawn before a release can
  /// be handed out again with its pixels (#218 review).
  private var epoch = 0

  #if TRACEBUDDY_PAGE_FOLLOW_CHECK
  /// Inspect returned textures without taking them out of the pool or allocating a replacement.
  func returnedTexturesForPageFollowCheck() -> [MTLTexture] {
    lock.withLock { free }
  }
  #endif

  /// A page the size of a pass. Nil if Metal can't make one. `readable`: the processor can read it where memory is
  /// shared, for the cover; otherwise it is private to the GPU.
  func take(width: Int, height: Int, device: MTLDevice, readable: Bool = true) -> TraceBuddyUprightPicture? {
    let storage: MTLStorageMode = readable && device.hasUnifiedMemory ? .shared : .private
    let (reused, epoch): (MTLTexture?, Int) = lock.withLock {
      free.removeAll { $0.width != width || $0.height != height }
      guard let index = free.lastIndex(where: { $0.storageMode == storage }) else { return (nil, self.epoch) }
      return (free.remove(at: index), self.epoch)
    }
    let texture: MTLTexture
    if let reused {
      texture = reused
    } else {
      let descriptor = MTLTextureDescriptor.texture2DDescriptor(pixelFormat: TraceBuddyUprightRenderer.pixelFormat, width: width, height: height, mipmapped: false)
      descriptor.usage = [.renderTarget, .shaderRead]
      // Readable by the processor where memory is shared (every iPhone), so the kept page can cover the screen without
      // waiting for a drawable (#218 review); private elsewhere, where the cover stays black.
      descriptor.storageMode = storage
      guard let made = device.makeTexture(descriptor: descriptor) else { return nil }
      lock.withLock { self.made += 1 }
      texture = made
    }
    return TraceBuddyUprightPicture(kept: texture) { [weak self] texture in
      guard let self else { return }
      self.lock.withLock { if self.epoch == epoch, self.free.count < Self.spare { self.free.append(texture) } }
    }
  }

  /// Lets go of every page in the pool, and of every page handed out so far once it comes back (#218 review).
  func purge() {
    lock.withLock {
      epoch += 1
      free.removeAll()
    }
  }
}

/// Keeps a Core Video object alive across threads. Nothing reads it there.
final class TraceBuddyHeld<Value>: @unchecked Sendable {
  let value: Value
  init(_ value: Value) { self.value = value }
}

/// The Fish's outlines laid flat on the page (#119): each path is a list of closed outlines, 0 to 1 across and down
/// the page, filled as SVG fills them (non-zero). Numbers only: they come from the same line art the screen draws.
struct TraceBuddyGuideShape: Equatable, Sendable {
  let paths: [[[CGPoint]]]

  /// Each path as numbers: an outline's point count, then its x and y pairs, then the next outline's count, and so on.
  /// Nil if any of it can't be read, so a damaged shape never draws half a Fish.
  init?(encoded: [[Double]]) {
    var paths: [[[CGPoint]]] = []
    for numbers in encoded {
      var outlines: [[CGPoint]] = []
      var at = 0
      while at < numbers.count {
        let count = numbers[at]
        guard count.isFinite, count >= 3, count == count.rounded(), at + 1 + Int(count) * 2 <= numbers.count else { return nil }
        let points = (0..<Int(count)).map { CGPoint(x: numbers[at + 1 + $0 * 2], y: numbers[at + 2 + $0 * 2]) }
        guard points.allSatisfy({ $0.x.isFinite && $0.y.isFinite }) else { return nil }
        outlines.append(points)
        at += 1 + Int(count) * 2
      }
      paths.append(outlines)
    }
    guard paths.contains(where: { !$0.isEmpty }) else { return nil }
    self.paths = paths
  }
}

/// The Fish as a texture the size of the page on screen: how much of each pixel the lines cover.
final class TraceBuddyGuideLayer: @unchecked Sendable {
  let texture: MTLTexture
  let shape: TraceBuddyGuideShape?

  private init(texture: MTLTexture, shape: TraceBuddyGuideShape?) {
    self.texture = texture
    self.shape = shape
  }

  /// One clear pixel: no Fish.
  static func empty(device: MTLDevice) -> TraceBuddyGuideLayer? {
    let descriptor = MTLTextureDescriptor.texture2DDescriptor(pixelFormat: .r8Unorm, width: 1, height: 1, mipmapped: false)
    descriptor.usage = .shaderRead
    guard let texture = device.makeTexture(descriptor: descriptor) else { return nil }
    var zero: UInt8 = 0
    texture.replace(region: MTLRegionMake2D(0, 0, 1, 1), mipmapLevel: 0, withBytes: &zero, bytesPerRow: 1)
    return TraceBuddyGuideLayer(texture: texture, shape: nil)
  }

  /// `shape` filled into `width` by `height` pixels. Off the main thread: it draws the whole Fish once.
  static func make(_ shape: TraceBuddyGuideShape, width: Int, height: Int, device: MTLDevice) -> TraceBuddyGuideLayer? {
    guard width > 0, height > 0, let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
                                                         space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue),
          let bytes = context.data else { return nil }
    context.setFillColor(gray: 1, alpha: 1)
    context.setShouldAntialias(true)
    // Core Graphics counts up from the bottom; the page counts down from the top, as the shader samples it.
    for path in shape.paths where !path.isEmpty {
      context.beginPath()
      for outline in path {
        for (index, point) in outline.enumerated() {
          let at = CGPoint(x: point.x * CGFloat(width), y: (1 - point.y) * CGFloat(height))
          if index == 0 { context.move(to: at) } else { context.addLine(to: at) }
        }
        context.closePath()
      }
      context.fillPath(using: .winding)
    }
    let descriptor = MTLTextureDescriptor.texture2DDescriptor(pixelFormat: .r8Unorm, width: width, height: height, mipmapped: false)
    descriptor.usage = .shaderRead
    guard let texture = device.makeTexture(descriptor: descriptor) else { return nil }
    texture.replace(region: MTLRegionMake2D(0, 0, width, height), mipmapLevel: 0, withBytes: bytes, bytesPerRow: context.bytesPerRow)
    return TraceBuddyGuideLayer(texture: texture, shape: shape)
  }
}

/// The Fish for one pass: its layer, colour and fade.
struct TraceBuddyGuidePass: @unchecked Sendable {
  let layer: TraceBuddyGuideLayer
  let ink: SIMD3<Float>
  let fade: Double
}
