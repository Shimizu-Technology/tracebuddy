// A child can draw while a lesson step plays (#101). The real lessonCue model, the lesson player's own actions and
// layout effect (from LessonScreen's source) and the real useLessonSpeech run in Node with a fake clock and a stubbed
// expo-speech. Strokes start and end in the order the canvas sends them: start on finger down, end on lift.
// Synthetic data only. No device render, no real speech timing.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import ts from 'typescript'
import { drawingLessonById, drawingLessonIndex } from '../shared/lessons/drawingLessons'
import type { DrawingLesson } from '../shared/lessons/drawingLessons'
import { lessonGeometryLoaders } from '../shared/lessons/lesson-geometry.generated'
import type { PracticeStroke } from '../mobile/practiceStorageModel'
import { createLessonCue, demoTimeline, finishGraceMs, stillHoldMs } from '../mobile/src/features/learn/lessonCue'
import type { LessonCue } from '../mobile/src/features/learn/lessonCue'
import { createFakeTimers, createHookRuntime, loadHookModule, ticks } from './paper-hook-harness'
import { mountCanvas } from './native-canvas-harness'
import { blank, settle } from './native-draw-save-fixtures'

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

// Fish first: the real Fish geometry.
const fishMetadata = drawingLessonById('simple/fish')!
const fish = { ...fishMetadata, ...lessonGeometryLoaders[fishMetadata.id]!() } as DrawingLesson

// --- The lesson player's own code ---------------------------------------------------------------------------------
const screenText = readFileSync(new URL('../mobile/src/features/learn/LessonScreen.tsx', import.meta.url), 'utf8')
const screen = ts.createSourceFile('LessonScreen.tsx', screenText, ts.ScriptTarget.ES2023, true, ts.ScriptKind.TSX)
function walk(node: ts.Node, visit: (node: ts.Node) => void) { visit(node); ts.forEachChild(node, (child) => walk(child, visit)) }
function functionNamed(name: string) {
  let found: ts.FunctionDeclaration | undefined
  walk(screen, (node) => { if (ts.isFunctionDeclaration(node) && node.name?.text === name) found = node })
  assert.ok(found, `LessonScreen keeps ${name} as a named function`)
  return found.getText()
}
/** `const name = …` from LessonScreen, for a value or an effect event declared inline. */
function variableNamed(name: string) {
  let found: ts.VariableDeclaration | undefined
  walk(screen, (node) => { if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name) found = node })
  assert.ok(found?.initializer, `LessonScreen declares ${name}`)
  return `const ${name} = ${found.initializer.getText()}`
}
/** The props LessonScreen passes to DrawingCanvas, as written there. */
function canvasProp(name: string) {
  let found: string | undefined
  walk(screen, (node) => {
    if (!ts.isJsxSelfClosingElement(node) || node.tagName.getText() !== 'DrawingCanvas') return
    for (const property of node.attributes.properties) {
      if (ts.isJsxAttribute(property) && property.name.getText() === name && property.initializer && ts.isJsxExpression(property.initializer)) {
        found = property.initializer.expression?.getText()
      }
    }
  })
  assert.ok(found, `LessonScreen passes ${name} to DrawingCanvas`)
  return found
}
function showEffect() {
  let found: string | undefined
  walk(screen, (node) => {
    if (ts.isCallExpression(node) && node.expression.getText() === 'useLayoutEffect' && node.arguments[0]?.getText().includes('cue.show(')) {
      found = node.arguments[0].getText()
    }
  })
  assert.ok(found, 'LessonScreen shows each step visit through the cue in a layout effect')
  return found
}
function evaluate<T>(declarations: string, result: string, bindings: Record<string, unknown>): T {
  const { outputText } = ts.transpileModule(`${declarations}\nreturn (${result})`, {
    fileName: 'screen.tsx', compilerOptions: { target: ts.ScriptTarget.ES2023, jsx: ts.JsxEmit.React },
  })
  const names = Object.keys(bindings)
  return new Function(...names, outputText)(...names.map((name) => bindings[name])) as T
}

