// Settings and backup restore against the library's Delete all, through the real nativeStorage.ts and
// drawingBackup.ts over in-memory Expo and AsyncStorage fakes. Synthetic data only.
import assert from 'node:assert/strict'
import type { DrawingLesson } from '../shared/lessons/drawingLessons'
import { newDrawing } from '../mobile/src/data/drawingSession'
import { isLibraryReplayRepairError } from '../mobile/src/data/libraryReplay'
import { openDrawingLease } from '../mobile/src/data/previousWork'
import { artFavoritesKey, drawingPreferencesKey, learningProgressKey, modePreferenceKey, pendingRestoreReceiptKey } from '../mobile/src/data/storageKeys'
import { backupJson, nativeEnv, recordRoot, replayRoot, withinTurns } from './native-storage-fakes'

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
async function rejection(promise: Promise<unknown>, label: string) {
  try { await withinTurns(promise, label) } catch (error) { return error }
  throw new Error(`${label} should have been held`)
}

const drawingA = { ...newDrawing({ kind: 'drawing', drawingId: 'butterfly', drawingName: 'Butterfly', drawingTheme: 'Animals' }), sessionId: 'family-a' }
drawingA.strokes = [{ path: 'M 10 10 L 50 20', color: '#18243A', width: 4, opacity: 1, mode: 'draw' }]
const oldPreferences = JSON.stringify({ version: 1, favoriteIds: ['butterfly'], recentIds: ['butterfly'] })
const oldProgress = JSON.stringify({ version: 1, completedLessonIds: ['circle'], stepByLessonId: { circle: 2 } })

/** A household with a drawing and settings, then a Delete all confirmed and stopped by a failed record removal. */
async function committedClearStopped() {
  const env = nativeEnv()
  const store = env.native.previousWorkStorage
  assert.equal(await store.savePreviousWorkSession(drawingA, () => true), true)
  env.kv.set(drawingPreferencesKey, oldPreferences)
  env.kv.set(learningProgressKey, oldProgress)
  env.kv.set(modePreferenceKey, '"camera"')
  env.faults.removeFails = (uri) => uri.startsWith(recordRoot)
  await rejection(store.queuePreviousWorkWrite(() => store.clearAllSessionsInQueue()), 'Delete all')
  assert.equal(env.markers().length, 1, 'The confirmed marker stays for replay')
  return env
}

await test('during an unfinished confirmed clear no setting is written; the first read finishes the clear', async () => {
  const env = await committedClearStopped()
  const { native } = env
  // Writes queued while the clear is unfinished, from any screen, are held and never land.
  const held = await rejection(native.writeLocalSetting(drawingPreferencesKey, () => oldPreferences, () => true), 'preferences write')
  assert.ok(isLibraryReplayRepairError(held))
  await rejection(native.writeLocalSetting(learningProgressKey, () => oldProgress, () => true), 'progress write')
  await rejection(native.removeLocalSettingInQueue(pendingRestoreReceiptKey), 'receipt remove in queue')
  assert.equal(env.kv.has(drawingPreferencesKey), false)
  assert.equal(env.kv.has(learningProgressKey), false)
  // A cold launch reads settings first: the clear finishes before the read, so nothing old comes back.
  env.faults.removeFails = undefined
  assert.equal(await withinTurns(native.readLocalSetting(drawingPreferencesKey), 'read'), null)
  assert.deepEqual(env.markers(), [], 'The clear completed')
  assert.equal([...env.files.keys()].some((uri) => uri.startsWith(recordRoot)), false, 'The drawing is gone')
  // After it, new choices save normally and only they exist.
  await withinTurns(native.writeLocalSetting(drawingPreferencesKey, () => JSON.stringify({ version: 1, favoriteIds: ['fish'], recentIds: [] }), () => true), 'fresh write')
  assert.deepEqual(JSON.parse(env.kv.get(drawingPreferencesKey)!).favoriteIds, ['fish'])
})

