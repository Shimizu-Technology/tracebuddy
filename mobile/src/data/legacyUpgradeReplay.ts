// The staged legacy autosave upgrade: its payload, its scope while pending, and its replay. previousWork.ts runs it
// inside the library queue. Replay reconciles every input with what is on disk before anything is retired.
import { undatedDrawingTime } from '../../practiceStorageModel'
import type { SavedPracticeSession } from '../../practiceStorageModel'
import {
  historicalLegacyPracticeSessionId, legacyIdBelongsToKeyAlone, legacyPracticeSessionId, normalizeLegacyPracticeAutosave,
  previousAppLegacySource, sameLegacyUpgradeAtAnotherScale,
} from './legacyPractice'
import { isLessonRecordId, lessonRestoreOperationPrefix } from './lessonRestoreReplay'
import type { LessonChange } from './lessonRestoreReplay'
import { digestReplayPayload, isLibraryReplayRepairError, LibraryReplayRepairError, safeReplayOperationId } from './libraryReplay'
import type { LibraryReplayIntent, LibraryReplayStore, PendingLibraryOperation } from './libraryReplay'
import { legacyPracticeAutosavePrefix } from './storageKeys'

export type StagedLegacyUpgradePayload = {
  kind: 'legacy-autosave-upgrade'
  legacyKey: string
  /** The exact legacy row this upgrade was staged from. Replay compares it before publishing or removing anything. */
  legacyRaw: string
  legacyCanvasSize: { width: number; height: number }
  targetSessionId: string
  historicalSessionId?: string
  session: SavedPracticeSession
}

export const legacyUpgradeOperationPrefix = 'legacy-upgrade'
const legacySessionPrefix = 'legacy-'
/** Visible second versions kept by an upgrade. Named from their content, so a retry finds the same one. */
export const upgradeCopyPrefix = 'upgrade-copy-'

