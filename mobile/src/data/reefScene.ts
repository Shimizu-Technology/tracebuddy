import type { OperationGuard } from '../../practiceOperations'
import type { SavedPracticeSession } from '../../practiceStorageModel'
import { previousWorkStorage, readReefFolderInQueue, readStoredReef, readStoredReefInQueue, reefFilesOnDevice, removePostcardFilesInQueue, removeReefLeftoversInQueue, writeLocalSettingInQueue } from './nativeStorage'
import type { ReefSceneSnapshot } from './reefScenePersistence'
import type { ReefFolder } from './nativeStorage'
import { drawingSignature, isRecordReadError } from './previousWork'
import { emptySlots, keepPostcards, keptReef, matchesReefSource, parseScene, reefSlotIndexes, resolveReefArchive, sameReefDrawing, serializeReefScene, slotPostcard, sourceForReefDrawing } from './reefSceneRecord'
import type { ReefFriend, ReefSlot, ReefSlots, ReefSource, Scene } from './reefSceneRecord'
import { emptyReefPaper, readPostcard, replacePostcard } from './reefPostcardRecord'
import type { ReefPaper, ReefPostcard } from './reefPostcardRecord'
import { readReefSnapshot } from './reefSnapshot'
import type { ReefSnapshot } from './reefSnapshot'
import { reefSceneKey } from './storageKeys'

export { keptReef, matchesReefSource, postcardsLocked, reefSlotIndexes, reefWritesLocked, slotPostcard } from './reefSceneRecord'
export { isReefPicture } from './reefPostcardRecord'
export type { ReefFriend, ReefSlot, ReefSlots, ReefSource } from './reefSceneRecord'
export type { ReefFolder } from './nativeStorage'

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

/**
 * Notices a visit has shown (#248): that a drawing left, or that it changed. A visit never writes the scene, so they are held
 * here for this run, keyed by the friend they belong to, and the next reef save (a send, update, swap or removal) stores them
 * with the scene. After a relaunch an unsaved notice can show once more.
 */
const heldNotices = new Map<string, string>()
const noticeKey = (friend: ReefFriend) => JSON.stringify([friend.sessionId, friend.createdAt, friend.updatedAt, friend.revision, friend.recoveryKey ?? null])

function withHeldNotices(scene: Scene): Scene {
  if (scene.unreadable || !heldNotices.size) return scene
  const noticed = (friend: ReefFriend | null) => {
    const notice = friend ? heldNotices.get(noticeKey(friend)) : undefined
    return friend && notice !== undefined && friend.noticed !== notice ? { ...friend, noticed: notice } : friend
  }
  return { ...scene, slots: [noticed(scene.slots[0]), noticed(scene.slots[1])] }
}

/**
 * The reef as every screen shows it and every save starts from (#248): the stored scene, its hidden places reconciled in
 * memory, and this run's notices. Reading never writes. Run in the library queue.
 */
/**
 * The stored reef as a scene (#248). A scene file without a pointer that this build can't read marks it `dormant`: the
 * setting still shows, but no postcard change can be saved, so no postcard control is offered (I3).
 */
function sceneOf({ record, dormant }: ReefSceneSnapshot): Scene {
  const scene = parseScene(record)
  return dormant && !scene.unreadable ? { ...scene, dormant } : scene
}

async function readSceneInQueue(): Promise<Scene> {
  const snapshot = await readStoredReefInQueue()
  const stored = sceneOf(snapshot)
  if (!stored.slots.some((friend) => friend?.recoveryKey)) return withHeldNotices(stored)
  try {
    let read: ReefSceneSnapshot = snapshot
    const { slots, paper, damaged, orphaned, unknown } = await previousWorkStorage.reconcileReefInQueue(async () => {
      read = await readStoredReefInQueue()
      return read.record
    })
    const scene = sceneOf(read)
    if (scene.unreadable) return scene
    // A damaged recovery copy makes only its own slot unknown, not the whole reef (#248). A postcard whose drawing is gone
    // keeps its place until a grown-up removes it.
    return withHeldNotices({
      slots, ...(paper && { paper }), ...(scene.dormant && { dormant: scene.dormant }), ...(damaged.length && { damagedRecovery: damaged }),
      ...(orphaned.length && { orphanedRecovery: orphaned }), ...(unknown.length && { unknownRecovery: unknown }),
    })
  } catch {
    // Reconciliation couldn't run (#248). A readable reef stays readable: only its hidden places are unknown.
    const unknown = stored.slots.flatMap((friend) => friend?.recoveryKey ? [friend.recoveryKey] : [])
    return withHeldNotices({ ...stored, damagedRecovery: unknown })
  }
}

