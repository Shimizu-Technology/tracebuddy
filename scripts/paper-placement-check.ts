// #94 / #52: a cancelled Stick to paper placement loses all authority on the phone and on the screen.
// Timeout, Done, Reset, leaving or losing the session invalidate it, including answers that arrive late; only
// a fresh attempt from a later camera observation can lock again. An intentional Unlock alone may relock the
// same placement while its evidence stays continuous. Synthetic events only; real ARKit needs a device.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

import * as arTraceState from '../mobile/src/features/ar/arTraceState'
import { canEnterARChildMode, canLockARPlacement, initialARNativeState, normalizeARNativeState } from '../mobile/src/features/ar/arTraceState'
import type { ARNativeState } from '../mobile/src/features/ar/arTraceState'
import * as paperLockModel from '../mobile/src/features/paper/paperLockModel'
import { initialStickState, stickTransition, trustedNativeState } from '../mobile/src/features/paper/paperLockModel'
import type { StickEvent, StickState } from '../mobile/src/features/paper/paperLockModel'
import * as paperThemeModule from '../mobile/src/features/paper/paperTheme'
import { paperTheme } from '../mobile/src/features/paper/paperTheme'
import type { StickTransitionHandler } from '../mobile/src/features/paper/useStickPlacement'
import { createFakeTimers, createHookRuntime, loadHookModule } from './paper-hook-harness'

const source = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')

