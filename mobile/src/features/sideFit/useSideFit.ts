import { useCallback, useEffect, useRef, useState } from 'react'
import { AppState } from 'react-native'

import { queueSettingsOperation, readLocalSettingInQueue, writeLocalSettingInQueue } from '../../data/nativeStorage'
import { libraryClearCount } from '../../data/previousWork'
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
  /** The latest change didn't reach storage. Leaving now would lose it. */
  const [saveFailed, setSaveFailed] = useState(false)
  // The draft whose save still counts. Refit, Cancel and Done end it, so their own clearing never reads as a failure.
  const latest = useRef<SideFitDraft | null>(null)
  // Canceled or done. The screen can still be sliding away: nothing it does then may bring the fit back.
  const over = useRef(false)
  // The Delete alls confirmed when this fit began or was read. After another, what this screen still holds is deleted too.
  const clears = useRef(0)

  useEffect(() => {
    let active = true
    void store.load().then((stored) => {
      if (!active) return
      clears.current = libraryClearCount()
      setDraft(stored ?? newDraft)
      setReturning(Boolean(stored?.corners.length))
    }, () => {
      if (!active) return
      clears.current = libraryClearCount()
      setDraft(newDraft)
      setLoadFailed(true)
    })
    return () => { active = false }
  }, [])

  const change = useCallback((next: SideFitDraft) => {
    if (over.current) return
    if (clears.current !== libraryClearCount()) {
      clears.current = libraryClearCount()
      latest.current = null
      setReturning(false)
      setSaveFailed(false)
      setDraft(newDraft)
      return
    }
    setDraft(next)
    latest.current = next
    void store.save(next).then((saved) => {
      if (over.current || latest.current !== next) return
      setSaveFailed(!saved)
    })
  }, [])

  // While the app is away the page or phone can move: the same check as when the trial is opened again.
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => {
      if (state !== 'background' || !draft?.corners.length || over.current) return
      setReturning(true)
      const next = checkAgain(draft)
      if (next !== draft) change(next)
    })
    return () => subscription.remove()
  }, [change, draft])

  return {
    draft,
    returning: returning && Boolean(draft?.corners.length),
    loadFailed,
    saveFailed,
    change,
    /** The family looked and it is right, or is working on it: no longer brought back from before. */
    checked: useCallback(() => setReturning(false), []),
    refit: useCallback((from: SideFitDraft) => {
      if (over.current) return
      latest.current = null
      setReturning(false)
      setSaveFailed(false)
      setDraft(refit(from))
      void store.discard()
    }, []),
    /** Cancel and Done: nothing is left to come back to. */
    discard: useCallback(() => {
      over.current = true
      latest.current = null
      void store.discard()
    }, []),
  }
}
