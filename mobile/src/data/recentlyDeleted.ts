// Recently Deleted (#107): the last marks of a drawing that a grown-up deleted or started over, kept on this device until
// a grown-up brings them back or removes everything.
//
// One file holds one drawing, and it is published before the drawing in My drawings is touched. So there is a single rule
// for whatever an interruption leaves: a drawing that is still in My drawings as it was never finished leaving, and one that
// is there exactly as it was kept has already come back. In both cases the copy here goes. Neither can lose the drawing.
import type { SavedPracticeSession } from '../../practiceStorageModel'
import { hasDrawingMarks } from './blankPage'
import { lessonPlace, parseLessonPlace, parseLessonProgress, settleUnfinishedLesson, withRecoveredLesson } from './lessonAttempts'
import type { LessonPlace } from './lessonAttempts'
import { lessonSlotId } from './lessonRestoreReplay'
import { digestReplayPayload, LibraryReplayRepairError, recentlyDeletedPrefix } from './libraryReplay'
import type { LibraryReplayStore } from './libraryReplay'
import { isUnreadableDrawingRecordError } from './previousWorkRecord'
import { learningProgressKey } from './storageKeys'

/** `delete`: from My drawings. `start-over`: the page was cleared to begin again. */
export type DeletedReason = 'delete' | 'start-over'

export type RecentlyDeletedItem = {
  /** Names the item, and nothing else about it. */
  key: string
  session: SavedPracticeSession
  deletedAt: string
  reason: DeletedReason
  /** Of a lesson's active drawing: the step and attempt it was at. */
  place?: LessonPlace
}

type StoredItem = RecentlyDeletedItem & { replaces: readonly string[] }

/**
 * `taken`: another drawing is where this one was, or its lesson has moved on. Both stay as they are.
 * `missing`: it isn't in Recently Deleted any more.
 */
export type RecoverOutcome = 'restored' | 'taken' | 'missing'

const lessonOf = (sessionId: string) => sessionId.startsWith(lessonSlotId('')) ? sessionId.slice(lessonSlotId('').length) : undefined