// 1. The model, step by step, with the native view's answers delivered in every order.
{
  type Native = { attempt: number; cancelled: number; session?: number }
  const lock = (native: Native, ready: { placement?: boolean; child?: boolean } = {}): StickEvent => ({
    type: 'lock', placementReady: ready.placement ?? true, childModeReady: ready.child ?? false,
    nativeAttempt: native.attempt, nativeCancelled: native.cancelled,
  })
  const tracked = (native: Native, overrides: Partial<Extract<StickEvent, { type: 'tracking' }>> = {}): StickEvent => ({
    type: 'tracking', childModeReady: true, trackingOk: true, placement: 'locked',
    nativeSession: native.session ?? 0, nativeAttempt: native.attempt, nativeCancelled: native.cancelled, ...overrides,
  })
  const limited = (native: Native) => tracked(native, { childModeReady: false, trackingOk: false })
  const run = (steps: StickEvent[], from: StickState = initialStickState) =>
    steps.reduce((state, step) => stickTransition(state, step).state, from)

  // The final placement case in #52: Lock, time out, then the native lock for attempt 1 is still there and the
  // next Lock must not reuse it. Until the native view acknowledges the cancellation, Lock waits.
  const timedOut = run([lock({ attempt: 0, cancelled: 0 }), { type: 'placementTimeout', attempt: 1 }])
  assert.equal(timedOut.phase, 'adjusting')
  assert.equal(timedOut.cancelledThrough, 1, 'the timeout cancels attempt 1')
  const early = stickTransition(timedOut, lock({ attempt: 1, cancelled: 0 }, { placement: true, child: true }))
  assert.equal(early.effect, 'waiting', 'Lock waits until the phone acknowledges the cancellation')
  assert.equal(early.state.attempt, 1, 'no new attempt is sent before the acknowledgement')
  // Acknowledged, with a later observation (a fresh preview): the next attempt is a new placement.
  const retried = stickTransition(timedOut, lock({ attempt: 1, cancelled: 1 }))
  assert.equal(retried.effect, 'place')
  assert.equal(retried.state.attempt, 2)
  // The old answer is delivered last, after the retry: it can't finish or disturb the new attempt.
  assert.equal(stickTransition(retried.state, tracked({ attempt: 1, cancelled: 1 })).state.phase, 'placing', 'a late answer to attempt 1 is ignored')
  assert.equal(stickTransition(retried.state, tracked({ attempt: 2, cancelled: 1 })).state.phase, 'child', 'only the fresh placement succeeds')

  // Done after an intentional unlock: Done ends the placement, so Keep tracing then Lock can't jump back to it.
  const unlocked = run([lock({ attempt: 0, cancelled: 0 }), tracked({ attempt: 1, cancelled: 0 }), { type: 'unlock' }])
  assert.equal(unlocked.phase, 'adjusting')
  assert.equal(stickTransition(unlocked, lock({ attempt: 1, cancelled: 0 }, { placement: false, child: true })).state.phase, 'child',
    'an intentional unlock and relock reuses the still-valid placement')
  // A new attempt instead of a relock supersedes the unlocked one: the phone is told to drop it.
  const superseding = stickTransition(unlocked, lock({ attempt: 1, cancelled: 0 }, { placement: true, child: false })).state
  assert.deepEqual([superseding.attempt, superseding.cancelledThrough], [2, 1], 'placing again cancels the earlier attempt')
  const afterDone = run([{ type: 'done' }, { type: 'keepTracing' }], unlocked)
  assert.equal(afterDone.cancelledThrough, 1, 'Done cancels the unlocked placement')
  assert.notEqual(stickTransition(afterDone, lock({ attempt: 1, cancelled: 1 }, { placement: false, child: true })).state.phase, 'child',
    'after Done, Lock never reuses the old placement')

  // Leaving the screen after an unlock cancels it too.
  const afterBlur = run([{ type: 'blur' }], unlocked)
  assert.equal(afterBlur.cancelledThrough, 1, 'leaving cancels the unlocked placement')
  assert.notEqual(stickTransition(afterBlur, lock({ attempt: 1, cancelled: 1 }, { placement: false, child: true })).state.phase, 'child')

  // Losing tracking in child mode is not an unlock: the placement is gone even if tracking comes back.
  const child = run([lock({ attempt: 0, cancelled: 0 }), tracked({ attempt: 1, cancelled: 0 })])
  const lost = stickTransition(child, limited({ attempt: 1, cancelled: 0 }))
  assert.equal(lost.effect, 'trackingLost')
  assert.equal(lost.state.cancelledThrough, 1, 'tracking loss cancels the placement')
  const relocalized = stickTransition(lost.state, tracked({ attempt: 1, cancelled: 0 })).state
  assert.notEqual(stickTransition(relocalized, lock({ attempt: 1, cancelled: 1 }, { placement: false, child: true })).state.phase, 'child',
    'a relocalized old placement never counts as a relock')

  // Continuity after an unlock: a break in tracking evidence while unlocked ends the reuse.
  const broken = run([limited({ attempt: 1, cancelled: 0 }), tracked({ attempt: 1, cancelled: 0 })], unlocked)
  assert.equal(broken.cancelledThrough, 1, 'a tracking break while unlocked cancels the placement')
  assert.notEqual(stickTransition(broken, lock({ attempt: 1, cancelled: 1 }, { placement: false, child: true })).state.phase, 'child')

  // The phone voids a placement on its own when its session is lost (interruption, background, failure).
  const voided = stickTransition(unlocked, tracked({ attempt: 1, cancelled: 1 }, { childModeReady: false, trackingOk: false, placement: 'none' }))
  assert.equal(voided.state.cancelledThrough, 1, 'a placement the phone voided is cancelled on the screen too')

  // Placements are bound to the session: after Reset, an answer from the earlier session never counts.
  const reset = run([lock({ attempt: 0, cancelled: 0 }), { type: 'reset' }])
  assert.equal(reset.cancelledThrough, 1)
  assert.equal(reset.session, 1, 'Reset starts a new session')
  const again = stickTransition(reset, lock({ attempt: 1, cancelled: 1, session: 1 })).state
  assert.equal(stickTransition(again, tracked({ attempt: 2, cancelled: 1, session: 0 })).state.phase, 'placing',
    'an answer tagged with the old session is ignored')
  assert.equal(stickTransition(again, tracked({ attempt: 2, cancelled: 1, session: 1 })).state.phase, 'child')
}

