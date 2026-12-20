// #94 / #52, review of #140 at d782127 and the standards review after it: event order across ARKit's delegate
// queue, the frame gate and the main actor.
//  O1. A relock confirms the hold only through the newest frame: no returned frame within the lifetime, a limited
//      current frame, a recovered frame the delegate hasn't delivered, a limited change still waiting for the main
//      actor or a real half-second gap all refuse it (JS hears it and asks for a new lock). A continuous relock on
//      a busy main thread keeps the same placement.
//  O2. Losses are recorded before coalescing or the hop: a limited→normal or interrupted→ended pair applied in
//      reverse leaves the latest state, never a stuck one, and the loss between them still counts.
//  O3. A marker missing from one coalesced frame is a miss (Surface mode ignores the marker).
//  O4. A processed miss retires every tap from that preview, in both orders of a second tap; "no paper" still
//      reaches the screen and the next deliberate tap from a new preview works.
// The Swift ledger and evidence stream run for real (macOS); the screen's model runs from its source.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

import { initialStickState, stickTransition } from '../mobile/src/features/paper/paperLockModel'
import type { StickEvent, StickState } from '../mobile/src/features/paper/paperLockModel'

const source = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')
const ios = 'mobile/modules/tracebuddy-ar/ios'

if (process.platform === 'darwin') {
  const swift = spawnSync('swift', ['-'], { encoding: 'utf8', input: source(`${ios}/TraceBuddyARPlacement.swift`) + source(`${ios}/TraceBuddyAREvidence.swift`) + source(`${ios}/TraceBuddyARPlacementFlow.swift`)
    + source(`${ios}/TraceBuddyPlacementHolds.swift`) + source(`${ios}/TraceBuddyARRunState.swift`)
    + source(`${ios}/../tests/PlacementFrameChecks.swift`)
    + source(`${ios}/../tests/PlacementAdmissionChecks.swift`) + source(`${ios}/../tests/PlacementRunChecks.swift`) + String.raw`
checkPlacementAdmission()
func expect(_ condition: Bool, _ message: String) { if !condition { print("FAILED: \(message)"); exit(1) } }
typealias Ledger = TraceBuddyPlacementLedger
typealias Stream = TraceBuddyEvidenceStream
let hz = 1.0 / 60

// The AR view's placement steps (TraceBuddyARViewPlacement.swift), in the same order, on the production flow,
// ledger and evidence stream: ARKit is replaced by the newest frame the session shows (show, possibly ahead of
// the delegate) and what the delegate delivers (deliver). The paper is what a raycast or the marker reads there.
typealias Flow = TraceBuddyPlacementFlow<String>
struct Phone {
  /// As the view: every change of the flow publishes its hold for JS's admission check (TraceBuddyPlacementHolds).
  var holds: TraceBuddyPlacementHoldPublisher?
  var flow = Flow() { didSet { holds?.publish(flow.ledger) } }
  var stream = Stream(lifetime: 0.5)
  var marker = false
  var now = 0.0
  var current: (time: Double, normal: Bool, paper: String?)?
  var guide: String?
  var log: [String] = []
  var everLocked: [Int] = []
  /// The message JS shows from the latest report (TraceBuddyARView.emit while running: its own, else the guidance).
  var shown: String?
  /// The production run state, and how many times ARKit was started after the first run.
  var runState = TraceBuddyARRunState()
  var running: Bool { runState.running }
  var starts = 0
  /// The freshness watchdog's deadline (armFreshnessDeadline), nil while none is armed.
  var watchdog: Double?
  mutating func report(_ own: String?) { shown = flow.message(own) }

  init(marker: Bool = false) {
    self.marker = marker
    _ = flow.ledger.setView(1, now: 0)
    _ = flow.ledger.sessionEnded(now: 9)
    stream.restart(at: 9, marker: marker)
    runState.started()
  }
  /// The session's currentFrame moves on before the delegate hears of it.
  mutating func show(_ time: Double, normal: Bool = true, paper: String? = "page") {
    current = (time, normal, paper)
    now = max(now, time + 0.001)
  }
  /// ARKit's delegate delivers a frame: recorded first, then (as the gate allows) one frame task.
  mutating func deliver(_ time: Double, normal: Bool = true, tracked: Bool = true, update run: Bool = true) {
    now = max(now, time + 0.001)
    stream.record(frame: time, normal: normal, markerTracked: tracked, receivedAt: now)
    if run { update() }
  }
  func check(_ target: Double) -> Stream.Continuity {
    stream.continuity(through: target, currentFrame: current?.time, currentNormal: current?.normal ?? false, now: now)
  }
  var stale: Bool { current.map { now - $0.time > 0.5 } ?? true }

  // placeIfNeeded
  mutating func place(_ request: TraceBuddyPlaceRequest) {
    _ = consumeBreaks()
    // A repeated prop must not move the frame a pending relock is waiting for.
    if let pending = flow.relock, request.attempt <= pending.attempt { return }
    flow.dropRelock()
    if flow.confirmsHold(request) {
      flow.awaitRelock(request, through: current?.time ?? -.infinity)
      return confirmRelock()
    }
    switch flow.requestPlacement(request, now: now) {
    case .ignored: return
    case .relocked: log.append("relocked"); report(nil)
    case .refused: guide = nil; log.append("refused"); report(nil)
    case .accepted: update()
    }
  }
  // cancelIfNeeded
  mutating func cancel(through revision: Int) {
    guard flow.ledger.cancel(through: revision, now: now) else { return }
    flow.dropRelock(through: revision)
    if !flow.ledger.holdsLock { guide = nil; flow.dropReading() }
    if flow.ledger.pending == nil { report(nil) }
  }
  mutating func confirmRelock() {
    switch flow.takeRelock(check) {
    case nil, .waiting?: return
    case .lost?: lose(stale || stream.framesExpired(at: now) ? "frames stopped" : "lost")
    case .ready(let request)?:
      let answer = flow.ledger.request(request, now: now)
      if answer == .relocked { flow.recovered() }
      if answer != .ignored { log.append(flow.ledger.holdsLock ? "relocked" : "refused"); report(nil) }
    }
  }
  mutating func consumeBreaks() -> Bool {
    let breaks = stream.takeBreaks()
    if breaks.gap || breaks.lost { lose(breaks.gap ? "frames stopped" : "lost"); return true }
    guard marker, let missedAt = breaks.markerMissedAt else { return false }
    if flow.ledger.holdsLock { lose("marker"); return true }
    observe(nil, at: missedAt)
    return false
  }
  mutating func lose(_ why: String) {
    let message: String? = why == "frames stopped" ? "stall" : why == "marker" ? "marker" : nil
    guide = nil
    watchdog = nil
    flow.dropReading()
    let stalled = stream.framesStopped(currentFrame: current?.time, waitingForFrame: false, at: now)
    flow.lost(guidance: stalled ? "stall" : message, liveLimited: !stalled && current?.normal == false)
    _ = flow.ledger.evidenceLost(now: now)
    _ = flow.refuseRelock(now: now)
    log.append(why)
    report(nil)
  }
  // session(_:didFailWithError:), on the delegate queue, then its main-actor task (applyFailure)
  mutating func fail() {
    stream.recordFailure()
  }
  mutating func applyFailure() {
    guard stream.takeFailure() else { return }
    runState.failed()
    guide = nil
    flow.recovered()
    _ = flow.ledger.sessionEnded(now: now)
    _ = flow.refuseRelock(now: now)
    log.append("failed")
    shown = "failed"
  }
  // resetSession / startSessionIfPossible: a new run
  mutating func restart() {
    guide = nil
    watchdog = nil
    flow.recovered()
    _ = flow.ledger.sessionEnded(now: now)
    _ = flow.refuseRelock(now: now)
    stream.restart(at: now, marker: marker)
    runState.started()
    starts += 1
  }
  // sessionWasInterrupted / sessionInterruptionEnded, on the delegate queue; each queues applyInterruption.
  mutating func interrupt(_ active: Bool) { stream.record(interrupted: active) }
  mutating func applyInterruption() {
    let interruption = stream.takeInterruption()
    if interruption.began || interruption.active, running {
      runState.interrupted()
      guide = nil
      watchdog = nil
      flow.dropReading()
      _ = flow.ledger.sessionEnded(now: now)
      shown = "interrupted"
    }
    applyFailure()
    guard !interruption.active, runState.takeResume() else { return }
    restart()
  }
  mutating func observe(_ paper: String?, at time: Double) {
    guard flow.ledger.isAfterInvalidation(time) else { return }
    switch flow.ledger.evaluate(observedAt: time, found: paper != nil, canPlace: paper != nil, now: now) {
    case .waiting: return
    case .nothing, .retired: flow.recovered(guidance: marker ? "marker" : nil); guide = nil; watchdog = nil; flow.dropReading(); log.append("no paper"); report(marker ? "marker" : nil)
    case .preview: flow.recovered(); guide = paper; log.append("preview"); report(nil)
    case .locked(let attempt): flow.recovered(); guide = paper; everLocked.append(attempt); log.append("locked \(attempt)"); report(nil)
    }
  }
  // updatePlacement
  mutating func update() {
    guard running else { return }
    if consumeBreaks() { return }
    confirmRelock()
    defer { _ = armWatchdog() }
    guard let frame = current, frame.normal, !stale, !stream.framesExpired(at: now) else { return lose("lost") }
    if flow.ledger.holdsLock {
      if marker, frame.paper == nil { lose("marker") }
      return
    }
    settle()
    guard flow.reading == nil, !flow.ledger.holdsLock, stream.mayRead(frame.time), flow.ledger.isAfterInvalidation(frame.time) else { return }
    flow.hold(.init(transform: frame.paper, observedAt: frame.time))
    settle()
  }
  var candidateFresh: Bool { running && guide != nil && !stale && !stream.framesExpired(at: now) }
  // armWatchdogIfNeeded / armFreshnessDeadline: the deadline of the frame flow.watchedFrame names.
  mutating func armWatchdog() -> Bool {
    guard let frame = flow.watchedFrame(candidateFresh: candidateFresh, currentFrame: current?.time) else { return false }
    watchdog = min(frame, stream.lastFrame ?? frame) + stream.lifetime
    return true
  }
  // The watchdog's timer fires at its deadline.
  mutating func fireWatchdog() {
    guard running, let deadline = watchdog else { return }
    watchdog = nil
    now = max(now, deadline + 0.001)
    if flow.reading != nil {
      if !consumeBreaks() { settle() }
      _ = armWatchdog()
      return
    }
    if armWatchdog() { return }
    lose("frames stopped")
  }
  mutating func settle() {
    switch flow.takeReading(check) {
    case nil, .waiting?: return
    case .lost?: lose(stale || stream.framesExpired(at: now) ? "frames stopped" : "lost")
    case .ready(let reading)?: observe(reading.transform, at: reading.observedAt)
    }
  }
}

/// Healthy 60 Hz frames ending exactly at last, each shown as it is delivered, previewing the paper.
func running(through last: Double = 10, marker: Bool = false) -> Phone {
  var phone = Phone(marker: marker)
  let count = Int(((last - 9.5) / hz).rounded())
  for i in 0...count {
    let t = last - Double(count - i) * hz
    phone.show(t)
    phone.deliver(t)
  }
  return phone
}
/// Locked by attempt 1 on the frame at 9.9, then (the grown-up unlocked) frames continue through last.
func lockedSession(through last: Double = 10, marker: Bool = false) -> Phone {
  var phone = running(through: 9.9, marker: marker)
  phone.place(.init(attempt: 1, origin: phone.flow.ledger.origin))
  expect(phone.flow.ledger.locked?.attempt == 1 && phone.guide == "page", "setup: locked")
  let count = Int(((last - 9.9) / hz).rounded())
  for i in stride(from: 1, through: count, by: 1) {
    let t = last - Double(count - i) * hz
    phone.show(t)
    phone.deliver(t)
  }
  return phone
}
func relock(_ phone: inout Phone, attempt: Int = 2, held: Int = 1) {
  phone.place(.init(attempt: attempt, origin: phone.flow.ledger.origin, relocks: held))
}

checkPlacementFrames()
checkInterruptionResume()

// T1 (timing recheck at c563c21). First Lock waits for verified continuity. A preview at 10.0; a normal 10.6 frame
// is current before the delegate or watchdog ran; the tap from 10.0 arrives. It never locks under the identity from
// before the gap: the gap voids it once delivered, and a fresh tap on the recovered preview places.
do {
  var phone = running(through: 10)
  expect(phone.log.last == "preview" && phone.guide == "page", "T1: a preview at 10.0")
  let tap = TraceBuddyPlaceRequest(attempt: 1, origin: phone.flow.ledger.origin)
  phone.show(10.6)
  phone.place(tap)
  expect(phone.everLocked.isEmpty && phone.flow.reading == nil, "T1: the recovered frame is not read before the delegate delivers the gap")
  phone.deliver(10.6)
  expect(phone.everLocked.isEmpty && !phone.flow.ledger.holdsLock, "T1: never locked on the frame after the gap")
  expect(phone.flow.ledger.cancelledThrough == 1 && phone.log.contains("frames stopped"), "T1: attempt 1 retired and acknowledged, frames stopped")
  expect(phone.flow.ledger.origin != tap.origin, "T1: the preview from before the gap is retired")
  phone.place(tap)
  expect(phone.everLocked.isEmpty, "T1: the same tap delivered again changes nothing")
  phone.show(10.6 + 2 * hz)
  phone.deliver(10.6 + hz)
  phone.deliver(10.6 + 2 * hz)
  expect(phone.log.last == "preview", "T1: recovery previews")
  phone.place(.init(attempt: 2, origin: phone.flow.ledger.origin))
  phone.show(10.6 + 3 * hz)
  phone.deliver(10.6 + 3 * hz)
  expect(phone.everLocked == [2] && phone.guide == "page", "T1: a fresh tap on the recovered preview locks")
}
// A limited frame the delegate hasn't delivered sits between the preview and the newest frame (no visible gap).
do {
  var phone = running(through: 10)
  let tap = TraceBuddyPlaceRequest(attempt: 1, origin: phone.flow.ledger.origin)
  phone.show(10 + 2 * hz)
  phone.place(tap)
  expect(phone.everLocked.isEmpty && phone.flow.reading?.observedAt == 10 + 2 * hz, "T1: the newest frame is read but waits for the delegate")
  phone.deliver(10 + hz, normal: false, update: false)
  phone.deliver(10 + 2 * hz)
  expect(phone.everLocked.isEmpty && phone.flow.ledger.cancelledThrough == 1 && phone.flow.reading == nil, "T1: the limited frame between voids it unlocked")
}
// Marker: a miss in a frame the gate skipped, between the preview and the newest (tracked) frame.
do {
  var phone = running(through: 10, marker: true)
  let tap = TraceBuddyPlaceRequest(attempt: 1, origin: phone.flow.ledger.origin)
  phone.show(10 + 2 * hz)
  phone.place(tap)
  phone.deliver(10 + hz, tracked: false, update: false)
  phone.deliver(10 + 2 * hz)
  expect(phone.everLocked.isEmpty && phone.flow.ledger.cancelledThrough == 1 && phone.log.contains("no paper"), "T1 marker: the skipped miss retires the tap, unlocked")
  phone.show(10 + 4 * hz)
  phone.deliver(10 + 3 * hz)
  phone.deliver(10 + 4 * hz)
  expect(phone.flow.ledger.request(tap, now: phone.now) == .ignored, "T1 marker: the old tap can't come back")
  phone.place(.init(attempt: 2, origin: phone.flow.ledger.origin))
  phone.show(10 + 5 * hz)
  phone.deliver(10 + 5 * hz)
  expect(phone.everLocked == [2], "T1 marker: the next deliberate tap locks")
}
// Healthy, one frame behind: first Lock is verified on the next delivery, from the frame read when it arrived.
for marker in [false, true] {
  var phone = running(through: 10, marker: marker)
  phone.show(10 + hz)
  phone.place(.init(attempt: 1, origin: phone.flow.ledger.origin))
  expect(phone.everLocked.isEmpty && phone.flow.reading?.observedAt == 10 + hz, "T1: waits for its frame (marker: \(marker))")
  phone.show(10 + 2 * hz)
  phone.deliver(10 + hz)
  expect(phone.everLocked == [1] && phone.flow.ledger.locked?.attempt == 1, "T1: locks one frame later (marker: \(marker))")
}

// T2. A continuous hold at 10.0; relock while currentFrame is 10 + 1/60. For 365 frames the delegate delivers frame
// i at 60 Hz while frame i+1 is current: the relock's frame is fixed, so it is confirmed as soon as it is delivered,
// keeping the original pose; a loss while it waits refuses it, and it never confirms on a stale stream.
do {
  var phone = lockedSession()
  let floor = phone.flow.ledger.observationFloor
  phone.show(10 + hz)
  relock(&phone)
  expect(phone.flow.relock?.attempt == 2 && phone.flow.ledger.locked?.attempt == 1, "T2: waits for 10 + 1/60")
  var confirmedAt: Int?
  for i in 1...365 {
    phone.show(10 + Double(i + 1) * hz)
    if let pending = phone.flow.relock { phone.place(pending) } // Fabric reapplies the same prop.
    phone.deliver(10 + Double(i) * hz)
    if confirmedAt == nil, phone.flow.ledger.locked?.attempt == 2 { confirmedAt = i }
  }
  expect(confirmedAt == 1, "T2: confirmed when its frame is delivered (\(String(describing: confirmedAt)))")
  expect(phone.flow.ledger.locked?.attempt == 2 && phone.flow.relock == nil && phone.log.last == "relocked", "T2: held by attempt 2 after six seconds")
  expect(phone.guide == "page" && phone.flow.ledger.observationFloor == floor && phone.flow.ledger.cancelledThrough == 0, "T2: the same pose, no new observation")
}
do {
  var phone = lockedSession()
  phone.show(10 + 2 * hz)
  relock(&phone)
  phone.deliver(10 + hz, normal: false, update: false)
  phone.deliver(10 + 2 * hz)
  expect(!phone.flow.ledger.holdsLock && phone.flow.ledger.cancelledThrough == 2 && phone.flow.relock == nil, "T2: a loss before its frame refuses it")
  phone.show(10.1)
  phone.deliver(10.1)
  expect(phone.everLocked == [1] && phone.log.last == "preview", "T2: recovery only previews")
}
do {
  var phone = lockedSession()
  phone.show(10 + hz)
  relock(&phone)
  phone.now = 10.7
  phone.update()
  expect(!phone.flow.ledger.holdsLock && phone.flow.ledger.cancelledThrough == 2 && phone.log.contains("frames stopped"), "T2: its frame never arrived: refused, frames stopped")
}

// T3 (native side). The live hold registry JS asks at admission: exactly the view, AR session and attempt held now,
// revoked by every loss and release before it is reported, and withdrawn with the view.
do {
  let registry = TraceBuddyPlacementHolds()
  var publisher: TraceBuddyPlacementHoldPublisher? = TraceBuddyPlacementHoldPublisher(registry: registry) { true }
  var phone = lockedSession()
  phone.holds = publisher
  phone.flow.dropReading() // any mutation publishes
  let session = phone.flow.ledger.session
  expect(registry.holds(view: 1, session: session, attempt: 1), "T3: the hold is readable off the main actor")
  expect(!registry.holds(view: 1, session: session, attempt: 2), "T3: not another attempt")
  expect(!registry.holds(view: 2, session: session, attempt: 1), "T3: not another view")
  expect(!registry.holds(view: 1, session: session + 1, attempt: 1), "T3: not another AR session")
  phone.show(10 + hz)
  relock(&phone)
  expect(registry.holds(view: 1, session: session, attempt: 1) && !registry.holds(view: 1, session: session, attempt: 2), "T3: waiting: still attempt 1")
  phone.show(10 + 2 * hz)
  phone.deliver(10 + hz)
  expect(registry.holds(view: 1, session: session, attempt: 2) && !registry.holds(view: 1, session: session, attempt: 1), "T3: the confirmed relock holds attempt 2")
  phone.deliver(10 + 2 * hz, normal: false)
  expect(!registry.holds(view: 1, session: session, attempt: 2) && phone.log.last == "lost", "T3: revoked by the loss it reports")
  for release in ["cancel", "restart", "remount", "relock refused", "marker"] {
    var other = release == "marker" ? lockedSession(marker: true) : lockedSession()
    other.holds = publisher
    other.flow.dropReading()
    let held = other.flow.ledger.session
    expect(registry.holds(view: 1, session: held, attempt: 1), "T3 \(release): held first")
    switch release {
    case "cancel": other.cancel(through: 1)
    case "restart": _ = other.flow.ledger.sessionEnded(now: 10.1)
    case "remount": _ = other.flow.ledger.setView(2, now: 10.1)
    case "relock refused": other.place(.init(attempt: 2, origin: .init(view: 1, session: held + 1), relocks: 1))
    default: other.show(10 + 2 * hz, paper: nil); other.deliver(10 + hz, tracked: false)
    }
    expect(!registry.holds(view: 1, session: held, attempt: 1), "T3 \(release): revoked")
    expect(!registry.holds(view: other.flow.ledger.view, session: other.flow.ledger.session, attempt: 1), "T3 \(release): nothing under the new identity")
  }
  var placed = lockedSession()
  placed.holds = publisher
  placed.flow.dropReading()
  expect(registry.holds(view: 1, session: placed.flow.ledger.session, attempt: 1), "T3: held again")
  placed.holds = nil
  phone.holds = nil
  publisher = nil
  expect(!registry.holds(view: 1, session: placed.flow.ledger.session, attempt: 1), "T3: withdrawn with the view")
  let a = TraceBuddyPlacementHoldPublisher(registry: registry) { true }, b = TraceBuddyPlacementHoldPublisher(registry: registry) { true }
  var first = lockedSession()
  var second = Ledger()
  _ = second.setView(7, now: 0)
  _ = second.sessionEnded(now: 1)
  _ = second.request(1, origin: second.origin, now: 2)
  _ = second.evaluate(observedAt: 3, found: true, canPlace: true, now: 3)
  a.publish(first.flow.ledger)
  b.publish(second)
  let firstSession = first.flow.ledger.session
  expect(registry.holds(view: 1, session: firstSession, attempt: 1), "T3: the first view's entry")
  expect(registry.holds(view: 7, session: second.session, attempt: 1), "T3: the second view's own entry")
  _ = first.flow.ledger.setView(8, now: 10.2)
  a.publish(first.flow.ledger)
  expect(!registry.holds(view: 1, session: firstSession, attempt: 1), "T3: a new key replaces the old one")
  expect(registry.holds(view: 7, session: second.session, attempt: 1), "T3: and only its own")
}

// G (finding on c563c21). A stall or a missing marker keeps its recovery guidance on every later acknowledgement of
// it (a refused relock or tap, a cancellation), not generic text, until real recovery clears it.
do {
  // A relock stalls while waiting for its frame: frames stopped, then the loss and the refusal; still that guidance.
  var phone = lockedSession()
  phone.show(10 + hz)
  relock(&phone)
  phone.now = 10.7
  phone.update()
  expect(phone.flow.ledger.cancelledThrough == 2 && phone.shown == "stall", "G: a stalled deferred relock ends showing frames stopped (\(String(describing: phone.shown)))")
  phone.place(.init(attempt: 3, origin: .init(view: 1, session: phone.flow.ledger.session - 1)))
  expect(phone.flow.ledger.cancelledThrough == 3 && phone.shown == "stall", "G: a refused stale tap is acknowledged, guidance kept")
  phone.cancel(through: 4)
  expect(phone.flow.ledger.cancelledThrough == 4 && phone.shown == "stall", "G: a cancellation is acknowledged, guidance kept")
  phone.show(10.8)
  phone.deliver(10.8)
  expect(phone.log.last == "preview" || phone.shown == "stall", "G: (a gap is still a stall)")
  phone.show(10.8 + hz)
  phone.deliver(10.8 + hz)
  expect(phone.log.last == "preview" && phone.shown == nil, "G: real recovery clears it")
}
do {
  // The relock lands after a stall, before the watchdog: refused, acknowledged, with frames stopped.
  var phone = lockedSession()
  phone.now = 10.6
  relock(&phone)
  expect(phone.flow.ledger.cancelledThrough == 2 && phone.shown == "stall", "G: a stalled relock before the watchdog keeps frames stopped")
}
do {
  // consumeBreaks: a delivered gap voids a pending tap; the later acknowledgement of a stale tap keeps the guidance.
  var phone = running(through: 10)
  let tap = TraceBuddyPlaceRequest(attempt: 1, origin: phone.flow.ledger.origin)
  phone.show(10.6)
  phone.place(tap)
  phone.deliver(10.6)
  expect(phone.shown == "stall", "G: the gap says frames stopped")
  phone.place(.init(attempt: 2, origin: tap.origin))
  expect(phone.flow.ledger.cancelledThrough == 2 && phone.shown == "stall", "G: the refusal of a tap from before the gap keeps it")
}
do {
  // Marker: a held marker lock is lost; the refused relock keeps "show the marker"; a recovered marker clears it.
  var phone = lockedSession(marker: true)
  phone.show(10 + hz, paper: nil)
  phone.deliver(10 + hz, tracked: false)
  expect(!phone.flow.ledger.holdsLock && phone.shown == "marker", "G marker: the lost marker lock says show the marker")
  relock(&phone)
  expect(phone.flow.ledger.cancelledThrough == 2 && phone.shown == "marker", "G marker: the refused relock keeps it")
  phone.show(10 + 2 * hz)
  phone.deliver(10 + 2 * hz)
  expect(phone.log.last == "preview" && phone.shown == nil, "G marker: the marker back clears it")
}

// F (finding on c563c21). ARKit's failure is recorded on the delegate queue before the hop: a normal frame after it
// can't Lock or relock and JS can't admit a held answer. Its main-actor task ends only the run that failed.
for restartFirst in [false, true] {
  let registry = TraceBuddyPlacementHolds()
  let monitor = TraceBuddyEvidenceMonitor<Bool>(lifetime: 0.5)
  monitor.record(frame: 10, state: true, normal: true, markerTracked: true, receivedAt: 10)
  let publisher = TraceBuddyPlacementHoldPublisher(registry: registry) { monitor.canAdmit(at: 10.4) }
  var phone = lockedSession()
  phone.holds = publisher
  phone.flow.dropReading()
  let held = phone.flow.ledger.session
  expect(registry.holds(view: 1, session: held, attempt: 1), "F: held before the failure")
  phone.fail()
  monitor.recordFailure()
  expect(!registry.holds(view: 1, session: held, attempt: 1), "F: JS can't admit the hold once the delegate recorded the failure")
  if restartFirst {
    // Reset before the main task runs: the old failure must not end the replacement run.
    phone.now = 10.05
    phone.restart()
    monitor.restart(at: phone.now, marker: false)
    monitor.record(frame: phone.now + hz, state: true, normal: true, markerTracked: true, receivedAt: phone.now + hz)
    let base = 10.1
    for i in 0...3 { phone.show(base + Double(i) * hz); phone.deliver(base + Double(i) * hz) }
    expect(phone.log.last == "preview", "F restart first: the new run previews")
    phone.place(.init(attempt: 2, origin: phone.flow.ledger.origin))
    expect(phone.everLocked == [1, 2] && registry.holds(view: 1, session: phone.flow.ledger.session, attempt: 2), "F restart first: and locks")
    phone.applyFailure()
    expect(phone.running && phone.flow.ledger.holdsLock && registry.holds(view: 1, session: phone.flow.ledger.session, attempt: 2),
           "F restart first: the old failure leaves the replacement run alone")
    continue
  }
  // A fresh normal frame reaches the main actor before the failure task.
  let before = phone.log.count
  phone.show(10 + hz)
  relock(&phone)
  expect(!phone.flow.ledger.holdsLock && phone.flow.ledger.cancelledThrough == 2, "F: no relock after the failure")
  phone.show(10 + 2 * hz)
  phone.deliver(10 + hz)
  phone.deliver(10 + 2 * hz)
  phone.place(.init(attempt: 3, origin: phone.flow.ledger.origin))
  phone.show(10 + 3 * hz)
  phone.deliver(10 + 3 * hz)
  expect(phone.everLocked == [1] && phone.flow.reading == nil && !phone.log[before...].contains("preview"), "F: nothing is read, previewed or locked on a failed run")
  expect(!registry.holds(view: 1, session: phone.flow.ledger.session, attempt: 3), "F: nothing to admit")
  phone.applyFailure()
  expect(!phone.running && phone.shown == "failed" && phone.flow.ledger.cancelledThrough >= 3, "F: the run ends, every request acknowledged")
  // Recovery: Reset restarts the run; a fresh preview and tap lock and publish again.
  phone.now = 10.2
  phone.restart()
  monitor.restart(at: phone.now, marker: false)
  monitor.record(frame: phone.now + hz, state: true, normal: true, markerTracked: true, receivedAt: phone.now + hz)
  for i in 0...3 { phone.show(10.25 + Double(i) * hz); phone.deliver(10.25 + Double(i) * hz) }
  phone.place(.init(attempt: 4, origin: phone.flow.ledger.origin))
  expect(phone.everLocked == [1, 4] && registry.holds(view: 1, session: phone.flow.ledger.session, attempt: 4), "F: recovers after Reset")
}

// #165. A failure settles the restart an interruption owed, whether it lands during the interruption or before it: the
// interruption's end starts nothing, and Reset recovers the run.
for failedFirst in [false, true] {
  var phone = lockedSession()
  if failedFirst { phone.fail(); phone.applyFailure() }
  phone.interrupt(true)
  phone.applyInterruption()
  if !failedFirst { phone.fail(); phone.applyFailure() }
  expect(!phone.running && phone.shown == "failed", "#165: failed (before the interruption: \(failedFirst))")
  phone.interrupt(false)
  phone.applyInterruption()
  expect(!phone.running && phone.starts == 0 && phone.shown == "failed",
         "#165: stays failed when the interruption ends (failed before it: \(failedFirst), starts: \(phone.starts))")
  phone.now = 10.2
  phone.restart() // Reset
  expect(phone.running && phone.starts == 1, "#165: Reset restarts it")
}

// #169. A recorded failure must not be lost when an interruption's end runs before applyFailure:
//  - Order 1: interruption start, failure and interruption end all arrive before the main actor runs any task.
//  - Order 2: sessionWasInterrupted has already run, then failure and interruption end are queued and end runs first.
// Either way applyInterruption applies the failure instead of resuming (starts == 0), and Reset recovers the run.
for interruptionAppliedFirst in [false, true] {
  var phone = lockedSession()
  phone.interrupt(true)
  if interruptionAppliedFirst {
    phone.applyInterruption()
    expect(!phone.running && phone.starts == 0 && phone.shown == "interrupted",
           "#169: interrupted before failure and end are queued")
  }
  phone.fail()
  phone.interrupt(false)
  phone.applyInterruption()
  expect(!phone.running && phone.starts == 0 && phone.shown == "failed" && !phone.flow.ledger.holdsLock,
         "#169: stays failed instead of resuming (interruption applied first: \(interruptionAppliedFirst), running: \(phone.running), starts: \(phone.starts), shown: \(String(describing: phone.shown)))")
  phone.applyFailure()
  if !interruptionAppliedFirst { phone.applyInterruption() }
  expect(!phone.running && phone.starts == 0 && phone.shown == "failed",
         "#169: remaining queued tasks keep it failed (interruption applied first: \(interruptionAppliedFirst), starts: \(phone.starts))")
  phone.now = 10.2
  phone.restart() // Reset
  expect(phone.running && phone.starts == 1, "#169: Reset recovers it (interruption applied first: \(interruptionAppliedFirst))")
  for i in 0...3 { phone.show(10.25 + Double(i) * hz); phone.deliver(10.25 + Double(i) * hz) }
  phone.place(.init(attempt: 2, origin: phone.flow.ledger.origin))
  expect(phone.everLocked == [1, 2] && phone.flow.ledger.holdsLock,
         "#169: Reset run locks again (interruption applied first: \(interruptionAppliedFirst))")
}

// O1 (review of d782127). A relock confirms the hold only through the frame that is newest when it arrives.
do {
  var phone = lockedSession()
  phone.now = 10.6
  relock(&phone)
  expect(phone.flow.ledger.requested == 2 && phone.flow.ledger.cancelledThrough == 2 && !phone.flow.ledger.holdsLock, "O1: a relock 0.6 s after the last frame is refused")
  phone.show(10.7)
  phone.deliver(10.7)
  expect(phone.log.last == "frames stopped" || phone.log.last == "preview", "O1: a returning frame only previews")
  expect(phone.everLocked == [1], "O1: never locked again")
}
do {
  var phone = lockedSession()
  phone.show(10 + hz, normal: false)
  relock(&phone)
  expect(!phone.flow.ledger.holdsLock && phone.flow.ledger.cancelledThrough == 2, "O1: a limited current frame refuses the relock")
}
do {
  var phone = lockedSession()
  phone.stream.record(trackingNormal: false)
  phone.stream.record(trackingNormal: true)
  phone.stream.record(frame: 10 + hz, normal: true, markerTracked: true, receivedAt: 10 + hz)
  phone.show(10 + hz)
  relock(&phone)
  expect(!phone.flow.ledger.holdsLock && phone.flow.ledger.cancelledThrough == 2, "O1: a loss recorded before the hop refuses a relock that overtakes it")
}
do {
  var phone = lockedSession()
  phone.show(10.6)
  phone.deliver(10.6, update: false)
  phone.deliver(10.6 + hz, update: false)
  phone.show(10.6 + hz)
  relock(&phone)
  expect(!phone.flow.ledger.holdsLock && phone.flow.ledger.cancelledThrough == 2, "O1: a 0.6 s gap refuses the relock though fresh frames followed")
}
do {
  // A busy main thread dropped every frame task for 0.3 s, but delivery never paused.
  var phone = lockedSession(through: 10)
  var last = 10.0
  for i in 1...18 { last = 10 + Double(i) * hz; phone.deliver(last, update: false) }
  phone.show(last)
  let floor = phone.flow.ledger.observationFloor
  relock(&phone)
  expect(phone.flow.ledger.locked?.attempt == 2 && phone.flow.ledger.observationFloor == floor && phone.flow.ledger.cancelledThrough == 0,
         "O1: a continuous relock on a busy main thread is confirmed as it is")
}
// A cancellation while the relock waits drops it, and the hold with it.
do {
  var phone = lockedSession()
  phone.show(10 + hz)
  relock(&phone)
  phone.cancel(through: 2)
  phone.show(10 + 2 * hz)
  phone.deliver(10 + hz)
  expect(phone.flow.relock == nil && !phone.flow.ledger.holdsLock && phone.everLocked == [1], "O1: cancelled while waiting: never confirmed")
}

// O2. Tracking and interruption pairs applied in reverse: the main actor reads the latest recorded state, and the
//     loss between them is kept until taken.
do {
  var stream = Stream(lifetime: 0.5)
  stream.restart(at: 0, marker: false)
  stream.record(trackingNormal: false)
  stream.record(trackingNormal: true)
  expect(stream.trackingNormal == true, "O2: the latest state is normal, whichever task runs last")
  expect(stream.takeBreaks().lost && !stream.takeBreaks().lost, "O2: the loss between them is reported once")
  stream.record(trackingNormal: true)
  stream.record(trackingNormal: false)
  expect(stream.trackingNormal == false && stream.takeBreaks().lost, "O2: normal→limited ends limited")
  stream.record(interrupted: true)
  stream.record(interrupted: false)
  let first = stream.takeInterruption()
  expect(first == .init(active: false, began: true), "O2: an interruption that already ended still stops the run (ended first)")
  expect(stream.takeInterruption() == .init(active: false, began: false), "O2: the other task then does nothing")
  stream.record(interrupted: true)
  expect(stream.takeInterruption() == .init(active: true, began: true), "O2: an ongoing interruption keeps the run stopped")
  stream.record(interrupted: false)
  expect(stream.takeInterruption() == .init(active: false, began: false), "O2: its end restarts it")
  stream.record(interrupted: true)
  stream.restart(at: 5, marker: false)
  expect(stream.takeInterruption() == .init(), "O2: a new run forgets the old run's interruption")
  expect(!stream.takeBreaks().any && stream.trackingNormal == nil, "O2: and its losses and state")
  stream.record(frame: 4.9, normal: false, markerTracked: false, receivedAt: 4.9)
  expect(!stream.takeBreaks().any, "O2: a frame from before the run is ignored")
  let monitor = TraceBuddyEvidenceMonitor<String>(lifetime: 0.5)
  monitor.restart(at: 0, marker: false)
  monitor.record(tracking: "limited", normal: false)
  monitor.record(frame: 1, state: "normal", normal: true, markerTracked: false, receivedAt: 1)
  monitor.record(frame: 0.9, state: "stale", normal: true, markerTracked: false, receivedAt: 0.9)
  expect(monitor.deadline(currentFrame: 1.4) == 1.5, "A newer camera frame cannot extend the delegate deadline")
  expect(monitor.deadline(currentFrame: 0.8) == 1.3, "The earlier camera deadline also applies")
  expect(monitor.latestState == "normal" && monitor.applyBreaks({ $0.lost }), "O2: the monitor keeps the latest delivered state and the loss")
}

// O3. Marker mode: one untracked frame between tracked ones, coalesced away before the main actor ran.
do {
  var stream = Stream(lifetime: 0.5)
  stream.restart(at: 0, marker: true)
  stream.record(frame: 1, normal: true, markerTracked: true, receivedAt: 1)
  stream.record(frame: 1 + hz, normal: true, markerTracked: false, receivedAt: 1 + hz)
  stream.record(frame: 1 + 2 * hz, normal: true, markerTracked: true, receivedAt: 1 + 2 * hz)
  let breaks = stream.takeBreaks()
  expect(breaks.markerMissedAt == 1 + hz && !breaks.lost && !breaks.gap, "O3: the miss survives coalescing")
  var phone = Ledger()
  _ = phone.setView(1, now: 0)
  _ = phone.sessionEnded(now: 0.5)
  _ = phone.evaluate(observedAt: 1, found: true, canPlace: true, now: 1)
  let tap = TraceBuddyPlaceRequest(attempt: 1, origin: phone.origin)
  _ = phone.evaluate(observedAt: breaks.markerMissedAt, found: false, canPlace: false, now: 1.05)
  expect(phone.evaluate(observedAt: 1 + 2 * hz, found: true, canPlace: true, now: 1.05) == .preview, "O3: the marker is back")
  expect(phone.request(tap, now: 1.06) == .refused, "O3: a tap on the preview before the miss is refused after recovery")
  expect(phone.request(.init(attempt: 2, origin: phone.origin), now: 1.07) == .accepted, "O3: a fresh tap is accepted")
  var surface = Stream(lifetime: 0.5)
  surface.restart(at: 0, marker: false)
  surface.record(frame: 1, normal: true, markerTracked: false, receivedAt: 1)
  surface.record(frame: 1 + hz, normal: true, markerTracked: false, receivedAt: 1 + hz)
  expect(!surface.takeBreaks().any, "O3: Surface mode never treats a missing marker as a loss")
}

// O4. Two taps before the first answer, then a processed miss, in both orders of the second tap's arrival.
for secondFirst in [true, false] {
  var phone = Ledger()
  _ = phone.setView(1, now: 0)
  _ = phone.sessionEnded(now: 0.5)
  _ = phone.evaluate(observedAt: 1, found: true, canPlace: true, now: 1)
  let preview = phone.origin
  expect(phone.request(1, origin: preview, now: 1.1) == .accepted, "O4: the first tap")
  if secondFirst { expect(phone.request(2, origin: preview, now: 1.12) == .accepted, "O4: the second tap arrives before the miss") }
  let retired = phone.evaluate(observedAt: 1.15, found: false, canPlace: false, now: 1.15)
  expect(retired == .retired(secondFirst ? 2 : 1), "O4: the miss retires the waiting tap (second first: \(secondFirst))")
  expect(phone.origin != preview && phone.view == preview.view, "O4: and the preview's origin, in the same view")
  if !secondFirst { expect(phone.request(2, origin: preview, now: 1.2) == .refused, "O4: the delayed second tap is refused") }
  expect(phone.evaluate(observedAt: 1.3, found: true, canPlace: true, now: 1.3) == .preview && !phone.holdsLock, "O4: recovery never locks an old tap")
  expect(phone.request(3, origin: phone.origin, now: 1.4) == .accepted, "O4: the next deliberate tap from the new preview")
  expect(phone.evaluate(observedAt: 1.5, found: true, canPlace: true, now: 1.5) == .locked(3), "O4: locks")
}
print("Swift placement order checks passed.")
` })
  assert.equal(swift.status, 0, swift.stderr || swift.stdout)
  console.log(swift.stdout.trim())
} else {
  console.log('The Swift placement order check needs macOS; the JS checks ran here.')
}