// --- A stubbed expo-speech behind the real useLessonSpeech ---------------------------------------------------------
function speechModule(options: { voice?: boolean } = {}) {
  const spoken: string[] = []
  let stops = 0
  const Speech = {
    stop: async () => { stops += 1 },
    // No voice on the device: expo-speech fails quietly. The lesson never waits for it.
    speak: (line: string) => { if (options.voice !== false) spoken.push(line) },
  }
  const runtime = createHookRuntime()
  const appState = { currentState: 'active', addEventListener: () => ({ remove() {} }) }
  const { useLessonSpeech } = loadHookModule<typeof import('../mobile/src/features/learn/useLessonSpeech')>('mobile/src/features/learn/useLessonSpeech.ts', {
    'expo-router/react-navigation': { useIsFocused: () => true },
    'expo-speech': Speech,
    react: runtime.React,
    'react-native': { AppState: appState },
  })
  return {
    spoken, get stops() { return stops }, appState,
    hook: (enabled: boolean) => runtime.render(useLessonSpeech, enabled),
    unmount: () => runtime.unmount(),
  }
}

/**
 * The lesson player with its real addStroke, replayStep, goTo, finish and show effect. `render` runs the layout effect
 * the way React does after the step, replay, still or sound state changes; derived values follow LessonScreen.
 */
function player(lesson: DrawingLesson, options: { muted?: boolean; still?: boolean; voice?: boolean } = {}) {
  const timers = createFakeTimers()
  const cue: LessonCue = createLessonCue(timers)
  const speech = speechModule({ voice: options.voice })
  const state = {
    step: 0, replay: 0, phase: 'lesson' as 'lesson' | 'finish', muted: Boolean(options.muted), still: Boolean(options.still),
    /** A save the test holds open, so an action is still running. */
    saving: undefined as Promise<void> | undefined,
  }
  const mutedWrites: boolean[] = []
  const backgroundSaves: number[] = []
  const strokes: PracticeStroke[] = []
  const running = { current: false }
  const mounted = { current: true }
  const effect = showEffect()
  const render = () => {
    const { speakAutomatically } = speech.hook(!state.muted)
    const timeline = demoTimeline(lesson.steps[state.step])
    evaluate<() => void>(`const run = ${effect}`, 'run', {
      phase: state.phase, cue, cueKey: `${state.step}-${state.replay}`, step: state.step, say: lesson.steps[state.step].say,
      demoStill: state.still || !timeline.stroke, muted: state.muted, timeline, speakAutomatically,
    })()
  }
  // `step` is read when the action runs, as the render it came from would have it.
  type Actions = {
    addStroke: (stroke: PracticeStroke) => void; replayStep: () => void; goTo: (step: number) => void; finish: () => void
    listen: () => void; toggleStill: () => void; toggleMute: () => void
    handleAppActivity: (active: boolean, wasActive: boolean) => void
    canvas: { onStrokeStart: () => void; onStrokeCancel: () => void; onStroke: (stroke: PracticeStroke) => void }
  }
  const bound = () => evaluate<Actions>(
    [...['addStroke', 'replayStep', 'listen', 'toggleStill', 'toggleMute', 'transact', 'obsoleteProgress', 'goTo', 'finish'].map(functionNamed),
      variableNamed('handleAppActivity')].join('\n'),
    `{ addStroke, replayStep, listen, toggleStill, toggleMute, goTo, finish, handleAppActivity, canvas: {
      onStrokeStart: ${canvasProp('onStrokeStart')}, onStrokeCancel: ${canvasProp('onStrokeCancel')}, onStroke: ${canvasProp('onStroke')} } }`, {
      cue, lesson, running, mounted, step: state.step, say: lesson.steps[state.step].say, muted: state.muted,
      speak: speech.hook(!state.muted).speak, useEffectEvent: <T,>(run: T) => run,
      saveInBackground: async () => { backgroundSaves.push(state.step) },
      setStillChosen: (update: (value: boolean) => boolean) => { state.still = update(state.still) },
      setMuted: (value: boolean) => { state.muted = value },
      saveLessonMuted: async (value: boolean) => { mutedWrites.push(value) }, Alert: { alert() {} },
      change: (update: (value: { strokes: PracticeStroke[] }) => { strokes: PracticeStroke[] }) => {
        const next = update({ strokes: [...strokes] })
        strokes.splice(0, strokes.length, ...next.strokes)
      },
      stop: speech.hook(!state.muted).stop, setBusy() {}, release() {},
      saveLatest: async () => { await state.saving; return 'saved' }, withLease: (write: (lease: unknown) => Promise<unknown>) => write({}),
      lessonProgressGuard: () => () => true, saveLessonProgress: async () => 'current',
      setReplay: (update: (value: number) => number) => { state.replay = update(state.replay) },
      setStep: (step: number) => { state.step = step },
      setPhase: (phase: 'lesson' | 'finish') => { state.phase = phase },
      alertSaveFailure() { throw new Error('no save fails here') }, alertChangedElsewhere() {}, leaveLesson() {},
    })
  render()
  const ink = (label: string): PracticeStroke => ({ path: `M ${label}`, color: '#000', width: 9, opacity: 1, mode: 'draw' })
  return {
    cue, timers, speech, state, strokes, mutedWrites, backgroundSaves,
    /** The screen's own handlers, bound to the latest render. */
    get actions() { return bound() },
    get view() { return cue.view() },
    /** Let the stubbed speech's async stop settle so a requested line is spoken. */
    speechSettled: () => ticks(),
    render,
    /** Finger down on the canvas, as DrawingCanvas sends it. */
    fingerDown: () => cue.strokeStarted(),
    /** Finger up: the canvas commits the stroke to the screen's addStroke. */
    lift: (label: string) => bound().addStroke(ink(label)),
    replay: () => { bound().replayStep(); render() },
    /** The app goes to the background (or returns), through the screen's own AppState handler. */
    appActivity: (active: boolean, wasActive: boolean) => { bound().handleAppActivity(active, wasActive); render() },
    toggleMute: () => { bound().toggleMute(); render() },
    toggleStill: () => { bound().toggleStill(); render() },
    async goTo(step: number) { bound().goTo(step); await ticks(); render() },
    async finish() { bound().finish(); await ticks(); render() },
    owners: () => strokes.map((stroke) => [stroke.path.slice(2), stroke.lessonStep]),
  }
}

