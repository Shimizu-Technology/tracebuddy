@preconcurrency import AVFoundation
import ExpoModulesCore
import UIKit

/// The ordinary camera preview and guide-free Snap on iOS, without ARKit. It runs only while the screen wants
/// it (`active`), it is in a window and the app is active, and only with a grant from the camera coordinator.
/// Every change reports a state with the screen's current `releaseKey`. For a switch to Stick to paper the key
/// is the handoff intent that Start or Try again opened natively (TraceBuddyHandoffAuthority); otherwise it is
/// a number that matches no intent. A "stopped" carries the intent as its token only while the authority still
/// accepts this view's verified stop for it: an intent that the app's resigning ended stays dead, however late
/// the key arrives here. The state itself comes from TraceBuddyCameraReport.
@MainActor
final class TraceBuddyCameraView: ExpoView, TraceBuddyCameraClient, @unchecked Sendable {
  let onCameraState = EventDispatcher()
  /// Side fitting only: where the whole camera picture lies in this view.
  let onCameraFrame = EventDispatcher()
  /// Side fitting's upright page only: waiting, showing or failed.
  let onUprightState = EventDispatcher()
  /// Side fitting's page check only (#117): the rectangles one look saw, as numbers. Never a frame.
  let onPageSighting = EventDispatcher()
  /// Following the page (#119): each change of a run, as its number and a word. Never a frame.
  let onFollowState = EventDispatcher()

  private static let connectionCheckInterval: TimeInterval = 0.1
  private static let turnSettleInterval: TimeInterval = 0.6

  private let coordinator = TraceBuddyCameraCoordinator.shared
  private let authority = TraceBuddyHandoffAuthority.shared
  private let previewLayer = AVCaptureVideoPreviewLayer()
  private var facts = TraceBuddyCameraFacts()
  private var appActive = UIApplication.shared.applicationState == .active
  private var releaseKey = 0
  /// The generation this view asked for or holds.
  private var requested: Int?
  /// The generation that started (or is starting) the session.
  private var holding: Int?
  /// The session run this view shows (TraceBuddyRunCounter); session snapshots for any other run are stale.
  private var liveRun: Int?
  private var certificate = TraceBuddyStopCertificate()
  private var stopWitness = TraceBuddyStopWitness()
  private var probe = TraceBuddyConnectionProbe()
  private var lastPayload = ""
  // The private side fit (#114). On paper never sets these, and its preview keeps filling the view.
  private var fitsPicture = false
  private var holdsFocus = false
  private var loupeSpot: TraceBuddyLoupeSpot?
  private let loupe = TraceBuddyLoupe()
  private let upright = TraceBuddyUprightView(frame: .zero)
  private var uprightRecord: TraceBuddyUprightRecord?
  private var followRecord: TraceBuddyFollowRecord?
  /// The run asked for now: a change for any other says nothing.
  private var followSession: Int?
  private var frozen = false
  /// The look the screen asks for, or nil. The finder looks only while frames show, so resigning or going to the
  /// background stops it and lets go of its frame.
  private var findPage: Int?
  private var madeFinder: TraceBuddyPageFinder?
  /// Made the first time the side fit needs it. On paper's preview never asks for a look, so it never makes one.
  private var finder: TraceBuddyPageFinder {
    if let madeFinder { return madeFinder }
    let made = TraceBuddyPageFinder(queue: DispatchQueue(label: "com.shimizutechnology.tracebuddy.page.finder", qos: .userInitiated)) { [weak self] sighting in
      let payload: [String: Any] = ["request": sighting.request, "quads": sighting.quads, "turn": Self.name(of: sighting.turn), "ageMs": sighting.ageMs]
      DispatchQueue.main.async {
        MainActor.assumeIsolated {
          // A look stopped or replaced since says nothing.
          guard let self, self.lookingFor == sighting.request else { return }
          self.onPageSighting(payload)
        }
      }
    }
    madeFinder = made
    return made
  }
  private var lastFrame: [String: AnyHashable] = [:]
  private var watchesTurns = false
  private var previewing: NSKeyValueObservation?
  private let sessionObservers = TraceBuddyObservers()

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    TraceBuddyAppActivity.install()
    clipsToBounds = true
    backgroundColor = .black
    previewLayer.videoGravity = .resizeAspectFill
    previewLayer.isHidden = true
    layer.addSublayer(previewLayer)
    addSubview(upright)
    layer.addSublayer(loupe.container)
    upright.onState = { [weak self] state in self?.onUprightState(["state": state.rawValue]) }
    upright.onFollow = { [weak self] session, phase in
      guard let self, self.followSession == session else { return }
      var payload: [String: Any] = ["session": session, "state": phase.name]
      if case .lost(let why) = phase { payload["reason"] = why.rawValue }
      self.onFollowState(payload)
    }

