// One lesson's restore, committed as a whole: its archives, its active drawing and the step that goes with it. The change
// is staged in the library journal first, so a stop or a full device at any write finishes this staged lesson on the next
// read instead of leaving one attempt's drawing at another attempt's step. Any later drawings, lessons or settings from
// the backup file still require restoring that file again. previousWork.ts runs it inside the library queue.
import type { SavedPracticeSession } from '../../practiceStorageModel'
import { hasDrawingContent, isSamePhotoFile } from './drawingSession'
import type { SamePhoto } from './drawingSession'
import { asOwnArchive, isNewerDrawing, placeForArchive } from './lessonArchivePlace'
import type { LessonArchive } from './lessonArchivePlace'
import { keepsEveryMark } from './lessonArtworkInvariant'
import {
  isSameDrawingHere, isSoundLessonRecord, lessonArchiveParts, lessonPlace, parseLessonProgress, sameLessonPlace, withActiveDrawing, withLessonPlace,
  withRestartedLesson, withUnfinishedLesson,
} from './lessonAttempts'
import type { LessonPlace, LessonProgress } from './lessonAttempts'
import { digestReplayPayload } from './libraryReplay'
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
  /** The creation time of the slot's drawing as the plan read it and as it leaves it, and its final state. */
  slot: { from: string | null; to: string | null; state: LessonRecordState; stale?: true }
  /** What chose the active attempt: the record of what replaced what, or only which one is newer. */
  by: 'record' | 'time'
  /** The lesson's archives as the plan found them. Any other one that isn't in `records` was made since. */
  archives: string[]
  progress: { before: LessonPlace; after: LessonPlace; completed: boolean }
  /** What the plan knows about sticker photos, by address. A restored photo has a new file, so the address alone can't say. */
  photos?: StickerPhotos
}

/** Addresses with one name are one photo. Null: it can't be shown, so nothing is lost with it. */
export type StickerPhotos = Record<string, string | null>

export function samePhotoIn(photos: StickerPhotos): SamePhoto {
  return (there, here) => isSamePhotoFile(there, here) || photos[here] === null || (photos[here] !== undefined && photos[here] === photos[there])
}

/** `abandoned`: the staged change can't be trusted, so the lesson here was kept and the backup's was left out. */
export type LessonReplayOutcome = 'done' | 'abandoned'

export const lessonSlotId = (lessonId: string) => `lesson:${lessonId}`
export const isLessonRecordId = (id: string, lessonId: string) => id === lessonSlotId(lessonId) || lessonArchiveParts(id)?.lesson.id === lessonId

