// #94 / #52: a cancelled Stick to paper placement loses all authority on the phone and on the screen.
// Timeout, Done, Reset, leaving or losing the session invalidate it, including answers that arrive late; only
// a fresh attempt from a later camera observation can lock again. An intentional Unlock alone may relock the
// same placement while its evidence stays continuous, once the phone confirms it still holds it. Synthetic
// events only; real ARKit needs a device. The Swift ledger and the race orderings: paper-placement-race-check.ts.
import assert from 'node:assert/strict'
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
  const nativeOrigin = { view: 1, arSession: 1 }
  const lock = (native: Native, ready: { placement?: boolean; child?: boolean } = {}): StickEvent => ({
    type: 'lock', placementReady: ready.placement ?? true, childModeReady: ready.child ?? false,
    nativeAttempt: native.attempt, nativeCancelled: native.cancelled, nativeOrigin,
  })
  const tracked = (native: Native, overrides: Partial<Extract<StickEvent, { type: 'tracking' }>> = {}): StickEvent => ({
    type: 'tracking', childModeReady: true, trackingOk: true, placement: 'locked',
    nativeSession: native.session ?? 0, nativeAttempt: native.attempt, nativeCancelled: native.cancelled, nativeOrigin, ...overrides,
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
  // Relock asks the phone to confirm it still holds attempt 1 (scripts/paper-placement-race-check.ts, R3).
  const relocking = stickTransition(unlocked, lock({ attempt: 1, cancelled: 0 }, { placement: false, child: true }))
  assert.deepEqual([relocking.state.phase, relocking.state.attempt, relocking.state.relocks, relocking.state.cancelledThrough, relocking.effect],
    ['placing', 2, 1, 0, 'place'], 'an intentional unlock and relock asks to keep the still-valid placement')
  assert.equal(stickTransition(relocking.state, tracked({ attempt: 2, cancelled: 0 })).state.phase, 'child', 'and reuses it once confirmed')
  assert.equal(stickTransition(relocking.state, tracked({ attempt: 1, cancelled: 0 })).state.phase, 'placing', 'the old lock is no confirmation')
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
    ...initialARNativeState, viewKey: 1, arSession: 1, resetRevision: 0, placeRevision: 1, cancelRevision: 1, guideImageUri: guide,
    session: 'running', tracking: 'normal', candidateFresh: true, ...overrides,
  })
  const oldLock = native({ anchor: 'tracked', placement: 'locked' })
  const cancelled: StickState = { phase: 'adjusting', session: 0, attempt: 1, cancelledThrough: 1, origin: { view: 1, arSession: 1 }, relocks: 0 }
  assert.equal(canEnterARChildMode(trustedNativeState(oldLock, cancelled)), false, 'a cancelled lock is not shown as locked')
  const unlocked: StickState = { ...cancelled, cancelledThrough: 0 }
  assert.equal(canEnterARChildMode(trustedNativeState(oldLock, unlocked)), true, 'an unlocked, still-valid lock is')
  const preview = native({ anchor: 'surfaceFound', placement: 'preview', cancelRevision: 0 })
  assert.equal(canLockARPlacement(trustedNativeState(preview, cancelled), 'surface'), false, 'no preview counts before the acknowledgement')
  assert.equal(canLockARPlacement(trustedNativeState({ ...preview, cancelRevision: 1 }, cancelled), 'surface'), true)
  const superseded: StickState = { ...cancelled, phase: 'placing', attempt: 2 }
  assert.equal(canEnterARChildMode(trustedNativeState(oldLock, superseded)), false, 'a lock for an older attempt is not the new one')
  const restarted = native({ anchor: 'tracked', placement: 'locked', arSession: 2 })
  assert.equal(canEnterARChildMode(trustedNativeState(restarted, unlocked)), false, 'a lock from another AR session is not this attempt')
  assert.equal(canEnterARChildMode(trustedNativeState({ ...oldLock, viewKey: 2 }, unlocked)), false, 'nor one from another view')
}

