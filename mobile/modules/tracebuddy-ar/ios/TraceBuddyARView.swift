@preconcurrency import ARKit
import Combine
import ExpoModulesCore
import RealityKit
import UIKit

enum TraceBuddyARPlacementMode {
  case surface
  case marker
}

/// How old a frame or candidate may be, and the longest gap between delivered frames, before evidence breaks.
private let traceBuddyFrameLifetime: TimeInterval = 0.5

@MainActor
final class TraceBuddyARView: ExpoView, ARSessionDelegate, @preconcurrency ARCoachingOverlayViewDelegate, TraceBuddyARCameraHost, @unchecked Sendable {
  let onStateChange = EventDispatcher()

  let arView = ARView(frame: .zero, cameraMode: .ar, automaticallyConfigureSession: false)
  private let coachingOverlay = ARCoachingOverlayView()
  let reticle = UIView()
  private let sceneAnchor = AnchorEntity(world: matrix_identity_float4x4)
  let guideRoot = Entity()
  var guideEntity: ModelEntity?
  private var appliedOpacity: Float?
  private var guideMaterial: UnlitMaterial?
  var guideTexture: TextureResource?
  private var guideImageUri: String?
  var placementMode: TraceBuddyARPlacementMode = .surface
  private var guideOpacity: Float = 0.72
  private var guideScale: Float = 0.88
  private var guideRotation: Float = 0
  private var guideOffsetX: Float = 0
  private var guideOffsetY: Float = 0
  private var paperWidth: Float = 0.2159
  private var paperHeight: Float = 0.2794
  var latestSurfaceTransform: simd_float4x4?
  var markerTransform: simd_float4x4?
  var markerIsTracked = false
  var candidateTimestamp: TimeInterval?
  var sessionStartedAt: TimeInterval = 0
  var cameraTrackingState: ARCamera.TrackingState = .notAvailable
  nonisolated private let frameUpdateGate = ARFrameUpdateGate()
  let candidateLifetime = traceBuddyFrameLifetime
  // What the delegate queue saw, in delivery order and before the gate: gaps, limited frames and tracking
  // changes, interruptions and (marker mode) a missing marker, with the latest tracking state (#94).
  nonisolated let evidence = TraceBuddyEvidenceMonitor<ARCamera.TrackingState>(lifetime: traceBuddyFrameLifetime)
  let framesStoppedMessage = "Tracking frames stopped. Hold still, then lock the guide again."
  let markerMissMessage = "Show the whole Paper Lock marker in even light."
  // Whether this view's ARKit session runs, and whether an interruption's end owes it a restart.
  private var runState = TraceBuddyARRunState()
  var active = true
  var sessionRunning: Bool { runState.running }
  var hasAppeared = false
  // Placement attempts, their origin and cancellation, and readings and relocks waiting for their frame (#94);
  // isLocked only while this session's placement holds. Every change publishes the hold for JS's admission check.
  var flow = TraceBuddyPlacementFlow<simd_float4x4>() { didSet { holdPublisher.publish(flow.ledger) } }
  private lazy var holdPublisher = TraceBuddyPlacementHoldPublisher { [evidence] in
    evidence.canAdmit(at: CACurrentMediaTime())
  }
  var isLocked: Bool { flow.ledger.holdsLock }
  var sessionGeneration: Int { flow.ledger.session }
  private var resetRevision = 0
  private var lastPayload = ""
  var lastSessionReport = (name: "idle", reason: "none", message: nil as String?, expired: false)
  var freshnessToken = ARDeadlineToken()
  var freshnessTimer: Timer?
  private var textureLoad: AnyCancellable?
  // The camera coordinator's grant (and app activity): the AR session runs only while this view holds one.
  private let cameraGrant = TraceBuddyARCameraGrant()

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    clipsToBounds = true
    backgroundColor = .black

    arView.translatesAutoresizingMaskIntoConstraints = false
    arView.renderOptions.insert(.disableCameraGrain)
    arView.session.delegate = self
    addSubview(arView)

    sceneAnchor.addChild(guideRoot)
    guideRoot.isEnabled = false
    arView.scene.addAnchor(sceneAnchor)

