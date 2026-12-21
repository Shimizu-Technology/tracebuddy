import { useCallback, useEffect, useRef, useState } from 'react'
import type { RefObject } from 'react'

import { operationGuard } from '../../../practiceOperations'
import type { OperationGuard } from '../../../practiceOperations'
import type { BrushToolId, SavedPracticeSession } from '../../../practiceStorageModel'
import {
  checkDrawing, deleteLeasedDrawing, drawingCopy, drawingSignature, hasDrawingMarks, isLibraryReplayRepairError, isTransientRecentlyDeletedReadError, isUntouchedDraft, newDrawing, nextEditTime,
  openDrawingLease, readStampChange, registerOpenDrawing, saveDrawing, startOverDrawing,
} from '../../data/drawingLibrary'
import type { DrawingLease, DrawingWriteOutcome } from '../../data/drawingLibrary'
import type { CanvasHandle } from './DrawingCanvas'
import {
  canRedoHistory, clearDrawingRedo, clearLessonStepStrokes, emptyDrawingHistory, emptyLessonEditHistory,
  redoLastStroke, redoLessonStepEdit, syncLessonHistoryAfterChange, undoLastStroke, undoLessonStepEdit,
} from './drawingHistory'
import type { DrawingHistory, LessonEditHistory } from './drawingHistory'
import type { DrawBrushId } from './drawingToolsModel'

const autosaveMs = 120

/**
 * `deleted`: Delete removed this drawing while it was open. There is nothing left to save, and it stays deleted.
 * `changed`: a restore or another screen replaced it while it was open. The marks here stay on screen; they are
 * never written over the newer drawing, and `saveCopy` keeps them as a separate drawing.
 */
export type SaveOutcome = 'saved' | 'empty' | 'failed' | 'deleted' | 'changed'
/**
 * Start over. `cleared`: a fresh drawing is open, and what was on the page is in Recently Deleted. Anything else leaves the
 * drawing as it was. `full`: there is no space to keep it there. `edited`: the page isn't the approved one any more.
 */
export type ClearOutcome = 'cleared' | 'failed' | 'retry' | 'full' | 'deleted' | 'changed' | 'edited'
/** A grown-up's Start over: exactly this page, and only while their check is open. */
export type ClearApproval = { page: SavedPracticeSession; isCurrent: OperationGuard }
type LeasedWriteStatus = 'current' | 'changed' | 'deleted' | 'revoked'
/** Draw again for a lesson: archives and empties the slot only while it still holds what `lease` knew. */
export type RestartLesson = (lease: DrawingLease, isCurrent: OperationGuard) => Promise<LeasedWriteStatus>
type Update = (session: SavedPracticeSession) => SavedPracticeSession