// --- What the lesson shows ---------------------------------------------------------------------------------------
await test('the canvas takes ink from the first touch: no read-only demonstration and no extra start tap', () => {
  const canvasUse = /<DrawingCanvas\b[^]*?<\/>\} \/>/.exec(screenText)?.[0]
  assert.ok(canvasUse, 'LessonScreen renders a DrawingCanvas')
  assert.doesNotMatch(canvasUse, /readOnly/, 'the lesson canvas is never read-only')
  assert.match(canvasUse, /onFinish=\{\(\) => cue\.demoFinished\(demo\)\}/, 'a demonstration finish names the demonstration it ends')
  assert.doesNotMatch(screenText, /Your turn/, 'no Your turn tap before drawing')
  // How the canvas's starts, cancels and commits reach the cue is tested through the real DrawingCanvas below.
})

await test('Replay, Skip, Trace, Copy, the still example and sound stay available, with no score', () => {
  for (const label of ['"Replay"', '"Trace"', '"Copy"', "'Skip'", "'Next'", "'Finish'", 'Listen', 'Show a still example',
    'Show the moving example', 'Turn read-aloud off', 'Turn read-aloud on']) {
    assert.ok(screenText.includes(label), `the lesson offers ${label}`)
  }
  assert.doesNotMatch(screenText, /score|stars? earned|try again to pass/i, 'no score')
  assert.match(screenText, /const still = reduceMotion \|\| stillChosen/, 'Reduce Motion always shows the still example')
})

