@preconcurrency import AVFoundation
import CoreMedia
import CoreVideo
import Foundation
import Vision

// Looks for the sheet in the side fit's frames (#117), without UIKit, so tests/PageFinderCheck.swift runs this exact
// code on a Mac. It answers with numbers only: where each rectangle's corners are. No frame or photo is kept: the one
// frame being looked at is let go as soon as Vision is done, and at once when looking stops.

/// One look at one frame: every rectangle Vision saw in it. Judging them (a blank desk, a second rectangle, a cut-off
/// edge, an old or uncertain sighting) is pageCheck.ts's job, so the same rules run in the browser and the checks.
struct TraceBuddyPageSighting: Sendable, Equatable {
  /// The look this answers. A sighting for any other look is dropped.
  let request: Int
  /// Each rectangle's corners clockwise from the top left of the picture as it is shown, 0 to 1 across and down:
  /// x0, y0, x1, y1, x2, y2, x3, y3.
  let quads: [[Double]]
  let turn: AVCaptureVideoOrientation
  /// From the frame's capture to this sighting being ready, in milliseconds.
  let ageMs: Double
}

final class TraceBuddyPageFinder: @unchecked Sendable {
  /// A look at most this often: the check needs a few agreeing sightings, not one per frame.
  static let interval: Double = 0.25
  /// Enough to see a second rectangle beside the sheet.
  static let maxRectangles = 4

  private let queue: DispatchQueue
  private let clock: @Sendable () -> UInt64
  private let detect: @Sendable (CVPixelBuffer) -> [[Double]]
  private let sight: @Sendable (TraceBuddyPageSighting) -> Void

  private let lock = NSLock()
  private var request: Int?
  /// Bumped whenever looking stops or changes: a look already under way then says nothing.
  private var generation = 0
  private var busy = false
  private var lastLook: UInt64?
  /// The one frame waiting for the queue. Let go when the look starts, or when looking stops.
  private var waiting: TraceBuddyHeld<CVPixelBuffer>?

  /// `sight` runs on `queue`. `clock` is the host clock in nanoseconds, the one camera frames are stamped with.
  /// `detect` is Vision, except in the checks.
  init(queue: DispatchQueue, clock: @escaping @Sendable () -> UInt64 = { TraceBuddyPageFinder.hostNanos() },
       detect: @escaping @Sendable (CVPixelBuffer) -> [[Double]] = { TraceBuddyPageFinder.rectangles(in: $0) },
       sight: @escaping @Sendable (TraceBuddyPageSighting) -> Void) {
    self.queue = queue
    self.clock = clock
    self.detect = detect
    self.sight = sight
  }

  /// Nanoseconds from `start` to `end`, never wrapping: a stamp a little ahead of the clock is no time at all.
  static func elapsed(from start: UInt64, to end: UInt64) -> Double {
    end >= start ? Double(end - start) : 0
  }

  static func hostNanos() -> UInt64 {
    let now = CMClockGetTime(CMClockGetHostTimeClock())
    return UInt64(max(0, CMTimeGetSeconds(now)) * 1e9)
  }

  /// Look for the sheet for `request`, or stop with nil (leaving the step, Cancel, the app resigning or going to the
  /// background). Stopping drops the waiting frame and silences any look under way.
  func look(request: Int?) {
    lock.lock()
    defer { lock.unlock() }
    guard self.request != request else { return }
    self.request = request
    generation += 1
    waiting = nil
    lastLook = nil
  }

  /// Whether a frame is held for a look. For the checks.
  var holdsFrame: Bool { lock.withLock { waiting != nil } }

  /// On the engine's frame queue. Most frames are passed over without being held.
  func offer(_ sampleBuffer: CMSampleBuffer, turn: AVCaptureVideoOrientation) {
    guard let frame = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
    let stamp = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
    let captured = stamp.isValid ? UInt64(max(0, CMTimeGetSeconds(stamp)) * 1e9) : clock()
    offer(frame, turn: turn, captured: captured)
  }

  func offer(_ frame: CVPixelBuffer, turn: AVCaptureVideoOrientation, captured: UInt64) {
    lock.lock()
    let now = clock()
    guard let request, !busy, lastLook.map({ Self.elapsed(from: $0, to: now) / 1e9 >= Self.interval }) ?? true else {
      lock.unlock()
      return
    }
    busy = true
    lastLook = now
    waiting = TraceBuddyHeld(frame)
    let admitted = generation
    lock.unlock()
    queue.async { self.lookNow(admitted: admitted, request: request, turn: turn, captured: captured) }
  }

  private func lookNow(admitted: Int, request: Int, turn: AVCaptureVideoOrientation, captured: UInt64) {
    // Nil if looking stopped since: `look` let go of it.
    let frame: CVPixelBuffer? = lock.withLock {
      defer { waiting = nil }
      return waiting?.value
    }
    let quads = frame.map(detect) ?? []
    let sighting: TraceBuddyPageSighting? = lock.withLock {
      busy = false
      // Looking stopped or changed while Vision ran: this look says nothing.
      guard frame != nil, admitted == generation else { return nil }
      return TraceBuddyPageSighting(request: request, quads: quads, turn: turn, ageMs: Self.elapsed(from: captured, to: clock()) / 1e6)
    }
    if let sighting { sight(sighting) }
  }

  /// The rectangles in one BGRA frame turned as it is shown, with corners clockwise from the picture's top left.
  /// Steep views are the point of the side fit, so the corners may be far from right angles.
  static func rectangles(in frame: CVPixelBuffer) -> [[Double]] {
    let request = VNDetectRectanglesRequest()
    request.minimumAspectRatio = 0.3
    request.maximumAspectRatio = 1
    request.minimumSize = 0.15
    request.quadratureTolerance = 45
    request.minimumConfidence = 0.6
    request.maximumObservations = maxRectangles
    let handler = VNImageRequestHandler(cvPixelBuffer: frame, orientation: .up, options: [:])
    guard (try? handler.perform([request])) != nil else { return [] }
    // Vision's points start at the bottom left; the picture's start at the top left.
    return (request.results ?? []).map { found in
      [found.topLeft, found.topRight, found.bottomRight, found.bottomLeft].flatMap { [Double($0.x), 1 - Double($0.y)] }
    }
  }
}
