import type AsyncStorage from '@react-native-async-storage/async-storage'
import { createOperationQueue, writeIfCurrent } from '../../practiceOperations'
import type { OperationGuard } from '../../practiceOperations'
import { savedTime } from '../../practiceStorageModel'
import type { SavedPracticeSession } from '../../practiceStorageModel'
import { rowMark, scopeHas } from './clearScope'
import type { ClearScope } from './clearScope'
import { canUseDrawingRecordFile, drawingRecordFileName } from './drawingRecords'
import type { createDrawingRecords } from './drawingRecords'
import { clearRemovedNothing } from './legacyClearSession'
import { historicalLegacyPracticeSessionId, legacyIdBelongsToKeyAlone, legacyPracticeSessionId, normalizeLegacyPracticeAutosave } from './legacyPractice'
import {
  asRepairError, barrierBlocksId, barrierError, createLegacyUpgradeReplay, damagedOperationScope, intentTouchesId, isLegacyRowUpgrade,
  legacyUpgradeOperationPrefix, legacyUpgradeScope, makeStagedImageSentinel, openBarrier,
} from './legacyUpgradeReplay'
import type { LibraryBarrier, StagedLegacyUpgradePayload } from './legacyUpgradeReplay'
import { lessonArchiveParts } from './lessonAttempts'
import { createLessonRestoreReplay, isLessonRecordId, lessonRestoreOperationPrefix, lessonSlotId } from './lessonRestoreReplay'
import type { LessonChange } from './lessonRestoreReplay'
import { digestReplayPayload, isLibraryReplayRepairError, LibraryReplayRepairError, safeReplayOperationId } from './libraryReplay'
import type { LibraryReplayIntent, LibraryReplayRepairReason, LibraryReplayStore } from './libraryReplay'
import { parseLearningProgress } from './localSettings'
import { isWorthKeeping } from './drawingWork'
import { createRecentlyDeleted, isSameDeletedKey } from './recentlyDeleted'
import type { DeletedPhotoFiles, DeletedReason, RecentlyDeletedItem, RecoverOutcome, RemoveDeletedTarget, RestoreMarksApproval } from './recentlyDeleted'
import { createReefRecovery } from './reefRecovery'
import type { createReefScenePersistence } from './reefScenePersistence'
import { drawingImageUris } from './practiceImageCleanup'
import { normalizePreviousWorkSession, parseRecord, UnreadableDrawingRecordError, isUnreadableDrawingRecordError } from './previousWorkRecord'
import { learningProgressKey, legacyPracticeAutosavePrefix, previousWorkIndexKey, previousWorkSessionPrefix, reefSceneKey } from './storageKeys'

export function previousWorkSessionKey(sessionId: string) {
  return `${previousWorkSessionPrefix}${sessionId}`
}

export function makePracticeSaveSignature(session: Pick<SavedPracticeSession, 'source' | 'strokes' | 'stickers' | 'canvasWidth' | 'canvasHeight' | 'guideOpacity' | 'guideOnTop' | 'markerColor' | 'markerWidth' | 'brushToolId' | 'stamp' | 'finishedAt'>) {
  return JSON.stringify(session)
}

export function serializePreviousWorkIndex(ids: string[]) {
  return JSON.stringify({ version: 1, ids })
}

export { isLibraryReplayRepairError } from './libraryReplay'
export { isTransientRecentlyDeletedReadError } from './recentlyDeleted'
export { isUnreadableDrawingRecordError, normalizePreviousWorkSession, parsePreviousWorkSession, UnreadableDrawingRecordError } from './previousWorkRecord'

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

// Confirmed Delete alls in this run. Memory only, like the removal counts: work captured before one is obsolete.
let clearsConfirmed = 0
let unreadRowNonce = 0

/** How many Delete alls were confirmed in this run. A replay of one left by an earlier run doesn't count. */
export function libraryClearCount() {
  return clearsConfirmed
}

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

/** An editor held still: what is on its page now, saved or not, and the lease it writes with. */
export type HeldDrawing = { session: SavedPracticeSession; lease: DrawingLease; release: () => void }
const openEditors = new Map<string, () => Promise<HeldDrawing>>()

/** While an editor is open, a Delete made somewhere else can ask it for marks that aren't saved yet. Memory only. */
export function registerOpenDrawing(id: string, hold: () => Promise<HeldDrawing>) {
  openEditors.set(id, hold)
  return () => { if (openEditors.get(id) === hold) openEditors.delete(id) }
}

/** Ends the stroke in progress and stops new ones until `release`. Null when no editor has this drawing open. */
export async function holdOpenDrawing(id: string) {
  return await openEditors.get(id)?.() ?? null
}

/** `current`: the committed record is the lease's. `changed`: another writer replaced it. `deleted`: it is gone. */
export type LeaseStatus = 'current' | 'changed' | 'deleted'

type PreviousWorkIO = Pick<typeof AsyncStorage, 'getAllKeys' | 'getItem' | 'setItem' | 'removeItem'>

export type ClearLeftovers = { repairLeft: boolean; cachesLeft: boolean }

export type PreviousWorkOptions = {
  /** The native app closes new admissions while a grown-up clear owns the queue. */
  allowNewWork?: () => boolean
  /** Called in the clear turn after marker verification and before deletion. */
  onClearDeleting?: () => void
  /** Local settings Clear all also removes except `kept`, verified. Runs only once the clear is durably confirmed. */
  clearSettingsInQueue?: (kept: readonly string[]) => Promise<void>
  /** Verifies stored drawing images are gone except `kept`. Returns whether image caches could not be cleared. */
  clearImagesInQueue?: (kept: readonly string[]) => Promise<boolean>
  /** The stored photos, so Recently Deleted can keep a copy of each one it needs. */
  photoFiles?: DeletedPhotoFiles
  reefSceneStorage?: Pick<ReturnType<typeof createReefScenePersistence>, 'readSnapshot' | 'write'>
}

