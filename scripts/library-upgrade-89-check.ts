import assert from 'node:assert/strict'
import { createTextDrawing } from '../shared/drawings'
import { undatedDrawingTime } from '../mobile/practiceStorageModel'
import type { PracticeStroke, SavedPracticeSession } from '../mobile/practiceStorageModel'
import { buildDrawingBackup, parseDrawingBackup } from '../mobile/src/data/drawingBackupModel'
import { createDrawingRecords, drawingRecordFileName } from '../mobile/src/data/drawingRecords'
import { drawingCopy, newDrawing } from '../mobile/src/data/drawingSession'
import { createArtFavoritePreference, parseLegacyFavoritePreferences } from '../mobile/src/data/favoritePreference'
import { legacyPracticeSessionId } from '../mobile/src/data/legacyPractice'
import { createLibraryReplayStore, isLibraryReplayRepairError } from '../mobile/src/data/libraryReplay'
import type { LibraryReplayIO } from '../mobile/src/data/libraryReplay'
import { parseLearningProgress } from '../mobile/src/data/localSettings'
import { isPaperKeepsake, makePaperKeepsake, withoutPaperKeepsakes } from '../mobile/src/data/paperKeepsakeModel'
import { createPracticeImageCleanup, drawingImageUris } from '../mobile/src/data/practiceImageCleanup'
import { keepsakeImageFolder, practiceImageFolder, rebasePracticeImageUri } from '../mobile/src/data/practiceSource'
import {
  createPreviousWorkStorage, drawingSignature, openDrawingLease, previousWorkSessionKey,
} from '../mobile/src/data/previousWork'
import {
  artFavoritesKey, drawingPreferencesKey, learningProgressKey, legacyArtFavoritesKey,
  legacyPracticeAutosavePrefix, whoIsDrawingKey,
} from '../mobile/src/data/storageKeys'
import { moveFile, statOf } from './file-times'

const passed: string[] = []
const failed: string[] = []

