// Cross-tab write fence for drawings saved in localStorage (issue #143).
//
// Invariant: two tabs editing the same drawing never silently lose strokes. Every
// save either lands and every other tab with that drawing open learns of it, or
// fails visibly (conflict notice or Not saved with Retry, work still on screen).
// When unsure, show the conflict rather than overwrite.
//
// Why localStorage alone cannot enforce it: WebKit caches localStorage per
// WebContent process and copies writes to other tabs asynchronously, and releasing
// a Web Lock does not wait for that copy. A tab can take `tracebuddy.local-work`
// a few milliseconds after another tab wrote revision N+1, still read N, pass the
// revision check and write its own N+1.
//
// IndexedDB transactions are run by the browser's storage process, and a readwrite
// transaction that starts after another tab's transaction completed sees its
// writes. So every change to a drawing is first recorded here, inside the work
// lock, and only then made in localStorage:
//
// - Save: the fence entry becomes { revision, writeId, pending: <the exact
//   localStorage record> } and commits before localStorage is written. If that
//   commit fails nothing is written and the save reports failure. Once the record
//   is in localStorage the payload is dropped. A tab that dies between the two
//   leaves a pending entry; the next tab to take the lock writes that payload to
//   localStorage. Writing it again is harmless when it already landed (it is the
//   same record), so a fence that is ahead of a tab's localStorage view never
//   blocks saving: it is either rolled forward or the view is only stale.
// - Delete: a tombstone commits before the record is removed.
// - Clear all: the generation is retired, and the fence learns the new current
//   generation, before localStorage is cleared. A tab whose view still shows a
//   retired generation, whether stale or because the Clear stopped halfway (or its
//   generation key was lost and fell back to '0'), finishes the Clear locally.
//
// Older builds do not know the fence. Their writes leave it behind localStorage,
// which only removes the extra check for that transition. The drawing record,
// which older builds read, keeps its format: the fence lives in its own database.

const fenceDbName = 'tracebuddy-work-fence'
const fenceStoreName = 'fence'
const retiredKey = 'retired-generations'
const currentKey = 'current-generation'
// A Clear all that has not finished: its generation, and which preferences (favorites,
// lesson progress, ...) are still to be removed. Removed once the Clear has finished
// (#144, C3-4). This build removes the preferences before this commits, so it always
// writes `{}`: nothing left to remove, and no tab removes one saved since, however old
// its localStorage view (C4-5, R6-2, R7-1). ea2f937 and 9e4521c (never released) wrote
// the values the Clear found, to be removed while they still hold them; a bare string
// (74d4663, never released) or no `preferences` means every one.
const clearProgressKey = 'clear-progress'
export type ClearProgress = { generation: string; preferences?: Record<string, string | null> }
function readClearProgress(value: unknown): ClearProgress | undefined {
  if (typeof value === 'string') return { generation: value }
  if (!value || typeof value !== 'object' || typeof (value as { generation?: unknown }).generation !== 'string') return undefined
  const { generation, preferences } = value as { generation: string; preferences?: unknown }
  if (!preferences || typeof preferences !== 'object') return { generation }
  const kept = Object.entries(preferences).filter((entry): entry is [string, string | null] => typeof entry[1] === 'string' || entry[1] === null)
  return { generation, preferences: Object.fromEntries(kept) }
}
// A bound, not a working limit: one id per Clear all, so a browser reaches it only
// after thousands of Clears (#144, GR-13).
const maxRetiredGenerations = 4096

// `image`: the uploaded image the drawing's record names (null: none). It stays after
// the payload is dropped, so orphan cleanup can count a landed drawing as the owner of
// its photo even where this tab's localStorage view does not show the record yet
// (#144, C3-1). Entries written before it existed lack the key: owner unknown.
// A tombstone names the version the Delete removed (`revision`, `writeId`), so its
// replay removes only that version or an older one: an older build that never sees
// the fence can save the drawing again later (#144, A1). Tombstones from 74d4663
// lack them and remove any version.
export type SessionTombstone = { deleted: true; revision?: number; writeId?: string }
export type SessionFence = { revision: number; writeId?: string; pending?: string; image?: string | null } | SessionTombstone
export type FenceSnapshot = { retired: string[]; current?: string; clearPending?: ClearProgress; entries: Map<string, SessionFence> }