    coachingOverlay.translatesAutoresizingMaskIntoConstraints = false
    coachingOverlay.session = arView.session
    coachingOverlay.goal = .horizontalPlane
    coachingOverlay.activatesAutomatically = true
    coachingOverlay.delegate = self
    addSubview(coachingOverlay)

    reticle.translatesAutoresizingMaskIntoConstraints = false
    reticle.isUserInteractionEnabled = false
    reticle.layer.borderColor = UIColor.white.withAlphaComponent(0.92).cgColor
    reticle.layer.borderWidth = 2
    reticle.layer.cornerRadius = 12
    reticle.backgroundColor = UIColor.white.withAlphaComponent(0.08)
    addSubview(reticle)

    NSLayoutConstraint.activate([
      arView.leadingAnchor.constraint(equalTo: leadingAnchor),
      arView.trailingAnchor.constraint(equalTo: trailingAnchor),
      arView.topAnchor.constraint(equalTo: topAnchor),
      arView.bottomAnchor.constraint(equalTo: bottomAnchor),
      coachingOverlay.leadingAnchor.constraint(equalTo: leadingAnchor),
      coachingOverlay.trailingAnchor.constraint(equalTo: trailingAnchor),
      coachingOverlay.topAnchor.constraint(equalTo: topAnchor),
      coachingOverlay.bottomAnchor.constraint(equalTo: bottomAnchor),
      reticle.centerXAnchor.constraint(equalTo: centerXAnchor),
      reticle.centerYAnchor.constraint(equalTo: centerYAnchor),
      reticle.widthAnchor.constraint(equalToConstant: 76),
      reticle.heightAnchor.constraint(equalToConstant: 76),
    ])

