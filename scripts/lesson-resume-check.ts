// A lesson reopens on the right attempt after Draw again, Delete, a failed finish or a stop at any write. The real
// LessonScreen actions and loaders (from source), useDrawSession, drawingLibrary.ts, lessonStorage.ts and
// nativeStorage.ts run over in-memory files and settings; a relaunch is a fresh set of modules on the same device.
// Synthetic data only. No device render.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import ts from 'typescript'
import { drawingLessonById } from '../shared/lessons/drawingLessons'
import type { DrawingLesson } from '../shared/lessons/drawingLessons'
import type { SavedPracticeSession } from '../mobile/practiceStorageModel'
import { newDrawing } from '../mobile/src/data/drawingSession'
import { openDrawingLease } from '../mobile/src/data/previousWork'
import { learningProgressKey } from '../mobile/src/data/storageKeys'
import * as lessonPractice from '../mobile/src/features/learn/lessonPractice'
import { ink, mountEditor, strokesOf } from './native-draw-save-fixtures'
import { nativeEnv, recordRoot, withinTurns } from './native-storage-fakes'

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

const fishMetadata = drawingLessonById('simple/fish')!
const fish = { ...fishMetadata, strokeWidth: 9, steps: Array.from({ length: fishMetadata.stepCount }, () => ({ say: 'Draw', strokes: [], dots: [] })) } as DrawingLesson
const fishId = lessonPractice.lessonSessionId(fish)
const source = { kind: 'drawing', drawingId: 'fish', drawingName: 'Fish', drawingTheme: 'Ocean' } as const

// --- The screens' own code ------------------------------------------------------------------------------------------
const parse = (file: string) => {
  const text = readFileSync(new URL(`../mobile/src/features/${file}`, import.meta.url), 'utf8')
  return ts.createSourceFile(file, text, ts.ScriptTarget.ES2023, true, ts.ScriptKind.TSX)
}
function walk(node: ts.Node, visit: (node: ts.Node) => void) { visit(node); ts.forEachChild(node, (child) => walk(child, visit)) }
function functionNamed(file: ts.SourceFile, name: string) {
  let found: ts.FunctionDeclaration | undefined
  walk(file, (node) => { if (ts.isFunctionDeclaration(node) && node.name?.text === name) found = node })
  assert.ok(found, `${file.fileName} keeps ${name} as a named function`)
  return found
}
function loaderOf(component: ts.FunctionDeclaration) {
  let effect: string | undefined
  walk(component, (node) => { if (!effect && ts.isCallExpression(node) && node.expression.getText() === 'useEffect') effect = node.arguments[0].getText() })
  assert.ok(effect, 'the screen loads in an effect')
  return effect
}
function evaluate<T>(declarations: string, result: string, bindings: Record<string, unknown>): T {
  const { outputText } = ts.transpileModule(`${declarations}\nreturn (${result})`, { compilerOptions: { target: ts.ScriptTarget.ES2023 } })
  const names = Object.keys(bindings).filter((name) => name !== 'default') // A module namespace can carry one.
  return new Function(...names, outputText)(...names.map((name) => bindings[name])) as T
}
const lessonScreen = parse('learn/LessonScreen.tsx')
const drawScreen = parse('draw/DrawScreen.tsx')
const loadLessonEffect = loaderOf(functionNamed(lessonScreen, 'LoadLesson'))
const loadDrawingEffect = loaderOf(functionNamed(drawScreen, 'DrawScreen'))
const lessonActions = ['transact', 'obsoleteProgress', 'goTo', 'finish', 'drawAgain'].map((name) => functionNamed(lessonScreen, name).getText()).join('\n')

// --- A device ---------------------------------------------------------------------------------------------------------
type Device = { kv: Map<string, string>; files: Map<string, string> }
type Env = ReturnType<typeof nativeEnv>
type Opened = { initial: SavedPracticeSession; wasSaved: boolean; progress: { step: number; finished: boolean } }

