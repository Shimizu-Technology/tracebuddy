import Foundation

/// The AR view's placement steps that wait for ARKit's delegate (#94, timing recheck of #140 at c563c21). A reading
/// of a frame (a surface raycast or the marker) and a relock each wait for one fixed frame: the frame the reading was
/// taken from, or the newest frame when the relock arrived. Either counts only once the delegate has delivered
/// through that frame with nothing broken before it, so a recovered frame can never place or confirm under the
/// identity from before a gap, and a delegate that is always a frame behind the session still catches up: the
/// target never moves. Only a transform and a capture time are kept, never an ARFrame. Generic over the transform so
/// the checks run it without ARKit.
struct TraceBuddyPlacementFlow<Transform> {
  struct Reading {
    /// nil: the frame showed no paper (or no tracked marker).
    let transform: Transform?
    let observedAt: Double
  }

  /// A reading or relock after its frame was checked.
  enum Step<Value> {
    /// The delegate hasn't delivered that frame yet: keep it, and read nothing newer meanwhile.
    case waiting
    /// The evidence broke before or at that frame, or the frame never arrived in time: void what is placed.
    case lost
    case ready(Value)
  }

  /// The evidence's continuity through a frame's capture time (TraceBuddyEvidenceStream.continuity(through:)).
  typealias Check = (Double) -> TraceBuddyEvidenceStream.Continuity

  var ledger = TraceBuddyPlacementLedger()
  /// The reading waiting for its frame. A newer frame is read only once it is settled.
  private(set) var reading: Reading?
  /// The relock waiting for its frame, and that frame's capture time.
  private(set) var relock: TraceBuddyPlaceRequest?
  private(set) var relockThrough = -Double.infinity

  /// What to do after the latest break (frames stopped, marker not seen), kept on every later report of it,
  /// including the acknowledgement of a request refused or cancelled because of it, until real recovery.
  private(set) var guidance: String?

  /// Fresh limited tracking has its own advice (motion, light or relocalization). A late acknowledgement does not.
  mutating func lost(guidance message: String?, liveLimited: Bool = false) {
    if liveLimited { guidance = nil; return }
    if let message { guidance = message }
  }

  /// A verified observation, a confirmed hold or a new run: the old guidance no longer applies (a miss may set new).
  mutating func recovered(guidance message: String? = nil) { guidance = message }

  /// The message a running report shows: its own, else the current guidance.
  func message(_ own: String?) -> String? { own ?? guidance }

  /// Whether a request asks to confirm the hold this view has now; anything else goes straight to the ledger.
  func confirmsHold(_ request: TraceBuddyPlaceRequest) -> Bool {
    request.relocks > 0 && ledger.holdsLock && request.attempt > ledger.requested && request.attempt > ledger.cancelledThrough
  }

  /// A relock waits for the frame that is newest now (`newest`), never a later one.
  mutating func awaitRelock(_ request: TraceBuddyPlaceRequest, through newest: Double) {
    relock = request
    relockThrough = newest
  }

  /// The waiting relock, once its frame is delivered with nothing broken (it leaves the flow), else waiting or lost
  /// (it stays, so the loss refuses it).
  mutating func takeRelock(_ check: Check) -> Step<TraceBuddyPlaceRequest>? {
    guard let request = relock else { return nil }
    switch check(relockThrough) {
    case .unverified: return .waiting
    case .lost: return .lost
    case .continuous:
      relock = nil
      return .ready(request)
    }
  }

  /// The evidence broke or the session ended: refuse the waiting relock in the ledger. True when JS needs to hear it.
  mutating func refuseRelock(now: Double) -> Bool {
    guard let request = relock else { return false }
    relock = nil
    return ledger.request(request, now: now) != .ignored
  }

  /// A newer request, or a cancellation through `revision`, replaces the waiting relock.
  mutating func dropRelock(through revision: Int = .max) {
    if let request = relock, request.attempt <= revision { relock = nil }
  }

  /// A new Lock needs its own raycast or marker observation. A hit queued by the preview cannot
  /// satisfy it, but a queued miss must still retire the preview. Repeated props keep the chosen frame.
  mutating func requestPlacement(_ request: TraceBuddyPlaceRequest, now: Double) -> TraceBuddyPlacementLedger.Request {
    let answer = ledger.request(request, now: now)
    if answer == .accepted, reading?.transform != nil { dropReading() }
    return answer
  }

  /// Keep a reading of the newest frame until it is verified; one at a time, so its target never moves.
  mutating func hold(_ reading: Reading) {
    if self.reading == nil { self.reading = reading }
  }

  mutating func dropReading() { reading = nil }

  /// The frame the freshness watchdog waits on after a processed frame: the newest one while a fresh candidate is
  /// shown, else the frame a waiting reading needs, so a first reading after Reset that never gets its frame still
  /// ends in the stall instead of waiting with no deadline (#159). A reading is only ever taken of a frame of this
  /// run, so a frame the session still shows from the previous run never starts this deadline. nil: nothing waits.
  func watchedFrame(candidateFresh: Bool, currentFrame: Double?) -> Double? {
    if candidateFresh { return currentFrame }
    return reading?.observedAt
  }

  /// The waiting reading, once its frame is delivered with nothing broken; lost drops it too.
  mutating func takeReading(_ check: Check) -> Step<Reading>? {
    guard let held = reading else { return nil }
    switch check(held.observedAt) {
    case .unverified: return .waiting
    case .lost:
      reading = nil
      return .lost
    case .continuous:
      reading = nil
      return .ready(held)
    }
  }
}
