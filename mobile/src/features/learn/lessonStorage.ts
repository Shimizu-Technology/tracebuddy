import type { DrawingLesson, DrawingLessonMetadata } from '../../../../shared/lessons/drawingLessons'
import { operationGuard } from '../../../practiceOperations'
import type { OperationGuard } from '../../../practiceOperations'
import type { SavedPracticeSession } from '../../../practiceStorageModel'
import {
  archiveCovers, continueLessonAttempt, deleteLessonAttempt, endedInRecord, isArchiveIdOf, isSameDrawingHere, lessonArchiveParts, lessonPlace,
  parseLessonProgress, settleUnfinishedLesson, startLessonAttempt, withLessonRecord, withUnfinishedLesson,
} from '../../data/lessonAttempts'
import type { LessonAttemptRecord, LessonProgress } from '../../data/lessonAttempts'
import {
  drawingSignature, isRecordReadError, isUnreadableDrawingRecordError, leaseAfterOwnRemoval, libraryClearCount, UnreadableDrawingRecordError,
} from '../../data/previousWork'
import type { DrawingLease, LeaseStatus } from '../../data/previousWork'
import {
  previousWorkStorage, queueDrawingPreferencesOperation, queueSettingsOperation, readLocalSetting, readLocalSettingInQueue, writeLocalSetting,
  writeLocalSettingInQueue,
} from '../../data/nativeStorage'
import { learningProgressKey, lessonMutedKey } from '../../data/storageKeys'
import {
  endLessonAttempt, lessonArchiveId, lessonForSession, lessonSessionId, preserveLessonDrawing, recordLessonCompletion, recordLessonProgress,
} from './lessonPractice'

type LessonId = Pick<DrawingLessonMetadata, 'id'>

/** Inside a queue. Like every setting, progress is neither read nor written while a Delete all is unfinished. */
async function readLessonProgressInQueue() {
  return parseLessonProgress(await readLocalSettingInQueue(learningProgressKey))
}

function writeLessonProgressInQueue(progress: LessonProgress, isCurrent: OperationGuard = () => true) {
  return writeLocalSettingInQueue(learningProgressKey, JSON.stringify(progress), isCurrent)
}

/** Tidies up after an action that already happened. If it fails, the next read or step of the lesson does it instead. */
async function clearUnfinishedInQueue(lesson: LessonId) {
  try {
    const progress = await readLessonProgressInQueue()
    if (progress.unfinishedLessons?.[lesson.id]) await writeLessonProgressInQueue(withUnfinishedLesson(progress, lesson.id))
  } catch { /* It is only acted on while that same drawing is still in the lesson. */ }
}

/** `archive` was made from the slot as it is now, and still has everything in it. It may have been colored since. */
const isArchiveOf = (archive: SavedPracticeSession, slot: SavedPracticeSession) => archiveCovers(archive, slot)
  || (isArchiveIdOf(archive.sessionId, slot) && drawingSignature({ ...archive, sessionId: slot.sessionId }) === drawingSignature(slot))

/**
 * An older app's Draw again, which kept no record, that stopped between its archive and emptying the slot. All three have
 * to agree: the archive has this exact revision's ID, it has everything in the slot, and the step was already reset. Anything
 * less is left alone: an archive that can't be read never justifies removing, or holding back, the readable copy.
 */
async function readOlderRestartArchiveInQueue(drawing: SavedPracticeSession) {
  // Its own ID first. An older app can have spelled the same times another way.
  const ids = new Set([lessonArchiveId(drawing), ...(await previousWorkStorage.listSessionIdsInQueue()).filter((id) => isArchiveIdOf(id, drawing))])
  for (const id of ids) {
    const archive = await previousWorkStorage.readSessionInQueue(id).catch((error: unknown) => {
      if (isRecordReadError(error)) return null
      throw error
    })
    if (archive && isArchiveOf(archive, drawing)) return archive
  }
  return null
}

/**
 * The archives of the attempt `drawing` belongs to. They may have been colored since. `whole` is the newest one that has
 * everything `drawing` has. `exists`: there is one, or a file that couldn't be read for now may be one.
 */