// The screen's model for the same schedules (production stickTransition).
const tracking = (state: StickState, overrides: Partial<Extract<StickEvent, { type: 'tracking' }>>) => stickTransition(state, {
  type: 'tracking', childModeReady: false, trackingOk: true, placement: 'none', nativeSession: state.session,
  nativeAttempt: state.attempt, nativeCancelled: state.cancelledThrough, nativeOrigin: state.origin, ...overrides,
})
const lock = (state: StickState, overrides: Partial<Extract<StickEvent, { type: 'lock' }>> = {}) => stickTransition(state, {
  type: 'lock', placementReady: true, childModeReady: false, nativeAttempt: state.attempt, nativeCancelled: state.cancelledThrough,
  nativeOrigin: { view: 1, arSession: 3 }, ...overrides,
})
{
  // O4: the miss answers with a new AR session; the screen still says "Couldn't find the paper".
  const placing = lock(initialStickState).state
  const missed = tracking(placing, { placementMissed: true, nativeAttempt: 1, nativeCancelled: 1, nativeOrigin: { view: 1, arSession: 4 } })
  assert.deepEqual([missed.state.phase, missed.effect, missed.state.cancelledThrough], ['adjusting', 'notFound', 1], 'O4: no paper, Lock comes back')
  const again = lock(missed.state, { nativeOrigin: { view: 1, arSession: 4 } })
  assert.deepEqual(again.state.origin, { view: 1, arSession: 4 }, 'O4: the next tap is bound to the new preview')
  const other = tracking(placing, { nativeAttempt: 1, nativeCancelled: 1, nativeOrigin: { view: 2, arSession: 4 } })
  assert.notEqual(other.effect, 'notFound', 'O4: an answer from another view is not a miss')
  const lost = tracking(placing, { trackingOk: false, nativeAttempt: 1, nativeCancelled: 1, nativeOrigin: { view: 1, arSession: 4 } })
  assert.equal(lost.effect, 'trackingLost', 'O4: lost tracking is not "no paper"')

  // O1: relock after Unlock; the phone refuses it (any order of loss and refusal): check and lock again, never child.
  const placed = tracking(placing, { childModeReady: true, placement: 'locked' })
  assert.equal(placed.state.phase, 'child')
  const unlocked = stickTransition(placed.state, { type: 'unlock' }).state
  const relocking = lock(unlocked, { childModeReady: true, nativeAttempt: 1, nativeOrigin: placed.state.origin })
  assert.deepEqual([relocking.state.phase, relocking.state.relocks, relocking.effect], ['placing', 1, 'place'], 'O1: relock waits for the phone')
  const stillHeld = tracking(relocking.state, { childModeReady: true, placement: 'locked', nativeAttempt: 1 })
  assert.equal(stillHeld.state.phase, 'placing', 'O1: the old hold is never taken as the answer')
  for (const order of ['loss first', 'refusal only'] as const) {
    let state = relocking.state
    if (order === 'loss first') {
      const loss = tracking(state, { trackingOk: false, nativeAttempt: 1, nativeCancelled: 1, nativeOrigin: { view: 1, arSession: 4 } })
      assert.deepEqual([loss.state.phase, loss.effect], ['adjusting', 'trackingLost'], 'O1: the loss asks to check and lock again')
      state = loss.state
    }
    const refusal = tracking(state, { trackingOk: order === 'refusal only', nativeAttempt: 2, nativeCancelled: 2, nativeOrigin: { view: 1, arSession: 4 } })
    if (order === 'refusal only') assert.deepEqual([refusal.state.phase, refusal.effect], ['adjusting', 'trackingLost'], 'O1: the refusal asks to check and lock again')
    assert.notEqual(refusal.state.phase, 'child', `O1: never child mode (${order})`)
    const next = lock(refusal.state, { childModeReady: false, nativeAttempt: 2, nativeCancelled: 2, nativeOrigin: { view: 1, arSession: 4 } })
    assert.deepEqual([next.state.relocks, next.state.attempt], [0, 3], `O1: Lock then places afresh (${order})`)
  }
  const confirmed = tracking(relocking.state, { childModeReady: true, placement: 'locked', nativeAttempt: 2 })
  assert.deepEqual([confirmed.state.phase, confirmed.effect], ['child', 'enterChild'], 'O1: a confirmed continuous relock enters child mode')
}

