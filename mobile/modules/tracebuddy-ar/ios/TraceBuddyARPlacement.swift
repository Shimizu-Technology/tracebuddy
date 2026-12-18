import Foundation

/// Where a placement request came from: the mounted view (`viewKey`, assigned by JS) and the AR session the
/// preview it was based on was observed in. Both travel with every preview, request and answer (#94).
struct TraceBuddyPlacementOrigin: Equatable {
  let view: Int
  let session: Int
}

/// A placement request from the `placeRequest` prop (Stick to paper and the private dev kit). The attempt, view
/// and session arrive as one object, so prop delivery order can never pair an attempt with another session.
/// `relocks`: after an intentional Unlock, the attempt whose held placement this one confirms (0: place afresh).
struct TraceBuddyPlaceRequest: Equatable {
  let attempt: Int
  let origin: TraceBuddyPlacementOrigin
  let relocks: Int

  init(attempt: Int, origin: TraceBuddyPlacementOrigin, relocks: Int = 0) {
    self.attempt = attempt
    self.origin = origin
    self.relocks = relocks
  }

  init?(_ value: [String: Any]?) {
    func int(_ key: String) -> Int? {
      guard let number = value?[key] as? NSNumber, number.doubleValue == number.doubleValue.rounded() else { return nil }
      return number.intValue
    }
    guard let attempt = int("attempt"), let view = int("view"), let session = int("session") else { return nil }
    let relocks = value?["relocks"] == nil ? 0 : int("relocks")
    guard let relocks else { return nil }
    self.init(attempt: attempt, origin: .init(view: view, session: session), relocks: relocks)
  }
}

/// The AR view's placement attempts (#94). JS numbers every placement request and cancels through an attempt
/// number; this ledger keeps both high-water marks. A cancelled, superseded, refused, failed or lost attempt can
/// never place or keep a lock, and each new attempt needs a camera observation captured after the last
/// invalidation. Every placement is bound to the view and AR session it was requested from: a request from
/// another view or session, or delayed across a restart, is refused and acknowledged as void.
/// Times are ARFrame timestamps, on the same monotonic clock as CACurrentMediaTime.
struct TraceBuddyPlacementLedger {
  struct Hold: Equatable {
    let attempt: Int
    let session: Int
  }

  enum Request: Equatable {
    /// An old, superseded or already cancelled attempt: nothing changes.
    case ignored
    case accepted
    /// A relock the phone confirmed: its own, uncancelled hold is still there, kept exactly where it is.
    case relocked
    /// From another view or session, or a relock of a hold that is gone: void through it, so JS hears at once.
    case refused
  }

  /// What a camera observation in an unlocked, normally tracking session does.
  enum Evaluation: Equatable {
    /// Captured before the last invalidation: not evidence. A pending attempt keeps waiting.
    case waiting
    /// No paper, nothing pending.
    case nothing
    /// No paper for the pending attempt: it was evaluated and failed, and is void.
    case retired(Int)
    case preview
    case locked(Int)
  }

  /// The view's identity, from JS (`viewKey`). 0 until it arrives.
  private(set) var view = 0
  /// A placement generation spans only uninterrupted tracking within a single AR session.
  private(set) var session = 0
  private var hasUsableObservation = false
  /// The latest placement request heard, reported to JS as `placeRevision`.
  private(set) var requested = 0
  /// Every attempt up to this one is void (cancelled, refused, failed or lost), reported as `cancelRevision`.
  private(set) var cancelledThrough = 0
  /// The accepted request still waiting for a fresh observation.
  private(set) var pending: Hold?
  /// The attempt whose placement holds the guide on the paper.
  private(set) var locked: Hold?
  /// A candidate must be observed after this time: the last invalidation of any kind.
  private(set) var observationFloor = -Double.infinity

  var origin: TraceBuddyPlacementOrigin { .init(view: view, session: session) }

  /// Whether a placement holds the guide in the current session.
  var holdsLock: Bool { locked?.session == session }

  mutating func request(_ attempt: Int, origin: TraceBuddyPlacementOrigin, now: Double) -> Request {
    request(.init(attempt: attempt, origin: origin), now: now)
  }

  /// A placement request, refused unless it comes from this view and AR session's latest preview. A relock is
  /// confirmed only while this view and session still hold exactly the attempt it names; it then takes over
  /// that placement as it is. Anything else that held is dropped: a new attempt needs its own, later observation.
  mutating func request(_ request: TraceBuddyPlaceRequest, now: Double) -> Request {
    let attempt = request.attempt
    guard attempt > requested, attempt > cancelledThrough else { return .ignored }
    let held = locked
    if request.relocks > 0, request.origin == origin, holdsLock, held?.attempt == request.relocks, requested == request.relocks {
      requested = attempt
      locked = Hold(attempt: attempt, session: session)
      return .relocked
    }
    requested = attempt
    if held != nil { observationFloor = max(observationFloor, now) }
    locked = nil
    pending = nil
    guard request.relocks == 0, request.origin == origin else {
      voidThrough(attempt, now: now)
      return .refused
    }
    pending = Hold(attempt: attempt, session: session)
    return .accepted
  }