// 4. The screen's side of the bridge, through the real hook with fake timers: cancel by timeout, move the phone,
//    retry once, then deliver the old answer last. Only the fresh placement succeeds.
{
  const guide = 'file:///synthetic-guide.png'
  const timers = createFakeTimers()
  const rt = createHookRuntime()
  // The phone's live hold, as of the latest event it sent (TraceBuddyPlacementHolds), asked at admission.
  let held: Partial<ARNativeState> = {}
  const holdsARPlacement = (viewKey: number, arSession: number, attempt: number) =>
    held.placement === 'locked' && held.viewKey === viewKey && held.arSession === arSession && held.placeRevision === attempt
  const { useStickPlacement } = loadHookModule<typeof import('../mobile/src/features/paper/useStickPlacement')>(
    'mobile/src/features/paper/useStickPlacement.ts',
    {
      react: { ...rt.React, useLayoutEffect: rt.React.useEffect },
      '../ar/arTraceState': arTraceState,
      './paperLockModel': paperLockModel,
      './paperTheme': paperThemeModule,
      '../../../modules/tracebuddy-ar/src/TraceBuddyARModule': { holdsARPlacement },
    },
    { setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout },
  )
  const effects: string[] = []
  const handler: { current: StickTransitionHandler } = { current: (_before, next) => { if (next.effect) effects.push(next.effect) } }
  const view = () => {
    const hook = rt.render(useStickPlacement, guide, handler)
    return { ...hook, receive: (e: Partial<ARNativeState>) => { held = e; hook.receive(e) } }
  }
  const event = (overrides: Partial<ARNativeState>) => ({
    viewKey: 1, arSession: 1, resetRevision: 0, placeRevision: 0, cancelRevision: 0, guideImageUri: guide, session: 'running', tracking: 'normal',
    reason: 'none', anchor: 'none', placement: 'none', candidateFresh: false, ...overrides,
  })
  const preview = (overrides: Partial<ARNativeState> = {}) => event({ anchor: 'surfaceFound', placement: 'preview', candidateFresh: true, ...overrides })
  const locked = (overrides: Partial<ARNativeState> = {}) => event({ anchor: 'tracked', placement: 'locked', candidateFresh: true, ...overrides })

  let hook = view()
  hook.attach(1)
  hook = view()
  const request = (attempt: number, relocks = 0) => ({ attempt, view: 1, session: 1, relocks })
  assert.deepEqual(hook.revisions, { resetRevision: 0, placeRequest: { attempt: 0, view: 0, session: 0, relocks: 0 }, cancelRevision: 0 })
  hook.receive(preview())
  hook = view()
  assert.equal(hook.placementReady, true)
  hook.lock()
  hook = view()
  assert.equal(hook.stick.phase, 'placing')
  assert.deepEqual(hook.revisions, { resetRevision: 0, placeRequest: request(1), cancelRevision: 0 }, 'Lock sends attempt 1 from its preview')

  // No answer in time: the timeout cancels attempt 1 on the screen and sends the cancellation to the phone.
  timers.advance(paperTheme.timing.placementTimeoutMs)
  hook = view()
  assert.equal(hook.stick.phase, 'adjusting')
  assert.deepEqual(hook.revisions, { resetRevision: 0, placeRequest: request(1), cancelRevision: 1 }, 'the cancellation crosses the bridge')
  assert.equal(effects.at(-1), 'notFound')

  // Until the phone acknowledges, nothing it reported earlier can be locked again.
  assert.equal(hook.placementReady, false)
  assert.equal(hook.lock().effect, 'waiting')
  hook = view()
  assert.equal(hook.revisions.placeRequest.attempt, 1, 'no new attempt before the acknowledgement')

  // The phone acknowledges, the grown-up moves it and a later observation shows the paper: retry once.
  hook.receive(event({ placeRevision: 1, cancelRevision: 1 }))
  hook.receive(preview({ placeRevision: 1, cancelRevision: 1 }))
  hook = view()
  assert.equal(hook.placementReady, true)
  hook.lock()
  hook = view()
  assert.deepEqual(hook.revisions, { resetRevision: 0, placeRequest: request(2), cancelRevision: 1 }, 'the retry is attempt 2')

  // The old answer is delivered last: it neither finishes the retry nor rolls the screen's state back.
  hook.receive(locked({ placeRevision: 1, cancelRevision: 0 }))
  hook = view()
  assert.equal(hook.stick.phase, 'placing', 'a late answer to the cancelled attempt is ignored')
  assert.equal(hook.current.cancelRevision, 1, 'and the acknowledgement is not rolled back')
  hook.receive(locked({ placeRevision: 2, cancelRevision: 1 }))
  hook = view()
  assert.equal(hook.stick.phase, 'child', 'the fresh placement succeeds')
  assert.equal(hook.childModeReady, true)

  // Intentional unlock and relock reuses it once the phone confirms; Done then cancels it, and Keep tracing can't
  // revive it.
  hook.dispatch({ type: 'unlock' })
  hook = view()
  assert.equal(hook.lock().effect, 'place', 'relock after an intentional unlock asks the phone')
  hook = view()
  assert.deepEqual(hook.revisions, { resetRevision: 0, placeRequest: request(3, 2), cancelRevision: 1 }, 'to confirm attempt 2')
  hook.receive(locked({ placeRevision: 3, cancelRevision: 1 }))
  hook = view()
  assert.equal(hook.stick.phase, 'child', 'the confirmed relock')
  hook.dispatch({ type: 'unlock' })
  hook = view()
  hook.dispatch({ type: 'done' })
  hook = view()
  assert.deepEqual(hook.revisions, { resetRevision: 0, placeRequest: request(3, 2), cancelRevision: 3 }, 'Done cancels the unlocked placement on the phone')
  hook.dispatch({ type: 'keepTracing' })
  hook = view()
  assert.equal(hook.childModeReady, false, 'the old lock is not shown as locked after Done')
  assert.equal(hook.lock().effect, 'waiting')
  hook = view()
  assert.equal(hook.stick.phase, 'adjusting')

  // Reset starts a new session: answers tagged with the old one are dropped before they reach the model.
  hook.receive(event({ placeRevision: 3, cancelRevision: 3 }))
  hook = view()
  hook.dispatch({ type: 'reset' })
  hook = view()
  assert.deepEqual(hook.revisions, { resetRevision: 1, placeRequest: request(3, 2), cancelRevision: 3 })
  hook.receive(locked({ resetRevision: 0, placeRevision: 4, cancelRevision: 3 }))
  hook = view()
  assert.equal(hook.current.placement, 'none', 'an old-session answer is ignored')
  assert.equal(timers.pending(), 0, 'no placement timer is left behind')
  rt.unmount()
}

// The phone's side (the Swift ledger) and the race orderings are in paper-placement-race-check.ts.

console.log('Paper placement cancellation checks passed.')
