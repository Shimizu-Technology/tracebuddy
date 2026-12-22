// Recently Deleted (#107): Delete, Start over and 1.x Clear drawing ask a grown-up, then keep the last marks on this device
// until they are brought back. The real storage, library, backup, editor and 1.x callbacks run over in-memory files and
// settings. A relaunch is a fresh set of modules on the same device. Synthetic data only. No device render.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { followLatestSave } from '../mobile/practiceOperations'
import { hasKeepsakeContent } from '../mobile/finishFindModel'
import { drawingLessonById } from '../shared/lessons/drawingLessons'
import type { DrawingLesson } from '../shared/lessons/drawingLessons'
import type { PracticeStroke, SavedPracticeSession } from '../mobile/practiceStorageModel'
import { undatedDrawingTime } from '../mobile/practiceStorageModel'
import { blankPracticeSource } from '../mobile/src/data/blankPage'
import * as drawingWork from '../mobile/src/data/drawingWork'
import { drawingCopy, newDrawing } from '../mobile/src/data/drawingSession'
import { drawingRecordFileName } from '../mobile/src/data/drawingRecords'
import * as drawingBackupModel from '../mobile/src/data/drawingBackupModel'
import * as restoreText from '../mobile/src/data/drawingRestoreText'
import { parseLessonProgress } from '../mobile/src/data/lessonAttempts'
import * as libraryRecoveryText from '../mobile/src/data/libraryRecoveryText'
import { isLibraryReplayRepairError, recentlyDeletedPhotoPrefix, recentlyDeletedPrefix } from '../mobile/src/data/libraryReplay'
import { makePaperCopyDrawing } from '../mobile/src/data/paperCopyModel'
import { makePaperKeepsake } from '../mobile/src/data/paperKeepsakeModel'
import { createPracticeImageCleanup, drawingImageUris } from '../mobile/src/data/practiceImageCleanup'
import { drawingSignature, openDrawingLease } from '../mobile/src/data/previousWork'
import { artFavoritesKey, learningProgressKey } from '../mobile/src/data/storageKeys'
import { drawingsGridLayout } from '../mobile/src/features/drawings/drawingsModel'
import * as recentlyDeletedModel from '../mobile/src/features/drawings/recentlyDeletedModel'
import * as removalFlow from '../mobile/src/features/drawings/removalFlow'
import type { RemovalState, RemovalTarget } from '../mobile/src/features/drawings/removalFlow'
import { lessonArchiveId, lessonSessionId } from '../mobile/src/features/learn/lessonPractice'
import type { CanvasHandle } from '../mobile/src/features/draw/DrawingCanvas'
import { theme } from '../mobile/src/ui/theme'
import { callback, moduleFunctions } from './app-callback-harness'
import { copyFiles } from './file-times'
import { png } from './image-fixtures'
import { mountEditor } from './native-draw-save-fixtures'
import { layout, targets } from './native-layout-harness'
import { docs, nativeEnv, recordRoot, replayRoot, withinTurns } from './native-storage-fakes'
import { olderApp } from './older-app'
import { createHookRuntime, loadHookModule, stubbedModules } from './paper-hook-harness'

const { recentlyDeletedLabel, recentlyDeletedView, restoreMessage } = recentlyDeletedModel
const { DrawingBackupError } = drawingBackupModel
const { drawingRestoreText } = restoreText
const passed: string[] = []
const failed: string[] = []
async function test(name: string, run: () => Promise<void> | void) {
  try {
    await run()
    passed.push(name)
  } catch (error) {
    failed.push(`${name}: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
  }
}

// --- Drawings and devices ---------------------------------------------------------------------------------------------------
type Env = ReturnType<typeof nativeEnv>
const metadata = drawingLessonById('simple/fish')!
const fish = { ...metadata, strokeWidth: 9, steps: Array.from({ length: metadata.stepCount }, () => ({ say: 'Draw', strokes: [], dots: [] })) } as DrawingLesson
const slotId = lessonSessionId(fish)
const ink = (mark: number): PracticeStroke => ({ path: `M ${mark} 0 L ${mark} 9`, color: '#18243A', width: 4, opacity: 1, mode: 'draw' })
const marks = (drawing: SavedPracticeSession | null | undefined) => drawing?.strokes.map(({ path }) => Number(path.split(' ')[1]))
const source = { kind: 'drawing', drawingId: 'cat', drawingName: 'Cat', drawingTheme: 'Animals' } as const
const picture = (strokes: number[], more: Partial<SavedPracticeSession> = {}): SavedPracticeSession => ({ ...newDrawing(source), strokes: strokes.map(ink), ...more })
const lessonDrawing = (strokes: number[], day = 1, more: Partial<SavedPracticeSession> = {}): SavedPracticeSession => ({
  ...newDrawing({ kind: 'drawing', drawingId: 'fish', drawingName: 'Fish', drawingTheme: 'Ocean' }), sessionId: slotId, title: 'Fish',
  createdAt: `2026-01-0${day}T00:00:00.000Z`, updatedAt: `2026-01-0${day}T01:00:00.000Z`, strokes: strokes.map(ink), ...more,
})
const relaunch = (env: Env) => nativeEnv(env)
const copyOf = (env: Env) => nativeEnv({ kv: new Map(env.kv), files: copyFiles(env.files), imageCleanup: env.imageCleanup })
const live = async (env: Env) => (await withinTurns(env.galleryDrawings(), 'My drawings')).map(marks)
const items = async (env: Env) => (await withinTurns(env.library.readRecentlyDeleted(), 'Recently Deleted')).items
const kept = async (env: Env) => (await items(env)).map(({ session }) => marks(session))
const stepOf = (env: Env) => parseLessonProgress(env.kv.get(learningProgressKey) ?? null).stepByLessonId[fish.id] ?? 0
const itemFiles = (env: Env) => [...env.files.keys()].filter((uri) =>
  uri.startsWith(`${replayRoot}repair/${recentlyDeletedPrefix}`) && !uri.startsWith(`${replayRoot}repair/${recentlyDeletedPhotoPrefix}`))
const photoCopies = (env: Env) => [...env.files.keys()].filter((uri) => uri.includes(recentlyDeletedPhotoPrefix))
async function saveDrawing(env: Env, drawing: SavedPracticeSession) {
  assert.equal(await env.library.saveDrawing(drawing, openDrawingLease(drawing.sessionId, await env.library.readDrawing(drawing.sessionId))), 'saved')
}
async function saveLesson(env: Env, drawing: SavedPracticeSession, step: number) {
  await saveDrawing(env, drawing)
  assert.equal(await env.lessons.saveLessonProgress(fish, step, false, openDrawingLease(slotId, drawing), () => true), 'current')
}
/** Nowhere else, whole, and it all comes back after a relaunch. */
async function assertRecovers(env: Env, expected: number[], label: string) {
  const next = relaunch(env)
  assert.deepEqual([await live(next), await kept(next)], [[], [expected]], `${label}: only in Recently Deleted after a relaunch`)
  const [item] = await items(next)
  assert.equal(await next.library.restoreDeletedDrawing(item.key), 'restored', label)
  const after = relaunch(next)
  assert.deepEqual([await live(after), await kept(after)], [[expected], []], `${label}: back in My drawings, and only there`)
}

// --- The grown-up check -------------------------------------------------------------------------------------------------------
function flowHarness() {
  let seed = 0.1
  const states: RemovalState[] = []
  const flow = removalFlow.createRemovalFlow({ changed: (state) => states.push(state), random: () => (seed = (seed + 0.6180339887) % 1) })
  let releases = 0
  flow.onReleased(() => { releases += 1 })
  const question = () => { assert.equal(flow.state.step, 'question'); return (flow.state as Extract<RemovalState, { step: 'question' }>).question }
  return { flow, states, question, releases: () => releases, answer: () => { const { id, answer } = question(); flow.answer(id, answer) } }
}
/** The whole way through: hold, answer, decide. */
async function approve(read: () => Promise<RemovalTarget | null>) {
  const check = flowHarness()
  await check.flow.open(read)
  check.answer()
  const done = await check.flow.decide()
  return { done, ...check }
}

await test('nothing is removed before the question, the answer and the decision, and every other way out starts over', async () => {
  let removed = 0
  const read = async (): Promise<RemovalTarget> => ({ title: 'Cat', kept: true, remove: async (isCurrent) => { if (!isCurrent()) return 'failed'; removed += 1; return 'done' } })
  const { flow, question, answer, releases } = flowHarness()
  await flow.open(read)
  assert.equal(await flow.decide(), false, 'a hold alone decides nothing')
  const first = question()
  const wrong = first.choices.find((choice) => choice !== first.answer)!
  flow.answer(first.id, wrong)
  assert.equal(flow.state.step, 'question')
  assert.notEqual(question().id, first.id, 'a wrong answer asks a new question')
  flow.answer(first.id, first.answer)
  assert.equal(flow.state.step, 'question', 'the answer to the old question is not an answer to this one')
  answer()
  assert.deepEqual(flow.state, { step: 'decide', title: 'Cat', kept: true })
  flow.cancel()
  assert.deepEqual([flow.state.step, releases(), removed], ['idle', 1, 0], 'Cancel lets go of the page')
  assert.equal(await flow.decide(), false)
  await flow.open(read)
  assert.equal(flow.state.step, 'question', 'an earlier answer doesn’t count again')
  answer()
  assert.equal(await flow.decide(), true)
  assert.deepEqual([flow.state.step, releases(), removed], ['idle', 2, 1])
})

await test('leaving while the page is read or the removal runs revokes the approval', async () => {
  const { flow, releases, answer, states } = flowHarness()
  let finishRead!: (target: RemovalTarget) => void
  const opening = flow.open(() => new Promise((resolve) => { finishRead = resolve }))
  flow.cancel()
  finishRead({ title: 'Cat', kept: true, remove: async () => 'done' })
  await opening
  assert.equal(states.some(({ step }) => step === 'question'), false, 'a cancelled check never asks')
  assert.ok(releases() >= 1)
  let still: (() => boolean) | undefined
  let finishRemove!: (result: 'done') => void
  await flow.open(async () => ({ title: 'Cat', kept: true, remove: (isCurrent) => { still = isCurrent; return new Promise((resolve) => { finishRemove = resolve }) } }))
  answer()
  const deciding = flow.decide()
  flow.cancel()
  assert.equal(still!(), true, 'Cancel can’t interrupt a removal under way')
  flow.cancel(true)
  assert.equal(still!(), false, 'the screen is gone')
  finishRemove('done')
  await deciding
  assert.equal(flow.state.step, 'idle')
})

await test('a problem says what happened and what to do, for each action', () => {
  for (const action of ['delete', 'start-over', 'clear'] as const) {
    for (const problem of ['failed', 'full', 'changed'] as const) {
      const { title, detail } = removalFlow.removalProblemText(action, problem)
      assert.ok(title && /^(Nothing was deleted|Your drawing is still here)\./.test(detail), `${action} ${problem}`)
    }
    assert.match(removalFlow.removalProblemText(action, 'full').detail, /Free up some space, then try again/)
  }
})

// --- The three ways to take a drawing away, with ink that isn't saved ------------------------------------------------------------
type Ink = 'a stroke in progress' | 'a failed save' | 'a draft that was never saved'
const inks: Ink[] = ['a stroke in progress', 'a failed save', 'a draft that was never saved']
type Page = { autosave?: () => Promise<boolean>; edit: (mark: number) => void; read: () => Promise<RemovalTarget | null>; expected: number[]; release: () => void; shown: () => number[]; draw: (mark: number) => Promise<boolean> }

async function openEditor(env: Env, unsaved: Ink) {
  const initial = picture(unsaved === 'a draft that was never saved' ? [] : [1])
  const saved = unsaved !== 'a draft that was never saved'
  if (saved) await saveDrawing(env, initial)
  // The canvas hands over the stroke under the finger only when it is held, as the real one does.
  let active: number | null = unsaved === 'a stroke in progress' ? 2 : null
  const end = async () => { if (active !== null) { const mark = active; active = null; add(mark) } }
  const canvas: { current: CanvasHandle } = { current: { fit() {}, turn() {}, release() {}, flush: end, hold: end } }
  const editor = mountEditor(env.library, initial, saved, canvas)
  const add = (mark: number) => { editor.view.change((value) => ({ ...value, strokes: [...value.strokes, ink(mark)] })); editor.render() }
  if (unsaved !== 'a stroke in progress') add(2)
  if (unsaved === 'a failed save') {
    env.faults.writeFails = (uri) => uri.startsWith(recordRoot)
    assert.equal(await editor.view.save(), 'failed')
    env.faults.writeFails = undefined
  }
  return { editor, add, expected: saved ? [1, 2] : [2] }
}

const actions: Record<'Delete' | 'Start over' | 'Clear drawing (1.x)', (env: Env, unsaved: Ink, realSave?: boolean) => Promise<Page>> = {
  async Delete(env, unsaved) {
    const { editor, add, expected } = await openEditor(env, unsaved)
    const { sessionId } = editor.view.session
    return {
      expected, edit: add, release: () => editor.view.release(), shown: () => marks(editor.render().session)!,
      draw: async (mark) => { add(mark); return await editor.view.save() === 'saved' },
      // As DrawingMenu does.
      async read() {
        const found = await env.library.readDrawingToDelete(sessionId)
        return found && {
          title: 'Cat', kept: true,
          remove: async (isCurrent) => {
            try { return await env.library.deleteDrawingVersion(sessionId, found.version, isCurrent) === 'deleted' ? 'done' : 'changed' } catch (error) {
              return isLibraryReplayRepairError(error) && error.reason === 'insufficient-space' ? 'full' : 'failed'
            }
          },
        }
      },
    }
  },
  async 'Start over'(env, unsaved) {
    const { editor, add, expected } = await openEditor(env, unsaved)
    return {
      expected, edit: add, release: () => editor.view.release(), shown: () => marks(editor.render().session)!,
      draw: async (mark) => { add(mark); return await editor.view.save() === 'saved' },
      // As DrawScreen does.
      async read() {
        const page = await editor.view.freeze()
        return { title: 'Cat', kept: true, remove: async (isCurrent) => {
          const outcome = await editor.view.clear(undefined, undefined, { page, isCurrent })
          return outcome === 'cleared' ? 'done' : outcome === 'full' ? 'full' : outcome === 'edited' ? 'changed' : 'failed'
        } }
      },
    }
  },
  async 'Clear drawing (1.x)'(env, unsaved, realSave) {
    const page = picture(unsaved === 'a draft that was never saved' ? [] : [1])
    if (page.strokes.length) await saveDrawing(env, page)
    const ref = <T,>(current: T) => ({ current })
    const ignore = () => undefined
    const strokesRef = ref(page.strokes)
    const active = ref(unsaved === 'a stroke in progress')
    const bindings: Record<string, unknown> = {
      previousWorkStorage: env.native.previousWorkStorage, queuePreviousWorkWrite: env.native.previousWorkStorage.queuePreviousWorkWrite,
      drawingSignature, isLibraryReplayRepairError, isWorthKeeping: drawingWork.isWorthKeeping,
      isStoredUploadedImageUri: () => false, storedUploadedImageUrisFromSession: () => [], storedUploadedImageUrisFromStickers: () => [],
      cleanupUploadedImageIfUnused: async () => undefined, cleanupStoredImageUrisIfUnusedBestEffort: ignore, activeStoredImageUris: new Set(),
      sessionIdRef: ref(page.sessionId), sessionCreatedAtRef: ref(page.createdAt), stampRef: ref(undefined), finishedAtRef: ref(undefined),
      sessionTitle: page.title, practiceSource: page.source, guideOpacity: 0.24, guideOnTop: true, markerColor: '#18243A', markerWidth: 9, brushToolId: 'marker',
      practiceStrokesRef: strokesRef, stickersRef: ref([]), touchOwnerRef: ref(null), drawingActiveRef: active,
      materializeActivePracticeStroke: () => active.current ? ink(2) : null, activePathRef: ref(''), activePointsRef: ref([]), activePointCountRef: ref(0), lastPointRef: ref(null),
      cancelActivePathUpdate: ignore, setActivePath: ignore, setActiveStrokeRender: ignore, setPracticeStrokes: ignore, setStickers: ignore, setStamp: ignore,
      setSelectedStickerId: ignore, setPhotoSessionId: ignore, setSaveStatus: ignore, setKeepsakeDate: ignore,
      saveRequestRef: ref(0), saveGenerationRef: ref(0), clearingGenerationRef: ref(null), workOperationGeneration: 0, isWorkOperationCurrent: () => true,
      persistedSessionRef: ref(true), savedStickerUrisRef: ref([]), lastSavedSignatureRef: ref(''), rememberPendingImageCleanup: ignore,
      createPracticeSessionId: () => `fresh-${Math.random()}`, onSessionDeleted: ignore,
    }
    const save = async () => {
      const session = bindings.snapshotPracticeSession as (strokes: PracticeStroke[], stickers: []) => SavedPracticeSession
      return env.native.previousWorkStorage.savePreviousWorkSession(session(strokesRef.current, []), () => true).catch(() => false)
    }
    bindings.savePracticeSessionNow = save
    // The save that autosave and going to the background start. The app's own, over the same storage.
    Object.assign(bindings, {
      autosaveReadyRef: ref(true), retryPendingImageCleanup: async () => undefined, hasKeepsakeContent, onSessionSaved: ignore, Alert: { alert: ignore },
      makePracticeSaveSignature: JSON.stringify, cleanupStoredImageUrisIfUnused: async () => undefined, followLatestSave, latestSaveRef: ref(null),
      savePreviousWorkSession: env.native.previousWorkStorage.savePreviousWorkSession,
    })
    // One context, so the error class one function throws is the one the other recognizes.
    Object.assign(bindings, moduleFunctions(['deletePreviousWorkSession', 'removalProblem', 'approvedWorkSignature', 'ApprovedWorkChangedError'], bindings))
    for (const name of ['snapshotPracticeSession', 'finishPracticeStroke', 'attemptPracticeSave']) bindings[name] = callback(name, bindings)
    const autosave = callback('savePracticeSessionNow', bindings) as () => Promise<boolean>
    if (realSave) bindings.savePracticeSessionNow = autosave
    for (const name of ['clearPracticeStrokes', 'readClear']) bindings[name] = callback(name, bindings)
    if (unsaved !== 'a stroke in progress') strokesRef.current = [...strokesRef.current, ink(2)]
    if (unsaved === 'a failed save') {
      env.faults.writeFails = (uri) => uri.startsWith(recordRoot)
      assert.equal(await save(), false)
      env.faults.writeFails = undefined
    }
    return {
      autosave, read: bindings.readClear as Page['read'], expected: page.strokes.length ? [1, 2] : [2], release: ignore,
      edit: (mark) => { strokesRef.current = [...strokesRef.current, ink(mark)] },
      shown: () => Array.from(strokesRef.current, ({ path }) => Number(path.split(' ')[1])),
      draw: async (mark) => { strokesRef.current = [...strokesRef.current, ink(mark)]; return save() },
    }
  },
}

for (const [action, open] of Object.entries(actions)) {
  for (const unsaved of inks) {
    await test(`${action} with ${unsaved}: every mark goes to Recently Deleted and comes back after a relaunch`, async () => {
      const env = nativeEnv()
      const page = await open(env, unsaved)
      const { done, flow } = await approve(page.read)
      assert.equal(done, true, JSON.stringify(flow.state))
      if (action !== 'Delete') assert.deepEqual(page.shown(), [], 'the page is empty')
      await assertRecovers(env, page.expected, 'deleted')
    })
    await test(`${action} with ${unsaved}: Cancel keeps the page, and drawing goes on`, async () => {
      const env = nativeEnv()
      const page = await open(env, unsaved)
      const { flow, answer } = flowHarness()
      flow.onReleased(page.release)
      await flow.open(page.read)
      answer()
      flow.cancel()
      assert.deepEqual([page.shown(), itemFiles(env)], [page.expected, []])
      assert.equal(await page.draw(3), true, 'the page can be drawn on and saved')
      assert.deepEqual([await live(relaunch(env)), await kept(relaunch(env))], [[[...page.expected, 3]], []])
    })
    for (const problem of ['failed', 'full'] as const) {
      await test(`${action} with ${unsaved}: when it can't be kept (${problem}), the page stays as it was and works`, async () => {
        const env = nativeEnv()
        const page = await open(env, unsaved)
        const free = env.fileSystem.getFreeDiskStorageAsync
        if (problem === 'full') env.fileSystem.getFreeDiskStorageAsync = async () => 1000
        else env.faults.writeFails = (uri) => uri.startsWith(replayRoot)
        const { done, flow } = await approve(page.read)
        assert.deepEqual([done, flow.state], [false, { step: 'problem', problem }])
        env.faults.writeFails = undefined
        env.fileSystem.getFreeDiskStorageAsync = free
        flow.cancel()
        page.release()
        assert.deepEqual([page.shown(), itemFiles(env)], [page.expected, []])
        assert.equal(await page.draw(3), true)
        assert.deepEqual([await live(relaunch(env)), await kept(relaunch(env))], [[[...page.expected, 3]], []])
      })
    }
  }
}

