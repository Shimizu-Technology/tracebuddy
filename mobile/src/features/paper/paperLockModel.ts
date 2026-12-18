// The states of Stick to paper (Paper Lock). Placing, child mode and the Done celebration exclude each
// other. Every placement request is bound to the screen's session (Reset starts a new one) and has its own,
// increasing attempt number; cancelling sends "every attempt through N is void" to the native view, which
// acknowledges it. The native view reports which attempt it last acted on and the highest attempt it has
// voided, so an answer to a cancelled, superseded or older-session attempt can never start child mode, and
// Lock waits for the acknowledgement and a later observation before placing again (#94). Each attempt also
// carries the origin of the preview it came from (the mounted view and its AR session): the native view refuses
// a request from another view or session, and only an answer from that origin can finish or keep a placement.
// Relock after an intentional Unlock is a new attempt too: the phone must confirm that it still holds the same
// placement (`relocks`) before child mode starts, so a cached "ready" can never revive a hold the phone voided.
// An answer can also still be queued after the phone lost that hold: the screen asks the phone's live hold just
// before admitting it (`holdLost` when it is gone), so child mode never starts on it.
import type { ARNativeState } from '../ar/arTraceState'

export type StickPhase = 'adjusting' | 'placing' | 'child' | 'celebrating'

export type StickState = {
  phase: StickPhase
  /** The placement session: starts at 0 and advances on Reset (sent to the native view as resetRevision). */
  session: number
  /** The latest placement request sent to the native view. */
  attempt: number
  /** Every attempt up to this one was cancelled; its placement no longer counts. */
  cancelledThrough: number
  /** The view and AR session of the preview the latest attempt was based on. */
  origin: StickOrigin
  /** For a relock, the held attempt the latest attempt asks the phone to confirm; 0 when it places afresh. */
  relocks: number
}

/** The native view (viewKey) and AR session (arSession) a preview or answer came from. */
export type StickOrigin = { view: number; arSession: number }

export const initialStickState: StickState = { phase: 'adjusting', session: 0, attempt: 0, cancelledThrough: 0, origin: { view: 0, arSession: 0 }, relocks: 0 }

export function originOf(native: Pick<ARNativeState, 'viewKey' | 'arSession'>): StickOrigin {
  return { view: native.viewKey, arSession: native.arSession }
}

function sameOrigin(a: StickOrigin, b: StickOrigin) {
  return a.view === b.view && a.arSession === b.arSession
}

export type StickEvent =
  /**
   * nativeAttempt: the attempt the native view's current placement belongs to. nativeCancelled: the highest
   * attempt the native view has acknowledged as void.
   */
  | {
    type: 'lock'; placementReady: boolean; childModeReady: boolean; nativeAttempt: number; nativeCancelled: number
    nativeOrigin: StickOrigin
  }
  /** trackingOk: the AR session runs with normal tracking. placement: what the native view reports. */
  | {
    type: 'tracking'; childModeReady: boolean; trackingOk: boolean; placement: 'none' | 'preview' | 'locked'
    nativeSession: number; nativeAttempt: number; nativeCancelled: number; nativeOrigin: StickOrigin
  }
  /** A placement attempt went unanswered for too long. */
  | { type: 'placementTimeout'; attempt: number }
  /** The phone no longer holds the placement an answer was about to admit (checked at admission). */
  | { type: 'holdLost' }
  | { type: 'done' }
  | { type: 'keepTracing' }
  | { type: 'unlock' }
  | { type: 'reset' }
  | { type: 'blur' }

/** What the screen should do after a transition. 'place' sends `state.attempt` to the native view. */
export type StickEffect = 'place' | 'enterChild' | 'trackingLost' | 'waiting' | 'cancelled' | 'notFound' | null

export type StickResult = { state: StickState; effect: StickEffect }

function to(state: StickState, phase: StickPhase, effect: StickEffect): StickResult {
  return { state: { ...state, phase }, effect }
}

/** The latest attempt still counts: it was neither cancelled nor superseded. */
function live(state: StickState) {
  return state.attempt > state.cancelledThrough
}

