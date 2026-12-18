import Foundation

/// Where a placement request came from: the mounted view (`viewKey`, assigned by JS) and the AR session the
/// preview it was based on was observed in. Both travel with every preview, request and answer (#94).
struct TraceBuddyPlacementOrigin: Equatable {
  let view: Int
  let session: Int
}

/// A placement request from Stick to paper's `placeRequest` prop. The attempt, view and session arrive as one
/// object, so prop delivery order can never pair an attempt with another session.
struct TraceBuddyPlaceRequest: Equatable {
  let attempt: Int
  let origin: TraceBuddyPlacementOrigin

  init(attempt: Int, origin: TraceBuddyPlacementOrigin) {
    self.attempt = attempt
    self.origin = origin
  }

  init?(_ value: [String: Any]?) {
    func int(_ key: String) -> Int? {
      guard let number = value?[key] as? NSNumber, number.doubleValue == number.doubleValue.rounded() else { return nil }
      return number.intValue
    }
    guard let attempt = int("attempt"), let view = int("view"), let session = int("session") else { return nil }
    self.init(attempt: attempt, origin: .init(view: view, session: session))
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
    /// From another view or session: void through it, so JS hears at once.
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

  /// A placement request. `origin` nil is the private dev kit's integer request, bound to the current session.
  mutating func request(_ attempt: Int, origin: TraceBuddyPlacementOrigin?, now: Double) -> Request {
    guard attempt > requested, attempt > cancelledThrough else { return .ignored }
    requested = attempt
    // A new attempt supersedes any earlier lock: it needs its own, later observation.
    if locked != nil { observationFloor = max(observationFloor, now) }
    locked = nil
    pending = nil
    guard origin == nil || origin == self.origin else {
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
    if hasUsableObservation {
      session += 1
      hasUsableObservation = false
    }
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
      guard let held = pending else { return .nothing }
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

  private mutating func voidThrough(_ attempt: Int, now: Double) {
    pending = nil
    locked = nil
    requested = max(requested, attempt)
    cancelledThrough = max(cancelledThrough, attempt)
    observationFloor = max(observationFloor, now)
  }
}