// The fence shows another tab moved this drawing past the caller's base, deleted
// it, or retired its generation.
export class FenceRejectedError extends Error {}
// This browser has no IndexedDB at all: the API is absent. No tab of this build can
// save here then, so Delete and Clear do not need a marker. Any error from open()
// (SecurityError, InvalidStateError, ...) is not proof of that: one tab failing to
// open does not mean another cannot, so those fail the operation (#144, C2-9).
export class FenceUnavailableError extends Error {}

let fenceDbPromise: Promise<IDBDatabase> | null = null

// Only an absent API counts as unsupported. An exception from reading the property
// (a privacy setting, a sandbox) is no proof that other tabs cannot save, so it
// propagates and fails the operation, retryably (#144, C3-8).
export function fenceSupported() {
  return typeof window.indexedDB === 'object' && window.indexedDB !== null
}

function openFenceDb() {
  if (fenceDbPromise) return fenceDbPromise
  const opening = new Promise<IDBDatabase>((resolve, reject) => {
    if (!fenceSupported()) { reject(new FenceUnavailableError('IndexedDB unavailable')); return }
    let request: IDBOpenDBRequest
    try {
      request = window.indexedDB.open(fenceDbName, 1)
    } catch (error) {
      reject(error)
      return
    }
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(fenceStoreName)) request.result.createObjectStore(fenceStoreName)
    }
    request.onsuccess = () => {
      const db = request.result
      // Safari can close a connection (storage process restart, version change).
      // Reopen on the next save instead of failing every later one.
      db.onclose = () => { if (fenceDbPromise === opening) fenceDbPromise = null }
      db.onversionchange = () => { db.close(); if (fenceDbPromise === opening) fenceDbPromise = null }
      resolve(db)
    }
    request.onerror = () => reject(request.error ?? new Error('Could not open the save fence'))
    request.onblocked = () => reject(new Error('Save fence upgrade was blocked'))
  })
  fenceDbPromise = opening
  // Never keep a failed open: the next save tries again (a passing failure, or a
  // synchronous throw from open(), must not disable saving for the tab's lifetime).
  opening.catch(() => { if (fenceDbPromise === opening) fenceDbPromise = null })
  return opening
}

function sessionKey(generation: string, sessionId: string) {
  return `session:${generation}:${sessionId}`
}

function generationRange(generation: string) {
  return IDBKeyRange.bound(`session:${generation}:`, `session:${generation}:\uffff`)
}

function request<T>(req: IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

// Runs one transaction and settles only after it has committed, so a caller
// holding the work lock releases it only once the next tab can see the change.
// If `body` throws, the transaction is aborted and the error rethrown.
async function withFenceTransaction<T>(mode: IDBTransactionMode, body: (store: IDBObjectStore) => Promise<T>) {
  const run = async () => {
    const db = await openFenceDb()
    const tx = db.transaction(fenceStoreName, mode)
    let aborting = false
    const done = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve()
      tx.onabort = () => (aborting ? resolve() : reject(tx.error ?? new Error('Save fence transaction aborted')))
      tx.onerror = () => undefined // reported through onabort
    })
    done.catch(() => undefined) // observed below; avoid an unhandled rejection meanwhile
    try {
      const result = await body(tx.objectStore(fenceStoreName))
      await done
      return result
    } catch (error) {
      aborting = true
      try { tx.abort() } catch { /* already finished */ }
      await done.catch(() => undefined)
      throw error
    }
  }
  try {
    return await run()
  } catch (error) {
    // A closed connection throws InvalidStateError from db.transaction(); retry once on a fresh one.
    if (error instanceof DOMException && error.name === 'InvalidStateError') {
      fenceDbPromise = null
      return run()
    }
    throw error
  }
}

async function readRetired(store: IDBObjectStore) {
  const value = await request(store.get(retiredKey))
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}