await test('each demonstration is one short stroke, under 1.5 s, for every lesson step', () => {
  let steps = 0
  for (const metadata of drawingLessonIndex) {
    const geometry = lessonGeometryLoaders[metadata.id]!()
    for (const step of geometry.steps) {
      const { stroke, end } = demoTimeline(step)
      if (!stroke) continue
      steps += 1
      assert.deepEqual(stroke.d, step.strokes[0].d, `${metadata.id}: the demonstration draws the step's first stroke`)
      assert.ok(stroke.start + stroke.duration <= 1900 && end <= 2000, `${metadata.id}: brief (${end} ms)`)
      assert.ok(stroke.duration <= 1400, `${metadata.id}: one short stroke`)
    }
  }
  assert.ok(steps > 100, 'every lesson was checked')
  assert.equal(demoTimeline(fish.steps[0]).stroke?.duration, 1400, 'the long Fish body line is sped up, not cut')
})

// --- Timing and ownership -----------------------------------------------------------------------------------------
await test('a stroke that starts mid-demonstration counts once, on its starting step, and the cue keeps playing', async () => {
  const lesson = player(fish)
  await lesson.speechSettled()
  assert.deepEqual(lesson.speech.spoken, [fish.steps[0].say], 'the cue speaks once as the step opens')
  assert.equal(lesson.view.playing, true, 'the demonstration is playing')
  lesson.timers.advance(300) // Mid-stroke for the pencil.
  lesson.fingerDown()
  assert.equal(lesson.view.playing, false, 'the demonstration yields to the child at first contact')
  const stopsBefore = lesson.speech.stops
  lesson.timers.advance(5000)
  lesson.lift('first')
  await lesson.speechSettled()
  assert.deepEqual(lesson.owners(), [['first', 0]], 'one stroke on step 0')
  assert.equal(lesson.speech.stops, stopsBefore, 'drawing does not cut the spoken cue')
  assert.deepEqual(lesson.speech.spoken, [fish.steps[0].say], 'nor speak it again')
  assert.equal(lesson.view.playing, false, 'and nothing brings the demonstration back')
  assert.equal(lesson.timers.pending(), 0)
})

await test('a stroke spanning a step change belongs to the step it started on', async () => {
  const lesson = player(fish)
  lesson.fingerDown() // Step 0 is showing.
  await lesson.goTo(1) // Another finger taps Skip before this one lifts.
  assert.equal(lesson.state.step, 1)
  lesson.lift('across')
  lesson.fingerDown()
  lesson.lift('next')
  assert.deepEqual(lesson.owners(), [['across', 0], ['next', 1]])
  // Back to step 0 mid-stroke: the stroke that started on step 1 stays on step 1.
  lesson.fingerDown()
  await lesson.goTo(0)
  lesson.lift('back')
  assert.deepEqual(lesson.owners(), [['across', 0], ['next', 1], ['back', 1]])
})

await test('late or duplicate cue callbacks cannot advance a step or restart the demonstration or speech', async () => {
  const lesson = player(fish)
  await lesson.speechSettled()
  const first = lesson.view.demo!
  await lesson.goTo(1)
  await lesson.speechSettled()
  assert.deepEqual(lesson.speech.spoken, [fish.steps[0].say, fish.steps[1].say])
  const second = lesson.view.demo!
  // Step 0's demonstration finishes late, after Skip.
  lesson.cue.demoFinished(first)
  assert.equal(lesson.view.playing, true, 'an old finish does not end the step 1 demonstration')
  assert.equal(lesson.view.step, 1)
  assert.equal(lesson.state.step, 1, 'and never moves the lesson')
  lesson.cue.demoFinished(second)
  lesson.cue.demoFinished(second) // Duplicate.
  assert.equal(lesson.view.playing, false)
  // The same visit rendered again (focus, sound or orientation change) is not a new visit.
  lesson.render()
  lesson.render()
  await lesson.speechSettled()
  assert.equal(lesson.view.playing, false, 'a re-render does not replay the demonstration')
  assert.deepEqual(lesson.speech.spoken, [fish.steps[0].say, fish.steps[1].say], 'nor speak again')
  // The fallback clock of a demonstration already ended or replaced has nothing left to do.
  lesson.timers.advance(10_000)
  assert.equal(lesson.view.playing, false)
  assert.equal(lesson.state.step, 1)
  // Backgrounding ends the demonstration; returning does not revive it.
  await lesson.goTo(2)
  assert.equal(lesson.view.playing, true)
  lesson.appActivity(false, true)
  assert.equal(lesson.view.playing, false, 'leaving the foreground ends the demonstration')
  assert.deepEqual(lesson.backgroundSaves, [2], 'leaving the foreground saves')
  lesson.appActivity(true, false)
  lesson.timers.advance(10_000)
  assert.equal(lesson.view.playing, false, 'nothing revives a demonstration the app left')
  await lesson.speechSettled()
  assert.equal(lesson.speech.spoken.length, 3)
})

