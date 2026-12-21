// Which attempt at a lesson a drawing belongs to, and which attempt is the active one when two devices disagree (#92).
//
// An attempt's drawing is known by its lesson and its creation time, which every app version keeps through edits and in
// the archive's ID. What that can't say is which attempt replaced which, or that a new one is still empty, so Draw again
// records it here. The record lives inside the saved learning progress: the step and the attempt it belongs to are one
// write. An older app ignores it and drops it on its next progress write, which leaves exactly what that app always had.
import { drawingLessonById } from '../../../shared/lessons/drawingLessons'
import type { LearningProgress } from '../../../shared'
import { momentAfter, savedTime, undatedDrawingTime } from '../../practiceStorageModel'
import type { SavedPracticeSession } from '../../practiceStorageModel'
import { hasDrawingContent } from './drawingSession'
import { keepsEveryMark } from './lessonArtworkInvariant'
import { digestReplayPayload } from './libraryReplay'
import { parseLearningProgress } from './localSettings'
import { mapDrawingImageUris } from './practiceImageCleanup'

/** `origin` is the content an attempt had when it came from a backup without attempt records. It never changes. */
export type ActiveLessonAttempt = { id: string; startedAt: string; origin?: string }
/** `drawing` is the creation time of its drawing, or null if it never had one. `updatedAt` is the revision that ended. */
export type EndedLessonAttempt = { id: string; drawing: string | null; updatedAt: string | null; origin?: string }
export type LessonAttemptRecord = { active: ActiveLessonAttempt; ended: EndedLessonAttempt[] }
/**
 * A Draw again or Delete that reset the lesson's step and hasn't confirmed yet that `drawing` (its creation time) left the
 * lesson. It is written with that step and cleared afterwards, so what is unfinished never has to be guessed from the
 * step, which other writes can change. `before` is what a Delete that fails gives back. It stays on this device.
 */
export type UnfinishedLesson = { action: 'restart'; drawing: string } | { action: 'delete'; drawing: string; before: LessonPlace }
export type LessonProgress = LearningProgress & {
  lessonAttempts?: { version: 1; byLessonId: Record<string, LessonAttemptRecord> }
  unfinishedLessons?: Record<string, UnfinishedLesson>
}
/** One lesson's part of the saved progress. */
export type LessonPlace = { step?: number; record?: LessonAttemptRecord }

const maxEndedAttempts = 100
// New IDs always end in Z (`savedTime`). Older apps copied a restored drawing's own spelling, which can have an offset.
const archivePattern = /^keepsake-(lesson:.+?)-((?:\d{4}|[+-]\d{6})-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d\d:?\d\d))-((?:\d{4}|[+-]\d{6})-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d\d:?\d\d))$/

const isTime = (value: unknown): value is string => typeof value === 'string' && value.length <= 40 && Number.isFinite(Date.parse(value))
const isId = (value: unknown): value is string => typeof value === 'string' && /^[a-zA-Z0-9+:._-]{1,160}$/.test(value)
const isOrigin = (value: unknown): value is string | undefined => value === undefined || isId(value)

// --- Records ----------------------------------------------------------------------------------------------------------

/** Null for anything unreadable or contradictory: an attempt can't have ended and be active, and no ID or drawing ends twice. */
export function parseLessonAttemptRecord(value: unknown): LessonAttemptRecord | null {
  const { active, ended } = (value ?? {}) as Partial<LessonAttemptRecord>
  if (!active || !isId(active.id) || !isTime(active.startedAt) || !isOrigin(active.origin)) return null
  if (!Array.isArray(ended) || ended.length > maxEndedAttempts) return null
  const ids = new Set([active.id])
  const times = new Set<string>()
  const refs: EndedLessonAttempt[] = []
  for (const ref of ended as Partial<EndedLessonAttempt>[]) {
    if (!ref || !isId(ref.id) || !isOrigin(ref.origin)) return null
    if (ref.drawing !== null && !isTime(ref.drawing)) return null
    if (ref.updatedAt !== null && !isTime(ref.updatedAt)) return null
    const drawing = ref.drawing && savedTime(ref.drawing)
    if (ids.has(ref.id) || (drawing !== null && times.has(drawing))) return null
    ids.add(ref.id)
    if (drawing !== null) times.add(drawing)
    refs.push({ id: ref.id, drawing, updatedAt: ref.updatedAt && savedTime(ref.updatedAt), ...(ref.origin ? { origin: ref.origin } : {}) })
  }
  return { active: { id: active.id, startedAt: savedTime(active.startedAt), ...(active.origin ? { origin: active.origin } : {}) }, ended: refs }
}

