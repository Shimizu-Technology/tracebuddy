// Clearing one lesson step is a single undoable edit with Redo (#102).
// Exercises the pure step history model, the real useDrawSession hook, real LessonScreen actions and controls,
// real DrawingCanvas + lessonCue, real storage/attempts/relaunch, save failures, and Nunito layout at 390 px and
// 1280 px in both orientations across Dynamic Type scales. Synthetic data only; no device render.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import ts from 'typescript'

import { drawingLessonById } from '../shared/lessons/drawingLessons'
import type { DrawingLesson } from '../shared/lessons/drawingLessons'
import { lessonGeometryLoaders } from '../shared/lessons/lesson-geometry.generated'
import type { PracticeStroke, SavedPracticeSession } from '../mobile/practiceStorageModel'
import { newDrawing } from '../mobile/src/data/drawingSession'
import { parseLessonProgress } from '../mobile/src/data/lessonAttempts'
import * as libraryRecoveryText from '../mobile/src/data/libraryRecoveryText'
import { learningProgressKey } from '../mobile/src/data/storageKeys'
import { editorSurface } from '../mobile/src/features/draw/canvasFeedback'
import type { CanvasHandle } from '../mobile/src/features/draw/DrawingCanvas'
import {
  canRedoLessonStep,
  canUndoLessonStep,
  clearLessonStepStrokes,
  emptyLessonEditHistory,
  hasLessonStepStrokes,
  lessonStepRedoKind,
  lessonStepUndoKind,
  recordLessonStrokeEdit,
  redoLessonStepEdit,
  undoLessonStepEdit,
} from '../mobile/src/features/draw/drawingHistory'
import * as drawingHistory from '../mobile/src/features/draw/drawingHistory'
import { createLessonCue, demoTimeline } from '../mobile/src/features/learn/lessonCue'
import * as lessonPractice from '../mobile/src/features/learn/lessonPractice'
import { theme } from '../mobile/src/ui/theme'
import { mountCanvas } from './native-canvas-harness'
import { blank, createDisk, ink, mountEditor, openLibrary, settle } from './native-draw-save-fixtures'
import { layout, targets } from './native-layout-harness'
import { nativeEnv } from './native-storage-fakes'
import { createFakeTimers, createHookRuntime, loadHookModule, stubbedModules } from './paper-hook-harness'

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

function loadLessonData(id: string): DrawingLesson {
  const metadata = drawingLessonById(id)!
  assert.ok(metadata, `lesson ${id} exists`)
  return { ...metadata, ...lessonGeometryLoaders[metadata.id]!() }
}

const fish = loadLessonData('simple/fish')
const cat = loadLessonData('simple/cat')
const lessonSourceFor = (lesson: DrawingLesson) =>
  ({ kind: 'drawing', drawingId: `tb2-${lesson.level}-${lesson.pictureId}`, drawingName: lesson.title, drawingTheme: 'Lesson' }) as const

// --- Real LessonScreen source & helpers -----------------------------------------------------------------------------
const screenText = readFileSync(new URL('../mobile/src/features/learn/LessonScreen.tsx', import.meta.url), 'utf8')
const screenAst = ts.createSourceFile('LessonScreen.tsx', screenText, ts.ScriptTarget.ES2023, true, ts.ScriptKind.TSX)
function walk(node: ts.Node, visit: (node: ts.Node) => void) { visit(node); ts.forEachChild(node, (child) => walk(child, visit)) }
function functionNamed(name: string) {
  let found: ts.FunctionDeclaration | undefined
  walk(screenAst, (node) => { if (ts.isFunctionDeclaration(node) && node.name?.text === name) found = node })
  assert.ok(found, `LessonScreen keeps ${name} as a named function`)
  return found.getText()
}
function evaluate<T>(declarations: string, result: string, bindings: Record<string, unknown>): T {
  const { outputText } = ts.transpileModule(`${declarations}\nreturn (${result})`, {
    fileName: 'LessonScreen.tsx', compilerOptions: { target: ts.ScriptTarget.ES2023, jsx: ts.JsxEmit.React },
  })
  const names = Object.keys(bindings).filter((name) => name !== 'default')
  return new Function(...names, outputText)(...names.map((name) => bindings[name])) as T
}

const playerDeclarations = [
  'addStroke', 'transact', 'saveCopyAndClose', 'leave', 'retrySave', 'obsoleteProgress',
  'goTo', 'finish', 'drawAgain', 'replayStep', 'clearStep', 'undoStep', 'redoStep',
].map(functionNamed).join('\n')

await test('the lesson finish shows where the drawing is saved with the reef on and off', () => {
  type Element = { type: string; props: { children?: unknown; label?: string; reduceMotion?: boolean } }
  const react = { createElement: (type: string, props: object, ...children: unknown[]) => ({ type, props: { ...props, children } }) }
  const session = newDrawing(lessonSourceFor(fish))
  const props = { lesson: fish, session, reduceMotion: true, busy: false, color() {}, again() {}, more() {} }
  for (const reefEnabled of [false, true]) {
    const Finish = evaluate<(args: typeof props) => Element>(functionNamed('LessonFinish'), 'LessonFinish', {
      React: react, theme, reefEnabled, styles: {}, useWindowDimensions: () => ({ width: 390, height: 844 }),
      ScrollView: 'ScrollView', View: 'View', Text: 'Text', Button: 'Button', Animated: { View: 'Animated.View' },
      Icon: 'Icon', SparkleIcon: 'SparkleIcon', PracticeInk: 'PracticeInk', LessonArt: 'LessonArt', SendToReefButton: 'SendToReefButton',
    })
    const tree = Finish(props).props.children as Element[]
    const savedIndex = tree.findIndex(({ type, props }) =>
      type === 'Text' && (props.children as unknown[]).includes('Saved to My drawings'))
    assert.ok(savedIndex >= 0, 'the finish names the save destination')
    const sendButtons = tree.map(({ props: { children } }) => Array.isArray(children)
      ? children.find((action: Element | false) => action && action.type === 'SendToReefButton')
      : undefined)
    const sendIndex = sendButtons.findIndex(Boolean)
    const send = sendButtons[sendIndex]
    assert.equal(sendIndex >= 0, reefEnabled)
    if (send) {
      assert.ok(savedIndex < sendIndex, 'the save confirmation comes before the reef offer')
      assert.equal(send.props.reduceMotion, true, 'the reef action uses the lesson finish’s motion setting')
    }
  }
})

type Dialog = { title: string; message: string; buttons: { text: string; onPress?: () => void }[] }
function loadSaveFeedback(dialogs: Dialog[], announced: string[]) {
  return loadHookModule<typeof import('../mobile/src/features/draw/saveFeedback')>('mobile/src/features/draw/saveFeedback.ts', {
    'react-native': {
      Alert: { alert: (title: string, message: string, buttons: Dialog['buttons'] = []) => { dialogs.push({ title, message, buttons }) } },
      AccessibilityInfo: { announceForAccessibility: (line: string) => { announced.push(line) } },
    },
    '../../data/libraryRecoveryText': libraryRecoveryText,
  })
}

