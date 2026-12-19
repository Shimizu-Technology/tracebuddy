// Restoring one lesson from a backup: which attempt stays active, where every other attempt's drawing goes, and the step
// that belongs with the active one. Nothing is written here until the whole lesson is decided, and then it is one change.
import type { SavedPracticeSession } from '../../practiceStorageModel'
import type { DrawingLessonMetadata } from '../../../shared/lessons/drawingLessons'
import { laterRevision, lessonArchiveId } from '../features/learn/lessonPractice'
import { hasDrawingContent, holdsDrawing } from './drawingSession'
import {
  attemptOf, decideLessonRole, isSameLessonDrawing, isSoundLessonRecord, lessonArchiveParts, lessonDrawingOrigin, lessonDrawingRole, lessonPlace,
  lessonSide, mergeLessonRecord, sameLessonPlace, withArchiveOrigins,
} from './lessonAttempts'
import type { BackupLessonAttempt, LessonPlace, LessonProgress } from './lessonAttempts'
import { lessonSlotId, unreadableLessonRecord } from './lessonRestoreReplay'
import type { LessonChange, LessonRecordState } from './lessonRestoreReplay'
import { isUnreadableDrawingRecordError } from './previousWorkRecord'

/** One version of a drawing against the one here. `session` is what to keep instead, or null when nothing changes. */
export type ReconciledDrawing = {
  outcome: 'added' | 'updated' | 'unchanged' | 'skipped'
  session: SavedPracticeSession | null
  /** The backup's version won, not only a photo it supplied. */
  newer: boolean
  withoutPhoto: ReadonlySet<string>
}

export type LessonRestoreIO = {
  readDrawing: (id: string) => Promise<SavedPracticeSession | null>
  listDrawingIds: () => Promise<string[]>
  readLessonProgress: () => Promise<LessonProgress>
  /** Commits every part of one lesson, or finishes it on a later read. False: it contradicts itself, so nothing changed. */
  commitLesson: (change: LessonChange) => Promise<boolean>
  /** Compares two versions of one drawing the way the journal does. */
  drawingDigest: (drawing: SavedPracticeSession) => string
}

export type IncomingLesson = {
  lesson: DrawingLessonMetadata
  drawings: SavedPracticeSession[]
  attempt?: BackupLessonAttempt
  damaged: boolean
  step: number | undefined
}

type Kept = { id: string; current: SavedPracticeSession | null }

/**
 * `report` gets each backup drawing once, after the lesson is committed: what became of it, or `conflict` when it was
 * left out because nothing proves how it relates to the work here. `reportLesson` is for a conflict that leaves no drawing
 * out: the backup only says that the lesson was started over.
 */
