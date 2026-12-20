// The 1.x screen's own Clear all, favorite, recent, progress and Back callbacks (mobile/App.tsx) over the real
// nativeStorage.ts: a confirmed clear that stops part way never brings back cleared settings. Synthetic data only.
import assert from 'node:assert/strict'
import * as shared from '../shared'
import type { SavedPracticeSession } from '../mobile/practiceStorageModel'
import { goBack } from '../mobile/practiceModel'
import { operationGuard } from '../mobile/practiceOperations'
import { newDrawing } from '../mobile/src/data/drawingSession'
import { beginLegacyClear, cachedWorkReachable, clearRemovedNothing } from '../mobile/src/data/legacyClearSession'
import { parseDrawingPreferences, parseLearningProgress, parseModePreference, serializeModePreference } from '../mobile/src/data/localSettings'
import { legacyGalleryProblemText } from '../mobile/src/data/libraryRecoveryText'
import { normalizeModePreference } from '../mobile/finishFindModel'
import { drawingFromPracticeSource } from '../mobile/src/data/practiceSource'
import { drawingPreferencesKey, learningProgressKey, modePreferenceKey, resumeContextKey } from '../mobile/src/data/storageKeys'
import { callback, effect, householdBindings } from './app-callback-harness'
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

async function screen(autoRefresh = false, cold = false) {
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
  if (cold) {
    household.drawingPreferencesRef.current = shared.emptyDrawingPreferences
    household.learningProgressRef.current = shared.emptyLearningProgress
    // Use the actual useRef initializer, not an assumed ready state.
    household.householdStatusRef.current = callback('householdStatusRef', {})
  }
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
    drawingPreferencesKey, learningProgressKey, modePreferenceKey, parseModePreference, serializeModePreference,
    arSupported: false, normalizeModePreference, setModeHydrated: () => undefined,
    writeLocalSetting: env.native.writeLocalSetting,
    readLocalSetting: env.native.readLocalSetting, parseDrawingPreferences, parseLearningProgress,
    legacyMigrationCompleteRef: { current: true }, loadPreviousWorkSessions: store.loadPreviousWorkSessions,
    cleanupOrphanedStoredImages: async () => undefined,
    deleteAllPreviousWorkSessions: () => store.queuePreviousWorkWrite(async () => {
      await env.native.queueDrawingPreferencesOperation(async () => undefined)
      await store.clearAllSessionsInQueue()
      return { kind: 'complete', repairLeft: false }
    }),
    Alert: { alert: (title: string, _detail?: string, buttons?: Array<{ onPress?: () => void }>) => {
      if (buttons?.[1]?.onPress) confirm = buttons[1].onPress
      else alerts.push(title)
    } },
  }
  const refresh = callback('refreshPreviousWork', bindings) as () => void
  if (autoRefresh) bindings.refreshPreviousWork = refresh
  bindings.captureWorkOperation = callback('captureWorkOperation', bindings)
  bindings.saveDrawingPreferences = callback('saveDrawingPreferences', bindings)
  const actions = {
    launch: () => {
      effect('refreshPreviousWork()', bindings)
    },
    restoreMode: () => effect('readLocalSetting(modePreferenceKey)', bindings),
    chooseMode: callback('setTraceSurface', bindings) as (mode: string) => void,
    refresh: async () => { refresh(); await turns() },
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

for (const fault of ['two lookups', 'staging and readback', 'persistent lookup'] as const) {
  await test(`${fault}: after an unconfirmed Clear, new edits retain favorites, recents and other lessons`, async () => {
    const s = await screen(true)
    let reads = 0
    if (fault === 'staging and readback') s.env.faults.writeFails = (uri) => uri === `${replayRoot}clear.pending`
    s.env.faults.readGate = async (uri) => {
      if (uri !== `${replayRoot}clear.json`) return
      reads++
      if (fault === 'persistent lookup' || reads === 2 || (reads === 1 && fault === 'two lookups')) throw new Error('lookup failed')
    }
    await s.actions.clearAll()
    assert.ok(s.alerts.includes('Could not clear local work'))
    assert.deepEqual(s.env.markers(), [])
    assert.equal(s.refs.latestPracticeSessionRef.current, null, 'unknown outcome never restores a cached editor')
    s.env.faults.readGate = undefined
    if (fault === 'persistent lookup') {
      // Even if I/O is back, a tap after Back cannot use the empty placeholders before Try again.
      s.actions.navigateBack()
      s.actions.toggleFavorite(second.id)
      s.actions.saveLearningProgress(shared.updateLearningStep(s.refs.learningProgressRef.current as never, shared.guidedLessons[0], 1))
      await turns()
      same(s.stored(drawingPreferencesKey), loadedPreferences, 'blocked until reloaded')
      same(s.stored(learningProgressKey), loadedProgress)
      await s.actions.refresh()
    }
    s.actions.toggleFavorite(second.id)
    s.actions.saveLearningProgress(shared.updateLearningStep(s.refs.learningProgressRef.current as never, shared.guidedLessons[0], 1))
    await turns()
    same(s.stored(drawingPreferencesKey), shared.toggleFavoriteDrawing(loadedPreferences, second.id), 'keep old favorites and recent picks')
    assert.deepEqual(s.stored(learningProgressKey), shared.updateLearningStep(loadedProgress, shared.guidedLessons[0], 1), 'keep other lessons')
  })
}

await test('the marker moved but its readback failed: recovery never reuses the old household', async () => {
  const s = await screen(true)
  let failedRead = false
  s.env.faults.readGate = async (uri) => {
    if (failedRead || uri !== `${replayRoot}clear.json` || !s.env.files.has(uri)) return
    failedRead = true
    throw new Error('lost confirmation')
  }
  await s.actions.clearAll()
  assert.ok(failedRead && s.alerts.includes('Could not clear local work'))
  assert.deepEqual(s.env.markers(), [])
  assert.equal(s.stored(drawingPreferencesKey), null)
  assert.equal(s.stored(learningProgressKey), null)
  s.actions.toggleFavorite(second.id)
  s.actions.saveLearningProgress(shared.updateLearningStep(s.refs.learningProgressRef.current as never, shared.guidedLessons[0], 1))
  await turns()
  assert.deepEqual(s.stored(drawingPreferencesKey), shared.toggleFavoriteDrawing(shared.emptyDrawingPreferences, second.id))
  assert.deepEqual(s.stored(learningProgressKey), shared.updateLearningStep(shared.emptyLearningProgress, shared.guidedLessons[0], 1))
})

await test('the failed lookups concealed a damaged marker: Retry holds settings and leaves the marker untouched', async () => {
  const s = await screen(true)
  const marker = `${replayRoot}clear.json`
  s.env.files.set(marker, '{')
  let reads = 0
  s.env.faults.readGate = async (uri) => {
    if (uri === marker && ++reads <= 2) throw new Error('lookup failed')
  }
  await s.actions.clearAll()
  await s.actions.refresh()
  assert.equal((s.ui.setPreviousWorkProblem as { reason: string }).reason, 'corrupt-clear-marker')
  s.actions.toggleFavorite(second.id)
  await turns()
  same(s.refs.drawingPreferencesRef.current, shared.emptyDrawingPreferences)
  same(s.stored(drawingPreferencesKey), loadedPreferences)
  same(s.stored(learningProgressKey), loadedProgress)
  assert.equal(s.env.files.get(marker), '{')
})

for (const key of [drawingPreferencesKey, learningProgressKey]) {
  await test(`cold launch: failed marker check for ${key} cannot turn the next edit into a replacement`, async () => {
    const s = await screen(true, true)
    // The first marker check in a settings turn probes for unfinished work. Fail the actual read's check.
    const read = s.env.native.readLocalSetting
    let faulted = false
    let markerReads = 0
    s.env.faults.readGate = async (uri) => {
      if (uri !== `${replayRoot}clear.json`) return
      markerReads++
      if (markerReads === (key === drawingPreferencesKey ? 3 : 5)) {
        faulted = true
        throw new Error('cannot check the marker')
      }
    }
    s.actions.launch()
    await turns()
    assert.ok(faulted, 'injected one lookup failure')
    s.env.faults.readGate = undefined
    s.actions.toggleFavorite(second.id)
    s.actions.saveLearningProgress(shared.updateLearningStep(s.refs.learningProgressRef.current as never, shared.guidedLessons[0], 1))
    await turns()
    assert.deepEqual(JSON.parse((await read(key))!), key === drawingPreferencesKey ? loadedPreferences : loadedProgress)
    const healthy = key === drawingPreferencesKey ? learningProgressKey : drawingPreferencesKey
    const edited = key === drawingPreferencesKey
      ? shared.updateLearningStep(loadedProgress, shared.guidedLessons[0], 1)
      : shared.toggleFavoriteDrawing(loadedPreferences, second.id)
    assert.deepEqual(s.stored(healthy), edited, 'the other list accepts edits')
    assert.ok(s.ui.setPreviousWorkProblem, 'My drawings offers Try again')
    await s.actions.refresh()
    assert.equal(s.ui.setPreviousWorkProblem, null)
    assert.deepEqual(s.stored(healthy), edited, 'Retry preserved the independent edit')
    if (key === drawingPreferencesKey) s.actions.toggleFavorite(second.id)
    else s.actions.saveLearningProgress(shared.updateLearningStep(s.refs.learningProgressRef.current as never, shared.guidedLessons[0], 1))
    await turns()
    assert.deepEqual(s.stored(drawingPreferencesKey), shared.toggleFavoriteDrawing(loadedPreferences, second.id))
    assert.deepEqual(s.stored(learningProgressKey), shared.updateLearningStep(loadedProgress, shared.guidedLessons[0], 1))
  })
}

await test('cold launch: an early heart and lesson step cannot write before the household arrives', async () => {
  const s = await screen(true, true)
  let release!: () => void
  const wait = new Promise<void>((resolve) => { release = resolve })
  s.env.faults.readGate = () => wait
  s.actions.launch()
  s.actions.toggleFavorite(second.id)
  s.actions.saveLearningProgress(shared.updateLearningStep(shared.emptyLearningProgress, shared.guidedLessons[0], 1))
  release()
  await turns()
  assert.deepEqual(s.stored(drawingPreferencesKey), loadedPreferences)
  assert.deepEqual(s.stored(learningProgressKey), loadedProgress)
  same(s.refs.drawingPreferencesRef.current, loadedPreferences)
  same(s.refs.learningProgressRef.current, loadedProgress)
})

await test('overlapping Retry: an earlier read failure cannot cover a successful refresh', async () => {
  const s = await screen(true, true)
  let reads = 0
  s.env.faults.readGate = async (uri) => {
    if (uri === `${replayRoot}clear.json` && ++reads === 3) throw new Error('first read failed')
  }
  s.actions.launch()
  await turns()
  assert.ok(s.ui.setPreviousWorkProblem)
  reads = 0
  await Promise.all([s.actions.refresh(), s.actions.refresh()])
  assert.equal(s.ui.setPreviousWorkProblem, null)
  same(s.refs.drawingPreferencesRef.current, loadedPreferences)
})

await test('a successful move with no marker on disk cannot make empty lists editable', async () => {
  const s = await screen(true)
  s.env.faults.skipMove = (to) => to === `${replayRoot}clear.json`
  await s.actions.clearAll()
  assert.ok(s.alerts.includes('Could not clear local work'))
  assert.equal(s.env.files.has(`${replayRoot}clear.json`), false)
  s.actions.toggleFavorite(second.id)
  s.actions.saveLearningProgress(shared.updateLearningStep(s.refs.learningProgressRef.current as never, shared.guidedLessons[0], 1))
  await turns()
  assert.deepEqual(s.stored(drawingPreferencesKey), shared.toggleFavoriteDrawing(loadedPreferences, second.id))
  assert.deepEqual(s.stored(learningProgressKey), shared.updateLearningStep(loadedProgress, shared.guidedLessons[0], 1))
})

await test('a damaged marker and failed replacement refuse edits until a fresh read', async () => {
  const s = await screen(true)
  const marker = `${replayRoot}clear.json`
  s.env.files.set(marker, '{')
  s.env.faults.skipMove = (to) => to.startsWith(`${replayRoot}clear-confirmations/`)
  await s.actions.clearAll()
  s.actions.navigateBack()
  s.actions.toggleFavorite(second.id)
  s.actions.saveLearningProgress(shared.updateLearningStep(shared.emptyLearningProgress, shared.guidedLessons[0], 1))
  await turns()
  same(s.refs.drawingPreferencesRef.current, shared.emptyDrawingPreferences)
  same(s.refs.learningProgressRef.current, shared.emptyLearningProgress)
  assert.match(String(s.ui.setDrawingPreferencesMessage), /My drawings.*Try again/)
  assert.match(String(s.ui.setLearningProgressMessage), /My drawings.*Try again/)
  assert.equal(s.env.files.get(marker), '{')
  // Simulate the storage barrier lifting without removing any work.
  s.env.files.delete(marker)
  await s.actions.refresh()
  same(s.refs.drawingPreferencesRef.current, loadedPreferences)
  same(s.refs.learningProgressRef.current, loadedProgress)
})

await test('mode hydration and mode edits cannot replace the favorites recovery instructions', async () => {
  const s = await screen(true, true)
  s.env.files.set(`${replayRoot}clear.json`, '{')
  s.actions.launch()
  s.actions.restoreMode()
  await turns()
  assert.match(String(s.ui.setDrawingPreferencesMessage), /My drawings.*Try again/)
  assert.match(String(s.ui.setTraceModeMessage), /tracing mode could not be restored/)
  s.actions.chooseMode('screen')
  await turns()
  assert.match(String(s.ui.setTraceModeMessage), /tracing mode will last for this visit only/)
  assert.match(String(s.ui.setDrawingPreferencesMessage), /My drawings.*Try again/)
})

await test('when drawings and settings both fail, keep both problems through Retry', async () => {
  const s = await screen(true, true)
  let lookups = 0
  s.env.faults.readGate = async (uri) => {
    if (uri.startsWith(recordRoot) || uri === `${replayRoot}clear.json` && ++lookups === 3) throw new Error('storage unavailable')
  }
  s.actions.launch()
  await turns()
  const problem = s.ui.setPreviousWorkProblem as { drawingsFailed?: boolean; settingsFailed?: boolean }
  assert.ok(problem.drawingsFailed && problem.settingsFailed, JSON.stringify(problem))
  for (const someShown of [true, false]) {
    const message = legacyGalleryProblemText(problem, someShown)
    assert.match(message, /drawings.*favorites.*lesson progress.*Try again/i)
    assert.match(legacyGalleryProblemText({ ...problem, reason: 'corrupt-clear-marker' }, someShown), /Clear all.*hidden/)
  }
  s.env.faults.readGate = undefined
  await s.actions.refresh()
  assert.equal(s.ui.setPreviousWorkProblem, null)
})

if (failed.length) {
  console.error(`Legacy gallery settings: ${failed.length} failed, ${passed.length} passed\n- ${failed.join('\n- ')}`)
  process.exit(1)
}
console.log(`Legacy gallery settings: ${passed.length} cases passed\n- ${passed.join('\n- ')}`)
