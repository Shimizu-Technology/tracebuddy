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
  const swift = spawnSync('swift', ['-'], { encoding: 'utf8', input: source(`${ios}/TraceBuddyARPlacement.swift`) + source(`${ios}/TraceBuddyAREvidence.swift`) + String.raw`
func expect(_ condition: Bool, _ message: String) { if !condition { print("FAILED: \(message)"); exit(1) } }
typealias Ledger = TraceBuddyPlacementLedger
typealias Stream = TraceBuddyEvidenceStream
let hz = 1.0 / 60

// A session locked on the frame at 9.9 (attempt 1), then unlocked by the grown-up: frames were delivered at 60 Hz.
func lockedSession(through last: Double = 10, marker: Bool = false) -> (Ledger, Stream) {
  var ledger = Ledger()
  _ = ledger.setView(1, now: 0)
  _ = ledger.sessionEnded(now: 9)
  var stream = Stream(lifetime: 0.5)
  stream.restart(at: 9, marker: marker)
  var t = 9.5
  while t <= last + 1e-9 { stream.record(frame: t, normal: true, markerTracked: true); t += hz }
  _ = stream.takeBreaks()
  _ = ledger.request(1, origin: ledger.origin, now: 9.8)
  expect(ledger.evaluate(observedAt: 9.9, found: true, canPlace: true, now: 9.9) == .locked(1), "setup: locked")
  return (ledger, stream)
}

// What the AR view does with a relock (placeIfNeeded): breaks first, then continuity through the newest frame.
func relock(_ ledger: inout Ledger, _ stream: inout Stream, currentFrame: Double?, currentNormal: Bool, now: Double) -> (Stream.Continuity, Ledger.Request?) {
  if stream.takeBreaks().any { _ = ledger.evidenceLost(now: now) }
  let request = TraceBuddyPlaceRequest(attempt: 2, origin: ledger.origin, relocks: 1)
  let continuity = stream.continuity(currentFrame: currentFrame, currentNormal: currentNormal, now: now)
  switch continuity {
  case .unverified: return (continuity, nil)
  case .lost: _ = ledger.evidenceLost(now: now)
  case .continuous: break
  }
  return (continuity, ledger.request(request, now: now))
}

// O1. No frame returned since 10.0; the relock lands at 10.6, before the watchdog: no gap is recorded yet.
do {
  var (phone, stream) = lockedSession()
  let (continuity, answer) = relock(&phone, &stream, currentFrame: 10, currentNormal: true, now: 10.6)
  expect(continuity == .lost && answer == .refused, "O1: a relock 0.6 s after the last frame is refused")
  expect(!phone.holdsLock && phone.cancelledThrough == 2 && phone.requested == 2, "O1: the hold is gone and the refusal acknowledged")
  expect(phone.evaluate(observedAt: 10.7, found: true, canPlace: true, now: 10.7) == .preview, "O1: a returning frame only previews")
}
// The current frame is already limited, but its delegate task hasn't run.
do {
  var (phone, stream) = lockedSession()
  let (continuity, answer) = relock(&phone, &stream, currentFrame: 10 + hz, currentNormal: false, now: 10.02)
  expect(continuity == .lost && answer == .refused && !phone.holdsLock, "O1: a limited current frame refuses the relock")
}
// A limited tracking change reached the delegate, its main-actor task hasn't: the relock runs first.
do {
  var (phone, stream) = lockedSession()
  stream.record(trackingNormal: false)
  stream.record(trackingNormal: true)
  stream.record(frame: 10 + hz, normal: true, markerTracked: true)
  let (_, answer) = relock(&phone, &stream, currentFrame: 10 + hz, currentNormal: true, now: 10.02)
  expect(answer == .refused && !phone.holdsLock, "O1: a loss recorded before the hop refuses a relock that overtakes it")
}
// A recovered frame is visible in currentFrame before the delegate delivers it (or the limited one before it).
do {
  var (phone, stream) = lockedSession()
  var (continuity, answer) = relock(&phone, &stream, currentFrame: 10 + 2 * hz, currentNormal: true, now: 10.04)
  expect(continuity == .unverified && answer == nil && phone.holdsLock && phone.requested == 1, "O1: an undelivered frame confirms nothing yet")
  stream.record(frame: 10 + hz, normal: false, markerTracked: true)
  stream.record(frame: 10 + 2 * hz, normal: true, markerTracked: true)
  (continuity, answer) = relock(&phone, &stream, currentFrame: 10 + 2 * hz, currentNormal: true, now: 10.05)
  expect(answer == .refused && !phone.holdsLock, "O1: once delivered, the limited frame between refuses it")
  // The other order: the frames are delivered normal, and the deferred relock is confirmed.
  var (steady, steadyStream) = lockedSession()
  (continuity, answer) = relock(&steady, &steadyStream, currentFrame: 10 + hz, currentNormal: true, now: 10.02)
  expect(continuity == .unverified, "O1: deferred")
  steadyStream.record(frame: 10 + hz, normal: true, markerTracked: true)
  (continuity, answer) = relock(&steady, &steadyStream, currentFrame: 10 + hz, currentNormal: true, now: 10.03)
  expect(continuity == .continuous && answer == .relocked && steady.locked?.attempt == 2, "O1: confirmed once the delegate catches up")
}
// A real half-second gap, then fresh frames, before either the watchdog or the frame task ran.
do {
  var (phone, stream) = lockedSession()
  stream.record(frame: 10.6, normal: true, markerTracked: true)
  stream.record(frame: 10.6 + hz, normal: true, markerTracked: true)
  let (_, answer) = relock(&phone, &stream, currentFrame: 10.6 + hz, currentNormal: true, now: 10.63)
  expect(answer == .refused && !phone.holdsLock, "O1: a 0.6 s gap refuses the relock though fresh frames followed")
}
// Continuous: a busy main thread dropped every frame task for 0.3 s, but delivery never paused.
do {
  var (phone, stream) = lockedSession(through: 10.3)
  let floor = phone.observationFloor
  let (continuity, answer) = relock(&phone, &stream, currentFrame: stream.lastFrame, currentNormal: true, now: (stream.lastFrame ?? 0) + 0.01)
  expect(continuity == .continuous && answer == .relocked, "O1: a continuous relock is confirmed")
  expect(phone.locked?.attempt == 2 && phone.observationFloor == floor && phone.cancelledThrough == 0, "O1: the same placement, kept as it is")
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
  stream.record(frame: 4.9, normal: false, markerTracked: false)
  expect(!stream.takeBreaks().any, "O2: a frame from before the run is ignored")
  let monitor = TraceBuddyEvidenceMonitor<String>(lifetime: 0.5)
  monitor.restart(at: 0, marker: false)
  monitor.record(tracking: "limited", normal: false)
  monitor.record(frame: 1, state: "normal", normal: true, markerTracked: false)
  monitor.record(frame: 0.9, state: "stale", normal: true, markerTracked: false)
  expect(monitor.latestState == "normal" && monitor.takeBreaks().lost, "O2: the monitor keeps the latest delivered state and the loss")
}

// O3. Marker mode: one untracked frame between tracked ones, coalesced away before the main actor ran.
do {
  var stream = Stream(lifetime: 0.5)
  stream.restart(at: 0, marker: true)
  stream.record(frame: 1, normal: true, markerTracked: true)
  stream.record(frame: 1 + hz, normal: true, markerTracked: false)
  stream.record(frame: 1 + 2 * hz, normal: true, markerTracked: true)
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
  surface.record(frame: 1, normal: true, markerTracked: false)
  surface.record(frame: 1 + hz, normal: true, markerTracked: false)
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
  const missed = tracking(placing, { nativeAttempt: 1, nativeCancelled: 1, nativeOrigin: { view: 1, arSession: 4 } })
  assert.deepEqual([missed.state.phase, missed.effect, missed.state.cancelledThrough], ['adjusting', 'notFound', 1], 'O4: no paper, Lock comes back')
  const again = lock(missed.state, { nativeOrigin: { view: 1, arSession: 4 } })
  assert.deepEqual(again.state.origin, { view: 1, arSession: 4 }, 'O4: the next tap is bound to the new preview')
  const other = tracking(placing, { nativeAttempt: 1, nativeCancelled: 1, nativeOrigin: { view: 2, arSession: 4 } })
  assert.notEqual(other.effect, 'notFound', 'O4: an answer from another view is not a miss')
  const lost = tracking(placing, { trackingOk: false, nativeAttempt: 1, nativeCancelled: 1, nativeOrigin: { view: 1, arSession: 4 } })
  assert.equal(lost.effect, 'cancelled', 'O4: lost tracking is not "no paper"')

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
  const view = source(`${ios}/TraceBuddyARView.swift`)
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
  const place = body('placeIfNeeded')
  assert.ok(place.indexOf('consumeBreaks()') >= 0 && place.indexOf('consumeBreaks()') < place.indexOf('evidence.continuity('), 'O1: recorded losses first')
  assert.ok(place.indexOf('evidence.continuity(') < place.indexOf('placements.request(request'), 'O1: continuity before the ledger confirms')
  assert.match(place, /case \.unverified:\s*\n\s*deferredRelock = request/, 'O1: an undelivered frame defers the relock')
  assert.match(body('loseEvidence'), /refuseDeferredRelock\(\)/, 'O1: a loss refuses a deferred relock')
  assert.match(body('invalidateTracking'), /refuseDeferredRelock\(\)/, 'O1: so does the end of a session')
  const update = body('updatePlacement')
  assert.ok(update.indexOf('deferredRelock') < update.indexOf('consumeBreaks()') && update.indexOf('consumeBreaks()') < update.indexOf('cameraIsNormal'), 'O1–O3: records are acted on before the newest frame')
  assert.match(body('consumeBreaks'), /guard placementMode == \.marker, let missedAt = breaks\.markerMissedAt/, 'O3: only marker mode has marker misses')
  assert.match(body('consumeBreaks'), /observe\(nil, observedAt: missedAt/, 'O3: a coalesced miss goes through the ledger')
}
console.log('Placement order checks passed.')