const turns = async (until: () => boolean) => {
  for (let i = 0; i < 2000 && !until(); i += 1) await new Promise<void>((resolve) => setImmediate(resolve))
  assert.ok(until(), 'the action settles')
}

type Device = { kv: Map<string, string>; files: Map<string, string> }
type Env = ReturnType<typeof nativeEnv>

function initialDevice(): Device {
  return {
    files: new Map(),
    kv: new Map([[learningProgressKey, JSON.stringify({
      version: 1,
      completedLessonIds: ['simple/butterfly'],
      stepByLessonId: { 'simple/butterfly': 3, 'simple/duck': 2 },
    })]]),
  }
}

const readProgress = (env: Pick<Env, 'kv'>) => parseLessonProgress(env.kv.get(learningProgressKey) ?? null)

function strokeFor(label: string, lessonStep?: number): PracticeStroke {
  return { ...ink(label), ...(lessonStep === undefined ? {} : { lessonStep }) }
}

/**
 * Full lesson session over in-memory files + settings, running the real LessonScreen actions, real useDrawSession,
 * real DrawingCanvas and real lessonCue with fake timers.
 */
async function openLessonSession(env: Env, lesson: DrawingLesson) {
  const { drawing, progress } = await env.lessons.readLessonAttempt(lesson)
  const resumed = lessonPractice.lessonResume(progress, lesson, drawing)
  const initial: SavedPracticeSession = drawing ?? {
    ...newDrawing(lessonSourceFor(lesson)),
    sessionId: lessonPractice.lessonSessionId(lesson),
    title: lesson.title,
  }
  const canvasRef: { current: CanvasHandle | null } = { current: null }
  const editor = mountEditor(env.library, initial, Boolean(drawing), canvasRef)
  const timers = createFakeTimers()
  const cue = createLessonCue(timers)
  const spoken: string[] = []
  const state = {
    step: resumed.step,
    replay: 0,
    phase: resumed.finished ? 'finish' as const : 'lesson' as const,
    dialogs: [] as Dialog[],
    announced: [] as string[],
    left: 0,
    closed: false,
  }
  const running = { current: false }
  const mounted = { current: true }
  const feedback = loadSaveFeedback(state.dialogs, state.announced)

  const syncCue = () => {
    if (state.phase !== 'lesson') { cue.suspend(); return }
    const timeline = demoTimeline(lesson.steps[state.step])
    cue.show({
      visit: `${state.step}-${state.replay}`,
      step: state.step,
      say: lesson.steps[state.step].say,
      still: !timeline.stroke,
      sound: true,
      demoMs: timeline.end,
      speak: (line: string) => { spoken.push(line); return true },
    })
  }

  const actions = () => evaluate<{
    addStroke: (stroke: PracticeStroke) => void
    goTo: (next: number) => void
    finish: () => void
    drawAgain: () => void
    replayStep: () => void
    clearStep: () => void
    undoStep: () => void
    redoStep: () => void
    retrySave: () => void
    leave: (action: unknown) => void
  }>(playerDeclarations, '{ addStroke, goTo, finish, drawAgain, replayStep, clearStep, undoStep, redoStep, retrySave, leave }', {
    ...feedback,
    ...env.lessons,
    ...editor.view,
    cue,
    lesson,
    step: state.step,
    running,
    mounted,
    canvas: canvasRef,
    navigation: { dispatch: () => { state.left += 1 } },
    stop() {},
    setBusy() {},
    setRoom() {},
    setReplay: (update: (value: number) => number) => { state.replay = update(state.replay) },
    setStep: (next: number) => { state.step = next },
    setPhase: (phase: 'lesson' | 'finish') => { state.phase = phase },
    leaveLesson: () => { state.closed = true },
  })

  const pad = mountCanvas(editor.view.session, {
    onStrokeStart: () => cue.strokeStarted(),
    onStrokeCancel: () => cue.strokeCancelled(),
    onStroke: (stroke) => { actions().addStroke(stroke); editor.render() },
  })
  canvasRef.current = pad.handle
  syncCue()

  const settled = async () => {
    await turns(() => !running.current)
    editor.render()
    pad.setSession(editor.view.session)
    syncCue()
  }

  return {
    state,
    editor,
    cue,
    timers,
    spoken,
    pad,
    get session() { return editor.render().session },
    get history() { return editor.render().lessonHistory },
    get canUndo() { return canUndoLessonStep(this.session.strokes, state.step, this.history) },
    get canRedo() { return canRedoLessonStep(state.step, this.history) },
    get hasStepStrokes() { return hasLessonStepStrokes(this.session.strokes, state.step) },
    get undoKind() { return lessonStepUndoKind(this.session.strokes, state.step, this.history) },
    get redoKind() { return lessonStepRedoKind(state.step, this.history) },
    async drawViaCue(label: string) {
      cue.strokeStarted()
      actions().addStroke(ink(label))
      editor.render()
      pad.setSession(editor.view.session)
    },
    async drawOnCanvas(points = 3) {
      pad.draw(points)
      await settle()
      editor.render()
      pad.setSession(editor.view.session)
    },
    replay() {
      actions().replayStep()
      syncCue()
    },
    async goTo(next: number) { actions().goTo(next); await settled() },
    async finish() { actions().finish(); await settled() },
    async drawAgain() { actions().drawAgain(); await settled() },
    async clearStep() { actions().clearStep(); await settled() },
    async undoStep() { actions().undoStep(); await settled() },
    async redoStep() { actions().redoStep(); await settled() },
    async retrySave() { actions().retrySave(); await settled() },
    async leave() { actions().leave({ type: 'GO_BACK' }); await settled() },
    async flushAutosave() {
      editor.timers.advance(120)
      await settle()
      editor.render()
    },
    async pressDialog(label: string) {
      const button = state.dialogs.at(-1)?.buttons.find((item) => item.text === label)
      assert.ok(button, `alert offers ${label}`)
      button.onPress?.()
      await settled()
    },
    unmount() {
      cue.dispose()
      editor.unmount()
    },
  }
}