/** In-memory callback cause for a single record whose stored bytes are unreadable (distinct from I/O errors). */
export const unreadableRecordCause = 'unreadable-record' as const
export type UnreadableReportCause = LibraryReplayRepairReason | typeof unreadableRecordCause

/** What was drawn after an interrupted Delete all started: the stored keys and files that stay, and what goes with them. */
type DrawnSince = { names: ReadonlySet<string>; lessonIds: ReadonlySet<string>; images: readonly string[] }
const nothingDrawnSince: DrawnSince = { names: new Set(), lessonIds: new Set(), images: [] }

/**
 * Told when the gallery leaves work out. A `LibraryReplayRepairReason` means unfinished library work holds drawings
 * back (so a backup restore can't run either); `'unreadable-record'` means a record's stored bytes couldn't be
 * parsed; `undefined` means a read failed (for example a transient I/O error).
 */
export type UnreadableReport = (reason?: UnreadableReportCause) => void

/**
 * Whether reading one record failed, its bytes or its content, while the library itself is open. Anything that holds the
 * library or the drawing back (an unfinished Delete all, restore or upgrade) is not about one record.
 */
export const isRecordReadError = (error: unknown) => !isLibraryReplayRepairError(error)

const repairReason = (error: unknown) => isLibraryReplayRepairError(error) ? error.reason : undefined

const reportCause = (error: unknown): UnreadableReportCause | undefined =>
  repairReason(error) ?? (isUnreadableDrawingRecordError(error) ? unreadableRecordCause : undefined)