export async function restoreLesson(
  { lesson, drawings, attempt, damaged, step: incomingStep }: IncomingLesson,
  io: LessonRestoreIO,
  reconcile: (incoming: SavedPracticeSession, local: SavedPracticeSession | null) => Promise<ReconciledDrawing>,
  report: (drawing: SavedPracticeSession, result: ReconciledDrawing | 'conflict') => void,
  reportLesson: () => void,
) {
  const slotId = lessonSlotId(lesson.id)
  const before = new Map<string, LessonRecordState>()
  async function read(id: string) {
    let drawing: SavedPracticeSession | null = null
    try {
      drawing = await io.readDrawing(id)
      before.set(id, drawing && io.drawingDigest(drawing))
    } catch (error) {
      if (!isUnreadableDrawingRecordError(error)) throw error
      before.set(id, unreadableLessonRecord)
    }
    return drawing
  }

  const progress = await io.readLessonProgress()
  const placeBefore = lessonPlace(progress, lesson.id)
  const here = await read(slotId)
  const kept = new Map<string, Kept>()
  const archives: SavedPracticeSession[] = []
  for (const id of await io.listDrawingIds()) {
    const parts = lessonArchiveParts(id)
    if (parts?.lesson.id !== lesson.id) continue
    const current = await read(id)
    if (current && lessonDrawingRole(current)?.archived !== true) continue // Its content isn't what its ID says.
    if (current) archives.push(current)
    // An older app can have archived one attempt twice. The newest copy is the one that is kept up to date.
    const known = kept.get(parts.createdAt)?.current
    if (!kept.has(parts.createdAt) || (current && (!known || Date.parse(current.updatedAt) > Date.parse(known.updatedAt)))) {
      kept.set(parts.createdAt, { id, current })
    }
  }
  const local = lessonSide({ slot: here, archives, ...placeBefore })
  const theirs = drawings.filter((drawing) => lessonDrawingRole(drawing)?.archived)
  const incoming = lessonSide({
    slot: drawings.find(({ sessionId }) => sessionId === slotId) ?? null, archives: theirs, record: attempt, step: attempt?.step ?? incomingStep, damaged,
  })

  let role = decideLessonRole(local, incoming)
  const slotUnreadable = before.get(slotId) === unreadableLessonRecord
  // Bytes nobody can read give way to a whole drawing, never to an empty attempt.
  if (slotUnreadable && !incoming.problem && role.by === 'time' && incoming.slot) role = { active: 'incoming', by: 'record' }
  if (slotUnreadable && role.active === 'incoming' && !incoming.slot) role = { active: 'conflict', by: 'record' }
  const ownArchive = local.slot && kept.get(local.slot.createdAt)?.current
  if (ownArchive && role.active === 'incoming' && !isSameLessonDrawing(ownArchive, local.slot!)) role = { active: 'conflict', by: 'record' }

  let fromBackup = role.active === 'incoming' && incoming.slot ? await reconcile(incoming.slot, null) : null
  // An unrelated drawing that lost a photo doesn't take over from one that is whole, even if it is newer.
  if (fromBackup?.withoutPhoto.size && role.by === 'time' && local.slot) {
    role = { active: 'local', by: 'time' }
    fromBackup = null
  }

  // With a damaged record nothing from the backup's lesson can be placed next to the one here, so all of it stays out.
  const leaveOut = incoming.problem && role.active === 'conflict'
  const results: [SavedPracticeSession, ReconciledDrawing | 'conflict'][] = []
  let slot = role.active === 'incoming' ? null : role.active === 'conflict' ? here : local.slot
  let step = placeBefore.step

  // This device's attempt leaves the slot: its drawing goes to its one archive. When each has marks the other lacks, no
  // date makes it right to drop either, so the drawing gets an archive of its own.
  let ownArchiveToo: SavedPracticeSession | null = null
  if (role.active === 'incoming' && local.slot && hasDrawingContent(local.slot)) {
    const { createdAt, updatedAt } = local.slot
    const archive = kept.get(createdAt)
    const known = archive?.current
    const edited = known && lessonArchiveParts(archive.id)?.endedAt !== known.updatedAt
    if (!known || (Date.parse(updatedAt) > Date.parse(known.updatedAt) && (!edited || holdsDrawing(local.slot, known)))) {
      const id = archive?.id ?? theirs.find((drawing) => drawing.createdAt === createdAt)?.sessionId ?? lessonArchiveId(local.slot)
      kept.set(createdAt, { id, current: local.slot })
    } else if (!archives.some((candidate) => holdsDrawing(candidate, local.slot!))) {
      ownArchiveToo = local.slot
      while (before.has(lessonArchiveId(ownArchiveToo))) ownArchiveToo = laterRevision(ownArchiveToo)
    }
  }

  const unchanged: ReconciledDrawing = { outcome: 'unchanged', session: null, newer: false, withoutPhoto: new Set() }
  const sameContent = (a: SavedPracticeSession, b: SavedPracticeSession | null | undefined) =>
    Boolean(b) && lessonDrawingOrigin(a) === lessonDrawingOrigin(b!)

  /** An attempt that isn't active here: its newest whole version is kept once, outside the lesson. */
  async function keepArchived(drawing: SavedPracticeSession, id: string): Promise<ReconciledDrawing | 'conflict'> {
    if (!hasDrawingContent(drawing)) return unchanged
    if (leaveOut) return sameContent(drawing, kept.get(drawing.createdAt)?.current ?? here) ? unchanged : 'conflict'
    // The backup only shows that it was archived once, not that this device's lesson was started over.
    if (slot?.createdAt === drawing.createdAt && incoming.slot?.createdAt !== drawing.createdAt && !kept.get(drawing.createdAt)?.current) {
      return sameContent(drawing, slot) ? unchanged : 'conflict'
    }
    const archive = kept.get(drawing.createdAt)
    if (archive?.current && !isSameLessonDrawing(archive.current, drawing, attemptOf(local, drawing.createdAt), attemptOf(incoming, drawing.createdAt))) return 'conflict'
    const result = await reconcile(drawing, archive?.current ?? null)
    if (result.session) kept.set(drawing.createdAt, { id: archive?.id ?? id, current: result.session })
    return result
  }

  if (incoming.slot) {
    const drawing = incoming.slot
    let result: ReconciledDrawing | 'conflict'
    if (role.active === 'conflict') result = sameContent(drawing, here) ? unchanged : 'conflict'
    else if (role.active === 'local') result = await keepArchived(drawing, theirs.find(({ createdAt }) => createdAt === drawing.createdAt)?.sessionId ?? lessonArchiveId(drawing))
    else {
      result = fromBackup ?? await reconcile(drawing, local.slot)
      slot = result.session ?? slot
      if (role.active === 'incoming') step = incoming.problem ? 0 : incoming.step ?? 0
      // One attempt: the step goes with the version that won. The same revision on both sides has seen both steps.
      else if (result.newer) step = incoming.step ?? step ?? 0
      else if (drawing.updatedAt === local.slot?.updatedAt) step = Math.max(step ?? 0, incoming.step ?? 0)
    }
    results.push([drawing, result])
  } else if (!incoming.active && !incoming.problem && !local.active && archives.length === 0 && !step) step = incoming.step ?? step // Nothing here to mix it with.
  else if (role.active === 'incoming') step = incoming.problem ? (drawings.length ? 0 : step) : incoming.step ?? 0
  else if (role.active === 'same' && !local.slot) step = Math.max(step ?? 0, incoming.step ?? 0)
  for (const drawing of theirs) results.push([drawing, await keepArchived(drawing, drawing.sessionId)])
  if (incoming.leftover) results.push([incoming.leftover, await keepArchived(incoming.leftover, lessonArchiveId(incoming.leftover))])

  let { record } = placeBefore
  if (role.active === 'incoming' && incoming.active) record = mergeLessonRecord(incoming, local, true)
  if (role.active === 'same') record = mergeLessonRecord(local, incoming, false)
  if (role.active === 'local' && local.active && incoming.active) record = mergeLessonRecord(local, incoming, true)
  if (!attempt && !damaged && role.active !== 'conflict') {
    // Every drawing that ends up outside the lesson, including the backup's active one when the lesson here stays. A
    // lesson here without a record gets one, as long as a drawing shows which attempt is active.
    const adopted = results.flatMap(([drawing, result]) =>
      result !== 'conflict' && hasDrawingContent(drawing) && drawing.createdAt !== slot?.createdAt ? [drawing] : [])
    const known = record ?? (local.active?.drawing && role.active === 'local' ? mergeLessonRecord(local, { active: null, ended: [], slot: null }, false) : undefined)
    if (known && adopted.length) record = withArchiveOrigins(known, adopted, slot?.createdAt ?? null)
  }
  // A lesson from a backup without attempt records keeps what it looked like then, so a second device that restores the
  // same file can tell it is the same attempt, whatever is drawn later.
  if (record && !attempt && incoming.slot && !record.active.origin && slot?.createdAt === incoming.slot.createdAt && role.active !== 'conflict') {
    record = { ...record, active: { ...record.active, origin: lessonDrawingOrigin(incoming.slot) } }
  }

  const records: LessonChange['records'] = []
  const write = (sessionId: string, current: SavedPracticeSession | null) => {
    const session = current && { ...current, sessionId }
    const earlier = before.get(sessionId) ?? null
    if ((session && io.drawingDigest(session)) !== earlier) records.push({ sessionId, before: earlier, session })
  }
  for (const { id, current } of kept.values()) if (current) write(id, current)
  if (ownArchiveToo) write(lessonArchiveId(ownArchiveToo), ownArchiveToo)
  if (slot || !slotUnreadable) write(slotId, slot)
  const placeAfter: LessonPlace = { ...(step === undefined ? {} : { step }), ...(record ? { record } : {}) }
  let committed = true
  if (records.length > 0 || !sameLessonPlace(placeBefore, placeAfter)) {
    const completed = local.leftover !== null || (role.active === 'incoming' && local.slot?.lessonFinished === true)
    const unreadable = slotUnreadable && !slot
    committed = (record === placeBefore.record || isSoundLessonRecord(progress, lesson.id, record!, slot?.createdAt ?? null)) && await io.commitLesson({
      kind: 'lesson-restore', lessonId: lesson.id, records, by: role.by,
      slot: {
        from: here?.createdAt ?? null, to: slot?.createdAt ?? null,
        state: unreadable ? unreadableLessonRecord : slot && io.drawingDigest({ ...slot, sessionId: slotId }),
      },
      progress: { before: placeBefore, after: placeAfter, completed },
    })
  }
  // A change that contradicts itself is a conflict like any other: only what was already here is still here.
  const reported = committed ? results : results.map(([drawing, result]) =>
    [drawing, result !== 'conflict' && result.outcome === 'unchanged' ? result : 'conflict'] as const)
  for (const [drawing, result] of reported) report(drawing, result)
  const restartLeftOut = role.active === 'conflict' && !incoming.slot
  if ((restartLeftOut || !committed) && !reported.some(([, result]) => result === 'conflict')) reportLesson()
}
