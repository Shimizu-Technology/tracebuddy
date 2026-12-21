// The 1.x screen after a confirmed Clear all that stops part way, or one blocked by a damaged marker: the automatic
// recovery gallery and its Back must not save a resume context, and a damaged marker gets truthful guidance. Runs the
// real deleteAllPreviousWork, refreshPreviousWork and navigateBack callbacks and the resume effect from mobile/App.tsx
// over the synthetic storage harness. Synthetic data only.
import assert from 'node:assert/strict'
import type { SavedPracticeSession } from '../mobile/practiceStorageModel'
import { goBack } from '../mobile/practiceModel'
import { shouldPersistResume } from '../mobile/practiceOperations'
import { newDrawing } from '../mobile/src/data/drawingSession'
import { beginLegacyClear, cachedWorkReachable, clearRemovedNothing, repairFilesLeftMessage } from '../mobile/src/data/legacyClearSession'
import { isLibraryReplayRepairError } from '../mobile/src/data/libraryReplay'
import { drawingPreferencesKey, learningProgressKey } from '../mobile/src/data/storageKeys'
import { parseDrawingPreferences, parseLearningProgress, serializeResumeContext } from '../mobile/src/data/localSettings'
import * as shared from '../shared'
import { callback, effect, householdBindings } from './app-callback-harness'
import { harness } from './library-storage-harness'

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
const settle = async () => { for (let i = 0; i < 20; i += 1) await new Promise<void>((resolve) => setImmediate(resolve)) }
const isMarker = (path: string) => path === 'clear.json' || path.startsWith('clear-confirmations/')

/** The 1.x screen in My drawings, opened from a nondefault lesson and drawing, with its resume effect. */
function screen(repairLeft = false) {
  const h = harness()
  const store = h.boot()
  const work = newDrawing({ kind: 'drawing', drawingId: 'butterfly', drawingName: 'Butterfly', drawingTheme: 'Animals' })
  work.strokes = [{ path: 'M 10 10 L 50 20', color: '#18243A', width: 4, opacity: 1, mode: 'draw' }]
  h.records.set(h.fileOf(work.sessionId), JSON.stringify(work))
  const household = householdBindings(shared)
  const state = {
    mode: 'gallery',
    lesson: shared.guidedLessons[1],
    drawing: shared.drawings[3],
    sessions: [work] as SavedPracticeSession[],
    problem: null as { reason?: string } | null,
    alerts: [] as Array<{ title: string; detail?: string }>,
    resumeWrites: [] as string[],
  }
  let confirm!: () => void
  const ignore = () => undefined
  const bindings: Record<string, unknown> = {
    ...household.bindings,
    navigationRef: { current: { current: 'gallery', history: ['picker', 'learn'] } },
    latestPracticeSessionRef: { current: work },
    legacyMigrationCompleteRef: { current: true },
    legacyMigrationCanvasSizeRef: { current: { width: 1000, height: 1000 } },
    resumeContextRef: { current: null },
    activeSourceRef: { current: null },
    beginLegacyClear, clearRemovedNothing, repairFilesLeftMessage, cachedWorkReachable, goBack, isLibraryReplayRepairError,
    shouldPersistResume, serializeResumeContext, resumeContextKey: 'tracebuddy.resumeContext',
    makePracticeSource: () => ({ kind: 'drawing', drawingId: 'x', drawingName: 'X', drawingTheme: 'X' }),
    captureWorkOperation: () => () => true,
    drawingPreferencesKey, learningProgressKey, parseDrawingPreferences, parseLearningProgress,
    readLocalSetting: (key: string) => store.queuePreviousWorkWrite(async () => {
      await store.admitLibraryInQueue()
      return h.kv.get(key) ?? null
    }),
    writeLocalSetting: async (_key: string, serialize: () => string) => { state.resumeWrites.push(serialize()); return true },
    deleteAllPreviousWorkSessions: () => h.appDeleteAll(store).then(() => ({ kind: 'complete', repairLeft })),
    loadPreviousWorkSessions: store.loadPreviousWorkSessions,
    loadPreviousWorkSessionsWithLegacyMigration: store.loadPreviousWorkSessionsWithLegacyMigration,
    cleanupOrphanedStoredImages: async () => undefined,
    setPreviousWorkSessions: (next: SavedPracticeSession[]) => { state.sessions = next },
    setPreviousWorkProblem: (next: { reason?: string } | null) => { state.problem = next },
    setActivePracticeSession: ignore,
    setMode: (next: string) => { state.mode = next },
    setSelectedLesson: (next: typeof state.lesson) => { state.lesson = next },
    setSelectedDrawing: (next: typeof state.drawing) => { state.drawing = next },
    drawingFromPracticeSource: () => ({ drawing: shared.drawings[0], uploadedImage: null }),
    Alert: { alert: (title: string, detail?: string, buttons?: Array<{ onPress?: () => void }>) => {
      if (buttons) confirm = buttons[1].onPress!
      else state.alerts.push({ title, detail })
    } },
  }
  const refresh = callback('refreshPreviousWork', bindings) as () => void
  bindings.refreshPreviousWork = refresh
  const back = callback('navigateBack', bindings) as () => void
  bindings.navigateBack = back
  const clearAll = callback('deleteAllPreviousWork', bindings) as () => void
  /** React runs the resume effect after a render with the current mode, lesson and drawing. */
  const render = () => effect('serializeResumeContext', {
    ...bindings, mode: state.mode, selectedLesson: state.lesson, selectedDrawing: state.drawing, uploadedImage: null,
    activePracticeSession: null, resumeHydrated: true,
  })
  return {
    h, state, bindings, refresh, back, render,
    async confirmClear() {
      clearAll()
      confirm()
      await settle()
      render()
    },
  }
}

