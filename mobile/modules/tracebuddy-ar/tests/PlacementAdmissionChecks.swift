/// The test's clock, read by the registry's admission check as CACurrentMediaTime is in the view.
final class AdmissionClock: @unchecked Sendable { var now = 10.1 }

/// Exercise the real delegate monitor and the synchronous registry read while the main actor is delayed. Each
/// case reads the registry before its break (admitted), then again after it without republishing (#159).
func checkPlacementAdmission() {
  for kind in ["limited", "gap", "marker", "interruption", "failure", "stall", "delayed", "on time", "surface"] {
    let monitor = TraceBuddyEvidenceMonitor<Bool>(lifetime: 0.5)
    let registry = TraceBuddyPlacementHolds()
    let clock = AdmissionClock()
    let publisher = TraceBuddyPlacementHoldPublisher(registry: registry) { monitor.canAdmit(at: clock.now) }
    var ledger = TraceBuddyPlacementLedger()
    _ = ledger.setView(42, now: 9)
    monitor.restart(at: 9, marker: kind == "marker")
    monitor.record(frame: 10, state: true, normal: true, markerTracked: true, receivedAt: 10)
    _ = ledger.request(1, origin: ledger.origin, now: 9.9)
    _ = ledger.evaluate(observedAt: 10, found: true, canPlace: true, now: 10)
    publisher.publish(ledger)
    let session = ledger.session
    func admitted() -> Bool { registry.holds(view: 42, session: session, attempt: 1) }
    precondition(ledger.holdsLock && admitted(), "\(kind): admitted before the break")
    precondition(!registry.holds(view: 43, session: session, attempt: 1))
    switch kind {
    case "limited":
      monitor.record(tracking: false, normal: false)
      monitor.record(tracking: true, normal: true)
    case "gap":
      clock.now = 10.6
      monitor.record(frame: 10.6, state: true, normal: true, markerTracked: true, receivedAt: 10.6)
    case "marker", "surface":
      monitor.record(frame: 10.05, state: true, normal: true, markerTracked: false, receivedAt: 10.05)
      monitor.record(frame: 10.1, state: true, normal: true, markerTracked: true, receivedAt: 10.1)
    case "interruption":
      monitor.record(interrupted: true)
      monitor.record(interrupted: false)
    case "failure": monitor.recordFailure()
    case "stall": clock.now = 10.6 // No frames while the watchdog waits.
    case "delayed", "on time":
      // A frame captured in time, delivered after (or before) the previous frame's deadline at 10.5.
      clock.now = kind == "delayed" ? 10.6 : 10.45
      monitor.record(frame: 10.4, state: true, normal: true, markerTracked: true, receivedAt: clock.now)
    default: preconditionFailure(kind)
    }
    if kind == "surface" || kind == "on time" {
      precondition(admitted(), kind == "surface" ? "Surface should ignore missing markers" : "An on-time delivery keeps the hold")
      continue
    }
    precondition(!admitted(), "Queued success after \(kind) before the main task")
    if kind == "stall" { continue }
    if kind == "delayed" {
      clock.now = 10.65
      precondition(!admitted(), "A delayed frame never makes an expired hold admissible again")
    }
    _ = monitor.applyBreaks { breaks in
      precondition(breaks.any)
      publisher.publish(ledger)
      precondition(!admitted(), "Admission reopened before the ledger retired \(kind)")
      _ = ledger.evidenceLost(now: clock.now)
      publisher.publish(ledger)
      return true
    }
    precondition(!admitted())
    monitor.restart(at: 11, marker: false)
    monitor.record(frame: 11.1, state: true, normal: true, markerTracked: true, receivedAt: 11.1)
    _ = ledger.request(2, origin: ledger.origin, now: 11)
    _ = ledger.evaluate(observedAt: 11.1, found: true, canPlace: true, now: 11.1)
    let recovered = TraceBuddyPlacementHoldPublisher(registry: registry) { monitor.canAdmit(at: 11.2) }
    recovered.publish(ledger)
    precondition(!admitted() && registry.holds(view: 42, session: ledger.session, attempt: 2))
  }
}
