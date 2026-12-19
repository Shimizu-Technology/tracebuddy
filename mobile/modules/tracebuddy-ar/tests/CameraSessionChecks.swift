import Foundation

// #93 correctness recheck on 8a70aa6: the handoff intent, the start gate, startup ordering and the connection
// probe, through the same components the camera view, the AR view and the capture engine call. Run from
// CameraGrantLedgerCheck.main (see the command at the top of that file).

/// A capture session stand-in for TraceBuddySessionCore. Every member runs on the engine queue, as in production.
private final class FakeSession: TraceBuddySessionDriver, @unchecked Sendable {
  private let lock = NSLock()
  private var _authorized = true
  private var _running = false
  private var _interrupted = false
  private(set) var startCount = 0
  /// Runs inside configure(), on the engine queue: a slow configuration that something happens during.
  var duringConfigure: (() -> Void)?
  /// Runs inside startRunning(), on the engine queue: AVFoundation posting notifications while it starts.
  var duringStart: (() -> Void)?

  var authorized: Bool {
    get { lock.lock(); defer { lock.unlock() }; return _authorized }
    set { lock.lock(); _authorized = newValue; lock.unlock() }
  }
  var interruptedNow: Bool {
    get { lock.lock(); defer { lock.unlock() }; return _interrupted }
    set { lock.lock(); _interrupted = newValue; lock.unlock() }
  }
  var isRunning: Bool { lock.lock(); defer { lock.unlock() }; return _running }
  var isInterrupted: Bool { interruptedNow }

  func configure() -> TraceBuddyConfigureResult {
    duringConfigure?()
    return .ready
  }
  func beginRun(generation: Int) {}
  func startRunning() {
    lock.lock()
    startCount += 1
    _running = true
    lock.unlock()
    duringStart?()
  }
}

/// What the view did with what it was delivered, in delivery order.
private final class Delivered: @unchecked Sendable {
  private let lock = NSLock()
  private var items: [String] = []
  private var start: TraceBuddyCaptureStart?
  private var snapshots: [TraceBuddySessionSnapshot] = []
  func started(_ result: TraceBuddyCaptureStart) { lock.lock(); start = result; items.append("start"); lock.unlock() }
  func snapshot(_ value: TraceBuddySessionSnapshot) { lock.lock(); snapshots.append(value); items.append("event"); lock.unlock() }
  var order: [String] { lock.lock(); defer { lock.unlock() }; return items }
  var result: TraceBuddyCaptureStart? { lock.lock(); defer { lock.unlock() }; return start }
  var events: [TraceBuddySessionSnapshot] { lock.lock(); defer { lock.unlock() }; return snapshots }
}

enum CameraSessionChecks {
  static func expect(_ condition: Bool, _ message: String) { CameraGrantLedgerCheck.expect(condition, message) }

  static func run() {
    handoff()
    certificate()
    admission()
    startGate()
    startupOrdering()
    delayedObservation()
    connectionProbe()
  }

