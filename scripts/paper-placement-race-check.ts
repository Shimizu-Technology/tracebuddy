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
  const ledger = source('mobile/modules/tracebuddy-ar/ios/TraceBuddyARPlacement.swift')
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
// The dev kit's integer request (no origin) still binds to the current session.
var devKit = Ledger()
_ = devKit.sessionEnded(now: 0)
expect(devKit.request(1, origin: nil, now: 1) == .accepted, "an integer request is accepted")
expect(devKit.evaluate(observedAt: 1.1, found: true, canPlace: true, now: 1.1) == .locked(1), "and locks")
expect(TraceBuddyPlaceRequest(["attempt": 3, "view": 2, "session": 5]) == .init(attempt: 3, origin: .init(view: 2, session: 5)), "the request object parses")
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
expect(miss.evaluate(observedAt: 1.1, found: false, canPlace: false, now: 1.1) == .retired(1), "a miss retires attempt 1")
expect(miss.cancelledThrough == 1 && miss.pending == nil, "acknowledged as void")
expect(miss.evaluate(observedAt: 1.2, found: true, canPlace: true, now: 1.2) == .preview, "the next surface doesn't lock without a tap")
expect(miss.request(2, origin: origin(miss), now: 1.3) == .accepted, "a second tap")
expect(miss.evaluate(observedAt: 1.4, found: true, canPlace: true, now: 1.4) == .locked(2), "places")
var stale = started()
_ = stale.request(1, origin: origin(stale), now: 1)
_ = stale.evaluate(observedAt: 1.1, found: true, canPlace: true, now: 1.1)
_ = stale.cancel(through: 1, now: 5)
_ = stale.request(2, origin: origin(stale), now: 5.1)
expect(stale.evaluate(observedAt: 4.9, found: false, canPlace: false, now: 5.2) == .waiting, "an old frame's miss doesn't decide")
expect(stale.pending == .init(attempt: 2, session: stale.session), "the attempt keeps waiting")
expect(stale.evaluate(observedAt: 5.3, found: true, canPlace: false, now: 5.3) == .preview && stale.pending != nil, "nor a frame it can't use yet")
expect(stale.evaluate(observedAt: 5.4, found: true, canPlace: true, now: 5.4) == .locked(2), "the first eligible frame locks")
print("Swift placement race checks passed.")
` })
  assert.equal(swift.status, 0, swift.stderr || swift.stdout)
  console.log(swift.stdout.trim())
} else {
  console.log('The Swift placement ledger check needs macOS; the JS checks ran here.')
}

// The AR view uses the ledger for those decisions (ARKit itself can't run here).
{
  const view = source('mobile/modules/tracebuddy-ar/ios/TraceBuddyARView.swift')
  const body = (name: string) => view.slice(view.indexOf(`func ${name}`), view.indexOf('\n  }\n', view.indexOf(`func ${name}`)))
  assert.match(body('updatePlacement'), /guard cameraIsNormal else \{ return loseEvidence\(\) \}/, 'a non-normal frame voids placements')
  assert.match(view, /if self\.cameraIsNormal \{ self\.updatePlacement\(\) \} else \{ self\.loseEvidence\(\) \}/, 'so does limited tracking')
  assert.match(body('armFreshnessDeadline'), /self\.loseEvidence\(/, 'and stale frames')
  assert.match(body('updateMarkerPlacement'), /return loseEvidence\(message: message\)/, 'and an untracked marker under a lock')
  assert.match(body('loseEvidence'), /placements\.evidenceLost/)
  assert.match(body('observe'), /placements\.evaluate\(/, 'surface and marker observations go through the ledger')
  assert.equal(view.match(/observe\(/g)?.length, 3, 'from both placement modes')
  assert.match(body('place(_ attempt'), /placements\.request\(attempt, origin: origin/)
  assert.match(body('setViewKey'), /placements\.setView/)
  assert.match(body('invalidateTracking'), /placements\.sessionEnded/)
  assert.match(body('resetSession'), /invalidateTracking\(\)/, 'a reset starts a new generation even before the session restarts')
  assert.doesNotMatch(view, /scheduleTrackingLoss|sessionGeneration \+=/, 'no lock waits out a loss, and only the ledger counts sessions')
  assert.match(view, /"viewKey": placements\.view, "arSession": placements\.session/, 'every event carries its origin')
  const module = source('mobile/modules/tracebuddy-ar/ios/TraceBuddyARModule.swift')
  assert.match(module, /Prop\("placeRequest"\) \{ \(view, request: \[String: Any\]\?\) in view\.placeIfNeeded\(TraceBuddyPlaceRequest\(request\)\) \}/)
  assert.match(module, /Prop\("viewKey"\)/)
  assert.match(module, /Prop\("placeRevision"\)/, 'the dev kit keeps its integer request')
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
  const { useStickPlacement } = loadHookModule<typeof import('../mobile/src/features/paper/useStickPlacement')>(
    'mobile/src/features/paper/useStickPlacement.ts',
    { react, '../ar/arTraceState': arTraceState, './paperLockModel': paperLockModel, './paperTheme': paperThemeModule },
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
  const useScreen = () => {
    const placement = useStickPlacement(guide, transition)
    const exit = useStickExit(17, owner, placement.stick.phase === 'child', placement.depart)
    return { ...placement, exit }
  }
  const render = () => rt.render(useScreen)
  return { render, rt, timers, owner, ended, effects, removal: () => beforeRemove, done: () => { rt.unmount(); childModeState.set(owner, false) } }
}
const event = (overrides: Partial<ARNativeState>) => ({
  viewKey: 1, arSession: 1, resetRevision: 0, placeRevision: 0, cancelRevision: 0, guideImageUri: guide, session: 'running',
  tracking: 'normal', reason: 'none', anchor: 'none', placement: 'none', candidateFresh: false, ...overrides,
})
const preview = (overrides: Partial<ARNativeState> = {}) => event({ anchor: 'surfaceFound', placement: 'preview', candidateFresh: true, ...overrides })
const locked = (overrides: Partial<ARNativeState> = {}) => event({ anchor: 'tracked', placement: 'locked', candidateFresh: true, ...overrides })

// 2. The request carries its preview's origin, and only an answer from that origin finishes it.
{
  const s = screen()
  let hook = s.render()
  hook.attach(1)
  hook.receive(preview({ arSession: 3 }))
  hook = s.render()
  hook.lock()
  hook = s.render()
  assert.deepEqual(hook.revisions.placeRequest, { attempt: 1, view: 1, session: 3 }, 'the request names its preview\'s view and AR session')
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
  hook.receive(event({ arSession: 4, placeRevision: 2, cancelRevision: 2 }))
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
  s.timers.advance(paperThemeModule.paperTheme.timing.placementTimeoutMs)
  hook = s.render()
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
  assert.deepEqual(hook.revisions.placeRequest, { attempt: 2, view: 2, session: 1 }, 'the retry is addressed to the new view')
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

console.log('Paper placement race checks passed.')
