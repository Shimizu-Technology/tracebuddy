import type AsyncStorage from '@react-native-async-storage/async-storage'
import { createOperationQueue, writeIfCurrent } from '../../practiceOperations'
import type { OperationGuard } from '../../practiceOperations'
import { normalizeSavedPracticeSession } from '../../practiceStorageModel'
import type { SavedPracticeSession } from '../../practiceStorageModel'
import { canUseDrawingRecordFile } from './drawingRecords'
import type { createDrawingRecords } from './drawingRecords'
import { historicalLegacyPracticeSessionId, legacyPracticeSessionId, normalizeLegacyPracticeAutosave } from './legacyPractice'
import { isLibraryReplayRepairError, LibraryReplayRepairError, safeReplayOperationId } from './libraryReplay'
import type { LibraryReplayIntent, LibraryReplayStore, PendingLibraryOperation } from './libraryReplay'
import { drawingImageUris } from './practiceImageCleanup'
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

type StagedLegacyUpgradePayload = {
  kind: 'legacy-autosave-upgrade'
  legacyKey: string
  /** The exact legacy row this upgrade was staged from. Replay compares it before publishing or removing anything. */
  legacyRaw: string
  legacyCanvasSize: { width: number; height: number }
  targetSessionId: string
  historicalSessionId?: string
  session: SavedPracticeSession
}

function makeStagedImageSentinel(uris: readonly string[]): SavedPracticeSession {
  return {
    version: 2,
    sessionId: '__staged-image-references__',
    title: 'Staged',
    source: { kind: 'custom', drawingId: '__staged__', drawingName: 'Staged', drawingTheme: 'Staged' },
    createdAt: '1970-01-01T00:00:00.000Z',
    updatedAt: '1970-01-01T00:00:00.000Z',
    strokes: [],
    stickers: uris.map((uri, index) => ({
      stickerId: `staged-${index}`,
      kind: 'image',
      label: 'Staged',
      x: 0,
      y: 0,
      width: 100,
      height: 100,
      rotation: 0,
      opacity: 1,
      uri,
    })),
    canvasWidth: 1000,
    canvasHeight: 1000,
    guideOpacity: 0.24,
    guideOnTop: true,
    markerColor: '#18243A',
    markerWidth: 9,
    brushToolId: 'marker',
  }
}

const legacyUpgradeOperationPrefix = 'legacy-upgrade'
const legacySessionPrefix = 'legacy-'

/**
 * What unfinished library work blocks after a settle. `all`: the scope of something pending is unknown, so nothing
 * can be shown as independent. `legacy`: an upgrade of an unknown legacy row is pending, so every upgraded
 * drawing and legacy row waits.
 */
type LibraryBarrier = {
  all: boolean
  legacy: boolean
  ids: Set<string>
  keys: Set<string>
  pending: boolean
  errors: LibraryReplayRepairError[]
}

function openBarrier(): LibraryBarrier {
  return { all: false, legacy: false, ids: new Set(), keys: new Set(), pending: false, errors: [] }
}

function barrierBlocksId(barrier: LibraryBarrier, id: string) {
  return barrier.all || barrier.ids.has(id) || (barrier.legacy && id.startsWith(legacySessionPrefix))
}

function barrierError(barrier: LibraryBarrier) {
  return barrier.errors[0] ?? new LibraryReplayRepairError('pending-operation', 'A library operation is still pending')
}

function asRepairError(error: unknown, operationId?: string, targetSessionIds: readonly string[] = []) {
  if (isLibraryReplayRepairError(error)) return error
  const message = error instanceof Error ? error.message : String(error)
  return new LibraryReplayRepairError('pending-operation', `Library operation ${operationId ?? ''} is still pending: ${message}`, operationId, targetSessionIds)
}

/** Legacy upgrade targets are a function of the legacy key alone, so the key settles which drawings can be affected. */
function legacyUpgradeScope(legacyKey: string) {
  const historicalId = historicalLegacyPracticeSessionId(legacyKey)
  return {
    ids: [legacyPracticeSessionId(legacyKey), ...(historicalId ? [historicalId] : [])],
    keys: [legacyKey],
  }
}