// 2. The bridge carries the cancellation: the native view hears it and acknowledges it.
{
  assert.equal(normalizeARNativeState({ cancelRevision: 3 }).cancelRevision, 3, 'the acknowledgement crosses the bridge')
  assert.equal(normalizeARNativeState({ cancelRevision: -2 }).cancelRevision, -1, 'a malformed acknowledgement is unknown')
  assert.match(source('mobile/modules/tracebuddy-ar/src/TraceBuddyAR.types.ts'), /cancelRevision\?: number/)
  assert.match(source('mobile/modules/tracebuddy-ar/ios/TraceBuddyARModule.swift'), /Prop\("cancelRevision"\)/)
  assert.match(source('mobile/src/features/paper/PaperLockScreen.tsx'), /cancelRevision=/, 'Stick to paper sends its cancellations')
}

// 3. What the screen may act on: nothing stale is offered for Lock or shown as locked.
{
  const guide = 'file:///synthetic-guide.png'
  const native = (overrides: Partial<ARNativeState>): ARNativeState => ({
    ...initialARNativeState, resetRevision: 0, placeRevision: 1, cancelRevision: 1, guideImageUri: guide,
    session: 'running', tracking: 'normal', candidateFresh: true, ...overrides,
  })
  const oldLock = native({ anchor: 'tracked', placement: 'locked' })
  const cancelled: StickState = { phase: 'adjusting', session: 0, attempt: 1, cancelledThrough: 1 }
  assert.equal(canEnterARChildMode(trustedNativeState(oldLock, cancelled)), false, 'a cancelled lock is not shown as locked')
  const unlocked: StickState = { ...cancelled, cancelledThrough: 0 }
  assert.equal(canEnterARChildMode(trustedNativeState(oldLock, unlocked)), true, 'an unlocked, still-valid lock is')
  const preview = native({ anchor: 'surfaceFound', placement: 'preview', cancelRevision: 0 })
  assert.equal(canLockARPlacement(trustedNativeState(preview, cancelled), 'surface'), false, 'no preview counts before the acknowledgement')
  assert.equal(canLockARPlacement(trustedNativeState({ ...preview, cancelRevision: 1 }, cancelled), 'surface'), true)
  const superseded: StickState = { phase: 'placing', session: 0, attempt: 2, cancelledThrough: 1 }
  assert.equal(canEnterARChildMode(trustedNativeState(oldLock, superseded)), false, 'a lock for an older attempt is not the new one')
}

