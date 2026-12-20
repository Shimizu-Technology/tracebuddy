import { useFocusEffect } from 'expo-router'
import { useCallback, useRef, useState } from 'react'
import { useWindowDimensions } from 'react-native'

import type { OperationGuard } from '../../practiceOperations'
import type { SavedPracticeSession } from '../../practiceStorageModel'
import { isEmptyLessonAttempt, lessonForSession } from '../features/learn/lessonPractice'
import { deleteLessonDrawingFromLibraryQueue, settleArchivedRestartFromLibraryQueue, settleInterruptedRestarts } from '../features/learn/lessonStorage'
import { cleanupDrawingImagesInQueue, cleanupOrphanedDrawingImages } from './drawingImageFiles'
import { previousWorkStorage } from './nativeStorage'
import { drawingCopy, hasDrawingContent, isUntouchedDraft } from './drawingSession'
import { drawingSignature, leaseAfterOwnRemoval, leaseRevoked, openDrawingLease } from './previousWork'
import type { DrawingLease, LeaseStatus, UnreadableReportCause } from './previousWork'
import { drawingImageUris } from './practiceImageCleanup'
import type { LibraryReplayRepairReason } from './libraryReplay'

export function readDrawing(sessionId: string) {
  return previousWorkStorage.readPreviousWorkSession(sessionId)
}

/** `changed`: another writer replaced the record this lease knew. `revoked`: the caller's guard turned false. */
export type DrawingWriteOutcome = 'saved' | 'changed' | 'deleted' | 'revoked'

const fromStatus = (status: LeaseStatus | 'revoked'): DrawingWriteOutcome => status === 'current' ? 'saved' : status

/**
 * Every write to a drawing that may already exist goes through its lease: in the same queue turn as the write, the
 * committed record must still be the one the writer last knew. A new drawing's lease expects no record at all.
 */
export function saveDrawing(
  session: SavedPracticeSession,
  lease: DrawingLease,
  isCurrent: OperationGuard = () => true,
  mode: 'publish' | 'edit' | 'reset' = 'publish',
) {
  return previousWorkStorage.queuePreviousWorkWrite(async (): Promise<DrawingWriteOutcome> => {
    // An untouched blank page or untouched paper copy must never be published as an empty saved drawing.
    if (mode === 'publish' && isUntouchedDraft(session) && lease.base === null) return 'revoked'
    // Only the queue knows whether an earlier autosave published the stroke Undo just removed.
    if (mode === 'edit' && !hasDrawingContent(session) && lease.base === null) {
      const { status, committed } = await previousWorkStorage.checkLeaseInQueue(lease)
      if (!isCurrent()) return 'revoked'
      if (!committed || status !== 'current') return fromStatus(status)
    }
    try {
      return fromStatus(await previousWorkStorage.writeLeasedInQueue(lease, session, isCurrent))
    } catch (error) {
      if (mode !== 'reset') throw error
      // Start over changes the visible drawing only on success. A lost rename acknowledgement
      // must never let a later clean Back silently adopt a blank the editor did not display.
      const reset = drawingSignature(session)
      if (lease.unconfirmed !== reset) throw error
      lease.unconfirmed = null
      const saved = await previousWorkStorage.readSessionInQueue(lease.id)
      if (!saved || drawingSignature(saved) !== reset) throw error
      lease.base = reset
      return isCurrent() ? 'saved' : 'revoked'
    }
  })
}

/** Saves a drawing under a fresh ID. */
export async function saveNewDrawing(session: SavedPracticeSession) {
  return await saveDrawing(session, openDrawingLease(session.sessionId, null)) === 'saved'
}

export { drawingCopy, hasDrawingContent, isUntouchedBlankDrawing, isUntouchedDraft, isUntouchedPaperCopy, newDrawing, nextEditTime } from './drawingSession'
export { openDrawingLease } from './previousWork'
export type { DrawingLease } from './previousWork'

export function copyDrawing(original: SavedPracticeSession) {
  return saveNewDrawing(drawingCopy(original))
}

/** For a writer with nothing new to save: is the record it knew still there and unchanged? */
export function checkDrawing(lease: DrawingLease) {
  return previousWorkStorage.queuePreviousWorkWrite(async () => fromStatus((await previousWorkStorage.checkLeaseInQueue(lease)).status))
}

/**
 * Back from the Done sheet: a record that differs from the lease only by its stamp (and time) is the sheet's
 * stamp, so the lease moves to it and `stamped` carries it. Any other difference stays a change made elsewhere.
 */
export function readStampChange(lease: DrawingLease) {
  return previousWorkStorage.queuePreviousWorkWrite(async () => {
    const { status, committed } = await previousWorkStorage.checkLeaseInQueue(lease)
    if (status !== 'changed' || !committed || lease.base === null || leaseRevoked(lease)) return { outcome: fromStatus(status), stamped: null }
    const base = JSON.parse(lease.base) as SavedPracticeSession
    if (drawingSignature({ ...committed, stamp: base.stamp, updatedAt: base.updatedAt }) !== lease.base) return { outcome: fromStatus(status), stamped: null }
    lease.base = drawingSignature(committed)
    return { outcome: 'saved' as const, stamped: committed }
  })
}

