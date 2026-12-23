import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import type { DrawingLesson } from '../shared/lessons/drawingLessons'
import { parseLearningProgress } from '../mobile/src/data/localSettings'
import * as previousWork from '../mobile/src/data/previousWork'
import { createPreviousWorkStorage, openDrawingLease, previousWorkSessionKey, serializePreviousWorkIndex } from '../mobile/src/data/previousWork'
import { learningProgressKey, lessonMutedKey, previousWorkIndexKey } from '../mobile/src/data/storageKeys'
import * as lessonPractice from '../mobile/src/features/learn/lessonPractice'
import * as drawingHistory from '../mobile/src/features/draw/drawingHistory.ts'
import * as lessonAttempts from '../mobile/src/data/lessonAttempts'
import { nextEditTime } from '../mobile/src/data/drawingSession'
import type { SavedPracticeSession } from '../mobile/practiceStorageModel.ts'
import { createOperationQueue, followLatestSave, operationGuard, shouldPersistResume, writeIfCurrent } from '../mobile/practiceOperations.ts'
import { createPracticePreviewCache } from '../mobile/practicePreviewCache.ts'
import { normalizeResumeContext, strokePointAction } from '../mobile/practiceModel.ts'

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}

// Use actual Previous Work storage and pause before queueing, while queued,
// or during the native commit.
// The retained save closure reads only parent-owned generation state; protection
// does not depend on a transient mounted flag or surviving screen instance.
for (const pauseAt of ['cleanup', 'queued', 'commit'] as const) {
  const preferences = createOperationQueue()
  const store = new Map<string, unknown>([['resume', { lessonId: 'flower' }]])
  const pause = deferred()
  const started = deferred()
  let generation = 0
  let clearing = false
  let enabled = true
  assert.equal(shouldPersistResume(enabled, 'picker', clearing), true)
  const isCurrent = operationGuard(generation, () => generation, () => !clearing)
  const waitAt = async (stage: string) => {
    if (stage !== pauseAt) return
    started.resolve()
    await pause.promise
  }
  const work = createPreviousWorkStorage({
    getAllKeys: async () => [],
    getItem: async () => null,
    setItem: async () => { await waitAt('commit'); store.set('drawing', 'ink') },
    removeItem: async () => undefined,
  })
  const sessions = work.queuePreviousWorkWrite
  if (pauseAt === 'queued') void sessions(() => waitAt('queued'))
  const save = (async () => {
    await waitAt('cleanup')
    const saved = await work.savePreviousWorkSession({ sessionId: 'drawing' } as SavedPracticeSession, isCurrent)
    // Same parent callback guard: stale completion cannot re-add work or resume.
    if (saved && isCurrent()) {
      store.set('in-memory-session', 'drawing')
      await preferences(() => writeIfCurrent(isCurrent, async () => { store.set('resume', 'drawing') }))
    }
  })()
  await started.promise
  generation++
  clearing = true
  enabled = false
  const clear = sessions(async () => {
    await preferences(async () => { store.delete('resume') })
    store.clear()
  })
  if (pauseAt === 'cleanup') {
    // Reproduce the report exactly: clear finishes, then the old save resumes.
    await clear
    clearing = false
    pause.resolve()
  } else pause.resolve()
  await Promise.all([save, clear])
  clearing = false
  assert.equal(store.size, 0, `${pauseAt}: cleared work must not resurrect`)
  assert.equal(shouldPersistResume(enabled, 'picker', clearing), false)
  assert.equal(normalizeResumeContext(store.get('resume'), ['line', 'flower']), null)
  assert.equal(isCurrent(), false, 'ending clear does not revalidate old saves')
  // New intentional work must save normally after Clear, including its lesson.
  const next = operationGuard(generation, () => generation, () => !clearing)
  assert.equal(shouldPersistResume(enabled, 'learn', clearing), true)
  await preferences(() => writeIfCurrent(next, async () => { store.set('resume', { mode: 'learn', lessonId: 'flower' }) }))
  assert.equal(normalizeResumeContext(store.get('resume'), ['line', 'flower'])?.lessonId, 'flower')
}

// A queued preference/resume operation must recheck after clear, even once its
// transient clearing flag is false.
{
  let generation = 0
  const queue = createOperationQueue()
  const pause = deferred()
  const blocker = queue(() => pause.promise)
  const guard = operationGuard(generation, () => generation)
  const writes: string[] = []
  const pending = ['preferences', 'resume', 'alignment', 'lesson', 'setup'].map((key) => queue(() => writeIfCurrent(guard, async () => { writes.push(key) })))
  generation++
  pause.resolve()
  await Promise.all([blocker, ...pending])
  assert.deepEqual(writes, [])
}

