import type AsyncStorage from '@react-native-async-storage/async-storage'
import { createOperationQueue, writeIfCurrent } from '../../practiceOperations'
import type { OperationGuard } from '../../practiceOperations'
import { normalizeSavedPracticeSession } from '../../practiceStorageModel'
import type { SavedPracticeSession } from '../../practiceStorageModel'
import { canUseDrawingRecordFile } from './drawingRecords'
import type { createDrawingRecords } from './drawingRecords'
import { historicalLegacyPracticeSessionId, legacyPracticeSessionId, normalizeLegacyPracticeAutosave } from './legacyPractice'
import { legacyPracticeAutosavePrefix, previousWorkIndexKey, previousWorkSessionPrefix } from './storageKeys'

export function previousWorkSessionKey(sessionId: string) {
  return `${previousWorkSessionPrefix}${sessionId}`
}

export function makePracticeSaveSignature(session: Pick<SavedPracticeSession, 'source' | 'strokes' | 'stickers' | 'canvasWidth' | 'canvasHeight' | 'guideOpacity' | 'guideOnTop' | 'markerColor' | 'markerWidth' | 'brushToolId' | 'stamp' | 'finishedAt'>) {
  return JSON.stringify(session)
}

export function serializePreviousWorkIndex(ids: string[]) {
  return JSON.stringify({ version: 1, ids })
}

export class UnreadableDrawingRecordError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UnreadableDrawingRecordError'
  }
}

// Match by name as well as class: a module loaded twice (tsx, Metro fast
// refresh) has two copies of the class, and instanceof fails across them.
export function isUnreadableDrawingRecordError(error: unknown): error is UnreadableDrawingRecordError {
  return error instanceof Error && error.name === 'UnreadableDrawingRecordError'
}

export function parsePreviousWorkSession(rawSession: string | null) {
  if (rawSession === null) return null
  let value: unknown
  try { value = JSON.parse(rawSession) } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    throw new UnreadableDrawingRecordError('Saved drawing is not valid JSON')
  }
  return normalizePreviousWorkSession(value)
}

export function normalizePreviousWorkSession(value: unknown) {
  if (value === null) return null // A tombstone written by an older 2.0 lesson restart.
  const session = normalizeSavedPracticeSession(value)
  const raw = value as Partial<SavedPracticeSession>
  if (!session || (raw.strokes !== undefined && (!Array.isArray(raw.strokes) || raw.strokes.length !== session.strokes.length))
    || (raw.stickers !== undefined && (!Array.isArray(raw.stickers) || raw.stickers.length !== session.stickers.length))
    // A paper photo the normalizer can't read would otherwise vanish and its file be swept as unused.
    || (raw.paperPhoto !== undefined && !session.paperPhoto)) {
    throw new UnreadableDrawingRecordError('Saved drawing has unreadable content')
  }
  return session
}

function parseRecord(raw: string, id: string, allowTombstone: boolean) {
  const session = parsePreviousWorkSession(raw)
  if (!session && !allowTombstone) throw new UnreadableDrawingRecordError('Drawing file has no drawing')
  if (session && session.sessionId !== id) throw new UnreadableDrawingRecordError('Drawing ID does not match its record')
  return session
}

/**
 * What an editor last knew to be committed for one drawing ID: the content it opened or last wrote (`base`, null
 * for a drawing that isn't on disk yet), plus the last write whose outcome is unknown, and the
 * ID's removal count when it read that content. Memory only. A writer holding a lease may change the record only
 * while no removal has happened since and the committed record is still one of these, so a late writer can't
 * replace newer work or bring back a deleted ID, even after a restore of identical bytes, and nothing about
 * deletions is stored.
 */
export type DrawingLease = { readonly id: string; base: string | null; unconfirmed: string | null; removals: number }

// How many times each ID was removed in this run, and the count each record object was read at. Memory only: a
// relaunch has no open editors to revoke. Module level so every queue over the library shares one count.
const removalCounts = new Map<string, number>()
const readAtRemoval = new WeakMap<SavedPracticeSession, number>()
const removalsOf = (id: string) => removalCounts.get(id) ?? 0

