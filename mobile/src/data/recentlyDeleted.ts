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
import type { SavedPracticeSession } from '../../practiceStorageModel'
import { hasDrawingMarks, holdsWork } from './drawingWork'
import { lessonArchiveParts, lessonPlace, parseLessonPlace, parseLessonProgress, settleUnfinishedLesson, withRecoveredLesson } from './lessonAttempts'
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
  photo: 'available' | 'lost' | 'marks-only'
}

/** `photos`: what was mirrored. `copy`: an archive ID reserved by an unfinished lesson recovery (#108). */
type StoredItem = Omit<RecentlyDeletedItem, 'photo'> & { replaces: readonly string[]; photos?: readonly string[]; copy?: string }

/** A photo that was copied for a drawing is gone, and so is its copy. Trying again doesn't change that. */
class LostPhotoError extends Error {}

/**
 * `taken`: another drawing is where this one was, or its lesson has moved on. Both stay as they are.
 * `missing`: it isn't in Recently Deleted any more. `photo-lost`: a photo that was kept for it can't be put back, so it
 * stays in Recently Deleted with whatever is left of that photo.
 */
export type RecoverOutcome = 'restored' | 'taken' | 'missing' | 'photo-lost' | 'changed'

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

const lessonOf = (sessionId: string) => sessionId.startsWith(lessonSlotId('')) ? sessionId.slice(lessonSlotId('').length) : undefined