// Exiting the screen alone must not discard a pending save. The captured
// parent generation stays valid until Clear, regardless of screen lifetime.
{
  const generation = 0
  const pause = deferred()
  const started = deferred()
  const guard = operationGuard(generation, () => generation)
  const store = new Map<string, string>()
  const work = createPreviousWorkStorage({
    getAllKeys: async () => [...store.keys()],
    getItem: async (key) => store.get(key) ?? null,
    async setItem(key, value) {
      started.resolve()
      await pause.promise
      store.set(key, value)
    },
    removeItem: async () => undefined,
  })
  const drawing = { sessionId: 'ordinary-leave', title: 'Kept ink' } as SavedPracticeSession
  const pending = work.savePreviousWorkSession(drawing, guard)
  await started.promise
  // The screen exits while the storage operation still owns its captured guard.
  pause.resolve()
  assert.equal(await pending, true)
  assert.deepEqual(JSON.parse(store.get(previousWorkSessionKey(drawing.sessionId))!), drawing)
}

// Same transition decision as the touch handler: commit and reset at each exit,
// retain ownership, and start new points/path/stats on re-entry. No gap segment.
const segments: Array<Array<{ x: number; y: number }>> = []
let active: Array<{ x: number; y: number }> = []
for (const point of [{ x: 100, y: 100 }, { x: 200, y: 100 }, null, null, { x: 800, y: 800 }, { x: 900, y: 800 }, null]) {
  const action = strokePointAction(active.length > 0, point)
  if (action === 'finish') { segments.push(active); active = [] }
  else if (action === 'start') active = [point!]
  else if (action === 'append') active.push(point!)
}
assert.deepEqual(segments, [[{ x: 100, y: 100 }, { x: 200, y: 100 }], [{ x: 800, y: 800 }, { x: 900, y: 800 }]])
assert.equal(segments.reduce((length, points) => length + Math.hypot(points[1].x - points[0].x, points[1].y - points[0].y), 0), 200)

// Cache only exact immutable revisions; eviction bounds retained raster results.
const cache = createPracticePreviewCache(2)
const revision = [{ mode: 'draw' }, { mode: 'erase' }, { mode: 'draw' }]
const original = structuredClone(revision)
cache.set('one', revision, 'png:all-strokes')
assert.equal(cache.get('one', revision), 'png:all-strokes')
assert.equal(cache.get('one', [...revision]), undefined)
assert.equal(cache.key('one', revision), cache.key('one', revision))
assert.notEqual(cache.key('one', revision), cache.key('one', [...revision]))
cache.set('two', revision, 'png:two')
cache.set('three', revision, 'png:three')
assert.equal(cache.get('one', revision), undefined)
assert.deepEqual(revision, original, 'thumbnail caching never edits resumed strokes')
cache.clear()
assert.equal(cache.get('three', revision), undefined)
console.log('Native operation models passed: pending save/clear overlaps, queued preference/resume fences, screen-independent clear fences, ordinary leave saves, lesson resume, stroke gaps and bounded revision cache (no native render coverage)')

// Leave/Done: a superseded attempt follows the newest save; a revoked one stays false.
{
  let current = true
  const newer = Promise.resolve(true)
  assert.equal(await followLatestSave(Promise.resolve(false), () => newer, () => current), true, 'superseded save follows the newer successful save')
  const failing = Promise.resolve(false)
  assert.equal(await followLatestSave(Promise.resolve(false), () => failing, () => current), false, 'superseded save reports a newer failure')
  const only = Promise.resolve(false)
  assert.equal(await followLatestSave(only, () => only, () => current), false, 'a genuine failure stays false')
  current = false
  assert.equal(await followLatestSave(Promise.resolve(false), () => newer, () => current), false, 'Clear revokes even a successful newer save')
  current = true
  assert.equal(await followLatestSave(Promise.resolve(true), () => null, () => current), true, 'plain success')
  console.log('followLatestSave: superseded, failed, revoked and plain saves behave as expected')
}

