// One lesson's restore, committed as a whole: its archives, its active drawing and the step that goes with it. The change
// is staged in the library journal first, so a stop or a full device at any write finishes on the next read instead of
// leaving one attempt's drawing at another attempt's step. previousWork.ts runs it inside the library queue.
import type { SavedPracticeSession } from '../../practiceStorageModel'
import {
  lessonArchiveParts, lessonPlace, parseLessonAttemptRecord, parseLessonProgress, sameLessonPlace, withLessonPlace,
} from './lessonAttempts'
import type { LessonPlace } from './lessonAttempts'
import { digestReplayPayload, LibraryReplayRepairError } from './libraryReplay'
import type { LibraryReplayIntent } from './libraryReplay'
import { isUnreadableDrawingRecordError } from './previousWorkRecord'
import { learningProgressKey } from './storageKeys'

export const lessonRestoreOperationPrefix = 'lesson-restore'

/** What the plan read at an ID: nothing, bytes nobody can read, or the digest of a drawing. */
export type LessonRecordState = string | null
export const unreadableLessonRecord = 'unreadable'

export type LessonChange = {
  kind: 'lesson-restore'
  lessonId: string
  /** Archives first, then the slot, so the drawing leaving the slot is always somewhere. A null session empties it. */
  records: { sessionId: string; before: LessonRecordState; session: SavedPracticeSession | null }[]
  progress: { before: LessonPlace; after: LessonPlace; completed: boolean }
}

export const lessonSlotId = (lessonId: string) => `lesson:${lessonId}`
export const isLessonRecordId = (id: string, lessonId: string) => id === lessonSlotId(lessonId) || lessonArchiveParts(id)?.lesson.id === lessonId

export function createLessonRestoreReplay(deps: {
  storage: { getItem: (key: string) => Promise<string | null>; setItem: (key: string, value: string) => Promise<void> }
  normalize: (value: unknown) => SavedPracticeSession | null
  signature: (session: SavedPracticeSession) => string
  readRecord: (id: string) => Promise<SavedPracticeSession | null>
  writeVerified: (session: SavedPracticeSession) => Promise<void>
  removeRecordVerified: (id: string) => Promise<void>
  /** Keeps a drawing this replay may no longer publish. */
  retain: (operationId: string, label: string, session: SavedPracticeSession) => Promise<void>
}) {
  const digest = (session: SavedPracticeSession | null) => session && digestReplayPayload(deps.signature(session))

  async function readState(id: string): Promise<LessonRecordState> {
    try { return digest(await deps.readRecord(id)) } catch (error) {
      if (isUnreadableDrawingRecordError(error)) return unreadableLessonRecord
      throw error
    }
  }

  function parse(intent: LibraryReplayIntent, raw: string): LessonChange {
    const place = (value: LessonPlace | undefined): LessonPlace => {
      const record = value?.record === undefined ? undefined : parseLessonAttemptRecord(value.record)
      if (!value || record === null || (value.step !== undefined && !Number.isInteger(value.step))) throw new Error('Invalid lesson place')
      return { ...(value.step === undefined ? {} : { step: value.step }), ...(record ? { record } : {}) }
    }
    try {
      const { kind, lessonId, records, progress } = JSON.parse(raw) as LessonChange
      if (kind !== 'lesson-restore' || typeof lessonId !== 'string' || !Array.isArray(records)) throw new Error('Invalid lesson restore')
      return {
        kind, lessonId,
        records: records.map(({ sessionId, before, session: value }) => {
          const session = value === null ? null : deps.normalize(value)
          if (!isLessonRecordId(sessionId, lessonId) || !intent.targetSessionIds.includes(sessionId)
            || (before !== null && typeof before !== 'string') || (value !== null && session?.sessionId !== sessionId)) throw new Error('Invalid lesson record')
          return { sessionId, before, session }
        }),
        progress: { before: place(progress.before), after: place(progress.after), completed: progress.completed === true },
      }
    } catch {
      throw new LibraryReplayRepairError('corrupt-staged-input', `Staged lesson restore is unreadable for ${intent.operationId}`, intent.operationId, intent.targetSessionIds)
    }
  }

  async function writeProgress({ lessonId, progress: { after, completed } }: LessonChange) {
    const progress = parseLessonProgress(await deps.storage.getItem(learningProgressKey))
    const history = progress.completedLessonIds
    const next = withLessonPlace({
      ...progress, completedLessonIds: completed && !history.includes(lessonId) ? [...history, lessonId] : history,
    }, lessonId, after)
    const value = JSON.stringify(next)
    await deps.storage.setItem(learningProgressKey, value)
    if (await deps.storage.getItem(learningProgressKey) !== value) throw new Error(`Lesson progress for ${lessonId} failed readback verification`)
  }

  /**
   * Every write is checked against what the plan read, so running it again repeats nothing. If an older app changed the
   * lesson in between, the active drawing and its step stay as they are now: only new archives are added, and the
   * backup's active drawing is kept for repair.
   */
  async function execute(operationId: string, change: LessonChange) {
    const { lessonId, records, progress } = change
    const here = lessonPlace(parseLessonProgress(await deps.storage.getItem(learningProgressKey)), lessonId)
    const placed = sameLessonPlace(here, progress.after)
    const states = await Promise.all(records.map(async (record) => {
      const state = await readState(record.sessionId)
      if (state === digest(record.session)) return 'done'
      // Replacing a drawing removes the old one first, so nothing there is also this replay's own work.
      return state === record.before || (state === null && record.session) ? 'todo' : 'changed'
    }))
    const changed = states.includes('changed') || (!placed && !sameLessonPlace(here, progress.before))
    const slotId = lessonSlotId(lessonId)
    for (const [index, { sessionId, before, session }] of records.entries()) {
      if (states[index] === 'done') continue
      if (changed && (sessionId === slotId || states[index] === 'changed')) {
        if (session) await deps.retain(operationId, 'restored', session)
        continue
      }
      // An older copy of another attempt must never show through under the new drawing.
      if (sessionId === slotId && before !== null) await deps.removeRecordVerified(sessionId)
      if (session) await deps.writeVerified(session)
    }
    if (!changed && (!placed || progress.completed)) await writeProgress(change)
  }

  return { digest, execute, replay: (intent: LibraryReplayIntent, raw: string) => execute(intent.operationId, parse(intent, raw)) }
}
