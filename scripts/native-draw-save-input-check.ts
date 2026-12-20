// Done, Back and Save again at the canvas input boundary: the real DrawingCanvas recognizer and the hook together.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import type { PracticeStroke } from '../mobile/practiceStorageModel'
import { createFinishSaveFlow } from '../mobile/src/features/done/finishDestinationModel'
import type { CanvasHandle } from '../mobile/src/features/draw/DrawingCanvas'
import { mountCanvas } from './native-canvas-harness'
import { settle, deferred, createDisk, openLibrary, mountEditor, strokesOf, blank, relaunchRead, check } from './native-draw-save-fixtures'

// Done, Back and Save again close the gap between the button and the save. The real canvas recognizer refuses a
// first touch or a fill tap that lands after the press (React's disabled prop arrives later), the stroke already
// under the finger is kept, a control tapped in the gap can't change the drawing, and the save waits for the newest
// revision even when an older autosave is still writing.
await check('Done holds the recognizer: the stroke in progress is saved, later touches and fills are refused', async () => {
  for (const tool of ['marker', 'fill'] as const) {
    const { disk, io } = createDisk()
    const { library } = openLibrary(io)
    const first = { ...blank(), brushToolId: tool }
    const handle: { current: CanvasHandle | null } = { current: null }
    let addStroke: (stroke: PracticeStroke) => void = () => undefined
    const pen = mountCanvas(first, { fill: tool === 'fill', onStroke: (stroke) => addStroke(stroke) })
    handle.current = pen.handle
    const editor = mountEditor(library, first, false, handle)
    // The canvas's onStroke reaches the editor's change(), as DrawScreen's addStroke does.
    addStroke = (stroke) => editor.view.change((value) => ({ ...value, strokes: [...value.strokes, stroke] }))
    await settle() // Fill prepares its guide.
    const gate = deferred()
    let writes = 0
    disk.before = async (op) => { if (op === 'write' && ++writes === 1) await gate.promise }
    if (tool === 'fill') {
      pen.down({ id: 1, x: 40, y: 40 })
      pen.up({ id: 1, x: 40, y: 40 })
    } else pen.draw(1)
    await settle()
    editor.render()
    editor.timers.advance(120) // An autosave of the first mark starts and pauses on disk.
    await settle()
    if (tool === 'marker') {
      pen.down({ id: 2, x: 10, y: 10 })
      pen.move({ id: 2, x: 90, y: 90 }) // Still under the finger when Done is pressed.
    }
    const done = editor.view.saveLatest((value) => ({ ...value, finishedAt: '2026-12-18T00:00:00.000Z' }))
    if (tool === 'marker') pen.up({ id: 2, x: 90, y: 90 })
    pen.down({ id: 3, x: 150, y: 150 }) // A first touch after the press, before the gesture is disabled.
    pen.move({ id: 3, x: 200, y: 220 })
    pen.up({ id: 3, x: 200, y: 220 })
    await settle()
    editor.view.change((value) => ({ ...value, markerWidth: 30 })) // A tool tapped in the same gap.
    gate.resolve()
    assert.equal(await done, 'saved', tool)
    const expected = tool === 'fill' ? 1 : 2
    const saved = await relaunchRead(io, first.sessionId)
    assert.equal(saved?.strokes.length, expected, `${tool}: the accepted mark${tool === 'fill' ? '' : ' and the stroke under the finger'} only`)
    assert.equal(saved?.finishedAt, '2026-12-18T00:00:00.000Z', `${tool}: Done's own change is in the same save`)
    assert.equal(saved?.markerWidth, first.markerWidth, `${tool}: a control tapped after Done changes nothing`)
    assert.equal(editor.render().session.markerWidth, first.markerWidth, `${tool}: not even on screen, where Done would leave it unsaved`)
    assert.equal(editor.render().dirty, false, `${tool}: nothing is left to save after Done`)
    assert.equal(pen.strokes.length, expected, `${tool}: the recognizer refused the late touch`)
    editor.view.release()
    if (tool === 'fill') {
      pen.down({ id: 4, x: 60, y: 60 })
      pen.up({ id: 4, x: 60, y: 60 })
    } else pen.draw(4)
    await settle()
    assert.equal(strokesOf(editor.render().session)?.length, expected + 1, `${tool}: after release the canvas takes marks again`)
    editor.unmount()
  }
})

// ── Review of c87289a: the recognizer can be switched off before a queued hold runs ──

