// What the editor and the lesson show when a save needs the child's or caregiver's next step: a drawing deleted while
// open freezes at once and offers a way out, a failed copy offers the same copy again, and the floating action keeps
// readable room at every canvas size. Real hook, canvas and feedback modules; layout is modelled, not rendered.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import opentype from 'opentype.js'

import type { PracticeStroke } from '../mobile/practiceStorageModel'
import { drawingRecordFileName } from '../mobile/src/data/drawingRecords'
import * as libraryRecoveryText from '../mobile/src/data/libraryRecoveryText'
import type { CanvasHandle } from '../mobile/src/features/draw/DrawingCanvas'
import { theme } from '../mobile/src/ui/theme'
import { mountCanvas } from './native-canvas-harness'
import { blank, check, createDisk, mountEditor, openLibrary, relaunchRead, replacement, savedDrawing, settle, strokesOf } from './native-draw-save-fixtures'
import { loadHookModule } from './paper-hook-harness'

const loadSaveFeedback = (native: Record<string, unknown> = {}) =>
  loadHookModule<typeof import('../mobile/src/features/draw/saveFeedback')>('mobile/src/features/draw/saveFeedback.ts', {
    'react-native': native, '../../data/libraryRecoveryText': libraryRecoveryText,
  })

const canvasFeedback = await import('../mobile/src/features/draw/canvasFeedback')
const { editorSurface, saveActionPlacement } = canvasFeedback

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

// The floating action, laid out from the real button's styles and words with the real font's letter widths, at every
// Dynamic Type size.
const font = (file: string) => {
  const nunito = opentype.parse(Uint8Array.from(readFileSync(new URL(`../mobile/node_modules/@expo-google-fonts/nunito/${file}`, import.meta.url))).buffer)
  const { ascender, descender, lineGap } = nunito.tables.hhea
  const { usWinAscent, usWinDescent } = nunito.tables.os2
  return {
    // iOS lays lines out from hhea, Android from the OS/2 win metrics: plan for the taller of the two.
    lineHeight: Math.max(ascender - descender + lineGap, usWinAscent + usWinDescent) / nunito.unitsPerEm,
    width: (text: string) => [...text].reduce((sum, letter) => sum + (nunito.charToGlyph(letter).advanceWidth ?? 0), 0) / nunito.unitsPerEm,
  }
}
const fonts = { small: font('600SemiBold/Nunito_600SemiBold.ttf'), label: font('800ExtraBold/Nunito_800ExtraBold.ttf') }
// iOS's point sizes for footnote (13 pt) and subheadline (15 pt), from xSmall to AX5.
const typeSizes = {
  small: [12, 12, 12, 13, 15, 17, 19, 23, 27, 33, 38, 44],
  label: [12, 13, 14, 15, 17, 19, 21, 25, 30, 36, 42, 49],
}
const kinds = ['retry', 'copy', 'deleted'] as const

type ButtonProps = { style?: unknown; numberOfLines?: number; adjustsFontSizeToFit?: boolean; maxFontSizeMultiplier?: number; variant?: 'small' | 'label'; children?: unknown; accessibilityLabel?: string; accessibilityHint?: string }
const { saveActionText } = loadSaveFeedback()
const flatten = (style: unknown): Record<string, unknown> => Array.isArray(style) ? Object.assign({}, ...style.map(flatten)) : (style || {}) as Record<string, unknown>
const button = { props: {} as ButtonProps, texts: [] as ButtonProps[] }
const { SaveRetryButton } = loadHookModule<typeof import('../mobile/src/features/draw/SaveRetryButton')>('mobile/src/features/draw/SaveRetryButton.tsx', (() => {
  const jsx = (type: unknown, props: ButtonProps) => {
    if (type === 'PressTarget') button.props = props
    if (type === 'Text') button.texts.push(props)
    return null
  }
  return {
    react: { useEffect: () => undefined },
    'react/jsx-runtime': { jsx, jsxs: jsx },
    'react-native': { AccessibilityInfo: {}, StyleSheet: { create: <T,>(value: T) => value }, View: 'View' },
    '../../ui/Icon': { Icon: 'Icon' },
    '../../ui/icons': {},
    '../../ui/PressTarget': { PressTarget: 'PressTarget' },
    '../../ui/Text': { Text: 'Text' },
    '../../ui/theme': { theme },
    './canvasFeedback': canvasFeedback,
    './saveFeedback': loadSaveFeedback(),
  }
})())