// --- 1. Pure step-scoped undo/redo/clear model ----------------------------------------------------------------------
await test('pure step history: clear one step, one Undo restores exact order, Redo clears again, edit discards Redo', () => {
  const s0 = strokeFor('s0', 0)
  const s1 = strokeFor('s1', 1)
  const s2a = strokeFor('s2a', 2)
  const s1b = strokeFor('s1b', 1)
  const s2b = strokeFor('s2b', 2)
  const plain = strokeFor('plain')
  let strokes: PracticeStroke[] = [s0, s1, s2a, s1b, s2b, plain]
  let history = emptyLessonEditHistory
  history = recordLessonStrokeEdit(history, 2)
  history = recordLessonStrokeEdit(history, 2)

  // Clear step 2 removes only step 2's strokes, preserving exact order of other steps and unstepped strokes.
  const cleared = clearLessonStepStrokes(strokes, 2, history)
  assert.equal(cleared.changed, true)
  assert.deepEqual(cleared.strokes, [s0, s1, s1b, plain])
  assert.equal(hasLessonStepStrokes(cleared.strokes, 2), false)
  assert.equal(canUndoLessonStep(cleared.strokes, 2, cleared.history), true)
  assert.equal(lessonStepUndoKind(cleared.strokes, 2, cleared.history), 'clear')
  assert.equal(canRedoLessonStep(2, cleared.history), false)

  // Clearing an already-empty step is a no-op.
  const clearedAgain = clearLessonStepStrokes(cleared.strokes, 2, cleared.history)
  assert.equal(clearedAgain.changed, false)
  assert.equal(clearedAgain.history, cleared.history)

  // One Undo restores every cleared stroke in its original order relative to surviving strokes.
  const undone = undoLessonStepEdit(cleared.strokes, 2, cleared.history)
  assert.equal(undone.changed, true)
  assert.deepEqual(undone.strokes, strokes)
  assert.equal(canRedoLessonStep(2, undone.history), true)
  assert.equal(lessonStepRedoKind(2, undone.history), 'clear')

  // Redo clears step 2 again.
  const redone = redoLessonStepEdit(undone.strokes, 2, undone.history)
  assert.equal(redone.changed, true)
  assert.deepEqual(redone.strokes, [s0, s1, s1b, plain])
  assert.equal(canRedoLessonStep(2, redone.history), false)
  assert.equal(lessonStepUndoKind(redone.strokes, 2, redone.history), 'clear')

  // Undo, then draw a new stroke on step 2: Redo is discarded and cannot be revived.
  const back = undoLessonStepEdit(redone.strokes, 2, redone.history)
  assert.deepEqual(back.strokes, strokes)
  const s2c = strokeFor('s2c', 2)
  strokes = [...back.strokes, s2c]
  history = recordLessonStrokeEdit(back.history, 2)
  assert.equal(canRedoLessonStep(2, history), false)
  assert.equal(redoLessonStepEdit(strokes, 2, history).changed, false)

  // Undo after Clear + new stroke removes the new stroke first, then a second Undo restores the Clear.
  const cleared2 = clearLessonStepStrokes(strokes, 2, history)
  const s2d = strokeFor('s2d', 2)
  const afterNew = [...cleared2.strokes, s2d]
  const historyAfterNew = recordLessonStrokeEdit(cleared2.history, 2)
  const undoNew = undoLessonStepEdit(afterNew, 2, historyAfterNew)
  assert.deepEqual(undoNew.strokes, [s0, s1, s1b, plain], 'first Undo removes the new stroke')
  assert.equal(lessonStepUndoKind(undoNew.strokes, 2, undoNew.history), 'clear')
  const undoClear = undoLessonStepEdit(undoNew.strokes, 2, undoNew.history)
  assert.deepEqual(undoClear.strokes, strokes, 'second Undo restores the cleared strokes')
  const redoClear = redoLessonStepEdit(undoClear.strokes, 2, undoClear.history)
  assert.deepEqual(redoClear.strokes, [s0, s1, s1b, plain], 'first Redo re-applies the Clear')
  const redoNew = redoLessonStepEdit(redoClear.strokes, 2, redoClear.history)
  assert.deepEqual(redoNew.strokes, afterNew, 'second Redo restores the new stroke')
})

await test('pure step history: cross-step Clear/Undo/Redo keeps original stroke order and Redo stays per step', () => {
  const a0 = strokeFor('A0', 0)
  const b0 = strokeFor('B0', 1)
  const a1 = strokeFor('A1', 0)
  const b1 = strokeFor('B1', 1)
  const initial: PracticeStroke[] = [a0, b0, a1, b1]

  // Canonical #177 case: [A0(s0), B0(s1), A1(s0), B1(s1)] -> Clear s0, Clear s1, Undo s0, Undo s1.
  const c0 = clearLessonStepStrokes(initial, 0, emptyLessonEditHistory)
  assert.deepEqual(c0.strokes, [b0, b1])
  const c1 = clearLessonStepStrokes(c0.strokes, 1, c0.history)
  assert.deepEqual(c1.strokes, [])
  const u0 = undoLessonStepEdit(c1.strokes, 0, c1.history)
  assert.deepEqual(u0.strokes, [a0, a1])
  const u1 = undoLessonStepEdit(u0.strokes, 1, u0.history)
  assert.deepEqual(u1.strokes, initial, 'Undo s0 then Undo s1 preserves [A0, B0, A1, B1]')

  // Reverse undo order (Undo s1 then Undo s0) also preserves original order.
  const u1First = undoLessonStepEdit(c1.strokes, 1, c1.history)
  assert.deepEqual(u1First.strokes, [b0, b1])
  const u0Second = undoLessonStepEdit(u1First.strokes, 0, u1First.history)
  assert.deepEqual(u0Second.strokes, initial, 'Undo s1 then Undo s0 preserves [A0, B0, A1, B1]')

  // Single-stroke Undo + cross-step Clear + Redo + Undo also keeps relative order.
  const singleUndo = undoLessonStepEdit(initial, 0, emptyLessonEditHistory)
  assert.deepEqual(singleUndo.strokes, [a0, b0, b1])
  const clearOther = clearLessonStepStrokes(singleUndo.strokes, 1, singleUndo.history)
  assert.deepEqual(clearOther.strokes, [a0])
  const singleRedo = redoLessonStepEdit(clearOther.strokes, 0, clearOther.history)
  assert.deepEqual(singleRedo.strokes, [a0, a1])
  const restoreOther = undoLessonStepEdit(singleRedo.strokes, 1, singleRedo.history)
  assert.deepEqual(restoreOther.strokes, initial, 'Redo s0 then Undo s1 preserves [A0, B0, A1, B1]')

  // Redo stays per step (Leon decision): editing step 0 does not discard step 1's Redo.
  const a2 = strokeFor('A2', 0)
  const editedS0 = [...u1.strokes, a2]
  const afterS0Edit = drawingHistory.syncLessonHistoryAfterChange(u1.strokes, editedS0, u1.history)
  assert.equal(canRedoLessonStep(0, afterS0Edit), false, 'editing step 0 discards step 0 Redo')
  assert.equal(canRedoLessonStep(1, afterS0Edit), true, 'editing step 0 keeps step 1 Redo')
  const redoneS1 = redoLessonStepEdit(editedS0, 1, afterS0Edit)
  assert.deepEqual(redoneS1.strokes, [a0, a1, a2], 'step 1 Redo clears only step 1 and keeps step 0 work')
})

