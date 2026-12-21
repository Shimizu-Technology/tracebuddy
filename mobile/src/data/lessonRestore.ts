// Restoring one lesson from a backup: which attempt stays active, where every other attempt's drawing goes, and the step
// that belongs with the active one. Nothing is written here until the whole lesson is decided, and then it is one change.
import type { SavedPracticeSession } from '../../practiceStorageModel'
import type { DrawingLessonMetadata } from '../../../shared/lessons/drawingLessons'
import { DrawingPhotoReadError } from './drawingRestoreIdentity'
import { hasDrawingContent } from './drawingSession'
import type { SamePhoto } from './drawingSession'
import { asOwnArchive, isNewerDrawing, placeForArchive } from './lessonArchivePlace'
import type { LessonArchive } from './lessonArchivePlace'
import { keepsEveryMark } from './lessonArtworkInvariant'
import {
  canJoinLesson, decideLessonRole, isSameDrawingHere, isSoundLessonRecord, lessonArchiveParts, lessonDrawingOrigin, lessonDrawingRole, lessonPlace, lessonSide,
  mergeLessonRecord, sameLessonPlace, sharesAttempt, withArchiveOrigins,
} from './lessonAttempts'
import type { BackupLessonAttempt, LessonPlace, LessonProgress } from './lessonAttempts'
import { lessonSlotId, samePhotoIn, unreadableLessonRecord } from './lessonRestoreReplay'
import type { LessonChange, LessonRecordState, StickerPhotos } from './lessonRestoreReplay'
import { isUnreadableDrawingRecordError } from './previousWorkRecord'

/** Shared rule for storage reconciliation and lesson selection: unverified photo data may never authorize a takeover. */
export const photoAllowsTakeover = (photo: { readable: boolean }) => photo.readable

/** One version of a drawing against the one here. `session` is what to keep instead, or null when nothing changes. */
export type ReconciledDrawing = {
  outcome: 'added' | 'updated' | 'unchanged' | 'skipped'
  session: SavedPracticeSession | null
  /** The backup's version won, not only a photo it supplied. */
  newer: boolean
  withoutPhoto: ReadonlySet<string>
  /** Slots whose backup photo failed verification because of a transient read failure rather than known loss/corruption. */
  unknownPhoto: ReadonlySet<string>
  /** Skipped for a permanent reason (such as an omitted paperPhoto), even if another photo also failed verification. */
  permanentSkip?: true
  /** Skipped while a local photo could not be read to verify whether it is lost, so retrying the same backup may unblock it. */
  blockedByUnknownLocal?: true
}

export type IdentifiedPhotos = {
  photos: StickerPhotos
  /** Local or incoming photo URIs/refs whose content or decodability could not be resolved due to a transient failure. */
  unknown: ReadonlySet<string>
}

