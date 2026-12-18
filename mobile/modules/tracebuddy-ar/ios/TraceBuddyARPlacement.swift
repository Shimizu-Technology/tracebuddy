import Foundation

/// The AR view's placement attempts (#94). JS numbers every placement request and cancels through an attempt
/// number; this ledger keeps both high-water marks. A cancelled, superseded or lost attempt can never place or
/// keep a lock, and each new attempt needs a camera observation captured after the last invalidation. Every
/// placement is bound to the AR session generation it was requested in: a lost or restarted session voids it.
/// Times are ARFrame timestamps, on the same monotonic clock as CACurrentMediaTime.
struct TraceBuddyPlacementLedger {
  struct Hold: Equatable {
    let attempt: Int
    let session: Int
  }

  /// The latest placement request accepted, reported to JS as `placeRevision`.
  private(set) var requested = 0
  /// Every attempt up to this one is void (cancelled by JS or lost with its session), reported as
  /// `cancelRevision`: the acknowledgement JS waits for before it places again.
  private(set) var cancelledThrough = 0
  /// The accepted request still waiting for a fresh observation.
  private(set) var pending: Hold?
  /// The attempt whose placement holds the guide on the paper.
  private(set) var locked: Hold?
  /// A candidate must be observed after this time: the last cancellation, superseded lock or lost session.
  private(set) var observationFloor = -Double.infinity

  /// A placement request. Refuses superseded and cancelled attempts. A new attempt never inherits an earlier
  /// lock: it drops it and needs its own, later observation. Returns whether the request was accepted.
  mutating func request(_ attempt: Int, session: Int, now: Double) -> Bool {
    guard attempt > requested, attempt > cancelledThrough else { return false }
    requested = attempt
    if locked != nil {
      locked = nil
      observationFloor = max(observationFloor, now)
    }
    pending = Hold(attempt: attempt, session: session)
    return true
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

  /// The AR session was lost, restarted or reset: nothing requested or placed in it keeps authority, and the
  /// phone records the void attempts itself. Returns whether a placement was voided.
  mutating func sessionEnded(now: Double) -> Bool {
    observationFloor = max(observationFloor, now)
    guard pending != nil || locked != nil else { return false }
    pending = nil
    locked = nil
    cancelledThrough = max(cancelledThrough, requested)
    return true
  }

  /// Whether an observation captured at `timestamp` is later than the last invalidation.
  func isAfterInvalidation(_ timestamp: Double?) -> Bool {
    guard let timestamp else { return false }
    return timestamp > observationFloor
  }

  /// Lock the pending attempt with a candidate observed at `timestamp` in `session`. Only the current session's
  /// pending, uncancelled attempt and an observation after the last invalidation qualify.
  mutating func lock(session: Int, observedAt timestamp: Double?) -> Int? {
    guard let held = pending, held.session == session, held.attempt > cancelledThrough,
          isAfterInvalidation(timestamp) else { return nil }
    pending = nil
    locked = held
    return held.attempt
  }

  /// Whether a placement holds the guide in `session`.
  func holds(session: Int) -> Bool {
    locked?.session == session
  }
}
