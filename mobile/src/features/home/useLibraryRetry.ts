import { useCallback, useEffect, useRef, useState } from 'react'

import { advanceLibraryRetry, holdLibraryNotice, idleRetry, libraryNotice, startLibraryRetry } from './homeModel'
import type { LibraryRetry, RecentWork, ShownLibraryNotice } from './homeModel'

// If the reload never visibly clears `failed` (an instant failure can land in the same render), the
// notice comes back to life after this long instead of staying disabled.
export const retryFallbackMs = 1500

// Keeps a library notice on screen, disabled, until the reload behind it answers: after a tap on Try again
// (advanceLibraryRetry) and when coming back to Home reloads it (holdLibraryNotice).
export function useLibraryRetry<T>(state: RecentWork<T>, drawings: readonly T[] | undefined, failed: boolean, reload: () => void) {
  const [retry, setRetry] = useState<LibraryRetry<T>>(idleRetry)
  const [shown, setShown] = useState<ShownLibraryNotice<T>>()
  const next = holdLibraryNotice(advanceLibraryRetry(retry, drawings, failed), shown, drawings, failed)
  if (next !== retry) setRetry(next)
  const visible = libraryNotice(state, next.phase === 'idle' ? undefined : next.notice)?.kind
  const nextShown = !visible ? undefined
    : shown?.kind === visible && shown.drawings === drawings ? shown : { kind: visible, drawings }
  if (nextShown !== shown) setShown(nextShown)
  // Two taps in the same frame both see the render's idle state; this catches the second.
  const tapped = useRef(false)

  const phase = next.phase
  useEffect(() => {
    if (phase === 'idle') tapped.current = false
  }, [phase])
  useEffect(() => {
    if (phase !== 'requested') return
    const timer = setTimeout(() => setRetry(idleRetry), retryFallbackMs)
    return () => clearTimeout(timer)
  }, [phase])

  const start = useCallback(() => {
    if (next.phase !== 'idle' || tapped.current) return
    const started = startLibraryRetry(state, drawings)
    if (started.phase === 'idle') return
    tapped.current = true
    setRetry(started)
    reload()
  }, [next.phase, state, drawings, reload])

  return { retrying: next.phase === 'idle' ? undefined : next.notice, retry: start }
}