/** Attempt IDs are random, so lessons that share one were mixed up. (A name made from a creation time can repeat.) */
function lessonsSharingAttempts(records: Iterable<readonly [lessonId: string, record: LessonAttemptRecord]>) {
  const lessonByAttempt = new Map<string, string>()
  const mixed = new Set<string>()
  for (const [lessonId, { active, ended }] of records) {
    for (const { id } of [active, ...ended]) {
      if (!id.startsWith(startedIdPrefix)) continue
      const other = lessonByAttempt.get(id)
      if (other && other !== lessonId) mixed.add(other).add(lessonId)
      lessonByAttempt.set(id, lessonId)
    }
  }
  return mixed
}

/** Null for a place that can't be trusted. */
export function parseLessonPlace(value: unknown): LessonPlace | null {
  if (!value || typeof value !== 'object') return null
  const { step, record: saved } = value as LessonPlace
  if (step !== undefined && (!Number.isInteger(step) || step < 0)) return null
  const record = saved === undefined ? undefined : parseLessonAttemptRecord(saved)
  if (record === null) return null
  return { ...(step === undefined ? {} : { step }), ...(record ? { record } : {}) }
}

function parseUnfinishedLesson(value: unknown): UnfinishedLesson | null {
  const { action, drawing: saidDrawing, before } = (value ?? {}) as { action?: unknown; drawing?: unknown; before?: LessonPlace }
  if (!isTime(saidDrawing)) return null
  const drawing = savedTime(saidDrawing)
  if (action === 'restart') return { action, drawing }
  const place = action === 'delete' ? parseLessonPlace(before) : null
  return place && { action: 'delete', drawing, before: place }
}

/** The saved progress with its attempt records. A damaged one is dropped, and that lesson is read as an older app's. */
export function parseLessonProgress(raw: string | null): LessonProgress {
  const plain = parseLearningProgress(raw)
  let saved: unknown
  try { saved = raw ? JSON.parse(raw) : null } catch { return plain }
  const unfinished = Object.entries((saved as LessonProgress | null)?.unfinishedLessons ?? {}).flatMap(([id, value]) => {
    const action = drawingLessonById(id) && parseUnfinishedLesson(value)
    return action ? [[id, action] as const] : []
  })
  const progress: LessonProgress = unfinished.length ? { ...plain, unfinishedLessons: Object.fromEntries(unfinished) } : plain
  const attempts = (saved as LessonProgress | null)?.lessonAttempts as { version?: unknown; byLessonId?: unknown } | undefined
  if (attempts?.version !== 1 || !attempts.byLessonId || typeof attempts.byLessonId !== 'object') return progress
  const byLessonId: Record<string, LessonAttemptRecord> = {}
  for (const [id, value] of Object.entries(attempts.byLessonId)) {
    const record = drawingLessonById(id) && parseLessonAttemptRecord(value)
    if (record) byLessonId[id] = record
  }
  for (const id of lessonsSharingAttempts(Object.entries(byLessonId))) delete byLessonId[id]
  return Object.keys(byLessonId).length ? { ...progress, lessonAttempts: { version: 1, byLessonId } } : progress
}

export function lessonPlace(progress: LessonProgress, lessonId: string): LessonPlace {
  const step = progress.stepByLessonId[lessonId]
  const record = progress.lessonAttempts?.byLessonId[lessonId]
  return { ...(step === undefined ? {} : { step }), ...(record ? { record } : {}) }
}

export const sameLessonPlace = (left: LessonPlace, right: LessonPlace) =>
  left.step === right.step && JSON.stringify(left.record) === JSON.stringify(right.record)

export function withLessonRecord(progress: LessonProgress, lessonId: string, record: LessonAttemptRecord): LessonProgress {
  return { ...progress, lessonAttempts: { version: 1, byLessonId: { ...progress.lessonAttempts?.byLessonId, [lessonId]: record } } }
}

/**
 * Exactly this place. Without a step it has none: step 0 could say that the lesson was started over. Without a record, the
 * lesson is read as an older app's from now on.
 */
export function withLessonPlace({ lessonAttempts, ...progress }: LessonProgress, lessonId: string, { step, record }: LessonPlace): LessonProgress {
  const byLessonId = { ...lessonAttempts?.byLessonId }
  if (record) byLessonId[lessonId] = record
  else delete byLessonId[lessonId]
  const stepByLessonId = { ...progress.stepByLessonId }
  if (step === undefined) delete stepByLessonId[lessonId]
  else stepByLessonId[lessonId] = step
  return {
    ...progress, stepByLessonId,
    ...(Object.keys(byLessonId).length ? { lessonAttempts: { version: 1, byLessonId } } : {}),
  }
}

export function withUnfinishedLesson({ unfinishedLessons, ...progress }: LessonProgress, lessonId: string, action?: UnfinishedLesson): LessonProgress {
  const left = { ...unfinishedLessons }
  if (action) left[lessonId] = action
  else delete left[lessonId]
  return { ...progress, ...(Object.keys(left).length ? { unfinishedLessons: left } : {}) }
}

