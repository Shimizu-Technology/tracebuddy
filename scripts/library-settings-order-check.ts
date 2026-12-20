// Standalone settings against backup, restore, lesson restart and Clear all, through the real nativeStorage.ts,
// drawingBackup.ts and lessonStorage.ts over in-memory fakes. A delayed clear marker read must not let a later caller
// take the preferences turn first, and an obsolete lesson action must not write progress after Clear all.
// Synthetic data only.
import assert from 'node:assert/strict'
import type { DrawingLesson } from '../shared/lessons/drawingLessons'
import { newDrawing } from '../mobile/src/data/drawingSession'
import { openDrawingLease } from '../mobile/src/data/previousWork'
import * as keys from '../mobile/src/data/storageKeys'
import { backupJson, nativeEnv, recordRoot, replayRoot, withinTurns } from './native-storage-fakes'
import { loadHookModule } from './paper-hook-harness'

const { artFavoritesKey, learningProgressKey, modePreferenceKey } = keys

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
const settle = async () => { for (let i = 0; i < 50; i += 1) await new Promise<void>((resolve) => setImmediate(resolve)) }
type Env = ReturnType<typeof nativeEnv>

/** Holds every clear marker lookup until `release`, as a slow disk would. */
function delayMarkerReads(env: Env) {
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  env.faults.readGate = (uri) => uri.startsWith(`${replayRoot}clear`) ? gate : undefined
  return () => { env.faults.readGate = undefined; release() }
}
/** The storage steps of the 1.x confirmed Clear all (App.tsx deleteAllPreviousWorkSessions). */
function appClear(env: Env) {
  const store = env.native.previousWorkStorage
  return store.queuePreviousWorkWrite(async () => {
    await env.native.queueDrawingPreferencesOperation(async () => undefined)
    await store.clearAllSessionsInQueue()
  })
}
const lesson = { id: 'simple/cat', steps: [{ say: 'Start' }, { say: 'Middle' }, { say: 'Finish' }] } as unknown as DrawingLesson
/** A player that hasn't saved a stroke. */
const emptySlot = () => openDrawingLease('lesson:simple/cat', null)
const stepOf = (env: Env) => JSON.parse(env.kv.get(learningProgressKey) ?? '{}').stepByLessonId?.[lesson.id]
const favoriteWrites = (env: Env) => env.log.filter((line) => line.startsWith(`set ${artFavoritesKey}`)).map((line) => line.slice(`set ${artFavoritesKey} `.length)).filter((value) => value !== '[]') // An empty list is only a migration.

await test('a favorite toggled before a restore lands first even while the marker read is slow', async () => {
  const env = nativeEnv()
  const release = delayMarkerReads(env)
  const toggled = env.native.artFavoritePreference.toggle('butterfly')
  const restored = env.backupModule(await backupJson({ artFavorites: ['fish'] })).pickAndRestoreDrawingBackup()
  await settle()
  release()
  await withinTurns(Promise.all([toggled, restored]), 'toggle and restore')
  assert.deepEqual(favoriteWrites(env)[0], JSON.stringify(['butterfly']), 'The toggle was accepted first, so it writes first')
})

await test('a restore accepted before a favorite toggle lands first', async () => {
  const env = nativeEnv()
  const release = delayMarkerReads(env)
  const restored = env.backupModule(await backupJson({ artFavorites: ['fish'] })).pickAndRestoreDrawingBackup()
  await settle() // A restore is accepted once the picked file is read, when it joins the library queue.
  const toggled = env.native.artFavoritePreference.toggle('butterfly')
  await settle()
  release()
  await withinTurns(Promise.all([toggled, restored]), 'restore and toggle')
  assert.deepEqual(favoriteWrites(env)[0], JSON.stringify(['fish']))
})

await test('lesson progress saved before Draw again cannot land after its reset', async () => {
  const env = nativeEnv()
  const release = delayMarkerReads(env)
  const saved = env.lessons.saveLessonProgress(lesson, 2, false, emptySlot(), () => true)
  const restarted = env.lessons.restartSavedLesson(lesson, openDrawingLease('lesson-cat', null), () => true)
  await settle()
  release()
  await withinTurns(Promise.all([saved, restarted]), 'progress and restart')
  assert.equal(stepOf(env), 0, 'Draw again was accepted last, so the lesson opens at the first step')
})

await test('a setting accepted before Clear all is drained by it and never lands after it', async () => {
  const env = nativeEnv()
  const release = delayMarkerReads(env)
  const written = env.native.writeLocalSetting(modePreferenceKey, () => '"paper"', () => true)
  const cleared = appClear(env)
  await settle()
  release()
  await withinTurns(Promise.all([written, cleared]), 'write and clear')
  assert.equal(env.kv.has(modePreferenceKey), false, 'Cleared settings stay cleared')
  assert.deepEqual(env.markers(), [])
})