await test('the first 1.x clear reports a repair file that could not be erased', async () => {
  const app = screen(true)
  await app.confirmClear()
  assert.deepEqual(app.state.alerts, [{ title: 'Local work cleared', detail: repairFilesLeftMessage }])
  assert.equal(app.state.mode, 'picker')
})

await test('the automatic recovery gallery and its Back to the picker save no resume context', async () => {
  const app = screen()
  app.render()
  assert.equal(app.state.resumeWrites.length, 1, 'Before Clear all the deliberate gallery persists as before')
  app.state.resumeWrites.length = 0
  app.h.faults.recordRemoveFails = true
  await app.confirmClear()
  assert.equal(app.state.mode, 'gallery', 'Clear stopped part way opens My drawings')
  assert.deepEqual(app.state.resumeWrites, [], 'The automatic gallery saves nothing')
  app.refresh()
  await settle()
  app.render()
  assert.deepEqual(app.state.resumeWrites, [], 'A failed Try again saves nothing')
  app.back()
  app.render()
  assert.equal(app.state.mode, 'picker')
  assert.deepEqual(app.state.resumeWrites, [], 'Back to the idle picker saves nothing')
  app.h.faults.recordRemoveFails = false
  app.refresh()
  await settle()
  app.render()
  assert.deepEqual(app.state.resumeWrites, [], 'Completing the clear saves nothing either')
  // A later deliberate session persists again, and so does its way back.
  app.state.mode = 'learn'
  app.render()
  assert.equal(app.state.resumeWrites.length, 1, 'A deliberate lesson persists')
  assert.equal(JSON.parse(app.state.resumeWrites[0]).lessonId, shared.guidedLessons[0].id, 'With the reset lesson, not the old one')
  app.state.mode = 'picker'
  app.render()
  assert.equal(app.state.resumeWrites.length, 2)
})

await test('a clear that never started keeps saving resume as before', async () => {
  const app = screen()
  app.h.faults.replayWriteFails = (path) => path.includes('clear')
  await app.confirmClear()
  assert.ok(app.state.alerts.some((alert) => alert.detail?.includes('Nothing was removed')))
  assert.equal(app.state.resumeWrites.length, 1, 'Persistence resumes after a proven precommit failure')
})

await test('a drawing that can\'t be read never sends the grown-up to look for space', async () => {
  const app = screen()
  app.h.faults.recordReadThrows = () => true
  app.h.faults.recordStatFails = true
  await app.confirmClear()
  assert.equal(app.state.alerts.length, 1)
  assert.match(app.state.alerts[0].detail ?? '', /drawing couldn’t be read, so nothing was removed/)
  assert.doesNotMatch(app.state.alerts[0].detail ?? '', /space/)
  assert.equal(app.h.replayFiles.size, 0)
  assert.equal(app.state.resumeWrites.length, 1, 'the original editor stays, as when the marker can\'t be saved')
})

await test('an initial marker lookup failure never promises that Retry will delete drawings', async () => {
  const app = screen()
  let lookups = 0
  app.h.faults.markerLookupFails = () => ++lookups === 1
  await app.confirmClear()
  assert.equal(app.h.replayFiles.size, 0)
  assert.equal(app.state.sessions.length, 1)
  assert.equal(app.state.alerts.length, 1)
  assert.doesNotMatch(app.state.alerts[0].detail ?? '', /finish clearing/i)
  assert.match(app.state.alerts[0].detail ?? '', /Nothing was removed/i)
  assert.equal(app.state.resumeWrites.length, 1, 'a verified absent marker leaves the original editor intact')
})

await test('a damaged marker whose replacement fails gets truthful guidance and stays held through Try again', async () => {
  const app = screen()
  app.h.replayFiles.set('clear.json', '{')
  app.h.faults.replayMoveFails = isMarker
  await app.confirmClear()
  assert.equal(app.state.alerts.length, 1)
  const [alert] = app.state.alerts
  const text = `${alert.title} ${alert.detail}`
  assert.doesNotMatch(text, /finish clearing/i, 'No promise that Try again finishes the clear')
  assert.doesNotMatch(text, /delete|clear all again/i, 'No instruction to delete or clear')
  assert.match(text, /hold/i, 'Says the drawings are held')
  assert.equal(app.state.problem?.reason, 'corrupt-clear-marker', 'The damaged reason is kept')
  assert.deepEqual(app.state.resumeWrites, [], 'The recovery gallery saves no resume context')
  // Try again: still held, still the damaged reason, nothing removed or released.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    app.refresh()
    await settle()
    assert.equal(app.state.problem?.reason, 'corrupt-clear-marker', `retry ${attempt}: reason kept`)
    assert.deepEqual(app.state.sessions, [], `retry ${attempt}: nothing shown`)
  }
  assert.equal(app.h.replayFiles.get('clear.json'), '{', 'The damaged marker is untouched')
  assert.equal(app.h.records.size, 1, 'No drawing removed on an unconfirmed clear')
})

if (failed.length) {
  console.error(`Legacy clear resume and guidance: ${failed.length} failed, ${passed.length} passed\n- ${failed.join('\n- ')}`)
  process.exit(1)
}
console.log(`Legacy clear resume and guidance: ${passed.length} cases passed\n- ${passed.join('\n- ')}`)
