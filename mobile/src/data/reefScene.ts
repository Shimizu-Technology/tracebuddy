import type { OperationGuard } from '../../practiceOperations'
import type { SavedPracticeSession } from '../../practiceStorageModel'
import { finishPostcardCleanupInQueue, postcardFilesLeftInQueue, previousWorkStorage, readLocalSetting, readLocalSettingInQueue, writeLocalSettingInQueue } from './nativeStorage'
import type { PostcardCleanup } from './nativeStorage'
import { drawingSignature, isRecordReadError } from './previousWork'
import { emptySlots, matchesReefSource, parseScene, reefSlotIndexes, resolveReefArchive, sameReefDrawing, serializeReefScene, sourceForReefDrawing } from './reefSceneRecord'
import type { ReefFriend, ReefSlot, ReefSlots, ReefSource, Scene } from './reefSceneRecord'
import { emptyReefPaper, readPostcard, replacePostcard } from './reefPostcardRecord'
import type { ReefPaper, ReefPostcard } from './reefPostcardRecord'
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
        await previousWorkStorage.reconcileReefInQueue()
        return parseScene(await readLocalSettingInQueue(reefSceneKey))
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
      && a.recoveryDate === b.recoveryDate && a.removing === b.removing
      && a.postcard?.id === b.postcard?.id && a.postcard?.checksum === b.postcard?.checksum
      && JSON.stringify(a.snapshot) === JSON.stringify(b.snapshot) : a === b
  })
}

export function sameReefFriend(source: ReefSource, drawing: SavedPracticeSession) {
  return sameReefDrawing(source, reefSource(drawing))
}

function writeScene(slots: ReefSlots, isCurrent: OperationGuard, paper?: ReefPaper, request?: string) {
  return writeLocalSettingInQueue(reefSceneKey, serializeReefScene(slots, paper), isCurrent, request)
}

