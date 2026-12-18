// Regression cases for the #139 review: one local storage protocol for library upgrades. Synthetic drawings only.
import assert from 'node:assert/strict'
import { undatedDrawingTime } from '../mobile/practiceStorageModel'
import type { PracticeStroke, SavedPracticeSession } from '../mobile/practiceStorageModel'
import { createDrawingRecords, drawingRecordFileName } from '../mobile/src/data/drawingRecords'
import { newDrawing } from '../mobile/src/data/drawingSession'
import { historicalLegacyPracticeSessionId, legacyPracticeSessionId, normalizeLegacyPracticeAutosave } from '../mobile/src/data/legacyPractice'
import { createLibraryReplayStore } from '../mobile/src/data/libraryReplay'
import type { LibraryReplayIO } from '../mobile/src/data/libraryReplay'
import { createPracticeImageCleanup, drawingImageUris } from '../mobile/src/data/practiceImageCleanup'
import { practiceImageFolder } from '../mobile/src/data/practiceSource'
import { createPreviousWorkStorage, openDrawingLease, previousWorkSessionKey } from '../mobile/src/data/previousWork'
import { drawingPreferencesKey, legacyPracticeAutosavePrefix } from '../mobile/src/data/storageKeys'

const passed: string[] = []
const failed: string[] = []

