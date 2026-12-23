// Recently Deleted (#107): the last marks of a drawing that a grown-up deleted or started over, kept on this device until
// a grown-up brings them back or removes them for good.
//
// One file holds one drawing, and it is published before the drawing in My drawings is touched. So there is a single rule
// for whatever an interruption leaves: a drawing that is still in My drawings as it was never finished leaving, and one that
// is there exactly as it was kept has already come back. In both cases the copy here goes. Neither can lose the drawing.
//
// Each stored photo the drawing uses is copied beside it first, once for all the drawings that share it. The photo itself
// stays where it is, and the cleanup of this build keeps it, but the released app's cleanup doesn't know about these
// drawings and deletes it. The copy puts it back. Each file names the photos that were copied for it, so a photo that was
// already gone then is never mistaken for one that was lost here.
//
// A lesson that has started again keeps its newer drawing and step. The older one comes back as a picture of its own (#108).
// Its file first names the ID that picture gets, so however often that is interrupted, there is only ever one. From then on
// the ID belongs to that file: nothing else in the app makes one like it, so whatever is there is that picture.
import type { SavedPracticeSession } from '../../practiceStorageModel'
import { hasDrawingMarks, holdsWork } from './drawingWork'
import { asOwnArchive, placeForArchive } from './lessonArchivePlace'
import type { LessonArchive } from './lessonArchivePlace'
import { keepsEveryMark } from './lessonArtworkInvariant'
import {
  isSameDrawingHere, lessonArchiveParts, lessonPlace, parseLessonPlace, parseLessonProgress, settleUnfinishedLesson, withRecoveredLesson,
} from './lessonAttempts'
import type { LessonPlace } from './lessonAttempts'
import { lessonSlotId } from './lessonRestoreReplay'
import { digestReplayPayload, LibraryReplayRepairError, recentlyDeletedPhotoPrefix, recentlyDeletedPrefix } from './libraryReplay'
import type { LibraryReplayStore } from './libraryReplay'
import { drawingImageUris } from './practiceImageCleanup'
import { isUnreadableDrawingRecordError } from './previousWorkRecord'
import type { createReefRecovery } from './reefRecovery'
import type { ReefSceneSnapshot } from './reefScenePersistence'
import { learningProgressKey } from './storageKeys'

/** `delete`: from My drawings. `start-over`: the page was cleared to begin again. */
export type DeletedReason = 'delete' | 'start-over'

export type RecentlyDeletedItem = {
  /** Names the item, and nothing else about it. */
  key: string
  session: SavedPracticeSession
  deletedAt: string
  reason: DeletedReason
  /** Of a lesson's active drawing: the step and attempt it was at. */
  place?: LessonPlace
  photo: 'available' | 'lost' | 'marks-only'
}

/**
 * `photos`: what was copied for it. A file from before that was recorded has none. `copy`: the ID of the picture it is coming
 * back as, saved before that picture is. Nothing had that ID then, and nothing else gets it.
 */
type StoredItem = Omit<RecentlyDeletedItem, 'photo'> & { replaces: readonly string[]; photos?: readonly string[]; copy?: string }

/** A photo that was copied for a drawing is gone, and so is its copy. Trying again doesn't change that. */
class LostPhotoError extends Error {}

/** A Recently Deleted file couldn't be read for now. Trying again usually works. */
export class TransientRecentlyDeletedReadError extends Error {
  constructor(message = 'A recovery copy could not be read') {
    super(message)
    this.name = 'TransientRecentlyDeletedReadError'
  }
}

export const isTransientRecentlyDeletedReadError = (error: unknown): error is TransientRecentlyDeletedReadError =>
  error instanceof Error && error.name === 'TransientRecentlyDeletedReadError'

/**
 * `copied`: its lesson has started again, so it is a picture of its own in My drawings, and the lesson is as it was.
 * `diverged`: another version of the same drawing is in My drawings with different marks. Both stay untouched.
 * `taken`: another drawing is where this one was. Both stay as they are.
 * `missing`: it isn't in Recently Deleted any more. `photo-lost`: a photo that was kept for it can't be put back, so it
 * stays in Recently Deleted with whatever is left of that photo.
 */
export type RecoverOutcome = 'restored' | 'copied' | 'diverged' | 'taken' | 'missing' | 'photo-lost' | 'changed'

export type RemoveDeletedTarget = { kind: 'drawing'; item: RecentlyDeletedItem } | { kind: 'unreadable'; key: string }
export type RemoveDeletedOutcome = 'removed' | 'changed' | 'revoked'
export type RestoreMarksApproval = { item: RecentlyDeletedItem; isCurrent: () => boolean }

/** The stored photos. `path` is a photo's place under Documents, or null for anything that isn't one. */
export type DeletedPhotoFiles = {
  path: (uri: string) => string | null
  exists: (path: string) => Promise<boolean>
  /** As base64. */
  read: (path: string) => Promise<string>
  /** Puts back a photo that isn't there: all of it, or nothing. */
  restore: (path: string, base64: string) => Promise<void>
}