function noteRemoval(id: string) {
  removalCounts.set(id, removalsOf(id) + 1)
}

/** Content identity, not time: two different records with the same updatedAt still differ. */
export function drawingSignature(session: SavedPracticeSession) {
  return JSON.stringify(normalizePreviousWorkSession(JSON.parse(JSON.stringify(session))))
}

/**
 * `committed` is the record exactly as a read returned it, so a Delete between that read and this call still revokes
 * the lease. A copy of a read (or a drawing that isn't on disk yet) takes the count now.
 */
export function openDrawingLease(id: string, committed: SavedPracticeSession | null): DrawingLease {
  const removals = committed ? readAtRemoval.get(committed) ?? removalsOf(id) : removalsOf(id)
  return { id, base: committed && drawingSignature(committed), unconfirmed: null, removals }
}

/** True once the lease's ID was removed after the lease's read. Nothing on disk can make it current again. */
export function leaseRevoked(lease: DrawingLease) {
  return removalsOf(lease.id) !== lease.removals
}

/** For a lease holder that removed the record itself: what it knows now is the empty ID after its own removal. */
export function leaseAfterOwnRemoval(lease: DrawingLease) {
  lease.base = null
  lease.unconfirmed = null
  lease.removals = removalsOf(lease.id)
}

/** `current`: the committed record is the lease's. `changed`: another writer replaced it. `deleted`: it is gone. */
export type LeaseStatus = 'current' | 'changed' | 'deleted'

type PreviousWorkIO = Pick<typeof AsyncStorage, 'getAllKeys' | 'getItem' | 'setItem' | 'removeItem'>