export function createPreviousWorkStorage(
  storage: PreviousWorkIO,
  files?: ReturnType<typeof createDrawingRecords>,
  replay?: LibraryReplayStore,
  options: PreviousWorkOptions = {},
) {
  const queueLocalClear = createOperationQueue()
  function queuePreviousWorkWrite<T>(operation: () => Promise<T>) {
    if (options.allowNewWork?.() === false) {
      return Promise.reject(new LibraryReplayRepairError('pending-operation', 'Clear all is still finishing'))
    }
    return queueLocalClear(operation)
  }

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

  /** True when the newer record file is damaged (with no valid `.previous`) and a read would only fall back to an older row. */
  async function isRecordFileDamagedInQueue(id: string) {
    if (!files || !canUseDrawingRecordFile(id)) return false
    let corrupt = false
    for (const copy of ['primary', 'previous'] as const) {
      const raw = await files.read(id, copy)
      if (raw === null) continue
      try { if (parseRecord(raw, id, false)) return false } catch (error) {
        if (!isUnreadableDrawingRecordError(error)) throw error
        corrupt = true
      }
    }
    return corrupt
  }

  /** The write itself, for callers that already settled the barrier for this ID in the same queue turn. */
  function writeRecordInQueue(session: SavedPracticeSession, verifyStaged = false) {
    const value = JSON.stringify(session)
    const { sessionId } = session
    if (!files || !canUseDrawingRecordFile(sessionId)) return storage.setItem(previousWorkSessionKey(sessionId), value)
    return files.write(sessionId, value, (raw) => {
      if (raw === null) return false
      try { return Boolean(parseRecord(raw, sessionId, false)) } catch (error) {
        if (isUnreadableDrawingRecordError(error)) return false
        throw error
      }
    }, verifyStaged)
  }

  /** Staged bytes are verified before they replace anything, so a bad write never looks like another editor's work. */
  async function writeVerifiedInQueue(session: SavedPracticeSession) {
    await writeRecordInQueue(session, true)
    const verified = await readRecordRawInQueue(session.sessionId, false)
    if (!verified || drawingSignature(verified) !== drawingSignature(session)) {
      throw new Error(`Saved drawing ${session.sessionId} failed readback verification`)
    }
  }

  async function removeRecordVerifiedInQueue(id: string) {
    noteRemoval(id)
    await storage.removeItem(previousWorkSessionKey(id))
    if (files && canUseDrawingRecordFile(id)) await files.remove(id)
    if (await readRecordRawInQueue(id, true) !== null) throw new Error(`Replaced drawing ${id} could not be removed`)
  }

  /** Lessons whose unfinished restore was abandoned, until My drawings has said so, and those the last read reported. */
  const abandonedLessons = new Set<string>()
  /** Lessons acknowledged or cleanly restored whose removal from `lesson-conflicts.json` is still pending or failed. */
  const dismissedLessons = new Set<string>()
  let conflictsLoaded = false
  let reportedLessons: string[] = []

  async function flushDismissedConflictsInQueue() {
    if (!replay || dismissedLessons.size === 0) return
    const targets = [...dismissedLessons]
    try {
      await replay.clearLessonConflicts(targets)
      for (const id of targets) dismissedLessons.delete(id)
    } catch {
      // Keep in dismissedLessons so hydration skips them and the next queue turn retries the file removal.
    }
  }

  const lessonRestore = createLessonRestoreReplay({
    storage,
    normalize: normalizePreviousWorkSession,
    signature: drawingSignature,
    readRecord: (id) => readRecordRawInQueue(id, false),
    writeVerified: writeVerifiedInQueue,
    removeRecordVerified: removeRecordVerifiedInQueue,
    listIds: listSessionIdsInQueue,
    listDeletedIds: () => recentlyDeleted?.reservedIds() ?? Promise.resolve(new Set<string>()),
    retain: async (operationId, label, session) => { await replay?.retainForRepair(operationId, label, session) },
    markProgressCommitted: replay ? (operationId) => replay.markProgressCommitted(operationId) : undefined,
    isProgressCommitted: replay ? (operationId) => replay.isProgressCommitted(operationId) : undefined,
  })

  const reefStorage = options.reefSceneStorage
  const reefRecovery = createReefRecovery(reefStorage ? {
    read: () => reefStorage.readSnapshot(),
    async write(value, snapshot) {
      if (!await reefStorage.write(value, undefined, null, snapshot)) throw new Error('Could not save reef recovery')
    },
  } : {
    async read() {
      const setting = await storage.getItem(reefSceneKey)
      return { record: setting, setting }
    },
    write: (value) => storage.setItem(reefSceneKey, value),
  }, drawingSignature, (id, strict = false) => readRecordRawInQueue(id, strict), listSessionIdsInQueue)
  const recentlyDeleted = replay && createRecentlyDeleted({
    replay,
    storage,
    normalize: normalizePreviousWorkSession,
    signature: drawingSignature,
    readCopies: readEveryCopyInQueue,
    readRecord: (id) => readRecordRawInQueue(id, false),
    listIds: listSessionIdsInQueue,
    writeVerified: writeVerifiedInQueue,
    removeRecordVerified: removeRecordVerifiedInQueue,
    photoFiles: options.photoFiles,
    reef: reefRecovery,
  })

  /** The stored versions of one drawing that can be read, the current one first. A failed read rejects. */
  async function readEveryCopyInQueue(id: string) {
    const copies: SavedPracticeSession[] = []
    const add = (raw: string | null) => {
      if (raw === null) return
      try {
        const session = parseRecord(raw, id, true)
        if (session) copies.push(session)
      } catch (error) {
        if (!isUnreadableDrawingRecordError(error)) throw error
      }
    }
    if (files && canUseDrawingRecordFile(id)) {
      add(await files.read(id, 'primary'))
      add(await files.read(id, 'previous'))
    }
    add(await storage.getItem(previousWorkSessionKey(id)))
    return copies
  }

  const legacyUpgrade = replay && createLegacyUpgradeReplay({
    storage,
    replay,
    normalize: normalizePreviousWorkSession,
    signature: drawingSignature,
    readRecord: (id) => readRecordRawInQueue(id, false),
    writeVerified: writeVerifiedInQueue,
    removeRecordVerified: removeRecordVerifiedInQueue,
  })

  /** `mark` tells this very copy from a later one, also when its content can't be read. */
  type StoredCopy = { name: string; id: string; mark: () => Promise<string | null>; read: () => Promise<SavedPracticeSession | null> }

  /** Every stored copy of a drawing, by its storage key or file name. A leftover staging file isn't one. */
  async function listCopiesInQueue(): Promise<StoredCopy[]> {
    const copies: StoredCopy[] = []
    for (const key of await storage.getAllKeys()) {
      const mark = async () => {
        const raw = await storage.getItem(key)
        return raw === null ? null : rowMark(digestReplayPayload(raw))
      }
      if (key.startsWith(previousWorkSessionPrefix)) {
        const id = key.slice(previousWorkSessionPrefix.length)
        copies.push({ name: key, id, mark, read: async () => {
          const raw = await storage.getItem(key)
          return raw === null ? null : parseRecord(raw, id, true)
        } })
      } else if (key.startsWith(legacyPracticeAutosavePrefix)) {
        copies.push({ name: key, id: key, mark, read: async () => {
          const raw = await storage.getItem(key)
          const row = raw === null ? null : parseLegacyRow(raw, key, { width: 1000, height: 1000 })
          if (raw !== null && !row) throw new UnreadableDrawingRecordError('Old autosave is not readable')
          return row
        } })
      }
    }
    for (const id of await files?.listIds() ?? []) {
      for (const copy of ['primary', 'previous'] as const) {
        copies.push({ name: drawingRecordFileName(id) + (copy === 'primary' ? '' : '.previous'), id, mark: () => files!.mark(id, copy), read: async () => {
          const raw = await files!.read(id, copy)
          return raw === null ? null : parseRecord(raw, id, false)
        } })
      }
    }
    return copies
  }

  /**
   * What exists as Delete all starts: every copy's creation time and its own mark. A file that can't be read still has its
   * mark, so it can always be deleted, and a later drawing at its ID isn't taken for it. Without even that, Delete all stops
   * before its marker, with nothing removed. A copy an earlier marker (`covered`) already covers is recorded as it is there.
   */
  async function readClearScopeInQueue(covered?: ClearScope, clearId?: string): Promise<ClearScope> {
    const scope = new Map<string, string[]>()
    const add = (id: string, marks: string[]) => {
      const known = covered ? marks.filter((mark) => scopeHas(covered, id, mark)) : []
      if (marks.length > 0) scope.set(id, [...new Set([...scope.get(id) ?? [], ...(known.length > 0 ? known : marks)])])
    }
    try {
      for (const { name, id, mark, read } of await listCopiesInQueue()) {
        let own = await mark().catch(() => null)
        const created = await read().then((session) => session ? [savedTime(session.createdAt)] : [], (error: unknown) => {
          if (own !== null) return []
          // A row has no size or date to go by. This mark matches nothing later: this Delete all removes the row in the same
          // turn, and if it is interrupted first, the row is never removed as covered.
          if (!isStoredRow(name)) throw error
          own = `unread row ${clearId ?? 'clear'}-${unreadRowNonce += 1}-${Math.random().toString(36).slice(2, 10)}`
          return []
        })
        add(id, own === null ? created : created.length > 0 ? [...created, `fallback ${own}`] : [own])
        // An older app can still upgrade this row to a drawing, which then has the row's date.
        if (id.startsWith(legacyPracticeAutosavePrefix)) legacyUpgradeScope(id).ids.forEach((upgraded) => add(upgraded, created))
      }
    } catch (error) {
      throw new LibraryReplayRepairError('clear-unreadable-drawing', `A drawing could not be read to start Delete all: ${(error as Error).message}`)
    }
    return scope
  }

  /**
   * What an older app drew since the Delete all that recorded `scope`. A covered drawing stays covered when that app edited
   * it or moved it from its lesson to an archive, whose ID has the creation time too. Readable files check `createdAt`
   * first so a replacement at the same ID with the same byte size and whole-second timestamp is kept; a plain file/row
   * mark only covers a copy that was unreadable when Delete all started, while `fallback …` covers a previously readable
   * copy only when `read()` fails later.
   */
  async function readDrawnSinceInQueue(scope: ClearScope): Promise<DrawnSince> {
    const names = new Set<string>()
    const lessonIds = new Set<string>()
    const images: string[] = []
    for (const { name, id, mark, read } of await listCopiesInQueue()) {
      if (scope.get(id) === null) continue
      const archive = lessonArchiveParts(id)
      const isCovered = (createdAt: string) => scopeHas(scope, id, createdAt)
        || (archive !== undefined && scopeHas(scope, lessonSlotId(archive.lesson.id), createdAt))
      let session: SavedPracticeSession | null
      try { session = await read() } catch (error) {
        const own = await mark().catch(() => null)
        if (own !== null && (scopeHas(scope, id, own) || scopeHas(scope, id, `fallback ${own}`))) continue
        if (archive && isCovered(archive.createdAt)) continue
        // Nothing is removed yet.
        throw error
      }
      if (!session || isCovered(savedTime(session.createdAt))) continue
      const own = await mark().catch(() => null)
      if (own !== null && scopeHas(scope, id, own)) continue
      names.add(name)
      images.push(...drawingImageUris(session))
      if (id.startsWith(lessonSlotId(''))) lessonIds.add(id.slice(lessonSlotId('').length))
    }
    return { names, lessonIds, images }
  }

  /** Settings go as always, except the step of a lesson whose drawing stays. Returns the settings to leave in place. */
  async function keepLessonStepsInQueue(lessonIds: ReadonlySet<string>) {
    if (lessonIds.size === 0) return []
    const raw = await storage.getItem(learningProgressKey)
    const steps = Object.entries(parseLearningProgress(raw).stepByLessonId).filter(([id]) => lessonIds.has(id))
    if (steps.length === 0) return []
    const kept = JSON.stringify({ version: 1, completedLessonIds: [], stepByLessonId: Object.fromEntries(steps) })
    if (raw !== kept) await storage.setItem(learningProgressKey, kept)
    return [learningProgressKey]
  }

  /** Removes everything Clear all covers in this store. Idempotent, so an unfinished clear can run again. */
  async function clearLibraryDataInQueue(kept: ReadonlySet<string>) {
    // Pending operations go first: nothing staged can publish over the clear.
    const repairLeft = await replay?.clearOperations() ?? false
    abandonedLessons.clear()
    dismissedLessons.clear()
    conflictsLoaded = true
    for (const key of await storage.getAllKeys()) {
      if (isLibraryKey(key) && !kept.has(key)) {
        if (key.startsWith(previousWorkSessionPrefix)) noteRemoval(key.slice(previousWorkSessionPrefix.length))
        if (key.startsWith(legacyPracticeAutosavePrefix)) noteRemoval(legacyPracticeSessionId(key))
        await storage.removeItem(key)
      }
    }
    for (const id of await files?.listIds() ?? []) {
      const file = drawingRecordFileName(id)
      if (kept.has(file) || kept.has(`${file}.previous`)) continue // A covered copy beside it goes below.
      noteRemoval(id)
      await files?.remove(id)
    }
    // Abandoned staging has no committed name, so listIds skips it (and only tries to tidy it). Clear removes it too.
    for (const name of await files?.listOwnedFiles() ?? []) if (!kept.has(name)) await files?.removeOwnedFile(name)
    return repairLeft
  }

  function isLibraryKey(key: string) {
    return key === previousWorkIndexKey || isStoredRow(key)
  }

  function isStoredRow(key: string) {
    return key.startsWith(previousWorkSessionPrefix) || key.startsWith(legacyPracticeAutosavePrefix)
  }

  /**
   * Settings and library data, then an independent check that all of it is gone. The marker is retired last. `scope` is
   * what the verified markers cover. Null is everything: an old marker without a set, or one that this very turn recorded.
   */
  async function finishClearInQueue(scope: ClearScope | null): Promise<ClearLeftovers> {
    const { names, lessonIds, images } = scope ? await readDrawnSinceInQueue(scope) : nothingDrawnSince
    const clearSettings = async () => options.clearSettingsInQueue?.(await keepLessonStepsInQueue(lessonIds))
    options.onClearDeleting?.()
    // Keeping a lesson's step is a write, which a full device refuses until the covered drawings and photos are gone.
    if (lessonIds.size === 0) await clearSettings()
    const repairLeft = await clearLibraryDataInQueue(names)
    const cachesLeft = await options.clearImagesInQueue?.(images) ?? false
    if (lessonIds.size > 0) await clearSettings()
    if ((await storage.getAllKeys()).some((key) => isLibraryKey(key) && !names.has(key))
      || (await files?.listOwnedFiles() ?? []).some((name) => !names.has(name))) {
      throw new Error('Some library data could not be removed')
    }
    await replay?.endClear()
    return { repairLeft, cachesLeft }
  }

  /**
   * The confirmed grown-up Delete all. Nothing is removed unless a verified marker covers it. If its marker can't be saved
   * (`clear-not-started`), or a drawing can't be told from a later one to record it (`clear-unreadable-drawing`), nothing is
   * removed. When an earlier Delete all is unfinished, what that one covers is removed first, which can free the space this
   * marker needs. If it still can't be saved, whatever was drawn since the earlier one stays, and the error is
   * `clear-unverified` because some drawings are gone. Once confirmed, an interruption at any later step finishes the clear before anything is read on the next launch. The marker records what exists now, so
   * finishing it later never removes what an older app, which doesn't know the marker, drew in between.
   */
  async function clearAllSessionsInQueue(coverage: 'recorded' | 'all' = 'recorded') {
    // Counted at the request, before the marker: work captured earlier is obsolete whether or not this one lands.
    clearsConfirmed += 1
    let finishingEarlier = false
    // The 2.0 clear has a compatible fallback that honors the barrier. Its existing v1 marker covers even unreadable
    // aliases; preserve #172's recorded scope for the legacy entry that can coexist with older unguarded builds.
    const readScope = coverage === 'all' ? undefined : readClearScopeInQueue
    try {
      await replay?.beginClear(readScope).catch(async (error: unknown) => {
        if (repairReason(error) !== 'pending-operation') throw error
        finishingEarlier = true
        const { clear, scope } = await replay.listPending()
        if (clear === 'confirmed') await finishClearInQueue(scope)
        await replay.beginClear(readScope)
      })
    } catch (error) {
      // A lookup can fail before publication or after a successful move. Only a later read can distinguish them.
      const reason = repairReason(error)
      if ((clearRemovedNothing(error) && !finishingEarlier) || reason === 'corrupt-clear-marker') throw error
      throw new LibraryReplayRepairError('clear-unverified', 'Could not verify the Clear all marker')
    }
    return finishClearInQueue(null)
  }

  /** Startup/Retry must resolve the clear before routes that can show work or start transfers are mounted. */
  async function finishPendingClearInQueue(): Promise<ClearLeftovers | null> {
    const state = await replay?.readClearMarker() ?? 'none'
    if (state === 'none') {
      await replay?.sweepClearLeftovers()
      return null
    }
    const { clear, scope } = await replay!.listPending()
    if (clear !== 'confirmed') throw new LibraryReplayRepairError('corrupt-clear-marker', 'An unfinished Clear all could not be read')
    return finishClearInQueue(scope)
  }

  /**
   * Runs inside the queue at the start of every read and write admission. A pending clear finishes first. Then
   * pending operations: a damaged one blocks its certain scope (or everything); a valid one in scope replays and
   * retires only after exact verification, and a failure blocks its own targets. `scope` limits replay to
   * operations touching one drawing; without it every operation runs.
   */
  async function settleInQueue(scope?: { sessionId: string }, removing?: RecentlyDeletedItem): Promise<LibraryBarrier> {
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
    if (state.clear === 'damaged') {
      // Torn or unknown bytes never authorize removal. Keep everything and hold reads until a grown-up clears or repairs.
      return blockAll(new LibraryReplayRepairError('corrupt-clear-marker', 'An unfinished Delete all could not be read'))
    }
    if (state.clear === 'confirmed') {
      try { await finishClearInQueue(state.scope) } catch (error) { return blockAll(error) }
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
        else if ('lesson' in damaged) barrier.lessons.add(damaged.lesson)
        else {
          damaged.ids.forEach((id) => barrier.ids.add(id))
          damaged.keys.forEach((key) => barrier.keys.add(key))
        }
        if (!('all' in damaged) && !('lesson' in damaged)) barrier.copies = true
        continue
      }
      const lesson = restoringLesson(intent)
      if (scope && !intentTouchesId(intent, scope.sessionId) && !(lesson && isLessonRecordId(scope.sessionId, lesson))) {
        barrier.pending = true // Independent of this drawing. It still blocks new operations and cleanup.
        continue
      }
      try {
        const payload = await replay.readVerifiedPayload(intent)
        const abandoned = lesson !== undefined && await lessonRestore.replay(intent.operationId, lesson, payload) === 'abandoned'
        if (lesson === undefined) await legacyUpgrade!.execute(intent, payload)
        // Persist the pending conflict notice before retiring the intent so it survives an app restart.
        if (abandoned) {
          await replay.recordLessonConflict(lesson)
          dismissedLessons.delete(lesson)
          // A load may already have reported this lesson's older conflict. Its acknowledgement must not dismiss this one.
          reportedLessons = reportedLessons.filter((id) => id !== lesson)
          abandonedLessons.add(lesson)
        }
        await replay.completeIntent(intent)
      } catch (error) {
        barrier.pending = true
        if (lesson) barrier.lessons.add(lesson)
        const full = repairReason(error) === undefined && await replay.isOutOfSpaceFor(intent).catch(() => false)
        barrier.errors.push(full
          ? new LibraryReplayRepairError('insufficient-space', 'Not enough free storage space to finish', intent.operationId, intent.targetSessionIds)
          : asRepairError(error, intent.operationId, intent.targetSessionIds))
        intent.targetSessionIds.forEach((id) => barrier.ids.add(id))
        intent.targetStorageKeys.forEach((key) => barrier.keys.add(key))
        if (intent.kind === 'legacy-autosave-upgrade') barrier.copies = true
      }
    }
    if (barrier.all) return barrier
    try {
      await recentlyDeleted?.settle((error, { session: { sessionId } }) => {
        barrier.pending = true
        barrier.ids.add(sessionId)
        barrier.errors.push(asRepairError(error, undefined, [sessionId]))
      }, removing)
    } catch (error) { return blockAll(error) }
    await flushDismissedConflictsInQueue()
    return barrier
  }

  /**
   * Every way a grown-up takes a drawing out of My drawings. `session` is its newest version, which may never have been
   * saved. It is kept in Recently Deleted first, and `replace` runs only once it is. `done` says whether `replace` took the
   * stored drawing away: if not, nothing stays in Recently Deleted. An empty page is never kept.
   */
  async function keepDeletedInQueue<T>(session: SavedPracticeSession | null, reason: DeletedReason, replace: () => Promise<T>, done: (result: T) => boolean) {
    // Only a device without a documents folder has no store, and it has no drawing files either.
    if (!session || !isWorthKeeping(session, reason) || !recentlyDeleted) return replace()
    await admitInQueue(session.sessionId)
    return recentlyDeleted.keepWhile(session, reason, replace, done)
  }

  /** Newest first. Throws while the library itself is on hold. */
  async function listRecentlyDeletedInQueue() {
    const barrier = await settleInQueue()
    if (barrier.all) throw barrierError(barrier)
    return await recentlyDeleted?.list() ?? { items: [], unreadable: 0, unreadableKeys: [], copied: [] }
  }

  /** Drawing IDs reserved by Recently Deleted, without photo I/O. Rejects while any kept file can't be read. */
  async function listRecentlyDeletedIdsInQueue() {
    const barrier = await settleInQueue()
    if (barrier.all) throw barrierError(barrier)
    return await recentlyDeleted?.reservedIds() ?? new Set<string>()
  }

  /** The caller also holds the preferences queue: a lesson's step comes back with its drawing. */
  async function recoverDeletedInQueue(key: string, marksApproval?: RestoreMarksApproval): Promise<RecoverOutcome> {
    const { items } = await listRecentlyDeletedInQueue()
    const item = items.find((candidate) => isSameDeletedKey(candidate.key, key))
    if (!recentlyDeleted) return 'missing'
    if (item) await admitInQueue(item.session.sessionId)
    return recentlyDeleted.recover(key, marksApproval)
  }

  async function permanentlyRemoveDeletedInQueue(target: RemoveDeletedTarget, isCurrent: OperationGuard) {
    if (!isCurrent()) return 'revoked'
    // Let a pending clear or library journal settle first, but keep the recovery files and their copy plan for removal.
    const barrier = await settleInQueue(undefined, target.kind === 'drawing' ? target.item : undefined)
    if (barrier.all) throw barrierError(barrier)
    return await recentlyDeleted?.permanentlyRemove(target, isCurrent, async (unfinished) => {
      // No drawing is at these IDs, only what an interrupted write can have left.
      for (const id of unfinished) if (barrierBlocksId(barrier, id)) throw barrierError(barrier)
      for (const id of unfinished) {
        if (!isCurrent()) return 'revoked'
        await removeRecordVerifiedInQueue(id)
      }
      return 'removed'
    }, barrier.pending) ?? 'changed'
  }

  /** A lesson restore always targets its slot, so a stop holds every record of that lesson. */
  function restoringLesson(intent: LibraryReplayIntent) {
    const isRestore = intent.kind === 'lesson-restore'
      || (intent.kind === 'lesson-restart' && intent.operationId.startsWith(`${lessonRestoreOperationPrefix}-`))
    const slot = isRestore && intent.targetSessionIds.find((id) => id.startsWith(lessonSlotId('')))
    return slot ? slot.slice(lessonSlotId('').length) : undefined
  }

  /**
   * Restores one lesson as a whole. The change is durable before anything is replaced, and nothing else starts while it
   * is unfinished. The caller also holds the preferences queue: the lesson's step is part of the change. False: the
   * change contradicts itself, so nothing was staged or written.
   */
  async function commitLessonInQueue(change: LessonChange) {
    if (!await lessonRestore.canStage(change)) return false
    const operationId = safeReplayOperationId(lessonRestoreOperationPrefix, change.lessonId)
    if (!replay) {
      await lessonRestore.execute(operationId, change)
      return true
    }
    const intent = await replay.stageAndPublish({
      operationId,
      // Published under `lesson-restart`, which pre-#151 journal readers already accept: on rollback they hold only
      // `targetSessionIds` as `unsupported-intent` instead of treating the intent as corrupt and holding the whole library.
      kind: 'lesson-restart',
      targetSessionIds: [lessonSlotId(change.lessonId), ...change.archives, ...change.records.map(({ sessionId }) => sessionId)],
      targetStorageKeys: [learningProgressKey],
      referencedImageUris: change.records.flatMap(({ session }) => drawingImageUris(session)),
      payload: JSON.stringify(change),
    })
    await lessonRestore.execute(operationId, change)
    await replay.completeIntent(intent)
    abandonedLessons.delete(change.lessonId)
    dismissedLessons.add(change.lessonId)
    await flushDismissedConflictsInQueue()
    return true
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
  async function readSessionsInQueue(onUnreadable?: UnreadableReport, forImageCleanup = false) {
    const barrier = await settleInQueue()
    if (barrier.pending && (forImageCleanup || !onUnreadable)) throw barrierError(barrier)
    if (barrier.pending) {
      onUnreadable?.(barrierError(barrier).reason)
      if (barrier.all) return []
    } else if (onUnreadable) {
      // Load persisted conflict notices into memory once per run, skipping any lesson already acknowledged or
      // cleanly restored whose file removal has not yet landed.
      if (!conflictsLoaded && replay) {
        try {
          for (const id of await replay.readLessonConflicts()) {
            if (!dismissedLessons.has(id)) abandonedLessons.add(id)
          }
          conflictsLoaded = true
        } catch { /* Retry hydrating persisted conflicts on the next gallery read. */ }
      }
      if (abandonedLessons.size > 0) {
        onUnreadable('lesson-conflict')
        reportedLessons = [...abandonedLessons]
      }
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
          onUnreadable(reportCause(error))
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
    // The queue excludes restore and other writers until this check finishes. A failed delete keeps an editor's lease
    // only when the same committed drawing survived; a transient read-back error leaves the lease unrevoked while still
    // throwing the delete's own error (so e.g. insufficient-space is preserved).
    try {
      await removeSessionData(id)
    } catch (error) {
      if (!before) {
        noteRemoval(id)
        throw error
      }
      let remaining: SavedPracticeSession | null
      try {
        remaining = await readRecordRawInQueue(id, false)
      } catch (readError) {
        if (isUnreadableDrawingRecordError(readError)) noteRemoval(id)
        throw error
      }
      if (!remaining || drawingSignature(remaining) !== drawingSignature(before)) noteRemoval(id)
      throw error
    }
    noteRemoval(id)
  }

  function parseLegacyRow(raw: string, key: string, size: { width: number; height: number }) {
    let value: unknown
    try { value = JSON.parse(raw) } catch (error) {
      if (error instanceof SyntaxError) return null
      throw error
    }
    return normalizeLegacyPracticeAutosave(value, key, size)
  }

  async function removeSessionData(id: string) {
    // Keep the original AsyncStorage row during normal writes. Remove it first
    // on explicit deletion so it can never reappear underneath the newer file.
    const key = previousWorkSessionKey(id)
    if (id.startsWith('legacy-')) {
      for (const legacyKey of await storage.getAllKeys()) {
        if (!legacyKey.startsWith(legacyPracticeAutosavePrefix)) continue
        if (legacyPracticeSessionId(legacyKey) !== id && historicalLegacyPracticeSessionId(legacyKey) !== id) continue
        const raw = await storage.getItem(legacyKey)
        if (raw === null) continue
        // A stale menu can outlive a failed upgrade. Only migration can reconcile readable versions at the
        // household's canvas size. Never guess whether a short path is a resize or different artwork here.
        if (parseLegacyRow(raw, legacyKey, { width: 1000, height: 1000 })) {
          throw new LibraryReplayRepairError('pending-operation', 'Refresh My drawings before deleting this drawing')
        }
        // A malformed row can belong to another drawing if the ID was truncated or sanitized.
        if (legacyPracticeSessionId(legacyKey) === id && legacyIdBelongsToKeyAlone(legacyKey)) {
          await storage.removeItem(legacyKey)
          if (await storage.getItem(legacyKey) !== null) throw new Error('Legacy row could not be removed')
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

  type LegacyRowInspection =
    | { kind: 'missing' }
    | { kind: 'unparseable' }
    | { kind: 'held'; error: unknown }
    | {
        kind: 'ready'
        raw: string
        session: SavedPracticeSession
        target: SavedPracticeSession | null
        historical: SavedPracticeSession | null
        historicalId?: string
      }

  /**
   * Shared legacy-row inspection used by both `migrateLegacyPracticeAutosaves` and `isDrawingListedInGalleryInQueue`:
   * a row that reads but fails to parse is left alone without holding healthy drawings; an unreadable row or an
   * unreadable target/historical record holds the row's possible drawing IDs until a later retry succeeds.
   */
  async function inspectLegacyRowInQueue(
    key: string,
    legacyCanvasSize: { width: number; height: number },
    isCurrent: OperationGuard = () => true,
  ): Promise<LegacyRowInspection> {
    let raw: string | null
    try { raw = await storage.getItem(key) } catch (error) {
      return { kind: 'held', error }
    }
    if (raw === null) return { kind: 'missing' }
    const session = parseLegacyRow(raw, key, legacyCanvasSize)
    if (!session) return { kind: 'unparseable' }
    if (!isCurrent()) return { kind: 'missing' }
    const historicalId = historicalLegacyPracticeSessionId(key)
    let target: SavedPracticeSession | null
    let historical: SavedPracticeSession | null
    try {
      target = await readRecordRawInQueue(session.sessionId, false)
      historical = historicalId && historicalId !== session.sessionId ? await readRecordRawInQueue(historicalId, false) : null
    } catch (error) {
      return { kind: 'held', error }
    }
    return { kind: 'ready', raw, session, target, historical, historicalId }
  }

  async function migrateLegacyPracticeAutosaves(
    legacyCanvasSize: { width: number; height: number },
    isCurrent: OperationGuard,
    requireWritable = false,
    onUnreadable?: UnreadableReport,
  ): Promise<Set<string>> {
    // Before an intent exists, a failed read can still leave an old row beside its published drawing.
    // Hold both possible IDs for this load only. Retry can establish ownership at the actual canvas size.
    const held = new Set<string>()
    const holdRow = (key: string) => legacyUpgradeScope(key).ids.forEach((id) => held.add(id))
    const reportOrThrow = (error: unknown) => {
      if (requireWritable) throw error
      onUnreadable?.(reportCause(error))
    }
    // No second upgrade starts while an intent is pending. Its unexamined siblings can also have aliases.
    const barrier = await settleInQueue()
    if (barrier.pending) {
      reportOrThrow(barrierError(barrier))
      if (barrier.all) return held
    }
    const keys = (await storage.getAllKeys()).filter((key) => key.startsWith(legacyPracticeAutosavePrefix))
    let blocked = barrier.pending
    for (const key of keys) {
      if (!isCurrent()) return held
      if (blocked) {
        holdRow(key)
        continue
      }
      const inspected = await inspectLegacyRowInQueue(key, legacyCanvasSize, isCurrent)
      if (inspected.kind === 'missing') continue
      if (inspected.kind === 'unparseable') {
        // Keep unreadable legacy bytes without blocking healthy drawings, and say that something couldn't open.
        onUnreadable?.(unreadableRecordCause)
        continue
      }
      if (inspected.kind === 'held') {
        reportOrThrow(inspected.error)
        holdRow(key)
        continue
      }
      const { raw, session, target, historical, historicalId } = inspected
      const proven = (record: SavedPracticeSession) => isLegacyRowUpgrade(record, session, raw, drawingSignature, key)
      // Other legacy rows can share the historical ID, so a record there counts only when its content proves it is
      // this row. Two records for this row (its canonical and historical IDs), or an unproven one, go through
      // replay, which reconciles them first. Without replay the canonical record alone settles it, as before.
      if (!replay || !legacyUpgrade) {
        // Without a replay store the canonical record alone settles it, as before, and a kill after the drawing
        // write leaves the old autosave for this check.
        try {
          if (target === null && !(historical !== null && proven(historical)) && isCurrent()) await writeRecordInQueue(session)
          if (isCurrent()) await storage.removeItem(key)
        } catch (error) {
          reportOrThrow(error)
          holdRow(key)
        }
        continue
      }
      // Even a row an earlier upgrade already published is retired through a durable intent, so a failed or silent
      // removal leaves the drawing held (not deletable and then brought back) until replay verifies the row is gone.
      // A different row goes through the same replay, which compares every version before anything is retired.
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
        await legacyUpgrade.execute(intent, payloadRaw)
        await replay.completeIntent(intent)
      } catch (error) {
        // The legacy row and any published intent stay for replay. Nothing else starts while it is pending.
        reportOrThrow(error)
        holdRow(key)
        blocked = await replay.listPending().then(
          (state) => state.clear !== 'none' || state.operations.length > 0,
          () => true,
        )
      }
    }
    return held
  }

  async function loadSessionsInQueue(isCurrent: OperationGuard, onUnreadable?: UnreadableReport, held: ReadonlySet<string> = new Set()) {
    let unreadable = held.size > 0
    const sessions = (await readSessionsInQueue(onUnreadable && ((reason) => {
      unreadable = true
      onUnreadable(reason)
    }))).filter((session) => !held.has(session.sessionId))
    const index = serializePreviousWorkIndex(sessions.map(({ sessionId }) => sessionId))
    // Preserve the old cache for compatibility. Failure to refresh it is harmless.
    try {
      if (!unreadable && isCurrent() && await storage.getItem(previousWorkIndexKey) !== index && isCurrent()) {
        await storage.setItem(previousWorkIndexKey, index)
      }
    } catch { /* Drawing records are already committed. */ }
    return sessions
  }

  /** Whole-library admission (backup restore): nothing pending, damaged or clearing anywhere. Throws the cause. */
  async function admitLibraryInQueue() {
    const barrier = await settleInQueue()
    if (barrier.pending) throw barrierError(barrier)
  }

  /**
   * Reuses the gallery's replay barrier and legacy-row inspection rules so DoneSheet promises
   * "Saved to My drawings" only when My drawings will actually list this drawing.
   */
  async function isDrawingListedInGalleryInQueue(id: string) {
    const barrier = await settleInQueue()
    if (barrier.all || barrierBlocksId(barrier, id)) return false
    if (!id.startsWith('legacy-')) return true
    const keys = (await storage.getAllKeys()).filter(
      (key) => key.startsWith(legacyPracticeAutosavePrefix) && legacyUpgradeScope(key).ids.includes(id),
    )
    if (keys.length === 0) return true
    if (barrier.pending) return false
    for (const key of keys) {
      const inspected = await inspectLegacyRowInQueue(key, { width: 1000, height: 1000 })
      if (inspected.kind === 'held') return false
    }
    return true
  }

  return {
    queuePreviousWorkWrite,
    queueLocalClear,
    finishPendingClearInQueue,
    /** Finishes a confirmed Delete all and replays what it can. Blocked work stays held for its own admission. */
    settleLibraryInQueue: async () => { await settleInQueue() },
    /**
     * The reef as it should be shown, worked out in memory from the record `read` returns after unfinished library work is
     * admitted (#248). Nothing is written: a visit, launch or reconciliation never saves the scene.
     */
    async reconcileReefInQueue(read: () => Promise<string | null>) {
      await admitLibraryInQueue()
      if (!recentlyDeleted) throw new Error('Recently Deleted is unavailable')
      const record = await read()
      return { record, ...await reefRecovery.reconcile(record, recentlyDeleted.recoveryItems, async () => {
        // One drawing that can't be read marks only itself (#248). The reef and its other places stay readable.
        const drawings: SavedPracticeSession[] = []
        let unreadable = false
        for (const id of await listSessionIdsInQueue()) {
          const drawing = await readRecordRawInQueue(id, true).catch((error: unknown) => {
            if (!isRecordReadError(error)) throw error
            unreadable = true
            return null
          })
          if (drawing) drawings.push(drawing)
        }
        return { drawings, unreadable }
      }) }
    },
    admitLibraryInQueue,
    /** Throws while unfinished library work may still change this drawing. In-queue only. */
    admitSessionInQueue: admitInQueue,
    readEveryCopyInQueue,
    readSessionInQueue,
    isRecordFileDamagedInQueue,
    readSessionsInQueue,
    listSessionIdsInQueue,
    readSessionsForImageCleanupInQueue: () => readSessionsInQueue(undefined, true),
    writeSessionInQueue,
    commitLessonInQueue,
    drawingDigest: (session: SavedPracticeSession) => lessonRestore.digest(session)!,
    deleteSessionInQueue,
    keepDeletedInQueue,
    listRecentlyDeletedInQueue,
    listRecentlyDeletedIdsInQueue,
    recoverDeletedInQueue,
    permanentlyRemoveDeletedInQueue,
    deletedRemovalRevision: () => recentlyDeleted?.removalRevision() ?? 0,
    /** The gallery now shows what its read reported. Until then every read (even after a restart) reports it again. */
    noteLessonConflictShown: () => {
      const shown = reportedLessons.splice(0)
      shown.forEach((lesson) => {
        abandonedLessons.delete(lesson)
        dismissedLessons.add(lesson)
      })
      if (replay && shown.length > 0) {
        return queuePreviousWorkWrite(() => flushDismissedConflictsInQueue()).catch(() => undefined)
      }
      return Promise.resolve()
    },
    checkLeaseInQueue,
    writeLeasedInQueue,
    clearAllSessionsInQueue,
    /** Kept for callers of the earlier name: the same durable Delete all. */
    clearSessionFilesInQueue: clearAllSessionsInQueue,
    readPreviousWorkSession: (id: string) => queuePreviousWorkWrite(() => readSessionInQueue(id)),
    /** Related reads share one library admission and can report each drawing as soon as it opens. */
    withDrawingReads: <T>(visit: (read: (id: string) => Promise<SavedPracticeSession | null>, listIds: () => Promise<string[]>) => Promise<T>) =>
      queuePreviousWorkWrite(async () => {
        const barrier = await settleInQueue()
        return visit((id) => barrierBlocksId(barrier, id) ? Promise.reject(barrierError(barrier)) : readRecordRawInQueue(id, false), listSessionIdsInQueue)
      }),
    // Non-legacy IDs are never held by legacy migration, and their readDrawing() already enforces the replay barrier;
    // short-circuit before queueing so DoneSheet never waits behind an unrelated long write.
    isDrawingListedInGallery: (id: string) =>
      id.startsWith('legacy-')
        ? queuePreviousWorkWrite(() => isDrawingListedInGalleryInQueue(id))
        : Promise.resolve(true),
    loadPreviousWorkSessions: (isCurrent: OperationGuard = () => true, onUnreadable?: UnreadableReport) =>
      queuePreviousWorkWrite(() => loadSessionsInQueue(isCurrent, onUnreadable)),
    loadPreviousWorkSessionsWithLegacyMigration: (size: { width: number; height: number }, isCurrent: OperationGuard = () => true, onUnreadable?: UnreadableReport) =>
      queuePreviousWorkWrite(async () => {
        const held = await migrateLegacyPracticeAutosaves(size, isCurrent, false, onUnreadable)
        return loadSessionsInQueue(isCurrent, onUnreadable, held)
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