async function test(name: string, run: () => Promise<void>) {
  try {
    await run()
    passed.push(name)
  } catch (error) {
    failed.push(`${name}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

const documents = 'file:///sandbox/Documents/'
const canvas = { width: 1000, height: 1000 }
const june1 = '2025-06-01T12:00:00.000Z'
const june2 = '2025-06-02T12:00:00.000Z'
const original = 'M 10 10 L 20 20'
const edited = 'M 30 30 L 40 40'
const stroke = (path: string): PracticeStroke => ({ path, color: '#18243A', width: 4, opacity: 1, mode: 'draw' })
const aKey = `${legacyPracticeAutosavePrefix}a`
const bKey = `${legacyPracticeAutosavePrefix}b`
const a = legacyPracticeSessionId(aKey)
const b = legacyPracticeSessionId(bKey)
const healthy = 'healthy-drawing'

function legacyRow(path = original, updatedAt: string | undefined = june1) {
  return JSON.stringify({ drawingId: 'butterfly', drawingName: 'Butterfly', updatedAt, strokes: [stroke(path)] })
}

function drawing(id: string, overrides: Partial<SavedPracticeSession> = {}): SavedPracticeSession {
  return {
    ...newDrawing({ kind: 'drawing', drawingId: 'butterfly', drawingName: 'Butterfly', drawingTheme: 'Animals' }),
    sessionId: id,
    createdAt: june1,
    updatedAt: june1,
    strokes: [stroke(original)],
    ...overrides,
  }
}

type Faults = {
  recordWriteFails?: (name: string) => boolean
  recordReadThrows?: (name: string) => boolean
  recordDamage?: (name: string) => boolean
  recordRemoveFails?: boolean
  aliasRemoveFails?: (key: string) => boolean
  replayWriteFails?: (path: string) => boolean
  replayMoveFails?: (to: string) => boolean
  /** The write lands torn: only its first byte reaches the disk. */
  replayWriteDamage?: (path: string) => boolean
  /** A delete that reports success but leaves the file. */
  recordRemoveIgnored?: boolean
}

function harness() {
  const kv = new Map<string, string>()
  const records = new Map<string, string>()
  const replayFiles = new Map<string, string>()
  const photos = new Set<string>()
  const faults: Faults = {}
  const intentCounts: number[] = []

  const replayIO: LibraryReplayIO = {
    async list(subdir) {
      const prefix = subdir ? `${subdir}/` : ''
      const names = new Set<string>()
      for (const path of replayFiles.keys()) {
        if (!path.startsWith(prefix)) continue
        names.add(path.slice(prefix.length).split('/')[0])
      }
      return [...names]
    },
    exists: async (path) => replayFiles.has(path) || [...replayFiles.keys()].some((key) => key.startsWith(`${path}/`)),
    read: async (path) => replayFiles.get(path) ?? null,
    async write(path, value) {
      if (faults.replayWriteFails?.(path)) throw new Error(`injected ENOSPC writing ${path}`)
      replayFiles.set(path, faults.replayWriteDamage?.(path) ? value.slice(0, 1) : value)
    },
    async moveNoOverwrite(from, to) {
      if (faults.replayMoveFails?.(to)) throw new Error(`injected EIO moving to ${to}`)
      if (replayFiles.has(to)) throw new Error(`refusing to overwrite ${to}`)
      replayFiles.set(to, replayFiles.get(from)!)
      replayFiles.delete(from)
      intentCounts.push([...replayFiles.keys()].filter((key) => key.startsWith('intents/')).length)
    },
    async remove(path) {
      for (const key of [...replayFiles.keys()]) if (key === path || key.startsWith(`${path}/`)) replayFiles.delete(key)
    },
    getFreeDiskSpace: async () => 1e9,
  }

  const files = createDrawingRecords({
    list: async () => [...records.keys()],
    exists: async (name) => records.has(name),
    async read(name) {
      if (faults.recordReadThrows?.(name)) throw new Error(`injected EIO reading ${name}`)
      return records.get(name) ?? null
    },
    async write(name, value) {
      if (faults.recordWriteFails?.(name)) throw new Error(`injected ENOSPC writing ${name}`)
      records.set(name, faults.recordDamage?.(name) ? JSON.stringify({ ...JSON.parse(value), strokes: [] }) : value)
    },
    async move(from, to) {
      records.set(to, records.get(from)!)
      records.delete(from)
    },
    async remove(name) {
      if (faults.recordRemoveFails) throw new Error(`injected EIO removing ${name}`)
      if (!faults.recordRemoveIgnored) records.delete(name)
    },
  })

  const kvIO = {
    getAllKeys: async () => [...kv.keys()],
    getItem: async (key: string) => kv.get(key) ?? null,
    async setItem(key: string, value: string) { kv.set(key, value) },
    async removeItem(key: string) {
      if (faults.aliasRemoveFails?.(key)) throw new Error(`injected EIO removing ${key}`)
      kv.delete(key)
    },
  }

  // Local settings that Clear all also removes. mobile/App.tsx passes them in through nativeStorage.
  const clearSettingsInQueue = async () => { kv.delete(drawingPreferencesKey) }
  const boot = () => createPreviousWorkStorage(kvIO, files, createLibraryReplayStore(replayIO), { clearSettingsInQueue })
  type Store = ReturnType<typeof boot>
  const cleanupFor = (store: Store) => createPracticeImageCleanup(documents, {
    list: async (directory) => [...photos].filter((uri) => uri.startsWith(directory)).map((uri) => uri.slice(directory.length)),
    readReferences: async () => (await store.readSessionsForImageCleanupInQueue()).flatMap(drawingImageUris),
    remove: async (uri) => { photos.delete(uri) },
  })
  const replayNames = (folder: string) => [...replayFiles.keys()].filter((key) => key.startsWith(`${folder}/`))
  const fileOf = (id: string) => drawingRecordFileName(id)
  const strictUpgrade = (store: Store, size = canvas) =>
    store.queuePreviousWorkWrite(() => store.migrateLegacyPracticeAutosavesInQueue(size, () => true, true))
  async function gallery(store: Store, size = canvas) {
    let reports = 0
    const sessions = await store.loadPreviousWorkSessionsWithLegacyMigration(size, () => true, () => { reports += 1 })
    return { ids: sessions.map((session) => session.sessionId).sort(), reports }
  }
  /** The storage steps of the confirmed Delete all in mobile/App.tsx: settings go through the same durable clear. */
  function appDeleteAll(store: Store) {
    return store.queuePreviousWorkWrite(() => store.clearAllSessionsInQueue())
  }
  async function damageIntent() {
    const [path] = replayNames('intents')
    assert.ok(path, 'An intent is pending')
    const raw = replayFiles.get(path)!
    const stage = replayFiles.get(JSON.parse(raw).stagedInputFile)!
    replayFiles.set(path, `${raw}!`)
    return { path, raw, stage, stagePath: JSON.parse(raw).stagedInputFile as string }
  }
  return { kv, records, replayFiles, photos, faults, intentCounts, boot, cleanupFor, replayNames, fileOf, strictUpgrade, gallery, appDeleteAll, damageIntent }
}

async function outcome<T>(promise: Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: string }> {
  try { return { ok: true, value: await promise } } catch (error) { return { ok: false, error: (error as Error).message } }
}

const paths = (session: SavedPracticeSession | null | undefined) => session?.strokes.map((item) => item.path) ?? null

await test('a torn upgrade target stays pending with Retry while unrelated work loads on every launch', async () => {
  const h = harness()
  h.kv.set(aKey, legacyRow())
  h.records.set(h.fileOf(a), '{"truncated')
  h.records.set(h.fileOf(healthy), JSON.stringify(drawing(healthy)))
  for (const launch of [1, 2]) {
    const result = await outcome(h.gallery(h.boot()))
    assert.ok(result.ok, `launch ${launch}: the library loads (${result.ok ? '' : result.error})`)
    assert.deepEqual(result.value.ids, [healthy], `launch ${launch}: unrelated work shows`)
    assert.ok(result.value.reports > 0, `launch ${launch}: the torn drawing is reported for Retry`)
  }
  assert.equal(h.kv.get(aKey), legacyRow(), 'The legacy row stays for repair')
  assert.equal(h.replayNames('intents').length, 0)
})

await test('a failed target read stays pending, shows unrelated work, and Retry upgrades it', async () => {
  const h = harness()
  h.kv.set(aKey, legacyRow())
  h.records.set(h.fileOf(healthy), JSON.stringify(drawing(healthy)))
  h.faults.recordReadThrows = (name) => name === h.fileOf(a)
  const first = await outcome(h.gallery(h.boot()))
  assert.ok(first.ok, `The library loads (${first.ok ? '' : first.error})`)
  assert.deepEqual(first.value.ids, [healthy])
  assert.ok(first.value.reports > 0)
  assert.equal(h.kv.get(aKey), legacyRow())
  h.faults.recordReadThrows = undefined
  const retry = await h.gallery(h.boot())
  assert.deepEqual(retry.ids, [a, healthy].sort())
  assert.equal(h.kv.has(aKey), false)
  assert.equal(h.replayFiles.size, 0)
})

await test('an unwritable target stays pending with Retry; unrelated work stays usable; Retry in the same run recovers', async () => {
  const h = harness()
  h.kv.set(aKey, legacyRow())
  h.records.set(h.fileOf(healthy), JSON.stringify(drawing(healthy)))
  h.faults.recordWriteFails = (name) => name.startsWith(h.fileOf(a))
  const store = h.boot()
  const first = await outcome(h.gallery(store))
  assert.ok(first.ok, `The library loads (${first.ok ? '' : first.error})`)
  assert.deepEqual(first.value.ids, [healthy])
  assert.ok(first.value.reports > 0)
  await assert.rejects(store.readPreviousWorkSession(a), 'The pending drawing never opens from an older copy')
  assert.equal((await store.readPreviousWorkSession(healthy))?.sessionId, healthy)
  h.faults.recordWriteFails = undefined
  const retry = await h.gallery(store)
  assert.deepEqual(retry.ids, [a, healthy].sort())
  assert.deepEqual(paths(await store.readPreviousWorkSession(a)), [original])
  assert.equal(h.replayFiles.size, 0)
})

await test('a lasting legacy row deletion failure keeps that item pending and shows verified unrelated work', async () => {
  const h = harness()
  h.kv.set(aKey, legacyRow())
  h.faults.aliasRemoveFails = (key) => key === aKey
  const store = h.boot()
  assert.equal(await store.savePreviousWorkSession(drawing(healthy), () => true), true)
  await assert.rejects(h.strictUpgrade(store), /injected EIO/)
  const relaunched = h.boot()
  assert.equal((await relaunched.readPreviousWorkSession(healthy))?.sessionId, healthy)
  const result = await outcome(h.gallery(relaunched))
  assert.ok(result.ok, `The library loads (${result.ok ? '' : result.error})`)
  assert.deepEqual(result.value.ids, [healthy])
  assert.ok(result.value.reports > 0, 'Retry is offered')
  h.faults.aliasRemoveFails = undefined
  const retry = await h.gallery(h.boot())
  assert.deepEqual(retry.ids, [a, healthy].sort())
  assert.equal(h.kv.has(aKey), false)
  assert.equal(h.replayFiles.size, 0)
})

await test('a readable but wrong output after failed verification is never accepted on relaunch', async () => {
  const h = harness()
  h.kv.set(aKey, legacyRow())
  h.faults.recordDamage = (name) => name === `${h.fileOf(a)}.pending`
  await assert.rejects(h.strictUpgrade(h.boot()), /readback/)
  assert.equal(h.kv.get(aKey), legacyRow(), 'The input survives a failed verification')
  h.faults.recordDamage = undefined
  const reopened = await outcome(h.boot().readPreviousWorkSession(a))
  assert.ok(reopened.ok, reopened.ok ? '' : reopened.error)
  assert.deepEqual(paths(reopened.value), [original], 'The original stroke is published')
  assert.equal(h.kv.has(aKey), false)
  assert.equal(h.replayNames('intents').length, 0)
  assert.equal(h.replayNames('staging').length, 0)
})

await test('only one intent is ever published; a pending one stops further migration until it settles', async () => {
  const h = harness()
  h.kv.set(aKey, legacyRow())
  h.kv.set(bKey, legacyRow())
  h.faults.aliasRemoveFails = (key) => key === aKey
  await outcome(h.gallery(h.boot()))
  assert.equal(Math.max(...h.intentCounts), 1, 'At most one published intent')
  assert.equal(h.replayNames('intents').length, 1, 'The first stays pending')
  assert.equal(h.kv.has(bKey), true, 'The next legacy row waits')
  assert.equal(h.records.has(h.fileOf(b)), false, 'The next drawing is not written yet')
  h.faults.aliasRemoveFails = undefined
  const retry = await h.gallery(h.boot())
  assert.deepEqual(retry.ids, [a, b].sort())
  assert.equal(Math.max(...h.intentCounts), 1)
  assert.equal(h.replayFiles.size, 0)
})

await test('a damaged intent never lets a new canvas size overwrite its staged input', async () => {
  const h = harness()
  h.kv.set(aKey, legacyRow())
  h.faults.recordWriteFails = (name) => name.startsWith(h.fileOf(a))
  await assert.rejects(h.strictUpgrade(h.boot()), /injected ENOSPC/)
  h.faults.recordWriteFails = undefined
  const damaged = await h.damageIntent()
  await outcome(h.gallery(h.boot(), { width: 500, height: 500 }))
  assert.equal(h.replayFiles.get(damaged.stagePath), damaged.stage, 'Staged bytes stay exactly as committed')
  h.replayFiles.set(damaged.path, damaged.raw)
  const repaired = await outcome(h.boot().readPreviousWorkSession(a))
  assert.ok(repaired.ok, repaired.ok ? '' : repaired.error)
  assert.deepEqual(paths(repaired.value), [original])
  assert.equal(h.kv.has(aKey), false)
})

await test('a damaged intent blocks scoped read, leased save, direct write, delete, export and cleanup for its drawing', async () => {
  const h = harness()
  h.kv.set(aKey, legacyRow())
  const orphan = `${documents}${practiceImageFolder}/orphan.jpg`
  h.photos.add(orphan)
  h.faults.aliasRemoveFails = (key) => key === aKey
  const store = h.boot()
  await assert.rejects(h.strictUpgrade(store), /injected EIO/)
  const damaged = await h.damageIntent()
  const staged = JSON.parse(damaged.stage).session as SavedPracticeSession
  const lease = openDrawingLease(a, staged)
  h.faults.aliasRemoveFails = undefined
  const [read, save, direct, removal, exported, cleanup] = await Promise.all([
    outcome(store.readPreviousWorkSession(a)),
    outcome(store.queuePreviousWorkWrite(() => store.writeLeasedInQueue(lease, { ...staged, strokes: [stroke(edited)], updatedAt: june2 }, () => true))),
    outcome(store.queuePreviousWorkWrite(() => store.writeSessionInQueue({ ...staged, strokes: [stroke(edited)], updatedAt: june2 }))),
    outcome(store.queuePreviousWorkWrite(async () => store.deleteSessionInQueue(a, await store.readSessionInQueue(a)))),
    outcome(store.queuePreviousWorkWrite(() => store.readSessionsInQueue())),
    outcome(store.queuePreviousWorkWrite(() => h.cleanupFor(store).sweep())),
  ])
  assert.equal(read.ok, false, 'Scoped read waits')
  assert.equal(save.ok, false, 'Leased save waits')
  assert.equal(direct.ok, false, 'Direct write waits')
  assert.equal(removal.ok, false, 'Delete waits')
  assert.equal(exported.ok, false, 'Export waits')
  assert.equal(cleanup.ok, false, 'Cleanup waits')
  assert.ok(h.photos.has(orphan), 'No photo is collected')
  assert.ok(h.records.has(h.fileOf(a)), 'The published drawing stays')
  h.replayFiles.set(damaged.path, damaged.raw)
  const repaired = await h.boot().readPreviousWorkSession(a)
  assert.deepEqual(paths(repaired), [original])
  assert.equal(h.kv.has(aKey), false)
})

await test('a damaged intent of unknown scope blocks every drawing; one with a damaged stage blocks upgraded drawings', async () => {
  const h = harness()
  h.kv.set(aKey, legacyRow())
  h.records.set(h.fileOf(healthy), JSON.stringify(drawing(healthy)))
  h.faults.recordWriteFails = (name) => name.startsWith(h.fileOf(a))
  await assert.rejects(h.strictUpgrade(h.boot()), /injected ENOSPC/)
  h.faults.recordWriteFails = undefined
  const damaged = await h.damageIntent()
  h.replayFiles.set(damaged.stagePath, '{"torn')
  const store = h.boot()
  await assert.rejects(store.queuePreviousWorkWrite(() => store.deleteSessionInQueue(a)), 'A legacy drawing waits')
  assert.equal((await store.readPreviousWorkSession(healthy))?.sessionId, healthy, 'Unrelated work stays usable')
  const view = await h.gallery(store)
  assert.deepEqual(view.ids, [healthy])
  assert.ok(view.reports > 0)
  h.replayFiles.set('intents/future-operation.json', '{"version":9')
  const blocked = await h.gallery(h.boot())
  assert.deepEqual(blocked.ids, [], 'Nothing is shown as independent of an unknown operation')
  assert.ok(blocked.reports > 0)
  await assert.rejects(store.queuePreviousWorkWrite(() => store.writeSessionInQueue(drawing(healthy, { updatedAt: june2 }))))
  await assert.rejects(store.queuePreviousWorkWrite(() => store.deleteSessionInQueue(healthy)))
  assert.ok(h.records.has(h.fileOf(healthy)))
})

await test('Delete all supersedes an interrupted upgrade, even when interrupted itself; a full disk removes nothing', async () => {
  for (const variant of ['complete', 'interrupted', 'full disk'] as const) {
    const h = harness()
    h.kv.set(aKey, legacyRow())
    h.faults.recordWriteFails = () => true
    await outcome(h.gallery(h.boot()))
    h.faults.recordWriteFails = undefined
    assert.equal(h.replayNames('intents').length, 1, `${variant}: an upgrade is pending`)
    const store = h.boot()
    if (variant !== 'complete') h.records.set(h.fileOf(healthy), JSON.stringify(drawing(healthy)))
    if (variant === 'interrupted') h.faults.recordRemoveFails = true
    if (variant === 'full disk') h.faults.replayWriteFails = () => true
    const cleared = await outcome(h.appDeleteAll(store))
    assert.equal(cleared.ok, variant === 'complete', `${variant}: Delete all result`)
    h.faults.recordRemoveFails = undefined
    h.faults.replayWriteFails = undefined
    if (variant === 'full disk') {
      // Nothing was confirmed, so nothing was removed: the upgrade and the other drawing are still there.
      assert.equal(h.kv.get(aKey), legacyRow(), 'The legacy row stays')
      assert.equal(h.replayNames('intents').length, 1, 'The pending upgrade stays')
      assert.ok(h.records.has(h.fileOf(healthy)), 'The other drawing stays')
      await h.appDeleteAll(h.boot())
    }
    const relaunched = await h.gallery(h.boot())
    assert.equal(relaunched.ids.includes(a), false, `${variant}: the cleared drawing never returns`)
    assert.equal(h.replayNames('intents').length, 0, `${variant}: no intent survives`)
    assert.equal(h.replayNames('staging').length, 0, `${variant}: no staging survives`)
    assert.equal(h.kv.has(aKey), false, `${variant}: the legacy row is gone`)
    assert.deepEqual(relaunched.ids, [], `${variant}: nothing shows after the clear`)
    assert.equal(h.records.size, 0, `${variant}: no drawing file is left`)
    assert.equal(h.replayFiles.size, 0, `${variant}: no marker or repair copy is left`)
  }
})

await test('an earlier app that upgraded and deleted the drawing between attempts wins', async () => {
  const h = harness()
  h.kv.set(aKey, legacyRow())
  h.faults.recordWriteFails = (name) => name.startsWith(h.fileOf(a))
  await assert.rejects(h.strictUpgrade(h.boot()), /injected ENOSPC/)
  h.faults.recordWriteFails = undefined
  // The earlier app: upgrade (write the drawing, drop the legacy row), then Delete.
  h.records.set(h.fileOf(a), JSON.stringify(drawing(a)))
  h.kv.delete(aKey)
  h.records.delete(h.fileOf(a))
  assert.equal(await h.boot().readPreviousWorkSession(a), null, 'The deleted drawing stays deleted')
  assert.equal(h.records.has(h.fileOf(a)), false)
  assert.equal(h.replayNames('intents').length, 0)
  assert.equal(h.replayNames('staging').length, 0)
  assert.equal((await h.gallery(h.boot())).ids.includes(a), false)
})

await test('a newer legacy save from an earlier app wins; an older different one is kept for repair', async () => {
  const newer = harness()
  newer.kv.set(aKey, legacyRow())
  newer.faults.recordWriteFails = (name) => name.startsWith(newer.fileOf(a))
  await assert.rejects(newer.strictUpgrade(newer.boot()), /injected ENOSPC/)
  newer.faults.recordWriteFails = undefined
  newer.kv.set(aKey, legacyRow(edited, june2))
  const reopened = await newer.boot().readPreviousWorkSession(a)
  assert.deepEqual(paths(reopened), [edited])
  assert.equal(reopened?.updatedAt, june2)
  assert.equal(newer.kv.has(aKey), false)
  assert.equal(newer.replayNames('intents').length, 0)

  const older = harness()
  older.kv.set(aKey, legacyRow())
  older.faults.recordWriteFails = (name) => name.startsWith(older.fileOf(a))
  await assert.rejects(older.strictUpgrade(older.boot()), /injected ENOSPC/)
  older.faults.recordWriteFails = undefined
  older.kv.set(aKey, legacyRow(edited, '2025-05-01T12:00:00.000Z'))
  assert.deepEqual(paths(await older.boot().readPreviousWorkSession(a)), [original])
  const kept = older.replayNames('repair').map((path) => JSON.parse(older.replayFiles.get(path)!).session as SavedPracticeSession)
  assert.ok(kept.some((session) => paths(session)?.[0] === edited), 'The differing legacy save is kept for repair')
  assert.equal(older.replayNames('intents').length, 0)
})

await test('an earlier app that upgraded and edited the drawing keeps its edit; the staged copy is kept for repair', async () => {
  const h = harness()
  h.kv.set(aKey, legacyRow())
  h.faults.recordWriteFails = (name) => name.startsWith(h.fileOf(a))
  await assert.rejects(h.strictUpgrade(h.boot()), /injected ENOSPC/)
  h.faults.recordWriteFails = undefined
  h.records.set(h.fileOf(a), JSON.stringify(drawing(a, { strokes: [stroke(edited)], updatedAt: june2 })))
  h.kv.delete(aKey)
  assert.deepEqual(paths(await h.boot().readPreviousWorkSession(a)), [edited])
  const kept = h.replayNames('repair').map((path) => JSON.parse(h.replayFiles.get(path)!).session as SavedPracticeSession)
  assert.ok(kept.some((session) => paths(session)?.[0] === original), 'The staged upgrade is kept for repair')
  assert.equal(h.replayNames('intents').length, 0)
})

await test('shared photos survive deleting one drawing while cleanup still removes true orphans', async () => {
  const h = harness()
  const shared = `${documents}${practiceImageFolder}/shared.jpg`
  const orphan = `${documents}${practiceImageFolder}/orphan.jpg`
  h.photos.add(shared)
  h.photos.add(orphan)
  const withPhoto = (id: string) => drawing(id, {
    source: { kind: 'upload', drawingId: 'my-photo', drawingName: 'My photo', drawingTheme: 'Local image', uploadedImage: { uri: shared, name: 'My photo', width: 800, height: 600 } },
  })
  h.kv.set(previousWorkSessionKey('sharing-first'), JSON.stringify(withPhoto('sharing-first')))
  h.kv.set(previousWorkSessionKey('sharing-second'), JSON.stringify(withPhoto('sharing-second')))
  const store = h.boot()
  await store.queuePreviousWorkWrite(async () => {
    await store.deleteSessionInQueue('sharing-first', await store.readSessionInQueue('sharing-first'))
    await h.cleanupFor(store).sweep()
  })
  assert.ok(h.photos.has(shared))
  assert.equal(h.photos.has(orphan), false)
  assert.equal((await store.readPreviousWorkSession('sharing-second'))?.source.uploadedImage?.uri, shared)
})

await test('queued public calls settle without nested queue deadlock while an upgrade is pending', async () => {
  const h = harness()
  h.kv.set(aKey, legacyRow())
  h.faults.aliasRemoveFails = (key) => key === aKey
  const store = h.boot()
  await assert.rejects(h.strictUpgrade(store))
  const all = Promise.allSettled([
    store.readPreviousWorkSession(a),
    store.savePreviousWorkSession(drawing(healthy), () => true),
    store.queuePreviousWorkWrite(() => store.writeSessionInQueue(drawing('other-drawing'))),
    h.gallery(store),
    store.loadPreviousWorkSessions(),
  ])
  let timer: ReturnType<typeof setTimeout> | undefined
  const settled = await Promise.race([all.then(() => true), new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), 2000) })])
  clearTimeout(timer)
  assert.equal(settled, true, 'Every queued call settles')
  assert.equal((await store.readPreviousWorkSession('other-drawing'))?.sessionId, 'other-drawing', 'Independent direct writes proceed')
})

await test('Delete all removes nothing when its clear marker cannot be made durable; an explicit retry clears', async () => {
  for (const fault of ['marker write', 'marker publish', 'marker readback'] as const) {
    const h = harness()
    h.records.set(h.fileOf(healthy), JSON.stringify(drawing(healthy)))
    h.kv.set(drawingPreferencesKey, '{"guideOpacity":0.3}')
    h.kv.set(aKey, legacyRow())
    h.faults.recordWriteFails = (name) => name.startsWith(h.fileOf(a))
    await outcome(h.gallery(h.boot()))
    h.faults.recordWriteFails = undefined
    h.replayFiles.set('repair/kept.json', JSON.stringify({ version: 1, session: drawing('kept') }))
    const before = { records: new Map(h.records), kv: new Map(h.kv), replay: new Map(h.replayFiles) }
    assert.equal(h.replayNames('intents').length, 1, `${fault}: an upgrade is pending`)
    if (fault === 'marker write') h.faults.replayWriteFails = (path) => path.startsWith('clear')
    if (fault === 'marker publish') h.faults.replayMoveFails = (to) => to.startsWith('clear')
    if (fault === 'marker readback') h.faults.replayWriteDamage = (path) => path.startsWith('clear')
    const cleared = await outcome(h.appDeleteAll(h.boot()))
    assert.equal(cleared.ok, false, `${fault}: Delete all reports failure`)
    assert.deepEqual(h.records, before.records, `${fault}: every drawing file stays`)
    assert.deepEqual(h.kv, before.kv, `${fault}: settings, legacy rows and the library stay`)
    for (const [path, value] of before.replay) assert.equal(h.replayFiles.get(path), value, `${fault}: ${path} stays`)
    assert.equal(h.replayFiles.has('clear.json'), false, `${fault}: no marker is left to erase work later`)
    h.faults.replayWriteFails = undefined
    h.faults.replayMoveFails = undefined
    h.faults.replayWriteDamage = undefined
    assert.deepEqual((await h.gallery(h.boot())).ids, [a, healthy].sort(), `${fault}: the next launch shows the work and finishes the upgrade`)
    await h.appDeleteAll(h.boot())
    assert.deepEqual((await h.gallery(h.boot())).ids, [], `${fault}: an explicit retry clears`)
    assert.equal(h.kv.has(drawingPreferencesKey), false, `${fault}: settings are cleared by the confirmed retry`)
    assert.equal(h.records.size, 0)
    assert.equal(h.replayFiles.size, 0)
  }
})

await test('a malformed clear marker never erases work; a confirmed marker retires only after verified removal', async () => {
  for (const marker of ['{', '{"version":1,"kind":"clear"', '{"version":1,"kind":"clear"}', '']) {
    const label = JSON.stringify(marker)
    const h = harness()
    h.records.set(h.fileOf(healthy), JSON.stringify(drawing(healthy)))
    h.kv.set(drawingPreferencesKey, '{"guideOpacity":0.3}')
    h.replayFiles.set('clear.json', marker)
    const view = await h.gallery(h.boot())
    assert.deepEqual(view.ids, [], `${label}: nothing shows as settled`)
    assert.ok(view.reports > 0, `${label}: the library reports a problem`)
    assert.ok(h.records.has(h.fileOf(healthy)), `${label}: the drawing is kept`)
    assert.ok(h.kv.has(drawingPreferencesKey), `${label}: settings are kept`)
    assert.equal(h.replayFiles.get('clear.json'), marker, `${label}: the uncertain marker stays for repair`)
    const store = h.boot()
    await assert.rejects(store.savePreviousWorkSession(drawing('new-drawing'), () => true), `${label}: writes wait`)
    assert.equal(h.records.has(h.fileOf('new-drawing')), false)
    await h.appDeleteAll(store)
    assert.deepEqual((await h.gallery(h.boot())).ids, [], `${label}: a confirmed Delete all still clears`)
    assert.equal(h.records.size, 0)
    assert.equal(h.replayFiles.size, 0)
  }

  const h = harness()
  h.records.set(h.fileOf(healthy), JSON.stringify(drawing(healthy)))
  h.faults.recordRemoveIgnored = true
  assert.equal((await outcome(h.appDeleteAll(h.boot()))).ok, false, 'A delete that silently missed is not success')
  assert.ok(h.replayFiles.has('clear.json'), 'The confirmed marker stays')
  assert.deepEqual((await h.gallery(h.boot())).ids, [], 'The drawing stays hidden while the clear is unfinished')
  h.faults.recordRemoveIgnored = undefined
  assert.deepEqual((await h.gallery(h.boot())).ids, [], 'The next launch finishes the clear')
  assert.equal(h.records.size, 0)
  assert.equal(h.replayFiles.has('clear.json'), false)
})

await test('a published drawing and a different legacy row are reconciled before the row is dropped, in both directions and on ties', async () => {
  // Newer legacy edit over an older published drawing: the edit wins.
  const newer = harness()
  newer.records.set(newer.fileOf(a), JSON.stringify(drawing(a)))
  newer.kv.set(aKey, legacyRow(edited, june2))
  assert.deepEqual((await newer.gallery(newer.boot())).ids, [a])
  const newerA = await newer.boot().readPreviousWorkSession(a)
  assert.deepEqual(paths(newerA), [edited], 'The June 2 legacy edit wins')
  assert.equal(newerA?.updatedAt, june2)
  assert.equal(newer.kv.has(aKey), false)
  assert.equal(newer.replayNames('intents').length, 0)

  // Older legacy row under a newer published drawing: the drawing stays.
  const older = harness()
  older.records.set(older.fileOf(a), JSON.stringify(drawing(a, { strokes: [stroke(edited)], updatedAt: june2 })))
  older.kv.set(aKey, legacyRow(original, june1))
  assert.deepEqual((await older.gallery(older.boot())).ids, [a])
  assert.deepEqual(paths(await older.boot().readPreviousWorkSession(a)), [edited])
  assert.equal(older.kv.has(aKey), false)

  // Equal or missing dates with different marks: keep the local drawing and show the other beside it.
  for (const [label, localAt, rowAt] of [['equal', june1, june1], ['undated', undatedDrawingTime, undefined]] as const) {
    const tie = harness()
    tie.records.set(tie.fileOf(a), JSON.stringify(drawing(a, { strokes: [stroke(edited)], updatedAt: localAt, createdAt: localAt })))
    tie.kv.set(aKey, legacyRow(original, rowAt))
    const first = await tie.gallery(tie.boot())
    assert.equal(first.ids.length, 2, `${label}: both versions are visible`)
    assert.deepEqual(paths(await tie.boot().readPreviousWorkSession(a)), [edited], `${label}: the local drawing keeps its place`)
    const other = first.ids.find((id) => id !== a)!
    assert.deepEqual(paths(await tie.boot().readPreviousWorkSession(other)), [original], `${label}: the legacy version is kept as its own drawing`)
    assert.equal(tie.kv.has(aKey), false)
    assert.deepEqual((await tie.gallery(tie.boot())).ids, first.ids, `${label}: a relaunch adds nothing`)
  }

  // The same legacy row already upgraded at another screen size is not a second drawing.
  const curve = 'M 10 10 L 20 40 L 35 70 L 50 20'
  const resized = harness()
  resized.records.set(resized.fileOf(a), JSON.stringify(normalizeLegacyPracticeAutosave(JSON.parse(legacyRow(curve)), aKey, { width: 500, height: 800 })))
  resized.kv.set(aKey, legacyRow(curve))
  assert.deepEqual((await resized.gallery(resized.boot())).ids, [a], 'No duplicate')
  assert.equal(resized.kv.has(aKey), false)
  assert.equal(resized.replayFiles.size, 0)

  // The historical ID: a newer legacy edit updates that drawing in place, without a second copy.
  const longKey = `${legacyPracticeAutosavePrefix}${'X'.repeat(100)}`
  const historicalId = historicalLegacyPracticeSessionId(longKey)!
  assert.notEqual(historicalId, legacyPracticeSessionId(longKey), 'The fixture uses a distinct historical ID')
  const historical = harness()
  historical.kv.set(previousWorkSessionKey(historicalId), JSON.stringify(drawing(historicalId)))
  historical.kv.set(longKey, legacyRow(edited, june2))
  assert.deepEqual((await historical.gallery(historical.boot())).ids, [historicalId])
  assert.deepEqual(paths(await historical.boot().readPreviousWorkSession(historicalId)), [edited])
  assert.equal(historical.kv.has(longKey), false)
})

await test('a same-time local edit made during a pending upgrade stays in place and the upgrade shows beside it', async () => {
  const h = harness()
  h.kv.set(aKey, legacyRow())
  h.faults.recordWriteFails = (name) => name.startsWith(h.fileOf(a))
  await assert.rejects(h.strictUpgrade(h.boot()), /injected ENOSPC/)
  h.faults.recordWriteFails = undefined
  h.records.set(h.fileOf(a), JSON.stringify(drawing(a, { strokes: [stroke(edited)] })))
  const view = await h.gallery(h.boot())
  assert.equal(view.ids.length, 2, 'Both versions are visible')
  assert.deepEqual(paths(await h.boot().readPreviousWorkSession(a)), [edited], 'The local edit keeps its place')
  const other = view.ids.find((id) => id !== a)!
  assert.deepEqual(paths(await h.boot().readPreviousWorkSession(other)), [original], 'The staged upgrade is its own drawing')
  assert.equal(h.kv.has(aKey), false)
  assert.equal(h.replayNames('intents').length, 0)
  assert.deepEqual((await h.gallery(h.boot())).ids, view.ids, 'A relaunch adds nothing')
})

if (failed.length) {
  console.error(`Library storage protocol: ${failed.length} failed, ${passed.length} passed\n- ${failed.join('\n- ')}`)
  process.exit(1)
}
console.log(`Library storage protocol: ${passed.length} cases passed\n- ${passed.join('\n- ')}`)
