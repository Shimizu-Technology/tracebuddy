import Foundation

/// What ARKit's delegate queue observed, recorded in delivery order before any frame is coalesced or any work hops
/// to the main actor (#94, review of #140 at d782127). The main actor reads the latest state from here instead of
/// trusting the order its own tasks run in, so a limited→normal or interrupted→ended pair applied in reverse can't
/// leave a stale state, and a loss in a frame the gate dropped is never forgotten. Only primitives are kept, never
/// an ARFrame. Times are ARFrame timestamps, on the same monotonic clock as CACurrentMediaTime.
struct TraceBuddyEvidenceStream {
  /// What broke since the main actor last looked.
  struct Breaks: Equatable {
    /// Delivered frames more than the lifetime apart, or a frame delivered after the previous one had expired.
    var gap = false
    /// A frame or tracking change that wasn't normal.
    var lost = false
    /// Marker mode only: the latest delivered frame without a tracked marker (its capture time).
    var markerMissedAt: Double?

    var any: Bool { gap || lost || markerMissedAt != nil }
  }

  /// Whether the evidence through a given frame is continuous, for a reading or a relock to count.
  enum Continuity: Equatable {
    case continuous
    /// That frame (or a tracking change) hasn't reached the delegate yet: confirm nothing until it has.
    case unverified
    /// The hold can't be trusted: no frame, a limited one, or none within the lifetime.
    case lost
  }

  /// The latest interruption state, and whether one began since the main actor last looked.
  struct Interruption: Equatable {
    var active = false
    var began = false
  }

  let lifetime: Double
  /// Marker mode: a frame without a tracked marker is a miss. In Surface mode the marker means nothing.
  private(set) var marker = false
  private var startedAt = -Double.infinity
  private(set) var lastFrame: Double?
  /// The latest tracking state delivered (frame or change), true when normal; nil until one arrives in this run.
  private(set) var trackingNormal: Bool?
  private var breaks = Breaks()
  private var interruption = Interruption()
  /// ARKit reported this run failed: no evidence counts until a new run (restart).
  private(set) var failed = false
  private var failurePending = false

  init(lifetime: Double) { self.lifetime = lifetime }

  /// A new run of the session (or a new placement mode): earlier frames, losses and interruptions no longer count.
  mutating func restart(at time: Double, marker: Bool) {
    startedAt = time
    self.marker = marker
    lastFrame = nil
    trackingNormal = nil
    breaks = Breaks()
    interruption = Interruption()
    failed = false
    failurePending = false
  }

  mutating func setMarker(_ value: Bool) { marker = value }

  /// One delivered frame, received at `receivedAt` (same clock). `markerTracked` is read only in marker mode.
  /// A frame delivered after the previous one had expired latches a gap even if it was captured in time: the hold
  /// already lapsed, and a late callback must not make it admissible again (#159). An on-time delivery keeps it.
  mutating func record(frame timestamp: Double, normal: Bool, markerTracked: Bool, receivedAt: Double) {
    guard timestamp >= startedAt else { return }
    if framesExpired(at: receivedAt) { breaks.gap = true }
    if let lastFrame {
      guard timestamp > lastFrame else { return }
      if timestamp - lastFrame > lifetime { breaks.gap = true }
    }
    lastFrame = timestamp
    trackingNormal = normal
    if !normal { breaks.lost = true }
    if marker, normal, !markerTracked { breaks.markerMissedAt = max(breaks.markerMissedAt ?? timestamp, timestamp) }
  }

  /// A tracking state change from the delegate, in delivery order with the frames.
  mutating func record(trackingNormal normal: Bool) {
    trackingNormal = normal
    if !normal { breaks.lost = true }
  }

  mutating func record(interrupted active: Bool) {
    interruption.active = active
    if active { interruption.began = true; breaks.lost = true }
  }

  /// ARKit failed this run, recorded on the delegate queue before the hop: terminal for the run, even if a normal
  /// frame follows. A restart before the main actor takes it forgets it, so it can't end the replacement run.
  mutating func recordFailure() {
    failed = true
    failurePending = true
    breaks.lost = true
  }

  /// Whether this run's failure still needs to be applied; reported once.
  mutating func takeFailure() -> Bool {
    defer { failurePending = false }
    return failurePending
  }

  /// Every break since the last call, once.
  mutating func takeBreaks() -> Breaks {
    defer { breaks = Breaks() }
    return breaks
  }

  /// The interruption state; `began` is reported once.
  mutating func takeInterruption() -> Interruption {
    defer { interruption.began = false }
    return interruption
  }

  /// Whether evidence is continuous through the frame captured at `target`: the frame a reading was taken from, or
  /// the newest frame when a relock arrived. The target is fixed when the reading or relock is taken, so a delegate
  /// that is always a frame behind the session still catches up with it (timing recheck of #140 at c563c21).
  /// `currentFrame` is the newest frame the session shows now, which must still be fresh and normal. Breaks must
  /// have been taken (and acted on) first.
  func continuity(through target: Double, currentFrame: Double?, currentNormal: Bool, now: Double) -> Continuity {
    guard !failed, !interruption.active, let currentFrame, currentNormal, now - currentFrame <= lifetime, trackingNormal != false else { return .lost }
    guard !breaks.any, !framesExpired(at: now) else { return .lost }
    if let lastFrame, lastFrame >= target, trackingNormal == true { return .continuous }
    // The target frame never reached the delegate within its lifetime: no evidence for it.
    return now - target > lifetime ? .lost : .unverified
  }

