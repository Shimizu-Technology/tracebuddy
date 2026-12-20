import { useEffect, useState } from 'react'

import type { NativeCameraFrame } from '../../../modules/tracebuddy-ar/src/TraceBuddyCamera.types'
import type { CameraState } from '../paper/useCameraAccess'

/** Frames are showing, so the native camera knows where its picture lies. Not hearing it by now offers Try again. */
export const frameReportMs = 4000

type Camera = { camera: CameraState; restart: () => void; onMountError: () => void }

/**
 * Where the native camera says its picture lies, for the one camera view that is mounted now. Leaving the camera
 * steps (`wanted` false) forgets the report and any failure, so coming back starts a new camera.
 */
export function useFitReport({ camera, restart, onMountError }: Camera, wanted: boolean) {
  const [report, setReport] = useState<NativeCameraFrame | null>(null)
  const mounted = wanted && camera !== 'error'
  const [before, setBefore] = useState({ wanted, mounted })
  if (before.wanted !== wanted || before.mounted !== mounted) {
    setBefore({ wanted, mounted })
    // Any new or closed view starts without a report. A late frame from a view that was closing can't
    // stand in for the next one.
    if (before.mounted !== mounted) setReport(null)
    if (before.wanted && !wanted) restart()
  }

  const missing = mounted && camera === 'live' && !report
  useEffect(() => {
    if (!missing) return undefined
    const giveUp = setTimeout(onMountError, frameReportMs)
    return () => clearTimeout(giveUp)
  }, [missing, onMountError])

  return { report, onCameraFrame: setReport }
}
