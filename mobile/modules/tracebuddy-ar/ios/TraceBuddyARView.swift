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

  private let arView = ARView(frame: .zero, cameraMode: .ar, automaticallyConfigureSession: false)
  private let coachingOverlay = ARCoachingOverlayView()
  private let reticle = UIView()
  private let sceneAnchor = AnchorEntity(world: matrix_identity_float4x4)
  private let guideRoot = Entity()
  private var guideEntity: ModelEntity?
  private var appliedOpacity: Float?
  private var guideMaterial: UnlitMaterial?
  private var guideTexture: TextureResource?
  private var guideImageUri: String?
  private var placementMode: TraceBuddyARPlacementMode = .surface
  private var guideOpacity: Float = 0.72
  private var guideScale: Float = 0.88
  private var guideRotation: Float = 0
  private var guideOffsetX: Float = 0
  private var guideOffsetY: Float = 0
  private var paperWidth: Float = 0.2159
  private var paperHeight: Float = 0.2794
  private var latestSurfaceTransform: simd_float4x4?
  private var markerTransform: simd_float4x4?
  private var markerIsTracked = false
  private var candidateTimestamp: TimeInterval?
  private var sessionStartedAt: TimeInterval = 0
  private var cameraTrackingState: ARCamera.TrackingState = .notAvailable
  nonisolated private let frameUpdateGate = ARFrameUpdateGate()
  private let candidateLifetime = traceBuddyFrameLifetime
  // What the delegate queue saw, in delivery order and before the gate: gaps, limited frames and tracking
  // changes, interruptions and (marker mode) a missing marker, with the latest tracking state (#94).
  nonisolated private let evidence = TraceBuddyEvidenceMonitor<ARCamera.TrackingState>(lifetime: traceBuddyFrameLifetime)
  private let framesStoppedMessage = "Tracking frames stopped. Hold still, then lock the guide again."
  private let markerMissMessage = "Show the whole Paper Lock marker in even light."
  // A relock waiting for the delegate to deliver the newest frame before the hold can be confirmed.
  private var deferredRelock: TraceBuddyPlaceRequest?
  // The session this view ran was stopped by an ARKit interruption; its end restarts it.
  private var interruptedRun = false
  private var active = true
  private var sessionRunning = false
  private var hasAppeared = false
  // Placement attempts, their origin and cancellation (#94); isLocked only while this session's placement holds.
  private var placements = TraceBuddyPlacementLedger()
  private var isLocked: Bool { placements.holdsLock }
  private var sessionGeneration: Int { placements.session }
  private var resetRevision = 0
  private var lastPayload = ""
  private var lastSessionName = "idle"
  private var freshnessToken = ARDeadlineToken()
  private var freshnessTimer: Timer?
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
    interruptedRun = false
    arView.session.pause()
    arView.session.delegate = nil
    let wasRunning = sessionRunning
    sessionRunning = false
    invalidateTracking()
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
  /// JS's identity for this mounted view, echoed in every event. A new one voids everything placed so far.
  func setViewKey(_ key: Int) {
    guard placements.setView(key, now: CACurrentMediaTime()) else { return }
    releaseLock()
    emitPlacementState()
  }

  /// A placement request (Stick to paper and the private dev kit): the attempt with the view and AR session of
  /// the preview it was based on. One delayed across a restart, reset, remount or a break in the evidence is
  /// refused and acknowledged as void, before JS hears of it. A new attempt drops any held lock and waits for an
  /// observation after the last invalidation; a relock confirms the same live hold, or is refused.
  func placeIfNeeded(_ request: TraceBuddyPlaceRequest?) {
    guard let request else { return }
    deferredRelock = nil
    // Whatever the delegate recorded and the frame loop hasn't handled yet breaks the hold first.
    consumeBreaks()
    // A relock confirms the hold only through the newest frame the session shows: a frame too old, a limited one
    // or one the delegate hasn't delivered yet is never taken as continuous (review of #140 at d782127).
    if request.relocks > 0, isLocked, request.attempt > placements.requested, request.attempt > placements.cancelledThrough {
      let frame = arView.session.currentFrame
      let now = CACurrentMediaTime()
      var normal = false
      if let frame, case .normal = frame.camera.trackingState { normal = true }
      switch sessionRunning ? evidence.continuity(currentFrame: frame?.timestamp, currentNormal: normal, now: now) : .lost {
      case .continuous:
        break
      case .unverified:
        deferredRelock = request
        return
      case .lost:
        let stale = frame.map { now - $0.timestamp > candidateLifetime } ?? true
        loseEvidence(message: stale ? framesStoppedMessage : nil)
      }
    }
    let held = isLocked
    switch placements.request(request, now: CACurrentMediaTime()) {
    case .ignored:
      return
    case .relocked:
      // The same placement, exactly where it is: no raycast. JS enters child mode only on this answer.
      emitPlacementState()
    case .refused:
      if held { releaseLock() }
      emitPlacementState()
    case .accepted:
      if held { releaseLock() }
      // Re-query now: the last preview event is not authority to place a guide.
      updatePlacement()
    }
  }

  /// JS cancelled every attempt through `revision` (timeout, Done, Reset, leaving or losing tracking): drop
  /// their pending or held placement, require a later observation and acknowledge with cancelRevision.
  func cancelIfNeeded(_ revision: Int) {
    guard placements.cancel(through: revision, now: CACurrentMediaTime()) else { return }
    if let deferred = deferredRelock, deferred.attempt <= revision { deferredRelock = nil }
    if !isLocked { releaseLock() }
    // A newer attempt still waiting answers for itself: never report "no paper" for it here.
    guard placements.pending == nil else { return }
    emitPlacementState()
  }

  /// Acknowledge a placement change outside the frame loop (cancelled, refused, remounted).
  private func emitPlacementState() {
    emit(session: sessionRunning ? "running" : lastSessionName, tracking: sessionRunning ? cameraStateName : "unavailable",
         reason: sessionRunning ? cameraReasonName : "none", anchor: isLocked ? "tracked" : "none", placement: isLocked ? "locked" : "none")
  }

  /// A deferred relock can't be confirmed any more (the evidence broke or the session ended): refuse it now, so JS
  /// hears at once and asks for a new lock.
  private func refuseDeferredRelock() {
    guard let request = deferredRelock else { return }
    deferredRelock = nil
    if placements.request(request, now: CACurrentMediaTime()) != .ignored { emitPlacementState() }
  }

  /// Act on what the delegate recorded since the last look, in its order, before anything newer counts: the
  /// latest tracking state, a gap or a lost frame (void everything), and a marker that left (a miss, or the loss of
  /// a marker lock). Returns whether the evidence broke.
  @discardableResult private func consumeBreaks() -> Bool {
    guard sessionRunning else { return false }
    if let state = evidence.latestState { cameraTrackingState = state }
    let breaks = evidence.takeBreaks()
    if breaks.gap || breaks.lost {
      loseEvidence(message: breaks.gap ? framesStoppedMessage : nil)
      return true
    }
    guard placementMode == .marker, let missedAt = breaks.markerMissedAt else { return false }
    if isLocked {
      loseEvidence(message: markerMissMessage)
      return true
    }
    observe(nil, observedAt: missedAt, anchorState: "markerFound", missMessage: markerMissMessage)
    return false
  }

  /// Hide a dropped placement and show the reticle; the next preview needs a later observation.
  private func releaseLock() {
    clearCandidate()
    reticle.isHidden = false
  }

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
    evidence.restart(at: sessionStartedAt, marker: placementMode == .marker)
    let config = makeConfiguration()
    var options: ARSession.RunOptions = []
    if resetTracking { options = [.resetTracking, .removeExistingAnchors] }
    arView.session.run(config, options: options)
    sessionRunning = true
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

  private var cameraIsNormal: Bool {
    guard active, hasAppeared, sessionRunning,
          case .normal = cameraTrackingState,
          let frame = arView.session.currentFrame,
          case .normal = frame.camera.trackingState,
          traceBuddyFrameIsFresh(timestamp: frame.timestamp, sessionStartedAt: sessionStartedAt,
                                 now: CACurrentMediaTime(), lifetime: candidateLifetime) else { return false }
    return true
  }

  private var candidateIsFresh: Bool {
    traceBuddyCandidateIsFresh(
      cameraNormal: cameraIsNormal, hasGuide: guideEntity != nil,
      lockedSurface: isLocked && placementMode == .surface,
      hasCandidate: placementMode == .marker ? markerIsTracked && markerTransform != nil : latestSurfaceTransform != nil,
      timestamp: candidateTimestamp, now: CACurrentMediaTime(), lifetime: candidateLifetime
    )
  }

  private func clearCandidate() {
    cancelFreshnessDeadline()
    latestSurfaceTransform = nil
    markerTransform = nil
    markerIsTracked = false
    candidateTimestamp = nil
    guideRoot.isEnabled = false
  }

  private func invalidateTracking() {
    cameraTrackingState = .notAvailable
    clearCandidate()
    // A lost, interrupted or restarted session voids its placements; the next emit acknowledges it to JS.
    if placements.sessionEnded(now: CACurrentMediaTime()) { reticle.isHidden = false }
    refuseDeferredRelock()
  }

  /// The camera's evidence broke: hide the guide and void anything pending or held, even after an Unlock.
  /// Tracking that comes back needs a later observation and a new attempt (TraceBuddyPlacementLedger).
  private func loseEvidence(message: String? = nil) {
    clearCandidate()
    if placements.evidenceLost(now: CACurrentMediaTime()) { reticle.isHidden = false }
    emit(session: "running", tracking: cameraStateName, reason: cameraReasonName, anchor: "none", placement: "none", message: message)
    refuseDeferredRelock()
  }

  /// A surface or marker observation (nil: none) with no lock held, decided by the ledger.
  private func observe(_ transform: simd_float4x4?, observedAt: Double?, anchorState: String, missMessage: String? = nil) {
    guard placements.isAfterInvalidation(observedAt) else { return }
    if let transform {
      if placementMode == .marker { markerTransform = transform; markerIsTracked = true } else { latestSurfaceTransform = transform }
      candidateTimestamp = observedAt
    }
    let canPlace = transform != nil && guideTexture != nil && candidateIsFresh
    let decision = placements.evaluate(observedAt: observedAt, found: transform != nil, canPlace: canPlace, now: CACurrentMediaTime())
    switch decision {
    case .waiting:
      return
    case .nothing, .retired:
      clearCandidate()
      emit(session: "running", tracking: cameraStateName, reason: cameraReasonName, anchor: "none", placement: "none", message: missMessage)
    case .preview:
      guard let transform, candidateIsFresh else { return }
      guideRoot.setTransformMatrix(transform, relativeTo: nil)
      guideRoot.isEnabled = true
      emit(session: "running", tracking: "normal", reason: "none", anchor: anchorState, placement: "preview")
    case .locked:
      guard let transform else { return }
      reticle.isHidden = true
      guideRoot.setTransformMatrix(transform, relativeTo: nil)
      guideRoot.isEnabled = true
      emit(session: "running", tracking: "normal", reason: "none", anchor: "tracked", placement: "locked")
    }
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

  private func updatePlacement() {
    guard active, hasAppeared, sessionRunning else { return }
    // Re-arm on processed frames, independently of deduplicated bridge emits.
    // The locked Surface path also needs a watchdog if ARKit stops delivering.
    // A relock waiting for this frame is decided first, then what the delegate recorded before it: a gap, a limited
    // frame or a marker miss voids before a returning frame counts, even if the watchdog hasn't run.
    if let relock = deferredRelock { placeIfNeeded(relock) }
    if consumeBreaks() { return }
    defer { if candidateIsFresh { armFreshnessDeadline() } }
    guard cameraIsNormal else { return loseEvidence() }
    if placementMode == .marker {
      let imageAnchor = arView.session.currentFrame?.anchors.compactMap { $0 as? ARImageAnchor }.first
      updateMarkerPlacement(imageAnchor)
      return
    }
    if isLocked {
      guideRoot.isEnabled = true
      emit(session: "running", tracking: "normal", reason: "none", anchor: "tracked", placement: "locked")
      return
    }
    let observedAt = arView.session.currentFrame?.timestamp
    guard arView.bounds.width > 0, arView.bounds.height > 0, placements.isAfterInvalidation(observedAt) else { return }
    let center = CGPoint(x: arView.bounds.midX, y: arView.bounds.midY)
    let results = arView.raycast(from: center, allowing: .existingPlaneGeometry, alignment: .horizontal)
    let result = results.first ?? arView.raycast(from: center, allowing: .estimatedPlane, alignment: .horizontal).first
    // Only an observation after the last invalidation counts; a miss retires a pending attempt.
    observe(result?.worldTransform, observedAt: observedAt, anchorState: "surfaceFound")
  }

  func arCameraPauseForBackground() {
    guard sessionRunning else { return }
    arView.session.pause()
    sessionRunning = false
    invalidateTracking()
    emit(session: "interrupted", tracking: "unavailable", reason: "none", anchor: "none", placement: "none")
  }

  private func emit(session: String, tracking: String, reason: String, anchor: String, placement: String, message: String? = nil, handoffExpired: Bool = false) {
    // Never let preview/anchor callbacks promote a limited camera to normal.
    let authoritativeTracking = tracking == "normal" && !cameraIsNormal ? cameraStateName : tracking
    let authoritativeReason = tracking == "normal" && !cameraIsNormal ? cameraReasonName : reason
    let fresh = session == "running" && candidateIsFresh
    lastSessionName = session
    let payload = [String(placements.view), String(placements.session), String(resetRevision), String(placements.requested), String(placements.cancelledThrough), guideImageUri ?? "", session, authoritativeTracking, authoritativeReason, anchor, placement, String(fresh), message ?? "", String(handoffExpired)].joined(separator: "|")
    guard payload != lastPayload else { return }
    lastPayload = payload
    // placeRevision: the latest placement request this view has acted on, so JS can ignore answers to older ones.
    // cancelRevision: every attempt up to it is void here, acknowledging JS's cancellation or a lost session.
    // viewKey and arSession: the origin a placement request from this event must carry back.
    var event: [String: Any] = ["viewKey": placements.view, "arSession": placements.session, "resetRevision": resetRevision, "placeRevision": placements.requested,
                                "cancelRevision": placements.cancelledThrough, "guideImageUri": guideImageUri ?? "", "session": session, "tracking": authoritativeTracking, "reason": authoritativeReason, "anchor": anchor, "placement": placement, "candidateFresh": fresh]
    if let message { event["message"] = message }
    if handoffExpired { event["handoff"] = "expired" }
    onStateChange(event)
  }

  private var cameraStateName: String {
    switch cameraTrackingState {
    case .normal: return cameraIsNormal ? "normal" : "unavailable"
    case .limited: return "limited"
    case .notAvailable: return "unavailable"
    }
  }

  private var cameraReasonName: String {
    if case .limited(let reason) = cameraTrackingState { return Self.reasonName(reason) }
    return "none"
  }

  nonisolated func session(_ session: ARSession, didUpdate frame: ARFrame) {
    // Recorded here, before the gate may drop it: only these primitives are kept, never the frame.
    let state = frame.camera.trackingState
    var normal = false
    if case .normal = state { normal = true }
    let markerTracked = frame.anchors.contains { ($0 as? ARImageAnchor)?.isTracked == true }
    evidence.record(frame: frame.timestamp, state: state, normal: normal, markerTracked: markerTracked)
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

  private func cancelFreshnessDeadline() {
    freshnessToken.invalidate()
    freshnessTimer?.invalidate()
    freshnessTimer = nil
  }

  private func armFreshnessDeadline() {
    cancelFreshnessDeadline()
    guard let frame = arView.session.currentFrame else { return }
    let generation = sessionGeneration
    let token = freshnessToken.arm()
    let remaining = max(0.001, frame.timestamp + candidateLifetime - CACurrentMediaTime())
    let timer = Timer(timeInterval: remaining, repeats: false) { [weak self] _ in
      Task { @MainActor in
        guard let self, self.hasAppeared,
              self.freshnessToken.accepts(token, session: generation, currentSession: self.sessionGeneration,
                                          active: self.active, running: self.sessionRunning) else { return }
        // Tolerate an early timer firing; frame age, never bridge receipt time,
        // is authority. Healthy frames invalidate every prior deadline token.
        if self.candidateIsFresh { self.armFreshnessDeadline(); return }
        self.loseEvidence(message: self.framesStoppedMessage)
      }
    }
    freshnessTimer = timer
    RunLoop.main.add(timer, forMode: .common)
  }

  // Frame processing reads the latest image anchor, rather than queuing an extra
  // main-actor task for every marker callback with a potentially stale transform.
  private func updateMarkerPlacement(_ imageAnchor: ARImageAnchor?) {
    guard placementMode == .marker, cameraIsNormal else { return }
    let message = markerMissMessage
    let observedAt = arView.session.currentFrame?.timestamp
    // ARImageAnchor and RealityKit's width/depth plane both use XZ, +Y normal.
    // Apply the anchor directly: an extra X rotation would stand the page up.
    let transform = imageAnchor.flatMap { $0.isTracked ? traceBuddyMarkerPageBasis($0.transform) : nil }
    guard isLocked else { return observe(transform, observedAt: observedAt, anchorState: "markerFound", missMessage: message) }
    // A held marker lock follows only a continuously tracked marker; losing it voids the placement.
    guard let transform else { return loseEvidence(message: message) }
    markerTransform = transform
    markerIsTracked = true
    candidateTimestamp = observedAt
    guideRoot.setTransformMatrix(transform, relativeTo: nil)
    guideRoot.isEnabled = candidateIsFresh
    emit(session: "running", tracking: "normal", reason: "none", anchor: "tracked", placement: "locked")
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
  /// run this view lost to it restarts. A restart forgets the old run's interruptions, so a stale task does nothing.
  private func applyInterruption() {
    let interruption = evidence.takeInterruption()
    if interruption.began || interruption.active, sessionRunning {
      sessionRunning = false
      interruptedRun = true
      invalidateTracking()
      emit(session: "interrupted", tracking: "unavailable", reason: "none", anchor: "none", placement: "none")
    }
    guard !interruption.active, interruptedRun else { return }
    interruptedRun = false
    startSessionIfPossible(resetTracking: false)
  }

  nonisolated func session(_ session: ARSession, didFailWithError error: Error) {
    Task { @MainActor [weak self] in
      self?.sessionRunning = false
      self?.invalidateTracking()
      self?.emit(session: "failed", tracking: "unavailable", reason: "unknown", anchor: "none", placement: "none", message: "Tracking stopped. Reset Paper Lock or use Camera Trace.")
    }
  }

  nonisolated func sessionShouldAttemptRelocalization(_ session: ARSession) -> Bool { true }

  func coachingOverlayViewWillActivate(_ coachingOverlayView: ARCoachingOverlayView) { reticle.isHidden = true }
  func coachingOverlayViewDidDeactivate(_ coachingOverlayView: ARCoachingOverlayView) { reticle.isHidden = isLocked }
  func coachingOverlayViewDidRequestSessionReset(_ coachingOverlayView: ARCoachingOverlayView) { resetSession(resetTracking: true) }
}