// Exercise the real 2.0 hook callbacks with storage paused mid-operation.
// UI state is inert here; refs keep the same lifetimes as a mounted canvas.
const sessionHookSource = readFileSync(new URL('../mobile/src/features/draw/useDrawSession.ts', import.meta.url), 'utf8')
const sessionHookJs = ts.transpileModule(sessionHookSource, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
}).outputText
function mountDrawSession(io: {
  readDrawing: (id: string) => Promise<SavedPracticeSession | null>
  saveDrawing: (session: SavedPracticeSession, current: () => boolean) => Promise<boolean>
  deleteDrawing: (id: string, current: () => boolean) => Promise<boolean>
}, wasSaved = true) {
  const initial = {
    sessionId: 'before-clear', stamp: undefined, strokes: [], updatedAt: '2026-06-01T09:00:00.000Z',
  } as unknown as SavedPracticeSession
  const exports: { useDrawSession?: typeof import('../mobile/src/features/draw/useDrawSession').useDrawSession } = {}
  const ref = <T,>(current: T) => ({ current })
  runInNewContext(sessionHookJs, {
    exports,
    require(name: string) {
      if (name === 'react') return {
        useCallback: (callback: unknown) => callback, useEffect: () => undefined,
        useRef: ref, useState: (initialState: unknown) => [initialState, () => undefined],
      }
      if (name === '../../../practiceOperations') return { operationGuard, followLatestSave }
      if (name === './drawingHistory') return drawingHistory
      assert.equal(name, '../../data/drawingLibrary')
      // The library's lease API over these boolean stand-ins: a write that resolves reached disk (even when its
      // guard was revoked meanwhile), so the lease moves to it as the real queue does.
      type Lease = { id: string; base: string | null; unconfirmed: string | null }
      return {
        hasDrawingContent: () => true,
        hasDrawingMarks: () => true,
        isLibraryReplayRepairError: () => false,
        isTransientRecentlyDeletedReadError: () => false,
        registerOpenDrawing: () => () => undefined,
        isUntouchedBlankDrawing: () => false,
        isUntouchedDraft: () => false,
        newDrawing: () => ({ ...initial, sessionId: 'after-clear' }),
        drawingCopy: (session: SavedPracticeSession) => ({ ...session, sessionId: `${session.sessionId}-copy` }),
        nextEditTime,
        openDrawingLease: (id: string, committed: unknown): Lease => ({ id, base: committed ? 'opened' : null, unconfirmed: null }),
        checkDrawing: async () => 'saved',
        async readStampChange(lease: Lease) {
          const committed = await io.readDrawing(lease.id)
          return { outcome: 'saved', stamped: committed }
        },
        async saveDrawing(session: SavedPracticeSession, lease: Lease, isCurrent: () => boolean = () => true) {
          lease.unconfirmed = 'pending'
          const saved = await io.saveDrawing(session, isCurrent)
          lease.base = 'written'
          lease.unconfirmed = null
          return saved ? 'saved' : 'revoked'
        },
        async startOverDrawing(_page: SavedPracticeSession, lease: Lease, isCurrent: () => boolean) {
          // A page that was never saved has no record to remove.
          if (lease.base === null && lease.unconfirmed === null) return 'saved'
          return await io.deleteDrawing(lease.id, isCurrent) ? 'saved' : 'revoked'
        },
      }
    },
  })
  assert.ok(exports.useDrawSession)
  return { initial, hook: exports.useDrawSession(initial, wasSaved, { current: null }) }
}

const oldWrite = deferred()
const stampsWritten: Array<SavedPracticeSession['stamp']> = []
const stamped = mountDrawSession({
  readDrawing: async () => externalStamp,
  saveDrawing: async (session) => {
    stampsWritten.push(session.stamp)
    if (stampsWritten.length === 1) await oldWrite.promise
    return true
  },
  deleteDrawing: async () => true,
})
const externalStamp: SavedPracticeSession = { ...stamped.initial, stamp: 'heart' }
stamped.hook.change((session) => ({ ...session, markerWidth: 13 }))
const savingOldStamp = stamped.hook.save()
await stamped.hook.refreshStamp(stamped.initial.sessionId)
assert.equal(await stamped.hook.save(), 'saved', 'A refreshed stamp can be written while an older revision is still pending')
oldWrite.resolve()
await savingOldStamp
assert.deepEqual(stampsWritten, [undefined, 'heart'], 'An in-flight save cannot mark the new stamp revision as saved')

