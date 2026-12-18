import { useCallback, useEffect, useRef, useState } from 'react'
import { AppState } from 'react-native'

import { queueDrawingPreferencesOperation, readLocalSetting, writeLocalSettingInQueue } from '../../data/nativeStorage'
import { savedAlignmentKey } from '../../data/storageKeys'
import type { FadeSync } from './FadeSlider'
import type { GuideValues } from './GuideLayer'
import { defaultGuideSetup, restoreSetup } from './paperModel'
import type { GuideSetup, PageOrientation, RestoreGeometry, ScreenOrientation } from './paperModel'
import { paperTheme } from './paperTheme'
import { createSetupStore } from './setupPersistence'
import { createSetupTracker } from './setupTracker'
import type { SetupEdit } from './setupTracker'

// One store for the app, on the shared preferences queue: every read, merge and write is one turn of that queue
// with in-queue calls, so there is no second writer and nothing re-enters the queue.
const store = createSetupStore({
  read: () => readLocalSetting(savedAlignmentKey),
  write: (raw) => writeLocalSettingInQueue(savedAlignmentKey, raw),
}, queueDrawingPreferencesOperation)

/**
 * For a reset of the library: forget every unsaved setup edit, and keep saves and loads that started before
 * from writing or applying anything. Call it when the reset is admitted, before its own queued work runs.
 */
export function invalidateRememberedSetup() {
  store.invalidate()
}

/**
 * Remembers the last position, size, turn, fade and page for each screen orientation, without Save or Resume
 * buttons (rules in setupTracker and setupPersistence). Changes save shortly after they happen, and right away
 * when the screen closes, the app goes to the background or the device turns. While `frozen` (child mode) a turn doesn't load
 * another setup: the screen keeps the locked alignment and shows it again when the device turns back.
 */
