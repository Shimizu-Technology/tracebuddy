import type { OperationGuard } from '../../practiceOperations'
import { savedTime } from '../../practiceStorageModel'
import type { SavedPracticeSession } from '../../practiceStorageModel'
import { lessonArchiveParts } from './lessonAttempts'
import { digestReplayPayload } from './libraryReplay'
import { previousWorkStorage, readLocalSetting, readLocalSettingInQueue, writeLocalSettingInQueue } from './nativeStorage'
import { drawingSignature, isRecordReadError } from './previousWork'
import { maxReefRecordLength, readReefSnapshot } from './reefSnapshot'
import type { ReefSnapshot } from './reefSnapshot'
import { reefSceneKey } from './storageKeys'

export type ReefSource = Pick<SavedPracticeSession, 'sessionId' | 'createdAt' | 'updatedAt'> & { revision: string }
export type ReefFriend = ReefSource & { snapshot?: ReefSnapshot; noticed?: string }
export type ReefSlots<T = ReefFriend> = readonly [T | null, T | null]
export const reefSlotIndexes = [0, 1] as const
export type ReefSlot = typeof reefSlotIndexes[number]

type Scene = { slots: ReefSlots; unreadable?: true; newer?: true }
const emptySlots = [null, null] as const
const reefVersion = 2
const revisionPattern = /^[a-f0-9]{16}-\d+$/

export function reefSource(drawing: SavedPracticeSession, sessionId = drawing.sessionId): ReefSource {
  const { createdAt, updatedAt } = drawing
  return { sessionId, createdAt, updatedAt, revision: digestReplayPayload(drawingSignature({ ...drawing, sessionId })) }
}

export function matchesReefSource(source: ReefSource, drawing: ReefSource) {
  return source.sessionId === drawing.sessionId && source.createdAt === drawing.createdAt
    && source.updatedAt === drawing.updatedAt && source.revision === drawing.revision
}

/** Lessons reuse one session ID, but Draw again reserves a new creation time and archives the old one under its own ID. */
function sameReefDrawing(a: ReefSource, b: ReefSource) {
  if (a.sessionId === b.sessionId) return !a.sessionId.startsWith('lesson:') || a.createdAt === b.createdAt
  if (a.createdAt !== b.createdAt) return false
  const archive = lessonArchiveParts(a.sessionId) ?? lessonArchiveParts(b.sessionId)
  return archive?.createdAt === savedTime(a.createdAt)
    && (a.sessionId === `lesson:${archive.lesson.id}` || b.sessionId === `lesson:${archive.lesson.id}`)
}

/** An archived attempt stays the same friend when opened from its new gallery tile. */
export async function readReefFriend(source: ReefSource, readDrawing: (id: string) => Promise<SavedPracticeSession | null>) {
  const present = await readDrawing(source.sessionId)
  if (!source.sessionId.startsWith('lesson:') || present?.createdAt === source.createdAt) return present

  return previousWorkStorage.queuePreviousWorkWrite(async () => {
    const archives: SavedPracticeSession[] = []
    for (const id of await previousWorkStorage.listSessionIdsInQueue()) {
      const parts = lessonArchiveParts(id)
      if (parts?.createdAt !== savedTime(source.createdAt) || `lesson:${parts.lesson.id}` !== source.sessionId) continue
      const drawing = await previousWorkStorage.readSessionInQueue(id)
      if (drawing?.createdAt !== source.createdAt) continue
      if (matchesReefSource(source, reefSource(drawing, source.sessionId))) return drawing
      archives.push(drawing)
    }
    // A collision can leave multiple archives of an attempt. Prefer the exact sent revision above.
    return archives.length === 1 ? archives[0] : null
  })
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
  try { return readSlot(value, version) } catch { return null }
}

function parseScene(raw: string | null): Scene {
  if (raw === null) return { slots: emptySlots }
  try {
    const { version, slots } = JSON.parse(raw)
    // Newer app data survives rolling back. Explicit Clear all still removes local work.
    if (typeof version === 'number' && version > reefVersion) return { slots: emptySlots, unreadable: true, newer: true }
    if (raw.length > maxReefRecordLength || (version !== 1 && version !== reefVersion) || !Array.isArray(slots) || slots.length !== 2) {
      throw new Error('Invalid reef scene')
    }
    const first = readAvailableSlot(slots[0], version)
    const second = readAvailableSlot(slots[1], version)
    return { slots: [first, first && second && sameReefDrawing(first, second) ? null : second] }
  } catch {
    return { slots: emptySlots, unreadable: true }
  }
}

export async function readReefScene(): Promise<Scene> {
  try {
    return parseScene(await readLocalSetting(reefSceneKey))
  } catch {
    return { slots: emptySlots, unreadable: true }
  }
}

export function sameReefSlots(left: ReefSlots, right: ReefSlots) {
  return reefSlotIndexes.every((slot) => {
    const a = left[slot]
    const b = right[slot]
    return a && b ? matchesReefSource(a, b) && a.noticed === b.noticed
      && JSON.stringify(a.snapshot) === JSON.stringify(b.snapshot) : a === b
  })
}

export function sameReefFriend(source: ReefSource, drawing: SavedPracticeSession) {
  return sameReefDrawing(source, reefSource(drawing))
}

function writeScene(slots: ReefSlots, isCurrent: OperationGuard) {
  const record = JSON.stringify({ version: reefVersion, slots })
  if (record.length > maxReefRecordLength) throw new Error('Reef scene is too large')
  return writeLocalSettingInQueue(reefSceneKey, record, isCurrent)
}

/** The source check, destination check and single scene write share the library queue with Clear all. */
export function saveReefSlot(
  slot: ReefSlot, expected: ReefSlots, drawing: SavedPracticeSession, snapshot: ReefSnapshot, isCurrent: OperationGuard, hydrated = expected,
) {
  return previousWorkStorage.queuePreviousWorkWrite(async () => {
    if (!isCurrent()) return false
    const saved = await previousWorkStorage.readSessionInQueue(drawing.sessionId)
    if (!saved || drawingSignature(saved) !== drawingSignature(drawing)) return false
    const { slots, newer } = parseScene(await readLocalSettingInQueue(reefSceneKey))
    const source = reefSource(saved)
    const other = slots[1 - slot]
    if (newer || !sameReefSlots(slots, expected) || (other && sameReefDrawing(other, source))) return false
    const friend = { ...source, snapshot: readReefSnapshot(snapshot) }
    return writeScene(slot === 0 ? [friend, hydrated[1]] : [hydrated[0], friend], isCurrent)
  })
}

/** Acknowledge the displayed change once, across visits. This never changes the approved appearance. */
export function saveReefNotices(expected: ReefSlots, next: ReefSlots, isCurrent: OperationGuard) {
  return previousWorkStorage.queuePreviousWorkWrite(async () => {
    if (!isCurrent()) return false
    const { slots, newer } = parseScene(await readLocalSettingInQueue(reefSceneKey))
    return !newer && sameReefSlots(slots, expected) && writeScene(next, isCurrent)
  }).catch((error: unknown) => {
    if (!isRecordReadError(error)) throw error
    return false
  })
}