await test('an open editor never saves a deleted drawing back', async () => {
  for (const unsaved of inks) {
    const env = nativeEnv()
    const { editor, add } = await openEditor(env, unsaved)
    assert.equal(await env.library.deleteDrawing(editor.view.session.sessionId), true)
    add(9)
    assert.equal(await editor.view.saveLatest(), 'deleted', unsaved)
    assert.deepEqual([await live(relaunch(env)), (await kept(relaunch(env))).length], [[], 1], unsaved)
  }
})

await test('approval is for one version: a drawing that changed meanwhile stays', async () => {
  const env = nativeEnv()
  const drawing = picture([1])
  await saveDrawing(env, drawing)
  const found = (await env.library.readDrawingToDelete(drawing.sessionId))!
  await saveDrawing(env, { ...drawing, strokes: [ink(1), ink(5)], updatedAt: '2090-01-01T00:00:00.000Z' })
  assert.equal(await env.library.deleteDrawingVersion(drawing.sessionId, found.version), 'changed')
  assert.equal(await env.library.deleteDrawingVersion(drawing.sessionId, undefined, () => false), 'revoked')
  assert.deepEqual([await live(env), await kept(env)], [[[1, 5]], []])
})

await test('an empty page is never kept, and a blank page with only an eraser on it is empty', async () => {
  const env = nativeEnv()
  const empty = picture([], { source: blankPracticeSource(), strokes: [{ ...ink(1), mode: 'erase' }] })
  assert.equal(await env.native.previousWorkStorage.savePreviousWorkSession(empty, () => true), true)
  assert.equal(await env.library.deleteDrawing(empty.sessionId), true)
  const editor = mountEditor(env.library, picture([]), false)
  assert.equal(await editor.view.clear(), 'cleared')
  assert.deepEqual([await live(env), itemFiles(env)], [[], []])
})

await test('a separate drawing leaves the original alone', async () => {
  const env = nativeEnv()
  const original = picture([1])
  await saveDrawing(env, original)
  const copy = drawingCopy(original)
  const editor = mountEditor(env.library, copy, false)
  editor.view.change((value) => ({ ...value, strokes: [...value.strokes, ink(2)] }))
  assert.equal(await editor.render().save(), 'saved')
  assert.equal(await editor.view.clear(), 'cleared')
  assert.deepEqual([await live(env), await kept(env)], [[[1]], [[1, 2]]])
})

// --- Lessons, photos, and a place that is taken ----------------------------------------------------------------------------------
/** A lesson at step 2 with two photos, and nothing else. */
async function lessonWithPhotos() {
  const env = nativeEnv()
  const uri = `${docs}tracebuddy-uploads/shell.png`
  env.files.set(uri, png)
  const drawing = lessonDrawing([1, 2], 1, { stickers: [{ stickerId: 'shell', kind: 'image', label: 'Shell', x: 5, y: 5, width: 90, height: 90, rotation: 0, opacity: 1, uri }] })
  await saveLesson(env, drawing, 2)
  return { env, uri, drawing }
}
/** The app's own photo cleanup over this device: it removes every stored photo that nothing names. */
const sweepPhotos = (env: Env) => createPracticeImageCleanup(docs, {
  list: async (directory) => [...env.files.keys()].filter((uri) => uri.startsWith(directory)).map((uri) => uri.slice(directory.length)),
  readReferences: () => env.native.previousWorkStorage.queuePreviousWorkWrite(async () => (await env.native.previousWorkStorage.readSessionsForImageCleanupInQueue()).flatMap(drawingImageUris)),
  remove: async (uri) => { env.files.delete(uri) },
}).sweep()

await test('a lesson comes back with its marks, its photo and its step', async () => {
  const { env, uri } = await lessonWithPhotos()
  assert.equal(await env.library.deleteDrawing(slotId), true)
  assert.equal(stepOf(env), 0, 'the lesson starts at the beginning')
  const next = relaunch(env)
  await sweepPhotos(next)
  assert.ok(next.files.has(uri), 'cleanup keeps the photo')
  const [item] = await items(next)
  assert.equal(await next.library.restoreDeletedDrawing(item.key), 'restored')
  const opened = await relaunch(next).lessons.readLessonAttempt(fish)
  assert.deepEqual([marks(opened.drawing), opened.drawing?.stickers.map((item) => item.uri), stepOf(next)], [[1, 2], [uri], 2])
  await sweepPhotos(next)
  assert.ok(next.files.has(uri))
})

await test('when a lesson has a newer drawing, it keeps it and its own step, and the older one is a picture of its own', async () => {
  const { env } = await lessonWithPhotos()
  await env.library.deleteDrawing(slotId)
  await saveLesson(env, lessonDrawing([7], 5), 1)
  const [item] = await items(env)
  assert.equal(await env.library.restoreDeletedDrawing(item.key), 'copied')
  assert.deepEqual([(await live(env)).sort(), await kept(env), stepOf(env)], [[[1, 2], [7]], [], 1])
  assert.match(restoreMessage(item, 'copied').detail, /separate picture in My drawings\. The lesson hasn’t changed/)
})

await test('a lesson that moved on without any marks isn’t sent back', async () => {
  const { env } = await lessonWithPhotos()
  await env.library.deleteDrawing(slotId)
  env.kv.set(learningProgressKey, JSON.stringify({ ...parseLessonProgress(env.kv.get(learningProgressKey)!), stepByLessonId: { [fish.id]: 3 } }))
  const [item] = await items(env)
  assert.equal(await env.library.restoreDeletedDrawing(item.key), 'copied')
  assert.deepEqual([stepOf(env), await live(env), await env.library.readDrawing(slotId)], [3, [[1, 2]], null])
})

await test('a restore that fails or has no space keeps the item', async () => {
  for (const full of [false, true]) {
    const { env } = await lessonWithPhotos()
    await env.library.deleteDrawing(slotId)
    const [item] = await items(env)
    env.faults.writeFails = (uri) => uri.startsWith(recordRoot)
    if (full) env.fileSystem.getFreeDiskStorageAsync = async () => 1000
    const error = await env.library.restoreDeletedDrawing(item.key).then(() => null, (cause: unknown) => cause)
    assert.equal(isLibraryReplayRepairError(error) && error.reason === 'insufficient-space', full)
    env.faults.writeFails = undefined
    assert.deepEqual([await live(relaunch(env)), await kept(relaunch(env))], [[], [[1, 2]]])
  }
})

// --- Photos after a rollback -------------------------------------------------------------------------------------------------------
const paperFile = `${docs}tracebuddy-keepsakes/paper.png`
const chosenFile = `${docs}tracebuddy-uploads/chosen.png`
const chosenPhoto = { uri: chosenFile, name: 'My photo', width: 80, height: 80 }
/** A paper keepsake, a decorated copy that shares its photo, and a chosen photo that is drawn on. */
async function photoDrawings(env = nativeEnv()) {
  const otherPng = Buffer.from(png, 'base64')
  otherPng[19] = 7
  env.files.set(paperFile, png)
  env.files.set(chosenFile, otherPng.toString('base64'))
  const keepsake = makePaperKeepsake({ ...newDrawing(source), sessionId: 'paper' }, { uri: paperFile, width: 80, height: 80 })
  const copy: SavedPracticeSession = { ...makePaperCopyDrawing(keepsake), sessionId: 'copy', strokes: [ink(4)] }
  const chosen = picture([3], { sessionId: 'chosen', source: { ...source, kind: 'upload', drawingId: 'my-photo', uploadedImage: chosenPhoto } })
  for (const drawing of [keepsake, copy, chosen]) await saveDrawing(env, drawing)
  return { env, photos: new Map([[paperFile, env.files.get(paperFile)!], [chosenFile, env.files.get(chosenFile)!]]), ids: ['paper', 'copy', 'chosen'] }
}
/** The released app's photo cleanup, which hasn't changed since, over what its own storage says is in use. */
const releasedSweep = (env: Env) => {
  const { native: { previousWorkStorage: storage } } = olderApp(env)
  const { readSessionsForImageCleanupInQueue } = storage as unknown as { readSessionsForImageCleanupInQueue: () => Promise<SavedPracticeSession[]> }
  return createPracticeImageCleanup(docs, {
    list: async (directory) => [...env.files.keys()].filter((uri) => uri.startsWith(directory)).map((uri) => uri.slice(directory.length)),
    readReferences: async () => (await readSessionsForImageCleanupInQueue()).flatMap(drawingImageUris),
    remove: async (uri) => { env.files.delete(uri) },
  }).sweep()
}
const idsOf = (drawings: readonly SavedPracticeSession[]) => drawings.map(({ sessionId }) => sessionId).sort()

