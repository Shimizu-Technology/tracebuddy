import { joinClearScopes, parseClearScope, scopeIncludes } from './clearScope'
import type { ClearScope } from './clearScope'
import { drawingImageUris } from './practiceImageCleanup'
import type { SavedPracticeSession } from '../../practiceStorageModel'

export const libraryReplayFolder = 'tracebuddy-library-ops-v1'

export type LibraryReplayKind = 'legacy-autosave-upgrade' | 'lesson-restart' | 'lesson-restore' | 'snap-keep'

export type LibraryReplayIntent = {
  version: 1
  operationId: string
  kind: LibraryReplayKind
  targetSessionIds: string[]
  targetStorageKeys: string[]
  referencedImageUris: string[]
  inputDigest: string
  stagedInputFile: string
}

export type LibraryReplayRepairReason =
  | 'corrupt-intent'
  | 'missing-dependency'
  | 'corrupt-staged-input'
  | 'insufficient-space'
  | 'unsupported-intent'
  | 'pending-operation'
  /** Nothing is pending: a lesson restore that contradicted itself was left out, and the lesson here was kept. */
  | 'lesson-conflict'
  | 'changed-input'
  | 'corrupt-clear-marker'
  | 'clear-not-started'
  /** Like clear-not-started, because a drawing couldn't be read well enough to record it. */
  | 'clear-unreadable-drawing'
  | 'clear-unverified'

export class LibraryReplayRepairError extends Error {
  constructor(
    readonly reason: LibraryReplayRepairReason,
    message: string,
    readonly operationId?: string,
    readonly targetSessionIds: readonly string[] = [],
  ) {
    super(message)
    this.name = 'LibraryReplayRepairError'
  }
}

export function isLibraryReplayRepairError(error: unknown): error is LibraryReplayRepairError {
  return error instanceof Error && error.name === 'LibraryReplayRepairError'
}

export type LibraryReplayIO = {
  list: (subdir: string) => Promise<string[]>
  exists: (path: string) => Promise<boolean>
  read: (path: string) => Promise<string | null>
  write: (path: string, value: string) => Promise<void>
  /**
   * Atomically publishes a staged file into a destination path on the same volume
   * without unlinking an existing destination. Must refuse if `to` already exists.
   */
  moveNoOverwrite: (from: string, to: string) => Promise<void>
  remove: (path: string) => Promise<void>
  getFreeDiskSpace?: () => Promise<number>
}

export type StageReplayRequest = {
  operationId: string
  kind: LibraryReplayKind
  targetSessionIds: readonly string[]
  targetStorageKeys: readonly string[]
  referencedImageUris: readonly string[]
  payload: string
}

const validKinds = new Set<LibraryReplayKind>(['legacy-autosave-upgrade', 'lesson-restart', 'lesson-restore', 'snap-keep'])
const safeOperationIdPattern = /^[a-zA-Z0-9._-]{1,160}$/
const minFreeSpaceBytes = 64 * 1024
export const recentlyDeletedPrefix = 'recently-deleted-'
/** A copy of one stored photo that a drawing in Recently Deleted uses. */
export const recentlyDeletedPhotoPrefix = `${recentlyDeletedPrefix}photo-`
const recentlyDeletedStaging = 'staging/recently-deleted'

function utf8ByteLength(value: string) {
  let bytes = value.length
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code < 0x80) continue
    const next = value.charCodeAt(i + 1)
    if (code >= 0xd800 && code <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
      bytes += 2
      i += 1
    } else bytes += code < 0x800 ? 1 : 2
  }
  return bytes
}

