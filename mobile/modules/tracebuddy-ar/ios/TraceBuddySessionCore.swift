import Foundation

// The ordinary camera engine's start and session notifications, as decisions that don't need AVFoundation, so
// tests/CameraGrantLedgerCheck.swift runs this exact code on real dispatch queues with a fake session.
// TraceBuddyCaptureEngine is the production driver.

enum TraceBuddyCaptureStart: Sendable, Equatable {
  /// The session runs as `run` (TraceBuddyRunCounter); `interrupted` if it was already interrupted at start.
  case running(run: Int, interrupted: Bool)
  case noDevice
  case denied
  case failed
  /// The grant was revoked before the session started: nothing ran.
  case cancelled
}

enum TraceBuddyConfigureResult: Sendable {
  case ready
  case noDevice
  case failed
}

/// The session the core starts and samples. Every member is called on the engine queue only.
protocol TraceBuddySessionDriver: AnyObject, Sendable {
  var authorized: Bool { get }
  func configure() -> TraceBuddyConfigureResult
  /// The start is admitted for `generation`: whatever the driver tracks for it (still capture) may begin.
  func beginRun(generation: Int)
  func startRunning()
  var isRunning: Bool { get }
  var isInterrupted: Bool { get }
}

/// Starts that the main thread may still cancel. A grant arms its start synchronously before the start is
/// queued; giving the grant back (resign, relinquish, another camera's request) revokes it synchronously. The
/// engine queue claims it after configuration, immediately before `startRunning`. Under one lock exactly one side
/// wins: a revoked start never runs, and a claimed one is stopped by the release that follows.
final class TraceBuddyStartGate: @unchecked Sendable {
  private let lock = NSLock()
  private var armed: Set<Int> = []

  func arm(_ generation: Int) {
    lock.lock()
    defer { lock.unlock() }
    armed.insert(generation)
  }

  /// True if the start was still waiting and now never runs.
  @discardableResult
  func revoke(_ generation: Int) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    return armed.remove(generation) != nil
  }

  /// On the engine queue, at the start boundary: true once, if the start wasn't revoked.
  func claim(_ generation: Int) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    return armed.remove(generation) != nil
  }
}

/// A session notification, or a start, as the engine queue saw the session when it got there.
struct TraceBuddySessionSnapshot: Equatable, Sendable {
  enum Kind: Sendable { case interrupted, interruptionEnded, failed }
  let run: Int
  let kind: Kind
  let interrupted: Bool
}

/// What the ordinary preview does with a delivered snapshot.
enum TraceBuddySessionAction: Equatable, Sendable {
  /// Another run's (an earlier session, or one after the stop): changes nothing.
  case ignore
  case conceal
  case reveal
  case fail

  /// A brief interruption can end before the engine samples the session. Always retire Snap on the
  /// interruption itself. Only its recovery may reveal frames, and only if the session is ready again.
  static func of(_ snapshot: TraceBuddySessionSnapshot, liveRun: Int?) -> TraceBuddySessionAction {
    guard let liveRun, snapshot.run == liveRun else { return .ignore }
    switch snapshot.kind {
    case .failed: return .fail
    case .interrupted: return .conceal
    case .interruptionEnded: return snapshot.interrupted ? .conceal : .reveal
    }
  }
}

/// Runs the start sequence and samples notifications on one serial queue, and delivers both on `deliver` (the
/// main queue) in that order. A notification posted while the session is starting is sampled after the start
/// finishes, so the view always hears the start result first and then the session's latest state.
final class TraceBuddySessionCore: @unchecked Sendable {
  let queue: DispatchQueue
  let deliver: DispatchQueue
  let runs = TraceBuddyRunCounter()
  let gate = TraceBuddyStartGate()

  init(queue: DispatchQueue, deliver: DispatchQueue) {
    self.queue = queue
    self.deliver = deliver
  }

  /// Called on the main thread with a current grant. The start is armed before this returns.
  func start(generation: Int, driver: TraceBuddySessionDriver, completion: @escaping @Sendable (TraceBuddyCaptureStart) -> Void) {
    gate.arm(generation)
    queue.async {
      let result = self.startOnQueue(generation, driver)
      self.deliver.async { completion(result) }
    }
  }

  private func startOnQueue(_ generation: Int, _ driver: TraceBuddySessionDriver) -> TraceBuddyCaptureStart {
    let refuse = { (result: TraceBuddyCaptureStart) -> TraceBuddyCaptureStart in
      // Revoked meanwhile: nobody wants this answer any more.
      self.gate.revoke(generation) ? result : .cancelled
    }
    guard driver.authorized else { return refuse(.denied) }
    switch driver.configure() {
    case .noDevice: return refuse(.noDevice)
    case .failed: return refuse(.failed)
    case .ready: break
    }
    // The boundary: configuration can take a while, so permission and the grant are read again right here.
    guard driver.authorized else { return refuse(.denied) }
    guard gate.claim(generation) else { return .cancelled }
    driver.beginRun(generation: generation)
    let run = runs.next()
    if !driver.isRunning { driver.startRunning() }
    return driver.isRunning ? .running(run: run, interrupted: driver.isInterrupted) : .failed
  }

  /// From any thread: an AVFoundation notification, sampled on the engine queue and delivered in order.
  func observe(_ kind: TraceBuddySessionSnapshot.Kind, driver: TraceBuddySessionDriver,
               handler: @escaping @Sendable (TraceBuddySessionSnapshot) -> Void) {
    // Keep the originating run even if another start is already ahead of this read on the queue.
    let run = kind == .interruptionEnded ? runs.current : runs.revokeStills()
    queue.async {
      let snapshot = TraceBuddySessionSnapshot(run: run, kind: kind, interrupted: driver.isInterrupted)
      self.deliver.async { handler(snapshot) }
    }
  }
}

/// The ordinary preview's bounded look for its preview connection, scoped to one session run. A new run starts
/// with no pending look and a full budget; a look scheduled for an earlier run neither blocks nor clears the
/// current run's look when it fires.
struct TraceBuddyConnectionProbe: Equatable, Sendable {
  static let limit = 20

  enum Step: Equatable, Sendable {
    /// Look again later with this id.
    case schedule(Int)
    /// A look for this run is already scheduled.
    case pending
    /// The budget for this run is spent: report a failure, which offers Try again.
    case giveUp
  }

  private var run: Int?
  private var waits = 0
  private var pending: Int?
  private var issued = 0

  /// A new session run (or none): forget the earlier run's look and budget.
  mutating func begin(run: Int?) {
    self.run = run
    waits = 0
    pending = nil
  }

  /// The connection is there: the budget starts again for any later wait in this run.
  mutating func connected() {
    waits = 0
  }

  mutating func needConnection() -> Step {
    guard run != nil else { return .pending }
    if pending != nil { return .pending }
    guard waits < Self.limit else {
      waits = 0
      return .giveUp
    }
    waits += 1
    issued += 1
    pending = issued
    return .schedule(issued)
  }

  /// A scheduled look fired: true only for the current run's pending look, which it clears.
  mutating func fired(_ id: Int) -> Bool {
    guard pending == id else { return false }
    pending = nil
    return true
  }
}
