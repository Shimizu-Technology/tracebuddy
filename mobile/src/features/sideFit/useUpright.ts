import { useCallback, useEffect, useState } from 'react'

import type { NativeUprightState } from '../../../modules/tracebuddy-ar/src/TraceBuddyCamera.types'

/** The upright page shows a frame or two after the camera does. Not by now means it isn't coming. */
export const uprightStartMs = 4000

/** off: not asked for. failed: couldn't start, so Angled shows until the family asks again. */
export type UprightStatus = 'off' | NativeUprightState

/**
 * The upright page's renderer, while it is `wanted`: only with the camera showing frames, so a wait is the renderer's
 * own. A failure stays until `retry`, or until Upright isn't wanted any more.
 */
export function useUpright(wanted: boolean, standIn: boolean) {
  const [state, setState] = useState<NativeUprightState>('waiting')
  const [before, setBefore] = useState(wanted)
  if (before !== wanted) {
    setBefore(wanted)
    setState('waiting')
  }

  const status: UprightStatus = !wanted ? 'off' : standIn ? 'showing' : state
  const stalled = status === 'waiting'
  useEffect(() => {
    if (!stalled) return undefined
    const giveUp = setTimeout(() => setState('failed'), uprightStartMs)
    return () => clearTimeout(giveUp)
  }, [stalled])

  return {
    status,
    /** A failure is final for this attempt: an event already on its way can't bring the page back by itself. */
    onUprightState: useCallback((next: NativeUprightState) => setState((current) => (current === 'failed' ? current : next)), []),
    retry: useCallback(() => setState('waiting'), []),
  }
}