/** A household that finished the cat and is part way through the butterfly. */
function device(): Device {
  return {
    files: new Map(),
    kv: new Map([[learningProgressKey, JSON.stringify({ version: 1, completedLessonIds: ['simple/cat'], stepByLessonId: { 'simple/cat': 5, 'simple/butterfly': 3 } })]]),
  }
}
const progressOf = (env: Pick<Env, 'kv'>) => JSON.parse(env.kv.get(learningProgressKey)!) as { completedLessonIds: string[]; stepByLessonId: Record<string, number> }
const archivesIn = (drawings: SavedPracticeSession[]) => drawings.filter(({ sessionId }) => sessionId.startsWith('keepsake-'))
const settings = (key: string) => key === learningProgressKey
const turns = async (until: () => boolean) => {
  for (let i = 0; i < 2000 && !until(); i += 1) await new Promise<void>((resolve) => setImmediate(resolve))
  assert.ok(until(), 'the action settles')
}
function othersUntouched(env: Pick<Env, 'kv'>, label: string) {
  const progress = progressOf(env)
  assert.ok(progress.completedLessonIds.includes('simple/cat'), `${label}: other completions stay`)
  assert.equal(progress.stepByLessonId['simple/butterfly'], 3, `${label}: another lesson keeps its step`)
}

/** LoadLesson's real effect. Null is the "could not open, Try again" screen. */
async function loadLesson(env: Env): Promise<Opened | null> {
  let loaded: { value: Opened | null } | undefined
  evaluate<() => void>('', loadLessonEffect, {
    ...lessonPractice, ...env.lessons, readDrawing: env.library.readDrawing, newDrawing, sourceForPicture: () => source,
    picture: {}, guideSvg: '', lesson: fish, attempt: 0, setLoaded: (value: { value: Opened | null }) => { loaded = value },
  })()
  await turns(() => loaded !== undefined)
  return loaded!.value
}
/** DrawScreen's real effect, as a tap on a tile in My drawings runs it. */
async function openTile(env: Env, sessionId: string) {
  let loaded: SavedPracticeSession | null | undefined
  evaluate<() => void>('', loadDrawingEffect, {
    ...lessonPractice, ...env.lessons, readDrawing: env.library.readDrawing, newDrawing, fresh: undefined, reloadToken: 0, sessionId,
    setLoaded: (value: SavedPracticeSession | null) => { loaded = value },
  })()
  await turns(() => loaded !== undefined)
  return loaded!
}

/** The lesson player: the real actions over the real hook. `between` runs after a save and before its progress. */
async function openLesson(env: Env) {
  const opened = await loadLesson(env)
  assert.ok(opened, 'the lesson opens')
  const editor = mountEditor(env.library, opened.initial, opened.wasSaved)
  const state = {
    step: opened.progress.step, phase: opened.progress.finished ? 'finish' : 'watch', alerts: [] as string[], closed: false,
    again: undefined as (() => void) | undefined, between: undefined as (() => unknown) | undefined,
  }
  const running = { current: false }
  const mounted = { current: true }
  const actions = () => evaluate<{ goTo: (step: number) => void; finish: () => void; drawAgain: () => void }>(lessonActions, '{ goTo, finish, drawAgain }', {
    ...env.lessons, ...editor.view, lesson: fish, step: state.step, running, mounted, canvas: { current: { hold: async () => undefined } },
    saveLatest: async (...args: Parameters<typeof editor.view.saveLatest>) => {
      const outcome = await editor.view.saveLatest(...args)
      await state.between?.()
      return outcome
    },
    stop() {}, setBusy() {}, setReplay() {}, setRoom() {}, saveCopyAndClose() {},
    setStep: (step: number) => { state.step = step }, setPhase: (phase: string) => { state.phase = phase },
    leaveLesson: () => { state.closed = true },
    alertSaveFailure: (again?: () => void) => { state.alerts.push('save'); state.again = again },
    alertStartOverFailure: () => { state.alerts.push('start over') },
    alertChangedElsewhere: () => { state.alerts.push('changed') },
  })
  const settled = async () => { await turns(() => !running.current); editor.render() }
  return {
    state, editor, mounted,
    async draw(label: string) {
      editor.view.change((value) => ({ ...value, strokes: [...value.strokes, { ...ink(label), lessonStep: state.step }] }))
      editor.render()
      assert.equal(await editor.view.save(), 'saved')
    },
    async next() { actions().goTo(state.step + 1); await settled() },
    async finish() { actions().finish(); await settled() },
    async drawAgain() { actions().drawAgain(); await settled() },
    async tryAgain() { assert.ok(state.again, 'Try again is offered'); state.again(); await settled() },
  }
}
type Player = Awaited<ReturnType<typeof openLesson>>

