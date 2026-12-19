import { useCallback, useEffect, useRef, useState } from 'react'
import { AppState } from 'react-native'

import { queueSettingsOperation, readLocalSettingInQueue, writeLocalSettingInQueue } from '../../data/nativeStorage'
import { sideFitKey } from '../../data/storageKeys'
import { checkAgain, newDraft, refit } from './sideFitModel'
import type { SideFitDraft } from './sideFitModel'
import { createSideFitStore } from './sideFitStore'

// Each load and save is admitted once, in library then preferences order. Neither call may re-enter a queue.
const store = createSideFitStore({
  read: () => readLocalSettingInQueue(sideFitKey),
  write: async (raw) => {
    if (!await writeLocalSettingInQueue(sideFitKey, raw)) throw new Error('The fit was not saved')
  },
}, queueSettingsOperation)

/** The fit in progress. Every change is kept, so Back and reopening go on from it; a discarded one is gone. */
export function useSideFit() {
  const [draft, setDraft] = useState<SideFitDraft | null>(null)
  /** Brought back from before: the page or phone may have moved since. */
  const [returning, setReturning] = useState(false)
  const [loadFailed, setLoadFailed] = useState(false)
  // Canceled or done. The screen can still be sliding away: nothing it does then may bring the fit back.
  const over = useRef(false)

  useEffect(() => {
    let active = true
    void store.load().then((stored) => {
      if (!active) return
      setDraft(stored ?? newDraft)
      setReturning(Boolean(stored?.corners.length))
    }, () => {
      if (!active) return
      setDraft(newDraft)
      setLoadFailed(true)
    })
    return () => { active = false }
  }, [])

  const change = useCallback((next: SideFitDraft) => {
    if (over.current) return
    setDraft(next)
    void store.save(next)
  }, [])

  // While the app is away the page or phone can move: check the fit before tracing goes on.
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => {
      if (state !== 'background' || !draft) return
      const next = checkAgain(draft)
      if (next === draft) return
      setReturning(true)
      change(next)
    })
    return () => subscription.remove()
  }, [change, draft])

  return {
    draft,
    returning,
    loadFailed,
    change,
    /** The family looked and it is right, or is working on it: no longer brought back from before. */
    checked: useCallback(() => setReturning(false), []),
    refit: useCallback((from: SideFitDraft) => {
      if (over.current) return
      setReturning(false)
      setDraft(refit(from))
      void store.discard()
    }, []),
    /** Cancel and Done: nothing is left to come back to. */
    discard: useCallback(() => {
      over.current = true
      void store.discard()
    }, []),
  }
}