export function makeStagedImageSentinel(uris: readonly string[]): SavedPracticeSession {
  return {
    version: 2,
    sessionId: '__staged-image-references__',
    title: 'Staged',
    source: { kind: 'custom', drawingId: '__staged__', drawingName: 'Staged', drawingTheme: 'Staged' },
    createdAt: '1970-01-01T00:00:00.000Z',
    updatedAt: '1970-01-01T00:00:00.000Z',
    strokes: [],
    stickers: uris.map((uri, index) => ({
      stickerId: `staged-${index}`, kind: 'image', label: 'Staged', x: 0, y: 0, width: 100, height: 100, rotation: 0, opacity: 1, uri,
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

/**
 * What unfinished library work blocks after a settle. `all`: the scope of something pending is unknown, so nothing
 * can be shown as independent. `legacy`: an upgrade of an unknown legacy row is pending, so every upgraded
 * drawing and legacy row waits. `copies`: an unfinished upgrade may still publish a visible second version, so
 * every such copy waits too: deleting one now would let Retry bring it back.
 */
export type LibraryBarrier = {
  all: boolean
  legacy: boolean
  copies: boolean
  /** Lessons an unfinished restore may still change. All of a lesson waits, so its drawing and step never disagree. */
  lessons: Set<string>
  ids: Set<string>
  keys: Set<string>
  pending: boolean
  errors: LibraryReplayRepairError[]
}

export function openBarrier(): LibraryBarrier {
  return { all: false, legacy: false, copies: false, lessons: new Set(), ids: new Set(), keys: new Set(), pending: false, errors: [] }
}

export function barrierBlocksId(barrier: LibraryBarrier, id: string) {
  return barrier.all || barrier.ids.has(id)
    || (barrier.legacy && id.startsWith(legacySessionPrefix))
    || (barrier.copies && id.startsWith(upgradeCopyPrefix))
    || [...barrier.lessons].some((lessonId) => isLessonRecordId(id, lessonId))
}

/** Whether a pending operation can still change this drawing: its targets, and for an upgrade any copy it may publish. */
export function intentTouchesId(intent: LibraryReplayIntent, id: string) {
  return intent.targetSessionIds.includes(id) || (intent.kind === 'legacy-autosave-upgrade' && id.startsWith(upgradeCopyPrefix))
}

export function barrierError(barrier: LibraryBarrier) {
  return barrier.errors[0] ?? new LibraryReplayRepairError('pending-operation', 'A library operation is still pending')
}

export function asRepairError(error: unknown, operationId?: string, targetSessionIds: readonly string[] = []) {
  if (isLibraryReplayRepairError(error)) return error
  const message = error instanceof Error ? error.message : String(error)
  return new LibraryReplayRepairError('pending-operation', `Library operation ${operationId ?? ''} is still pending: ${message}`, operationId, targetSessionIds)
}

/** Legacy upgrade targets are a function of the legacy key alone, so the key settles which drawings can be affected. */
export function legacyUpgradeScope(legacyKey: string) {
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
export function damagedOperationScope(operation: PendingLibraryOperation): { all: true } | { legacy: true } | { lesson: string } | { ids: string[]; keys: string[] } {
  if (operation.stagedRaw !== null) {
    try {
      const staged = JSON.parse(operation.stagedRaw) as Partial<StagedLegacyUpgradePayload> | Partial<LessonChange>
      if (staged?.kind === 'lesson-restore' && typeof staged.lessonId === 'string'
        && safeReplayOperationId(lessonRestoreOperationPrefix, staged.lessonId) === operation.operationId) return { lesson: staged.lessonId }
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

/** A real save time, or NaN for a missing or undated one. Undated work has no order against anything. */
function savedTime(session: SavedPracticeSession) {
  const time = Date.parse(session.updatedAt)
  return session.updatedAt === undatedDrawingTime ? Number.NaN : time
}

/**
 * Which of two different versions of one drawing wins. `tie` (equal or missing dates) keeps the local version in
 * place and the other as its own visible drawing: neither side is silently set aside.
 */
function versionOrder(local: SavedPracticeSession, incoming: SavedPracticeSession): 'local' | 'incoming' | 'tie' {
  const localTime = savedTime(local)
  const incomingTime = savedTime(incoming)
  if (!Number.isFinite(localTime) || !Number.isFinite(incomingTime) || localTime === incomingTime) return 'tie'
  return localTime > incomingTime ? 'local' : 'incoming'
}

/** An undated upgrade with the one pair of dates the previous app generated for it, when `existing` has such a pair. */
function withGeneratedDates(existing: SavedPracticeSession, upgraded: SavedPracticeSession) {
  if (upgraded.createdAt !== undatedDrawingTime || upgraded.updatedAt !== undatedDrawingTime) return upgraded
  if (existing.createdAt !== existing.updatedAt || !Number.isFinite(Date.parse(existing.updatedAt))) return upgraded
  return { ...upgraded, createdAt: existing.createdAt, updatedAt: existing.updatedAt }
}

/**
 * The legacy row `legacyRaw` at `legacyKey` (upgraded here as `upgraded`) is already `existing`, at this or another
 * screen size. The other size is judged against the raw row itself, never by comparing two upgrades. An undated row
 * was given its upgrade time as both dates by the previous app, so only that exact pair stands in for its dates. A
 * record at the historical ID may carry the previous app's custom source ID, and only that one field may differ.
 */
export function isLegacyRowUpgrade(
  existing: SavedPracticeSession, upgraded: SavedPracticeSession, legacyRaw: string, signature: (session: SavedPracticeSession) => string,
  legacyKey: string,
) {
  const previousApp = existing.sessionId === historicalLegacyPracticeSessionId(legacyKey) ? previousAppLegacySource(upgraded, legacyKey) : null
  return [upgraded, ...(previousApp ? [previousApp] : [])].some((candidate) => {
    const atHome = withGeneratedDates(existing, { ...candidate, sessionId: existing.sessionId })
    return signature(existing) === signature(atHome) || sameLegacyUpgradeAtAnotherScale(existing, atHome, legacyRaw)
  })
}

/** The deterministic ID of the visible second version an upgrade publishes for `session`: named from its content. */
export function upgradeCopyId(session: SavedPracticeSession, signature: (session: SavedPracticeSession) => string) {
  return `${upgradeCopyPrefix}${digestReplayPayload(signature({ ...session, sessionId: upgradeCopyPrefix })).slice(0, 16)}`
}

type ReplayDeps = {
  storage: { getItem: (key: string) => Promise<string | null>; removeItem: (key: string) => Promise<void> }
  replay: LibraryReplayStore
  normalize: (value: unknown) => SavedPracticeSession | null
  signature: (session: SavedPracticeSession) => string
  readRecord: (id: string) => Promise<SavedPracticeSession | null>
  /** Writes a record whose staged bytes and published result must both read back exactly. */
  writeVerified: (session: SavedPracticeSession) => Promise<void>
  /** Removes only this ID's own record (never a legacy row), and checks it is gone. */
  removeRecordVerified: (id: string) => Promise<void>
}

export function createLegacyUpgradeReplay(deps: ReplayDeps) {
  const { storage, replay, signature } = deps

  /** Same work, under whichever ID it lives at. */
  function sameWork(left: SavedPracticeSession, right: SavedPracticeSession) {
    return signature(left) === signature({ ...right, sessionId: left.sessionId })
  }

  const alreadyUpgraded = (existing: SavedPracticeSession, upgraded: SavedPracticeSession, legacyRaw: string, legacyKey: string) =>
    isLegacyRowUpgrade(existing, upgraded, legacyRaw, signature, legacyKey)

  function visibleCopy(session: SavedPracticeSession) {
    const id = upgradeCopyId(session, signature)
    return { ...session, sessionId: id, title: `${session.title} (other version)` }
  }

  function parse(intent: LibraryReplayIntent, payloadRaw: string): StagedLegacyUpgradePayload {
    try {
      const parsed = JSON.parse(payloadRaw) as Partial<StagedLegacyUpgradePayload>
      const session = deps.normalize(parsed.session)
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

  /** Publishes the losing side of a tie as its own drawing. Its ID comes from its content, so a retry reuses it. */
  async function publishVisibleCopy(intent: LibraryReplayIntent, session: SavedPracticeSession) {
    const copy = visibleCopy(session)
    const id = copy.sessionId
    const existing = await deps.readRecord(id)
    if (existing && sameWork(existing, copy)) return
    if (existing) {
      throw new LibraryReplayRepairError('changed-input', `Another drawing already uses ${id}`, intent.operationId, intent.targetSessionIds)
    }
    await deps.writeVerified(copy)
  }

  /**
   * Replays one staged legacy upgrade. Every input is read again first: an older app run between attempts may
   * have migrated, edited or deleted the drawing, or saved a newer legacy row. A strictly older version of the same
   * drawing is kept for repair. A tie, or any version whose identity is uncertain, stays visible as its own drawing.
   * Nothing is retired until the published result reads back exactly.
   */
  async function execute(intent: LibraryReplayIntent, payloadRaw: string) {
    if (intent.kind !== 'legacy-autosave-upgrade') {
      throw new LibraryReplayRepairError('unsupported-intent', `Unsupported pending library operation: ${intent.kind}`, intent.operationId, intent.targetSessionIds)
    }
    const payload = parse(intent, payloadRaw)
    const retain = (label: string, session: SavedPracticeSession) => replay.retainForRepair(intent.operationId, label, session)
    const changed = (message: string) => new LibraryReplayRepairError('changed-input', message, intent.operationId, intent.targetSessionIds)
    const staged = payload.session
    const aliasRaw = await storage.getItem(payload.legacyKey)
    // An earlier app version may have saved this legacy row again after staging.
    let alias: SavedPracticeSession | null = null
    if (aliasRaw !== null && aliasRaw !== payload.legacyRaw) {
      try { alias = normalizeLegacyPracticeAutosave(JSON.parse(aliasRaw), payload.legacyKey, payload.legacyCanvasSize) } catch { /* unreadable */ }
      if (!alias) throw changed(`Legacy drawing ${payload.legacyKey} changed and can't be read`)
    }
    const rows: Array<[SavedPracticeSession, string]> = [[staged, payload.legacyRaw], ...(alias && aliasRaw ? [[alias, aliasRaw] as [SavedPracticeSession, string]] : [])]
    const key = payload.legacyKey
    const fromThisRow = (record: SavedPracticeSession) => rows.some(([session, raw]) => alreadyUpgraded(record, session, raw, key))

    const target = await deps.readRecord(payload.targetSessionId)
    const historicalId = payload.historicalSessionId && payload.historicalSessionId !== payload.targetSessionId
      ? payload.historicalSessionId
      : undefined
    let historical = historicalId ? await deps.readRecord(historicalId) : null
    if (target && historical && (sameWork(target, historical)
      || rows.some(([session, raw]) => alreadyUpgraded(target, session, raw, key) && alreadyUpgraded(historical!, session, raw, key)))) {
      // One version saved under both of this row's IDs, possibly at two screen sizes: the record file keeps its
      // saved copy. Only a proven equivalent goes, so a different drawing that happens to use the historical ID is
      // never touched. The intent stays until the removal reads back, so an interruption finishes here on relaunch.
      await deps.removeRecordVerified(historicalId!)
      historical = null
    }
    // The historical ID keeps only the first 150 safe characters of the key, so other legacy rows can share it. A
    // record there is this row's only when its content proves it. Otherwise it is someone's drawing: it stays as it
    // is, never competes by date, and makes this row's identity uncertain.
    const historicalIsThisRow = historical !== null && fromThisRow(historical)
    // The same holds for the canonical ID of a key that doesn't name it alone (a long or sanitized key): another row
    // may have published there first.
    const targetIsThisRow = target !== null && (legacyIdBelongsToKeyAlone(key) || fromThisRow(target))
    const uncertain = (historical !== null && !historicalIsThisRow) || (target !== null && !targetIsThisRow)
    const existing = [targetIsThisRow ? target : null, historicalIsThisRow ? historical : null]
      .filter((item): item is SavedPracticeSession => item !== null)
    const publishedIn = (session: SavedPracticeSession, raw: string) =>
      existing.some((item) => alreadyUpgraded(item, session, raw, key))
    /** This operation's own visible copy of `session`, exactly as it publishes it. */
    const copyPublished = async (session: SavedPracticeSession) => {
      const copy = visibleCopy(session)
      const found = await deps.readRecord(copy.sessionId)
      return found !== null && sameWork(found, copy)
    }

    if (aliasRaw === null) {
      // The legacy row was consumed outside this operation: either this replay retired it after publishing (and
      // stopped before completing), or an earlier app version did. What is on disk is the current library. The
      // staged row needs a repair copy only when neither a record nor this operation's exact visible copy holds it.
      if ((target || historical) && !publishedIn(staged, payload.legacyRaw) && !await copyPublished(staged)) {
        await retain('staged', staged)
      }
      return
    }

    const copies: SavedPracticeSession[] = []
    let desired = staged
    let desiredRaw = payload.legacyRaw
    if (alias && aliasRaw && !sameWork(alias, staged)) {
      const order = versionOrder(alias, staged)
      if (order === 'incoming') await retain('alias', alias)
      else {
        desired = alias
        desiredRaw = aliasRaw
        if (order === 'local') await retain('staged', staged)
        else copies.push(staged)
      }
    }

    if (!publishedIn(desired, desiredRaw)) {
      if (existing.length === 0 && target === null) {
        // The canonical ID is free. An unrelated drawing at the historical ID stays beside it.
        await deps.writeVerified({ ...desired, sessionId: payload.targetSessionId })
      } else if (uncertain) {
        // Which drawing this row continues can't be told: neither existing record is displaced, and the row shows
        // as its own drawing.
        copies.push({ ...desired, sessionId: payload.targetSessionId })
      } else if (existing.length === 1) {
        const [current] = existing
        const result = { ...desired, sessionId: current.sessionId }
        const order = versionOrder(current, result)
        if (order === 'local') await retain('incoming', result)
        else if (order === 'incoming') {
          await retain('displaced', current)
          await deps.writeVerified(result)
        } else copies.push(result)
      } else {
        // Two different versions are already visible, one at each ID. Neither is displaced: a strictly newer one
        // keeps the row for repair, and otherwise the row shows as its own drawing beside them.
        const result = { ...desired, sessionId: payload.targetSessionId }
        if (existing.some((item) => versionOrder(item, result) === 'local')) await retain('incoming', result)
        else copies.push(result)
      }
    }
    for (const copy of copies) await publishVisibleCopy(intent, copy)

    // Recheck the input immediately before retiring it.
    if (await storage.getItem(payload.legacyKey) !== aliasRaw) throw changed(`Legacy drawing ${payload.legacyKey} changed during upgrade`)
    await storage.removeItem(payload.legacyKey)
    if (await storage.getItem(payload.legacyKey) !== null) throw new Error(`Legacy drawing key ${payload.legacyKey} could not be removed`)
  }

  return { execute, alreadyUpgraded }
}
