import { useEffect, useLayoutEffect, useRef, useState } from 'react'

import { createCaptureReadiness } from '../../../captureUtils'
import type { PhotoPreviewEvents } from './PhotoSaveSheet'

/**
 * Readiness for one decision preview, made when it mounts (the sheet keys each preview by flow and revision), so an
 * image that loads on its first frame still counts. Reports ready once every key loaded, or an error on a failed
 * image or after the readiness timeout.
 */
export function usePreviewReadiness(keys: readonly string[], events: PhotoPreviewEvents) {
  const [readiness] = useState(() => createCaptureReadiness(keys))
  const latest = useRef(events)
  useLayoutEffect(() => { latest.current = events })
  useEffect(() => {
    let active = true
    readiness.ready.then(() => { if (active) latest.current.onReady() }, () => { if (active) latest.current.onError() })
    return () => { active = false }
  }, [readiness])
  return readiness
}