function cancel(state: StickState, effect: StickEffect, phase: StickPhase = 'adjusting'): StickResult {
  return { state: { ...state, phase, cancelledThrough: state.attempt }, effect }
}

/** A new attempt supersedes every earlier one, so the native view drops any lock it still holds. */
function place(state: StickState, origin: StickOrigin): StickResult {
  return { state: { ...state, phase: 'placing', cancelledThrough: state.attempt, attempt: state.attempt + 1, origin, relocks: 0 }, effect: 'place' }
}

/**
 * Relock after an intentional unlock: a new attempt that asks the phone to confirm it still holds `state.attempt`.
 * It cancels nothing, so the phone keeps the placement exactly where it is; child mode waits for its answer.
 */
function relock(state: StickState): StickResult {
  return { state: { ...state, phase: 'placing', attempt: state.attempt + 1, relocks: state.attempt }, effect: 'place' }
}

export function stickTransition(state: StickState, event: StickEvent): StickResult {
  const { phase } = state
  switch (event.type) {
  case 'lock': {
    if (phase !== 'adjusting') return to(state, phase, null)
    // The phone hasn't acknowledged the last cancellation yet: its old placement may still be there.
    if (event.nativeCancelled < state.cancelledThrough) return to(state, phase, 'waiting')
    // Relock after an intentional unlock: the same, uncancelled placement seems still held with continuous
    // evidence. That is only what the screen last heard, so the phone confirms it before child mode.
    if (live(state) && event.nativeAttempt === state.attempt && sameOrigin(event.nativeOrigin, state.origin) && event.childModeReady) {
      return relock(state)
    }
    // Otherwise place again from a later observation (the native view requires one for every new attempt).
    if (event.placementReady) return place(state, event.nativeOrigin)
    return to(state, phase, 'waiting')
  }
  case 'tracking': {
    // Answers from an earlier session (before Reset) never count.
    if (event.nativeSession !== state.session) return to(state, phase, null)
    // The phone voided the current attempt on its own (refused it, found no paper for it, or lost its session or
    // evidence), or the answer comes from another view or session than the attempt's preview.
    const voided = live(state) && (event.nativeCancelled >= state.attempt || !sameOrigin(event.nativeOrigin, state.origin))
    const answer = event.nativeAttempt === state.attempt && sameOrigin(event.nativeOrigin, state.origin)
    if (phase === 'placing') {
      // The phone refused a relock: the hold it was to confirm is gone. Check the guide, then Lock places afresh.
      if (state.relocks > 0 && voided) return cancel(state, 'trackingLost')
      // The first eligible frame found no paper (tracking itself is fine): back to adjusting, Lock can retry. The
      // phone retires the preview's AR session with the miss, so a second tap from it can't lock later; the answer
      // still names this attempt, void, from this view.
      const missed = event.nativeAttempt === state.attempt && event.nativeCancelled >= state.attempt && event.nativeOrigin.view === state.origin.view
      if (event.trackingOk && (answer || missed) && event.placement === 'none') return cancel(state, 'notFound')
      if (!event.trackingOk || voided) return cancel(state, 'cancelled')
      // Answers to older attempts are ignored; only the current request can finish placing.
      if (!answer) return to(state, phase, null)
      if (event.childModeReady) return to(state, 'child', 'enterChild')
      return to(state, phase, null)
    }
    if (!live(state) || (event.nativeAttempt < state.attempt && !voided)) return to(state, phase, null)
    // Never leave a child tracing over a guide that may have slipped. Losing tracking is not an unlock: the
    // placement is cancelled, so it can't come back even if tracking does.
    if (phase === 'child' && (voided || !event.childModeReady)) return cancel(state, 'trackingLost')
    // After an unlock, the placement stays eligible for relock only while its evidence is continuous.
    if (phase === 'adjusting' && (voided || !event.childModeReady)) return cancel(state, null)
    return to(state, phase, null)
  }
  case 'placementTimeout':
    return phase === 'placing' && event.attempt === state.attempt ? cancel(state, 'notFound') : to(state, phase, null)
  case 'holdLost':
    // The answer is void: back to adjusting with the check-and-lock-again message; Lock places afresh.
    return phase === 'placing' ? cancel(state, 'trackingLost') : to(state, phase, null)
  case 'done':
    // Done ends any placement, placing or unlocked; Keep tracing starts over from a fresh one.
    if (phase === 'adjusting' || phase === 'placing') return cancel(state, phase === 'placing' ? 'cancelled' : null, 'celebrating')
    return to(state, phase, null)
  case 'keepTracing':
    return to(state, phase === 'celebrating' ? 'adjusting' : phase, null)
  case 'unlock':
    return to(state, phase === 'child' ? 'adjusting' : phase, null)
  case 'reset': {
    if (phase === 'celebrating') return to(state, phase, null)
    const result = cancel(state, phase === 'placing' ? 'cancelled' : null)
    return { ...result, state: { ...result.state, session: state.session + 1 } }
  }
  case 'blur':
    // Leaving cancels a placement that hasn't finished and an unlocked one. Child mode keeps its own guard.
    if (phase === 'placing') return cancel(state, 'cancelled')
    return phase === 'adjusting' && live(state) ? cancel(state, null) : to(state, phase, null)
  }
}