export async function readReefScene(): Promise<Scene> {
  try {
    const scene = sceneOf(await readStoredReef())
    if (!scene.slots.some((friend) => friend?.recoveryKey)) return withHeldNotices(scene)
    return await previousWorkStorage.queuePreviousWorkWrite(readSceneInQueue)
  } catch {
    return { slots: emptySlots, unreadable: true }
  }
}

export function sameReefSlots(left: ReefSlots, right: ReefSlots) {
  return reefSlotIndexes.every((slot) => {
    const a = left[slot]
    const b = right[slot]
    return a && b ? matchesReefSource(a, b) && a.noticed === b.noticed && a.recoveryKey === b.recoveryKey
      && a.recoveryDate === b.recoveryDate && a.removing === b.removing
      && a.postcard?.id === b.postcard?.id && a.postcard?.checksum === b.postcard?.checksum && a.postcard?.kind === b.postcard?.kind
      && JSON.stringify(a.snapshot) === JSON.stringify(b.snapshot) : a === b
  })
}

export function sameReefFriend(source: ReefSource, drawing: SavedPracticeSession) {
  return sameReefDrawing(source, reefSource(drawing))
}

/** `dropping`: the one postcard a grown-up's Remove postcard for good takes out of the reef (I1). */
function writeScene(slots: ReefSlots, isCurrent: OperationGuard, paper?: ReefPaper, request?: string, dropping?: string) {
  return writeLocalSettingInQueue(reefSceneKey, serializeReefScene(slots, paper), isCurrent, request ?? null, dropping ?? null)
}

export function sameReefPaper(a?: ReefPaper, b?: ReefPaper) {
  if (!a || !b) return a === b
  const sameCard = (left: ReefPostcard | null, right: ReefPostcard | null) => left?.id === right?.id && left?.checksum === right?.checksum && left?.kind === right?.kind
  return a.recovery.length === b.recovery.length && reefSlotIndexes.every((slot) => sameCard(a.postcards[slot], b.postcards[slot]))
    && a.recovery.every((card, index) => sameCard(card, b.recovery[index]))
}

export const reefSlotLabels = ['First reef place', 'Second reef place'] as const

export function openPostcardSlot(scene: Scene) {
  return !scene.unreadable ? reefSlotIndexes.find((slot) => !scene.slots[slot] && !scene.paper?.postcards[slot]) : undefined
}

export function postcardSlotForSource(scene: Scene, source?: ReefSource) {
  return source && reefSlotIndexes.find((slot) => {
    const friend = scene.slots[slot]
    return friend && !friend.recoveryKey && sameReefDrawing(friend, source)
  })
}

export type PostcardOutsideReef = { slot: ReefSlot; card: ReefPostcard; reason: 'deleted' | 'missing' | 'unreadable' | 'unknown' | 'reef-off' }

/**
 * Every postcard the scene names that the reef can't show with a remove control (#248): Recently Deleted lists these as
 * placeholders. With the reef off, that is every postcard in a reef place. With it on, a drawing's postcard whose drawing is
 * in Recently Deleted (also while its removal for good is unfinished), no longer on this device, or can't be opened. The reef
 * shows a postcard only beside its drawing. No postcard on this device is ever hidden from both screens.
 */
export async function postcardsOutsideReef(scene: Scene, reefOn: boolean, readDrawing: (id: string) => Promise<SavedPracticeSession | null>) {
  if (scene.unreadable) return []
  const found: PostcardOutsideReef[] = []
  for (const slot of reefSlotIndexes) {
    const placed = scene.paper?.postcards[slot]
    if (placed && !reefOn) found.push({ slot, card: placed, reason: 'reef-off' })
    const friend = scene.slots[slot]
    if (!friend?.postcard) continue
    const key = friend.recoveryKey
    if (key) {
      const reason = scene.damagedRecovery?.includes(key) ? 'unreadable' : scene.unknownRecovery?.includes(key) ? 'unknown'
        : scene.orphanedRecovery?.includes(key) ? 'missing' : 'deleted'
      found.push({ slot, card: friend.postcard, reason })
    }
    else if (!reefOn) found.push({ slot, card: friend.postcard, reason: 'reef-off' })
    else {
      const drawing = await readReefFriend(friend, readDrawing).catch(() => 'unreadable' as const)
      if (drawing === null) found.push({ slot, card: friend.postcard, reason: 'missing' })
      // A damaged record or an archive TraceBuddy can't tell apart: the drawing can't be shown, so neither can its postcard.
      else if (drawing === 'ambiguous' || drawing === 'unreadable') found.push({ slot, card: friend.postcard, reason: 'unreadable' })
    }
  }
  return found
}