export function createRecentlyDeleted({ replay, storage, normalize, signature, readCopies, readRecord, writeVerified, photoFiles }: {
  replay: LibraryReplayStore
  storage: { getItem: (key: string) => Promise<string | null>; setItem: (key: string, value: string) => Promise<void> }
  normalize: (value: unknown) => SavedPracticeSession | null
  signature: (session: SavedPracticeSession) => string
  /** Every readable stored version of a drawing. */
  readCopies: (id: string) => Promise<SavedPracticeSession[]>
  readRecord: (id: string) => Promise<SavedPracticeSession | null>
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
  // A backup confirmed before a permanent removal must be confirmed again if it was waiting for the library queue.
  let removalRevision = 0

  /** A drawing's file is named from the drawing. The second name lets a new file be complete before the earlier one goes. */
  const namesFor = (session: SavedPracticeSession) => ['', '.again'].map((again) => `${recentlyDeletedPrefix}${digest(session)}${again}.json`)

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

  /** Puts back the photos that the released app deleted. */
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
    for (const { name, raw } of await replay.listRecentlyDeleted()) {
      const item = parse(name, raw)
      if (item) items.push(item)
      else unreadableKeys.push(name)
    }
    return { items, unreadableKeys }
  }

  const sameVersion = (stored: StoredItem, shown: RecentlyDeletedItem) =>
    stored.deletedAt === shown.deletedAt && signature(stored.session) === signature(shown.session)

  async function permanentlyRemove(
    target: RemoveDeletedTarget, isCurrent: () => boolean,
    removeCopies: (copies: readonly SavedPracticeSession[]) => Promise<RemoveDeletedOutcome>,
  ): Promise<RemoveDeletedOutcome> {
    if (!isCurrent()) return 'revoked'
    const { items, unreadableKeys } = await readItems()
    let key: string
    if (target.kind === 'drawing') {
      const names = new Set([target.item.key, ...namesFor(target.item.session)])
      const files = items.filter((candidate) => names.has(candidate.key))
      // An unreadable alias could hold a copy plan we can't verify. A fresh read can make the removal safe.
      if (!files.length || unreadableKeys.some((name) => names.has(name))) return 'changed'
      const item = newestOf(files)
      if (!sameVersion(item, target.item) || files.some((file) => signature(file.session) !== signature(item.session))) return 'changed'
      const copies = new Map<string, SavedPracticeSession>()
      for (const file of files) {
        if (file.copy === undefined || file.deletedAt !== item.deletedAt) continue
        const archive = lessonArchiveParts(file.copy)
        if (!archive || file.session.sessionId !== lessonSlotId(archive.lesson.id) || archive.createdAt !== file.session.createdAt) return 'changed'
        // #108 can advance the archive revision until it finds a free ID. Everything else must still match the kept drawing.
        copies.set(file.copy, { ...file.session, sessionId: file.copy, updatedAt: archive.endedAt })
      }
      if (copies.size > 0) {
        const result = await removeCopies([...copies.values()])
        if (result !== 'removed') return result
      }
      // The actual current name is the last link. Keep the copy plan until the archive and superseded alias are gone.
      key = item.key
      for (const other of names) {
        if (other !== key && !await replay.removeRecentlyDeleted(other, isCurrent)) return 'revoked'
      }
    } else {
      key = target.key
      if (!unreadableKeys.includes(key)) return 'changed'
    }
    if (!isCurrent()) return 'revoked'
    try {
      if (!await replay.removeRecentlyDeleted(key, isCurrent)) return 'revoked'
    } finally {
      // Also invalidate a queued confirmation if an unlink or its readback reported an ambiguous error.
      removalRevision += 1
      settled = false
    }
    cancelled.delete(key)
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

  /** The marks-only decision is staged before writing the drawing. Replay only finishes a write that actually landed. */
  async function marksReturn(item: StoredItem) {
    const raw = await replay.readRecoveryFile(replay.marksReturnName(item.key))
    if (raw === null) return undefined
    try {
      const plan = JSON.parse(raw) as { version?: unknown; deletedAt?: unknown; session?: unknown }
      const session = normalize(plan.session)
      if (plan.version === 1 && plan.deletedAt === item.deletedAt && session?.sessionId === item.session.sessionId && hasDrawingMarks(session)) return session
    } catch { /* A damaged plan cannot authorize a return. */ }
    return undefined
  }

  async function finishMarksReturn(item: StoredItem, session: SavedPracticeSession) {
    await finishReturn({ ...item, session }, [...namesFor(item.session).filter((key) => key !== item.key), item.key])
    await replay.removeRecentlyDeleted(replay.marksReturnName(item.key))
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
    for (const file of files) {
      const planName = replay.marksReturnName(file.key)
      if (!plans.has(planName)) continue
      const marks = await marksReturn(file)
      if (live && marks && signature(live) === signature(marks)) return finishMarksReturn(file, marks)
      // The approved write never landed. Keep the original and require a new confirmation to try again.
      await replay.removeRecentlyDeleted(planName)
    }
    await loadPreviewPhotos()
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
  async function settle(
    failed: (error: unknown, item: Pick<RecentlyDeletedItem, 'session'>) => void,
    removing?: RecentlyDeletedItem,
  ) {
    if (settled) return
    settled = true
    const { items, unreadableKeys } = await readItems().catch((error: unknown) => { settled = false; throw error })
    const plans = new Set(await replay.listMarksReturns().catch((error: unknown) => { settled = false; throw error }))
    const removalNames = removing && new Set([removing.key, ...namesFor(removing.session)])
    let left = false
    for (const files of byDrawing(items)) {
      const item = newestOf(files)
      // An explicit removal needs the #108 plan intact until it can verify and remove the unfinished archive.
      if (removalNames?.has(item.key) && (files.some((file) => file.copy !== undefined) || unreadableKeys.some((key) => removalNames.has(key)))) {
        left = true
        continue
      }
      // It is being taken away right now, inside `keepWhile`, which finishes or undoes that itself.
      if (item.session.sessionId === leavingId) { left = true; continue }
      try { await settleItem(files, plans, () => { left = true }) } catch (error) {
        // Nothing here can bring the photo back, so the file stays, and it holds nothing up.
        if (error instanceof LostPhotoError) continue
        left = true
        failed(await replay.isOutOfSpace(JSON.stringify(item.session)).catch(() => false)
          ? new LibraryReplayRepairError('insufficient-space', 'Not enough free storage space to finish', undefined, [item.session.sessionId]) : error, item)
      }
    }
    await prune()
    // Plans whose recovery files are gone are no longer needed, even after an interrupted last unlink.
    try {
      const keys = new Set([...items.map(({ key }) => key), ...unreadableKeys].map(replay.marksReturnName))
      for (const name of plans) if (!keys.has(name)) await replay.removeRecentlyDeleted(name)
    } catch { left = true }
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
    if (taken.some(({ readFailed }) => readFailed)) throw new Error('An earlier recovery copy could not be read')
    const earlierItems = taken.flatMap(({ name, raw }) => parse(name, raw) ?? [])
    const earlier = earlierItems.map(({ key }) => key)
    const copied = await copyPhotos(session)
    // What an earlier file of this drawing answers for, this one does too.
    const photoList = [...new Set([...copied.photos, ...earlierItems.flatMap((item) => item.photos ?? [])])]
    const value = JSON.stringify({
      version: 1, operationId: 'recently-deleted', label: reason, session,
      deleted: { at: new Date().toISOString(), reason, replaces, photos: photoList, ...(place ? { place } : {}) },
    })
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
  async function recover(key: string, marksApproval?: RestoreMarksApproval): Promise<RecoverOutcome> {
    try { return await recoverItem(key, marksApproval) } catch (error) {
      if (error instanceof LostPhotoError) return 'photo-lost'
      throw error
    }
  }

  async function recoverItem(key: string, marksApproval?: RestoreMarksApproval): Promise<RecoverOutcome> {
    const item = (await readItems()).items.find((candidate) => candidate.key === key)
    if (!item) return 'missing'
    const { session, place } = item
    let live: SavedPracticeSession | null
    try { live = await readRecord(session.sessionId) } catch (error) {
      if (isUnreadableDrawingRecordError(error)) return 'taken'
      throw error
    }
    if (marksApproval && (key !== marksApproval.item.key || !sameVersion(item, marksApproval.item) || !marksApproval.isCurrent())) return 'changed'
    if (!live || signature(live) !== signature(session)) {
      if (live && holdsWork(live)) return 'taken'
      const lesson = lessonOf(session.sessionId)
      if (lesson !== undefined) {
        // Nothing is drawn, but the lesson can still have moved on since.
        const { step } = lessonPlace(parseLessonProgress(await storage.getItem(learningProgressKey)), lesson)
        if (step && step !== place?.step) return 'taken'
      }
    }
    let returning = session
    if (marksApproval) {
      const missing = await missingPhotos(item)
      if (!missing.some(({ lost }) => lost)) return 'changed'
      const marks = withoutLostPhotos(session, missing)
      if (!marks) return 'photo-lost'
      returning = normalize(marks)!
      await restorePhotos({ ...item, session: returning })
      const planName = replay.marksReturnName(key)
      const plan = JSON.stringify({ version: 1, deletedAt: item.deletedAt, session: returning })
      await replay.requireRoomFor(plan, [], [session.sessionId])
      if (!await replay.removeRecentlyDeleted(planName, marksApproval.isCurrent) || !marksApproval.isCurrent()) return 'changed'
      settled = false
      await replay.publishRecentlyDeleted(planName, plan)
      if (!marksApproval.isCurrent()) return 'changed'
    }
    settled = false // If the drawing write lands but the rest fails, the next read finishes it.
    const finish = () => marksApproval ? finishMarksReturn(item, returning) : finishReturn(item)
    if (!live || signature(live) !== signature(returning)) {
      if (!marksApproval) await restorePhotos(item)
      try { await writeVerified(returning) } catch (error) {
        // A write can land and still report a failure. Only what reads back counts.
        const landed = await readRecord(session.sessionId).catch(() => null)
        if (landed && signature(landed) === signature(returning)) {
          await finish()
          return 'restored'
        }
        if (await replay.isOutOfSpace(JSON.stringify(session)).catch(() => false)) {
          throw new LibraryReplayRepairError('insufficient-space', 'Not enough free storage space to restore a drawing', undefined, [session.sessionId])
        }
        throw error
      }
    }
    await finish()
    return 'restored'
  }

  return {
    settle, keepWhile, recover, permanentlyRemove,
    removalRevision: () => removalRevision,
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
      return {
        items: visible, unreadable: unreadableKeys.length, unreadableKeys,
      }
    },
  }
}