// --- 2. Full end-to-end on Fish and Cat, including replay, relaunch at each point, attempts & completion history ----
for (const lesson of [fish, cat]) {
  await test(`${lesson.title}: clear, undo, redo, edit-discards-redo with relaunch at every point, replay strokes, and intact attempt/history`, async () => {
    const home = initialDevice()
    // Finish the lesson once and tap Draw again so we have a real active attempt ID, an ended attempt,
    // an archive, and completion history for both this lesson and another lesson.
    {
      const env = nativeEnv(home)
      const first = await openLessonSession(env, lesson)
      for (let i = 0; i < lesson.steps.length; i += 1) {
        await first.drawViaCue(`init-${i}`)
        if (i < lesson.steps.length - 1) await first.goTo(i + 1)
      }
      await first.finish()
      assert.equal(first.state.phase, 'finish')
      await first.drawAgain()
      assert.equal(first.state.step, 0)
      first.unmount()
    }

    const env = nativeEnv(home)
    const player = await openLessonSession(env, lesson)
    const lessonId = lessonPractice.lessonSessionId(lesson)

    // Draw on step 0 and step 1, advancing to step 2 (display: Step 3).
    await player.drawViaCue('step0-a')
    await player.goTo(1)
    await player.drawViaCue('step1-a')
    await player.goTo(2)
    assert.equal(player.state.step, 2)

    // Capture a stale demo handle from step 2 before replay to verify old completions cannot move steps or restart speech.
    const demoBeforeReplay = player.cue.view().demo!
    const spokenCountAtStep2 = player.spoken.length

    // Draw during cue replay (#154): start a stroke while step 2's cue plays, replay mid-stroke, lift, then draw a second stroke.
    player.cue.strokeStarted()
    player.replay()
    assert.equal(player.spoken.length, spokenCountAtStep2 + 1, 'Replay speaks step 2 once')
    // Lift the stroke started during step 2 before Replay; it belongs to step 2.
    player.pad.down({ id: 7, x: 50, y: 50 })
    player.pad.move({ id: 7, x: 110, y: 90 })
    player.pad.up({ id: 7, x: 110, y: 90 })
    await settle()
    player.editor.render()
    await player.drawViaCue('step2-replay-b')
    await player.flushAutosave()

    const baselineProgress = readProgress(env)
    const baselineAttemptId = baselineProgress.lessonAttempts?.byLessonId[lesson.id]?.active.id
    assert.ok(baselineAttemptId?.startsWith('attempt-'), 'active attempt has its own Draw again ID')
    assert.equal(baselineProgress.stepByLessonId[lesson.id], 2)
    assert.deepEqual(baselineProgress.completedLessonIds, ['simple/butterfly', lesson.id])
    const baselineDrawing = (await env.library.readDrawing(lessonId))!
    const baselineInMemoryStrokes = [...player.session.strokes]
    const baselineStep2Strokes = baselineDrawing.strokes.filter((stroke) => stroke.lessonStep === 2)
    assert.equal(baselineStep2Strokes.length, 2, 'two strokes drawn on step 2 (including during replay)')
    const baselineEarlierStrokes = baselineDrawing.strokes.filter((stroke) => stroke.lessonStep !== 2)
    assert.equal(baselineEarlierStrokes.length, 2, 'earlier steps 0 and 1 have their strokes')

    const assertInvariants = (label: string, currentEnv: Env) => {
      const progress = readProgress(currentEnv)
      assert.equal(progress.lessonAttempts?.byLessonId[lesson.id]?.active.id, baselineAttemptId, `${label}: attempt ID unchanged`)
      assert.equal(progress.stepByLessonId[lesson.id], 2, `${label}: step index unchanged`)
      assert.deepEqual(progress.completedLessonIds, ['simple/butterfly', lesson.id], `${label}: completedLessonIds unchanged`)
      assert.equal(progress.stepByLessonId['simple/butterfly'], 3, `${label}: other lesson untouched`)
      assert.equal(progress.stepByLessonId['simple/duck'], 2, `${label}: other lesson untouched`)
    }

    // 1) CLEAR STEP 3
    const timeBeforeClear = player.session.updatedAt
    const spokenBeforeClear = player.spoken.length
    await player.clearStep()
    assert.equal(player.session.strokes.filter((stroke) => stroke.lessonStep === 2).length, 0, 'step 2 cleared')
    assert.deepEqual(player.session.strokes, baselineEarlierStrokes, 'earlier steps untouched')
    assert.equal(player.session.createdAt, baselineDrawing.createdAt, 'same attempt createdAt')
    assert.ok(Date.parse(player.session.updatedAt) > Date.parse(timeBeforeClear), 'Clear moves updatedAt forward')
    assert.equal(player.hasStepStrokes, false)
    assert.equal(player.canUndo, true, 'Undo stays enabled right after Clear')
    assert.equal(player.undoKind, 'clear')
    assert.equal(player.canRedo, false)
    // Stale cue completion after Clear cannot advance step or restart speech.
    player.cue.demoFinished(demoBeforeReplay)
    assert.equal(player.state.step, 2)
    assert.equal(player.spoken.length, spokenBeforeClear)
    await player.flushAutosave()
    assertInvariants('after clear', env)

    // Relaunch after Clear: keeps step 2 cleared, earlier steps intact, resume step 2, empty Redo/Undo for step 2.
    {
      const relaunched = nativeEnv(home)
      const reopened = await openLessonSession(relaunched, lesson)
      assert.equal(reopened.state.step, 2, 'relaunch after clear resumes step 2')
      assert.deepEqual(reopened.session.strokes, baselineEarlierStrokes)
      assert.equal(reopened.canUndo, false, 'relaunch starts without session-only clear undo')
      assert.equal(reopened.canRedo, false)
      assertInvariants('relaunch after clear', relaunched)
      reopened.unmount()
    }

    // 2) ONE UNDO brings back all step 3 strokes identically
    const timeBeforeUndo = player.session.updatedAt
    await player.undoStep()
    assert.deepEqual(player.session.strokes, baselineInMemoryStrokes, 'one Undo restores all step 2 strokes exactly')
    assert.ok(Date.parse(player.session.updatedAt) > Date.parse(timeBeforeUndo), 'Undo moves updatedAt forward')
    assert.equal(player.hasStepStrokes, true)
    assert.equal(player.canUndo, true)
    assert.equal(player.undoKind, 'stroke')
    assert.equal(player.canRedo, true)
    assert.equal(player.redoKind, 'clear')
    assert.equal(player.spoken.length, spokenBeforeClear, 'Undo never restarts speech')
    await player.flushAutosave()
    assertInvariants('after undo', env)

    // Relaunch after Undo: keeps restored strokes, resume step 2, empty Redo (never revives the canceled Clear!).
    {
      const relaunched = nativeEnv(home)
      const reopened = await openLessonSession(relaunched, lesson)
      assert.equal(reopened.state.step, 2, 'relaunch after undo resumes step 2')
      assert.deepEqual(reopened.session.strokes, baselineDrawing.strokes)
      assert.equal(reopened.canRedo, false, 'relaunch never revives the canceled Clear in Redo')
      assertInvariants('relaunch after undo', relaunched)
      reopened.unmount()
    }

    // 3) REDO clears step 3 again
    const timeBeforeRedo = player.session.updatedAt
    await player.redoStep()
    assert.deepEqual(player.session.strokes, baselineEarlierStrokes, 'Redo clears step 2 again')
    assert.ok(Date.parse(player.session.updatedAt) > Date.parse(timeBeforeRedo), 'Redo moves updatedAt forward')
    assert.equal(player.canUndo, true)
    assert.equal(player.undoKind, 'clear')
    assert.equal(player.canRedo, false)
    assert.equal(player.spoken.length, spokenBeforeClear, 'Redo never restarts speech')
    await player.flushAutosave()
    assertInvariants('after redo', env)

    // Relaunch after Redo: keeps step 2 cleared, earlier steps intact, resume step 2.
    {
      const relaunched = nativeEnv(home)
      const reopened = await openLessonSession(relaunched, lesson)
      assert.equal(reopened.state.step, 2, 'relaunch after redo resumes step 2')
      assert.deepEqual(reopened.session.strokes, baselineEarlierStrokes)
      assert.equal(reopened.canRedo, false)
      assertInvariants('relaunch after redo', relaunched)
      reopened.unmount()
    }

    // 4) UNDO again, then EDIT discards Redo
    await player.undoStep()
    assert.equal(player.canRedo, true)
    await player.drawViaCue('step2-new')
    assert.equal(player.canRedo, false, 'drawing after Undo discards Redo')
    const timeAfterEdit = player.session.updatedAt
    await player.redoStep()
    assert.equal(player.session.updatedAt, timeAfterEdit, 'discarded Redo is a no-op and never changes updatedAt')
    assert.equal(player.session.strokes.filter((stroke) => stroke.lessonStep === 2).length, 3)
    await player.flushAutosave()
    assertInvariants('after edit discards redo', env)

    // Relaunch after edit-discards-redo: all 3 step 2 strokes + earlier steps persist, Redo stays empty.
    {
      const relaunched = nativeEnv(home)
      const reopened = await openLessonSession(relaunched, lesson)
      assert.equal(reopened.state.step, 2)
      assert.equal(reopened.session.strokes.filter((stroke) => stroke.lessonStep === 2).length, 3)
      assert.deepEqual(reopened.session.strokes.filter((stroke) => stroke.lessonStep !== 2), baselineEarlierStrokes)
      assert.equal(reopened.canRedo, false)
      assertInvariants('relaunch after edit', relaunched)
      reopened.unmount()
    }

    // Undoing now removes only the new stroke, never reviving the discarded Clear.
    await player.undoStep()
    assert.deepEqual(player.session.strokes, baselineInMemoryStrokes)
    assert.equal(player.redoKind, 'stroke')

    player.unmount()
  })
}