async function readAttemptArchivesInQueue(lesson: LessonId, drawing: SavedPracticeSession) {
  let whole: SavedPracticeSession | null = null
  let exists = false
  for (const id of await previousWorkStorage.listSessionIdsInQueue()) {
    const parts = lessonArchiveParts(id)
    if (parts?.lesson.id !== lesson.id || parts.createdAt !== drawing.createdAt) continue
    const archive = await previousWorkStorage.readSessionInQueue(id).catch((error: unknown) => {
      if (!isRecordReadError(error)) throw error
      exists ||= !isUnreadableDrawingRecordError(error)
      return null
    })
    if (!archive || !isSameDrawingHere(archive, drawing)) continue
    exists = true
    if (archiveCovers(archive, drawing) && (!whole || Date.parse(archive.updatedAt) > Date.parse(whole.updatedAt))) whole = archive
  }
  return { whole, exists }
}

/**
 * One rule for Learn and Draw again: a slot holding an ended attempt with a visible archive at a later step, or a
 * damaged record file falling back to an older row with no covering archive, is unreadable and must not be opened or
 * re-archived. A healthy restored slot without a covering archive is allowed.
 */
async function inspectEndedSlotInQueue(
  lesson: LessonId,
  drawing: SavedPracticeSession,
  step: number | undefined,
  record: LessonAttemptRecord | undefined,
) {
  const damaged = await previousWorkStorage.isRecordFileDamagedInQueue?.(drawing.sessionId) ?? false
  if (endedInRecord(record, drawing)) {
    const { whole, exists } = await readAttemptArchivesInQueue(lesson, drawing)
    // The newer attempt got past its first step, so its drawing was here. This older one only shows because that can't
    // be read: opening it as the lesson would put the new attempt's step on the old picture.
    if (exists && step) throw new UnreadableDrawingRecordError('The lesson’s current drawing can’t be read')
    const archive = step ? null : whole
    if (!archive && damaged) throw new UnreadableDrawingRecordError('The lesson’s current drawing can’t be read')
    return { archive, damaged }
  }
  return { archive: null as SavedPracticeSession | null, damaged }
}

/** Inside both queues, with the slot's `drawing` read in this same turn. See `readLessonAttempt`. */
async function settleLessonAttemptInQueue(lesson: LessonId, drawing: SavedPracticeSession | null) {
  const stored = await readLessonProgressInQueue()
  const saved = settleUnfinishedLesson(stored, lesson.id, drawing)
  const { step, record } = lessonPlace(saved, lesson.id)
  let archive: SavedPracticeSession | null = null
  if (drawing) {
    const inspected = await inspectEndedSlotInQueue(lesson, drawing, step, record)
    archive = inspected.archive
    if (!archive && drawing.lessonFinished && !record && step === 0) archive = await readOlderRestartArchiveInQueue(drawing)
    if (!archive && inspected.damaged) throw new UnreadableDrawingRecordError('The lesson’s current drawing can’t be read')
  }
  const progress = drawing?.lessonFinished ? recordLessonCompletion(saved, lesson) : saved
  if (progress !== saved) await writeLessonProgressInQueue(progress)
  // Settling alone can wait: it comes out the same at the next read, and a full device can still open the lesson.
  // Not when the slot is emptied next: without the reset, the lesson would reopen blank at a later step.
  else if (saved !== stored) await writeLessonProgressInQueue(saved).catch((error: unknown) => { if (archive) throw error })
  if (!drawing || !archive) return { drawing, progress, archive: null }
  await previousWorkStorage.deleteSessionInQueue(drawing.sessionId, drawing)
  await clearUnfinishedInQueue(lesson)
  return { drawing: null, progress, archive }
}

/**
 * What a lesson opens with, read in one turn so the drawing and the step belong to the same attempt. It settles what
 * an interrupted action left: a finished drawing is returned only once its completion is recorded, and an interrupted
 * Draw again is finished, leaving `drawing` null and the one `archive`. A failure rejects, so the caller can retry.
 */
export function readLessonAttempt(lesson: LessonId) {
  return queueSettingsOperation(async () => settleLessonAttemptInQueue(lesson, await previousWorkStorage.readSessionInQueue(lessonSessionId(lesson))))
}

