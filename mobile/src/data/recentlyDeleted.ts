// Recently Deleted (#107): the last marks of a drawing that a grown-up deleted or started over, kept on this device until
// a grown-up brings them back or removes everything.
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
import { holdsWork } from './drawingWork'
import { asOwnArchive, placeForArchive } from './lessonArchivePlace'
import type { LessonArchive } from './lessonArchivePlace'
import {
  isSameDrawingHere, lessonArchiveParts, lessonPlace, parseLessonPlace, parseLessonProgress, settleUnfinishedLesson, withRecoveredLesson,
} from './lessonAttempts'
import type { LessonPlace } from './lessonAttempts'
import { lessonSlotId } from './lessonRestoreReplay'
import { digestReplayPayload, LibraryReplayRepairError, recentlyDeletedPhotoPrefix, recentlyDeletedPrefix } from './libraryReplay'
import type { LibraryReplayStore } from './libraryReplay'
import { drawingImageUris } from './practiceImageCleanup'
import { isUnreadableDrawingRecordError } from './previousWorkRecord'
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
}

/**
 * `photos`: what was copied for it. A file from before that was recorded has none. `copy`: the ID of the picture it is coming
 * back as, saved before that picture is. Nothing had that ID then, and nothing else gets it.
 */
type StoredItem = RecentlyDeletedItem & { replaces: readonly string[]; photos?: readonly string[]; copy?: string }

/** A photo that was copied for a drawing is gone, and so is its copy. Trying again doesn't change that. */
class LostPhotoError extends Error {}

/**
 * `copied`: its lesson has started again, so it is a picture of its own in My drawings, and the lesson is as it was.
 * `taken`: another drawing is where this one was. Both stay as they are.
 * `missing`: it isn't in Recently Deleted any more. `photo-lost`: a photo that was kept for it can't be put back, so it
 * stays in Recently Deleted with whatever is left of that photo.
 */
export type RecoverOutcome = 'restored' | 'copied' | 'taken' | 'missing' | 'photo-lost'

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

