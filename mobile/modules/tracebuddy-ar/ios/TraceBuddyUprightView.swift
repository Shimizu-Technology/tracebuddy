@preconcurrency import AVFoundation
import Metal
import QuartzCore
import UIKit

/// The side fit's frames: the session has one frame output, and the loupe, the upright page and the page finder (#117)
/// all draw from it.
final class TraceBuddySideFitFrames: NSObject, AVCaptureVideoDataOutputSampleBufferDelegate, @unchecked Sendable {
  let loupe: TraceBuddyLoupe
  let upright: TraceBuddyUprightFeed
  let finder: TraceBuddyPageFinder
  /// The session whose synchronization clock stamps these frames: following converts the stamps to the host clock the
  /// screen uses (#119 review). Only its clock is read.
  private let session: TraceBuddyHeld<AVCaptureSession>

  init(loupe: TraceBuddyLoupe, upright: TraceBuddyUprightFeed, finder: TraceBuddyPageFinder, session: AVCaptureSession) {
    self.loupe = loupe
    self.upright = upright
    self.finder = finder
    self.session = TraceBuddyHeld(session)
  }

  func captureOutput(_ output: AVCaptureOutput, didOutput sampleBuffer: CMSampleBuffer, from connection: AVCaptureConnection) {
    // The loupe takes the frame last: the turn is read from the connection first, so a reconfiguration during the
    // loupe's work can't tag this frame with a later turn (#182).
    defer { loupe.frame(sampleBuffer) }
    upright.offer(sampleBuffer, turn: connection.videoOrientation, clock: session.value.synchronizationClock)
    finder.offer(sampleBuffer, turn: connection.videoOrientation)
  }
}

/// The layer's next drawable, asked for on the render queue. CAMetalLayer hands out drawables on any thread.
final class TraceBuddyLayerTarget: TraceBuddyUprightTarget, @unchecked Sendable {
  private let layer: CAMetalLayer

  init(layer: CAMetalLayer) {
    self.layer = layer
  }

  func nextTarget() -> TraceBuddyUprightTargetTexture? {
    guard let drawable = layer.nextDrawable() else { return nil }
    return TraceBuddyUprightTargetTexture(texture: drawable.texture, drawable: drawable)
  }
}

/// A view whose layer the render queue draws into.
private final class TraceBuddyMetalSurface: UIView {
  override class var layerClass: AnyClass { CAMetalLayer.self }
  // The layer is always this class's own (layerClass).
  // swiftlint:disable:next force_cast
  var metalLayer: CAMetalLayer { layer as! CAMetalLayer }
}

/// The page laid flat over a black ground that hides the preview (#115). It opens no camera: it draws frames the
/// coordinator's session already delivers. Every frame is drawn on the pipeline's own queue; this view, on the main
/// thread, only places the page and reports what happened (#115 review).
@MainActor
final class TraceBuddyUprightView: UIView {
  enum State: String { case waiting, showing, failed }

  /// The state for the page that is asked for now. Never called while none is.
  var onState: ((State) -> Void)?
  /// Following the page (#119): each change for the run it names.
  var onFollow: ((Int, TraceBuddyFollowPhase) -> Void)?
  var feed: TraceBuddyUprightFeed { pipeline.feed }

  private static let watchInterval: TimeInterval = 0.5
  private let surface: TraceBuddyMetalSurface
  private let pipeline: TraceBuddyUprightPipeline
  /// Over the page until its first frame is drawn, so nothing from an earlier one flashes by, and while a followed Fish
  /// that had to go hasn't been replaced on the screen (#119 review).
  private let cover = UIView()
  /// Over the page while the pipeline asks for it to be covered: the last page the screen showed without the Fish, so
  /// the Fish goes on the next refresh without waiting for a drawable, and the page never flashes black when there is
  /// one (#218 review). The black cover is used only when there isn't.
  private let still = UIImageView()
  /// The first frame of this showing is on the screen.
  private var uncovered = false
  /// The pipeline asks for the page to be covered.
  private var veiled = false
  /// The showing and turn the page on `still` belongs to: a page for any other is never shown (#218 review).
  private var stillOwner: TraceBuddyDisplayOwner?
  private var page: TraceBuddyUprightPage?
  private var turn = AVCaptureVideoOrientation.portrait
  private var built = false
  private var building = false
  private var visible = false
  private var frozen = false
  private var live = false
  private var watching = false
  private var state: State?
  /// Bumped whenever the page leaves the screen: a pass that ends afterwards says nothing about the next one.
  private var showing = 0