export function sameReefPaper(a?: ReefPaper, b?: ReefPaper) {
  if (!a || !b) return a === b
  const sameCard = (left: ReefPostcard | null, right: ReefPostcard | null) => left?.id === right?.id && left?.checksum === right?.checksum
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

export type PostcardOutsideReef = { slot: ReefSlot; card: ReefPostcard; reason: 'deleted' | 'missing' | 'unreadable' | 'reef-off' }

/**
 * Every postcard the scene names that the reef can't show with a remove control (#248): Recently Deleted lists these as
 * placeholders. With the reef off, that is every postcard in a reef place. With it on, a drawing's postcard whose drawing is
 * in Recently Deleted, no longer on this device, or can't be opened. The reef shows a postcard only beside its drawing.
 */
export async function postcardsOutsideReef(scene: Scene, reefOn: boolean, readDrawing: (id: string) => Promise<SavedPracticeSession | null>) {
  if (scene.unreadable) return []
  const found: PostcardOutsideReef[] = []
  for (const slot of reefSlotIndexes) {
    const placed = scene.paper?.postcards[slot]
    if (placed && !reefOn) found.push({ slot, card: placed, reason: 'reef-off' })
    const friend = scene.slots[slot]
    if (!friend?.postcard || friend.removing) continue
    if (friend.recoveryKey) found.push({ slot, card: friend.postcard, reason: 'deleted' })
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
 * Whether this device holds reef postcards, whatever this build's flags (#248). That is what's on disk: postcards the scene
 * names, a newer scene, and any postcard file still in the folder, including one cleanup hasn't removed yet and one behind
 * a scene that can't be read. Grown-ups uses this for the backup note.
 */
export async function hasStoredPostcards() {
  const scene = await readReefScene()
  if (scene.newer) return true
  if (!scene.unreadable && [...scene.paper?.postcards ?? [], ...scene.paper?.recovery ?? [],
    ...scene.slots.map((friend) => friend?.postcard)].some(Boolean)) return true
  return await previousWorkStorage.queuePreviousWorkWrite(postcardFilesLeftInQueue).catch(() => 'pending' as const) !== 'removed'
}

/** 'removed' only once no postcard file the scene stopped naming is left on the device (#248). */
export function finishPostcardCleanup(): Promise<PostcardCleanup> {
  return previousWorkStorage.queuePreviousWorkWrite(finishPostcardCleanupInQueue).catch(() => 'pending' as const)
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
    const scene = parseScene(await readLocalSettingInQueue(reefSceneKey))
    if (scene.unreadable || !sameReefSlots(scene.slots, expected.slots) || !sameReefPaper(scene.paper, expected.paper)) return false
    const paper = scene.paper ?? emptyReefPaper
    const slots: [ReefFriend | null, ReefFriend | null] = [...scene.slots]
    if (action.kind === 'detach') {
      // A postcard the reef can't offer for removal (#248): its drawing is in Recently Deleted or gone, or the reef is off.
      // Only the postcard goes. A drawing's reef place and recovery stay as they are.
      const friend = slots[slot]
      if (friend?.postcard?.id === action.id && !friend.removing) {
        const rest: ReefFriend = { ...friend }
        delete rest.postcard
        slots[slot] = rest
        return writeScene(slots, isCurrent, paper)
      }
      if (paper.postcards[slot]?.id !== action.id) return false
      const postcards: [ReefPostcard | null, ReefPostcard | null] = [...paper.postcards]
      postcards[slot] = null
      return writeScene(slots, isCurrent, { ...paper, postcards })
    }
    if (action.kind === 'erase') {
      if (!paper.recovery.some(({ id }) => id === action.id)) return false
      return writeScene(slots, isCurrent, { ...paper, recovery: paper.recovery.filter(({ id }) => id !== action.id) })
    }
    if (action.kind === 'remove') {
      if (paper.postcards[slot]?.id !== action.id && slots[slot]?.postcard?.id !== action.id) return false
      slots[slot] = null
      return writeScene(slots, isCurrent, replacePostcard(paper, slot, null))
    }
    if (action.kind === 'restore') {
      const card = paper.recovery.find(({ id }) => id === action.id)
      if (!card) return false
      slots[slot] = null
      return writeScene(slots, isCurrent, replacePostcard(paper, slot, card))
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
    return writeScene(slots, isCurrent, replacePostcard(paper, slot, action.source ? null : card), card.id)
  })
}

/** The source check, destination check and single scene write share the library queue with Clear all. */
export function saveReefSlot(
  slot: ReefSlot, expected: ReefSlots, drawing: SavedPracticeSession, snapshot: ReefSnapshot, isCurrent: OperationGuard, hydrated = expected, expectedPaper?: ReefPaper, adultSwap = false,
) {
  return previousWorkStorage.queuePreviousWorkWrite(async () => {
    if (!isCurrent()) return false
    const saved = await previousWorkStorage.readSessionInQueue(drawing.sessionId)
    if (!saved || drawingSignature(saved) !== drawingSignature(drawing)) return false
    const { slots, newer, paper } = parseScene(await readLocalSettingInQueue(reefSceneKey))
    const source = reefSource(saved)
    const other = slots[1 - slot]
    if (newer || !sameReefPaper(paper, expectedPaper) || (paper?.postcards[slot] && !adultSwap) || !sameReefSlots(slots, expected) || (other && !other.recoveryKey && sameReefDrawing(other, source))) return false
    const friend = { ...source, snapshot: readReefSnapshot(snapshot) }
    return writeScene(slot === 0 ? [friend, hydrated[1]] : [hydrated[0], friend], isCurrent, paper?.postcards[slot] ? replacePostcard(paper, slot, null) : paper)
  })
}

/** Acknowledge the displayed change once, across visits. This never changes the approved appearance. */
export function saveReefNotices(expected: ReefSlots, next: ReefSlots, isCurrent: OperationGuard) {
  return previousWorkStorage.queuePreviousWorkWrite(async () => {
    if (!isCurrent()) return false
    const { slots, newer, paper } = parseScene(await readLocalSettingInQueue(reefSceneKey))
    return !newer && sameReefSlots(slots, expected) && writeScene(next, isCurrent, paper)
  }).catch((error: unknown) => {
    if (!isRecordReadError(error)) throw error
    return false
  })
}