export function useRememberedSetup(orientation: ScreenOrientation, values: GuideValues, geometry: RestoreGeometry, frozen: boolean) {
  const [page, setPage] = useState<PageOrientation>(defaultGuideSetup.page)
  const [loaded, setLoaded] = useState<ScreenOrientation | null>(null)
  const [loadedInstance, setLoadedInstance] = useState(0)
  const [loadFailed, setLoadFailed] = useState(false)
  const [layoutKey, setLayoutKey] = useState(0)
  const [fadeSync, setFadeSync] = useState<FadeSync>({ key: 0, opacity: null })
  const pageRef = useRef(page)
  const mountedRef = useRef(true)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const retry = useRef<ReturnType<typeof setTimeout> | null>(null)
  const geometryRef = useRef(geometry)
  useEffect(() => { geometryRef.current = geometry }, [geometry])

  // Created on first use (never during render), because its callbacks read this hook's refs.
  const trackerRef = useRef<ReturnType<typeof createSetupTracker> | null>(null)
  const tracker = useCallback(() => {
    trackerRef.current ??= createSetupTracker({
      store,
      read: (): GuideSetup => ({
        x: values.x.get(),
        y: values.y.get(),
        scale: values.scale.get(),
        rotation: values.rotation.get(),
        opacity: values.opacity.get(),
        page: pageRef.current,
      }),
      apply: (setup) => {
        values.x.set(setup.x)
        values.y.set(setup.y)
        values.scale.set(setup.scale)
        values.rotation.set(setup.rotation)
        values.opacity.set(setup.opacity)
        // The UI thread applies these writes later, so the slider is told the fade rather than reading it back.
        setFadeSync(({ key }) => ({ key: key + 1, opacity: setup.opacity }))
        pageRef.current = setup.page
        setPage(setup.page)
        setLayoutKey((key) => key + 1)
      },
      restore: (raw, owner) => restoreSetup(raw, owner, geometryRef.current),
    })
    return trackerRef.current
  }, [values])

  const flush = useCallback(() => {
    if (timer.current) clearTimeout(timer.current)
    timer.current = null
    if (!mountedRef.current) return
    void tracker().flush()
  }, [tracker])

  const saveSoon = useCallback(() => {
    if (!mountedRef.current) return
    if (timer.current) clearTimeout(timer.current)
    timer.current = setTimeout(flush, paperTheme.timing.saveDelayMs)
  }, [flush])

  // Once something is edited the restored fade may be out of date, and its write has long landed: a slider that
  // mounts after that (Unlock) reads the shared value again. The key stays, so a mounted slider keeps its own.
  const releaseFade = useCallback(() => {
    setFadeSync((sync) => sync.opacity === null ? sync : { key: sync.key, opacity: null })
  }, [])

  const beginEdit = useCallback((): SetupEdit | null => {
    if (!mountedRef.current || !loadedInstance) return null
    releaseFade()
    return tracker().begin(loadedInstance)
  }, [loadedInstance, releaseFade, tracker])

  /** A discrete change finished: save it shortly. */
  const persist = useCallback(() => {
    if (!mountedRef.current || !loadedInstance) return
    if (!tracker().markDirty(loadedInstance)) return
    releaseFade()
    saveSoon()
  }, [loadedInstance, releaseFade, saveSoon, tracker])

  /** A gesture or drag that started with beginEdit finished: save it shortly. */
  const finishEdit = useCallback((edit?: SetupEdit | null) => {
    if (!mountedRef.current || !loadedInstance) return
    if (!tracker().end(edit, loadedInstance)) return
    saveSoon()
  }, [loadedInstance, saveSoon, tracker])

  useEffect(() => {
    if (frozen || tracker().owner() === orientation) return undefined
    let active = true
    const attempt = () => {
      if (timer.current) clearTimeout(timer.current)
      timer.current = null
      if (retry.current) clearTimeout(retry.current)
      retry.current = null
      setLoaded(null)
      setLoadedInstance(0)
      void tracker().load(orientation).then((ok) => {
        if (!active || !mountedRef.current) return
        if (ok) {
          setLoaded(orientation)
          setLoadedInstance(tracker().instance())
          setLoadFailed(false)
          return
        }
        if (tracker().owner() === null) {
          // A failed read: keep the controls gated and try again rather than showing defaults.
          setLoadFailed(true)
          retry.current = setTimeout(attempt, paperTheme.timing.loadRetryMs)
        }
      })
    }
    attempt()
    return () => {
      active = false
      tracker().cancelLoad()
      if (retry.current) clearTimeout(retry.current)
      retry.current = null
    }
  }, [frozen, orientation, tracker])

  useEffect(() => {
    mountedRef.current = true
    const subscription = AppState.addEventListener('change', (state) => { if (state !== 'active') flush() })
    return () => {
      subscription.remove()
      flush()
      mountedRef.current = false
      if (timer.current) clearTimeout(timer.current)
      timer.current = null
      if (retry.current) clearTimeout(retry.current)
      retry.current = null
      tracker().close()
    }
  }, [flush, tracker])

  const changePage = useCallback((next: PageOrientation) => {
    if (!mountedRef.current || !loadedInstance) return
    pageRef.current = next
    setPage(next)
    values.x.set(0)
    values.y.set(0)
    values.scale.set(1)
    values.rotation.set(0)
    setLayoutKey((key) => key + 1)
    persist()
  }, [loadedInstance, persist, values])

  /** Back to the middle of the screen, keeping size, turn and page. */
  const recenter = useCallback(() => {
    if (!mountedRef.current || !loadedInstance) return
    values.x.set(0)
    values.y.set(0)
    setLayoutKey((key) => key + 1)
    persist()
  }, [loadedInstance, persist, values])

  return {
    page,
    loadedOrientation: loaded,
    hydrated: loaded === orientation,
    loadFailed,
    layoutKey,
    /** For FadeSlider: changes only when a saved setup is applied. Page flips and recentering leave the fade alone. */
    fadeSync,
    /** A gesture or drag started: an edit is in progress and every flush until finishEdit must save it. */
    beginEdit,
    finishEdit,
    persist,
    changePage,
    recenter,
  }
}
