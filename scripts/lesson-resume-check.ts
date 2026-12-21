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
import { drawingRecordFileName } from '../mobile/src/data/drawingRecords'
import { newDrawing } from '../mobile/src/data/drawingSession'
import * as libraryRecoveryText from '../mobile/src/data/libraryRecoveryText'
import { openDrawingLease } from '../mobile/src/data/previousWork'
import { learningProgressKey } from '../mobile/src/data/storageKeys'
import { createDrawingMenuChange } from '../mobile/src/features/drawings/drawingMenuChange'
import * as drawingsModel from '../mobile/src/features/drawings/drawingsModel'
import * as lessonPractice from '../mobile/src/features/learn/lessonPractice'
import { ink, mountEditor, strokesOf } from './native-draw-save-fixtures'
import { nativeEnv, recordRoot, withinTurns } from './native-storage-fakes'
import { createHookRuntime, loadHookModule } from './paper-hook-harness'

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
// The failed callback DrawingMenu hands to createDrawingMenuChange.
function menuFailedText() {
  let failed: string | undefined
  walk(drawingMenu, (node) => {
    if (!ts.isCallExpression(node) || node.expression.getText() !== 'createDrawingMenuChange') return
    const [deps] = node.arguments
    if (!deps || !ts.isObjectLiteralExpression(deps)) return
    for (const property of deps.properties) {
      if (ts.isPropertyAssignment(property) && property.name.getText() === 'failed') failed = property.initializer.getText()
    }
  })
  assert.ok(failed, 'DrawingMenu passes its own failed message to createDrawingMenuChange')
  return failed
}
function loaderOf(component: ts.FunctionDeclaration) {
  let effect: string | undefined
  walk(component, (node) => { if (!effect && ts.isCallExpression(node) && node.expression.getText() === 'useEffect') effect = node.arguments[0].getText() })
  assert.ok(effect, 'the screen loads in an effect')
  return effect
}
function evaluate<T>(declarations: string, result: string, bindings: Record<string, unknown>): T {
  const { outputText } = ts.transpileModule(`${declarations}\nreturn (${result})`, {
    fileName: 'screen.tsx', compilerOptions: { target: ts.ScriptTarget.ES2023, jsx: ts.JsxEmit.React },
  })
  const names = Object.keys(bindings).filter((name) => name !== 'default') // A module namespace can carry one.
  return new Function(...names, outputText)(...names.map((name) => bindings[name])) as T
}
const lessonScreen = parse('learn/LessonScreen.tsx')
const drawScreen = parse('draw/DrawScreen.tsx')
const loadLessonEffect = loaderOf(functionNamed(lessonScreen, 'LoadLesson'))
const loadDrawingEffect = loaderOf(functionNamed(drawScreen, 'DrawScreen'))
const drawingMenu = parse('drawings/DrawingMenu.tsx')
const lessonActions = ['transact', 'saveCopyAndClose', 'leave', 'obsoleteProgress', 'goTo', 'finish', 'drawAgain'].map((name) => functionNamed(lessonScreen, name).getText()).join('\n')