/**
 * The lesson's progress now that its slot is known to hold `drawing`. A Delete that couldn't remove its drawing gives back
 * the step and record it reset. A Draw again that is still waiting to empty the slot belongs at the first step, whatever
 * changed the step since. Once another drawing, or none, is there, the action is over. The same object: nothing to settle.
 */
export function settleUnfinishedLesson(progress: LessonProgress, lessonId: string, drawing: SavedPracticeSession | null): LessonProgress {
  const unfinished = progress.unfinishedLessons?.[lessonId]
  if (!unfinished) return progress
  const waiting = unfinished.drawing === drawing?.createdAt
  if (waiting && unfinished.action === 'delete') return withLessonPlace(withUnfinishedLesson(progress, lessonId), lessonId, unfinished.before)
  if (!waiting || !endedInRecord(progress.lessonAttempts?.byLessonId[lessonId], drawing!)) return withUnfinishedLesson(progress, lessonId)
  if (progress.stepByLessonId[lessonId] === 0) return progress
  return { ...progress, stepByLessonId: { ...progress.stepByLessonId, [lessonId]: 0 } }
}

/** Whether this record can be saved for a lesson whose drawing was created at `drawing`: it would be read back unchanged. */
export function isSoundLessonRecord(progress: LessonProgress, lessonId: string, record: LessonAttemptRecord, drawing: string | null) {
  if (!parseLessonAttemptRecord(record) || record.ended.some((ref) => ref.drawing !== null && ref.drawing === drawing)) return false
  const others = Object.entries(progress.lessonAttempts?.byLessonId ?? {}).filter(([id]) => id !== lessonId)
  return !lessonsSharingAttempts([...others, [lessonId, record]]).has(lessonId)
}

// --- Identity ---------------------------------------------------------------------------------------------------------

/** An attempt that no Draw again started is named by its drawing, so two devices that upgrade apart give it one name. */
const firstAttemptId = (createdAt: string) => `first-${createdAt}`

type AttemptName = { id: string; origin?: string }
const startedIdPrefix = 'attempt-'

/** Random, so two devices never give two attempts the same ID. */
function newAttemptId() {
  return `${startedIdPrefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`
}

/** What a lesson archive's ID says: the lesson, the attempt's creation time, and the revision that was archived. */
export function lessonArchiveParts(sessionId: string) {
  const match = archivePattern.exec(sessionId)
  const lesson = match && drawingLessonById(match[1].slice('lesson:'.length))
  return lesson ? { lesson, createdAt: savedTime(match[2]), endedAt: savedTime(match[3]) } : undefined
}

/** Whether a record ID is the archive of exactly this revision of a lesson's drawing, however its times are spelled. */
export function isArchiveIdOf(sessionId: string, slot: SavedPracticeSession) {
  const parts = lessonArchiveParts(sessionId)
  return parts !== undefined && slot.sessionId === `lesson:${parts.lesson.id}` && parts.createdAt === savedTime(slot.createdAt) && parts.endedAt === savedTime(slot.updatedAt)
}

/** What was drawn, without IDs, dates of saving, or photo files: a missing photo doesn't make it another attempt. */
export function lessonDrawingOrigin(drawing: SavedPracticeSession) {
  const { source, strokes, stickers, stamp, finishedAt, createdAt, lessonFinished } = mapDrawingImageUris(drawing, () => '')
  return digestReplayPayload(JSON.stringify([source.drawingId, createdAt, strokes, stickers, stamp ?? null, finishedAt ?? null, lessonFinished ?? false]))
}

/**
 * Whether two libraries' drawings with one creation time really are one attempt. Time alone could pair two different
 * drawings, so they must also share Draw again's random ID, an origin or a stroke, or be exactly the same drawing. A
 * hand-drawn stroke never repeats exactly. Having no strokes shows nothing. Two different Draw again IDs are two attempts,
 * whatever their drawings hold.
 */
export function isSameLessonDrawing(a: SavedPracticeSession, b: SavedPracticeSession, attemptA?: AttemptName, attemptB?: AttemptName) {
  if (a.createdAt !== b.createdAt || a.source.drawingId !== b.source.drawingId) return false
  const restarts = Boolean(attemptA?.id.startsWith(startedIdPrefix) && attemptB?.id.startsWith(startedIdPrefix))
  if (restarts) return attemptA!.id === attemptB!.id
  if (attemptA?.origin !== undefined && attemptA.origin === attemptB?.origin) return true
  const paths = new Set(a.strokes.map(({ path }) => path))
  return b.strokes.some(({ path }) => paths.has(path)) || lessonDrawingOrigin(a) === lessonDrawingOrigin(b)
}

