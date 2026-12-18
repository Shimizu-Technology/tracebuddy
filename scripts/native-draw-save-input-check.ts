// Done, Back and Save again at the canvas input boundary: the real DrawingCanvas recognizer and the hook together.
import assert from 'node:assert/strict'
import type { PracticeStroke } from '../mobile/practiceStorageModel'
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
