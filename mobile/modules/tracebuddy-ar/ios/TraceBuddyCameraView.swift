@preconcurrency import AVFoundation
import ExpoModulesCore
import UIKit

/// The ordinary camera preview and guide-free Snap on iOS, without ARKit. It runs only while the screen wants
/// it (`active`), it is in a window and the app is active, and only with a grant from the camera coordinator.
/// Every change reports a state with the screen's current `releaseKey`: the screen's number for one attempt to
/// stop this camera for Stick to paper (Try again is a new number), so it can tell which attempt a "stopped" or
/// a failed stop answers. A "stopped" carries a one-use token from TraceBuddyReleaseAuthority, issued only for
/// this view's verified stop while the app is active and revoked the moment the app resigns active; the screen
/// consumes it right before it opens Stick to paper. The state itself comes from TraceBuddyCameraReport.
@MainActor
final class TraceBuddyCameraView: ExpoView, TraceBuddyCameraClient, @unchecked Sendable {
  let onCameraState = EventDispatcher()

  private static let connectionChecks = 20
  private static let connectionCheckInterval: TimeInterval = 0.1

  private let coordinator = TraceBuddyCameraCoordinator.shared
  private let authority = TraceBuddyReleaseAuthority.shared
  private let previewLayer = AVCaptureVideoPreviewLayer()
  private var facts = TraceBuddyCameraFacts()
  private var appActive = UIApplication.shared.applicationState == .active
  private var releaseKey = 0
  /// The generation this view asked for or holds.
  private var requested: Int?
  /// The generation that started (or is starting) the session.
  private var holding: Int?
  /// The session run this view shows (TraceBuddyRunCounter); session notifications for any other run are stale.
  private var liveRun: Int?
  private var releaseToken: (token: Int, key: Int)?
  private var stopWitness = TraceBuddyStopWitness()
  private var connectionWaits = 0
  private var connectionCheckPending = false
  private var lastPayload = ""
  private let sessionObservers = TraceBuddyObservers()

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    clipsToBounds = true
    backgroundColor = .black
    previewLayer.videoGravity = .resizeAspectFill
    previewLayer.isHidden = true
    layer.addSublayer(previewLayer)