  // Finding 1. Start and Try again open an intent bound to the native active period; certify, depart and admit
  // all check that same intent.
  static func handoff() {
    // The ordinary path.
    do {
      let authority = TraceBuddyHandoffAuthority()
      authority.becameActive()
      let intent = authority.begin()!
      expect(authority.certifyStop(intent), "the preview's stop for this intent")
      expect(authority.depart(intent), "JavaScript departs with it")
      expect(authority.admit(intent), "the AR view admits it")
    }
    // A delayed release key: the intent opens, the app goes inactive and active again, and only then does the
    // preview hear the key and find itself stopped. The old intent stays dead; a new tap works.
    do {
      let authority = TraceBuddyHandoffAuthority()
      authority.becameActive()
      let old = authority.begin()!
      authority.resignedActive()
      authority.becameActive()
      expect(!authority.certifyStop(old), "a key delivered after an inactive-active cycle certifies nothing")
      expect(!authority.depart(old), "and departs nowhere")
      let fresh = authority.begin()!
      expect(authority.certifyStop(fresh) && authority.depart(fresh) && authority.admit(fresh), "a new intentional tap succeeds")
    }
    // Delayed stop: certified, the app resigns, the stop event reaches JavaScript after coming back (JavaScript
    // never saw "inactive").
    do {
      let authority = TraceBuddyHandoffAuthority()
      authority.becameActive()
      let intent = authority.begin()!
      expect(authority.certifyStop(intent), "certified")
      authority.resignedActive()
      authority.becameActive()
      expect(!authority.depart(intent), "native cancellation wins over stale JavaScript activity")
    }
    // Inactive after departing, before the destination mounts: the AR view never admits it, now or on return.
    do {
      let authority = TraceBuddyHandoffAuthority()
      authority.becameActive()
      let intent = authority.begin()!
      _ = authority.certifyStop(intent)
      expect(authority.depart(intent), "departed")
      authority.resignedActive()
      expect(!authority.admit(intent), "no admission while inactive")
      authority.becameActive()
      expect(!authority.admit(intent), "and no revival on foreground")
    }
    // Repeat, cancel, replace and remount.
    do {
      let authority = TraceBuddyHandoffAuthority()
      expect(authority.begin() == nil, "no intent before the app is known to be active")
      authority.becameActive()
      let first = authority.begin()!
      authority.end(first)
      expect(!authority.certifyStop(first), "a cancelled intent certifies nothing")
      let second = authority.begin()!
      _ = authority.certifyStop(second)
      expect(authority.depart(second), "departs once")
      expect(!authority.depart(second), "a repeated stop event departs nothing")
      expect(authority.admit(second), "admitted")
      authority.resignedActive()
      authority.becameActive()
      expect(authority.admit(second), "an admitted AR screen keeps its camera across background, and a new guide's view re-admits")
      authority.end(second)
      expect(!authority.admit(second), "not after the AR screen ends it")
      let third = authority.begin()!
      expect(!authority.admit(first) && !authority.admit(second), "older intents stay dead")
      authority.uncertify(third)
      _ = authority.certifyStop(third)
      authority.uncertify(third)
      expect(!authority.depart(third), "a stop the preview withdrew can't be departed with")
      authority.resignedActive()
      expect(authority.begin() == nil, "no Start while natively inactive")
    }
    // JavaScript departs on its thread while the main thread resigns: whoever wins, nothing is admitted.
    for _ in 0..<300 {
      let authority = TraceBuddyHandoffAuthority()
      authority.becameActive()
      let intent = authority.begin()!
      _ = authority.certifyStop(intent)
      let group = DispatchGroup()
      DispatchQueue.global().async(group: group) { _ = authority.depart(intent) }
      authority.resignedActive()
      group.wait()
      authority.becameActive()
      expect(!authority.admit(intent), "a departure racing a resign never admits")
    }
  }

  // Finding 1, the preview's report: both prop orders, with the key delayed past an inactive-active cycle.
  static func certificate() {
    let authority = TraceBuddyHandoffAuthority()
    authority.becameActive()
    // The view's state through each prop update, as TraceBuddyCameraView.emitState computes it.
    func report(_ facts: TraceBuddyCameraFacts, key: Int, _ certificate: inout TraceBuddyStopCertificate) -> Int? {
      certificate.token(stopped: TraceBuddyCameraReport.state(facts) == "stopped", presentable: true, key: key, authority: authority)
    }
    var idle = TraceBuddyCameraFacts()
    idle.verifiedStopped = true // nothing held: the release (or idleness) is verified
    var live = TraceBuddyCameraFacts()
    live.active = true
    live.requested = true
    live.holding = true
    live.running = true
    live.revealed = true
    // `active` false first (still the old idle key), then the key.
    do {
      var certificate = TraceBuddyStopCertificate()
      let intent = authority.begin()!
      expect(report(idle, key: -1, &certificate) == nil, "a stop under the old key carries nothing")
      expect(report(idle, key: intent, &certificate) == intent, "the key's arrival certifies its intent")
      expect(authority.depart(intent), "departs")
    }
    // The key first (the preview still live), then `active` false and the stop.
    do {
      var certificate = TraceBuddyStopCertificate()
      let intent = authority.begin()!
      expect(report(live, key: intent, &certificate) == nil, "live under the new key carries nothing")
      expect(report(idle, key: intent, &certificate) == intent, "the stop certifies it")
      expect(report(live, key: intent, &certificate) == nil, "wanting the camera again withdraws it")
      expect(!authority.depart(intent), "a withdrawn stop doesn't depart")
    }
    // The key delayed past an inactive-active cycle, in either order.
    for keyFirst in [true, false] {
      var certificate = TraceBuddyStopCertificate()
      let intent = authority.begin()!
      authority.resignedActive()
      authority.becameActive()
      if keyFirst { _ = report(live, key: intent, &certificate) } else { _ = report(idle, key: -1, &certificate) }
      expect(report(idle, key: intent, &certificate) == nil, "a revoked intent is never certified (key first: \(keyFirst))")
      expect(!authority.depart(intent), "nor departs")
    }
  }