/**
 * A damaged intent cannot run, and its own fields can't be trusted. Its scope is certain only when the staged
 * input names a legacy key whose operation ID is exactly this intent's file name.
 */
function damagedOperationScope(operation: PendingLibraryOperation): { all: true } | { legacy: true } | { ids: string[]; keys: string[] } {
  if (operation.stagedRaw !== null) {
    try {
      const staged = JSON.parse(operation.stagedRaw) as Partial<StagedLegacyUpgradePayload>
      if (staged?.kind === 'legacy-autosave-upgrade' && typeof staged.legacyKey === 'string'
        && staged.legacyKey.startsWith(legacyPracticeAutosavePrefix)
        && safeReplayOperationId(legacyUpgradeOperationPrefix, staged.legacyKey) === operation.operationId) {
        return legacyUpgradeScope(staged.legacyKey)
      }
    } catch { /* Fall through to a wider scope. */ }
  }
  if (operation.operationId.startsWith(`${legacyUpgradeOperationPrefix}-`)) return { legacy: true }
  return { all: true }
}

function parseStagedLegacyUpgrade(intent: LibraryReplayIntent, payloadRaw: string): StagedLegacyUpgradePayload {
  try {
    const parsed = JSON.parse(payloadRaw) as Partial<StagedLegacyUpgradePayload>
    const session = normalizePreviousWorkSession(parsed.session)
    const size = parsed.legacyCanvasSize
    if (
      parsed.kind !== 'legacy-autosave-upgrade'
      || typeof parsed.legacyKey !== 'string'
      || typeof parsed.legacyRaw !== 'string'
      || !size || typeof size.width !== 'number' || typeof size.height !== 'number'
      || typeof parsed.targetSessionId !== 'string'
      || !session
      || session.sessionId !== parsed.targetSessionId
      || parsed.targetSessionId !== legacyPracticeSessionId(parsed.legacyKey)
      || !intent.targetStorageKeys.includes(parsed.legacyKey)
      || !intent.targetSessionIds.includes(parsed.targetSessionId)
    ) {
      throw new Error('Invalid staged legacy upgrade payload')
    }
    return {
      kind: 'legacy-autosave-upgrade',
      legacyKey: parsed.legacyKey,
      legacyRaw: parsed.legacyRaw,
      legacyCanvasSize: { width: size.width, height: size.height },
      targetSessionId: parsed.targetSessionId,
      historicalSessionId: typeof parsed.historicalSessionId === 'string' ? parsed.historicalSessionId : undefined,
      session,
    }
  } catch {
    throw new LibraryReplayRepairError(
      'corrupt-staged-input',
      `Staged legacy upgrade payload is unreadable for ${intent.operationId}`,
      intent.operationId,
      intent.targetSessionIds,
    )
  }
}

function isNewer(candidate: SavedPracticeSession, than: SavedPracticeSession) {
  const a = Date.parse(candidate.updatedAt)
  const b = Date.parse(than.updatedAt)
  return Number.isFinite(a) && (!Number.isFinite(b) || a > b)
}

