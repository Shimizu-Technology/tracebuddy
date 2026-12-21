import { savedTime } from '../../practiceStorageModel'
import type { SavedPracticeSession } from '../../practiceStorageModel'
import { lessonArchiveParts } from './lessonAttempts'
import { digestReplayPayload } from './libraryReplay'
import { maxReefRecordLength, readReefSnapshot } from './reefSnapshot'
import type { ReefSnapshot } from './reefSnapshot'

export type ReefSource = Pick<SavedPracticeSession, 'sessionId' | 'createdAt' | 'updatedAt'> & { revision: string }
export type ReefFriend = ReefSource & { snapshot?: ReefSnapshot; noticed?: string; recoveryKey?: string }
export type ReefSlots<T = ReefFriend> = readonly [T | null, T | null]
export const reefSlotIndexes = [0, 1] as const
export type ReefSlot = typeof reefSlotIndexes[number]

export type Scene = { slots: ReefSlots; unreadable?: true; newer?: true; edited?: boolean }
export const emptySlots = [null, null] as const
const snapshotVersion = 2
const recoveryVersion = 3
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
  const { sessionId, createdAt, updatedAt, revision, snapshot, noticed } = value as Partial<ReefFriend>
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
    ...(snapshot !== undefined && { snapshot: readReefSnapshot(snapshot) }),
    ...(typeof noticed === 'string' && (noticed === 'deleted' || noticed.length <= 32 && revisionPattern.test(noticed)) && { noticed }),
  }
}

function readAvailableSlot(value: unknown, version: number) {
  try {
    if (version === recoveryVersion && value && typeof value === 'object' && 'recoveryKey' in value && 'friend' in value) {
      const { recoveryKey, friend } = value
      if (typeof recoveryKey !== 'string' || recoveryKey.length > 256 || !recoveryKey.endsWith('.json')) return null
      const source = readSlot(friend, version)
      return source && { ...source, recoveryKey }
    }
    return readSlot(value, version)
  } catch { return null }
}

export function parseScene(raw: string | null): Scene {
  if (raw === null) return { slots: emptySlots }
  try {
    const { version, slots } = JSON.parse(raw)
    // Newer app data survives rolling back. Explicit Clear all still removes local work.
    if (typeof version === 'number' && version > recoveryVersion) return { slots: emptySlots, unreadable: true, newer: true }
    if (raw.length > maxReefRecordLength || (version !== 1 && version !== snapshotVersion && version !== recoveryVersion) || !Array.isArray(slots) || slots.length !== 2) {
      throw new Error('Invalid reef scene')
    }
    const first = readAvailableSlot(slots[0], version)
    const second = readAvailableSlot(slots[1], version)
    return { slots: [first, first && second && !first.recoveryKey && !second.recoveryKey && sameReefDrawing(first, second) ? null : second] }
  } catch {
    return { slots: emptySlots, unreadable: true }
  }
}

export function serializeReefScene(slots: ReefSlots) {
  // A v2 build must leave a hidden fish alone. Once the last hidden slot is gone, the ordinary v2 record is safe again.
  const version = slots.some((friend) => friend?.recoveryKey) ? recoveryVersion : snapshotVersion
  const record = JSON.stringify({ version, slots: slots.map((slot) => {
    if (!slot?.recoveryKey) return slot
    const { recoveryKey, ...friend } = slot
    return { recoveryKey, friend }
  }) })
  if (record.length > maxReefRecordLength) throw new Error('Reef scene is too large')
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
