@preconcurrency import AVFoundation
import MetalKit
import UIKit

/// The frames of the one camera session, on their way to the upright page. It holds at most one, and none while closed.
final class TraceBuddyUprightFeed: @unchecked Sendable {
  private let lock = NSLock()
  private var turn: AVCaptureVideoOrientation?
  private var latest: TraceBuddyHeld<CVPixelBuffer>?
  private var scheduled = false
  private let deliver: @Sendable () -> Void

  /// `deliver` runs on the main queue when there is a `nextFrame`.
  init(deliver: @escaping @Sendable () -> Void) {
    self.deliver = deliver
  }

  /// Frames turned any other way are ignored: the corners were marked in a picture that was this way up.
  func open(for turn: AVCaptureVideoOrientation) {
    lock.lock()
    defer { lock.unlock() }
    if self.turn != turn { latest = nil }
    self.turn = turn
  }

  func close() {
    lock.lock()
    defer { lock.unlock() }
    turn = nil
    latest = nil
  }

  func nextFrame() -> CVPixelBuffer? {
    lock.lock()
    defer { lock.unlock() }
    scheduled = false
    defer { latest = nil }
    return latest?.value
  }

  /// On the engine's frame queue. A newer frame replaces one the main thread hasn't drawn yet, so none pile up.
  func offer(_ sampleBuffer: CMSampleBuffer, turn: AVCaptureVideoOrientation) {
    lock.lock()
    defer { lock.unlock() }
    guard self.turn == turn, let frame = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
    latest = TraceBuddyHeld(frame)
    guard !scheduled else { return }
    scheduled = true
    DispatchQueue.main.async(execute: deliver)
  }
}

/// The side fit's frames: the session has one frame output, and the loupe and the upright page both draw from it.
final class TraceBuddySideFitFrames: NSObject, AVCaptureVideoDataOutputSampleBufferDelegate, @unchecked Sendable {
  let loupe: TraceBuddyLoupe
  let upright: TraceBuddyUprightFeed

  init(loupe: TraceBuddyLoupe, upright: TraceBuddyUprightFeed) {
    self.loupe = loupe
    self.upright = upright
  }

  func captureOutput(_ output: AVCaptureOutput, didOutput sampleBuffer: CMSampleBuffer, from connection: AVCaptureConnection) {
    loupe.frame(sampleBuffer)
    upright.offer(sampleBuffer, turn: connection.videoOrientation)
  }
}

/// The page laid flat over a black ground that hides the preview (#115). It opens no camera: it draws frames the
/// coordinator's session already delivers, one draw per frame.
@MainActor
final class TraceBuddyUprightView: UIView, MTKViewDelegate {
  enum State: String { case waiting, showing, failed }

  /// The state for the page that is asked for now. Never called while none is.
  var onState: ((State) -> Void)?
  private(set) lazy var feed = TraceBuddyUprightFeed { [weak self] in
    MainActor.assumeIsolated { self?.drawLatest() }
  }

  private static let failuresAllowed = 5
  private let surface = MTKView(frame: .zero, device: nil)
  /// Over the page until its first frame is drawn, so nothing from an earlier one flashes by.
  private let cover = UIView()
  private var page: TraceBuddyUprightPage?
  private var turn = AVCaptureVideoOrientation.portrait
  private var renderer: TraceBuddyUprightRenderer?
  private var building = false
  private var visible = false
  private var frozen = false
  private var pending: CVPixelBuffer?
  private var failures = 0
  private var state: State?
  /// Bumped whenever the page leaves the screen: a pass that ends afterwards says nothing about the next one.
  private var showing = 0

  override init(frame: CGRect) {
    super.init(frame: frame)
    isUserInteractionEnabled = false
    isHidden = true
    backgroundColor = .black
    // Drawn once per camera frame, never by a timer of its own.
    surface.isPaused = true
    surface.enableSetNeedsDisplay = false
    surface.colorPixelFormat = TraceBuddyUprightRenderer.pixelFormat
    surface.clearColor = MTLClearColor(red: 0, green: 0, blue: 0, alpha: 1)
    surface.delegate = self
    addSubview(surface)
    cover.backgroundColor = .black
    cover.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    addSubview(cover)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

  /// The page to show, or nil for the preview. A failed page is tried again only after nil.
  func setPage(_ next: TraceBuddyUprightPage?, turn: AVCaptureVideoOrientation) {
    guard let next else {
      page = nil
      leaveScreen()
      state = nil
      failures = 0
      return
    }
    page = next
    self.turn = turn
    surface.frame = next.rect
    if state == nil { report(.waiting) }
    update()
  }

  /// The asked-for page can't be one.
  func refuse() {
    page = nil
    leaveScreen()
    report(.failed)
  }

  /// Whether the camera's frames may be on screen at all (TraceBuddyPreviewGate).
  func setVisible(_ value: Bool) {
    guard visible != value else { return }
    visible = value
    update()
  }

  func setFrozen(_ value: Bool) {
    guard frozen != value else { return }
    frozen = value
    update()
  }

  private func update() {
    guard page != nil, visible, state != .failed else {
      leaveScreen()
      return
    }
    isHidden = false
    guard renderer != nil else { return build() }
    // Paused: the last page drawn stays. With none drawn yet, one more frame is let through first.
    if frozen, state == .showing { feed.close() } else { feed.open(for: turn) }
  }

  private func leaveScreen() {
    showing += 1
    feed.close()
    isHidden = true
    cover.isHidden = false
    pending = nil
    renderer?.flush()
    if state == .showing { report(.waiting) }
  }

  private func build() {
    guard !building else { return }
    building = true
    DispatchQueue.global(qos: .userInitiated).async { [weak self] in
      let made = MTLCreateSystemDefaultDevice().flatMap { try? TraceBuddyUprightRenderer(device: $0) }
      DispatchQueue.main.async {
        MainActor.assumeIsolated { self?.built(made) }
      }
    }
  }

  private func built(_ made: TraceBuddyUprightRenderer?) {
    building = false
    guard let made else {
      if page != nil { fail() }
      return
    }
    renderer = made
    surface.device = made.device
    update()
  }

  private func drawLatest() {
    guard let frame = feed.nextFrame(), page != nil, !isHidden else { return }
    pending = frame
    surface.draw()
    pending = nil
  }

  func draw(in view: MTKView) {
    guard let pending, let page, let renderer, let drawable = view.currentDrawable, let pass = view.currentRenderPassDescriptor else { return }
    let shown = showing
    let sent = renderer.draw(pending, page: page, pass: pass, drawable: drawable) { [weak self] drew in
      DispatchQueue.main.async {
        MainActor.assumeIsolated { self?.finished(drew, shown: shown) }
      }
    }
    if !sent { finished(false, shown: shown) }
  }

  func mtkView(_ view: MTKView, drawableSizeWillChange size: CGSize) {}

  private func finished(_ drew: Bool, shown: Int) {
    guard shown == showing, page != nil, state != .failed else { return }
    guard drew else {
      failures += 1
      if failures >= Self.failuresAllowed { fail() }
      return
    }
    failures = 0
    guard state != .showing else { return }
    cover.isHidden = true
    report(.showing)
    if frozen { update() }
  }

  private func fail() {
    leaveScreen()
    report(.failed)
  }

  private func report(_ next: State) {
    guard state != next else { return }
    state = next
    onState?(next)
  }
}
