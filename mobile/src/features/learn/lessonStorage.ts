import type { DrawingLesson } from '../../../../shared/lessons/drawingLessons'
import type { OperationGuard } from '../../../practiceOperations'
import { parseLearningProgress } from '../../data/localSettings'
import { leaseAfterOwnRemoval } from '../../data/previousWork'
import type { DrawingLease, LeaseStatus } from '../../data/previousWork'
import {
  previousWorkStorage, queueDrawingPreferencesOperation, queueSettingsOperation, readLocalSetting, readLocalSettingInQueue, writeLocalSetting,
  writeLocalSettingInQueue,
} from '../../data/nativeStorage'
import { learningProgressKey, lessonMutedKey } from '../../data/storageKeys'
import { preserveLessonDrawing, recordLessonProgress } from './lessonPractice'

export async function readLessonProgress() {
  return parseLearningProgress(await readLocalSetting(learningProgressKey))
}

/** Inside a queue. Like every setting, progress is neither read nor written while a Delete all is unfinished. */
async function readLessonProgressInQueue() {
  return parseLearningProgress(await readLocalSettingInQueue(learningProgressKey))
}

/** Waits its turn with every other setting, after any unfinished Delete all, and reads progress fresh inside it. */
export function saveLessonProgress(lesson: DrawingLesson, step: number, finished = false) {
  return queueSettingsOperation(async () => {
    const progress = await readLessonProgressInQueue()
    await writeLocalSettingInQueue(learningProgressKey, JSON.stringify(recordLessonProgress(progress, lesson, step, finished)))
  })
}

/**
 * Draw again. Acts only on the lesson drawing this player knows: one replaced by a restore or another screen, or
 * deleted, is left alone and reported (`changed`, `deleted`) instead of being archived or reset.
 */
export function restartSavedLesson(lesson: DrawingLesson, lease: DrawingLease, isCurrent: OperationGuard): Promise<LeaseStatus | 'revoked'> {
  const resetProgress = async () => {
    const progress = await readLessonProgressInQueue()
    await writeLocalSettingInQueue(learningProgressKey, JSON.stringify(recordLessonProgress(progress, lesson, 0)))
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
      if (!await preserveLessonDrawing(previousWorkStorage, committed, isCurrent, resetProgress)) return 'revoked'
    } else {
      await resetProgress()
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