function isSessionFence(value: unknown): value is SessionFence {
  if (!value || typeof value !== 'object') return false
  if ('deleted' in value) return (value as { deleted: unknown }).deleted === true
  return Number.isSafeInteger((value as { revision?: unknown }).revision)
}

// Read-only view of the fence for one generation: retired generations, the newest
// generation a Clear all set, and the entries of `sessionIds` (all when omitted).
export async function readFence(generation: string, sessionIds?: string[]): Promise<FenceSnapshot> {
  return withFenceTransaction('readonly', async (store) => {
    const retired = await readRetired(store)
    const current = await request(store.get(currentKey))
    const clearPending = await request(store.get(clearProgressKey))
    const entries = new Map<string, SessionFence>()
    if (sessionIds) {
      for (const id of sessionIds) {
        const value = await request(store.get(sessionKey(generation, id)))
        if (isSessionFence(value)) entries.set(id, value)
      }
    } else {
      const prefix = `session:${generation}:`
      const [keys, values] = await Promise.all([request(store.getAllKeys(generationRange(generation))), request(store.getAll(generationRange(generation)))])
      keys.forEach((key, index) => { if (typeof key === 'string' && isSessionFence(values[index])) entries.set(key.slice(prefix.length), values[index]) })
    }
    return { retired, current: typeof current === 'string' ? current : undefined, clearPending: readClearProgress(clearPending), entries }
  })
}

// The fence entry shows a different write than `base` (the record a tab builds on,
// null when there is none): a newer revision, a Delete, or the same revision written
// by another save (#144, GR-4). A record without a writeId was written by an older
// build, which leaves the fence behind; only the revision can be compared then.
export function fenceDiffers(entry: SessionFence | undefined, base: { revision: number; writeId?: string } | null) {
  if (!entry) return false
  if ('deleted' in entry) return true
  const revision = base?.revision ?? 0
  if (entry.revision !== revision) return entry.revision > revision
  return base !== null && base.writeId !== undefined && entry.writeId !== undefined && entry.writeId !== base.writeId
}

// Call while holding the work lock, before writing `next` to localStorage. Rejects
// with FenceRejectedError when another tab already wrote this drawing over `base`
// (see fenceDiffers), deleted it, or retired the generation. Otherwise records the
// write as pending, with the exact record, and commits. Returns the previous entry
// for undoWrite.
export async function beginWrite(generation: string, sessionId: string, base: { revision: number; writeId?: string } | null, next: { revision: number; writeId: string; record: string; image: string | null }) {
  return withFenceTransaction('readwrite', async (store) => {
    if ((await readRetired(store)).includes(generation)) throw new FenceRejectedError()
    const value = await request(store.get(sessionKey(generation, sessionId)))
    const previous = isSessionFence(value) ? value : undefined
    if (fenceDiffers(previous, base)) throw new FenceRejectedError()
    await request(store.put({ revision: next.revision, writeId: next.writeId, pending: next.record, image: next.image } satisfies SessionFence, sessionKey(generation, sessionId)))
    return previous
  })
}

// The record for `writeId` is now in localStorage (or superseded): drop its payload,
// keeping the image it names. Protection does not depend on this; the pending entry
// already carries the revision. With `stored`, the pending write was not applied
// because another write holds its revision (#144, GR3-2): the entry then describes
// that stored record instead, so saves building on it are not refused forever.
export async function finishWrite(generation: string, sessionId: string, writeId: string | undefined, stored?: { revision: number; writeId?: string; image: string | null }) {
  await withFenceTransaction('readwrite', async (store) => {
    const value = await request(store.get(sessionKey(generation, sessionId)))
    if (isSessionFence(value) && !('deleted' in value) && value.writeId === writeId && value.pending !== undefined) {
      // An entry from before entries kept their image has no `image` key: keep it
      // absent, never `image: undefined`, which reads as "no photo" (#144, R5-2).
      const next: SessionFence = stored ?? { revision: value.revision, writeId: value.writeId, ...(value.image !== undefined ? { image: value.image } : {}) }
      await request(store.put(next, sessionKey(generation, sessionId)))
    }
  })
}