/** The same within one library. One device makes one drawing at a time, so there a drawing without strokes still matches. */
export function isSameDrawingHere(a: SavedPracticeSession, b: SavedPracticeSession) {
  const strokeless = a.createdAt !== undatedDrawingTime && (a.strokes.length === 0 || b.strokes.length === 0)
  return (strokeless && a.createdAt === b.createdAt && a.source.drawingId === b.source.drawingId) || isSameLessonDrawing(a, b)
}

// --- Draw again and Delete on this device -----------------------------------------------------------------------------

/**
 * Draw again: a new attempt that replaces the slot's. Retrying one that stopped keeps the attempt it already started,
 * so one tap never makes two.
 */
export function startLessonAttempt(record: LessonAttemptRecord | undefined, drawing: SavedPracticeSession | null): LessonAttemptRecord {
  const now = Date.now()
  if (!drawing) return record ?? { active: { id: newAttemptId(), startedAt: new Date(now).toISOString() }, ended: [] }
  const earlier = record?.ended.find((ref) => ref.drawing === drawing.createdAt)
  const origin = earlier ? earlier.origin : record?.active.origin
  const ended: EndedLessonAttempt = {
    id: earlier?.id ?? record?.active.id ?? firstAttemptId(drawing.createdAt),
    drawing: drawing.createdAt, updatedAt: drawing.updatedAt, ...(origin ? { origin } : {}),
  }
  // Always later than the drawing it replaces, even after the device's clock moved back.
  const startedAt = new Date(Math.max(now, momentAfter(drawing.updatedAt))).toISOString()
  const others = record?.ended.filter((ref) => ref !== earlier) ?? []
  return { active: earlier && record ? record.active : { id: newAttemptId(), startedAt }, ended: [...others, ended].slice(-maxEndedAttempts) }
}

/**
 * Delete: the drawing's ID and origin go with it, so the next drawing is never taken for it. What ended before stays.
 * Nothing was drawn in the new attempt, so any drawing a backup brings back comes before it.
 */
export function deleteLessonAttempt(record: LessonAttemptRecord, drawing: SavedPracticeSession): LessonAttemptRecord {
  // A Draw again that stopped part way already started the next attempt.
  if (record.ended.some((ref) => ref.drawing === drawing.createdAt)) return record
  return { active: { id: newAttemptId(), startedAt: undatedDrawingTime }, ended: record.ended }
}

/**
 * The lesson once `drawing`, back from Recently Deleted, is in its slot again. `before` is the place it had when it was
 * deleted. A step or an attempt the lesson has reached since stays, and so does everything known to have ended since.
 */
export function withRecoveredLesson(progress: LessonProgress, lessonId: string, drawing: SavedPracticeSession, before: LessonPlace): LessonProgress {
  const now = lessonPlace(progress, lessonId)
  let { record } = now
  if (record?.active.id !== before.record?.active.id || record?.ended.some((ref) => ref.drawing === drawing.createdAt)) {
    const name = before.record?.active ?? { id: firstAttemptId(drawing.createdAt), startedAt: drawing.createdAt }
    const merged = mergeLessonRecord(
      { active: { ...name, drawing: drawing.createdAt }, ended: before.record?.ended ?? [], slot: drawing },
      { active: record ? { ...record.active, drawing: null } : null, ended: record?.ended ?? [], slot: null }, false,
    )
    record = isSoundLessonRecord(progress, lessonId, merged, drawing.createdAt) ? merged : undefined
  }
  const place = { step: now.step || before.step, record }
  return sameLessonPlace(now, place) ? progress : withLessonPlace(progress, lessonId, place)
}

/** The slot's drawing goes on after a Draw again that never finished: it is the active attempt again. */
export function continueLessonAttempt(record: LessonAttemptRecord, drawing: SavedPracticeSession): LessonAttemptRecord {
  const ref = record.ended.find((ended) => ended.drawing === drawing.createdAt)
  if (!ref) return record
  return {
    active: { id: ref.id, startedAt: drawing.createdAt, ...(ref.origin ? { origin: ref.origin } : {}) },
    ended: record.ended.filter((ended) => ended !== ref),
  }
}

/**
 * Whether `archive` was made from `slot` as it is now, or from a later revision, so nothing is lost when the slot is
 * emptied. Its ID names the revision it was made from. An earlier one can lack the slot's last marks, however new the
 * marks made in the archive since are. Time alone never says so, because a clock can move back: an archive nobody edited
 * has to be the same drawing, and one that was edited has to have every mark in the slot.
 */
export function archiveCovers(archive: SavedPracticeSession, slot: SavedPracticeSession) {
  const parts = lessonArchiveParts(archive.sessionId)
  if (!parts || parts.createdAt !== slot.createdAt || !isSameDrawingHere(archive, slot) || !keepsEveryMark(archive, slot)) return false
  if (lessonDrawingOrigin(archive) === lessonDrawingOrigin(slot)) return true
  return archive.updatedAt !== parts.endedAt && Date.parse(parts.endedAt) >= Date.parse(slot.updatedAt)
}

