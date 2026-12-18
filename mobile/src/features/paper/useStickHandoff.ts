import { useCallback, useEffect, useRef, useState } from 'react'
import { useFocusEffect, useNavigation } from 'expo-router'

import { canStickToPaper, openStickToPaper } from './paperNavigation'
import type { PaperParams } from './paperPicture'
import { paperStore } from './paperStore'
import { paperTheme } from './paperTheme'

type Pending = { timer?: ReturnType<typeof setTimeout>; unsubscribe?: () => void }

/**
 * Stick to paper runs its own AR camera session, so the camera screen lets go of its camera first. Each try
 * has a release key: the preview stops for that key, and AR opens only after the camera reports that this
 * key's session has stopped, More has closed and this screen is still the one waiting. No timer opens AR: if
 * the camera hasn't confirmed in time, or reports that it couldn't stop, the screen offers Try again and a way
 * back instead. Leaving the screen, or anything else taking focus while it waits, cancels the try, and a late
 * confirmation for an older key does nothing. Coming back from AR gives the camera back.
 */
export function useStickHandoff(params: PaperParams, photoUri: string | undefined, restartCamera: () => void) {
  const navigation = useNavigation()
  const [handedOff, setHandedOff] = useState(false)
  const [stuck, setStuck] = useState(false)
  const [releaseKey, setReleaseKey] = useState(0)
  const stage = useRef<'none' | 'waiting' | 'open'>('none')
  const key = useRef(0)
  const releasedKey = useRef(-1)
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
    key.current += 1
    setReleaseKey(key.current)
    setHandedOff(false)
    setStuck(false)
  }, [clearPending])

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      clearPending()
    }
  }, [clearPending])

  const isReleased = () => mounted.current && stage.current === 'waiting' && releasedKey.current === key.current

  const openIfReady = useCallback(() => {
    // Closing the native More sheet focuses this screen again a moment later: the focus effect tries again.
    if (!isReleased() || paperStore.get().sheetOpen || !navigation.isFocused()) return
    clearPending()
    stage.current = 'open'
    setStuck(false)
    openStickToPaper(params, photoUri)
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
    if (!canStickToPaper || stage.current !== 'none') return
    stage.current = 'waiting'
    key.current += 1
    setReleaseKey(key.current)
    setHandedOff(true)
    setStuck(false)
    armTimer()
  }, [armTimer])

  /** The camera stopped for this key. */
  const released = useCallback((forKey: number) => {
    if (stage.current !== 'waiting' || forKey !== key.current) return
    releasedKey.current = forKey
    tryOpen()
  }, [tryOpen])

  /** The camera couldn't stop for this key. */
  const blocked = useCallback((forKey: number) => {
    if (stage.current !== 'waiting' || forKey !== key.current) return
    setStuck(true)
  }, [])

  /** Ask the camera to stop again, under a new key. */
  const retry = useCallback(() => {
    if (stage.current !== 'waiting') return
    key.current += 1
    setReleaseKey(key.current)
    setStuck(false)
    armTimer()
  }, [armTimer])

  return { handedOff, stuck, releaseKey, start, cancel, retry, released, blocked }
}