  override init(frame: CGRect) {
    let surface = TraceBuddyMetalSurface()
    let layer = surface.metalLayer
    layer.pixelFormat = TraceBuddyUprightRenderer.pixelFormat
    layer.framebufferOnly = true
    layer.isOpaque = true
    let queue = DispatchQueue(label: "com.shimizutechnology.tracebuddy.upright.render", qos: .userInteractive)
    // A box, because the pipeline exists before this view does.
    let relay = TraceBuddyEventRelay()
    self.surface = surface
    pipeline = TraceBuddyUprightPipeline(target: TraceBuddyLayerTarget(layer: layer), queue: queue) { event in relay.send(event) }
    super.init(frame: frame)
    relay.view = self
    isUserInteractionEnabled = false
    isHidden = true
    backgroundColor = .black
    surface.backgroundColor = .black
    addSubview(surface)
    still.contentMode = .scaleToFill
    still.isHidden = true
    addSubview(still)
    cover.backgroundColor = .black
    cover.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    addSubview(cover)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    // A followed pass is expected on the screen's next refresh (#119).
    let rate = Double(max(1, window?.screen.maximumFramesPerSecond ?? 60))
    pipeline.setRefresh(nanoseconds: UInt64(1e9 / rate))
    place()
  }

  /// Follow the sheet as it moves (#119), or stop with nil. The Fish is then drawn here, in each frame's own pass.
  func setFollow(_ request: TraceBuddyFollowRequest?) {
    pipeline.follow(request)
  }

  /// The page to show, or nil for the preview. A failed page is tried again only after nil.
  func setPage(_ next: TraceBuddyUprightPage?, turn: AVCaptureVideoOrientation) {
    guard let next else {
      page = nil
      // Not "waiting": nothing is asked for any more.
      state = nil
      leaveScreen()
      return
    }
    let moved = page != next
    page = next
    self.turn = turn
    place()
    if state == nil { report(.waiting) }
    update()
    // A new place or shape clears the layer: draw the kept frame there now, above all while paused (#115 review).
    if moved, !isHidden, built { pipeline.redraw() }
  }

  /// The asked-for page can't be one.
  func refuse() {
    page = nil
    leaveScreen()
    report(.failed)
  }

  /// Whether the camera's frames may be on screen at all (TraceBuddyPreviewGate). False when the app is leaving, so
  /// no pass is committed after it.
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

  private func place() {
    guard let page else { return }
    let scale = window?.screen.scale ?? max(traitCollection.displayScale, 1)
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    surface.frame = page.rect
    still.frame = page.rect
    surface.metalLayer.contentsScale = scale
    surface.metalLayer.drawableSize = CGSize(width: (page.rect.width * scale).rounded(), height: (page.rect.height * scale).rounded())
    CATransaction.commit()
  }

  private func update() {
    guard let page, visible, state != .failed else {
      // The camera's frames went away under a page still asked for: it waits for them again.
      if state == .showing { report(.waiting) }
      return leaveScreen()
    }
    isHidden = false
    guard built else { return build() }
    pipeline.show(page, turn: turn, ticket: showing)
    if frozen {
      // Paused: never a new frame. The kept one is drawn if the page left and came back.
      live = false
      feed.close()
      if state != .showing { pipeline.redraw() }
    } else {
      if !live { pipeline.markAlive() }
      live = true
      feed.open(for: turn)
    }
    watch()
  }