const waitingDelete = deferred()
const writesAfterClear: string[] = []
let deletedId: string | undefined
const clearingCanvas = mountDrawSession({
  readDrawing: async () => null,
  saveDrawing: async (session) => { writesAfterClear.push(session.sessionId); return true },
  deleteDrawing: async (id) => { deletedId = id; await waitingDelete.promise; return true },
})
clearingCanvas.hook.change((session) => ({ ...session, markerWidth: 13 }))
const clearing = clearingCanvas.hook.clear()
assert.equal(deletedId, 'before-clear')
assert.equal(await clearingCanvas.hook.save(), 'failed', 'An autosave during clear cannot reserve the old strokes under the new generation')
waitingDelete.resolve()
assert.equal(await clearing, 'cleared')
assert.equal(await clearingCanvas.hook.save(), 'saved', 'A clean empty canvas can leave without a write')
assert.deepEqual(writesAfterClear, [])
clearingCanvas.hook.change((session) => ({ ...session, markerWidth: 13 }))
assert.equal(await clearingCanvas.hook.save(), 'saved')
assert.deepEqual(writesAfterClear, ['after-clear'])

// The first save can publish just before it sees Clear's revoked generation.
const releaseFirstWrite = deferred()
const freshRecords = new Set<string>()
const freshWork = mountDrawSession({
  readDrawing: async () => null,
  saveDrawing: async (session, isCurrent) => {
    await releaseFirstWrite.promise
    freshRecords.add(session.sessionId)
    return isCurrent()
  },
  deleteDrawing: async (id) => {
    await releaseFirstWrite.promise
    return freshRecords.delete(id)
  },
}, false)
freshWork.hook.change((session) => ({ ...session, stamp: 'heart' }))
const firstSave = freshWork.hook.save()
const firstClear = freshWork.hook.clear()
releaseFirstWrite.resolve()
assert.equal(await firstSave, 'failed')
assert.equal(await firstClear, 'cleared')
assert.equal(freshRecords.size, 0, 'Clear removes a write that reached disk while the first save was being revoked')

// Restart can be in progress when autosave fires. Failure must
// leave the original drawing as the only snapshot that can be autosaved.
const restartGate = deferred()
const resumedDrawingWrites: SavedPracticeSession[] = []
const restarting = mountDrawSession({
  readDrawing: async () => null,
  saveDrawing: async (session) => { resumedDrawingWrites.push(session); return true },
  deleteDrawing: async () => { throw new Error('Restart must not use the ordinary delete path') },
})
restarting.hook.change((session) => ({ ...session, lessonFinished: true, stamp: 'heart' }))
assert.equal(await restarting.hook.save(), 'saved')
const resetFailed = restarting.hook.clear(async (lease) => {
  assert.equal(lease.id, restarting.initial.sessionId)
  await restartGate.promise
  throw new Error('Partial storage write')
})
assert.equal(await restarting.hook.save(), 'failed', 'Restart excludes autosave while its write is pending')
restartGate.resolve()
assert.equal(await resetFailed, 'failed')
assert.equal(await restarting.hook.save(), 'saved')
assert.deepEqual(resumedDrawingWrites.map(({ stamp }) => stamp), ['heart'])
assert.equal(await restarting.hook.clear(async (lease) => {
  assert.equal(lease.id, restarting.initial.sessionId)
  assert.equal(lease.base, 'written', 'the restart is checked against the record this editor last wrote')
  return 'current'
}), 'cleared')
assert.equal(await restarting.hook.save(), 'saved')
assert.equal(resumedDrawingWrites.length, 1, 'A successful restart leaves no empty drawing to autosave')