await test('a moving demonstration yields by itself, even when its finish never arrives', () => {
  const lesson = player(fish)
  const { end } = demoTimeline(fish.steps[0])
  lesson.timers.advance(end + finishGraceMs - 1)
  assert.equal(lesson.view.playing, true)
  lesson.timers.advance(1)
  assert.equal(lesson.view.playing, false, 'the clock ends it')
})

await test('Replay during a stroke replays the step; the stroke still counts once on that step', async () => {
  const lesson = player(fish)
  await lesson.goTo(2)
  await lesson.speechSettled()
  lesson.fingerDown()
  lesson.replay()
  await lesson.speechSettled()
  assert.equal(lesson.view.playing, true, 'Replay shows the demonstration again')
  assert.deepEqual(lesson.speech.spoken.slice(-2), [fish.steps[2].say, fish.steps[2].say], 'and says the cue again, as asked')
  lesson.lift('during replay')
  assert.deepEqual(lesson.owners(), [['during replay', 2]])
  assert.equal(lesson.view.playing, true, 'a stroke from before the Replay does not end the new demonstration')
  lesson.fingerDown()
  assert.equal(lesson.view.playing, false, 'a new stroke does')
  lesson.lift('after')
  assert.deepEqual(lesson.owners(), [['during replay', 2], ['after', 2]])
})

await test('Skip during a stroke moves on once; the stroke stays on its step and the next cue speaks once', async () => {
  const lesson = player(fish)
  await lesson.speechSettled()
  lesson.fingerDown()
  await lesson.goTo(1)
  await lesson.goTo(2) // Skip twice while the first finger is still down.
  lesson.lift('long')
  await lesson.speechSettled()
  assert.deepEqual(lesson.owners(), [['long', 0]])
  assert.deepEqual(lesson.speech.spoken, [fish.steps[0].say, fish.steps[1].say, fish.steps[2].say])
  assert.equal(lesson.view.step, 2)
  // Finish while a stroke is down: it belongs to the last step it started on, and nothing plays after Finish.
  await lesson.goTo(fish.steps.length - 1)
  lesson.fingerDown()
  await lesson.finish()
  lesson.lift('finishing')
  assert.equal(lesson.state.phase, 'finish')
  assert.equal(lesson.view.playing, false)
  assert.deepEqual(lesson.owners().at(-1), ['finishing', fish.steps.length - 1])
})

await test('sound off: no cue is spoken, turning sound on later does not replay it, and drawing works the same', async () => {
  const lesson = player(fish, { muted: true })
  await lesson.speechSettled()
  assert.deepEqual(lesson.speech.spoken, [], 'sound off speaks nothing')
  assert.equal(lesson.view.playing, true, 'the demonstration still plays')
  lesson.fingerDown()
  lesson.lift('quiet')
  lesson.toggleMute()
  assert.equal(lesson.state.muted, false)
  assert.deepEqual(lesson.mutedWrites, [false], 'the sound setting is saved')
  await lesson.speechSettled()
  assert.deepEqual(lesson.speech.spoken, [], 'turning sound on does not revive the cue for this visit')
  await lesson.goTo(1)
  await lesson.speechSettled()
  assert.deepEqual(lesson.speech.spoken, [fish.steps[1].say], 'the next step speaks')
  assert.deepEqual(lesson.owners(), [['quiet', 0]])
})

