/// The frame loop may have a preview awaiting delegate delivery when the Lock prop arrives.
func checkPlacementFrames() {
  for marker in [false, true] {
    var resumed = running(marker: marker)
    resumed.now = 15
    resumed.restart()
    resumed.stream.record(trackingNormal: false)
    resumed.update()
    expect(resumed.shown == nil && resumed.guide == nil, "The previous run's frame cannot report a stall during warm-up")
    resumed.show(15.1)
    resumed.deliver(15.1)
    resumed.now = 15.7
    resumed.update()
    expect(resumed.shown == "stall", "A stall in the restarted run is still reported")

    var held = lockedSession(marker: marker)
    held.show(10.60)
    held.deliver(10.01)
    expect(!held.flow.ledger.holdsLock && held.guide == nil && held.shown == "stall", "Expired delivery hides even a held guide")

    var stopped = running(marker: marker)
    stopped.now = 10.51
    stopped.place(.init(attempt: 1, origin: stopped.flow.ledger.origin))
    expect(stopped.shown == "stall", "A tap before the watchdog still explains the stall")
    stopped.show(10.60, normal: false)
    stopped.deliver(10.60, normal: false)
    expect(stopped.shown == nil, "Live limited tracking replaces the stale hint with its own advice")

    for next in [nil, "new page"] as [String?] {
      var phone = running(marker: marker)
      phone.show(10.01, paper: "before the tap")
      phone.update()
      expect(phone.flow.reading?.observedAt == 10.01, "B is an unverified preview")
      phone.show(10.02, paper: next)
      phone.deliver(10.01, update: false)
      let tap = TraceBuddyPlaceRequest(attempt: 1, origin: phone.flow.ledger.origin)
      phone.place(tap)
      expect(phone.everLocked.isEmpty && phone.flow.reading?.observedAt == 10.02, "Lock waits for its own reading")
      phone.show(10.03, paper: "later")
      phone.place(tap)
      phone.deliver(10.02, tracked: next != nil)
      if let next {
        expect(phone.guide == next && phone.everLocked == [1], "Lock used the reading selected at the tap")
      } else {
        expect(phone.everLocked.isEmpty && phone.flow.ledger.cancelledThrough == 1, "A miss on the tap retires it")
        phone.show(10.04)
        phone.deliver(10.04)
        phone.place(.init(attempt: 2, origin: phone.flow.ledger.origin))
        expect(phone.everLocked == [2], "A new tap on the recovered preview locks")
      }
    }
  }

  // Conversely, an earlier miss awaiting verification must still retire the preview.
  var missing = running()
  missing.show(10.01, paper: nil)
  missing.update()
  missing.show(10.02)
  missing.place(.init(attempt: 1, origin: missing.flow.ledger.origin))
  missing.deliver(10.01)
  missing.deliver(10.02)
  expect(missing.everLocked.isEmpty && missing.flow.ledger.cancelledThrough == 1, "An earlier miss cannot be skipped")

  // The latest frame is fresh, but only the late, expired target has reached the delegate.
  var late = lockedSession()
  late.show(10.01)
  relock(&late)
  late.show(10.60)
  late.deliver(10.01)
  expect(!late.flow.ledger.holdsLock && late.flow.ledger.cancelledThrough == 2, "Expired delivery cannot confirm a relock")
  expect(!late.log.contains("relocked") && late.shown == "stall", "A late callback reports the stall, never success")
  late.deliver(10.60)
  late.show(10.7)
  late.deliver(10.7)
  late.place(.init(attempt: 3, origin: late.flow.ledger.origin))
  expect(late.everLocked == [1, 3], "A new tap works after the gap")
}
