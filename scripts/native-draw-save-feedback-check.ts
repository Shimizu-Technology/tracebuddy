// What the editor and the lesson show when a save needs the child's or caregiver's next step: a drawing deleted while
// open freezes at once and offers a way out, a failed copy offers the same copy again, and the floating action keeps
// readable room at every canvas size. Real hook, canvas and feedback modules; layout is modelled, not rendered.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import type { PracticeStroke } from '../mobile/practiceStorageModel'
import { drawingRecordFileName } from '../mobile/src/data/drawingRecords'
import type { CanvasHandle } from '../mobile/src/features/draw/DrawingCanvas'
import { theme } from '../mobile/src/ui/theme'
import { mountCanvas } from './native-canvas-harness'
import { blank, check, createDisk, mountEditor, openLibrary, relaunchRead, replacement, savedDrawing, settle, strokesOf } from './native-draw-save-fixtures'
import { loadHookModule } from './paper-hook-harness'

const loadSaveFeedback = (native: Record<string, unknown> = {}) =>
  loadHookModule<typeof import('../mobile/src/features/draw/saveFeedback')>('mobile/src/features/draw/saveFeedback.ts', { 'react-native': native })

const { editorSurface, saveActionPlacement } = await import('../mobile/src/features/draw/canvasFeedback')