    let center = NotificationCenter.default
    center.addObserver(self, selector: #selector(appWillResignActive), name: UIApplication.willResignActiveNotification, object: nil)
    center.addObserver(self, selector: #selector(appDidEnterBackground), name: UIApplication.didEnterBackgroundNotification, object: nil)
    center.addObserver(self, selector: #selector(appDidBecomeActive), name: UIApplication.didBecomeActiveNotification, object: nil)
    center.addObserver(self, selector: #selector(deviceTurned), name: UIDevice.orientationDidChangeNotification, object: nil)
    // Frames reached the preview layer, which may know its picture's shape only now. KVO names no thread.
    previewing = previewLayer.observe(\.isPreviewing) { [weak self] _, _ in
      Task { @MainActor [weak self] in self?.placeSideFit() }
    }
    let engine = coordinator.engine
    // AVFoundation posts these on its own threads. The engine samples the session on its queue, after any start
    // in progress, and delivers the snapshot on the main queue after that start's result.
    for (name, kind) in [(AVCaptureSession.wasInterruptedNotification, TraceBuddySessionSnapshot.Kind.interrupted),
                         (AVCaptureSession.interruptionEndedNotification, .interruptionEnded),
                         (AVCaptureSession.runtimeErrorNotification, .failed)] {
      sessionObservers.tokens.append(center.addObserver(forName: name, object: engine.session, queue: nil) { [weak self] _ in
        let view = self
        engine.observe(kind) { snapshot in MainActor.assumeIsolated { view?.sessionEvent(snapshot) } }
      })
    }
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    previewLayer.frame = bounds
    upright.frame = bounds
    CATransaction.commit()
    applyOrientation()
    placeSideFit()
    // A turn, or the connection that the session's configuration created after the first layout.
    if facts.running, !facts.revealed { reveal() }
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    if facts.latch == .preempted { facts.latch = nil }
    watchTurns()
    reconcile()
  }

  func setActive(_ value: Bool) {
    guard facts.active != value else { return }
    facts.active = value
    facts.latch = nil
    reconcile()
  }

  func setReleaseKey(_ key: Int) {
    guard releaseKey != key else { return }
    releaseKey = key
    // Try again after a failed stop: ask the coordinator to stop the stuck holder once more. Clearing the
    // failure certifies nothing: the retried release is still to come, so this reports "stopping".
    if facts.latch == .preempted { facts.latch = nil }
    if facts.blocked || facts.latch == .failed {
      facts.blocked = false
      facts.latch = nil
      coordinator.retry()
    }
    reconcile()
  }

  // MARK: Side fit

  /// The whole picture with bars instead of a cropped one that fills the view. Fixed for as long as the view is
  /// mounted: the loupe's frames are attached when the camera is granted, not when this changes.
  func setFraming(fit: Bool) {
    guard fitsPicture != fit else { return }
    fitsPicture = fit
    previewLayer.videoGravity = fit ? .resizeAspect : .resizeAspectFill
    watchTurns()
    placeSideFit()
    applyUpright()
  }

  func setHoldFocus(_ hold: Bool) {
    guard holdsFocus != hold else { return }
    holdsFocus = hold
    if let holding, facts.running { coordinator.engine.holdFocus(hold, scan: false, generation: holding) }
  }

  func setLoupe(_ spot: TraceBuddyLoupeSpot?) {
    guard loupeSpot != spot else { return }
    loupeSpot = spot
    placeSideFit()
  }

  /// The fitted page laid flat over the preview (#115), drawn from this session's own frames. Nil shows the preview.
  func setUpright(_ record: TraceBuddyUprightRecord?) {
    uprightRecord = record
    applyUpright()
  }

  /// Framing is a prop of its own and may arrive after this one: the page waits for it rather than being refused.
  private func applyUpright() {
    guard let record = uprightRecord, fitsPicture else {
      applyFollow(page: false)
      return upright.setPage(nil, turn: .portrait)
    }
    guard let page = record.page, let turn = Self.orientation(named: record.turn) else {
      applyFollow(page: false)
      return upright.refuse()
    }
    upright.setPage(page, turn: turn)
    applyFollow(page: true)
  }

  /// Follow the sheet (#119) on the upright page, or stop with nil. A record that can't be followed is a loss at once:
  /// the screen hears it, and never a Fish drawn from it.
  func setFollow(_ record: TraceBuddyFollowRecord?) {
    followRecord = record
    applyUpright()
  }

  /// Only with an upright page on the way: following draws its Fish in the page's own passes.
  private func applyFollow(page: Bool) {
    guard page, let record = followRecord else {
      followSession = nil
      return upright.setFollow(nil)
    }
    followSession = record.session
    guard let request = record.request else {
      upright.setFollow(nil)
      onFollowState(["session": record.session, "state": "lost", "reason": TraceBuddyFollowLoss.invalid.rawValue])
      return
    }
    upright.setFollow(request)
  }

  /// Look for the sheet (#117) under this request, or stop with nil.
  func setFindPage(_ request: Int?) {
    guard findPage != request else { return }
    findPage = request
    applyFindPage()
  }

  /// The look under way: only while this view's frames show.
  private var lookingFor: Int? { fitsPicture && facts.revealed ? findPage : nil }

  private func applyFindPage() {
    // Without a look there is nothing to start, and nothing to stop in a finder that was never made.
    let request = lookingFor
    guard request != nil || madeFinder != nil else { return }
    finder.look(request: request)
  }

  /// Pause: the picture on screen stays, angled or upright, while the session goes on. Not carried over to a later
  /// run, whose preview has shown nothing to keep; the screen ends Pause when it loses the camera.
  func setFrozen(_ value: Bool) {
    guard frozen != value else { return }
    frozen = value
    previewLayer.connection?.isEnabled = !value
    upright.setFrozen(value)
  }

  /// The preview layer's own answer for where its picture lies, so corners, loupe and guide share one mapping.
  /// Only while frames show: before that the layer doesn't know the picture's shape. If it still doesn't, the next
  /// frame asks again.
  private func placeSideFit() {
    guard fitsPicture, facts.revealed else {
      loupe.hide()
      return
    }
    let frame = previewLayer.layerRectConverted(fromMetadataOutputRect: CGRect(x: 0, y: 0, width: 1, height: 1))
    guard frame.width.isFinite, frame.height.isFinite, frame.minX.isFinite, frame.minY.isFinite, frame.width > 1, frame.height > 1 else {
      loupe.hide()
      placeAfterNextFrame()
      return
    }
    loupe.show(loupeSpot, picture: frame)
    let format = AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: .back)?.activeFormat
    let payload: [String: AnyHashable] = [
      "x": Double(frame.minX), "y": Double(frame.minY), "width": Double(frame.width), "height": Double(frame.height),
      "viewWidth": Double(bounds.width), "viewHeight": Double(bounds.height),
      "turn": turnName, "fieldOfView": Double(format?.videoFieldOfView ?? 0),
    ]
    guard payload != lastFrame else { return }
    lastFrame = payload
    onCameraFrame(payload)
  }

  private func placeAfterNextFrame() {
    loupe.afterNextFrame { [weak self] in
      MainActor.assumeIsolated { self?.placeSideFit() }
    }
  }

  /// A half turn keeps the view's size, so no layout follows it. Only side fitting needs to hear of one.
  private func watchTurns() {
    let watch = fitsPicture && window != nil
    guard watchesTurns != watch else { return }
    watchesTurns = watch
    if watch {
      UIDevice.current.beginGeneratingDeviceOrientationNotifications()
    } else {
      UIDevice.current.endGeneratingDeviceOrientationNotifications()
    }
  }

  /// The device reports its turn before the interface has finished following it, if it follows at all: look now and
  /// once more after the rotation.
  @objc private func deviceTurned() {
    guard watchesTurns else { return }
    followTurn()
    DispatchQueue.main.asyncAfter(deadline: .now() + Self.turnSettleInterval) { [weak self] in
      MainActor.assumeIsolated { self?.followTurn() }
    }
  }

  private func followTurn() {
    guard fitsPicture, facts.revealed, let connection = previewLayer.connection, connection.videoOrientation != videoOrientation else { return }
    applyOrientation()
    placeSideFit()
    placeAfterNextFrame()
  }

  private static func orientation(named turn: String) -> AVCaptureVideoOrientation? {
    switch turn {
    case "portrait": return .portrait
    case "portraitUpsideDown": return .portraitUpsideDown
    case "landscapeLeft": return .landscapeLeft
    case "landscapeRight": return .landscapeRight
    default: return nil
    }
  }

  private var turnName: String { Self.name(of: videoOrientation) }

  nonisolated private static func name(of turn: AVCaptureVideoOrientation) -> String {
    switch turn {
    case .landscapeLeft: return "landscapeLeft"
    case .landscapeRight: return "landscapeRight"
    case .portraitUpsideDown: return "portraitUpsideDown"
    default: return "portrait"
    }
  }

  // MARK: Wanting the camera

  private var wants: Bool { facts.active && window != nil && appActive && facts.latch == nil }

  private func reconcile() {
    if wants, requested == nil {
      facts.blocked = false
      stopWitness.cameraWanted()
      requested = coordinator.request(self)
    } else if !wants, let generation = requested {
      requested = nil
      // A start still waiting for the engine queue never runs.
      coordinator.engine.cancelStart(generation)
      conceal()
      // Holding (or granted and about to hear so): "stopped" waits for the coordinator's release to finish.
      if coordinator.isHolder(generation) { facts.releasing = true }
      coordinator.relinquish(generation)
    }
    noteStoppedIfIdle()
    emitState()
  }

  /// This view runs nothing and holds nothing in the coordinator, not even a stuck stop: its own session is
  /// verifiably stopped. Which intent may use that is the authority's decision when the state is reported.
  private func noteStoppedIfIdle() {
    guard requested == nil, holding == nil, !facts.releasing, facts.latch != .failed,
          !coordinator.holdsCamera(self) else { return }
    stopWitness.idle()
  }

  func cameraGranted(_ generation: Int) {
    // A grant for a request this view already gave back: its release follows.
    guard requested == generation, wants else { return }
    // The app resigned active (an alert, Control Center, the lock screen) after this request but before its
    // grant was delivered: don't start a session behind it. Give the grant back and ask again on return.
    guard Self.appIsActive, !facts.concealed else {
      facts.latch = .inactive
      reconcile()
      return
    }
    facts.blocked = false
    stopWitness.cameraWanted()
    holding = generation
    liveRun = nil
    probe.begin(run: nil)
    facts.running = false
    facts.interrupted = false
    previewLayer.session = coordinator.engine.session
    // The connection appears once the session is configured; reveal turns it before showing any frame.
    setNeedsLayout()
    emitState()
    // Frames for side fitting only; any other preview runs without them.
    coordinator.engine.prepareFrames(fitsPicture ? TraceBuddySideFitFrames(loupe: loupe, upright: upright.feed, finder: finder, session: coordinator.engine.session) : nil)
    // The engine claims this start right before startRunning, after configuration and a fresh permission
    // check; giving the grant back first (resign, leaving, another camera) cancels it.
    coordinator.engine.start(generation: generation) { [weak self] result in
      MainActor.assumeIsolated { self?.started(generation, result) }
    }
  }

  private func started(_ generation: Int, _ result: TraceBuddyCaptureStart) {
    guard holding == generation, requested == generation else { return }
    switch result {
    case .running(let run, let interrupted):
      liveRun = run
      probe.begin(run: run)
      facts.running = true
      facts.interrupted = interrupted
      if holdsFocus { coordinator.engine.holdFocus(true, scan: true, generation: generation) }
      reveal()
    case .noDevice:
      stopAsking(.noCamera)
    case .denied:
      stopAsking(.denied)
    case .failed:
      stopAsking(.failed)
    case .cancelled:
      // Revoked before it ran: whoever revoked it has already moved this view on.
      break
    }
    emitState()
  }

  /// Give the grant back and stay stopped until something changes.
  private func stopAsking(_ reason: TraceBuddyCameraLatch) {
    facts.latch = reason
    reconcile()
  }

  func cameraReleaseRequested(_ generation: Int, done: @escaping @MainActor (Bool) -> Void) {
    // Another camera asked while this one still wanted it. Don't ask back straight away, or two screens would
    // take the camera from each other forever: wait for the screen, the app or Try again to change something.
    if requested == generation {
      requested = nil
      facts.latch = .preempted
    }
    coordinator.engine.cancelStart(generation)
    if holding == generation { holding = nil }
    liveRun = nil
    probe.begin(run: nil)
    facts.running = false
    facts.releasing = true
    stopWitness.cameraWanted()
    hideFrames()
    previewLayer.session = nil
    emitState()
    coordinator.engine.stop { stopped in
      Task { @MainActor [weak self] in
        self?.released(stopped)
        done(stopped)
      }
    }
  }

  private func released(_ stopped: Bool) {
    facts.releasing = false
    // The session's own stop: the one fact that may open Stick to paper, if the app stayed in front.
    stopWitness.released(stopped: stopped)
    if !stopped { facts.latch = .failed }
    emitState()
  }

  func cameraBlocked() {
    guard let requested, coordinator.isWaiting(requested) else { return }
    facts.blocked = true
    emitState()
  }

  // MARK: Showing frames

  /// Show frames only for this view's live session, rechecking permission and app activity now
  /// (TraceBuddyPreviewGate), with the current orientation applied first. A connection that isn't there yet is
  /// looked for again a bounded number of times without forcing layout; then the camera reports a failure,
  /// which offers Try again.
  private func reveal() {
    let step = TraceBuddyPreviewGate.step(
      wanted: wants && holding != nil, running: facts.running, interrupted: facts.interrupted, concealed: facts.concealed,
      appActive: Self.appIsActive,
      authorized: AVCaptureDevice.authorizationStatus(for: .video) == .authorized,
      connected: previewLayer.connection != nil)
    switch step {
    case .hide:
      hideFrames()
    case .deny:
      conceal()
      stopAsking(.denied)
    case .waitForConnection:
      hideFrames()
      waitForConnection()
    case .orientThenShow:
      probe.connected()
      applyOrientation()
      previewLayer.isHidden = false
      facts.revealed = true
      upright.setVisible(true)
      applyFindPage()
      placeSideFit()
      // Until a frame has arrived the layer may answer nothing, or the shape from before it was turned.
      if fitsPicture { placeAfterNextFrame() }
    }
    emitState()
  }

  /// One look per run at a time, a bounded number per run (TraceBuddyConnectionProbe): a look left over from an
  /// earlier run neither blocks this run's look nor clears it.
  private func waitForConnection() {
    switch probe.needConnection() {
    case .pending:
      return
    case .giveUp:
      conceal()
      stopAsking(.failed)
    case .schedule(let id):
      DispatchQueue.main.asyncAfter(deadline: .now() + Self.connectionCheckInterval) { [weak self] in
        MainActor.assumeIsolated {
          guard let self, self.probe.fired(id), self.facts.running, !self.facts.revealed else { return }
          self.reveal()
        }
      }
    }
  }

  private func applyOrientation() {
    guard let connection = previewLayer.connection, connection.isVideoOrientationSupported else { return }
    connection.videoOrientation = videoOrientation
    if fitsPicture { coordinator.engine.orientFrames(videoOrientation) }
  }

  private func hideFrames() {
    previewLayer.isHidden = true
    facts.revealed = false
    loupe.hide()
    upright.setVisible(false)
    applyFindPage()
  }

  /// Hide the frames and make any still in flight stale.
  private func conceal() {
    hideFrames()
    coordinator.engine.revokeStills()
  }

  @objc private func appWillResignActive() {
    // A system alert, Control Center or the app switcher: hide the frames, and no earlier stop opens Stick to
    // paper any more, even if the app is active again before the screen hears of this. A session not yet
    // running gives its grant back; a running one is concealed and released on backgrounding.
    facts.concealed = true
    stopWitness.cameraWanted()
    authority.resignedActive()
    conceal()
    if requested != nil, !facts.running {
      facts.latch = .inactive
      reconcile()
    }
    emitState()
  }

  @objc private func appDidEnterBackground() {
    appActive = false
    reconcile()
  }

  @objc private func appDidBecomeActive() {
    authority.becameActive()
    appActive = true
    facts.concealed = false
    // Permission may have changed in Settings: a denied latch asks again, and the grant rechecks permission.
    if facts.latch == .denied || facts.latch == .preempted || facts.latch == .inactive { facts.latch = nil }
    reveal()
    reconcile()
  }

  /// The session's latest state for this view's live run, delivered after that run's start result.
  private func sessionEvent(_ snapshot: TraceBuddySessionSnapshot) {
    guard holding != nil else { return }
    switch TraceBuddySessionAction.of(snapshot, liveRun: liveRun) {
    case .ignore:
      return
    case .conceal:
      facts.interrupted = true
      conceal()
      emitState()
    case .reveal:
      facts.interrupted = false
      reveal()
    case .fail:
      conceal()
      stopAsking(.failed)
    }
  }

  // MARK: Snap

  private var showingLiveFrames: Bool {
    holding != nil && facts.running && facts.revealed && !facts.interrupted && !facts.concealed && wants && Self.appIsActive
  }

  func takePhoto(quality: Double, promise: Promise) {
    guard let generation = holding, showingLiveFrames else {
      promise.reject("ERR_CAMERA_NOT_READY", "The camera is not ready")
      return
    }
    // Keep the original revision through file encoding and the final hop back to the main actor.
    let runs = coordinator.engine.runs
    let revision = runs.stillRevision
    coordinator.engine.capture(generation: generation, revision: revision, quality: quality, orientation: videoOrientation) { result in
      Task { @MainActor [weak self] in
        switch result {
        case .success(let shot):
          // Still this view's live camera on screen? Otherwise the photo is deleted, never handed over.
          guard let self, self.holding == generation, self.showingLiveFrames, revision == runs.stillRevision else {
            TraceBuddyCaptureEngine.discard(shot.uri)
            promise.reject("ERR_CAMERA_STALE", "The photo was cancelled")
            return
          }
          promise.resolve(["uri": shot.uri, "width": shot.width, "height": shot.height])
        case .failure(let error):
          promise.reject(error == .stale ? "ERR_CAMERA_STALE" : "ERR_CAMERA_CAPTURE", "The photo didn’t work")
        }
      }
    }
  }

  /// The grown-up paper review's one still (#128): into TraceBuddyPaperReviewStore's memory for `requestId`, never a
  /// file. JavaScript hears only the request and the size. A still that is late for its request is zeroed.
  func capturePaper(requestId: String, promise: Promise) {
    let store = TraceBuddyPaperReviewStore.shared
    guard let generation = holding, showingLiveFrames, let pending = store.expectStill(requestId, from: .camera) else {
      promise.reject("ERR_CAMERA_NOT_READY", "The camera is not ready")
      return
    }
    let runs = coordinator.engine.runs
    let revision = runs.stillRevision
    coordinator.engine.captureFrame(generation: generation, revision: revision, orientation: videoOrientation, pending: pending) { result in
      Task { @MainActor [weak self] in
        switch result {
        case .success(let pending):
          guard let self, self.holding == generation, self.showingLiveFrames, revision == runs.stillRevision,
                let pixels = store.deposit(requestId, from: .camera, still: pending) else {
            pending.revoke()
            promise.reject("ERR_CAMERA_STALE", "The photo was cancelled")
            return
          }
          promise.resolve(TraceBuddyPaperBridge.capture(id: requestId, width: pixels.width, height: pixels.height))
        case .failure(let error):
          promise.reject(error == .stale ? "ERR_CAMERA_STALE" : "ERR_CAMERA_CAPTURE", "The photo didn’t work")
        }
      }
    }
  }

  // MARK: State

  private func emitState() {
    facts.requested = requested != nil
    facts.holding = holding != nil
    facts.verifiedStopped = stopWitness.verified
    let state = TraceBuddyCameraReport.state(facts)
    let token = currentToken(stopped: state == "stopped")
    let payload = "\(state)|\(releaseKey)|\(token.map(String.init) ?? "")"
    guard payload != lastPayload else { return }
    lastPayload = payload
    var event: [String: Any] = ["state": state, "releaseKey": releaseKey, "foreground": Self.appIsActive]
    if let token { event["releaseToken"] = token }
    onCameraState(event)
  }

  /// The intent this release key names, while the authority accepts this view's verified stop for it.
  private func currentToken(stopped: Bool) -> Int? {
    certificate.token(stopped: stopped, presentable: window != nil && Self.appIsActive && !facts.concealed,
                      key: releaseKey, authority: authority)
  }

  private static var appIsActive: Bool { UIApplication.shared.applicationState == .active }

  private var videoOrientation: AVCaptureVideoOrientation {
    switch window?.windowScene?.interfaceOrientation ?? .portrait {
    case .landscapeLeft: return .landscapeLeft
    case .landscapeRight: return .landscapeRight
    case .portraitUpsideDown: return .portraitUpsideDown
    default: return .portrait
    }
  }
}

/// Keeps TraceBuddyHandoffAuthority's view of the app's activity, whichever camera views exist. Installed on
/// the main thread by the first camera view or AR grant; the notifications are posted on the main thread and
/// handled synchronously, before anything else there.
@MainActor
enum TraceBuddyAppActivity {
  private static var installed = false

  static func install() {
    guard !installed else { return }
    installed = true
    let authority = TraceBuddyHandoffAuthority.shared
    if UIApplication.shared.applicationState == .active { authority.becameActive() }
    let center = NotificationCenter.default
    center.addObserver(forName: UIApplication.willResignActiveNotification, object: nil, queue: nil) { _ in authority.resignedActive() }
    center.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: nil) { _ in authority.becameActive() }
  }
}

/// Block observers for the session's notifications, removed when the view goes.
final class TraceBuddyObservers: @unchecked Sendable {
  var tokens: [NSObjectProtocol] = []
  deinit { tokens.forEach(NotificationCenter.default.removeObserver) }
}
