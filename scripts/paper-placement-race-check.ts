// #94 / #52 review of #140: the placement races between the native view, the screen and navigation.
//  1. Lost evidence (limited tracking, stale frames, an untracked marker) voids a pending or held placement on
//     the phone at once, even after an Unlock: tracking that returns needs a later observation and a new attempt.
//  2. A request carries the view and AR session of the preview it came from; the phone refuses one delayed
//     across a restart, reset or remount, in any prop order, and answers carry that origin back.
//  3. Camera permission restored on the same screen mounts a new view: it recovers without Reset and the old
//     view's late events are ignored.
//  4. An accepted exit cancels placement synchronously, before navigation is queued, so a late answer can't
//     enter child mode and drop Back.
// Also: an evaluated miss retires the pending attempt, so a later surface never locks without a new tap.
// The review of #140 at 910065a (R1–R4):
//  R1. A tap delayed across a normal-tracking miss: the miss retires the preview it came from, once per gap.
//  R2. A frame gap is found from the delivered frames, even when fresh frames arrive before the watchdog.
//  R3. Relock after Unlock waits for the phone to confirm the same live hold; stale confirmations never count.
//  R4. The private dev kit binds each tap to its preview's view and session, like Stick to paper.
// The Swift ledger runs for real (macOS); the hooks run from their sources with fake timers and navigation.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

import * as arTraceState from '../mobile/src/features/ar/arTraceState'
import type { ARNativeState } from '../mobile/src/features/ar/arTraceState'
import { guardRoutingQueue } from '../mobile/src/features/paper/childModeNavigation'
import type { RoutingQueue } from '../mobile/src/features/paper/childModeNavigation'
import { childModeState } from '../mobile/src/features/paper/childModeState'
import * as paperLockModel from '../mobile/src/features/paper/paperLockModel'
import * as paperThemeModule from '../mobile/src/features/paper/paperTheme'
import type { StickTransitionHandler } from '../mobile/src/features/paper/useStickPlacement'
import { createFakeTimers, createHookRuntime, loadHookModule } from './paper-hook-harness'

const source = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')
const guide = 'file:///synthetic-guide.png'

