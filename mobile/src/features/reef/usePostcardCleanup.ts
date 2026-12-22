import { useCallback, useEffect, useRef, useState } from 'react'
import { AppState } from 'react-native'

import { finishPostcardCleanup } from '../../data/reefScene'

export type PostcardCleanupState = 'idle' | 'removing' | 'pending' | 'kept'

/**
 * What a removed postcard's file is doing, taken from storage, not from memory (#248). Each check asks
 * finishPostcardCleanup, which runs after any removal already queued, and only the newest check sets the state.
 * The screen checks on every visit (`check`) and whenever the app returns to the foreground, so a result that
 * arrived while it was away or unmounted is read again instead of being lost. A screen that mounts while an earlier
 * removal still runs gets its answer once that removal is done, because the check queues behind it.
 */
export function usePostcardCleanup() {
  const [state, setState] = useState<PostcardCleanupState>('idle')
  const latest = useRef(0)
  const mounted = useRef(true)

  const check = useCallback(async <T,>(removal?: () => Promise<T>) => {
    const turn = ++latest.current
    if (removal) setState('removing')
    // A failed removal still ends in a check, so the state never stays at Removing….
    const outcome = removal ? await removal().catch(() => undefined) : undefined
    const result = await finishPostcardCleanup()
    if (mounted.current && latest.current === turn) setState(result === 'removed' ? 'idle' : result)
    return outcome
  }, [])

  useEffect(() => {
    mounted.current = true
    const subscription = AppState.addEventListener('change', (next) => { if (next === 'active') void check() })
    return () => {
      mounted.current = false
      subscription.remove()
    }
  }, [check])

  return { state, check, retry: () => check(async () => undefined) }
}