const photoName = (path: string) => `${recentlyDeletedPhotoPrefix}${digestReplayPayload(path)}.json`

function photoBytes(raw: string | null, path: string) {
  try {
    const value = JSON.parse(raw ?? '') as { version?: unknown; path?: unknown; base64?: unknown }
    return value.version === 1 && value.path === path && typeof value.base64 === 'string' ? value.base64 : undefined
  } catch { return undefined }
}

/** A drawing keeps its name when its file moves to the other one, so a key from an earlier list still finds it. */
const nameOf = (key: string) => key.replace(/(\.again)?\.json$/, '')
/** Whether two keys are one drawing's. */
export const isSameDeletedKey = (a: string, b: string) => nameOf(a) === nameOf(b)

const lessonOf = (sessionId: string) => sessionId.startsWith(lessonSlotId('')) ? sessionId.slice(lessonSlotId('').length) : undefined
const isSameArchiveVersion = (live: SavedPracticeSession, stored: SavedPracticeSession) =>
  Boolean(lessonArchiveParts(stored.sessionId)) && live.createdAt === stored.createdAt && isSameDrawingHere(live, stored)

export function createRecentlyDeleted({ replay, storage, normalize, signature, readCopies, readRecord, listIds, writeVerified, removeRecordVerified, photoFiles, reef }: {
  replay: LibraryReplayStore
  storage: { getItem: (key: string) => Promise<string | null>; setItem: (key: string, value: string) => Promise<void> }
  normalize: (value: unknown) => SavedPracticeSession | null
  signature: (session: SavedPracticeSession) => string
  /** Every readable stored version of a drawing. */
  readCopies: (id: string) => Promise<SavedPracticeSession[]>
  readRecord: (id: string) => Promise<SavedPracticeSession | null>
  /** Every ID with a stored drawing, readable or not. */
  listIds: () => Promise<string[]>
  writeVerified: (session: SavedPracticeSession) => Promise<void>
  removeRecordVerified: (id: string) => Promise<void>
  reef: ReturnType<typeof createReefRecovery>
  photoFiles?: DeletedPhotoFiles
}) {
  const digest = (session: SavedPracticeSession) => digestReplayPayload(signature(session))
  // False until every item has been checked against My drawings once in this run, and again after anything failed.
  let settled = false
  // Deletes that failed while the app was running: the editor still has those marks, so only the copy here may go.
  const cancelled = new Set<string>()
  // The drawing `keepWhile` is taking away. Its new file is there before it is gone, which looks like one that came back.
  let leavingId: string | undefined
  // A backup confirmed before a permanent removal must be confirmed again if it was waiting for the library queue.
  let removalRevision = 0
  // What came back as a picture of its own in this run, by name, and the picture's ID. Only to say so.
  const returned = new Map<string, string>()

  /** A drawing's file is named from the drawing. The second name lets a new file be complete before the earlier one goes. */
  const namesFor = (session: SavedPracticeSession) => ['', '.again'].map((again) => `${recentlyDeletedPrefix}${digest(session)}${again}.json`)

  const contentsOf = ({ session, deletedAt, reason, replaces, photos, place, copy }: Omit<StoredItem, 'key'>) => JSON.stringify({
    version: 1, operationId: 'recently-deleted', label: reason, session,
    deleted: { at: deletedAt, reason, replaces, photos, ...(place ? { place } : {}), ...(copy ? { copy } : {}) },
  })

  const photoPaths = (session: SavedPracticeSession) =>
    [...new Set(drawingImageUris(session).map((uri) => photoFiles?.path(uri)).filter((path): path is string => Boolean(path)))]

  /** The photos a drawing can get back from here, and the copies that aren't there yet. One already gone has nothing to copy. */
  async function copyPhotos(session: SavedPracticeSession) {
    const photos: string[] = []
    const copies: { name: string; value: string }[] = []
    for (const path of photoPaths(session)) {
      const name = photoName(path)
      // A photo's file never changes, so a whole copy is always the right one.
      const isCopied = photoBytes(await replay.readRecoveryFile(name), path) !== undefined
      if (!isCopied && !await photoFiles!.exists(path)) continue
      photos.push(path)
      if (!isCopied) copies.push({ name, value: JSON.stringify({ version: 1, path, base64: await photoFiles!.read(path) }) })
    }
    return { photos, copies }
  }

  /** Missing photos, with bytes when they can be put back and a loss flag when there used to be a mirror. */
  async function missingPhotos({ session, photos }: StoredItem) {
    const missing: { path: string; bytes: string | undefined; lost: boolean }[] = []
    for (const path of photoPaths(session)) {
      if (await photoFiles!.exists(path)) continue
      const raw = await replay.readRecoveryFile(photoName(path))
      const bytes = photoBytes(raw, path)
      const lost = bytes === undefined && (photos ? photos.includes(path) : raw !== null)
      missing.push({ path, bytes, lost })
    }
    return missing
  }

  function withoutLostPhotos(session: SavedPracticeSession, missing: Awaited<ReturnType<typeof missingPhotos>>) {
    const lost = new Set(missing.filter((photo) => photo.lost).map(({ path }) => path))
    if (lost.size === 0 || !hasDrawingMarks(session)) return undefined
    const isLost = (uri: string) => lost.has(photoFiles!.path(uri) ?? '')
    const next = {
      ...session,
      source: session.source.uploadedImage && isLost(session.source.uploadedImage.uri)
        ? { ...session.source, uploadedImage: undefined } : session.source,
      paperPhoto: session.paperPhoto && isLost(session.paperPhoto.uri) ? undefined : session.paperPhoto,
      stickers: session.stickers.filter((sticker) => sticker.kind !== 'image' || !sticker.uri || !isLost(sticker.uri)),
    }
    // A missing sticker photo may have been the only mark.
    return hasDrawingMarks(next) ? next : undefined
  }

  /** Puts back the photos that the released app deleted: all that can be, also when another one is lost. Only then it says so. */
  async function restorePhotos(item: StoredItem) {
    const missing = await missingPhotos(item)
    for (const { path, bytes } of missing) {
      if (bytes === undefined) continue
      await replay.requireRoomFor('', [bytes], [item.session.sessionId])
      await photoFiles!.restore(path, bytes)
    }
    if (missing.some(({ lost }) => lost)) throw new LostPhotoError('A deleted drawing lost a photo')
  }

  /** Removes the photo copies that no drawing here uses any more. While one can't be read, what it uses isn't known. */
  async function prunePhotoCopies() {
    const names = await replay.listRecentlyDeletedPhotos()
    if (names.length === 0) return
    const { items, unreadableKeys } = await readItems()
    if (unreadableKeys.length > 0) return
    const used = new Set(items.flatMap(({ session }) => photoPaths(session).map(photoName)))
    for (const name of names) if (!used.has(name)) await replay.removeRecentlyDeleted(name)
  }

  /** The next read of the library tries again. */
  const prune = () => prunePhotoCopies().catch(() => { settled = false })

  /** Undefined for damaged bytes. They stay where they are. */
  function parse(name: string, raw: string | null): StoredItem | undefined {
    try {
      const value = JSON.parse(raw ?? '') as { session?: unknown; deleted?: Partial<StoredItem> & { at?: unknown } }
      const session = normalize(value.session)
      const { at, reason, replaces, place, photos, copy } = value.deleted ?? {}
      if (!session || typeof at !== 'string' || !Number.isFinite(Date.parse(at))) return undefined
      const lesson = place === undefined ? undefined : parseLessonPlace(place) ?? undefined
      return {
        key: name, session, deletedAt: at, reason: reason === 'start-over' ? reason : 'delete',
        replaces: Array.isArray(replaces) ? replaces.filter((item) => typeof item === 'string') : [],
        ...(lesson ? { place: lesson } : {}),
        ...(Array.isArray(photos) ? { photos: photos.filter((path) => typeof path === 'string') } : {}),
        ...(typeof copy === 'string' ? { copy } : {}),
      }
    } catch { return undefined }
  }

  /** Two files can hold the same drawing while one replaces the other. */
  function byDrawing(items: readonly StoredItem[]) {
    const drawings = new Map<string, StoredItem[]>()
    for (const item of items) {
      const name = digest(item.session)
      drawings.set(name, [...drawings.get(name) ?? [], item])
    }
    return [...drawings.values()]
  }
  const newestOf = (files: readonly StoredItem[]) => files.reduce((newest, file) => {
    if (cancelled.has(newest.key) !== cancelled.has(file.key)) return cancelled.has(newest.key) ? file : newest
    const later = Date.parse(file.deletedAt) - Date.parse(newest.deletedAt)
    return later > 0 || (later === 0 && file.copy && !newest.copy) ? file : newest
  })

  async function readItems() {
    const items: StoredItem[] = []
    const unreadableKeys: string[] = []
    /** Of those, the ones that may be readable later. */
    const failedKeys: string[] = []
    for (const { name, raw, readFailed } of await replay.listRecentlyDeleted()) {
      if (readFailed) failedKeys.push(name)
      const item = parse(name, raw)
      if (item) items.push(item)
      else unreadableKeys.push(name)
    }
    return { items, unreadableKeys, failedKeys }
  }

  const sameVersion = (stored: StoredItem, shown: RecentlyDeletedItem) =>
    stored.deletedAt === shown.deletedAt && signature(stored.session) === signature(shown.session)

  type Landed = { file: StoredItem; copy: string }
  type RecoveredCopy = Landed & { drawing: SavedPracticeSession }

  /**
   * What is at the IDs these files name for a picture of its own. Only the ID says that it is that picture, whatever was undone
   * or drawn there since. `landed` is the file that names a picture in My drawings. `free`: IDs with no drawing yet. A damaged
   * one is neither: it doesn't count as back, because the kept one is whole, and it isn't ours to delete. `unknown`: reads that failed.
   */
  async function findCopies(files: readonly StoredItem[]) {
    const { deletedAt } = newestOf(files)
    const free: string[] = []
    const unknown: { copy: string; error: unknown }[] = []
    let landed: RecoveredCopy | undefined
    for (const file of files) {
      const { copy } = file
      if (copy === undefined || file.deletedAt !== deletedAt) continue
      try {
        const drawing = await readRecord(copy)
        if (!drawing) free.push(copy)
        else landed ??= { file, copy, drawing }
      } catch (error) {
        if (!isUnreadableDrawingRecordError(error)) unknown.push({ copy, error })
      }
    }
    return { landed, free, unknown }
  }

  /** Both names of a drawing. `last` is the file that still says where its picture is, so a stop before that can be finished. */
  const namesEndingWith = (last: StoredItem) => [...namesFor(last.session).filter((name) => name !== last.key), last.key]

  /** For a picture that is in My drawings, with or without the photos that are lost. The other photos can't wait: their copies go. */
  const restorePhotosLeft = (item: StoredItem) =>
    restorePhotos(item).catch((error: unknown) => { if (!(error instanceof LostPhotoError)) throw error })

  /**
   * The drawing is at `copy`, and `file` is the last of its files that goes. A photo that can't be put back for now stops this.
   * `reefRecord` comes only from a grown-up's own Restore, which brings its reef place back too. Finishing an interrupted
   * restore on its own (at launch or before other library work) never writes the reef (#248): that place stays hidden, as
   * after an older build's restore, until the drawing is sent again.
   */
  async function finishCopy({ file, copy, drawing }: RecoveredCopy, reefRecord: ReefSceneSnapshot | null) {
    await restorePhotosLeft(file)
    if (reefRecord) await reef.restore(file, drawing, reefRecord)
    await remove(namesEndingWith(file))
    returned.set(nameOf(file.key), copy)
  }

  async function isBackAsCopy(key: string) {
    const copy = returned.get(nameOf(key))
    return copy !== undefined && await readRecord(copy).catch(() => null) !== null
  }

  async function permanentlyRemove(
    target: RemoveDeletedTarget, isCurrent: () => boolean,
    removeUnfinished: (ids: readonly string[]) => Promise<RemoveDeletedOutcome>,
    libraryPending: boolean,
  ): Promise<RemoveDeletedOutcome> {
    if (!isCurrent()) return 'revoked'
    const reefRecord = await reef.read()
    const { items, unreadableKeys } = await readItems()
    let key: string
    if (target.kind === 'drawing') {
      const names = new Set([target.item.key, ...namesFor(target.item.session)])
      const files = items.filter((candidate) => names.has(candidate.key))
      // An unreadable alias could hold a copy plan we can't verify. A fresh read can make the removal safe.
      if (!files.length || unreadableKeys.some((name) => names.has(name))) return 'changed'
      const item = newestOf(files)
      if (!sameVersion(item, target.item) || files.some((file) => signature(file.session) !== signature(item.session))) return 'changed'
      const { landed, free, unknown } = await findCopies(files)
      if (unknown.length > 0) throw unknown[0].error
      for (const copy of free) {
        const archive = lessonArchiveParts(copy)
        if (!archive || item.session.sessionId !== lessonSlotId(archive.lesson.id) || archive.createdAt !== item.session.createdAt) return 'changed'
      }
      // What an interrupted recovery left without a picture goes first. A picture that did land is the child's, edited or not.
      // Then the drawing is already back: it stays with its photos, and only what is kept here goes.
      if (free.length > 0) {
        const result = await removeUnfinished(free)
        if (result !== 'removed') return result
      }
      if (landed) await restorePhotosLeft(landed.file)
      // The old name goes before the one that says where the copy is.
      const order = namesEndingWith(landed?.file ?? item)
      key = order.at(-1)!
      for (const other of order.slice(0, -1)) {
        if (!await replay.removeRecentlyDeleted(other, isCurrent)) return 'revoked'
      }
    } else {
      key = target.key
      if (!unreadableKeys.includes(key)) return 'changed'
    }
    if (!isCurrent()) return 'revoked'
    // Persist erasure intent with the fish still attached to its recovery file. The fish is
    // erased only when that file is gone. A failed acknowledgement can be resolved on reopen.
    const removal = await reef.prepareRemoval(
      reefRecord,
      target.kind === 'drawing' ? { key, session: target.item.session, deletedAt: target.item.deletedAt } : { key },
      items,
      libraryPending || unreadableKeys.length > 0,
      isCurrent,
    )
    try {
      if (!await replay.removeRecentlyDeleted(key, isCurrent, removal?.retained)) {
        await removal?.cancel()
        return 'revoked'
      }
    } finally {
      // Also invalidate a queued confirmation if an unlink or its readback reported an ambiguous error.
      removalRevision += 1
      settled = false
    }
    cancelled.delete(key)
    await removal?.finish()
    await prune()
    return 'removed'
  }

  async function remove(keys: readonly string[]) {
    for (const key of keys) {
      await replay.removeRecentlyDeleted(key)
      cancelled.delete(key)
    }
    await prune()
  }

  /**
   * The drawing is in My drawings exactly as it was kept. Its photos and its lesson's step come back first, then the copy goes.
   * Its reef place comes back only with `reefRecord`, from a grown-up's own Restore; finishing on its own never writes the reef
   * (#248, see finishCopy).
   */
  async function finishReturn(item: StoredItem, keys: readonly string[] = namesFor(item.session), reefRecord: ReefSceneSnapshot | null = null) {
    const { session, place } = item
    await restorePhotos(item)
    const lesson = lessonOf(session.sessionId)
    if (lesson !== undefined && place) {
      const raw = await storage.getItem(learningProgressKey)
      const progress = parseLessonProgress(raw)
      const next = withRecoveredLesson(settleUnfinishedLesson(progress, lesson, session), lesson, session, place)
      if (next !== progress) await storage.setItem(learningProgressKey, JSON.stringify(next))
    }
    if (reefRecord) await reef.restore(item, session, reefRecord)
    await remove(keys)
    returned.delete(nameOf(item.key))
  }

  const marksReturnNames = (item: StoredItem) => namesEndingWith(item).map(replay.marksReturnName)

  /** The marks-only decision is staged before writing the drawing. Replay only finishes a write that actually landed. */
  async function marksReturn(planName: string, files: readonly StoredItem[]) {
    const raw = await replay.readRecoveryFile(planName)
    if (raw === null) return undefined
    try {
      const plan = JSON.parse(raw) as { version?: unknown; deletedAt?: unknown; session?: unknown }
      const session = normalize(plan.session)
      // The drawing can have moved to its other file name since. It is the same deletion.
      const file = files.find(({ deletedAt }) => deletedAt === plan.deletedAt)
      if (plan.version === 1 && file && session?.sessionId === file.session.sessionId && hasDrawingMarks(session)) return { file, session }
    } catch { /* A damaged plan cannot authorize a return. */ }
    return undefined
  }

  async function finishMarksReturn(item: StoredItem, session: SavedPracticeSession, reefRecord: ReefSceneSnapshot | null = null) {
    await finishReturn({ ...item, session }, namesEndingWith(item), reefRecord)
    for (const name of marksReturnNames(item)) await replay.removeRecentlyDeleted(name)
  }

  /** One drawing's files: one, or two when replacing an earlier one was interrupted. */
  async function settleItem(files: readonly StoredItem[], plans: ReadonlySet<string>, retryPhotos: () => void) {
    const item = newestOf(files)
    // So that Recently Deleted can show it. Transient photo failures are retried without holding the drawing.
    const loadPreviewPhotos = () => restorePhotos(item).catch((error: unknown) => { if (!(error instanceof LostPhotoError)) retryPhotos() })
    let live: SavedPracticeSession | null
    try { live = await readRecord(item.session.sessionId) } catch (error) {
      if (isUnreadableDrawingRecordError(error)) return loadPreviewPhotos() // The live drawing and the copy both stay.
      throw error
    }
    for (const planName of marksReturnNames(item)) {
      if (!plans.has(planName)) continue
      const marks = await marksReturn(planName, files)
      if (live && marks && signature(live) === signature(marks.session)) return finishMarksReturn(marks.file, marks.session)
      // The approved write never landed. Keep the original and require a new confirmation to try again.
      await replay.removeRecentlyDeleted(planName)
    }
    await loadPreviewPhotos()
    if (live && signature(live) === signature(item.session)) return finishReturn(item)
    const leaving = live ? files.filter(({ replaces }) => replaces.includes(digest(live))) : []
    if (leaving.length === 0) {
      // An older app's Draw again can re-archive a stale slot copy onto an archive ID held in Recently Deleted.
      // Keep the deletion when Recently Deleted already covers `live` (the kept copy is already durable, so removing
      // `live` first is crash-safe); return to My drawings only when `live` has new marks the deleted copy lacks.
      if (live && isSameArchiveVersion(live, item.session)) {
        if (keepsEveryMark(item.session, live, true)) await removeRecordVerified(live.sessionId)
        else if (keepsEveryMark(live, item.session, true)) return finishReturn(item)
      }
      // It is gone, or another drawing has the place now.
      const extra = files.filter((file) => file !== item).map(({ key }) => key)
      return extra.length ? remove(extra) : undefined
    }
    // The marks that were on the page are newer than the ones last saved. The page they were on is gone after a relaunch.
    const unfinished = leaving.find(({ key }) => !cancelled.has(key))
    if (!unfinished) return finishReturn(leaving[0], leaving.map(({ key }) => key))
    await restorePhotos(item)
    await writeVerified(item.session)
    await finishReturn(unfinished)
  }

  /** Before anything reads the library in this run. `failed` gets each drawing that couldn't be settled yet. */
  async function settle(
    failed: (error: unknown, item: Pick<RecentlyDeletedItem, 'session'>) => void,
    removing?: RecentlyDeletedItem,
  ) {
    if (settled) return
    settled = true
    const { items, unreadableKeys, failedKeys } = await readItems().catch((error: unknown) => { settled = false; throw error })
    const plans = new Set(await replay.listMarksReturns().catch((error: unknown) => { settled = false; throw error }))
    const removalNames = removing && new Set([removing.key, ...namesFor(removing.session)])
    // A file that couldn't be read for now can name a copy.
    let left = failedKeys.length > 0
    for (const files of byDrawing(items)) {
      const item = newestOf(files)
      // An explicit removal needs the #108 plan intact until it can verify and remove the unfinished archive.
      if (removalNames?.has(item.key) && (files.some((file) => file.copy !== undefined) || unreadableKeys.some((key) => removalNames.has(key)))) {
        left = true
        continue
      }
      // It is being taken away right now, inside `keepWhile`, which finishes or undoes that itself.
      if (item.session.sessionId === leavingId) { left = true; continue }
      const report = async (error: unknown, sessionId: string) => {
        left = true
        failed(await replay.isOutOfSpace(JSON.stringify(item.session)).catch(() => false)
          ? new LibraryReplayRepairError('insufficient-space', 'Not enough free storage space to finish', undefined, [sessionId]) : error,
        { session: { ...item.session, sessionId } })
      }
      // Until its file is gone, a picture of its own counts as deleted too. So that picture, backups and restores wait, also
      // while it can't be read. The lesson doesn't.
      const { landed, unknown } = await findCopies(files)
      if (landed) {
        await finishCopy(landed, null).catch((error: unknown) => report(error, landed.copy))
        continue
      }
      if (unknown.length > 0) {
        for (const { copy, error } of unknown) await report(error, copy)
        continue
      }
      try { await settleItem(files, plans, () => { left = true }) } catch (error) {
        // Nothing here can bring the photo back, so the file stays, and it holds nothing up.
        if (error instanceof LostPhotoError) continue
        await report(error, item.session.sessionId)
      }
    }
    await prune()
    // Plans whose recovery files are gone are no longer needed, even after an interrupted last unlink.
    try {
      const inUse = [...items.map(({ key }) => key), ...unreadableKeys].map(replay.marksReturnName)
      for (const name of plans) if (!inUse.some((other) => isSameDeletedKey(other, name))) await replay.removeRecentlyDeleted(name)
    } catch { left = true }
    if (left) settled = false
  }

  /**
   * Keeps `session` here, then runs `replace`, which removes or replaces the stored drawing. `done` says from its result
   * whether it did. When it didn't, or threw while the drawing is still there, the drawing stays and nothing is kept.
   * If the copy can't be kept, `replace` never runs.
   */
  async function keepWhile<T>(session: SavedPracticeSession, reason: DeletedReason, replace: () => Promise<T>, done: (result: T) => boolean): Promise<T> {
    const reefRecord = await reef.read()
    const id = session.sessionId
    const lesson = lessonOf(id)
    const copies = await readCopies(id)
    const replaces = [...new Set(copies.map(digest))]
    const place = lesson === undefined ? undefined
      : lessonPlace(settleUnfinishedLesson(parseLessonProgress(await storage.getItem(learningProgressKey)), lesson, copies[0] ?? session), lesson)
    // Named from the drawing, so trying again after a failure never keeps it twice.
    const names = namesFor(session)
    const taken = (await replay.listRecentlyDeleted()).filter(({ name }) => names.includes(name))
    if (taken.some(({ readFailed }) => readFailed)) throw new Error('An earlier recovery copy could not be read')
    const earlierItems = taken.flatMap(({ name, raw }) => parse(name, raw) ?? [])
    const earlier = earlierItems.map(({ key }) => key)
    const copied = await copyPhotos(session)
    // What an earlier file of this drawing answers for, this one does too.
    const photoList = [...new Set([...copied.photos, ...earlierItems.flatMap((item) => item.photos ?? [])])]
    const deletedAt = new Date().toISOString()
    const value = contentsOf({ session, deletedAt, reason, replaces, photos: photoList, place })
    // While an older version is in My drawings, the file has to name that one, so an earlier file can't stand in for it.
    // Nor can one that doesn't answer for all the photos.
    const reused = copies.length === 0 && earlier.length > 0 && photoList.every((path) => earlierItems[0].photos?.includes(path))
    // With both names taken, at least one more whole file or a damaged one is there. A whole one stays until this is done.
    const key = reused ? earlier[0] : names.find((name) => !taken.some((file) => file.name === name)) ?? names.find((name) => name !== earlier[0])!
    const item = { key, session, deletedAt: reused ? earlierItems[0].deletedAt : deletedAt }
    const photos = copied.copies
    // An earlier file stays until the new one is complete and has done its work, so failing here never costs it.
    if (!reused || photos.length > 0) await replay.requireRoomFor(value, photos.map((photo) => photo.value), [id])
    try {
      for (const photo of photos) {
        await replay.removeRecentlyDeleted(photo.name) // Only ever a damaged copy.
        await replay.publishRecentlyDeleted(photo.name, photo.value)
      }
      if (!reused) {
        if (taken.some(({ name }) => name === key)) await replay.removeRecentlyDeleted(key)
        returned.delete(nameOf(key)) // It is here again, whatever became of it before.
        await replay.publishRecentlyDeleted(key, value)
        cancelled.delete(key)
      }
    } catch (error) {
      await prune()
      throw error
    }
    let hidFish = false
    const undo = async () => {
      if (reused) return cancelled.has(key) ? remove([key]) : undefined
      const live = await readRecord(id)
      // Gone or changed: it did leave, whatever was reported.
      if (replaces.length > 0 && (!live || !replaces.includes(digest(live)))) return
      cancelled.add(key)
      if (live && hidFish) await reef.restore(item, live)
      await remove([key])
    }
    const replaceLive = async () => {
      leavingId = id
      try {
        hidFish = await reef.hide(item, reefRecord)
        return await replace()
      } finally { leavingId = undefined }
    }
    try {
      const result = await replaceLive()
      if (!done(result)) await undo().catch(() => { settled = false })
      else {
        cancelled.delete(key)
        const replaced = earlier.filter((name) => name !== key)
        if (replaced.length > 0) await remove(replaced).catch(() => { settled = false })
      }
      return result
    } catch (error) {
      await undo().catch(() => { settled = false })
      throw error
    }
  }

  /** The caller has settled this drawing and holds the preferences queue: a lesson's step comes back with it. */
  async function recover(key: string, marksApproval?: RestoreMarksApproval): Promise<RecoverOutcome> {
    try { return await recoverItem(key, marksApproval) } catch (error) {
      if (error instanceof LostPhotoError) return 'photo-lost'
      throw error
    }
  }

  /** A write can land and still report a failure. Only what reads back counts. */
  async function writeBack(session: SavedPracticeSession) {
    try { await writeVerified(session) } catch (error) {
      const landed = await readRecord(session.sessionId).catch(() => null)
      if (landed && signature(landed) === signature(session)) return
      if (await replay.isOutOfSpace(JSON.stringify(session)).catch(() => false)) {
        throw new LibraryReplayRepairError('insufficient-space', 'Not enough free storage space to restore a drawing', undefined, [session.sessionId])
      }
      throw error
    }
  }

  /**
   * An archive ID that only this makes. Draw again and backup restores spell their times with a Z, so they can never put
   * another version of this drawing at an ID that a kept file names. Everything reads both spellings as the same time.
   */
  const copyId = (archiveId: string) => archiveId.replace(/Z$/, '+00:00')

  /** The other file name of this drawing, with `copy` in it. The file it has now stays until the copy is there. */
  async function nameCopy(item: StoredItem, copy: string): Promise<Landed> {
    const names = namesFor(item.session)
    const used = new Set((await replay.listRecentlyDeleted()).map(({ name }) => name))
    const key = names.find((name) => !used.has(name)) ?? names.find((name) => name !== item.key)!
    const value = contentsOf({ ...item, copy })
    await replay.requireRoomFor(value, [], [item.session.sessionId])
    if (used.has(key)) await replay.removeRecentlyDeleted(key) // Only ever a damaged one, or one that names a damaged copy.
    await replay.publishRecentlyDeleted(key, value)
    return { file: { ...item, key, copy }, copy }
  }

  /**
   * Puts a drawing next to its lesson, which has started again. Nothing about the lesson changes, also not its step.
   * `session` is the drawing as it comes back, which a grown-up can have approved without its lost photos.
   */
  async function returnAsCopy(item: StoredItem, session: SavedPracticeSession, lesson: string, isCurrent: () => boolean, reefRecord: ReefSceneSnapshot): Promise<RecoverOutcome> {
    settled = false
    const used = new Set(await listIds())
    const archives: LessonArchive[] = []
    for (const id of used) {
      const parts = lessonArchiveParts(id)
      if (parts?.lesson.id !== lesson || parts.createdAt !== session.createdAt) continue
      const drawing = await readRecord(id).catch((error: unknown) => {
        if (isUnreadableDrawingRecordError(error)) return null
        throw error
      })
      if (drawing && isSameDrawingHere(drawing, session)) archives.push({ id, drawing })
    }
    await restorePhotos({ ...item, session })
    // Draw again can have left a picture with every one of these marks. Then that is the copy.
    const place = placeForArchive(session, archives)
    if (!isCurrent()) return 'changed'
    if (place.kind === 'held') {
      await finishCopy({ file: item, copy: place.archive.id, drawing: place.archive.drawing }, reefRecord)
      return 'copied'
    }
    // What else is in Recently Deleted still needs its own ID, and the one it is coming back at.
    for (const other of (await readItems()).items) {
      used.add(other.session.sessionId)
      if (other.copy !== undefined && !isSameDeletedKey(other.key, item.key)) used.add(other.copy)
    }
    let landing: Landed
    if (item.copy !== undefined && !used.has(item.copy)) landing = { file: item, copy: item.copy }
    else {
      const free = await asOwnArchive(item.session, lessonSlotId(lesson), (id) => used.has(id) || used.has(copyId(id)))
      landing = await nameCopy(item, copyId(free.sessionId))
    }
    if (!isCurrent()) return 'changed'
    const drawing = { ...session, sessionId: landing.copy, updatedAt: lessonArchiveParts(landing.copy)!.endedAt }
    await writeBack(drawing)
    await finishCopy({ ...landing, drawing }, reefRecord)
    return 'copied'
  }

  async function recoverItem(key: string, marksApproval?: RestoreMarksApproval): Promise<RecoverOutcome> {
    const { items, failedKeys } = await readItems()
    // It could say that the drawing already came back as a picture of its own.
    if (failedKeys.some((failedKey) => isSameDeletedKey(failedKey, key))) throw new Error('A recovery copy could not be read')
    const files = items.filter((file) => isSameDeletedKey(file.key, key))
    if (files.length === 0) return await isBackAsCopy(key) ? 'copied' : 'missing'
    const reefRecord = await reef.read()
    const { landed, unknown } = await findCopies(files)
    if (landed) {
      settled = false
      await finishCopy(landed, reefRecord)
      return 'copied'
    }
    if (unknown.length > 0) throw unknown[0].error
    const item = newestOf(files)
    const { session, place } = item
    const isCurrent = marksApproval?.isCurrent ?? (() => true)
    let returning = session
    if (marksApproval) {
      if (!isSameDeletedKey(key, marksApproval.item.key) || !sameVersion(item, marksApproval.item) || !isCurrent()) return 'changed'
      const missing = await missingPhotos(item)
      if (!missing.some(({ lost }) => lost)) return 'changed'
      const marks = withoutLostPhotos(session, missing)
      if (!marks) return 'photo-lost'
      returning = normalize(marks)!
    }
    const lesson = lessonOf(session.sessionId)
    const occupied = (existing?: SavedPracticeSession | null) =>
      lesson !== undefined ? returnAsCopy(item, returning, lesson, isCurrent, reefRecord)
        : existing && isSameArchiveVersion(existing, session) ? 'diverged' as const : 'taken' as const
    let live: SavedPracticeSession | null
    try { live = await readRecord(session.sessionId) } catch (error) {
      if (isUnreadableDrawingRecordError(error)) return occupied()
      throw error
    }
    if (!live || signature(live) !== signature(session)) {
      if (live && holdsWork(live)) return occupied(live)
      if (lesson !== undefined) {
        // Nothing is drawn, but the lesson can still have moved on since.
        const { step } = lessonPlace(parseLessonProgress(await storage.getItem(learningProgressKey)), lesson)
        if (step && step !== place?.step) return occupied()
      }
    }
    if (marksApproval) {
      await restorePhotos({ ...item, session: returning })
      const planName = replay.marksReturnName(item.key)
      const plan = JSON.stringify({ version: 1, deletedAt: item.deletedAt, session: returning })
      await replay.requireRoomFor(plan, [], [session.sessionId])
      if (!await replay.removeRecentlyDeleted(planName, isCurrent) || !isCurrent()) return 'changed'
      settled = false
      await replay.publishRecentlyDeleted(planName, plan)
      if (!isCurrent()) return 'changed'
    }
    settled = false // If the drawing write lands but the rest fails, the next read finishes it.
    if (!live || signature(live) !== signature(returning)) {
      if (!marksApproval) await restorePhotos(item)
      await writeBack(returning)
    }
    await (marksApproval ? finishMarksReturn(item, returning, reefRecord) : finishReturn(item, undefined, reefRecord))
    return 'restored'
  }

  return {
    settle, keepWhile, recover, permanentlyRemove,
    removalRevision: () => removalRevision,
    /** The newest copy of each readable drawing, and the keys of copies that can't be read (#248: the reef keeps those slots). */
    async recoveryItems() {
      const { items, unreadableKeys } = await readItems()
      return { items: byDrawing(items).map(newestOf).map(({ key, session, deletedAt }) => ({ key, session, deletedAt })), unreadableKeys }
    },
    /** The drawing IDs held in Recently Deleted, without reading or checking photos. Rejects on temporary read failures; corrupt files can't name or restore an ID. */
    async reservedIds() {
      const { items, failedKeys } = await readItems()
      if (failedKeys.length > 0) throw new TransientRecentlyDeletedReadError()
      const ids = new Set<string>()
      for (const { session, copy } of items) {
        ids.add(session.sessionId)
        if (copy !== undefined) ids.add(copy)
      }
      return ids
    },
    /** `copied`: the keys of drawings that came back as pictures of their own in this run, and are still there. */
    async list() {
      const { items, unreadableKeys } = await readItems()
      const newest = byDrawing(items).map(newestOf).sort((a, b) => Date.parse(b.deletedAt) - Date.parse(a.deletedAt))
      const visible: RecentlyDeletedItem[] = []
      for (const item of newest) {
        const { key, session, deletedAt, reason, place } = item
        const missing = await missingPhotos(item).catch(() => [])
        const photo = !missing.some(({ lost }) => lost) ? 'available' : withoutLostPhotos(session, missing) ? 'marks-only' : 'lost'
        visible.push({ key, session, deletedAt, reason, ...(place ? { place } : {}), photo })
      }
      const copied: string[] = []
      for (const name of returned.keys()) if (await isBackAsCopy(name)) copied.push(name)
      return {
        copied, items: visible, unreadable: unreadableKeys.length, unreadableKeys,
      }
    },
  }
}
