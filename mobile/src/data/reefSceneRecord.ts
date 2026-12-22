import { savedTime } from '../../practiceStorageModel'
import type { SavedPracticeSession } from '../../practiceStorageModel'
import { lessonArchiveParts } from './lessonAttempts'
import { digestReplayPayload } from './libraryReplay'
import { postcardSceneVersion, PostcardSpaceError, readPostcard, readReefPaper, releasePostcard } from './reefPostcardRecord'
import type { ReefPaper, ReefPostcard } from './reefPostcardRecord'
import { maxReefRecordLength, readReefSnapshot } from './reefSnapshot'
import type { ReefSnapshot } from './reefSnapshot'

export type ReefSource = Pick<SavedPracticeSession, 'sessionId' | 'createdAt' | 'updatedAt'> & { revision: string }
export type ReefFriend = ReefSource & {
  snapshot?: ReefSnapshot; noticed?: string; recoveryKey?: string; recoveryDate?: string; removing?: string | true; postcard?: ReefPostcard
}
export type ReefSlots<T = ReefFriend> = readonly [T | null, T | null]
export const reefSlotIndexes = [0, 1] as const
export type ReefSlot = typeof reefSlotIndexes[number]

/**
 * `newer`: from a later TraceBuddy. `damaged`: a postcard scene or pending removal this build can't read (#248). This build
 * never replaces either. Read only, never saved: `damagedRecovery`, recovery keys whose Recently Deleted copy can't be read,
 * and `orphanedRecovery`, keys of postcard-carrying friends whose drawing is gone from Recently Deleted and My drawings.
 */
export type Scene = {
  slots: ReefSlots; unreadable?: true; newer?: true; damaged?: true; paper?: ReefPaper
  damagedRecovery?: readonly string[]; orphanedRecovery?: readonly string[]
}

/** A scene this build must never write over: only Clear all removes it (#248). */
export function keptReef(scene: Scene) {
  return Boolean(scene.newer || scene.damaged)
}
export const emptySlots = [null, null] as const
const snapshotVersion = 2
const recoveryVersion = 3
const removalVersion = 6
const maxPostcardSceneLength = maxReefRecordLength + 128 * 1024
const revisionPattern = /^[a-f0-9]{16}-\d+$/

export function sourceForReefDrawing(drawing: SavedPracticeSession, sessionId: string, signature: (drawing: SavedPracticeSession) => string): ReefSource {
  const { createdAt, updatedAt } = drawing
  return { sessionId, createdAt, updatedAt, revision: digestReplayPayload(signature({ ...drawing, sessionId })) }
}

export function matchesReefSource(source: ReefSource, drawing: ReefSource) {
  return source.sessionId === drawing.sessionId && source.createdAt === drawing.createdAt
    && source.updatedAt === drawing.updatedAt && source.revision === drawing.revision
}

/** Lessons reuse one session ID, but Draw again reserves a new creation time and archives the old one under its own ID. */
export function sameReefDrawing(a: ReefSource, b: Pick<ReefSource, 'sessionId' | 'createdAt'>) {
  if (a.sessionId === b.sessionId) return !a.sessionId.startsWith('lesson:') || a.createdAt === b.createdAt
  if (a.createdAt !== b.createdAt) return false
  const archive = lessonArchiveParts(a.sessionId) ?? lessonArchiveParts(b.sessionId)
  return archive?.createdAt === savedTime(a.createdAt)
    && (a.sessionId === `lesson:${archive.lesson.id}` || b.sessionId === `lesson:${archive.lesson.id}`)
}

