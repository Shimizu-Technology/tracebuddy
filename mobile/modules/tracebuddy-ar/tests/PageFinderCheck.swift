// The page finder (#117) on synthetic frames, on this Mac: Vision finds one sheet seen from the research position
// (C1, iPhone, Letter tall, 4:3), nothing on a blank desk, both of two rectangles, and a sheet cut off by the edge.
// Then its lifecycle: a look at most every 0.25 s, nothing held without a look, the waiting frame let go when looking
// stops, and no answer from a look that was stopped or replaced. Not part of the pod.
// Run on a Mac with npm run check:page-finder (scripts/page-finder-check.sh), part of npm run check.
@preconcurrency import AVFoundation
import CoreGraphics
import CoreVideo
import Foundation

@main
struct PageFinderCheck {
  static func expect(_ condition: Bool, _ message: String) {
    if !condition {
      FileHandle.standardError.write(Data("FAILED: \(message)\n".utf8))
      exit(1)
    }
  }

  static let width = 1080, height = 1440

  /// The sheet from the right-handed research position, as sideFitPose.ts's seeSheet sees it (Letter, tall, iPhone Wide).
  static let sheet: [(Double, Double)] = [(0.1202, 0.4081), (0.5471, 0.2945), (0.9798, 0.6161), (0.4119, 0.8846)]

  /// A grey desk with a little grain, and white quadrilaterals on it, in a 3:4 BGRA frame.
  static func frame(_ quads: [[(Double, Double)]]) -> CVPixelBuffer {
    let options = [kCVPixelBufferMetalCompatibilityKey: true, kCVPixelBufferIOSurfacePropertiesKey: [:]] as [CFString: Any]
    var made: CVPixelBuffer?
    expect(CVPixelBufferCreate(nil, width, height, kCVPixelFormatType_32BGRA, options as CFDictionary, &made) == kCVReturnSuccess, "a frame")
    let buffer = made!
    CVPixelBufferLockBaseAddress(buffer, [])
    defer { CVPixelBufferUnlockBaseAddress(buffer, []) }
    let stride = CVPixelBufferGetBytesPerRow(buffer)
    let bytes = CVPixelBufferGetBaseAddress(buffer)!.assumingMemoryBound(to: UInt8.self)
    var seed: UInt32 = 7
    for row in 0..<height {
      for column in 0..<width {
        seed = seed &* 1_103_515_245 &+ 12345
        let grain = UInt8(70 + (seed >> 16) % 12)
        let at = row * stride + column * 4
        bytes[at] = grain
        bytes[at + 1] = grain &+ 6
        bytes[at + 2] = grain &+ 14
        bytes[at + 3] = 255
      }
    }
    let context = CGContext(data: bytes, width: width, height: height, bitsPerComponent: 8, bytesPerRow: stride,
                            space: CGColorSpaceCreateDeviceRGB(),
                            bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue)!
    // Core Graphics counts up from the bottom; the picture counts down from the top.
    context.setFillColor(CGColor(red: 0.96, green: 0.95, blue: 0.92, alpha: 1))
    for quad in quads {
      context.beginPath()
      for (index, (x, y)) in quad.enumerated() {
        let point = CGPoint(x: x * Double(width), y: (1 - y) * Double(height))
        if index == 0 { context.move(to: point) } else { context.addLine(to: point) }
      }
      context.closePath()
      context.fillPath()
    }
    return buffer
  }

  /// How far the found corners are from the drawn ones, whichever corner Vision starts at, as part of the picture.
  static func off(_ found: [Double], _ drawn: [(Double, Double)]) -> Double {
    let points = stride(from: 0, to: 8, by: 2).map { (found[$0], found[$0 + 1]) }
    return (0..<4).map { start in
      (0..<4).map { index in
        let (x, y) = points[(start + index) % 4]
        return hypot(x - drawn[index].0, y - drawn[index].1)
      }.max()!
    }.min()!
  }

  static func main() {
    // What Vision sees.
    expect(TraceBuddyPageFinder.rectangles(in: frame([])).isEmpty, "a blank desk has no rectangle")
    let one = TraceBuddyPageFinder.rectangles(in: frame([sheet]))
    expect(one.count == 1, "one sheet is one rectangle, not \(one.count)")
    expect(off(one[0], sheet) < 0.02, "found where it was drawn: \(off(one[0], sheet))")
    let clockwise = stride(from: 0, to: 8, by: 2).map { (one[0][$0], one[0][$0 + 1]) }
    let turn = (0..<4).map { index -> Double in
      let (a, b, c) = (clockwise[index], clockwise[(index + 1) % 4], clockwise[(index + 2) % 4])
      return (b.0 - a.0) * (c.1 - b.1) - (b.1 - a.1) * (c.0 - b.0)
    }
    expect(turn.allSatisfy { $0 > 0 }, "corners go clockwise down the picture")
    let book: [(Double, Double)] = [(0.08, 0.06), (0.42, 0.04), (0.44, 0.24), (0.1, 0.27)]
    let two = TraceBuddyPageFinder.rectangles(in: frame([sheet, book]))
    expect(two.count >= 2, "a second rectangle is seen too, not only \(two.count)")
    expect(two.contains { off($0, sheet) < 0.02 } && two.contains { off($0, book) < 0.02 }, "both of them")
    // Raised too little: the sheet runs off the side. Whatever Vision makes of it must not be a whole sheet inside
    // the picture, so pageCheck.ts can say to raise the phone.
    let clipped = sheet.map { (x, y) in (x - 0.2, y) }
    let cut = TraceBuddyPageFinder.rectangles(in: frame([clipped]))
    expect(cut.allSatisfy { quad in stride(from: 0, to: 8, by: 2).contains { quad[$0] < 0.005 } }, "a cut-off sheet is never found whole: \(cut)")
    print("Page finder sees: one sheet within \(String(format: "%.3f", off(one[0], sheet))), \(two.count) rectangles with a book, \(cut.count) for a cut-off sheet")

    lifecycle()
    print("Page finder checks passed")
  }