  // Finding 1, the destination. Both prop orders, the private dev kit route and expiry without revival.
  static func admission() {
    let authority = TraceBuddyHandoffAuthority()
    authority.becameActive()
    do {
      var view = TraceBuddyARAdmission()
      expect(!view.mayRequest, "active before handoffIntent: the view doesn't ask yet")
      view.setIntent(0)
      expect(view.mayRequest && view.admit(authority), "the explicit dev kit route needs no handoff")
    }
    do {
      let intent = authority.begin()!
      _ = authority.certifyStop(intent)
      _ = authority.depart(intent)
      var view = TraceBuddyARAdmission()
      view.setIntent(intent) // handoffIntent before active
      expect(view.mayRequest && view.admit(authority), "a departed intent is admitted at the camera start")
      var remount = TraceBuddyARAdmission()
      remount.setIntent(intent)
      expect(remount.admit(authority), "a new guide's AR view on the same screen")
      authority.end(intent)
      expect(!view.admit(authority), "a returning grant after Close cannot restart an admitted view")
    }
    do {
      let intent = authority.begin()!
      _ = authority.certifyStop(intent)
      _ = authority.depart(intent)
      authority.resignedActive() // after navigating, before the AR view's grant
      authority.becameActive()
      var view = TraceBuddyARAdmission()
      view.setIntent(intent)
      expect(!view.admit(authority), "an interrupted switch never starts AR")
      expect(view.expired && !view.mayRequest, "and expires")
      view.setIntent(intent)
      expect(!view.mayRequest && !view.admit(authority), "nothing revives it")
    }
    do {
      let intent = authority.begin()!
      _ = authority.certifyStop(intent)
      _ = authority.depart(intent)
      var view = TraceBuddyARAdmission()
      view.setIntent(intent)
      authority.end(intent)
      expect(!view.admit(authority), "Close before the first grant blocks admission before unmount")
    }
    do {
      var malformed = TraceBuddyARAdmission()
      malformed.setIntent(-1)
      expect(!malformed.mayRequest && !malformed.admit(authority), "a route naming no valid intent never starts AR")
    }
  }

  // Finding 2. A queued start is revoked before the queue runs it, or during configuration; it never reaches
  // startRunning. The view can ask again afterwards.
  static func startGate() {
    let queue = DispatchQueue(label: "check.engine")
    let deliver = DispatchQueue(label: "check.main")
    let core = TraceBuddySessionCore(queue: queue, deliver: deliver)
    let session = FakeSession()
    let delivered = Delivered()

    // Suspended before executing: the start waits for the engine queue, the app resigns.
    queue.suspend()
    core.start(generation: 1, driver: session) { delivered.started($0) }
    expect(core.gate.revoke(1), "the queued start was still cancellable")
    queue.resume()
    queue.sync {}
    deliver.sync {}
    expect(session.startCount == 0, "a start revoked while queued never runs")
    expect(delivered.result == .cancelled, "and reports itself cancelled")

    // Suspended during configuration.
    let configuring = DispatchSemaphore(value: 0)
    let proceed = DispatchSemaphore(value: 0)
    session.duringConfigure = {
      configuring.signal()
      proceed.wait()
    }
    core.start(generation: 2, driver: session) { delivered.started($0) }
    configuring.wait()
    expect(core.gate.revoke(2), "revoked during configuration")
    proceed.signal()
    queue.sync {}
    deliver.sync {}
    expect(session.startCount == 0, "configuration finishing doesn't start a revoked grant")
    expect(delivered.result == .cancelled, "cancelled")

    // Permission removed during configuration: checked at the boundary.
    session.duringConfigure = { session.authorized = false }
    core.start(generation: 3, driver: session) { delivered.started($0) }
    queue.sync {}
    deliver.sync {}
    expect(session.startCount == 0 && delivered.result == .denied, "permission is read again at startRunning")
    session.duringConfigure = nil
    session.authorized = true

    // Back, and a fresh grant.
    core.start(generation: 4, driver: session) { delivered.started($0) }
    queue.sync {}
    deliver.sync {}
    expect(session.startCount == 1, "a fresh grant after coming back starts")
    if case .running? = delivered.result {} else { expect(false, "running") }
    expect(!core.gate.revoke(4), "a claimed start is stopped by its release, not revoked")

    // Racing: whenever revoke reports success, the session didn't start for that generation.
    for generation in 10..<210 {
      let racing = FakeSession()
      core.start(generation: generation, driver: racing) { _ in }
      let cancelled = core.gate.revoke(generation)
      queue.sync {}
      expect(!(cancelled && racing.startCount > 0), "a revoked start never runs")
      expect(cancelled || racing.startCount == 1, "an unrevoked one does")
    }
  }