/**
 * The record says Draw again ended this revision. Later marks mean the drawing went on instead, but a clock that moved back
 * can hide them, so this never justifies removing the drawing: only `archiveCovers` does.
 */
export function endedInRecord(record: LessonAttemptRecord | undefined, drawing: SavedPracticeSession) {
  const ref = record?.ended.find((ended) => ended.drawing === drawing.createdAt)
  return Boolean(ref?.updatedAt) && Date.parse(drawing.updatedAt) <= Date.parse(ref!.updatedAt!)
}

// --- One library's view of a lesson -----------------------------------------------------------------------------------

export type LessonSide = {
  /** The active attempt's drawing. */
  slot: SavedPracticeSession | null
  /** A drawing still in the slot although its attempt is over and archived. */
  leftover: SavedPracticeSession | null
  active: (ActiveLessonAttempt & { drawing: string | null; inferred?: true }) | null
  /** Attempts this library knows are over, from its record and its archives. */
  ended: EndedLessonAttempt[]
  archives: SavedPracticeSession[]
  step: number | undefined
  /** The record can't be trusted: it is damaged, or it disagrees with the drawings. */
  problem: boolean
  /**
   * Set when the record is sound but the active attempt's drawing can't be read, and an old copy of one that ended shows
   * through in the slot. `slot` is that copy, so it is never taken for this attempt's drawing.
   */
  hidden?: LessonAttemptRecord
}

const revision = (time: string) => Date.parse(time)

/** The empty attempt an older app's Draw again left. Named from what it replaced, so reading it twice agrees. */
const emptySuccessor = (createdAt: string, endedAt: string) =>
  ({ id: `after-${createdAt}`, startedAt: new Date(momentAfter(endedAt)).toISOString(), drawing: null })

export function lessonSide({ slot, archives, record, step, damaged = false }: {
  slot: SavedPracticeSession | null
  archives: SavedPracticeSession[]
  record?: LessonAttemptRecord
  step?: number
  damaged?: boolean
}): LessonSide {
  // One attempt can have several archives. It ended with the latest revision, in whatever order they are listed.
  const archived = archives.map((archive) => ({
    id: firstAttemptId(archive.createdAt), drawing: archive.createdAt, updatedAt: lessonArchiveParts(archive.sessionId)?.endedAt ?? archive.updatedAt,
  })).sort((a, b) => revision(b.updatedAt) - revision(a.updatedAt))
  const side = { slot, leftover: null, archives, step, problem: false }
  const endedWith = (refs: EndedLessonAttempt[], extra: EndedLessonAttempt[] = archived) => {
    const seen = new Set(refs.map(({ drawing }) => drawing))
    const result = [...refs]
    for (const ref of extra) {
      if (seen.has(ref.drawing)) continue
      seen.add(ref.drawing)
      result.push(ref)
    }
    return result
  }
  const successor = (createdAt: string, endedAt: string) => ({ ...emptySuccessor(createdAt, endedAt), inferred: true as const })

  if (slot) {
    // Without a record only an older app's Draw again can have left this. A record that doesn't say the drawing ended
    // means it belongs here, even next to an identical archive: a restore can put it there. The older app can have
    // colored the archive since, as in `readOlderRestartArchiveInQueue`.
    const exact = !record && slot.lessonFinished === true && archives.some((candidate) =>
      isArchiveIdOf(candidate.sessionId, slot) && archiveCovers(candidate, slot))
    const ended = !damaged && endedInRecord(record, slot)
    const recorded = ended && archives.some(({ createdAt }) => createdAt === slot.createdAt)
    const covered = recorded && archives.some((candidate) => archiveCovers(candidate, slot))
    if (!damaged && (step ?? 0) === 0 && ((exact && step === 0) || covered)) {
      const active = recorded && record ? { ...record.active, drawing: null } : successor(slot.createdAt, slot.updatedAt)
      return { ...side, slot: null, leftover: slot, active, ended: endedWith(record?.ended ?? []) }
    }
    const others = (refs: EndedLessonAttempt[]) => refs.filter(({ drawing }) => drawing !== slot.createdAt)
    const first = { id: firstAttemptId(slot.createdAt), startedAt: slot.createdAt, drawing: slot.createdAt }
    // A later step with the ended drawing in the slot: the newer attempt's drawing is gone and an old copy shows through.
    if (damaged || (ended && step)) return { ...side, active: first, ended: others(archived), problem: true, ...(damaged || !record ? {} : { hidden: record }) }
    const current = record && continueLessonAttempt(record, slot)
    return {
      ...side,
      active: current ? { ...current.active, drawing: slot.createdAt } : first,
      ended: others(endedWith(current?.ended ?? [])),
    }
  }
  if (damaged) return { ...side, active: null, ended: archived, problem: true }
  if (record) return { ...side, active: { ...record.active, drawing: null }, ended: endedWith(record.ended) }
  // An older app's Draw again leaves a finished archive, no drawing and the first step. A missing drawing alone proves nothing.
  const latest = archived.at(0)
  const finished = latest && archives.some(({ createdAt, lessonFinished }) => createdAt === latest.drawing && lessonFinished)
  return { ...side, active: finished && step === 0 ? successor(latest.drawing, latest.updatedAt) : null, ended: archived }
}