// --- What the screens say ---
type Dialog = { title: string; message: string; buttons: { text: string; onPress?: () => void }[] }
function saveFeedback(dialogs: Dialog[]) {
  return loadHookModule<typeof import('../mobile/src/features/draw/saveFeedback')>('mobile/src/features/draw/saveFeedback.ts', {
    'react-native': {
      Alert: { alert: (title: string, message: string, buttons: Dialog['buttons'] = []) => { dialogs.push({ title, message, buttons }) } },
      AccessibilityInfo: { announceForAccessibility() {} },
    },
    '../../data/libraryRecoveryText': libraryRecoveryText,
  })
}
type Shown = { type: unknown; props: Record<string, unknown> | null; children: unknown[] }
/** A screen's markup as plain elements: every tag it uses that isn't given is only its name. */
function markup(file: ts.SourceFile) {
  const tags: Record<string, unknown> = {}
  walk(file, (node) => { if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) tags[node.tagName.getText().split('.')[0]] = node.tagName.getText() })
  const createElement = (type: unknown, props: Shown['props'], ...children: unknown[]): Shown => ({ type, props, children })
  return { ...tags, React: { createElement }, styles: {} }
}
function textOf(shown: unknown): string {
  if (Array.isArray(shown)) return shown.map(textOf).join('')
  if (!shown || typeof shown !== 'object') return typeof shown === 'string' ? shown : ''
  const { type, props, children } = shown as Shown
  return typeof type === 'function' ? textOf((type as (props: unknown) => unknown)(props ?? {})) : `${children.map(textOf).join('')} `
}
/** A whole screen from source, rendered until its storage read settles. */
async function screenText(file: ts.SourceFile, names: string[], props: unknown, bindings: Record<string, unknown>) {
  const runtime = createHookRuntime()
  const declarations = names.map((name) => functionNamed(file, name).getText().replace(/^export default /, '')).join('\n')
  const Screen = evaluate<(props: unknown) => unknown>(declarations, names[0], { ...markup(file), ...runtime.React, ...bindings })
  let text = ''
  for (let i = 0; i < 40; i += 1) {
    text = textOf(runtime.render(Screen, props))
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  return text
}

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
    setLoaded: (value: SavedPracticeSession | null) => { loaded = value }, setReadFailed() {},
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
    step: opened.progress.step, phase: opened.progress.finished ? 'finish' : 'lesson', alerts: [] as string[], closed: false,
    dialogs: [] as Dialog[], left: 0, again: undefined as (() => void) | undefined, between: undefined as (() => unknown) | undefined,
  }
  const running = { current: false }
  const mounted = { current: true }
  const feedback = saveFeedback(state.dialogs)
  const actions = () => evaluate<{ goTo: (step: number) => void; finish: () => void; drawAgain: () => void; leave: (action: unknown) => void }>(lessonActions, '{ goTo, finish, drawAgain, leave }', {
    ...feedback, navigation: { dispatch: () => { state.left += 1 } },
    ...env.lessons, ...editor.view, lesson: fish, step: state.step, running, mounted, canvas: { current: { hold: async () => undefined } },
    saveLatest: async (...args: Parameters<typeof editor.view.saveLatest>) => {
      const outcome = await editor.view.saveLatest(...args)
      await state.between?.()
      return outcome
    },
    stop() {}, setBusy() {}, setReplay() {}, setRoom() {},
    setStep: (step: number) => { state.step = step }, setPhase: (phase: string) => { state.phase = phase },
    leaveLesson: () => { state.closed = true },
    alertSaveFailure: (again?: () => void) => { state.alerts.push('save'); state.again = again; feedback.alertSaveFailure(again) },
    alertStartOverFailure: (retryable?: boolean) => { state.alerts.push('start over'); feedback.alertStartOverFailure(retryable) },
    alertChangedElsewhere: (saveCopy: () => void) => { state.alerts.push('changed'); feedback.alertChangedElsewhere(saveCopy) },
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
    async close() { actions().leave({}); await settled() },
    /** A button on the alert showing now. */
    async press(text: string) {
      const button = state.dialogs.at(-1)?.buttons.find((item) => item.text === text)
      assert.ok(button, `the alert offers ${text}`)
      button.onPress?.()
      await settled()
    },
    async drawAgain() { actions().drawAgain(); await settled() },
    async tryAgain() { assert.ok(state.again, 'Try again is offered'); state.again(); await settled() },
  }
}
type Player = Awaited<ReturnType<typeof openLesson>>