async function test(name: string, run: () => Promise<void>) {
  try {
    await run()
    passed.push(name)
  } catch (error) {
    failed.push(`${name}: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
  }
}

const marker: PracticeStroke = { path: 'M 10 10 L 200 200', color: '#18243A', width: 12, opacity: 0.9, mode: 'draw' }
const fillStroke: PracticeStroke = { path: 'M 20 20 L 200 20 L 200 200 Z', color: '#62BDE3', width: 12, opacity: 1, mode: 'draw', kind: 'fill' }
const oldDocuments = 'file:///sandbox/old/Documents/'
const currentDocuments = 'file:///sandbox/current/Documents/'

function makeDrawing(id: string, overrides: Partial<SavedPracticeSession> = {}): SavedPracticeSession {
  return {
    ...newDrawing({
      kind: 'drawing', drawingId: 'butterfly', drawingName: 'Butterfly', drawingTheme: 'Animals',
      drawingSvg: '<svg viewBox="0 0 100 100"><path d="M 0 0 L 100 100"/></svg>',
    }),
    sessionId: id,
    createdAt: '2026-06-01T09:00:00.000Z',
    updatedAt: '2026-06-01T09:05:00.000Z',
    strokes: [marker],
    ...overrides,
  }
}

type FaultConfig = {
  failAfterWriteCount?: number
  failIntentPublish?: boolean
  ambiguousIntentPublish?: boolean
  failRecordWriteForId?: string
  ambiguousRecordWriteForId?: string
  failRecordReadForFile?: string
  failLegacyRemoveForKey?: string
  ambiguousLegacyRemoveForKey?: string
  failIntentRemove?: boolean
  freeSpaceBytes?: number
  disallowOverwriteMove?: boolean
}

function createHarness(initial?: {
  kv?: Map<string, string>
  recordFiles?: Map<string, string>
  replayFiles?: Map<string, string>
  photoFiles?: Set<string>
}) {
  const kv = initial?.kv ?? new Map<string, string>()
  const recordFiles = initial?.recordFiles ?? new Map<string, string>()
  const replayFiles = initial?.replayFiles ?? new Map<string, string>()
  const photoFiles = initial?.photoFiles ?? new Set<string>()
  const faults: FaultConfig = { disallowOverwriteMove: true }
  let writeCount = 0

  const replayIO: LibraryReplayIO = {
    async list(subdir) {
      const prefix = subdir ? `${subdir}/` : ''
      const names = new Set<string>()
      for (const path of replayFiles.keys()) {
        if (!path.startsWith(prefix)) continue
        const rest = path.slice(prefix.length)
        const slash = rest.indexOf('/')
        names.add(slash === -1 ? rest : rest.slice(0, slash))
      }
      return [...names]
    },
    exists: async (path) => replayFiles.has(path),
    read: async (path) => replayFiles.get(path) ?? null,
    async write(path, value) {
      writeCount += 1
      if (faults.failAfterWriteCount !== undefined && writeCount >= faults.failAfterWriteCount) {
        throw new Error('Injected replay write failure')
      }
      replayFiles.set(path, value)
    },
    async moveNoOverwrite(from, to) {
      if (faults.disallowOverwriteMove && replayFiles.has(to)) {
        throw new Error(`Atomic publish refused to overwrite existing ${to}`)
      }
      if (!replayFiles.has(from)) throw new Error(`Missing staged source ${from}`)
      if (faults.failIntentPublish) throw new Error('Injected intent publish failure')
      const content = replayFiles.get(from)!
      replayFiles.set(to, content)
      replayFiles.delete(from)
      if (faults.ambiguousIntentPublish) throw new Error('Injected ambiguous intent publish')
    },
    async remove(path) {
      if (path.startsWith('intents/') && faults.failIntentRemove) {
        throw new Error('Injected intent remove failure')
      }
      replayFiles.delete(path)
      const prefix = `${path}/`
      for (const key of [...replayFiles.keys()]) {
        if (key.startsWith(prefix)) replayFiles.delete(key)
      }
    },
    getFreeDiskSpace: async () => faults.freeSpaceBytes ?? 100 * 1024 * 1024,
  }

  const drawingRecords = createDrawingRecords({
    list: async () => [...recordFiles.keys()],
    exists: async (name) => recordFiles.has(name),
    stat: async (name) => statOf(recordFiles, name),
    async read(name) {
      if (faults.failRecordReadForFile === name) throw new Error(`Injected read failure for ${name}`)
      return recordFiles.get(name) ?? null
    },
    async write(name, value) {
      if (faults.failRecordWriteForId && name.startsWith(drawingRecordFileName(faults.failRecordWriteForId))) {
        throw new Error('Injected record write failure')
      }
      recordFiles.set(name, value)
    },
    async move(from, to) {
      assert.ok(recordFiles.has(from), `Missing move source ${from}`)
      moveFile(recordFiles, from, to)
      if (faults.ambiguousRecordWriteForId && to === drawingRecordFileName(faults.ambiguousRecordWriteForId)) {
        throw new Error('Injected ambiguous record publish')
      }
    },
    async remove(name) { recordFiles.delete(name) },
  })

  const storageAdapter = {
    getAllKeys: async () => [...kv.keys()],
    getItem: async (key: string) => kv.get(key) ?? null,
    async setItem(key: string, value: string) { kv.set(key, value) },
    async removeItem(key: string) {
      if (faults.failLegacyRemoveForKey === key) throw new Error('Injected legacy remove failure')
      kv.delete(key)
      if (faults.ambiguousLegacyRemoveForKey === key) throw new Error('Injected ambiguous legacy remove')
    },
  }

  const makeStore = () => {
    const replay = createLibraryReplayStore(replayIO)
    return createPreviousWorkStorage(storageAdapter, drawingRecords, replay)
  }

  const makeCleanup = (store: ReturnType<typeof makeStore>) => createPracticeImageCleanup(currentDocuments, {
    list: async (directory) => [...photoFiles].filter((uri) => uri.startsWith(directory)).map((uri) => uri.slice(directory.length)),
    readReferences: async () => (await store.readSessionsForImageCleanupInQueue()).flatMap(drawingImageUris),
    remove: async (uri) => { photoFiles.delete(uri) },
  })

  return {
    kv, recordFiles, replayFiles, photoFiles, faults,
    makeStore, makeCleanup,
    resetWrites() { writeCount = 0 },
  }
}

await test('synthetic returning family library upgrades cleanly across relaunch and stays 1.x compatible', async () => {
  const h = createHarness()
  const sharedUploadOld = `${oldDocuments}${practiceImageFolder}/family-shared.jpg`
  const sharedUploadCurrent = rebasePracticeImageUri(sharedUploadOld, currentDocuments)
  const keepsakeOld = `${oldDocuments}${keepsakeImageFolder}/paper-star.jpg`
  const keepsakeCurrent = rebasePracticeImageUri(keepsakeOld, currentDocuments)
  h.photoFiles.add(sharedUploadCurrent)
  h.photoFiles.add(keepsakeCurrent)

  const filled = makeDrawing('work-filled', { strokes: [fillStroke, marker], stamp: 'rainbow', finishedAt: '2026-06-02T10:00:00.000Z' })
  const wordArt = createTextDrawing('Maya')
  const words = makeDrawing('work-words', {
    title: 'Maya',
    source: { kind: 'custom', drawingId: wordArt.id, drawingName: 'Maya', drawingTheme: 'My words', drawingSvg: wordArt.svg },
    stamp: 'star', finishedAt: '2026-06-03T10:00:00.000Z',
  })
  const photoDrawing = makeDrawing('work-photo-1', {
    title: 'Beach',
    source: {
      kind: 'upload', drawingId: 'my-photo', drawingName: 'My photo', drawingTheme: 'Local image',
      uploadedImage: { uri: sharedUploadOld, name: 'My photo', width: 1200, height: 900 },
    },
  })
  const photoCopy = { ...drawingCopy(photoDrawing), sessionId: 'work-photo-copy' }
  const paperKeepsake = makePaperKeepsake(makeDrawing('work-paper-1', { strokes: [] }), { uri: keepsakeOld, width: 1000, height: 1000 })
  const activeLesson = makeDrawing('lesson:simple/cat', { strokes: [{ ...marker, lessonStep: 1 }] })
  const completedLesson = makeDrawing('lesson:simple/duck', { strokes: [{ ...marker, lessonStep: 2 }], lessonFinished: true, stamp: 'heart' })

  for (const session of [filled, words, photoDrawing, photoCopy, paperKeepsake, activeLesson, completedLesson]) {
    h.kv.set(previousWorkSessionKey(session.sessionId), JSON.stringify(session))
  }
  // Undated 1.1 legacy autosave (no updatedAt)
  const legacyKey = `${legacyPracticeAutosavePrefix}line-paths`
  h.kv.set(legacyKey, JSON.stringify({
    drawingId: 'line-paths', drawingName: 'Line Paths',
    strokes: [{ path: 'M 20 40 L 60 80', color: '#18243A', width: 2, opacity: 0.9, mode: 'draw' }],
  }))
  h.kv.set(whoIsDrawingKey, 'detailed')
  h.kv.set(drawingPreferencesKey, JSON.stringify({ version: 1, favoriteIds: ['curated-flower-head-008', 'bunny'], recentIds: ['bunny'] }))
  h.kv.set(legacyArtFavoritesKey, JSON.stringify(['cat']))
  h.kv.set(learningProgressKey, JSON.stringify({
    version: 1, completedLessonIds: ['simple/duck'], stepByLessonId: { 'simple/cat': 1, 'simple/duck': 2 },
  }))

  const store1 = h.makeStore()
  const loaded1 = await store1.loadPreviousWorkSessionsWithLegacyMigration({ width: 200, height: 400 })
  assert.equal(loaded1.length, 8)
  const migrated = loaded1.find((s) => s.sessionId === 'legacy-line-paths')
  assert.ok(migrated, 'Legacy autosave migrated')
  assert.equal(migrated.updatedAt, undatedDrawingTime, 'Undated legacy autosave keeps undatedDrawingTime without guessing wall clock')
  assert.equal(h.kv.has(legacyKey), false, 'Legacy autosave removed after verified upgrade')
  assert.equal(h.replayFiles.size, 0, 'Replay intent and staged inputs cleaned up after verification')

  // Relaunch twice and verify identical readable library
  const store2 = h.makeStore()
  const loaded2 = await store2.loadPreviousWorkSessionsWithLegacyMigration({ width: 200, height: 400 })
  const store3 = h.makeStore()
  const loaded3 = await store3.loadPreviousWorkSessionsWithLegacyMigration({ width: 200, height: 400 })
  assert.deepEqual(loaded2, loaded1)
  assert.deepEqual(loaded3, loaded1)

  // Favorites, style, and lesson progress preserved without destructive downgrade
  const favs = createArtFavoritePreference(async (k) => h.kv.get(k) ?? null, async (k, v) => { h.kv.set(k, v) })
  assert.deepEqual((await favs.read()).value, ['cat', 'flower', 'bunny'])
  assert.equal(h.kv.get(whoIsDrawingKey), 'detailed')
  assert.deepEqual(parseLearningProgress(h.kv.get(learningProgressKey) ?? null), {
    version: 1, completedLessonIds: ['simple/duck'], stepByLessonId: { 'simple/cat': 1, 'simple/duck': 2 },
  })
  assert.deepEqual(parseLegacyFavoritePreferences(h.kv.get(drawingPreferencesKey) ?? null).favoriteIds, ['curated-flower-head-008', 'bunny'])

  // Shared photo survives deleting one copy; keepsake photo stays safe
  await store3.queuePreviousWorkWrite(async () => {
    await store3.deleteSessionInQueue(photoCopy.sessionId)
    await h.makeCleanup(store3).sweep([sharedUploadCurrent, keepsakeCurrent])
  })
  assert.ok(h.photoFiles.has(sharedUploadCurrent), 'Shared photo retained while original still references it')
  assert.ok(h.photoFiles.has(keepsakeCurrent), 'Keepsake photo retained')

  // Compatible 1.x view sees non-keepsake drawings and backup round-trips cleanly
  const v1View = withoutPaperKeepsakes(await store3.loadPreviousWorkSessions())
  assert.equal(v1View.some(isPaperKeepsake), false)
  assert.equal(v1View.length, 6)
  const backup = await buildDrawingBackup({
    drawings: await store3.loadPreviousWorkSessions(),
    progress: parseLearningProgress(h.kv.get(learningProgressKey) ?? null),
    artFavorites: JSON.parse(h.kv.get(artFavoritesKey)!),
    legacyFavorites: parseLegacyFavoritePreferences(h.kv.get(drawingPreferencesKey) ?? null).favoriteIds,
  }, (uri) => rebasePracticeImageUri(uri, currentDocuments), async () => ({ extension: 'jpg', base64: 'AAAA' }))
  assert.equal(parseDrawingBackup(JSON.stringify(backup)).drawings.length, 7)
})

await test('failure injection at every durable boundary replays idempotently without restarting and across two relaunches', async () => {
  const legacyKey = `${legacyPracticeAutosavePrefix}boundary-test`
  const legacyPayload = JSON.stringify({
    drawingId: 'butterfly', drawingName: 'Butterfly', updatedAt: '2026-05-01T08:00:00.000Z',
    strokes: [{ path: 'M 10 20 L 30 40', color: '#18243A', width: 4, opacity: 0.9, mode: 'draw' }],
  })
  const expectedId = legacyPracticeSessionId(legacyKey)

  const boundaries: Array<{ label: string; setup: (h: ReturnType<typeof createHarness>) => void; clear: (h: ReturnType<typeof createHarness>) => void }> = [
    {
      label: 'fail during staged input write',
      setup: (h) => { h.faults.failAfterWriteCount = 1 },
      clear: (h) => { h.faults.failAfterWriteCount = undefined },
    },
    {
      label: 'fail insufficient disk space before commit',
      setup: (h) => { h.faults.freeSpaceBytes = 128 },
      clear: (h) => { h.faults.freeSpaceBytes = 100 * 1024 * 1024 },
    },
    {
      label: 'fail intent publish',
      setup: (h) => { h.faults.failIntentPublish = true },
      clear: (h) => { h.faults.failIntentPublish = false },
    },
    {
      label: 'ambiguous intent publish (succeeded on disk then threw)',
      setup: (h) => { h.faults.ambiguousIntentPublish = true },
      clear: (h) => { h.faults.ambiguousIntentPublish = false },
    },
    {
      label: 'fail target drawing write after intent published',
      setup: (h) => { h.faults.failRecordWriteForId = expectedId },
      clear: (h) => { h.faults.failRecordWriteForId = undefined },
    },
    {
      label: 'ambiguous target drawing write (published then threw)',
      setup: (h) => { h.faults.ambiguousRecordWriteForId = expectedId },
      clear: (h) => { h.faults.ambiguousRecordWriteForId = undefined },
    },
    {
      label: 'fail readback verification after target write',
      setup: (h) => { h.faults.failRecordReadForFile = drawingRecordFileName(expectedId) },
      clear: (h) => { h.faults.failRecordReadForFile = undefined },
    },
    {
      label: 'fail legacy key removal after target verified',
      setup: (h) => { h.faults.failLegacyRemoveForKey = legacyKey },
      clear: (h) => { h.faults.failLegacyRemoveForKey = undefined },
    },
    {
      label: 'ambiguous legacy key removal (removed then threw)',
      setup: (h) => { h.faults.ambiguousLegacyRemoveForKey = legacyKey },
      clear: (h) => { h.faults.ambiguousLegacyRemoveForKey = undefined },
    },
    {
      label: 'fail intent removal after output and legacy removal verified',
      setup: (h) => { h.faults.failIntentRemove = true },
      clear: (h) => { h.faults.failIntentRemove = false },
    },
  ]

  for (const mode of ['in-process-retry', 'double-relaunch'] as const) {
    for (const boundary of boundaries) {
      const h = createHarness()
      h.kv.set(legacyKey, legacyPayload)
      boundary.setup(h)
      const store = h.makeStore()
      await assert.rejects(
        store.queuePreviousWorkWrite(() => store.migrateLegacyPracticeAutosavesInQueue({ width: 200, height: 400 }, () => true, true)),
        /.+/,
        `${mode} / ${boundary.label} should fail`,
      )
      boundary.clear(h)

      if (mode === 'in-process-retry') {
        const loaded = await store.loadPreviousWorkSessionsWithLegacyMigration({ width: 200, height: 400 })
        assert.equal(loaded.length, 1, `${mode} / ${boundary.label}: single migrated drawing`)
        assert.equal(loaded[0].sessionId, expectedId)
        assert.equal(h.kv.has(legacyKey), false)
        assert.equal(h.replayFiles.size, 0, `${mode} / ${boundary.label}: intent & staging cleaned`)
      } else {
        const relaunch1 = h.makeStore()
        const loaded1 = await relaunch1.loadPreviousWorkSessionsWithLegacyMigration({ width: 200, height: 400 })
        assert.equal(loaded1.length, 1, `${mode} / ${boundary.label}: relaunch 1 has single migrated drawing`)
        assert.equal(loaded1[0].sessionId, expectedId)
        assert.equal(h.kv.has(legacyKey), false)
        assert.equal(h.replayFiles.size, 0)

        const relaunch2 = h.makeStore()
        const loaded2 = await relaunch2.loadPreviousWorkSessionsWithLegacyMigration({ width: 200, height: 400 })
        assert.deepEqual(loaded2, loaded1, `${mode} / ${boundary.label}: relaunch 2 is identical`)
      }
    }
  }
})

await test('uncommitted staging without a published intent is never published', async () => {
  const h = createHarness()
  const stagedSession = makeDrawing('work-uncommitted')
  h.replayFiles.set('staging/op-orphan/input.json', JSON.stringify({
    kind: 'legacy-autosave-upgrade',
    legacyKey: `${legacyPracticeAutosavePrefix}orphan`,
    targetSessionId: stagedSession.sessionId,
    session: stagedSession,
  }))
  h.replayFiles.set('staging/op-orphan/intent.pending', JSON.stringify({ version: 1, operationId: 'op-orphan' }))
  const store = h.makeStore()
  const sessions = await store.loadPreviousWorkSessions()
  assert.deepEqual(sessions, [], 'Uncommitted staging must not publish a drawing')
  assert.equal(await store.readPreviousWorkSession(stagedSession.sessionId), null)
})

await test('competing save and delete after interrupted upgrade replay first and recheck preconditions without reviving deleted copy', async () => {
  const h = createHarness()
  const legacyKey = `${legacyPracticeAutosavePrefix}compete`
  const expectedId = legacyPracticeSessionId(legacyKey)
  h.kv.set(legacyKey, JSON.stringify({
    drawingId: 'butterfly', drawingName: 'Butterfly', updatedAt: '2026-05-01T08:00:00.000Z',
    strokes: [{ path: 'M 10 20 L 30 40', color: '#18243A', width: 4, opacity: 0.9, mode: 'draw' }],
  }))
  // Interrupt after target write, before legacy key removal
  h.faults.failLegacyRemoveForKey = legacyKey
  const store = h.makeStore()
  await assert.rejects(store.queuePreviousWorkWrite(() =>
    store.migrateLegacyPracticeAutosavesInQueue({ width: 200, height: 400 }, () => true, true)))
  h.faults.failLegacyRemoveForKey = undefined

  // Competing leased save with stale null base must replay first, then recheck preconditions -> 'changed'
  const staleLease = openDrawingLease(expectedId, null)
  const competingDraft = makeDrawing(expectedId, { title: 'Competing overwrite' })
  const writeStatus = await store.queuePreviousWorkWrite(() => store.writeLeasedInQueue(staleLease, competingDraft, () => true))
  assert.equal(writeStatus, 'changed', 'Competing save must recheck lease after replay and not overwrite upgraded drawing')
  assert.equal(h.kv.has(legacyKey), false, 'Replay finished removing legacy key')
  assert.equal(h.replayFiles.size, 0, 'Replay removed intent after verification')

  // Now interrupt another upgrade and issue a competing delete
  const legacyKey2 = `${legacyPracticeAutosavePrefix}compete-delete`
  const expectedId2 = legacyPracticeSessionId(legacyKey2)
  h.kv.set(legacyKey2, JSON.stringify({
    drawingId: 'butterfly', drawingName: 'Butterfly', updatedAt: '2026-05-02T08:00:00.000Z',
    strokes: [{ path: 'M 10 20 L 30 40', color: '#18243A', width: 4, opacity: 0.9, mode: 'draw' }],
  }))
  h.faults.failLegacyRemoveForKey = legacyKey2
  await assert.rejects(store.queuePreviousWorkWrite(() =>
    store.migrateLegacyPracticeAutosavesInQueue({ width: 200, height: 400 }, () => true, true)))
  h.faults.failLegacyRemoveForKey = undefined

  await store.queuePreviousWorkWrite(() => store.deleteSessionInQueue(expectedId2))
  assert.equal(await store.readPreviousWorkSession(expectedId2), null, 'Deleted upgraded drawing stays deleted')
  assert.equal(h.kv.has(legacyKey2), false, 'Legacy key cannot revive deleted drawing')
  assert.equal(h.replayFiles.size, 0)
  // Relaunch confirms deleted drawing never returns
  const relaunched = h.makeStore()
  assert.equal(await relaunched.readPreviousWorkSession(expectedId2), null)
})

await test('corrupt intent or missing dependency surfaces repair error, never returns old fallback as success, and preserves independent work', async () => {
  const h = createHarness()
  const independent = makeDrawing('work-safe-independent', { title: 'Safe independent drawing' })
  const affected = makeDrawing('legacy-broken', { title: 'Old fallback copy' })
  h.kv.set(previousWorkSessionKey(independent.sessionId), JSON.stringify(independent))
  h.kv.set(previousWorkSessionKey(affected.sessionId), JSON.stringify(affected))
  // Valid intent pointing to missing staged input
  h.replayFiles.set('intents/op-missing-dep.json', JSON.stringify({
    version: 1,
    operationId: 'op-missing-dep',
    kind: 'legacy-autosave-upgrade',
    targetSessionIds: [affected.sessionId],
    targetStorageKeys: [`${legacyPracticeAutosavePrefix}broken`],
    referencedImageUris: [],
    inputDigest: 'deadbeef',
    stagedInputFile: 'staging/op-missing-dep/input.json',
  }))

  const store = h.makeStore()
  // Affected drawing MUST surface repair error, never silently return old fallback copy
  await assert.rejects(store.readPreviousWorkSession(affected.sessionId), isLibraryReplayRepairError)
  // Independent drawing MUST still be readable and writable!
  assert.equal((await store.readPreviousWorkSession(independent.sessionId))?.title, 'Safe independent drawing')
  const updatedIndependent = { ...independent, title: 'Edited independent drawing', updatedAt: '2026-06-05T09:00:00.000Z' }
  const independentLease = openDrawingLease(independent.sessionId, await store.readPreviousWorkSession(independent.sessionId))
  assert.equal(await store.queuePreviousWorkWrite(() => store.writeLeasedInQueue(independentLease, updatedIndependent, () => true)), 'current')
  assert.equal((await store.readPreviousWorkSession(independent.sessionId))?.title, 'Edited independent drawing')

  // Gallery load reports unreadable for repair/Retry while showing independent readable work
  let unreadableCount = 0
  const gallery = await store.loadPreviousWorkSessionsWithLegacyMigration({ width: 200, height: 400 }, () => true, () => { unreadableCount += 1 })
  assert.equal(unreadableCount >= 1, true, 'Gallery surfaces repair notice for missing dependency')
  assert.deepEqual(gallery.map((s) => s.sessionId), [independent.sessionId], 'Gallery shows safe independent work, not affected fallback')

  // Image cleanup refuses to run when a corrupt/missing-dependency intent exists
  const orphanPhoto = `${currentDocuments}${practiceImageFolder}/do-not-delete.jpg`
  h.photoFiles.add(orphanPhoto)
  await assert.rejects(h.makeCleanup(store).sweep(), isLibraryReplayRepairError)
  assert.ok(h.photoFiles.has(orphanPhoto), 'Cleanup skips deletion when replay has repair error')

  // A damaged intent whose scope can't be established blocks the whole library: nothing is shown as independent,
  // nothing is written, and cleanup stays off.
  h.replayFiles.set('intents/op-corrupt.json', '{corrupt json')
  let unreadableCorrupt = 0
  const gallery2 = await store.loadPreviousWorkSessionsWithLegacyMigration({ width: 200, height: 400 }, () => true, () => { unreadableCorrupt += 1 })
  assert.equal(unreadableCorrupt >= 1, true)
  assert.deepEqual(gallery2, [], 'Unknown damaged intent hides work whose independence is unknown')
  await assert.rejects(store.readPreviousWorkSession(independent.sessionId), isLibraryReplayRepairError)
  await assert.rejects(h.makeCleanup(store).sweep(), isLibraryReplayRepairError)
  assert.ok(h.photoFiles.has(orphanPhoto))
})

await test('photo cleanup never collects photos referenced by primary, previous, legacy, staged, or leased rows', async () => {
  const h = createHarness()
  const primaryPhoto = `${currentDocuments}${practiceImageFolder}/primary.jpg`
  const previousPhoto = `${currentDocuments}${practiceImageFolder}/previous.jpg`
  const legacyPhoto = `${currentDocuments}${practiceImageFolder}/legacy.jpg`
  const stagedPhoto = `${currentDocuments}${practiceImageFolder}/staged.jpg`
  const leasedPhoto = `${currentDocuments}${practiceImageFolder}/leased.jpg`
  const orphanPhoto = `${currentDocuments}${practiceImageFolder}/orphan.jpg`
  for (const uri of [primaryPhoto, previousPhoto, legacyPhoto, stagedPhoto, leasedPhoto, orphanPhoto]) {
    h.photoFiles.add(uri)
  }

  const withPhoto = (id: string, uri: string) => makeDrawing(id, {
    source: {
      kind: 'upload', drawingId: 'my-photo', drawingName: 'My photo', drawingTheme: 'Local image',
      uploadedImage: { uri, name: 'My photo', width: 800, height: 600 },
    },
  })

  const id = 'work-multi-copy'
  const fileName = drawingRecordFileName(id)
  h.recordFiles.set(fileName, JSON.stringify(withPhoto(id, primaryPhoto)))
  h.recordFiles.set(fileName + '.previous', JSON.stringify(withPhoto(id, previousPhoto)))
  h.kv.set(previousWorkSessionKey(id), JSON.stringify(withPhoto(id, legacyPhoto)))
  // Staged input referencing stagedPhoto (not yet committed)
  h.replayFiles.set('staging/op-in-flight/input.json', JSON.stringify({
    kind: 'legacy-autosave-upgrade',
    legacyKey: `${legacyPracticeAutosavePrefix}staged-photo`,
    targetSessionId: 'legacy-staged-photo',
    session: withPhoto('legacy-staged-photo', stagedPhoto),
  }))

  const store = h.makeStore()
  const cleanup = h.makeCleanup(store)
  const releaseLease = cleanup.acquire([leasedPhoto])
  await store.queuePreviousWorkWrite(() => cleanup.sweep())

  assert.ok(h.photoFiles.has(primaryPhoto), 'Primary copy photo kept')
  assert.ok(h.photoFiles.has(previousPhoto), 'Previous copy photo kept')
  assert.ok(h.photoFiles.has(legacyPhoto), 'Legacy AsyncStorage row photo kept')
  assert.ok(h.photoFiles.has(stagedPhoto), 'Staged input photo kept')
  assert.ok(h.photoFiles.has(leasedPhoto), 'Leased photo kept')
  assert.equal(h.photoFiles.has(orphanPhoto), false, 'Truly unreferenced orphan removed')
  releaseLease()

  // Corrupt .previous file makes scan incomplete -> skip cleanup!
  const safeOrphan = `${currentDocuments}${practiceImageFolder}/safe-on-bad-scan.jpg`
  h.photoFiles.add(safeOrphan)
  h.recordFiles.set(fileName + '.previous', '{corrupt previous')
  await assert.rejects(store.queuePreviousWorkWrite(() => cleanup.sweep()))
  assert.ok(h.photoFiles.has(safeOrphan), 'Corrupt .previous row aborts cleanup scan')
})

await test('duplicate legacy and deleted rows never create duplicates or revive deleted drawings', async () => {
  const h = createHarness()
  const existing = makeDrawing('legacy-dup-drawing', { title: 'Already upgraded newer copy', updatedAt: '2026-07-01T10:00:00.000Z' })
  h.recordFiles.set(drawingRecordFileName(existing.sessionId), JSON.stringify(existing))
  const legacyKey = `${legacyPracticeAutosavePrefix}dup-drawing`
  h.kv.set(legacyKey, JSON.stringify({
    drawingId: 'butterfly', drawingName: 'Old legacy copy', updatedAt: '2026-05-01T08:00:00.000Z',
    strokes: [{ path: 'M 1 1 L 5 5', color: '#18243A', width: 2, opacity: 0.9, mode: 'draw' }],
  }))
  const store = h.makeStore()
  const loaded = await store.loadPreviousWorkSessionsWithLegacyMigration({ width: 200, height: 400 })
  assert.equal(loaded.length, 1, 'No duplicate created when target already exists')
  assert.equal(loaded[0].title, 'Already upgraded newer copy', 'Existing newer copy preserved without silent replacement')
  assert.equal(drawingSignature(loaded[0]), drawingSignature(existing))
  assert.equal(h.kv.has(legacyKey), false, 'Lingering duplicate legacy key removed')
})

await test('a durable clear marker supersedes the sole pending intent, and a second intent is refused', async () => {
  const h = createHarness()
  const replay = createLibraryReplayStore({
    async list(subdir) {
      const prefix = subdir ? `${subdir}/` : ''
      return [...new Set([...h.replayFiles.keys()].filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length).split('/')[0]))]
    },
    exists: async (p) => h.replayFiles.has(p),
    read: async (p) => h.replayFiles.get(p) ?? null,
    write: async (p, v) => { h.replayFiles.set(p, v) },
    moveNoOverwrite: async (from, to) => { h.replayFiles.set(to, h.replayFiles.get(from)!); h.replayFiles.delete(from) },
    remove: async (p) => { for (const k of [...h.replayFiles.keys()]) if (k === p || k.startsWith(`${p}/`)) h.replayFiles.delete(k) },
  })
  await replay.stageAndPublish({
    operationId: 'op-aaa-upgrade',
    kind: 'legacy-autosave-upgrade',
    targetSessionIds: ['work-1'],
    targetStorageKeys: [],
    referencedImageUris: [],
    payload: JSON.stringify({ note: 'upgrade' }),
  })
  await assert.rejects(replay.stageAndPublish({
    operationId: 'op-bbb-upgrade',
    kind: 'legacy-autosave-upgrade',
    targetSessionIds: ['work-2'],
    targetStorageKeys: [],
    referencedImageUris: [],
    payload: JSON.stringify({ note: 'second' }),
  }), isLibraryReplayRepairError, 'Only one intent can be published at a time')
  await replay.beginClear()
  assert.equal((await replay.listPending()).clear, 'confirmed')
  await assert.rejects(replay.stageAndPublish({
    operationId: 'op-ccc-upgrade',
    kind: 'legacy-autosave-upgrade',
    targetSessionIds: ['work-3'],
    targetStorageKeys: [],
    referencedImageUris: [],
    payload: JSON.stringify({ note: 'during clear' }),
  }), isLibraryReplayRepairError, 'Nothing new is published while a clear is unfinished')
  await replay.clearOperations()
  await replay.endClear()
  assert.deepEqual([...h.replayFiles.keys()], [], 'Clear removes the superseded intent and its staging')
})

if (failed.length) {
  console.error(`Library upgrade #89: ${failed.length} failed, ${passed.length} passed\n- ${failed.join('\n- ')}`)
  process.exit(1)
}
console.log(`Library upgrade #89: ${passed.length} cases passed\n- ${passed.join('\n- ')}`)