/**
 * My drawings shows one tile for a finished picture whose Draw again was interrupted: the restart is finished here, so
 * the slot is gone. If that fails for now, the slot's tile is still left out. Opening or deleting the archive
 * settles it first, so nothing the child does to the remaining tile can hide the restart from the lesson.
 */
export async function settleInterruptedRestarts(sessions: SavedPracticeSession[]) {
  const over = new Set<string>()
  for (const slot of sessions) {
    const lesson = lessonForSession(slot.sessionId)
    if (!lesson || !sessions.some((archive) => isArchiveOf(archive, slot))) continue
    // A damaged drawing whose old copy shows through keeps its tile: deleting it there is what gets the lesson going again.
    const left = await readLessonAttempt(lesson).then(({ drawing }) => drawing !== null, isUnreadableDrawingRecordError)
    if (!left) over.add(slot.sessionId)
  }
  return over.size ? sessions.filter(({ sessionId }) => !over.has(sessionId)) : sessions
}

/** Whether a Draw again may still have to empty the slot of the drawing `archive` was made from. Doesn't read the slot. */
async function mayAwaitArchiveInQueue(lesson: LessonId, archive: SavedPracticeSession) {
  const progress = await readLessonProgressInQueue()
  const { step, record } = lessonPlace(progress, lesson.id)
  const unfinished = progress.unfinishedLessons?.[lesson.id]
  if (unfinished?.action === 'restart' && unfinished.drawing === archive.createdAt) return true
  return !record && step === 0 // An older app's Draw again left no record, only its archive and the first step.
}

/**
 * Finishes the interrupted Draw again that left `archive`, before the archive is edited or removed and the evidence
 * goes with it. Anything else is left alone. Call only from a turn of the library queue that holds no other queue: it
 * waits for the preferences queue itself, so it must not be called from inside that one.
 */
export async function settleArchivedRestartFromLibraryQueue(archive: SavedPracticeSession) {
  const lesson = lessonArchiveParts(archive.sessionId)?.lesson // An older app can have colored it since.
  if (!lesson) return
  let slot: SavedPracticeSession | null
  try { slot = await previousWorkStorage.readSessionInQueue(lessonSessionId(lesson)) } catch (error) {
    if (!isRecordReadError(error)) throw error
    if (isUnreadableDrawingRecordError(error)) return // Nothing proves what it holds, and the archive is no less whole.
    // The slot can't be read for now. Only a restart that still needs this archive has to wait for it.
    if (await queueDrawingPreferencesOperation(() => mayAwaitArchiveInQueue(lesson, archive))) throw error
    return
  }
  if (!slot || !isArchiveOf(archive, slot)) return
  await queueDrawingPreferencesOperation(() => settleLessonAttemptInQueue(lesson, slot)).catch((error: unknown) => {
    // The drawing of a later attempt is damaged and this one's old copy shows through: no Draw again waits for the archive.
    if (!isUnreadableDrawingRecordError(error)) throw error
  })
}

/**
 * The drawing behind a tile, ready to edit. After an interrupted Draw again the finished picture lives on in its
 * archive, so that is what either of its tiles opens. A failure rejects, so the caller can retry.
 */
export async function readDrawingToOpen(sessionId: string) {
  const lesson = lessonForSession(sessionId)
  if (lesson) {
    const { drawing, archive } = await readLessonAttempt(lesson)
    return drawing ?? archive
  }
  return previousWorkStorage.queuePreviousWorkWrite(async () => {
    const drawing = await previousWorkStorage.readSessionInQueue(sessionId)
    if (drawing) await settleArchivedRestartFromLibraryQueue(drawing)
    return drawing
  })
}

