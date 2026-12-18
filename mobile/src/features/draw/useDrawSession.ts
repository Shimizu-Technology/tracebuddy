import { useCallback, useEffect, useRef, useState } from 'react'

import { operationGuard } from '../../../practiceOperations'
import type { OperationGuard } from '../../../practiceOperations'
import type { SavedPracticeSession } from '../../../practiceStorageModel'
import { deleteDrawing, hasDrawingContent, newDrawing, readDrawing, saveDrawing } from '../../data/drawingLibrary'

const autosaveMs = 120

export function useDrawSession(initial: SavedPracticeSession, wasSaved: boolean) {
  const [session, setSession] = useState(initial)
  const [saveFailed, setSaveFailed] = useState(false)
  const [dirty, setDirty] = useState(false)
  const current = useRef(initial)
  const generation = useRef(0)
  const revision = useRef(0)
  const savedRevision = useRef(0)
  const mayExist = useRef(wasSaved)
  const clearing = useRef(false)
  const pending = useRef<{ revision: number; save: Promise<boolean> } | null>(null)
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const change = useCallback((update: (session: SavedPracticeSession) => SavedPracticeSession) => {
    if (clearing.current) return
    const next = update(current.current)
    if (next === current.current) return
    current.current = { ...next, updatedAt: new Date().toISOString(), guideOnTop: true }
    revision.current += 1
    setSession(current.current)
    setDirty(true)
  }, [])

  /**
   * Resolves true once the revision current at the call, or a newer one, is committed. A write for an older
   * revision advances only its own baseline: it never clears a newer edit's dirty or failed state, and an older
   * failure never flags newer work. Repeated calls for one revision share its write.
   */
  const save = useCallback(async () => {
    if (clearing.current) return false
    const isCurrent = operationGuard(generation.current, () => generation.current)
    const target = revision.current
    if (target <= savedRevision.current) return true

    let attempt = pending.current?.revision === target ? pending.current.save : null
    if (!attempt) {
      const snapshot = current.current
      const write = async () => {
        let saved: boolean
        try {
          if (hasDrawingContent(snapshot) || mayExist.current) {
            // A write may finish on disk just as Clear revokes this attempt.
            // Clear must still remove that session if the first save was pending.
            mayExist.current = true
            saved = await saveDrawing(snapshot, isCurrent)
          } else saved = true
        } catch {
          saved = false
        }
        if (!isCurrent()) return false
        if (saved) savedRevision.current = Math.max(savedRevision.current, target)
        if (target === revision.current) {
          setSaveFailed(!saved)
          setDirty(!saved)
        }
        return saved
      }
      attempt = write()
      const started = attempt
      pending.current = { revision: target, save: started }
      void started.then(() => { if (pending.current?.save === started) pending.current = null })
    }

    // Follow newer writes until one covers the target. A failure with nothing newer pending stays false.
    for (;;) {
      await attempt
      if (!isCurrent()) return false
      if (savedRevision.current >= target) return true
      const newer: Promise<boolean> | null = pending.current?.save ?? null
      if (!newer || newer === attempt) return false
      attempt = newer
    }
  }, [])

  const clear = useCallback(async (restartLesson?: (old: SavedPracticeSession, isCurrent: OperationGuard) => Promise<boolean>) => {
    if (clearing.current) return false
    clearing.current = true
    const old = current.current
    const token = ++generation.current
    const isCurrent = operationGuard(token, () => generation.current)
    pending.current = null
    try {
      const reset = newDrawing(old.source)
      let next = reset
      if (restartLesson) {
        if (!await restartLesson(old, isCurrent)) return false
        next = { ...reset, sessionId: old.sessionId, title: old.title }
      } else if (old.lessonFinished) {
        next = { ...reset, sessionId: old.sessionId, lessonFinished: true }
        if (!await saveDrawing(next, isCurrent)) return false
      } else if (mayExist.current && !await deleteDrawing(old.sessionId, isCurrent)) {
        return false
      }
      current.current = next
      revision.current += 1
      savedRevision.current = revision.current
      mayExist.current = next.lessonFinished === true
      setSession(current.current)
      setDirty(false)
      setSaveFailed(false)
      return true
    } catch {
      if (isCurrent()) {
        setSaveFailed(true)
      }
      return false
    } finally {
      clearing.current = false
    }
  }, [])

  const refreshStamp = useCallback(async (id: string) => {
    const version = revision.current
    const stamp = current.current.stamp
    const token = generation.current
    try {
      const saved = await readDrawing(id)
      if (!saved || clearing.current || generation.current !== token || current.current.sessionId !== id) return
      if (current.current.stamp !== stamp || saved.stamp === stamp) return
      const updatedAt = version === revision.current ? saved.updatedAt : current.current.updatedAt
      current.current = { ...current.current, stamp: saved.stamp, updatedAt }
      revision.current += 1
      setSession(current.current)
      setDirty(true)
    } catch {
      // A failed refresh can be retried by returning to My drawings.
    }
  }, [])

  useEffect(() => {
    if (!dirty || saveTimer.current !== null) return
    // Keep the first timer when strokes arrive quickly. Coalesce edits during
    // a slow write, then save the latest ink without waiting for a pause.
    const run = () => {
      saveTimer.current = null
      if (pending.current) saveTimer.current = setTimeout(run, autosaveMs)
      else void save()
    }
    saveTimer.current = setTimeout(run, autosaveMs)
  }, [dirty, save, session])

  useEffect(() => () => {
    if (saveTimer.current !== null) clearTimeout(saveTimer.current)
    saveTimer.current = null
  }, [])

  /** One action after a failure: saves the marks on screen again without needing another edit. */
  const retry = save

  return { session, change, save, retry, clear, refreshStamp, saveFailed, dirty }
}