async function drawToStep(player: Player, step: number) {
  while (player.state.step < step) { await player.draw('a'.repeat(player.state.step + 1)); await player.next() }
  await player.draw('a'.repeat(step + 1))
}
async function finishedFish(home = device()) {
  const env = nativeEnv(home)
  const player = await openLesson(env)
  await drawToStep(player, fish.steps.length - 1)
  await player.finish()
  assert.equal(player.state.phase, 'finish')
  return { home, env, player }
}
async function opensBlankAtFirstStep(home: Device, label: string) {
  const opened = await loadLesson(nativeEnv(home))
  assert.ok(opened, `${label}: opens`)
  assert.deepEqual(opened.progress, { step: 0, finished: false }, `${label}: first step`)
  assert.deepEqual(opened.initial.strokes, [], `${label}: blank canvas`)
  assert.equal(opened.wasSaved, false, `${label}: nothing saved yet`)
}

// --- Delete -----------------------------------------------------------------------------------------------------------
await test('deleting the active drawing at step 3 reopens blank at the first step, history intact', async () => {
  for (const completedBefore of [false, true]) {
    const home = device()
    if (completedBefore) {
      const { player } = await finishedFish(home)
      await player.drawAgain()
    }
    const env = nativeEnv(home)
    await drawToStep(await openLesson(env), 2)
    assert.equal(progressOf(env).stepByLessonId[fish.id], 2)
    assert.equal(await env.library.deleteDrawing(fishId), true)
    await opensBlankAtFirstStep(home, 'after relaunch')
    assert.equal(progressOf(env).completedLessonIds.includes(fish.id), completedBefore, 'completion history is unchanged')
    assert.equal(archivesIn(await env.galleryDrawings()).length, completedBefore ? 1 : 0, 'the earlier picture stays')
    othersUntouched(env, 'delete')
  }
})

await test('deleting an archived picture leaves the active attempt at its step', async () => {
  const { home, player } = await finishedFish()
  await player.drawAgain()
  const env = nativeEnv(home)
  await drawToStep(await openLesson(env), 2)
  const [archive] = archivesIn(await env.galleryDrawings())
  assert.equal(await env.library.deleteDrawing(archive.sessionId), true)
  const opened = await loadLesson(nativeEnv(home))
  assert.equal(opened?.progress.step, 2)
  assert.deepEqual(strokesOf(opened?.initial), [1, 2, 3])
  assert.ok(progressOf(env).completedLessonIds.includes(fish.id))
  othersUntouched(env, 'archive delete')
})

await test('a Delete that fails or stops part way never leaves a blank page at a later step, and can be retried', async () => {
  for (const fault of ['settings', 'record', 'stop'] as const) {
    const home = device()
    const env = nativeEnv(home)
    await drawToStep(await openLesson(env), 2)
    if (fault === 'settings') env.faults.setFails = settings
    else {
      env.faults.removeFails = (uri) => {
        if (!uri.startsWith(recordRoot)) return false
        if (fault === 'stop') env.faults.setFails = () => true // Nothing after the stop lands.
        return true
      }
    }
    await assert.rejects(env.library.deleteDrawing(fishId), undefined, fault)
    const after = nativeEnv(home)
    const opened = await loadLesson(after)
    assert.deepEqual(strokesOf(opened?.initial), [1, 2, 3], `${fault}: the drawing is whole`)
    assert.equal(opened?.progress.step, fault === 'stop' ? 0 : 2, `${fault}: a failure keeps its step`)
    assert.equal(await after.library.deleteDrawing(fishId), true, `${fault}: retry`)
    await opensBlankAtFirstStep(home, fault)
    othersUntouched(after, fault)
  }
})

// --- Finish -----------------------------------------------------------------------------------------------------------
async function faultedFinish() {
  const home = device()
  const env = nativeEnv(home)
  const player = await openLesson(env)
  await drawToStep(player, fish.steps.length - 1)
  env.faults.setFails = settings
  await player.finish()
  assert.deepEqual(player.state.alerts, ['save'], 'the failure is reported with Try again')
  assert.notEqual(player.state.phase, 'finish', 'not shown as finished')
  assert.equal((await env.library.readDrawing(fishId))?.lessonFinished, true, 'the completed drawing did commit')
  assert.equal(progressOf(env).completedLessonIds.includes(fish.id), false)
  return { home, env, player }
}