await test('favorites never migrate or toggle back while a clear is unfinished; afterwards they start empty', async () => {
  const env = await committedClearStopped()
  env.kv.set('tracebuddy.artFavorites.v1', JSON.stringify(['butterfly'])) // Left behind by an older build's cache.
  env.faults.removeFails = undefined
  const toggled = await withinTurns(env.native.artFavoritePreference.toggle('fish'), 'toggle')
  assert.deepEqual(toggled.value, ['fish'], 'The clear finished first, so the old favorite is gone')
  assert.deepEqual(env.markers(), [])
})

await test('a damaged clear marker holds settings reads and writes and removes nothing', async () => {
  const env = nativeEnv()
  env.kv.set(drawingPreferencesKey, oldPreferences)
  env.kv.set(pendingRestoreReceiptKey, '{"version":1,"scope":"drawing backups","title":"t","detail":"d"}')
  env.files.set(`${replayRoot}clear.json`, '{')
  await rejection(env.native.readLocalSetting(drawingPreferencesKey), 'read')
  await rejection(env.native.writeLocalSetting(learningProgressKey, () => oldProgress, () => true), 'write')
  await rejection(env.native.removeLocalSetting(pendingRestoreReceiptKey), 'remove')
  await rejection(env.native.artFavoritePreference.read(), 'favorites read')
  assert.equal(env.kv.get(drawingPreferencesKey), oldPreferences, 'Nothing is removed on a damaged marker alone')
  assert.ok(env.kv.has(pendingRestoreReceiptKey), 'Damaged clear marker refuses to remove pendingRestoreReceiptKey')
  assert.equal(env.kv.has(artFavoritesKey), false, 'No favorites migration')
  assert.equal(env.kv.has(learningProgressKey), false)
  assert.deepEqual(env.markers(), [`${replayRoot}clear.json`])
})

const nothingRestored = { added: 0, updated: 0, unchanged: 0, skipped: 0, conflicts: 0, restartConflicts: 0, incomplete: 0, missingPhotos: 0, unfinished: 0, settingsFailed: false }

await test('a settings-only restore waits for admission: a damaged marker writes nothing', async () => {
  const env = nativeEnv()
  env.files.set(`${replayRoot}clear.json`, '{')
  const backup = env.backupModule(await backupJson({ artFavorites: ['fish'] }))
  const error = await rejection(backup.pickAndRestoreDrawingBackup(), 'restore')
  assert.ok(isLibraryReplayRepairError(error) && error.reason === 'corrupt-clear-marker', 'The block is reported, not a zero-count success')
  assert.equal(env.kv.has(artFavoritesKey), false)
  assert.equal(env.kv.has(learningProgressKey), false)
  assert.deepEqual(env.markers(), [`${replayRoot}clear.json`])
})

await test('a mixed restore waits for unrelated unfinished work and writes neither drawings nor settings', async () => {
  const env = nativeEnv()
  env.files.set(`${replayRoot}intents/legacy-upgrade-unknown.json`, '!')
  const backup = env.backupModule(await backupJson({ artFavorites: ['fish'], drawings: [drawingA] }))
  const error = await rejection(backup.pickAndRestoreDrawingBackup(), 'restore')
  assert.ok(isLibraryReplayRepairError(error))
  assert.equal(env.kv.has(artFavoritesKey), false)
  assert.equal([...env.files.keys()].some((uri) => uri.startsWith(recordRoot)), false)
})

await test('a restore after a stopped confirmed clear finishes the clear first, then imports into the empty library', async () => {
  const env = await committedClearStopped()
  env.faults.removeFails = undefined
  const backup = env.backupModule(await backupJson({ artFavorites: ['fish'] }))
  const result = await withinTurns(backup.pickAndRestoreDrawingBackup(), 'restore')
  assert.deepEqual(result, nothingRestored)
  assert.deepEqual(env.markers(), [])
  assert.deepEqual(JSON.parse(env.kv.get(artFavoritesKey)!), ['fish'])
  assert.equal(env.kv.has(drawingPreferencesKey), false, 'Cleared preferences stay cleared')
  assert.equal([...env.files.keys()].some((uri) => uri.startsWith(recordRoot)), false)
})

