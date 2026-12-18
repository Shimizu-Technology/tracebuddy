import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { RefObject } from 'react'

import {
  canEnterARChildMode, canLockARPlacement, initialARNativeState, isCurrentAREvent, normalizeARNativeState,
} from '../ar/arTraceState'
import type { ARNativeState, ARPlaceRequest } from '../ar/arTraceState'
import { holdsARPlacement } from '../../../modules/tracebuddy-ar/src/TraceBuddyARModule'
import { initialStickState, originOf, stickTransition, trustedNativeState } from './paperLockModel'
import type { StickEvent, StickResult, StickState } from './paperLockModel'
import { paperTheme } from './paperTheme'

export type StickTransitionHandler = (before: StickState, next: StickResult) => void

// Every mounted AR view gets a new key, so a view created after the last one is never mistaken for it.
let lastViewKey = 0
/** A key for a newly mounted AR view (its viewKey prop), in Stick to paper and the private dev kit. */
export function nextARViewKey() {
  lastViewKey += 1
  return lastViewKey
}

/**
 * Stick to paper's side of the placement bridge (#94). It keeps the placement state (paperLockModel), sends the
 * session, the latest attempt with its origin and the cancellation high-water mark to the native view, and
 * accepts native answers only from the mounted view (`attach`), for the current session and guide.
 * `onTransition` runs synchronously with every step, before the new state renders (child mode, freezing the
 * pose, toasts). Child mode starts on an answer only if the phone still holds that placement at admission. `depart` cancels synchronously when the screen accepts an exit, before navigation is queued.
 */
export function useStickPlacement(guideUri: string | null, onTransition: RefObject<StickTransitionHandler>) {
  const [stick, setStick] = useState<StickState>(initialStickState)
  const stickRef = useRef<StickState>(initialStickState)
  const [nativeState, setNativeState] = useState<ARNativeState>(initialARNativeState)
  const guide = useRef(guideUri)
  // The newest native state accepted in this session from the mounted view: an older answer can't roll it back.
  const latest = useRef<ARNativeState>(initialARNativeState)
  // The mounted AR view's key; 0 while none is mounted. Events from any other view are ignored.
  const view = useRef(0)
  const [mountedView, setMountedView] = useState(0)
  useLayoutEffect(() => { guide.current = guideUri }, [guideUri])

  const dispatch = useCallback((event: StickEvent) => {
    const before = stickRef.current
    const next = stickTransition(before, event)
    stickRef.current = next.state
    // A new session forgets the previous one's native state at once.
    if (next.state.session !== before.session) {
      latest.current = initialARNativeState
      setNativeState(initialARNativeState)
    }
    setStick(next.state)
    onTransition.current(before, next)
    return next
  }, [onTransition])

  const known = isCurrentAREvent(nativeState, stick.session, guideUri) && nativeState.viewKey === mountedView
  const current = trustedNativeState(known ? nativeState : initialARNativeState, stick)
  const placementReady = canLockARPlacement(current, 'surface')
  const childModeReady = canEnterARChildMode(current)

  // If the native view never answers this attempt, give Lock back instead of waiting forever. The cancellation
  // reaches the native view too, so the attempt can't finish later.
  useEffect(() => {
    if (stick.phase !== 'placing') return undefined
    const attempt = stick.attempt
    const giveUp = setTimeout(() => dispatch({ type: 'placementTimeout', attempt }), paperTheme.timing.placementTimeoutMs)
    return () => clearTimeout(giveUp)
  }, [dispatch, stick.phase, stick.attempt])

  const { placeRevision, cancelRevision, viewKey, arSession } = current
  const lock = useCallback(() => dispatch({
    type: 'lock', placementReady, childModeReady, nativeAttempt: placeRevision, nativeCancelled: cancelRevision,
    nativeOrigin: { view: viewKey, arSession },
  }), [arSession, cancelRevision, childModeReady, dispatch, placeRevision, placementReady, viewKey])

  /** Leaving was accepted: cancel now, so an answer that arrives before navigation runs can't lock the screen. */
  const depart = useCallback(() => { dispatch({ type: 'blur' }) }, [dispatch])

  /**
   * A newly mounted AR view (same screen, e.g. after camera permission returns). Its answers start their own
   * revision baseline; the previous view's late events are ignored from now on. Returns the detach cleanup.
   */
  const attach = useCallback((key: number) => {
    view.current = key
    setMountedView(key)
    latest.current = initialARNativeState
    setNativeState(initialARNativeState)
    return () => {
      if (view.current !== key) return
      view.current = 0
      setMountedView(0)
    }
  }, [])

  /** The native view's state events (after the screen has handled an expired handoff). */
  const receive = useCallback((event: unknown) => {
    const next = normalizeARNativeState(event)
    // Events from another view, an earlier session or guide belong to another placement; ignore them.
    if (view.current === 0 || next.viewKey !== view.current || !isCurrentAREvent(next, stickRef.current.session, guide.current)) return
    const older = latest.current
    if (next.arSession < older.arSession || next.placeRevision < older.placeRevision || next.cancelRevision < older.cancelRevision) return
    latest.current = next
    setNativeState(next)
    const tracking: StickEvent = {
      type: 'tracking',
      childModeReady: canEnterARChildMode(next),
      trackingOk: next.session === 'running' && next.tracking === 'normal',
      placement: next.placement,
      placementMissed: next.placementMissed === true,
      nativeSession: next.resetRevision,
      nativeAttempt: next.placeRevision,
      nativeCancelled: next.cancelRevision,
      nativeOrigin: originOf(next),
    }
    // Admission: this answer may have been queued after the phone lost the hold. Ask the phone's live hold for
    // exactly this view, AR session and attempt (synchronously, without waiting for its main thread) before
    // anything enters child mode, arms the guard or gives feedback.
    const admitted = stickTransition(stickRef.current, tracking)
    if (admitted.effect === 'enterChild') {
      const { origin, attempt } = admitted.state
      if (!holdsARPlacement(origin.view, origin.arSession, attempt)) {
        dispatch({ type: 'holdLost' })
        return
      }
    }
    dispatch(tracking)
  }, [dispatch])

  const { attempt, origin, relocks } = stick
  const placeRequest = useMemo<ARPlaceRequest>(() => ({ attempt, view: origin.view, session: origin.arSession, relocks }), [attempt, origin, relocks])
  return {
    stick, stickRef, dispatch, current, placementReady, childModeReady, lock, receive, depart, attach,
    /** What the native view receives: the session, the latest attempt with its origin and every cancellation. */
    revisions: { resetRevision: stick.session, placeRequest, cancelRevision: stick.cancelledThrough },
  }
}