// --- Two libraries ----------------------------------------------------------------------------------------------------

export function attemptOf(side: LessonSide, createdAt: string): AttemptName | undefined {
  return side.active?.drawing === createdAt ? side.active : side.ended.find(({ drawing }) => drawing === createdAt)
}

/**
 * Whether the two sides' drawings with this creation time are one attempt. On one device they always are, so one pair that
 * shows it is enough for all of them: a picture can have been drawn over until none of its first strokes are left.
 */
export function sharesAttempt(a: LessonSide, b: LessonSide, createdAt: string) {
  const drawings = ({ slot, leftover, archives }: LessonSide) => [slot, leftover, ...archives].filter((drawing) => drawing?.createdAt === createdAt)
  return drawings(a).some((one) => drawings(b).some((two) => isSameLessonDrawing(one!, two!, attemptOf(a, createdAt), attemptOf(b, createdAt))))
}

/** Whether the backup's drawing can be put next to the lesson here. A page with nothing on it has nothing to mix up or lose. */
export function canJoinLesson(local: LessonSide, incoming: LessonSide, createdAt: string) {
  if (sharesAttempt(local, incoming, createdAt)) return true
  // Two Draw agains each have their own random ID, so different IDs are different attempts. No date proves nothing.
  const [mine, theirs] = [attemptOf(local, createdAt)?.id, attemptOf(incoming, createdAt)?.id]
  const twoRestarts = Boolean(mine?.startsWith(startedIdPrefix) && theirs?.startsWith(startedIdPrefix))
  return createdAt !== undatedDrawingTime && !twoRestarts && local.slot?.createdAt === createdAt && !hasDrawingContent(local.slot)
}

/** Whether `side` knows the other side's active attempt is over. Unproven: it may be, but the drawings don't agree. */
function ends(side: LessonSide, other: LessonSide, archiveIsEnough: boolean): 'yes' | 'no' | 'unproven' {
  const attempt = other.active
  if (!attempt) return 'no'
  const ref = side.ended.find(({ id, drawing }) => drawing !== null && attempt.drawing !== null ? drawing === attempt.drawing : id === attempt.id)
  if (!ref) return 'no'
  const art = side.archives.some(({ createdAt }) => createdAt === attempt.drawing)
  if (other.slot && art && !sharesAttempt(side, other, attempt.drawing!)) return 'unproven'
  return side.active || archiveIsEnough ? 'yes' : 'unproven'
}

/** `time`: nothing connects the two attempts, so the newer one is active. Every other answer comes from the record. */
export type LessonRole = { active: 'local' | 'incoming' | 'same' | 'conflict'; by: 'record' | 'time' }

/**
 * Which library's attempt stays active. What replaced what decides first, so a new attempt stays active even when the
 * picture it replaced has newer marks elsewhere. Only unrelated attempts compare by time, and a tie stays with this device.
 */
export function decideLessonRole(local: LessonSide, incoming: LessonSide): LessonRole {
  const role = (active: LessonRole['active'], by: LessonRole['by'] = 'record') => ({ active, by })
  const untouched = !local.slot && !local.active && local.archives.length === 0 && !local.step
  if (incoming.problem) return role(untouched ? 'incoming' : 'conflict')
  // The drawing that can't be read gives way to a whole one of the same attempt, or of one that replaced it.
  const { hidden } = local
  if (hidden && incoming.slot && (incoming.active?.id === hidden.active.id || incoming.ended.some(({ id }) => id === hidden.active.id))) return role('incoming')
  if (local.problem) return role(incoming.active ? 'conflict' : 'local')
  const there = incoming.active
  if (!there) return role('local')
  const overThere = ends(local, incoming, true)
  if (overThere === 'unproven') return role('conflict')
  const here = local.active
  if (!here) return role(overThere === 'yes' || (there.inferred && local.step) ? 'local' : 'incoming')
  if (local.slot && incoming.slot && here.drawing === there.drawing) {
    return role(canJoinLesson(local, incoming, local.slot.createdAt) ? 'same' : 'conflict')
  }
  if ((here.drawing === null || there.drawing === null) && here.id === there.id) return role('same')
  const overHere = ends(incoming, local, false)
  if (overHere === 'unproven' || (overHere === 'yes' && overThere === 'yes')) return role('conflict')
  if (overHere === 'yes') return role('incoming')
  if (overThere === 'yes') return role('local')
  const time = (side: LessonSide) => revision(side.slot?.updatedAt ?? side.active!.startedAt)
  return role(time(incoming) > time(local) ? 'incoming' : 'local', 'time')
}