await test('normal restores still work, twice, with drawings and settings', async () => {
  const env = nativeEnv()
  const json = await backupJson({ artFavorites: ['fish'], drawings: [drawingA] })
  const first = await withinTurns(env.backupModule(json).pickAndRestoreDrawingBackup(), 'restore')
  assert.equal(first?.added, 1)
  const second = await withinTurns(env.backupModule(json).pickAndRestoreDrawingBackup(), 'restore again')
  assert.deepEqual(second, { ...nothingRestored, unchanged: 1 })
  assert.deepEqual(JSON.parse(env.kv.get(artFavoritesKey)!), ['fish'])
})

const lesson = { id: 'simple/cat', steps: [{ say: 'Start' }, { say: 'Middle' }, { say: 'Finish' }] } as unknown as DrawingLesson

await test('after a transient fault lifts, current choices and lesson progress save in call order; stale ones never return', async () => {
  const env = await committedClearStopped()
  const { native, lessons } = env
  // While the fault lasts each call is held, and nothing lands.
  await rejection(native.writeLocalSetting(modePreferenceKey, () => '"paper"', () => true), 'mode while failing')
  await rejection(lessons.saveLessonProgress(lesson, 1, false, openDrawingLease('lesson:simple/cat', null), () => true), 'progress while failing')
  assert.equal(env.kv.has(modePreferenceKey), false, 'Nothing written over the unfinished clear')
  assert.equal(env.markers().length, 1)

  // The fault lifts. No separate read happens first: the next calls themselves finish the clear.
  env.faults.removeFails = undefined
  const calls = [
    native.writeLocalSetting(drawingPreferencesKey, () => oldPreferences, () => false), // Captured before Clear: stale.
    native.writeLocalSetting(modePreferenceKey, () => '"paper"', () => true),
    lessons.saveLessonProgress(lesson, 1, false, openDrawingLease('lesson:simple/cat', null), () => true),
    native.writeLocalSetting(modePreferenceKey, () => '"camera"', () => true),
    native.readLocalSetting(modePreferenceKey),
  ]
  const results = await withinTurns(Promise.all(calls), 'calls after the fault')
  assert.equal(results[0], false, 'The stale write is skipped')
  assert.equal(results[4], '"camera"', 'A read after two writes sees the later one')
  assert.deepEqual(env.markers(), [], 'The clear completed')
  assert.equal([...env.files.keys()].some((uri) => uri.startsWith(recordRoot)), false, 'The drawing is gone')
  assert.equal(env.kv.get(modePreferenceKey), '"camera"', 'Writes landed in call order')
  assert.equal(env.kv.has(drawingPreferencesKey), false, 'Cleared preferences stay cleared')
  const progress = JSON.parse(env.kv.get(learningProgressKey)!)
  assert.equal(progress.completedLessonIds?.includes?.('circle') ?? false, false, 'Old lesson progress is not revived')
  assert.equal(progress.stepByLessonId?.circle, undefined)
  assert.equal(progress.stepByLessonId?.[lesson.id], 1, 'The current lesson step saved')
})

await test('a clear that keeps failing holds every settings call and each one retries it', async () => {
  const env = await committedClearStopped()
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await rejection(env.native.writeLocalSetting(modePreferenceKey, () => '"paper"', () => true), `write ${attempt}`)
    await rejection(env.lessons.saveLessonProgress(lesson, 2, false, openDrawingLease('lesson:simple/cat', null), () => true), `progress ${attempt}`)
  }
  assert.equal(env.markers().length, 1)
  assert.equal(env.kv.has(learningProgressKey), false)
  assert.equal(env.kv.has(modePreferenceKey), false)
  // A damaged marker is never settled by a settings call.
  const damaged = nativeEnv()
  damaged.kv.set(learningProgressKey, oldProgress)
  damaged.files.set(`${replayRoot}clear.json`, '{')
  await rejection(damaged.lessons.saveLessonProgress(lesson, 1, false, openDrawingLease('lesson:simple/cat', null), () => true), 'progress on a damaged marker')
  assert.equal(damaged.kv.get(learningProgressKey), oldProgress)
  assert.deepEqual(damaged.markers(), [`${replayRoot}clear.json`])
})

if (failed.length) {
  console.error(`Native settings and clear: ${failed.length} failed, ${passed.length} passed\n- ${failed.join('\n- ')}`)
  process.exit(1)
}
console.log(`Native settings and clear: ${passed.length} cases passed\n- ${passed.join('\n- ')}`)