  /// A new currentFrame does not make a delayed delegate callback fresh.
  func framesExpired(at now: Double) -> Bool {
    guard let lastFrame else { return false }
    return now - lastFrame > lifetime
  }

  /// During warm-up ARKit may still show a frame from the previous run. It says nothing about this run.
  func framesStopped(currentFrame: Double?, waitingForFrame: Bool, at now: Double) -> Bool {
    if framesExpired(at: now) { return true }
    guard let currentFrame, currentFrame >= startedAt else { return waitingForFrame }
    return now - currentFrame > lifetime
  }

  /// A queued success cannot outlive a delegate loss or the frame deadline, even before the main task runs.
  func canAdmit(at now: Double) -> Bool {
    lastFrame != nil && !framesExpired(at: now) && trackingNormal == true && !failed && !interruption.active && !breaks.any
  }

  /// Whether a frame captured at `timestamp` may be read now: the delegate has delivered a frame of this run within
  /// the lifetime before it. A recovered frame after an undelivered gap is never read under the identity from
  /// before the gap; the gap is acted on when it is delivered.
  func mayRead(_ timestamp: Double) -> Bool {
    guard !failed, let lastFrame else { return false }
    return timestamp - lastFrame <= lifetime
  }
}

/// TraceBuddyEvidenceStream shared between ARKit's delegate queue and the main actor, with the raw tracking
/// state (ARCamera.TrackingState in the view) kept beside it in the same delivery order.
final class TraceBuddyEvidenceMonitor<State>: @unchecked Sendable {
  private let lock = NSLock()
  private var stream: TraceBuddyEvidenceStream
  private var state: State?
  private var applyingBreak = false

  init(lifetime: Double) { stream = TraceBuddyEvidenceStream(lifetime: lifetime) }

  private func locked<T>(_ body: (inout TraceBuddyEvidenceStream) -> T) -> T {
    lock.lock(); defer { lock.unlock() }
    return body(&stream)
  }

  func restart(at time: Double, marker: Bool) {
    lock.lock(); stream.restart(at: time, marker: marker); state = nil; lock.unlock()
  }
  func setMarker(_ value: Bool) { locked { $0.setMarker(value) } }
  func record(frame timestamp: Double, state value: State, normal: Bool, markerTracked: Bool, receivedAt: Double) {
    lock.lock()
    let before = stream.lastFrame
    stream.record(frame: timestamp, normal: normal, markerTracked: markerTracked, receivedAt: receivedAt)
    if stream.lastFrame != before { state = value }
    lock.unlock()
  }
  func record(tracking value: State, normal: Bool) {
    lock.lock(); stream.record(trackingNormal: normal); state = value; lock.unlock()
  }
  func record(interrupted active: Bool) { locked { $0.record(interrupted: active) } }
  func recordFailure() { locked { $0.recordFailure() } }
  func takeFailure() -> Bool { locked { $0.takeFailure() } }
  func canAdmit(at now: Double) -> Bool {
    lock.lock(); defer { lock.unlock() }
    return !applyingBreak && stream.canAdmit(at: now)
  }

  /// Only the main actor drains breaks. Keep admission closed until it has retired the ledger hold.
  /// Do not hold this lock during apply, which can publish to the registry. New losses stay in the stream.
  func applyBreaks(_ apply: (TraceBuddyEvidenceStream.Breaks) -> Bool) -> Bool {
    lock.lock()
    let breaks = stream.takeBreaks()
    applyingBreak = breaks.any
    lock.unlock()
    defer {
      if breaks.any {
        lock.lock(); applyingBreak = false; lock.unlock()
      }
    }
    return apply(breaks)
  }

  func takeInterruption() -> TraceBuddyEvidenceStream.Interruption { locked { $0.takeInterruption() } }
  /// The latest tracking state delivered in this run, nil before the first.
  var latestState: State? { lock.lock(); defer { lock.unlock() }; return state }
  func continuity(through target: Double, currentFrame: Double?, currentNormal: Bool, now: Double) -> TraceBuddyEvidenceStream.Continuity {
    locked { $0.continuity(through: target, currentFrame: currentFrame, currentNormal: currentNormal, now: now) }
  }
  /// A new camera frame cannot extend the life of an undelivered observation.
  func deadline(currentFrame: Double) -> Double {
    locked { min(currentFrame, $0.lastFrame ?? currentFrame) + $0.lifetime }
  }
  func framesStopped(currentFrame: Double?, waitingForFrame: Bool, at now: Double) -> Bool {
    locked { $0.framesStopped(currentFrame: currentFrame, waitingForFrame: waitingForFrame, at: now) }
  }
  func framesExpired(at now: Double) -> Bool { locked { $0.framesExpired(at: now) } }
  func mayRead(_ timestamp: Double) -> Bool { locked { $0.mayRead(timestamp) } }
}