/** A canvas whose UI work waits for `runUI`, wired to an editor the way DrawScreen and LessonScreen wire it. */
async function queuedCanvas(tool: 'marker' | 'fill' = 'marker') {
  const { disk, io } = createDisk()
  const { library } = openLibrary(io)
  const first = { ...blank(), brushToolId: tool }
  const handle: { current: CanvasHandle | null } = { current: null }
  let addStroke: (stroke: PracticeStroke) => void = () => undefined
  const pen = mountCanvas(first, { fill: tool === 'fill', ui: 'queued', onStroke: (stroke) => addStroke(stroke) })
  handle.current = pen.handle
  const editor = mountEditor(library, first, false, handle)
  addStroke = (stroke) => editor.view.change((value) => ({ ...value, strokes: [...value.strokes, stroke] }))
  pen.runUI()
  await settle()
  /** Lets every queued UI and JS step run, re-rendering the canvas after its own state changes. */
  const drain = async () => {
    for (let round = 0; round < 4; round += 1) {
      pen.runUI()
      await settle()
      pen.render()
    }
    pen.runUI()
  }
  return { disk, io, first, pen, editor, drain }
}

// Done, Back and Save again set busy as they start, and busy reaches the recognizer as `disabled`. On device that
// can switch the recognizer off, cancelling the touch, before the hold they queued on the UI thread runs. A single
// unmoved touch (a dot) under the finger at that moment is still the child's mark: it is committed exactly once.
await check('a dot under the finger is saved once when busy switches the recognizer off before the queued hold', async () => {
  for (const action of ['Done', 'Back', 'Save again'] as const) {
    const { io, first, pen, editor, drain } = await queuedCanvas()
    pen.down({ id: 1, x: 50, y: 50 }) // A dot: the finger has not moved.
    const leaving = editor.view.saveLatest(action === 'Done' ? (value) => ({ ...value, finishedAt: '2026-12-18T00:00:00.000Z' }) : undefined)
    pen.setDisabled(true) // busy, before the hold has run on the UI thread
    await drain()
    pen.up({ id: 1, x: 50, y: 50 })
    assert.equal(await leaving, 'saved', action)
    assert.equal(pen.strokes.length, 1, `${action}: the dot is committed exactly once`)
    assert.equal(pen.enabled, false, `${action}: the recognizer is off once the dot is in`)
    assert.deepEqual((await relaunchRead(io, first.sessionId))?.strokes.length, 1, `${action}: and it is on disk`)
    editor.view.release()
    pen.setDisabled(false)
    await drain()
    pen.draw(2)
    await drain()
    assert.equal(strokesOf(editor.render().session)?.length, 2, `${action}: drawing goes on after release`)
    editor.unmount()
  }
})

// The same boundary without any save: a sheet or picker opening turns the canvas off too. Pinch rejection, a system
// cancel of an unintentional touch and an unfinished fill tap keep their meaning.
await check('switching the canvas off keeps a dot once, and still drops pinches, system cancels and unfinished fill taps', async () => {
  {
    const { pen, editor, drain } = await queuedCanvas()
    pen.down({ id: 1, x: 50, y: 50 })
    pen.setDisabled(true) // More or a picker opens
    await drain()
    assert.equal(pen.strokes.length, 1, 'the dot is kept once')
    assert.equal(strokesOf(editor.render().session)?.length, 1)
    editor.unmount()
  }
  {
    const { pen, drain } = await queuedCanvas()
    pen.pinch({ id: 1, x: 40, y: 40 }, { id: 2, x: 120, y: 120 })
    pen.setDisabled(true)
    await drain()
    assert.equal(pen.strokes.length, 0, 'a quick pinch leaves no mark')
  }
  {
    const { pen, drain } = await queuedCanvas()
    pen.down({ id: 1, x: 50, y: 50 })
    pen.cancel() // the system took the touch
    await drain()
    assert.equal(pen.strokes.length, 0, 'a cancelled unmoved touch is not a mark')
  }
  {
    const { pen, editor, drain } = await queuedCanvas('fill')
    pen.down({ id: 1, x: 40, y: 40 })
    pen.setDisabled(true)
    await drain()
    pen.up({ id: 1, x: 40, y: 40 })
    assert.equal(pen.strokes.length, 0, 'a fill tap still under the finger is not applied')
    pen.setDisabled(false)
    await drain()
    pen.down({ id: 2, x: 60, y: 60 })
    pen.up({ id: 2, x: 60, y: 60 })
    await drain()
    assert.equal(strokesOf(editor.render().session)?.length, 1, 'a fill tap after the canvas is back is applied')
    editor.unmount()
  }
})