await test('the still example with sound off: shown at once, yields after a short hold or at first touch, no speech', async () => {
  const lesson = player(fish, { muted: true, still: true })
  await lesson.speechSettled()
  assert.match(lesson.view.demo!, /\/still$/, 'the still example shows')
  assert.equal(lesson.view.playing, true)
  lesson.timers.advance(stillHoldMs - 1)
  assert.equal(lesson.view.playing, true)
  lesson.timers.advance(1)
  assert.equal(lesson.view.playing, false, 'the still example yields by itself')
  await lesson.goTo(1)
  lesson.fingerDown()
  assert.equal(lesson.view.playing, false, 'or at the first touch')
  lesson.lift('still')
  assert.deepEqual(lesson.owners(), [['still', 1]])
  assert.deepEqual(lesson.speech.spoken, [])
  // Switching between still and moving on the same step shows that example without speaking again.
  lesson.state.muted = false
  lesson.state.still = false
  lesson.render()
  await lesson.speechSettled()
  assert.match(lesson.view.demo!, /\/moving$/)
  assert.equal(lesson.view.playing, true)
  assert.deepEqual(lesson.speech.spoken, [], 'changing the example is not a new cue')
})

await test('a missing voice leaves the pictures and steps usable', async () => {
  const lesson = player(fish, { voice: false })
  await lesson.speechSettled()
  assert.equal(lesson.view.playing, true)
  lesson.fingerDown()
  lesson.lift('silent')
  await lesson.goTo(1)
  lesson.timers.advance(10_000)
  assert.equal(lesson.view.playing, false)
  assert.deepEqual(lesson.owners(), [['silent', 0]])
  assert.equal(lesson.state.step, 1)
})

await test('cue speech asks the speech module only while sound is on, in the foreground', async () => {
  const speech = speechModule()
  const quiet = speech.hook(false)
  assert.equal(quiet.speakAutomatically('Draw'), false)
  const loud = speech.hook(true)
  speech.appState.currentState = 'background'
  assert.equal(loud.speakAutomatically('Draw'), false, 'no cue in the background')
  speech.appState.currentState = 'active'
  assert.equal(loud.speakAutomatically('Draw'), true)
  await ticks()
  assert.deepEqual(speech.spoken, ['Draw'])
})

// --- Through the real DrawingCanvas -------------------------------------------------------------------------------
/**
 * The player with the real DrawingCanvas, wired with the props LessonScreen passes it. The canvas's starts, cancels
 * and commits reach the cue on the JS queue, as on device.
 */
function canvasPlayer(lesson: DrawingLesson, options: { muted?: boolean } = {}) {
  const game = player(lesson, options)
  const session = blank()
  const pad = mountCanvas(session, {
    fill: true,
    onStrokeStart: () => game.actions.canvas.onStrokeStart(),
    onStrokeCancel: () => game.actions.canvas.onStrokeCancel(),
    onStroke: (stroke) => game.actions.canvas.onStroke(stroke),
  })
  return {
    game, pad,
    owners: () => game.strokes.map((stroke) => [stroke.kind === 'fill' ? 'fill' : 'ink', stroke.lessonStep]),
    async useFill() { pad.setSession({ ...session, brushToolId: 'fill' }); await settle() },
    async tap(x = 150, y = 150) { pad.down({ id: 90, x, y }); pad.up({ id: 90, x, y }); await settle() },
  }
}

await test('canvas: a stroke drawn during the demonstration counts once, on its step, and ends the demonstration', async () => {
  const { game, pad, owners } = canvasPlayer(fish)
  game.timers.advance(300)
  assert.equal(game.view.playing, true)
  pad.down({ id: 1, x: 40, y: 40 })
  await settle()
  assert.equal(game.view.playing, false, 'the first touch ends the demonstration')
  pad.move({ id: 1, x: 80, y: 60 })
  pad.up({ id: 1, x: 120, y: 80 })
  await settle()
  assert.deepEqual(owners(), [['ink', 0]])
})

