// A confirmed Clear all in the 1.x screen that keeps failing part way: the real deleteAllPreviousWork,
// refreshPreviousWork and navigateBack callbacks over the synthetic storage harness. Synthetic data only.
import assert from 'node:assert/strict'
import type { SavedPracticeSession } from '../mobile/practiceStorageModel'
import { goBack } from '../mobile/practiceModel'
import { newDrawing } from '../mobile/src/data/drawingSession'
import { beginLegacyClear, cachedWorkReachable, clearRemovedNothing } from '../mobile/src/data/legacyClearSession'
import { practiceImageFolder } from '../mobile/src/data/practiceSource'
import * as shared from '../shared'
import { callback, householdBindings } from './app-callback-harness'
import { documents, harness } from './library-storage-harness'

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

/** The 1.x screen opened from a drawing into My drawings, with the callbacks Clear all, Try again and Back use. */
function screen() {
  const h = harness()
  const store = h.boot()
  const work = newDrawing({ kind: 'drawing', drawingId: 'butterfly', drawingName: 'Butterfly', drawingTheme: 'Animals' })
  work.strokes = [{ path: 'M 10 10 L 50 20', color: '#18243A', width: 4, opacity: 1, mode: 'draw' }]
  h.records.set(h.fileOf(work.sessionId), JSON.stringify(work))
  h.photos.add(`${documents}${practiceImageFolder}/upload.jpg`)
  const household = householdBindings(shared)
  const state = {
    mode: 'gallery',
    sessions: [work] as SavedPracticeSession[],
    problem: null as { reason?: string } | null,
    alerts: [] as string[],
    active: undefined as SavedPracticeSession | null | undefined,
  }
  let confirm!: () => void
  const ignore = () => undefined
  const bindings: Record<string, unknown> = {
    ...household.bindings,
    navigationRef: { current: { current: 'gallery', history: ['picker', 'practice'] } },
    latestPracticeSessionRef: { current: work },
    legacyMigrationCompleteRef: { current: true },
    legacyMigrationCanvasSizeRef: { current: { width: 1000, height: 1000 } },
    beginLegacyClear, clearRemovedNothing, cachedWorkReachable, goBack,
    deleteAllPreviousWorkSessions: () => h.appDeleteAll(store).then(() => ({ imageCleanupPending: false })),
    loadPreviousWorkSessions: store.loadPreviousWorkSessions,
    loadPreviousWorkSessionsWithLegacyMigration: store.loadPreviousWorkSessionsWithLegacyMigration,
    cleanupOrphanedStoredImages: ignore,
    setPreviousWorkSessions: (next: SavedPracticeSession[]) => { state.sessions = next },
    setPreviousWorkProblem: (next: { reason?: string } | null) => { state.problem = next },
    setActivePracticeSession: (next: SavedPracticeSession | null) => { state.active = next },
    setMode: (next: string) => { state.mode = next },
    drawingFromPracticeSource: () => ({ drawing: shared.drawings[0], uploadedImage: null }),
    Alert: { alert: (title: string, _detail?: string, buttons?: Array<{ onPress?: () => void }>) => {
      if (buttons) confirm = buttons[1].onPress!
      else state.alerts.push(title)
    } },
  }
  const refresh = callback('refreshPreviousWork', bindings) as () => void
  bindings.refreshPreviousWork = refresh
  const back = callback('navigateBack', bindings) as () => void
  bindings.navigateBack = back
  const clearAll = callback('deleteAllPreviousWork', bindings) as () => void
  return {
    h, store, state, bindings, refresh, back,
    async confirmClear() {
      clearAll()
      confirm()
      await settle()
    },
    ref: (name: string) => (bindings[name] as { current: unknown }).current,
  }
}

for (const failure of ['record removal', 'stored image removal'] as const) {
  await test(`a confirmed clear stopped by ${failure} keeps Try again in view until it completes`, async () => {
    const app = screen()
    if (failure === 'record removal') app.h.faults.recordRemoveFails = true
    else app.h.faults.imageRemoveFails = true
    await app.confirmClear()
    assert.ok(app.h.replayFiles.has('clear.json'), 'The confirmed marker stays for replay')
    assert.equal(app.state.mode, 'gallery', 'My drawings, where Try again lives, is shown')
    assert.ok(app.state.problem, 'The recovery notice is shown')
    assert.deepEqual(app.state.sessions, [], 'No stale tile')
    assert.equal(app.ref('latestPracticeSessionRef'), null, 'The cached editor is gone')
    assert.ok(!(app.ref('navigationRef') as { history: string[] }).history.includes('practice'), 'Back history no longer leads to the old drawing')

    // Try again while the fault persists: still held, notice and button stay.
    app.refresh()
    await settle()
    assert.ok(app.state.problem, 'A failed retry keeps the notice')
    assert.equal(app.state.mode, 'gallery')

    // Back goes to the picker, never back into practice with the cleared drawing.
    app.back()
    assert.equal(app.state.mode, 'picker')
    assert.notEqual(app.state.active ?? null, app.ref('latestPracticeSessionRef') ?? 'none', 'Nothing reopened')

    // The fault lifts: the next Try again completes the clear and the notice goes away.
    app.h.faults.recordRemoveFails = false
    app.h.faults.imageRemoveFails = false
    app.refresh()
    await settle()
    assert.equal(app.state.problem, null, 'The notice clears once the clear completes')
    assert.equal(app.h.replayFiles.has('clear.json'), false)
    assert.equal(app.h.records.size, 0)
    assert.equal(app.h.photos.size, 0)
  })
}

await test('a clear that never started leaves the screen, its editor and Back as they were', async () => {
  const app = screen()
  app.h.faults.replayWriteFails = (path) => path.includes('clear')
  const work = app.ref('latestPracticeSessionRef')
  await app.confirmClear()
  assert.equal(app.state.mode, 'gallery')
  assert.equal(app.ref('latestPracticeSessionRef'), work, 'The editor comes back after a proven precommit failure')
  assert.deepEqual((app.ref('navigationRef') as { history: string[] }).history, ['picker', 'practice'], 'Back history is unchanged')
  assert.equal(app.h.records.size, 1, 'Nothing was removed')
  assert.ok(app.state.alerts.includes('Could not clear local work'))
})

if (failed.length) {
  console.error(`Legacy gallery clear retry: ${failed.length} failed, ${passed.length} passed\n- ${failed.join('\n- ')}`)
  process.exit(1)
}
console.log(`Legacy gallery clear retry: ${passed.length} cases passed\n- ${passed.join('\n- ')}`)