export function createRecentlyDeleted({ replay, storage, normalize, signature, readCopies, readRecord, listIds, writeVerified, photoFiles }: {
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
  photoFiles?: DeletedPhotoFiles
}) {
  const digest = (session: SavedPracticeSession) => digestReplayPayload(signature(session))
  // False until every item has been checked against My drawings once in this run, and again after anything failed.
  let settled = false
  // Deletes that failed while the app was running: the editor still has those marks, so only the copy here may go.
  const cancelled = new Set<string>()
  // The drawing `keepWhile` is taking away. Its new file is there before it is gone, which looks like one that came back.
  let leavingId: string | undefined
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
      const isCopied = photoBytes(await replay.readRecentlyDeletedPhoto(name), path) !== undefined
      if (!isCopied && !await photoFiles!.exists(path)) continue
      photos.push(path)
      if (!isCopied) copies.push({ name, value: JSON.stringify({ version: 1, path, base64: await photoFiles!.read(path) }) })
    }
    return { photos, copies }
  }

  /** Puts back the photos that the released app deleted. Throws a LostPhotoError when one that was copied has no whole copy. */
  async function restorePhotos({ session, photos }: StoredItem) {
    for (const path of photoPaths(session)) {
      if (await photoFiles!.exists(path)) continue
      const raw = await replay.readRecentlyDeletedPhoto(photoName(path))
      const bytes = photoBytes(raw, path)
      if (bytes === undefined) {
        // A damaged copy shows that there was one, also where the file doesn't say.
        if (photos ? photos.includes(path) : raw !== null) throw new LostPhotoError('A deleted drawing lost a photo')
        continue // It was gone before the drawing was deleted.
      }
      await replay.requireRoomFor('', [bytes], [session.sessionId])
      await photoFiles!.restore(path, bytes)
    }
  }

  /** Removes the photo copies that no drawing here uses any more. While one can't be read, what it uses isn't known. */
  async function prunePhotoCopies() {
    const names = await replay.listRecentlyDeletedPhotos()
    if (names.length === 0) return
    const { items, unreadable } = await readItems()
    if (unreadable > 0) return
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
    return Date.parse(file.deletedAt) > Date.parse(newest.deletedAt) ? file : newest
  })

  async function readItems() {
    const items: StoredItem[] = []
    let unreadable = 0
    for (const { name, raw } of await replay.listRecentlyDeleted()) {
      const item = parse(name, raw)
      if (item) items.push(item)
      else unreadable += 1
    }
    return { items, unreadable }
  }

  async function remove(keys: readonly string[]) {
    for (const key of keys) {
      await replay.removeRecentlyDeleted(key)
      cancelled.delete(key)
    }
    await prune()
  }

  /** The drawing is in My drawings exactly as it was kept. Its photos and its lesson's step come back first, then the copy goes. */
  async function finishReturn(item: StoredItem, keys: readonly string[] = namesFor(item.session)) {
    const { session, place } = item
    await restorePhotos(item)
    const lesson = lessonOf(session.sessionId)
    if (lesson !== undefined && place) {
      const raw = await storage.getItem(learningProgressKey)
      const progress = parseLessonProgress(raw)
      const next = withRecoveredLesson(settleUnfinishedLesson(progress, lesson, session), lesson, session, place)
      if (next !== progress) await storage.setItem(learningProgressKey, JSON.stringify(next))
    }
    await remove(keys)
  }

  /**
   * The ID at which this drawing is in My drawings as a picture of its own. Only the ID says so: whatever was undone or drawn
   * there since, it is that picture. Either of its two files can be the one that names it.
   */
  async function findCopy(files: readonly StoredItem[]) {
    const { deletedAt } = newestOf(files)
    for (const file of files) {
      if (file.copy === undefined || file.deletedAt !== deletedAt) continue
      try {
        if (await readRecord(file.copy) !== null) return file.copy
      } catch (error) {
        if (!isUnreadableDrawingRecordError(error)) throw error // A damaged copy doesn't count: the kept one is whole.
      }
    }
    return undefined
  }

  /** The drawing is at `copy`. A photo that can't be put back for now stops this, because its only copy would go too. */
  async function finishCopy(item: StoredItem, copy: string) {
    await restorePhotos(item).catch((error: unknown) => { if (!(error instanceof LostPhotoError)) throw error })
    await remove(namesFor(item.session))
    returned.set(nameOf(item.key), copy)
  }

  async function isBackAsCopy(key: string) {
    const copy = returned.get(nameOf(key))
    return copy !== undefined && await readRecord(copy).catch(() => null) !== null
  }

  /** One drawing's files: one, or two when replacing an earlier one was interrupted. */
  async function settleItem(files: readonly StoredItem[]) {
    const item = newestOf(files)
    let live: SavedPracticeSession | null
    try { live = await readRecord(item.session.sessionId) } catch (error) {
      if (isUnreadableDrawingRecordError(error)) return // Nothing shows what it is, so both stay.
      throw error
    }
    if (live && signature(live) === signature(item.session)) return finishReturn(item)
    const leaving = live ? files.filter(({ replaces }) => replaces.includes(digest(live))) : []
    if (leaving.length === 0) {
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
  async function settle(failed: (error: unknown, item: RecentlyDeletedItem) => void) {
    if (settled) return
    settled = true
    const { items } = await readItems().catch((error: unknown) => { settled = false; throw error })
    let left = false
    for (const files of byDrawing(items)) {
      const item = newestOf(files)
      // It is being taken away right now, inside `keepWhile`, which finishes or undoes that itself.
      if (item.session.sessionId === leavingId) { left = true; continue }
      // So that Recently Deleted can show it. The drawing isn't held when that fails: the next read tries again.
      await restorePhotos(item).catch((error: unknown) => { if (!(error instanceof LostPhotoError)) left = true })
      try {
        const copy = await findCopy(files)
        if (copy !== undefined) {
          // Until its file is gone, it counts as deleted too. So that picture, backups and restores wait. The lesson doesn't.
          await finishCopy(item, copy).catch((error: unknown) => {
            left = true
            failed(error, { ...item, session: { ...item.session, sessionId: copy } })
          })
          continue
        }
        await settleItem(files)
      } catch (error) {
        // Nothing here can bring the photo back, so the file stays, and it holds nothing up.
        if (error instanceof LostPhotoError) continue
        left = true
        failed(await replay.isOutOfSpace(JSON.stringify(item.session)).catch(() => false)
          ? new LibraryReplayRepairError('insufficient-space', 'Not enough free storage space to finish', undefined, [item.session.sessionId]) : error, item)
      }
    }
    await prune()
    if (left) settled = false
  }

  /**
   * Keeps `session` here, then runs `replace`, which removes or replaces the stored drawing. `done` says from its result
   * whether it did. When it didn't, or threw while the drawing is still there, the drawing stays and nothing is kept.
   * If the copy can't be kept, `replace` never runs.
   */
  async function keepWhile<T>(session: SavedPracticeSession, reason: DeletedReason, replace: () => Promise<T>, done: (result: T) => boolean): Promise<T> {
    const id = session.sessionId
    const lesson = lessonOf(id)
    const copies = await readCopies(id)
    const replaces = [...new Set(copies.map(digest))]
    const place = lesson === undefined ? undefined
      : lessonPlace(settleUnfinishedLesson(parseLessonProgress(await storage.getItem(learningProgressKey)), lesson, copies[0] ?? session), lesson)
    // Named from the drawing, so trying again after a failure never keeps it twice.
    const names = namesFor(session)
    const taken = (await replay.listRecentlyDeleted()).filter(({ name }) => names.includes(name))
    const earlierItems = taken.flatMap(({ name, raw }) => parse(name, raw) ?? [])
    const earlier = earlierItems.map(({ key }) => key)
    const copied = await copyPhotos(session)
    // What an earlier file of this drawing answers for, this one does too.
    const photoList = [...new Set([...copied.photos, ...earlierItems.flatMap((item) => item.photos ?? [])])]
    const value = contentsOf({ session, deletedAt: new Date().toISOString(), reason, replaces, photos: photoList, place })
    // While an older version is in My drawings, the file has to name that one, so an earlier file can't stand in for it.
    // Nor can one that doesn't answer for all the photos.
    const reused = copies.length === 0 && earlier.length > 0 && photoList.every((path) => earlierItems[0].photos?.includes(path))
    // With both names taken, at least one more whole file or a damaged one is there. A whole one stays until this is done.
    const key = reused ? earlier[0] : names.find((name) => !taken.some((file) => file.name === name)) ?? names.find((name) => name !== earlier[0])!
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
        await replay.publishRecentlyDeleted(key, value)
        cancelled.delete(key)
      }
    } catch (error) {
      await prune()
      throw error
    }
    const undo = async () => {
      if (reused) return cancelled.has(key) ? remove([key]) : undefined
      const live = await readRecord(id)
      // Gone or changed: it did leave, whatever was reported.
      if (replaces.length > 0 && (!live || !replaces.includes(digest(live)))) return
      cancelled.add(key)
      await remove([key])
    }
    const replaceLive = async () => {
      leavingId = id
      try { return await replace() } finally { leavingId = undefined }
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
  async function recover(key: string): Promise<RecoverOutcome> {
    try { return await recoverItem(key) } catch (error) {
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
  async function nameCopy(item: StoredItem, copy: string) {
    const names = namesFor(item.session)
    const used = new Set((await replay.listRecentlyDeleted()).map(({ name }) => name))
    const key = names.find((name) => !used.has(name)) ?? names.find((name) => name !== item.key)!
    const value = contentsOf({ ...item, copy })
    await replay.requireRoomFor(value, [], [item.session.sessionId])
    if (used.has(key)) await replay.removeRecentlyDeleted(key) // Only ever a damaged one.
    await replay.publishRecentlyDeleted(key, value)
  }

  /** Puts a drawing next to its lesson, which has started again. Nothing about the lesson changes, also not its step. */
  async function returnAsCopy(item: StoredItem, lesson: string): Promise<RecoverOutcome> {
    const { session } = item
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
    await restorePhotos(item)
    // Draw again can have left a picture with every one of these marks. Then that is the copy.
    const place = placeForArchive(session, archives)
    if (place.kind === 'held') {
      await finishCopy(item, place.archive.id)
      return 'copied'
    }
    // What else is in Recently Deleted still needs its own ID, and the one it is coming back at.
    for (const other of (await readItems()).items) {
      used.add(other.session.sessionId)
      if (other.copy !== undefined && !isSameDeletedKey(other.key, item.key)) used.add(other.copy)
    }
    let { copy } = item
    if (copy === undefined || used.has(copy)) {
      const free = await asOwnArchive(session, lessonSlotId(lesson), (id) => used.has(id) || used.has(copyId(id)))
      copy = copyId(free.sessionId)
      await nameCopy(item, copy)
    }
    await writeBack({ ...session, sessionId: copy, updatedAt: lessonArchiveParts(copy)!.endedAt })
    await finishCopy(item, copy)
    return 'copied'
  }

  async function recoverItem(key: string): Promise<RecoverOutcome> {
    const files = (await readItems()).items.filter((file) => isSameDeletedKey(file.key, key))
    if (files.length === 0) return await isBackAsCopy(key) ? 'copied' : 'missing'
    const item = newestOf(files)
    const returnedAt = await findCopy(files)
    if (returnedAt !== undefined) {
      settled = false
      await finishCopy(item, returnedAt)
      return 'copied'
    }
    const { session, place } = item
    const lesson = lessonOf(session.sessionId)
    const occupied = () => lesson === undefined ? 'taken' as const : returnAsCopy(item, lesson)
    let live: SavedPracticeSession | null
    try { live = await readRecord(session.sessionId) } catch (error) {
      if (isUnreadableDrawingRecordError(error)) return occupied()
      throw error
    }
    if (!live || signature(live) !== signature(session)) {
      if (live && holdsWork(live)) return occupied()
      if (lesson !== undefined) {
        // Nothing is drawn, but the lesson can still have moved on since.
        const { step } = lessonPlace(parseLessonProgress(await storage.getItem(learningProgressKey)), lesson)
        if (step && step !== place?.step) return occupied()
      }
      settled = false // If the rest fails, the next read of the library finishes it.
      await restorePhotos(item)
      await writeBack(session)
    }
    settled = false
    await finishReturn(item)
    return 'restored'
  }

  return {
    settle, keepWhile, recover,
    /** `copied`: the keys of drawings that came back as pictures of their own in this run, and are still there. */
    async list(): Promise<{ items: RecentlyDeletedItem[]; unreadable: number; copied: string[] }> {
      const { items, unreadable } = await readItems()
      const copied: string[] = []
      for (const name of returned.keys()) if (await isBackAsCopy(name)) copied.push(name)
      return {
        items: byDrawing(items).map(newestOf).map(({ key, session, deletedAt, reason, place }) => ({ key, session, deletedAt, reason, ...(place ? { place } : {}) }))
          .sort((a, b) => Date.parse(b.deletedAt) - Date.parse(a.deletedAt)),
        unreadable, copied,
      }
    },
  }
}