await test('a finish whose progress write failed: Keep drawing, then Try again, records it once', async () => {
  const { home, env, player } = await faultedFinish()
  await player.draw('b'.repeat(9))
  env.faults.setFails = undefined
  await player.tryAgain()
  assert.equal(player.state.phase, 'finish')
  assert.deepEqual(progressOf(env).completedLessonIds, ['simple/cat', fish.id])
  const opened = await loadLesson(nativeEnv(home))
  assert.equal(opened?.progress.finished, true)
  assert.equal(strokesOf(opened?.initial)?.at(-1), 9, 'with the marks made in between')
  await player.drawAgain()
  assert.equal(archivesIn(await env.galleryDrawings()).length, 1)
})

await test('a stop after the completed drawing committed: no screen shows it before its history is recorded', async () => {
  for (const route of ['lesson', 'My drawings'] as const) {
    const { home } = await faultedFinish()
    const open = (env: Env) => route === 'lesson' ? loadLesson(env) : openTile(env, fishId)
    const stillFull = nativeEnv(home)
    stillFull.faults.setFails = settings
    assert.equal(await open(stillFull), null, `${route}: while it can't be recorded, the Try again screen`)
    const env = nativeEnv(home)
    assert.ok(await open(env), `${route}: opens`)
    assert.deepEqual(progressOf(env).completedLessonIds, ['simple/cat', fish.id], `${route}: history matches`)
    const player = await openLesson(env)
    assert.equal(player.state.phase, 'finish')
    await player.drawAgain()
    assert.equal(archivesIn(await env.galleryDrawings()).length, 1, `${route}: archived once`)
    await opensBlankAtFirstStep(home, route)
    othersUntouched(env, route)
  }
})

// --- Draw again ---------------------------------------------------------------------------------------------------------
await test('a fresh attempt reopens at the first step before and after its first stroke, with no empty tile', async () => {
  const { home, player } = await finishedFish()
  await player.drawAgain()
  assert.equal(player.state.step, 0)
  await opensBlankAtFirstStep(home, 'before the first stroke')
  const env = nativeEnv(home)
  assert.deepEqual((await env.galleryDrawings()).map(({ sessionId }) => sessionId.startsWith('keepsake-')), [true], 'only the finished picture')
  const second = await openLesson(env)
  await second.draw('b')
  const after = nativeEnv(home)
  const opened = await loadLesson(after)
  assert.deepEqual(opened?.progress, { step: 0, finished: false })
  assert.deepEqual(strokesOf(opened?.initial), [1])
  assert.equal((await after.galleryDrawings()).length, 2)
  second.editor.view.change((value) => ({ ...value, strokes: [] }))
  assert.equal(await second.editor.view.save(), 'saved')
  assert.equal((await nativeEnv(home).galleryDrawings()).length, 1, 'undoing the only stroke leaves no empty tile')
})

await test('Draw again stopped at any write: every way back keeps one archive, its history and one attempt', async () => {
  for (const way of ['lesson', 'color the picture', 'color it, then Draw again'] as const) {
    let stops = 0
    for (let stopAt = 1; ; stopAt += 1) {
      const label = `${way}, stop at write ${stopAt}`
      const { home, env, player } = await finishedFish()
      let writes = 0
      const stopped = () => (writes += 1) >= stopAt
      env.faults.setFails = stopped
      env.faults.writeFails = stopped
      env.faults.removeFails = stopped
      await player.drawAgain()
      if (writes < stopAt) break
      stops += 1
      const after = nativeEnv(home)
      const slot = (await after.galleryDrawings()).find(({ sessionId }) => sessionId === fishId)
      let marks = 6
      if (way !== 'lesson' && slot) {
        const picture = await openTile(after, fishId)
        assert.ok(picture, `${label}: the tile opens its picture`)
        assert.equal(strokesOf(picture)?.length, 6, label)
        const coloring = mountEditor(after.library, picture, true)
        coloring.stroke('colored')
        assert.equal(await coloring.view.save(), 'saved', label)
        marks = 7
      }
      const again = await openLesson(nativeEnv(home))
      if (again.state.phase === 'finish') {
        assert.equal(strokesOf(again.editor.view.session)?.length, marks, `${label}: the finished picture is whole`)
        if (way === 'color the picture') await again.draw('more').then(() => { marks += 1 })
        await again.drawAgain()
      }
      const final = nativeEnv(home)
      const drawings = await final.galleryDrawings()
      assert.equal(drawings.length, 1, `${label}: one picture, no duplicate or empty tile`)
      assert.equal(archivesIn(drawings).length, 1, label)
      assert.equal(strokesOf(drawings[0])?.length, marks, `${label}: no edits lost`)
      assert.deepEqual(progressOf(final).completedLessonIds, ['simple/cat', fish.id], label)
      await opensBlankAtFirstStep(home, label)
      othersUntouched(final, label)
    }
    assert.ok(stops >= 4, `the sweep reached the progress, archive and slot writes (${stops})`)
  }
})

