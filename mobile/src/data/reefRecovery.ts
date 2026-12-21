import type { SavedPracticeSession } from '../../practiceStorageModel'
import { recentlyDeletedPrefix } from './libraryReplay'
import { matchesReefSource, parseScene, reefSlotIndexes, resolveReefArchive, sameReefDrawing, serializeReefScene, sourceForReefDrawing } from './reefSceneRecord'
import type { ReefFriend, ReefSource } from './reefSceneRecord'
import { reefSceneKey } from './storageKeys'

type RecoveryItem = { key: string; session?: SavedPracticeSession }
type ReefRecoveryStorage = {
  getItem: (key: string) => Promise<string | null>
  setItem: (key: string, value: string) => Promise<void>
}

/** Called inside the library queue, at the durable Recently Deleted boundaries. */
export function createReefRecovery(
  storage: ReefRecoveryStorage,
  signature: (session: SavedPracticeSession) => string,
  readDrawing: (id: string) => Promise<SavedPracticeSession | null>,
  listIds: () => Promise<string[]>,
) {
  const identify = (drawing: SavedPracticeSession, id = drawing.sessionId) => sourceForReefDrawing(drawing, id, signature)
  const sameKey = (a: string, b: string) => a.replace(/\.again\.json$/, '.json') === b.replace(/\.again\.json$/, '.json')
  const keyFor = (source: ReefSource) => `${recentlyDeletedPrefix}${source.revision}.json`

  async function belongsTo(source: ReefSource, drawing: SavedPracticeSession, purging: boolean) {
    if (source.sessionId === drawing.sessionId) {
      if (source.sessionId.startsWith('lesson:')) return source.createdAt === drawing.createdAt
      return !purging || matchesReefSource(source, identify(drawing))
    }
    if (!source.sessionId.startsWith('lesson:') || !sameReefDrawing(source, drawing)) return false
    if ((await readDrawing(source.sessionId))?.createdAt === source.createdAt) return false
    const archive = await resolveReefArchive(source, await listIds(), readDrawing, identify)
    if (archive && archive !== 'ambiguous' && archive.sessionId === drawing.sessionId) return true
    // Before this version, a deleted archive could leave its snapshot under the old lesson slot's ID.
    if (!purging) return false
    if (!archive) return true
    const deletedWasSent = matchesReefSource(source, identify(drawing, source.sessionId))
    const otherWasSent = archive !== 'ambiguous' && matchesReefSource(source, identify(archive, source.sessionId))
    return deletedWasSent && !otherWasSent
  }

  async function changeSlot(update: (friend: ReefFriend, other: ReefFriend | null) => Promise<ReefFriend | null>) {
    const raw = await storage.getItem(reefSceneKey)
    if (raw === null) return
    const { slots } = parseScene(raw)
    const next: [ReefFriend | null, ReefFriend | null] = [...slots]
    for (const slot of reefSlotIndexes) {
      const friend = slots[slot]
      if (friend) next[slot] = await update(friend, next[1 - slot])
    }
    if (next[0] === slots[0] && next[1] === slots[1]) return
    await storage.setItem(reefSceneKey, serializeReefScene(next))
    return () => storage.setItem(reefSceneKey, raw)
  }

  function restoredFriend(friend: ReefFriend, other: ReefFriend | null, drawing: SavedPracticeSession) {
    const { sessionId, createdAt, updatedAt, revision, snapshot } = friend
    const active = { sessionId, createdAt, updatedAt, revision, snapshot }
    if (other && !other.recoveryKey && sameReefDrawing(other, drawing)) return null
    const source = identify(drawing)
    if (sessionId === source.sessionId) return { ...active, noticed: source.revision }
    // A recovered copy has a new ID and edit time. A v1 reference can follow only if its sent drawing still matches.
    if (snapshot || matchesReefSource(active, identify({ ...drawing, updatedAt }, sessionId))) return { ...source, snapshot }
    return { ...active, noticed: identify(drawing, sessionId).revision }
  }

  return {
    async hide(item: { key: string; session: SavedPracticeSession }) {
      await changeSlot(async (friend) => friend.recoveryKey || !await belongsTo(friend, item.session, false)
        ? friend : { ...friend, noticed: undefined, recoveryKey: item.key })
    },
    async restore(key: string, drawing: SavedPracticeSession) {
      await changeSlot(async (friend, other) => {
        if (!friend.recoveryKey || !sameKey(friend.recoveryKey, key)) return friend
        return restoredFriend(friend, other, drawing)
      })
    },
    /** An older build may return or remove the drawing without touching its hidden reef slot. */
    async reconcile(readRecoveryKeys: () => Promise<string[]>, readDrawings: () => Promise<SavedPracticeSession[]>) {
      let keys: string[] | undefined
      let gallery: SavedPracticeSession[] | undefined
      await changeSlot(async (friend, other) => {
        const key = friend.recoveryKey
        if (!key) return friend
        keys ??= await readRecoveryKeys()
        if (keys.some((kept) => sameKey(kept, key))) return friend

        gallery ??= await readDrawings()
        const candidates = gallery.filter((drawing) => drawing.createdAt === friend.createdAt && sameReefDrawing(friend, drawing))
        if (!candidates.length) return null
        const restored = candidates.filter((drawing) =>
          sameKey(keyFor(identify(drawing)), key)
          || (drawing.sessionId !== friend.sessionId
            && (sameKey(keyFor(identify(drawing, friend.sessionId)), key)
              || sameKey(keyFor(identify({ ...drawing, updatedAt: friend.updatedAt }, friend.sessionId)), key))))
        return restored.length === 1 ? restoredFriend(friend, other, restored[0]) : friend
      })
    },
    async purge(item: RecoveryItem) {
      return changeSlot(async (friend) => {
        if (friend.recoveryKey) return sameKey(friend.recoveryKey, item.key) ? null : friend
        return item.session && await belongsTo(friend, item.session, true) ? null : friend
      })
    },
  }
}
