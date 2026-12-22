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
 * `orphanedRecovery`, keys of postcard-carrying friends whose drawing is gone from Recently Deleted and My drawings, and
 * `unknownRecovery`, keys whose own copy is missing while another Recently Deleted copy can't be read, so where the drawing
 * is can't be told.
 */
export type Scene = {
  slots: ReefSlots; unreadable?: true; newer?: true; damaged?: true; paper?: ReefPaper
  damagedRecovery?: readonly string[]; orphanedRecovery?: readonly string[]; unknownRecovery?: readonly string[]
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

/**
 * A field this build doesn't know, or one in a version that can't hold it (a postcard outside a version 5 scene, a paper
 * record outside version 5), means the whole scene is damaged, never stripped (#248). Native's validator in
 * TraceBuddyPostcardFile refuses the same records.
 */
class ReefFieldError extends Error {}
function onlyKeys(value: object, allowed: readonly string[]) {
  const unknown = Object.keys(value).find((key) => !allowed.includes(key))
  if (unknown !== undefined) throw new ReefFieldError('Unexpected reef field')
}
const friendKeys = ['sessionId', 'createdAt', 'updatedAt', 'revision', 'snapshot', 'noticed'] as const

function readSlot(value: unknown, version: number): ReefFriend | null {
  if (value === null) return null
  if (typeof value !== 'object' || !value || Array.isArray(value)) throw new Error('Invalid reef slot')
  onlyKeys(value, version === postcardSceneVersion ? [...friendKeys, 'postcard'] : friendKeys)
  const { sessionId, createdAt, updatedAt, revision, snapshot, noticed, postcard } = value as Partial<ReefFriend>
  if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 512
    || typeof createdAt !== 'string' || !createdAt || createdAt.length > 64
    || typeof updatedAt !== 'string' || !updatedAt || updatedAt.length > 64
    || typeof revision !== 'string' || revision.length > 32 || !revisionPattern.test(revision)) {
    throw new Error('Invalid reef source')
  }
  if (noticed !== undefined && (typeof noticed !== 'string' || (noticed !== 'deleted' && !(noticed.length <= 32 && revisionPattern.test(noticed))))) {
    throw new Error('Invalid reef notice')
  }
  const source = { sessionId, createdAt, updatedAt, revision }
  if (version === 1) return source
  return {
    ...source,
    ...(postcard !== undefined && { postcard: readPostcard(postcard) }),
    ...(snapshot !== undefined && { snapshot: readReefSnapshot(snapshot) }),
    ...(noticed !== undefined && { noticed }),
  }
}

function readRecoverySlot(value: object, version: number): ReefFriend {
  // #226 saved removal intents at version 3, so `removing` is read there too.
  onlyKeys(value, ['recoveryKey', 'recoveryDate', 'removing', 'friend'])
  const { recoveryKey, recoveryDate, removing, friend } = value as { recoveryKey?: unknown; recoveryDate?: unknown; removing?: unknown; friend?: unknown }
  if (typeof recoveryKey !== 'string' || recoveryKey.length > 256 || !recoveryKey.endsWith('.json')
    || (recoveryDate !== undefined && (typeof recoveryDate !== 'string' || recoveryDate.length > 64))
    || (removing !== undefined && removing !== true && (typeof removing !== 'string' || removing.length > 64))) {
    throw new Error('Invalid reef recovery')
  }
  const source = readSlot(friend, version)
  if (!source) throw new Error('Invalid reef recovery')
  return { ...source, recoveryKey, ...(recoveryDate !== undefined && { recoveryDate }), ...(removing !== undefined && { removing }) }
}

/**
 * In an old vector-only setting (versions 1 to 3) a slot whose values can't be read is left out and its neighbor stays, as
 * before. A postcard or removal scene (versions 5 and 6), any record read from the postcard file (`strict`), or any
 * unexpected field makes the whole scene damaged (#248).
 */
function readAvailableSlot(value: unknown, version: number, strict: boolean): ReefFriend | null {
  try {
    if (version >= recoveryVersion && value && typeof value === 'object' && 'recoveryKey' in value) return readRecoverySlot(value, version)
    return readSlot(value, version)
  } catch (error) {
    if (strict || error instanceof ReefFieldError || version > recoveryVersion) throw error
    return null
  }
}

/** `strict`: a record from the postcard file, where nothing is ever left out (#248). */
export function parseScene(raw: string | null, strict = false): Scene {
  if (raw === null) return { slots: emptySlots }
  let version: unknown
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || !parsed || Array.isArray(parsed)) throw new Error('Invalid reef scene')
    const { version: storedVersion, slots, paper: paperValue } = parsed as { version?: unknown; slots?: unknown; paper?: unknown }
    version = storedVersion
    const hasPaper = version === postcardSceneVersion
    const hasRemoval = version === removalVersion
    // Newer app data survives rolling back. Explicit Clear all still removes local work.
    if (typeof version === 'number' && ((version > postcardSceneVersion && !hasRemoval) || version === 4)) {
      return { slots: emptySlots, unreadable: true, newer: true }
    }
    onlyKeys(parsed, hasPaper ? ['version', 'slots', 'paper'] : ['version', 'slots'])
    if (raw.length > (hasPaper ? maxPostcardSceneLength : maxReefRecordLength)
      || !(version === 1 || version === snapshotVersion || version === recoveryVersion || hasPaper || hasRemoval)
      || typeof version !== 'number' || !Array.isArray(slots) || slots.length !== 2) {
      throw new Error('Invalid reef scene')
    }
    const first = readAvailableSlot(slots[0], version, strict)
    const second = readAvailableSlot(slots[1], version, strict)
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
 * Invariant A (#248): a postcard leaves the scene only by a grown-up's Remove postcard for good or Clear all. Any change that
 * takes a drawing's place away, including a drawing's own removal for good, keeps its postcard in Recently Deleted.
 */
export function keepPostcards(previous: ReefSlots, next: ReefSlots, paper: ReefPaper | undefined) {
  const stays = new Set(next.flatMap((friend) => friend?.postcard ? [friend.postcard.id] : []))
  let kept = paper
  for (const friend of previous) {
    const card = friend?.postcard
    if (!card || stays.has(card.id)) continue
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