await test('the released app deletes the photos of deleted drawings, and the next version brings them back whole', async () => {
  const { env, photos, ids } = await photoDrawings()
  for (const id of ids) assert.equal(await env.library.deleteDrawing(id), true)
  assert.equal(photoCopies(env).length, 2, 'drawings that share a photo share its copy')
  await releasedSweep(env)
  assert.deepEqual([env.files.has(paperFile), env.files.has(chosenFile)], [false, false], 'that app’s cleanup takes both photos')
  const next = relaunch(env)
  assert.deepEqual(idsOf((await items(next)).map(({ session }) => session)), [...ids].sort())
  for (const [uri, bytes] of photos) assert.equal(next.files.get(uri), bytes, 'Recently Deleted can show it')
  await sweepPhotos(next)
  // Gone once more, so that Restore itself has to put them back.
  await releasedSweep(next)
  for (const [left, id] of [[2, 'copy'], [1, 'chosen'], [0, 'paper']] as const) {
    const item = (await items(next)).find(({ session }) => session.sessionId === id)!
    assert.equal(await next.library.restoreDeletedDrawing(item.key), 'restored')
    const restored = (await next.library.readDrawing(id))!
    for (const uri of drawingImageUris(restored)) assert.equal(next.files.get(uri), photos.get(uri), `${id} has its photo`)
    assert.equal(photoCopies(next).length, left, 'a copy goes with the last drawing that needs it')
  }
  const after = relaunch(next)
  await sweepPhotos(after)
  assert.deepEqual([idsOf(await after.galleryDrawings()), itemFiles(after), photoCopies(after)], [[...ids].sort(), [], []])
  for (const [uri, bytes] of photos) assert.equal(after.files.get(uri), bytes)
})

await test('a photo that can’t be copied, or put back, leaves the drawing where it is', async () => {
  const { env, photos, ids } = await photoDrawings()
  // Room for the drawing, not for its photo.
  env.files.set(chosenFile, 'A'.repeat(400_000))
  env.fileSystem.getFreeDiskStorageAsync = async () => 300_000
  const full = await env.library.deleteDrawing('chosen').then(() => null, (cause: unknown) => cause)
  assert.ok(isLibraryReplayRepairError(full) && full.reason === 'insufficient-space', 'no space for the photo is said as such')
  env.faults.readFails = (uri) => uri === paperFile
  await assert.rejects(env.library.deleteDrawing('paper'))
  env.faults.readFails = undefined
  assert.deepEqual([idsOf(await env.galleryDrawings()), itemFiles(env), photoCopies(env)], [[...ids].sort(), [], []])
  env.fileSystem.getFreeDiskStorageAsync = async () => 1e9
  await env.library.deleteDrawing('paper')
  await env.library.deleteDrawing('copy')
  await releasedSweep(env)
  const next = relaunch(env)
  next.fileSystem.getFreeDiskStorageAsync = async () => 1000
  const item = (await items(next)).find(({ session }) => session.paperPhoto)!
  const error = await next.library.restoreDeletedDrawing(item.key).then(() => null, (cause: unknown) => cause)
  assert.ok(isLibraryReplayRepairError(error) && error.reason === 'insufficient-space', 'no space to put the photo back')
  assert.deepEqual([await next.library.readDrawing('paper'), (await items(next)).length, photoCopies(next).length], [null, 2, 1])
  next.fileSystem.getFreeDiskStorageAsync = async () => 1e9
  assert.equal(await next.library.restoreDeletedDrawing(item.key), 'restored')
  assert.equal(next.files.get(paperFile), photos.get(paperFile))
})

await test('a delete or restore of a paper drawing stopped at any write, with a rollback after it, never loses the photo', async () => {
  for (const action of ['delete', 'restore'] as const) {
    const { env: start, photos } = await photoDrawings()
    await start.library.deleteDrawing('copy')
    await start.library.deleteDrawing('chosen')
    if (action === 'restore') { await start.library.deleteDrawing('paper'); await releasedSweep(start) }
    for (const kind of ['stops', 'one write fails', 'a move loses its answer'] as const) {
      for (let at = 1; at < 80; at += 1) {
        const env = copyOf(start)
        const key = action === 'restore' ? (await items(copyOf(env))).find(({ session }) => session.sessionId === 'paper')!.key : ''
        const writes = inject(env, kind, at)
        await (action === 'restore' ? env.library.restoreDeletedDrawing(key) : env.library.deleteDrawing('paper')).catch(() => undefined)
        Object.assign(env.faults, { writeFails: undefined, setFails: undefined, removeFails: undefined, copyFails: undefined, moveLost: undefined })
        await releasedSweep(env)
        const next = relaunch(env)
        const label = `${action}, ${kind} at ${at}`
        const shown = await next.galleryDrawings()
        const inRecovery = (await items(next)).filter(({ session }) => session.sessionId === 'paper')
        assert.equal(shown.filter(({ sessionId }) => sessionId === 'paper').length + inRecovery.length, 1, label)
        if (inRecovery[0]) assert.equal(await next.library.restoreDeletedDrawing(inRecovery[0].key), 'restored', label)
        assert.equal(next.files.get(paperFile), photos.get(paperFile), label)
        for (const item of await items(next)) await next.library.restoreDeletedDrawing(item.key)
        assert.deepEqual([itemFiles(next), photoCopies(next)], [[], []], label)
        for (const [uri, bytes] of photos) assert.equal(next.files.get(uri), bytes, label)
        if (writes() < at) break
      }
    }
  }
})

// --- Never over another drawing, and never without the marks ---------------------------------------------------------------------------
await test('Restore never goes over a drawing that has only an eraser, a stamp or a chosen photo on it', async () => {
  const { holdsWork } = drawingWork
  const photoSource = { ...source, kind: 'upload', drawingId: 'my-photo', uploadedImage: chosenPhoto } as const
  for (const [name, work] of Object.entries<Partial<SavedPracticeSession>>({
    eraser: { strokes: [{ ...ink(8), mode: 'erase' }] }, stamp: { stamp: 'sun' }, 'chosen photo': { source: photoSource }, 'paper photo': { paperPhoto: { uri: paperFile } },
  })) {
    const env = nativeEnv()
    const old = picture([1], { sessionId: 'legacy-cat' })
    await saveDrawing(env, old)
    await env.library.deleteDrawing('legacy-cat')
    const now = picture([], { sessionId: 'legacy-cat', createdAt: '2026-02-02T00:00:00.000Z', ...work })
    await saveDrawing(env, now)
    assert.equal(holdsWork(now), true, name)
    const [item] = await items(env)
    assert.equal(await env.library.restoreDeletedDrawing(item.key), 'taken', name)
    assert.equal(drawingSignature((await env.library.readDrawing('legacy-cat'))!), drawingSignature(now), name)
    // The same rule keeps it when it is deleted.
    await env.library.deleteDrawing('legacy-cat')
    assert.equal((await items(env)).length, 2, name)
  }
  assert.equal(holdsWork(picture([])), false)
})

await test('Start over on a page whose drawing was deleted or restored elsewhere keeps the marks that aren’t saved', async () => {
  for (const restored of [true, false]) for (const noticed of [false, true]) for (const fails of [false, true]) {
    const label = JSON.stringify({ restored, noticed, fails })
    const env = nativeEnv()
    const drawing = picture([1], { sessionId: 'cat' })
    await saveDrawing(env, drawing)
    const editor = mountEditor(env.library, (await env.library.readDrawing('cat'))!, true)
    await env.library.deleteDrawing('cat')
    if (restored) await env.library.restoreDeletedDrawing((await items(env))[0].key)
    editor.view.change((value) => ({ ...value, strokes: [...value.strokes, ink(2)] }))
    if (noticed) assert.equal(await editor.render().save(), restored ? 'changed' : 'deleted')
    if (fails) env.faults.writeFails = (uri) => uri.startsWith(replayRoot)
    const page = await editor.render().freeze()
    assert.equal(await editor.view.clear(undefined, undefined, { page, isCurrent: () => true }), fails ? 'failed' : 'cleared', label)
    env.faults.writeFails = undefined
    assert.deepEqual(marks(editor.render().session), fails ? [1, 2] : [], label)
    const inRecovery = (await kept(env)).map((list) => JSON.stringify(list)).sort()
    assert.deepEqual([await live(env), inRecovery], [restored ? [[1]] : [], [...(fails ? [] : ['[1,2]']), ...(restored ? [] : ['[1]'])].sort()], label)
  }
  // Nothing new on the page: it is already safe, so it isn't kept twice.
  const env = nativeEnv()
  await saveDrawing(env, picture([1], { sessionId: 'cat' }))
  const editor = mountEditor(env.library, (await env.library.readDrawing('cat'))!, true)
  await env.library.deleteDrawing('cat')
  assert.equal(await editor.view.clear(), 'cleared')
  assert.deepEqual([await live(env), await kept(env)], [[], [[1]]])
})

for (const action of ['Start over', 'Clear drawing (1.x)'] as const) {
  await test(`${action}: the approval is for the page that was read, and ends with its check`, async () => {
    for (const unsaved of inks) {
      const env = nativeEnv()
      const page = await actions[action](env, unsaved)
      const target = (await page.read())!
      assert.equal(await target.remove(() => false), 'failed', 'a check that is over removes nothing')
      page.release()
      assert.deepEqual([page.shown(), itemFiles(env)], [page.expected, []], unsaved)
      // The check ends while the removal waits for its turn, and then while the page is being kept.
      for (const asked of [1, 2, 3]) {
        let asks = 0
        const again = (await page.read())!
        const result = await again.remove(() => (asks += 1) <= asked)
        assert.notEqual(result, 'done', `${unsaved}, over after ${asked}`)
        page.release()
        assert.deepEqual([page.shown(), itemFiles(env)], [page.expected, []], `${unsaved}, over after ${asked}`)
      }
      const stale = (await page.read())!
      page.release()
      page.edit(3)
      assert.equal(await stale.remove(() => true), 'changed', unsaved)
      assert.deepEqual([page.shown(), await kept(env)], [[...page.expected, 3], []], unsaved)
    }
  })
}

await test('1.x Clear drawing: a stored drawing that someone else changed since the question stays', async () => {
  const env = nativeEnv()
  const page = await actions['Clear drawing (1.x)'](env, 'a stroke in progress')
  const target = (await page.read())!
  const [stored] = await env.galleryDrawings()
  await saveDrawing(env, { ...stored, strokes: [ink(7)], updatedAt: '2090-01-01T00:00:00.000Z' })
  assert.equal(await target.remove(() => true), 'changed')
  assert.deepEqual([await live(env), await kept(env), page.shown()], [[[7]], [], [1, 2]])
})

await test('replacing a file in Recently Deleted never costs the one that is there', async () => {
  const start = nativeEnv()
  const page = picture([1, 2], { sessionId: 'cat', updatedAt: '2026-02-01T00:00:00.000Z' })
  await saveDrawing(start, page)
  await start.library.deleteDrawing('cat')
  await saveDrawing(start, { ...page, strokes: [ink(1)], updatedAt: '2026-01-01T00:00:00.000Z' })
  const run = async (env: Env) => env.library.startOverDrawing(page, openDrawingLease('cat', await env.library.readDrawing('cat')), () => true)
  const full = copyOf(start)
  full.fileSystem.getFreeDiskStorageAsync = async () => 1000
  await assert.rejects(run(full))
  assert.deepEqual([await live(relaunch(full)), await kept(relaunch(full))], [[[1]], [[1, 2]]], 'a full device')
  for (const kind of ['stops', 'one write fails', 'a move loses its answer'] as const) {
    for (let at = 1; at < 40; at += 1) {
      const env = copyOf(start)
      const writes = inject(env, kind, at)
      await run(env).catch(() => undefined)
      Object.assign(env.faults, { writeFails: undefined, setFails: undefined, removeFails: undefined, copyFails: undefined, moveLost: undefined })
      for (const here of [env, relaunch(env)]) {
        const places = [...await live(here), ...await kept(here)].filter((list) => JSON.stringify(list) === '[1,2]')
        assert.equal(places.length, 1, `${kind} at ${at}: ${JSON.stringify([await live(here), await kept(here)])}`)
      }
      if (writes() < at) break
    }
  }
  await run(start)
  assert.deepEqual([await live(start), await kept(start), itemFiles(start).length], [[], [[1, 2]], 1])
})

// --- Stopped at any write -----------------------------------------------------------------------------------------------------------
type Stop = 'stops' | 'one write fails' | 'a move loses its answer'
function inject(env: Env, kind: Stop, at: number) {
  let writes = 0
  const fails = () => kind === 'stops' ? (writes += 1) >= at : (writes += 1) === at
  if (kind === 'a move loses its answer') env.faults.moveLost = fails
  else Object.assign(env.faults, { writeFails: fails, setFails: fails, removeFails: fails, copyFails: fails })
  return () => writes
}

await test('an interrupted second Start over at the same time returns unsaved ink to the lesson', async () => {
  const start = nativeEnv()
  const stamped = lessonDrawing([], 1, { lessonFinished: true, stamp: 'star' })
  const blank = lessonDrawing([], 2, { lessonFinished: true })
  await saveDrawing(start, stamped)
  assert.equal(await start.library.startOverDrawing(stamped, openDrawingLease(slotId, stamped), () => true, blank), 'saved')

  for (let at = 3; at <= 10; at += 1) {
    const env = copyOf(start)
    const page = { ...blank, strokes: [ink(102)] }
    // Let the second journal publish, then interrupt a disk operation while the slot is being replaced.
    let operations = 0
    const stops = () => itemFiles(env).length === 2 && (operations += 1) >= at
    Object.assign(env.faults, { readFails: stops, infoFails: stops, writeFails: stops, removeFails: stops })
    const move = env.fileSystem.moveAsync
    env.fileSystem.moveAsync = async (paths) => {
      if (stops()) throw new Error('Process stopped before move')
      await move(paths)
    }
    await env.library.startOverDrawing(page, openDrawingLease(slotId, blank), () => true, blank).catch(() => undefined)
    assert.ok(operations >= at, `stop at ${at}: reached the interrupted operation`)

    const next = relaunch(env)
    const { drawing } = await next.lessons.readLessonAttempt(fish)
    assert.deepEqual(marks(drawing), [102], `stop at ${at}: the interrupted reset returns the ink to the lesson`)
    assert.deepEqual((await items(next)).map(({ session }) => session.stamp), ['star'], `stop at ${at}: only the first page stays in Recently Deleted`)
  }
})