/**
 * What this device holds in the reef folder, whatever this build's flags (#248), for Grown-ups' backup note: 'pictures', 'files'
 * (anything besides PNGs, or a scene this build can't read) or false. It reads only the reef folder. Opening Grown-ups never
 * reconciles or writes.
 */
export function hasStoredPostcards() {
  return reefFilesOnDevice()
}

/** What the reef folder holds, for Recently Deleted's leftover files (#248). Read only. */
export function readReefFolder(): Promise<ReefFolder> {
  return previousWorkStorage.queuePreviousWorkWrite(readReefFolderInQueue).catch(() => ({ state: 'unknown' as const }))
}

/** Remove leftover files: a grown-up's removal of exactly the entries listed (#248). */
export function removeReefLeftovers(listed: readonly string[], isCurrent: OperationGuard) {
  return previousWorkStorage.queuePreviousWorkWrite(async () => isCurrent() && removeReefLeftoversInQueue(listed, isCurrent))
}

/** All postcard moves and the displaced art's recovery entry are one scene publication. */
export function changeReefPostcard(
  expected: Scene, slot: ReefSlot, action:
    | { kind: 'keep'; postcard: ReefPostcard; source?: ReefSource }
    | { kind: 'restore'; id: string }
    | { kind: 'remove'; id: string }
    | { kind: 'erase'; id: string }
    | { kind: 'detach'; id: string },
  isCurrent: OperationGuard,
) {
  return previousWorkStorage.queuePreviousWorkWrite(async () => {
    if (!isCurrent() || expected.unreadable) return false
    // The same reconciled view the screen showed: this save stores it, with the change (#248).
    const scene = await readSceneInQueue()
    if (scene.unreadable || !sameReefSlots(scene.slots, expected.slots) || !sameReefPaper(scene.paper, expected.paper)) return false
    const paper = scene.paper ?? emptyReefPaper
    const slots: [ReefFriend | null, ReefFriend | null] = [...scene.slots]
    // Remove postcard for good: the scene stops naming it first, then exactly its own files go (#248).
    // It has succeeded only once no readable source names it (I1).
    const removeForGood = async (id: string, written: Promise<boolean>) => {
      if (!await written) return false
      return removePostcardFilesInQueue(id)
    }
    if (action.kind === 'detach') {
      // A postcard the reef can't offer for removal (#248): its drawing is in Recently Deleted or gone, or the reef is off.
      // Only the postcard goes. A drawing's reef place and recovery stay as they are.
      const friend = slots[slot]
      if (friend?.postcard?.id === action.id) {
        const rest: ReefFriend = { ...friend }
        delete rest.postcard
        slots[slot] = rest
        return removeForGood(action.id, writeScene(slots, isCurrent, paper, undefined, action.id))
      }
      if (paper.postcards[slot]?.id !== action.id) return false
      const postcards: [ReefPostcard | null, ReefPostcard | null] = [...paper.postcards]
      postcards[slot] = null
      return removeForGood(action.id, writeScene(slots, isCurrent, { ...paper, postcards }, undefined, action.id))
    }
    if (action.kind === 'erase') {
      if (!paper.recovery.some(({ id }) => id === action.id)) return false
      return removeForGood(action.id, writeScene(slots, isCurrent, { ...paper, recovery: paper.recovery.filter(({ id }) => id !== action.id) }, undefined, action.id))
    }
    if (action.kind === 'remove') {
      if (paper.postcards[slot]?.id !== action.id && slots[slot]?.postcard?.id !== action.id) return false
      slots[slot] = null
      // Either kind of postcard goes to Recently Deleted. A drawing's stays in My drawings (#248, invariant A).
      return writeScene(slots, isCurrent, keepPostcards(scene.slots, slots, replacePostcard(paper, slot, null)))
    }
    if (action.kind === 'restore') {
      const card = paper.recovery.find(({ id }) => id === action.id)
      if (!card) return false
      slots[slot] = null
      // A drawing's postcard in that place goes to Recently Deleted too (invariant A).
      return writeScene(slots, isCurrent, keepPostcards(scene.slots, slots, replacePostcard(paper, slot, card)))
    }
    const card = readPostcard(action.postcard)
    if ([...paper.postcards, ...paper.recovery, ...slots.map((friend) => friend?.postcard)].some((other) => other?.id === card.id)) return false
    if (action.source) {
      const saved = await previousWorkStorage.readSessionInQueue(action.source.sessionId)
      const current = saved && reefSource(saved)
      if (!current || !matchesReefSource(current, action.source)) return false
      const existing = postcardSlotForSource(scene, current)
      if (existing !== undefined && existing !== slot) return false
      slots[slot] = { ...current, postcard: card }
    } else {
      slots[slot] = null
    }
    // Whatever postcard held the place, standalone or beside a drawing, goes to Recently Deleted (invariant A).
    return writeScene(slots, isCurrent, keepPostcards(scene.slots, slots, replacePostcard(paper, slot, action.source ? null : card)), card.id)
  })
}