await test('canvas: a stroke a staggered pinch withdraws leaves no owner behind for the next fill', async () => {
  const { game, pad, owners, useFill, tap } = canvasPlayer(fish)
  pad.down({ id: 1, x: 40, y: 40 }) // Step 0 is showing.
  pad.move({ id: 1, x: 60, y: 50 })
  await settle()
  await game.goTo(1)
  // The second finger lands later: a pinch, which withdraws the stroke.
  pad.touchesDown({ allTouches: [{ id: 1, x: 60, y: 50 }, { id: 2, x: 200, y: 200 }], changedTouches: [{ id: 2, x: 200, y: 200 }] })
  pad.touchesUp({ allTouches: [{ id: 1, x: 60, y: 50 }, { id: 2, x: 200, y: 200 }], changedTouches: [{ id: 1, x: 60, y: 50 }, { id: 2, x: 200, y: 200 }] })
  await settle()
  assert.deepEqual(owners(), [], 'the withdrawn stroke is not kept')
  await useFill()
  await tap()
  assert.deepEqual(owners(), [['fill', 1]], 'a fill on step 1 belongs to step 1, not to the withdrawn step 0 stroke')
})

await test('canvas: a palm under the Pencil, or a system cancel, withdraws a stroke without leaving an owner', async () => {
  const { game, pad, owners, useFill, tap } = canvasPlayer(fish)
  // A palm lands on step 0, then the Pencil: the palm's stroke is discarded and the Pencil's stroke starts.
  pad.down({ id: 1, x: 200, y: 200, pointerType: 0 })
  await settle()
  pad.touchesDown({
    allTouches: [{ id: 1, x: 200, y: 200, pointerType: 0 }, { id: 2, x: 40, y: 40, pointerType: 1 }],
    changedTouches: [{ id: 2, x: 40, y: 40, pointerType: 1 }], pointerType: 1,
  })
  pad.touchesMove({ allTouches: [{ id: 1, x: 200, y: 200, pointerType: 0 }, { id: 2, x: 90, y: 70, pointerType: 1 }], pointerType: 1 })
  pad.touchesUp({ allTouches: [{ id: 2, x: 90, y: 70, pointerType: 1 }], changedTouches: [{ id: 2, x: 90, y: 70, pointerType: 1 }], pointerType: 1 })
  pad.touchesUp({ allTouches: [{ id: 1, x: 200, y: 200, pointerType: 0 }], changedTouches: [{ id: 1, x: 200, y: 200, pointerType: 0 }] })
  await settle()
  assert.deepEqual(owners(), [['ink', 0]], 'only the Pencil stroke counts')
  // A finger stroke on step 1 that the system cancels (a call, Control Center).
  await game.goTo(1)
  pad.down({ id: 3, x: 40, y: 40 })
  await settle()
  pad.cancel()
  await settle()
  await game.goTo(2)
  await useFill()
  await tap()
  assert.deepEqual(owners(), [['ink', 0], ['fill', 2]], 'the fill on step 2 is not given to the cancelled step 1 stroke')
})

await test('canvas: hold() or the busy canvas mid-stroke commits that stroke once, on the step it started on', async () => {
  const { game, pad, owners, useFill, tap } = canvasPlayer(fish)
  pad.down({ id: 1, x: 40, y: 40 })
  pad.move({ id: 1, x: 80, y: 60 })
  await settle()
  await pad.handle.hold() // Draw it again holds the canvas first.
  await game.goTo(1)
  pad.up({ id: 1, x: 120, y: 80 }) // The lift after the hold adds nothing.
  await settle()
  assert.deepEqual(owners(), [['ink', 0]])
  pad.handle.release()
  // Skip turns the canvas off while it saves: the stroke under the finger is committed on its own step.
  pad.down({ id: 2, x: 40, y: 40 })
  pad.move({ id: 2, x: 80, y: 60 })
  await settle()
  pad.setDisabled(true)
  await settle()
  pad.render()
  await game.goTo(2)
  pad.setDisabled(false)
  await settle()
  await useFill()
  await tap()
  assert.deepEqual(owners(), [['ink', 0], ['ink', 1], ['fill', 2]])
})

