// The upright page (#115) on this Mac's GPU: the app's own shader draws each of nine points where uprightGeometry.ts
// says it goes, for both paper sizes, tall and wide, in a tall and a sideways picture. upright-pages.json holds the
// TypeScript side's numbers; scripts/side-fit-check.ts fails if they go out of date. Then the render pipeline that feeds
// it on a device: frames in flight are capped and dropped beyond that, the texture cache is flushed, failures and stalls
// are reported, nothing is committed after closing, and a paused frame is kept and drawn again. Not part of the pod.
// Run on a Mac with npm run check:upright-native (scripts/upright-native-check.sh), part of npm run check. Every check
// here needs a Metal device. Without one this skips, or fails under TRACEBUDDY_NATIVE_STRICT=1 (the macOS CI job).
@preconcurrency import AVFoundation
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
    guard let device = MTLCreateSystemDefaultDevice() else {
      let strict = ProcessInfo.processInfo.environment["TRACEBUDDY_NATIVE_STRICT"] == "1"
      expect(!strict, "no Metal device: none of the upright page checks can run (TRACEBUDDY_NATIVE_STRICT=1)")
      return print("SKIP: upright page Swift checks: no Metal device on this machine")
    }
    print("Metal device: \(device.name)")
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
    try pipelineChecks(device: device, item: cases[0])
    print("Upright pipeline checks passed")
  }

  /// The pipeline over a plain texture, as the device's layer would be, or over nothing at all.
  final class Target: TraceBuddyUprightTarget, @unchecked Sendable {
    private let lock = NSLock()
    private let texture: MTLTexture?
    private var asked = 0
    /// When set, the next ask waits for it, as nextDrawable can.
    var hold: (entered: DispatchSemaphore, release: DispatchSemaphore)?

    init(_ texture: MTLTexture?) { self.texture = texture }

    var count: Int { lock.withLock { asked } }

    func nextTarget() -> TraceBuddyUprightTargetTexture? {
      let hold = lock.withLock {
        asked += 1
        defer { self.hold = nil }
        return self.hold
      }
      if let hold {
        hold.entered.signal()
        hold.release.wait()
      }
      return texture.map { TraceBuddyUprightTargetTexture(texture: $0, drawable: nil) }
    }
  }

  /// Holds a pass at one probe point, and tells when passes finish.
  final class Probe: @unchecked Sendable {
    private let lock = NSLock()
    private var holds: [(point: TraceBuddyUprightProbe, entered: DispatchSemaphore, release: DispatchSemaphore)] = []
    private var seen: [TraceBuddyUprightProbe] = []
    private let done = DispatchSemaphore(value: 0)

    /// How many times a pass has reached `point`.
    func count(_ point: TraceBuddyUprightProbe) -> Int {
      lock.withLock { seen.filter { $0 == point }.count }
    }

    /// The next pass to reach `point` waits there: `entered` once it has, until `release`.
    func hold(at point: TraceBuddyUprightProbe) -> (entered: DispatchSemaphore, release: DispatchSemaphore) {
      let hold = (point: point, entered: DispatchSemaphore(value: 0), release: DispatchSemaphore(value: 0))
      lock.withLock { holds.append(hold) }
      return (hold.entered, hold.release)
    }

    func see(_ point: TraceBuddyUprightProbe, _ ticket: Int) {
      let hold = lock.withLock { () -> (point: TraceBuddyUprightProbe, entered: DispatchSemaphore, release: DispatchSemaphore)? in
        seen.append(point)
        guard let index = holds.firstIndex(where: { $0.point == point }) else { return nil }
        return holds.remove(at: index)
      }
      if let hold {
        hold.entered.signal()
        hold.release.wait()
      }
      if point == .finished { done.signal() }
    }

    /// Whether a finished pass has run all it does, waiting at most `seconds`.
    func finished(within seconds: Double = 5) -> Bool {
      done.wait(timeout: .now() + seconds) == .success
    }
  }

  /// True the first time only: the GPU fails the first pass.
  final class FirstOnly: @unchecked Sendable {
    private let lock = NSLock()
    private var taken = false

    func take() -> Bool {
      lock.withLock {
        defer { taken = true }
        return !taken
      }
    }
  }

  final class Events: @unchecked Sendable {
    private let lock = NSLock()
    private var seen: [TraceBuddyUprightEvent] = []
    private let arrived = DispatchSemaphore(value: 0)

    var all: [TraceBuddyUprightEvent] { lock.withLock { seen } }

    func record(_ event: TraceBuddyUprightEvent) {
      lock.withLock { seen.append(event) }
      arrived.signal()
    }

    /// The next event, or nil if none comes soon.
    func next(within seconds: Double = 5) -> TraceBuddyUprightEvent? {
      guard arrived.wait(timeout: .now() + seconds) == .success else { return nil }
      return lock.withLock { seen.last }
    }
  }

  fileprivate static func pipelineChecks(device: MTLDevice, item: Case) throws {
    let rect = CGRect(x: item.rect[0], y: item.rect[1], width: item.rect[2], height: item.rect[3])
    let page = TraceBuddyUprightPage(rect: rect, rowMajor: item.transform)!
    let spot = item.points[4]
    let width = Int((rect.width * scale).rounded()), height = Int((rect.height * scale).rounded())
    let descriptor = MTLTextureDescriptor.texture2DDescriptor(pixelFormat: TraceBuddyUprightRenderer.pixelFormat, width: width, height: height, mipmapped: false)
    descriptor.usage = [.renderTarget, .shaderRead]
    descriptor.storageMode = .shared
    let texture = device.makeTexture(descriptor: descriptor)!
    /// Whether the spot is drawn where it belongs, after clearing the target.
    func clear() {
      let black = [UInt8](repeating: 0, count: width * height * 4)
      texture.replace(region: MTLRegionMake2D(0, 0, width, height), mipmapLevel: 0, withBytes: black, bytesPerRow: width * 4)
    }
    func drawnHere() -> Bool {
      var pixel = [UInt8](repeating: 0, count: 4)
      let x = Int((spot.view[0] - rect.minX) * scale), y = Int((spot.view[1] - rect.minY) * scale)
      texture.getBytes(&pixel, bytesPerRow: width * 4, from: MTLRegionMake2D(x, y, 1, 1), mipmapLevel: 0)
      return pixel[0] > 128
    }
    let frame = frame(aspect: item.aspect, spot: spot.picture)
    let turn = AVCaptureVideoOrientation.portrait

    func made(_ target: Target, gate: TraceBuddyFrameGate = TraceBuddyFrameGate(slots: TraceBuddyUprightPipeline.framesInFlight),
              probe: Probe? = nil, fails: (@Sendable (Int) -> Bool)? = nil) -> (TraceBuddyUprightPipeline, DispatchQueue, Events) {
      let queue = DispatchQueue(label: "upright-check")
      let events = Events()
      let pipeline = TraceBuddyUprightPipeline(target: target, queue: queue, gate: gate, probe: probe.map { probe in { probe.see($0, $1) } },
                                               failsPass: fails) { events.record($0) }
      let built = DispatchSemaphore(value: 0)
      pipeline.build(device: device) { ok in
        expect(ok, "the shader compiles")
        built.signal()
      }
      built.wait()
      return (pipeline, queue, events)
    }

    // The gate: two passes at once, never a wait for a third.
    let gate = TraceBuddyFrameGate(slots: TraceBuddyUprightPipeline.framesInFlight)
    let started = DispatchTime.now()
    expect(gate.enter() && gate.enter(), "two passes may be in flight")
    expect(!gate.enter(), "a third is refused")
    expect(Double(DispatchTime.now().uptimeNanoseconds - started.uptimeNanoseconds) / 1e9 < 0.05, "without waiting")
    gate.leave()
    expect(gate.enter(), "a finished pass frees its slot")
    gate.leave()
    gate.leave()

    // A frame is drawn off the main thread, shown once, and its texture let go of from the cache.
    var target = Target(texture)
    let slots = TraceBuddyFrameGate(slots: TraceBuddyUprightPipeline.framesInFlight)
    var (pipeline, queue, events) = made(target, gate: slots)
    clear()
    pipeline.show(page, turn: turn, ticket: 1)
    pipeline.feed.open(for: turn)
    pipeline.feed.offer(frame, turn: turn)
    expect(events.next() == .shown(ticket: 1), "the first frame is shown")
    expect(drawnHere(), "the spot is drawn where it belongs")
    expect(queue.sync { pipeline.flushes } >= 1, "the texture cache is flushed with each pass")
    pipeline.feed.offer(frame, turn: turn)
    expect(events.next(within: 0.3) == nil, "only changes are reported, not every frame")
    expect(queue.sync { pipeline.flushes } >= 2, "again for the next pass")

    // Frames turned the other way are not drawn.
    let before = target.count
    pipeline.feed.offer(frame, turn: .landscapeLeft)
    queue.sync {}
    expect(target.count == before, "a frame turned another way is ignored")

    // The stall watch: from the last frame on screen, only while open.
    expect(!pipeline.stalled(), "a page just drawn hasn't stalled")
    expect(pipeline.stalled(now: .now() + TraceBuddyUprightPipeline.stallSeconds + 0.1), "no frame for two seconds is a stall")
    pipeline.markAlive()
    expect(!pipeline.stalled(now: .now() + TraceBuddyUprightPipeline.stallSeconds - 0.5), "counted again from markAlive")

    // Paused: the page leaves and comes back, and the kept frame is drawn again, never a new one.
    pipeline.close(keepLast: true)
    expect(!pipeline.stalled(now: .now() + 10), "a closed page never stalls")
    pipeline.feed.offer(frame, turn: turn)
    pipeline.redraw()
    queue.sync {}
    expect(target.count == before, "nothing is drawn while closed")
    clear()
    pipeline.show(page, turn: turn, ticket: 2)
    pipeline.redraw()
    expect(events.next() == .shown(ticket: 2), "the kept frame is shown again")
    expect(drawnHere(), "and drawn where it belongs")
    pipeline.show(page, turn: .landscapeLeft, ticket: 3)
    let turned = target.count
    pipeline.redraw()
    queue.sync {}
    expect(target.count == turned, "a frame kept for another turn is never drawn")
    pipeline.close(keepLast: false)
    pipeline.show(page, turn: turn, ticket: 4)
    pipeline.redraw()
    queue.sync {}
    expect(target.count == turned, "once let go, there is nothing to draw again")

    // Nothing is committed after closing, even for a pass already on its way: here one waiting for its drawable.
    pipeline.close(keepLast: false)
    pipeline.show(page, turn: turn, ticket: 5)
    pipeline.feed.open(for: turn)
    let hold = (entered: DispatchSemaphore(value: 0), release: DispatchSemaphore(value: 0))
    target.hold = hold
    pipeline.feed.offer(frame, turn: turn)
    hold.entered.wait()
    pipeline.close(keepLast: false)
    hold.release.signal()
    queue.sync {}
    expect(events.next(within: 0.5) == nil, "the pass under way when the page closed is never committed")
    queue.suspend()
    pipeline.show(page, turn: turn, ticket: 6)
    pipeline.feed.open(for: turn)
    pipeline.feed.offer(frame, turn: turn)
    pipeline.close(keepLast: false)
    queue.resume()
    queue.sync {}
    expect(events.next(within: 0.3) == nil, "nor one still queued")
    Thread.sleep(forTimeInterval: 0.3)
    expect(slots.enter() && slots.enter() && !slots.enter(), "every slot given back exactly once")
    slots.leave()
    slots.leave()

    // Both slots taken: the frame is dropped at once rather than waited for, and the next one is drawn.
    let full = TraceBuddyFrameGate(slots: TraceBuddyUprightPipeline.framesInFlight)
    target = Target(texture)
    (pipeline, queue, events) = made(target, gate: full)
    expect(full.enter() && full.enter(), "two passes still on the GPU")
    pipeline.show(page, turn: turn, ticket: 1)
    pipeline.feed.open(for: turn)
    pipeline.feed.offer(frame, turn: turn)
    queue.sync {}
    expect(queue.sync { pipeline.dropped } == 1 && target.count == 0, "the frame is dropped, without asking for a drawable")
    expect(queue.sync { pipeline.pictures } == 0, "nor wrapping it as a Metal texture the cache could hold (#182)")
    expect(events.next(within: 0.3) == nil, "and nothing is shown")
    full.leave()
    full.leave()
    pipeline.feed.offer(frame, turn: turn)
    expect(events.next() == .shown(ticket: 1), "the next frame is drawn")

    // No drawable, pass after pass: reported once, after five in a row, and counted afresh for the next showing.
    target = Target(nil)
    (pipeline, queue, events) = made(target)
    pipeline.show(page, turn: turn, ticket: 1)
    pipeline.feed.open(for: turn)
    for _ in 1..<TraceBuddyUprightPipeline.failuresAllowed {
      pipeline.feed.offer(frame, turn: turn)
      queue.sync {}
    }
    expect(events.all.isEmpty, "four misses are not yet a failure")
    pipeline.feed.offer(frame, turn: turn)
    expect(events.next() == .failed(ticket: 1), "the fifth is")
    for _ in 0..<3 {
      pipeline.feed.offer(frame, turn: turn)
      queue.sync {}
    }
    expect(events.all == [.failed(ticket: 1)], "reported once")
    pipeline.close(keepLast: false)
    pipeline.show(page, turn: turn, ticket: 2)
    pipeline.feed.open(for: turn)
    for _ in 0..<TraceBuddyUprightPipeline.failuresAllowed {
      pipeline.feed.offer(frame, turn: turn)
      queue.sync {}
    }
    expect(events.next() == .failed(ticket: 2), "the next showing counts its own")

    try followUpChecks(frame: frame, page: page, turn: turn, made: made, clear: clear, drawnHere: drawnHere, texture: texture)
  }

  /// The #182 follow-ups from the #178 review.
  fileprivate static func followUpChecks(
    frame: CVPixelBuffer, page: TraceBuddyUprightPage, turn: AVCaptureVideoOrientation,
    made: (Target, TraceBuddyFrameGate, Probe?, (@Sendable (Int) -> Bool)?) -> (TraceBuddyUprightPipeline, DispatchQueue, Events),
    clear: () -> Void, drawnHere: () -> Bool, texture: MTLTexture
  ) throws {
    let slots = { TraceBuddyFrameGate(slots: TraceBuddyUprightPipeline.framesInFlight) }

    // A cleanup queued by closing runs after a quick reopen has drawn a frame: that newer frame is kept, so pausing and
    // then resizing still shows it.
    do {
      let target = Target(texture)
      let (pipeline, queue, events) = made(target, slots(), nil, nil)
      queue.suspend()
      pipeline.show(page, turn: turn, ticket: 1)
      pipeline.feed.open(for: turn)
      pipeline.feed.offer(frame, turn: turn)
      pipeline.close(keepLast: false)
      pipeline.show(page, turn: turn, ticket: 2)
      pipeline.feed.open(for: turn)
      pipeline.feed.offer(frame, turn: turn)
      queue.resume()
      expect(events.next() == .shown(ticket: 2), "the reopened page draws its frame")
      queue.sync {}
      pipeline.close(keepLast: true)
      clear()
      pipeline.show(page, turn: turn, ticket: 3)
      pipeline.redraw()
      expect(events.next() == .shown(ticket: 3), "a late cleanup never wipes a newer showing's kept frame")
      expect(drawnHere(), "and the kept frame is drawn where it belongs")
    }

    // A pass that finishes after its page closed says nothing to the next showing: no "shown", no fresh stall clock.
    // And the cache is flushed once it finishes, not only when the next pass starts.
    do {
      let probe = Probe()
      let target = Target(texture)
      let (pipeline, queue, events) = made(target, slots(), probe, nil)
      pipeline.show(page, turn: turn, ticket: 1)
      pipeline.feed.open(for: turn)
      let ending = probe.hold(at: .completing)
      pipeline.feed.offer(frame, turn: turn)
      // The pass is committed and the GPU has finished it.
      ending.entered.wait()
      pipeline.close(keepLast: false)
      pipeline.show(page, turn: turn, ticket: 2)
      let clock = pipeline.aliveSince
      ending.release.signal()
      expect(probe.finished(), "the closed showing's pass finishes")
      expect(events.all.isEmpty, "a pass from a closed showing is never announced")
      expect(pipeline.aliveSince == clock, "nor restarts the next showing's stall clock")
      expect(queue.sync { pipeline.flushes } == 3, "flushed when the pass is sent, when it finishes and when the page closes")
    }

    // The same, with the close and reopen landing just after the pass was found current: the check and the restarted
    // clock are one step, so the reopened page's clock still runs from its reopening.
    do {
      let probe = Probe()
      let target = Target(texture)
      let (pipeline, _, _) = made(target, slots(), probe, nil)
      pipeline.show(page, turn: turn, ticket: 1)
      pipeline.feed.open(for: turn)
      let judged = probe.hold(at: .judged)
      pipeline.feed.offer(frame, turn: turn)
      judged.entered.wait()
      pipeline.close(keepLast: false)
      pipeline.show(page, turn: turn, ticket: 2)
      let clock = pipeline.aliveSince
      judged.release.signal()
      expect(probe.finished(), "the pass finishes")
      expect(pipeline.aliveSince == clock, "a pass judged before a close and reopen never moves the reopened page's stall clock")
    }

    // A pass begun for a page that has since turned the other way, under the same ticket, is never committed.
    do {
      let probe = Probe()
      let gate = slots()
      let target = Target(texture)
      let (pipeline, queue, events) = made(target, gate, probe, nil)
      pipeline.show(page, turn: turn, ticket: 1)
      pipeline.feed.open(for: turn)
      let hold = (entered: DispatchSemaphore(value: 0), release: DispatchSemaphore(value: 0))
      target.hold = hold
      pipeline.feed.offer(frame, turn: turn)
      hold.entered.wait()
      pipeline.show(page, turn: .landscapeLeft, ticket: 1)
      hold.release.signal()
      queue.sync {}
      // Counted when submitted, so the GPU finishing early can't hide it.
      expect(probe.count(.committed) == 0, "a pass for a page since turned is never submitted to the GPU")
      expect(gate.enter() && gate.enter() && !gate.enter(), "a pass for a page since turned is never committed: its slot is back")
      gate.leave()
      gate.leave()
      expect(events.next(within: 0.3) == nil, "nor shown")
    }

    // A pass committed before the page turned, and finished after, says nothing to the turned page either.
    do {
      let probe = Probe()
      let target = Target(texture)
      let (pipeline, _, events) = made(target, slots(), probe, nil)
      pipeline.show(page, turn: turn, ticket: 1)
      pipeline.feed.open(for: turn)
      let ending = probe.hold(at: .completing)
      pipeline.feed.offer(frame, turn: turn)
      ending.entered.wait()
      pipeline.show(page, turn: .landscapeLeft, ticket: 1)
      let clock = pipeline.aliveSince
      ending.release.signal()
      expect(probe.finished(), "the pass finishes")
      expect(events.all.isEmpty && pipeline.aliveSince == clock, "a pass for a page since turned is never announced, nor restarts its clock")
    }

    // Paused, the page closes and reopens while the old pass still holds the only slot: the kept frame dropped for
    // the reopened page is drawn once the old pass gives the slot back, and the old pass itself says nothing.
    do {
      let probe = Probe()
      let target = Target(texture)
      let (pipeline, queue, events) = made(target, TraceBuddyFrameGate(slots: 1), probe, nil)
      pipeline.show(page, turn: turn, ticket: 1)
      pipeline.feed.open(for: turn)
      let ending = probe.hold(at: .completing)
      pipeline.feed.offer(frame, turn: turn)
      ending.entered.wait()
      pipeline.close(keepLast: true)
      clear()
      pipeline.show(page, turn: turn, ticket: 2)
      pipeline.redraw()
      expect(queue.sync { pipeline.dropped } == 1, "the kept frame waits while the old pass holds the slot")
      ending.release.signal()
      expect(events.next() == .shown(ticket: 2), "and is drawn for the reopened page once the old pass gives it back")
      expect(events.all == [.shown(ticket: 2)], "the old pass is never announced")
      expect(drawnHere(), "the kept frame is drawn where it belongs")
    }

    // The same, with the redraw for the reopened page run before the close's cleanup: that late cleanup lets go only
    // of a redraw wanted before its close, never the reopened page's.
    do {
      let probe = Probe()
      let target = Target(texture)
      let (pipeline, queue, events) = made(target, TraceBuddyFrameGate(slots: 1), probe, nil)
      pipeline.show(page, turn: turn, ticket: 1)
      pipeline.feed.open(for: turn)
      let ending = probe.hold(at: .completing)
      pipeline.feed.offer(frame, turn: turn)
      ending.entered.wait()
      queue.suspend()
      pipeline.redraw()
      pipeline.close(keepLast: true)
      pipeline.show(page, turn: turn, ticket: 2)
      queue.resume()
      expect(queue.sync { pipeline.dropped } == 1, "the redraw, run for the reopened page, waits for the slot")
      ending.release.signal()
      expect(events.next() == .shown(ticket: 2), "a late cleanup never drops the reopened page's redraw")
    }

    // A redraw wanted before a close is never drawn for the next showing, even by a pass that finishes before the
    // close's cleanup has run: that frame was let go.
    do {
      let probe = Probe()
      let target = Target(texture)
      let (pipeline, queue, events) = made(target, TraceBuddyFrameGate(slots: 1), probe, nil)
      pipeline.show(page, turn: turn, ticket: 1)
      pipeline.feed.open(for: turn)
      let ending = probe.hold(at: .completing)
      pipeline.feed.offer(frame, turn: turn)
      ending.entered.wait()
      pipeline.redraw()
      expect(queue.sync { pipeline.dropped } == 1, "a redraw waits for the slot")
      queue.suspend()
      let queued = probe.hold(at: .queued)
      ending.release.signal()
      queued.entered.wait()
      queued.release.signal()
      pipeline.close(keepLast: false)
      pipeline.show(page, turn: turn, ticket: 2)
      queue.resume()
      expect(probe.finished(), "the first showing's pass finishes")
      expect(target.count == 1 && events.next(within: 0.3) == nil, "the first showing's redraw is never drawn for the next")
    }

    // A redraw about to be tried when the page closes without keeping its frame and reopens the same way up: the
    // ownership check and the draw look at the page once, so the let-go frame is never drawn.
    do {
      let probe = Probe()
      let target = Target(texture)
      let (pipeline, queue, events) = made(target, TraceBuddyFrameGate(slots: 1), probe, nil)
      pipeline.show(page, turn: turn, ticket: 1)
      pipeline.feed.open(for: turn)
      let ending = probe.hold(at: .completing)
      pipeline.feed.offer(frame, turn: turn)
      ending.entered.wait()
      pipeline.redraw()
      expect(queue.sync { pipeline.dropped } == 1, "a redraw waits for the slot")
      let redrawing = probe.hold(at: .redrawing)
      ending.release.signal()
      redrawing.entered.wait()
      pipeline.close(keepLast: false)
      pipeline.show(page, turn: turn, ticket: 2)
      redrawing.release.signal()
      expect(probe.finished(), "the first pass finishes")
      queue.sync {}
      expect(target.count == 1 && probe.count(.committed) == 1, "a redraw caught by a close and reopen is never drawn")
      expect(events.next() == .shown(ticket: 1) && events.next(within: 0.3) == nil, "nor shown for the reopened page")
    }

    // A redraw queued before a close that keeps no frame, and run once the page has reopened the same way up: the
    // let-go frame is never drawn, even though the close's cleanup hasn't run yet.
    do {
      let target = Target(texture)
      let (pipeline, queue, events) = made(target, slots(), nil, nil)
      pipeline.show(page, turn: turn, ticket: 1)
      pipeline.feed.open(for: turn)
      pipeline.feed.offer(frame, turn: turn)
      expect(events.next() == .shown(ticket: 1), "the first frame is shown")
      queue.suspend()
      pipeline.redraw()
      pipeline.close(keepLast: false)
      pipeline.show(page, turn: turn, ticket: 2)
      queue.resume()
      queue.sync {}
      expect(target.count == 1 && events.next(within: 0.3) == nil, "a frame let go by a close is never drawn for the next showing")
    }

    // A camera frame offered before a close, taken from the feed just before it, belongs to the closed showing: after
    // a close that keeps nothing and a reopen the same way up, it is neither drawn nor kept.
    do {
      let probe = Probe()
      let target = Target(texture)
      let (pipeline, queue, events) = made(target, slots(), probe, nil)
      pipeline.show(page, turn: turn, ticket: 1)
      pipeline.feed.open(for: turn)
      let dequeued = probe.hold(at: .dequeued)
      pipeline.feed.offer(frame, turn: turn)
      dequeued.entered.wait()
      pipeline.close(keepLast: false)
      pipeline.show(page, turn: turn, ticket: 2)
      pipeline.feed.open(for: turn)
      dequeued.release.signal()
      queue.sync {}
      expect(target.count == 0 && queue.sync { pipeline.pictures } == 0, "a frame from before the close is never drawn for the reopened page")
      pipeline.redraw()
      queue.sync {}
      expect(target.count == 0 && events.next(within: 0.3) == nil, "nor kept to be drawn again")
    }

    // A pass for the page on screen that the GPU fails gives its slot back too: the redraw it held up is drawn.
    do {
      let probe = Probe()
      let target = Target(texture)
      let first = FirstOnly()
      let (pipeline, queue, events) = made(target, TraceBuddyFrameGate(slots: 1), probe, { _ in first.take() })
      pipeline.show(page, turn: turn, ticket: 1)
      pipeline.feed.open(for: turn)
      let ending = probe.hold(at: .completing)
      pipeline.feed.offer(frame, turn: turn)
      ending.entered.wait()
      pipeline.redraw()
      expect(queue.sync { pipeline.dropped } == 1, "a redraw waits for the slot")
      ending.release.signal()
      expect(events.next() == .shown(ticket: 1), "and is drawn once the failed pass gives the slot back")
      expect(target.count == 2, "as a second pass")
    }

    // A frame turned another way than the page is never drawn, even if the feed was opened for it.
    do {
      let target = Target(texture)
      let (pipeline, queue, events) = made(target, slots(), nil, nil)
      pipeline.show(page, turn: .landscapeLeft, ticket: 1)
      pipeline.feed.open(for: turn)
      pipeline.feed.offer(frame, turn: turn)
      queue.sync {}
      expect(target.count == 0 && queue.sync { pipeline.pictures } == 0, "a frame turned another way than the page is never drawn")
      expect(events.next(within: 0.3) == nil, "nor shown")
    }

    // Only a paused page still asked for, and not failed, keeps its last frame.
    expect(traceBuddyUprightKeepsLast(frozen: true, visible: true, page: true, failed: false), "a paused page keeps its frame")
    expect(!traceBuddyUprightKeepsLast(frozen: true, visible: true, page: false, failed: false), "with no page, the frame goes")
    expect(!traceBuddyUprightKeepsLast(frozen: true, visible: true, page: true, failed: true), "a failed page lets its frame go")
    expect(!traceBuddyUprightKeepsLast(frozen: false, visible: true, page: true, failed: false), "a live page keeps none")
    expect(!traceBuddyUprightKeepsLast(frozen: true, visible: false, page: true, failed: false), "nor one whose camera went away")
    print("Upright pipeline follow-ups (#182) passed")
  }
}