// 4. The screen's side of the bridge, through the real hook with fake timers: cancel by timeout, move the phone,
//    retry once, then deliver the old answer last. Only the fresh placement succeeds.
{
  const guide = 'file:///synthetic-guide.png'
  const timers = createFakeTimers()
  const rt = createHookRuntime()
  const { useStickPlacement } = loadHookModule<typeof import('../mobile/src/features/paper/useStickPlacement')>(
    'mobile/src/features/paper/useStickPlacement.ts',
    {
      react: { ...rt.React, useLayoutEffect: rt.React.useEffect },
      '../ar/arTraceState': arTraceState,
      './paperLockModel': paperLockModel,
      './paperTheme': paperThemeModule,
    },
    { setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout },
  )
  const effects: string[] = []
  const handler: { current: StickTransitionHandler } = { current: (_before, next) => { if (next.effect) effects.push(next.effect) } }
  const view = () => rt.render(useStickPlacement, guide, handler)
  const event = (overrides: Partial<ARNativeState>) => ({
    resetRevision: 0, placeRevision: 0, cancelRevision: 0, guideImageUri: guide, session: 'running', tracking: 'normal',
    reason: 'none', anchor: 'none', placement: 'none', candidateFresh: false, ...overrides,
  })
  const preview = (overrides: Partial<ARNativeState> = {}) => event({ anchor: 'surfaceFound', placement: 'preview', candidateFresh: true, ...overrides })
  const locked = (overrides: Partial<ARNativeState> = {}) => event({ anchor: 'tracked', placement: 'locked', candidateFresh: true, ...overrides })

  let hook = view()
  assert.deepEqual(hook.revisions, { resetRevision: 0, placeRevision: 0, cancelRevision: 0 })
  hook.receive(preview())
  hook = view()
  assert.equal(hook.placementReady, true)
  hook.lock()
  hook = view()
  assert.equal(hook.stick.phase, 'placing')
  assert.deepEqual(hook.revisions, { resetRevision: 0, placeRevision: 1, cancelRevision: 0 }, 'Lock sends attempt 1')

  // No answer in time: the timeout cancels attempt 1 on the screen and sends the cancellation to the phone.
  timers.advance(paperTheme.timing.placementTimeoutMs)
  hook = view()
  assert.equal(hook.stick.phase, 'adjusting')
  assert.deepEqual(hook.revisions, { resetRevision: 0, placeRevision: 1, cancelRevision: 1 }, 'the cancellation crosses the bridge')
  assert.equal(effects.at(-1), 'notFound')

  // Until the phone acknowledges, nothing it reported earlier can be locked again.
  assert.equal(hook.placementReady, false)
  assert.equal(hook.lock().effect, 'waiting')
  hook = view()
  assert.equal(hook.revisions.placeRevision, 1, 'no new attempt before the acknowledgement')

  // The phone acknowledges, the grown-up moves it and a later observation shows the paper: retry once.
  hook.receive(event({ placeRevision: 1, cancelRevision: 1 }))
  hook.receive(preview({ placeRevision: 1, cancelRevision: 1 }))
  hook = view()
  assert.equal(hook.placementReady, true)
  hook.lock()
  hook = view()
  assert.deepEqual(hook.revisions, { resetRevision: 0, placeRevision: 2, cancelRevision: 1 }, 'the retry is attempt 2')

  // The old answer is delivered last: it neither finishes the retry nor rolls the screen's state back.
  hook.receive(locked({ placeRevision: 1, cancelRevision: 0 }))
  hook = view()
  assert.equal(hook.stick.phase, 'placing', 'a late answer to the cancelled attempt is ignored')
  assert.equal(hook.current.cancelRevision, 1, 'and the acknowledgement is not rolled back')
  hook.receive(locked({ placeRevision: 2, cancelRevision: 1 }))
  hook = view()
  assert.equal(hook.stick.phase, 'child', 'the fresh placement succeeds')
  assert.equal(hook.childModeReady, true)

  // Intentional unlock and relock reuses it; Done then cancels it, and Keep tracing can't revive it.
  hook.dispatch({ type: 'unlock' })
  hook = view()
  assert.equal(hook.lock().effect, 'enterChild', 'relock after an intentional unlock')
  hook = view()
  hook.dispatch({ type: 'unlock' })
  hook = view()
  hook.dispatch({ type: 'done' })
  hook = view()
  assert.deepEqual(hook.revisions, { resetRevision: 0, placeRevision: 2, cancelRevision: 2 }, 'Done cancels the unlocked placement on the phone')
  hook.dispatch({ type: 'keepTracing' })
  hook = view()
  assert.equal(hook.childModeReady, false, 'the old lock is not shown as locked after Done')
  assert.equal(hook.lock().effect, 'waiting')
  hook = view()
  assert.equal(hook.stick.phase, 'adjusting')

  // Reset starts a new session: answers tagged with the old one are dropped before they reach the model.
  hook.receive(event({ placeRevision: 2, cancelRevision: 2 }))
  hook = view()
  hook.dispatch({ type: 'reset' })
  hook = view()
  assert.deepEqual(hook.revisions, { resetRevision: 1, placeRevision: 2, cancelRevision: 2 })
  hook.receive(locked({ resetRevision: 0, placeRevision: 3, cancelRevision: 2 }))
  hook = view()
  assert.equal(hook.current.placement, 'none', 'an old-session answer is ignored')
  assert.equal(timers.pending(), 0, 'no placement timer is left behind')
  rt.unmount()
}

