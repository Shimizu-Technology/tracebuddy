import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { RefObject } from 'react'

import {
  canEnterARChildMode, canLockARPlacement, initialARNativeState, isCurrentAREvent, normalizeARNativeState,
} from '../ar/arTraceState'
import type { ARNativeState } from '../ar/arTraceState'
import { initialStickState, stickTransition, trustedNativeState } from './paperLockModel'
import type { StickEvent, StickResult, StickState } from './paperLockModel'
import { paperTheme } from './paperTheme'

export type StickTransitionHandler = (before: StickState, next: StickResult) => void

/**
 * Stick to paper's side of the placement bridge (#94). It keeps the placement state (paperLockModel), sends the
 * session, the latest attempt and the cancellation high-water mark to the native view as revisions, and accepts
 * native answers only for the current session and guide. `onTransition` runs synchronously with every step,
 * before the new state renders (child mode, freezing the pose, toasts).
 */
export function useStickPlacement(guideUri: string | null, onTransition: RefObject<StickTransitionHandler>) {
  const [stick, setStick] = useState<StickState>(initialStickState)
  const stickRef = useRef<StickState>(initialStickState)
  const [nativeState, setNativeState] = useState<ARNativeState>(initialARNativeState)
  const guide = useRef(guideUri)
  // The newest native state accepted in this session: a delayed, older answer can't roll it back.
  const latest = useRef<ARNativeState>(initialARNativeState)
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

  const current = trustedNativeState(isCurrentAREvent(nativeState, stick.session, guideUri) ? nativeState : initialARNativeState, stick)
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

  const { placeRevision, cancelRevision } = current
  const lock = useCallback(
    () => dispatch({ type: 'lock', placementReady, childModeReady, nativeAttempt: placeRevision, nativeCancelled: cancelRevision }),
    [cancelRevision, childModeReady, dispatch, placeRevision, placementReady],
  )

  /** The native view's state events (after the screen has handled an expired handoff). */
  const receive = useCallback((event: unknown) => {
    const next = normalizeARNativeState(event)
    // Events from an earlier session or guide belong to another placement; ignore them.
    if (!isCurrentAREvent(next, stickRef.current.session, guide.current)) return
    if (next.placeRevision < latest.current.placeRevision || next.cancelRevision < latest.current.cancelRevision) return
    latest.current = next
    setNativeState(next)
    dispatch({
      type: 'tracking',
      childModeReady: canEnterARChildMode(next),
      trackingOk: next.session === 'running' && next.tracking === 'normal',
      placement: next.placement,
      nativeSession: next.resetRevision,
      nativeAttempt: next.placeRevision,
      nativeCancelled: next.cancelRevision,
    })
  }, [dispatch])

  return {
    stick, stickRef, dispatch, current, placementReady, childModeReady, lock, receive,
    /** What the native view receives: the session, the latest attempt and every attempt cancelled so far. */
    revisions: { resetRevision: stick.session, placeRevision: stick.attempt, cancelRevision: stick.cancelledThrough },
  }
}