const restartSource = readFileSync(new URL('../mobile/src/features/learn/lessonStorage.ts', import.meta.url), 'utf8')
const restartJs = ts.transpileModule(restartSource, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
}).outputText
const restartExports: Partial<typeof import('../mobile/src/features/learn/lessonStorage')> = {}
const lesson = {
  id: 'simple/cat', steps: [{ say: 'Start' }, { say: 'Finish' }],
} as DrawingLesson
const savedLesson: SavedPracticeSession = {
  ...restarting.initial,
  version: 2, title: 'Cat', source: { kind: 'drawing', drawingName: 'Cat', drawingId: 'cat', drawingTheme: 'Animals' },
  createdAt: restarting.initial.updatedAt, stickers: [], canvasWidth: 1000, canvasHeight: 1000,
  guideOpacity: 0.24, guideOnTop: true, markerColor: '#18243A', markerWidth: 9, brushToolId: 'marker',
  sessionId: 'lesson:simple/cat', lessonFinished: true, stamp: 'heart',
}
const lessonKey = previousWorkSessionKey(savedLesson.sessionId)
const beforeProgress = { version: 1, completedLessonIds: [lesson.id, 'easy-flower'], stepByLessonId: { [lesson.id]: 1, 'easy-flower': 2 } }
const lessonRecords = new Map([
  [lessonKey, JSON.stringify(savedLesson)],
  [previousWorkIndexKey, serializePreviousWorkIndex([savedLesson.sessionId, 'other'])],
  [learningProgressKey, JSON.stringify(beforeProgress)],
])
let failProgress = true
const nativeAdapter = {
  getAllKeys: async () => [...lessonRecords.keys()],
  getItem: async (key: string) => lessonRecords.get(key) ?? null,
  async setItem(key: string, value: string) {
    if (key === learningProgressKey && failProgress) throw new Error('Progress write failed')
    lessonRecords.set(key, value)
  },
  async removeItem(key: string) { lessonRecords.delete(key) },
}
const lessonDrawingStorage = createPreviousWorkStorage(nativeAdapter)
runInNewContext(restartJs, {
  exports: restartExports,
  require(name: string) {
    switch (name) {
      case '@react-native-async-storage/async-storage': return { __esModule: true, default: nativeAdapter }
      case '../../data/lessonAttempts': return lessonAttempts
      case '../../data/localSettings': return { parseLearningProgress }
      case '../../data/nativeStorage': return {
        previousWorkStorage: lessonDrawingStorage,
        queueDrawingPreferencesOperation: createOperationQueue(),
        readLocalSetting: nativeAdapter.getItem,
        readLocalSettingInQueue: nativeAdapter.getItem,
        writeLocalSettingInQueue: nativeAdapter.setItem,
      }
      case '../../../practiceOperations': return { operationGuard }
      case '../../data/previousWork': return previousWork
      case '../../data/storageKeys': return { learningProgressKey, lessonMutedKey }
      case './lessonPractice': return lessonPractice
      default: throw new Error(`Unexpected import ${name}`)
    }
  },
})
assert.ok(restartExports.restartSavedLesson)
const restartLease = () => openDrawingLease(savedLesson.sessionId, savedLesson)
await assert.rejects(() => restartExports.restartSavedLesson!(lesson, restartLease(), () => true), /Progress write failed/)
assert.ok(lessonRecords.has(lessonKey), 'The lesson slot survives a failed reset')
assert.deepEqual(JSON.parse(lessonRecords.get(learningProgressKey)!), beforeProgress)
failProgress = false
assert.equal(await restartExports.restartSavedLesson!(lesson, restartLease(), () => true), 'current')
assert.equal(lessonRecords.has(lessonKey), false)
const archived = await lessonDrawingStorage.loadPreviousWorkSessions()
assert.equal(archived.length, 1, 'A retry reuses the archived drawing')
assert.equal(archived[0].stamp, 'heart')
assert.equal(archived[0].lessonFinished, true)
const { lessonAttempts: restarted, ...plainProgress } = lessonAttempts.parseLessonProgress(lessonRecords.get(learningProgressKey)!)
assert.deepEqual(plainProgress, { ...beforeProgress, stepByLessonId: { [lesson.id]: 0, 'easy-flower': 2 } })
assert.deepEqual(restarted?.byLessonId[lesson.id].ended.map(({ drawing }) => drawing), [savedLesson.createdAt], 'The new attempt names the one it replaced')
console.log('Lesson Draw again preserves the finished picture, and an interrupted restart can be retried')