// The localStorage write for `writeId` failed: put the previous entry back.
export async function undoWrite(generation: string, sessionId: string, writeId: string, previous: SessionFence | undefined) {
  await withFenceTransaction('readwrite', async (store) => {
    const value = await request(store.get(sessionKey(generation, sessionId)))
    if (!isSessionFence(value) || 'deleted' in value || value.writeId !== writeId) return
    if (previous) await request(store.put(previous, sessionKey(generation, sessionId)))
    else await request(store.delete(sessionKey(generation, sessionId)))
  })
}

// Call while holding the work lock, before removing the record. `removed`: the
// version this tab's localStorage view holds (null: none). The tombstone names the
// newer of that and what the fence already knows, and an existing tombstone that
// covers it stays as it is: a second Delete of the same drawing finds no record, and
// must not lower the version the first one recorded, or a tab whose view lags could
// save the drawing back (#144, R6-1). Throws when the tombstone cannot commit; the
// caller then must not delete.
export async function markDeleted(generation: string, sessionId: string, removed: { revision: number; writeId?: string } | null) {
  await withFenceTransaction('readwrite', async (store) => {
    const value = await request(store.get(sessionKey(generation, sessionId)))
    const existing = isSessionFence(value) ? value : undefined
    let version = removed
    if (existing && 'deleted' in existing) {
      if (!removed || tombstoneCovers(existing, removed)) return
    } else if (existing && existing.revision > (removed?.revision ?? -1)) version = existing
    const tombstone: SessionTombstone = { deleted: true, revision: version?.revision ?? 0, ...(version?.writeId !== undefined ? { writeId: version.writeId } : {}) }
    await request(store.put(tombstone, sessionKey(generation, sessionId)))
  })
}

// Whether replaying `tombstone` should remove `stored`: the version it deleted or an
// older one. A newer version, or another write at its revision, came from a build
// that never saw the fence after the Delete (#144, A1).
export function tombstoneCovers(tombstone: SessionTombstone, stored: { revision: number; writeId?: string }) {
  if (tombstone.revision === undefined) return true
  if (stored.revision !== tombstone.revision) return stored.revision < tombstone.revision
  return stored.writeId === tombstone.writeId
}

// The record a tombstone does not cover stays: the fence then describes it, so this
// build can save it again. Only replaces a tombstone.
export async function reviveDeleted(generation: string, sessionId: string, next: { revision: number; writeId?: string; image: string | null }) {
  await withFenceTransaction('readwrite', async (store) => {
    const value = await request(store.get(sessionKey(generation, sessionId)))
    if (isSessionFence(value) && 'deleted' in value) await request(store.put(next satisfies SessionFence, sessionKey(generation, sessionId)))
  })
}

// Call while holding the work lock, before Clear all touches localStorage. Retires
// `cleared` (this tab's view of the generation) and the newest generation the fence
// knows, so a Clear from a tab with an old view still ends every older generation.
// Removes only the entries of retired generations. `removePreferences` removes the
// Clear-all preferences from localStorage, synchronously. It runs last, before the
// commit: once this Clear can be seen, and finished by another tab, its preferences
// are gone and recorded as gone (see ClearProgress). Throws when it cannot commit; the
// caller then must not clear.
export async function retireGeneration(cleared: string, next: string, removePreferences: () => void) {
  await withFenceTransaction('readwrite', async (store) => {
    const retired = await readRetired(store)
    const current = await request(store.get(currentKey))
    const retiring = [...new Set([cleared, typeof current === 'string' ? current : cleared])].filter((generation) => generation !== next)
    for (const generation of retiring) await request(store.delete(generationRange(generation)))
    await request(store.put([...retired.filter((generation) => !retiring.includes(generation)), ...retiring].slice(-maxRetiredGenerations), retiredKey))
    await request(store.put(next, currentKey))
    await request(store.put({ generation: next, preferences: {} } satisfies ClearProgress, clearProgressKey))
    removePreferences()
  })
}

