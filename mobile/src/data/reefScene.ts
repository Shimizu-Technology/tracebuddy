import type { OperationGuard } from '../../practiceOperations'
import type { SavedPracticeSession } from '../../practiceStorageModel'
import { previousWorkStorage, readLocalSetting, readLocalSettingInQueue, writeLocalSettingInQueue } from './nativeStorage'
import { drawingSignature, isRecordReadError } from './previousWork'
import { emptySlots, matchesReefSource, parseScene, reefSlotIndexes, resolveReefArchive, sameReefDrawing, serializeReefScene, sourceForReefDrawing } from './reefSceneRecord'
import type { ReefSlot, ReefSlots, ReefSource, Scene } from './reefSceneRecord'
import { readReefSnapshot } from './reefSnapshot'
import type { ReefSnapshot } from './reefSnapshot'
import { reefSceneKey } from './storageKeys'

export { matchesReefSource, reefSlotIndexes } from './reefSceneRecord'
export type { ReefFriend, ReefSlot, ReefSlots, ReefSource } from './reefSceneRecord'

export function reefSource(drawing: SavedPracticeSession, sessionId = drawing.sessionId): ReefSource {
  return sourceForReefDrawing(drawing, sessionId, drawingSignature)
}

/** An archived attempt stays the same friend when opened from its new gallery tile. */
export async function readReefFriend(source: ReefSource, readDrawing: (id: string) => Promise<SavedPracticeSession | null>) {
  const present = await readDrawing(source.sessionId)
  if (!source.sessionId.startsWith('lesson:') || present?.createdAt === source.createdAt) return present

  return previousWorkStorage.queuePreviousWorkWrite(async () =>
    resolveReefArchive(source, await previousWorkStorage.listSessionIdsInQueue(), previousWorkStorage.readSessionInQueue, reefSource))
}

export async function readReefScene(): Promise<Scene> {
  try {
    const scene = parseScene(await readLocalSetting(reefSceneKey))
    if (!scene.slots.some((friend) => friend?.recoveryKey)) return scene
    return await previousWorkStorage.queuePreviousWorkWrite(async () => {
      try {
        const edited = await previousWorkStorage.reconcileReefInQueue()
        return { ...parseScene(await readLocalSettingInQueue(reefSceneKey)), edited }
      } catch {
        return { ...parseScene(await readLocalSettingInQueue(reefSceneKey)), unreadable: true }
      }
    })
  } catch {
    return { slots: emptySlots, unreadable: true }
  }
}

export function sameReefSlots(left: ReefSlots, right: ReefSlots) {
  return reefSlotIndexes.every((slot) => {
    const a = left[slot]
    const b = right[slot]
    return a && b ? matchesReefSource(a, b) && a.noticed === b.noticed && a.recoveryKey === b.recoveryKey
      && JSON.stringify(a.snapshot) === JSON.stringify(b.snapshot) : a === b
  })
}

export function sameReefFriend(source: ReefSource, drawing: SavedPracticeSession) {
  return sameReefDrawing(source, reefSource(drawing))
}

function writeScene(slots: ReefSlots, isCurrent: OperationGuard) {
  return writeLocalSettingInQueue(reefSceneKey, serializeReefScene(slots), isCurrent)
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
    if (newer || !sameReefSlots(slots, expected) || (other && !other.recoveryKey && sameReefDrawing(other, source))) return false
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