export function createRecentlyDeleted({ replay, storage, normalize, signature, readCopies, readRecord, writeVerified }: {
  replay: LibraryReplayStore
  storage: { getItem: (key: string) => Promise<string | null>; setItem: (key: string, value: string) => Promise<void> }
  normalize: (value: unknown) => SavedPracticeSession | null
  signature: (session: SavedPracticeSession) => string
  /** Every readable stored version of a drawing. */
  readCopies: (id: string) => Promise<SavedPracticeSession[]>
  readRecord: (id: string) => Promise<SavedPracticeSession | null>
  writeVerified: (session: SavedPracticeSession) => Promise<void>
}) {
  const digest = (session: SavedPracticeSession) => digestReplayPayload(signature(session))
  // False until every item has been checked against My drawings once in this run, and again after anything failed.
  let settled = false
  // Deletes that failed while the app was running: the editor still has those marks, so only the copy here may go.
  const cancelled = new Set<string>()

  /** Undefined for damaged bytes. They stay where they are. */
  function parse(name: string, raw: string | null): StoredItem | undefined {
    try {
      const value = JSON.parse(raw ?? '') as { session?: unknown; deleted?: Partial<StoredItem> & { at?: unknown } }
      const session = normalize(value.session)
      const { at, reason, replaces, place } = value.deleted ?? {}
      if (!session || typeof at !== 'string' || !Number.isFinite(Date.parse(at))) return undefined
      const lesson = place === undefined ? undefined : parseLessonPlace(place) ?? undefined
      return {
        key: name, session, deletedAt: at, reason: reason === 'start-over' ? reason : 'delete',
        replaces: Array.isArray(replaces) ? replaces.filter((item) => typeof item === 'string') : [],
        ...(lesson ? { place: lesson } : {}),
      }
    } catch { return undefined }
  }

  async function readItems() {
    const items: StoredItem[] = []
    let unreadable = 0
    for (const { name, raw } of await replay.listRecentlyDeleted()) {
      const item = parse(name, raw)
      if (item) items.push(item)
      else unreadable += 1
    }
    return { items, unreadable }
  }

  async function remove(key: string) {
    await replay.removeRecentlyDeleted(key)
    cancelled.delete(key)
  }

  /** The drawing is in My drawings exactly as it was kept. Its lesson gets its step back first, then the copy goes. */
  async function finishReturn({ key, session, place }: StoredItem) {
    const lesson = lessonOf(session.sessionId)
    if (lesson !== undefined && place) {
      const raw = await storage.getItem(learningProgressKey)
      const progress = parseLessonProgress(raw)
      const next = withRecoveredLesson(settleUnfinishedLesson(progress, lesson, session), lesson, session, place)
      if (next !== progress) await storage.setItem(learningProgressKey, JSON.stringify(next))
    }
    await remove(key)
  }

  async function settleItem(item: StoredItem) {
    let live: SavedPracticeSession | null
    try { live = await readRecord(item.session.sessionId) } catch (error) {
      if (isUnreadableDrawingRecordError(error)) return // Nothing shows what it is, so both stay.
      throw error
    }
    if (!live) return
    if (signature(live) === signature(item.session)) return finishReturn(item)
    if (!item.replaces.includes(digest(live))) return // Another drawing has the place now.
    // The marks that were on the page are newer than the ones last saved. The page they were on is gone after a relaunch.
    if (!cancelled.has(item.key)) await writeVerified(item.session)
    await finishReturn(item)
  }

  /** Before anything reads the library in this run. `failed` gets each drawing that couldn't be settled yet. */
  async function settle(failed: (error: unknown, item: RecentlyDeletedItem) => void) {
    if (settled) return
    const { items } = await readItems()
    let left = false
    for (const item of items) {
      try { await settleItem(item) } catch (error) {
        left = true
        failed(await replay.isOutOfSpace(JSON.stringify(item.session)).catch(() => false)
          ? new LibraryReplayRepairError('insufficient-space', 'Not enough free storage space to finish', undefined, [item.session.sessionId]) : error, item)
      }
    }
    settled = !left
  }

  /**
   * Keeps `session` here, then runs `replace`, which removes or replaces the stored drawing. `done` says from its result
   * whether it did. When it didn't, or threw while the drawing is still there, the drawing stays and nothing is kept.
   * If the copy can't be kept, `replace` never runs.
   */
  async function keepWhile<T>(session: SavedPracticeSession, reason: DeletedReason, replace: () => Promise<T>, done: (result: T) => boolean): Promise<T> {
    const id = session.sessionId
    const lesson = lessonOf(id)
    const copies = await readCopies(id)
    const replaces = [...new Set(copies.map(digest))]
    const place = lesson === undefined ? undefined
      : lessonPlace(settleUnfinishedLesson(parseLessonProgress(await storage.getItem(learningProgressKey)), lesson, copies[0] ?? session), lesson)
    // Named from the drawing, so trying again after a failure never keeps it twice.
    const key = `${recentlyDeletedPrefix}${digest(session)}.json`
    const value = JSON.stringify({
      version: 1, operationId: 'recently-deleted', label: reason, session,
      deleted: { at: new Date().toISOString(), reason, replaces, ...(place ? { place } : {}) },
    })
    const kept = (await replay.listRecentlyDeleted()).some(({ name }) => name === key)
    // Left by an attempt that failed. While an older version is in My drawings, it has to name that one.
    if (kept && copies.length > 0) await remove(key)
    if (!kept || copies.length > 0) await replay.publishRecentlyDeleted(key, value)
    cancelled.delete(key)
    const item: StoredItem = { key, session, deletedAt: '', reason, replaces }
    const undo = async () => {
      const live = await readRecord(id)
      // Gone or changed: it did leave, whatever was reported.
      if (replaces.length > 0 && (!live || !replaces.includes(digest(live)))) return
      cancelled.add(item.key)
      await remove(item.key)
    }
    try {
      const result = await replace()
      if (!done(result)) await undo().catch(() => { settled = false })
      return result
    } catch (error) {
      await undo().catch(() => { settled = false })
      throw error
    }
  }

  /** The caller has settled this drawing and holds the preferences queue: a lesson's step comes back with it. */
  async function recover(key: string): Promise<RecoverOutcome> {
    const item = (await readItems()).items.find((candidate) => candidate.key === key)
    if (!item) return 'missing'
    const { session, place } = item
    let live: SavedPracticeSession | null
    try { live = await readRecord(session.sessionId) } catch (error) {
      if (isUnreadableDrawingRecordError(error)) return 'taken'
      throw error
    }
    if (!live || signature(live) !== signature(session)) {
      if (live && (hasDrawingMarks(live) || live.paperPhoto)) return 'taken'
      const lesson = lessonOf(session.sessionId)
      if (lesson !== undefined) {
        // Nothing is drawn, but the lesson can still have moved on since.
        const { step } = lessonPlace(parseLessonProgress(await storage.getItem(learningProgressKey)), lesson)
        if (step && step !== place?.step) return 'taken'
      }
      settled = false // If the rest fails, the next read of the library finishes it.
      try { await writeVerified(session) } catch (error) {
        // A write can land and still report a failure. Only what reads back counts.
        const landed = await readRecord(session.sessionId).catch(() => null)
        if (landed && signature(landed) === signature(session)) {
          await finishReturn(item)
          return 'restored'
        }
        if (await replay.isOutOfSpace(JSON.stringify(session)).catch(() => false)) {
          throw new LibraryReplayRepairError('insufficient-space', 'Not enough free storage space to restore a drawing', undefined, [session.sessionId])
        }
        throw error
      }
    }
    settled = false
    await finishReturn(item)
    return 'restored'
  }

  return {
    settle, keepWhile, recover,
    async list(): Promise<{ items: RecentlyDeletedItem[]; unreadable: number }> {
      const { items, unreadable } = await readItems()
      return {
        items: items.map(({ key, session, deletedAt, reason, place }) => ({ key, session, deletedAt, reason, ...(place ? { place } : {}) }))
          .sort((a, b) => Date.parse(b.deletedAt) - Date.parse(a.deletedAt)),
        unreadable,
      }
    },
  }
}
