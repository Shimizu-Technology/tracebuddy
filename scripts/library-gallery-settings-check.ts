// The 1.x screen's own Clear all, favorite, recent, progress and Back callbacks (mobile/App.tsx) over the real
// nativeStorage.ts: a confirmed clear that stops part way never brings back cleared settings. Synthetic data only.
import assert from 'node:assert/strict'
import * as shared from '../shared'
import type { SavedPracticeSession } from '../mobile/practiceStorageModel'
import { goBack } from '../mobile/practiceModel'
import { operationGuard } from '../mobile/practiceOperations'
import { newDrawing } from '../mobile/src/data/drawingSession'
import { beginLegacyClear, cachedWorkReachable, clearRemovedNothing } from '../mobile/src/data/legacyClearSession'
import { drawingFromPracticeSource } from '../mobile/src/data/practiceSource'
import { drawingPreferencesKey, learningProgressKey, resumeContextKey } from '../mobile/src/data/storageKeys'
import { callback, householdBindings } from './app-callback-harness'
import { nativeEnv, recordRoot, replayRoot, withinTurns } from './native-storage-fakes'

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
/** Values made inside the App callbacks' VM realm compare by content. */
const same = (actual: unknown, expected: unknown, message?: string) => assert.equal(JSON.stringify(actual), JSON.stringify(expected), message)
const turns = async (count = 200) => { for (let i = 0; i < count; i += 1) await new Promise<void>((resolve) => setImmediate(resolve)) }

const [first, second] = shared.drawings
const lesson = shared.guidedLessons[1]
const loadedPreferences = shared.normalizeDrawingPreferences({ version: 1, favoriteIds: [first.id], recentIds: [first.id] })
const loadedProgress = shared.normalizeLearningProgress({ version: 1, completedLessonIds: [lesson.id], stepByLessonId: { [lesson.id]: 2 } })
const uploaded = { uri: 'file:///sandbox/Documents/tracebuddy-uploads/old.jpg', name: 'Old photo', width: 800, height: 600 }

async function screen() {
  const env = nativeEnv()
  const store = env.native.previousWorkStorage
  const stale: SavedPracticeSession = {
    ...newDrawing({ kind: 'upload', drawingId: 'upload-old', drawingName: 'Old photo', drawingTheme: 'Local image', uploadedImage: uploaded }),
    sessionId: 'stale-work',
  }
  stale.strokes = [{ path: 'M 10 10 L 50 20', color: '#18243A', width: 4, opacity: 1, mode: 'draw' }]
  assert.equal(await store.savePreviousWorkSession(stale, () => true), true)
  env.kv.set(drawingPreferencesKey, JSON.stringify(loadedPreferences))
  env.kv.set(learningProgressKey, JSON.stringify(loadedProgress))
  const { ui, bindings: household } = householdBindings(shared, { preferences: loadedPreferences, progress: loadedProgress })
  const modes: string[] = []
  const alerts: string[] = []
  let confirm!: () => void
  const bindings: Record<string, unknown> = {
    ...household,
    navigationRef: { current: { current: 'gallery', history: ['picker', 'practice'] } },
    latestPracticeSessionRef: { current: stale },
    beginLegacyClear, clearRemovedNothing, cachedWorkReachable, goBack, drawingFromPracticeSource, operationGuard,
    setPreviousWorkSessions: () => undefined, refreshPreviousWork: () => undefined,
    setMode: (mode: string) => { modes.push(mode) },
    drawingPreferencesKey, learningProgressKey,
    writeLocalSetting: env.native.writeLocalSetting,
    deleteAllPreviousWorkSessions: () => store.queuePreviousWorkWrite(async () => {
      await env.native.queueDrawingPreferencesOperation(async () => undefined)
      await store.clearAllSessionsInQueue()
      return { imageCleanupPending: false }
    }),
    Alert: { alert: (title: string, _detail?: string, buttons?: Array<{ onPress?: () => void }>) => {
      if (buttons?.[1]?.onPress) confirm = buttons[1].onPress
      else alerts.push(title)
    } },
  }
  bindings.captureWorkOperation = callback('captureWorkOperation', bindings)
  bindings.saveDrawingPreferences = callback('saveDrawingPreferences', bindings)
  const actions = {
    toggleFavorite: callback('toggleFavorite', bindings) as (id: string) => void,
    saveDrawingPreferences: bindings.saveDrawingPreferences as (next: unknown) => void,
    saveLearningProgress: callback('saveLearningProgress', bindings) as (next: unknown) => void,
    navigateBack: callback('navigateBack', bindings) as () => void,
    clearAll: async () => {
      (callback('deleteAllPreviousWork', bindings) as () => void)()
      confirm()
      await turns()
    },
  }
  const refs = bindings as Record<string, { current: unknown }>
  const stored = (key: string) => env.kv.has(key) ? JSON.parse(env.kv.get(key)!) as Record<string, unknown> : null
  return { env, store, ui, modes, alerts, actions, refs, stored, stale }
}