const drawScreenSource = readFileSync(new URL('../mobile/src/features/draw/DrawScreen.tsx', import.meta.url), 'utf8')
const drawScreenAst = ts.createSourceFile('DrawScreen.tsx', drawScreenSource, ts.ScriptTarget.ES2023, true, ts.ScriptKind.TSX)
// The real Back callbacks from DrawScreen's source: the removal is intercepted, the latest ink is saved before the
// screen leaves, and a failed save stays put with one Try again that repeats the same departure.
const drawCallbacks = new Map<string, ts.Node>()
function findDrawCallbacks(node: ts.Node) {
  if (ts.isCallExpression(node) && node.expression.getText() === 'usePreventRemove') drawCallbacks.set('remove', node)
  if (ts.isFunctionDeclaration(node) && node.name?.text === 'leave') drawCallbacks.set('leave', node)
  ts.forEachChild(node, findDrawCallbacks)
}
findDrawCallbacks(drawScreenAst)
const remove = drawCallbacks.get('remove')
const leaveSource = drawCallbacks.get('leave')
assert.ok(remove && ts.isCallExpression(remove) && leaveSource, 'DrawScreen intercepts removal through leave()')
assert.equal(remove.arguments[0].kind, ts.SyntaxKind.TrueKeyword, 'Removal is intercepted before ink reaches saved session state')
const removeCallback = remove.arguments[1].getText()
const leaveText = leaveSource.getText()
/** Runs declarations taken from a screen's source and returns `result`, with the screen's own names bound. */
function evaluateSource(source: string, result: string, bindings: Record<string, unknown>) {
  return runInNewContext(ts.transpileModule(`${source}; ${result}`, {
    compilerOptions: { target: ts.ScriptTarget.ES2023 },
  }).outputText, { ...bindings })
}
const evaluateDrawCallback = (source: string, bindings: Record<string, unknown>) => evaluateSource(`const callback = ${source}`, 'callback', bindings)
const action = { type: 'GO_BACK' }
async function leaveWith(outcomes: string[]) {
  const events: string[] = []
  let again: (() => void) | undefined
  const bindings: Record<string, unknown> = {
    transact: (task: () => Promise<unknown>) => task(),
    saveLatest: async (mode: unknown) => { assert.equal(mode, 'leave'); events.push('save latest'); return outcomes.shift() },
    alertSaveFailure: (retry: () => void) => { events.push('alert'); again = retry },
    navigation: { dispatch: (event: unknown) => { assert.equal(event, action); events.push('back') } },
  }
  const leave = evaluateSource(leaveText, 'leave', bindings)
  bindings.leave = leave
  evaluateDrawCallback(removeCallback, { running: { current: false }, leave })({ data: { action } })
  await new Promise<void>((resolve) => setImmediate(resolve))
  return { events, again: () => { again?.(); return new Promise<void>((resolve) => setImmediate(resolve)) } }
}
assert.deepEqual((await leaveWith(['saved'])).events, ['save latest', 'back'])
assert.deepEqual((await leaveWith(['deleted'])).events, ['save latest', 'back'], 'A drawing deleted elsewhere leaves without a save failure')
const failedLeave = await leaveWith(['failed', 'saved'])
assert.deepEqual(failedLeave.events, ['save latest', 'alert'], 'a failed save never leaves')
await failedLeave.again()
assert.deepEqual(failedLeave.events, ['save latest', 'alert', 'save latest', 'back'], 'Try again saves and then leaves once')
console.log('TraceBuddy 2.0: actual DrawScreen Back saves the latest ink before leaving, and a failed save stays with one Try again')