export function createPreviousWorkStorage(storage: PreviousWorkIO, files?: ReturnType<typeof createDrawingRecords>) {
  const queuePreviousWorkWrite = createOperationQueue()

  async function readSessionInQueue(id: string, forImageCleanup = false) {
    const session = await readRecordInQueue(id, forImageCleanup)
    if (session) readAtRemoval.set(session, removalsOf(id))
    return session
  }

  async function readRecordInQueue(id: string, forImageCleanup: boolean) {
    let corrupt: UnreadableDrawingRecordError | undefined
    function tryRecord(raw: string | null, allowTombstone = false) {
      if (raw === null) return null
      try { return parseRecord(raw, id, allowTombstone) } catch (error) {
        if (forImageCleanup || !isUnreadableDrawingRecordError(error)) throw error
        corrupt ??= error
        return null
      }
    }

    if (files && canUseDrawingRecordFile(id)) {
      for (const copy of ['primary', 'previous'] as const) {
        const session = tryRecord(await files.read(id, copy))
        if (session) return session
      }
    }
    const legacy = tryRecord(await storage.getItem(previousWorkSessionKey(id)), true)
    if (!legacy && corrupt) throw corrupt
    return legacy
  }

  async function listSessionIdsInQueue() {
    const keys = await storage.getAllKeys()
    const oldIds = keys.filter((key) => key.startsWith(previousWorkSessionPrefix)).map((key) => key.slice(previousWorkSessionPrefix.length))
    return [...new Set([...oldIds, ...(await files?.listIds() ?? [])])]
  }

  async function readSessionsInQueue(onUnreadable?: () => void, forImageCleanup = false) {
    // The old index is only a cache. A missing entry or a failed index write
    // cannot hide a committed drawing, even when the index parses correctly.
    const ids = await listSessionIdsInQueue()
    const sessions: SavedPracticeSession[] = []
    for (let offset = 0; offset < ids.length; offset += 8) {
      const batch = await Promise.all(ids.slice(offset, offset + 8).map(async (id) => {
        try { return await readSessionInQueue(id, forImageCleanup) } catch (error) {
          if (!onUnreadable) throw error
          onUnreadable()
          return null
        }
      }))
      for (const session of batch) if (session) sessions.push(session)
    }
    return sessions.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
  }

  function writeSessionInQueue(session: SavedPracticeSession) {
    const value = JSON.stringify(session)
    const { sessionId } = session
    if (!files || !canUseDrawingRecordFile(sessionId)) return storage.setItem(previousWorkSessionKey(sessionId), value)
    return files.write(sessionId, value, (raw) => {
      if (raw === null) return false
      try { return Boolean(parseRecord(raw, sessionId, false)) } catch (error) {
        if (isUnreadableDrawingRecordError(error)) return false
        throw error
      }
    })
  }

  async function deleteSessionInQueue(id: string, before?: SavedPracticeSession | null) {
    // The queue excludes restore and other writers until this check finishes. A failed Start over
    // must keep its editor writable only when we can verify the same committed drawing survived.
    try {
      await removeSessionData(id)
    } catch (error) {
      const remaining = before && await readSessionInQueue(id).catch(() => null)
      if (!before || !remaining || drawingSignature(remaining) !== drawingSignature(before)) noteRemoval(id)
      throw error
    }
    noteRemoval(id)
  }

  async function removeSessionData(id: string) {
    // Keep the original AsyncStorage row during normal writes. Remove it first
    // on explicit deletion so it can never reappear underneath the newer file.
    const key = previousWorkSessionKey(id)
    if (id.startsWith('legacy-')) {
      for (const legacyKey of await storage.getAllKeys()) {
        if (legacyKey.startsWith(legacyPracticeAutosavePrefix)
          && (legacyPracticeSessionId(legacyKey) === id || historicalLegacyPracticeSessionId(legacyKey) === id)) {
          await storage.removeItem(legacyKey)
        }
      }
    }
    if (await storage.getItem(key) !== null) await storage.removeItem(key)
    if (files && canUseDrawingRecordFile(id)) await files.remove(id)
  }

  /** Must run inside the queue, in the same turn as the write it permits. */
  async function checkLeaseInQueue(lease: DrawingLease): Promise<{ status: LeaseStatus; committed: SavedPracticeSession | null }> {
    let committed: SavedPracticeSession | null
    try { committed = await readSessionInQueue(lease.id) } catch (error) {
      if (!isUnreadableDrawingRecordError(error)) throw error
      // No readable fallback matched. Preserve the bytes for recovery and let the editor save a copy.
      return { status: 'changed', committed: null }
    }
    // Once the committed record is known, no earlier candidate can still publish in this queue.
    const uncertain = lease.unconfirmed
    lease.unconfirmed = null
    // Removed since the lease's read: whatever is there now, even identical bytes, came from someone else.
    if (leaseRevoked(lease)) return { status: committed ? 'changed' : 'deleted', committed }
    const signature = committed && drawingSignature(committed)
    if (signature === lease.base || (signature !== null && signature === uncertain)) {
      // The queue has settled the last write. Either it reached disk or the base survived.
      // A read error above leaves the one uncertain signature available for retry.
      lease.base = signature
      return { status: 'current', committed }
    }
    return { status: committed ? 'changed' : 'deleted', committed }
  }

  /** Writes `session` only if the lease still holds, and moves the lease to it. */
  async function writeLeasedInQueue(lease: DrawingLease, session: SavedPracticeSession, isCurrent: OperationGuard): Promise<LeaseStatus | 'revoked'> {
    if (session.sessionId !== lease.id) throw new Error('A lease covers one drawing ID')
    if (!isCurrent()) return 'revoked'
    const { status, committed } = await checkLeaseInQueue(lease)
    if (status !== 'current') return status
    // A drawing without a paper photo never replaces a keepsake (a 1.x screen saving it back as ink would
    // lose the photo, and the next sweep would delete its file).
    if (committed?.paperPhoto && !session.paperPhoto) return 'changed'
    if (!isCurrent()) return 'revoked'
    const signature = drawingSignature(session)
    lease.unconfirmed = signature
    await writeSessionInQueue(session)
    lease.base = signature
    lease.unconfirmed = null
    return isCurrent() ? 'current' : 'revoked'
  }

  async function migrateLegacyPracticeAutosaves(legacyCanvasSize: { width: number; height: number }, isCurrent: OperationGuard, requireWritable = false) {
    const keys = await storage.getAllKeys()
    for (const key of keys.filter((key) => key.startsWith(legacyPracticeAutosavePrefix))) {
      if (!isCurrent()) return
      let raw: string | null
      try { raw = await storage.getItem(key) } catch (error) {
        if (requireWritable) throw error
        continue
      }
      if (raw === null) continue
      let value: unknown
      try { value = JSON.parse(raw) } catch (error) {
        if (!(error instanceof SyntaxError)) throw error
        continue // Keep unreadable legacy bytes without blocking healthy drawings.
      }
      const session = normalizeLegacyPracticeAutosave(value, key, legacyCanvasSize)
      if (!session || !isCurrent()) continue
      try {
        // A kill after the drawing write can leave an old autosave behind.
        // Never overwrite a newer drawing when conversion is retried.
        const historicalId = historicalLegacyPracticeSessionId(key)
        const existing = await readSessionInQueue(session.sessionId)
          ?? (historicalId && historicalId !== session.sessionId ? await readSessionInQueue(historicalId) : null)
        if (!existing && isCurrent()) await writeSessionInQueue(session)
        if (isCurrent()) await storage.removeItem(key)
      } catch (error) {
        // Leave the legacy autosave in place if migration cannot complete.
        if (requireWritable) throw error
      }
    }
  }

  async function loadSessionsInQueue(isCurrent: OperationGuard, onUnreadable?: () => void) {
    let unreadable = false
    const sessions = await readSessionsInQueue(onUnreadable && (() => {
      unreadable = true
      onUnreadable()
    }))
    const index = serializePreviousWorkIndex(sessions.map(({ sessionId }) => sessionId))
    // Preserve the old cache for compatibility. Failure to refresh it is harmless.
    try {
      if (!unreadable && isCurrent() && await storage.getItem(previousWorkIndexKey) !== index && isCurrent()) {
        await storage.setItem(previousWorkIndexKey, index)
      }
    } catch { /* Drawing records are already committed. */ }
    return sessions
  }

  return {
    queuePreviousWorkWrite,
    readSessionInQueue,
    readSessionsInQueue,
    readSessionsForImageCleanupInQueue: () => readSessionsInQueue(undefined, true),
    writeSessionInQueue,
    deleteSessionInQueue,
    checkLeaseInQueue,
    writeLeasedInQueue,
    async clearSessionFilesInQueue() {
      for (const id of await files?.listIds() ?? []) {
        noteRemoval(id)
        await files?.remove(id)
      }
    },
    readPreviousWorkSession: (id: string) => queuePreviousWorkWrite(() => readSessionInQueue(id)),
    loadPreviousWorkSessions: (isCurrent: OperationGuard = () => true) =>
      queuePreviousWorkWrite(() => loadSessionsInQueue(isCurrent)),
    loadPreviousWorkSessionsWithLegacyMigration: (size: { width: number; height: number }, isCurrent: OperationGuard = () => true, onUnreadable?: () => void) =>
      queuePreviousWorkWrite(async () => {
        await migrateLegacyPracticeAutosaves(size, isCurrent)
        return loadSessionsInQueue(isCurrent, onUnreadable)
      }),
    migrateLegacyPracticeAutosavesInQueue: migrateLegacyPracticeAutosaves,
    savePreviousWorkSession: (session: SavedPracticeSession, isCurrent: OperationGuard) =>
      queuePreviousWorkWrite(async () => {
        // A drawing without a paper photo never replaces a keepsake (a 1.x screen saving it back as ink would
        // lose the photo, and the next sweep would delete its file).
        if (!session.paperPhoto) {
          const existing = await readSessionInQueue(session.sessionId).catch((error: unknown) => {
            if (isUnreadableDrawingRecordError(error)) return null
            throw error
          })
          if (existing?.paperPhoto) return false
        }
        return writeIfCurrent(isCurrent, () => writeSessionInQueue(session))
      }),
  }
}
