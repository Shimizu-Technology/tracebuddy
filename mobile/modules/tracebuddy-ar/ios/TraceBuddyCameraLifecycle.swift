import Foundation

// The ordinary camera view's decisions that don't need a camera, so tests/CameraGrantLedgerCheck.swift can run
// them on a Mac without Expo: what state the view reports, which stops may open Stick to paper, and whether an
// AVCaptureSession notification still describes the session the view shows.

/// Why the ordinary preview stopped asking for the camera; cleared when the screen, the app or Try again
/// changes something.
enum TraceBuddyCameraLatch: Equatable, Sendable {
  /// No camera device (the Simulator).
  case noCamera
  case denied
  /// Starting failed, the session failed, or its stop failed.
  case failed
  /// Another camera asked while this one still wanted it.
  case preempted
  /// The app resigned active before this request's session started: the grant is given back.
  case inactive
}

/// What the ordinary preview knows about itself when it reports a state.
struct TraceBuddyCameraFacts: Equatable, Sendable {
  /// The screen wants frames (`active` prop).
  var active = false
  var requested = false
  var holding = false
  var running = false
  /// Frames are actually showing: the reveal gate passed and the layer is visible.
  var revealed = false
  var releasing = false
  /// This view's own session stopped (its release acknowledged success, or it never held one), within the
  /// current uninterrupted active interval, and nothing has been asked since.
  var verifiedStopped = false
  var blocked = false
  var interrupted = false
  var concealed = false
  var latch: TraceBuddyCameraLatch?
}

enum TraceBuddyCameraReport {
  /// The state the view reports to JavaScript. `stopped` only for a verified stop: a stop still in flight, a
  /// failed stop being retried or a prop change alone report `stopping`. `live` only while frames show.
  static func state(_ facts: TraceBuddyCameraFacts) -> String {
    switch facts.latch {
    case .noCamera?: return "none"
    case .denied?: return "denied"
    case .failed?: return "failed"
    default: break
    }
    if facts.releasing { return "stopping" }
    if facts.latch == .preempted { return "blocked" }
    if !facts.active { return facts.verifiedStopped ? "stopped" : "stopping" }
    if facts.latch == .inactive || !facts.requested { return "interrupted" }
    if facts.blocked { return "blocked" }
    if !facts.holding { return "waiting" }
    if !facts.running { return "starting" }
    if facts.interrupted || facts.concealed { return "interrupted" }
    if !facts.revealed { return "starting" }
    return "live"
  }
}

/// Whether the ordinary preview's own session is verifiably stopped for the screen's current stop attempt
/// (release key), within one uninterrupted active interval. Resigning active forgets it and taints the attempt:
/// neither a release that finishes after coming back nor an idle view re-verifies it. Only a new attempt from the
/// screen (a new release key: Try again, or a new Stick to paper) starts clean.
struct TraceBuddyStopWitness: Equatable, Sendable {
  private(set) var verified = false
  private var attemptInterrupted = false

  /// The screen made a new stop attempt (a new release key).
  mutating func newAttempt() { attemptInterrupted = false }

  /// The view asked for the camera or was granted it: nothing is stopped.
  mutating func cameraWanted() { verified = false }

  /// The app resigned active.
  mutating func resignActive() {
    verified = false
    attemptInterrupted = true
  }

  /// This view's release finished. `stopped` is the session's own answer.
  mutating func released(stopped: Bool, appActive: Bool) {
    verified = stopped && appActive && !attemptInterrupted
  }

  /// The view holds nothing and runs nothing (it never started, or only waited).
  mutating func idle(appActive: Bool) {
    if appActive && !attemptInterrupted { verified = true }
  }
}

/// The one stop that may open Stick to paper. The ordinary preview certifies its verified stop only while the
/// app is active; resigning active revokes it at once on the main thread, before JavaScript hears anything, and
/// coming back doesn't restore it. JavaScript consumes the token right before it navigates, from its own thread:
/// a short lock, no main-thread hop. At most one token is valid, and each is used once.
final class TraceBuddyReleaseAuthority: @unchecked Sendable {
  static let shared = TraceBuddyReleaseAuthority()

  private let lock = NSLock()
  private var issued = 0
  private var valid: Int?

  /// A new token for a verified stop. Any earlier token is no longer valid.
  func certify() -> Int {
    lock.lock()
    defer { lock.unlock() }
    issued += 1
    valid = issued
    return issued
  }

  func revoke(_ token: Int) {
    lock.lock()
    defer { lock.unlock() }
    if valid == token { valid = nil }
  }

  /// The app resigned active or went away: no earlier stop opens anything.
  func revokeAll() {
    lock.lock()
    defer { lock.unlock() }
    valid = nil
  }

  /// True once, for the currently valid token.
  func consume(_ token: Int) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    guard valid == token else { return false }
    valid = nil
    return true
  }
}

/// Numbers each run of the capture session. The engine bumps it on its queue whenever it starts or stops the
/// session; a notification from AVFoundation, which can arrive on any thread, reads it on arrival and carries it
/// to the main actor, where only the view's live run applies it.
final class TraceBuddyRunCounter: @unchecked Sendable {
  private let lock = NSLock()
  private var value = 0

  var current: Int {
    lock.lock()
    defer { lock.unlock() }
    return value
  }

  @discardableResult
  func next() -> Int {
    lock.lock()
    defer { lock.unlock() }
    value += 1
    return value
  }

  /// A session notification from `run` still describes the view's live session.
  static func applies(_ run: Int, to liveRun: Int?) -> Bool { liveRun == run }
}