// 5. The phone's side: the AR view's placement ledger (the actual Swift, as in ar-trace-model-check). The same
//    orderings: cancel and place in both orders, a late cancellation, superseded commands, a lost session, a
//    reset and a remounted view. Times are ARFrame timestamps.
if (process.platform === 'darwin') {
  const ledger = source('mobile/modules/tracebuddy-ar/ios/TraceBuddyARPlacement.swift')
  const swift = spawnSync('swift', ['-'], { encoding: 'utf8', input: ledger + `
func expect(_ condition: Bool, _ message: String) { if !condition { print("FAILED: \\(message)"); exit(1) } }

// The final placement case in #52: Lock, time out, move the phone, retry once, then the old command arrives last.
var phone = TraceBuddyPlacementLedger()
expect(phone.request(1, session: 1, now: 10), "attempt 1 is accepted")
expect(phone.lock(session: 1, observedAt: 10.1) == 1, "attempt 1 locks on a fresh observation")
expect(phone.cancel(through: 1, now: 11), "the timeout's cancellation is recorded")
expect(!phone.holds(session: 1) && phone.cancelledThrough == 1, "the cancelled lock is dropped and acknowledged")
expect(!phone.request(1, session: 1, now: 11.1), "the cancelled attempt is refused afterwards")
expect(phone.request(2, session: 1, now: 12), "the retry is accepted")
expect(phone.lock(session: 1, observedAt: 10.9) == nil, "an observation from before the cancellation can't place it")
expect(phone.lock(session: 1, observedAt: 11) == nil, "nor one from the instant of the cancellation")
expect(phone.lock(session: 1, observedAt: 12.1) == 2, "only a later observation places the fresh attempt")
expect(!phone.cancel(through: 1, now: 13), "a late cancellation of attempt 1 changes nothing")
expect(phone.holds(session: 1), "and keeps the fresh lock")

// Superseding a held lock (an unlocked placement that lost its evidence): cancel and place in either order.
func superseded(cancelFirst: Bool) -> TraceBuddyPlacementLedger {
  var ledger = TraceBuddyPlacementLedger()
  _ = ledger.request(1, session: 1, now: 1)
  _ = ledger.lock(session: 1, observedAt: 1.1)
  if cancelFirst { _ = ledger.cancel(through: 1, now: 2); _ = ledger.request(2, session: 1, now: 2) }
  else {
    _ = ledger.request(2, session: 1, now: 2)
    expect(!ledger.holds(session: 1), "a new attempt alone drops the earlier lock")
    _ = ledger.cancel(through: 1, now: 2)
  }
  expect(!ledger.holds(session: 1), "the old lock is gone (cancel first: \\(cancelFirst))")
  expect(ledger.pending == .init(attempt: 2, session: 1), "the new attempt waits (cancel first: \\(cancelFirst))")
  expect(ledger.lock(session: 1, observedAt: 1.9) == nil, "never with the old observation (cancel first: \\(cancelFirst))")
  return ledger
}
var cancelFirst = superseded(cancelFirst: true), placeFirst = superseded(cancelFirst: false)
expect(cancelFirst.lock(session: 1, observedAt: 2.1) == 2 && placeFirst.lock(session: 1, observedAt: 2.1) == 2, "both orders place the new attempt")
expect(cancelFirst.cancelledThrough == placeFirst.cancelledThrough && cancelFirst.requested == placeFirst.requested, "both orders agree")

// A cancellation for an attempt the phone hasn't heard of yet (reordered props, or a remounted view).
var remounted = TraceBuddyPlacementLedger()
expect(remounted.cancel(through: 3, now: 1), "a remounted view records the cancellation")
expect(!remounted.request(3, session: 1, now: 1) && !remounted.request(2, session: 1, now: 1), "and refuses those attempts")
expect(remounted.request(4, session: 1, now: 2) && remounted.lock(session: 1, observedAt: 2.1) == 4, "a later attempt still works")
var reordered = TraceBuddyPlacementLedger()
expect(reordered.request(3, session: 1, now: 1), "place before its cancellation")
expect(reordered.cancel(through: 3, now: 1) && reordered.pending == nil, "the pending attempt is dropped")
expect(reordered.lock(session: 1, observedAt: 5) == nil, "and never locks")
expect(!reordered.request(2, session: 1, now: 6), "older commands are refused")

// Losing the session voids its placements and records them as cancelled on the phone.
var lost = TraceBuddyPlacementLedger()
_ = lost.request(1, session: 1, now: 1)
_ = lost.lock(session: 1, observedAt: 1.1)
expect(lost.sessionEnded(now: 2) && lost.cancelledThrough == 1 && !lost.holds(session: 1), "a lost session voids the lock")
expect(lost.request(2, session: 2, now: 2.5), "a new attempt in the new session")
expect(lost.lock(session: 1, observedAt: 3) == nil, "can't lock in the old session")
expect(lost.lock(session: 2, observedAt: 1.9) == nil, "nor from an observation before the loss")
expect(lost.lock(session: 2, observedAt: 2.6) == 2, "only from a later one")
var pendingLost = TraceBuddyPlacementLedger()
_ = pendingLost.request(5, session: 1, now: 1)
expect(pendingLost.sessionEnded(now: 2) && pendingLost.cancelledThrough == 5, "a pending attempt is voided with its session")
expect(pendingLost.lock(session: 2, observedAt: 3) == nil, "and never locks in the next one")
var idle = TraceBuddyPlacementLedger()
expect(!idle.sessionEnded(now: 1) && idle.cancelledThrough == 0, "a reset with nothing placed voids nothing")
expect(!idle.isAfterInvalidation(1) && idle.isAfterInvalidation(1.01) && !idle.isAfterInvalidation(nil), "but still needs a later observation")

// An intentional unlock sends nothing to the phone: the trusted lock stays held for relock.
var trusted = TraceBuddyPlacementLedger()
_ = trusted.request(1, session: 1, now: 1)
_ = trusted.lock(session: 1, observedAt: 1.1)
expect(trusted.holds(session: 1) && !trusted.cancel(through: 0, now: 2) && trusted.holds(session: 1), "unlock and relock keep a valid lock")
print("Swift placement ledger checks passed.")
` })
  assert.equal(swift.status, 0, swift.stderr || swift.stdout)
  console.log(swift.stdout.trim())
} else {
  console.log('The Swift placement ledger check needs macOS; the JS checks ran here.')
}