export function createPreviousWorkStorage(
  storage: PreviousWorkIO,
  files?: ReturnType<typeof createDrawingRecords>,
  replay?: LibraryReplayStore,
) {
  const queuePreviousWorkWrite = createOperationQueue()

  async function readRecordRawInQueue(id: string, forImageCleanup: boolean) {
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

  /** The write itself, for callers that already settled the barrier for this ID in the same queue turn. */
  function writeRecordInQueue(session: SavedPracticeSession) {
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

  async function writeVerifiedInQueue(session: SavedPracticeSession) {
    await writeRecordInQueue(session)
    const verified = await readRecordRawInQueue(session.sessionId, false)
    if (!verified || drawingSignature(verified) !== drawingSignature(session)) {
      throw new Error(`Upgraded drawing ${session.sessionId} failed readback verification`)
    }
  }

  /**
   * Replays one staged legacy upgrade. Every input is read again first: an older app run between attempts may
   * have migrated, edited or deleted the drawing, or saved a newer legacy row. Nothing is retired until the
   * published result reads back exactly, and a version that is not published is kept for repair.
   */
  async function executeLegacyUpgradeInQueue(intent: LibraryReplayIntent, payloadRaw: string) {
    if (!replay) throw new Error('Library replay is unavailable')
    if (intent.kind !== 'legacy-autosave-upgrade') {
      throw new LibraryReplayRepairError(
        'unsupported-intent',
        `Unsupported pending library operation: ${intent.kind}`,
        intent.operationId,
        intent.targetSessionIds,
      )
    }
    const payload = parseStagedLegacyUpgrade(intent, payloadRaw)
    const retain = (label: string, session: SavedPracticeSession) => replay.retainForRepair(intent.operationId, label, session)
    const staged = payload.session
    const aliasRaw = await storage.getItem(payload.legacyKey)
    const target = await readRecordRawInQueue(payload.targetSessionId, false)
    const historical = payload.historicalSessionId && payload.historicalSessionId !== payload.targetSessionId
      ? await readRecordRawInQueue(payload.historicalSessionId, false)
      : null

    if (aliasRaw === null) {
      // The legacy row was consumed outside this operation: only an earlier app version can do that while the
      // intent is pending. Whatever it left (nothing after a delete, or its own copy) is the current library.
      const kept = target ?? historical
      if (kept && drawingSignature(kept) !== drawingSignature(staged)) await retain('staged', staged)
      return
    }

    let desired = staged
    let retainedAlias: SavedPracticeSession | null = null
    if (aliasRaw !== payload.legacyRaw) {
      // An earlier app version saved this legacy row again after staging.
      let aliasSession: SavedPracticeSession | null = null
      try { aliasSession = normalizeLegacyPracticeAutosave(JSON.parse(aliasRaw), payload.legacyKey, payload.legacyCanvasSize) } catch { /* unreadable */ }
      if (!aliasSession) {
        throw new LibraryReplayRepairError(
          'changed-input',
          `Legacy drawing ${payload.legacyKey} changed and can't be read`,
          intent.operationId,
          intent.targetSessionIds,
        )
      }
      if (isNewer(aliasSession, staged)) desired = aliasSession
      else if (drawingSignature(aliasSession) !== drawingSignature(staged)) retainedAlias = aliasSession
    }

    const current = target ?? historical
    if (current && drawingSignature(current) === drawingSignature(desired)) {
      // Already published and verified.
    } else if (historical || (current && isNewer(current, desired))) {
      // Newer work, or a copy under the historical ID, stays. The upgrade result is kept for repair.
      await retain('incoming', desired)
    } else {
      // Not newer: an unverified result of this same operation (for example a torn or damaged write).
      if (current) await retain('displaced', current)
      await writeVerifiedInQueue(desired)
    }
    if (retainedAlias) await retain('alias', retainedAlias)

    // Recheck the input immediately before retiring it.
    if (await storage.getItem(payload.legacyKey) !== aliasRaw) {
      throw new LibraryReplayRepairError(
        'changed-input',
        `Legacy drawing ${payload.legacyKey} changed during upgrade`,
        intent.operationId,
        intent.targetSessionIds,
      )
    }
    await storage.removeItem(payload.legacyKey)
    if (await storage.getItem(payload.legacyKey) !== null) {
      throw new Error(`Legacy drawing key ${payload.legacyKey} could not be removed`)
    }
  }

  /** Removes everything Clear all covers in this store. Idempotent, so an unfinished clear can run again. */
  async function clearLibraryDataInQueue() {
    // Pending operations go first: nothing staged can publish over the clear.
    await replay?.clearOperations()
    for (const key of await storage.getAllKeys()) {
      if (key === previousWorkIndexKey || key.startsWith(previousWorkSessionPrefix) || key.startsWith(legacyPracticeAutosavePrefix)) {
        if (key.startsWith(previousWorkSessionPrefix)) noteRemoval(key.slice(previousWorkSessionPrefix.length))
        if (key.startsWith(legacyPracticeAutosavePrefix)) noteRemoval(legacyPracticeSessionId(key))
        await storage.removeItem(key)
      }
    }
    for (const id of await files?.listIds() ?? []) {
      noteRemoval(id)
      await files?.remove(id)
    }
  }

  /**
   * The confirmed grown-up Delete all. A durable marker goes first, so an interruption at any later step finishes
   * the clear before anything is read on the next launch. If the marker can't be written (a full disk), pending
   * operations are still removed before any drawing, so nothing staged can bring a drawing back.
   */
  async function clearAllSessionsInQueue() {
    await replay?.beginClear().catch(() => undefined)
    await clearLibraryDataInQueue()
    await replay?.endClear()
  }

  /**
   * Runs inside the queue at the start of every read and write admission. A pending clear finishes first. Then
   * pending operations: a damaged one blocks its certain scope (or everything); a valid one in scope replays and
   * retires only after exact verification, and a failure blocks its own targets. `scope` limits replay to
   * operations touching one drawing; without it every operation runs.
   */
  async function settleInQueue(scope?: { sessionId: string }): Promise<LibraryBarrier> {
    const barrier = openBarrier()
    if (!replay) return barrier
    const blockAll = (error: unknown) => {
      barrier.all = true
      barrier.pending = true
      barrier.errors.push(asRepairError(error))
      return barrier
    }
    let state: Awaited<ReturnType<LibraryReplayStore['listPending']>>
    try { state = await replay.listPending() } catch (error) { return blockAll(error) }
    if (state.clearPending) {
      try {
        await clearLibraryDataInQueue()
        await replay.endClear()
      } catch (error) { return blockAll(error) }
      return barrier
    }
    for (const operation of state.operations) {
      const { intent } = operation
      if (!intent) {
        barrier.pending = true
        barrier.errors.push(operation.damage ?? asRepairError('damaged intent', operation.operationId))
        const damaged = damagedOperationScope(operation)
        if ('all' in damaged) barrier.all = true
        else if ('legacy' in damaged) barrier.legacy = true
        else {
          damaged.ids.forEach((id) => barrier.ids.add(id))
          damaged.keys.forEach((key) => barrier.keys.add(key))
        }
        continue
      }
      if (scope && !intent.targetSessionIds.includes(scope.sessionId)) {
        barrier.pending = true // Independent of this drawing. It still blocks new operations and cleanup.
        continue
      }
      try {
        const payload = await replay.readVerifiedPayload(intent)
        await executeLegacyUpgradeInQueue(intent, payload)
        await replay.completeIntent(intent)
      } catch (error) {
        barrier.pending = true
        barrier.errors.push(asRepairError(error, intent.operationId, intent.targetSessionIds))
        intent.targetSessionIds.forEach((id) => barrier.ids.add(id))
        intent.targetStorageKeys.forEach((key) => barrier.keys.add(key))
      }
    }
    return barrier
  }

  /** For one drawing: settle, then reject while anything pending may still change it. */
  async function admitInQueue(id: string) {
    const barrier = await settleInQueue({ sessionId: id })
    if (barrierBlocksId(barrier, id)) throw barrierError(barrier)
  }

  async function readSessionInQueue(id: string, forImageCleanup = false) {
    await admitInQueue(id)
    const session = await readRecordRawInQueue(id, forImageCleanup)
    if (session) readAtRemoval.set(session, removalsOf(id))
    return session
  }

  async function listSessionIdsInQueue() {
    const keys = await storage.getAllKeys()
    const oldIds = keys.filter((key) => key.startsWith(previousWorkSessionPrefix)).map((key) => key.slice(previousWorkSessionPrefix.length))
    return [...new Set([...oldIds, ...(await files?.listIds() ?? [])])]
  }

  /**
   * With `onUnreadable` (the gallery) blocked and unreadable drawings are reported and left out while verified
   * independent work loads. Without it (export, image cleanup) anything unsettled rejects the whole read.
   */
  async function readSessionsInQueue(onUnreadable?: () => void, forImageCleanup = false) {
    const barrier = await settleInQueue()
    if (barrier.pending && (forImageCleanup || !onUnreadable)) throw barrierError(barrier)
    if (barrier.pending) {
      onUnreadable?.()
      if (barrier.all) return []
    }
    // The old index is only a cache. A missing entry or a failed index write
    // cannot hide a committed drawing, even when the index parses correctly.
    const ids = await listSessionIdsInQueue()
    const sessions: SavedPracticeSession[] = []
    if (forImageCleanup) {
      for (const id of ids) {
        if (files && canUseDrawingRecordFile(id)) {
          for (const copy of ['primary', 'previous'] as const) {
            const raw = await files.read(id, copy)
            if (raw !== null) {
              const session = parseRecord(raw, id, false)
              if (session) sessions.push(session)
            }
          }
        }
        const legacyRaw = await storage.getItem(previousWorkSessionKey(id))
        if (legacyRaw !== null) {
          const legacySession = parseRecord(legacyRaw, id, true)
          if (legacySession) sessions.push(legacySession)
        }
      }
      if (replay) {
        const stagedUris = await replay.collectReferencedImageUris()
        if (stagedUris.length > 0) sessions.push(makeStagedImageSentinel(stagedUris))
      }
      return sessions
    }
    for (let offset = 0; offset < ids.length; offset += 8) {
      const batch = await Promise.all(ids.slice(offset, offset + 8).map(async (id) => {
        if (barrierBlocksId(barrier, id)) return null // Reported above.
        try {
          const session = await readRecordRawInQueue(id, false)
          if (session) readAtRemoval.set(session, removalsOf(id))
          return session
        } catch (error) {
          if (!onUnreadable) throw error
          onUnreadable()
          return null
        }
      }))
      for (const session of batch) if (session) sessions.push(session)
    }
    return sessions.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
  }

  /** Every direct writer (imports, lesson archives) passes the same barrier as reads and leased saves. */
  async function writeSessionInQueue(session: SavedPracticeSession) {
    await admitInQueue(session.sessionId)
    await writeRecordInQueue(session)
  }

  async function deleteSessionInQueue(id: string, before?: SavedPracticeSession | null) {
    await admitInQueue(id)
    // The queue excludes restore and other writers until this check finishes. A failed Start over
    // must keep its editor writable only when we can verify the same committed drawing survived.
    try {
      await removeSessionData(id)
    } catch (error) {
      const remaining = before && await readRecordRawInQueue(id, false).catch(() => null)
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
    await admitInQueue(lease.id)
    if (!isCurrent()) return 'revoked'
    const { status, committed } = await checkLeaseInQueue(lease)
    if (status !== 'current') return status
    // A drawing without a paper photo never replaces a keepsake (a 1.x screen saving it back as ink would
    // lose the photo, and the next sweep would delete its file).
    if (committed?.paperPhoto && !session.paperPhoto) return 'changed'
    if (!isCurrent()) return 'revoked'
    const signature = drawingSignature(session)
    lease.unconfirmed = signature
    await writeRecordInQueue(session)
    lease.base = signature
    lease.unconfirmed = null
    return isCurrent() ? 'current' : 'revoked'
  }

  async function migrateLegacyPracticeAutosaves(
    legacyCanvasSize: { width: number; height: number },
    isCurrent: OperationGuard,
    requireWritable = false,
    onUnreadable?: () => void,
  ) {
    const reportOrThrow = (error: unknown) => {
      if (requireWritable) throw error
      onUnreadable?.()
    }
    // One operation at a time: while anything is pending or damaged, no new upgrade starts.
    const barrier = await settleInQueue()
    if (barrier.pending) return reportOrThrow(barrierError(barrier))
    const keys = await storage.getAllKeys()
    for (const key of keys.filter((key) => key.startsWith(legacyPracticeAutosavePrefix))) {
      if (!isCurrent()) return
      let raw: string | null
      try { raw = await storage.getItem(key) } catch (error) {
        reportOrThrow(error)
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
      const historicalId = historicalLegacyPracticeSessionId(key)
      // A torn or unreadable target, or a failed read, leaves this row in place for Retry. Others continue.
      let existing: SavedPracticeSession | null
      try {
        existing = await readRecordRawInQueue(session.sessionId, false)
          ?? (historicalId && historicalId !== session.sessionId ? await readRecordRawInQueue(historicalId, false) : null)
      } catch (error) {
        reportOrThrow(error)
        continue
      }
      if (existing) {
        // An earlier upgrade already published this drawing. Never overwrite it; drop the leftover row.
        try {
          if (isCurrent()) await storage.removeItem(key)
        } catch (error) { reportOrThrow(error) }
        continue
      }
      if (!replay) {
        // Without a replay store, a kill after the drawing write leaves the old autosave for the existing check above.
        try {
          if (isCurrent()) await writeRecordInQueue(session)
          if (isCurrent()) await storage.removeItem(key)
        } catch (error) { reportOrThrow(error) }
        continue
      }
      const payload: StagedLegacyUpgradePayload = {
        kind: 'legacy-autosave-upgrade',
        legacyKey: key,
        legacyRaw: raw,
        legacyCanvasSize: { width: legacyCanvasSize.width, height: legacyCanvasSize.height },
        targetSessionId: session.sessionId,
        historicalSessionId: historicalId,
        session,
      }
      const payloadRaw = JSON.stringify(payload)
      const scope = legacyUpgradeScope(key)
      try {
        const intent = await replay.stageAndPublish({
          operationId: safeReplayOperationId(legacyUpgradeOperationPrefix, key),
          kind: 'legacy-autosave-upgrade',
          targetSessionIds: scope.ids,
          targetStorageKeys: scope.keys,
          referencedImageUris: drawingImageUris(session),
          payload: payloadRaw,
        })
        await executeLegacyUpgradeInQueue(intent, payloadRaw)
        await replay.completeIntent(intent)
      } catch (error) {
        // The legacy row and any published intent stay for replay. Nothing else starts while it is pending.
        reportOrThrow(error)
        const pending = await replay.listPending().then(
          (state) => state.clearPending || state.operations.length > 0,
          () => true,
        )
        if (pending) return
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
    clearAllSessionsInQueue,
    /** Kept for callers of the earlier name: the same durable Delete all. */
    clearSessionFilesInQueue: clearAllSessionsInQueue,
    readPreviousWorkSession: (id: string) => queuePreviousWorkWrite(() => readSessionInQueue(id)),
    loadPreviousWorkSessions: (isCurrent: OperationGuard = () => true) =>
      queuePreviousWorkWrite(() => loadSessionsInQueue(isCurrent)),
    loadPreviousWorkSessionsWithLegacyMigration: (size: { width: number; height: number }, isCurrent: OperationGuard = () => true, onUnreadable?: () => void) =>
      queuePreviousWorkWrite(async () => {
        await migrateLegacyPracticeAutosaves(size, isCurrent, false, onUnreadable)
        return loadSessionsInQueue(isCurrent, onUnreadable)
      }),
    migrateLegacyPracticeAutosavesInQueue: migrateLegacyPracticeAutosaves,
    savePreviousWorkSession: (session: SavedPracticeSession, isCurrent: OperationGuard) =>
      queuePreviousWorkWrite(async () => {
        await admitInQueue(session.sessionId)
        // A drawing without a paper photo never replaces a keepsake (a 1.x screen saving it back as ink would
        // lose the photo, and the next sweep would delete its file).
        if (!session.paperPhoto) {
          const existing = await readRecordRawInQueue(session.sessionId, false).catch((error: unknown) => {
            if (isUnreadableDrawingRecordError(error)) return null
            throw error
          })
          if (existing?.paperPhoto) return false
        }
        return writeIfCurrent(isCurrent, () => writeRecordInQueue(session))
      }),
  }
}