  final class Clock: @unchecked Sendable {
    private let lock = NSLock()
    private var nanos: UInt64 = 10_000_000_000
    var now: UInt64 { lock.withLock { nanos } }
    func advance(_ seconds: Double) { lock.withLock { nanos += UInt64(seconds * 1e9) } }
  }

  final class Seen: @unchecked Sendable {
    private let lock = NSLock()
    private var list: [TraceBuddyPageSighting] = []
    var all: [TraceBuddyPageSighting] { lock.withLock { list } }
    func add(_ sighting: TraceBuddyPageSighting) { lock.withLock { list.append(sighting) } }
  }

  static func lifecycle() {
    let clock = Clock()
    let seen = Seen()
    let queue = DispatchQueue(label: "page-finder-check")
    let finder = TraceBuddyPageFinder(queue: queue, clock: { clock.now }) { seen.add($0) }
    let picture = frame([sheet])

    // Nothing is held, or looked at, without a look asked for.
    finder.offer(picture, turn: .portrait, captured: clock.now)
    queue.sync {}
    expect(!finder.holdsFrame && seen.all.isEmpty, "no look, no frame held")

    // A look answers with its request, its turn and how old its frame is.
    finder.look(request: 1)
    let captured = clock.now
    clock.advance(0.04)
    finder.offer(picture, turn: .portrait, captured: captured)
    queue.sync {}
    expect(seen.all.count == 1 && seen.all[0].request == 1 && seen.all[0].turn == .portrait && seen.all[0].quads.count == 1, "one sighting for look 1")
    expect(abs(seen.all[0].ageMs - 40) < 0.5, "40 ms old: \(seen.all[0].ageMs)")
    expect(!finder.holdsFrame, "the frame is let go once looked at")

    // At most one look every 0.25 s.
    clock.advance(0.1)
    finder.offer(picture, turn: .portrait, captured: clock.now)
    queue.sync {}
    expect(seen.all.count == 1, "a frame 0.1 s later is passed over")
    clock.advance(0.2)
    finder.offer(picture, turn: .portrait, captured: clock.now)
    queue.sync {}
    expect(seen.all.count == 2, "and one 0.3 s later is looked at")

    // Stopping (Cancel, leaving the step, resigning, the background) lets go of the waiting frame at once, and its
    // look never answers.
    clock.advance(1)
    queue.suspend()
    finder.offer(picture, turn: .portrait, captured: clock.now)
    expect(finder.holdsFrame, "a frame waits for its look")
    finder.look(request: nil)
    expect(!finder.holdsFrame, "stopping lets go of it at once")
    queue.resume()
    queue.sync {}
    expect(seen.all.count == 2, "and its look never answers")

    // A look replaced by another while under way never answers for the old one; the new one answers for itself.
    finder.look(request: 2)
    queue.suspend()
    finder.offer(picture, turn: .portrait, captured: clock.now)
    finder.look(request: 3)
    queue.resume()
    queue.sync {}
    expect(seen.all.count == 2, "a replaced look never answers")
    clock.advance(1)
    finder.offer(picture, turn: .landscapeLeft, captured: clock.now)
    queue.sync {}
    expect(seen.all.count == 3 && seen.all[2].request == 3 && seen.all[2].turn == .landscapeLeft, "the new look does, with its own turn")
    finder.look(request: nil)
    clock.advance(1)
    finder.offer(picture, turn: .portrait, captured: clock.now)
    queue.sync {}
    expect(seen.all.count == 3 && !finder.holdsFrame, "stopped: nothing more")

    // A frame stamped a little ahead of the host clock (rounding, or skew between the two) is a frame from now, never
    // one hundreds of years old.
    finder.look(request: 4)
    clock.advance(1)
    finder.offer(picture, turn: .portrait, captured: clock.now + 1_000)
    queue.sync {}
    expect(seen.all.count == 4 && seen.all[3].ageMs == 0, "a frame from just ahead is 0 ms old: \(seen.all.last?.ageMs ?? -1)")
    expect(TraceBuddyPageFinder.elapsed(from: 5, to: 3) == 0 && TraceBuddyPageFinder.elapsed(from: 3, to: 5) == 2, "elapsed never wraps")
    finder.look(request: nil)

    // Looking stops while Vision is still at work on a frame (the app resigning mid-look): that look never answers.
    let started = DispatchSemaphore(value: 0), carryOn = DispatchSemaphore(value: 0)
    let slowSeen = Seen()
    let slow = TraceBuddyPageFinder(queue: queue, clock: { clock.now }, detect: { frame in
      started.signal()
      carryOn.wait()
      return TraceBuddyPageFinder.rectangles(in: frame)
    }) { slowSeen.add($0) }
    slow.look(request: 1)
    slow.offer(picture, turn: .portrait, captured: clock.now)
    started.wait()
    slow.look(request: nil)
    carryOn.signal()
    queue.sync {}
    expect(slowSeen.all.isEmpty, "a look stopped while Vision ran never answers")
    slow.look(request: 2)
    clock.advance(1)
    slow.offer(picture, turn: .portrait, captured: clock.now)
    started.wait()
    // One look at a time: a frame that comes while Vision is busy is passed over, however long it has been.
    clock.advance(1)
    slow.offer(picture, turn: .portrait, captured: clock.now)
    expect(!slow.holdsFrame, "no second frame is held while a look runs")
    carryOn.signal()
    queue.sync {}
    expect(slowSeen.all.map(\.request) == [2], "and the next look does, once")
  }
}
