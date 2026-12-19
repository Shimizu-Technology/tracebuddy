import { useCallback, useEffect, useRef, useState } from 'react'
import type { RefObject } from 'react'
import { Alert, AppState, Linking } from 'react-native'
import { useCameraPermissions } from 'expo-camera'
import type { CameraView } from 'expo-camera'

import type { CameraAccess } from './PermissionCard'
import { paperTheme } from './paperTheme'

/** starting → live (frames are showing), none (no camera at all: the Simulator), or error. */
export type CameraState = 'starting' | 'live' | 'none' | 'error'

function openSettings() {
  void Promise.resolve().then(() => Linking.openSettings())
    .catch(() => Alert.alert('Open Settings', 'Choose TraceBuddy in Settings to turn on Camera.'))
}

/**
 * Camera permission and readiness for a tracing screen. Permission is read again whenever the app returns
 * to the foreground, so turning Camera on in Settings takes effect without leaving the screen.
 *
 * The system question is asked at most once, from Turn on camera. After any no, only Settings can change it:
 * Android would let us ask again, but the family has already answered.
 */
export function useCameraAccess(cameraRef?: RefObject<CameraView | null>) {
  const [permission, requestPermission, getPermission] = useCameraPermissions()
  const [camera, setCamera] = useState<CameraState>('starting')
  const asking = useRef(false)
  // Set as soon as the question gets a yes or no, before React re-renders: a stale read or a queued tap
  // can't turn the card back into a second question.
  const answeredRef = useRef(false)
  const [answered, setAnswered] = useState(false)

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => {
      // The system question itself makes the app inactive. Reading while it's open could land after the
      // answer and put back the old "undetermined".
      if (state === 'active' && !asking.current) void getPermission().catch(() => undefined)
    })
    return () => subscription.remove()
  }, [getPermission])

  const granted = Boolean(permission?.granted)

  // A change of permission means a new preview: Lock waits for its own onCameraReady again.
  const [grantedBefore, setGrantedBefore] = useState(granted)
  if (grantedBefore !== granted) {
    setGrantedBefore(granted)
    setCamera('starting')
  }

  // With no camera device there are no lenses. Show the table stand-in instead of a black screen.
  useEffect(() => {
    if (!granted || camera !== 'starting') return undefined
    const check = setTimeout(() => {
      void cameraRef?.current?.getAvailableLensesAsync()
        .then((lenses) => setCamera((current) => (current === 'starting' && lenses.length === 0 ? 'none' : current)))
        .catch(() => undefined)
    }, paperTheme.timing.saveDelayMs)
    return () => clearTimeout(check)
  }, [camera, cameraRef, granted])

  const access: CameraAccess | null = !permission ? null
    : permission.granted ? (camera === 'error' ? 'unavailable' : null)
      : permission.status === 'undetermined' && permission.canAskAgain && !answered ? 'ask' : 'denied'
  const canAsk = access === 'ask'

  const restart = useCallback(() => setCamera('starting'), [])
  /** The native iOS camera's state (PaperCamera); denial reads the permission again. */
  const onNativeCamera = useCallback((next: CameraState, recheckPermission: boolean) => {
    setCamera(next)
    if (recheckPermission) void getPermission().catch(() => undefined)
  }, [getPermission])
  const onMountError = useCallback(() => setCamera('error'), [])
  const retry = useCallback(() => {
    setCamera('starting')
    // Only an unanswered question may be asked, once at a time. Otherwise Try again just reads the answer.
    if (asking.current) return
    if (!canAsk || answeredRef.current) {
      void getPermission().catch(() => undefined)
      return
    }
    asking.current = true
    void requestPermission()
      .then((result) => {
        if (result.status !== 'undetermined') {
          answeredRef.current = true
          setAnswered(true)
        }
      })
      .catch(() => undefined)
      .finally(() => { asking.current = false })
  }, [canAsk, getPermission, requestPermission])

  return {
    camera,
    access,
    granted,
    /** The camera is usable or still starting: show the preview. */
    cameraOn: granted && camera !== 'error',
    /** Frames are showing, or this device has no camera and shows the stand-in. Only then can Lock start child mode. */
    cameraReady: granted && (camera === 'live' || camera === 'none'),
    /** A new preview is about to mount (after handing the camera to another screen): wait for it to be ready. */
    restart,
    onCameraReady: () => setCamera('live'),
    onMountError,
    onNativeCamera,
    retry,
    openSettings,
  }
}
