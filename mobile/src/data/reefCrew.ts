import type { OperationGuard } from '../../practiceOperations'
import type { SavedPracticeSession } from '../../practiceStorageModel'
import { currentLocalWork } from './localClearAdmission'
import { previousWorkStorage, queueSettingsOperation, readLocalSettingInQueue, readStoredReefInQueue, writeLocalSettingInQueue } from './nativeStorage'
import { libraryClearCount } from './previousWork'
import { parseScene, reefSlotIndexes, resolveReefArchive, sameReefDrawing, slotPostcard } from './reefSceneRecord'
import type { Scene } from './reefSceneRecord'
import { reefCrewKey } from './storageKeys'

export type ReefCrewMember = Pick<SavedPracticeSession, 'sessionId' | 'createdAt'>
type ReefCrew = { state: 'legacy' | 'ready' | 'damaged' | 'newer'; members: ReefCrewMember[] }
type CrewChange = { kind: 'joined' | 'left' | 'unchanged'; members: ReefCrewMember[] } | { kind: 'unavailable' }

const reference = ({ sessionId, createdAt }: ReefCrewMember): ReefCrewMember => ({ sessionId, createdAt })

export function sameCrewDrawing(a: ReefCrewMember, b: ReefCrewMember) {
  return a.createdAt === b.createdAt && sameReefDrawing(a, b)
}

function parseCrew(raw: string | null): ReefCrew {
  if (raw === null) return { state: 'legacy', members: [] }
  const damaged: ReefCrew = { state: 'damaged', members: [] }
  let record: { version?: unknown; members?: unknown } | null
  try { record = JSON.parse(raw) } catch { return damaged }
  if (typeof record?.version === 'number' && record.version > 1) return { state: 'newer', members: [] }
  if (record?.version !== 1 || Object.keys(record).length !== 2 || !Array.isArray(record.members)) return damaged
  const members: ReefCrewMember[] = []
  const seen = new Set<string>()
  for (const member of record.members) {
    if (!member || typeof member.sessionId !== 'string' || !member.sessionId
      || typeof member.createdAt !== 'string' || !member.createdAt || Object.keys(member).length !== 2) return damaged
    const key = reefCrewId(member)
    if (seen.has(key)) return damaged
    seen.add(key)
    members.push(reference(member))
  }
  return { state: 'ready', members }
}

export const reefCrewId = ({ sessionId, createdAt }: ReefCrewMember) => JSON.stringify([sessionId, createdAt])

function legacyMembers(scene: Scene, includeDeleted: boolean) {
  // Legacy places did not store join times. Use place order for those two friends.
  const members: ReefCrewMember[] = []
  for (const slot of reefSlotIndexes) {
    const friend = scene.slots[slot]
    if (!friend || friend.removing || (!includeDeleted && friend.recoveryKey) || slotPostcard(scene, slot)) continue
    // Some old records kept a hidden place beside a live place for the same drawing.
    if (!members.some((member) => sameCrewDrawing(member, friend))) members.push(reference(friend))
  }
  return members
}

async function readCrewInQueue(scene?: Scene, includeDeleted = false): Promise<ReefCrew> {
  const crew = parseCrew(await readLocalSettingInQueue(reefCrewKey))
  if (crew.state !== 'legacy') return crew
  const legacy = scene ?? parseScene((await readStoredReefInQueue()).record)
  return { state: 'legacy', members: legacyMembers(legacy, includeDeleted) }
}

export function readReefCrew(scene?: Scene) {
  return queueSettingsOperation(() => readCrewInQueue(scene))
}

function writeCrew(members: ReefCrewMember[], isCurrent: OperationGuard) {
  return writeLocalSettingInQueue(reefCrewKey, JSON.stringify({ version: 1, members }), isCurrent)
}

/** A paper save must keep the old friends before it can use a legacy screen drawing's place. */
export async function carryReefCrewInQueue(scene: Scene, isCurrent: OperationGuard) {
  const crew = await readCrewInQueue(scene, true)
  if (crew.state === 'newer') return false
  return crew.state !== 'legacy' || await writeCrew(crew.members, isCurrent)
}

function changeCrew(member: ReefCrewMember, hasMarks: ((drawing: SavedPracticeSession) => boolean) | undefined, isCurrent: OperationGuard) {
  const clear = libraryClearCount()
  const local = currentLocalWork()
  const current = () => isCurrent() && local() && clear === libraryClearCount()
  return previousWorkStorage.queuePreviousWorkWrite(async (): Promise<CrewChange> => {
    if (!current()) return { kind: 'unavailable' }
    const { state, members } = await readCrewInQueue(undefined, true)
    if (state === 'newer' || !current()) return { kind: 'unavailable' }
    const existing = members.find((other) => sameCrewDrawing(other, member))
    if (hasMarks) {
      const drawing = await previousWorkStorage.readSessionInQueue(member.sessionId)
      if (!drawing || !sameCrewDrawing(member, drawing) || !hasMarks(drawing) || !current()) return { kind: 'unavailable' }
    }
    let next = members
    let kind: 'joined' | 'left' | 'unchanged' = 'unchanged'
    if (hasMarks && !existing) {
      next = [...members, reference(member)]
      kind = 'joined'
    } else if (!hasMarks && existing) {
      next = members.filter((other) => other !== existing)
      kind = 'left'
    }
    if ((state !== 'ready' || next.length !== members.length) && !await writeCrew(next, current)) return { kind: 'unavailable' }
    return { kind, members: next }
  })
}

export function joinReefCrew(member: ReefCrewMember, hasMarks: (drawing: SavedPracticeSession) => boolean, isCurrent: OperationGuard) {
  return changeCrew(member, hasMarks, isCurrent)
}

export function leaveReefCrew(member: ReefCrewMember, isCurrent: OperationGuard) {
  return changeCrew(member, undefined, isCurrent)
}

/** Each drawing can appear while the other drawings are still opening. */
export function visitReefCrew(members: ReefCrewMember[], isCurrent: OperationGuard, show: (member: ReefCrewMember, drawing: SavedPracticeSession) => void) {
  return previousWorkStorage.withDrawingReads(async (read, list) => {
    let ids: Promise<string[]> | undefined
    await Promise.all(members.map(async (member) => {
      if (!isCurrent()) return
      const drawing = await (async () => {
        const live = await read(member.sessionId)
        if (live?.createdAt === member.createdAt) return live
        if (!member.sessionId.startsWith('lesson:')) return null
        return resolveReefArchive(member, await (ids ??= list()), read)
      })().catch(() => null)
      if (drawing && drawing !== 'ambiguous' && isCurrent()) show(member, drawing)
    }))
  })
}
