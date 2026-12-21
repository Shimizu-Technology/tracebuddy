import { useEffect, useRef, useState } from 'react'
import type { RefObject } from 'react'
import { StyleSheet } from 'react-native'
import { CameraView } from 'expo-camera'
import { useNavigation } from 'expo-router'

import TraceBuddyCameraView from '../../../modules/tracebuddy-ar/src/TraceBuddyCameraView'
import type {
  NativeCameraFrame, NativeCameraState, NativeFollow, NativeFollowState, NativeLoupe, NativePageSighting, NativeUpright, NativeUprightState, TraceBuddyCameraHandle,
} from '../../../modules/tracebuddy-ar/src/TraceBuddyCamera.types'
import { nativeCameraReady, nativeCameraStartMs, nativeCameraWaiting, readNativeCamera } from './nativeCamera'
import type { CameraState } from './useCameraAccess'

type Props = {
  /** iOS with the native camera coordinator; otherwise expo-camera (Android, web, older builds). */
  native: boolean
  /** The screen wants frames: not handed to Stick to paper. */
  wanted: boolean
  releaseKey: number
  expoRef: RefObject<CameraView | null>
  nativeRef: RefObject<TraceBuddyCameraHandle | null>
  onCamera: (camera: CameraState, recheckPermission: boolean) => void
  onReleased: (releaseKey: number, releaseToken: number | undefined) => void
  onBlocked: (releaseKey: number) => void
  /**
   * The wanted camera stopped showing frames (interrupted, starting again, failed, denied). Called from the
   * native event itself, so a loss followed by "live" before React renders still retires Snap.
   */
  onCameraLost: () => void
  onCameraReady: () => void
  onMountError: () => void
  /**
   * The private side fit (#114, #115, #117) only: the whole picture with bars, its place on screen, held focus, the
   * loupe, the upright page, Pause, the look for the sheet, and following it as it moves (#119).
   */
  sideFit?: {
    holdFocus: boolean
    loupe: NativeLoupe | null
    upright: NativeUpright | null
    frozen: boolean
    findPage: number | null
    onCameraFrame: (frame: NativeCameraFrame) => void
    onUprightState: (state: NativeUprightState) => void
    onPageSighting: (sighting: NativePageSighting) => void
    follow?: NativeFollow | null
    onFollowState?: (state: NativeFollowState) => void
  }
}

/**
 * The live camera behind the guide. On iOS it is the native preview, which stays mounted while handed off so
 * it can confirm that its session stopped. It runs only while On paper is the screen in front (or under its
 * own More sheet).
 */
export function PaperCamera({ native, wanted, releaseKey, expoRef, nativeRef, onCamera, onReleased, onBlocked, onCameraLost, onCameraReady, onMountError, sideFit }: Props) {
  const covered = useCoveredByScreen()
  const active = wanted && !covered
  const current = useRef({ active, releaseKey })
  useEffect(() => { current.current = { active, releaseKey } }, [active, releaseKey])
  const [state, setState] = useState<NativeCameraState | null>(null)
  // The last delivered event for the wanted camera showed frames. Updated per event, not per render.
  const showing = useRef(false)

  // Waiting too long for frames (or for another camera to let go) offers Try again; it never starts anything.
  const waiting = native && active && nativeCameraWaiting(state)
  useEffect(() => {
    if (!waiting) return undefined
    const giveUp = setTimeout(() => onCamera('error', false), nativeCameraStartMs)
    return () => clearTimeout(giveUp)
  }, [onCamera, waiting])

  if (!native) {
    return <CameraView ref={expoRef} style={StyleSheet.absoluteFill} facing="back" autofocus="on" onCameraReady={onCameraReady}
      onMountError={() => {
        onCameraLost()
        onMountError()
      }} />
  }
  return (
    <TraceBuddyCameraView
      ref={nativeRef}
      style={StyleSheet.absoluteFill}
      active={active}
      releaseKey={releaseKey}
      {...(sideFit && {
        framing: 'fit' as const,
        holdFocus: sideFit.holdFocus,
        loupe: sideFit.loupe,
        upright: sideFit.upright,
        frozen: sideFit.frozen,
        findPage: sideFit.findPage,
        onPageSighting: ({ nativeEvent }: { nativeEvent: NativePageSighting }) => sideFit.onPageSighting(nativeEvent),
        follow: sideFit.follow ?? null,
        onFollowState: ({ nativeEvent }: { nativeEvent: NativeFollowState }) => sideFit.onFollowState?.(nativeEvent),
        onUprightState: ({ nativeEvent }: { nativeEvent: { state: NativeUprightState } }) => sideFit.onUprightState(nativeEvent.state),
        onCameraFrame: ({ nativeEvent }: { nativeEvent: NativeCameraFrame }) => sideFit.onCameraFrame(nativeEvent),
      })}
      onCameraState={({ nativeEvent }) => {
        const reading = readNativeCamera(nativeEvent, current.current)
        if (nativeEvent.releaseKey === current.current.releaseKey) setState(nativeEvent.state)
        if (reading.kind === 'camera') {
          const ready = nativeCameraReady(nativeEvent.state)
          if (showing.current && !ready) onCameraLost()
          showing.current = ready
        } else if (!current.current.active) showing.current = false
        if (reading.kind === 'released') onReleased(nativeEvent.releaseKey, reading.token)
        if (reading.kind === 'blocked') onBlocked(nativeEvent.releaseKey)
        if (reading.kind === 'camera') onCamera(reading.camera, reading.recheckPermission)
      }}
    />
  )
}

/** Another screen covers On paper. Its own More sheet doesn't: the preview stays live behind it. */
function useCoveredByScreen() {
  const navigation = useNavigation()
  const [covered, setCovered] = useState(false)
  useEffect(() => {
    const blur = navigation.addListener('blur', () => {
      const state = navigation.getState()
      setCovered(state?.routes[state.index]?.name !== 'more')
    })
    const focus = navigation.addListener('focus', () => setCovered(false))
    return () => {
      blur()
      focus()
    }
  }, [navigation])
  return covered
}
