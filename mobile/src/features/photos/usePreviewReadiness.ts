import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'

import { createCaptureReadiness } from '../../../captureUtils'
import type { PhotoPreviewEvents } from './PhotoSaveSheet'

export const previewDeadlineMs = 10_000

/**
 * One answer for the whole preview, however it loads: the first of ready or error counts, and no answer within
 * `timeoutMs` (a paper photo's Image that never settles, a guide line fetch that never returns) reports an error, so
 * the grown-up gets Cancel and directions instead of a Save that never enables. dispose() stops it silently.
 */
export function createPreviewDeadline(events: () => PhotoPreviewEvents, timeoutMs = previewDeadlineMs) {
  let settled = false
  const settle = (report: (current: PhotoPreviewEvents) => void) => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    report(events())
  }
  const timer = setTimeout(() => settle((current) => current.onError()), timeoutMs)
  return {
    events: {
      onReady: () => settle((current) => current.onReady()),
      onError: () => settle((current) => current.onError()),
    } satisfies PhotoPreviewEvents,
    dispose: () => { settled = true; clearTimeout(timer) },
  }
}

/**
 * The preview's deadline (createPreviewDeadline), started at mount (a layout effect, before any image event can
 * arrive; replayed effects start a fresh one) and disposed when the preview unmounts.
 */
export function usePreviewDeadline(events: PhotoPreviewEvents): PhotoPreviewEvents {
  const latest = useRef(events)
  useLayoutEffect(() => { latest.current = events })
  const deadline = useRef<ReturnType<typeof createPreviewDeadline> | null>(null)
  useLayoutEffect(() => {
    const current = createPreviewDeadline(() => latest.current)
    deadline.current = current
    return () => {
      current.dispose()
      if (deadline.current === current) deadline.current = null
    }
  }, [])
  return useMemo(() => ({
    onReady: () => deadline.current?.events.onReady(),
    onError: () => deadline.current?.events.onError(),
  }), [])
}

/**
 * Readiness for one decision preview, made when it mounts (the sheet keys each preview by flow and revision), so an
 * image that loads on its first frame still counts. Reports ready once every key loaded, or an error on a failed
 * image or after the readiness timeout. It is disposed when the preview unmounts.
 */
export function usePreviewReadiness(keys: readonly string[], events: PhotoPreviewEvents) {
  const [readiness] = useState(() => createCaptureReadiness(keys))
  const latest = useRef(events)
  useLayoutEffect(() => { latest.current = events })
  useEffect(() => {
    let active = true
    readiness.ready.then(() => { if (active) latest.current.onReady() }, () => { if (active) latest.current.onError() })
    // Leaving the decision (Cancel, a new picture, closing) settles any wait and its timeout at once, silently.
    return () => {
      active = false
      readiness.dispose()
    }
  }, [readiness])
  return readiness
}
