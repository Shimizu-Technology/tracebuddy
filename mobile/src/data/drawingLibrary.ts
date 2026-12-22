import { useFocusEffect } from 'expo-router'
import { useCallback, useRef, useState } from 'react'
import { useWindowDimensions } from 'react-native'

import type { OperationGuard } from '../../practiceOperations'
import type { SavedPracticeSession } from '../../practiceStorageModel'
import { isEmptyLessonAttempt, lessonForSession } from '../features/learn/lessonPractice'
import { deleteLessonDrawingFromLibraryQueue, settleArchivedRestartFromLibraryQueue, settleInterruptedRestarts } from '../features/learn/lessonStorage'
import { cleanupDrawingImagesInQueue, cleanupOrphanedDrawingImages } from './drawingImageFiles'
import { previousWorkStorage, queueDrawingPreferencesOperation } from './nativeStorage'
import { migrateStoredPhotoMetadata } from './photoSanitizer'
import { drawingCopy, hasDrawingContent, hasDrawingMarks, isUntouchedDraft, nextEditTime } from './drawingSession'
import { drawingSignature, holdOpenDrawing, leaseAfterOwnRemoval, leaseRevoked, openDrawingLease } from './previousWork'
import type { DrawingLease, HeldDrawing, LeaseStatus, UnreadableReportCause } from './previousWork'
import { drawingImageUris } from './practiceImageCleanup'
import type { LibraryReplayRepairReason } from './libraryReplay'
import type { RecoverOutcome, RemoveDeletedOutcome, RemoveDeletedTarget, RestoreMarksApproval } from './recentlyDeleted'

export function readDrawing(sessionId: string) {
  return previousWorkStorage.readPreviousWorkSession(sessionId)
}

export function isDrawingListedInGallery(sessionId: string) {
  return previousWorkStorage.isDrawingListedInGallery(sessionId)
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
  mode: 'publish' | 'edit' = 'publish',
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
    return fromStatus(await previousWorkStorage.writeLeasedInQueue(lease, session, isCurrent))
  })
}

/** Puts the empty page in a drawing's place, for Start over where the place is reused. */
async function writeResetInQueue(blank: SavedPracticeSession, lease: DrawingLease, isCurrent: OperationGuard): Promise<DrawingWriteOutcome> {
  try {
    const status = await previousWorkStorage.writeLeasedInQueue(lease, blank, isCurrent)
    // Once the empty page is in place it is done, also when the guard turned false during the write.
    return status === 'revoked' && lease.base === drawingSignature(blank) ? 'saved' : fromStatus(status)
  } catch (error) {
    // Start over changes the visible drawing only on success. A lost rename acknowledgement
    // must never let a later clean Back silently adopt a blank the editor did not display.
    const reset = drawingSignature(blank)
    if (lease.unconfirmed !== reset) throw error
    lease.unconfirmed = null
    const saved = await previousWorkStorage.readSessionInQueue(lease.id)
    if (!saved || drawingSignature(saved) !== reset) throw error
    lease.base = reset
    return 'saved'
  }
}

/** Replay must be able to distinguish this reset from every record the journal could see before the write. */
async function distinctResetInQueue(blank: SavedPracticeSession) {
  const copies = await previousWorkStorage.readEveryCopyInQueue(blank.sessionId)
  const signature = drawingSignature(blank)
  if (!copies.some((drawing) => drawingSignature(drawing) === signature)) return blank
  const latest = copies.reduce((time, { createdAt }) => Date.parse(createdAt) > Date.parse(time) ? createdAt : time, blank.createdAt)
  const resetAt = nextEditTime(latest)
  return { ...blank, createdAt: resetAt, updatedAt: resetAt }
}

/** Saves a drawing under a fresh ID. */
export async function saveNewDrawing(session: SavedPracticeSession) {
  return await saveDrawing(session, openDrawingLease(session.sessionId, null)) === 'saved'
}

