import { useCallback, useEffect, useLayoutEffect, useState } from 'react'
import { AppState } from 'react-native'

import { createRemovalFlow } from './removalFlow'
import type { RemovalState, RemovalTarget } from './removalFlow'

/**
 * One screen's grown-up check. `item` names what is on the screen: when it changes, or the screen or the app is left, an
 * open check is cancelled. `released` runs every time a check ends.
 */
export function useRemovalCheck(item: string, released?: () => void) {
  const [state, setState] = useState<RemovalState>({ step: 'idle' })
  const [flow] = useState(() => createRemovalFlow({ changed: setState }))
  useLayoutEffect(() => { flow.onReleased(released) }, [flow, released])

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (next) => { if (next !== 'active') flow.cancel() })
    return () => subscription.remove()
  }, [flow])
  useEffect(() => () => flow.cancel(true), [flow, item])

  const open = useCallback((read: () => Promise<RemovalTarget | null>) => { void flow.open(read) }, [flow])
  return { state, flow, open }
}

export type RemovalCheck = ReturnType<typeof useRemovalCheck>