export function createLessonRestoreReplay(deps: {
  storage: { getItem: (key: string) => Promise<string | null>; setItem: (key: string, value: string) => Promise<void> }
  normalize: (value: unknown) => SavedPracticeSession | null
  signature: (session: SavedPracticeSession) => string
  readRecord: (id: string) => Promise<SavedPracticeSession | null>
  writeVerified: (session: SavedPracticeSession) => Promise<void>
  removeRecordVerified: (id: string) => Promise<void>
  listIds: () => Promise<string[]>
  listDeletedIds?: () => Promise<ReadonlySet<string>>
  /** Keeps an older version of a drawing that stays visible, or one from a change that was abandoned. */
  retain: (operationId: string, label: string, session: SavedPracticeSession) => Promise<void>
  /** Tracks whether this staged restore's progress write already committed before the intent retired. */
  markProgressCommitted?: (operationId: string) => Promise<void>
  isProgressCommitted?: (operationId: string) => Promise<boolean>
}) {
  const digest = (session: SavedPracticeSession | null) => session && digestReplayPayload(deps.signature(session))

  async function look(id: string): Promise<{ state: LessonRecordState; drawing: SavedPracticeSession | null }> {
    try {
      const drawing = await deps.readRecord(id)
      return { state: digest(drawing), drawing }
    } catch (error) {
      if (isUnreadableDrawingRecordError(error)) return { state: unreadableLessonRecord, drawing: null }
      throw error
    }
  }

  /** Throws for anything this build wouldn't stage. The attempt record is checked on its own, in `isSound`. */
  function parse(raw: string, lessonId: string): LessonChange {
    const invalid = (): never => { throw new Error(`Invalid lesson restore for ${lessonId}`) }
    const { kind, lessonId: named, records, slot, by, archives, progress, photos } = JSON.parse(raw) as LessonChange
    const isState = (value: unknown) => value === null || typeof value === 'string'
    const isStep = (value: unknown) => value === undefined || (Number.isInteger(value) && (value as number) >= 0)
    if (kind !== 'lesson-restore' || named !== lessonId || !Array.isArray(records) || !Array.isArray(archives) || (by !== 'record' && by !== 'time')
      || ![slot.from, slot.to, slot.state].every(isState) || !isStep(progress.before.step) || !isStep(progress.after.step)
      || (photos !== undefined && (!photos || typeof photos !== 'object' || !Object.values(photos).every(isState)))) invalid()
    return {
      kind, lessonId, slot: { from: slot.from, to: slot.to, state: slot.state, ...(slot.stale === true ? { stale: true as const } : {}) }, by, archives, ...(photos ? { photos } : {}), progress: { ...progress, completed: progress.completed === true },
      records: records.map(({ sessionId, before, session: value }) => {
        const session = value === null ? null : deps.normalize(value)
        if (!isLessonRecordId(sessionId, lessonId) || !isState(before) || (session ? session.sessionId !== sessionId : sessionId !== lessonSlotId(lessonId))) invalid()
        return { sessionId, before, session }
      }),
    }
  }

  const isSound = (saved: LessonProgress, { lessonId, slot, progress: { after } }: LessonChange) =>
    after.record === undefined || isSoundLessonRecord(saved, lessonId, after.record, slot.to)

  const readProgress = async () => parseLessonProgress(await deps.storage.getItem(learningProgressKey))

  /**
   * `slotSettled`: the change decided what the slot holds. A Draw again or Delete marked unfinished before that is over
   * then, in the same write: if its mark stayed, it would act on the restored drawing (`settleUnfinishedLesson`).
   */
  async function writePlace(lessonId: string, place: LessonPlace, completed: boolean, slotSettled: boolean) {
    const progress = await readProgress()
    const history = progress.completedLessonIds
    const adds = completed && !history.includes(lessonId)
    const clears = slotSettled && progress.unfinishedLessons?.[lessonId] !== undefined
    if (!adds && !clears && sameLessonPlace(lessonPlace(progress, lessonId), place)) return
    const settled = clears ? withUnfinishedLesson(progress, lessonId) : progress
    const value = JSON.stringify(withLessonPlace({ ...settled, completedLessonIds: adds ? [...history, lessonId] : history }, lessonId, place))
    await deps.storage.setItem(learningProgressKey, value)
    if (await deps.storage.getItem(learningProgressKey) !== value) throw new Error(`Lesson progress for ${lessonId} failed readback verification`)
  }

  /**
   * Puts a drawing that doesn't stay in the lesson in My drawings, next to every archive its attempt has now. `id`: it is
   * the archive the plan has there.
   */
  async function archive(operationId: string, lessonId: string, drawing: SavedPracticeSession, samePhoto: SamePhoto, id?: string) {
    if (!hasDrawingContent(drawing)) return
    const archives: LessonArchive[] = []
    for (const other of await deps.listIds()) {
      const parts = lessonArchiveParts(other)
      if (parts?.lesson.id !== lessonId || parts.createdAt !== drawing.createdAt) continue
      const known = (await look(other)).drawing
      if (known && isSameDrawingHere(known, drawing)) archives.push({ id: other, drawing: known })
    }
    const place = placeForArchive(drawing, archives, id, undefined, samePhoto)
    if (place.kind === 'held') return
    if (place.kind === 'own') {
      const deletedIds = await deps.listDeletedIds?.() ?? new Set<string>()
      return deps.writeVerified(await asOwnArchive(drawing, lessonSlotId(lessonId), async (other) => deletedIds.has(other) || (await look(other)).state !== null))
    }
    await deps.retain(operationId, 'displaced', place.archive.drawing)
    await deps.writeVerified({ ...drawing, sessionId: place.archive.id })
  }

  /**
   * Every write is checked against what is there now, so running it again repeats nothing. An older app can have used the
   * library in between. It drops every attempt record, which says nothing about this lesson. If it changed this lesson's
   * drawing, the outcome is the one a restore begun now would have: one attempt's drawing at its own step, and every
   * other drawing in My drawings.
   */
  async function execute(operationId: string, change: LessonChange): Promise<LessonReplayOutcome> {
    const { lessonId, records, slot, by, archives, progress: { before, after, completed } } = change
    const slotId = lessonSlotId(lessonId)
    const samePhoto = samePhotoIn(change.photos ?? {})
    const saved = await readProgress()
    const here = lessonPlace(saved, lessonId)
    const planned = records.find(({ sessionId }) => sessionId === slotId)
    const incoming = planned?.session ?? null
    const now = await look(slotId)
    /**
     * The restored attempt's drawing, however it looks now. Only this change puts a drawing with that creation time in a
     * lesson that had another one, so there the time is enough, even after every stroke was replaced.
     */
    const isRestored = (drawing: SavedPracticeSession | null) => Boolean(drawing && incoming
      && (isSameDrawingHere(drawing, incoming) || (slot.from !== slot.to && drawing.createdAt === incoming.createdAt)))
    const over = await endedSince()
    const landed = planned !== undefined && !over && (now.state === digest(incoming) || now.state === null) && now.state !== planned.before

    if (!isSound(saved, change)) {
      // Once the slot changed, the old drawing is an archive: only finishing leaves one attempt at its own step. The
      // record is left out, so the lesson is read as an older app's.
      const wentOn = planned !== undefined && slot.from !== slot.to && isRestored(now.drawing) // It landed, and an older app changed it.
      if (landed || wentOn || over) return execute(operationId, { ...change, progress: { before, after: { step: after.step }, completed } })
      await removeOwnCopies(now.drawing)
      if (incoming) await deps.retain(operationId, 'restored', incoming)
      return 'abandoned'
    }

    /** The restored drawing as an older app's Draw again archived it, when that also took it out of the lesson. */
    async function endedSince() {
      const replacedStillHere = now.state !== null && now.state === planned?.before
      if (!incoming || replacedStillHere || now.state === unreadableLessonRecord || isRestored(now.drawing)) return null
      let newest: SavedPracticeSession | null = null
      for (const id of await deps.listIds()) {
        const parts = lessonArchiveParts(id)
        // An archive that was here before, or that this change brought, is no sign of a Draw again here.
        if (parts?.lesson.id !== lessonId || parts.createdAt !== incoming.createdAt) continue
        if (archives.includes(id) || records.some(({ sessionId }) => sessionId === id)) continue
        const { drawing } = await look(id)
        if (!drawing || !isRestored(drawing)) continue
        if (!newest || isNewerDrawing(drawing, newest)) newest = drawing
      }
      return newest
    }

    /** Takes back the archive this change made of a drawing that stays in the lesson after all. */
    async function removeOwnCopies(drawing: SavedPracticeSession | null) {
      for (const { sessionId, before: earlier, session } of records) {
        if (!drawing || !session || sessionId === slotId || earlier !== null || session.createdAt !== drawing.createdAt) continue
        const heldBy = isSameDrawingHere(session, drawing) && !isNewerDrawing(session, drawing) && keepsEveryMark(drawing, session, false, samePhoto)
        if (heldBy && (await look(sessionId)).state === digest(session)) {
          await deps.removeRecordVerified(sessionId)
        }
      }
    }

    const progressCommitted = await deps.isProgressCommitted?.(operationId) ?? false
    /**
     * The step to keep with the restored drawing (or an older app's edit of it). Once this restore's progress write has
     * committed, whatever step is stored now belongs to the restored drawing even if it equals the replaced drawing's old
     * step. Before progress commits, a step still equal to before.step is the replaced drawing's stale step.
     */
    const stepHere = progressCommitted ? here.step : here.step === before.step ? after.step : here.step
    /** Where the lesson stays when the drawing in it now isn't the one to replace. Undefined: finish as planned. */
    function placeToKeep(): LessonPlace | undefined {
      const { state, drawing } = now
      if (!planned) {
        // The lesson's drawing was to stay. A different one, or none, is an older app's own work at its own step.
        return state === slot.state || drawing?.createdAt === slot.to ? { ...after, step: stepHere } : here
      }
      if (over && !drawing) return { ...here, ...(after.record ? { record: withRestartedLesson(after.record, over) } : {}) }
      if (progressCommitted && state === digest(incoming)) return { ...after, step: here.step }
      if (landed || state === planned.before || state === digest(incoming)) return undefined
      if (!drawing) return incoming ? undefined : here // Bytes nobody can read give way to a whole drawing only.
      if (incoming && isRestored(drawing)) {
        if (slot.from === slot.to) return isNewerDrawing(drawing, incoming) ? { ...after, step: here.step } : undefined
        return { ...after, step: stepHere } // The restored drawing went on.
      }
      if (!hasDrawingContent(drawing)) return undefined
      // The replaced drawing went on. What replaced it still does, unless only time decided and this is newer now.
      const replacedAt = incoming?.updatedAt ?? after.record?.active.startedAt
      if (drawing.createdAt === slot.from && (by === 'record' || (replacedAt && Date.parse(drawing.updatedAt) <= Date.parse(replacedAt)))) return undefined
      return { step: here.step, ...(after.record ? { record: withActiveDrawing(after.record, over ?? incoming, drawing) } : {}) }
    }
    const kept = placeToKeep()
    /** An older app put this drawing in the lesson, or went on with it there, against the plan. */
    const keptByOlderApp = kept && now.state !== slot.state ? now.drawing : null

    // What is as the plan left it goes first, so a drawing that has to be compared again sees every other archive.
    const changed: typeof records = []
    for (const record of records) {
      const { sessionId, before: earlier, session } = record
      if (!session || sessionId === slotId) continue
      if (keptByOlderApp && earlier === null && isSameDrawingHere(session, keptByOlderApp) && keepsEveryMark(keptByOlderApp, session, false, samePhoto)) continue
      const { state } = await look(sessionId)
      if (state === earlier || state === unreadableLessonRecord || state === null) await deps.writeVerified(session)
      else if (state !== digest(session)) changed.push(record)
    }
    // An older app changed these since. Bytes nobody can read gave way above.
    for (const { session } of changed) if (session) await archive(operationId, lessonId, session, samePhoto, session.sessionId)
    if (kept) {
      await removeOwnCopies(keptByOlderApp)
      // The restored drawing as the older app left it, in the lesson or in the archive its Draw again made. If marks are
      // missing from it, nothing says that they were undone there and not that this version never got that far.
      const wentOn = isRestored(now.drawing) ? now.drawing : over
      if (incoming && !(wentOn && keepsEveryMark(wentOn, incoming, true, samePhoto))) await archive(operationId, lessonId, incoming, samePhoto)
    } else if (planned && now.state !== digest(incoming)) {
      // What leaves the lesson goes to its archive first, even when the plan found one that had it all: an older app can have
      // changed or removed that archive since. Only a newer version of the same drawing can have all of it already.
      const staleLeaving = slot.stale === true && now.state === planned.before
      const covered = staleLeaving || Boolean(now.drawing && incoming && slot.from === slot.to && isRestored(now.drawing) && keepsEveryMark(incoming, now.drawing, true, samePhoto))
      if (now.drawing && covered && now.state !== planned.before) await deps.retain(operationId, 'displaced', now.drawing)
      else if (now.drawing && !covered) await archive(operationId, lessonId, now.drawing, samePhoto)
      // An older copy of another attempt must never show through under the new drawing.
      if (planned.before !== null || now.state !== null) await deps.removeRecordVerified(slotId)
      if (incoming) await deps.writeVerified(incoming)
    }
    await writePlace(lessonId, kept ?? after, completed, planned !== undefined)
    await deps.markProgressCommitted?.(operationId)
    return 'done'
  }

  /**
   * Finishes a staged change whose bytes are exactly what was staged. One this build can't use is abandoned: it would
   * fail the same way forever, and the lesson, backups and restores would wait for it.
   */
  async function replay(operationId: string, lessonId: string, raw: string): Promise<LessonReplayOutcome> {
    let change: LessonChange
    try { change = parse(raw, lessonId) } catch {
      // Nothing says how far it got. A blank lesson at least starts at its first step.
      const place = lessonPlace(await readProgress(), lessonId)
      if ((await look(lessonSlotId(lessonId))).state === null) await writePlace(lessonId, place.step ? { ...place, step: 0 } : place, false, true)
      return 'abandoned'
    }
    return execute(operationId, change)
  }

  /** Whether a change can be staged: it reads back, and its record would too. */
  async function canStage(change: LessonChange) {
    try { return isSound(await readProgress(), parse(JSON.stringify(change), change.lessonId)) } catch { return false }
  }

  return { digest, execute, replay, canStage }
}