const interrupted: Record<string, { setUp: () => Promise<Env>; run: (env: Env) => Promise<unknown>; before: number[]; after: number[]; step?: number }> = {
  'Delete of a saved drawing': {
    setUp: async () => { const env = nativeEnv(); await saveDrawing(env, { ...picture([1, 2]), sessionId: 'cat' }); return env },
    run: (env) => env.library.deleteDrawing('cat'), before: [1, 2], after: [1, 2],
  },
  'Start over with ink that isn’t saved': {
    setUp: async () => { const env = nativeEnv(); await saveDrawing(env, { ...picture([1]), sessionId: 'cat' }); return env },
    run: async (env) => {
      const saved = (await env.library.readDrawing('cat'))!
      return env.library.startOverDrawing({ ...saved, strokes: [ink(1), ink(2)], updatedAt: '2090-01-01T00:00:00.000Z' }, openDrawingLease('cat', saved), () => true)
    }, before: [1], after: [1, 2],
  },
  'Delete of a lesson': {
    setUp: async () => (await lessonWithPhotos()).env, run: (env) => env.library.deleteDrawing(slotId), before: [1, 2], after: [1, 2], step: 2,
  },
  'Start over of a finished lesson': {
    setUp: async () => (await lessonWithPhotos()).env,
    run: async (env) => env.library.startOverDrawing((await env.library.readDrawing(slotId))!, openDrawingLease(slotId, await env.library.readDrawing(slotId)), () => true, lessonDrawing([], 6, { lessonFinished: true })),
    before: [1, 2], after: [1, 2],
  },
  'Restore of a lesson': {
    setUp: async () => { const { env } = await lessonWithPhotos(); await env.library.deleteDrawing(slotId); return env },
    run: async (env) => env.library.restoreDeletedDrawing((await items(env))[0].key), before: [1, 2], after: [1, 2], step: 2,
  },
}
for (const [name, { setUp, run, before, after, step }] of Object.entries(interrupted)) {
  await test(`${name} interrupted at any write: the drawing is in one place, whole, after every relaunch`, async () => {
    const start = await setUp()
    const seen = new Set<string>()
    for (const kind of ['stops', 'one write fails', 'a move loses its answer'] as const) {
      for (let at = 1; at < 80; at += 1) {
        const env = copyOf(start)
        const writes = inject(env, kind, at)
        await withinTurns(run(env).catch(() => undefined), name)
        const label = `${kind} at ${at}`
        // The app that goes on after a failure, the one after a relaunch, and the one after another.
        Object.assign(env.faults, { writeFails: undefined, setFails: undefined, removeFails: undefined, copyFails: undefined, moveLost: undefined })
        for (const device of [copyOf(env), env]) {
          for (let launch = 0; launch < 2; launch += 1) {
            const here = launch === 0 && device === env ? env : relaunch(device)
            const [shown, deleted] = [(await live(here)).filter((list) => list?.length), await kept(here)]
            const all = [...shown, ...deleted]
            assert.equal(all.length, 1, `${label}, launch ${launch}: ${JSON.stringify({ shown, deleted })}`)
            assert.ok([before, after].some((whole) => JSON.stringify(whole) === JSON.stringify(all[0])), `${label}: ${JSON.stringify(all)}`)
            if (shown.length && step !== undefined) assert.equal(stepOf(here), step, `${label}: the lesson has its step`)
            seen.add(shown.length ? 'live' : 'kept')
          }
        }
        const [item] = await items(relaunch(env))
        if (item) {
          assert.equal(await relaunch(env).library.restoreDeletedDrawing(item.key), 'restored', label)
          if (step !== undefined) assert.equal(stepOf(env), step, `${label}: the step comes back`)
        }
        if (writes() < at) break
      }
    }
    assert.deepEqual([...seen].sort(), ['kept', 'live'], 'the stops fall on both sides of the change')
  })
}

// --- Backups -------------------------------------------------------------------------------------------------------------------------
const share = async (env: Env) => { await withinTurns(env.backupModule('').shareDrawingBackup({ width: 370, height: 564 }), 'backup'); return env.shared.at(-1)! }
const restore = async (env: Env, json: string) => (await withinTurns(env.backupModule(json).pickAndRestoreDrawingBackup(), 'restore'))!

async function reviewBackup(env: Env, json: string) {
  const api = env.backupModule(json)
  const { restoreTransfer } = loadHookModule<typeof import('../mobile/src/features/transfers/backupTransfer')>(
    'mobile/src/features/transfers/backupTransfer.ts', {
      '../../data/drawingBackup': api, '../../data/drawingBackupModel': drawingBackupModel,
      '../../data/drawingRestoreText': restoreText, '../../data/libraryReplay': { isLibraryReplayRepairError },
      '../../data/libraryRecoveryText': libraryRecoveryText,
    },
  )
  const selection = (await api.pickDrawingBackup(() => true))!
  const request = restoreTransfer(selection)
  return { api, selection, request, decision: await request.prepare() }
}

await test('a backup has nothing from Recently Deleted, and an older one can’t bring it back', async () => {
  const env = nativeEnv()
  const cat = picture([1])
  await saveDrawing(env, cat)
  await saveDrawing(env, picture([5]))
  const older = await share(env)
  await env.library.deleteDrawing(cat.sessionId)
  const backup = await share(env)
  assert.deepEqual(JSON.parse(backup).drawings.map(marks), [[5]])
  assert.ok(!backup.includes(cat.sessionId))
  const result = await restore(env, older)
  assert.deepEqual([result.recentlyDeleted, result.added, result.conflicts], [1, 0, 0])
  assert.match(drawingRestoreText(result).message, /Left out 1 drawing because it’s in Recently Deleted on this device\..*open Recently Deleted in Grown-ups/s)
  assert.deepEqual([await live(env), await kept(env)], [[[5]], [[1]]])
  // Another device still takes it, and here it can come back first and then match the backup.
  assert.equal((await restore(nativeEnv(), older)).added, 2)
  await env.library.restoreDeletedDrawing((await items(env))[0].key)
  const again = await restore(env, older)
  assert.deepEqual([again.recentlyDeleted, again.added, again.unchanged], [undefined, 0, 2])
})

await test('#109: permanent removal needs a fresh, separate decision and changes what a confirmed backup can restore', async () => {
  const env = nativeEnv()
  await saveDrawing(env, picture([1], { sessionId: 'cat' }))
  const older = await share(env)
  await env.library.deleteDrawing('cat')
  const [item] = await items(env)
  const target = { kind: 'drawing' as const, item }
  const check = flowHarness()
  const read = async (): Promise<RemovalTarget> => ({
    title: 'Cat', kept: false,
    remove: async (isCurrent) => await env.library.permanentlyRemoveDeleted(target, isCurrent) === 'removed' ? 'done' : 'changed',
  })
  await check.flow.open(read)
  check.answer()
  check.flow.cancel()
  assert.equal(await check.flow.decide(), false)
  assert.deepEqual(await kept(env), [[1]])
  assert.equal((await restore(env, older)).recentlyDeleted, 1)
  await check.flow.open(read)
  check.answer()
  assert.equal(await check.flow.decide(), true)
  assert.deepEqual(await kept(relaunch(env)), [])
  const api = env.backupModule(older)
  const selected = (await api.pickDrawingBackup(() => true))!
  assert.equal(await api.restoreDrawingBackup(selected.backup, () => false), null)
  assert.deepEqual(await live(env), [])
  assert.equal((await api.restoreDrawingBackup(selected.backup, () => true))?.added, 1)
  assert.equal((await restore(env, older)).unchanged, 1)
  assert.deepEqual(await live(env), [[1]])
})

await test('#109: a backup confirmation queued before the unlink expires even if the file was already picked', async () => {
  const env = nativeEnv()
  await saveDrawing(env, picture([1], { sessionId: 'cat' }))
  const older = await share(env)
  await env.library.deleteDrawing('cat')
  const [item] = await items(env)
  const { api, selection, request, decision } = await reviewBackup(env, older)
  let atUnlink!: () => void
  let resume!: () => void
  const unlink = new Promise<void>((resolve) => { atUnlink = resolve })
  const paused = new Promise<void>((resolve) => { resume = resolve })
  const remove = env.fileSystem.deleteAsync
  env.fileSystem.deleteAsync = async (uri) => {
    if (uri.endsWith(item.key)) { atUnlink(); await paused }
    await remove(uri)
  }
  const removing = env.library.permanentlyRemoveDeleted({ kind: 'drawing', item }, () => true)
  await withinTurns(unlink, 'removal arrives at unlink')
  let committed = false
  const importing = Promise.resolve(decision.execute(() => { committed = true; return true }))
  const rejected = assert.rejects(importing, (error) => {
    assert.ok(error instanceof api.DrawingRestoreNeedsConfirmation)
    assert.deepEqual(request.failure(error), {
      title: 'Confirm the restore again',
      detail: 'A drawing was removed from Recently Deleted. Choose the backup again to review what could come back.',
    })
    return true
  })
  resume()
  assert.equal(await removing, 'removed')
  await rejected
  assert.equal(committed, false)
  assert.deepEqual(await live(env), [])
  assert.equal((await api.restoreDrawingBackup(selection.backup, () => true))?.added, 1)
})

await test('#109: a temporary photo-read stop asks to retry the same backup without removing a readable recovery record', async () => {
  const env = nativeEnv()
  env.files.set(chosenFile, png)
  const drawing = picture([], {
    sessionId: 'legacy-retry-photo', createdAt: undatedDrawingTime, updatedAt: undatedDrawingTime,
    source: { ...source, kind: 'upload', drawingId: 'my-photo', uploadedImage: chosenPhoto },
  })
  await saveDrawing(env, drawing)
  const older = await share(env)
  await env.library.deleteDrawing(drawing.sessionId)
  env.faults.readFails = (uri) => uri === chosenFile
  await assert.rejects(env.fileSystem.readAsStringAsync(chosenFile))
  const { items, unreadable } = await env.library.readRecentlyDeleted()
  assert.deepEqual([items.map(({ photo }) => photo), unreadable], [['available'], 0])
  const { request } = await reviewBackup(env, older)
  // #192 throws this reason for an uncertain photo match without an unreadable recovery record.
  const receipt = request.failure(new DrawingBackupError('unreadable-deleted'))
  assert.deepEqual(receipt, {
    title: 'Could not restore drawings',
    detail: 'Nothing was restored. A photo couldn’t be read. Try the same backup again.',
  })
  assert.doesNotMatch(receipt.detail, /remove|Recently Deleted/i)
  env.faults.readFails = undefined
  assert.equal((await restore(env, older)).recentlyDeleted, 1)
})

await test('#109: a stop at any removal write leaves the reviewed copy intact or gone, with shared photos still usable', async () => {
  const testDevice = nativeEnv({ kv: new Map(), files: new Map(), imageCleanup: true })
  const { env, photos } = await photoDrawings(testDevice)
  const shared = { stickerId: 'shared', label: 'Paper photo', kind: 'image' as const, x: 5, y: 5, width: 90, height: 90, rotation: 0, opacity: 1, uri: paperFile }
  const chosen = (await env.library.readDrawing('chosen'))!
  await saveDrawing(env, { ...chosen, stickers: [shared] })
  await env.library.deleteDrawing('chosen')
  await env.library.deleteDrawing('paper')
  const [item] = (await items(env)).filter(({ session }) => session.sessionId === 'chosen')
  const file = itemFiles(env).find((uri) => uri.endsWith(item.key))!
  const other = file.replace(/\.json$/, '.again.json')
  const payload = JSON.parse(env.files.get(file)!)
  payload.deleted.at = '2026-01-01T00:00:00.000Z'
  env.files.set(other, JSON.stringify(payload))
  const target = { kind: 'drawing' as const, item }
  const points = new Set<string>()
  for (const kind of ['stops', 'one write fails', 'unlink loses its answer'] as const) {
    for (let at = 1; at <= 20; at += 1) {
      const device = copyOf(env)
      let writes = 0
      const failed = (uri: string) => {
        writes += 1
        if (writes === at) points.add(uri)
        return kind === 'stops' ? writes >= at : writes === at
      }
      if (kind === 'unlink loses its answer') {
        const remove = device.fileSystem.deleteAsync
        device.fileSystem.deleteAsync = async (uri) => {
          await remove(uri)
          if (failed(uri)) throw new Error('Unlink landed before reporting a failure')
        }
      } else Object.assign(device.faults, { writeFails: failed, setFails: failed, removeFails: failed, copyFails: failed })
      if (await device.library.permanentlyRemoveDeleted(target, () => true).catch(() => 'interrupted') === 'removed') {
        assert.equal(device.files.has(file), false)
      }
      // #186 sees these exact repair names. Once the reviewed file has left, the earlier copy can't be revealed.
      const committed = !device.files.has(file)
      if (committed) assert.equal(device.files.has(other), false)
      const next = relaunch(device)
      assert.deepEqual(idsOf((await items(next)).map(({ session }) => session)), committed ? ['paper'] : ['chosen', 'paper'])
      assert.equal(await olderApp(next).native.previousWorkStorage.readPreviousWorkSession('chosen'), null)
      await sweepPhotos(next)
      assert.equal(next.files.get(paperFile), photos.get(paperFile))
      assert.equal(next.files.has(chosenFile), !committed)
      assert.equal(photoCopies(next).length, committed ? 1 : 2)
      if (writes < at) break
      assert.ok(at < 20, 'all removal writes were visited')
    }
  }
  assert.ok(points.has(file) && points.has(other) && points.has(chosenFile) && photoCopies(env).some((path) => points.has(path)))
})

await test('#109: removal follows either #108 recovery name, removes only an unfinished archive, and leaves a picture that is back, edited or not', async () => {
  const { env, uri } = await lessonWithPhotos()
  await env.library.deleteDrawing(slotId)
  const [item] = await items(env)
  const [base] = itemFiles(env)
  const again = base.replace(/\.json$/, '.again.json')
  const original = env.files.get(base)!
  const newer = lessonDrawing([9], 2)
  await saveLesson(env, newer, 3)
  const revision = { ...item.session, updatedAt: new Date(Date.parse(item.session.updatedAt) + 1).toISOString() }
  const planned = { ...revision, sessionId: lessonArchiveId(revision) }
  const archiveFile = recordRoot + drawingRecordFileName(planned.sessionId)
  const marked = JSON.parse(original)
  marked.deleted.copy = planned.sessionId
  for (const [oldFile, newFile] of [[base, again], [again, base]]) {
    for (const phase of ['renamed', 'planned', 'staged', 'landed', 'edited', 'unreadable alias', 'new deletion'] as const) {
      const testDevice = copyOf(env)
      testDevice.files.delete(base)
      testDevice.files.set(newFile, JSON.stringify(marked))
      if (phase !== 'renamed') testDevice.files.set(oldFile, original)
      const unlinks: string[] = []
      if (phase === 'staged') {
        testDevice.files.set(archiveFile + '.pending', JSON.stringify(planned))
        const unlink = testDevice.fileSystem.deleteAsync
        testDevice.fileSystem.deleteAsync = async (uri) => {
          unlinks.push(uri)
          await unlink(uri)
        }
      }
      if (phase === 'landed') testDevice.files.set(archiveFile, JSON.stringify(planned))
      if (phase === 'edited') testDevice.files.set(archiveFile, JSON.stringify({ ...planned, strokes: [ink(99)] }))
      if (phase === 'unreadable alias') testDevice.faults.readFails = (uri) => uri === newFile
      if (phase === 'new deletion') {
        testDevice.files.delete(oldFile)
        testDevice.files.set(newFile, JSON.stringify({ ...marked, deleted: { ...marked.deleted, at: new Date(Date.parse(item.deletedAt) + 5).toISOString() } }))
      }
      const target = { kind: 'drawing' as const, item: { ...item, key: oldFile.slice(oldFile.lastIndexOf('/') + 1) } }
      if (phase === 'planned') {
        const [current] = await items(relaunch(testDevice))
        assert.ok(newFile.endsWith(current.key), 'a relaunch keeps the copy plan whichever name holds it')
      }
      const removal = await testDevice.library.permanentlyRemoveDeleted(target, () => true)
      const changed = phase === 'unreadable alias' || phase === 'new deletion'
      assert.equal(removal, changed ? 'changed' : 'removed', `${phase} from ${target.item.key}`)
      if (phase === 'staged') {
        const archiveUnlink = unlinks.indexOf(archiveFile + '.pending')
        assert.ok(archiveUnlink >= 0 && archiveUnlink < unlinks.indexOf(oldFile),
          'startup settlement leaves both recovery names intact until the approved removal clears the unfinished write')
        assert.ok(unlinks.indexOf(oldFile) < unlinks.indexOf(newFile), 'the name that holds the plan goes last')
      }
      if (changed) {
        assert.ok(testDevice.files.has(newFile))
      } else {
        assert.equal(testDevice.files.has(archiveFile + '.pending'), false)
        assert.deepEqual(itemFiles(testDevice), [])
        const reopened = relaunch(testDevice)
        const there = phase === 'landed' ? [1, 2] : phase === 'edited' ? [99] : undefined
        assert.deepEqual(marks(await reopened.library.readDrawing(planned.sessionId)), there, phase)
        if (there) assert.ok(reopened.files.has(uri), 'with its photo')
        assert.deepEqual(await kept(reopened), [])
      }
      assert.deepEqual([marks(await testDevice.library.readDrawing(slotId)), stepOf(testDevice)], [[9], 3])
    }
  }
})

