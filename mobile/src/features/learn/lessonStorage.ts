import type { DrawingLesson, DrawingLessonMetadata } from '../../../../shared/lessons/drawingLessons'
import { operationGuard } from '../../../practiceOperations'
import type { OperationGuard } from '../../../practiceOperations'
import type { SavedPracticeSession } from '../../../practiceStorageModel'
import {
  continueLessonAttempt, deleteLessonAttempt, endedInRecord, isSameLessonDrawing, lessonArchiveParts, parseLessonProgress, startLessonAttempt, withLessonRecord,
} from '../../data/lessonAttempts'
import type { LessonProgress } from '../../data/lessonAttempts'
import { drawingSignature, isUnreadableDrawingRecordError, leaseAfterOwnRemoval, libraryClearCount, UnreadableDrawingRecordError } from '../../data/previousWork'
import type { DrawingLease, LeaseStatus } from '../../data/previousWork'
import {
  previousWorkStorage, queueDrawingPreferencesOperation, queueSettingsOperation, readLocalSetting, readLocalSettingInQueue, writeLocalSetting,
  writeLocalSettingInQueue,
} from '../../data/nativeStorage'
import { learningProgressKey, lessonMutedKey } from '../../data/storageKeys'
import {
  endLessonAttempt, lessonArchiveId, lessonForArchive, lessonForSession, lessonSessionId, preserveLessonDrawing, recordLessonCompletion, recordLessonProgress,
} from './lessonPractice'

type LessonId = Pick<DrawingLessonMetadata, 'id'>

/** Inside a queue. Like every setting, progress is neither read nor written while a Delete all is unfinished. */
async function readLessonProgressInQueue() {
  return parseLessonProgress(await readLocalSettingInQueue(learningProgressKey))
}

function writeLessonProgressInQueue(progress: LessonProgress, isCurrent: OperationGuard = () => true) {
  return writeLocalSettingInQueue(learningProgressKey, JSON.stringify(progress), isCurrent)
}

const isArchiveOf = (archive: SavedPracticeSession, slot: SavedPracticeSession) =>
  archive.sessionId === lessonArchiveId(slot) && drawingSignature({ ...archive, sessionId: slot.sessionId }) === drawingSignature(slot)

/**
 * A Draw again that stopped between its archive and emptying the slot. All three have to agree: the archive has this
 * exact revision's ID, its content is the slot's, and the step was already reset. Anything less is left alone.
 */
async function finishInterruptedRestartInQueue(drawing: SavedPracticeSession) {
  let archive: SavedPracticeSession | null
  try { archive = await previousWorkStorage.readSessionInQueue(lessonArchiveId(drawing)) } catch (error) {
    if (!isUnreadableDrawingRecordError(error)) throw error
    return null // An archive nobody can read never justifies removing the readable copy.
  }
  if (!archive || !isArchiveOf(archive, drawing)) return null
  await previousWorkStorage.deleteSessionInQueue(drawing.sessionId, drawing)
  return archive
}

/** The newest readable archive of the attempt `drawing` belongs to. It may have been colored since. */
async function readAttemptArchiveInQueue(lesson: LessonId, drawing: SavedPracticeSession) {
  let newest: SavedPracticeSession | null = null
  for (const id of await previousWorkStorage.listSessionIdsInQueue()) {
    const parts = lessonArchiveParts(id)
    if (parts?.lesson.id !== lesson.id || parts.createdAt !== drawing.createdAt) continue
    const archive = await previousWorkStorage.readSessionInQueue(id).catch((error: unknown) => {
      if (isUnreadableDrawingRecordError(error)) return null
      throw error
    })
    if (archive && isSameLessonDrawing(archive, drawing) && (!newest || Date.parse(archive.updatedAt) > Date.parse(newest.updatedAt))) newest = archive
  }
  return newest
}