/**
 * The source check, destination check and single scene write share the library queue with Clear all. Invariant B (#248): a
 * place holding any postcard, standalone or beside a drawing, shown or hidden, is replaced only with a grown-up's approval,
 * and that postcard goes to Recently Deleted. Updating a drawing keeps its own postcard beside it.
 */
export function saveReefSlot(
  slot: ReefSlot, expected: ReefSlots, drawing: SavedPracticeSession, snapshot: ReefSnapshot, isCurrent: OperationGuard, hydrated = expected, expectedPaper?: ReefPaper, adultSwap = false,
) {
  return previousWorkStorage.queuePreviousWorkWrite(async () => {
    if (!isCurrent()) return false
    const saved = await previousWorkStorage.readSessionInQueue(drawing.sessionId)
    if (!saved || drawingSignature(saved) !== drawingSignature(drawing)) return false
    const stored = await readSceneInQueue()
    const { slots, paper } = stored
    const source = reefSource(saved)
    const other = slots[1 - slot]
    const old = slots[slot]
    const own = old?.postcard && !old.recoveryKey && !old.removing && sameReefDrawing(old, source) ? old.postcard : undefined
    if (keptReef(stored) || !sameReefPaper(paper, expectedPaper) || (slotPostcard(stored, slot) && !own && !adultSwap) || !sameReefSlots(slots, expected) || (other && !other.recoveryKey && sameReefDrawing(other, source))) return false
    const friend = { ...source, snapshot: readReefSnapshot(snapshot), ...(own && { postcard: own }) }
    const next = slot === 0 ? [friend, hydrated[1]] as const : [hydrated[0], friend] as const
    return writeScene(next, isCurrent, keepPostcards(slots, next, paper?.postcards[slot] ? replacePostcard(paper, slot, null) : paper))
  })
}

/**
 * Acknowledge the displayed change once (#248). A visit never writes the scene: the notices are held for this run and saved
 * with the next reef save. This never changes the approved appearance.
 */
export function saveReefNotices(expected: ReefSlots, next: ReefSlots, isCurrent: OperationGuard) {
  return previousWorkStorage.queuePreviousWorkWrite(async () => {
    if (!isCurrent()) return false
    const scene = await readSceneInQueue()
    if (keptReef(scene) || scene.unreadable || !sameReefSlots(scene.slots, expected)) return false
    heldNotices.clear()
    for (const friend of next) if (friend?.noticed !== undefined) heldNotices.set(noticeKey(friend), friend.noticed)
    return true
  }).catch((error: unknown) => {
    if (!isRecordReadError(error)) throw error
    return false
  })
}

/**
 * Keep the old one: the child's own choice, so this run's held notices are saved with the scene now and the change isn't
 * offered again after a relaunch (#248). Nothing else about the reef changes.
 */
export function saveHeldReefNotices(expected: Scene, isCurrent: OperationGuard) {
  return previousWorkStorage.queuePreviousWorkWrite(async () => {
    if (!isCurrent() || expected.unreadable) return false
    const scene = await readSceneInQueue()
    if (keptReef(scene) || scene.unreadable || !sameReefSlots(scene.slots, expected.slots) || !sameReefPaper(scene.paper, expected.paper)) return false
    return writeScene(scene.slots, isCurrent, scene.paper)
  }).catch(() => false)
}