type AttemptView = Pick<LessonSide, 'active' | 'ended'> & { slot: { updatedAt: string } | null }

/**
 * The record both libraries agree on once `winner` is active. `replaced`: the other side's active attempt ends with
 * this. One that nobody has drawn in isn't listed then: only time chose between the two, and if its device draws in it
 * later, time has to be able to choose again.
 */
export function mergeLessonRecord(winner: AttemptView, other: AttemptView, replaced: boolean): LessonAttemptRecord {
  const { startedAt, ...won } = winner.active!
  const drawing = won.drawing ?? (!replaced && other.active?.id === won.id ? other.active.drawing : null)
  const refs: EndedLessonAttempt[] = [...winner.ended, ...other.ended]
  if (other.active) {
    const { id, origin } = other.active
    if (other.active.drawing !== null && (replaced || other.active.drawing === drawing)) {
      refs.push({ id, drawing: other.active.drawing, updatedAt: other.slot?.updatedAt ?? null, ...(origin ? { origin } : {}) })
    }
  }
  // Every library knows a drawing by its creation time. Draw again's own ID says more than a name made from that time.
  const named = ({ id }: { id: string }) => !id.startsWith('first-')
  const own = refs.filter((ref) => drawing !== null && ref.drawing === drawing)
  const id = (named(won) ? won : own.find(named) ?? won).id
  const origin = won.origin ?? own.find((ref) => ref.origin)?.origin

  const byDrawing = new Map<string, EndedLessonAttempt>()
  for (const ref of refs) {
    if (ref.drawing === null || ref.drawing === drawing) continue
    const known = byDrawing.get(ref.drawing)
    const knownOrigin = known?.origin ?? ref.origin
    byDrawing.set(ref.drawing, {
      id: known && (named(known) || !named(ref)) ? known.id : ref.id, drawing: ref.drawing, updatedAt: known?.updatedAt ?? ref.updatedAt,
      ...(knownOrigin ? { origin: knownOrigin } : {}),
    })
  }
  const ids = new Set([id])
  const ended: EndedLessonAttempt[] = []
  // A drawing always goes before an empty attempt with its ID. Two devices can each draw in one empty attempt, and then
  // only the first keeps the ID: the other is named by its drawing.
  for (const ref of [...byDrawing.values(), ...refs.filter((ref) => ref.drawing === null)]) {
    const names = ref.drawing === null ? [ref.id] : [ref.id, firstAttemptId(ref.drawing), `drawing-${ref.drawing}`]
    const name = names.find((candidate) => !ids.has(candidate))
    if (!name) continue
    ids.add(name)
    ended.push({ ...ref, id: name })
  }
  return { active: { id, startedAt, ...(origin ? { origin } : {}) }, ended: ended.slice(-maxEndedAttempts) }
}

/** `record` once `drawing`, which an older app put in the lesson, is the active attempt instead of the one with `left`. */
export function withActiveDrawing(record: LessonAttemptRecord, left: SavedPracticeSession | null, drawing: SavedPracticeSession): LessonAttemptRecord {
  const { createdAt } = drawing
  return mergeLessonRecord(
    { active: { id: firstAttemptId(createdAt), startedAt: createdAt, drawing: createdAt }, ended: [], slot: drawing },
    { active: { ...record.active, drawing: left?.createdAt ?? null }, ended: record.ended, slot: left }, true,
  )
}

/** `record` once an older app's Draw again ended `drawing`, the active attempt's, and left the lesson empty. */
export function withRestartedLesson(record: LessonAttemptRecord, drawing: SavedPracticeSession): LessonAttemptRecord {
  return mergeLessonRecord(
    { active: emptySuccessor(drawing.createdAt, drawing.updatedAt), ended: [], slot: null },
    { active: { ...record.active, drawing: drawing.createdAt }, ended: record.ended, slot: drawing }, true,
  )
}

/**
 * `record` with the origin of each drawing an older backup brought as an archive. Every device that restores that file
 * saves the same one, so they can tell it is one attempt whatever is drawn later.
 */
export function withArchiveOrigins(record: LessonAttemptRecord, archives: readonly SavedPracticeSession[], active: string | null): LessonAttemptRecord {
  const added = archives.filter(({ createdAt }) => createdAt !== active).map((archive) => ({
    id: firstAttemptId(archive.createdAt), drawing: archive.createdAt, updatedAt: lessonArchiveParts(archive.sessionId)?.endedAt ?? archive.updatedAt,
    origin: lessonDrawingOrigin(archive),
  }))
  return mergeLessonRecord({ active: { ...record.active, drawing: active }, ended: record.ended, slot: null }, { active: null, ended: added, slot: null }, false)
}