await test('#109: every stop while removing a #108 archive leaves its plan intact or retires both names and the archive', async () => {
  const { env } = await lessonWithPhotos()
  await env.library.deleteDrawing(slotId)
  const [item] = await items(env)
  const [base] = itemFiles(env)
  const again = base.replace(/\.json$/, '.again.json')
  const archived = { ...item.session, sessionId: lessonArchiveId(item.session) }
  const archiveFile = recordRoot + drawingRecordFileName(archived.sessionId)
  const marked = JSON.parse(env.files.get(base)!)
  marked.deleted.copy = archived.sessionId
  env.files.set(again, JSON.stringify(marked))
  env.files.set(archiveFile + '.pending', JSON.stringify(archived))
  await saveLesson(env, lessonDrawing([9], 2), 3)
  const target = { kind: 'drawing' as const, item }
  const points = new Set<string>()
  for (const kind of ['stops', 'one unlink fails'] as const) {
    for (let at = 1; at <= 20; at += 1) {
      const device = copyOf(env)
      let writes = 0
      device.faults.removeFails = (uri) => {
        writes += 1
        if (writes === at) points.add(uri)
        return kind === 'stops' ? writes >= at : writes === at
      }
      await device.library.permanentlyRemoveDeleted(target, () => true).catch(() => undefined)
      const committed = !device.files.has(again)
      if (committed) {
        assert.deepEqual(itemFiles(device), [])
        assert.equal(device.files.has(archiveFile + '.pending'), false)
      }
      const reopened = relaunch(device)
      assert.deepEqual(await kept(reopened), committed ? [] : [[1, 2]], `${kind} at ${at}`)
      if (!committed) assert.equal(await reopened.library.permanentlyRemoveDeleted(target, () => true), 'removed')
      assert.deepEqual([await reopened.library.readDrawing(archived.sessionId), marks(await reopened.library.readDrawing(slotId)), stepOf(reopened)], [null, [9], 3])
      if (writes < at) break
      assert.ok(at < 20, 'all archive removal writes were visited')
    }
  }
  for (const name of [base, again, archiveFile + '.pending']) assert.ok(points.has(name), name)
})

await test('#108, #109: Remove for good stopped at any write never takes a lesson picture that is back, or its photo', async () => {
  const { env, uri } = await lessonWithPhotos()
  await env.library.deleteDrawing(slotId)
  const [item] = await items(env)
  const [base] = itemFiles(env)
  const again = base.replace(/\.json$/, '.again.json')
  const archived = { ...item.session, sessionId: lessonArchiveId(item.session), strokes: [ink(5)] }
  const marked = JSON.parse(env.files.get(base)!)
  marked.deleted.copy = archived.sessionId
  await saveLesson(env, lessonDrawing([9], 2), 3)
  for (const [planFile, oldFile] of [[base, again], [again, base]]) {
    const start = copyOf(env)
    start.files.set(oldFile, env.files.get(base)!)
    start.files.set(planFile, JSON.stringify(marked))
    start.files.set(recordRoot + drawingRecordFileName(archived.sessionId), JSON.stringify(archived))
    start.files.delete(uri) // The released app took it, so the picture needs the copy that is kept here.
    const stopped = new Set<boolean>()
    for (const kind of ['stops', 'one write fails'] as const) {
      for (let at = 1; at <= 30; at += 1) {
        const device = copyOf(start)
        const writes = inject(device, kind, at)
        const removed = await device.library.permanentlyRemoveDeleted({ kind: 'drawing', item }, () => true).catch(() => 'failed')
        stopped.add(removed === 'removed')
        const next = relaunch(device)
        assert.deepEqual([(await live(next)).sort(), await kept(next), next.files.get(uri), stepOf(next)], [[[5], [9]], [], png, 3], `${kind} at ${at}, plan in ${planFile}`)
        if (writes() < at) break
        assert.ok(at < 30)
      }
    }
    assert.deepEqual([...stopped].sort(), [false, true])
  }
})

await test('#109: unreadable recovery files can be removed one at a time, allowing a confirmed import', async () => {
  const env = nativeEnv()
  await saveDrawing(env, picture([1], { sessionId: 'cat' }))
  await saveDrawing(env, picture([2], { sessionId: 'dog' }))
  const older = await share(env)
  await env.library.deleteDrawing('cat')
  await env.library.deleteDrawing('dog')
  const cat = (await items(env)).find(({ session }) => session.sessionId === 'cat')!
  const file = itemFiles(env).find((uri) => uri.endsWith(cat.key))!
  for (const fault of ['invalid JSON', 'read error']) {
    const device = copyOf(env)
    if (fault === 'invalid JSON') device.files.set(file, '{torn')
    else device.faults.readFails = (uri) => uri === file
    const list = await device.library.readRecentlyDeleted()
    assert.deepEqual([list.unreadableKeys, list.items.map(({ session }) => session.sessionId)], [[cat.key], ['dog']], fault)
    await assert.rejects(restore(device, older), (error) => error instanceof DrawingBackupError && error.reason === 'unreadable-deleted')
    const target = { kind: 'unreadable' as const, key: cat.key }
    assert.equal(await device.library.permanentlyRemoveDeleted(target, () => false), 'revoked')
    assert.ok(device.files.has(file))
    assert.equal(await device.library.permanentlyRemoveDeleted(target, () => true), 'removed')
    assert.equal(device.files.has(file), false)
    assert.deepEqual(await kept(relaunch(device)), [[2]])
    const result = await restore(device, older)
    assert.deepEqual([result.added, result.recentlyDeleted, await live(device)], [1, 1, [[1]]])
  }
  assert.equal(await env.library.permanentlyRemoveDeleted({ kind: 'unreadable', key: cat.key }, () => true), 'changed', 'a readable item cannot be removed through the unreadable-file action')
})

await test('#109: only a lost mirrored photo and remaining drawing marks allow the fallback', async () => {
  const { env } = await photoDrawings()
  const interruptedDelete = copyOf(env)
  await env.library.deleteDrawing('paper')
  await env.library.deleteDrawing('chosen')
  const [withPhoto, photoOnly] = ['chosen', 'paper'].map((id) => itemFiles(env).find((file) => env.files.get(file)?.includes(`"sessionId":"${id}"`))!)
  const initial = (await items(env)).find(({ key }) => withPhoto.endsWith(key))!
  assert.equal(initial.photo, 'available')
  assert.equal(await env.library.restoreDeletedDrawing(initial.key, { item: initial, isCurrent: () => true }), 'changed')
  for (const path of photoCopies(env)) env.files.delete(path)
  env.files.delete(paperFile)
  env.files.delete(chosenFile)
  // A stop after publishing the recovery file can leave this exact drawing in My drawings too.
  interruptedDelete.files.set(withPhoto, env.files.get(withPhoto)!)
  interruptedDelete.files.delete(chosenFile)
  const [duplicate] = await items(interruptedDelete)
  assert.equal(duplicate.photo, 'marks-only')
  assert.equal(await interruptedDelete.library.restoreDeletedDrawing(duplicate.key, { item: duplicate, isCurrent: () => true }), 'restored')
  assert.deepEqual([drawingImageUris(await interruptedDelete.library.readDrawing('chosen')), await kept(interruptedDelete)], [[], []])
  const device = relaunch(env)
  const list = await items(device)
  const chosen = list.find(({ key }) => withPhoto.endsWith(key))!
  const paper = list.find(({ key }) => photoOnly.endsWith(key))!
  assert.equal(chosen.photo, 'marks-only')
  assert.equal(paper.photo, 'lost')
  assert.equal(await device.library.restoreDeletedDrawing(chosen.key), 'photo-lost')
  assert.equal(await device.library.restoreDeletedDrawing(paper.key, { item: paper, isCurrent: () => true }), 'photo-lost')
  assert.equal(await device.library.restoreDeletedDrawing(chosen.key, { item: chosen, isCurrent: () => false }), 'changed')
  assert.equal(await device.library.restoreDeletedDrawing(chosen.key, { item: chosen, isCurrent: () => true }), 'restored')
  const next = relaunch(device)
  const drawing = await next.library.readDrawing('chosen')
  assert.deepEqual([marks(drawing), drawingImageUris(drawing), idsOf((await items(next)).map(({ session }) => session))], [[3], [], ['paper']])
  assert.equal(await next.library.permanentlyRemoveDeleted({ kind: 'drawing', item: paper }, () => true), 'removed')
  assert.deepEqual(await kept(next), [])
})

await test('#109: interrupted marks-only restore keeps the lesson in one place and never writes the discarded photo reference', async () => {
  const { env, uri } = await lessonWithPhotos()
  await env.library.deleteDrawing(slotId)
  const [photo] = photoCopies(env)
  env.files.delete(uri)
  env.files.delete(photo)
  const [item] = await items(env)
  for (const kind of ['stops', 'one write fails', 'a move loses its answer'] as const) {
    const states = new Set<string>()
    for (let at = 1; at <= 30; at += 1) {
      const device = copyOf(env)
      const writes = inject(device, kind, at)
      await device.library.restoreDeletedDrawing(item.key, { item, isCurrent: () => true }).catch(() => undefined)
      const next = relaunch(device)
      const restored = await next.library.readDrawing(slotId)
      const recovery = await kept(next)
      assert.deepEqual(recovery, restored ? [] : [[1, 2]], `${kind} at ${at}`)
      assert.equal(stepOf(next), restored ? 2 : 0)
      assert.equal(next.files.has(uri), false)
      if (restored) assert.deepEqual([marks(restored), drawingImageUris(restored)], [[1, 2], []])
      states.add(restored ? 'restored' : 'kept')
      if (writes() < at) break
      assert.ok(at < 30, 'all marks-only restore writes were visited')
    }
    assert.ok(states.has('restored'))
    if (kind === 'stops') assert.ok(states.has('kept'))
  }
})

await test('a lesson in Recently Deleted is matched in both of its forms, and its step stays out too', async () => {
  const { env } = await lessonWithPhotos()
  const active = await share(env)
  const other = copyOf(env)
  await env.library.deleteDrawing(slotId)
  assert.equal((await restore(env, active)).recentlyDeleted, 1)
  assert.deepEqual([await live(env), stepOf(env)], [[], 0], 'not its step either')
  // On another device the same attempt became a picture after Draw again, and a new attempt is under way there.
  await other.lessons.restartSavedLesson(fish, openDrawingLease(slotId, await other.library.readDrawing(slotId)), () => true)
  await saveLesson(other, lessonDrawing([8], 6), 1)
  const archived = await share(other)
  assert.equal(JSON.parse(archived).drawings.length, 2)
  const result = await restore(env, archived)
  assert.deepEqual([result.recentlyDeleted, result.added, result.conflicts], [1, 1, 0])
  assert.deepEqual([await live(env), await kept(env), stepOf(env)], [[[8]], [[1, 2]], 1], 'the independent attempt arrives at its own step')
})

await test('a picture of a lesson in Recently Deleted doesn’t come back as the lesson’s drawing', async () => {
  const { env } = await lessonWithPhotos()
  const active = await share(env)
  const drawing = (await env.library.readDrawing(slotId))!
  await env.lessons.restartSavedLesson(fish, openDrawingLease(slotId, drawing), () => true)
  const archive = (await env.galleryDrawings()).find(({ sessionId }) => sessionId === lessonArchiveId(drawing))!
  await env.library.deleteDrawing(archive.sessionId)
  assert.equal((await restore(env, active)).recentlyDeleted, 1)
  assert.deepEqual([await live(env), await kept(env)], [[], [[1, 2]]])
})

/** A component from source, with plain elements for everything it draws. */
type Shown = { type: unknown; props: Record<string, unknown> }
const jsx = (type: unknown, props: Record<string, unknown>): Shown => ({ type, props })
const flatten = (node: unknown): Shown[] => Array.isArray(node) ? node.flatMap(flatten)
  : node && typeof node === 'object' && 'props' in node ? [node as Shown, ...flatten((node as Shown).props.children)] : []
const textOf = (node: unknown): string => Array.isArray(node) ? node.map(textOf).join('') : typeof node === 'string' || typeof node === 'number' ? String(node)
  : node && typeof node === 'object' && 'props' in node ? textOf((node as Shown).props.children) : ''

// --- Review round 2 -----------------------------------------------------------------------------------------------------------------
for (const action of ['Delete', 'Start over'] as const) {
  await test(`${action} while another deleted drawing can't be settled: the drawing is in Recently Deleted, not nowhere`, async () => {
    for (const unsaved of [false, true]) {
      const env = nativeEnv()
      await saveDrawing(env, picture([8], { sessionId: 'other' }))
      await env.library.deleteDrawing('other')
      const drawing = picture([1], { sessionId: 'cat' })
      await saveDrawing(env, drawing)
      const next = relaunch(env)
      next.faults.infoFails = (uri) => uri.startsWith(`${recordRoot}other`)
      const page = unsaved ? { ...drawing, strokes: [ink(1), ink(2)], updatedAt: '2090-01-01T00:00:00.000Z' } : drawing
      if (action === 'Delete') assert.equal(await next.library.deleteDrawing('cat'), true)
      else assert.equal(await next.library.startOverDrawing(page, openDrawingLease('cat', await next.library.readDrawing('cat')), () => true), 'saved')
      next.faults.infoFails = undefined
      const label = `${action}, ${unsaved ? 'unsaved' : 'saved'}`
      const expected = action === 'Start over' && unsaved ? [1, 2] : [1]
      for (const here of [next, relaunch(next)]) assert.deepEqual([await live(here), (await kept(here)).sort()], [[], [expected, [8]].sort()], label)
    }
  })
}

await test('Start over of a finished lesson keeps its page while another deleted drawing can’t be settled', async () => {
  const { env } = await lessonWithPhotos()
  await saveDrawing(env, picture([8], { sessionId: 'other' }))
  await env.library.deleteDrawing('other')
  const next = relaunch(env)
  next.faults.infoFails = (uri) => uri.startsWith(`${recordRoot}other`)
  const drawing = (await next.library.readDrawing(slotId))!
  assert.equal(await next.library.startOverDrawing(drawing, openDrawingLease(slotId, drawing), () => true, lessonDrawing([], 6, { lessonFinished: true })), 'saved')
  next.faults.infoFails = undefined
  assert.deepEqual((await kept(relaunch(next))).sort(), [[1, 2], [8]])
})

