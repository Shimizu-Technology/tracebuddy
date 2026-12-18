import { useCallback, useEffect, useLayoutEffect, useRef } from 'react'
import { useNavigation } from 'expo-router'

import { endCameraHandoff } from '../../../modules/tracebuddy-ar/src/TraceBuddyARModule'
import { childModeState } from './childModeState'

/** Revoke the switch before leaving, while the native view can still receive a queued grant.
 * The ensuing expiry event must not send a second Back to the picture underneath.
 * `onDepart` runs synchronously whenever an exit is accepted (Close, New picture, expiry or a system removal),
 * before navigation is queued: a placement answer that arrives first must not lock the departing screen. */
export function useStickExit(handoff: number, owner: object, locked: boolean, onDepart?: () => void) {
  const navigation = useNavigation()
  const depart = useRef(onDepart)
  useLayoutEffect(() => { depart.current = onDepart }, [onDepart])
  // The owner flag protects the instant Lock is pressed. During Unlock it clears before
  // navigation accepts Back, so keep protecting the last committed child screen as well.
  const committedLock = useRef(locked)
  useLayoutEffect(() => { committedLock.current = locked }, [locked])
  const revoked = useRef<number | null>(null)
  const beginExit = useCallback((source: 'user' | 'expired') => {
    if (committedLock.current || childModeState.has(owner)) return false
    // A lower screen can block dismissal (e.g. Draw failed to save). Only automatic expiry
    // is one-shot. The user can still retry New picture or choose Close on this screen.
    if (revoked.current === handoff) {
      if (source !== 'user' || !navigation.isFocused()) return false
    } else {
      revoked.current = handoff
      endCameraHandoff(handoff)
    }
    depart.current?.()
    return true
  }, [handoff, navigation, owner])

  useEffect(() => navigation.addListener('beforeRemove', (event) => {
    if (!event.defaultPrevented) beginExit('user')
  }), [beginExit, navigation])

  return useCallback((leave: () => void, source: 'user' | 'expired' = 'user') => {
    if (beginExit(source)) leave()
  }, [beginExit])
}
