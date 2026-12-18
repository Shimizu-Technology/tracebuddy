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

/// Whether the ordinary preview's own session is verifiably stopped: its release acknowledged success, or it
/// never held one, and it hasn't asked for the camera since. Which intent that stop may serve, and whether the
/// app stayed in front since that intent, is TraceBuddyHandoffAuthority's decision.
struct TraceBuddyStopWitness: Equatable, Sendable {
  private(set) var verified = false

  /// The view asked for the camera or was granted it, or the app resigned active: nothing is verified.
  mutating func cameraWanted() { verified = false }

  /// This view's release finished. `stopped` is the session's own answer.
  mutating func released(stopped: Bool) { verified = stopped }

  /// The view holds nothing and runs nothing (it never started, or only waited).
  mutating func idle() { verified = true }
}

/// One intentional switch from the ordinary preview to Stick to paper, from the tap to the AR camera's first
/// start. Start and Try again open an intent on the JavaScript thread, and only while the app is natively
/// active; resigning active ends every intent not yet admitted, on the main thread, before JavaScript hears of
/// it, and coming back restores none. Each later step checks the same intent: the preview certifies its verified
/// stop for it, JavaScript departs with it right before navigating, and the AR view admits it at its first camera
/// start. A short lock serializes every call; nothing waits for the main thread.
final class TraceBuddyHandoffAuthority: @unchecked Sendable {
  static let shared = TraceBuddyHandoffAuthority()

  enum Phase: Equatable, Sendable {
    /// Waiting for the preview's verified stop.
    case awaitingStop
    /// The preview certified its stop for this intent.
    case stopped
    /// JavaScript is navigating to Stick to paper with it.
    case departed
    /// The AR view started its camera under it: from here the AR screen owns the camera like any other.
    case admitted
  }

  private let lock = NSLock()
  private var active = false
  private var issued = 0
  private var intent: (id: Int, phase: Phase)?

  private func locked<T>(_ body: () -> T) -> T {
    lock.lock()
    defer { lock.unlock() }
    return body()
  }

  /// didBecomeActive (or the first look at the app). Restores no intent.
  func becameActive() { locked { active = true } }

  /// willResignActive: every intent short of admission ends.
  func resignedActive() {
    locked {
      active = false
      if intent?.phase != .admitted { intent = nil }
    }
  }

  /// A new intent for Start or Try again, replacing any other; nil while the app isn't active.
  func begin() -> Int? {
    locked {
      guard active else { return nil }
      issued += 1
      intent = (issued, .awaitingStop)
      return issued
    }
  }

  /// Cancel, Back, leaving: this intent ends wherever it is.
  func end(_ id: Int) { locked { if intent?.id == id { intent = nil } } }

  /// The preview's verified stop, for the intent it was asked to stop for. True while that intent is current.
  func certifyStop(_ id: Int) -> Bool {
    locked {
      guard active, let current = intent, current.id == id else { return false }
      if current.phase == .awaitingStop { intent = (id, .stopped) }
      return intent?.phase == .stopped
    }
  }

  /// The preview no longer reports that stop (it wants the camera, or lost its window).
  func uncertify(_ id: Int) { locked { if let current = intent, current.id == id, current.phase == .stopped { intent = (id, .awaitingStop) } } }

  /// JavaScript, right before navigating: true once, for a certified intent while the app is active.
  func depart(_ id: Int) -> Bool {
    locked {
      guard active, let current = intent, current.id == id, current.phase == .stopped else { return false }
      intent = (id, .departed)
      return true
    }
  }

  /// The AR view at its camera start: true for the departed intent while the app is active, and again for a
  /// later AR view on the same admitted screen (a new guide). False for anything ended, replaced or interrupted.
  func admit(_ id: Int) -> Bool {
    locked {
      guard let current = intent, current.id == id else { return false }
      if current.phase == .admitted { return true }
      guard active, current.phase == .departed else { return false }
      intent = (id, .admitted)
      return true
    }
  }
}

/// What the ordinary preview's reported state carries as its token: the release key, while the view reports a
/// verified stop it can present (in a window, the app active and nothing concealed) and the authority certifies
/// that stop for the key's intent. Any other report withdraws an earlier certification. Whichever order the
/// `active` and `releaseKey` props arrive in, only the report made with both in place carries the token.
struct TraceBuddyStopCertificate: Equatable, Sendable {
  private(set) var certified: Int?

  mutating func token(stopped: Bool, presentable: Bool, key: Int, authority: TraceBuddyHandoffAuthority) -> Int? {
    if let earlier = certified, !stopped || earlier != key {
      authority.uncertify(earlier)
      certified = nil
    }
    guard stopped, presentable, authority.certifyStop(key) else { return nil }
    certified = key
    return key
  }
}

/// The private AR view's part in a handoff. Its `handoffIntent` prop says whether it was opened by one (a
/// positive intent) or by an explicit route that needs none (0, the private dev kit). Until the prop arrives the
/// view doesn't ask for the camera, so the order in which React Native sets `active` and `handoffIntent` can't
/// start AR on the wrong terms. A handoff that fails admission expires for good: no foreground, window or prop
/// change revives it.
struct TraceBuddyARAdmission: Equatable, Sendable {
  private(set) var intent: Int?
  private(set) var expired = false

  /// The view may ask the camera coordinator for a grant.
  var mayRequest: Bool { intent != nil && !expired }

  /// A negative value names no valid intent: it expires at once.
  mutating func setIntent(_ value: Int) {
    guard intent != value else { return }
    intent = value
    if value < 0 { expired = true }
  }

  /// At the grant, right before the AR session runs. False expires the handoff.
  mutating func admit(_ authority: TraceBuddyHandoffAuthority) -> Bool {
    guard let intent, !expired else { return false }
    // The authority keeps an admitted screen valid across foregrounding, but only until it leaves.
    if intent == 0 || authority.admit(intent) { return true }
    expired = true
    return false
  }
}

/// Numbers each run of the capture session. The engine bumps it on its queue whenever it starts or stops the
/// session. The notification thread records the run and revokes pending stills in one operation,
/// before waiting behind configuration or photo encoding on the engine queue.
final class TraceBuddyRunCounter: @unchecked Sendable {
  private let lock = NSLock()
  private var value = 0
  private var revision = 0

  var stillRevision: Int {
    lock.lock()
    defer { lock.unlock() }
    return revision
  }

  @discardableResult
  func revokeStills() -> Int {
    lock.lock()
    defer { lock.unlock() }
    revision += 1
    return value
  }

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
    revision += 1
    return value
  }
}
