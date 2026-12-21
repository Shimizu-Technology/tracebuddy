import CoreGraphics
import CoreVideo
import Foundation
import Vision

// Where the sheet is in each frame while the page is followed (#119), without UIKit, so tests/PageFollowCheck.swift
// runs this exact tracker on a Mac. It answers with corners only. It keeps no frame of its own: Vision's sequence
// handler carries what it needs from one frame to the next, and is let go when following stops.

protocol TraceBuddyPageTracking: AnyObject {
  /// The sheet in `frame` (BGRA, turned as it is shown), starting from `corners`, clockwise from the page's top left
  /// and 0 to 1 down the picture. Nil when it lost the sheet. On the pipeline's queue only.
  func track(_ frame: CVPixelBuffer, from corners: [CGPoint]) -> (corners: [CGPoint], confidence: Double)?
  /// Following stopped: forget the sheet and anything held for it.
  func stop()
}

/// Vision's rectangle tracker. It follows each of the four corners from frame to frame, so a sheet seen at a steep
/// angle, or turned any way, keeps its own corners.
final class TraceBuddyVisionPageTracker: TraceBuddyPageTracking {
  private var handler: VNSequenceRequestHandler?
  private var request: VNTrackRectangleRequest?

  func track(_ frame: CVPixelBuffer, from corners: [CGPoint]) -> (corners: [CGPoint], confidence: Double)? {
    guard corners.count == 4 else { return nil }
    let handler = self.handler ?? VNSequenceRequestHandler()
    self.handler = handler
    let request = self.request ?? VNTrackRectangleRequest(rectangleObservation: Self.observation(corners))
    request.trackingLevel = .accurate
    do {
      try handler.perform([request], on: frame, orientation: .up)
    } catch {
      self.request = nil
      return nil
    }
    guard let seen = request.results?.first as? VNRectangleObservation else {
      self.request = nil
      return nil
    }
    // The next frame goes on from what this one saw.
    let next = VNTrackRectangleRequest(rectangleObservation: seen)
    self.request = next
    // Vision's points start at the bottom left; the picture's start at the top left. The slots were filled in the
    // page's order, so they come back in it.
    let found = [seen.topLeft, seen.topRight, seen.bottomRight, seen.bottomLeft].map { CGPoint(x: $0.x, y: 1 - $0.y) }
    return (found, Double(seen.confidence))
  }

  func stop() {
    request?.isLastFrame = true
    request = nil
    handler = nil
  }

  /// The page's corners in Vision's slots, in the page's order: the tracker follows points, so the slots needn't be
  /// where the picture's own top left is.
  static func observation(_ corners: [CGPoint]) -> VNRectangleObservation {
    let vision = corners.map { CGPoint(x: $0.x, y: 1 - $0.y) }
    if #available(iOS 17.0, macOS 14.0, *) {
      return VNRectangleObservation(requestRevision: VNDetectRectanglesRequestRevision1, topLeft: vision[0], topRight: vision[1],
                                    bottomRight: vision[2], bottomLeft: vision[3])
    }
    return VNRectangleObservation(requestRevision: VNDetectRectanglesRequestRevision1, topLeft: vision[0], bottomLeft: vision[3],
                                  bottomRight: vision[2], topRight: vision[1])
  }
}