// --- 3. Stroke ownership during replay/step change, mid-stroke hold, and canceled strokes ---------------------------
await test('strokes starting during replay or spanning steps stay on their starting step; canceled strokes never enter history', async () => {
  const home = initialDevice()
  const env = nativeEnv(home)
  const player = await openLessonSession(env, fish)

  // Finger goes down on step 0, then Next moves to step 1 before the finger lifts -> stroke belongs to step 0.
  player.pad.down({ id: 10, x: 40, y: 40 })
  player.pad.move({ id: 10, x: 90, y: 80 })
  await settle()
  await player.goTo(1)
  player.pad.up({ id: 10, x: 90, y: 80 })
  await settle()
  player.editor.render()
  assert.equal(player.session.strokes.length, 1)
  assert.equal(player.session.strokes[0].lessonStep, 0, 'stroke belongs to step 0 where it started')

  // Pinch cancels a canvas stroke on step 1 -> must not add a stroke or enter history.
  player.pad.down({ id: 1, x: 40, y: 40 })
  player.pad.move({ id: 1, x: 80, y: 80 })
  player.pad.touchesDown({
    allTouches: [{ id: 1, x: 80, y: 80 }, { id: 2, x: 200, y: 200 }],
    changedTouches: [{ id: 2, x: 200, y: 200 }],
  })
  player.pad.touchesUp({
    allTouches: [{ id: 1, x: 80, y: 80 }, { id: 2, x: 200, y: 200 }],
    changedTouches: [{ id: 1, x: 80, y: 80 }, { id: 2, x: 200, y: 200 }],
  })
  await settle()
  player.editor.render()
  assert.equal(player.session.strokes.length, 1, 'canceled stroke leaves no mark')
  assert.equal(player.canUndo, false, 'canceled stroke never enters Undo on step 1')
  assert.equal(player.canRedo, false, 'canceled stroke never enters Redo on step 1')

  // Replay step 1, draw a stroke during replay, then clear step 1 while a second stroke is still under the finger.
  player.replay()
  await player.drawOnCanvas(3)
  assert.equal(player.session.strokes.filter((s) => s.lessonStep === 1).length, 1)
  player.pad.down({ id: 3, x: 60, y: 60 })
  player.pad.move({ id: 3, x: 140, y: 120 })
  await settle()
  // Clear step holds the canvas, committing the in-progress stroke first and clearing both step 1 strokes together,
  // while leaving the step 0 stroke untouched!
  await player.clearStep()
  player.pad.up({ id: 3, x: 140, y: 120 })
  await settle()
  assert.equal(player.session.strokes.filter((s) => s.lessonStep === 1).length, 0, 'both step 1 strokes cleared as one edit')
  assert.equal(player.session.strokes.filter((s) => s.lessonStep === 0).length, 1, 'step 0 stroke untouched by step 1 Clear')
  await player.undoStep()
  assert.equal(player.session.strokes.filter((s) => s.lessonStep === 1).length, 2, 'one Undo restores both strokes including the one flushed on hold')
  assert.equal(player.canRedo, true)

  // Start drawing a new stroke right as Redo is tapped: hold commits the new stroke first and discards Redo.
  player.pad.down({ id: 4, x: 70, y: 70 })
  player.pad.move({ id: 4, x: 130, y: 110 })
  await settle()
  await player.redoStep()
  player.pad.up({ id: 4, x: 130, y: 110 })
  await settle()
  assert.equal(player.session.strokes.filter((s) => s.lessonStep === 1).length, 3, 'in-progress edit flushed before Redo and discarded the Redo')
  assert.equal(player.canRedo, false)

  // Go back to step 0: clearing step 0 removes only step 0's stroke and Undo restores it, leaving step 1 intact.
  await player.goTo(0)
  await player.clearStep()
  assert.equal(player.session.strokes.filter((s) => s.lessonStep === 0).length, 0)
  assert.equal(player.session.strokes.filter((s) => s.lessonStep === 1).length, 3)
  await player.undoStep()
  assert.equal(player.session.strokes.filter((s) => s.lessonStep === 0).length, 1)

  player.unmount()
})