export { drawingCopy, hasDrawingContent, hasDrawingMarks, isUntouchedBlankDrawing, isUntouchedDraft, isUntouchedPaperCopy, isWorthKeeping, newDrawing, nextEditTime } from './drawingSession'
export { drawingSignature, isLibraryReplayRepairError, isTransientRecentlyDeletedReadError, openDrawingLease, registerOpenDrawing } from './previousWork'
export type { DrawingLease } from './previousWork'
export type { RecentlyDeletedItem, RecoverOutcome, RemoveDeletedTarget } from './recentlyDeleted'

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

/** The newest version with anything on it: what is on an open page, saved or not, before what was last saved. */
async function newestInQueue(open: HeldDrawing | null, committed: SavedPracticeSession | null) {
  if (!open || !hasDrawingMarks(open.session)) return committed
  // An editor whose drawing was deleted or replaced under it has nothing to say about this one.
  return (await previousWorkStorage.checkLeaseInQueue(open.lease)).status === 'current' ? open.session : committed
}

/** What Delete would take away now, and the name of exactly that version, so an approval can't reach a later one. */
export async function readDrawingToDelete(id: string) {
  const open = await holdOpenDrawing(id)
  try {
    return await previousWorkStorage.queuePreviousWorkWrite(async () => {
      const session = await newestInQueue(open, await previousWorkStorage.readSessionInQueue(id))
      return session && { session, version: drawingSignature(session) }
    })
  } finally { open?.release() }
}

/** `changed`: the drawing isn't the approved version any more, so nothing was deleted. `revoked`: the caller's guard turned false. */
export type DeleteOutcome = 'deleted' | 'changed' | 'revoked'

/**
 * The gallery's Delete: an adult's explicit choice, so it removes whatever this ID holds now, once its newest version is
 * in Recently Deleted. A lesson's active drawing takes its resume step with it. An archived one has its own ID and leaves
 * the lesson alone, except to finish the interrupted Draw again it came from. With `version`, only that one is removed.
 */
export async function deleteDrawingVersion(id: string, version?: string, isCurrent: OperationGuard = () => true): Promise<DeleteOutcome> {
  const open = await holdOpenDrawing(id)
  try {
    return await previousWorkStorage.queuePreviousWorkWrite(async () => {
      if (!isCurrent()) return 'revoked'
      const committed = await previousWorkStorage.readSessionInQueue(id)
      const newest = await newestInQueue(open, committed)
      if (!isCurrent()) return 'revoked'
      if (version !== undefined && (!newest || drawingSignature(newest) !== version)) return 'changed'
      // If Draw again was interrupted, the reef needs to see this archive as the owner before it hides the fish.
      if (committed) await settleArchivedRestartFromLibraryQueue(committed)
      if (!isCurrent()) return 'revoked'
      const deleted = await previousWorkStorage.keepDeletedInQueue(newest, 'delete', async () => {
        const lesson = lessonForSession(id)
        // A lesson drawing that is already gone has no step to take along (a Delete all may just have finished).
        const drawing = committed ?? newest
        if (lesson && drawing) return deleteLessonDrawingFromLibraryQueue(lesson, drawing, isCurrent)
        if (!isCurrent()) return false
        await previousWorkStorage.deleteSessionInQueue(id, committed)
        return true
      }, Boolean)
      if (!deleted) return 'revoked'
      await cleanupDrawingImagesInQueue(drawingImageUris(committed))
      return isCurrent() ? 'deleted' : 'revoked'
    })
  } finally { open?.release() }
}

export async function deleteDrawing(id: string, isCurrent?: OperationGuard) {
  return await deleteDrawingVersion(id, undefined, isCurrent) === 'deleted'
}

/**
 * An editor's Start over. `page` is what is on its screen, saved or not: its newest version goes to Recently Deleted, then
 * the stored drawing goes, or `blank` takes its place. If it can't be kept, nothing changes. `changed` and `deleted`: this
 * editor's drawing isn't there any more. What is there stays, and without `blank`, marks on this page that aren't stored
 * exactly like that are kept as a drawing of their own, so the editor can always begin a new page after either. With
 * `blank` nothing is kept then, and the editor has to keep its marks. `isCurrent` counts until the drawing is gone.
 */
