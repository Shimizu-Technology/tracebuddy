// Which drawing on this device a backup's drawing is. Most IDs name one drawing. An ID made from a 1.1 autosave key
// doesn't: it keeps 150 characters with the unusual ones replaced, and it is the same for every device that saved that
// picture. A drawing at such an ID is the backup's drawing only when its content shows it.
// A lesson archive's ID belongs to its lesson (lessonRestore.ts). A drawing that has one but isn't that archive gets an ID of
// its own, so it never takes the place of a lesson's picture.
import { undatedDrawingTime } from '../../practiceStorageModel'
import type { SavedPracticeSession } from '../../practiceStorageModel'
import { lessonArchiveParts, lessonDrawingRole } from './lessonAttempts'
import { digestReplayPayload } from './libraryReplay'
import { mapDrawingImageUris } from './practiceImageCleanup'
import { isUnreadableDrawingRecordError } from './previousWorkRecord'

const legacyPrefix = 'legacy-'
const restoreCopyPrefix = 'restore-copy-'
const restoreCopyFamilyLength = restoreCopyPrefix.length + 16

const idCanBeShared = (id: string) => id.startsWith(legacyPrefix) || id.startsWith(restoreCopyPrefix)
/** No other key on this device can produce this ID: nothing in it was replaced or cut off. */
const idHasOneKey = (id: string) => /^legacy-[a-zA-Z0-9.-]{1,149}$/.test(id)

/** What a person sees on a drawing, with its photos apart: a restored photo has a new file name, so names don't count. */
function visibleContent(drawing: SavedPracticeSession) {
  const photos: string[] = []
  const content = mapDrawingImageUris(drawing, (uri) => { photos.push(uri); return '' })
  // The ID, the edit date and the chosen brush aren't on the drawing. Everything else counts, including any field added later.
  return { photos, rest: JSON.stringify({ ...content, sessionId: '', updatedAt: '', markerColor: '', markerWidth: 0, brushToolId: '' }) }
}

