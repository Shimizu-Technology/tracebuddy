// Cross-tab write fence for drawings saved in localStorage (issue #143).
//
// Invariant: two tabs editing the same drawing never silently lose strokes. Every
// save either lands and every other tab with that drawing open learns of it, or
// fails visibly (conflict notice, work still on screen, Save a copy). When unsure,
// show the conflict rather than overwrite.
//
// Why localStorage alone cannot enforce it: WebKit caches localStorage per
// WebContent process and copies writes to other tabs asynchronously, and releasing
// a Web Lock does not wait for that copy. A tab can take `tracebuddy.local-work`
// a few milliseconds after another tab wrote revision N+1, still read N, pass the
// revision check and write its own N+1.
//
// IndexedDB transactions are run by the browser's storage process, and a readwrite
// transaction that starts after another tab's transaction completed sees its
// writes. Each save therefore records the revision it produced here, inside the
// work lock, before the lock is released. The next writer reads this fence in the
// same lock and refuses to write when the fence is ahead of what it read from
// localStorage, however stale its localStorage copy is.
//
// The fence is only ever a lower bound on what localStorage holds. localStorage is
// written first and the fence second, so a tab closing between the two, an older
// build that does not know the fence, or a failed fence write leaves it behind,
// never ahead. A lagging fence only removes this extra check for one transition;
// it can never block saving. The drawing record itself, which older builds read,
// keeps its format: the fence lives in a separate database.

const fenceDbName = 'tracebuddy-work-fence'
const fenceStoreName = 'fence'
const retiredKey = 'retired-generations'
const maxRetiredGenerations = 64

type SessionFence = { revision: number } | { deleted: true }

export class FenceRejectedError extends Error {}

let fenceDbPromise: Promise<IDBDatabase> | null = null

function openFenceDb() {
  if (!('indexedDB' in window)) return Promise.reject(new Error('IndexedDB unavailable'))
  if (fenceDbPromise) return fenceDbPromise
  fenceDbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    const request = window.indexedDB.open(fenceDbName, 1)
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(fenceStoreName)) request.result.createObjectStore(fenceStoreName)
    }
    request.onsuccess = () => {
      const db = request.result
      // Safari can close a connection (storage process restart, version change).
      // Reopen on the next save instead of failing every later one.
      db.onclose = () => { fenceDbPromise = null }
      db.onversionchange = () => { db.close(); fenceDbPromise = null }
      resolve(db)
    }
    request.onerror = () => { fenceDbPromise = null; reject(request.error ?? new Error('Could not open the save fence')) }
    request.onblocked = () => { fenceDbPromise = null; reject(new Error('Save fence upgrade was blocked')) }
  })
  return fenceDbPromise
}

function sessionKey(generation: string, sessionId: string) {
  return `session:${generation}:${sessionId}`
}

function request<T>(req: IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

// Runs one readwrite transaction and settles only after it has committed, so a
// caller holding the work lock releases it only once the next tab can see the
// change. If `body` throws, the transaction is aborted and the error rethrown.
async function withFenceTransaction<T>(body: (store: IDBObjectStore) => Promise<T>) {
  const run = async () => {
    const db = await openFenceDb()
    const tx = db.transaction(fenceStoreName, 'readwrite')
    let aborting = false
    const done = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve()
      tx.onabort = () => (aborting ? resolve() : reject(tx.error ?? new Error('Save fence transaction aborted')))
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

// True when the fence shows a newer write, a delete, or a cleared generation than a
// writer that read `expectedRevision` (null: no saved record yet) in `generation`.
async function fenceIsAhead(store: IDBObjectStore, generation: string, sessionId: string, expectedRevision: number | null) {
  if ((await readRetired(store)).includes(generation)) return true
  const entry = await request(store.get(sessionKey(generation, sessionId))) as SessionFence | undefined
  if (!entry) return false
  if ('deleted' in entry) return true
  return entry.revision > (expectedRevision ?? 0)
}

// Call while holding `tracebuddy.local-work`. Rejects with FenceRejectedError when
// another tab already moved this drawing past `expectedRevision` (or deleted or
// cleared it); otherwise runs `write` (the synchronous localStorage write) and then
// records `nextRevision`. `write` throwing leaves the fence unchanged.
export async function writeThroughFence<T>(generation: string, sessionId: string, expectedRevision: number | null, nextRevision: number, write: () => T) {
  let written = false
  let result: T
  try {
    await withFenceTransaction(async (store) => {
      if (await fenceIsAhead(store, generation, sessionId, expectedRevision)) throw new FenceRejectedError()
      result = write()
      written = true
      await request(store.put({ revision: nextRevision } satisfies SessionFence, sessionKey(generation, sessionId)))
    })
  } catch (error) {
    // localStorage already holds the drawing. A fence that failed to advance is
    // only behind, which never blocks a later save, so report the save as done.
    if (!written) throw error
  }
  return result!
}

// Call while holding the work lock, for writes that keep the revision (repairs).
export async function fenceAllows(generation: string, sessionId: string, revision: number | null) {
  return withFenceTransaction(async (store) => !(await fenceIsAhead(store, generation, sessionId, revision)))
}

// Call while holding the work lock. True when this drawing was deleted or its
// generation was cleared, so pending work for it must not come back as a copy.
export async function fenceDropsSession(generation: string, sessionId: string) {
  return withFenceTransaction(async (store) => {
    if ((await readRetired(store)).includes(generation)) return true
    const entry = await request(store.get(sessionKey(generation, sessionId))) as SessionFence | undefined
    return Boolean(entry && 'deleted' in entry)
  })
}

// After Delete has removed the record: no tab may save this drawing again, even
// one whose localStorage copy still shows it. Best effort, like every fence write.
export async function fenceDeleted(generation: string, sessionId: string) {
  try {
    await withFenceTransaction(async (store) => { await request(store.put({ deleted: true } satisfies SessionFence, sessionKey(generation, sessionId))) })
  } catch { /* The record is already gone from localStorage; a lagging fence never blocks. */ }
}

// After Clear all has switched to a new generation: no tab may save into the old one.
export async function fenceRetireGeneration(generation: string) {
  try {
    await withFenceTransaction(async (store) => {
      const retired = (await readRetired(store)).filter((item) => item !== generation)
      await request(store.clear())
      await request(store.put([...retired, generation].slice(-maxRetiredGenerations), retiredKey))
    })
  } catch { /* Clear already happened in localStorage; the fence only adds protection. */ }
}