// --- 4. Edit time moves forward even from a future timestamp --------------------------------------------------------
await test('Clear step, Undo and Redo always move updatedAt forward (nextEditTime), even from a future saved time', () => {
  const t0 = '2099-01-01T00:00:00.000Z'
  const { library } = openLibrary(createDisk().io)
  const initial: SavedPracticeSession = {
    ...blank(),
    sessionId: lessonPractice.lessonSessionId(fish),
    updatedAt: t0,
    strokes: [strokeFor('a', 0), strokeFor('bb', 2), strokeFor('ccc', 2)],
  }
  const editor = mountEditor(library, initial, true)

  // No-op Redo and no-op Clear on empty step 1 leave updatedAt untouched.
  editor.view.redoLessonStep(2)
  assert.equal(editor.render().session.updatedAt, t0, 'no-op Redo does not advance updatedAt')
  editor.view.clearLessonStep(1)
  assert.equal(editor.render().session.updatedAt, t0, 'no-op Clear does not advance updatedAt')

  editor.view.clearLessonStep(2)
  const afterClear = editor.render().session
  assert.equal(afterClear.strokes.length, 1)
  assert.ok(Date.parse(afterClear.updatedAt) > Date.parse(t0), 'Clear advances updatedAt past future timestamp')

  editor.view.undoLessonStep(2)
  const afterUndo = editor.render().session
  assert.equal(afterUndo.strokes.length, 3)
  assert.ok(Date.parse(afterUndo.updatedAt) > Date.parse(afterClear.updatedAt), 'Undo advances updatedAt past Clear')

  editor.view.redoLessonStep(2)
  const afterRedo = editor.render().session
  assert.equal(afterRedo.strokes.length, 1)
  assert.ok(Date.parse(afterRedo.updatedAt) > Date.parse(afterUndo.updatedAt), 'Redo advances updatedAt past Undo')

  editor.unmount()
})

// --- 5. Save failure after Clear or Undo: marks stay on screen with one Try again; Back/reopen keeps last saved -----
await test('save failure after Clear or Undo keeps marks on screen with one retry; Back/reopen keeps last saved', async () => {
  const home = initialDevice()
  const env = nativeEnv(home)
  const player = await openLessonSession(env, fish)

  await player.drawViaCue('step0')
  await player.goTo(1)
  await player.drawViaCue('step1-a')
  await player.drawViaCue('step1-b')
  await player.flushAutosave()
  const savedBeforeFault = (await env.library.readDrawing(lessonPractice.lessonSessionId(fish)))!
  assert.equal(savedBeforeFault.strokes.length, 3)

  // Storage starts failing. Clear step 2 (index 1) -> autosave fails -> marks stay as cleared with one retry action.
  env.faults.writeFails = () => true
  await player.clearStep()
  await player.flushAutosave()
  assert.equal(player.editor.render().saveFailed, true, 'save failure after Clear sets saveFailed')
  assert.equal(player.session.strokes.length, 1, 'cleared screen state stays')
  assert.equal(editorSurface({
    busy: false,
    deleted: player.editor.render().deleted,
    changedElsewhere: player.editor.render().changedElsewhere,
    saveFailed: player.editor.render().saveFailed,
  }).action?.kind, 'retry', 'offers one Save again action on canvas')

  // Undo while storage is still failing -> restored marks stay on screen, still with one retry action.
  await player.undoStep()
  await player.flushAutosave()
  assert.equal(player.editor.render().saveFailed, true, 'save failure after Undo keeps saveFailed')
  assert.equal(player.session.strokes.length, 3, 'restored marks stay on screen')

  // Clear again while failing, then try to leave -> alert offers one Try again, lesson stays open.
  await player.clearStep()
  await player.leave()
  assert.equal(player.state.left, 0, 'failed leave stays on lesson')
  assert.equal(player.state.dialogs.at(-1)?.title, 'Couldn’t save yet')
  assert.deepEqual(player.state.dialogs.at(-1)?.buttons.map(({ text }) => text), ['Keep drawing', 'Try again'])

  // Before recovery, reopening on a fresh instance keeps the drawing as it was last saved on disk.
  {
    const fresh = nativeEnv(home)
    const reopened = await openLessonSession(fresh, fish)
    assert.deepEqual(reopened.session.strokes, savedBeforeFault.strokes, 'reopen keeps last saved drawing')
    assert.equal(reopened.state.step, 1)
    reopened.unmount()
  }

  // Storage recovers: tapping Save again commits the current on-screen state and clears saveFailed.
  env.faults.writeFails = undefined
  await player.retrySave()
  assert.equal(player.editor.render().saveFailed, false, 'retrySave clears saveFailed')
  assert.equal(player.state.announced.at(-1), 'Drawing saved')
  const savedAfterRetry = (await env.library.readDrawing(lessonPractice.lessonSessionId(fish)))!
  assert.equal(savedAfterRetry.strokes.length, 1, 'disk matches the cleared step after retry')

  player.unmount()
})

// --- 6. Clearing step 0 leaves no empty gallery tile; Draw again clears step history --------------------------------
await test('clearing step 0 leaves no empty gallery tile, and Draw again never revives previous attempt history', async () => {
  const home = initialDevice()
  const env = nativeEnv(home)
  const player = await openLessonSession(env, fish)
  await player.drawViaCue('only-a')
  await player.drawViaCue('only-b')
  await player.flushAutosave()
  assert.equal((await env.galleryDrawings()).length, 1)

  await player.clearStep()
  await player.flushAutosave()
  assert.equal((await env.galleryDrawings()).length, 0, 'cleared empty lesson leaves no empty tile in My drawings')
  await player.undoStep()
  await player.flushAutosave()
  assert.equal((await env.galleryDrawings()).length, 1, 'Undo brings the drawing back to My drawings')

  // Finish and tap Draw again -> history is cleared, Undo/Redo on fresh attempt cannot bring back old strokes.
  await player.finish()
  await player.drawAgain()
  assert.equal(player.state.step, 0)
  assert.equal(player.session.strokes.length, 0)
  assert.equal(player.canUndo, false, 'Draw again clears step undo history')
  assert.equal(player.canRedo, false, 'Draw again clears step redo history')
  await player.undoStep()
  await player.redoStep()
  assert.equal(player.session.strokes.length, 0, 'nothing from the previous attempt comes back')

  player.unmount()
})