// When a Clear generation was set, from its id (`work-<time in base 36>-<random>`, in
// every build that has generations; '0' is the one before any Clear). undefined:
// unknown, so never treated as older or newer.
function generationTime(generation: string) {
  if (generation === '0') return 0
  const time = /^work-([0-9a-z]{8,9})-[0-9a-z]+$/.exec(generation)?.[1]
  return time === undefined ? undefined : parseInt(time, 36)
}

// Call while holding the work lock, when localStorage holds `generation`, which the
// fence neither retired nor knows as current: an older build's Clear all set it, and
// that build never opens the fence. Retires the generations the fence still has that
// are older, with their entries: a save stopped after its fence step would otherwise
// keep the cleared strokes here for good (#144, C5-5). Does nothing while the fence
// knows a generation newer than this, or one of unknown age: this tab's view then lags
// (WebKit), and a tab that is up to date does it. Returns whether it changed anything.
export async function retireOlderGenerations(generation: string) {
  const time = generationTime(generation)
  if (!time) return false
  return withFenceTransaction('readwrite', async (store) => {
    const retired = await readRetired(store)
    if (retired.includes(generation)) return false
    const older = (other: string) => { const otherTime = generationTime(other); return otherTime !== undefined && otherTime < time }
    const current = await request(store.get(currentKey))
    const keys = await request(store.getAllKeys(IDBKeyRange.bound('session:', 'session:\uffff')))
    const known = keys.flatMap((key) => (typeof key === 'string' ? [key.split(':')[1]] : []))
    const retiring = [...new Set([...(typeof current === 'string' ? [current] : []), ...known])].filter((known) => known !== generation)
    if (!retiring.every(older)) return false
    for (const old of retiring) await request(store.delete(generationRange(old)))
    await request(store.put([...retired.filter((old) => !retiring.includes(old)), ...retiring].slice(-maxRetiredGenerations), retiredKey))
    await request(store.put(generation, currentKey))
    // An older Clear that stopped is superseded by this later one.
    const pending = readClearProgress(await request(store.get(clearProgressKey)))
    if (pending && older(pending.generation)) await request(store.delete(clearProgressKey))
    return true
  })
}

// For a stopped Clear whose marker an earlier build wrote, with preferences still to be
// removed (see ClearProgress): records that they are removed, and returns the marker as
// it was. Committed before the caller removes them, so if this fails none were removed
// and nothing saved since can be removed by a later try. undefined: nothing to remove.
export async function claimPendingPreferences(next: string) {
  return withFenceTransaction('readwrite', async (store) => {
    const pending = readClearProgress(await request(store.get(clearProgressKey)))
    if (pending?.generation !== next || (pending.preferences && Object.keys(pending.preferences).length === 0)) return undefined
    await request(store.put({ generation: next, preferences: {} } satisfies ClearProgress, clearProgressKey))
    return pending
  })
}

// The Clear all that set generation `next` has finished.
export async function finishClear(next: string) {
  await withFenceTransaction('readwrite', async (store) => {
    if (readClearProgress(await request(store.get(clearProgressKey)))?.generation === next) await request(store.delete(clearProgressKey))
  })
}

// Read-only: every live (not deleted) drawing entry, in every generation, with its
// generation and drawing id. Pending payloads and kept images own their uploaded
// images (#144, C2-1, C3-1).
export async function readLiveEntries() {
  return withFenceTransaction('readonly', async (store) => {
    const range = IDBKeyRange.bound('session:', 'session:\uffff')
    const [keys, values] = await Promise.all([request(store.getAllKeys(range)), request(store.getAll(range))])
    return keys.flatMap((key, index) => {
      const value = values[index]
      if (typeof key !== 'string' || !isSessionFence(value) || 'deleted' in value) return []
      const [, generation, ...rest] = key.split(':')
      return [{ generation, sessionId: rest.join(':'), entry: value }]
    })
  })
}

// Read-only: false when the fence shows a newer revision, a delete or a retired
// generation than `revision`. For writes that keep the revision (repairs).
export async function fenceAllows(generation: string, sessionId: string, base: { revision: number; writeId?: string }) {
  const fence = await readFence(generation, [sessionId])
  if (fence.retired.includes(generation)) return false
  return !fenceDiffers(fence.entries.get(sessionId), base)
}
