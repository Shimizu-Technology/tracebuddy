import type { LearningProgress } from '../../../../shared/lessons'
import type { DrawingLesson, DrawingLessonMetadata } from '../../../../shared/lessons/drawingLessons'
import { operationGuard } from '../../../practiceOperations'
import type { OperationGuard } from '../../../practiceOperations'
import type { SavedPracticeSession } from '../../../practiceStorageModel'
import { parseLearningProgress } from '../../data/localSettings'
import { drawingSignature, isUnreadableDrawingRecordError, leaseAfterOwnRemoval, libraryClearCount } from '../../data/previousWork'
import type { DrawingLease, LeaseStatus } from '../../data/previousWork'
import {
  previousWorkStorage, queueDrawingPreferencesOperation, queueSettingsOperation, readLocalSetting, readLocalSettingInQueue, writeLocalSetting,
  writeLocalSettingInQueue,
} from '../../data/nativeStorage'
import { learningProgressKey, lessonMutedKey } from '../../data/storageKeys'
import { endLessonAttempt, lessonArchiveId, lessonSessionId, preserveLessonDrawing, recordLessonCompletion, recordLessonProgress } from './lessonPractice'

type LessonId = Pick<DrawingLessonMetadata, 'id'>

/** Inside a queue. Like every setting, progress is neither read nor written while a Delete all is unfinished. */
async function readLessonProgressInQueue() {
  return parseLearningProgress(await readLocalSettingInQueue(learningProgressKey))
}

function writeLessonProgressInQueue(progress: LearningProgress, isCurrent: OperationGuard = () => true) {
  return writeLocalSettingInQueue(learningProgressKey, JSON.stringify(progress), isCurrent)
}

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
  if (!archive || drawingSignature({ ...archive, sessionId: drawing.sessionId }) !== drawingSignature(drawing)) return null
  await previousWorkStorage.deleteSessionInQueue(drawing.sessionId, drawing)
  return archive
}

/**
 * What a lesson opens with, read in one turn so the drawing and the step belong to the same attempt. It settles what
 * an interrupted action left: a finished drawing is returned only once its completion is recorded, and an interrupted
 * Draw again is finished, leaving `drawing` null and the one `archive`. A failure rejects, so the caller can retry.
 */
export function readLessonAttempt(lesson: LessonId) {
  return queueSettingsOperation(async () => {
    const drawing = await previousWorkStorage.readSessionInQueue(lessonSessionId(lesson))
    const saved = await readLessonProgressInQueue()
    if (!drawing?.lessonFinished) return { drawing, progress: saved, archive: null }
    const progress = recordLessonCompletion(saved, lesson)
    if (progress !== saved) await writeLessonProgressInQueue(progress)
    const archive = progress.stepByLessonId[lesson.id] === 0 ? await finishInterruptedRestartInQueue(drawing) : null
    return { drawing: archive ? null : drawing, progress, archive }
  })
}

/**
 * My drawings' Delete for a lesson's active drawing, inside the library queue. Its step goes first: a stop in between
 * leaves the whole drawing at the first step, never a blank page at a later one. If the drawing can't be removed, its
 * step comes back with it.
 */
export function deleteLessonDrawingInQueue(lesson: LessonId, drawing: SavedPracticeSession | null) {
  const id = lessonSessionId(lesson)
  return queueDrawingPreferencesOperation(async () => {
    const progress = await readLessonProgressInQueue()
    await writeLessonProgressInQueue(endLessonAttempt(progress, lesson, drawing))
    try {
      await previousWorkStorage.deleteSessionInQueue(id, drawing)
    } catch (error) {
      if (await previousWorkStorage.readSessionInQueue(id).catch(() => null)) await writeLessonProgressInQueue(progress).catch(() => undefined)
      throw error
    }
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
    const { status } = await previousWorkStorage.checkLeaseInQueue(lease)
    if (!isCurrent()) return 'revoked'
    if (status !== 'current') return status
    const progress = await readLessonProgressInQueue()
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
    await writeLessonProgressInQueue(endLessonAttempt(await readLessonProgressInQueue(), lesson, drawing), isCurrent)
  }
  // Keep the finished picture in My drawings before resetting the reusable
  // lesson slot. A retry uses the same archive ID if the app stops mid-reset.
  return previousWorkStorage.queuePreviousWorkWrite(() => queueDrawingPreferencesOperation(async () => {
    if (!isCurrent()) return 'revoked'
    const { status, committed } = await previousWorkStorage.checkLeaseInQueue(lease)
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