await test('a finished slot is never taken for an interrupted Draw again without exact evidence', async () => {
  const { home, env } = await finishedFish()
  const drawing = (await env.library.readDrawing(fishId))!
  const archive = { ...drawing, sessionId: lessonPractice.lessonArchiveId(drawing) }
  const store = env.native.previousWorkStorage
  const write = (session: SavedPracticeSession) => store.queuePreviousWorkWrite(() => store.writeSessionInQueue(session))
  await write(archive)
  assert.equal((await loadLesson(nativeEnv(home)))?.progress.finished, true, 'the step was never reset')
  const progress = progressOf(env)
  env.kv.set(learningProgressKey, JSON.stringify({ ...progress, stepByLessonId: { ...progress.stepByLessonId, [fish.id]: 0 } }))
  await write({ ...archive, strokes: [ink('zzzz')] })
  assert.equal((await loadLesson(nativeEnv(home)))?.progress.finished, true, 'the archive holds something else')
  assert.ok(await nativeEnv(home).library.readDrawing(fishId), 'the slot is left alone')
})

// --- Obsolete work ------------------------------------------------------------------------------------------------------
await test('a step saved before Delete, Draw again, a restore or Clear all took the drawing never lands after it', async () => {
  for (const taken of ['delete', 'restart', 'restore', 'clear'] as const) {
    for (const action of ['next', 'finish'] as const) {
      const label = `${taken} during ${action}`
      const home = device()
      const env = nativeEnv(home)
      const player = await openLesson(env)
      await drawToStep(player, 2)
      const store = env.native.previousWorkStorage
      player.state.between = async () => {
        player.state.between = undefined
        if (taken === 'delete') await env.library.deleteDrawing(fishId)
        if (taken === 'clear') await store.queuePreviousWorkWrite(() => store.clearAllSessionsInQueue())
        const saved = (taken === 'restart' || taken === 'restore') && (await env.library.readDrawing(fishId))!
        if (saved && taken === 'restart') assert.equal(await env.lessons.restartSavedLesson(fish, openDrawingLease(fishId, saved), () => true), 'current')
        if (saved && taken === 'restore') await store.queuePreviousWorkWrite(() => store.writeSessionInQueue({ ...saved, strokes: [ink('zzzz')] }))
      }
      const before = progressOf(env)
      await player[action]()
      assert.equal(player.state.step, 2, `${label}: the player doesn't move on`)
      assert.notEqual(player.state.phase, 'finish', label)
      if (taken === 'restore') {
        assert.deepEqual(player.state.alerts, ['changed'], `${label}: offers a copy`)
        assert.deepEqual(progressOf(env), before, `${label}: the restored drawing keeps the step it had`)
        continue
      }
      assert.equal(player.state.closed, true, `${label}: the lesson closes`)
      if (taken === 'clear') assert.equal(env.kv.has(learningProgressKey), false, `${label}: nothing comes back`)
      else othersUntouched(env, label)
      await opensBlankAtFirstStep(home, label)
    }
  }
})

await test('Clear all or leaving during any read of a progress save stops its write', async () => {
  for (let at = 1; ; at += 1) {
    const env = nativeEnv(device())
    const player = await openLesson(env)
    await player.draw('a')
    let reads = 0
    let active = true
    env.faults.readGate = () => { reads += 1; if (reads === at) active = false; return undefined }
    const before = progressOf(env)
    const status = await withinTurns(env.lessons.saveLessonProgress(fish, 1, false, player.editor.view.currentLease(), () => active), 'save')
    if (reads < at) { assert.equal(status, 'current'); assert.ok(at > 3, 'several awaited reads were covered'); break }
    assert.equal(status, 'revoked', `read ${at}`)
    assert.deepEqual(progressOf(env), before, `read ${at}`)
  }
})

if (failed.length) {
  console.error(`Lesson resume: ${failed.length} failed, ${passed.length} passed\n- ${failed.join('\n- ')}`)
  process.exit(1)
}
console.log(`Lesson resume: ${passed.length} cases passed\n- ${passed.join('\n- ')}`)
