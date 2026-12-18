@preconcurrency import AVFoundation
import ExpoModulesCore
import UIKit

/// The ordinary camera preview and guide-free Snap on iOS, without ARKit. It runs only while the screen wants
/// it (`active`), it is in a window and the app is active, and only with a grant from the camera coordinator.
/// Every change reports a state with the screen's current `releaseKey`: the screen's number for one attempt to
/// stop this camera for Stick to paper (Try again is a new number), so it can tell which attempt a "stopped" or
/// a failed stop answers.
@MainActor
final class TraceBuddyCameraView: ExpoView, TraceBuddyCameraClient, @unchecked Sendable {
  let onCameraState = EventDispatcher()

  private let coordinator = TraceBuddyCameraCoordinator.shared
  private let previewLayer = AVCaptureVideoPreviewLayer()
  private var active = false
  private var appActive = UIApplication.shared.applicationState == .active
  private var releaseKey = 0
  /// The generation this view asked for or holds.
  private var requested: Int?
  /// The generation that started (or is starting) the session.
  private var holding: Int?
  private var releasing = false
  private var running = false
  private var concealed = false
  private var interrupted = false
  /// Why this view stopped asking; cleared when the screen, the app or Try again changes something.
  private var latch: String?
  private var blocked = false
  private var lastPayload = ""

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
    let session = coordinator.engine.session
    center.addObserver(self, selector: #selector(sessionInterrupted), name: AVCaptureSession.wasInterruptedNotification, object: session)
    center.addObserver(self, selector: #selector(sessionInterruptionEnded), name: AVCaptureSession.interruptionEndedNotification, object: session)
    center.addObserver(self, selector: #selector(sessionFailed), name: AVCaptureSession.runtimeErrorNotification, object: session)
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    previewLayer.frame = bounds
    CATransaction.commit()
    applyOrientation()
    // A turn, or the connection that the session's configuration created after the first layout.
    if running, previewLayer.isHidden { reveal() }
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    if latch == "preempted" { latch = nil }
    reconcile()
  }

  func setActive(_ value: Bool) {
    guard active != value else { return }
    active = value
    latch = nil
    reconcile()
  }

  func setReleaseKey(_ key: Int) {
    guard releaseKey != key else { return }
    releaseKey = key
    // Try again after a failed stop: ask the coordinator to stop the stuck holder once more.
    if latch == "preempted" { latch = nil }
    if blocked || latch == "failed" {
      blocked = false
      latch = nil
      coordinator.retry()
    }
    reconcile()
  }

  // MARK: Wanting the camera

  private var wants: Bool { active && window != nil && appActive && latch == nil }

  private func reconcile() {
    if wants, requested == nil {
      blocked = false
      requested = coordinator.request(self)
    } else if !wants, let generation = requested {
      requested = nil
      conceal()
      // Holding (or granted and about to hear so): "stopped" waits for the coordinator's release to finish.
      if coordinator.isHolder(generation) { releasing = true }
      coordinator.relinquish(generation)
    }
    emitState()
  }

  func cameraGranted(_ generation: Int) {
    // A grant for a request this view already gave back: its release follows.
    guard requested == generation, wants else { return }
    blocked = false
    holding = generation
    running = false
    interrupted = false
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
    case .running:
      running = true
      reveal()
    case .noDevice:
      stopAsking("none")
    case .denied:
      stopAsking("denied")
    case .failed:
      stopAsking("failed")
    }
    emitState()
  }

  /// Give the grant back and stay stopped until something changes.
  private func stopAsking(_ reason: String) {
    latch = reason
    reconcile()
  }

  func cameraReleaseRequested(_ generation: Int, done: @escaping @MainActor (Bool) -> Void) {
    // Another camera asked while this one still wanted it. Don't ask back straight away, or two screens would
    // take the camera from each other forever: wait for the screen, the app or Try again to change something.
    if requested == generation {
      requested = nil
      latch = "preempted"
    }
    if holding == generation { holding = nil }
    running = false
    releasing = true
    previewLayer.isHidden = true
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
    releasing = false
    if !stopped { latch = "failed" }
    emitState()
  }

  func cameraBlocked() {
    guard let requested, coordinator.isWaiting(requested) else { return }
    blocked = true
    emitState()
  }

  // MARK: Showing frames

  /// Show frames only for this view's live session, rechecking permission and app activity now
  /// (TraceBuddyPreviewGate), with the current orientation applied first.
  private func reveal() {
    let step = TraceBuddyPreviewGate.step(
      wanted: wants && holding != nil, running: running, interrupted: interrupted, concealed: concealed,
      appActive: UIApplication.shared.applicationState == .active,
      authorized: AVCaptureDevice.authorizationStatus(for: .video) == .authorized,
      connected: previewLayer.connection != nil)
    switch step {
    case .hide:
      previewLayer.isHidden = true
    case .deny:
      conceal()
      stopAsking("denied")
    case .orientThenShow:
      applyOrientation()
      previewLayer.isHidden = false
    }
  }

  private func applyOrientation() {
    guard let connection = previewLayer.connection, connection.isVideoOrientationSupported else { return }
    connection.videoOrientation = videoOrientation
  }

  /// Hide the frames and make any still in flight stale.
  private func conceal() {
    previewLayer.isHidden = true
    coordinator.engine.revokeStills()
  }

  @objc private func appWillResignActive() {
    // A system alert, Control Center or the app switcher: hide the frames. Backgrounding releases the camera.
    concealed = true
    conceal()
    emitState()
  }

  @objc private func appDidEnterBackground() {
    appActive = false
    reconcile()
  }

  @objc private func appDidBecomeActive() {
    appActive = true
    concealed = false
    // Permission may have changed in Settings: a denied latch asks again, and the grant rechecks permission.
    if latch == "denied" || latch == "preempted" { latch = nil }
    reveal()
    reconcile()
  }

  @objc private func sessionInterrupted() {
    guard holding != nil else { return }
    interrupted = true
    conceal()
    emitState()
  }

  @objc private func sessionInterruptionEnded() {
    guard holding != nil else { return }
    interrupted = false
    reveal()
    emitState()
  }

  @objc private func sessionFailed() {
    guard holding != nil else { return }
    conceal()
    stopAsking("failed")
  }

  // MARK: Snap

  func takePhoto(quality: Double, promise: Promise) {
    guard let generation = holding, running, !interrupted, !concealed, wants, TraceBuddyCameraView.appIsActive else {
      promise.reject("ERR_CAMERA_NOT_READY", "The camera is not ready")
      return
    }
    coordinator.engine.capture(generation: generation, quality: quality, orientation: videoOrientation) { result in
      Task { @MainActor [weak self] in
        switch result {
        case .success(let shot):
          // Still this view's live camera on screen? Otherwise the photo is deleted, never handed over.
          guard let self, self.holding == generation, self.running, !self.concealed, !self.interrupted, self.wants,
                TraceBuddyCameraView.appIsActive else {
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

  private var stateName: String {
    if latch == "none" { return "none" }
    if latch == "denied" { return "denied" }
    if latch == "failed" { return "failed" }
    if releasing { return "stopping" }
    if latch == "preempted" { return "blocked" }
    if !active || requested == nil { return "stopped" }
    if blocked { return "blocked" }
    if holding == nil { return "waiting" }
    if !running { return "starting" }
    if interrupted || concealed { return "interrupted" }
    return "live"
  }

  private func emitState() {
    let state = stateName
    let payload = "\(state)|\(releaseKey)"
    guard payload != lastPayload else { return }
    lastPayload = payload
    // `foreground` is read at the moment of the event: a stop reported while the app is inactive doesn't let
    // the screen open Stick to paper (the screen cancels that attempt when it hears the app went inactive).
    onCameraState(["state": state, "releaseKey": releaseKey, "foreground": TraceBuddyCameraView.appIsActive])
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