/** The button as drawn at this place and text size: how far down it reaches, and its text sizes. */
function layOut(kind: typeof kinds[number], place: ReturnType<typeof saveActionPlacement>, typeSize: number) {
  button.texts = []
  SaveRetryButton({ kind, onPress: () => undefined, disabled: false, ...place, style: undefined })
  const style = flatten(button.props.style) as Record<string, number>
  const width = place.maxWidth - style.borderWidth * 2 - style.paddingLeft - style.paddingRight - theme.icon.size - style.gap
  let height = style.paddingVertical * 2 + style.borderWidth * 2
  const sizes = button.texts.map(({ variant, maxFontSizeMultiplier, children }) => {
    const base = theme.type[variant!].fontSize
    const size = Math.min(typeSizes[variant!][typeSize], base * maxFontSizeMultiplier!)
    const measure = (text: string) => fonts[variant!].width(text) * size
    let lines = 1
    let line = ''
    for (const word of String(children).split(' ')) {
      assert.ok(measure(word) <= width, `${kind}: "${word}" fits on a line of ${width} pt at ${size} pt`)
      const longer = line ? `${line} ${word}` : word
      if (measure(longer) <= width) line = longer
      else { lines += 1; line = word }
    }
    height += lines * Math.ceil(size * fonts[variant!].lineHeight)
    return size / base
  })
  return { bottom: place.top + Math.max(style.minHeight, height), smallest: Math.min(...sizes) }
}

// The action sits in the canvas area, never under Zoom out and never past the area's edge, where the lesson's
// controls would cover it and take its taps. Areas are modelled from the two screens' layouts at 390 and 1280 pt
// wide, in both orientations, not measured on a device.
await check('the whole save action fits the canvas area at every text size, for every message, zoomed or not', async () => {
  const target = theme.target.child
  const gap = theme.space.sm
  const readable = target * 3
  const areas: [string, { width: number; height: number }][] = [
    ['390 × 844 drawing', { width: 390, height: 470 }],
    ['390 × 844 drawing, More open', { width: 390, height: 149 }],
    ['390 × 844 lesson', { width: 366, height: 420 }],
    ['390 × 844 short lesson', { width: 358, height: 149 }],
    ['844 × 390 drawing', { width: 560, height: 300 }],
    ['844 × 390 drawing, More open', { width: 800, height: 149 }],
    ['844 × 390 lesson beside its steps', { width: 480, height: 230 }],
    ['844 × 390 short lesson, picture filling its column', { width: 149, height: 149 }],
    ['1280 × 800 drawing', { width: 1000, height: 700 }],
    ['1280 × 800 drawing, More open', { width: 1280, height: 330 }],
    ['1280 × 800 lesson beside its steps', { width: 764, height: 590 }],
    ['800 × 1280 drawing', { width: 720, height: 960 }],
    ['800 × 1280 drawing, More open', { width: 800, height: 560 }],
    ['800 × 1280 lesson', { width: 776, height: 900 }],
  ]
  // And every size in between, down to the smallest above.
  for (let width = 149; width <= 1280; width += 29) for (let height = 149; height <= 1000; height += 23) areas.push([`${width} × ${height}`, { width, height }])
  // The placement plans with these numbers, so they must cover the real font.
  for (const { status, action, shortStatus, shortAction } of kinds.map((kind) => saveActionText[kind])) {
    for (const [face, text] of [[fonts.small, status + shortStatus], [fonts.label, action + shortAction]] as const) {
      assert.ok(face.lineHeight <= canvasFeedback.saveActionType.lineHeight)
      for (const letter of text) assert.ok(face.width(letter) <= canvasFeedback.saveActionType.letters[letter], `"${letter}" is as wide as planned`)
    }
  }
  const overhangs = new Map<string, number>()
  for (const [label, area] of areas) {
    const side = Math.floor(Math.min(area.width, area.height))
    const offset = { x: (area.width - side) / 2, y: (area.height - side) / 2 }
    const zoomOut = { left: area.width - offset.x - gap - target, bottom: offset.y + gap + target }
    for (const zoomed of [false, true]) {
      for (const kind of kinds) {
        const place = saveActionPlacement(area, side, zoomed, saveActionText[kind])
        const name = `${label}${zoomed ? ', zoomed' : ''}, ${kind}`
        assert.ok(place.left >= gap - 0.5 && place.left + place.maxWidth <= area.width - gap + 0.5, `${name}: inside the area sideways`)
        assert.ok(place.top >= 0, `${name}: inside the area at the top`)
        if (place.maxWidth < readable || area.height - place.top < 2 * target) assert.ok(place.compact, `${name}: a short row uses the short words`)
        if (zoomed) assert.equal(place.top < zoomOut.bottom && place.left + place.maxWidth > zoomOut.left - 0.5, false, `${name}: never under Zoom out`)
        assert.deepEqual(saveActionPlacement(area, side, zoomed, saveActionText[kind]), place, `${name}: the same size every render`)
        for (let typeSize = 0; typeSize < typeSizes.small.length; typeSize += 1) {
          const { bottom, smallest } = layOut(kind, place, typeSize)
          if (bottom > area.height) overhangs.set(name, Math.max(overhangs.get(name) ?? 0, Math.round(bottom - area.height)))
          if (typeSize >= 3) assert.ok(smallest >= 1, `${name}: never below the base size`)
        }
        // Whatever words are drawn, VoiceOver hears the full ones.
        assert.equal(button.props.accessibilityLabel, saveActionText[kind].action)
        assert.ok(button.props.accessibilityHint?.startsWith(`${saveActionText[kind].status}. `))
      }
    }
  }
  assert.deepEqual(Object.fromEntries([...overhangs].slice(0, 12)), {}, `${overhangs.size} places overhang the canvas area (points past its bottom edge)`)
})