export function startOverDrawing(page: SavedPracticeSession, lease: DrawingLease, isCurrent: OperationGuard, blank?: SavedPracticeSession) {
  return previousWorkStorage.queuePreviousWorkWrite(async (): Promise<DrawingWriteOutcome> => {
    if (!isCurrent()) return 'revoked'
    const { status, committed } = await previousWorkStorage.checkLeaseInQueue(lease)
    if (!isCurrent()) return 'revoked'
    if (status !== 'current') {
      if (blank || !hasDrawingMarks(page) || await isStoredInQueue(page, committed)) return status
      return await previousWorkStorage.keepDeletedInQueue(drawingCopy(page), 'start-over', async () => isCurrent(), Boolean) ? status : 'revoked'
    }
    const reset = blank && await distinctResetInQueue(blank)
    const outcome = await previousWorkStorage.keepDeletedInQueue(hasDrawingMarks(page) ? page : committed, 'start-over', async () => {
      if (!isCurrent()) return 'revoked'
      if (reset) return writeResetInQueue(reset, lease, isCurrent)
      if (committed) await previousWorkStorage.deleteSessionInQueue(lease.id, committed)
      leaseAfterOwnRemoval(lease)
      return 'saved'
    }, (result) => result === 'saved')
    if (outcome === 'saved') await cleanupDrawingImagesInQueue(drawingImageUris(committed))
    return outcome
  })
}

/** Whether exactly this page is already safe: in My drawings, or in Recently Deleted because a Delete took it from here. */
async function isStoredInQueue(page: SavedPracticeSession, committed: SavedPracticeSession | null) {
  const same = (session: SavedPracticeSession) => drawingSignature(session) === drawingSignature(page)
  if (committed && same(committed)) return true
  return (await previousWorkStorage.listRecentlyDeletedInQueue()).items.some(({ session }) => same(session))
}

/** What grown-ups can bring back, newest first. `unreadable`: how many more there are whose files can't be read. */
export function readRecentlyDeleted() {
  return previousWorkStorage.queuePreviousWorkWrite(() => previousWorkStorage.listRecentlyDeletedInQueue())
}

/**
 * Puts one drawing back where it was, with its lesson's step. Never over another drawing (`taken`): if its lesson has started
 * again, it comes back as a picture of its own instead (`copied`).
 */
export function restoreDeletedDrawing(key: string): Promise<Exclude<RecoverOutcome, 'changed'>>
export function restoreDeletedDrawing(key: string, marksApproval: RestoreMarksApproval): Promise<RecoverOutcome>
export function restoreDeletedDrawing(key: string, marksApproval?: RestoreMarksApproval) {
  return previousWorkStorage.queuePreviousWorkWrite(() =>
    queueDrawingPreferencesOperation(async () => {
      const result = await previousWorkStorage.recoverDeletedInQueue(key, marksApproval)
      if (result === 'restored' && marksApproval) await cleanupDrawingImagesInQueue(drawingImageUris(marksApproval.item.session))
      return result
    }))
}

export function permanentlyRemoveDeleted(target: RemoveDeletedTarget, isCurrent: OperationGuard) {
  return previousWorkStorage.queuePreviousWorkWrite(async (): Promise<RemoveDeletedOutcome> => {
    const result = await previousWorkStorage.permanentlyRemoveDeletedInQueue(target, isCurrent)
    if (result === 'removed') {
      await cleanupDrawingImagesInQueue(target.kind === 'drawing' ? drawingImageUris(target.item.session) : undefined)
    }
    return result
  })
}

/** Removes an emptied page's record, only while it is still the one the editor knew. Nothing is on it, so nothing is kept. */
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
          // Defer metadata migration past first render so startup and saves are never blocked.
          const startMigration = () => { void migrateStoredPhotoMetadata().catch(() => undefined) }
          if (typeof setTimeout === 'function') setTimeout(startMigration, 0)
          else startMigration()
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