/**
 * My drawings' Delete for a lesson's active drawing. Its step goes first: a stop in between leaves the whole drawing at
 * the first step, never a blank page at a later one. If the drawing can't be removed, its step comes back with it: at
 * once, or if that write fails or the app stops, when the lesson is next read (`settleUnfinishedLesson`).
 * What the lesson knows about earlier attempts stays: it holds no art, and without it an old backup could bring a
 * replaced picture back as the lesson. The deleted attempt's own ID and origin go, so the next drawing can't be taken for
 * it. A full device can still delete: with no step to reset, a write that fails doesn't stop it. False: `isCurrent` ended
 * it before anything changed.
 *
 * Call only from a turn of the library queue that holds no other queue (`deleteDrawing`): it waits for the
 * preferences queue itself, so it must not be called from inside that one.
 */
export function deleteLessonDrawingFromLibraryQueue(lesson: LessonId, drawing: SavedPracticeSession, isCurrent: OperationGuard) {
  const id = lessonSessionId(lesson)
  return queueDrawingPreferencesOperation(async () => {
    const stored = await readLessonProgressInQueue()
    if (!isCurrent()) return false
    const progress = settleUnfinishedLesson(stored, lesson.id, drawing)
    const { record } = lessonPlace(progress, lesson.id)
    const next = record && deleteLessonAttempt(record, drawing)
    const reset = endLessonAttempt(progress, lesson, drawing)
    const ended = next ? withLessonRecord(reset, lesson.id, next) : reset
    // Compared with what is on disk: after an earlier Delete that failed, trying again needs no room for another write.
    const resets = (stored.stepByLessonId[lesson.id] ?? 0) !== 0 || ended.completedLessonIds !== progress.completedLessonIds
    const changes = resets || next !== record
    if (changes) {
      // One write: the reset, and what to give back if the drawing stays. A Draw again still waiting to empty the slot
      // keeps its own mark: it is what's left to do if this fails.
      const marked = progress.unfinishedLessons?.[lesson.id] ? ended
        : withUnfinishedLesson(ended, lesson.id, { action: 'delete', drawing: drawing.createdAt, before: lessonPlace(progress, lesson.id) })
      // Checked until the step is written. From then on the drawing goes too, so the two never disagree.
      let writing = false
      const written = await writeLessonProgressInQueue(marked, () => writing ||= isCurrent()).catch((error: unknown) => {
        if (resets) throw error
        return isCurrent() // Only the ID and origin are left over. A restore tells the drawings apart without them.
      })
      if (!written) return false
    }
    try {
      await previousWorkStorage.deleteSessionInQueue(id, drawing)
    } catch (error) {
      if (changes && await previousWorkStorage.readSessionInQueue(id).catch(() => null)) await writeLessonProgressInQueue(progress).catch(() => undefined)
      throw error
    }
    await clearUnfinishedInQueue(lesson)
    return true
  })
}

/**
 * For a lesson action: current while no Delete all was requested since it began and `available` (the player still
 * owns it) holds. A Delete all confirmed earlier and finished by this action's own turn doesn't revoke it.
 */
export function lessonProgressGuard(available: OperationGuard): OperationGuard {
  return operationGuard(libraryClearCount(), libraryClearCount, available)
}

/**
 * Waits its turn with every other setting, after any unfinished Delete all, and reads progress fresh inside it.
 * The step belongs to the drawing `lease` knows: if Delete, Draw again or a restore took the slot since that drawing
 * was saved, nothing is written and the status says so. `isCurrent` is checked in the queued turn and after every
 * read: an obsolete action writes nothing (`revoked`). One that became obsolete while its write was already with storage
 * reports `committed`: the step is saved, but the player may not move on. Only `current` allows that.
 */
export function saveLessonProgress(
  lesson: DrawingLesson, step: number, finished: boolean, lease: DrawingLease, isCurrent: OperationGuard,
): Promise<LeaseStatus | 'revoked' | 'committed'> {
  return queueSettingsOperation(async () => {
    if (!isCurrent()) return 'revoked'
    const { status, committed } = await previousWorkStorage.checkLeaseInQueue(lease)
    if (!isCurrent()) return 'revoked'
    if (status !== 'current') return status
    const stored = await readLessonProgressInQueue()
    if (!isCurrent()) return 'revoked'
    // The child went on with what the lesson holds now, at the step saved here, so nothing is unfinished any more.
    let progress = withUnfinishedLesson(settleUnfinishedLesson(stored, lesson.id, committed), lesson.id)
    const record = progress.lessonAttempts?.byLessonId[lesson.id]
    // A Draw again that failed left this drawing in the lesson, and the child went on with it.
    if (committed && record) progress = withLessonRecord(progress, lesson.id, continueLessonAttempt(record, committed))
    let writing = false
    const current = await writeLessonProgressInQueue(recordLessonProgress(progress, lesson, step, finished), () => {
      const still = isCurrent()
      writing ||= still // The first check comes right before the write.
      return still
    })
    if (current) return 'current'
    return writing ? 'committed' : 'revoked'
  })
}