// At large text sizes the action grows with its words: no fixed height, no single-line cut-off or shrinking, and the
// text cap rises with the room (the sizes in the check above).
await check('the save action grows with large text instead of clipping or shrinking its words', async () => {
  const cap = (area: { width: number; height: number }, zoomed = false, kind: typeof kinds[number] = 'retry') => {
    const place = saveActionPlacement(area, Math.min(area.width, area.height), zoomed, saveActionText[kind])
    layOut(kind, place, 11)
    const style = flatten(button.props.style)
    assert.equal(style.height, undefined, 'no fixed height')
    assert.equal(style.minHeight, theme.target.child, 'still at least a child target')
    assert.ok(Number(style.paddingVertical) > 0, 'with padding around the words')
    assert.equal(button.texts.length, 2)
    for (const text of button.texts) {
      assert.equal(text.numberOfLines, undefined, 'words wrap rather than being cut off')
      assert.equal(text.adjustsFontSizeToFit, undefined, 'and are never shrunk')
      assert.equal(text.maxFontSizeMultiplier, place.maxTextScale)
    }
    return { compact: place.compact, maxTextScale: place.maxTextScale }
  }
  const phone = cap({ width: 390, height: 470 })
  assert.equal(phone.compact, false)
  assert.ok(phone.maxTextScale > 3, `a phone canvas lets the words reach about the largest text size (${phone.maxTextScale})`)
  assert.deepEqual(cap({ width: 390, height: 120 }), { compact: true, maxTextScale: 1.6 }, 'a short row keeps the smaller cap')
  for (const kind of kinds) {
    const beside = cap({ width: 480, height: 230 }, true, kind)
    assert.ok(!beside.compact && beside.maxTextScale >= 1.6, `a zoomed landscape lesson keeps the full words beside Zoom out (${kind})`)
    assert.ok(cap({ width: 149, height: 149 }, true, kind).maxTextScale >= 1.3, `the smallest lesson still grows its words (${kind})`)
  }
})