/** Whether a photo file on this device is the backup's photo. Both missing counts as the same. */
/** Time and randomness, in record-file-safe characters: unique across devices without coordination. */
function uniqueCopySuffix() {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`
}

export class DrawingPhotoReadError extends Error {
  constructor(message = 'A photo could not be read right now') {
    super(message)
  }
}

export type PhotoMatch = boolean | 'unknown'
export type IsSamePhoto = (localUri: string, backupUri: string) => Promise<PhotoMatch>

/**
 * One drawing at two times: the same picture, and either the same real creation time or ink that continues the other's.
 * With no date and no ink in either, only a drawing that looks exactly the same is the same one. An extra copy can be
 * deleted, but a drawing taken for another one is lost.
 */
async function sameDrawing(local: SavedPracticeSession, incoming: SavedPracticeSession, isSamePhoto: IsSamePhoto): Promise<PhotoMatch> {
  if (local.source.kind !== incoming.source.kind || local.source.drawingId !== incoming.source.drawingId
    || local.source.drawingName !== incoming.source.drawingName) return false
  if (local.createdAt === incoming.createdAt && local.createdAt !== undatedDrawingTime) return true
  if (local.strokes.length === 0 && incoming.strokes.length === 0) {
    const [here, there] = [visibleContent(local), visibleContent(incoming)]
    if (here.rest !== there.rest) return false
    let unknown = false
    for (const [i, uri] of here.photos.entries()) {
      const match = await isSamePhoto(uri, there.photos[i])
      if (match === false) return false
      if (match === 'unknown') unknown = true
    }
    return unknown ? 'unknown' : true
  }
  const shared = Math.min(local.strokes.length, incoming.strokes.length)
  return shared > 0 && JSON.stringify(local.strokes.slice(0, shared)) === JSON.stringify(incoming.strokes.slice(0, shared))
}

/**
 * What every copy of a drawing's ID starts with. It comes from what never changes about the drawing, so a repeated or
 * interrupted restore, or a later backup of it, knows which copies to look at. A copy from another device already has it.
 */
function restoreCopyFamily({ sessionId, source, createdAt }: SavedPracticeSession) {
  if (sessionId.startsWith(restoreCopyPrefix)) return sessionId.slice(0, restoreCopyFamilyLength)
  return restoreCopyPrefix + digestReplayPayload(JSON.stringify([sessionId, source.kind, source.drawingId, source.drawingName, createdAt])).slice(0, 16)
}

/**
 * Whether the backup's drawing is this one, which is in Recently Deleted. A lesson's picture is known by its lesson and the
 * time its attempt began, in the lesson and as an archive alike. Nothing more can be told about two that share both, so
 * the backup's stays out then too.
 */
export async function isDeletedDrawing(deleted: SavedPracticeSession, incoming: SavedPracticeSession, isSamePhoto: IsSamePhoto): Promise<PhotoMatch> {
  const [here, there] = [lessonDrawingRole(deleted), lessonDrawingRole(incoming)]
  if (here || there) return here !== undefined && here.lesson.id === there?.lesson.id && deleted.createdAt === incoming.createdAt
  if (!idCanBeShared(deleted.sessionId) && !idCanBeShared(incoming.sessionId)) return deleted.sessionId === incoming.sessionId
  const related = deleted.sessionId === incoming.sessionId || restoreCopyFamily(deleted) === restoreCopyFamily(incoming)
  return related && sameDrawing(deleted, incoming, isSamePhoto)
}

export type DrawingRestorePlace = { id: string; local: SavedPracticeSession | null }

export function createDrawingRestorePlaces(io: {
  readDrawing: (id: string) => Promise<SavedPracticeSession | null>
  listDrawingIds: () => Promise<string[]>
  isSamePhoto: IsSamePhoto
}) {
  // Every ID in use, with the ones this restore adds. An unreadable record's ID is in use.
  let usedIds: Promise<Set<string>> | undefined
  // A copy made on another device can be the drawing that has the plain ID on this one.
  let plainIds: Promise<Map<string, string>> | undefined

  async function read(id: string) {
    try { return await io.readDrawing(id) } catch (error) {
      if (isUnreadableDrawingRecordError(error)) return 'unreadable' as const
      throw error
    }
  }

  async function readPlainIds(used: ReadonlySet<string>) {
    const ids = new Map<string, string>()
    for (const id of used) {
      const local = id.startsWith(legacyPrefix) ? await read(id) : null
      if (local && local !== 'unreadable') ids.set(restoreCopyFamily(local), id)
    }
    return ids
  }

  async function locate(drawing: SavedPracticeSession): Promise<DrawingRestorePlace> {
    const id = drawing.sessionId
    const reserved = lessonArchiveParts(id) !== undefined && !lessonDrawingRole(drawing)
    const local = reserved ? 'unreadable' : await read(id)
    if (!reserved && !idCanBeShared(id)) return { id, local: local === 'unreadable' ? null : local }
    let unknown = false
    if (local && local !== 'unreadable') {
      const match = await sameDrawing(local, drawing, io.isSamePhoto)
      if (match === true) return { id, local }
      if (match === 'unknown') unknown = true
    }

    // Look at every copy even when this ID is free: its first owner may have been deleted since.
    const family = restoreCopyFamily(drawing)
    const used = await (usedIds ??= io.listDrawingIds().then((ids) => new Set(ids)))
    const candidates = [...used].filter((other) => other === family || other.startsWith(`${family}-`))
    const plainId = id.startsWith(restoreCopyPrefix) ? (await (plainIds ??= readPlainIds(used))).get(family) : undefined
    for (const candidate of plainId ? [plainId, ...candidates] : candidates) {
      if (candidate === id) continue
      const existing = await read(candidate)
      if (existing && existing !== 'unreadable') {
        const match = await sameDrawing(existing, drawing, io.isSamePhoto)
        if (match === true) return { id: candidate, local: existing }
        if (match === 'unknown') unknown = true
      }
    }
    if (unknown) throw new DrawingPhotoReadError(`Could not read photo to match drawing ${id}`)
    // Unreadable bytes are replaced only where they can't be a different drawing.
    if (local === null || (local === 'unreadable' && idHasOneKey(id))) return { id, local: null }
    // A suffix no other drawing has had, even one deleted since, on this device or another. An older app restores by ID
    // alone, so a reused suffix could put an old backup's drawing over a different one. The time alone isn't enough: a
    // clock can move back, and two devices can restore in the same millisecond.
    let suffix = uniqueCopySuffix()
    while (used.has(`${family}-${suffix}`)) suffix = uniqueCopySuffix()
    return { id: `${family}-${suffix}`, local: null }
  }

  /** The ID to restore `drawing` to, and the readable version of that same drawing already there. */
  return async function findPlace(drawing: SavedPracticeSession): Promise<DrawingRestorePlace> {
    const place = await locate(drawing)
    if (usedIds) (await usedIds).add(place.id)
    // A later copy in the same backup can be the drawing that is about to be written here.
    if (plainIds && place.id.startsWith(legacyPrefix)) (await plainIds).set(restoreCopyFamily(drawing), place.id)
    return place
  }
}