await test('Replay, Listen and the still example do nothing while Skip or Finish is still saving', async () => {
  const lesson = player(fish)
  await lesson.speechSettled()
  let save!: () => void
  lesson.state.saving = new Promise<void>((resolve) => { save = resolve })
  lesson.actions.goTo(1) // Skip: saving.
  lesson.replay()
  lesson.actions.listen()
  lesson.toggleStill()
  await lesson.speechSettled()
  assert.equal(lesson.state.replay, 0, 'Replay does not replay the step being left')
  assert.equal(lesson.state.still, false, 'nor does switching the example')
  assert.deepEqual(lesson.speech.spoken, [fish.steps[0].say], 'and the step being left is not said again')
  save()
  await ticks()
  lesson.render()
  await lesson.speechSettled()
  assert.equal(lesson.state.step, 1)
  assert.deepEqual(lesson.speech.spoken, [fish.steps[0].say, fish.steps[1].say], 'the next step speaks once')
  lesson.state.saving = undefined
  lesson.replay()
  await lesson.speechSettled()
  assert.deepEqual(lesson.speech.spoken.at(-1), fish.steps[1].say, 'Replay works again once the action ended')
  assert.equal(lesson.view.visit, '1-2')
})

await test('switching from the still to the moving example never shows the still demonstration as moving', async () => {
  const lesson = player(fish, { still: true })
  const cueView = lesson.view
  assert.match(cueView.demo!, /\/still$/)
  // The render after the switch, before its layout effect has shown the moving example.
  const demo = evaluate<string | undefined>(variableNamed('demo'), 'demo', {
    phase: 'lesson', cueView, cueKey: '0-0', demoStill: false,
  })
  assert.equal(demo, undefined, 'no WatchArt is drawn for the still demonstration')
  lesson.toggleStill()
  assert.equal(evaluate<string | undefined>(variableNamed('demo'), 'demo', {
    phase: 'lesson', cueView: lesson.view, cueKey: '0-0', demoStill: false,
  }), '0-0/moving', 'the moving example shows once the cue plays it')
})

await test('turning read-aloud off through the screen stops the cue and keeps it off', async () => {
  const lesson = player(fish)
  lesson.toggleMute()
  await lesson.speechSettled()
  assert.equal(lesson.state.muted, true)
  assert.deepEqual(lesson.mutedWrites, [true])
  assert.deepEqual(lesson.speech.spoken, [], 'the pending cue is stopped before it speaks')
  await lesson.goTo(1)
  await lesson.speechSettled()
  assert.deepEqual(lesson.speech.spoken, [], 'and the next step stays quiet')
})

await test('the lesson leaving with a cue pending says nothing after it is gone', async () => {
  const speech = speechModule()
  const { speak } = speech.hook(true)
  speak('Draw a big oval')
  speech.unmount()
  await ticks()
  assert.deepEqual(speech.spoken, [])
  assert.ok(speech.stops >= 2, 'unmounting stops the speech module')
})

// The acceptance scenario: a beginner opens the Fish lesson, starts before the cue finishes, replays, then draws the
// next stroke. One complete first stroke lands on step 1 of the lesson with no extra start tap.
await test('acceptance: start early, Replay, draw the next stroke', async () => {
  const lesson = player(fish)
  await lesson.speechSettled()
  lesson.timers.advance(100)
  lesson.fingerDown()
  lesson.timers.advance(1200)
  lesson.lift('body')
  lesson.replay()
  lesson.timers.advance(4000)
  lesson.fingerDown()
  lesson.lift('second')
  await lesson.goTo(1)
  lesson.fingerDown()
  lesson.lift('tail')
  assert.deepEqual(lesson.owners(), [['body', 0], ['second', 0], ['tail', 1]])
  assert.equal(lesson.strokes.filter((stroke) => stroke.path === 'M body').length, 1, 'the first stroke appears once')
})

console.log(`lesson cue: ${passed.length} passed, ${failed.length} failed`)
for (const name of passed) console.log(`  ok  ${name}`)
for (const failure of failed) console.error(`  FAIL ${failure}`)
if (failed.length) process.exit(1)