function readSlot(value: unknown, version: number): ReefFriend | null {
  if (value === null) return null
  if (typeof value !== 'object' || !value) throw new Error('Invalid reef slot')
  const { sessionId, createdAt, updatedAt, revision, snapshot, noticed, postcard } = value as Partial<ReefFriend>
  if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 512
    || typeof createdAt !== 'string' || !createdAt || createdAt.length > 64
    || typeof updatedAt !== 'string' || !updatedAt || updatedAt.length > 64
    || typeof revision !== 'string' || revision.length > 32 || !revisionPattern.test(revision)) {
    throw new Error('Invalid reef source')
  }
  const source = { sessionId, createdAt, updatedAt, revision }
  if (version === 1) return source
  return {
    ...source,
    ...(version === postcardSceneVersion && postcard !== undefined && { postcard: readPostcard(postcard) }),
    ...(snapshot !== undefined && { snapshot: readReefSnapshot(snapshot) }),
    ...(typeof noticed === 'string' && (noticed === 'deleted' || noticed.length <= 32 && revisionPattern.test(noticed)) && { noticed }),
  }
}

function readAvailableSlot(value: unknown, version: number): ReefFriend | null {
  try {
    if (version >= recoveryVersion && value && typeof value === 'object' && 'recoveryKey' in value && 'friend' in value) {
      const { recoveryKey, friend } = value
      if (typeof recoveryKey !== 'string' || recoveryKey.length > 256 || !recoveryKey.endsWith('.json')) return null
      const source = readSlot(friend, version)
      const removing = 'removing' in value ? value.removing : undefined
      const recoveryDate = 'recoveryDate' in value ? value.recoveryDate : undefined
      return source && { ...source, recoveryKey,
        ...(typeof recoveryDate === 'string' && recoveryDate.length <= 64 && { recoveryDate }),
        ...((removing === true || typeof removing === 'string' && removing.length <= 64) && { removing }) }
    }
    return readSlot(value, version)
  } catch { return null }
}

export function parseScene(raw: string | null): Scene {
  if (raw === null) return { slots: emptySlots }
  let version: unknown
  try {
    const { version: storedVersion, slots, paper: paperValue } = JSON.parse(raw)
    version = storedVersion
    const hasPaper = version === postcardSceneVersion
    const hasRemoval = version === removalVersion
    // Newer app data survives rolling back. Explicit Clear all still removes local work.
    if (typeof version === 'number' && ((version > postcardSceneVersion && !hasRemoval) || version === 4)) {
      return { slots: emptySlots, unreadable: true, newer: true }
    }
    if (raw.length > (hasPaper ? maxPostcardSceneLength : maxReefRecordLength)
      || !(version === 1 || version === snapshotVersion || version === recoveryVersion || hasPaper || hasRemoval)
      || typeof version !== 'number' || !Array.isArray(slots) || slots.length !== 2) {
      throw new Error('Invalid reef scene')
    }
    const first = readAvailableSlot(slots[0], version)
    const second = readAvailableSlot(slots[1], version)
    const paper = hasPaper ? readReefPaper(paperValue) : undefined
    if (hasRemoval && (!(first?.removing || second?.removing) || slots.some((slot, index) => slot !== null && !(index === 0 ? first : second))
      || paperValue !== undefined)) throw new Error('Invalid reef removal record')
    if (paper) {
      if (slots.some((slot, index) => slot !== null && !(index === 0 ? first : second))
        || (paper.postcards[0] && first) || (paper.postcards[1] && second)) throw new Error('Invalid postcard slot')
      const ids = [first?.postcard, second?.postcard, ...paper.postcards, ...paper.recovery].flatMap((card) => card ? [card.id] : [])
      if (new Set(ids).size !== ids.length || (first && second && !first.recoveryKey && !second.recoveryKey
        && sameReefDrawing(first, second))) throw new Error('Duplicate reef art')
    }
    return { ...(paper && { paper }), slots: [first, first && second && !first.recoveryKey && !second.recoveryKey && sameReefDrawing(first, second) ? null : second] }
  } catch {
    // A damaged postcard or pending removal record must never be replaced by an empty scene. It isn't newer (#248).
    return { slots: emptySlots, unreadable: true, ...((version === postcardSceneVersion || version === removalVersion) && { damaged: true }) }
  }
}