await test('with an unfinished Clear, a toggle and a mixed restore run in call order after the clear finishes', async () => {
  const env = nativeEnv()
  const store = env.native.previousWorkStorage
  const drawing = { ...newDrawing({ kind: 'drawing', drawingId: 'butterfly', drawingName: 'Butterfly', drawingTheme: 'Animals' }), sessionId: 'family-a' }
  drawing.strokes = [{ path: 'M 10 10 L 50 20', color: '#18243A', width: 4, opacity: 1, mode: 'draw' }]
  assert.equal(await store.savePreviousWorkSession(drawing, () => true), true)
  env.kv.set(artFavoritesKey, JSON.stringify(['owl']))
  env.faults.removeFails = (uri) => uri.startsWith(recordRoot)
  await withinTurns(appClear(env), 'clear').catch(() => undefined)
  assert.equal(env.markers().length, 1)
  env.faults.removeFails = undefined
  const release = delayMarkerReads(env)
  const toggled = env.native.artFavoritePreference.toggle('butterfly')
  const restored = env.backupModule(await backupJson({ artFavorites: ['fish'], drawings: [drawing] })).pickAndRestoreDrawingBackup()
  await settle()
  release()
  await withinTurns(Promise.all([toggled, restored]), 'toggle and restore')
  assert.deepEqual(env.markers(), [], 'The clear finished first')
  assert.deepEqual(favoriteWrites(env)[0], JSON.stringify(['butterfly']), 'The toggle sees only the cleared list and writes first')
  assert.equal(JSON.parse(env.kv.get(artFavoritesKey)!).includes('owl'), false, 'Cleared favorites stay cleared')
})

await test('leaving during the final marker lookup stops the progress write', async () => {
  const env = nativeEnv()
  let active = true
  let progressRead = false
  const get = env.kv.get.bind(env.kv)
  env.kv.get = (key) => {
    if (key === learningProgressKey) progressRead = true
    return get(key)
  }
  env.faults.readGate = (uri) => {
    if (progressRead && uri.endsWith('/clear.json')) active = false
    return undefined
  }
  const guard = env.lessons.lessonProgressGuard(() => active)
  const saved = await withinTurns(env.lessons.saveLessonProgress(lesson, 2, false, emptySlot(), guard), 'leave at write')
  assert.equal(active, false, 'reached the last asynchronous check')
  assert.equal(env.kv.has(learningProgressKey), false, 'no stale progress')
  assert.equal(saved, 'revoked')
})

await test('an obsolete lesson action captured before Clear all writes no progress after it', async () => {
  const env = nativeEnv()
  const guard = env.lessons.lessonProgressGuard(() => true)
  await withinTurns(appClear(env), 'clear')
  assert.equal(await withinTurns(env.lessons.saveLessonProgress(lesson, 2, false, emptySlot(), guard), 'late progress'), 'revoked')
  assert.equal(env.kv.has(learningProgressKey), false, 'Nothing restored after Clear all')
  // Revoked while its turn waits on a slow marker read: the check runs again at the queued write.
  const waiting = nativeEnv()
  const early = waiting.lessons.lessonProgressGuard(() => true)
  const release = delayMarkerReads(waiting)
  const late = waiting.lessons.saveLessonProgress(lesson, 2, false, emptySlot(), early)
  const cleared = appClear(waiting)
  await settle()
  release()
  await withinTurns(Promise.all([late, cleared]), 'progress then clear')
  assert.equal(waiting.kv.has(learningProgressKey), false)
  // Leaving the lesson revokes it too.
  let mounted = true
  const left = nativeEnv()
  const leaving = left.lessons.lessonProgressGuard(() => mounted)
  mounted = false
  assert.equal(await withinTurns(left.lessons.saveLessonProgress(lesson, 1, false, emptySlot(), leaving), 'after leaving'), 'revoked')
  assert.equal(left.kv.has(learningProgressKey), false)
})

await test('a new lesson action after a confirmed Clear finishes the clear and saves its progress', async () => {
  const env = nativeEnv()
  const drawing = { ...newDrawing({ kind: 'drawing', drawingId: 'butterfly', drawingName: 'Butterfly', drawingTheme: 'Animals' }), sessionId: 'family-a' }
  drawing.strokes = [{ path: 'M 10 10 L 50 20', color: '#18243A', width: 4, opacity: 1, mode: 'draw' }]
  assert.equal(await env.native.previousWorkStorage.savePreviousWorkSession(drawing, () => true), true)
  env.kv.set(learningProgressKey, JSON.stringify({ version: 1, completedLessonIds: ['circle'], stepByLessonId: { circle: 2 } }))
  env.faults.removeFails = (uri) => uri.startsWith(recordRoot)
  await withinTurns(appClear(env), 'clear').catch(() => undefined)
  assert.equal(env.markers().length, 1)
  env.faults.removeFails = undefined
  const guard = env.lessons.lessonProgressGuard(() => true)
  assert.equal(await withinTurns(env.lessons.saveLessonProgress(lesson, 1, false, emptySlot(), guard), 'fresh progress'), 'current')
  assert.deepEqual(env.markers(), [])
  assert.equal(stepOf(env), 1)
  assert.equal(JSON.parse(env.kv.get(learningProgressKey)!).stepByLessonId.circle, undefined, 'Old progress stays cleared')
})

await test('artist level reads after a pending write return the new choice without deadlocking later library work', async () => {
  const env = nativeEnv()
  const artist = loadHookModule<typeof import('../mobile/src/data/artistLevel')>('mobile/src/data/artistLevel.ts', {
    './storageKeys': keys, './nativeStorage': env.native,
  })
  await withinTurns(artist.writeArtistLevel('simple'), 'seed')
  const write = artist.writeArtistLevel('detailed')
  const reads = Array.from({ length: 3 }, () => artist.readArtistLevel())
  const next = env.native.previousWorkStorage.queuePreviousWorkWrite(async () => true)
  assert.deepEqual(await withinTurns(Promise.all([write, ...reads, next]), 'refocus'),
    [true, 'detailed', 'detailed', 'detailed', true])
})

if (failed.length) {
  console.error(`Library settings order: ${failed.length} failed, ${passed.length} passed\n- ${failed.join('\n- ')}`)
  process.exit(1)
}
console.log(`Library settings order: ${passed.length} cases passed\n- ${passed.join('\n- ')}`)
