// Test the production queue and focus hooks together. A screen can return before the write that brought it back.
import assert from 'node:assert/strict'
import { createOperationQueue } from '../mobile/practiceOperations.ts'
import * as homeModel from '../mobile/src/features/home/homeModel.ts'
import * as preferenceReader from '../mobile/src/features/home/preferenceReader.ts'
import { createHookRuntime, loadHookModule } from './paper-hook-harness.ts'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

function focusHarness() {
  const runtime = createHookRuntime()
  let focused = true
  const router = {
    useFocusEffect(effect: () => void | (() => void)) {
      runtime.React.useEffect(() => focused ? effect() : undefined, [effect, focused])
    },
  }
  return { runtime, router, focus: () => { focused = true }, blur: () => { focused = false } }
}

async function queuedStyle(succeeds: boolean) {
  const queue = createOperationQueue()
  const gate = deferred<void>()
  let stored = 'simple'
  let reads = 0
  const artist = loadHookModule<typeof import('../mobile/src/data/artistLevel')>('mobile/src/data/artistLevel.ts', {
    './storageKeys': { whoIsDrawingKey: 'artist' },
    './nativeStorage': {
      readLocalSetting: () => queue(async () => { reads++; return stored }),
      writeLocalSetting: (_key: string, value: () => string) => queue(async () => {
        await gate.promise
        stored = value()
        return true
      }),
    },
  })
  const write = artist.writeArtistLevel('detailed').catch(() => false)
  const returning = [artist.readArtistLevel(), artist.readArtistLevel(), artist.readArtistLevel()]
  await settle()
  assert.equal(reads, 0, 'Home, Group and My words wait for the Grown-ups choice to settle')
  if (succeeds) gate.resolve()
  else gate.reject(new Error('storage unavailable'))
  assert.equal(await write, succeeds)
  assert.deepEqual(await Promise.all(returning), Array(3).fill(succeeds ? 'detailed' : 'simple'))
}

async function staleChoice() {
  const { runtime, router, focus, blur } = focusHarness()
  const reads = [deferred<string | null>(), deferred<string | null>(), deferred<string | null>()]
  let index = 0
  let writes = 0
  const save = deferred<boolean>()
  const { useArtistLevel } = loadHookModule<typeof import('../mobile/src/features/home/useArtistLevel')>(
    'mobile/src/features/home/useArtistLevel.ts', {
      react: runtime.React, 'expo-router': router, 'react-native': {},
      './homeModel': homeModel, './preferenceReader': preferenceReader,
      '../../data/artistLevel': {
        readArtistLevel: () => reads[index++].promise,
        writeArtistLevel: () => { writes++; return save.promise },
      },
    })
  const render = () => runtime.render(useArtistLevel)
  render()
  reads[0].resolve(null)
  await settle()
  const first = render()
  assert.equal(first.needsChoice, true)
  const earlier = first.choose('simple')
  blur(); render(); focus()
  assert.equal(render().needsChoice, false, 'the previous missing choice cannot enable onboarding')
  save.resolve(true)
  await earlier
  assert.equal(render().style, undefined, 'an old save cannot replace the refocus read')
  await first.choose('simple')
  reads[1].reject(new Error('offline'))
  await settle()
  assert.equal(render().needsChoice, false)
  await first.choose('simple')
  render().retry()
  render()
  reads[2].resolve('detailed')
  await settle()
  await first.choose('simple')
  assert.equal(writes, 1, 'stale callbacks cannot overwrite a household choice')
  assert.equal(render().style, 'detailed')
  runtime.unmount()
}

async function libraryRefresh() {
  const { runtime, router, blur, focus } = focusHarness()
  const reads: ReturnType<typeof deferred<string[]>>[] = []
  let sweeps = 0
  const partial: (() => void)[] = []
  const { useDrawingLibrary } = loadHookModule<typeof import('../mobile/src/data/drawingLibrary')>(
    'mobile/src/data/drawingLibrary.ts', {
      react: runtime.React, 'expo-router': router, 'react-native': { useWindowDimensions: () => ({ width: 390, height: 844 }) },
      './drawingSession': { isUntouchedBlankDrawing: () => false, isUntouchedDraft: () => false }, './previousWork': {}, './practiceImageCleanup': {},
      './photoSanitizer': { migrateStoredPhotoMetadata: async () => ({ migrated: 0, skipped: 0, failed: 0, aborted: false }) },
      '../features/learn/lessonPractice': { isEmptyLessonAttempt: () => false },
      '../features/learn/lessonStorage': { settleInterruptedRestarts: async (sessions: unknown[]) => sessions },
      './drawingImageFiles': { cleanupOrphanedDrawingImages() { sweeps++ } },
      './nativeStorage': { previousWorkStorage: {
        loadPreviousWorkSessionsWithLegacyMigration(_size: unknown, _guard: unknown, onPartial: () => void) {
          const read = deferred<string[]>()
          reads.push(read)
          partial.push(onPartial)
          return read.promise
        },
      } },
    })
  const render = () => runtime.render(useDrawingLibrary)
  render()
  reads[0].reject(new Error('first failure'))
  await settle()
  const first = render()
  assert.equal(first.failed, true)
  blur(); render(); focus()
  const pending = render()
  assert.equal(pending.failed, true)
  assert.equal(pending.refreshing, true, 'the first automatic retry must disable Try again')
  first.reload()
  render()
  assert.equal(reads.length, 2, 'a delayed tap cannot start a second read')
  reads[1].reject(new Error('second failure'))
  await settle()
  const retry = render()
  assert.equal(retry.refreshing, false)
  retry.reload(); retry.reload()
  assert.equal(render().refreshing, true)
  assert.equal(render().failed, true)
  assert.equal(reads.length, 3)
  partial[2]()
  reads[2].resolve(['saved'])
  await settle()
  assert.equal(render().failed, true)
  blur(); render(); focus()
  assert.equal(render().refreshing, true)
  assert.equal(render().failed, true)
  assert.deepEqual(render().drawings, ['saved'])
  // A late response after another navigation cannot enable the button while a newer load runs.
  blur(); render(); focus(); render()
  reads[3].resolve(['stale'])
  await settle()
  assert.equal(render().refreshing, true)
  assert.deepEqual(render().drawings, ['saved'])
  assert.equal(sweeps, 0, 'a partial or obsolete read cannot trigger image cleanup')
  reads[4].resolve(['saved', 'recovered'])
  await settle()
  assert.deepEqual(render().drawings, ['saved', 'recovered'])
  assert.equal(sweeps, 1)
  assert.equal(render().failed, false)
  assert.equal(render().refreshing, false)
  runtime.unmount()
}

const results = await Promise.allSettled([queuedStyle(true), queuedStyle(false), staleChoice(), libraryRefresh()])
for (const result of results) if (result.status === 'rejected') console.error(result.reason.message)
assert.ok(results.every((result) => result.status === 'fulfilled'), 'Home refresh checks')
console.log('Home refresh checks passed')
