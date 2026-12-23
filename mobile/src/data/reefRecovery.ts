import type { SavedPracticeSession } from '../../practiceStorageModel'
import { lessonArchiveParts } from './lessonAttempts'
import { postcardRemovalPointer } from './reefScenePersistence'
import type { ReefSceneSnapshot } from './reefScenePersistence'
import { keepPostcards, matchesReefSource, parseScene, reefSlotIndexes, resolveReefArchive, sameReefDrawing, serializeReefScene, sourceForReefDrawing } from './reefSceneRecord'
import type { ReefFriend, ReefSource } from './reefSceneRecord'

type RecoveryItem = { key: string; session: SavedPracticeSession; deletedAt: string }
type ReefRecoveryStorage = {
  read: () => Promise<ReefSceneSnapshot>
  write: (value: string, snapshot: ReefSceneSnapshot) => Promise<void>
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

  const read = () => storage.read()

  async function editSlots(raw: string | null, update: (friend: ReefFriend, other: ReefFriend | null) => Promise<ReefFriend | null>) {
    const { slots, paper: stored } = parseScene(raw)
    const next: [ReefFriend | null, ReefFriend | null] = [...slots]
    for (const slot of reefSlotIndexes) {
      const friend = slots[slot]
      if (friend) next[slot] = await update(friend, next[1 - slot])
    }
    // Invariant A (#248): taking a drawing's place away never takes its postcard. It goes to Recently Deleted.
    const paper = keepPostcards(slots, next, stored)
    return { slots: next, previous: slots, changed: next[0] !== slots[0] || next[1] !== slots[1], paper }
  }

  async function changeSlot(snapshot: ReefSceneSnapshot, update: (friend: ReefFriend, other: ReefFriend | null) => Promise<ReefFriend | null>) {
    const { slots, changed, paper } = await editSlots(snapshot.record, update)
    if (changed) await storage.write(serializeReefScene(slots, paper), snapshot)
    return changed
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

  return {
    read,
    async hide(item: RecoveryItem, snapshot: ReefSceneSnapshot) {
      return changeSlot(snapshot, async (friend) => friend.recoveryKey || !await belongsToLiveDrawing(friend, item.session)
        ? friend : { ...friend, noticed: undefined, recoveryKey: item.key, recoveryDate: item.deletedAt })
    },
    async restore({ key, deletedAt }: Pick<RecoveryItem, 'key' | 'deletedAt'>, drawing: SavedPracticeSession, snapshot?: ReefSceneSnapshot) {
      await changeSlot(snapshot ?? await read(), async (friend, other) => {
        if (!friend.recoveryKey || !sameKey(friend.recoveryKey, key)) return friend
        if (friend.removing && friend.removing !== deletedAt) return null
        return restoredFriend(friend, other, drawing)
      })
    },
    /**
     * An older build leaves no evidence that a matching drawing came back through Restore. A recovery copy that can't be read
     * affects only its own slot (#248): that friend stays as it is and its key is returned in `damaged`. While any copy can't
     * be read, it could belong to any hidden friend, so nothing is dropped on a guess.
     *
     * This only reads (#248). It never writes the scene, deletes a file or drops a postcard: it returns the reef as it should
     * be shown, and only a grown-up's or child's own action (save, remove, swap, Clear all) saves it. A tombstone (`removing`,
     * written before its copy was unlinked) is a grown-up's removal of a drawing: once its own copy is gone, its reef place is
     * shown empty, whatever other copies say, and any postcard beside it shows in Recently Deleted. A friend carrying a
     * postcard whose drawing is gone stays, and its key is returned in `orphaned` so Recently Deleted can offer the postcard's
     * removal. A friend whose own copy is missing while another copy can't be read stays as it is, and its key is returned in
     * `unknown`: its drawing may be in that copy.
     */
    async reconcile(
      record: string | null,
      readRecoveryItems: () => Promise<{ items: RecoveryItem[]; unreadableKeys: string[] }>,
      readDrawings: () => Promise<{ drawings: SavedPracticeSession[]; unreadable: boolean }>,
    ) {
      let found: { items: RecoveryItem[]; unreadableKeys: string[] } | undefined
      let gallery: { drawings: SavedPracticeSession[]; unreadable: boolean } | undefined
      const damaged: string[] = []
      const orphaned: string[] = []
      const unknown: string[] = []
      const { slots, paper } = await editSlots(record, async (friend) => {
        const key = friend.recoveryKey
        if (!key) return friend
        found ??= await readRecoveryItems()
        const { items: kept, unreadableKeys } = found
        if (unreadableKeys.some((unreadable) => sameKey(unreadable, key))) {
          damaged.push(key)
          return friend
        }
        if (kept.some((item) => sameKey(item.key, key)
          && (!friend.removing || friend.removing === true || friend.removing === item.deletedAt))) return friend
        if (friend.removing) return null
        if (unreadableKeys.length) {
          unknown.push(key)
          return friend
        }

        const matchesDrawing = (drawing: SavedPracticeSession) => sameAttempt(friend, drawing)
        if (kept.some(({ session }) => matchesDrawing(session))) return friend

        gallery ??= await readDrawings()
        if (gallery.drawings.some(matchesDrawing)) return friend
        // A drawing that can't be read could be this one: its place stays, unknown, and nothing is dropped on a guess.
        if (gallery.unreadable) {
          damaged.push(key)
          return friend
        }
        if (!friend.postcard) return null
        orphaned.push(key)
        return friend
      })
      return { slots, paper, damaged, orphaned, unknown }
    },
    async prepareRemoval(
      snapshot: ReefSceneSnapshot, item: RecoveryItem | { key: string; session?: never; deletedAt?: never }, kept: RecoveryItem[],
      ownershipUncertain: boolean, isCurrent: () => boolean,
    ) {
      const otherItems = kept.filter(({ key }) => !sameKey(key, item.key))
      const removing = (friend: ReefFriend): ReefFriend => ({
        ...friend, recoveryKey: item.key, removing: item.deletedAt ?? friend.recoveryDate ?? true,
      })
      const raw = snapshot.record
      const { slots, previous, paper } = await editSlots(raw, async (friend) => {
        const key = friend.recoveryKey
        if (key && sameKey(key, item.key)) return friend.removing ? friend : removing(friend)
        if (!item.session || !sameAttempt(friend, item.session)) return friend
        const otherCouldOwn = ownershipUncertain || otherItems.some(({ session }) => sameAttempt(friend, session))
        // Resolve a stale key for this removal only. The same write and undo path handles both key forms.
        if (key) {
          if (otherCouldOwn || otherItems.some((kept) => sameKey(kept.key, key))) return friend
          return await hasLiveOwner(friend).catch(() => true) ? friend : removing(friend)
        }
        return await belongsToRemovedDrawing(friend, item.session, otherCouldOwn).catch(() => false) ? removing(friend) : friend
      })
      if (!isCurrent()) return
      const erase = (friend: ReefFriend | null) => friend?.removing && friend.recoveryKey && sameKey(friend.recoveryKey, item.key) ? null : friend
      const remaining = [erase(slots[0]), erase(slots[1])] as const
      const hasIntent = remaining[0] !== slots[0] || remaining[1] !== slots[1]
      // Upgrade an intent saved by #226 before retrying its unlink.
      const intent = hasIntent ? serializeReefScene(slots, paper) : raw
      const written = intent !== null && (intent !== raw || (hasIntent && paper !== undefined && snapshot.setting !== postcardRemovalPointer))
      if (written) await storage.write(intent, snapshot)
      const cancel = () => written && raw !== null ? storage.write(raw, snapshot) : undefined
      return {
        cancel,
        retained() {
          // A retry can resolve an earlier uncertainty, but only for the dated item that stayed.
          const clear = (friend: ReefFriend | null) => friend?.removing && friend.removing === item.deletedAt
            && erase(friend) === null ? { ...friend, removing: undefined } : friend
          const narrowed = [clear(previous[0]), clear(previous[1])] as const
          if (narrowed[0] !== previous[0] || narrowed[1] !== previous[1]) {
            return storage.write(serializeReefScene(narrowed, paper), snapshot)
          }
          return cancel()
        },
        async finish() {
          // The drawing went for good. Its postcard, if any, goes to Recently Deleted: only Remove postcard for good deletes it.
          if (hasIntent) await storage.write(serializeReefScene(remaining, keepPostcards(slots, remaining, paper)), snapshot)
        },
      }
    },
  }
}