async function drawToStep(player: Player, step: number) {
  for (let from = player.state.step; from < step; from += 1) {
    await player.draw('a'.repeat(from + 1))
    await player.next()
    assert.equal(player.state.step, from + 1, 'Next moves exactly one step on')
  }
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
    assert.equal(opened?.progress.step, 2, `${fault}: the drawing keeps its step, even when nothing after the stop could put it back`)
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

for (const interrupted of [false, true]) {
  await test(`a clock setback cannot reuse the finished picture’s creation time after ${interrupted ? 'an interrupted Draw again' : 'Draw again'}`, async () => {
    const home = device()
    const env = nativeEnv(home)
    const future = new Date(Date.now() + 86_400_000).toISOString()
    const finished = { ...newDrawing(source), sessionId: fishId, createdAt: future, updatedAt: future, strokes: [ink('a')], lessonFinished: true as const }
    assert.ok(await env.library.saveNewDrawing(finished))
    const player = await openLesson(env)
    if (interrupted) env.faults.removeFails = (uri) => uri === recordRoot + drawingRecordFileName(fishId)
    await player.drawAgain()
    if (interrupted) assert.deepEqual(player.state.alerts, ['start over'])
    else assert.ok(Date.parse(player.editor.view.session.createdAt) > Date.parse(future), 'Draw again gives the open attempt a distinct creation time')
    player.editor.unmount()

    const reopened = await loadLesson(nativeEnv(home))
    assert.ok(reopened && !reopened.wasSaved)
    assert.ok(Date.parse(reopened.initial.createdAt) > Date.parse(future), 'relaunch gives the new attempt a distinct creation time')
  })
}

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

/** A Draw again that archived the finished picture and could not empty the slot. `stuck` still can't. */
async function interruptedDrawAgain() {
  const { home, env, player } = await finishedFish()
  const slotStuck = (uri: string) => uri.startsWith(recordRoot + drawingRecordFileName(fishId).replace('.json', ''))
  env.faults.removeFails = slotStuck
  await player.drawAgain()
  assert.deepEqual(player.state.alerts, ['start over'])
  const saved = await env.native.previousWorkStorage.loadPreviousWorkSessions()
  assert.equal(saved.length, 2, 'the slot and its archive are both on disk')
  const stuck = nativeEnv(home)
  stuck.faults.removeFails = slotStuck
  return { home, stuck, archiveId: archivesIn(saved)[0].sessionId }
}
async function colorTile(env: Env, sessionId: string) {
  const picture = await openTile(env, sessionId)
  assert.equal(picture?.sessionId, sessionId, 'the tile opens its own picture')
  const coloring = mountEditor(env.library, picture, true)
  coloring.stroke('colored')
  assert.equal(await coloring.view.save(), 'saved')
}

await test('an interrupted Draw again shows one tile, even while the slot still cannot be emptied', async () => {
  const { home, stuck, archiveId } = await interruptedDrawAgain()
  assert.deepEqual((await stuck.galleryDrawings()).map(({ sessionId }) => sessionId), [archiveId], 'while it is stuck')
  assert.deepEqual((await nativeEnv(home).galleryDrawings()).map(({ sessionId }) => sessionId), [archiveId], 'and after')
  await opensBlankAtFirstStep(home, 'after My drawings')
})

await test('coloring the archive of an interrupted Draw again keeps the restart and one archive', async () => {
  for (const gallery of ['loaded', 'stuck', 'not loaded'] as const) {
    const { home, stuck, archiveId } = await interruptedDrawAgain()
    const env = nativeEnv(home)
    if (gallery === 'loaded') await env.galleryDrawings()
    if (gallery === 'stuck') {
      await stuck.galleryDrawings()
      assert.equal(await openTile(stuck, archiveId), null, 'Try again, rather than an edit that would hide the restart')
    }
    await colorTile(env, archiveId)
    await opensBlankAtFirstStep(home, gallery)
    const player = await openLesson(nativeEnv(home))
    await drawToStep(player, fish.steps.length - 1)
    await player.finish()
    await player.drawAgain()
    const pictures = await nativeEnv(home).galleryDrawings()
    assert.equal(pictures.length, 2, `${gallery}: the colored picture and the second attempt`)
    assert.equal(pictures.find(({ sessionId }) => sessionId === archiveId)?.strokes.length, 7, `${gallery}: the color stays`)
    othersUntouched(env, gallery)
  }
})

await test('deleting the archive of an interrupted Draw again leaves the lesson restarted, or changes nothing', async () => {
  const { home, stuck, archiveId } = await interruptedDrawAgain()
  await assert.rejects(stuck.library.deleteDrawing(archiveId))
  assert.ok(await stuck.library.readDrawing(archiveId), 'a Delete that fails keeps the picture')
  const env = nativeEnv(home)
  assert.equal(await env.library.deleteDrawing(archiveId), true)
  await opensBlankAtFirstStep(home, 'archive deleted')
  assert.deepEqual(await nativeEnv(home).galleryDrawings(), [])
  assert.deepEqual(progressOf(env).completedLessonIds, ['simple/cat', fish.id])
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

await test('a restore between a save and its step: the notice shows, and the first Save a copy makes the copy', async () => {
  for (const action of ['next', 'finish'] as const) {
    for (const choice of ['Save a copy', 'Keep drawing'] as const) {
      const label = `${choice} after ${action}`
      const home = device()
      const env = nativeEnv(home)
      const player = await openLesson(env)
      await drawToStep(player, 2)
      const store = env.native.previousWorkStorage
      player.state.between = async () => {
        player.state.between = undefined
        const saved = (await env.library.readDrawing(fishId))!
        await store.queuePreviousWorkWrite(() => store.writeSessionInQueue({ ...saved, strokes: [ink('zzzz')] }))
      }
      await player[action]()
      assert.deepEqual(player.state.alerts, ['changed'], label)
      if (choice === 'Keep drawing') {
        await player.press('Keep drawing')
        assert.equal(player.editor.view.changedElsewhere, true, `${label}: the picture shows the notice`)
        await player.close()
        assert.equal(player.state.left, 0, `${label}: Close offers the copy first`)
        assert.deepEqual(player.state.alerts, ['changed', 'changed'], label)
      }
      const alerts = player.state.dialogs.length
      await player.press('Save a copy')
      assert.equal(player.state.dialogs.length, alerts, `${label}: no second alert`)
      assert.equal(player.state.closed, true, `${label}: the lesson closes`)
      const saved = await nativeEnv(home).galleryDrawings()
      assert.deepEqual(saved.map(strokesOf).sort(), [[1, 2, 3], [4]], `${label}: the marks as a copy, the restored drawing untouched`)
    }
  }
})

await test('an action that became obsolete during a read reads no further and reports revoked', async () => {
  /** Turns false at the first read of `key` or of the slot's record, and counts file lookups after that. */
  function endsAt(env: Env, at: 'progress' | 'slot') {
    const guard = { active: true, after: 0 }
    const get = env.kv.get.bind(env.kv)
    if (at === 'progress') env.kv.get = (key) => { if (key === learningProgressKey) guard.active = false; return get(key) }
    const slot = recordRoot + drawingRecordFileName(fishId)
    const read = env.files.get.bind(env.files)
    if (at === 'slot') env.files.get = (uri) => { if (uri === slot) guard.active = false; return read(uri) }
    env.faults.readGate = () => { if (!guard.active) guard.after += 1; return undefined }
    return guard
  }
  const saving = nativeEnv(device())
  const player = await openLesson(saving)
  await player.draw('a')
  const step = endsAt(saving, 'progress')
  assert.equal(await saving.lessons.saveLessonProgress(fish, 1, false, openDrawingLease(fishId, await saving.library.readDrawing(fishId)), () => step.active), 'revoked')
  assert.equal(step.after, 0, 'a step save stops at once')

  const restarting = (await finishedFish()).env
  const known = openDrawingLease(fishId, await restarting.library.readDrawing(fishId))
  const reset = endsAt(restarting, 'progress')
  assert.equal(await restarting.lessons.restartSavedLesson(fish, known, () => reset.active), 'revoked')
  assert.equal(reset.after, 0, 'Draw again stops at once')

  const replaced = (await finishedFish()).env
  const stale = openDrawingLease(fishId, { ...(await replaced.library.readDrawing(fishId))!, strokes: [ink('zzzz')] })
  const check = endsAt(replaced, 'slot')
  assert.equal(await replaced.lessons.restartSavedLesson(fish, stale, () => check.active), 'revoked', 'a player that left is told nothing else')

  const deleting = nativeEnv(device())
  await drawToStep(await openLesson(deleting), 2)
  const before = { kv: new Map(deleting.kv), files: new Map(deleting.files) }
  const removal = endsAt(deleting, 'progress')
  assert.equal(await deleting.library.deleteDrawing(fishId, () => removal.active), false)
  assert.deepEqual({ kv: new Map(deleting.kv), files: new Map(deleting.files) }, before, 'an obsolete Delete changes nothing')
})

// --- Writes nothing needs, and what a full device is told -------------------------------------------------------------
await test('Delete writes no progress when there is nothing to reset, even on a full device or after Clear all', async () => {
  for (const progress of ['step 0', 'none'] as const) {
    const home = device()
    const env = nativeEnv(home)
    const player = await openLesson(env)
    if (progress === 'step 0') env.kv.set(learningProgressKey, JSON.stringify({ version: 1, completedLessonIds: [], stepByLessonId: { [fish.id]: 0 } }))
    else env.kv.delete(learningProgressKey)
    await player.draw('a')
    const before = env.kv.get(learningProgressKey)
    env.faults.setFails = settings
    assert.equal(await env.library.deleteDrawing(fishId), true, progress)
    assert.equal(env.kv.get(learningProgressKey), before, progress)
    await opensBlankAtFirstStep(home, progress)
  }
  const ahead = nativeEnv(device())
  await (await openLesson(ahead)).next()
  const watched = ahead.kv.get(learningProgressKey)
  ahead.faults.setFails = settings
  assert.equal(await ahead.library.deleteDrawing(fishId), true)
  assert.equal(ahead.kv.get(learningProgressKey), watched, 'no drawing there: the step a child only watched to stays')
  const { home, env } = await finishedFish()
  env.faults.removeFails = (uri) => uri.startsWith(recordRoot)
  const store = env.native.previousWorkStorage
  await assert.rejects(store.queuePreviousWorkWrite(() => store.clearAllSessionsInQueue()))
  const after = nativeEnv(home)
  assert.equal(after.markers().length, 1, 'Clear all is unfinished')
  await after.library.deleteDrawing(fishId)
  assert.deepEqual(after.markers(), [], 'the Delete finished it')
  assert.equal(after.kv.has(learningProgressKey), false, 'no progress comes back')
})

await test('a full device is named in what Learn, My drawings and Delete say', async () => {
  const space = /space on this device/
  const { home } = await faultedFinish()
  const env = nativeEnv(home)
  env.faults.setFails = settings
  const shared = {
    ...lessonPractice, ...env.lessons, ...libraryRecoveryText, ...drawingsModel, readDrawing: env.library.readDrawing, newDrawing, theme: { colors: {}, space: {}, target: {} },
    resolvePicture: () => ({}), sourceForPicture: () => source, lineForSource: () => '', router: {}, leaveLesson() {},
  }
  const lessonText = (status: 'ready' | 'error') => screenText(lessonScreen, ['LoadLesson', 'LessonLoading'], { lesson: fish }, { ...shared, usePictureLine: () => ({ status, xml: '' }) })
  const learn = await lessonText('ready')
  assert.match(learn, /This lesson could not open/)
  assert.match(learn, space, 'Learn')
  assert.doesNotMatch(await lessonText('error'), space, 'a picture that is missing is not about space')
  const tile = await screenText(drawScreen, ['DrawScreen'], {}, {
    ...shared, useLocalSearchParams: () => ({ id: 'fish', sessionId: fishId }), usePictureLine: () => ({ status: 'error' }),
  })
  assert.match(tile, /This drawing couldn’t open/)
  assert.match(tile, space, 'My drawings')
  // A drawing that isn't there (deleted, or a stale link) is not about space.
  const gone = nativeEnv(device())
  const missing = await screenText(drawScreen, ['DrawScreen'], {}, {
    ...shared, ...gone.lessons, readDrawing: gone.library.readDrawing,
    useLocalSearchParams: () => ({ id: 'fish', sessionId: 'session-that-was-deleted' }), usePictureLine: () => ({ status: 'error' }),
  })
  assert.match(missing, /This drawing couldn’t open/)
  assert.doesNotMatch(missing, space, 'a deleted drawing is not about space')

  const full = nativeEnv(device())
  const player = await openLesson(full)
  await drawToStep(player, 2)
  full.faults.setFails = settings
  const dialogs: Dialog[] = []
  // My drawings' Copy and Delete run through drawingMenuChange; the screen supplies the words of a failure.
  const failed = evaluate<(threw: boolean) => void>('', menuFailedText(), {
    ...libraryRecoveryText, Alert: { alert: (title: string, message: string) => { dialogs.push({ title, message, buttons: [] }) } },
  })
  const menu = createDrawingMenuChange({ setBusy() {}, setClosing() {}, failed })
  await menu.change(() => full.library.deleteDrawing(fishId))
  assert.equal(dialogs.length, 1)
  assert.match(dialogs[0].message, space, 'Delete')
  await player.next()
  assert.match(player.state.dialogs.at(-1)!.message, space, 'Next')
})

await test('a lesson storage function named InQueue never waits on a queue', async () => {
  const file = parse('learn/lessonStorage.ts')
  walk(file, (node) => {
    if (!ts.isFunctionDeclaration(node) || !node.name?.text.endsWith('InQueue')) return
    const { text } = node.name
    walk(node, (inner) => { if (ts.isCallExpression(inner)) assert.doesNotMatch(inner.expression.getText(), /(^|\.)queue/, text) })
  })
})

await test('Clear all or leaving during any read of a progress save stops its write', async () => {
  for (let at = 1; ; at += 1) {
    const env = nativeEnv(device())
    const player = await openLesson(env)
    await player.draw('a')
    const lease = openDrawingLease(fishId, await env.library.readDrawing(fishId))
    let reads = 0
    let active = true
    env.faults.readGate = () => { reads += 1; if (reads === at) active = false; return undefined }
    const before = progressOf(env)
    const status = await withinTurns(env.lessons.saveLessonProgress(fish, 1, false, lease, () => active), 'save')
    if (reads < at) { assert.equal(status, 'current'); assert.ok(at > 3, 'several awaited reads were covered'); break }
    assert.equal(status, 'revoked', `read ${at}`)
    assert.deepEqual(progressOf(env), before, `read ${at}`)
  }
})

await test('#205 nit: Draw again after a one-off Recently Deleted read failure says try again instead of storage advice', async () => {
  const { home } = await finishedFish()
  // Delete a previous archive so Recently Deleted holds a file whose read can fail once.
  const prep = nativeEnv(home)
  const oldDrawing = (await prep.library.readDrawing(fishId))!
  const deletedArchive = { ...oldDrawing, sessionId: lessonPractice.lessonArchiveId(oldDrawing), strokes: [ink('old')], updatedAt: '2026-01-02T00:00:00.000Z' }
  assert.equal(await prep.library.saveDrawing(deletedArchive, openDrawingLease(deletedArchive.sessionId, null)), 'saved')
  assert.equal(await prep.library.deleteDrawing(deletedArchive.sessionId), true)
  const keptFile = [...home.files.keys()].find((uri) => uri.includes('recently-deleted-'))!
  assert.ok(keptFile)

  // One-off read failure on the Recently Deleted file during Draw again -> "Try again." (no storage-space advice).
  const env = nativeEnv(home)
  const player = await openLesson(env)
  let failedOnce = false
  env.faults.readFails = (uri) => uri === keptFile && !failedOnce
  await player.drawAgain()
  const retryDialog = player.state.dialogs.at(-1)!
  assert.equal(retryDialog.title, 'Couldn’t start over')
  assert.equal(retryDialog.message, 'Your drawing is still here. Try again.')
  assert.doesNotMatch(retryDialog.message, /space/i, 'no storage-space advice on a one-off read failure')
  // Trying again once the read succeeds works cleanly.
  failedOnce = true
  await player.drawAgain()
  assert.deepEqual([player.state.phase, player.state.step], ['lesson', 0])

  // A non-read failure (e.g. settings write failure) still shows the storage-space advice.
  const writeFail = await finishedFish()
  writeFail.env.faults.setFails = (key) => key === learningProgressKey
  await writeFail.player.drawAgain()
  const spaceDialog = writeFail.player.state.dialogs.at(-1)!
  assert.equal(spaceDialog.title, 'Couldn’t start over')
  assert.match(spaceDialog.message, /space/i, 'storage-space advice kept for non-read failures')
})

if (failed.length) {
  console.error(`Lesson resume: ${failed.length} failed, ${passed.length} passed\n- ${failed.join('\n- ')}`)
  process.exit(1)
}
console.log(`Lesson resume: ${passed.length} cases passed\n- ${passed.join('\n- ')}`)
