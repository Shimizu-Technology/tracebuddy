/// Exercise the real delegate monitor and the synchronous registry read while the main actor is delayed.
func checkPlacementAdmission() {
  for kind in ["limited", "gap", "marker", "interruption", "failure", "stall", "surface"] {
    let monitor = TraceBuddyEvidenceMonitor<Bool>(lifetime: 0.5)
    let registry = TraceBuddyPlacementHolds()
    let now = kind == "stall" || kind == "gap" ? 10.6 : 10.1
    let publisher = TraceBuddyPlacementHoldPublisher(registry: registry) { monitor.canAdmit(at: now) }
    var ledger = TraceBuddyPlacementLedger()
    _ = ledger.setView(42, now: 9)
    monitor.restart(at: 9, marker: kind == "marker")
    monitor.record(frame: 10, state: true, normal: true, markerTracked: true)
    _ = ledger.request(1, origin: ledger.origin, now: 9.9)
    _ = ledger.evaluate(observedAt: 10, found: true, canPlace: true, now: 10)
    publisher.publish(ledger)
    let session = ledger.session
    func admitted() -> Bool { registry.holds(view: 42, session: session, attempt: 1) }
    precondition(ledger.holdsLock && monitor.canAdmit(at: 10.5))
    precondition(!registry.holds(view: 43, session: session, attempt: 1))
    switch kind {
    case "limited":
      monitor.record(tracking: false, normal: false)
      monitor.record(tracking: true, normal: true)
    case "gap":
      monitor.record(frame: now, state: true, normal: true, markerTracked: true)
    case "marker", "surface":
      monitor.record(frame: 10.05, state: true, normal: true, markerTracked: false)
      monitor.record(frame: now, state: true, normal: true, markerTracked: true)
    case "interruption":
      monitor.record(interrupted: true)
      monitor.record(interrupted: false)
    case "failure": monitor.recordFailure()
    default: break // No frames while the watchdog waits.
    }
    if kind == "surface" {
      precondition(admitted(), "Surface should ignore missing markers")
      continue
    }
    precondition(!admitted(), "Queued success after \(kind) before the main task")
    if kind == "stall" { continue }
    _ = monitor.applyBreaks { breaks in
      precondition(breaks.any)
      publisher.publish(ledger)
      precondition(!admitted(), "Admission reopened before the ledger retired \(kind)")
      _ = ledger.evidenceLost(now: now)
      publisher.publish(ledger)
      return true
    }
    precondition(!admitted())
    monitor.restart(at: 11, marker: false)
    monitor.record(frame: 11.1, state: true, normal: true, markerTracked: true)
    _ = ledger.request(2, origin: ledger.origin, now: 11)
    _ = ledger.evaluate(observedAt: 11.1, found: true, canPlace: true, now: 11.1)
    let recovered = TraceBuddyPlacementHoldPublisher(registry: registry) { monitor.canAdmit(at: 11.2) }
    recovered.publish(ledger)
    precondition(!admitted() && registry.holds(view: 42, session: ledger.session, attempt: 2))
  }
}
