// The real useDrawingLibrary hook (mobile/src/data/drawingLibrary.ts) through focus, Retry and refocus: a held
// library keeps its notice and cause while a read runs, never flashing an empty gallery. Synthetic data only.
import assert from 'node:assert/strict'
import * as drawingSession from '../mobile/src/data/drawingSession'
import * as practiceImageCleanup from '../mobile/src/data/practiceImageCleanup'
import * as previousWork from '../mobile/src/data/previousWork'
import * as lessonPractice from '../mobile/src/features/learn/lessonPractice'
import { createHookRuntime, loadHookModule } from './paper-hook-harness'

type Report = (reason?: string) => void
type Read = { resolve: (ids: string[], reason?: string) => void; reject: (reason?: string) => void }
const reads: Read[] = []
let sweeps = 0
let conflictsShown = 0
const runtime = createHookRuntime()
let focusEffect: (() => void | (() => void)) | undefined
const library = loadHookModule<typeof import('../mobile/src/data/drawingLibrary')>('mobile/src/data/drawingLibrary.ts', {
  'expo-router': { useFocusEffect: (effect: () => void | (() => void)) => { focusEffect = effect } },
  react: runtime.React,
  'react-native': { useWindowDimensions: () => ({ width: 390, height: 844 }) },
  './drawingImageFiles': { cleanupDrawingImagesInQueue: async () => undefined, cleanupOrphanedDrawingImages: async () => { sweeps += 1 } },
  './photoSanitizer': { migrateStoredPhotoMetadata: async () => ({ migrated: 0, skipped: 0, failed: 0, aborted: false }) },
  './nativeStorage': { previousWorkStorage: {
    loadPreviousWorkSessionsWithLegacyMigration: (_size: unknown, _current: unknown, onUnreadable: Report) => new Promise((resolve, reject) => {
      reads.push({
        resolve: (ids, reason) => {
          if (reason) onUnreadable(reason)
          resolve(ids.map((id) => ({ ...drawingSession.newDrawing({ kind: 'drawing', drawingId: 'cat', drawingName: 'Cat', drawingTheme: 'Animals' }), sessionId: id })))
        },
        reject: (reason) => {
          if (reason) onUnreadable(reason)
          reject(new Error('read failed'))
        },
      })
    }),
    noteLessonConflictShown: () => { conflictsShown += 1 },
  } },
  './drawingSession': drawingSession,
  './previousWork': previousWork,
  './practiceImageCleanup': practiceImageCleanup,
  '../features/learn/lessonPractice': lessonPractice,
  '../features/learn/lessonStorage': { settleInterruptedRestarts: async (sessions: unknown[]) => sessions },
})

// My drawings shows the library's notices. Home only lists drawings.
let showsNotices = true
const hook = () => library.useDrawingLibrary({ showsNotices })
let view = runtime.render(hook)
const rerender = () => { view = runtime.render(hook) }
const settle = async () => { for (let i = 0; i < 5; i += 1) await new Promise<void>((resolve) => setImmediate(resolve)); rerender() }
const state = () => ({ ids: view.drawings?.map((item) => item.sessionId), failed: view.failed, blockedBy: view.blockedBy, refreshing: view.refreshing })
let blur = focusEffect!()
rerender()
assert.equal(reads.length, 1, 'Focus loads once')
assert.deepEqual(state(), { ids: undefined, failed: false, blockedBy: undefined, refreshing: true }, 'True loading on first focus')

// Unfinished library work holds everything back.
reads[0].resolve([], 'pending-operation')
await settle()
assert.deepEqual(state(), { ids: [], failed: true, blockedBy: 'pending-operation', refreshing: false })

// Retry: the notice and its cause stay while the read runs, with Retry unavailable. A second press doesn't start another.
view.reload()
rerender()
view.reload()
rerender()
assert.equal(reads.length, 2)
assert.deepEqual(state(), { ids: [], failed: true, blockedBy: 'pending-operation', refreshing: true }, 'No empty gallery while retrying')

// A failed Retry keeps the held notice and never starts offering Restore.
reads[1].reject()
await settle()
assert.deepEqual(state(), { ids: [], failed: true, blockedBy: 'pending-operation', refreshing: false })

// Leaving and coming back retries automatically, still showing the notice until the read settles.
if (typeof blur === 'function') blur()
blur = focusEffect!()
rerender()
assert.equal(reads.length, 3, 'Refocus reads again')
assert.deepEqual(state(), { ids: [], failed: true, blockedBy: 'pending-operation', refreshing: true })
reads[2].resolve(['family-a'])
await settle()
assert.deepEqual(state(), { ids: ['family-a'], failed: false, blockedBy: undefined, refreshing: false })
assert.equal(sweeps, 1, 'The orphan sweep starts only after a complete read')

// A read from a screen that lost focus is ignored.
if (typeof blur === 'function') blur()
view.reload()
assert.equal(reads.length, 3, 'No Retry after leaving')
blur = focusEffect!()
rerender()
reads[3].resolve(['family-a', 'family-b'])
await settle()
assert.deepEqual(state().ids, ['family-a', 'family-b'])

// A lesson that wasn't restored is noted as shown only by a screen that shows it and is still there to.
for (const [screen, expected] of [['Home', 0], ['left during the read', 0], ['shown', 1]] as const) {
  if (typeof blur === 'function') blur()
  showsNotices = screen !== 'Home'
  rerender()
  blur = focusEffect!()
  rerender()
  if (screen === 'left during the read' && typeof blur === 'function') blur()
  reads.at(-1)!.resolve(['family-a'], 'lesson-conflict')
  await settle()
  assert.equal(conflictsShown, expected, screen)
}
assert.equal(state().blockedBy, 'lesson-conflict')
if (typeof blur === 'function') blur()
console.log('My drawings keeps a held notice and its cause through Retry, failed Retry and refocus')
