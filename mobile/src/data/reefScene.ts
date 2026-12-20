import type { OperationGuard } from '../../practiceOperations'
import type { SavedPracticeSession } from '../../practiceStorageModel'
import { digestReplayPayload } from './libraryReplay'
import { previousWorkStorage, readLocalSetting, readLocalSettingInQueue, writeLocalSettingInQueue } from './nativeStorage'
import { drawingSignature } from './previousWork'
import { reefSceneKey } from './storageKeys'

export type ReefSource = Pick<SavedPracticeSession, 'sessionId' | 'createdAt' | 'updatedAt'> & { revision: string }
export type ReefSlots<T = ReefSource> = readonly [T | null, T | null]
export const reefSlotIndexes = [0, 1] as const
export type ReefSlot = typeof reefSlotIndexes[number]

type Scene = { slots: ReefSlots; unreadable?: true; newer?: true }
const emptySlots = [null, null] as const

export function reefSource(drawing: SavedPracticeSession): ReefSource {
  const { sessionId, createdAt, updatedAt } = drawing
  return { sessionId, createdAt, updatedAt, revision: digestReplayPayload(drawingSignature(drawing)) }
}

export function matchesReefSource(source: ReefSource, drawing: ReefSource) {
  return source.sessionId === drawing.sessionId && source.createdAt === drawing.createdAt
    && source.updatedAt === drawing.updatedAt && source.revision === drawing.revision
}

function readSlot(value: unknown): ReefSource | null {
  if (value === null) return null
  if (typeof value !== 'object' || !value) throw new Error('Invalid reef slot')
  const { sessionId, createdAt, updatedAt, revision } = value as Partial<ReefSource>
  if (typeof sessionId !== 'string' || !sessionId || typeof createdAt !== 'string' || !createdAt
    || typeof updatedAt !== 'string' || !updatedAt || typeof revision !== 'string' || !/^[a-f0-9]{16}-\d+$/.test(revision)) {
    throw new Error('Invalid reef source')
  }
  return { sessionId, createdAt, updatedAt, revision }
}

function parseScene(raw: string | null): Scene {
  if (raw === null) return { slots: emptySlots }
  try {
    const { version, slots } = JSON.parse(raw)
    // A record from a newer app is shown as unreadable but never written over, so going back a version keeps it.
    if (typeof version === 'number' && version > 1) return { slots: emptySlots, unreadable: true, newer: true }
    if (version !== 1 || !Array.isArray(slots) || slots.length !== 2) throw new Error('Invalid reef scene')
    const first = readSlot(slots[0])
    const second = readSlot(slots[1])
    if (first && second && first.sessionId === second.sessionId) throw new Error('Duplicate reef source')
    return { slots: [first, second] }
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
  return reefSlotIndexes.every((index) => {
    const source = left[index]
    const other = right[index]
    return source && other ? matchesReefSource(source, other) : source === other
  })
}

/** The source check, destination check and single scene write share the library queue with Delete all. */
export function saveReefSlot(slot: ReefSlot, expected: ReefSlots, drawing: SavedPracticeSession, isCurrent: OperationGuard) {
  return previousWorkStorage.queuePreviousWorkWrite(async () => {
    if (!isCurrent()) return false
    const saved = await previousWorkStorage.readSessionInQueue(drawing.sessionId)
    if (!saved || drawingSignature(saved) !== drawingSignature(drawing)) return false
    const { slots, newer } = parseScene(await readLocalSettingInQueue(reefSceneKey))
    if (newer || !sameReefSlots(slots, expected) || slots[1 - slot]?.sessionId === drawing.sessionId) return false
    const source = reefSource(saved)
    const next = slot === 0 ? [source, slots[1]] : [slots[0], source]
    return writeLocalSettingInQueue(reefSceneKey, JSON.stringify({ version: 1, slots: next }), isCurrent)
  })
}
