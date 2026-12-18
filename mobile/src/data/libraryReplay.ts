import { drawingImageUris } from './practiceImageCleanup'
import type { SavedPracticeSession } from '../../practiceStorageModel'

export const libraryReplayFolder = 'tracebuddy-library-ops-v1'

export type LibraryReplayKind = 'legacy-autosave-upgrade' | 'lesson-restart' | 'snap-keep' | 'clear'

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

export type ReplayScope = {
  all?: boolean
  sessionId?: string
  storageKey?: string
}

const validKinds = new Set<LibraryReplayKind>(['legacy-autosave-upgrade', 'lesson-restart', 'snap-keep', 'clear'])
const safeOperationIdPattern = /^[a-zA-Z0-9._-]{1,160}$/
const minFreeSpaceBytes = 64 * 1024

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

function intentConflicts(intent: LibraryReplayIntent, scope: ReplayScope) {
  if (scope.all || intent.kind === 'clear') return true
  if (scope.sessionId && intent.targetSessionIds.includes(scope.sessionId)) return true
  if (scope.storageKey && intent.targetStorageKeys.includes(scope.storageKey)) return true
  return false
}

function intentPriority(intent: LibraryReplayIntent) {
  // Durable clear intents always take precedence over pending non-clear operations.
  return intent.kind === 'clear' ? 0 : 1
}

function extractImageUrisFromStagedJson(raw: string): string[] {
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

export function createLibraryReplayStore(io: LibraryReplayIO) {
  async function listIntentFiles() {
    const names = await io.list('intents')
    return names.filter((name) => name.endsWith('.json')).sort()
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

  async function completeIntent(intent: LibraryReplayIntent) {
    await io.remove(intentFilePath(intent.operationId))
    await io.remove(stagingDirPath(intent.operationId)).catch(() => undefined)
  }

  async function replayPending(options: {
    scope?: ReplayScope
    execute: (intent: LibraryReplayIntent, payload: string) => Promise<void>
    onRepairError?: (error: LibraryReplayRepairError) => void
  }): Promise<{ blockedSessionIds: Set<string>; hasRepairError: boolean }> {
    const scope = options.scope ?? { all: true }
    const files = await listIntentFiles()
    const validIntents: LibraryReplayIntent[] = []
    const blockedSessionIds = new Set<string>()
    let hasRepairError = false

    for (const fileName of files) {
      const raw = await io.read(`intents/${fileName}`)
      if (raw === null) continue
      try {
        const intent = parseIntent(raw, fileName)
        if (intentConflicts(intent, scope)) validIntents.push(intent)
      } catch (error) {
        if (!isLibraryReplayRepairError(error)) throw error
        hasRepairError = true
        if (options.onRepairError) {
          options.onRepairError(error)
        } else if (scope.all) {
          throw error
        }
      }
    }

    validIntents.sort((a, b) => {
      const priorityDiff = intentPriority(a) - intentPriority(b)
      return priorityDiff !== 0 ? priorityDiff : a.operationId.localeCompare(b.operationId)
    })

    for (const intent of validIntents) {
      try {
        const payload = await readVerifiedPayload(intent)
        await options.execute(intent, payload)
        await completeIntent(intent)
      } catch (error) {
        for (const id of intent.targetSessionIds) blockedSessionIds.add(id)
        if (isLibraryReplayRepairError(error) && options.onRepairError) {
          hasRepairError = true
          options.onRepairError(error)
          continue
        }
        throw error
      }
    }

    return { blockedSessionIds, hasRepairError }
  }

  async function collectReferencedImageUris(): Promise<string[]> {
    const uris: string[] = []
    for (const fileName of await listIntentFiles()) {
      const raw = await io.read(`intents/${fileName}`)
      if (raw === null) continue
      const intent = parseIntent(raw, fileName)
      uris.push(...intent.referencedImageUris)
    }
    for (const opDir of await io.list('staging')) {
      const inputPath = stagedInputPath(opDir)
      if (!await io.exists(inputPath)) continue
      const raw = await io.read(inputPath)
      if (raw === null) continue
      try {
        uris.push(...extractImageUrisFromStagedJson(raw))
      } catch {
        throw new LibraryReplayRepairError('corrupt-staged-input', `Staged input ${inputPath} is unreadable`, opDir)
      }
    }
    return [...new Set(uris)]
  }

  return {
    stageAndPublish,
    readVerifiedPayload,
    completeIntent,
    replayPending,
    collectReferencedImageUris,
  }
}

export type LibraryReplayStore = ReturnType<typeof createLibraryReplayStore>