export type LessonRestoreIO = {
  readDrawing: (id: string) => Promise<SavedPracticeSession | null>
  listDrawingIds: () => Promise<string[]>
  /** True when the newer record file is damaged (no valid `.previous`) and `readDrawing` fell back to an older row. */
  isRecordFileDamaged?: (id: string) => Promise<boolean>
  /** With a lesson, what an interrupted Draw again or Delete left of that one is settled first. */
  readLessonProgress: (lessonId?: string) => Promise<LessonProgress>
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

/** `added`: this restore brings it, so it isn't an earlier copy of anything else in the backup. */
type Kept = LessonArchive & { added?: true }

/**
 * `report` gets each backup drawing once, after the lesson is committed: what became of it, or `conflict` when it was
 * left out because nothing proves how it relates to the work here. `reportLesson` is for a conflict that leaves no drawing
 * out: the backup says that the lesson was started over (`restarted`), or its record for the lesson is damaged.
 * `identifyPhotos` compares the sticker photos of both sides. What it returns also gets the photos `reconcile` restores.
 */
export async function restoreLesson(
  { lesson, drawings, attempt, damaged, step: incomingStep }: IncomingLesson,
  io: LessonRestoreIO,
  reconcile: (incoming: SavedPracticeSession, local: SavedPracticeSession | null) => Promise<ReconciledDrawing>,
  report: (drawing: SavedPracticeSession, result: ReconciledDrawing | 'conflict') => void,
  reportLesson: (restarted: boolean) => void,
  identifyPhotos: (here: readonly SavedPracticeSession[], incoming: readonly SavedPracticeSession[]) => Promise<IdentifiedPhotos>,
  deleted: readonly SavedPracticeSession[] = [],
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

  const progress = await io.readLessonProgress(lesson.id)
  const placeBefore = lessonPlace(progress, lesson.id)
  const here = await read(slotId)
  const slotDamaged = here !== null && Boolean(await io.isRecordFileDamaged?.(slotId))
  // Every archive of the lesson, after the restore. An attempt can have more than one (`placeForArchive`).
  const kept: Kept[] = []
  const archives: SavedPracticeSession[] = []
  for (const id of await io.listDrawingIds()) {
    const parts = lessonArchiveParts(id)
    if (parts?.lesson.id !== lesson.id) continue
    const current = await read(id)
    if (current && lessonDrawingRole(current)?.archived !== true) continue // Its content isn't what its ID says.
    if (!current) continue
    archives.push(current)
    kept.push({ id, drawing: current })
  }
  const lessonDeleted = deleted.filter((item) => lessonArchiveParts(item.sessionId)?.lesson.id === lesson.id)
  const deletedIds = new Set(deleted.map(({ sessionId }) => sessionId))
  const { photos, unknown } = await identifyPhotos([...(here ? [here] : []), ...archives, ...lessonDeleted], drawings)
  const samePhoto = samePhotoIn(photos)
  // For a drawing that goes through `reconcile`, which gives the one that stays the photo it lacks or says it can't.
  const sameOrMissing: SamePhoto = (there, mine) => photos[there] === null || samePhoto(there, mine)
  const sameOrUnknown: SamePhoto = (there, mine) => samePhoto(there, mine) || unknown.has(there) || unknown.has(mine)
  const photoIdentityDecidesArchive = (stays: SavedPracticeSession, goes: SavedPracticeSession) =>
    unknown.size > 0 && !keepsEveryMark(stays, goes, true, samePhoto) && keepsEveryMark(stays, goes, true, sameOrUnknown)
  const keptOf = (createdAt: string) => kept.filter(({ drawing }) => drawing.createdAt === createdAt)
  const slotUnreadable = before.get(slotId) === unreadableLessonRecord
  const side = lessonSide({ slot: here, archives, ...placeBefore })
  // A drawing nobody can read is still in the lesson, so its archives don't show that a Draw again emptied it.
  const local = slotUnreadable && side.active?.inferred ? { ...side, active: null } : side
  const theirs = drawings.filter((drawing) => lessonDrawingRole(drawing)?.archived)
  const incoming = lessonSide({
    slot: drawings.find(({ sessionId }) => sessionId === slotId) ?? null, archives: theirs, record: attempt, step: attempt?.step ?? incomingStep, damaged,
  })

  let role = decideLessonRole(local, incoming)
  // Bytes nobody can read give way to a whole drawing, never to an empty attempt.
  if (slotUnreadable && !incoming.problem && role.by === 'time' && incoming.slot) role = { active: 'incoming', by: 'record' }
  if (slotUnreadable && role.active === 'incoming' && !incoming.slot) role = { active: 'conflict', by: 'record' }

  let fromBackup = !incoming.slot ? null
    : role.active === 'incoming' ? await reconcile(incoming.slot, null)
      : role.active === 'same' ? await reconcile(incoming.slot, local.slot) : null
  // An unrelated drawing whose photo isn't verified readable never takes over from one that is here, even if it is newer.
  // When that photo failed only because of a transient read or decode failure, stop before staging so a clean retry can decide.
  if (fromBackup && !photoAllowsTakeover({ readable: fromBackup.withoutPhoto.size === 0 }) && role.by === 'time' && local.slot) {
    if (fromBackup.unknownPhoto.size) throw new DrawingPhotoReadError(`Photo readability is unknown for lesson ${lesson.id}`)
    role = { active: 'local', by: 'time' }
    fromBackup = null
  }
  if (role.active === 'same' && fromBackup?.outcome === 'skipped' && fromBackup.unknownPhoto.size) {
    throw new DrawingPhotoReadError(`Photo readability is unknown for lesson ${lesson.id}`)
  }

  // With a damaged record nothing from the backup's lesson can be placed next to the one here, so all of it stays out.
  const leaveOut = incoming.problem && role.active === 'conflict'
  const results: [SavedPracticeSession, ReconciledDrawing | 'conflict'][] = []
  let slot = role.active === 'incoming' ? null : role.active === 'conflict' ? here : local.slot
  // One attempt that went on apart: the newer version is in the lesson, and the other is a picture of its own unless the
  // newer one shows all of it. A photo from the backup can also replace one here that can't be read for now.
  const sameSlot = role.active === 'same' && incoming.slot !== null
  const replacesSlot = role.active === 'incoming' || (sameSlot && fromBackup!.session !== null)
  let step = placeBefore.step

  const theirIds = new Set(theirs.map(({ sessionId }) => sessionId))
  const isTaken = (id: string) => before.has(id) || theirIds.has(id) || deletedIds.has(id) || kept.some((archive) => archive.id === id)
  let staleSlot = false

  // This device's drawing leaves the slot: it goes to My drawings, unless what stays already has all of it.
  if (replacesSlot && local.slot && hasDrawingContent(local.slot) && !(sameSlot && keepsEveryMark(fromBackup!.session ?? local.slot, local.slot, true, samePhoto))) {
    if (sameSlot && photoIdentityDecidesArchive(fromBackup!.session ?? local.slot, local.slot)) {
      throw new DrawingPhotoReadError(`Photo identity is unknown for lesson ${lesson.id}`)
    }
    const leaving = local.slot
    const isCoveredByDeleted = (same: SamePhoto) => (local.hidden !== undefined || slotDamaged)
      && lessonDeleted.some((item) => item.createdAt === leaving.createdAt && isSameDrawingHere(item, leaving) && keepsEveryMark(item, leaving, false, same))
    const staleInDeleted = isCoveredByDeleted(samePhoto)
    if (!staleInDeleted && unknown.size > 0 && isCoveredByDeleted(sameOrUnknown)) {
      throw new DrawingPhotoReadError(`Photo identity is unknown for lesson ${lesson.id}`)
    }
    if (staleInDeleted) {
      staleSlot = true
    } else {
      const place = placeForArchive(leaving, keptOf(leaving.createdAt), undefined, undefined, samePhoto)
      if (place.kind === 'own' && unknown.size > 0
        && placeForArchive(leaving, keptOf(leaving.createdAt), undefined, undefined, sameOrUnknown).kind !== 'own') {
        throw new DrawingPhotoReadError(`Photo identity is unknown for lesson ${lesson.id}`)
      }
      if (place.kind === 'replace') place.archive.drawing = leaving
      if (place.kind !== 'own') place.archive.needed = true
      if (place.kind === 'own') {
        // At the ID of the backup's own earlier copy, if it has one, so both devices keep one archive up to date.
        const copy = theirs.find((drawing) => !before.has(drawing.sessionId) && !deletedIds.has(drawing.sessionId) && drawing.createdAt === leaving.createdAt && sharesAttempt(local, incoming, leaving.createdAt)
          && keepsEveryMark(leaving, drawing, false, sameOrMissing) && (isNewerDrawing(leaving, drawing) || keepsEveryMark(drawing, leaving, false, sameOrMissing)))
        const own = copy ? { ...leaving, sessionId: copy.sessionId } : await asOwnArchive(leaving, slotId, isTaken)
        kept.push({ id: own.sessionId, drawing: own, needed: true })
      }
    }
  }

  const unchanged: ReconciledDrawing = { outcome: 'unchanged', session: null, newer: false, withoutPhoto: new Set(), unknownPhoto: new Set() }
  const sameContent = (a: SavedPracticeSession, b: SavedPracticeSession | null | undefined) =>
    Boolean(b) && lessonDrawingOrigin(a) === lessonDrawingOrigin(b!) && keepsEveryMark(b!, a, false, samePhoto)

  /**
   * A drawing whose attempt isn't active here. Every picture is kept outside the lesson, and its newest whole version
   * only once. `id`: the drawing is one of the backup's archives. Those are separate pictures there, so they are only
   * compared with what this device had, never with each other.
   */
  async function keepArchived(drawing: SavedPracticeSession, id?: string): Promise<ReconciledDrawing | 'conflict'> {
    if (!hasDrawingContent(drawing)) return unchanged
    if (leaveOut) return [here, ...keptOf(drawing.createdAt).map((archive) => archive.drawing)].some((known) => sameContent(drawing, known)) ? unchanged : 'conflict'
    // The backup only shows that it was archived once, not that this device's lesson was started over. Or only the time
    // matches, and then it isn't put next to the lesson as if they were one attempt.
    const unrelated = !canJoinLesson(local, incoming, drawing.createdAt)
    if (slot?.createdAt === drawing.createdAt && (unrelated || (incoming.slot?.createdAt !== drawing.createdAt && !keptOf(drawing.createdAt).length))) {
      return sameContent(drawing, slot) ? unchanged : 'conflict'
    }
    if (role.active === 'conflict' && unrelated && keptOf(drawing.createdAt).some(({ added }) => !added)) return 'conflict'
    const known = keptOf(drawing.createdAt).filter((archive) => id === undefined || !archive.added)
    const place = placeForArchive(drawing, known, id, id === undefined ? undefined : theirIds, sameOrMissing)
    if (place.kind === 'own' && unknown.size > 0
      && placeForArchive(drawing, known, id, id === undefined ? undefined : theirIds, sameOrUnknown).kind !== 'own') {
      throw new DrawingPhotoReadError(`Photo identity is unknown for lesson ${lesson.id}`)
    }
    if (place.kind !== 'own') {
      // An archive that has every mark can still lack a photo the backup has, whichever of them is newer.
      const version = place.kind === 'held' ? { ...drawing, updatedAt: place.archive.drawing.updatedAt } : drawing
      const result = await reconcile(version, place.archive.drawing)
      // Newer, but without a photo the archive here still has: neither has everything, so both stay. The same when the
      // photo it lacked went to another of its stickers.
      const whole = result.session ?? place.archive.drawing
      const keepsBoth = keepsEveryMark(whole, drawing, true, samePhoto) && (place.kind === 'held' || keepsEveryMark(whole, place.archive.drawing, true, samePhoto))
      if (result.outcome !== 'skipped' && keepsBoth) {
        if (place.archive.id !== id) place.archive.needed = true
        if (result.session) place.archive.drawing = result.session
        return result
      }
      if (result.unknownPhoto.size > 0) throw new DrawingPhotoReadError(`Photo readability is unknown for lesson ${lesson.id}`)
    }
    const result = await reconcile(drawing, null)
    // Bytes nobody can read give way to the backup's copy of that same archive. Any other file keeps its ID.
    const free = id !== undefined && (!before.has(id) || before.get(id) === unreadableLessonRecord) && !kept.some((archive) => archive.id === id)
    const session = result.session!
    const archive = free ? session : await asOwnArchive(session, slotId, isTaken)
    kept.push({ id: free ? id : archive.sessionId, drawing: archive, added: true })
    return result
  }

  // The backup's archives first: its lesson drawing can be a newer version of one of them.
  const archiveResults: typeof results = []
  for (const drawing of theirs) archiveResults.push([drawing, await keepArchived(drawing, drawing.sessionId)])

  if (incoming.slot) {
    const drawing = incoming.slot
    let result: ReconciledDrawing | 'conflict'
    if (role.active === 'conflict') {
      const shown = !incoming.problem && keptOf(drawing.createdAt).some((archive) => keepsEveryMark(archive.drawing, drawing, false, samePhoto))
      result = sameContent(drawing, here) || shown ? unchanged : 'conflict'
    }
    else if (role.active === 'local') result = await keepArchived(drawing)
    else {
      result = fromBackup!
      slot = result.session ?? slot
      if (role.active === 'incoming') step = incoming.problem ? 0 : incoming.step ?? 0
      // One attempt: the step goes with the version that won. The same revision on both sides has seen both steps.
      else if (result.newer) step = incoming.step ?? step ?? 0
      else if (slot && !keepsEveryMark(slot, drawing, true, samePhoto)) {
        if (photoIdentityDecidesArchive(slot, drawing)) throw new DrawingPhotoReadError(`Photo identity is unknown for lesson ${lesson.id}`)
        result = await keepArchived(drawing)
      }
      else if (drawing.updatedAt === local.slot?.updatedAt) step = Math.max(step ?? 0, incoming.step ?? 0)
    }
    results.push([drawing, result])
  } else if (!incoming.active && !incoming.problem && !local.active && archives.length === 0 && !step) step = incoming.step ?? step // Nothing here to mix it with.
  else if (role.active === 'incoming') step = incoming.problem ? (drawings.length ? 0 : step) : incoming.step ?? 0
  else if (role.active === 'same' && !local.slot) step = Math.max(step ?? 0, incoming.step ?? 0)
  results.push(...archiveResults)
  if (incoming.leftover) results.push([incoming.leftover, await keepArchived(incoming.leftover)])

  // The creation time of the active attempt's drawing. An old copy that shows through isn't that attempt's.
  const open = local.hidden && slot === here ? null : slot?.createdAt ?? null
  let { record } = placeBefore
  // An old copy that shows through says nothing about the attempt that was here: its record does.
  const replacedSide = local.hidden ? { active: { ...local.hidden.active, drawing: null }, ended: local.hidden.ended, slot: null } : local
  if (role.active === 'incoming' && incoming.active) record = mergeLessonRecord(incoming, replacedSide, true)
  if (role.active === 'same') record = mergeLessonRecord(local, incoming, false)
  if (role.active === 'local' && local.active && incoming.active) record = mergeLessonRecord(local, incoming, true)
  if (!attempt && !damaged && role.active !== 'conflict') {
    // Every drawing that ends up outside the lesson, including the backup's active one when the lesson here stays. A
    // lesson here without a record gets one, as long as a drawing shows which attempt is active.
    const adopted = results.flatMap(([drawing, result]) =>
      result !== 'conflict' && hasDrawingContent(drawing) && drawing.createdAt !== open ? [drawing] : [])
    const known = record ?? (local.active?.drawing && role.active === 'local' ? mergeLessonRecord(local, { active: null, ended: [], slot: null }, false) : undefined)
    if (known && adopted.length) record = withArchiveOrigins(known, adopted, open)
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
  for (const { id, drawing } of kept) write(id, drawing)
  if (slot || !slotUnreadable) write(slotId, slot)
  const placeAfter: LessonPlace = { ...(step === undefined ? {} : { step }), ...(record ? { record } : {}) }
  let committed = true
  if (records.length > 0 || !sameLessonPlace(placeBefore, placeAfter)) {
    const completed = local.leftover !== null || (role.active === 'incoming' && local.slot?.lessonFinished === true)
    const unreadable = slotUnreadable && !slot
    committed = (record === placeBefore.record || isSoundLessonRecord(progress, lesson.id, record!, open)) && await io.commitLesson({
      kind: 'lesson-restore', lessonId: lesson.id, records, by: role.by, archives: [...before.keys()].filter((id) => id !== slotId),
      slot: {
        from: here?.createdAt ?? null, to: open,
        state: unreadable ? unreadableLessonRecord : slot && io.drawingDigest({ ...slot, sessionId: slotId }),
        ...(staleSlot ? { stale: true as const } : {}),
      },
      progress: { before: placeBefore, after: placeAfter, completed }, ...(Object.keys(photos).length ? { photos } : {}),
    })
  }
  // A change that contradicts itself is a conflict like any other: only what was already here is still here.
  const reported = committed ? results : results.map(([drawing, result]) =>
    [drawing, result !== 'conflict' && result.outcome === 'unchanged' ? result : 'conflict'] as const)
  for (const [drawing, result] of reported) report(drawing, result)
  // A damaged record can't say that the lesson was started over, so only drawings can be left out, and those are reported
  // above. Without any, the record was all there was.
  const restartLeftOut = role.active === 'conflict' && !incoming.slot && (!incoming.problem || drawings.length === 0)
  if ((restartLeftOut || !committed) && !reported.some(([, result]) => result === 'conflict')) reportLesson(restartLeftOut && !incoming.problem)
}
