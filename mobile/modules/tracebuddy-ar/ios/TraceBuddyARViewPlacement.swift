@preconcurrency import ARKit
import RealityKit
import UIKit

/// Placement in the AR view (#94): requests, cancellations, what the delegate recorded, readings of the newest frame
/// and the freshness watchdog. TraceBuddyPlacementFlow and its ledger decide; this applies their decisions to the
/// guide, the reticle and the events. The session, camera grant and guide rendering stay in TraceBuddyARView.
extension TraceBuddyARView {
  /// JS's identity for this mounted view, echoed in every event. A new one voids everything placed so far. Every
  /// new key is reported, even with nothing voided: JS drops reports sent under the old key, so a stopped camera's
  /// reason and remedy are repeated under the new one (#159).
  func setViewKey(_ key: Int) {
    guard key != flow.ledger.view else { return }
    if flow.ledger.setView(key, now: CACurrentMediaTime()) { releaseLock() }
    emitPlacementState()
  }

  /// A placement request (Stick to paper and the private dev kit): the attempt with the view and AR session of
  /// the preview it was based on. One delayed across a restart, reset, remount or a break in the evidence is
  /// refused and acknowledged as void, before JS hears of it. A new attempt drops any held lock and waits for a
  /// verified observation after the last invalidation. A relock confirms the same live hold through the frame that
  /// is newest when it arrives (never a later one, so a delegate a frame behind still confirms it), or is refused.
  func placeIfNeeded(_ request: TraceBuddyPlaceRequest?) {
    guard let request else { return }
    // Whatever the delegate recorded and the frame loop hasn't handled yet breaks the hold first.
    consumeBreaks()
    // A repeated prop must not move the frame a pending relock is waiting for.
    if let pending = flow.relock, request.attempt <= pending.attempt { return }
    flow.dropRelock()
    if flow.confirmsHold(request) {
      flow.awaitRelock(request, through: arView.session.currentFrame?.timestamp ?? -.infinity)
      return confirmRelock()
    }
    let held = isLocked
    switch flow.requestPlacement(request, now: CACurrentMediaTime()) {
    case .ignored:
      return
    case .relocked:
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
    guard flow.ledger.cancel(through: revision, now: CACurrentMediaTime()) else { return }
    flow.dropRelock(through: revision)
    if !isLocked { releaseLock() }
    // A newer attempt still waiting answers for itself: never report "no paper" for it here.
    guard flow.ledger.pending == nil else { return }
    emitPlacementState()
  }

  /// Acknowledge a placement change outside the frame loop (cancelled, refused, relocked, remounted).
  func emitPlacementState() {
    guard sessionRunning else {
      // The acknowledgement changes revisions only. Keep the reason and remedy for a stopped camera.
      let report = lastSessionReport
      if report.name == "running" {
        emit(session: "interrupted", tracking: "unavailable", reason: "none", anchor: "none", placement: "none")
        return
      }
      emit(session: report.name, tracking: "unavailable",
           reason: report.reason, anchor: "none", placement: "none", message: report.message, handoffExpired: report.expired)
      return
    }
    emit(session: "running", tracking: cameraStateName, reason: cameraReasonName,
         anchor: isLocked ? "tracked" : "none", placement: isLocked ? "locked" : "none")
  }

  /// The waiting relock, checked through its own frame: confirmed as it is (no raycast; JS enters child mode only on
  /// this answer), kept waiting, or refused with the loss of evidence.
  func confirmRelock() {
    switch flow.takeRelock({ continuity(through: $0) }) {
    case nil, .waiting?:
      return
    case .lost?:
      loseEvidence(waitingForFrame: true)
    case .ready(let request)?:
      let answer = flow.ledger.request(request, now: CACurrentMediaTime())
      if answer == .relocked { flow.recovered() }
      if answer != .ignored { emitPlacementState() }
    }
  }

  /// The evidence through the frame captured at `target`, given the newest frame now (read here, never kept).
  func continuity(through target: Double) -> TraceBuddyEvidenceStream.Continuity {
    guard sessionRunning, let frame = arView.session.currentFrame else { return .lost }
    var normal = false
    if case .normal = frame.camera.trackingState { normal = true }
    return evidence.continuity(through: target, currentFrame: frame.timestamp, currentNormal: normal, now: CACurrentMediaTime())
  }

  /// Act on what the delegate recorded since the last look, in its order, before anything newer counts: the
  /// latest tracking state, a gap or a lost frame (void everything), and a marker that left (a miss, or the loss of
  /// a marker lock). Returns whether the evidence broke.
  @discardableResult func consumeBreaks() -> Bool {
    guard sessionRunning else { return false }
    if let state = evidence.latestState { cameraTrackingState = state }
    return evidence.applyBreaks { breaks in
      if breaks.gap || breaks.lost {
        loseEvidence(message: breaks.gap ? framesStoppedMessage : nil)
        return true
      }
      guard placementMode == .marker, let missedAt = breaks.markerMissedAt else { return false }
      if isLocked {
        loseEvidence(message: markerMissMessage)
        return true
      }
      observe(nil, observedAt: missedAt)
      return false
    }
  }

  /// Hide a dropped placement and show the reticle; the next preview needs a later observation.
  func releaseLock() {
    clearCandidate()
    reticle.isHidden = false
  }

  var cameraIsNormal: Bool {
    guard active, hasAppeared, sessionRunning,
          !evidence.framesExpired(at: CACurrentMediaTime()),
          case .normal = cameraTrackingState,
          let frame = arView.session.currentFrame,
          case .normal = frame.camera.trackingState,
          traceBuddyFrameIsFresh(timestamp: frame.timestamp, sessionStartedAt: sessionStartedAt,
                                 now: CACurrentMediaTime(), lifetime: candidateLifetime) else { return false }
    return true
  }

  var candidateIsFresh: Bool {
    traceBuddyCandidateIsFresh(
      cameraNormal: cameraIsNormal, hasGuide: guideEntity != nil,
      lockedSurface: isLocked && placementMode == .surface,
      hasCandidate: placementMode == .marker ? markerIsTracked && markerTransform != nil : latestSurfaceTransform != nil,
      timestamp: candidateTimestamp, now: CACurrentMediaTime(), lifetime: candidateLifetime
    )
  }

  func clearCandidate() {
    cancelFreshnessDeadline()
    flow.dropReading()
    latestSurfaceTransform = nil
    markerTransform = nil
    markerIsTracked = false
    candidateTimestamp = nil
    guideRoot.isEnabled = false
  }

  /// The camera's evidence broke: hide the guide and void anything pending or held, even after an Unlock, and
  /// refuse a waiting relock in the same report. Tracking that comes back needs a later observation and a new attempt.
  func loseEvidence(message: String? = nil, waitingForFrame: Bool = false) {
    clearCandidate()
    let now = CACurrentMediaTime()
    // A tap or tracking callback can beat the timer. Only live frames can replace a stall with tracking advice.
    let stalled = evidence.framesStopped(currentFrame: arView.session.currentFrame?.timestamp, waitingForFrame: waitingForFrame, at: now)
    flow.lost(guidance: stalled ? framesStoppedMessage : message, liveLimited: !stalled && cameraStateName == "limited")
    if flow.ledger.evidenceLost(now: now) { reticle.isHidden = false }
    _ = flow.refuseRelock(now: now)
    emit(session: "running", tracking: cameraStateName, reason: cameraReasonName, anchor: "none", placement: "none")
  }

  /// A verified surface or marker observation (nil: none) with no lock held, decided by the ledger.
  func observe(_ transform: simd_float4x4?, observedAt: Double?) {
    guard flow.ledger.isAfterInvalidation(observedAt) else { return }
    let marker = placementMode == .marker
    if let transform {
      if marker { markerTransform = transform; markerIsTracked = true } else { latestSurfaceTransform = transform }
      candidateTimestamp = observedAt
    }
    let canPlace = transform != nil && guideTexture != nil && candidateIsFresh
    let result = flow.ledger.evaluate(observedAt: observedAt, found: transform != nil, canPlace: canPlace, now: CACurrentMediaTime())
    switch result {
    case .waiting:
      return
    case .nothing, .retired:
      // A verified frame: the old guidance is over; a missing marker says what to show.
      flow.recovered(guidance: marker ? markerMissMessage : nil)
      clearCandidate()
      emit(session: "running", tracking: cameraStateName, reason: cameraReasonName, anchor: "none", placement: "none",
           message: marker ? markerMissMessage : nil, placementMissed: result == .retired(flow.ledger.requested))
    case .preview:
      guard let transform, candidateIsFresh else { return }
      flow.recovered()
      guideRoot.setTransformMatrix(transform, relativeTo: nil)
      guideRoot.isEnabled = true
      emit(session: "running", tracking: "normal", reason: "none", anchor: marker ? "markerFound" : "surfaceFound", placement: "preview")
    case .locked:
      guard let transform else { return }
      flow.recovered()
      reticle.isHidden = true
      guideRoot.setTransformMatrix(transform, relativeTo: nil)
      guideRoot.isEnabled = true
      emit(session: "running", tracking: "normal", reason: "none", anchor: "tracked", placement: "locked")
    }
  }

  /// One processed frame. What the delegate recorded comes first (a gap, a limited frame or a marker miss voids
  /// before a returning frame counts, even if the watchdog hasn't run), then a relock waiting for its frame. With no
  /// lock held, a reading counts only once its own frame is verified, first Lock included; the newest frame is read
  /// only after the previous reading is settled. Re-arms the watchdog on processed frames, independently of
  /// deduplicated bridge emits, for a fresh candidate or a reading still waiting for its frame.
  func updatePlacement() {
    guard active, hasAppeared, sessionRunning else { return }
    if consumeBreaks() { return }
    confirmRelock()
    defer { armWatchdogIfNeeded() }
    guard cameraIsNormal else { return loseEvidence() }
    if isLocked {
      guard placementMode == .marker else {
        guideRoot.isEnabled = true
        emit(session: "running", tracking: "normal", reason: "none", anchor: "tracked", placement: "locked")
        return
      }
      return followMarker()
    }
    settleReading()
    guard flow.reading == nil, !isLocked, let reading = readNewestFrame() else { return }
    flow.hold(reading)
    settleReading()
  }

  /// The waiting reading once its frame is verified: observed (preview, lock, or a miss that retires the attempt).
  func settleReading() {
    switch flow.takeReading({ continuity(through: $0) }) {
    case nil, .waiting?:
      return
    case .lost?:
      loseEvidence(waitingForFrame: true)
    case .ready(let reading)?:
      observe(reading.transform, observedAt: reading.observedAt)
    }
  }

  /// A reading of the newest frame: the surface at the center, or the tracked marker. Nothing is read from a frame
  /// before the last invalidation, or after a gap the delegate hasn't delivered yet (the gap is acted on first).
  func readNewestFrame() -> TraceBuddyPlacementFlow<simd_float4x4>.Reading? {
    guard let frame = arView.session.currentFrame, evidence.mayRead(frame.timestamp),
          flow.ledger.isAfterInvalidation(frame.timestamp) else { return nil }
    let observedAt = frame.timestamp
    if placementMode == .marker {
      // ARImageAnchor and RealityKit's width/depth plane both use XZ, +Y normal.
      // Apply the anchor directly: an extra X rotation would stand the page up.
      let anchor = frame.anchors.compactMap { $0 as? ARImageAnchor }.first
      return .init(transform: anchor.flatMap { $0.isTracked ? traceBuddyMarkerPageBasis($0.transform) : nil }, observedAt: observedAt)
    }
    guard arView.bounds.width > 0, arView.bounds.height > 0 else { return nil }
    // Cast from this frame's own camera, so the transform belongs to the frame the reading is verified through,
    // never a newer pose (#159). The view's center is the center of the aspect-filled camera image.
    let center = CGPoint(x: 0.5, y: 0.5)
    let session = arView.session
    let result = session.raycast(frame.raycastQuery(from: center, allowing: .existingPlaneGeometry, alignment: .horizontal)).first
      ?? session.raycast(frame.raycastQuery(from: center, allowing: .estimatedPlane, alignment: .horizontal)).first
    return .init(transform: result?.worldTransform, observedAt: observedAt)
  }

  /// A held marker lock follows only a continuously tracked marker; losing it voids the placement.
  func followMarker() {
    let frame = arView.session.currentFrame
    let anchor = frame?.anchors.compactMap { $0 as? ARImageAnchor }.first
    guard let transform = anchor.flatMap({ $0.isTracked ? traceBuddyMarkerPageBasis($0.transform) : nil }) else {
      return loseEvidence(message: markerMissMessage)
    }
    markerTransform = transform
    markerIsTracked = true
    candidateTimestamp = frame?.timestamp
    guideRoot.setTransformMatrix(transform, relativeTo: nil)
    guideRoot.isEnabled = candidateIsFresh
    emit(session: "running", tracking: "normal", reason: "none", anchor: "tracked", placement: "locked")
  }

  func cancelFreshnessDeadline() {
    freshnessToken.invalidate()
    freshnessTimer?.invalidate()
    freshnessTimer = nil
  }

  /// Arm the watchdog for what still waits on frames (TraceBuddyPlacementFlow.watchedFrame). Returns whether it did.
  @discardableResult func armWatchdogIfNeeded() -> Bool {
    guard let frame = flow.watchedFrame(candidateFresh: candidateIsFresh,
                                        currentFrame: arView.session.currentFrame?.timestamp) else { return false }
    armFreshnessDeadline(watching: frame)
    return true
  }

  func armFreshnessDeadline(watching frame: Double) {
    cancelFreshnessDeadline()
    let generation = sessionGeneration
    let token = freshnessToken.arm()
    let remaining = max(0.001, evidence.deadline(currentFrame: frame) - CACurrentMediaTime())
    let timer = Timer(timeInterval: remaining, repeats: false) { [weak self] _ in
      Task { @MainActor in
        guard let self, self.hasAppeared,
              self.freshnessToken.accepts(token, session: generation, currentSession: self.sessionGeneration,
                                          active: self.active, running: self.sessionRunning) else { return }
        // A reading still waiting for its frame (the first after Reset too): settled if that frame arrived, else
        // reported as the stall (#159).
        if self.flow.reading != nil {
          if !self.consumeBreaks() { self.settleReading() }
          self.armWatchdogIfNeeded()
          return
        }
        // Tolerate an early timer firing; frame age, never bridge receipt time,
        // is authority. Healthy frames invalidate every prior deadline token.
        if self.armWatchdogIfNeeded() { return }
        self.loseEvidence(message: self.framesStoppedMessage)
      }
    }
    freshnessTimer = timer
    RunLoop.main.add(timer, forMode: .common)
  }
}