// --- 7. Clear step is never confused with Delete or Start over ------------------------------------------------------
await test('Clear step is distinct from Delete and Start over, which remain grown-up gated with HoldButton + TrashIcon', () => {
  assert.doesNotMatch(screenText, /\bTrashIcon\b/, 'LessonScreen does not use TrashIcon for Clear step')
  assert.match(screenText, /glyph=\{EraserIcon\}[\s\S]*?label="Clear step"/, 'Clear step uses EraserIcon and Clear step label')
  assert.match(screenText, /accessibilityLabel=\{`Clear step \$\{stepNumber\}`\}/, 'Clear step names the step for VoiceOver')
  const drawingMenu = readFileSync(new URL('../mobile/src/features/drawings/DrawingMenu.tsx', import.meta.url), 'utf8')
  const drawMore = readFileSync(new URL('../mobile/src/features/draw/DrawMoreSheet.tsx', import.meta.url), 'utf8')
  assert.match(drawingMenu, /<HoldButton\b[^>]*glyph=\{TrashIcon\}[^>]*label="Delete"/, 'Delete stays HoldButton + TrashIcon')
  assert.match(drawMore, /<HoldButton\b[^>]*label="Start over"[^>]*glyph=\{TrashIcon\}/, 'Start over stays HoldButton + TrashIcon')
})