  static func delayedObservation() {
    let queue = DispatchQueue(label: "check.delayed.engine")
    let deliver = DispatchQueue(label: "check.delayed.main")
    let core = TraceBuddySessionCore(queue: queue, deliver: deliver)
    let session = FakeSession()
    let delivered = Delivered()
    // A has stopped. Its error arrives after B is requested but before the engine starts B.
    core.runs.next()
    queue.suspend()
    core.start(generation: 2, driver: session) { delivered.started($0) }
    core.observe(.failed, driver: session) { delivered.snapshot($0) }
    queue.resume()
    queue.sync {}
    deliver.sync {}
    guard case .running(let run, _)? = delivered.result else { return expect(false, "B started") }
    expect(delivered.events.allSatisfy { TraceBuddySessionAction.of($0, liveRun: run) == .ignore },
           "a delayed error from A cannot stop B")

    // A file write or the main-thread delivery can hold up notification handling. The photo must
    // already be invalid before either queue resumes, even if the interruption has since ended.
    for loss in [TraceBuddySessionSnapshot.Kind.interrupted, .failed] {
      let shot = core.runs.stillRevision
      queue.suspend()
      deliver.suspend()
      core.observe(loss, driver: session) { delivered.snapshot($0) }
      core.observe(.interruptionEnded, driver: session) { delivered.snapshot($0) }
      let invalidDuringWrite = core.runs.stillRevision != shot
      queue.resume()
      queue.sync {}
      let invalidBeforeDelivery = core.runs.stillRevision != shot
      deliver.resume()
      deliver.sync {}
      expect(invalidDuringWrite && invalidBeforeDelivery, "loss invalidates the photo before observers can run")
    }
  }

