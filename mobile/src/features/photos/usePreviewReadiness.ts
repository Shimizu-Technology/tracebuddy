import { useEffect, useLayoutEffect, useRef, useState } from 'react'

import { createCaptureReadiness } from '../../../captureUtils'
import type { PhotoPreviewEvents } from './PhotoSaveSheet'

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