// The AR view records before it coalesces or hops, and acts on the records in order.
{
  const view = source(`${ios}/TraceBuddyARView.swift`) + source(`${ios}/TraceBuddyARViewPlacement.swift`)
  const body = (name: string) => view.slice(view.indexOf(`func ${name}`), view.indexOf('\n  }\n', view.indexOf(`func ${name}`)))
  const between = (from: string, to: string) => view.slice(view.indexOf(from), view.indexOf(to, view.indexOf(from)))
  const didUpdate = between('didUpdate frame: ARFrame', 'cameraDidChangeTrackingState')
  assert.ok(didUpdate.indexOf('evidence.record(frame:') >= 0 && didUpdate.indexOf('evidence.record(frame:') < didUpdate.indexOf('frameUpdateGate.begin()'), 'O2/O3: frames are recorded before the gate')
  assert.doesNotMatch(didUpdate, /\[[^\]]*\bframe\b[^\]]*\]|=\s*frame\s*\n/, 'no ARFrame is kept past the callback')
  const trackingChange = between('cameraDidChangeTrackingState', 'reasonName')
  assert.ok(trackingChange.indexOf('evidence.record(tracking:') >= 0 && trackingChange.indexOf('evidence.record(tracking:') < trackingChange.indexOf('Task {'), 'O2: a tracking change is recorded before the hop')
  assert.doesNotMatch(trackingChange, /cameraTrackingState = state/, 'O2: the task never applies its own, possibly stale, state')
  assert.match(body('consumeBreaks'), /cameraTrackingState = state/, 'O2: the latest delivered state is applied')
  for (const callback of ['sessionWasInterrupted', 'sessionInterruptionEnded']) {
    const b = body(callback)
    assert.ok(b.indexOf('evidence.record(interrupted:') >= 0 && b.indexOf('evidence.record(interrupted:') < b.indexOf('Task {'), `O2: ${callback} records before the hop`)
    assert.match(b, /applyInterruption\(\)/)
  }
  assert.match(body('applyInterruption'), /evidence\.takeInterruption\(\)/)
  assert.match(body('startSessionIfPossible'), /evidence\.restart\(at: sessionStartedAt, marker: placementMode == \.marker\)/, 'O2: each run starts its own records')
  // T1/T2/O1: recorded losses first; a relock waits for the frame that was newest when it arrived (a fixed target)
  // and is confirmed from the ledger without a raycast; first Lock and previews wait for their own frame too.
  const place = body('placeIfNeeded')
  assert.ok(place.indexOf('consumeBreaks()') >= 0 && place.indexOf('consumeBreaks()') < place.indexOf('flow.confirmsHold(request)'), 'O1: recorded losses first')
  assert.match(place, /request\.attempt <= pending\.attempt \{ return \}\s+flow\.dropRelock\(\)/, 'T2: a repeated prop keeps its target')
  assert.match(place, /flow\.awaitRelock\(request, through: arView\.session\.currentFrame\?\.timestamp \?\? -\.infinity\)\s*\n\s*return confirmRelock\(\)/, 'T2: the target is fixed when the relock arrives')
  assert.match(body('confirmRelock'), /flow\.takeRelock\(\{ continuity\(through: \$0\) \}\)/)
  assert.match(body('continuity'), /evidence\.continuity\(through: target, currentFrame: frame\.timestamp/, 'T2: freshness of the newest frame is checked every time')
  assert.match(body('loseEvidence'), /evidence\.framesStopped\(currentFrame: arView\.session\.currentFrame\?\.timestamp/)
  assert.match(body('loseEvidence'), /flow\.refuseRelock\(now: now\)/, 'O1: a loss refuses a waiting relock')
  assert.match(body('invalidateTracking'), /flow\.refuseRelock\(now: now\)/, 'O1: so does the end of a session')
  const update = body('updatePlacement')
  const order = ['consumeBreaks()', 'confirmRelock()', 'cameraIsNormal', 'settleReading()', 'readNewestFrame()', 'flow.hold(reading)'].map((step) => update.indexOf(step))
  assert.ok(order.every((at, index) => at >= 0 && (index === 0 || at > order[index - 1])), 'T1: breaks, relock, the waiting reading, then the newest frame')
  assert.match(update, /guard flow\.reading == nil, !isLocked, let reading = readNewestFrame\(\)/, 'T1: one reading at a time, so its target never moves')
  assert.match(body('readNewestFrame'), /evidence\.mayRead\(frame\.timestamp\),\s*\n\s*flow\.ledger\.isAfterInvalidation\(frame\.timestamp\)/, 'T1: nothing read across an undelivered gap')
  assert.match(body('settleReading'), /flow\.takeReading\(\{ continuity\(through: \$0\) \}\)/)
  assert.match(view, /var flow = TraceBuddyPlacementFlow<simd_float4x4>\(\) \{ didSet \{ holdPublisher\.publish\(flow\.ledger\) \} \}/,
    'T3: every ledger change publishes the hold before it is reported')
  assert.match(source(`${ios}/TraceBuddyARModule.swift`), /Function\("holdsPlacement"\) \{ \(view: Int, session: Int, attempt: Int\) -> Bool in\s*\n\s*TraceBuddyPlacementHolds\.shared\.holds\(/,
    'T3: JS reads it synchronously (a Function, not an AsyncFunction), never from the main thread')
  assert.doesNotMatch(source(`${ios}/TraceBuddyPlacementHolds.swift`), /DispatchQueue\.main|MainActor/, 'T3: no main-thread wait')
  for (const stop of ['arCameraStop', 'arCameraPauseForBackground']) {
    const steps = body(stop)
    assert.ok(steps.indexOf('invalidateTracking()') >= 0 && steps.indexOf('invalidateTracking()') < steps.indexOf('arView.session.pause()'),
      `${stop}: retire the hold before pausing the camera`)
  }
  // F: the failure is recorded before the hop, and its task applies only this run's failure.
  const failure = between('didFailWithError', 'func applyFailure')
  assert.ok(failure.indexOf('evidence.recordFailure()') >= 0
    && failure.indexOf('evidence.recordFailure()') < failure.indexOf('Task {'), 'F: recorded on the delegate queue')
  assert.match(body('applyFailure'), /guard evidence\.takeFailure\(\) else \{ return \}/, 'F: a restart since then forgot it')
  assert.match(body('applyFailure'), /runState\.failed\(\)/, '#165: a failure settles the restart an interruption owed')
  assert.doesNotMatch(body('applyFailure'), /runState\.paused\(\)/, '#165: a failure is not a pause')
  assert.match(view, /TraceBuddyPlacementHoldPublisher \{ \[evidence\] in\s+evidence\.canAdmit\(at: CACurrentMediaTime\(\)\)/,
    'T3: admission checks the delegate monitor and current frame deadline on the calling thread')
  assert.match(body('consumeBreaks'), /evidence\.applyBreaks/, 'T3: admission stays closed as loss reaches the ledger')
  // G: running reports keep the guidance; losses set it; real recovery clears it.
  assert.match(body('emit'), /let message = session == "running" \? flow\.message\(message\) : message/)
  assert.match(body('loseEvidence'), /evidence\.framesStopped\(currentFrame: arView\.session\.currentFrame\?\.timestamp/)
  assert.match(body('loseEvidence'), /flow\.lost\(guidance: stalled \? framesStoppedMessage : message, liveLimited:/)
  assert.match(view, /var cameraIsNormal: Bool \{[^}]*!evidence\.framesExpired/)
  assert.match(body('armFreshnessDeadline'), /evidence\.deadline\(currentFrame: frame\)/)
  // #159: the watchdog also watches a reading waiting for its frame, and settles or stalls it at the deadline.
  assert.match(update, /defer \{ armWatchdogIfNeeded\(\) \}/, '#159: every processed frame re-arms what still waits')
  assert.match(body('armWatchdogIfNeeded'), /flow\.watchedFrame\(candidateFresh: candidateIsFresh,\s*currentFrame: arView\.session\.currentFrame\?\.timestamp\)/)
  assert.match(body('armFreshnessDeadline'), /if self\.flow\.reading != nil \{\s*if !self\.consumeBreaks\(\) \{ self\.settleReading\(\) \}\s*self\.armWatchdogIfNeeded\(\)\s*return\s*\}/,
    '#159: a waiting reading is settled or reported as the stall at its deadline')
  // #159: a run that starts settles an interruption's restart, so a stale end task can't start ARKit again.
  const start = body('startSessionIfPossible')
  assert.ok(start.indexOf('runState.started()') > start.indexOf('arView.session.run('), '#159: the run state follows the actual start')
  assert.match(body('applyInterruption'), /guard !interruption\.active, runState\.takeResume\(\) else \{ return \}/)
  const interruption = body('applyInterruption')
  assert.ok(
    interruption.indexOf('applyFailure()') >= 0
    && interruption.indexOf('applyFailure()') > interruption.indexOf('runState.interrupted()')
    && interruption.indexOf('applyFailure()') < interruption.indexOf('runState.takeResume()'),
    '#169: a recorded failure is applied before an interruption can resume the run',
  )
  assert.doesNotMatch(view, /sessionRunning = |interruptedRun/, '#159: only TraceBuddyARRunState changes whether a run is current')
  assert.match(body('emitPlacementState'), /reason: report\.reason,.*message: report\.message/)
  assert.match(body('observe'), /placementMissed: result == \.retired\(flow\.ledger\.requested\)/)
  assert.match(body('emit'), /event\["placementMissed"\] = true/)
  // Each recovery branch on its own: a call in one case body can't stand in for the other (#159).
  const caseBody = (code: string, step: string) => {
    const from = code.indexOf(step)
    const next = code.slice(from + step.length).search(/\n\s*case \.|\n\s*\}/)
    return code.slice(from, next < 0 ? undefined : from + step.length + next)
  }
  for (const step of ['case .preview:', 'case .locked:']) assert.match(caseBody(body('observe'), step), /flow\.recovered\(\)/, `${step} calls flow.recovered()`)
  // #159: every new view key is reported; a Surface reading casts from the frame it is verified through.
  assert.match(body('setViewKey'), /if flow\.ledger\.setView\(key, now: CACurrentMediaTime\(\)\) \{ releaseLock\(\) \}\s*\n\s*emitPlacementState\(\)/,
    '#159: a key change is reported even with nothing voided')
  assert.match(body('readNewestFrame'), /session\.raycast\(frame\.raycastQuery\(from: center, allowing: \.existingPlaneGeometry/)
  assert.match(body('readNewestFrame'), /session\.raycast\(frame\.raycastQuery\(from: center, allowing: \.estimatedPlane/)
  assert.doesNotMatch(body('readNewestFrame'), /arView\.raycast\(/, '#159: never the ARView pose, which may be newer than the frame')
  assert.match(body('invalidateTracking'), /flow\.recovered\(\)/)
  assert.doesNotMatch(source(`${ios}/TraceBuddyARViewPlacement.swift`) + source(`${ios}/TraceBuddyARPlacementFlow.swift`), /(var|let) \w+: ARFrame|\[ARFrame\]/, 'no ARFrame is kept')
  assert.match(body('consumeBreaks'), /guard placementMode == \.marker, let missedAt = breaks\.markerMissedAt/, 'O3: only marker mode has marker misses')
  assert.match(body('consumeBreaks'), /observe\(nil, observedAt: missedAt/, 'O3: a coalesced miss goes through the ledger')
}
console.log('Placement order checks passed.')