export function digestReplayPayload(value: string) {
  let h1 = 2166136261
  let h2 = 0x811c9dc5 ^ 0x9e3779b9
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    h1 = Math.imul(h1 ^ code, 16777619)
    h2 = Math.imul(h2 ^ (code + i), 2246822519)
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}-${utf8ByteLength(value)}`
}

export function safeReplayOperationId(prefix: string, rawKey: string) {
  const safe = rawKey.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 64)
  const hash = digestReplayPayload(rawKey).slice(0, 16)
  return `${prefix}-${safe}-${hash}`
}

function intentFilePath(operationId: string) {
  return `intents/${operationId}.json`
}

function stagingDirPath(operationId: string) {
  return `staging/${operationId}`
}

function stagedInputPath(operationId: string) {
  return `staging/${operationId}/input.json`
}

function stagedIntentPath(operationId: string) {
  return `staging/${operationId}/intent.pending`
}

function progressDonePath(operationId: string) {
  return `staging/${operationId}/progress.done`
}

const lessonConflictsPath = 'lesson-conflicts.json'

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

function parseIntent(raw: string, fileName: string): LibraryReplayIntent {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new LibraryReplayRepairError('corrupt-intent', `Pending library intent ${fileName} is not valid JSON`)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new LibraryReplayRepairError('corrupt-intent', `Pending library intent ${fileName} is invalid`)
  }
  const candidate = parsed as Partial<LibraryReplayIntent>
  if (candidate.version !== 1) {
    throw new LibraryReplayRepairError('unsupported-intent', `Pending library intent ${fileName} has unsupported version`)
  }
  if (
    typeof candidate.operationId !== 'string'
    || !safeOperationIdPattern.test(candidate.operationId)
    || typeof candidate.kind !== 'string'
    || !validKinds.has(candidate.kind as LibraryReplayKind)
    || !isStringArray(candidate.targetSessionIds)
    || !isStringArray(candidate.targetStorageKeys)
    || !isStringArray(candidate.referencedImageUris)
    || typeof candidate.inputDigest !== 'string'
    || !candidate.inputDigest
    || typeof candidate.stagedInputFile !== 'string'
    || candidate.stagedInputFile !== stagedInputPath(candidate.operationId)
  ) {
    throw new LibraryReplayRepairError('corrupt-intent', `Pending library intent ${fileName} has invalid fields`)
  }
  return {
    version: 1,
    operationId: candidate.operationId,
    kind: candidate.kind as LibraryReplayKind,
    targetSessionIds: [...new Set(candidate.targetSessionIds)],
    targetStorageKeys: [...new Set(candidate.targetStorageKeys)],
    referencedImageUris: [...new Set(candidate.referencedImageUris)],
    inputDigest: candidate.inputDigest,
    stagedInputFile: candidate.stagedInputFile,
  }
}

function stagedSessionImageUris(raw: string): string[] {
  const parsed = JSON.parse(raw) as {
    referencedImageUris?: unknown
    session?: Pick<SavedPracticeSession, 'source' | 'stickers' | 'paperPhoto'> | null
  }
  const uris: string[] = []
  if (isStringArray(parsed?.referencedImageUris)) uris.push(...parsed.referencedImageUris)
  if (parsed?.session && typeof parsed.session === 'object') {
    uris.push(...drawingImageUris(parsed.session))
  }
  return uris
}

/** One published intent file, read but not trusted beyond what parsed. */
export type PendingLibraryOperation = {
  fileName: string
  operationId: string
  /** Absent when the intent is damaged, unreadable or from a format this build cannot run. */
  intent?: LibraryReplayIntent
  damage?: LibraryReplayRepairError
  /** The staged input bytes, unverified. Only used to find a damaged intent's scope. */
  stagedRaw: string | null
}

const clearMarkerPath = 'clear.json'
const clearStagingPath = 'clear.pending'
/**
 * Replacement confirmations for a damaged clear.json, and later ones that cover more than it does. An existing marker is
 * never removed to make room: the new confirmation publishes beside it, so some marker holds the barrier at every step.
 */
const clearConfirmationFolder = 'clear-confirmations'
const discardedRepairFolder = 'discarded-repair'

/**
 * The confirmed Delete all record. Its check covers every field, so torn or partial bytes never authorize removal.
 * Version 2 also records what existed when it started. Version 1 has no such set and covers everything. A build that only
 * knows version 1 reads version 2 as damaged: it removes nothing until a grown-up confirms Delete all there.
 */
function makeClearMarker(clearId: string, scope: ClearScope | null) {
  const body = scope ? { version: 2, kind: 'clear', clearId, drawings: [...scope] } : { version: 1, kind: 'clear', clearId }
  return JSON.stringify({ ...body, check: digestReplayPayload(JSON.stringify(body)) })
}

/** Undefined when the bytes don't prove a confirmed clear. Otherwise what it covers: null is everything. */
function parseClearMarker(raw: string): ClearScope | null | undefined {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
    if (typeof parsed.clearId !== 'string' || !safeOperationIdPattern.test(parsed.clearId)) return undefined
    const scope = parsed.version === 1 ? null : parseClearScope(parsed.drawings)
    if (parsed.version !== 1 && !scope) return undefined
    // Exact bytes: a marker this build would write for the same ID and drawings, version and check included.
    return raw === makeClearMarker(parsed.clearId, scope) ? scope : undefined
  } catch {
    return undefined
  }
}

/** `damaged`: a marker exists but its bytes don't prove a confirmed clear. Nothing is removed and nothing shows. */
export type ClearMarkerState = 'none' | 'confirmed' | 'damaged'

export function createLibraryReplayStore(io: LibraryReplayIO) {
  async function listIntentNames() {
    return (await io.list('intents')).sort()
  }

  /** Every marker path present: clear.json first, then replacement confirmations in a stable order. */
  async function markerPaths() {
    const paths = await io.exists(clearMarkerPath) ? [clearMarkerPath] : []
    for (const name of (await io.list(clearConfirmationFolder)).sort()) paths.push(`${clearConfirmationFolder}/${name}`)
    return paths
  }

  /**
   * Confirmed when any marker reads back exactly. `scope` is what the confirmed ones cover together: null is everything.
   * A listing or read error rejects: it never counts as none.
   */
  async function readClear(): Promise<{ clear: ClearMarkerState; scope: ClearScope | null }> {
    const paths = await markerPaths()
    const scopes: (ClearScope | null)[] = []
    for (const path of paths) {
      const raw = await io.read(path)
      const scope = raw === null ? undefined : parseClearMarker(raw)
      if (scope !== undefined) scopes.push(scope)
    }
    if (scopes.length > 0) return { clear: 'confirmed', scope: joinClearScopes(scopes) }
    return { clear: paths.length > 0 ? 'damaged' : 'none', scope: null }
  }

  const readClearMarker = async () => (await readClear()).clear

  /** Any marker, valid or not, holds new operations back. */
  async function isClearPending() {
    return (await markerPaths()).length > 0
  }

  /**
   * Every file under intents/, damaged ones included. The order is stable. A listing failure rejects: nothing can be
   * shown as settled while the journal itself can't be listed. A failed read of one intent or its staged input
   * leaves that operation damaged, with the scope its name allows, so unrelated work can still be checked.
   */
  async function listOperations(): Promise<PendingLibraryOperation[]> {
    const operations: PendingLibraryOperation[] = []
    for (const fileName of await listIntentNames()) {
      const operationId = fileName.endsWith('.json') ? fileName.slice(0, -'.json'.length) : fileName
      const raw = await io.read(`intents/${fileName}`).catch(() => null)
      const stagedRaw = safeOperationIdPattern.test(operationId)
        ? await io.read(stagedInputPath(operationId)).catch(() => null)
        : null
      if (raw === null) {
        operations.push({
          fileName, operationId, stagedRaw,
          damage: new LibraryReplayRepairError('corrupt-intent', `Pending library intent ${fileName} is unreadable`, operationId),
        })
        continue
      }
      try {
        const intent = parseIntent(raw, fileName)
        if (`${intent.operationId}.json` !== fileName) {
          throw new LibraryReplayRepairError('corrupt-intent', `Pending library intent ${fileName} names another operation`, operationId)
        }
        operations.push({ fileName, operationId, intent, stagedRaw })
      } catch (error) {
        if (!isLibraryReplayRepairError(error)) throw error
        operations.push({ fileName, operationId, stagedRaw, damage: error })
      }
    }
    return operations
  }

  /** The clear decision is read first: a confirmed clear never waits on an unrelated intent. */
  async function listPending(): Promise<{ clear: ClearMarkerState; scope: ClearScope | null; operations: PendingLibraryOperation[] }> {
    const { clear, scope } = await readClear()
    return { clear, scope, operations: clear === 'none' ? await listOperations() : [] }
  }

  async function stageAndPublish(request: StageReplayRequest): Promise<LibraryReplayIntent> {
    if (!safeOperationIdPattern.test(request.operationId)) {
      throw new Error(`Invalid replay operation ID: ${request.operationId}`)
    }
    const inputPath = stagedInputPath(request.operationId)
    const pendingPath = stagedIntentPath(request.operationId)
    const publishedPath = intentFilePath(request.operationId)
    const inputDigest = digestReplayPayload(request.payload)
    const intent: LibraryReplayIntent = {
      version: 1,
      operationId: request.operationId,
      kind: request.kind,
      targetSessionIds: [...new Set(request.targetSessionIds)],
      targetStorageKeys: [...new Set(request.targetStorageKeys)],
      referencedImageUris: [...new Set(request.referencedImageUris)],
      inputDigest,
      stagedInputFile: inputPath,
    }
    // Sole writer: one published intent at most, and never while a clear is unfinished. A damaged or unknown
    // intent still counts, and its staged bytes are never touched here.
    if (await isClearPending() || (await listIntentNames()).length > 0) {
      throw new LibraryReplayRepairError(
        'pending-operation',
        'Another library operation is still pending',
        request.operationId,
        intent.targetSessionIds,
      )
    }
    const intentJson = JSON.stringify(intent)
    const requiredBytes = Math.max(minFreeSpaceBytes, (utf8ByteLength(request.payload) + utf8ByteLength(intentJson)) * 3)
    if (io.getFreeDiskSpace) {
      const freeBytes = await io.getFreeDiskSpace()
      if (!Number.isFinite(freeBytes) || freeBytes < requiredBytes) {
        throw new LibraryReplayRepairError(
          'insufficient-space',
          'Not enough free storage space to commit library operation',
          request.operationId,
          intent.targetSessionIds,
        )
      }
    }

    // Staging without a published intent never publishes. With no intent listed above, any leftover
    // directory for this operation is an abandoned attempt and is replaced.
    await io.remove(stagingDirPath(request.operationId))
    try {
      await io.write(inputPath, request.payload)
      const verifiedInput = await io.read(inputPath)
      if (verifiedInput === null || digestReplayPayload(verifiedInput) !== inputDigest) {
        throw new LibraryReplayRepairError(
          'corrupt-staged-input',
          'Staged library input failed readback verification',
          request.operationId,
          intent.targetSessionIds,
        )
      }

      await io.write(pendingPath, intentJson)
      const verifiedIntent = await io.read(pendingPath)
      if (verifiedIntent !== intentJson) {
        throw new LibraryReplayRepairError(
          'corrupt-intent',
          'Staged library intent failed readback verification',
          request.operationId,
          intent.targetSessionIds,
        )
      }

      await io.moveNoOverwrite(pendingPath, publishedPath)
      return intent
    } catch (error) {
      // Only remove uncommitted staging if the intent did not publish (protects ambiguous publish).
      const published = await io.exists(publishedPath).catch(() => true)
      if (!published) {
        await io.remove(stagingDirPath(request.operationId)).catch(() => undefined)
      }
      throw error
    }
  }

  /** Why an operation that failed is still pending: a full device is the one cause a person can fix. */
  async function isOutOfSpaceFor(intent: LibraryReplayIntent) {
    const free = await io.getFreeDiskSpace?.()
    if (free === undefined) return false
    const staged = await io.read(intent.stagedInputFile)
    return free < Math.max(minFreeSpaceBytes, staged === null ? 0 : utf8ByteLength(staged))
  }

  async function readVerifiedPayload(intent: LibraryReplayIntent) {
    const raw = await io.read(intent.stagedInputFile)
    if (raw === null) {
      throw new LibraryReplayRepairError(
        'missing-dependency',
        `Staged input missing for pending operation ${intent.operationId}`,
        intent.operationId,
        intent.targetSessionIds,
      )
    }
    if (digestReplayPayload(raw) !== intent.inputDigest) {
      throw new LibraryReplayRepairError(
        'corrupt-staged-input',
        `Staged input checksum mismatch for pending operation ${intent.operationId}`,
        intent.operationId,
        intent.targetSessionIds,
      )
    }
    return raw
  }

  /** The intent goes first: staging without an intent can never publish, so a failed staging removal is harmless. */
  async function completeIntent(intent: LibraryReplayIntent) {
    await io.remove(intentFilePath(intent.operationId))
    await io.remove(stagingDirPath(intent.operationId)).catch(() => undefined)
  }

  /** Records that a staged lesson restore's progress write already committed before the intent retired. */
  async function markProgressCommitted(operationId: string) {
    const path = progressDonePath(operationId)
    if (await io.read(path) === '1') return
    await io.write(path, '1')
    if (await io.read(path) !== '1') {
      throw new LibraryReplayRepairError('corrupt-staged-input', `Progress marker ${path} failed readback verification`, operationId)
    }
  }

  async function isProgressCommitted(operationId: string) {
    return await io.read(progressDonePath(operationId)) === '1'
  }

  /** Lesson IDs whose abandoned restore notice has not yet been shown by My drawings. */
  async function readLessonConflicts(): Promise<string[]> {
    const raw = await io.read(lessonConflictsPath)
    if (raw === null) return []
    try {
      const parsed = JSON.parse(raw)
      return isStringArray(parsed) ? [...new Set(parsed)] : []
    } catch {
      return []
    }
  }

  async function recordLessonConflict(lessonId: string) {
    const existing = await readLessonConflicts()
    if (existing.includes(lessonId)) return
    const next = JSON.stringify([...existing, lessonId])
    await io.write(lessonConflictsPath, next)
    if (await io.read(lessonConflictsPath) !== next) {
      throw new LibraryReplayRepairError('corrupt-staged-input', 'Lesson conflict notice failed readback verification')
    }
  }

  async function clearLessonConflicts(lessonIds: readonly string[]) {
    if (lessonIds.length === 0 || !await io.exists(lessonConflictsPath)) return
    const remove = new Set(lessonIds)
    const remaining = (await readLessonConflicts()).filter((id) => !remove.has(id))
    if (remaining.length === 0) await io.remove(lessonConflictsPath)
    else await io.write(lessonConflictsPath, JSON.stringify(remaining))
  }

  /**
   * Keeps a version that replay chose not to publish (an older or displaced copy) for later repair. The name
   * carries the content digest, so a retry never replaces a different retained copy. Readback must match.
   */
  async function retainForRepair(operationId: string, label: string, session: SavedPracticeSession) {
    const value = JSON.stringify({ version: 1, operationId, label, session })
    const path = `repair/${operationId}.${label}-${digestReplayPayload(value).slice(0, 16)}.json`
    if (await io.read(path) === value) return
    await io.write(path, value)
    if (await io.read(path) !== value) {
      throw new LibraryReplayRepairError('corrupt-staged-input', `Repair copy ${path} failed readback verification`, operationId)
    }
  }

  function hasRoomFor(value: string, free: number | undefined) {
    return free === undefined || (Number.isFinite(free) && free >= Math.max(minFreeSpaceBytes, utf8ByteLength(value) * 3))
  }

  /**
   * Recently Deleted. Each item is one file beside the repair copies, with the drawing under `session`. Builds that know
   * this folder never list it as drawings, keep the photos it names and remove it with Delete all. The released app doesn't
   * know this folder and deletes those photos, so a copy of each is beside the items. The copies are flat JSON files because
   * the builds that know the folder parse everything in it.
   */
  async function listRecentlyDeleted() {
    const items: { name: string; raw: string | null; readFailed?: true }[] = []
    for (const name of (await io.list('repair')).sort()) {
      if (name.startsWith(recentlyDeletedPrefix) && !name.startsWith(recentlyDeletedPhotoPrefix)) {
        // The name remains available for grown-up removal even if its bytes can't be read.
        const file = await io.read(`repair/${name}`).then(
          (raw) => ({ name, raw }),
          () => ({ name, raw: null, readFailed: true as const }),
        )
        items.push(file)
      }
    }
    return items
  }

  const listRecentlyDeletedPhotos = async () => (await io.list('repair')).filter((name) => name.startsWith(recentlyDeletedPhotoPrefix))
  const readRecoveryFile = (name: string) => io.read(`repair/${name}`)

  const marksReturnPrefix = 'deleted-marks-return-'
  const listMarksReturns = async () => (await io.list('repair')).filter((name) => name.startsWith(marksReturnPrefix))
  const marksReturnName = (key: string) => `${marksReturnPrefix}${key}`

  /** Before anything is written: room for the drawing as for any other, and for its photos, which are written once. */
  async function requireRoomFor(drawing: string, photos: readonly string[], targetSessionIds: readonly string[] = []) {
    const free = await io.getFreeDiskSpace?.()
    const photoBytes = photos.reduce((bytes, photo) => bytes + utf8ByteLength(photo), 0)
    if (!hasRoomFor(drawing, free === undefined ? undefined : free - photoBytes)) {
      throw new LibraryReplayRepairError('insufficient-space', 'Not enough free storage space for a deleted drawing', undefined, targetSessionIds)
    }
  }

  /** The whole file appears at once or not at all: it is written and read back before the move that publishes it. */
  async function publishRecentlyDeleted(name: string, value: string) {
    const staged = `${recentlyDeletedStaging}/item.pending`
    const target = `repair/${name}`
    await io.remove(recentlyDeletedStaging)
    try {
      await io.write(staged, value)
      if (await io.read(staged) !== value) throw new Error('A deleted drawing failed readback verification')
      try { await io.moveNoOverwrite(staged, target) } catch (error) {
        // A move can land and still report a failure. Only what reads back counts.
        if (await io.read(target) !== value) throw error
      }
      if (await io.read(target) !== value) throw new Error('A deleted drawing was not kept')
    } finally {
      await io.remove(recentlyDeletedStaging).catch(() => undefined)
    }
  }

  async function removeRecentlyDeleted(name: string, isCurrent = () => true, onRetained?: () => Promise<void> | undefined) {
    const path = `repair/${name}`
    if (!await io.exists(path)) return true
    if (!isCurrent()) return false
    const failure = await io.remove(path).then(() => undefined, (error: unknown) => error)
    if (await io.exists(path)) {
      await onRetained?.()
      throw failure ?? new Error('A recovered drawing could not leave Recently Deleted')
    }
    return true
  }

  /** Whether a write that failed did so because the device is full. */
  const isOutOfSpace = async (value: string) => !hasRoomFor(value, await io.getFreeDiskSpace?.())

  /** Stages the marker, reads it back and publishes it at `target`. */
  async function publishMarker(target: string, marker: string) {
    await io.remove(clearStagingPath)
    await io.write(clearStagingPath, marker)
    if (await io.read(clearStagingPath) !== marker) {
      throw new LibraryReplayRepairError('clear-not-started', 'Clear marker failed readback verification')
    }
    await io.moveNoOverwrite(clearStagingPath, target)
  }

  /** A free path beside the existing markers. */
  async function confirmationPath(clearId: string) {
    const taken = new Set(await markerPaths())
    for (let attempt = 0; ; attempt += 1) {
      const path = `${clearConfirmationFolder}/${clearId}${attempt ? `-${attempt}` : ''}.json`
      if (!taken.has(path)) return path
    }
  }

  /**
   * `readScope` reads what exists now, in the same queue turn. Without it the marker covers everything. Beside an earlier
   * marker it is told what that one covers.
   * A retry can find a clear that already removed some drawings. Keep its marker until cleanup verifies.
   * Report clear-not-started (or pass on why `readScope` failed) only when we know there is no published marker.
   * A damaged marker stays in place: its replacement publishes under its own name, so the barrier never lapses, even if the move fails.
   *
   * Resolves only when verified markers cover everything `readScope` found. With an earlier clear still pending, a marker
   * that can't be saved rejects as pending-operation: only what the earlier one covers may be removed.
   */
  async function beginClear(readScope?: (covered?: ClearScope, clearId?: string) => Promise<ClearScope>, clearId = `clear-${Date.now().toString(36)}`) {
    let prior: ClearMarkerState = 'none'
    let scope: ClearScope | null = null
    const isCovered = (by: ClearScope | null) => !by || (scope !== null && scopeIncludes(by, scope))
    const fail = (message: string) => new LibraryReplayRepairError(prior === 'confirmed' ? 'pending-operation' : 'clear-not-started', message)
    const earlier = await readClear().catch(async (error: unknown) => {
      // No write has started. Only return a cached editor if a second lookup proves there is no earlier clear.
      if (!await isClearPending().catch(() => true)) throw fail('Could not check for an earlier clear')
      throw error
    })
    prior = earlier.clear
    if (!safeOperationIdPattern.test(clearId)) throw fail('Invalid clear ID')
    if (prior === 'confirmed') {
      // This confirmation also covers what was drawn since the earlier one.
      const covered = earlier.scope
      if (!covered) return
      try {
        scope = await readScope?.(covered, clearId) ?? null
        if (isCovered(covered)) return
        // A move can land and report a failure, or the reverse. Only what reads back counts.
        const failure = await publishMarker(await confirmationPath(clearId), makeClearMarker(clearId, scope)).then(() => undefined, (error: unknown) => error)
        const published = await readClear()
        if (published.clear === 'confirmed' && isCovered(published.scope)) return
        throw failure ?? new Error('Clear marker missing after publication')
      } catch (error) {
        await io.remove(clearStagingPath).catch(() => undefined)
        throw fail(`An earlier clear is pending and this one could not be saved: ${(error as Error).message}`)
      }
    }
    const target = prior === 'damaged' ? await confirmationPath(clearId) : clearMarkerPath
    try {
      scope = await readScope?.(undefined, clearId) ?? null
      await publishMarker(target, makeClearMarker(clearId, scope))
    } catch (error) {
      // A move can succeed before reporting failure. A failed read must leave that decision intact.
      const published = await readClear()
      if (published.clear === 'confirmed' && isCovered(published.scope)) return
      await io.remove(clearStagingPath).catch(() => undefined)
      if (published.clear === 'confirmed') throw new LibraryReplayRepairError('clear-unverified', 'The clear marker there covers something else')
      if (published.clear === 'damaged') throw new LibraryReplayRepairError('corrupt-clear-marker', 'Unverified clear marker')
      throw isLibraryReplayRepairError(error) ? error : fail(`Clear marker could not be saved: ${(error as Error).message}`)
    }
    const published = await readClear()
    if (published.clear === 'none' || (published.clear === 'confirmed' && !isCovered(published.scope))) {
      // A successful move without a visible destination doesn't prove that either copy is authoritative.
      await io.remove(clearStagingPath).catch(() => undefined)
      throw new LibraryReplayRepairError('clear-unverified', 'Clear marker missing or different after publication')
    }
    if (published.clear === 'damaged') {
      await io.remove(clearStagingPath).catch(() => undefined)
      throw new LibraryReplayRepairError('corrupt-clear-marker', 'Clear marker failed readback verification')
    }
  }

  async function discardStuckRepair() {
    // A file that resists unlinking can still leave the live repair namespace by renaming its parent.
    // Neither replay nor earlier readers look in the destination. A failed or uncertain rename holds the clear.
    const used = new Set(await io.list(discardedRepairFolder))
    let slot = 0
    while (used.has(String(slot))) slot += 1
    const target = `${discardedRepairFolder}/${slot}`
    const failure = await io.moveNoOverwrite('repair', target).then(() => undefined, (error: unknown) => error)
    if (await io.exists('repair') || !await io.exists(target)) throw failure ?? new Error('Repair folder could not be moved')
  }

  /** Leaves only inaccessible files if the device still refuses to delete them. */
  async function sweepDiscardedRepair() {
    if (!await io.exists(discardedRepairFolder).catch(() => true)) return false
    await io.remove(discardedRepairFolder).catch(() => undefined)
    return io.exists(discardedRepairFolder).catch(() => true)
  }

  /** Startup with no marker: discard a staged confirmation that never published and retry old repair cleanup. */
  async function sweepClearLeftovers() {
    if (await io.exists(clearStagingPath)) await io.remove(clearStagingPath).catch(() => undefined)
    return sweepDiscardedRepair()
  }

  /** Supersedes every pending operation: intents first, so no staged input can publish after this point. */
  async function clearOperations() {
    for (const fileName of await listIntentNames()) await io.remove(`intents/${fileName}`)
    await io.remove('intents')
    await io.remove('staging')
    await io.remove('repair').catch(() => undefined)
    if (await io.exists('repair')) await discardStuckRepair()
    await io.remove(clearStagingPath)
    if (await io.exists(lessonConflictsPath)) await io.remove(lessonConflictsPath)
    for (const folder of ['intents', 'staging', 'repair']) {
      if ((await io.list(folder)).length > 0) throw new Error(`Library ${folder} could not be removed`)
    }
    return sweepDiscardedRepair()
  }

  /** Retires a confirmed marker last, and only once its removal reads back. */
  async function endClear() {
    // Damaged copies go first and a valid confirmation last, so an interruption still leaves a confirmed clear.
    const paths = await markerPaths()
    const valid: string[] = []
    for (const path of paths) {
      const raw = await io.read(path)
      if (raw !== null && parseClearMarker(raw) !== undefined) valid.push(path)
      else await io.remove(path)
    }
    for (const path of valid) await io.remove(path)
    await io.remove(clearConfirmationFolder)
    if ((await markerPaths()).length > 0) throw new Error('Clear marker could not be removed')
  }

  async function collectReferencedImageUris(): Promise<string[]> {
    const uris: string[] = []
    for (const fileName of await listIntentNames()) {
      const raw = await io.read(`intents/${fileName}`)
      if (raw === null) throw new LibraryReplayRepairError('corrupt-intent', `Pending library intent ${fileName} is unreadable`)
      const intent = parseIntent(raw, fileName)
      uris.push(...intent.referencedImageUris)
    }
    for (const opDir of await io.list('staging')) {
      const inputPath = stagedInputPath(opDir)
      if (!await io.exists(inputPath)) continue
      const raw = await io.read(inputPath)
      if (raw === null) continue
      try {
        uris.push(...stagedSessionImageUris(raw))
      } catch {
        throw new LibraryReplayRepairError('corrupt-staged-input', `Staged input ${inputPath} is unreadable`, opDir)
      }
    }
    for (const fileName of await io.list('repair')) {
      if (fileName.startsWith(recentlyDeletedPhotoPrefix)) continue // A photo's bytes. The drawing beside it names the photo.
      const raw = await io.read(`repair/${fileName}`)
      if (raw === null) continue
      try {
        uris.push(...stagedSessionImageUris(raw))
      } catch {
        throw new LibraryReplayRepairError('corrupt-staged-input', `Repair copy ${fileName} is unreadable`)
      }
    }
    return [...new Set(uris)]
  }

  return {
    stageAndPublish,
    listPending,
    isOutOfSpaceFor,
    readVerifiedPayload,
    completeIntent,
    markProgressCommitted,
    isProgressCommitted,
    readLessonConflicts,
    recordLessonConflict,
    clearLessonConflicts,
    retainForRepair,
    listRecentlyDeleted,
    listRecentlyDeletedPhotos,
    readRecoveryFile,
    listMarksReturns,
    marksReturnName,
    requireRoomFor,
    publishRecentlyDeleted,
    removeRecentlyDeleted,
    isOutOfSpace,
    readClearMarker,
    beginClear,
    clearOperations,
    sweepClearLeftovers,
    endClear,
    collectReferencedImageUris,
  }
}

export type LibraryReplayStore = ReturnType<typeof createLibraryReplayStore>
