@preconcurrency import AVFoundation
import UIKit

/// What the loupe shows: the preview's point `x`, `y` enlarged under `centerX`, `centerY`. In view points.
struct TraceBuddyLoupeSpot: Equatable, Sendable {
  let point: CGPoint
  let center: CGPoint
  let radius: CGFloat
  let zoom: CGFloat

  init?(_ values: [String: Double]?) {
    guard let values, let x = values["x"], let y = values["y"], let centerX = values["centerX"], let centerY = values["centerY"],
          let radius = values["radius"], let zoom = values["zoom"],
          [x, y, centerX, centerY, radius, zoom].allSatisfy(\.isFinite), radius > 0, zoom > 0 else { return nil }
    point = CGPoint(x: x, y: y)
    center = CGPoint(x: centerX, y: centerY)
    self.radius = radius
    self.zoom = zoom
  }

  /// Where the whole picture, enlarged, lies inside the loupe. loupePicture in sideFitGeometry.ts is the same.
  func enlarged(_ picture: CGRect) -> CGRect {
    CGRect(x: radius - (point.x - picture.minX) * zoom, y: radius - (point.y - picture.minY) * zoom,
           width: picture.width * zoom, height: picture.height * zoom)
  }
}

/// The round magnifier over the side fit's preview (#114). A session shows frames in one preview layer, so this
/// draws the same session's video frames in a display layer of its own. It keeps none: each frame replaces the
/// last, and hiding the loupe clears it.
final class TraceBuddyLoupe: NSObject, AVCaptureVideoDataOutputSampleBufferDelegate, @unchecked Sendable {
  /// Main thread.
  let container = CALayer()
  private let display = AVSampleBufferDisplayLayer()
  private let lock = NSLock()
  private var showing = false
  private var waiting: (@Sendable () -> Void)?

  override init() {
    super.init()
    container.isHidden = true
    container.masksToBounds = true
    container.backgroundColor = UIColor.black.cgColor
    container.zPosition = 1
    display.videoGravity = .resize
    container.addSublayer(display)
  }

  func show(_ spot: TraceBuddyLoupeSpot?, picture: CGRect) {
    guard let spot else { return hide() }
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    container.frame = CGRect(x: spot.center.x - spot.radius, y: spot.center.y - spot.radius, width: spot.radius * 2, height: spot.radius * 2)
    container.cornerRadius = spot.radius
    display.frame = spot.enlarged(picture)
    container.isHidden = false
    CATransaction.commit()
    setShowing(true)
  }

  func hide() {
    guard !container.isHidden else { return }
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    container.isHidden = true
    CATransaction.commit()
    setShowing(false)
  }

  /// Runs `action` once on the main queue when the session's next frame arrives, shown here or not.
  func afterNextFrame(_ action: @escaping @Sendable () -> Void) {
    lock.lock()
    defer { lock.unlock() }
    waiting = action
  }

  /// Under the lock that a frame in progress also holds, so none is drawn after the loupe was cleared.
  private func setShowing(_ value: Bool) {
    lock.lock()
    defer { lock.unlock() }
    guard showing != value else { return }
    showing = value
    if !value { display.flushAndRemoveImage() }
  }

  /// On the engine's frame queue.
  func captureOutput(_ output: AVCaptureOutput, didOutput sampleBuffer: CMSampleBuffer, from connection: AVCaptureConnection) {
    lock.lock()
    defer { lock.unlock() }
    if let action = waiting {
      waiting = nil
      DispatchQueue.main.async { action() }
    }
    guard showing else { return }
    if display.status == .failed { display.flush() }
    guard display.isReadyForMoreMediaData else { return }
    // Live frames have no timeline here: show each as it comes.
    if let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: true) as? [NSMutableDictionary] {
      attachments.first?[kCMSampleAttachmentKey_DisplayImmediately as NSString] = true
    }
    display.enqueue(sampleBuffer)
  }
}