await test('while something in Recently Deleted can’t be read, a backup restores nothing: no drawing, step or favorite', async () => {
  const { env } = await lessonWithPhotos()
  await saveDrawing(env, picture([5], { sessionId: 'cat' }))
  env.kv.set(artFavoritesKey, JSON.stringify(['simple/fish']))
  const older = await share(env)
  env.kv.delete(artFavoritesKey)
  await env.library.deleteDrawing(slotId)
  await env.library.deleteDrawing('cat')
  const stepOnly = JSON.parse(older)
  stepOnly.drawings = []
  delete stepOnly.lessonAttempts
  for (const damaged of [itemFiles(env), itemFiles(env).slice(0, 1)]) {
    const device = copyOf(env)
    for (const file of damaged) device.files.set(file, '{torn')
    for (const json of [older, JSON.stringify({ ...stepOnly, images: [] })]) {
      const before = JSON.stringify([[...device.kv], [...device.files]].map((entries) => entries.filter(([key]) => !key.includes('picked-'))))
      const { request, decision } = await reviewBackup(device, json)
      const error = await Promise.resolve(decision.execute(() => true)).then(() => null, (cause: unknown) => cause)
      assert.ok(error instanceof DrawingBackupError && error.reason === 'unreadable-deleted', String(error))
      assert.deepEqual(request.failure(error), {
        title: 'Could not restore drawings',
        detail: 'Nothing was restored. Open Recently Deleted in Grown-ups. Try again there, or remove the unreadable drawing before you restore this backup.',
      })
      assert.equal(JSON.stringify([[...device.kv], [...device.files]].map((entries) => entries.filter(([key]) => !key.includes('picked-')))), before, 'nothing is written')
      assert.deepEqual([await live(device), stepOf(device)], [[], 0])
    }
  }
  assert.equal((await restore(env, older)).recentlyDeleted, 2, 'a complete list is left out as before')
})

await test('#109: a repeated delete cannot overwrite an unreadable recovery file', async () => {
  const env = nativeEnv()
  const drawing = picture([1], { sessionId: 'cat' })
  await saveDrawing(env, drawing)
  await env.library.deleteDrawing(drawing.sessionId)
  const [file] = itemFiles(env)
  const other = file.replace(/\.json$/, '.again.json')
  env.files.set(other, env.files.get(file)!)
  const before = [env.files.get(file), env.files.get(other)]
  env.faults.readFails = (uri) => uri === file || uri === other
  await saveDrawing(env, drawing)
  await assert.rejects(env.library.deleteDrawing(drawing.sessionId), /An earlier recovery copy could not be read/)
  assert.deepEqual([env.files.get(file), env.files.get(other)], before)
  assert.deepEqual(marks(await env.library.readDrawing(drawing.sessionId)), [1])
})

await test('#109: reopening retires a leftover marks-only plan after its recovery file is gone', async () => {
  const { env, uri } = await lessonWithPhotos()
  await env.library.deleteDrawing(slotId)
  const [mirror] = photoCopies(env)
  env.files.delete(uri)
  env.files.delete(mirror)
  const [item] = await items(relaunch(env))
  const plan = `${replayRoot}repair/deleted-marks-return-${item.key}`
  env.faults.removeFails = (path) => path === plan
  await assert.rejects(env.library.restoreDeletedDrawing(item.key, { item, isCurrent: () => true }))
  assert.equal(env.files.has(plan), true, 'the interrupted unlink left the actual marks-only plan behind')
  assert.deepEqual(itemFiles(env), [], 'the recovery item is already gone')
  const next = relaunch(env)
  assert.deepEqual(await kept(next), [])
  assert.equal(next.files.has(plan), false)
  assert.deepEqual([marks(await next.library.readDrawing(slotId)), stepOf(next), next.files.has(uri)], [[1, 2], 2, false])
})

await test('1.x Clear drawing: a save that starts while the page is taken away can’t bring it back, and runs again if Clear fails', async () => {
  for (const fails of [false, true]) for (const unsaved of inks) {
    const env = nativeEnv()
    const page = await actions['Clear drawing (1.x)'](env, unsaved, true)
    const target = (await page.read())!
    let during: Promise<boolean> | undefined
    // The app goes to the background while the page is being written to Recently Deleted.
    env.faults.writeGate = async (uri) => { if (uri.startsWith(replayRoot)) during ??= page.autosave!() }
    if (fails) env.faults.writeFails = (uri) => uri.startsWith(replayRoot)
    const result = await target.remove(() => true)
    assert.ok(during, 'a save started')
    await withinTurns(during, 'the save')
    Object.assign(env.faults, { writeGate: undefined, writeFails: undefined })
    await env.native.previousWorkStorage.queuePreviousWorkWrite(async () => undefined)
    for (let turn = 0; turn < 50; turn += 1) await new Promise<void>((resolve) => setImmediate(resolve))
    const label = `${unsaved}, ${fails ? 'fails' : 'works'}`
    assert.equal(result, fails ? 'failed' : 'done', label)
    assert.deepEqual([page.shown(), await live(relaunch(env)), await kept(relaunch(env))], fails ? [page.expected, [page.expected], []] : [[], [], [page.expected]], label)
    // The page works again either way.
    page.edit(9)
    assert.equal(await page.autosave!(), true, label)
    assert.deepEqual(await live(relaunch(env)), [fails ? [...page.expected, 9] : [9]], label)
  }
})

await test('a blank page or paper copy with only a stamp is nothing to keep, and never in another drawing’s way', async () => {
  const paper = makePaperKeepsake({ ...newDrawing(source), sessionId: 'paper' }, { uri: paperFile, width: 80, height: 80 })
  const { env: photos } = await photoDrawings()
  for (const [name, page] of Object.entries({ blank: picture([], { source: blankPracticeSource() }), 'paper copy': makePaperCopyDrawing(paper) })) {
    const env = copyOf(photos)
    for (const id of ['paper', 'copy', 'chosen']) await env.library.deleteDrawing(id)
    const before = (await items(env)).length
    const drawn = { ...page, sessionId: 'page', strokes: [ink(1)], stamp: 'heart' as const }
    await saveDrawing(env, drawn)
    const editor = mountEditor(env.library, drawn, true)
    editor.view.change((value) => ({ ...value, strokes: [] }))
    assert.equal(await editor.render().save(), 'saved', name)
    assert.deepEqual(await live(env), [], `${name}: My drawings doesn't list it`)
    assert.equal(await editor.render().clear(), 'cleared', name)
    assert.deepEqual([(await items(env)).length, await live(relaunch(env))], [before, []], `${name}: so it isn't kept either`)
    // Where a hidden page has the place, Restore isn't told to make room for a drawing nobody can find.
    await saveDrawing(env, drawn)
    await env.library.deleteDrawing('page')
    await env.native.previousWorkStorage.savePreviousWorkSession({ ...drawn, strokes: [], createdAt: '2026-02-02T00:00:00.000Z' }, () => true)
    const item = (await items(env)).find(({ session }) => session.sessionId === 'page')!
    assert.equal(await env.library.restoreDeletedDrawing(item.key), 'restored', name)
    assert.deepEqual(await live(env), [[1]], name)
  }
})

await test('a photo that couldn’t be put back for a moment comes back with the next read, and holds nothing up', async () => {
  const { env, photos } = await photoDrawings()
  await env.library.deleteDrawing('paper')
  env.files.delete(paperFile)
  const next = relaunch(env)
  next.faults.writeFails = (uri) => uri.includes('recently-deleted-photo/')
  assert.deepEqual([(await items(next)).length, idsOf(await next.galleryDrawings())], [1, ['chosen', 'copy']])
  assert.equal(next.files.has(paperFile), false)
  next.faults.writeFails = undefined
  assert.equal((await items(next)).length, 1)
  assert.equal(next.files.get(paperFile), photos.get(paperFile))
})

await test('Restore never says a drawing is back without a photo that was kept for it', async () => {
  for (const copy of ['missing', 'damaged'] as const) {
    const { env } = await photoDrawings()
    await env.library.deleteDrawing('paper')
    const [file] = photoCopies(env)
    if (copy === 'missing') env.files.delete(file)
    else env.files.set(file, '{torn')
    env.files.delete(paperFile)
    const next = relaunch(env)
    const [item] = await items(next)
    assert.equal(await next.library.restoreDeletedDrawing(item.key), 'photo-lost', copy)
    assert.match(restoreMessage(item, 'photo-lost').detail, /still in Recently Deleted/)
    // Other work goes on, and other drawings leaving doesn't take the damaged copy along.
    await next.library.deleteDrawing('chosen')
    const chosen = (await items(next)).find(({ session }) => session.sessionId === 'chosen')!
    assert.equal(await next.library.restoreDeletedDrawing(chosen.key), 'restored')
    const after = relaunch(next)
    assert.deepEqual([idsOf((await items(after)).map(({ session }) => session)), await after.library.readDrawing('paper')], [['paper'], null], copy)
    assert.deepEqual(photoCopies(after).map((uri) => after.files.get(uri)), copy === 'missing' ? [] : ['{torn'], copy)
  }
})

await test('a photo that was already gone when the drawing was deleted doesn’t stop Restore', async () => {
  const { env } = await photoDrawings()
  env.files.delete(paperFile)
  await env.library.deleteDrawing('paper')
  const next = relaunch(env)
  assert.equal(await next.library.restoreDeletedDrawing((await items(next))[0].key), 'restored')
  assert.deepEqual([idsOf(await next.galleryDrawings()), itemFiles(next)], [['chosen', 'copy', 'paper'], []])
})

await test('a drawing that is still in My drawings stays usable when its kept photo is lost', async () => {
  const { env } = await photoDrawings()
  const before = copyOf(env)
  await env.library.deleteDrawing('paper')
  // As after a stop between keeping the drawing and removing it, and then the photo and its copy go bad.
  for (const uri of itemFiles(env)) before.files.set(uri, env.files.get(uri)!)
  for (const uri of photoCopies(env)) before.files.set(uri, '{torn')
  before.files.delete(paperFile)
  const next = relaunch(before)
  assert.deepEqual(idsOf(await next.galleryDrawings()), ['chosen', 'copy', 'paper'])
  assert.ok(await next.library.readDrawing('paper'))
  assert.equal((await items(next)).length, 1)
  await saveDrawing(next, picture([6]))
})

function mountRecentlyDeleted(env: Env, width = 390, height = 844, fontScale = 1) {
  const alerts: string[][] = []
  const runtime = createHookRuntime()
  let onAppState: ((state: string) => void) | undefined
  const { useRemovalCheck } = loadHookModule<typeof import('../mobile/src/features/drawings/useRemovalCheck')>('mobile/src/features/drawings/useRemovalCheck.ts', {
    react: runtime.React, './removalFlow': removalFlow,
    'react-native': { AppState: { addEventListener(_event: string, listener: (state: string) => void) {
      onAppState = listener
      return { remove() { onAppState = undefined } }
    } } },
  })
  const { default: Screen } = loadHookModule<typeof import('../mobile/src/features/drawings/RecentlyDeletedScreen')>('mobile/src/features/drawings/RecentlyDeletedScreen.tsx', stubbedModules({
    react: runtime.React, 'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'Fragment' },
    'expo-router': { router: {}, useFocusEffect: (effect: () => void) => runtime.React.useEffect(effect, [effect]) }, 'expo-router/react-navigation': { usePreventRemove() {} },
    'react-native': {
      ActivityIndicator: 'ActivityIndicator', Alert: { alert: (...text: string[]) => { alerts.push(text) } }, FlatList: 'FlatList',
      StyleSheet: { create: (styles: unknown) => styles }, View: 'View', useWindowDimensions: () => ({ width, height, fontScale }),
    },
    'react-native-safe-area-context': { SafeAreaView: 'SafeAreaView', useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) },
    '../../data/drawingLibrary': { ...env.library, isLibraryReplayRepairError },
    '../../ui/Button': { Button: 'Button' }, '../../ui/PageHeader': { PageHeader: 'PageHeader' }, '../../ui/Text': { Text: 'Text' }, '../../ui/theme': { theme },
    './DrawingThumbnail': { DrawingThumbnail: 'DrawingThumbnail' }, './drawingsModel': { drawingsGridLayout }, './recentlyDeletedModel': recentlyDeletedModel,
    './RemovalSheet': { RemovalSheet: 'RemovalSheet' }, './removalFlow': removalFlow, './useRemovalCheck': { useRemovalCheck },
    // No reef or paper flag is provided: the postcard section can't depend on one (#248).
    '../reef/PostcardRecovery': { PostcardRecovery: 'PostcardRecovery' },
  }))
  const turns = async (until: () => boolean) => {
    for (let turn = 0; turn < 2000 && !until(); turn += 1) await new Promise<void>((resolve) => setImmediate(resolve))
    assert.ok(until(), 'screen state settled')
  }
  const tree = () => flatten(runtime.render(Screen))
  const list = () => tree().find(({ type }) => type === 'FlatList')!.props as {
    data: RecentlyDeletedRow[]
    renderItem: (row: { item: RecentlyDeletedRow }) => unknown
    ListHeaderComponent: unknown
    ListHeaderComponentStyle?: { display?: string }
    ListEmptyComponent: unknown
  }
  const sheet = () => tree().find(({ type }) => type === 'RemovalSheet')!.props as unknown as Parameters<typeof import('../mobile/src/features/drawings/RemovalSheet').RemovalSheet>[0]
  return { alerts, list, sheet, turns, appState: (state: string) => onAppState?.(state) }
}
/** Its list has loaded. `press` taps the first Restore as often as `taps` says, and waits for what it says. */
async function openRecentlyDeleted(env: Env) {
  const { alerts, list, turns } = mountRecentlyDeleted(env)
  await turns(() => list().data.length === 1)
  const press = async (taps = 1) => {
    const { renderItem, data } = list()
    const onPress = flatten(renderItem({ item: data[0] })).find(({ type }) => type === 'Button')!.props.onPress as () => void
    for (let tap = 0; tap < taps; tap += 1) onPress()
    await turns(() => alerts.length > 0)
  }
  return { alerts, press }
}
type RecentlyDeletedRow = import('../mobile/src/data/recentlyDeleted').RecentlyDeletedItem

