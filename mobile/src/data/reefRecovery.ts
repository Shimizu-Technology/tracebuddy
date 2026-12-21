import type { SavedPracticeSession } from '../../practiceStorageModel'
import { lessonArchiveParts } from './lessonAttempts'
import { recentlyDeletedPrefix } from './libraryReplay'
import { matchesReefSource, parseScene, reefSlotIndexes, resolveReefArchive, sameReefDrawing, serializeReefScene, sourceForReefDrawing } from './reefSceneRecord'
import type { ReefFriend, ReefSource } from './reefSceneRecord'
import { reefSceneKey } from './storageKeys'

type RecoveryItem = { key: string; session: SavedPracticeSession }
type ReefRecoveryStorage = {
  getItem: (key: string) => Promise<string | null>
  setItem: (key: string, value: string) => Promise<void>
  sweep?: () => Promise<void>
}

/** Manages hidden reef slots and their recovery keys inside the library queue. */
export function createReefRecovery(
  storage: ReefRecoveryStorage,
  signature: (session: SavedPracticeSession) => string,
  readDrawing: (id: string, strict?: boolean) => Promise<SavedPracticeSession | null>,
  listIds: () => Promise<string[]>,
) {
  const identify = (drawing: SavedPracticeSession, id = drawing.sessionId) => sourceForReefDrawing(drawing, id, signature)
  const sameKey = (a: string, b: string) => a.replace(/\.again\.json$/, '.json') === b.replace(/\.again\.json$/, '.json')
  const keyFor = (source: ReefSource) => `${recentlyDeletedPrefix}${source.revision}.json`
  const sameAttempt = (source: ReefSource, drawing: SavedPracticeSession) =>
    drawing.createdAt === source.createdAt && sameReefDrawing(source, drawing)
  const readStrict = (id: string) => readDrawing(id, true)

  async function liveDrawingMatches(source: ReefSource, id = source.sessionId) {
    const live = await readStrict(id)
    return live !== null && sameAttempt(source, live)
  }

  async function activeLessonMatches(source: ReefSource) {
    const parts = lessonArchiveParts(source.sessionId)
    return parts !== undefined && await liveDrawingMatches(source, `lesson:${parts.lesson.id}`)
  }

  async function belongsToLiveDrawing(source: ReefSource, drawing: SavedPracticeSession) {
    if (source.sessionId === drawing.sessionId) {
      return !source.sessionId.startsWith('lesson:') || source.createdAt === drawing.createdAt
    }
    if (!source.sessionId.startsWith('lesson:') || !sameReefDrawing(source, drawing)) return false
    if ((await readDrawing(source.sessionId))?.createdAt === source.createdAt) return false
    const archive = await resolveReefArchive(source, await listIds(), readDrawing, identify)
    return archive !== null && archive !== 'ambiguous' && archive.sessionId === drawing.sessionId
  }

  async function belongsToRemovedDrawing(source: ReefSource, drawing: SavedPracticeSession, otherCouldOwn: boolean) {
    const sentRevision = matchesReefSource(source, identify(drawing, source.sessionId))
    if (source.sessionId === drawing.sessionId && sentRevision) return true

    if (await liveDrawingMatches(source)) return false

    if (!source.sessionId.startsWith('lesson:')) {
      if (otherCouldOwn) return false
      return !await activeLessonMatches(source)
    }

    // The reef may still point at the lesson slot even though the original drawing moved to an archive.
    const archive = await resolveReefArchive(source, await listIds(), readStrict, identify)
    if (!archive) return sentRevision || !otherCouldOwn
    const otherWasSent = archive !== 'ambiguous' && matchesReefSource(source, identify(archive, source.sessionId))
    return sentRevision && !otherWasSent
  }

  async function hasLiveOwner(source: ReefSource) {
    if (await liveDrawingMatches(source)) return true
    if (!source.sessionId.startsWith('lesson:')) return activeLessonMatches(source)
    return await resolveReefArchive(source, await listIds(), readStrict, identify) !== null
  }

  async function changeSlot(update: (friend: ReefFriend, other: ReefFriend | null) => Promise<ReefFriend | null>) {
    const raw = await storage.getItem(reefSceneKey)
    if (raw === null) return
    const { slots, paper } = parseScene(raw)
    const next: [ReefFriend | null, ReefFriend | null] = [...slots]
    for (const slot of reefSlotIndexes) {
      const friend = slots[slot]
      if (friend) next[slot] = await update(friend, next[1 - slot])
    }
    if (next[0] === slots[0] && next[1] === slots[1]) return
    await storage.setItem(reefSceneKey, serializeReefScene(next, paper))
    return () => storage.setItem(reefSceneKey, raw)
  }

  function restoredFriend(friend: ReefFriend, other: ReefFriend | null, drawing: SavedPracticeSession) {
    const { sessionId, createdAt, updatedAt, revision, snapshot, postcard } = friend
    const active = { sessionId, createdAt, updatedAt, revision, snapshot, postcard }
    if (other && !other.recoveryKey && sameReefDrawing(other, drawing)) return null
    const source = identify(drawing)
    if (sessionId === source.sessionId) return { ...active, noticed: source.revision }
    // A recovered copy has a new ID and edit time. A v1 reference can follow only if its sent drawing still matches.
    if (snapshot || postcard || matchesReefSource(active, identify({ ...drawing, updatedAt }, sessionId))) return { ...source, snapshot, postcard }
    return { ...active, noticed: identify(drawing, sessionId).revision }
  }

  async function sweep() { await storage.sweep?.() }

  return {
    sweep,
    async hide(item: RecoveryItem) {
      await changeSlot(async (friend) => friend.recoveryKey || !await belongsToLiveDrawing(friend, item.session)
        ? friend : { ...friend, noticed: undefined, recoveryKey: item.key })
    },
    async restore(key: string, drawing: SavedPracticeSession) {
      await changeSlot(async (friend, other) => {
        if (!friend.recoveryKey || !sameKey(friend.recoveryKey, key)) return friend
        return restoredFriend(friend, other, drawing)
      })
      await sweep()
    },
    /** An older build may return or remove the drawing without touching its hidden reef slot. */
    async reconcile(readRecoveryItems: () => Promise<RecoveryItem[]>, readDrawings: () => Promise<SavedPracticeSession[]>) {
      let kept: RecoveryItem[] | undefined
      let gallery: SavedPracticeSession[] | undefined
      let edited = false
      await changeSlot(async (friend, other) => {
        const key = friend.recoveryKey
        if (!key) return friend
        kept ??= await readRecoveryItems()
        if (kept.some((item) => sameKey(item.key, key))) return friend

        // A drawing edited and deleted again on an older build gets a different recovery key.
        const matchesDrawing = (drawing: SavedPracticeSession) => sameAttempt(friend, drawing)
        const deletedAgain = kept.filter(({ session }) => matchesDrawing(session))
        if (deletedAgain.length === 1) return { ...friend, recoveryKey: deletedAgain[0].key }
        if (deletedAgain.length > 1) return friend

        gallery ??= await readDrawings()
        const candidates = gallery.filter(matchesDrawing)
        if (!candidates.length) return null
        const restored = candidates.filter((drawing) =>
          sameKey(keyFor(identify(drawing)), key)
          || (drawing.sessionId !== friend.sessionId
            && (sameKey(keyFor(identify(drawing, friend.sessionId)), key)
              || sameKey(keyFor(identify({ ...drawing, updatedAt: friend.updatedAt }, friend.sessionId)), key))))
        const matches = restored.length ? restored : candidates
        if (matches.length !== 1) return friend
        const drawing = matches[0]
        const active = restoredFriend(friend, other, drawing)
        if (active?.snapshot && !restored.length) {
          edited = true
          return { ...active, noticed: identify(drawing, active.sessionId).revision }
        }
        return active
      })
      await sweep()
      return edited
    },
    async purge(item: RecoveryItem | { key: string; session?: never }, kept: RecoveryItem[], ownershipUncertain: boolean) {
      const otherItems = kept.filter(({ key }) => !sameKey(key, item.key))
      return changeSlot(async (friend) => {
        const key = friend.recoveryKey
        if (key && sameKey(key, item.key)) return null
        if (!item.session || !sameAttempt(friend, item.session)) return friend
        const otherCouldOwn = ownershipUncertain || otherItems.some(({ session }) => sameAttempt(friend, session))
        // Resolve a stale key for this removal only. The same write and undo path handles both key forms.
        if (key) {
          if (otherCouldOwn || otherItems.some((kept) => sameKey(kept.key, key))) return friend
          return await hasLiveOwner(friend).catch(() => true) ? friend : null
        }
        return await belongsToRemovedDrawing(friend, item.session, otherCouldOwn).catch(() => false) ? null : friend
      })
    },
  }
}