  /// JS cancelled every attempt through `attempt`: drop a pending or held placement from them. Later
  /// observations only. Returns whether the high-water mark moved (and so needs acknowledging).
  mutating func cancel(through attempt: Int, now: Double) -> Bool {
    guard attempt > cancelledThrough else { return false }
    cancelledThrough = attempt
    if let held = pending, held.attempt <= attempt { pending = nil }
    if let held = locked, held.attempt <= attempt { locked = nil }
    observationFloor = max(observationFloor, now)
    return true
  }

  /// The camera's evidence of the paper broke (limited tracking, stale frames, the marker out of view). Nothing
  /// pending or held survives it, even an intentionally unlocked placement: tracking that comes back needs a new
  /// observation and a new attempt. Returns whether a placement was voided.
  mutating func evidenceLost(now: Double) -> Bool {
    // A Lock from the last preview may still be in transit, before we have a pending attempt.
    // Rotate its generation once per gap, not on every limited frame.
    retirePreview()
    observationFloor = max(observationFloor, now)
    guard pending != nil || locked != nil else { return false }
    voidThrough(requested, now: now)
    return true
  }

  /// The AR session was lost, restarted or reset: a new generation, and nothing from the old one keeps authority.
  mutating func sessionEnded(now: Double) -> Bool {
    session += 1
    hasUsableObservation = false
    return evidenceLost(now: now)
  }

  /// A new identity from JS (a remounted view): like a new session, and requests for another view are refused.
  mutating func setView(_ key: Int, now: Double) -> Bool {
    guard key != view else { return false }
    view = key
    return sessionEnded(now: now)
  }

  /// Whether an observation captured at `timestamp` is later than the last invalidation.
  func isAfterInvalidation(_ timestamp: Double?) -> Bool {
    guard let timestamp else { return false }
    return timestamp > observationFloor
  }

  /// One observation of the paper (or its absence) in a normally tracking session with no lock held.
  /// `canPlace`: the guide could be placed on this observation now (guide ready, candidate fresh). The first
  /// eligible frame decides a pending attempt: paper locks it, no paper retires it, so a later surface can never
  /// lock it without a new request. Frames from before the last invalidation leave it waiting.
  mutating func evaluate(observedAt timestamp: Double?, found: Bool, canPlace: Bool, now: Double) -> Evaluation {
    guard isAfterInvalidation(timestamp) else { return .waiting }
    guard found else {
      guard let held = pending else {
        // A tap on the last preview may still be crossing the bridge: the miss ends that preview's authority,
        // so the tap is refused even if the paper is found again before it arrives.
        retirePreview()
        return .nothing
      }
      // The tap arrived and its first eligible frame failed. It is the only one the preview could have sent
      // (the screen waits for this answer), so the preview's origin stays and the screen hears "no paper".
      hasUsableObservation = false
      voidThrough(held.attempt, now: now)
      return .retired(held.attempt)
    }
    guard canPlace else { return .preview }
    hasUsableObservation = true
    guard let held = pending, held.session == session, held.attempt > cancelledThrough else { return .preview }
    pending = nil
    locked = held
    return .locked(held.attempt)
  }

  /// The last preview stops being authority for a tap: rotate the generation once per gap, so a tap still in
  /// transit from it is refused, not on every limited or missed frame.
  private mutating func retirePreview() {
    guard hasUsableObservation else { return }
    session += 1
    hasUsableObservation = false
  }

  private mutating func voidThrough(_ attempt: Int, now: Double) {
    pending = nil
    locked = nil
    requested = max(requested, attempt)
    cancelledThrough = max(cancelledThrough, attempt)
    observationFloor = max(observationFloor, now)
  }
}

/// The ARFrames the session delivers (#94). A gap between two of them longer than the frame lifetime breaks the
/// evidence, even when the watchdog runs late and fresh frames arrive first. Frames are recorded as delivered,
/// before the main-actor gate drops any, so a busy main thread is never mistaken for a gap.
struct TraceBuddyFrameStream {
  let lifetime: Double
  private var startedAt = -Double.infinity
  private var last: Double?
  private var gap = false

  init(lifetime: Double) { self.lifetime = lifetime }

  /// A new run of the session: earlier frames and gaps no longer count.
  mutating func restart(at time: Double) {
    startedAt = time
    last = nil
    gap = false
  }

  mutating func record(_ timestamp: Double) {
    guard timestamp >= startedAt else { return }
    if let last {
      guard timestamp > last else { return }
      if timestamp - last > lifetime { gap = true }
    }
    last = timestamp
  }

  /// Whether a gap happened since the last call.
  mutating func takeGap() -> Bool {
    defer { gap = false }
    return gap
  }
}

/// TraceBuddyFrameStream shared between ARKit's delegate queue and the main actor.
final class TraceBuddyFrameStreamMonitor: @unchecked Sendable {
  private let lock = NSLock()
  private var stream: TraceBuddyFrameStream

  init(lifetime: Double) { stream = TraceBuddyFrameStream(lifetime: lifetime) }

  func restart(at time: Double) { lock.lock(); stream.restart(at: time); lock.unlock() }
  func record(_ timestamp: Double) { lock.lock(); stream.record(timestamp); lock.unlock() }
  func takeGap() -> Bool { lock.lock(); defer { lock.unlock() }; return stream.takeGap() }
}
