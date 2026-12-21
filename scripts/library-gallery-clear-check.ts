// Drive the actual legacy gallery callbacks with a failed clear and a delayed automatic refresh.
import assert from 'node:assert/strict'
import type { SavedPracticeSession } from '../mobile/practiceStorageModel'
import { newDrawing } from '../mobile/src/data/drawingSession'
import { beginLegacyClear, clearRemovedNothing } from '../mobile/src/data/legacyClearSession'
import * as shared from '../shared'
import { callback, householdBindings } from './app-callback-harness'
import { harness } from './library-storage-harness'

const h = harness()
const store = h.boot()
const stale = newDrawing({ kind: 'drawing', drawingId: 'butterfly', drawingName: 'Butterfly', drawingTheme: 'Animals' })
stale.strokes = [{ path: 'M 10 10 L 50 20', color: '#18243A', width: 4, opacity: 1, mode: 'draw' }]
h.records.set(h.fileOf(stale.sessionId), JSON.stringify(stale))
let gallery = [stale]
const generation = { current: 0 }
const clearing = { current: false }
let confirm!: () => void
let refreshRequested = false
let checksOpened = 0
const opened: string[] = []
const ignore = () => undefined
const bindings = {
  previousWorkOperationGenerationRef: generation, workOperationGeneration: 0,
  drawingPreferencesClearInProgressRef: clearing, resumePersistenceEnabledRef: { current: true },
  latestPracticeSessionRef: { current: stale }, beginLegacyClear, clearRemovedNothing,
  setWorkOperationGeneration: ignore, setDrawingPreferencesClearInProgress: ignore, setActivePracticeSession: ignore,
  setPreviousWorkProblem: ignore,
  // The rest of the household state Clear all resets.
  ...Object.fromEntries(Object.entries(householdBindings(shared).bindings).filter(([name]) => !(name in { previousWorkOperationGenerationRef: 1, drawingPreferencesClearInProgressRef: 1, resumePersistenceEnabledRef: 1 }))),
  navigationRef: { current: { current: 'gallery', history: ['picker'] } },
  setPreviousWorkSessions: (next: SavedPracticeSession[] | ((rows: SavedPracticeSession[]) => SavedPracticeSession[])) => {
    gallery = typeof next === 'function' ? next(gallery) : next
  },
  deleteAllPreviousWorkSessions: () => h.appDeleteAll(store).then(() => ({ kind: 'complete', repairLeft: false })),
  refreshPreviousWork: () => { refreshRequested = true },
  Alert: { alert: (_title: string, _detail: string, buttons?: Array<{ onPress: () => void }>) => {
    if (buttons) confirm = buttons[1].onPress
  } },
  isWorkOperationCurrent: (id: number) => id === generation.current && !clearing.current,
  preparePracticeSessionForOpen: async () => stale, preparePracticeSourceForOpen: async () => stale.source,
  applyPracticeSource: ignore,
  setMode: (mode: string) => { if (mode !== 'picker') opened.push(mode) },
  openRemoval: () => { checksOpened += 1 },
  createPracticeSessionId: () => 'late-copy', savePreviousWorkSession: store.savePreviousWorkSession,
}
const resume = callback('openPreviousWorkSession', bindings)
const startFresh = callback('startFreshFromPreviousWork', bindings)
const duplicate = callback('duplicatePreviousWorkSession', bindings)
const remove = callback('deletePreviousWork', bindings)
const settle = () => new Promise<void>((resolve) => setImmediate(resolve))
h.faults.recordRemoveFails = true
callback('deleteAllPreviousWork', bindings)()
confirm()
await settle()
assert.ok(refreshRequested && !clearing.current && h.replayFiles.has('clear.json'))
// The failed clear itself opens My drawings, where Try again lives. That isn't an action from an old tile.
assert.deepEqual(opened, ['gallery'])
opened.length = 0
const visibleDuringRetry = gallery.length
// A press from the pre-clear render can reach JS even if the tiles were just hidden.
h.faults.recordRemoveFails = false
const replay = h.gallery(store)
resume(stale)
startFresh(stale)
duplicate(stale)
remove(stale)
assert.equal(checksOpened, 0, 'the old Delete action cannot open the grown-up check')
await replay
await settle()
const after = await h.gallery(h.boot())
assert.deepEqual({ visibleDuringRetry, opened, after: after.ids }, { visibleDuringRetry: 0, opened: [], after: [] })
// Actions rendered for a new drawing after recovery still work.
const restored = { ...stale, sessionId: 'new-work' }
const fresh = { ...bindings, workOperationGeneration: generation.current, createPracticeSessionId: () => 'fresh-copy',
  preparePracticeSessionForOpen: async () => restored }
callback('openPreviousWorkSession', fresh)(restored)
callback('duplicatePreviousWorkSession', fresh)(restored)
await settle()
assert.deepEqual(opened, ['practice'])
assert.deepEqual((await h.gallery(h.boot())).ids, ['fresh-copy'])
console.log('Legacy gallery drops pre-clear tiles and late actions while a failed clear finishes')