// Exercise the screen's actual controls against the queued recognizer and library.
// Holding navigation here lets us deliver another press after the write but before focus returns.
function drawingActions({ editor, pen }: Awaited<ReturnType<typeof queuedCanvas>>) {
  const source = readFileSync(new URL('../mobile/src/features/draw/DrawScreen.tsx', import.meta.url), 'utf8')
  const ast = ts.createSourceFile('DrawScreen.tsx', source, ts.ScriptTarget.ES2023, true, ts.ScriptKind.TSX)
  const declarations: string[] = []
  let undo = ''
  let focus = ''
  function visit(node: ts.Node) {
    if (ts.isFunctionDeclaration(node) && node.name && ['transact', 'finish', 'undo'].includes(node.name.text)) {
      declarations.push(node.getText())
    }
    if (ts.isJsxAttribute(node) && node.name.getText() === 'onUndo' && node.initializer && ts.isJsxExpression(node.initializer)) {
      undo = node.initializer.expression!.getText()
    }
    if (ts.isCallExpression(node) && node.expression.getText() === 'useFocusEffect' && ts.isCallExpression(node.arguments[0])) {
      focus = node.arguments[0].arguments[0].getText()
    }
    ts.forEachChild(node, visit)
  }
  visit(ast)
  assert.ok(undo && focus)
  let pushes = 0
  const code = ts.transpileModule(declarations.join('\n') + '\n;({ finish, undo: ' + undo + ', focus: ' + focus + ' })', {
    compilerOptions: { target: ts.ScriptTarget.ES2023 },
  }).outputText
  const actions = runInNewContext(code, {
    ...editor.view, canvas: { current: pen.handle }, running: { current: false }, returningFromDone: editor.done,
    finishFlow: createFinishSaveFlow(),
    setBusy() {}, afterDelete() {}, setMoreOpen() {}, afterMore: { current: null },
    router: { push() { pushes++ } },
  })
  return { ...actions, pushes: () => pushes }
}

await check('Undo waits for the last lifted stroke before removing it and Done saves the earlier stroke', async () => {
  const canvas = await queuedCanvas()
  const { io, first, pen, editor, drain } = canvas
  pen.draw(1, 20)
  await drain()
  const original = editor.render().session.strokes[0].path
  const actions = drawingActions(canvas)
  pen.draw(2, 100)
  assert.equal(pen.strokes.length, 1, 'the second commit is still queued for JS')
  actions.undo()
  await drain()
  actions.finish()
  await drain()
  assert.equal(actions.pushes(), 1)
  const saved = await relaunchRead(io, first.sessionId)
  assert.deepEqual(saved?.strokes.map((stroke) => stroke.path), [original])
  editor.unmount()
})

await check('Done owns one finish and one push until Keep drawing returns focus', async () => {
  const canvas = await queuedCanvas()
  const { disk, pen, editor, drain } = canvas
  const actions = drawingActions(canvas)
  const writes = () => disk.log.filter((entry) => entry.startsWith('write ')).length
  pen.draw(1)
  await drain()
  actions.finish()
  await drain()
  assert.equal(actions.pushes(), 1)
  pen.draw(3, 150)
  actions.finish()
  await drain()
  assert.equal(actions.pushes(), 1, 'second press before navigation')
  assert.equal(pen.strokes.length, 1, 'no extra marks while waiting for navigation')
  assert.equal(writes(), 1, 'only one finish revision')
  actions.focus()
  await drain()
  pen.draw(2)
  await drain()
  actions.finish()
  await drain()
  assert.equal(actions.pushes(), 2, 'a new finish works after returning')
  assert.equal(writes(), 2)
  assert.equal(editor.render().session.strokes.length, 2)
  editor.unmount()
})

await check('holding or pausing stops pinches before the recognizer turns off', async () => {
  for (const mode of ['pause', 'hold']) for (const started of [false, true]) {
    const pen = mountCanvas(blank(), { ui: 'queued', readOnly: started })
    const a = { id: 1, x: 60, y: 100 }
    const b = { id: 2, x: 130, y: 100 }
    const spread = { ...b, x: 230 }
    if (started) pen.pinch(a, b)
    const holding = mode === 'hold' ? pen.handle.hold() : pen.setDisabled(true)
    pen.runUI()
    if (!started) pen.pinch(a, b)
    pen.movePair(a, spread)
    assert.equal(pen.zoomed, false, mode)
    await holding
    pen.cancel()
    if (mode === 'hold') pen.handle.release()
    else pen.setDisabled(false)
    pen.runUI()
    pen.pinch(a, b)
    pen.movePair(a, spread)
    assert.equal(pen.zoomed, true, 'a fresh pinch works after release')
  }
})