// The lesson player's real actions, from LessonScreen's source: the same one-action Try again after a failed Back,
// Next or Finish, a failed Draw again that offers none, and a lesson drawing deleted elsewhere that closes the lesson.
const lessonSource = readFileSync(new URL('../mobile/src/features/learn/LessonScreen.tsx', import.meta.url), 'utf8')
const lessonActions = new Map<string, string>()
function findLessonActions(node: ts.Node) {
  if (ts.isFunctionDeclaration(node) && node.name && ['transact', 'leave', 'goTo', 'finish', 'drawAgain', 'obsoleteProgress'].includes(node.name.text)) {
    lessonActions.set(node.name.text, node.getText())
  }
  ts.forEachChild(node, findLessonActions)
}
findLessonActions(ts.createSourceFile('LessonScreen.tsx', lessonSource, ts.ScriptTarget.ES2023, true, ts.ScriptKind.TSX))
assert.equal(lessonActions.size, 6, 'LessonScreen keeps its actions as named functions')
async function lessonWith(outcomes: string[], options: { clear?: boolean; obsolete?: 'clear' | 'left' } = {}) {
  const events: string[] = []
  const mounted = { current: true }
  let again: (() => void) | undefined
  const actions = evaluateSource([...lessonActions.values()].join('\n'), '({ leave, goTo, finish, drawAgain })', {
    running: { current: false }, setBusy() {}, release() { events.push('release') }, stop() {},
    saveLatest: async (mode: unknown) => { events.push(mode === 'leave' ? 'save on leave' : 'save latest'); return outcomes.shift() },
    alertSaveFailure: (retry?: () => void) => { events.push('save alert'); again = retry },
    alertStartOverFailure: () => { events.push('start over alert'); again = undefined },
    leaveLesson: () => { events.push('close lesson') },
    navigation: { dispatch: () => { events.push('back') } },
    mounted,
    // A Delete all requested, or the player left, between the tap and the queued progress write.
    lessonProgressGuard: (available: () => boolean) => () => available() && !options.obsolete,
    saveLessonProgress: async (_lesson: unknown, step: number, _finished: boolean, _lease: unknown, isCurrent: () => boolean) => {
      if (options.obsolete === 'left') mounted.current = false
      if (!isCurrent()) return 'revoked'
      events.push(`progress ${step}`)
      return 'current'
    },
    setReplay() {}, setStep() {}, setPhase() {}, setRoom() {}, lesson: {}, step: 1,
    canvas: { current: { hold: async () => { events.push('hold') } } },
    clear: async () => { events.push('restart'); return options.clear === false ? 'failed' : 'cleared' },
    restartSavedLesson: async () => true,
    withLease: (write: (lease: unknown) => Promise<unknown>) => write({}),
  })
  const settled = () => new Promise<void>((resolve) => setImmediate(resolve))
  return { actions, events, settled, again: async () => { assert.ok(again, 'Try again is offered'); again(); await settled() } }
}
{
  const back = await lessonWith(['failed', 'saved'])
  back.actions.leave({ type: 'GO_BACK' })
  await back.settled()
  assert.deepEqual(back.events, ['save on leave', 'release', 'save alert'], 'a failed lesson Back stays')
  await back.again()
  assert.deepEqual(back.events.slice(3), ['save on leave', 'back', 'release'], 'Try again saves, then leaves once')

  const next = await lessonWith(['failed', 'saved'])
  next.actions.goTo(2)
  await next.settled()
  assert.deepEqual(next.events, ['save latest', 'release', 'save alert'], 'Next writes no progress for an unsaved step')
  await next.again()
  assert.deepEqual(next.events.slice(3), ['save latest', 'progress 2', 'release'])

  const done = await lessonWith(['failed', 'saved'])
  done.actions.finish()
  await done.settled()
  await done.again()
  assert.deepEqual(done.events, ['save latest', 'release', 'save alert', 'save latest', 'progress 1', 'release'])

  const restart = await lessonWith([], { clear: false })
  restart.actions.drawAgain()
  await restart.settled()
  assert.deepEqual(restart.events, ['hold', 'restart', 'release', 'start over alert'], 'a failed Draw again is not a save failure')

  const gone = await lessonWith(['deleted'])
  gone.actions.goTo(2)
  await gone.settled()
  assert.deepEqual(gone.events, ['save latest', 'release', 'close lesson'], 'a deleted lesson drawing closes the lesson without a retry')

  for (const action of ['goTo', 'finish'] as const) {
    const cleared = await lessonWith(['saved'], { obsolete: 'clear' })
    if (action === 'goTo') cleared.actions.goTo(2)
    else cleared.actions.finish()
    await cleared.settled()
    assert.deepEqual(cleared.events, ['save latest', 'release', 'close lesson'], `${action}: progress obsolete after Delete all closes the lesson, unwritten`)
    const left = await lessonWith(['saved'], { obsolete: 'left' })
    if (action === 'goTo') left.actions.goTo(2)
    else left.actions.finish()
    await left.settled()
    assert.deepEqual(left.events, ['save latest', 'release'], `${action}: after leaving, nothing is written or shown`)
  }
}
console.log('TraceBuddy 2.0: actual lesson Back, Next and Finish retry in one action; Draw again failures are not save retries')

const holdButtonSource = readFileSync(new URL('../mobile/src/ui/HoldButton.tsx', import.meta.url), 'utf8')
const holdButtonAst = ts.createSourceFile('HoldButton.tsx', holdButtonSource, ts.ScriptTarget.ES2023, true, ts.ScriptKind.TSX)
let confirmBody: string | undefined
const holdHandlers = new Map<string, string>()
function findHoldHandlers(node: ts.Node) {
  if (ts.isFunctionDeclaration(node) && node.name?.text === 'askToConfirm') confirmBody = node.getText()
  if (ts.isJsxAttribute(node) && node.initializer && ts.isJsxExpression(node.initializer) && node.initializer.expression) {
    holdHandlers.set(node.name.getText(), node.initializer.expression.getText())
  }
  ts.forEachChild(node, findHoldHandlers)
}
findHoldHandlers(holdButtonAst)
assert.ok(confirmBody)
type AlertButton = { text: string; style: string; onPress: () => void }
function holdButtonHarness(os: 'ios' | 'web', browserConfirm = true, disabled = false, parentGate = false) {
  const alerts: AlertButton[][] = []
  const state = { destructiveCalls: 0, browserPrompts: 0 }
  const bindings: Record<string, unknown> = {
    disabled, parentGate, opensCheck: false, label: 'Delete', held: { current: false }, dialogOpen: { current: false },
    Platform: { OS: os },
    confirm: () => { state.browserPrompts += 1; return browserConfirm },
    Alert: { alert: (_title: string, _message: string | undefined, buttons: AlertButton[]) => { alerts.push(buttons) } },
    onConfirm: () => { state.destructiveCalls += 1 },
    // The shared grown-up question (grownUpQuestion.ts): recorded here as one more alert whose last button is the right answer.
    askGrownUp: (confirm: () => void, close: () => void) => {
      alerts.push([{ text: '7', style: 'default', onPress: close }, { text: '9', style: 'default', onPress: () => { close(); confirm() } }])
    },
  }
  bindings.globalThis = bindings
  bindings.askToConfirm = evaluateDrawCallback(confirmBody!, bindings)
  return {
    alerts, state,
    actions: evaluateDrawCallback(`() => (${holdHandlers.get('accessibilityActions')!})`, bindings)() as unknown[],
    activate: evaluateDrawCallback(holdHandlers.get('onAccessibilityAction')!, bindings),
    press: evaluateDrawCallback(holdHandlers.get('onPress')!, bindings),
    longPress: evaluateDrawCallback(holdHandlers.get('onLongPress')!, bindings),
    accessibilityTap: evaluateDrawCallback(holdHandlers.get('onAccessibilityTap')!, bindings),
  }
}