// 6. The AR view uses the ledger for every placement path (source checks: ARKit can't run here).
{
  const view = source('mobile/modules/tracebuddy-ar/ios/TraceBuddyARView.swift')
  const body = (name: string) => view.slice(view.indexOf(`func ${name}`), view.indexOf('\n  }\n', view.indexOf(`func ${name}`)))
  assert.match(body('placeIfNeeded'), /placements\.request\(revision, session: sessionGeneration/, 'placement requests go through the ledger')
  assert.match(body('placeIfNeeded'), /if held \{ releaseLock\(\) \}/, 'a new attempt drops a held lock')
  assert.match(body('cancelIfNeeded'), /placements\.cancel\(through: revision/, 'cancellations go through the ledger')
  assert.match(body('cancelIfNeeded'), /emit\(/, 'and are acknowledged')
  assert.match(body('invalidateTracking'), /placements\.sessionEnded/, 'a lost or restarted session voids placements')
  assert.match(body('resetSession'), /placements\.sessionEnded/, 'a reset voids placements')
  assert.match(body('lockPendingPlacement'), /placements\.lock\(session: sessionGeneration, observedAt: candidateTimestamp\)/)
  assert.equal(view.match(/placements\.isAfterInvalidation\(observedAt\)/g)?.length, 2, 'surface and marker candidates need a later observation')
  assert.doesNotMatch(view, /isLocked\s*=/, 'nothing else sets a lock')
  assert.match(view, /"cancelRevision": placements\.cancelledThrough/, 'every state event carries the acknowledgement')
  assert.match(source('mobile/modules/tracebuddy-ar/ios/TraceBuddyARModule.swift'), /Prop\("cancelRevision"\) \{ \(view, revision: Int\?\) in view\.cancelIfNeeded/)
  const screen = source('mobile/src/features/paper/PaperLockScreen.tsx')
  assert.match(screen, /cancelRevision=\{placement\.revisions\.cancelRevision\}/)
  assert.match(screen, /resetRevision=\{placement\.revisions\.resetRevision\}/)
  assert.match(screen, /placement\.receive\(event\.nativeEvent\)/, 'native answers go through the session and order checks')
}

console.log('Paper placement cancellation checks passed.')