await test('#109: the screen offers only eligible actions, and labels approval controls for the reviewed item', async () => {
  const { env } = await photoDrawings()
  for (const id of ['chosen', 'paper', 'copy']) await env.library.deleteDrawing(id)
  env.files.delete(chosenFile)
  env.files.delete(paperFile)
  for (const file of photoCopies(env)) env.files.delete(file)
  const copyFile = itemFiles(env).find((uri) => JSON.parse(env.files.get(uri)!).session.sessionId === 'copy')!
  env.files.set(copyFile, '{torn')
  const screen = mountRecentlyDeleted(relaunch(env), 390, 844, 2)
  const { list, sheet, turns } = screen
  await turns(() => list().data.length === 2)
  const buttonOn = (id: string, label: string) => flatten(list().renderItem({ item: list().data.find(({ session }) => session.sessionId === id)! }))
    .find(({ type, props }) => type === 'Button' && props.label === label)?.props
  const press = (view: { onPress?: unknown } | undefined) => {
    assert.equal(typeof view?.onPress, 'function')
    ;(view!.onPress as () => void)()
  }
  const answer = async (expected: string) => {
    const { check, action } = sheet()
    assert.equal(action, expected)
    await turns(() => check.flow.state.step === 'question')
    const state = check.flow.state
    if (state.step !== 'question') throw new Error('Expected a question')
    check.flow.answer(state.question.id, state.question.answer)
    assert.equal(sheet().check.state.step, 'decide')
    return check.flow
  }
  assert.equal(buttonOn('paper', 'Restore marks without the photo'), undefined)
  assert.equal(buttonOn('paper', 'Restore'), undefined)
  const remove = buttonOn('paper', 'Remove for good')
  assert.match(String(remove?.accessibilityLabel), /Remove .* for good, deleted:/)
  press(remove)
  const removing = await answer('remove-forever')
  assert.equal(removing.state.step, 'decide')
  screen.appState('background')
  assert.equal(await removing.decide(), false)
  assert.equal(list().data.length, 2)

  const marks = buttonOn('chosen', 'Restore marks without the photo')
  assert.match(String(marks?.accessibilityLabel), /Restore marks without the photo for My photo, deleted:/)
  press(marks)
  assert.equal(await (await answer('restore-marks')).decide(), true)
  assert.equal(list().data.length, 1)
  assert.deepEqual(drawingImageUris(await env.library.readDrawing('chosen')), [])

  const unreadable = flatten(list().ListHeaderComponent).find(({ props }) => props.label === 'Remove unreadable drawing')
  press(unreadable?.props)
  const discarding = await answer('remove-unreadable')
  assert.equal(await discarding.decide(), true)
  assert.equal(env.files.has(copyFile), false)
  assert.equal(list().data[0].session.sessionId, 'paper')
})

await test('after a Restore that failed at its last step, the message says where the drawing really is', async () => {
  for (const how of ['finishes', 'fails before the write', 'stays unknown'] as const) {
    const env = nativeEnv()
    await saveDrawing(env, picture([1], { sessionId: 'cat' }))
    await env.library.deleteDrawing('cat')
    const { alerts, press } = await openRecentlyDeleted(env)
    let failures = 0
    if (how === 'fails before the write') env.faults.writeFails = (uri) => uri.startsWith(recordRoot)
    else env.faults.removeFails = (uri) => uri.includes(recentlyDeletedPrefix) && uri.includes('/repair/') && (failures += 1) === 1
    if (how === 'stays unknown') env.faults.infoFails = (uri) => failures > 0 && uri.startsWith(replayRoot)
    await press()
    env.faults.infoFails = undefined
    const [[title, detail]] = alerts
    if (how === 'finishes') assert.deepEqual([title, await live(env), await kept(env)], ['Cat is back', [[1]], []])
    else if (how === 'fails before the write') assert.ok(/^Couldn’t restore/.test(title) && /still in Recently Deleted/.test(detail), detail)
    else assert.ok(!/still in Recently Deleted/.test(detail) && /Look in My drawings/.test(detail), `${title}: ${detail}`)
  }
})

await test('#248: the postcard section mounts whatever the reef flag, and reads the reef again after a restore', async () => {
  const env = nativeEnv()
  await saveDrawing(env, picture([1], { sessionId: 'cat' }))
  await env.library.deleteDrawing('cat')
  const { list, turns, alerts } = mountRecentlyDeleted(env)
  await turns(() => list().data.length === 1)
  const section = () => flatten(list().ListHeaderComponent).find(({ type }) => type === 'PostcardRecovery')?.props
  const before = section()?.revision
  assert.equal(typeof before, 'number', 'Recently Deleted always mounts the postcard section, with a revision')
  assert.equal(list().ListHeaderComponentStyle, undefined, 'the header shows while drawings are listed')
  const onPress = flatten(list().renderItem({ item: list().data[0] })).find(({ type }) => type === 'Button')!.props.onPress as () => void
  onPress()
  await turns(() => alerts.length > 0)
  assert.ok((section()?.revision as number) > (before as number), 'a restore reloads the list, and the postcard section with it')
  await turns(() => list().data.length === 0)
  // Round 4 (#250): with nothing in it, the header takes no space or gap, but the postcard section stays mounted to count.
  assert.equal(list().ListHeaderComponentStyle?.display, 'none', 'an empty list hides the empty header')
  assert.ok(section(), 'and keeps the postcard section mounted')
  ;(section()!.onCount as (count: number) => void)(1)
  await turns(() => list().ListHeaderComponentStyle === undefined)
  assert.equal(list().ListHeaderComponentStyle, undefined, 'a postcard to show brings the header back')
})

await test('two quick taps on Restore for a lesson that started again make one picture, and the message says where it is', async () => {
  const { env } = await lessonWithPhotos()
  await env.library.deleteDrawing(slotId)
  await saveLesson(env, lessonDrawing([7], 5), 1)
  const { alerts, press } = await openRecentlyDeleted(env)
  await press(2)
  assert.deepEqual(alerts, [['Fish is back', 'This lesson was started again, so the older drawing is now a separate picture in My drawings. The lesson hasn’t changed.']])
  assert.deepEqual([(await live(env)).sort(), await kept(env), stepOf(env)], [[[1, 2], [7]], [], 1])
})

await test('a Restore as a picture of its own that only failed at its last step says the same, and so does a second try', async () => {
  const { env } = await lessonWithPhotos()
  await env.library.deleteDrawing(slotId)
  await saveLesson(env, lessonDrawing([7], 5), 1)
  const [{ key }] = await items(env)
  const { alerts, press } = await openRecentlyDeleted(env)
  let failures = 0
  env.faults.removeFails = (uri) => uri.includes(recentlyDeletedPrefix) && uri.includes('/repair/') && (failures += 1) === 1
  await press()
  assert.equal(failures > 0, true)
  assert.deepEqual([alerts.length, alerts[0][0]], [1, 'Fish is back'])
  assert.match(alerts[0][1], /separate picture in My drawings\. The lesson hasn’t changed/)
  assert.equal(await env.library.restoreDeletedDrawing(key), 'copied')
  // Once that picture is gone too, nothing says that it is there.
  const copy = (await env.galleryDrawings()).find(({ sessionId }) => sessionId !== slotId)!
  await env.library.deleteDrawing(copy.sessionId)
  assert.equal(await env.library.restoreDeletedDrawing(key), 'missing')
})

// --- Older apps and Delete all ---------------------------------------------------------------------------------------------------------
await test('the released app doesn’t list deleted work, leaves it alone, and the next version still recovers it', async () => {
  const { env } = await lessonWithPhotos()
  await saveDrawing(env, picture([5]))
  await env.library.deleteDrawing(slotId)
  const older = olderApp(env)
  const storage = older.native.previousWorkStorage
  assert.deepEqual((await storage.loadPreviousWorkSessions()).map(marks), [[5]])
  assert.equal(await storage.readPreviousWorkSession(slotId), null)
  assert.equal(await storage.savePreviousWorkSession(picture([6]), () => true), true)
  const back = relaunch(env)
  assert.deepEqual(await kept(back), [[1, 2]])
  assert.equal(await back.library.restoreDeletedDrawing((await items(back))[0].key), 'restored')
  assert.deepEqual([(await live(back)).length, stepOf(back)], [3, 2])
})

await test('Delete all takes Recently Deleted too, also when it is stopped at any write and finishes after a relaunch', async () => {
  const { env: start } = await lessonWithPhotos()
  await start.library.deleteDrawing(slotId)
  await saveDrawing(start, picture([5]))
  let resumed = 0
  for (let at = 1; at < 80; at += 1) {
    const env = copyOf(start)
    const writes = inject(env, 'stops', at)
    const { previousWorkStorage: storage } = env.native
    const done = await storage.queuePreviousWorkWrite(storage.clearAllSessionsInQueue).then(() => true, () => false)
    const confirmed = env.markers().length > 0
    Object.assign(env.faults, { writeFails: undefined, setFails: undefined, removeFails: undefined, copyFails: undefined })
    const next = relaunch(env)
    const left = [await live(next), await kept(next), itemFiles(next)].map((list) => list.length)
    if (done || confirmed) assert.deepEqual([...left, photoCopies(next).length], [0, 0, 0, 0], `write ${at}`)
    // Without a marker it either never started or is all done but for its last answer.
    else assert.ok(new Set(left).size === 1, `write ${at}: all or nothing, not ${JSON.stringify(left)}`)
    if (!done && confirmed) resumed += 1
    if (writes() < at) break
  }
  assert.ok(resumed > 2, 'some stops fall after the confirmation')
})

// --- The screens --------------------------------------------------------------------------------------------------------------------
await test('Recently Deleted says what it is doing in every state, and what to do next', async () => {
  const env = nativeEnv()
  const cat = picture([1])
  await saveDrawing(env, cat)
  await env.library.deleteDrawing(cat.sessionId)
  const found = await items(env)
  assert.equal(recentlyDeletedView({ unreadable: 0 }).kind, 'loading')
  assert.equal(recentlyDeletedView({ items: [], unreadable: 0 }).kind, 'empty')
  assert.equal(recentlyDeletedView({ unreadable: 0, failed: {} }).kind, 'failed')
  assert.equal(recentlyDeletedView({ items: [], unreadable: 1 }).kind, 'failed', 'a damaged item never looks like an empty list')
  const stale = recentlyDeletedView({ items: found, unreadable: 0, failed: {} })
  assert.ok(stale.kind === 'ready' && stale.notice, 'a failed refresh keeps what is shown and says so')
  assert.deepEqual(recentlyDeletedLabel(found[0]).title, 'Cat')
  assert.match(recentlyDeletedLabel(found[0]).restore, /^Restore Cat, deleted: /)
  for (const outcome of ['restored', 'copied', 'diverged', 'taken', 'missing', 'failed', 'full', 'photo-lost', 'unconfirmed'] as const) assert.ok(restoreMessage(found[0], outcome).detail.length > 10)
  // A damaged file is reported and left where it is.
  const [file] = itemFiles(env)
  env.files.set(file, '{torn')
  const after = await env.library.readRecentlyDeleted()
  assert.deepEqual([after.items.length, after.unreadable, env.files.get(file)], [0, 1, '{torn'])
})

function sheetIn(os: 'ios' | 'android', state: RemovalState, cancel: () => void, action: removalFlow.RemovalAction = 'delete') {
  const runtime = createHookRuntime()
  const exports = loadHookModule<typeof import('../mobile/src/features/drawings/RemovalSheet')>('mobile/src/features/drawings/RemovalSheet.tsx', {
    react: runtime.React, 'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'Fragment' },
    'react-native': {
      AccessibilityInfo: { announceForAccessibility() {}, setAccessibilityFocus() {} }, ActivityIndicator: 'ActivityIndicator', Modal: 'Modal', Platform: { OS: os },
      ScrollView: 'ScrollView', StyleSheet: { create: (styles: unknown) => styles }, View: 'View', findNodeHandle: () => null,
    },
    'react-native-safe-area-context': { useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) },
    '../../../KeepsakeEscape': { __esModule: true, default: 'KeepsakeEscape' }, '../../ui/Button': { Button: 'Button' }, '../../ui/Text': { Text: 'Text' }, '../../ui/theme': { theme },
    '../../ui/useReduceMotion': { useReduceMotion: () => false }, '../photos/sheetFocus': { createSheetFocus: () => ({ committed() {}, shown() {}, unmounted() {} }) },
    './removalFlow': removalFlow,
  }, { requestAnimationFrame: () => 0, cancelAnimationFrame() {}, setTimeout: () => 0, clearTimeout() {} })
  return runtime.render(exports.RemovalSheet as never, { check: { state, flow: { cancel } }, action } as never) as unknown as Shown
}
const sheetStates: RemovalState[] = [
  { step: 'reading' }, { step: 'question', question: { id: 1, text: '4 + 5', answer: 9, choices: [7, 9, 11] } as never, wrong: true },
  { step: 'decide', title: 'A very long name for a drawing of a butterfly', kept: true }, { step: 'working' }, { step: 'problem', problem: 'full' },
]

await test('the check can be left by its button, Back and the screen reader’s escape in every state but the removal itself', () => {
  for (const os of ['ios', 'android'] as const) {
    for (const state of sheetStates) {
      let cancels = 0
      const root = sheetIn(os, state, () => { cancels += 1 })
      const all = flatten(root)
      const exits = all.filter(({ type, props }) => type === 'Button' && ['Cancel', 'Go back'].includes(String(props.label)))
      assert.equal(exits.length, state.step === 'working' ? 0 : 1, state.step)
      const modal = all.find(({ type }) => type === 'Modal')!
      ;[...exits.map(({ props }) => props.onPress), modal.props.onRequestClose, all.find(({ props }) => props.onAccessibilityEscape)!.props.onAccessibilityEscape]
        .forEach((leave) => (leave as () => void)())
      assert.equal(cancels, exits.length + 2)
      assert.ok((modal.props.supportedOrientations as string[]).includes('landscape'))
      assert.ok(all.some(({ type, props }) => type === 'Text' && props.accessibilityRole === 'header'), `${state.step} has a heading`)
      assert.ok(all.some(({ type }) => type === 'ScrollView'), 'larger text can scroll')
    }
  }
  const decide = textOf(sheetIn('ios', sheetStates[2], () => undefined))
  assert.ok(decide.includes('A very long name for a drawing of a butterfly') && decide.includes('Goes to: Recently Deleted'), 'the decision names the drawing and where it goes')
})

await test('while the check is open, nothing else in the More sheet works and it can’t be dismissed', async () => {
  const states: RemovalState[] = [{ step: 'idle' }, ...sheetStates]
  const owners: string[] = []
  for (const state of states) {
    const runtime = createHookRuntime()
    let prevented: unknown
    let acted = 0
    const items: string[] = []
    const { default: DrawMoreSheet } = loadHookModule<typeof import('../mobile/src/features/draw/DrawMoreSheet')>('mobile/src/features/draw/DrawMoreSheet.tsx', stubbedModules({
      react: runtime.React, 'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'Fragment' },
      'react-native': { Platform: { OS: 'ios' }, ScrollView: 'ScrollView', StyleSheet: { create: (styles: unknown) => styles }, View: 'View', useWindowDimensions: () => ({ width: 390, height: 844, fontScale: 1 }) },
      '@react-native-community/slider': { __esModule: true, default: 'Slider' }, 'expo-router': { router: {} },
      'expo-router/react-navigation': { usePreventRemove: (prevent: unknown) => { prevented = prevent } },
      '../../ui/CanvasButton': { CanvasButton: 'CanvasButton' }, '../../ui/HoldButton': { HoldButton: 'HoldButton' }, '../../ui/Text': { Text: 'Text' }, '../../ui/theme': { theme },
      '../drawings/RemovalSheet': { RemovalSheet: 'RemovalSheet' },
      '../drawings/useRemovalCheck': { useRemovalCheck: (item: string) => { items.push(item); return { state, flow: {}, open() {} } } },
      './drawMoreState': { useDrawMore: () => ({ more: { sessionId: 'cat', guideOpacity: 0.3, onOpacity() {}, onFit() {}, onPaper: async () => { acted += 1; return { next: 'stay' } }, startOver() {}, endStartOver() {} } }) },
    }))
    const controls = flatten(runtime.render(DrawMoreSheet as () => unknown)).filter(({ type }) => ['Slider', 'CanvasButton', 'HoldButton'].includes(String(type)))
    const locked = state.step !== 'idle'
    assert.deepEqual([controls.length, controls.map(({ props }) => props.disabled)], [4, Array(4).fill(locked)], state.step)
    assert.equal(prevented, locked, state.step)
    // A press that was already on its way when the check opened.
    await (controls.find(({ props }) => props.label === 'Trace on paper instead')!.props.onPress as () => unknown)()
    assert.equal(acted, locked ? 0 : 1, state.step)
    owners.push(...items)
  }
  assert.ok(owners.every((item) => item.includes('cat')), 'the check belongs to this drawing')
})