/**
 * The native state the screen may act on. Until the native view acknowledges the latest cancellation, and for a
 * lock that belongs to a cancelled or superseded attempt, it shows no placement: nothing stale is offered for
 * Lock or shown as locked.
 */
export function trustedNativeState(native: ARNativeState, stick: StickState): ARNativeState {
  const acknowledged = native.cancelRevision >= stick.cancelledThrough
  const ownLock = native.placement !== 'locked'
    || (live(stick) && native.placeRevision === stick.attempt && sameOrigin(originOf(native), stick.origin))
  if (acknowledged && ownLock) return native
  return { ...native, anchor: native.anchor === 'markerFound' || native.anchor === 'surfaceFound' ? native.anchor : 'none', placement: 'none', candidateFresh: false }
}

/** Gestures, nudges and the fade change the guide only while a grown-up is adjusting it. */
export function canAdjust(phase: StickPhase) {
  return phase === 'adjusting'
}

/** Close, Page, Lock and Done are on screen while adjusting or waiting for placement. */
export function showsControls(phase: StickPhase) {
  return phase === 'adjusting' || phase === 'placing'
}

export type ARPose = { rotationDegrees: number; offsetXmeters: number; offsetYmeters: number; scale: number; opacity: number }
export type ScreenPose = { x: number; y: number; scale: number; rotation: number }

/**
 * What ARKit receives. The gesture keeps an unwrapped angle (it can pass 180° mid-twist), but the native view
 * clamps to −180…180°, so the angle is wrapped here; offsets in meters stay within the page's reach.
 */
export function arPoseFor(pose: ScreenPose, metersPerPoint: number, offsetLimit: number, opacity = 1): ARPose {
  const wrap = ((((pose.rotation + 180) % 360) + 360) % 360) - 180
  const limit = (value: number) => Math.min(offsetLimit, Math.max(-offsetLimit, Number.isFinite(value) ? value : 0))
  return {
    rotationDegrees: wrap === -180 ? 180 : wrap,
    offsetXmeters: limit(pose.x * metersPerPoint),
    offsetYmeters: limit(pose.y * metersPerPoint),
    scale: pose.scale,
    opacity,
  }
}

/**
 * From Lock on, the guide's pose is fixed in meters on the paper: turning the device (which changes the points
 * to meters factor) or a late gesture or fade frame must not move or change a placed guide.
 */
export function arPoseToSend(phase: StickPhase, live: ARPose, frozen: ARPose | null) {
  return canAdjust(phase) || !frozen ? live : frozen
}

/** Back to adjusting: the on-screen pose that matches the frozen guide at the current screen size. */
export function screenPoseFrom(frozen: ARPose, metersPerPoint: number): ScreenPose {
  return {
    x: frozen.offsetXmeters / metersPerPoint,
    y: frozen.offsetYmeters / metersPerPoint,
    scale: frozen.scale,
    rotation: frozen.rotationDegrees,
  }
}