  private func leaveScreen(failing: Bool = false) {
    showing += 1
    live = false
    // Kept while paused, for the page coming back; let go once the camera's frames are gone, and when no page is asked
    // for or it failed (#182).
    pipeline.close(keepLast: traceBuddyUprightKeepsLast(frozen: frozen, visible: visible, page: page != nil, failed: failing || state == .failed))
    isHidden = true
    uncovered = false
    applyCover()
  }

  private func applyCover() {
    // The cover's picture is let go with the cover: nothing the processor can read outlives it here (#218 review).
    if !veiled { still.image = nil }
    let layers = traceBuddyCoverLayers(uncovered: uncovered, veiled: veiled, picture: still.image != nil)
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    still.isHidden = !layers.page
    cover.isHidden = !layers.black
    CATransaction.commit()
  }

  private func build() {
    guard !building else { return }
    building = true
    guard let device = MTLCreateSystemDefaultDevice() else { return finishedBuilding(false) }
    surface.metalLayer.device = device
    pipeline.build(device: device) { [weak self] ok in
      DispatchQueue.main.async {
        MainActor.assumeIsolated { self?.finishedBuilding(ok) }
      }
    }
  }

  private func finishedBuilding(_ ok: Bool) {
    building = false
    guard ok else {
      if page != nil { fail() }
      return
    }
    built = true
    update()
  }

  fileprivate func handle(_ event: TraceBuddyUprightEvent) {
    switch event {
    case .shown(let ticket):
      guard ticket == showing, page != nil, state != .failed, !isHidden else { return }
      uncovered = true
      applyCover()
      report(.showing)
      watch()
    case .failed(let ticket):
      guard ticket == showing, page != nil, state != .failed else { return }
      fail()
    case .follow(let session, let phase):
      onFollow?(session, phase)
    case .veil:
      // The event only says the cover changed: what to show is read now, with the showing and turn it belongs to, so an
      // event that arrives after a turn or a new showing can't put up an old cover or an old page. Sent again while
      // the cover is up when a page to show becomes available: black gives way to it (#218 review).
      let now = pipeline.coverState()
      let fresh = now.picture.map { UIImage(cgImage: $0, scale: surface.metalLayer.contentsScale, orientation: .up) }
      let next = traceBuddyCoverUpdate(held: (owner: stillOwner, picture: still.image),
                                       now: (covered: now.covered, picture: fresh, owner: now.owner))
      veiled = next.veiled
      stillOwner = next.owner
      still.image = next.picture
      applyCover()
    }
  }

  /// A live page that stops reaching the screen (no drawable, a stuck GPU) is given up, so Angled shows instead.
  private func watch() {
    guard !watching, state == .showing, live, !isHidden else { return }
    watching = true
    DispatchQueue.main.asyncAfter(deadline: .now() + Self.watchInterval) { [weak self] in
      MainActor.assumeIsolated {
        guard let self else { return }
        self.watching = false
        guard self.state == .showing, self.live, !self.isHidden else { return }
        if self.pipeline.stalled() { return self.fail() }
        self.watch()
      }
    }
  }

  private func fail() {
    leaveScreen(failing: true)
    report(.failed)
  }

  private func report(_ next: State) {
    guard state != next else { return }
    state = next
    onState?(next)
  }
}

/// Takes the pipeline's events to the view on the main thread.
private final class TraceBuddyEventRelay: @unchecked Sendable {
  private let lock = NSLock()
  private weak var target: TraceBuddyUprightView?

  @MainActor var view: TraceBuddyUprightView? {
    get { lock.withLock { target } }
    set { lock.withLock { target = newValue } }
  }

  func send(_ event: TraceBuddyUprightEvent) {
    let view = lock.withLock { target }
    DispatchQueue.main.async {
      MainActor.assumeIsolated { view?.handle(event) }
    }
  }
}