await test('a check ends when the drawing on the screen, or its version of the work, is another one', async () => {
  const runtime = createHookRuntime()
  const { useRemovalCheck } = loadHookModule<typeof import('../mobile/src/features/drawings/useRemovalCheck')>('mobile/src/features/drawings/useRemovalCheck.ts', {
    react: runtime.React, 'react-native': { AppState: { addEventListener: () => ({ remove() {} }) } }, './removalFlow': removalFlow,
  })
  const { flow } = runtime.render(useRemovalCheck, 'cat-1')
  let still: (() => boolean) | undefined
  await flow.open(async () => ({ title: 'Cat', kept: true, remove: (isCurrent) => { still = isCurrent; return new Promise(() => undefined) } }))
  const { question } = flow.state as Extract<RemovalState, { step: 'question' }>
  flow.answer(question.id, question.answer)
  void flow.decide()
  runtime.render(useRemovalCheck, 'cat-1')
  assert.equal(still!(), true)
  runtime.render(useRemovalCheck, 'cat-2')
  assert.deepEqual([still!(), flow.state.step], [false, 'idle'])
  // App.tsx is too large to mount here: its Clear drawing names the drawing and the generation of the work.
  assert.ok(/clearCheck = useRemovalCheck\(`[^`]*\$\{photoSessionId\}[^`]*\$\{workOperationGeneration\}`\)/.test(readFileSync('mobile/App.tsx', 'utf8')), 'Clear drawing’s check names its drawing')
})

await test('at 320 to 1280 px and up to the largest text, the check’s buttons and the list’s tiles fit', () => {
  // Button.tsx as a plain tree: the target size, padding and centered label it gives every button.
  const Button = ({ label, style, reserveLabel }: { label: string; style?: unknown; reserveLabel?: string }) => jsx('Target', {
    accessibilityRole: 'button', accessibilityLabel: label,
    style: [{ alignItems: 'center', justifyContent: 'center', flexShrink: 1, paddingHorizontal: theme.space.xl, paddingVertical: theme.space.md }, style, { minHeight: theme.target.adult, minWidth: theme.target.adult }],
    children: jsx('Text', { children: reserveLabel ?? label }),
  })
  const asButtons = (node: unknown): unknown => Array.isArray(node) ? node.map(asButtons) : node && typeof node === 'object' && 'props' in node
    ? (node as Shown).type === 'Button' ? Button((node as Shown).props as never)
      : (node as Shown).type === 'Text' ? jsx('Text', { ...(node as Shown).props, children: textOf(node) })
        : jsx((node as Shown).type === 'Fragment' ? 'View' : (node as Shown).type, { ...(node as Shown).props, children: asButtons((node as Shown).props.children) }) : null
  for (const width of [320, 390, 844, 1280]) {
    for (const fontScale of [1, 2, 3.12]) {
      const decisions = ['remove-forever', 'remove-unreadable', 'restore-marks'] as const
      for (const [action, state] of [
        ...sheetStates.map((state) => ['delete', state] as const),
        ...decisions.map((action) => [action, { step: 'decide', title: 'A very long name for a drawing of a butterfly', kept: false }] as const),
      ]) {
        const content = flatten(sheetIn('ios', state, () => undefined, action)).find(({ type }) => type === 'ScrollView')!.props
        const sheetWidth = Math.min(width, 560) - theme.space.md * 2
        const body = jsx('View', { style: [content.contentContainerStyle], children: asButtons(content.children) })
        for (const target of targets(layout(body, sheetWidth, { fontScale, open: [] })).filter(({ label }) => label !== 'undefined')) {
          const at = `${action} ${state.step}, ${target.label}, ${width} px at ${fontScale}x`
          assert.ok(target.width >= theme.target.adult && target.height >= theme.target.adult, `${at}: ${target.width} x ${target.height}`)
          assert.ok(target.x >= 0 && target.x + target.width <= sheetWidth + 0.5, `${at}: inside the sheet`)
        }
      }
      const { columns, tileWidth, thumbnailSide } = drawingsGridLayout(width, fontScale)
      assert.ok(columns * tileWidth + theme.space.md * (columns - 1) + theme.space.lg * 2 <= width + 0.5 && thumbnailSide <= tileWidth)
      const tile = jsx('View', { style: { width: tileWidth, padding: theme.space.sm }, children:
        ['Restore', removalFlow.removalText['restore-marks'].action, removalFlow.removalText['remove-forever'].action].map((label) =>
          Button({ label, style: { alignSelf: 'stretch', paddingHorizontal: theme.space.sm } })),
      })
      for (const button of targets(layout(tile, tileWidth, { fontScale, open: [] }))) {
        assert.ok(button.height >= theme.target.adult && button.width <= tileWidth, `${button.label}, ${width} px at ${fontScale}x`)
      }
    }
  }
})

await test('#109: removal warnings explain old backups and the marks decision explains photo loss', () => {
  for (const action of ['remove-forever', 'remove-unreadable', 'restore-marks'] as const) {
    const root = sheetIn('ios', { step: 'decide', title: 'Cat', kept: false }, () => undefined, action)
    const text = textOf(root)
    assert.match(text, action === 'restore-marks' ? /Missing photos will be left out/ : /older backup could bring/)
    assert.doesNotMatch(text, /Nothing is drawn on it, so it won’t be in Recently Deleted/)
    assert.ok(flatten(root).some(({ props }) => props.label === 'Cancel'))
  }
  const notice = recentlyDeletedView({ items: [], unreadable: 1 })
  assert.ok(notice.kind === 'failed' && notice.unreadable && /remove an unreadable drawing/.test(notice.detail))
})

await test('#109: the recovery sheets give the right next step after a failure, full device or stale decision', () => {
  for (const [action, title] of [
    ['remove-forever', 'Couldn’t finish removing this drawing'],
    ['remove-unreadable', 'Couldn’t finish removing the unreadable drawing'],
    ['restore-marks', 'Couldn’t finish restoring the marks'],
  ] as const) {
    for (const [problem, heading, detail] of [
      ['failed', title, 'Go back to Recently Deleted to see what’s still there.'],
      ['full', 'This device is full', 'Free up some space, then try again.'],
      ['changed', 'Recently Deleted changed', 'Go back and check the list before you try again.'],
    ] as const) {
      const tree = sheetIn('ios', { step: 'problem', problem }, () => undefined, action)
      const visible = flatten(tree).filter(({ type }) => type === 'Text').map(({ props }) => props.children)
      assert.deepEqual(visible, [heading, detail], `${action} ${problem}`)
    }
  }
})

await test('#108, #109: marks-only restore makes a picture of a lesson that moved on, and says what to do when another drawing has its place', async () => {
  const decideMarks = async (env: Env) => {
    const { alerts, list, sheet, turns } = mountRecentlyDeleted(relaunch(env))
    await turns(() => list().data.length === 1)
    const [item] = list().data
    const restoreMarks = flatten(list().renderItem({ item })).find(({ props }) => props.label === 'Restore marks without the photo')
    assert.ok(restoreMarks)
    ;(restoreMarks.props.onPress as () => void)()
    const { flow } = sheet().check
    await turns(() => flow.state.step === 'question')
    const state = flow.state
    if (state.step !== 'question') throw new Error('Expected a question')
    flow.answer(state.question.id, state.question.answer)
    return { item, alerts, sheet, done: await flow.decide() }
  }
  const { env, uri } = await lessonWithPhotos()
  await env.library.deleteDrawing(slotId)
  env.kv.set(learningProgressKey, JSON.stringify({ ...parseLessonProgress(env.kv.get(learningProgressKey)!), stepByLessonId: { [fish.id]: 3 } }))
  env.files.delete(uri)
  for (const mirror of photoCopies(env)) env.files.delete(mirror)
  const lesson = await decideMarks(env)
  assert.equal(lesson.done, true)
  lesson.sheet().onClosed!()
  const copied = restoreMessage(lesson.item, 'copied')
  assert.deepEqual(lesson.alerts, [[copied.title, copied.detail]])
  assert.deepEqual([await env.library.readDrawing(slotId), stepOf(env), await live(env), await kept(env)], [null, 3, [[1, 2]], []])

  const other = (await photoDrawings()).env
  await other.library.deleteDrawing('chosen')
  other.files.delete(chosenFile)
  for (const mirror of photoCopies(other)) other.files.delete(mirror)
  await saveDrawing(other, picture([8], { sessionId: 'chosen' }))
  const taken = await decideMarks(other)
  assert.equal(taken.done, false)
  const tree = sheetIn('ios', taken.sheet().check.state, () => undefined, 'restore-marks')
  const message = restoreMessage(taken.item, 'taken')
  assert.deepEqual(flatten(tree).filter(({ type }) => type === 'Text').map(({ props }) => props.children), [message.title, message.detail])
  assert.match(message.detail, /delete that drawing, then try restoring this one again/)
  assert.deepEqual([marks(await other.library.readDrawing('chosen')), await kept(other)], [[8], [[3]]])

  // Diverged archive copies with a lost photo show the diverged guidance inside the marks-only sheet too.
  const divergedEnv = nativeEnv()
  divergedEnv.files.set(chosenFile, png)
  const baseArchive = lessonDrawing([1, 2], 1, {
    stickers: [{ stickerId: 'shell', kind: 'image', label: 'Shell', x: 5, y: 5, width: 90, height: 90, rotation: 0, opacity: 1, uri: chosenFile }],
  })
  const archiveId = lessonArchiveId(baseArchive)
  const deletedCopy = { ...baseArchive, sessionId: archiveId, strokes: [ink(1), ink(3)], updatedAt: '2026-01-09T00:00:00.000Z' }
  await saveDrawing(divergedEnv, deletedCopy)
  await divergedEnv.library.deleteDrawing(archiveId)
  divergedEnv.files.delete(chosenFile)
  for (const mirror of photoCopies(divergedEnv)) divergedEnv.files.delete(mirror)
  await saveDrawing(divergedEnv, { ...baseArchive, sessionId: archiveId, stickers: [] })
  const divergedRes = await decideMarks(divergedEnv)
  assert.equal(divergedRes.done, false)
  const divergedTree = sheetIn('ios', divergedRes.sheet().check.state, () => undefined, 'restore-marks')
  const divergedMsg = restoreMessage(divergedRes.item, 'diverged')
  assert.deepEqual(flatten(divergedTree).filter(({ type }) => type === 'Text').map(({ props }) => props.children), [divergedMsg.title, divergedMsg.detail])
  assert.equal(divergedMsg.detail, 'Each one has marks the other doesn’t, so both are kept. To bring this one back, delete Fish in My drawings, then restore this one. The one you delete will wait here in Recently Deleted.')
})

await test('#167 (from #186 round 2): 1.x clearPracticeStrokes resets clearingGenerationRef in finally even if a post-delete callback throws', async () => {
  const ref = <T,>(current: T) => ({ current })
  const env = nativeEnv()
  const page = picture([1])
  await saveDrawing(env, page)
  const strokesRef = ref([ink(1)])
  const clearingGenerationRef = ref<number | null>(null)
  const bindings: Record<string, unknown> = {
    previousWorkStorage: env.native.previousWorkStorage, queuePreviousWorkWrite: env.native.previousWorkStorage.queuePreviousWorkWrite,
    drawingSignature, isLibraryReplayRepairError, isWorthKeeping: drawingWork.isWorthKeeping,
    isStoredUploadedImageUri: () => false, storedUploadedImageUrisFromSession: () => [], storedUploadedImageUrisFromStickers: () => [],
    cleanupUploadedImageIfUnused: async () => undefined, cleanupStoredImageUrisIfUnusedBestEffort: () => undefined, activeStoredImageUris: new Set(),
    sessionIdRef: ref(page.sessionId), sessionCreatedAtRef: ref(page.createdAt),
    stampRef: ref(undefined), finishedAtRef: ref(undefined), canvasSizeRef: ref({ width: 1000, height: 1000 }),
    sessionTitle: page.title, practiceSource: page.source, guideOpacity: 0.24, guideOnTop: true, markerColor: '#18243A', markerWidth: 9, brushToolId: 'marker',
    practiceStrokesRef: strokesRef, stickersRef: ref([]), touchOwnerRef: ref(null), drawingActiveRef: ref(false),
    materializeActivePracticeStroke: () => null, activePathRef: ref(''), activePointsRef: ref([]), activePointCountRef: ref(0), lastPointRef: ref(null),
    cancelActivePathUpdate: () => undefined, setActivePath: () => undefined, setActiveStrokeRender: () => undefined, setPracticeStrokes: () => undefined,
    setStickers: () => undefined, setStamp: () => undefined, setSelectedStickerId: () => undefined, setPhotoSessionId: () => undefined,
    setSaveStatus: () => undefined, setKeepsakeDate: () => undefined,
    saveRequestRef: ref(0), saveGenerationRef: ref(0), clearingGenerationRef, workOperationGeneration: 0, isWorkOperationCurrent: () => true,
    persistedSessionRef: ref(true), savedStickerUrisRef: ref([]), lastSavedSignatureRef: ref(''), rememberPendingImageCleanup: () => undefined,
    createPracticeSessionId: () => { throw new Error('unexpected post-delete failure') },
    onSessionDeleted: () => undefined,
    savePracticeSessionNow: async () => false,
  }
  Object.assign(bindings, moduleFunctions(['deletePreviousWorkSession', 'removalProblem', 'approvedWorkSignature', 'ApprovedWorkChangedError'], bindings))
  bindings.snapshotPracticeSession = callback('snapshotPracticeSession', bindings)
  const clearPracticeStrokes = callback('clearPracticeStrokes', bindings) as (p: SavedPracticeSession, s: SavedPracticeSession | null, approved: () => boolean) => Promise<string>
  await assert.rejects(clearPracticeStrokes(page, page, () => true), /unexpected post-delete failure/)
  assert.equal(clearingGenerationRef.current, null, 'clearingGenerationRef is cleared by finally on unexpected throw')
})

if (failed.length) {
  console.error(`Recently Deleted: ${failed.length} failed, ${passed.length} passed\n${failed.map((line) => `- ${line}`).join('\n')}`)
  process.exit(1)
}
console.log(`Recently Deleted: ${passed.length} cases passed\n${passed.map((name) => `- ${name}`).join('\n')}`)
