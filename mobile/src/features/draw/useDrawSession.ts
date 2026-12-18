import { useCallback, useEffect, useRef, useState } from 'react'
import type { RefObject } from 'react'

import { operationGuard } from '../../../practiceOperations'
import type { OperationGuard } from '../../../practiceOperations'
import type { SavedPracticeSession } from '../../../practiceStorageModel'
import { deleteDrawing, drawingWriteGuard, hasDrawingContent, newDrawing, readDrawing, saveDrawing } from '../../data/drawingLibrary'
import type { CanvasHandle } from './DrawingCanvas'

const autosaveMs = 120

/** `deleted`: Delete removed this drawing while it was open. There is nothing left to save, and it stays deleted. */
export type SaveOutcome = 'saved' | 'failed' | 'deleted'
type Update = (session: SavedPracticeSession) => SavedPracticeSession

export function useDrawSession(initial: SavedPracticeSession, wasSaved: boolean, canvas: RefObject<CanvasHandle | null>) {
  const [session, setSession] = useState(initial)
  const [saveFailed, setSaveFailed] = useState(false)
  const [dirty, setDirty] = useState(false)
  const current = useRef(initial)
  const generation = useRef(0)
  const revision = useRef(0)
  const savedRevision = useRef(0)
  const mayExist = useRef(wasSaved)
  const clearing = useRef(false)
  const held = useRef(false)
  const removed = useRef(false)
  const writable = useRef<OperationGuard>(null)
  writable.current ??= drawingWriteGuard(initial.sessionId)
  const pending = useRef<{ revision: number; save: Promise<boolean> } | null>(null)
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  // After Done the record on disk can hold a stamp this editor hasn't read yet. Until a read succeeds, a save
  // would write the old stamp back over it.
  const stampFrom = useRef<string | null>(null)
  const stampRead = useRef<Promise<boolean> | null>(null)

  const change = useCallback((update: Update) => {
    if (clearing.current || held.current) return
    const next = update(current.current)
    if (next === current.current) return
    current.current = { ...next, updatedAt: new Date().toISOString(), guideOnTop: true }
    revision.current += 1
    setSession(current.current)
    setDirty(true)
  }, [])

  const readStamp = useCallback(async (id: string) => {
    const version = revision.current
    const stamp = current.current.stamp
    const token = generation.current
    let saved: SavedPracticeSession | null
    try {
      saved = await readDrawing(id)
    } catch {
      return false
    }
    if (!saved || clearing.current || generation.current !== token || current.current.sessionId !== id) return true
    if (current.current.stamp !== stamp || saved.stamp === stamp) return true
    const updatedAt = version === revision.current ? saved.updatedAt : current.current.updatedAt
    current.current = { ...current.current, stamp: saved.stamp, updatedAt }
    revision.current += 1
    setSession(current.current)
    setDirty(true)
    return true
  }, [])

  /** Waits for a stamp read in progress and repeats one that failed. False while the stamp on disk is unknown. */
  const syncStamp = useCallback(() => {
    const id = stampFrom.current
    if (!id) return Promise.resolve(true)
    if (!stampRead.current) {
      const reading = readStamp(id).then((read) => {
        if (stampRead.current === reading) stampRead.current = null
        if (read && stampFrom.current === id) stampFrom.current = null
        return read
      })
      stampRead.current = reading
    }
    return stampRead.current
  }, [readStamp])

  const refreshStamp = useCallback((id: string) => {
    stampFrom.current = id
    return syncStamp()
  }, [syncStamp])

  /**
   * Saves the revision current once any stamp read settles, and resolves `saved` once it or a newer one is
   * committed. A write for an older revision advances only its own baseline: it never clears a newer edit's dirty
   * or failed state, and an older failure never flags newer work. Repeated calls for one revision share its write.
   */
  const save = useCallback(async (): Promise<SaveOutcome> => {
    if (removed.current) return 'deleted'
    if (clearing.current) return 'failed'
    const isCurrent = operationGuard(generation.current, () => generation.current)
    if (!await syncStamp()) {
      if (isCurrent()) setSaveFailed(true)
      return 'failed'
    }
    if (removed.current) return 'deleted'
    if (!isCurrent() || clearing.current) return 'failed'
    const target = revision.current
    if (target <= savedRevision.current) {
      // A failed stamp read can leave a retry visible even with no pending ink.
      // Once the read succeeds, an unchanged stamp needs no extra write.
      setSaveFailed(false)
      return 'saved'
    }

    let attempt = pending.current?.revision === target ? pending.current.save : null
    if (!attempt) {
      const snapshot = current.current
      const ours = writable.current!
      const write = async () => {
        let saved: boolean
        try {
          if (hasDrawingContent(snapshot) || mayExist.current) {
            // A write may finish on disk just as Clear revokes this attempt.
            // Clear must still remove that session if the first save was pending.
            mayExist.current = true
            saved = await saveDrawing(snapshot, () => isCurrent() && ours())
          } else saved = true
        } catch {
          saved = false
        }
        if (!isCurrent()) return false
        if (!saved && !ours()) {
          removed.current = true
          setSaveFailed(false)
          setDirty(false)
          return false
        }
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

    // Follow newer writes until one covers the target. A failure with nothing newer pending stays failed.
    for (;;) {
      await attempt
      if (removed.current) return 'deleted'
      if (!isCurrent()) return 'failed'
      if (savedRevision.current >= target) return 'saved'
      const newer: Promise<boolean> | null = pending.current?.save ?? null
      if (!newer || newer === attempt) return 'failed'
      attempt = newer
    }
  }, [syncStamp])

  /**
   * Done, Back, Next and Save again. The canvas ends the stroke in progress and refuses new touches; ink it already
   * sent is kept, `lastUpdate` (Done's finish time) is applied, and later edits are refused until `release`, so the
   * revision saved is the newest one. Background saves use `save` and keep drawing open.
   */
  const saveLatest = useCallback(async (lastUpdate?: Update) => {
    await canvas.current?.hold()
    if (lastUpdate) change(lastUpdate)
    held.current = true
    return save()
  }, [canvas, change, save])

  const release = useCallback(() => {
    held.current = false
    canvas.current?.release()
  }, [canvas])

  /** Backgrounding: commit the stroke in progress without stopping the drawing. */
  const saveInBackground = useCallback(async () => {
    await canvas.current?.flush()
    return save()
  }, [canvas, save])

  /** Start over. A failure keeps the drawing and its save state as they were; it never asks for a save retry. */
  const clear = useCallback(async (restartLesson?: (old: SavedPracticeSession, isCurrent: OperationGuard) => Promise<boolean>) => {
    if (clearing.current) return false
    clearing.current = true
    const old = current.current
    const token = ++generation.current
    const isCurrent = operationGuard(token, () => generation.current)
    pending.current = null
    let cleared = false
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
      if (next.sessionId !== old.sessionId) writable.current = drawingWriteGuard(next.sessionId)
      stampFrom.current = null
      setSession(current.current)
      setDirty(false)
      setSaveFailed(false)
      cleared = true
      return true
    } catch {
      return false
    } finally {
      clearing.current = false
      // Clear revoked any save in flight. The marks are still on screen, so save them again.
      if (!cleared && revision.current > savedRevision.current) void save()
    }
  }, [save])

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

  return { session, change, save, saveLatest, saveInBackground, release, clear, refreshStamp, saveFailed, dirty }
}