// The phone's decisions: the AR view's placement ledger, compiled and run as Swift.
if (process.platform === 'darwin') {
  const ledger = source('mobile/modules/tracebuddy-ar/ios/TraceBuddyARPlacement.swift') + source('mobile/modules/tracebuddy-ar/ios/TraceBuddyAREvidence.swift')
  const swift = spawnSync('swift', ['-'], { encoding: 'utf8', input: ledger + String.raw`
func expect(_ condition: Bool, _ message: String) { if !condition { print("FAILED: \(message)"); exit(1) } }
typealias Ledger = TraceBuddyPlacementLedger
func origin(_ ledger: Ledger) -> TraceBuddyPlacementOrigin { ledger.origin }
func started(view: Int = 1) -> Ledger {
  var ledger = Ledger()
  _ = ledger.setView(view, now: 0)
  _ = ledger.sessionEnded(now: 0.5) // the session starts
  return ledger
}

// 1. Lost evidence voids a held lock: returning tracking can't show it, a stale frame can't preview, and only a new
//    attempt from a later observation locks again.
for unlockedFirst in [false, true] {
  var phone = started()
  expect(phone.request(1, origin: origin(phone), now: 1) == .accepted, "attempt 1")
  expect(phone.evaluate(observedAt: 1.1, found: true, canPlace: true, now: 1.1) == .locked(1), "locks on a fresh frame")
  // An intentional Unlock sends nothing to the phone: the lock is still held when the evidence breaks.
  if unlockedFirst { expect(!phone.cancel(through: 0, now: 1.5) && phone.holdsLock, "unlock keeps the lock") }
  expect(phone.evidenceLost(now: 2), "limited tracking voids the lock (unlocked first: \(unlockedFirst))")
  expect(!phone.holdsLock && phone.cancelledThrough == 1 && phone.pending == nil, "nothing held, and acknowledged")
  expect(phone.evaluate(observedAt: 1.9, found: true, canPlace: true, now: 2.2) == .waiting, "a frame from before the loss is no evidence")
  expect(phone.evaluate(observedAt: 2.1, found: true, canPlace: true, now: 2.2) == .preview, "recovery only previews")
  expect(phone.request(1, origin: origin(phone), now: 2.3) == .ignored, "the voided attempt can't come back")
  expect(phone.request(2, origin: origin(phone), now: 2.4) == .accepted, "a new attempt")
  expect(phone.evaluate(observedAt: 2.5, found: true, canPlace: true, now: 2.5) == .locked(2), "locks on a later frame")
}
var waiting = started()
_ = waiting.request(1, origin: origin(waiting), now: 1)
expect(waiting.evidenceLost(now: 1.2) && waiting.cancelledThrough == 1, "a pending attempt is voided by the loss too")
expect(waiting.evaluate(observedAt: 1.3, found: true, canPlace: true, now: 1.3) == .preview, "and never locks afterwards")
var quiet = started()
expect(!quiet.evidenceLost(now: 1) && quiet.cancelledThrough == 0, "a loss with nothing placed voids nothing")
expect(quiet.evaluate(observedAt: 0.9, found: true, canPlace: true, now: 1.1) == .waiting, "but older frames stop counting")

// A tap can still be crossing the bridge when tracking drops. ARKit may recover without a session restart.
var delayed = started()
expect(delayed.evaluate(observedAt: 1, found: true, canPlace: true, now: 1) == .preview, "ready before the tap")
let tapped = delayed.origin
_ = delayed.evidenceLost(now: 2)
let lost = delayed.origin
_ = delayed.evidenceLost(now: 2.1)
expect(delayed.origin == lost, "repeated limited frames describe the same interruption")
expect(delayed.evaluate(observedAt: 3, found: true, canPlace: true, now: 3) == .preview, "tracking recovered")
expect(delayed.request(1, origin: tapped, now: 3.1) == .refused, "a delayed tap cannot cross a tracking gap")
expect(delayed.cancelledThrough == 1 && !delayed.holdsLock, "acknowledge the old tap without placing")
expect(delayed.evaluate(observedAt: 4, found: true, canPlace: true, now: 4) == .preview, "no lock without a new tap")
expect(delayed.request(2, origin: origin(delayed), now: 4.1) == .accepted, "the new preview accepts a new tap")
expect(delayed.evaluate(observedAt: 5, found: true, canPlace: true, now: 5) == .locked(2), "only the new tap locks")

// The intentional Unlock and relock with continuous tracking: nothing invalidates it.
var steady = started()
_ = steady.request(1, origin: origin(steady), now: 1)
_ = steady.evaluate(observedAt: 1.1, found: true, canPlace: true, now: 1.1)
expect(steady.holdsLock && steady.cancelledThrough == 0, "an unlocked, continuous lock stays for relock")

// 2. Requests carry their origin. Delayed across a restart: refused and acknowledged before JS hears of it.
var restart = started()
let before = origin(restart)
expect(restart.sessionEnded(now: 2) == false && restart.session == before.session + 1, "the session restarts")
expect(restart.request(1, origin: before, now: 2.1) == .refused, "a request from the old session is refused")
expect(restart.requested == 1 && restart.cancelledThrough == 1 && restart.pending == nil, "and acknowledged as void")
expect(restart.evaluate(observedAt: 2.2, found: true, canPlace: true, now: 2.2) == .preview, "it never locks")
expect(restart.request(2, origin: origin(restart), now: 2.3) == .accepted, "a request from the new session works")
// Request first, then the restart (the other order): voided with the session.
var placeFirst = started()
_ = placeFirst.request(1, origin: origin(placeFirst), now: 1)
expect(placeFirst.sessionEnded(now: 1.1) && placeFirst.cancelledThrough == 1, "a restart voids the pending request")
// A reset before the session can restart still moves to a new generation.
var reset = started()
let beforeReset = origin(reset)
_ = reset.sessionEnded(now: 3)
expect(reset.request(1, origin: beforeReset, now: 3.1) == .refused, "a delayed request from before Reset is refused")
// Remount, in both prop orders: the view key arrives before or after the old view's request.
for keyFirst in [true, false] {
  var fresh = Ledger()
  let old = TraceBuddyPlacementOrigin(view: 1, session: 3)
  if keyFirst { _ = fresh.setView(2, now: 0) }
  expect(fresh.request(4, origin: old, now: 0.1) == .refused, "the old view's request is refused (key first: \(keyFirst))")
  if !keyFirst { _ = fresh.setView(2, now: 0.2) }
  _ = fresh.sessionEnded(now: 0.3)
  expect(fresh.cancelledThrough == 4 && fresh.pending == nil, "and acknowledged (key first: \(keyFirst))")
  expect(fresh.request(5, origin: origin(fresh), now: 0.4) == .accepted, "the new view's own request works (key first: \(keyFirst))")
}
expect(TraceBuddyPlaceRequest(["attempt": 3, "view": 2, "session": 5]) == .init(attempt: 3, origin: .init(view: 2, session: 5)), "the request object parses")
expect(TraceBuddyPlaceRequest(["attempt": 3, "view": 2, "session": 5, "relocks": 2]) == .init(attempt: 3, origin: .init(view: 2, session: 5), relocks: 2), "with the attempt a relock confirms")
expect(TraceBuddyPlaceRequest(["attempt": 3, "view": 2, "session": 5, "relocks": 0.5]) == nil, "never a fractional relock")
expect(TraceBuddyPlaceRequest(["attempt": 3, "view": 2]) == nil && TraceBuddyPlaceRequest(nil) == nil, "an incomplete request is no request")
expect(TraceBuddyPlaceRequest(["attempt": 1.5, "view": 2, "session": 5]) == nil, "nor a fractional one")

// 3. Permission restored, new view: cancellation N first leaves requested 0 and cancelled N; the place prop
//    first is refused. Either way the next attempt from the new view's own preview places.
for cancelFirst in [true, false] {
  var view = started(view: 2)
  let old = TraceBuddyPlacementOrigin(view: 1, session: 1)
  if cancelFirst {
    _ = view.cancel(through: 3, now: 1)
    expect(view.request(3, origin: old, now: 1) == .ignored && view.requested == 0, "cancel first: the old attempt is ignored")
  } else {
    expect(view.request(3, origin: old, now: 1) == .refused, "place first: the old attempt is refused")
    _ = view.cancel(through: 3, now: 1)
  }
  expect(view.cancelledThrough == 3, "both orders acknowledge attempt 3")
  expect(view.request(4, origin: origin(view), now: 2) == .accepted, "a new attempt from this view")
  expect(view.evaluate(observedAt: 2.1, found: true, canPlace: true, now: 2.1) == .locked(4), "places without Reset")
}

// Miss then hit: the first eligible frame decides. A miss retires the attempt, so the next surface only
// previews; frames from before the last invalidation leave the attempt waiting.
var miss = started()
_ = miss.cancel(through: 0, now: 0)
_ = miss.request(1, origin: origin(miss), now: 1)
let missOrigin = origin(miss)
expect(miss.evaluate(observedAt: 1.1, found: false, canPlace: false, now: 1.1) == .retired(1), "a miss retires attempt 1")
expect(miss.cancelledThrough == 1 && miss.pending == nil, "acknowledged as void")
expect(origin(miss) != missOrigin && miss.view == missOrigin.view, "the preview retires with it; the same view, so the screen hears \"no paper\"")
expect(miss.evaluate(observedAt: 1.2, found: true, canPlace: true, now: 1.2) == .preview, "the next surface doesn't lock without a tap")
expect(miss.request(2, origin: origin(miss), now: 1.3) == .accepted, "a second tap")
expect(miss.evaluate(observedAt: 1.4, found: true, canPlace: true, now: 1.4) == .locked(2), "places")
var stale = started()
_ = stale.request(1, origin: origin(stale), now: 1)
_ = stale.evaluate(observedAt: 1.1, found: true, canPlace: true, now: 1.1)
_ = stale.cancel(through: 1, now: 5)
_ = stale.request(2, origin: origin(stale), now: 5.1)
let staleOrigin = origin(stale)
expect(stale.evaluate(observedAt: 4.9, found: false, canPlace: false, now: 5.2) == .waiting, "an old frame's miss doesn't decide")
expect(origin(stale) == staleOrigin, "nor retire anything")
expect(stale.pending == .init(attempt: 2, session: stale.session), "the attempt keeps waiting")
expect(stale.evaluate(observedAt: 5.3, found: true, canPlace: false, now: 5.3) == .preview && stale.pending != nil, "nor a frame it can't use yet")
expect(stale.evaluate(observedAt: 5.4, found: true, canPlace: true, now: 5.4) == .locked(2), "the first eligible frame locks")

// Review of #140 at 910065a.
// R1. A tap delayed across a normal-tracking miss: the miss retires the preview it was based on (once per gap),
//     even though the phone has no pending attempt yet, so the delayed tap is refused when the surface returns.
var crossing = started()
expect(crossing.evaluate(observedAt: 1, found: true, canPlace: true, now: 1) == .preview, "R1: ready before the tap")
let tappedPreview = crossing.origin
expect(crossing.evaluate(observedAt: 1.1, found: false, canPlace: false, now: 1.1) == .nothing, "R1: the raycast misses before the tap arrives")
let afterMiss = crossing.origin
expect(afterMiss != tappedPreview, "R1: the miss retires the preview the tap was based on")
_ = crossing.evaluate(observedAt: 1.15, found: false, canPlace: false, now: 1.15)
expect(crossing.origin == afterMiss, "R1: once per gap, not on every missed frame")
expect(crossing.evaluate(observedAt: 1.2, found: true, canPlace: true, now: 1.2) == .preview, "R1: the surface returns")
expect(crossing.request(1, origin: tappedPreview, now: 1.3) == .refused && crossing.cancelledThrough == 1, "R1: the delayed tap is refused and acknowledged")
expect(crossing.evaluate(observedAt: 1.4, found: true, canPlace: true, now: 1.4) == .preview && !crossing.holdsLock, "R1: no lock without a fresh tap")
expect(crossing.request(2, origin: origin(crossing), now: 1.5) == .accepted, "R1: the fresh preview takes a fresh tap")
expect(crossing.evaluate(observedAt: 1.6, found: true, canPlace: true, now: 1.6) == .locked(2), "R1: which locks")
var searching = started()
let unseen = searching.origin
_ = searching.evaluate(observedAt: 1, found: false, canPlace: false, now: 1)
expect(searching.origin == unseen, "R1: a miss with no preview before it has nothing to retire")
// The same for a marker that leaves and comes back (the dev kit's Marker Lock, R4).
var marker = started()
_ = marker.evaluate(observedAt: 1, found: true, canPlace: true, now: 1)
let markerTap = TraceBuddyPlaceRequest(attempt: 1, origin: marker.origin)
_ = marker.evaluate(observedAt: 1.1, found: false, canPlace: false, now: 1.1)
_ = marker.evaluate(observedAt: 1.2, found: true, canPlace: true, now: 1.2)
expect(marker.request(markerTap, now: 1.3) == .refused, "R4: a tap delayed across a lost marker is refused when it is recovered")

// R2. The delivered frame stream: a gap longer than the frame lifetime is found from the frames themselves, even
//     when fresh frames arrive before the watchdog runs; healthy frames are never a gap.
var stream = TraceBuddyEvidenceStream(lifetime: 0.5)
stream.restart(at: 10, marker: false)
stream.record(frame: 9.8, normal: true, markerTracked: false, receivedAt: 9.8)
var t = 10.0
while t < 12 { stream.record(frame: t, normal: true, markerTracked: false, receivedAt: t); t += 1.0 / 60 }
expect(!stream.takeBreaks().gap, "R2: healthy 60 Hz frames are no gap")
stream.record(frame: t + 0.2, normal: true, markerTracked: false, receivedAt: t + 0.2)
expect(!stream.takeBreaks().gap, "R2: a few dropped frames are no gap")
stream.record(frame: t + 0.7, normal: true, markerTracked: false, receivedAt: t + 0.7)
expect(!stream.takeBreaks().gap, "R2: exactly the lifetime is still continuous")
stream.record(frame: t + 1.3, normal: true, markerTracked: false, receivedAt: t + 1.3)
stream.record(frame: t + 1.31, normal: true, markerTracked: false, receivedAt: t + 1.31)
stream.record(frame: t + 1.32, normal: true, markerTracked: false, receivedAt: t + 1.32)
expect(stream.takeBreaks().gap, "R2: a 0.6 s gap is found, though fresh frames followed it")
expect(!stream.takeBreaks().gap, "R2: and reported once")
stream.record(frame: t + 1.0, normal: true, markerTracked: false, receivedAt: t + 1.0)
expect(!stream.takeBreaks().gap, "R2: an out-of-order older frame is no gap")
stream.record(frame: t + 2, normal: true, markerTracked: false, receivedAt: t + 2)
stream.restart(at: t + 5, marker: false)
expect(!stream.takeBreaks().gap, "R2: a restart drops a gap from the previous run")
stream.record(frame: t + 4.9, normal: true, markerTracked: false, receivedAt: t + 4.9)
stream.record(frame: t + 5.6, normal: true, markerTracked: false, receivedAt: t + 5.6)
expect(!stream.takeBreaks().gap, "R2: the first frame of a run, and frames from before it, are no gap")
// The held Surface lock does not survive the gap, and the returning frames only preview.
var gapped = started()
_ = gapped.request(1, origin: origin(gapped), now: 1)
_ = gapped.evaluate(observedAt: 1.1, found: true, canPlace: true, now: 1.1)
expect(gapped.holdsLock, "R2: locked before the gap")
expect(gapped.evidenceLost(now: 2) && !gapped.holdsLock && gapped.cancelledThrough == 1, "R2: the gap voids the held lock")
expect(gapped.evaluate(observedAt: 2.1, found: true, canPlace: true, now: 2.1) == .preview, "R2: returning frames only preview")

// R3. Relock after an intentional Unlock confirms the same live hold on the phone, as a new attempt that keeps
//     the exact placement. Anything that broke the hold refuses it.
func lockedLedger() -> Ledger {
  var ledger = started()
  _ = ledger.request(1, origin: origin(ledger), now: 1)
  _ = ledger.evaluate(observedAt: 1.1, found: true, canPlace: true, now: 1.1)
  return ledger
}
var relock = lockedLedger()
let floor = relock.observationFloor
expect(relock.request(.init(attempt: 2, origin: origin(relock), relocks: 1), now: 2) == .relocked, "R3: continuous: the phone confirms the hold")
expect(relock.locked == .init(attempt: 2, session: relock.session) && relock.holdsLock && relock.requested == 2 && relock.cancelledThrough == 0,
       "R3: the same placement, now held by attempt 2")
expect(relock.observationFloor == floor && relock.pending == nil, "R3: kept as it is, without a new observation")
expect(relock.request(.init(attempt: 3, origin: origin(relock), relocks: 2), now: 3) == .relocked, "R3: and again after another Unlock")
expect(relock.request(.init(attempt: 3, origin: origin(relock), relocks: 1), now: 3.1) == .ignored, "R3: a duplicate is ignored")
for broken in ["lost", "cancelled", "restarted", "remounted", "other hold", "other origin"] {
  var phone = lockedLedger()
  var from = origin(phone)
  var relocks = 1
  switch broken {
  case "lost": _ = phone.evidenceLost(now: 1.5)
  case "cancelled": _ = phone.cancel(through: 1, now: 1.5)
  case "restarted": _ = phone.sessionEnded(now: 1.5)
  case "remounted": _ = phone.setView(9, now: 1.5)
  case "other hold": relocks = 2 // not the attempt the phone holds
  default: from = .init(view: from.view, session: from.session + 1)
  }
  expect(phone.request(.init(attempt: 2, origin: from, relocks: relocks), now: 2) == .refused, "R3: \(broken): the relock is refused")
  expect(!phone.holdsLock && phone.cancelledThrough >= 2 && phone.pending == nil, "R3: \(broken): nothing held, and acknowledged")
  expect(phone.evaluate(observedAt: 2.1, found: true, canPlace: true, now: 2.1) == .preview, "R3: \(broken): only a new tap places")
}
var superseded = lockedLedger()
_ = superseded.request(2, origin: origin(superseded), now: 2)
_ = superseded.evaluate(observedAt: 2.1, found: true, canPlace: true, now: 2.1)
expect(superseded.request(.init(attempt: 2, origin: origin(superseded), relocks: 1), now: 2.2) == .ignored, "R3: a stale relock after a new attempt is ignored")
expect(superseded.locked?.attempt == 2, "R3: and leaves the new placement alone")
print("Swift placement race checks passed.")
` })
  assert.equal(swift.status, 0, swift.stderr || swift.stdout)
  console.log(swift.stdout.trim())
} else {
  console.log('The Swift placement ledger check needs macOS; the JS checks ran here.')
}

