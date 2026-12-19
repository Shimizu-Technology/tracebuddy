import type { NativeCameraEvent } from '../../../modules/tracebuddy-ar/src/TraceBuddyCamera.types'
import type { CameraState } from './useCameraAccess'

export type NativeCameraReading =
  | { kind: 'ignore' }
  /**
   * The camera stopped for this release key: Stick to paper may open if the native token is still valid when
   * the screen consumes it (TraceBuddyReleaseAuthority). Older builds send no token and never open it.
   */
  | { kind: 'released'; token: number | undefined }
  /** The camera couldn't stop for this key: offer Try again and a way back. */
  | { kind: 'blocked' }
  | { kind: 'camera'; camera: CameraState; recheckPermission: boolean }

/**
 * What a native camera event means for On paper. An event for an earlier release key (an earlier stop
 * attempt) is stale. While the
 * screen has let the camera go (`active` false) only the stop, or a failure to stop, matters; the preview's
 * own state changes only while it is wanted.
 */
export function readNativeCamera(event: NativeCameraEvent, current: { active: boolean; releaseKey: number }): NativeCameraReading {
  if (event.releaseKey !== current.releaseKey) return { kind: 'ignore' }
  if (!current.active) {
    // A stop reported while the app is inactive authorizes nothing; the screen ends that attempt when it hears
    // about the interruption, and Try again asks under a new key.
    if (event.state === 'stopped') return event.foreground === false ? { kind: 'ignore' } : { kind: 'released', token: event.releaseToken }
    if (event.state === 'failed') return { kind: 'blocked' }
    return { kind: 'ignore' }
  }
  switch (event.state) {
    case 'live': return { kind: 'camera', camera: 'live', recheckPermission: false }
    case 'none': return { kind: 'camera', camera: 'none', recheckPermission: false }
    case 'failed':
    case 'blocked': return { kind: 'camera', camera: 'error', recheckPermission: false }
    // Permission went away behind the screen's back: read it again, and don't keep a preview that can't run.
    case 'denied': return { kind: 'camera', camera: 'error', recheckPermission: true }
    default: return { kind: 'camera', camera: 'starting', recheckPermission: false }
  }
}

/** A camera that hasn't shown frames by now offers Try again. It never starts anything by itself. */
export const nativeCameraStartMs = 10000

/** Frames are showing, or there is no camera and the stand-in shows: Snap may be in progress. */
export const nativeCameraReady = (state: NativeCameraEvent['state'] | null) => state === 'live' || state === 'none'

/** Still waiting for frames (or for another camera to let go). */
export const nativeCameraWaiting = (state: NativeCameraEvent['state'] | null) => state !== 'live' && state !== 'none'