/**
 * Draw again. Acts only on the lesson drawing this player knows: one replaced by a restore or another screen, or
 * deleted, is left alone and reported (`changed`, `deleted`) instead of being archived or reset.
 */
export function restartSavedLesson(lesson: DrawingLesson, lease: DrawingLease, available: OperationGuard): Promise<LeaseStatus | 'revoked'> {
  const isCurrent = lessonProgressGuard(available)
  const resetProgress = async (drawing: SavedPracticeSession | null) => {
    const progress = settleUnfinishedLesson(await readLessonProgressInQueue(), lesson.id, drawing)
    // One write: the first step, which attempt it belongs to and replaces, and that the slot still has to be emptied.
    const record = startLessonAttempt(progress.lessonAttempts?.byLessonId[lesson.id], drawing)
    const reset = withUnfinishedLesson(endLessonAttempt(progress, lesson, drawing), lesson.id, drawing ? { action: 'restart', drawing: drawing.createdAt } : undefined)
    if (isCurrent()) await writeLessonProgressInQueue(withLessonRecord(reset, lesson.id, record), isCurrent)
  }
  // Keep the finished picture in My drawings before resetting the reusable
  // lesson slot. A retry uses the same archive ID if the app stops mid-reset.
  return previousWorkStorage.queuePreviousWorkWrite(() => queueDrawingPreferencesOperation(async () => {
    if (!isCurrent()) return 'revoked'
    const { status, committed } = await previousWorkStorage.checkLeaseInQueue(lease)
    if (!isCurrent()) return 'revoked'
    if (status !== 'current') return status
    // Nothing readable to archive from a slot this player had saved: leave it for repair rather than lose it.
    if (!committed && lease.base !== null) return 'revoked'
    if (committed) {
      const stored = await readLessonProgressInQueue()
      if (!isCurrent()) return 'revoked'
      const progress = settleUnfinishedLesson(stored, lesson.id, committed)
      const { step, record } = lessonPlace(progress, lesson.id)
      const { archive: existingArchive, damaged } = await inspectEndedSlotInQueue(lesson, committed, step, record)
      if (!isCurrent()) return 'revoked'
      if (!existingArchive && damaged) throw new UnreadableDrawingRecordError('The lesson’s current drawing can’t be read')
      if (existingArchive) {
        if (progress !== stored) await writeLessonProgressInQueue(progress, isCurrent)
        if (!isCurrent()) return 'revoked'
        await previousWorkStorage.deleteSessionInQueue(committed.sessionId, committed)
        leaseAfterOwnRemoval(lease)
        await clearUnfinishedInQueue(lesson)
      } else {
        const deletedIds = await previousWorkStorage.listRecentlyDeletedIdsInQueue?.() ?? new Set<string>()
        if (!isCurrent()) return 'revoked'
        if (!await preserveLessonDrawing(previousWorkStorage, committed, isCurrent, () => resetProgress(committed), (id) => deletedIds.has(id))) return 'revoked'
        leaseAfterOwnRemoval(lease) // The drawing is gone, whether or not this player still owns the lesson.
        await clearUnfinishedInQueue(lesson)
      }
    } else {
      await resetProgress(null)
      if (!isCurrent()) return 'revoked'
      leaseAfterOwnRemoval(lease)
    }
    return isCurrent() ? 'current' : 'revoked'
  }))
}

export async function readLessonMuted() {
  return await readLocalSetting(lessonMutedKey) === '1'
}

export function saveLessonMuted(muted: boolean) {
  return writeLocalSetting(lessonMutedKey, () => muted ? '1' : '0', () => true)
}
