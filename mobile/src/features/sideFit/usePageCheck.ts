import { useCallback, useEffect, useState } from 'react'
import { AppState } from 'react-native'

import type { NativePageSighting } from '../../../modules/tracebuddy-ar/src/TraceBuddyCamera.types'
import { pageCheckLimits, readQuad, readSighting, standInSighting, startCheck } from './pageCheck'
import type { PageCheck } from './pageCheck'
import type { Corners } from './sideFitGeometry'
import type { SideFitView } from './sideFitModel'
import type { Hand } from './sideFitPose'

/** How often the stand-in "looks" in the browser and the Simulator, like the native finder. */
export const standInLookMs = 300

/** One monotonic clock for sightings and the freshness check. */
const clock = () => performance.now()

/**
 * The page check's looks while the `find` step shows (#117). Each look has a request number of its own: the native
 * finder answers with it, and anything answering an earlier one is dropped. Leaving the step, Cancel, and the app
 * resigning or going to the background stop the look and forget everything it found; coming back starts a new one.
 * Only corner numbers are ever held here, never a picture.
 */
export function usePageCheck({ looking, standIn, view, hand }: { looking: boolean; standIn: boolean; view: SideFitView | null; hand: Hand }) {
  const [active, setActive] = useState(() => AppState.currentState === 'active' || AppState.currentState == null)
  const [request, setRequest] = useState(0)
  const [check, setCheck] = useState<PageCheck | null>(null)
  const on = looking && active && Boolean(view)
  const [was, setWas] = useState(false)
  if (was !== on) {
    setWas(on)
    // Every new look gets a new number; stopping forgets what the last one found.
    if (on) {
      setRequest(request + 1)
      setCheck(startCheck(request + 1))
    } else {
      setCheck(null)
    }
  }

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => setActive(state === 'active'))
    return () => subscription.remove()
  }, [])

  const read = useCallback((sighting: { request: number; quads: readonly Corners[]; turn: SideFitView['turn']; ageMs: number }) => {
    if (!view) return
    const now = clock()
    setCheck((current) => (current ? readSighting(current, sighting, { view, hand, now }) : current))
  }, [hand, view])

  const onPageSighting = useCallback((native: NativePageSighting) => {
    const quads = native.quads.map(readQuad).filter((quad): quad is Corners => quad !== null)
    // A rectangle that can't be read is still a rectangle: never let it vanish into a cleaner answer.
    if (quads.length !== native.quads.length) return read({ ...native, quads: [], ageMs: Infinity })
    read({ request: native.request, quads, turn: native.turn, ageMs: native.ageMs })
  }, [read])

  // A found sheet goes stale even if no sighting comes to say so (a camera that stopped): look again at that moment,
  // so Use this page can't stay on for it.
  const [, setExpired] = useState(0)
  const seenAt = check?.placement?.seenAt
  useEffect(() => {
    if (!on || seenAt === undefined) return undefined
    const timer = setTimeout(() => setExpired((count) => count + 1), Math.max(0, seenAt + pageCheckLimits.freshMs - clock()) + 1)
    return () => clearTimeout(timer)
  }, [on, seenAt])

  // The stand-in has no camera: it reports its own drawn sheet.
  const turn = view?.turn
  const aspect = view?.aspect
  useEffect(() => {
    if (!on || !standIn || !turn || aspect === undefined) return undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    const next = () => {
      timer = setTimeout(() => {
        read(standInSighting(request, hand, aspect, turn))
        next()
      }, standInLookMs)
    }
    next()
    return () => clearTimeout(timer)
  }, [aspect, hand, on, read, request, standIn, turn])

  return { findPage: on ? request : null, check, onPageSighting, now: clock }
}
