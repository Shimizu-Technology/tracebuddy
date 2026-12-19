/// An interruption's end task queued behind a Reset (#159): the Reset's run is the only ARKit start, whether the
/// interruption ended before or after the Reset ran, and a plain interruption still restarts its run once.
func checkInterruptionResume() {
  for endedBeforeReset in [false, true] {
    var phone = lockedSession()
    phone.interrupt(true)
    phone.applyInterruption()
    expect(!phone.running && !phone.flow.ledger.holdsLock && phone.starts == 0, "The interruption stops and voids the run")
    if endedBeforeReset { phone.interrupt(false) }
    phone.now = 10.2
    phone.restart() // Reset
    if !endedBeforeReset { phone.interrupt(false) }
    phone.applyInterruption() // the end task, still queued
    expect(phone.starts == 1 && phone.running,
           "Reset is the only start (ended before Reset: \(endedBeforeReset), starts: \(phone.starts))")
    for i in 0...3 { phone.show(10.25 + Double(i) * hz); phone.deliver(10.25 + Double(i) * hz) }
    phone.place(.init(attempt: 2, origin: phone.flow.ledger.origin))
    expect(phone.everLocked == [1, 2] && phone.flow.ledger.holdsLock, "The Reset run's lock is not voided by a second start")
  }
  var plain = lockedSession()
  plain.interrupt(true)
  plain.applyInterruption()
  plain.interrupt(false)
  plain.applyInterruption()
  plain.applyInterruption()
  expect(plain.starts == 1 && plain.running, "An interruption's end restarts its run once")
}