// The AR view uses the ledger for those decisions (ARKit itself can't run here).
{
  // The view's placement lives in its own file (TraceBuddyARViewPlacement.swift), beside the session and rendering.
  const view = source('mobile/modules/tracebuddy-ar/ios/TraceBuddyARView.swift') + source('mobile/modules/tracebuddy-ar/ios/TraceBuddyARViewPlacement.swift')
  const body = (name: string) => view.slice(view.indexOf(`func ${name}`), view.indexOf('\n  }\n', view.indexOf(`func ${name}`)))
  assert.match(body('updatePlacement'), /guard cameraIsNormal else \{ return loseEvidence\(\) \}/, 'a non-normal frame voids placements')
  assert.match(view, /if self\.cameraIsNormal \{ self\.updatePlacement\(\) \} else \{ self\.loseEvidence\(\) \}/, 'so does limited tracking')
  assert.match(body('armFreshnessDeadline'), /self\.loseEvidence\(/, 'and stale frames')
  assert.match(body('followMarker'), /return loseEvidence\(message: markerMissMessage\)/, 'and an untracked marker under a lock')
  assert.match(body('loseEvidence'), /flow\.ledger\.evidenceLost/)
  assert.match(body('observe'), /flow\.ledger\.evaluate\(/, 'surface and marker observations go through the ledger')
  assert.equal(view.match(/observe\(/g)?.length, 3, 'a verified reading (either placement mode) and a coalesced marker miss')
  assert.match(body('placeIfNeeded'), /flow\.requestPlacement\(request, now:/)
  assert.match(source('mobile/modules/tracebuddy-ar/ios/TraceBuddyARPlacementFlow.swift'), /let answer = ledger\.request\(request, now: now\)/)
  assert.match(body('setViewKey'), /flow\.ledger\.setView/)
  assert.match(body('invalidateTracking'), /flow\.ledger\.sessionEnded/)
  assert.match(body('resetSession'), /invalidateTracking\(\)/, 'a reset starts a new generation even before the session restarts')
  assert.doesNotMatch(view, /scheduleTrackingLoss|sessionGeneration \+=/, 'no lock waits out a loss, and only the ledger counts sessions')
  assert.match(view, /"viewKey": flow\.ledger\.view, "arSession": flow\.ledger\.session/, 'every event carries its origin')
  const module = source('mobile/modules/tracebuddy-ar/ios/TraceBuddyARModule.swift')
  assert.match(module, /Prop\("placeRequest"\) \{ \(view, request: \[String: Any\]\?\) in view\.placeIfNeeded\(TraceBuddyPlaceRequest\(request\)\) \}/)
  assert.match(module, /Prop\("viewKey"\)/)
  assert.doesNotMatch(module, /Prop\("placeRevision"\)/, 'R4: no originless request remains, not even for the dev kit')
  assert.doesNotMatch(source('mobile/modules/tracebuddy-ar/ios/TraceBuddyARPlacement.swift'), /TraceBuddyPlacementOrigin\?/, 'R4: every request has an origin')
  // R2: every delivered frame is recorded before the main-actor gate, and a gap is acted on before the next frame.
  const didUpdate = view.slice(view.indexOf('didUpdate frame: ARFrame'), view.indexOf('cameraDidChangeTrackingState'))
  assert.ok(didUpdate.indexOf('evidence.record(frame: frame.timestamp') >= 0
    && didUpdate.indexOf('evidence.record(frame: frame.timestamp') < didUpdate.indexOf('frameUpdateGate.begin()'), 'R2: frames are recorded before the gate')
  assert.match(body('updatePlacement'), /if consumeBreaks\(\) \{ return \}/, 'R2: a gap voids before a returning frame counts')
  assert.match(body('consumeBreaks'), /if breaks\.gap \|\| breaks\.lost \{\s*\n\s*loseEvidence\(/, 'R2: through loseEvidence')
  assert.ok(body('updatePlacement').indexOf('consumeBreaks()') < body('updatePlacement').indexOf('cameraIsNormal'), 'R2: before anything else')
  assert.match(body('startSessionIfPossible'), /evidence\.restart\(at: sessionStartedAt/, 'R2: each run starts its own stream')
  // R3: a relock is answered from the ledger's confirmation, after any pending gap, without a new raycast.
  assert.match(body('placeIfNeeded'), /consumeBreaks\(\)/, 'R3: a pending gap breaks the hold before a relock is confirmed')
  assert.match(body('confirmRelock'), /case \.ready\(let request\)\?:\s*\n\s*let answer = flow\.ledger\.request\(request, now: CACurrentMediaTime\(\)\)[\s\S]*if answer != \.ignored \{ emitPlacementState\(\) \}/,
    'R3: the confirmed hold is reported as it is, without a raycast')
  assert.doesNotMatch(body('confirmRelock'), /raycast/)
  // R4: the private dev kit binds every tap to its preview's view and session, and accepts only its own answer.
  const devKit = source('mobile/src/features/ar/ARTraceScreen.tsx')
  assert.doesNotMatch(devKit, /placeRevision=/, 'R4: the dev kit sends no bare integer')
  assert.match(devKit, /placeRequest=\{placeRequest\}/)
  assert.match(devKit, /viewKey=\{viewKey\}/)
  assert.match(devKit, /nextARPlaceRequest\(/)
  assert.match(devKit, /childRequest === placeRequest && childModeReady/, 'a new Lock needs its own Start')
  // #159: a Start the phone's hold check refuses says the lock is gone and keeps Start off until the next report.
  assert.match(devKit, /if \(!holdsARPlacement\(placeRequest\.view, placeRequest\.session, placeRequest\.attempt\)\) \{\s*setRefusedReport\(nativeState\)\s*return\s*\}\s*setControlsOpen\(false\)\s*admitChild\(placeRequest\)/,
    '#159: a refused Start is shown; a held one still enters as before')
  assert.match(devKit, /const startRefused = refusedReport === nativeState/, '#159: until the phone reports again')
  assert.match(devKit, /answersARPlaceRequest\(currentNativeState, placeRequest\) && !startRefused/, '#159: Start is off meanwhile')
  assert.match(devKit, /startRefused\s*\?\s*\{ title: arDisplayCopy\.lost\.title, detail: arDisplayCopy\.limited\.detail \}/, '#159: and the status no longer says locked')
  assert.match(devKit, /if \(admitted\.current && .*answersARPlaceRequest\(nextState, admitted\.current\).*\s+admitChild\(null\)/,
    'a loss in the same JS turn clears the admission before the next render')
  const screen = source('mobile/src/features/paper/PaperLockScreen.tsx')
  assert.match(screen, /placeRequest=\{placement\.revisions\.placeRequest\}/)
  assert.match(screen, /attach=\{placement\.attach\}/)
  assert.match(screen, /useStickExit\(handoff, owner, childMode, placement\.depart\)/, 'an accepted exit cancels placement')
  assert.doesNotMatch(arTraceState.arDisplayCopy.limited.detail + arTraceState.arDisplayCopy.relocalizing.detail, /returns|looking for the paper again/,
    'limited tracking never promises an automatic lock')
  assert.match(arTraceState.arDisplayCopy.limited.detail, /lock it again/)
}

// The screen's side: the real hooks with fake timers, navigation and routing queue.
type Navigation = { isFocused: () => boolean; addListener: (event: string, listener: (event: { defaultPrevented: boolean }) => void) => () => void }
function screen(focused = { value: true }) {
  const rt = createHookRuntime()
  const timers = createFakeTimers()
  const react = { ...rt.React, useLayoutEffect: rt.React.useEffect }
  let beforeRemove: ((event: { defaultPrevented: boolean }) => void) | undefined
  const navigation: Navigation = {
    isFocused: () => focused.value,
    addListener: (_event, listener) => { beforeRemove = listener; return () => { beforeRemove = undefined } },
  }
  // The phone's live hold registry (TraceBuddyPlacementHolds), read synchronously at admission. By default it
  // follows each event as it is received; queue() models events the phone emitted before JS ran any of them.
  const native = { hold: null as null | { view: number; session: number; attempt: number }, asked: 0 }
  const follow = (e: ReturnType<typeof event>) => {
    native.hold = e.placement === 'locked' ? { view: e.viewKey, session: e.arSession, attempt: e.placeRevision } : null
  }
  const holdsARPlacement = (view: number, session: number, attempt: number) => {
    native.asked += 1
    const held = native.hold
    return held !== null && held.view === view && held.session === session && held.attempt === attempt
  }
  const { useStickPlacement } = loadHookModule<typeof import('../mobile/src/features/paper/useStickPlacement')>(
    'mobile/src/features/paper/useStickPlacement.ts',
    {
      react, '../ar/arTraceState': arTraceState, './paperLockModel': paperLockModel, './paperTheme': paperThemeModule,
      '../../../modules/tracebuddy-ar/src/TraceBuddyARModule': { holdsARPlacement },
    },
    { setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout },
  )
  const ended: number[] = []
  const { useStickExit } = loadHookModule<typeof import('../mobile/src/features/paper/useStickExit')>(
    'mobile/src/features/paper/useStickExit.ts', {
      react,
      'expo-router': { useNavigation: () => navigation },
      './childModeState': { childModeState },
      '../../../modules/tracebuddy-ar/src/TraceBuddyARModule': { endCameraHandoff: (id: number) => ended.push(id) },
    },
  )
  const owner = {}
  const effects: string[] = []
  // As PaperLockScreen: child mode is armed in the transition handler, and an accepted exit departs.
  const transition: { current: StickTransitionHandler } = {
    current: (before, next) => {
      if (next.effect) effects.push(next.effect)
      if ((before.phase === 'child') !== (next.state.phase === 'child')) childModeState.set(owner, next.state.phase === 'child')
    },
  }
  let raw: ((e: unknown) => void) | undefined
  const useScreen = () => {
    const placement = useStickPlacement(guide, transition)
    const exit = useStickExit(17, owner, placement.stick.phase === 'child', placement.depart)
    raw = placement.receive
    return { ...placement, receive: (e: ReturnType<typeof event>) => { follow(e); placement.receive(e) }, exit }
  }
  const render = () => rt.render(useScreen)
  /** Events the phone emitted in `emitted` order before JS ran any of them, so its hold is already the last
   *  emitted one's, then delivered to JS in `delivered` order (the same by default). */
  const queue = (emitted: ReturnType<typeof event>[], delivered = emitted) => {
    follow(emitted[emitted.length - 1])
    for (const e of delivered) raw!(e)
  }
  return { render, rt, timers, owner, ended, effects, native, queue, removal: () => beforeRemove, done: () => { rt.unmount(); childModeState.set(owner, false) } }
}
const event = (overrides: Partial<ARNativeState>) => ({
  viewKey: 1, arSession: 1, resetRevision: 0, placeRevision: 0, cancelRevision: 0, guideImageUri: guide, session: 'running',
  tracking: 'normal', reason: 'none', anchor: 'none', placement: 'none', candidateFresh: false, ...overrides,
})
const preview = (overrides: Partial<ARNativeState> = {}) => event({ anchor: 'surfaceFound', placement: 'preview', candidateFresh: true, ...overrides })
const locked = (overrides: Partial<ARNativeState> = {}) => event({ anchor: 'tracked', placement: 'locked', candidateFresh: true, ...overrides })

// A refused tap and a verified miss can have identical revisions. Only an actual miss means no paper.
for (const loss of [
  event({ arSession: 4, placeRevision: 1, cancelRevision: 1 }),
  event({ arSession: 4, tracking: 'limited' }),
  event({ arSession: 4, session: 'failed', tracking: 'unavailable', message: 'Reset Paper Lock' }),
]) {
  const s = screen()
  let hook = s.render()
  hook.attach(1)
  hook.receive(preview({ arSession: 3 }))
  hook = s.render()
  hook.lock()
  s.effects.length = 0
  hook.receive(loss)
  hook.receive(event({ arSession: 4, placeRevision: 1, cancelRevision: 1 }))
  assert.deepEqual(s.effects, ['trackingLost'], 'announce one loss, including when the request is still in transit')
  assert.equal(s.render().stick.phase, 'adjusting')
  s.done()
}

// 2. The request carries its preview's origin, and only an answer from that origin finishes it.
{
  const s = screen()
  let hook = s.render()
  hook.attach(1)
  hook.receive(preview({ arSession: 3 }))
  hook = s.render()
  hook.lock()
  hook = s.render()
  assert.deepEqual(hook.revisions.placeRequest, { attempt: 1, view: 1, session: 3, relocks: 0 }, 'the request names its preview\'s view and AR session')
  // The phone restarted (session 4) before it heard the request: an answer from there never counts.
  hook.receive(locked({ arSession: 4, placeRevision: 1 }))
  hook = s.render()
  assert.notEqual(hook.stick.phase, 'child', 'a lock from another AR session never starts child mode')
  assert.equal(hook.stick.cancelledThrough, 1, 'the attempt is void on the screen too')
  // A late answer from the old session is older than what was heard: ignored.
  hook.receive(locked({ arSession: 3, placeRevision: 1 }))
  hook = s.render()
  assert.equal(hook.stick.phase, 'adjusting')
  // The phone's first eligible frame missed (it retired the attempt): Couldn't find the paper, not a silent cancel.
  hook.receive(preview({ arSession: 4, placeRevision: 1, cancelRevision: 1 }))
  hook = s.render()
  hook.lock()
  hook = s.render()
  hook.receive(event({ arSession: 5, placeRevision: 2, cancelRevision: 2, placementMissed: true }))
  hook = s.render()
  assert.equal(hook.stick.phase, 'adjusting', 'a retired attempt gives Lock back')
  assert.equal(s.effects.at(-1), 'notFound', 'with the not-found message')
  s.done()
}

// 3. Camera permission restored on the same screen: a new view recovers without Reset; the old view is ignored.
{
  const s = screen()
  let hook = s.render()
  const detachOld = hook.attach(1)
  hook.receive(preview())
  hook = s.render()
  hook.lock()
  // The placing render installs the timeout before the clock moves (#159).
  s.render()
  s.timers.advance(paperThemeModule.paperTheme.timing.placementTimeoutMs)
  hook = s.render()
  assert.deepEqual([hook.stick.phase, hook.stick.cancelledThrough], ['adjusting', 1], 'the timeout cancelled attempt 1 before the phone acknowledged it')
  hook.receive(event({ placeRevision: 1, cancelRevision: 1 }))
  hook = s.render()
  assert.deepEqual([hook.stick.attempt, hook.stick.cancelledThrough, hook.current.placeRevision], [1, 1, 1], 'attempt 1 is cancelled and acknowledged')
  // Permission lost and restored: the old view unmounts, a new one mounts and hears cancellation 1 first.
  detachOld()
  hook.attach(2)
  hook = s.render()
  hook.receive(preview({ viewKey: 2, arSession: 1, placeRevision: 0, cancelRevision: 1 }))
  hook = s.render()
  assert.equal(hook.placementReady, true, 'the new view\'s preview is offered for Lock')
  hook.lock()
  hook = s.render()
  assert.deepEqual(hook.revisions.placeRequest, { attempt: 2, view: 2, session: 1, relocks: 0 }, 'the retry is addressed to the new view')
  // The old view's delayed events never count, whatever they claim.
  hook.receive(locked({ viewKey: 1, placeRevision: 2, cancelRevision: 1 }))
  hook = s.render()
  assert.equal(hook.stick.phase, 'placing', 'a late event from the old view is ignored')
  hook.receive(locked({ viewKey: 2, placeRevision: 2, cancelRevision: 1 }))
  hook = s.render()
  assert.equal(hook.stick.phase, 'child', 'the new view places without Reset')
  s.done()
}

// 4. Close (or a system removal) while placing cancels at once: the answer that arrives before the queued Back
//    runs can't enter child mode, and Back still runs. #137's protections stay.
for (const route of ['Close', 'system removal', 'expiry']) {
  const s = screen()
  const routing: RoutingQueue = { queue: [], add: (action: never) => { routing.queue.push(action) }, run: () => {} }
  routing.run = (() => { const queued = routing.queue as (() => void)[]; routing.queue = []; queued.forEach((run) => run()) }) as RoutingQueue['run']
  guardRoutingQueue(routing, childModeState.isActive, () => undefined)
  let backs = 0
  const back = () => routing.add((() => { backs += 1 }) as never)
  let hook = s.render()
  hook.attach(1)
  hook.receive(preview())
  hook = s.render()
  hook.lock()
  hook = s.render()
  assert.equal(hook.stick.phase, 'placing')
  if (route === 'Close') hook.exit(back)
  else if (route === 'expiry') hook.exit(back, 'expired')
  else s.removal()!({ defaultPrevented: false })
  assert.deepEqual(s.ended, [17], `${route}: the handoff is revoked`)
  assert.equal(hook.stick.phase, 'placing', 'the rendered state is still placing')
  // The native answer for attempt 1 arrives before the router runs Back.
  hook.receive(locked({ placeRevision: 1 }))
  hook = s.render()
  assert.notEqual(hook.stick.phase, 'child', `${route}: the late answer can't lock a departing screen`)
  assert.equal(childModeState.has(s.owner), false)
  routing.run(undefined as never)
  if (route !== 'system removal') assert.equal(backs, 1, `${route}: Back runs`)
  // Expiry is one-shot; the user can still choose Close after a prevented navigation.
  hook.exit(back, 'expired')
  routing.run(undefined as never)
  assert.equal(backs, route === 'system removal' ? 0 : 1, 'a duplicate expiry sends no second Back')
  hook.exit(back)
  routing.run(undefined as never)
  assert.equal(backs, route === 'system removal' ? 1 : 2, 'a user retry still leaves')
  s.done()
}
// Child mode keeps #137's protection: Close and removal are refused, nothing departs, the lock holds.
{
  const s = screen()
  let hook = s.render()
  hook.attach(1)
  hook.receive(preview())
  hook = s.render()
  hook.lock()
  hook.receive(locked({ placeRevision: 1 }))
  hook = s.render()
  assert.equal(hook.stick.phase, 'child')
  let left = false
  hook.exit(() => { left = true })
  s.removal()!({ defaultPrevented: false })
  hook = s.render()
  assert.deepEqual([left, s.ended.length, hook.stick.phase, hook.stick.cancelledThrough], [false, 0, 'child', 0], 'child mode is untouched')
  s.done()
}

// R3. Relock after an intentional Unlock waits for the phone to confirm the same live hold. A cached "ready" is
//     not enough: the phone may have voided it already. Stale confirmations never count.
const unlockedScreen = () => {
  const s = screen()
  let hook = s.render()
  const detach = hook.attach(1)
  hook.receive(preview())
  hook = s.render()
  hook.lock()
  hook.receive(locked({ placeRevision: 1 }))
  hook = s.render()
  assert.equal(hook.stick.phase, 'child')
  hook.dispatch({ type: 'unlock' })
  hook.receive(locked({ placeRevision: 1 }))
  hook = s.render()
  assert.equal(hook.childModeReady, true, 'the cached state says the hold is still there')
  hook.lock()
  hook = s.render()
  return { s, hook, detach }
}
{
  const unlocked = unlockedScreen()
  const { s } = unlocked
  let { hook } = unlocked
  assert.equal(hook.stick.phase, 'placing', 'R3: relock asks the phone before child mode')
  assert.equal(childModeState.has(s.owner), false, 'R3: child mode is not armed yet')
  assert.deepEqual(hook.revisions, { resetRevision: 0, placeRequest: { attempt: 2, view: 1, session: 1, relocks: 1 }, cancelRevision: 0 },
    'R3: a new attempt that confirms attempt 1, without cancelling it')
  hook.receive(locked({ placeRevision: 1 }))
  hook = s.render()
  assert.equal(hook.stick.phase, 'placing', 'R3: the old attempt\'s lock is no confirmation')
  hook.receive(locked({ placeRevision: 2 }))
  hook = s.render()
  assert.equal(hook.stick.phase, 'child', 'R3: the phone confirmed the same hold')
  assert.equal(s.effects.at(-1), 'enterChild')
  s.done()
}
{
  // The phone lost the hold, but the loss hasn't reached the screen: the relock is refused.
  const unlocked = unlockedScreen()
  const { s } = unlocked
  let { hook } = unlocked
  hook.receive(event({ arSession: 2, placeRevision: 2, cancelRevision: 2 }))
  hook = s.render()
  assert.equal(hook.stick.phase, 'adjusting', 'R3: refused: back to adjusting')
  assert.equal(s.effects.at(-1), 'trackingLost', 'R3: with the check-and-lock-again message')
  hook.receive(event({ arSession: 2, placeRevision: 1, cancelRevision: 1 }))
  hook.receive(locked({ placeRevision: 2 }))
  hook = s.render()
  assert.equal(hook.stick.phase, 'adjusting', 'R3: the late loss and a stale confirmation change nothing')
  hook.receive(preview({ arSession: 2, placeRevision: 2, cancelRevision: 2 }))
  hook = s.render()
  hook.lock()
  hook = s.render()
  assert.deepEqual(hook.revisions.placeRequest, { attempt: 3, view: 1, session: 2, relocks: 0 }, 'R3: the next Lock places afresh')
  hook.receive(locked({ placeRevision: 2 }))
  hook = s.render()
  assert.equal(hook.stick.phase, 'placing', 'R3: a confirmation of the refused relock can\'t finish the new attempt')
  s.done()
}
for (const cancelBy of ['done', 'reset', 'timeout']) {
  const unlocked = unlockedScreen()
  const { s } = unlocked
  let { hook } = unlocked
  if (cancelBy === 'timeout') s.timers.advance(paperThemeModule.paperTheme.timing.placementTimeoutMs)
  else hook.dispatch({ type: cancelBy as 'done' | 'reset' })
  hook = s.render()
  assert.equal(hook.revisions.cancelRevision, 2, `R3: ${cancelBy} cancels the relock on the phone`)
  hook.receive(locked({ placeRevision: 2, resetRevision: hook.stick.session }))
  hook = s.render()
  assert.notEqual(hook.stick.phase, 'child', `R3: ${cancelBy}: a late confirmation can't start child mode`)
  if (cancelBy === 'done') { hook.dispatch({ type: 'keepTracing' }); hook = s.render() }
  assert.equal(hook.childModeReady, false, `R3: ${cancelBy}: nor show the old hold as locked`)
  s.done()
}
{
  // Close while the phone confirms: the confirmation arrives before Back runs.
  const unlocked = unlockedScreen()
  const { s } = unlocked
  let { hook } = unlocked
  let left = false
  hook.exit(() => { left = true })
  hook.receive(locked({ placeRevision: 2 }))
  hook = s.render()
  assert.deepEqual([left, hook.stick.phase, childModeState.has(s.owner), hook.revisions.cancelRevision], [true, 'adjusting', false, 2], 'R3: exit wins')
  s.done()
}
{
  // Camera permission returns mid-relock: the old view's confirmation is ignored and the new view has no hold.
  const unlocked = unlockedScreen()
  const { s, detach } = unlocked
  let { hook } = unlocked
  detach()
  hook.attach(2)
  hook = s.render()
  hook.receive(locked({ viewKey: 1, placeRevision: 2 }))
  hook = s.render()
  assert.equal(hook.stick.phase, 'placing', 'R3: the old view\'s confirmation is ignored')
  hook.receive(event({ viewKey: 2, arSession: 1, placeRevision: 2, cancelRevision: 2 }))
  hook = s.render()
  assert.equal(hook.stick.phase, 'adjusting', 'R3: the new view refuses the relock')
  assert.equal(childModeState.has(s.owner), false)
  s.done()
}

// T3 (timing recheck at c563c21). A success still queued after the phone already lost that exact hold: JS asks the
//     phone's hold registry at admission, so child mode, its guard, the toast and the haptic never start. Nothing
//     waits for the main thread, and a success the phone still holds enters child mode once.
const enteredChild = (s: ReturnType<typeof screen>) => s.effects.filter((effect) => effect === 'enterChild').length
for (const order of ['success then loss', 'loss then success'] as const) {
  // Relock after an intentional Unlock.
  const unlocked = unlockedScreen()
  const { s } = unlocked
  s.effects.length = 0
  const success = locked({ placeRevision: 2 })
  const loss = event({ arSession: 2, placeRevision: 2, cancelRevision: 2 })
  // The phone confirmed, then lost the hold: JS hears the two in either order (#159).
  s.queue([success, loss], order === 'success then loss' ? [success, loss] : [loss, success])
  assert.equal(s.native.hold, null, `T3 relock, ${order}: the phone no longer holds the success it sent`)
  let hook = s.render()
  assert.equal(enteredChild(s), 0, `T3 relock, ${order}: no child mode from a hold the phone already lost`)
  assert.equal(childModeState.has(s.owner), false, `T3 relock, ${order}: the child guard is never armed`)
  assert.deepEqual([hook.stick.phase, hook.stick.cancelledThrough], ['adjusting', 2], `T3 relock, ${order}: back to adjusting, attempt 2 void`)
  assert.deepEqual(s.effects, ['trackingLost'], `T3 relock, ${order}: one check-and-lock-again message`)
  // Recovery: a fresh preview from the new AR session takes a fresh tap, which places afresh and enters once.
  hook.receive(preview({ arSession: 2, placeRevision: 2, cancelRevision: 2 }))
  hook = s.render()
  hook.lock()
  hook = s.render()
  assert.deepEqual(hook.revisions.placeRequest, { attempt: 3, view: 1, session: 2, relocks: 0 }, `T3 relock, ${order}: a fresh tap places afresh`)
  hook.receive(locked({ arSession: 2, placeRevision: 3, cancelRevision: 2 }))
  hook = s.render()
  assert.deepEqual([hook.stick.phase, enteredChild(s), childModeState.has(s.owner)], ['child', 1, true], `T3 relock, ${order}: recovers`)
  s.done()
}
for (const order of ['success then loss', 'loss then success'] as const) {
  // First Lock: the same schedule before any child mode.
  const s = screen()
  let hook = s.render()
  hook.attach(1)
  hook.receive(preview())
  hook = s.render()
  hook.lock()
  s.render()
  const success = locked({ placeRevision: 1 })
  const loss = event({ arSession: 2, placeRevision: 1, cancelRevision: 1, tracking: 'limited', reason: 'excessiveMotion' })
  s.queue([success, loss], order === 'success then loss' ? [success, loss] : [loss, success])
  assert.equal(s.native.hold, null, `T3 first Lock, ${order}: the phone no longer holds the success it sent`)
  hook = s.render()
  assert.equal(enteredChild(s), 0, `T3 first Lock, ${order}: no child mode`)
  assert.equal(childModeState.has(s.owner), false, `T3 first Lock, ${order}: no guard`)
  assert.deepEqual([hook.stick.phase, hook.stick.cancelledThrough], ['adjusting', 1], `T3 first Lock, ${order}: Lock comes back`)
  hook.receive(preview({ arSession: 2, placeRevision: 1, cancelRevision: 1 }))
  hook = s.render()
  hook.lock()
  hook.receive(locked({ arSession: 2, placeRevision: 2, cancelRevision: 1 }))
  hook = s.render()
  assert.deepEqual([hook.stick.phase, enteredChild(s)], ['child', 1], `T3 first Lock, ${order}: a fresh tap recovers`)
  s.done()
}
{
  // Accepted answers: the phone still holds them when JS admits them, first Lock and relock, each enters once.
  const unlocked = unlockedScreen()
  const { s } = unlocked
  assert.equal(enteredChild(s), 1, 'T3: the first Lock entered once')
  s.queue([locked({ placeRevision: 2 }), locked({ placeRevision: 2 })])
  assert.notEqual(s.native.hold, null, 'T3: the duplicate success is still held')
  let hook = s.render()
  assert.deepEqual([hook.stick.phase, enteredChild(s), childModeState.has(s.owner)], ['child', 2, true], 'T3: the held relock enters once')
  // A stale success (the old attempt, another session, or after restart) is never admitted, even while some hold exists.
  hook.dispatch({ type: 'unlock' })
  hook = s.render()
  hook.lock()
  s.render()
  const asked = s.native.asked
  s.queue([locked({ placeRevision: 2 })])
  s.queue([locked({ arSession: 5, placeRevision: 3 })])
  hook = s.render()
  assert.deepEqual([hook.stick.phase, enteredChild(s)], ['adjusting', 2], 'T3: stale or restarted answers never enter')
  assert.equal(s.native.asked, asked, 'T3: only a candidate admission asks the phone')
  s.done()
}
for (const cancelBy of ['timeout', 'reset', 'exit', 'remount'] as const) {
  // Cancelled on the screen first: the queued success, held or not on the phone, changes nothing.
  const unlocked = unlockedScreen()
  const { s, detach } = unlocked
  let { hook } = unlocked
  s.effects.length = 0
  if (cancelBy === 'timeout') s.timers.advance(paperThemeModule.paperTheme.timing.placementTimeoutMs)
  else if (cancelBy === 'reset') hook.dispatch({ type: 'reset' })
  else if (cancelBy === 'exit') hook.exit(() => undefined)
  else { detach(); hook.attach(2) }
  hook = s.render()
  s.queue([locked({ placeRevision: 2, resetRevision: hook.stick.session })])
  s.render()
  assert.equal(enteredChild(s), 0, `T3: ${cancelBy}: a queued success never enters`)
  assert.equal(childModeState.has(s.owner), false, `T3: ${cancelBy}: no guard`)
  s.done()
}

// G (finding on c563c21). The phone keeps a stall's guidance on the later, higher-revision refusal, so the screen's
//    final advice says what to do (not generic text); a recovered preview clears it.
{
  const unlocked = unlockedScreen()
  const { s } = unlocked
  const stalled = 'Tracking frames stopped. Hold still, then lock the guide again.'
  s.queue([event({ arSession: 2, placeRevision: 1, cancelRevision: 1, message: stalled }), event({ arSession: 2, placeRevision: 2, cancelRevision: 2, message: stalled })])
  let hook = s.render()
  assert.deepEqual([hook.stick.phase, hook.stick.cancelledThrough], ['adjusting', 2], 'G: the stalled relock is acknowledged')
  assert.equal(arTraceState.arTrackingAdvice(hook.current), stalled, 'G: the final advice is the stall guidance')
  hook.receive(preview({ arSession: 2, placeRevision: 2, cancelRevision: 2 }))
  hook = s.render()
  assert.notEqual(arTraceState.arTrackingAdvice(hook.current), stalled, 'G: recovery clears it')
  assert.equal(hook.placementReady, true)
  s.done()
}

// R4. The private dev kit: each tap is bound to the view and AR session of the preview it was based on, and only
//     the answer to that request can enable child mode.
{
  const { nextARPlaceRequest, answersARPlaceRequest, noARPlaceRequest } = arTraceState
  const shown = arTraceState.normalizeARNativeState(preview({ viewKey: 4, arSession: 6 }))
  const tap = nextARPlaceRequest(noARPlaceRequest, shown)
  assert.deepEqual(tap, { attempt: 1, view: 4, session: 6, relocks: 0 }, 'R4: the tap names its preview')
  assert.deepEqual(nextARPlaceRequest(tap, shown), { attempt: 2, view: 4, session: 6, relocks: 0 }, 'R4: each tap is a new attempt')
  const answer = (overrides: Partial<ARNativeState>) => arTraceState.normalizeARNativeState(locked({ viewKey: 4, arSession: 6, placeRevision: 1, ...overrides }))
  assert.equal(answersARPlaceRequest(answer({}), tap), true, 'R4: its own answer')
  assert.equal(answersARPlaceRequest(answer({ arSession: 7 }), tap), false, 'R4: not one from a recovered or restarted session')
  assert.equal(answersARPlaceRequest(answer({ viewKey: 5 }), tap), false, 'R4: nor from a remounted view')
  assert.equal(answersARPlaceRequest(answer({ placeRevision: 0 }), tap), false, 'R4: nor an older attempt')
}

console.log('Paper placement race checks passed.')