/**
 * The gallery's Delete: an adult's explicit choice, so it removes whatever this ID holds now. A lesson's active
 * drawing takes its resume step with it. An archived one has its own ID and leaves the lesson alone, except to finish
 * the interrupted Draw again it came from.
 */
export function deleteDrawing(id: string, isCurrent = () => true) {
  return previousWorkStorage.queuePreviousWorkWrite(async () => {
    if (!isCurrent()) return false
    const deleted = await previousWorkStorage.readSessionInQueue(id)
    if (!isCurrent()) return false
    const lesson = lessonForSession(id)
    // A lesson drawing that is already gone has no step to take along (a Delete all may just have finished).
    if (lesson && deleted) {
      if (!await deleteLessonDrawingFromLibraryQueue(lesson, deleted, isCurrent)) return false
    } else {
      if (deleted) await settleArchivedRestartFromLibraryQueue(deleted)
      if (!isCurrent()) return false
      await previousWorkStorage.deleteSessionInQueue(id, deleted)
    }
    await cleanupDrawingImagesInQueue(drawingImageUris(deleted))
    return isCurrent()
  })
}

/** An editor's Start over: removes the record only while it is still the one the editor knew. */
export function deleteLeasedDrawing(lease: DrawingLease, isCurrent: OperationGuard) {
  return previousWorkStorage.queuePreviousWorkWrite(async (): Promise<DrawingWriteOutcome> => {
    if (!isCurrent()) return 'revoked'
    const { status, committed } = await previousWorkStorage.checkLeaseInQueue(lease)
    if (status !== 'current') return status
    if (!isCurrent()) return 'revoked'
    await previousWorkStorage.deleteSessionInQueue(lease.id, committed)
    leaseAfterOwnRemoval(lease)
    await cleanupDrawingImagesInQueue(drawingImageUris(committed))
    return isCurrent() ? 'saved' : 'revoked'
  })
}

let orphanSweepStarted = false

/** `showsNotices`: this screen shows why drawings are held, so a lesson conflict it loaded counts as seen. */
export function useDrawingLibrary({ showsNotices = false } = {}) {
  const { width, height } = useWindowDimensions()
  const [drawings, setDrawings] = useState<SavedPracticeSession[]>()
  const [failed, setFailed] = useState(false)
  // True when the library read itself failed (distinct from individual unreadable items).
  const [loadFailed, setLoadFailed] = useState(false)
  // Number of individual drawings reported unreadable during the last completed read.
  const [unreadableCount, setUnreadableCount] = useState(0)
  // Set when unfinished library work holds drawings back, so the screen doesn't point to a restore that can't run.
  const [blockedBy, setBlockedBy] = useState<LibraryReplayRepairReason>()
  // A read is running. The last result, its notice and its cause stay until the read settles.
  const [refreshing, setRefreshing] = useState(false)
  const retry = useRef<(() => Promise<void>) | null>(null)

  useFocusEffect(useCallback(() => {
    let current = true
    let pending = false
    // Match the legacy migration's dimensions for pre-v2 pixel paths.
    const legacySize = { width: Math.max(1, width - 20), height: Math.max(430, height - 280) }

    async function load() {
      if (!current || pending) return
      pending = true
      setRefreshing(true)
      let incomplete = false
      let readFailed = false
      let unreadableItems = 0
      let reason: LibraryReplayRepairReason | undefined
      const onUnreadable = (cause?: UnreadableReportCause) => {
        incomplete = true
        if (cause === 'unreadable-record') unreadableItems += 1
        else if (cause === undefined) readFailed = true
        else if (cause === 'corrupt-clear-marker' || !reason) reason = cause
      }
      try {
        const loaded = await previousWorkStorage.loadPreviousWorkSessionsWithLegacyMigration(legacySize, () => current, onUnreadable)
        if (!current) return
        const sessions = await settleInterruptedRestarts(loaded)
        if (!current) return
        setDrawings(sessions.filter((session) => !isEmptyLessonAttempt(session) && !isUntouchedDraft(session)))
        setFailed(incomplete)
        setLoadFailed(readFailed)
        setUnreadableCount(unreadableItems)
        setBlockedBy(reason)
        if (showsNotices && reason === 'lesson-conflict') previousWorkStorage.noteLessonConflictShown()
        if (!incomplete && !orphanSweepStarted) {
          orphanSweepStarted = true
          void cleanupOrphanedDrawingImages()
        }
      } catch {
        if (!current) return
        setFailed(true)
        setLoadFailed(true)
        setUnreadableCount(0)
        // A read that failed without naming a cause keeps the last one: a restore is never offered while held.
        setBlockedBy((previous) => reason ?? previous)
      } finally {
        pending = false
        if (current) setRefreshing(false)
      }
    }

    retry.current = load
    void load()
    return () => {
      current = false
      retry.current = null
    }
  }, [width, height, showsNotices]))

  return { drawings, failed, loadFailed, unreadableCount, blockedBy, refreshing, reload: () => { void retry.current?.() } }
}