    let center = NotificationCenter.default
    center.addObserver(self, selector: #selector(appWillResignActive), name: UIApplication.willResignActiveNotification, object: nil)
    center.addObserver(self, selector: #selector(appDidEnterBackground), name: UIApplication.didEnterBackgroundNotification, object: nil)
    center.addObserver(self, selector: #selector(appDidBecomeActive), name: UIApplication.didBecomeActiveNotification, object: nil)
    let engine = coordinator.engine
    // AVFoundation posts these on its own threads. Each is tagged with the session run current on arrival and
    // handled on the main actor in order, so it can't race the view or touch a newer session.
    for (name, event) in [(AVCaptureSession.wasInterruptedNotification, SessionEvent.interrupted),
                          (AVCaptureSession.interruptionEndedNotification, .interruptionEnded),
                          (AVCaptureSession.runtimeErrorNotification, .failed)] {
      sessionObservers.tokens.append(center.addObserver(forName: name, object: engine.session, queue: nil) { [weak self] _ in
        let run = engine.runs.current
        DispatchQueue.main.async { MainActor.assumeIsolated { self?.sessionEvent(event, run: run) } }
      })
    }
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    previewLayer.frame = bounds
    CATransaction.commit()
    applyOrientation()
    // A turn, or the connection that the session's configuration created after the first layout.
    if facts.running, !facts.revealed { reveal() }
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    if facts.latch == .preempted { facts.latch = nil }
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
    stopWitness.newAttempt()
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

  // MARK: Wanting the camera

  private var wants: Bool { facts.active && window != nil && appActive && facts.latch == nil }

  private func reconcile() {
    if wants, requested == nil {
      facts.blocked = false
      stopWitness.cameraWanted()
      requested = coordinator.request(self)
    } else if !wants, let generation = requested {
      requested = nil
      conceal()
      // Holding (or granted and about to hear so): "stopped" waits for the coordinator's release to finish.
      if coordinator.isHolder(generation) { facts.releasing = true }
      coordinator.relinquish(generation)
    }
    noteStoppedIfIdle()
    emitState()
  }

  /// This view runs nothing and holds nothing in the coordinator, not even a stuck stop: its own session is
  /// verifiably stopped, if the app has stayed active since the screen's current attempt began.
  private func noteStoppedIfIdle() {
    guard requested == nil, holding == nil, !facts.releasing, facts.latch != .failed,
          !coordinator.holdsCamera(self) else { return }
    stopWitness.idle(appActive: Self.appIsActive && !facts.concealed)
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
    facts.running = false
    facts.interrupted = false
    connectionWaits = 0
    previewLayer.session = coordinator.engine.session
    // The connection appears once the session is configured; reveal turns it before showing any frame.
    setNeedsLayout()
    emitState()
    coordinator.engine.start(generation: generation) { result in
      Task { @MainActor [weak self] in self?.started(generation, result) }
    }
  }

  private func started(_ generation: Int, _ result: TraceBuddyCaptureStart) {
    guard holding == generation, requested == generation else { return }
    switch result {
    case .running(let run, let interrupted):
      liveRun = run
      facts.running = true
      facts.interrupted = interrupted
      reveal()
    case .noDevice:
      stopAsking(.noCamera)
    case .denied:
      stopAsking(.denied)
    case .failed:
      stopAsking(.failed)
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
    if holding == generation { holding = nil }
    liveRun = nil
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
    stopWitness.released(stopped: stopped, appActive: Self.appIsActive && !facts.concealed)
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
      connectionWaits = 0
      applyOrientation()
      previewLayer.isHidden = false
      facts.revealed = true
    }
    emitState()
  }

  private func waitForConnection() {
    guard !connectionCheckPending else { return }
    guard connectionWaits < Self.connectionChecks else {
      connectionWaits = 0
      conceal()
      stopAsking(.failed)
      return
    }
    connectionWaits += 1
    connectionCheckPending = true
    let run = liveRun
    DispatchQueue.main.asyncAfter(deadline: .now() + Self.connectionCheckInterval) { [weak self] in
      MainActor.assumeIsolated {
        guard let self else { return }
        self.connectionCheckPending = false
        guard self.facts.running, !self.facts.revealed, self.liveRun == run else { return }
        self.reveal()
      }
    }
  }

  private func applyOrientation() {
    guard let connection = previewLayer.connection, connection.isVideoOrientationSupported else { return }
    connection.videoOrientation = videoOrientation
  }

  private func hideFrames() {
    previewLayer.isHidden = true
    facts.revealed = false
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
    stopWitness.resignActive()
    authority.revokeAll()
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
    appActive = true
    facts.concealed = false
    // Permission may have changed in Settings: a denied latch asks again, and the grant rechecks permission.
    if facts.latch == .denied || facts.latch == .preempted || facts.latch == .inactive { facts.latch = nil }
    reveal()
    reconcile()
  }

  private enum SessionEvent { case interrupted, interruptionEnded, failed }

  private func sessionEvent(_ event: SessionEvent, run: Int) {
    guard holding != nil, TraceBuddyRunCounter.applies(run, to: liveRun) else { return }
    switch event {
    case .interrupted:
      facts.interrupted = true
      conceal()
      emitState()
    case .interruptionEnded:
      facts.interrupted = false
      reveal()
    case .failed:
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
    coordinator.engine.capture(generation: generation, quality: quality, orientation: videoOrientation) { result in
      Task { @MainActor [weak self] in
        switch result {
        case .success(let shot):
          // Still this view's live camera on screen? Otherwise the photo is deleted, never handed over.
          guard let self, self.holding == generation, self.showingLiveFrames else {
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

  /// The token for this release key's verified stop, issued while the app is active; any other state revokes it.
  private func currentToken(stopped: Bool) -> Int? {
    guard stopped, window != nil, Self.appIsActive, !facts.concealed else {
      if let current = releaseToken { authority.revoke(current.token) }
      releaseToken = nil
      return nil
    }
    if let current = releaseToken, current.key == releaseKey { return current.token }
    if let current = releaseToken { authority.revoke(current.token) }
    let token = authority.certify()
    releaseToken = (token, releaseKey)
    return token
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

/// Block observers for the session's notifications, removed when the view goes.
final class TraceBuddyObservers: @unchecked Sendable {
  var tokens: [NSObjectProtocol] = []
  deinit { tokens.forEach(NotificationCenter.default.removeObserver) }
}