export function useDrawSession(initial: SavedPracticeSession, wasSaved: boolean, canvas: RefObject<CanvasHandle | null>, done?: RefObject<string | null>) {
  const [session, setSession] = useState(initial)
  const [saveFailed, setSaveFailed] = useState(false)
  const [dirty, setDirty] = useState(false)
  const [changedElsewhere, setChangedElsewhere] = useState(false)
  const [deleted, setDeleted] = useState(false)
  const [canRedo, setCanRedo] = useState(false)
  const [lessonHistory, setLessonHistory] = useState<LessonEditHistory>(emptyLessonEditHistory)
  const current = useRef(initial)
  const lastDrawBrush = useRef<DrawBrushId | undefined>(
    initial.brushToolId && initial.brushToolId !== 'eraser' ? initial.brushToolId : undefined,
  )
  const history = useRef<DrawingHistory>(emptyDrawingHistory)
  const lessonHistoryRef = useRef<LessonEditHistory>(emptyLessonEditHistory)
  const generation = useRef(0)
  const revision = useRef(0)
  const savedRevision = useRef(0)
  // What this editor knows is committed, taken from the very record it opened. Every write checks it in the queue.
  const lease = useRef<DrawingLease>(null)
  lease.current ??= openDrawingLease(initial.sessionId, wasSaved ? initial : null)
  const clearing = useRef(false)
  const held = useRef(false)
  const removed = useRef(false)
  const changed = useRef(false)
  const pending = useRef<{ revision: number; save: Promise<boolean> } | null>(null)
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  // After Done the record on disk can hold a stamp this editor hasn't read yet. Until a read succeeds, a save
  // would write the old stamp back over it.
  const stampFrom = useRef<string | null>(null)
  const stampRead = useRef<Promise<boolean> | null>(null)
  // A copy that failed to save keeps its ID, so Try again saves that same copy instead of a second one.
  const pendingCopy = useRef<{ copy: SavedPracticeSession; lease: DrawingLease } | null>(null)

  const updateLessonHistory = useCallback((next: LessonEditHistory) => {
    if (next === lessonHistoryRef.current) return
    lessonHistoryRef.current = next
    setLessonHistory(next)
  }, [])

  const change = useCallback((update: Update) => {
    // Once Delete removed the drawing, nothing more is taken: not a tool, not a stroke already queued by the canvas.
    if (clearing.current || held.current || removed.current) return
    const prev = current.current
    const next = update(prev)
    if (next === prev) return
    // Any new mark edit clears Redo for this session; tool, color, or guide changes leave Redo alone.
    if (next.strokes !== prev.strokes) {
      if (canRedoHistory(history.current)) {
        history.current = clearDrawingRedo()
        setCanRedo(false)
      }
      updateLessonHistory(syncLessonHistoryAfterChange(prev.strokes, next.strokes, lessonHistoryRef.current))
    }
    if (next.brushToolId && next.brushToolId !== 'eraser') {
      lastDrawBrush.current = next.brushToolId
    }
    current.current = { ...next, updatedAt: nextEditTime(prev.updatedAt), guideOnTop: true }
    revision.current += 1
    setSession(current.current)
    setDirty(true)
  }, [updateLessonHistory])

  const applyLessonEdit = useCallback((
    run: (strokes: readonly SavedPracticeSession['strokes'][number][], history: LessonEditHistory) => {
      strokes: SavedPracticeSession['strokes']
      history: LessonEditHistory
      changed: boolean
    },
  ) => {
    if (clearing.current || held.current || removed.current) return
    const result = run(current.current.strokes, lessonHistoryRef.current)
    updateLessonHistory(result.history)
    if (!result.changed) return
    if (canRedoHistory(history.current)) {
      history.current = clearDrawingRedo()
      setCanRedo(false)
    }
    current.current = { ...current.current, strokes: result.strokes, updatedAt: nextEditTime(current.current.updatedAt), guideOnTop: true }
    revision.current += 1
    setSession(current.current)
    setDirty(true)
  }, [updateLessonHistory])

  const clearLessonStep = useCallback((step: number) => {
    applyLessonEdit((strokes, currentHistory) => clearLessonStepStrokes(strokes, step, currentHistory))
  }, [applyLessonEdit])

  const undoLessonStep = useCallback((step: number) => {
    applyLessonEdit((strokes, currentHistory) => undoLessonStepEdit(strokes, step, currentHistory))
  }, [applyLessonEdit])

  const redoLessonStep = useCallback((step: number) => {
    applyLessonEdit((strokes, currentHistory) => redoLessonStepEdit(strokes, step, currentHistory))
  }, [applyLessonEdit])

  const undoStroke = useCallback(() => {
    if (clearing.current || held.current || removed.current) return
    const result = undoLastStroke(current.current.strokes, history.current)
    if (!result.changed) return
    history.current = result.history
    setCanRedo(canRedoHistory(result.history))
    current.current = { ...current.current, strokes: result.strokes, updatedAt: nextEditTime(current.current.updatedAt), guideOnTop: true }
    revision.current += 1
    setSession(current.current)
    setDirty(true)
  }, [])

  const redoStroke = useCallback(() => {
    if (clearing.current || held.current || removed.current) return
    const result = redoLastStroke(current.current.strokes, history.current)
    if (!result.changed) return
    history.current = result.history
    setCanRedo(canRedoHistory(result.history))
    current.current = { ...current.current, strokes: result.strokes, updatedAt: nextEditTime(current.current.updatedAt), guideOnTop: true }
    revision.current += 1
    setSession(current.current)
    setDirty(true)
  }, [])

  const mayExist = (held = lease.current!) => held.base !== null || held.unconfirmed !== null

  const markRemoved = useCallback((): 'deleted' => {
    removed.current = true
    setDeleted(true)
    setSaveFailed(false)
    setDirty(false)
    return 'deleted'
  }, [])

  const markChanged = useCallback((): 'changed' => {
    changed.current = true
    setChangedElsewhere(true)
    setSaveFailed(false)
    return 'changed'
  }, [])

  /** Reads what the Done sheet left. Only a stamp-only change is taken in; anything else is someone else's work. */
  const readStamp = useCallback(async () => {
    const version = revision.current
    const stamp = current.current.stamp
    const token = generation.current
    const held = lease.current!
    let result: Awaited<ReturnType<typeof readStampChange>>
    try {
      result = await readStampChange(held)
    } catch {
      return false
    }
    if (clearing.current || generation.current !== token || lease.current !== held) return true
    if (result.outcome === 'deleted') markRemoved()
    if (result.outcome === 'changed') markChanged()
    // Focus can recover a failed read without another save, even if the stamp stayed the same.
    const clean = version === revision.current && revision.current <= savedRevision.current
    if (result.outcome === 'saved' && clean) setSaveFailed(false)
    const saved = result.stamped
    if (!saved || current.current.stamp !== stamp) return true
    // With unsaved ink this is a newer version than the stamped one on disk, so its time has to be later too.
    const { updatedAt } = current.current
    const inkTime = Date.parse(updatedAt) > Date.parse(saved.updatedAt) ? updatedAt : nextEditTime(saved.updatedAt)
    current.current = { ...current.current, stamp: saved.stamp, updatedAt: clean ? saved.updatedAt : inkTime }
    revision.current += 1
    if (clean) savedRevision.current = revision.current
    else setDirty(true)
    setSession(current.current)
    return true
  }, [markChanged, markRemoved])

  /** Waits for a stamp read in progress and repeats one that failed. False while the stamp on disk is unknown. */
  const syncStamp = useCallback(() => {
    // New picture dismisses both routes. The editor can receive beforeRemove
    // without regaining focus, so consult the open Done sheet here too.
    const id = stampFrom.current ?? done?.current
    if (!id) return Promise.resolve(true)
    if (!stampRead.current) {
      const reading = readStamp().then((read) => {
        if (stampRead.current === reading) stampRead.current = null
        if (read && stampFrom.current === id) stampFrom.current = null
        return read
      })
      stampRead.current = reading
    }
    return stampRead.current
  }, [done, readStamp])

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
    if (changed.current) return 'changed'
    if (clearing.current) return 'failed'
    const isCurrent = operationGuard(generation.current, () => generation.current)
    const beforeStamp = revision.current
    if (!await syncStamp()) {
      if (isCurrent() && beforeStamp === revision.current) setSaveFailed(true)
      return 'failed'
    }
    if (removed.current) return 'deleted'
    if (changed.current) return 'changed'
    if (!isCurrent() || clearing.current) return 'failed'
    const target = revision.current
    if (target <= savedRevision.current) {
      // Next, Done and explicit retries must still check for a deleted or replaced drawing.
      let outcome: DrawingWriteOutcome
      try {
        outcome = await checkDrawing(lease.current!)
      } catch {
        if (isCurrent() && target === revision.current) setSaveFailed(true)
        return 'failed'
      }
      if (!isCurrent()) return 'failed'
      if (outcome === 'deleted') return markRemoved()
      if (outcome === 'changed') return markChanged()
      // A failed stamp read can leave a retry visible even with no pending ink.
      // Once the read succeeds, an unchanged stamp needs no extra write.
      if (target === revision.current) setSaveFailed(false)
      return 'saved'
    }

    let attempt = pending.current?.revision === target ? pending.current.save : null
    if (!attempt) {
      const snapshot = current.current
      const ours = lease.current!
      const write = async () => {
        let outcome: DrawingWriteOutcome | 'failed'
        try {
          outcome = await saveDrawing(snapshot, ours, isCurrent, 'edit')
        } catch {
          outcome = 'failed'
        }
        if (!isCurrent()) return false
        if (outcome === 'deleted') { markRemoved(); return false }
        if (outcome === 'changed') { markChanged(); return false }
        const saved = outcome === 'saved'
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
      if (changed.current) return 'changed'
      if (!isCurrent()) return 'failed'
      if (savedRevision.current >= target) return 'saved'
      const newer: Promise<boolean> | null = pending.current?.save ?? null
      if (!newer || newer === attempt) return 'failed'
      attempt = newer
    }
  }, [markChanged, markRemoved, syncStamp])

  /**
   * Focus return: learns about a Delete or replacement made on another screen without waiting for the next edit.
   * A pending stamp read does the same check; otherwise the record is checked against the lease. Failures say nothing:
   * the next save reports them.
   */
  const verify = useCallback(async () => {
    if (removed.current || changed.current || clearing.current) return
    if (stampFrom.current) { await syncStamp(); return }
    if (!mayExist()) return
    const token = generation.current
    const held = lease.current!
    let outcome: DrawingWriteOutcome
    try { outcome = await checkDrawing(held) } catch { return }
    if (clearing.current || generation.current !== token || lease.current !== held) return
    if (outcome === 'deleted') markRemoved()
    if (outcome === 'changed') markChanged()
  }, [markChanged, markRemoved, syncStamp])

  /**
   * An emptied or untouched blank page or paper copy leaves no stored record on Done, Back, or backgrounding.
   * While the editor stays open, autosave keeps any already-created record so Undo -> Redo stays safe;
   * here we remove it through the lease (`deleteLeasedDrawing`), leaving the lease reusable if the user
   * later returns from background and taps Redo.
   */
  const discardEmptyBlank = useCallback(async (allowCleanLeave = false): Promise<SaveOutcome> => {
    for (;;) {
      if (removed.current) return 'deleted'
      if (changed.current) return isUntouchedDraft(current.current) ? 'empty' : 'changed'
      if (clearing.current) return 'failed'
      if (saveTimer.current !== null) {
        clearTimeout(saveTimer.current)
        saveTimer.current = null
      }
      const token = generation.current
      const isCurrent = operationGuard(token, () => generation.current)
      const beforeStamp = revision.current
      if (!await syncStamp()) {
        if (isCurrent() && beforeStamp === revision.current) setSaveFailed(true)
        return 'failed'
      }
      if (removed.current) return 'deleted'
      if (changed.current) return isUntouchedDraft(current.current) ? 'empty' : 'changed'
      if (!isCurrent() || clearing.current) return 'failed'

      // Wait for any in-flight autosave on this lease so the queue does not recreate the record behind us.
      while (pending.current) {
        await pending.current.save
        if (removed.current) return 'deleted'
        if (changed.current) return isUntouchedDraft(current.current) ? 'empty' : 'changed'
        if (!isCurrent() || clearing.current) return 'failed'
      }

      const target = revision.current
      // While backgrounding, the user may have returned and drawn or tapped Redo before we reached deletion.
      if (!isUntouchedDraft(current.current)) return save()

      if (!mayExist()) {
        savedRevision.current = Math.max(savedRevision.current, target)
        if (target === revision.current) {
          setSaveFailed(false)
          setDirty(false)
        }
        return 'empty'
      }

      const ours = lease.current!
      const stillEmpty: OperationGuard = () => isCurrent() && revision.current === target
      let outcome: DrawingWriteOutcome | 'failed'
      let deleteThrew = false
      try {
        outcome = await deleteLeasedDrawing(ours, stillEmpty)
      } catch {
        outcome = 'failed'
        deleteThrew = true
      }
      if (!isCurrent()) return 'failed'
      if (outcome === 'deleted') return markRemoved()
      if (outcome === 'changed') {
        if (isUntouchedDraft(current.current)) return 'empty'
        return markChanged()
      }
      if (outcome === 'revoked' && revision.current !== target) {
        if (isUntouchedDraft(current.current)) continue
        return save()
      }
      // Back can close an emptied page that is already saved even if storage is down; gallery and backup filter it out.
      if (deleteThrew && allowCleanLeave && target <= savedRevision.current && target === revision.current && !pending.current) {
        return 'empty'
      }
      if (outcome !== 'saved') {
        if (target === revision.current) setSaveFailed(true)
        return 'failed'
      }
      savedRevision.current = Math.max(savedRevision.current, target)
      if (target === revision.current) {
        setSaveFailed(false)
        setDirty(false)
      }
      return 'empty'
    }
  }, [markChanged, markRemoved, save, syncStamp])

  /**
   * Done, Back, Next and Save again. The canvas ends the stroke in progress and refuses new touches; ink it already
   * sent is kept, `lastUpdate` (Done's finish time) is applied, and later edits are refused until `release`, so the
   * revision saved is the newest one. Background saves use `save` and keep drawing open.
   */
  const saveLatest = useCallback(async (lastUpdate?: Update | 'leave'): Promise<SaveOutcome> => {
    await canvas.current?.hold()
    if (isUntouchedDraft(current.current) && (lastUpdate === 'leave' || typeof lastUpdate === 'function')) {
      held.current = true
      return discardEmptyBlank(lastUpdate === 'leave')
    }
    if (typeof lastUpdate === 'function') change(lastUpdate)
    held.current = true
    // Back can close clean work even if storage is down. Decide only after the final stroke arrives.
    if (lastUpdate === 'leave' && revision.current === savedRevision.current && !pending.current
      && !done?.current && !stampFrom.current && !stampRead.current && !clearing.current
      && !removed.current && !changed.current) return 'saved'
    return save()
  }, [canvas, change, discardEmptyBlank, done, save])

  const release = useCallback(() => {
    held.current = false
    canvas.current?.release()
  }, [canvas])

  /** Ends the stroke in progress and refuses edits until `release`, so what a grown-up approves is what is on the page. */
  const freeze = useCallback(async () => {
    await canvas.current?.hold()
    held.current = true
    return current.current
  }, [canvas])

  // A Delete made on another screen takes the marks here that aren't saved yet, too.
  const { sessionId } = session
  useEffect(() => registerOpenDrawing(sessionId, async () => {
    const wasHeld = held.current
    const page = await freeze()
    return { session: page, lease: lease.current!, release: () => { if (!wasHeld) release() } }
  }), [freeze, release, sessionId])

  /** Backgrounding: commit the stroke in progress without stopping the drawing. */
  const saveInBackground = useCallback(async (): Promise<SaveOutcome | undefined> => {
    await canvas.current?.flush()
    // Done owns the saved drawing until focus return reconciles its stamp.
    if (done?.current) return
    if (isUntouchedDraft(current.current)) return discardEmptyBlank()
    return save()
  }, [canvas, discardEmptyBlank, done, save])

  /**
   * After `changed`: keeps the marks on screen as a new drawing, leaving the newer one untouched, and goes on
   * editing the copy. Holds the canvas like `saveLatest`; call `release` after.
   */
  const saveCopy = useCallback(async (): Promise<SaveOutcome> => {
    await canvas.current?.hold()
    held.current = true
    if (!changed.current) return save()
    if (clearing.current || removed.current) return 'failed'
    if (isUntouchedDraft(current.current)) return 'empty'
    const fresh = drawingCopy(current.current)
    const earlier = pendingCopy.current
    const copy = earlier ? { ...fresh, sessionId: earlier.copy.sessionId, title: earlier.copy.title, createdAt: earlier.copy.createdAt } : fresh
    const copyLease = earlier?.lease ?? openDrawingLease(copy.sessionId, null)
    pendingCopy.current = { copy, lease: copyLease }
    let outcome: DrawingWriteOutcome | 'failed'
    try { outcome = await saveDrawing(copy, copyLease) } catch { outcome = 'failed' }
    if (outcome !== 'saved') return 'failed'
    pendingCopy.current = null
    generation.current += 1 // Any write still queued for the replaced ID is no longer this editor's.
    pending.current = null
    current.current = copy
    lease.current = copyLease
    updateLessonHistory(emptyLessonEditHistory)
    revision.current += 1
    savedRevision.current = revision.current
    changed.current = false
    stampFrom.current = null
    setChangedElsewhere(false)
    setSession(copy)
    setDirty(false)
    setSaveFailed(false)
    return 'saved'
  }, [canvas, save, updateLessonHistory])

  /** Start over. A failure keeps the drawing and its save state as they were; it never asks for a save retry. */
  const clear = useCallback(async (restartLesson?: RestartLesson, fallbackBrush?: DrawBrushId, approval?: ClearApproval): Promise<ClearOutcome> => {
    const approved = () => !approval || approval.isCurrent()
    if (clearing.current || !approved()) return 'failed'
    // A stamp the Done sheet saved may not be read yet. Until it is, this editor's lease names the record before the
    // stamp, and Start over would mistake its own stamped drawing for someone else's. Read it first (readStamp skips
    // while clearing), keep everything as it is if the read still fails, and let the lease decide the rest.
    // With no stamp pending this stays synchronous, so nothing can slip in before Clear's generation is taken.
    if (stampFrom.current) {
      if (!await syncStamp()) return 'failed'
      if (clearing.current || !approved()) return 'failed'
    }
    if (approval && current.current !== approval.page && drawingSignature(current.current) !== drawingSignature(approval.page)) return 'edited'
    if (restartLesson || current.current.lessonFinished) {
      if (removed.current) return 'deleted'
      if (changed.current) return 'changed'
    }
    clearing.current = true
    const old = current.current
    const oldLease = lease.current!
    const token = ++generation.current
    const ours = operationGuard(token, () => generation.current)
    const isCurrent = () => ours() && approved()
    pending.current = null
    let cleared = false
    try {
      const baseReset = newDrawing(old.source)
      const resetBrush: BrushToolId = old.brushToolId === 'eraser'
        ? (fallbackBrush ?? lastDrawBrush.current ?? baseReset.brushToolId)
        : (old.brushToolId ?? baseReset.brushToolId)
      const reset: SavedPracticeSession = {
        ...baseReset,
        brushToolId: resetBrush,
        ...(old.markerWidth !== undefined ? { markerWidth: old.markerWidth } : {}),
        ...(old.markerColor ? { markerColor: old.markerColor } : {}),
      }
      let next = reset
      let nextLease = openDrawingLease(reset.sessionId, null)
      if (restartLesson || old.lessonFinished) {
        // The lesson slot is reused, so it is changed only while it still holds what this editor knew.
        let outcome: DrawingWriteOutcome
        if (restartLesson) {
          const status = await restartLesson(oldLease, isCurrent)
          outcome = status === 'current' ? 'saved' : status
          const resetAt = nextEditTime(old.updatedAt)
          next = { ...reset, sessionId: old.sessionId, title: old.title, createdAt: resetAt, updatedAt: resetAt }
        } else {
          const resetAt = nextEditTime(old.updatedAt)
          next = { ...reset, sessionId: old.sessionId, lessonFinished: true, createdAt: resetAt, updatedAt: resetAt }
          outcome = await startOverDrawing(old, oldLease, isCurrent, next)
          // The library can advance the reset time again if a fallback copy still has those dates.
          if (outcome === 'saved' && oldLease.base) next = JSON.parse(oldLease.base) as SavedPracticeSession
        }
        if (outcome === 'deleted') return markRemoved()
        if (outcome === 'changed') return markChanged()
        if (outcome !== 'saved') return 'failed'
        nextLease = oldLease
      } else if ((mayExist() || hasDrawingMarks(old)) && await startOverDrawing(old, oldLease, isCurrent) === 'revoked') {
        // A drawing deleted or replaced elsewhere isn't this editor's to remove. Its own marks are kept by now, or this
        // would have thrown, so Start over just begins a new one.
        return 'failed'
      }
      current.current = next
      if (next.brushToolId && next.brushToolId !== 'eraser') {
        lastDrawBrush.current = next.brushToolId
      }
      lease.current = nextLease
      history.current = clearDrawingRedo()
      setCanRedo(false)
      updateLessonHistory(emptyLessonEditHistory)
      revision.current += 1
      savedRevision.current = revision.current
      // A fresh drawing starts with nothing deleted or replaced under it.
      removed.current = false
      changed.current = false
      stampFrom.current = null
      pendingCopy.current = null
      setDeleted(false)
      setChangedElsewhere(false)
      setSession(current.current)
      setDirty(false)
      setSaveFailed(false)
      cleared = true
      return 'cleared'
    } catch (error) {
      if (isLibraryReplayRepairError(error) && error.reason === 'insufficient-space') return 'full'
      return isTransientRecentlyDeletedReadError(error) ? 'retry' : 'failed'
    } finally {
      clearing.current = false
      // Clear revoked any save in flight. The marks are still on screen, so save them again.
      if (!cleared && revision.current > savedRevision.current) void save()
    }
  }, [markChanged, markRemoved, save, syncStamp, updateLessonHistory])

  /**
   * A write that belongs to this drawing but isn't its record (a lesson's step). If it finds the drawing deleted or
   * replaced, this editor knows it too, exactly as after its own save: the notice shows and `saveCopy` makes a copy.
   */
  const withLease = useCallback(async <Status extends string>(write: (lease: DrawingLease) => Promise<LeasedWriteStatus | Status>) => {
    const token = generation.current
    const held = lease.current!
    const status = await write(held)
    if (generation.current === token && lease.current === held) {
      if (status === 'deleted') markRemoved()
      if (status === 'changed') markChanged()
    }
    return status
  }, [markChanged, markRemoved])

  useEffect(() => {
    if (!dirty || saveTimer.current !== null) return
    // Keep the first timer when strokes arrive quickly. Coalesce edits during
    // a slow write, then save the latest ink without waiting for a pause.
    const run = () => {
      saveTimer.current = null
      if (revision.current <= savedRevision.current || done?.current) return
      if (pending.current) saveTimer.current = setTimeout(run, autosaveMs)
      else void save()
    }
    saveTimer.current = setTimeout(run, autosaveMs)
  }, [dirty, done, save, session])

  useEffect(() => () => {
    if (saveTimer.current !== null) clearTimeout(saveTimer.current)
    saveTimer.current = null
  }, [])

  return {
    session, change, undoStroke, redoStroke, canRedo, lessonHistory, clearLessonStep, undoLessonStep, redoLessonStep,
    save, saveLatest, saveInBackground, saveCopy, freeze, release, clear, withLease, refreshStamp, verify, saveFailed, changedElsewhere, deleted, dirty,
  }
}