// --- 8. UX layout & VoiceOver at 390 px and 1280 px in both orientations with large text ----------------------------
await test('LessonControls and LessonHeader at 390 px and 1280 px (portrait & landscape, 1x..3.12x): reachable, >= 64 pt, zero truncation, stacked large-text header in landscape, safe-area compact controls', () => {
  type Element = { type: unknown; props: Record<string, unknown> }
  const jsx = (type: unknown, props: Record<string, unknown>): Element => ({ type, props })
  const jsxRuntime = { jsx, jsxs: jsx, Fragment: 'Fragment' }
  const native = {
    StyleSheet: { create: <T,>(styles: T) => styles, absoluteFill: {}, hairlineWidth: 1 },
    View: 'View', ScrollView: 'ScrollView', ActivityIndicator: 'ActivityIndicator',
    Alert: { alert() {} }, AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) },
    useWindowDimensions: () => ({ width: 390, height: 844, fontScale: 1 }),
  }
  const { PressTarget } = loadHookModule<typeof import('../mobile/src/ui/PressTarget')>('mobile/src/ui/PressTarget.tsx', {
    'react/jsx-runtime': jsxRuntime, 'react-native': { Pressable: 'Pressable' },
    'expo-haptics': { impactAsync: async () => undefined, ImpactFeedbackStyle: {} },
    'react-native-reanimated': { __esModule: true, default: { createAnimatedComponent: () => 'Pressable' }, useSharedValue: () => ({}), useAnimatedStyle: () => ({}) },
    './theme': { theme }, './useReduceMotion': { useReduceMotion: () => true },
  })
  const { CanvasButton } = loadHookModule<typeof import('../mobile/src/ui/CanvasButton')>('mobile/src/ui/CanvasButton.tsx', {
    'react/jsx-runtime': jsxRuntime, 'react-native': { StyleSheet: native.StyleSheet, View: 'View' },
    './Icon': { Icon: 'Icon' }, './PressTarget': { PressTarget }, './Text': { Text: 'Text' }, './theme': { theme },
  })
  const runtime = createHookRuntime()
  const { LessonControls, LessonControl, LessonHeader } = loadHookModule<typeof import('../mobile/src/features/learn/LessonScreen')>(
    'mobile/src/features/learn/LessonScreen.tsx',
    stubbedModules({
      react: runtime.React,
      'react/jsx-runtime': jsxRuntime,
      'react-native': native,
      'react-native-reanimated': { __esModule: true, default: { View: 'View' }, ReduceMotion: { System: 0 }, ZoomIn: { duration: () => ({ reduceMotion: () => ({}) }) }, useReducedMotion: () => true },
      'react-native-safe-area-context': { SafeAreaView: 'SafeAreaView', useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }) },
      '../../ui/CanvasButton': { CanvasButton },
      '../../ui/Icon': { Icon: 'Icon' },
      '../../ui/PressTarget': { PressTarget },
      '../../ui/Text': { Text: 'Text' },
      '../../ui/theme': { theme },
      '../draw/drawingHistory': drawingHistory,
      './lessonPractice': lessonPractice,
    }),
  )
  const { lessonPlayerLayout } = lessonPractice

  // Compact controls switch on safe-area width (< 520), not raw window width.
  assert.match(screenText, /useSafeAreaInsets\(\)/, 'LessonScreen reads safe-area insets')
  assert.equal(lessonPlayerLayout({ width: 560, height: 390, fontScale: 1 }, { left: 48, right: 48 }).compactControls, true,
    '560 pt window with 96 pt horizontal safe-area insets (464 pt safe width) uses compact controls')
  assert.equal(lessonPlayerLayout({ width: 560, height: 390, fontScale: 1 }, { left: 0, right: 0 }).compactControls, false,
    '560 pt window without horizontal insets stays single-row')

  const open: unknown[] = [LessonControls, LessonControl, LessonHeader, CanvasButton, PressTarget]
  const windows = [
    { name: '390 portrait', width: 390, height: 844, insets: { left: 0, right: 0 }, expectedRows: 2 },
    { name: '390 landscape', width: 844, height: 390, insets: { left: 59, right: 59 }, expectedRows: 1 },
    { name: '560 landscape notched', width: 560, height: 390, insets: { left: 48, right: 48 }, expectedRows: 2 },
    { name: '1280 portrait', width: 800, height: 1280, insets: { left: 0, right: 0 }, expectedRows: 1 },
    { name: '1280 landscape', width: 1280, height: 800, insets: { left: 0, right: 0 }, expectedRows: 1 },
  ]
  const fontScales = [1, 1.35, 2, 3.12]

  const findHeaderTitle = (box: ReturnType<typeof layout>, x = 0, y = 0): { x: number; y: number; width: number; height: number; truncated?: boolean } | undefined => {
    const left = x + box.x
    const top = y + box.y
    if (box.element.type === 'Text' && box.element.props.accessibilityRole === 'header') {
      return { x: left, y: top, width: box.width, height: box.height, truncated: box.truncated }
    }
    for (const child of box.children) {
      const found = findHeaderTitle(child, left, top)
      if (found) return found
    }
    return undefined
  }

  for (const win of windows) {
    for (const fontScale of fontScales) {
      const metrics = lessonPlayerLayout({ width: win.width, height: win.height, fontScale }, win.insets)
      const expectStackedHeader = fontScale >= theme.layout.stackedHeaderFontScale
      assert.equal(metrics.stackedHeader, expectStackedHeader,
        `${win.name} at ${fontScale}x: stackedHeader is ${expectStackedHeader} (including landscape with large text)`)

      // Header layout check (portrait and landscape, default and large text).
      const headerWidth = metrics.safeWidth
      const headerBox = layout(jsx(LessonHeader, {
        title: 'Draw a Sea Turtle',
        stacked: metrics.stackedHeader,
        showLessonActions: true,
        muted: false,
        still: false,
        reduceMotion: false,
        busy: false,
        onClose() {},
        onToggleMute() {},
        onToggleStill() {},
        onTurn() {},
      }), headerWidth, { fontScale, open })
      const headerTargets = targets(headerBox).filter((item) => item.label !== 'undefined')
      const headerButtons = headerTargets.filter((item) => item.words.length === 0)
      assert.equal(headerButtons.length, 4, `${win.name} at ${fontScale}x: all 4 header buttons rendered`)
      const headerTitle = findHeaderTitle(headerBox)
      assert.ok(headerTitle, `${win.name} at ${fontScale}x: header title rendered`)
      assert.equal(headerTitle.truncated, false, `${win.name} at ${fontScale}x: header title not truncated`)
      const minButtonY = Math.min(...headerButtons.map(({ y }) => y))
      if (expectStackedHeader) {
        assert.ok(headerTitle.y + headerTitle.height <= minButtonY + 0.5,
          `${win.name} at ${fontScale}x: stacked header title (${headerTitle.y}..${headerTitle.y + headerTitle.height}) sits above buttons (${minButtonY})`)
      } else {
        assert.ok(headerTitle.y >= minButtonY - 0.5,
          `${win.name} at ${fontScale}x: inline header title (${headerTitle.y}) shares row with buttons (${minButtonY})`)
      }
      for (const button of headerButtons) {
        assert.ok(button.x >= theme.space.md - 0.5 && button.x + button.width <= headerWidth - theme.space.md + 0.5,
          `${win.name} at ${fontScale}x: header button ${button.label} stays inside ${headerWidth}`)
        assert.ok(button.width >= theme.target.child - 0.01 && button.height >= theme.target.child - 0.01,
          `${win.name} at ${fontScale}x: header button ${button.label} >= 64x64`)
      }
      for (let i = 0; i < headerButtons.length; i += 1) {
        for (let j = i + 1; j < headerButtons.length; j += 1) {
          const a = headerButtons[i]
          const b = headerButtons[j]
          const overlap = a.x < b.x + b.width - 0.5 && a.x + a.width > b.x + 0.5 && a.y < b.y + b.height - 0.5 && a.y + a.height > b.y + 0.5
          assert.equal(overlap, false, `${win.name} at ${fontScale}x: header ${a.label} overlaps ${b.label}`)
        }
      }

      const compact = metrics.compactControls
      const containerWidth = compact ? metrics.safeWidth : Math.min(metrics.safeWidth, 720)
      for (const variant of [
        { last: false, hasStepStrokes: true, primaryWord: 'Next' },
        { last: false, hasStepStrokes: false, primaryWord: 'Skip' },
        { last: true, hasStepStrokes: true, primaryWord: 'Finish' },
      ] as const) {
        const at = `${win.name} at ${fontScale}x (${variant.primaryWord})`
        const box = layout(jsx(LessonControls, {
          step: 2,
          last: variant.last,
          hasStepStrokes: variant.hasStepStrokes,
          undoKind: 'clear',
          redoKind: 'clear',
          locked: false,
          compact,
          onBack() {},
          onReplay() {},
          onAdvance() {},
          onUndo() {},
          onRedo() {},
          onClearStep() {},
        }), containerWidth, { fontScale, open })
        const all = targets(box)
        assert.equal(all.length, 6, `${at}: all 6 controls rendered`)
        const rows = new Set(all.map(({ y }) => Math.round(y))).size
        assert.equal(rows, win.expectedRows, `${at}: ${rows} rows`)
        for (const item of all) {
          assert.ok(item.x >= theme.space.md - 0.5 && item.x + item.width <= containerWidth - theme.space.md + 0.5,
            `${at}: ${item.label} runs ${item.x}..${item.x + item.width} inside ${containerWidth}`)
          assert.ok(item.width >= theme.target.child - 0.01 && item.height >= theme.target.child - 0.01,
            `${at}: ${item.label} is ${item.width}x${item.height} (>= 64x64)`)
          assert.equal(item.truncated, false, `${at}: ${item.label} (${item.words.join(' ')}) is not truncated`)
        }
        // Verify no pair of buttons overlaps.
        for (let i = 0; i < all.length; i += 1) {
          for (let j = i + 1; j < all.length; j += 1) {
            const a = all[i]
            const b = all[j]
            const overlap = a.x < b.x + b.width - 0.5 && a.x + a.width > b.x + 0.5 && a.y < b.y + b.height - 0.5 && a.y + a.height > b.y + 0.5
            assert.equal(overlap, false, `${at}: ${a.label} overlaps ${b.label}`)
          }
        }
        assert.deepEqual(
          all.map(({ label }) => label),
          ['Back', 'Replay', variant.primaryWord, 'Undo step 3', 'Redo step 3', 'Clear step 3'],
          `${at}: VoiceOver labels name step 3`,
        )
        assert.deepEqual(
          all.flatMap(({ words }) => words),
          ['Back', 'Replay', variant.primaryWord, 'Undo', 'Redo', 'Clear step'],
          `${at}: visible labels`,
        )
      }
    }
  }

  // Verify disabled states & hints right after Clear step 3 (0 strokes on step, undoKind='clear', redoKind=null).
  const afterClearTree = layout(jsx(LessonControls, {
    step: 2,
    last: false,
    hasStepStrokes: false,
    undoKind: 'clear',
    redoKind: null,
    locked: false,
    compact: true,
    onBack() {},
    onReplay() {},
    onAdvance() {},
    onUndo() {},
    onRedo() {},
    onClearStep() {},
  }), 390, { fontScale: 1, open })
  const byLabel = new Map<string, Record<string, unknown>>()
  const collectProps = (node: typeof afterClearTree) => {
    if (node.element.props.accessibilityLabel) byLabel.set(String(node.element.props.accessibilityLabel), node.element.props)
    node.children.forEach(collectProps)
  }
  collectProps(afterClearTree)
  assert.equal(byLabel.get('Undo step 3')?.disabled, false, 'Undo stays enabled right after Clear even with 0 strokes')
  assert.equal(byLabel.get('Undo step 3')?.accessibilityHint, 'Bring back cleared marks for step 3.')
  assert.equal(byLabel.get('Redo step 3')?.disabled, true, 'Redo disabled before Undo')
  assert.equal(byLabel.get('Clear step 3')?.disabled, true, 'Clear step disabled when step has 0 strokes')
  assert.equal(byLabel.get('Clear step 3')?.accessibilityHint, 'Clears only step 3. You can undo it.')
  assert.ok(byLabel.has('Skip'), 'primary button shows Skip when step has 0 strokes')
})

if (failed.length) {
  console.error(`Lesson clear step: ${failed.length} failed, ${passed.length} passed\n- ${failed.join('\n- ')}`)
  process.exit(1)
}
console.log(`Lesson clear step: ${passed.length} cases passed\n- ${passed.join('\n- ')}`)
