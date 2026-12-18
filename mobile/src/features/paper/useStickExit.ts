import { useCallback, useEffect, useRef } from 'react'
import { useNavigation } from 'expo-router'

import { endCameraHandoff } from '../../../modules/tracebuddy-ar/src/TraceBuddyARModule'
import { childModeState } from './childModeState'

/** Revoke the switch before leaving, while the native view can still receive a queued grant.
 * The ensuing expiry event must not send a second Back to the picture underneath. */
export function useStickExit(handoff: number, owner: object) {
  const navigation = useNavigation()
  const leaving = useRef<number | null>(null)
  const beginExit = useCallback(() => {
    if (childModeState.has(owner) || leaving.current === handoff) return false
    leaving.current = handoff
    endCameraHandoff(handoff)
    return true
  }, [handoff, owner])

  useEffect(() => navigation.addListener('beforeRemove', (event) => {
    if (!event.defaultPrevented) beginExit()
  }), [beginExit, navigation])

  return useCallback((leave: () => void) => {
    if (beginExit()) leave()
  }, [beginExit])
}
