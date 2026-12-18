import { useCallback, useEffect, useRef, useState } from 'react'
import { AppState } from 'react-native'
import { useFocusEffect, useNavigation } from 'expo-router'

import { beginCameraHandoff, departCameraHandoff, endCameraHandoff } from '../../../modules/tracebuddy-ar/src/TraceBuddyARModule'
import { canStickToPaper, openStickToPaper } from './paperNavigation'
import type { PaperParams } from './paperPicture'
import { paperStore } from './paperStore'
import { paperTheme } from './paperTheme'

type Pending = { timer?: ReturnType<typeof setTimeout>; unsubscribe?: () => void }

/**
 * Stick to paper runs its own AR camera session, so the camera screen lets go of its camera first. Start and Try
 * again each open a native handoff intent (TraceBuddyHandoffAuthority), bound to the app's native active period
 * at the tap, and use it as the release key: the preview stops for that key, and AR opens only after the camera
 * reports that this key's session has stopped, More has closed, the app is active and this screen is still the
 * one waiting. Then the screen departs with the intent right before navigating, and the AR screen's first camera
 * start admits it. The native side ends the intent the instant the app resigns active, so a key or stop
 * delivered late, a sheet closed after an interruption, or a navigation that an interruption overtakes opens
 * nothing, even if JavaScript never hears of the interruption. No timer opens AR: if the camera hasn't
 * confirmed in time, or reports that it couldn't stop, the screen offers Try again and a way back instead.
 * Leaving the screen, anything else taking focus, the app going inactive (Control Center, the lock screen, the
 * background) or camera permission going away while it waits cancels the try and spends its key, so a late
 * confirmation does nothing. The camera stopping for the switch is what the wait is for and never cancels it.
 * Coming back from AR gives the camera back.
 */
export function useStickHandoff(params: PaperParams, photoUri: string | undefined, restartCamera: () => void, cameraAllowed: boolean) {
  const navigation = useNavigation()
  const [handedOff, setHandedOff] = useState(false)
  const [stuck, setStuck] = useState(false)
  const [releaseKey, setReleaseKey] = useState(0)
  const stage = useRef<'none' | 'waiting' | 'open'>('none')
  const key = useRef(0)
  // Keys that name no intent, for the camera wanted again after a cancel: never equal to an intent (> 0).
  const idleKey = useRef(0)
  const releasedKey = useRef<number | null>(null)
  const releaseToken = useRef<number | undefined>(undefined)
  const pending = useRef<Pending>({})
  const mounted = useRef(true)

  const clearPending = useCallback(() => {
    if (pending.current.timer) clearTimeout(pending.current.timer)
    pending.current.unsubscribe?.()
    pending.current = {}
  }, [])

  const cancel = useCallback(() => {
    clearPending()
    if (stage.current !== 'waiting') return
    stage.current = 'none'
    endCameraHandoff(key.current)
    idleKey.current -= 1
    key.current = idleKey.current
    setReleaseKey(key.current)
    setHandedOff(false)
    setStuck(false)
  }, [clearPending])

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      clearPending()
      // A remount starts with no intent: this one can't open anything any more.
      if (stage.current === 'waiting') endCameraHandoff(key.current)
    }
  }, [clearPending])

  // An interruption or loss of permission ends the attempt. Only an intentional Stick to paper starts another.
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => { if (state !== 'active') cancel() })
    return () => subscription.remove()
  }, [cancel])
  useEffect(() => { if (!cameraAllowed) cancel() }, [cameraAllowed, cancel])

  const isReleased = () => mounted.current && stage.current === 'waiting' && releasedKey.current === key.current

  const openIfReady = useCallback(() => {
    // Closing the native More sheet focuses this screen again a moment later: the focus effect tries again. A
    // focused route doesn't prove the app is in front: it must be active right now too.
    if (!isReleased() || paperStore.get().sheetOpen || !navigation.isFocused() || AppState.currentState !== 'active') return
    // The native authority decides last: only the intent opened in this uninterrupted active period, with its
    // stop still certified, departs. If it ended, keep waiting: the timer offers Try again, a fresh intent.
    const token = releaseToken.current
    releaseToken.current = undefined
    releasedKey.current = null
    if (token !== key.current || !departCameraHandoff(token)) return
    clearPending()
    stage.current = 'open'
    setStuck(false)
    openStickToPaper(params, photoUri, token)
  }, [clearPending, navigation, params, photoUri])

  const tryOpen = useCallback(() => {
    if (!isReleased()) return
    if (!paperStore.get().sheetOpen) {
      openIfReady()
      return
    }
    if (pending.current.unsubscribe) return
    pending.current.unsubscribe = paperStore.subscribe(() => {
      if (paperStore.get().sheetOpen) return
      pending.current.unsubscribe?.()
      pending.current.unsubscribe = undefined
      openIfReady()
    })
  }, [openIfReady])

  const armTimer = useCallback(() => {
    if (pending.current.timer) clearTimeout(pending.current.timer)
    pending.current.timer = setTimeout(() => {
      pending.current.timer = undefined
      if (!mounted.current || stage.current !== 'waiting') return
      // Something else has the screen: don't open AR over it later, and give the camera back.
      if (!navigation.isFocused() && !paperStore.get().sheetOpen) {
        cancel()
        return
      }
      setStuck(true)
    }, paperTheme.timing.cameraReleaseMs)
  }, [cancel, navigation])

  useFocusEffect(useCallback(() => {
    // Closing More on the way to AR focuses this screen again; that doesn't end the wait.
    if (stage.current === 'waiting') tryOpen()
    else {
      if (stage.current === 'open') restartCamera()
      stage.current = 'none'
      setHandedOff(false)
      setStuck(false)
    }
    // Every focus period: losing focus while waiting (including a wait started after this focus) gives the
    // camera back.
    return () => { if (stage.current === 'waiting') cancel() }
  }, [cancel, restartCamera, tryOpen]))

  const start = useCallback(() => {
    if (!canStickToPaper || !cameraAllowed || stage.current !== 'none') return
    // Bound natively to this tap's active period; none while the app isn't natively active.
    const intent = beginCameraHandoff()
    if (!intent) return
    stage.current = 'waiting'
    key.current = intent
    setReleaseKey(key.current)
    setHandedOff(true)
    setStuck(false)
    armTimer()
  }, [armTimer, cameraAllowed])

  /** The camera stopped for this key, with its native token. */
  const released = useCallback((forKey: number, token: number | undefined) => {
    if (stage.current !== 'waiting' || forKey !== key.current) return
    releasedKey.current = forKey
    releaseToken.current = token
    tryOpen()
  }, [tryOpen])

  /** The camera couldn't stop for this key. */
  const blocked = useCallback((forKey: number) => {
    if (stage.current !== 'waiting' || forKey !== key.current) return
    setStuck(true)
  }, [])

  /** Ask the camera to stop again, under a new intent: an intentional tap, bound to this active period. */
  const retry = useCallback(() => {
    if (stage.current !== 'waiting') return
    const intent = beginCameraHandoff()
    if (!intent) return
    key.current = intent
    setReleaseKey(key.current)
    setStuck(false)
    armTimer()
  }, [armTimer])

  // Without permission the screen shows its permission choices; the busy card never covers them, even in the
  // render before the cancel above runs.
  return { handedOff, stuck: stuck && cameraAllowed, releaseKey, start, cancel, retry, released, blocked }
}