  // Finding 3. Notifications posted while the session starts are delivered after the start result, carrying
  // the session's latest state; the view's reducer reaches the right state for recovery, interruption and a
  // runtime error in that window, and earlier runs' notifications change nothing.
  static func startupOrdering() {
    func run(_ during: @escaping (FakeSession, TraceBuddySessionCore, Delivered) -> Void,
             interruptedAtStart: Bool) -> (Delivered, (interrupted: Bool, failed: Bool, revealed: Bool)) {
      let queue = DispatchQueue(label: "check.engine")
      let deliver = DispatchQueue(label: "check.main")
      let core = TraceBuddySessionCore(queue: queue, deliver: deliver)
      let session = FakeSession()
      let delivered = Delivered()
      session.interruptedNow = interruptedAtStart
      session.duringStart = { during(session, core, delivered) }
      core.start(generation: 1, driver: session) { delivered.started($0) }
      queue.sync {}
      deliver.sync {}
      queue.sync {}
      deliver.sync {}
      // The view: started installs the live run, then each snapshot in delivery order.
      var liveRun: Int?
      var interrupted = false
      var failed = false
      if case .running(let run, let atStart)? = delivered.result {
        liveRun = run
        interrupted = atStart
      }
      for snapshot in delivered.events {
        switch TraceBuddySessionAction.of(snapshot, liveRun: liveRun) {
        case .ignore: break
        case .conceal: interrupted = true
        case .reveal: interrupted = false
        case .fail: failed = true
        }
      }
      return (delivered, (interrupted, failed, liveRun != nil && !interrupted && !failed))
    }
    // Both notifications arrive before the engine samples them. A live preview at delivery must still
    // report the interruption first so that Snap retires its unkept photo.
    let post = { (session: FakeSession, core: TraceBuddySessionCore, delivered: Delivered, kind: TraceBuddySessionSnapshot.Kind) in
      let posted = DispatchSemaphore(value: 0)
      DispatchQueue.global().async {
        core.observe(kind, driver: session) { delivered.snapshot($0) }
        posted.signal()
      }
      posted.wait()
    }
    let recovery = run({ session, core, delivered in
      post(session, core, delivered, .interrupted)
      session.interruptedNow = false
      post(session, core, delivered, .interruptionEnded)
    }, interruptedAtStart: true)
    expect(recovery.0.order.first == "start", "the start result is delivered before notifications from its startup")
    if case .running(let run, _)? = recovery.0.result {
      let actions = recovery.0.events.map { TraceBuddySessionAction.of($0, liveRun: run) }
      expect(actions == [.conceal, .reveal], "a brief interruption retires Snap before the preview recovers")
    }
    expect(recovery.1.revealed, "a recovery during startup isn't lost: the preview shows")
    let interruption = run({ session, core, delivered in
      session.interruptedNow = true
      post(session, core, delivered, .interrupted)
    }, interruptedAtStart: false)
    expect(interruption.1.interrupted && !interruption.1.revealed, "an interruption during startup is kept")
    let failure = run({ session, core, delivered in post(session, core, delivered, .failed) }, interruptedAtStart: false)
    expect(failure.1.failed, "a runtime error during startup is kept")
    // Earlier runs.
    expect(TraceBuddySessionAction.of(.init(run: 3, kind: .interruptionEnded, interrupted: false), liveRun: 4) == .ignore, "an earlier run's recovery is ignored")
    expect(TraceBuddySessionAction.of(.init(run: 4, kind: .failed, interrupted: false), liveRun: nil) == .ignore, "nothing applies once the view let go")
    expect(TraceBuddySessionAction.of(.init(run: 5, kind: .interrupted, interrupted: true), liveRun: 4) == .ignore, "nor a later run's")
  }

  // Finding 4. Run A schedules a look, stops; run B starts without a connection before A's look fires.
  static func connectionProbe() {
    var probe = TraceBuddyConnectionProbe()
    probe.begin(run: 1)
    guard case .schedule(let lookA) = probe.needConnection() else { return expect(false, "A looks") }
    probe.begin(run: nil) // A stops
    probe.begin(run: 2) // B starts, no connection, no layout
    guard case .schedule(let lookB) = probe.needConnection() else { return expect(false, "B schedules its own look despite A's") }
    expect(!probe.fired(lookA), "A's late look is stale")
    expect(probe.needConnection() == .pending, "and didn't clear B's pending look")
    expect(probe.fired(lookB), "B's look fires")
    // The connection appears without a layout: B's look runs the reveal gate, which now shows.
    expect(TraceBuddyPreviewGate.step(wanted: true, running: true, interrupted: false, concealed: false,
                                      appActive: true, authorized: true, connected: true) == .orientThenShow, "B reveals")
    probe.connected()
    // Bounded failure for one run, with its own budget.
    var bounded = TraceBuddyConnectionProbe()
    bounded.begin(run: 3)
    var looks = 0
    for _ in 0..<(TraceBuddyConnectionProbe.limit + 5) {
      switch bounded.needConnection() {
      case .schedule(let id):
        looks += 1
        expect(bounded.fired(id), "own look")
      case .pending: expect(false, "nothing pending")
      case .giveUp:
        expect(looks == TraceBuddyConnectionProbe.limit, "gives up after the run's budget")
        bounded.begin(run: 4)
        looks = 0
        if case .schedule = bounded.needConnection() {} else { expect(false, "a new run has a full budget") }
        return
      }
    }
    expect(false, "the look is bounded")
  }
}