const ios = holdButtonHarness('ios')
ios.press()
assert.equal(ios.alerts.length, 0, 'A touch tap never opens a confirmation, so a child cannot clear work with two taps')
ios.activate({ nativeEvent: { actionName: 'activate' } })
ios.activate({ nativeEvent: { actionName: 'activate' } })
ios.longPress()
assert.equal(ios.alerts.length, 1, 'Accessibility activation and a hold cannot duplicate an open confirmation')
assert.equal(ios.state.destructiveCalls, 0)
assert.equal(ios.alerts[0][0].style, 'cancel')
ios.alerts[0][0].onPress()
assert.equal(ios.state.destructiveCalls, 0)
ios.activate({ nativeEvent: { actionName: 'activate' } })
assert.equal(ios.alerts.length, 2)
assert.equal(ios.alerts[1][1].style, 'destructive')
ios.alerts[1][1].onPress()
assert.equal(ios.state.destructiveCalls, 1)
ios.longPress()
ios.press()
assert.equal(ios.state.destructiveCalls, 2, 'A completed touch hold confirms without a dialog')
assert.equal(ios.alerts.length, 2)

assert.equal(ios.actions.length, 1)
const disabledHold = holdButtonHarness('ios', true, true)
disabledHold.activate({ nativeEvent: { actionName: 'activate' } })
disabledHold.longPress()
assert.deepEqual([disabledHold.actions.length, disabledHold.alerts.length, disabledHold.state.destructiveCalls], [0, 0, 0], 'A disabled HoldButton offers and takes no activate action')

// #248, round 11: VoiceOver's standard double-tap (onAccessibilityTap on Fabric) asks at once, like the rotor's activate.
const voiceOver = holdButtonHarness('ios')
voiceOver.accessibilityTap()
voiceOver.accessibilityTap()
assert.equal(voiceOver.alerts.length, 1, 'VoiceOver’s double-tap opens the confirmation once, with no hold')
voiceOver.alerts[0][1].onPress()
assert.equal(voiceOver.state.destructiveCalls, 1)
const gate = holdButtonHarness('ios', true, false, true)
gate.accessibilityTap()
assert.equal(gate.alerts.length, 1, 'Open grown-up settings asks the grown-up question from VoiceOver’s double-tap')
assert.equal(gate.state.destructiveCalls, 0, 'and only the answer opens it')
gate.alerts[0][1].onPress()
assert.equal(gate.state.destructiveCalls, 1)
const shut = holdButtonHarness('ios', true, true, true)
shut.accessibilityTap()
assert.deepEqual([shut.alerts.length, shut.state.destructiveCalls], [0, 0], 'a disabled gate stays shut')

const web = holdButtonHarness('web')
web.press()
assert.equal(web.state.browserPrompts, 1, 'Web keyboard and clicks use the browser confirm because Alert is a no-op there')
assert.equal(web.state.destructiveCalls, 1)
assert.equal(web.alerts.length, 0)
const webCancel = holdButtonHarness('web', false)
webCancel.press()
assert.equal(webCancel.state.destructiveCalls, 0, 'Cancelling the browser confirm keeps the work')
webCancel.press()
assert.equal(webCancel.state.browserPrompts, 2, 'A cancelled web confirm does not block later attempts')
console.log('TraceBuddy 2.0: actual HoldButton callbacks keep touch on hold-only, confirm accessibility activations once, and use the browser confirm on web')

// The editor's save path end to end over real record files: ordering, failure, retry, interruption and delete.
await import('./native-draw-save-check.ts')