// --- In a backup ------------------------------------------------------------------------------------------------------

/** A lesson's active attempt as a backup carries it: the step, and the exact drawing revision the step belongs to. */
export type BackupLessonAttempt = LessonAttemptRecord & {
  lessonId: string
  step: number
  drawing: { createdAt: string; updatedAt: string } | null
}

type Library = { drawings: readonly SavedPracticeSession[]; progress: LessonProgress }

/** A drawing's lesson and whether it is the active drawing or an archive. Undefined for any other drawing. */
export function lessonDrawingRole({ sessionId, createdAt }: SavedPracticeSession) {
  const lesson = sessionId.startsWith('lesson:') ? drawingLessonById(sessionId.slice('lesson:'.length)) : undefined
  if (lesson) return { lesson, archived: false }
  const archive = lessonArchiveParts(sessionId)
  return archive?.createdAt === savedTime(createdAt) ? { lesson: archive.lesson, archived: true } : undefined
}

/**
 * The drawings and attempt records for a new backup. A lesson whose record disagrees with its drawings goes without one.
 * A drawing an interrupted Draw again left in the slot is already in the backup as its archive, so it isn't sent twice.
 */
export function exportLessonAttempts({ drawings, progress }: Library) {
  const leftovers = new Set<SavedPracticeSession>()
  const lessonAttempts = Object.entries(progress.lessonAttempts?.byLessonId ?? {}).flatMap(([lessonId, record]): BackupLessonAttempt[] => {
    const own = drawings.filter((drawing) => lessonDrawingRole(drawing)?.lesson.id === lessonId)
    const step = progress.stepByLessonId[lessonId] ?? 0
    const side = lessonSide({
      slot: own.find(({ sessionId }) => sessionId === `lesson:${lessonId}`) ?? null,
      archives: own.filter(({ sessionId }) => sessionId !== `lesson:${lessonId}`), record, step,
    })
    if (side.problem || !side.active) return []
    if (side.leftover) leftovers.add(side.leftover)
    const { slot, active } = side
    const { active: current, ended } = mergeLessonRecord(side, { ...side, active: null, ended: [] }, false)
    const drawing = active.drawing !== null && slot ? { createdAt: slot.createdAt, updatedAt: slot.updatedAt } : null
    return [{ lessonId, step, drawing, active: current, ended }]
  })
  return { drawings: drawings.filter((drawing) => !leftovers.has(drawing)), lessonAttempts }
}

/**
 * The records a backup carries, checked against its own drawings. One that is damaged or disagrees is listed in
 * `damaged`, and the restore then treats that lesson as ambiguous. Nothing here rejects the other drawings. `expected`: the
 * app that wrote the file always writes the section, so without it something is missing.
 */
export function parseBackupLessonAttempts(value: unknown, drawings: readonly SavedPracticeSession[], expected = false) {
  const lessonsHere = () => [...new Set(drawings.flatMap((drawing) => lessonDrawingRole(drawing)?.lesson.id ?? []))]
  if (value === undefined && !expected) return { attempts: [], damaged: [] }
  if (!Array.isArray(value) || value.length > 5000) return { attempts: [], damaged: lessonsHere() }
  const attempts = new Map<string, BackupLessonAttempt>()
  const damaged = new Set<string>()
  for (const item of value as Partial<BackupLessonAttempt>[]) {
    const lesson = typeof item?.lessonId === 'string' ? drawingLessonById(item.lessonId) : undefined
    if (typeof item?.lessonId !== 'string') return { attempts: [], damaged: lessonsHere() }
    if (!lesson) continue // A lesson only a newer app has.
    const record = parseLessonAttemptRecord(item)
    const slot = drawings.find(({ sessionId }) => sessionId === `lesson:${lesson.id}`)
    const named = item.drawing
    // A new attempt that is still empty says so. Leaving the drawing out doesn't.
    const matches = slot ? isTime(named?.createdAt) && isTime(named?.updatedAt) && savedTime(named.createdAt) === slot.createdAt && savedTime(named.updatedAt) === slot.updatedAt
      : named === null
    const validStep = typeof item.step === 'number' && Number.isInteger(item.step) && item.step >= 0 && item.step < lesson.stepCount
    if (!record || !matches || !validStep || attempts.has(lesson.id)
      || (slot && record.ended.some(({ drawing }) => drawing === slot.createdAt))) {
      damaged.add(lesson.id)
      continue
    }
    attempts.set(lesson.id, { lessonId: lesson.id, step: item.step!, drawing: slot ? { createdAt: slot.createdAt, updatedAt: slot.updatedAt } : null, ...record })
  }
  for (const id of lessonsSharingAttempts([...attempts].map(([id, record]) => [id, record] as const))) damaged.add(id)
  return { attempts: [...attempts.values()].filter(({ lessonId }) => !damaged.has(lessonId)), damaged: [...damaged] }
}
