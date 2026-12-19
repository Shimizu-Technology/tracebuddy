// Which drawing on this device a backup's drawing is. Most IDs name one drawing. An ID made from a 1.1 autosave key
// doesn't: it keeps 150 characters with the unusual ones replaced, and it is the same for every device that saved that
// picture. A drawing at such an ID is the backup's drawing only when its content shows it.
import { undatedDrawingTime } from '../../practiceStorageModel'
import type { SavedPracticeSession } from '../../practiceStorageModel'
import { digestReplayPayload } from './libraryReplay'
import { isUnreadableDrawingRecordError } from './previousWorkRecord'

const legacyPrefix = 'legacy-'
const restoreCopyPrefix = 'restore-copy-'

const idCanBeShared = (id: string) => id.startsWith(legacyPrefix) || id.startsWith(restoreCopyPrefix)
/** No other key on this device can produce this ID: nothing in it was replaced or cut off. */
const idHasOneKey = (id: string) => /^legacy-[a-zA-Z0-9.-]{1,149}$/.test(id)

/** One drawing at two times: the same picture, and either the same real creation time or ink that continues the other's. */
function sameDrawing(left: SavedPracticeSession, right: SavedPracticeSession) {
  if (left.source.kind !== right.source.kind || left.source.drawingId !== right.source.drawingId
    || left.source.drawingName !== right.source.drawingName) return false
  if (left.createdAt === right.createdAt && left.createdAt !== undatedDrawingTime) return true
  const shared = Math.min(left.strokes.length, right.strokes.length)
  return shared > 0 && JSON.stringify(left.strokes.slice(0, shared)) === JSON.stringify(right.strokes.slice(0, shared))
}

/**
 * Where a drawing goes when another one has its ID. The name comes from what never changes about the drawing, so a
 * repeated or interrupted restore, or a later backup of it, finds the same place.
 */
function restoreCopyId({ sessionId, source, createdAt }: SavedPracticeSession) {
  return restoreCopyPrefix + digestReplayPayload(JSON.stringify([sessionId, source.kind, source.drawingId, source.drawingName, createdAt])).slice(0, 16)
}

export type DrawingRestorePlace = { id: string; local: SavedPracticeSession | null }

export function createDrawingRestorePlaces(io: {
  readDrawing: (id: string) => Promise<SavedPracticeSession | null>
  listDrawingIds: () => Promise<string[]>
}) {
  // A copy made on another device can be the drawing that has the plain ID on this one.
  let ownIds: Promise<Map<string, string>> | undefined

  async function read(id: string) {
    try { return await io.readDrawing(id) } catch (error) {
      if (isUnreadableDrawingRecordError(error)) return 'unreadable' as const
      throw error
    }
  }

  async function readOwnIds() {
    const ids = new Map<string, string>()
    for (const id of await io.listDrawingIds()) {
      const local = id.startsWith(legacyPrefix) ? await read(id) : null
      if (local && local !== 'unreadable') ids.set(restoreCopyId(local), id)
    }
    return ids
  }

  /** The ID to restore `drawing` to, and the readable version of that same drawing already there. */
  return async function findPlace(drawing: SavedPracticeSession): Promise<DrawingRestorePlace> {
    const id = drawing.sessionId
    const local = await read(id)
    if (!idCanBeShared(id)) return { id, local: local === 'unreadable' ? null : local }
    if (local && local !== 'unreadable' && sameDrawing(local, drawing)) return { id, local }

    if (id.startsWith(restoreCopyPrefix)) {
      const ownId = (await (ownIds ??= readOwnIds())).get(id.slice(0, restoreCopyPrefix.length + 16))
      const own = ownId ? await read(ownId) : null
      if (ownId && own && own !== 'unreadable' && sameDrawing(own, drawing)) return { id: ownId, local: own }
    }
    // Look for an earlier restore's copy even when the plain ID is free: its first owner may have been deleted since.
    const copyId = restoreCopyId(drawing)
    for (let copy = 1; ; copy += 1) {
      const candidate = copy === 1 ? copyId : `${copyId}-${copy}`
      const existing = await read(candidate)
      if (existing && existing !== 'unreadable') {
        if (sameDrawing(existing, drawing)) return { id: candidate, local: existing }
        continue
      }
      // Unreadable bytes are replaced only where they can't be a different drawing.
      const plainIdFree = local === null || (local === 'unreadable' && idHasOneKey(id))
      return { id: existing === null && plainIdFree ? id : candidate, local: null }
    }
  }
}