/** Every postcard a readable scene names: in a reef place, beside a drawing, or in Recently Deleted. */
export function referencedPostcards(scene: Pick<Scene, 'slots' | 'paper'>) {
  return [...scene.paper?.postcards ?? [], ...scene.slots.map((friend) => friend?.postcard ?? null), ...scene.paper?.recovery ?? []]
    .flatMap((card) => card ? [card] : [])
}

/** The postcard a reef place holds, standalone or beside its drawing, shown or hidden (#248). */
export function slotPostcard(scene: Pick<Scene, 'slots' | 'paper'>, slot: ReefSlot) {
  return scene.paper?.postcards[slot] ?? scene.slots[slot]?.postcard ?? null
}

/**
 * Invariant A (#248): a postcard leaves the scene only by a grown-up's removal or Clear all. A change that takes a drawing's
 * place away keeps its postcard in Recently Deleted. Only finishing a tombstone (`removing`, a grown-up's removal for good
 * recorded before its copy was unlinked) may take its postcard with it; a swap or restore never does.
 */
export function keepPostcards(previous: ReefSlots, next: ReefSlots, paper: ReefPaper | undefined, finishTombstones = true) {
  const stays = new Set(next.flatMap((friend) => friend?.postcard ? [friend.postcard.id] : []))
  let kept = paper
  for (const friend of previous) {
    const card = friend?.postcard
    if (!card || (finishTombstones && friend.removing) || stays.has(card.id)) continue
    if (!kept) throw new Error('A reef postcard would be lost')
    kept = releasePostcard(kept, card)
  }
  return kept
}

/** Only damaged values from the old vector-only setting can be reset. */
export function isDamagedLegacyReef(raw: string) {
  // A partial version or paper marker can belong to a newer reef.
  if (/"(?:paperFile|paper)"/.test(raw)) return false
  let version: unknown
  try {
    version = JSON.parse(raw)?.version
  } catch {
    for (const [, declared] of raw.matchAll(/"version"\s*:\s*([^,}\s]*)/g)) {
      if (!/^[123]$/.test(declared)) return false
    }
    return true
  }
  return (version === 1 || version === snapshotVersion || version === recoveryVersion) && parseScene(raw).unreadable === true
}

export function serializeReefScene(slots: ReefSlots, paper?: ReefPaper) {
  // The file stays at v5. For scenes held in settings, the record itself blocks rollback reads.
  const version = paper ? postcardSceneVersion : slots.some((friend) => friend?.removing) ? removalVersion
    : slots.some((friend) => friend?.recoveryKey) ? recoveryVersion : snapshotVersion
  const record = JSON.stringify({ version, slots: slots.map((slot) => {
    if (!slot?.recoveryKey) return slot
    const { recoveryKey, recoveryDate, removing, ...friend } = slot
    return { recoveryKey, ...(recoveryDate && { recoveryDate }), ...(removing && { removing }), friend }
  }), ...(paper && { paper }) })
  if (paper && record.length > maxPostcardSceneLength) throw new PostcardSpaceError()
  if (!paper && record.length > maxReefRecordLength) throw new Error('Reef scene is too large')
  return record
}

type ReadDrawing = (id: string) => Promise<SavedPracticeSession | null>

export async function resolveReefArchive(
  source: ReefSource, ids: string[], readDrawing: ReadDrawing,
  identify: (drawing: SavedPracticeSession, sessionId: string) => ReefSource,
): Promise<SavedPracticeSession | 'ambiguous' | null> {
  let archive: SavedPracticeSession | 'ambiguous' | null = null
  for (const id of ids) {
    const parts = lessonArchiveParts(id)
    if (parts?.createdAt !== savedTime(source.createdAt) || `lesson:${parts.lesson.id}` !== source.sessionId) continue
    const drawing = await readDrawing(id)
    if (drawing?.createdAt !== source.createdAt) continue
    if (matchesReefSource(source, identify(drawing, source.sessionId))) return drawing
    archive = archive ? 'ambiguous' : drawing
  }
  return archive
}