    cameraGrant.host = self
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    hasAppeared = window != nil
    cameraGrant.viewChanged(active: active, appeared: hasAppeared, activeChanged: false)
  }

  func setActive(_ value: Bool) {
    guard active != value else { return }
    active = value
    cameraGrant.viewChanged(active: active, appeared: hasAppeared, activeChanged: true)
  }

  func setHandoffIntent(_ intent: Int) { cameraGrant.handoffChanged(intent) }

  // MARK: Camera grant (TraceBuddyARCameraGrant)

  var arSessionRunning: Bool { sessionRunning }

  func arCameraStart(resume: Bool) {
    arView.session.delegate = self
    // A resume keeps ARKit's world map, but the restart still voids any placement (invalidateTracking).
    startSessionIfPossible(resetTracking: !resume)
  }

  func arCameraUnavailable(_ problem: TraceBuddyARCameraProblem) {
    emit(session: problem.session, tracking: "unavailable", reason: problem.reason, anchor: "none", placement: "none", message: problem.message, handoffExpired: problem == .expired)
  }

  func arCameraStop(announce: Bool) {
    let wasRunning = sessionRunning
    runState.released()
    invalidateTracking()
    arView.session.pause()
    arView.session.delegate = nil
    guard announce, wasRunning else { return }
    emit(session: "interrupted", tracking: "unavailable", reason: "none", anchor: "none", placement: "none")
  }

  func setGuideImageUri(_ uri: String?) {
    guard guideImageUri != uri else { return }
    guideImageUri = uri
    guideTexture = nil
    guideMaterial = nil
    clearCandidate()
    guideRoot.isEnabled = false
    guideEntity?.removeFromParent()
    guideEntity = nil
    loadGuideTexture(uri)
  }

  func setPlacementMode(_ mode: TraceBuddyARPlacementMode) {
    guard placementMode != mode else { return }
    placementMode = mode
    evidence.setMarker(mode == .marker)
    resetSession(resetTracking: true)
  }

  func setGuideOpacity(_ value: Double) { guideOpacity = sanitize(value, minimum: 0.12, maximum: 1, fallback: 0.72); updateGuideAppearance() }
  func setGuideScale(_ value: Double) { guideScale = sanitize(value, minimum: 0.35, maximum: 1.15, fallback: 0.88); updateGuideAppearance() }
  func setGuideRotation(_ value: Double) { guideRotation = sanitize(value, minimum: -180, maximum: 180, fallback: 0) * .pi / 180; updateGuideAppearance() }
  func setGuideOffsetX(_ value: Double) { guideOffsetX = sanitize(value, minimum: -0.25, maximum: 0.25, fallback: 0); updateGuideAppearance() }
  func setGuideOffsetY(_ value: Double) { guideOffsetY = sanitize(value, minimum: -0.25, maximum: 0.25, fallback: 0); updateGuideAppearance() }
  func setPaperWidth(_ value: Double) { paperWidth = sanitize(value, minimum: 0.08, maximum: 0.45, fallback: 0.2159); updateGuideAppearance() }
  func setPaperHeight(_ value: Double) { paperHeight = sanitize(value, minimum: 0.08, maximum: 0.45, fallback: 0.2794); updateGuideAppearance() }
  func resetIfNeeded(_ revision: Int) {
    guard revision > resetRevision else { return }
    resetRevision = revision
    resetSession(resetTracking: true)
  }

  private func sanitize(_ value: Double, minimum: Float, maximum: Float, fallback: Float) -> Float {
    guard value.isFinite else { return fallback }
    return min(maximum, max(minimum, Float(value)))
  }

  private func startSessionIfPossible(resetTracking: Bool) {
    guard active, hasAppeared else { return }
    // Only with this view's grant from the camera coordinator; otherwise ask for one.
    guard cameraGrant.isGranted else {
      cameraGrant.reconcile()
      return
    }
    guard ARWorldTrackingConfiguration.isSupported else {
      emit(session: "unsupported", tracking: "unavailable", reason: "none", anchor: "none", placement: "none")
      return
    }

    invalidateTracking()
    sessionStartedAt = CACurrentMediaTime()
    // A new run: an earlier run's failure, losses and guidance no longer count.
    evidence.restart(at: sessionStartedAt, marker: placementMode == .marker)
    let config = makeConfiguration()
    var options: ARSession.RunOptions = []
    if resetTracking { options = [.resetTracking, .removeExistingAnchors] }
    arView.session.run(config, options: options)
    // Settles an interruption's restart too: a stale end-of-interruption task must not start this run again.
    runState.started()
    coachingOverlay.goal = placementMode == .surface ? .horizontalPlane : .tracking
    emit(session: "running", tracking: "initializing", reason: "initializing", anchor: "none", placement: "none")
  }

  private func makeConfiguration() -> ARWorldTrackingConfiguration {
    let config = ARWorldTrackingConfiguration()
    config.worldAlignment = .gravity
    config.planeDetection = [.horizontal]
    config.environmentTexturing = .none
    config.isAutoFocusEnabled = true
    if placementMode == .marker, let marker = traceBuddyPaperLockMarkerImage() {
      config.detectionImages = [marker]
      config.maximumNumberOfTrackedImages = 1
    }
    return config
  }

  private func loadGuideTexture(_ uri: String?) {
    guard let uri, let url = URL(string: uri), url.isFileURL else {
      emit(session: sessionRunning ? "running" : "idle", tracking: "limited", reason: "unknown", anchor: "none", placement: "none", message: "The tracing guide could not be prepared.")
      return
    }

    let expectedUri = uri
    textureLoad?.cancel()
    textureLoad = TextureResource.loadAsync(contentsOf: url, withName: "TraceBuddy guide")
      .receive(on: DispatchQueue.main)
      .sink(
        receiveCompletion: { [weak self] completion in
          guard case .failure = completion, let self, self.guideImageUri == expectedUri else { return }
          self.emit(session: self.sessionRunning ? "running" : "idle", tracking: "limited", reason: "unknown", anchor: "none", placement: "none", message: "The tracing guide could not be loaded.")
        },
        receiveValue: { [weak self] texture in
          guard let self, self.guideImageUri == expectedUri else { return }
          self.guideTexture = texture
          self.guideMaterial = nil
          self.rebuildGuideGeometry()
        }
      )
  }

  private func resetSession(resetTracking: Bool) {
    // A reset voids every placement and starts a new generation, even if the session can't restart yet.
    invalidateTracking()
    guideRoot.transform = .identity
    guideEntity?.removeFromParent()
    guideEntity = nil
    rebuildGuideGeometry()
    reticle.isHidden = false
    startSessionIfPossible(resetTracking: resetTracking)
  }

  private func invalidateTracking() {
    // Publish the loss before touching the guide or pausing ARKit. JS can check a queued answer during either.
    let now = CACurrentMediaTime()
    let released = flow.ledger.sessionEnded(now: now)
    cameraTrackingState = .notAvailable
    clearCandidate()
    flow.recovered()
    if released { reticle.isHidden = false }
    if flow.refuseRelock(now: now) { emitPlacementState() }
  }

  private func rebuildGuideGeometry() {
    guard let texture = guideTexture else { return }
    guideEntity?.removeFromParent()
    var material = UnlitMaterial()
    material.color = .init(tint: UIColor.white, texture: .init(texture))
    material.opacityThreshold = 0.01
    guideMaterial = material
    appliedOpacity = nil
    // A unit XZ plane lets size, rotation and nudges use only entity transforms.
    let entity = ModelEntity(mesh: .generatePlane(width: 1, depth: 1), materials: [material])
    guideRoot.addChild(entity)
    guideEntity = entity
    updateGuideAppearance()
  }

  private func updateGuideAppearance() {
    guard let entity = guideEntity else { return }
    entity.transform = Transform(matrix: traceBuddyGuideTransform(
      width: paperWidth, depth: paperHeight, scale: guideScale,
      rotation: guideRotation, offsetX: guideOffsetX, offsetDepth: guideOffsetY
    ))
    if appliedOpacity != guideOpacity, var material = guideMaterial {
      material.blending = .transparent(opacity: .init(floatLiteral: guideOpacity))
      entity.model?.materials = [material]
      guideMaterial = material
      appliedOpacity = guideOpacity
    }
  }

  func arCameraPauseForBackground() {
    guard sessionRunning else { return }
    runState.paused()
    invalidateTracking()
    arView.session.pause()
    emit(session: "interrupted", tracking: "unavailable", reason: "none", anchor: "none", placement: "none")
  }

  func emit(session: String, tracking: String, reason: String, anchor: String, placement: String, message: String? = nil, handoffExpired: Bool = false, placementMissed: Bool = false) {
    // Never let preview/anchor callbacks promote a limited camera to normal.
    let authoritativeTracking = tracking == "normal" && !cameraIsNormal ? cameraStateName : tracking
    let authoritativeReason = tracking == "normal" && !cameraIsNormal ? cameraReasonName : reason
    let fresh = session == "running" && candidateIsFresh
    lastSessionReport = (session, authoritativeReason, message, handoffExpired)
    // A running report keeps the guidance for the latest break until real recovery (TraceBuddyPlacementFlow).
    let message = session == "running" ? flow.message(message) : message
    let payload = [String(flow.ledger.view), String(flow.ledger.session), String(resetRevision), String(flow.ledger.requested), String(flow.ledger.cancelledThrough), guideImageUri ?? "", session, authoritativeTracking, authoritativeReason, anchor, placement, String(fresh), message ?? "", String(handoffExpired), String(placementMissed)].joined(separator: "|")
    guard payload != lastPayload else { return }
    lastPayload = payload
    // placeRevision: the latest placement request this view has acted on, so JS can ignore answers to older ones.
    // cancelRevision: every attempt up to it is void here, acknowledging JS's cancellation or a lost session.
    // viewKey and arSession: the origin a placement request from this event must carry back.
    var event: [String: Any] = ["viewKey": flow.ledger.view, "arSession": flow.ledger.session, "resetRevision": resetRevision, "placeRevision": flow.ledger.requested,
                                "cancelRevision": flow.ledger.cancelledThrough, "guideImageUri": guideImageUri ?? "", "session": session, "tracking": authoritativeTracking, "reason": authoritativeReason, "anchor": anchor, "placement": placement, "candidateFresh": fresh]
    if let message { event["message"] = message }
    if handoffExpired { event["handoff"] = "expired" }
    if placementMissed { event["placementMissed"] = true }
    onStateChange(event)
  }

  var cameraStateName: String {
    switch cameraTrackingState {
    case .normal: return cameraIsNormal ? "normal" : "unavailable"
    case .limited: return "limited"
    case .notAvailable: return "unavailable"
    }
  }

  var cameraReasonName: String {
    if case .limited(let reason) = cameraTrackingState { return Self.reasonName(reason) }
    return "none"
  }

  nonisolated func session(_ session: ARSession, didUpdate frame: ARFrame) {
    // Recorded here, before the gate may drop it: only these primitives are kept, never the frame.
    let state = frame.camera.trackingState
    var normal = false
    if case .normal = state { normal = true }
    let markerTracked = frame.anchors.contains { ($0 as? ARImageAnchor)?.isTracked == true }
    evidence.record(frame: frame.timestamp, state: state, normal: normal, markerTracked: markerTracked, receivedAt: CACurrentMediaTime())
    guard frameUpdateGate.begin() else { return }
    Task { @MainActor [weak self, frameUpdateGate] in
      defer { frameUpdateGate.end() }
      self?.updatePlacement()
    }
  }

  nonisolated func session(_ session: ARSession, cameraDidChangeTrackingState camera: ARCamera) {
    let state = camera.trackingState
    var normal = false
    if case .normal = state { normal = true }
    // Recorded before the hop: a loss counts even if a relock or a later change reaches the main actor first, and
    // the task applies the latest state delivered, whatever order these tasks run in.
    evidence.record(tracking: state, normal: normal)
    Task { @MainActor [weak self] in
      guard let self, self.active, self.hasAppeared, self.sessionRunning else { return }
      if self.consumeBreaks() { return }
      if self.cameraIsNormal { self.updatePlacement() } else { self.loseEvidence() }
    }
  }

  nonisolated private static func reasonName(_ reason: ARCamera.TrackingState.Reason) -> String {
    switch reason {
    case .initializing: return "initializing"
    case .excessiveMotion: return "excessiveMotion"
    case .insufficientFeatures: return "insufficientFeatures"
    case .relocalizing: return "relocalizing"
    @unknown default: return "unknown"
    }
  }

  // Both record before the hop; each task applies the latest recorded state, so a reversed pair can't strand it.
  nonisolated func sessionWasInterrupted(_ session: ARSession) {
    evidence.record(interrupted: true)
    Task { @MainActor [weak self] in self?.applyInterruption() }
  }

  nonisolated func sessionInterruptionEnded(_ session: ARSession) {
    evidence.record(interrupted: false)
    Task { @MainActor [weak self] in self?.applyInterruption() }
  }

  /// An interruption that began (even if it already ended) stops this run and voids it; once none is active the
  /// run this view lost to it restarts, unless a recorded failure ended this run first (#169). A restart forgets
  /// the old run's interruptions and settles the restart it owed (TraceBuddyARRunState), so a stale task does
  /// nothing.
  private func applyInterruption() {
    let interruption = evidence.takeInterruption()
    if interruption.began || interruption.active, sessionRunning {
      runState.interrupted()
      invalidateTracking()
      emit(session: "interrupted", tracking: "unavailable", reason: "none", anchor: "none", placement: "none")
    }
    applyFailure()
    guard !interruption.active, runState.takeResume() else { return }
    startSessionIfPossible(resetTracking: false)
  }

  /// Recorded on the delegate queue before the hop: from now on this run has no evidence (a normal frame can't place
  /// or confirm) and no hold of it can be admitted by JS. The main actor then ends the run, unless a restart since
  /// has replaced it (the restart forgot this failure).
  nonisolated func session(_ session: ARSession, didFailWithError error: Error) {
    evidence.recordFailure()
    Task { @MainActor [weak self] in self?.applyFailure() }
  }

  private func applyFailure() {
    guard evidence.takeFailure() else { return }
    runState.failed()
    invalidateTracking()
    emit(session: "failed", tracking: "unavailable", reason: "unknown", anchor: "none", placement: "none", message: "Tracking stopped. Reset Paper Lock or use Camera Trace.")
  }

  nonisolated func sessionShouldAttemptRelocalization(_ session: ARSession) -> Bool { true }

  func coachingOverlayViewWillActivate(_ coachingOverlayView: ARCoachingOverlayView) { reticle.isHidden = true }
  func coachingOverlayViewDidDeactivate(_ coachingOverlayView: ARCoachingOverlayView) { reticle.isHidden = isLocked }
  func coachingOverlayViewDidRequestSessionReset(_ coachingOverlayView: ARCoachingOverlayView) { resetSession(resetTracking: true) }
}