/** Inside both queues, with the slot's `drawing` read in this same turn. See `readLessonAttempt`. */
async function settleLessonAttemptInQueue(lesson: LessonId, drawing: SavedPracticeSession | null) {
  const saved = await readLessonProgressInQueue()
  if (drawing && endedInRecord(saved.lessonAttempts?.byLessonId[lesson.id], drawing)) {
    const archive = await readAttemptArchiveInQueue(lesson, drawing)
    // The newer attempt got past its first step, so its drawing was here. This older one only shows because that can't
    // be read: opening it as the lesson would put the new attempt's step on the old picture.
    if (archive && saved.stepByLessonId[lesson.id]) throw new UnreadableDrawingRecordError('The lesson’s current drawing can’t be read')
    if (archive) {
      const progress = drawing.lessonFinished ? recordLessonCompletion(saved, lesson) : saved
      if (progress !== saved) await writeLessonProgressInQueue(progress)
      await previousWorkStorage.deleteSessionInQueue(drawing.sessionId, drawing)
      return { drawing: null, progress, archive }
    }
  }
  if (!drawing?.lessonFinished) return { drawing, progress: saved, archive: null }
  const progress = recordLessonCompletion(saved, lesson)
  if (progress !== saved) await writeLessonProgressInQueue(progress)
  const archive = progress.stepByLessonId[lesson.id] === 0 ? await finishInterruptedRestartInQueue(drawing) : null
  return { drawing: archive ? null : drawing, progress, archive }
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
 * the slot is gone. If that fails for now, the slot's identical tile is still left out. Opening or deleting the archive
 * settles it first, so nothing the child does to the remaining tile can hide the restart from the lesson.
 */
export async function settleInterruptedRestarts(sessions: SavedPracticeSession[]) {
  const byId = new Map(sessions.map((session) => [session.sessionId, session]))
  const over = new Set<string>()
  for (const slot of sessions) {
    const lesson = slot.lessonFinished && lessonForSession(slot.sessionId)
    const archive = lesson && byId.get(lessonArchiveId(slot))
    if (!lesson || !archive || !isArchiveOf(archive, slot)) continue
    const left = await readLessonAttempt(lesson).then(({ drawing }) => drawing !== null, () => false)
    if (!left) over.add(slot.sessionId)
  }
  return over.size ? sessions.filter(({ sessionId }) => !over.has(sessionId)) : sessions
}

/**
 * Finishes the interrupted Draw again that left `archive`, before the archive is edited or removed and the evidence
 * goes with it. Anything else is left alone. Call only from a turn of the library queue that holds no other queue: it
 * waits for the preferences queue itself, so it must not be called from inside that one.
 */
export async function settleArchivedRestartFromLibraryQueue(archive: SavedPracticeSession) {
  const lesson = lessonForArchive(archive)
  if (!lesson) return
  let slot: SavedPracticeSession | null
  try { slot = await previousWorkStorage.readSessionInQueue(lessonSessionId(lesson)) } catch (error) {
    if (!isUnreadableDrawingRecordError(error)) throw error
    return // Nothing proves what an unreadable slot holds, and it doesn't make the archive any less whole.
  }
  if (!slot?.lessonFinished || !isArchiveOf(archive, slot)) return
  await queueDrawingPreferencesOperation(() => settleLessonAttemptInQueue(lesson, slot))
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
 * the first step, never a blank page at a later one. If the drawing can't be removed, its step comes back with it.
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
    const progress = await readLessonProgressInQueue()
    if (!isCurrent()) return false
    const record = progress.lessonAttempts?.byLessonId[lesson.id]
    const next = record && deleteLessonAttempt(record, drawing)
    const reset = endLessonAttempt(progress, lesson, drawing)
    const ended = next ? withLessonRecord(reset, lesson.id, next) : reset
    const resets = (progress.stepByLessonId[lesson.id] ?? 0) !== 0 || ended.completedLessonIds !== progress.completedLessonIds
    const changes = resets || next !== record
    if (changes) {
      // Checked until the step is written. From then on the drawing goes too, so the two never disagree.
      let writing = false
      const written = await writeLessonProgressInQueue(ended, () => writing ||= isCurrent()).catch((error: unknown) => {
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
 * read: an obsolete action writes nothing (`revoked`).
 */
export function saveLessonProgress(
  lesson: DrawingLesson, step: number, finished: boolean, lease: DrawingLease, isCurrent: OperationGuard,
): Promise<LeaseStatus | 'revoked'> {
  return queueSettingsOperation(async () => {
    if (!isCurrent()) return 'revoked'
    const { status, committed } = await previousWorkStorage.checkLeaseInQueue(lease)
    if (!isCurrent()) return 'revoked'
    if (status !== 'current') return status
    let progress = await readLessonProgressInQueue()
    if (!isCurrent()) return 'revoked'
    const record = progress.lessonAttempts?.byLessonId[lesson.id]
    // A Draw again that failed left this drawing in the lesson, and the child went on with it.
    if (committed && record) progress = withLessonRecord(progress, lesson.id, continueLessonAttempt(record, committed))
    return await writeLessonProgressInQueue(recordLessonProgress(progress, lesson, step, finished), isCurrent) ? 'current' : 'revoked'
  })
}

/**
 * Draw again. Acts only on the lesson drawing this player knows: one replaced by a restore or another screen, or
 * deleted, is left alone and reported (`changed`, `deleted`) instead of being archived or reset.
 */
export function restartSavedLesson(lesson: DrawingLesson, lease: DrawingLease, available: OperationGuard): Promise<LeaseStatus | 'revoked'> {
  const isCurrent = lessonProgressGuard(available)
  const resetProgress = async (drawing: SavedPracticeSession | null) => {
    const progress = await readLessonProgressInQueue()
    // One write: the first step, and which attempt it belongs to and replaces.
    const record = startLessonAttempt(progress.lessonAttempts?.byLessonId[lesson.id], drawing)
    if (isCurrent()) await writeLessonProgressInQueue(withLessonRecord(endLessonAttempt(progress, lesson, drawing), lesson.id, record), isCurrent)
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
      if (!await preserveLessonDrawing(previousWorkStorage, committed, isCurrent, () => resetProgress(committed))) return 'revoked'
    } else {
      await resetProgress(null)
      if (!isCurrent()) return 'revoked'
    }
    leaseAfterOwnRemoval(lease)
    return 'current'
  }))
}

export async function readLessonMuted() {
  return await readLocalSetting(lessonMutedKey) === '1'
}

export function saveLessonMuted(muted: boolean) {
  return writeLocalSetting(lessonMutedKey, () => muted ? '1' : '0', () => true)
}