await test('a clear that fails after its marker resets the screen; nothing cleared is written back during or after recovery', async () => {
  const s = await screen()
  const staleGuard = (s.refs.captureWorkOperation as unknown as () => () => boolean)()
  s.env.faults.removeFails = (uri) => uri.startsWith(recordRoot)
  await s.actions.clearAll()
  assert.ok(s.env.markers().length === 1 && s.alerts.includes('Could not clear local work'))
  // The screen let go of everything it held from before.
  same(s.refs.drawingPreferencesRef.current, shared.emptyDrawingPreferences)
  same((s.refs.learningProgressRef.current as { completedLessonIds: string[] }).completedLessonIds, [])
  // My drawings holds Try again; Back from it leads only to the picker, never to the cleared drawing.
  same(s.refs.navigationRef.current, { current: 'gallery', history: ['picker'] })
  assert.equal(s.refs.latestPracticeSessionRef.current, null)
  assert.equal(s.ui.setUploadedImage, null)
  assert.equal(s.ui.setSelectedDrawing, first)
  assert.equal(s.ui.setSelectedLesson, shared.guidedLessons[0])
  assert.equal(s.ui.setSavedAlignment, null)
  assert.equal(s.ui.setTraceSurfaceState, 'camera')

  // Back can't reach the old practice or its photo.
  s.actions.navigateBack()
  assert.ok(!s.modes.includes('practice'), 'Back stays out of the old practice')

  // While the clear is unfinished, choices are held rather than written over it.
  s.actions.toggleFavorite(second.id)
  await turns()
  assert.equal(s.env.kv.has(drawingPreferencesKey), false)
  assert.equal(s.ui.setDrawingPreferencesMessage, 'Favorites and recent picks will last for this visit only.')

  // The next gallery read finishes the clear.
  s.env.faults.removeFails = undefined
  assert.deepEqual(await withinTurns(s.store.loadPreviousWorkSessionsWithLegacyMigration({ width: 1000, height: 1000 }), 'gallery'), [])
  assert.deepEqual(s.env.markers(), [])
  assert.equal(s.env.kv.has(drawingPreferencesKey), false)

  // A callback queued before the clear never lands, even now.
  assert.equal(await withinTurns(s.env.native.writeLocalSetting(drawingPreferencesKey, () => JSON.stringify(loadedPreferences), staleGuard), 'late write'), false)
  assert.equal(s.env.kv.has(drawingPreferencesKey), false)

  // First use afterwards saves only the new choices (the favorite held above, now a recent pick too).
  s.actions.saveDrawingPreferences(shared.addRecentDrawing(s.refs.drawingPreferencesRef.current as never, second.id))
  await turns()
  assert.deepEqual(s.stored(drawingPreferencesKey), { ...shared.emptyDrawingPreferences, favoriteIds: [second.id], recentIds: [second.id] })
  s.actions.saveLearningProgress(shared.updateLearningStep(s.refs.learningProgressRef.current as never, shared.guidedLessons[0], 1))
  await turns()
  const progress = s.stored(learningProgressKey) as { completedLessonIds: string[]; stepByLessonId: Record<string, number> }
  assert.deepEqual(progress.completedLessonIds, [])
  assert.equal(progress.stepByLessonId[lesson.id], undefined, 'The old lesson step is gone')
})

await test('a cold launch with the clear still pending reads no old settings or resume', async () => {
  const s = await screen()
  s.env.faults.removeFails = (uri) => uri.startsWith(recordRoot)
  await s.actions.clearAll()
  // As if the app stopped right after the marker: the old rows are all still there.
  s.env.kv.set(drawingPreferencesKey, JSON.stringify(loadedPreferences))
  s.env.kv.set(resumeContextKey, JSON.stringify({ mode: 'practice', lessonId: lesson.id, sessionId: null, source: s.stale.source, history: ['picker'] }))
  s.env.faults.removeFails = undefined
  // App hydration reads these before any gallery load.
  assert.equal(await withinTurns(s.env.native.readLocalSetting(resumeContextKey), 'resume read'), null)
  assert.equal(await withinTurns(s.env.native.readLocalSetting(drawingPreferencesKey), 'preferences read'), null)
  assert.equal([...s.env.files.keys()].some((uri) => uri.startsWith(recordRoot)), false)
})

await test('a clear that never became durable keeps the drawing, settings and the screen as they were', async () => {
  const s = await screen()
  s.env.faults.writeFails = (uri) => uri === `${replayRoot}clear.pending`
  await s.actions.clearAll()
  assert.deepEqual(s.env.markers(), [])
  assert.ok(s.alerts.includes('Could not clear local work'))
  same(s.refs.drawingPreferencesRef.current, loadedPreferences)
  assert.deepEqual(s.stored(drawingPreferencesKey), loadedPreferences)
  assert.equal(s.refs.latestPracticeSessionRef.current, s.stale, 'The open drawing comes back')
  same(s.refs.navigationRef.current, { current: 'gallery', history: ['picker', 'practice'] })
  assert.equal(s.refs.resumePersistenceEnabledRef.current, true)
  s.env.faults.writeFails = undefined
  assert.deepEqual((await withinTurns(s.store.loadPreviousWorkSessions(), 'gallery')).map((item) => item.sessionId), ['stale-work'])
})

if (failed.length) {
  console.error(`Legacy gallery settings: ${failed.length} failed, ${passed.length} passed\n- ${failed.join('\n- ')}`)
  process.exit(1)
}
console.log(`Legacy gallery settings: ${passed.length} cases passed\n- ${passed.join('\n- ')}`)