// A background autosave (or any save) can learn that Delete removed the drawing. From that moment the editor says so,
// takes no more ink (including strokes already queued from the canvas), never offers Save again, and leaves without
// writing or announcing a save. Returning to the screen checks too, without waiting for an edit.
await check('a drawing deleted while open freezes at once, says so, and leaves without saving', async () => {
  const { io } = createDisk()
  const { library } = openLibrary(io)
  const base = await savedDrawing(library)
  const handle: { current: CanvasHandle | null } = { current: null }
  let addStroke: (stroke: PracticeStroke) => void = () => undefined
  const pen = mountCanvas(base, { onStroke: (stroke) => addStroke(stroke) })
  handle.current = pen.handle
  const editor = mountEditor(library, base, true, handle)
  addStroke = (stroke) => editor.view.change((value) => ({ ...value, strokes: [...value.strokes, stroke] }))
  assert.equal(await library.deleteDrawing(base.sessionId), true) // the gallery, from another screen
  editor.stroke('bb')
  editor.timers.advance(120) // the background autosave meets the deletion
  await settle()
  let view = editor.render()
  assert.equal(view.deleted, true, 'the editor knows at once')
  assert.equal(view.saveFailed, false, 'no Save again for a drawing that is gone')
  const surface = editorSurface({ busy: false, deleted: view.deleted, changedElsewhere: view.changedElsewhere, saveFailed: view.saveFailed })
  assert.equal(surface.canvasDisabled, true, 'the canvas is frozen')
  assert.equal(surface.action?.kind, 'deleted', 'and shows what happened, with a way out')
  assert.equal(surface.actionDisabled, false, 'which works while the canvas is frozen')
  // Strokes already on their way from the canvas, and a tool tapped now, change nothing.
  pen.draw(5)
  await settle()
  editor.view.change((value) => ({ ...value, markerWidth: 30 }))
  pen.setDisabled(surface.canvasDisabled)
  await settle()
  pen.draw(6)
  await settle()
  view = editor.render()
  assert.deepEqual(strokesOf(view.session), [1, 2], 'no ink after the deletion is taken')
  assert.equal(view.session.markerWidth, base.markerWidth)
  assert.equal(await editor.view.saveLatest(), 'deleted', 'Go back leaves as deleted, never as saved')
  editor.view.release()
  editor.timers.advance(1000)
  await settle()
  assert.equal(await relaunchRead(io, base.sessionId), null, 'nothing brings it back')
  editor.unmount()

  // Focus return: no edit needed for the editor to learn about the deletion.
  const other = await savedDrawing(library, { ...blank(), title: 'Other' })
  const idle = mountEditor(library, other, true)
  assert.equal(await library.deleteDrawing(other.sessionId), true)
  await idle.view.verify()
  assert.equal(idle.render().deleted, true, 'returning to the screen shows the deletion')
  idle.view.change((value) => ({ ...value, strokes: [...value.strokes, value.strokes[0]] }))
  assert.deepEqual(strokesOf(idle.render().session), [1], 'and freezes edits')
  assert.equal(await relaunchRead(io, other.sessionId), null)
  idle.unmount()

  // Both screens build their canvas from the same surface, so both freeze and offer the way out.
  for (const screen of ['mobile/src/features/draw/DrawScreen.tsx', 'mobile/src/features/learn/LessonScreen.tsx']) {
    const source = readFileSync(new URL(`../${screen}`, import.meta.url), 'utf8')
    assert.match(source, /editorSurface\(/, `${screen} uses the shared surface`)
    assert.match(source, /disabled=\{[^}]*surface\.canvasDisabled/, `${screen} freezes its canvas from it`)
    assert.match(source, /useFocusEffect\([^]*verify\(\)/, `${screen} checks on focus return`)
  }
})

// Feedback after Save again or Save a copy. A failed copy gets one visible alert whose Try again repeats that same
// copy; a failed Save again keeps its button on the picture and is announced once, with no alert on top.
await check('a failed Save a copy shows one alert whose Try again saves the same copy once', async () => {
  const alerts: { title: string; buttons: { text: string; onPress?: () => void }[] }[] = []
  const announced: string[] = []
  const feedback = loadSaveFeedback({
    AccessibilityInfo: { announceForAccessibility: (text: string) => announced.push(text) },
    Alert: { alert: (title: string, _message: string, buttons: { text: string; onPress?: () => void }[] = []) => alerts.push({ title, buttons }) },
  })
  let again = 0
  feedback.reportSaveRetry('failed', true, () => { again += 1 })
  assert.equal(alerts.length, 1, 'one visible alert')
  assert.equal(announced.length, 0, 'not announced twice')
  alerts[0].buttons.find(({ text }) => text === 'Try again')?.onPress?.()
  assert.equal(again, 1, 'Try again repeats the copy')
  feedback.reportSaveRetry('failed', false, () => { again += 1 })
  assert.equal(alerts.length, 1, 'Save again failing adds no alert: its button stays on the picture')
  assert.equal(announced.length, 1)
  feedback.reportSaveRetry('saved', true, () => undefined)
  assert.deepEqual(announced.slice(1), ['Saved as a new drawing'])

  // The hook side: the marks stay, the retry keeps the copy's ID, and only one copy exists afterwards.
  const { disk, io } = createDisk()
  const { library, storage } = openLibrary(io)
  const base = await savedDrawing(library)
  const editor = mountEditor(library, base, true)
  await storage.queuePreviousWorkWrite(() => storage.writeSessionInQueue(replacement(base)))
  editor.stroke('bb')
  assert.equal(await editor.view.save(), 'changed')
  // The copy's rename lands, then the call fails.
  let firstCopy: string | undefined
  disk.before = async (op, name) => {
    const [from, to] = name.split('>')
    if (op !== 'move' || from !== `${to}.pending` || to === drawingRecordFileName(base.sessionId)) return
    firstCopy = to
    disk.files.set(to, disk.files.get(from)!)
    disk.files.delete(from)
    disk.before = async () => undefined
    throw new Error('Stopped after rename')
  }
  assert.equal(await editor.view.saveCopy(), 'failed')
  editor.view.release()
  assert.ok(firstCopy, 'the copy reached disk unconfirmed')
  let view = editor.render()
  assert.deepEqual(strokesOf(view.session), [1, 2], 'the marks stay on screen')
  assert.equal(view.changedElsewhere, true, 'Save a copy is still offered')
  assert.equal(await editor.view.saveCopy(), 'saved', 'Try again saves the copy')
  editor.view.release()
  view = editor.render()
  const all = await openLibrary(io).storage.loadPreviousWorkSessions()
  const copies = all.filter(({ sessionId }) => sessionId !== base.sessionId)
  assert.equal(copies.length, 1, 'exactly one copy, not one per try')
  assert.equal(copies[0].sessionId, view.session.sessionId)
  assert.deepEqual(strokesOf(copies[0]), [1, 2])
  assert.deepEqual(strokesOf(await relaunchRead(io, base.sessionId)), [4], 'the newer drawing is untouched')
  editor.unmount()
})

// The floating action sits in the canvas area, never over Zoom out, with room for its words. Sizes are modelled from
// the two screens' layouts at 390 pt wide and at 844 × 390, not measured on a device.
await check('the save action keeps readable room inside the canvas area at small and wide sizes, zoomed or not', async () => {
  const target = theme.target.child
  const gap = theme.space.sm
  const readable = target * 3
  const areas: [string, { width: number; height: number }][] = [
    ['390 portrait drawing', { width: 390, height: 470 }],
    ['390 portrait drawing, More open', { width: 390, height: 149 }],
    ['390 portrait short lesson', { width: 358, height: 149 }],
    ['844 × 390 drawing', { width: 560, height: 300 }],
    ['844 × 390 drawing, More open', { width: 800, height: 149 }],
    ['844 × 390 lesson beside its steps', { width: 480, height: 230 }],
    ['844 × 390 short lesson, picture filling its column', { width: 149, height: 149 }],
  ]
  for (const [label, area] of areas) {
    const side = Math.floor(Math.min(area.width, area.height))
    const offset = { x: (area.width - side) / 2, y: (area.height - side) / 2 }
    const zoomOut = { left: area.width - offset.x - gap - target, top: offset.y + gap, right: area.width - offset.x - gap, bottom: offset.y + gap + target }
    for (const zoomed of [false, true]) {
      const place = saveActionPlacement(area, side, zoomed)
      const name = `${label}${zoomed ? ', zoomed' : ''}`
      assert.ok(place.left >= gap - 0.5 && place.left + place.maxWidth <= area.width - gap + 0.5, `${name}: inside the area`)
      assert.ok(place.maxWidth >= Math.min(readable, area.width - gap * 2), `${name}: ${place.maxWidth} pt leaves room for its words`)
      if (area.height - place.top < 2 * target || place.maxWidth < readable) {
        assert.ok(place.compact, `${name}: compact button uses its short words`)
      }
      assert.ok(place.top >= 0 && place.top + (place.compact ? target : 2 * target) <= area.height + 0.5, `${name}: enough vertical room`)
      if (zoomed) {
        const besideZoom = place.top < zoomOut.bottom && place.left + place.maxWidth > zoomOut.left - 0.5
        assert.equal(besideZoom, false, `${name}: never under Zoom out`)
      }
      assert.deepEqual(saveActionPlacement(area, side, zoomed), place, `${name}: the same size every render`)
    }
  }
})

// At large text sizes the action grows with its words: no fixed height, no single-line cut-off or shrinking, and the
// text cap rises with the room (the sizes in the check above).
await check('the save action grows with large text instead of clipping or shrinking its words', async () => {
  type Props = { style?: unknown; numberOfLines?: number; adjustsFontSizeToFit?: boolean; maxFontSizeMultiplier?: number; children?: unknown }
  const styles: Record<string, unknown>[] = []
  let texts: Props[] = []
  const flatten = (style: unknown): Record<string, unknown> => Array.isArray(style) ? Object.assign({}, ...style.map(flatten)) : (style || {}) as Record<string, unknown>
  const jsx = (type: unknown, props: Props) => {
    if (type === 'PressTarget') styles.push(flatten(props.style))
    if (type === 'Text') texts.push(props)
    return null
  }
  const { SaveRetryButton } = loadHookModule<typeof import('../mobile/src/features/draw/SaveRetryButton')>('mobile/src/features/draw/SaveRetryButton.tsx', {
    react: { useEffect: () => undefined },
    'react/jsx-runtime': { jsx, jsxs: jsx },
    'react-native': { AccessibilityInfo: {}, StyleSheet: { create: <T,>(value: T) => value }, View: 'View' },
    '../../ui/Icon': { Icon: 'Icon' },
    '../../ui/icons': {},
    '../../ui/PressTarget': { PressTarget: 'PressTarget' },
    '../../ui/Text': { Text: 'Text' },
    '../../ui/theme': { theme },
    './saveFeedback': loadSaveFeedback(),
  })
  const cap = (area: { width: number; height: number }) => {
    const { compact, maxWidth, maxTextScale } = saveActionPlacement(area, Math.min(area.width, area.height), false)
    texts = []
    SaveRetryButton({ kind: 'retry', onPress: () => undefined, disabled: false, compact, maxWidth, maxTextScale, style: undefined })
    const style = styles.at(-1)!
    assert.equal(style.height, undefined, 'no fixed height')
    assert.equal(style.minHeight, theme.target.child, 'still at least a child target')
    assert.ok(Number(style.paddingVertical) > 0, 'with padding around the words')
    assert.equal(texts.length, 2)
    for (const text of texts) {
      assert.equal(text.numberOfLines, undefined, 'words wrap rather than being cut off')
      assert.equal(text.adjustsFontSizeToFit, undefined, 'and are never shrunk')
      assert.equal(text.maxFontSizeMultiplier, maxTextScale)
    }
    return { compact, maxTextScale }
  }
  const phone = cap({ width: 390, height: 470 })
  assert.equal(phone.compact, false)
  assert.ok(phone.maxTextScale > 3, `a phone canvas lets the words reach about the largest text size (${phone.maxTextScale})`)
  assert.deepEqual(cap({ width: 390, height: 120 }), { compact: true, maxTextScale: 1.6 }, 'a short row keeps the smaller cap')
})
