// Hiding the outline (2.0 drawing screen), end to end in Node: the real editor hook, canvas callbacks, drawing document,
// thumbnail, Photos export, library, record files, backup and restore. Views are recorded as elements, not drawn.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import * as captureUtils from '../mobile/captureUtils'
import { documentCapture } from '../mobile/nativeSafetyModel'
import * as practiceStorageModel from '../mobile/practiceStorageModel'
import type { PracticeSource, PracticeStroke, SavedPracticeSession } from '../mobile/practiceStorageModel'
import { drawingCopy, newDrawing } from '../mobile/src/data/drawingSession'
import { normalizePreviousWorkSession } from '../mobile/src/data/previousWork'
import { guideName, toggleGuide, withGuideOpacity } from '../mobile/src/features/draw/guideVisibility'
import * as guideVisibility from '../mobile/src/features/draw/guideVisibility'
import * as drawingToolsModel from '../mobile/src/features/draw/drawingToolsModel'
import { theme } from '../mobile/src/ui/theme'
import { mountCanvas } from './native-canvas-harness'
import { check, createDisk, failed, mountEditor, openLibrary, passed, relaunchRead, settle } from './native-draw-save-fixtures'
import { backupJson, nativeEnv, recordRoot, withinTurns } from './native-storage-fakes'
import { createHookRuntime, loadHookModule, stubbedModules } from './paper-hook-harness'

const outline = '<svg viewBox="0 0 9 9"><path d="M 1 1 L 8 8 Z"/></svg>'
const fish = () => newDrawing({ kind: 'drawing', drawingId: 'fish', drawingName: 'Fish', drawingTheme: 'Ocean' })
const fill: PracticeStroke = { kind: 'fill', path: 'M 1 1 L 9 1 L 9 9 Z', color: '#F19B23', width: 1, opacity: 1, mode: 'draw' }
const tail: PracticeStroke = { path: 'M 5 5 L 9 9', color: '#2959C4', width: 16, opacity: 0.62, mode: 'draw' }
const star: SavedPracticeSession['stickers'][number] = { stickerId: 'star', kind: 'shape', label: 'Star', svg: '<svg></svg>', x: 1, y: 1, width: 80, height: 80, rotation: 0, opacity: 1 }
const photo = (): SavedPracticeSession => newDrawing({
  kind: 'upload', drawingId: 'my-photo', drawingName: 'My photo', drawingTheme: 'Local image', uploadedImage: { uri: 'file:///a.png', name: 'My photo' },
})
/** The record as JSON would hold it, without the times a save changes. */
const look = (session: SavedPracticeSession | null | undefined) => session && JSON.parse(JSON.stringify({ ...session, updatedAt: '' })) as SavedPracticeSession

type Element = { type: unknown; props: Record<string, unknown> }
const jsx = (type: unknown, props: Record<string, unknown>): Element => ({ type, props })
const jsxRuntime = { jsx, jsxs: jsx, Fragment: 'Fragment' }
const flatten = (style: unknown): Record<string, unknown> => Array.isArray(style) ? Object.assign({}, ...style.map(flatten)) : (style || {}) as Record<string, unknown>
const native = {
  StyleSheet: { create: <T,>(styles: T) => styles, absoluteFill: {}, hairlineWidth: 1 }, View: 'View', Image: 'Image', ScrollView: 'ScrollView',
}
/** Every element in a tree, parents first, opening the components named in `open`. */
function elements(node: unknown, open: readonly unknown[] = []): Element[] {
  if (Array.isArray(node)) return node.flatMap((child) => elements(child, open))
  if (!node || typeof node !== 'object' || !('props' in node)) return []
  const element = node as Element
  if (open.includes(element.type)) return elements((element.type as (props: unknown) => unknown)(element.props), open)
  return [element, ...elements(element.props.children, open)]
}

const { DrawingDocument } = loadHookModule<typeof import('../mobile/src/features/draw/DrawingDocument')>('mobile/src/features/draw/DrawingDocument.tsx', {
  react: { memo: <T,>(component: T) => component }, 'react/jsx-runtime': jsxRuntime, 'react-native': native,
  'react-native-svg': { SvgXml: 'SvgXml' }, '../../../KeepsakeStamp': { KeepsakeStampBadge: 'KeepsakeStampBadge' },
  '../../data/drawingPhotos': { currentDrawingImageUri: (uri: string) => uri }, '../../ui/theme': { theme }, './PracticeInk': { PracticeInk: 'PracticeInk' },
})
type DocumentProps = Parameters<typeof DrawingDocument>[0]
/** What a saved drawing shows: the opacity of each guide layer, and everything that isn't the guide. */
function shown(session: SavedPracticeSession, props: Partial<DocumentProps> = {}) {
  const all = elements((DrawingDocument as unknown as (props: DocumentProps) => unknown)({ side: 300, session, guideSvg: outline, ...props }))
  const isGuide = (node: unknown) => elements(node).some(({ type, props: value }) =>
    (type === 'SvgXml' && value.xml === outline) || (type === 'Image' && (value.source as { uri: string }).uri === session.source.uploadedImage?.uri))
  return {
    guides: all.slice(1).filter((element) => element.type === 'View' && isGuide(element)).map(({ props: { style } }) => flatten(style).opacity),
    ink: all.filter(({ type }) => type === 'PracticeInk').map(({ props: { strokes } }) => strokes),
    stickers: all.filter(({ type, props: { xml } }) => type === 'SvgXml' && xml === star.svg).length,
    stamps: all.filter(({ type }) => type === 'KeepsakeStampBadge').map(({ props: { stamp } }) => stamp),
    all,
  }
}

await check('the toggle hides both guide layers and shows them again at the same strength, with ink, fills and stickers untouched', async () => {
  const before: SavedPracticeSession = { ...fish(), guideOpacity: 0.31, strokes: [fill, tail], stickers: [star], stamp: 'sun' }
  const hidden = toggleGuide(before)
  assert.deepEqual(shown(before).guides, [0.31, 0.62])
  assert.deepEqual(shown(hidden).guides, [], 'neither layer is drawn')
  for (const session of [before, hidden]) {
    const { ink, stickers, stamps } = shown(session)
    assert.deepEqual(ink, [[fill, tail]])
    assert.equal(stickers, 1, 'a legacy sticker stays')
    assert.deepEqual(stamps, ['sun'])
  }
  assert.equal(hidden.strokes, before.strokes, 'the same marks array: not an edit to Undo, and Redo stays')
  assert.equal(hidden.guideOpacity, 0.31)
  assert.deepEqual(look(toggleGuide(hidden)), look(before), 'showing it again restores the drawing exactly')
  assert.deepEqual(shown(toggleGuide(hidden)).guides, [0.31, 0.62])
})

await check('an uploaded photo hides too, and a lesson keeps its own art', async () => {
  const upload = photo()
  assert.equal(guideName(upload), 'Photo')
  assert.equal(guideName(fish()), 'Outline')
  assert.deepEqual(shown(upload).guides, [0.24])
  assert.deepEqual(shown(toggleGuide(upload)).guides, [])
  const lesson = shown(toggleGuide(fish()), { guideSvg: undefined, guideLayer: jsx('LessonArt', {}) as never })
  assert.equal(lesson.all.filter(({ type }) => type === 'LessonArt').length, 1)
})

await check('choosing a strength shows a hidden guide at that strength', async () => {
  const hidden = toggleGuide(fish())
  assert.equal(withGuideOpacity(hidden, hidden.guideOpacity), hidden, 'the slider settling where it was changes nothing')
  const stronger = withGuideOpacity(hidden, 0.5)
  assert.deepEqual(shown(stronger).guides, [0.5, 0.78])
})

await check('Fill still works with the outline hidden', async () => {
  const canvas = mountCanvas({ ...toggleGuide(fish()), brushToolId: 'fill' }, { fill: true })
  await settle()
  canvas.down({ id: 1, x: 100, y: 100 })
  canvas.up({ id: 1, x: 100, y: 100 })
  await settle()
  assert.deepEqual(canvas.strokes.map(({ kind }) => kind), ['fill'])
  const source = readFileSync(new URL('../mobile/src/features/draw/DrawScreen.tsx', import.meta.url), 'utf8')
  assert.match(source, /<DrawingCanvas [^>]*guideSvg=\{guideSvg\}/, 'the canvas always gets the guide, because Fill reads its boundaries')
})

await check('fill, hide, draw, undo, close and relaunch: the outline stays hidden, then shows at the same strength', async () => {
  const { io } = createDisk()
  const first = openLibrary(io)
  const other = fish()
  const beside = mountEditor(first.library, other, false)
  beside.stroke('other')
  assert.equal(await beside.view.save(), 'saved')
  const otherBefore = look(await relaunchRead(io, other.sessionId))

  const initial = fish()
  const editor = mountEditor(first.library, initial, false)
  const add = (stroke: PracticeStroke) => { editor.view.change((value) => ({ ...value, strokes: [...value.strokes, stroke] })); editor.render() }
  editor.view.change((value) => withGuideOpacity(value, 0.4))
  add(fill)
  editor.view.change(toggleGuide)
  add(tail)
  add(tail)
  editor.view.change((value) => ({ ...value, strokes: value.strokes.slice(0, -1) })) // Undo
  assert.equal(editor.render().session.guideHidden, true, 'Undo takes the last mark, not the hiding')
  assert.equal(await editor.view.saveLatest((value) => ({ ...value, finishedAt: '2026-12-19T00:00:00.000Z' })), 'saved') // Done
  editor.unmount()

  const saved = await relaunchRead(io, initial.sessionId)
  assert.equal(saved?.guideHidden, true)
  assert.deepEqual(look(saved)?.strokes, look({ ...initial, strokes: [fill, tail] })?.strokes)
  assert.deepEqual(shown(saved!).guides, [])

  const second = openLibrary(io)
  const reopened = mountEditor(second.library, (await second.library.readDrawing(initial.sessionId))!, true)
  assert.equal(reopened.view.session.guideHidden, true, 'reopening keeps it hidden')
  reopened.view.change(toggleGuide)
  reopened.render()
  assert.equal(await reopened.view.save(), 'saved', 'the editor still recognizes its own record')
  const again = await relaunchRead(io, initial.sessionId)
  assert.equal(again && 'guideHidden' in again, false, 'a visible guide adds nothing to the record')
  assert.deepEqual(shown(again!).guides, [0.4, 0.78])
  assert.deepEqual(look(await relaunchRead(io, other.sessionId)), otherBefore, 'another drawing is unaffected')
})

await check('a copy keeps the outline hidden, and Start over and new pictures show it', async () => {
  const { io } = createDisk()
  const { library, storage } = openLibrary(io)
  const original = { ...toggleGuide(fish()), strokes: [fill], guideOpacity: 0.4 }
  assert.equal(await library.saveNewDrawing(original), true)
  assert.equal(await library.copyDrawing(original), true)
  const all = await storage.loadPreviousWorkSessions()
  assert.deepEqual(all.map(({ guideHidden, guideOpacity }) => [guideHidden, guideOpacity]), [[true, 0.4], [true, 0.4]])
  assert.equal(drawingCopy(fish()).guideHidden, undefined)

  const editor = mountEditor(library, (await library.readDrawing(original.sessionId))!, true)
  assert.equal(await editor.view.clear(), 'cleared')
  assert.equal(editor.render().session.guideHidden, undefined)
  assert.equal(fish().guideHidden, undefined)
})

await check('older drawings read as visible and unchanged, and a damaged value costs nothing else', async () => {
  const old = { ...fish(), guideOpacity: 0.5, strokes: [fill, tail], stickers: [star] }
  const read = normalizePreviousWorkSession(JSON.parse(JSON.stringify(old)))!
  assert.equal('guideHidden' in read, false, 'reading an older record adds no field')
  assert.deepEqual(shown(read).guides, [0.5, 0.78])
  for (const guideHidden of [false, null, 'yes', 1]) {
    assert.deepEqual(look(normalizePreviousWorkSession({ ...JSON.parse(JSON.stringify(old)), guideHidden })), look(read))
  }
})

await check('backup and restore keep each drawing’s own choice, and an older backup restores visible', async () => {
  const restore = (env: ReturnType<typeof nativeEnv>, json: string) => withinTurns(env.backupModule(json).pickAndRestoreDrawingBackup(), 'restore')
  const read = (env: ReturnType<typeof nativeEnv>, id: string) => env.native.previousWorkStorage.readPreviousWorkSession(id)
  const hidden = { ...toggleGuide(fish()), guideOpacity: 0.4, strokes: [fill, tail], stickers: [star] }
  const visible = { ...fish(), strokes: [fill] }
  const json = await backupJson({ drawings: [hidden, visible] })
  assert.equal(JSON.parse(json).version, 1, 'the backup format is unchanged')
  const env = nativeEnv()
  assert.equal((await restore(env, json))?.added, 2)
  assert.deepEqual(look(await read(env, hidden.sessionId)), look(normalizePreviousWorkSession(hidden)))
  assert.equal((await read(env, hidden.sessionId))?.guideHidden, true)
  assert.equal((await read(env, visible.sessionId))?.guideHidden, undefined)
  assert.ok([...env.files].some(([uri, raw]) => uri.startsWith(recordRoot) && raw.includes('"guideHidden":true')), 'the record on disk has it')
  assert.equal((await restore(env, json))?.unchanged, 2, 'a repeated restore changes nothing')

  // A backup made before this field existed, restored to a fresh device and over a hidden drawing here.
  const before = { ...JSON.parse(await backupJson({ drawings: [{ ...hidden, guideHidden: undefined }] })) }
  assert.equal(JSON.stringify(before).includes('guideHidden'), false)
  const fresh = nativeEnv()
  assert.equal((await restore(fresh, JSON.stringify(before)))?.added, 1)
  assert.deepEqual(shown((await read(fresh, hidden.sessionId))!).guides, [0.4, 0.78])
  assert.equal((await restore(env, JSON.stringify(before)))?.unchanged, 1)
  assert.equal((await read(env, hidden.sessionId))?.guideHidden, true, 'an older backup never undoes a choice made here')
})

await check('the thumbnail in My drawings, on Home and in Done matches the saved choice', async () => {
  const { DrawingThumbnail } = loadHookModule<typeof import('../mobile/src/features/drawings/DrawingThumbnail')>('mobile/src/features/drawings/DrawingThumbnail.tsx', {
    react: { memo: <T,>(component: T) => component }, 'react/jsx-runtime': jsxRuntime, 'react-native': native,
    '../../data/catalog': { lineForSource: () => ({}) }, '../../data/drawingPhotos': { currentDrawingImageUri: (uri: string) => uri },
    '../../data/usePictureLine': { usePictureLine: () => ({ status: 'ready', xml: outline }) },
    '../draw/DrawingDocument': { DrawingDocument }, '../picture/PictureLineFeedback': {},
  })
  const guides = (session: SavedPracticeSession) => {
    const thumbnail = (DrawingThumbnail as unknown as (props: object) => Element)({ side: 84, session })
    return elements((thumbnail.type as (props: unknown) => unknown)(thumbnail.props), [DrawingDocument]).filter(({ type, props: { xml } }) => type === 'SvgXml' && xml === outline).length
  }
  assert.equal(guides({ ...fish(), strokes: [fill] }), 2)
  assert.equal(guides({ ...toggleGuide(fish()), strokes: [fill] }), 0)
})

await check('Save to Photos exports the hidden guide as hidden, without waiting for a photo it never draws', async () => {
  async function exported(session: SavedPracticeSession) {
    const runtime = createHookRuntime()
    const refs: { current: unknown }[] = []
    const alerts: string[] = []
    let photos = 0
    let keys: readonly string[] = []
    const { usePhotoExport } = loadHookModule<typeof import('../mobile/src/features/draw/usePhotoExport')>('mobile/src/features/draw/usePhotoExport.tsx', {
      react: { ...runtime.React, useRef: (initial: unknown) => { const ref = runtime.React.useRef(initial); refs.push(ref); return ref } },
      'react/jsx-runtime': jsxRuntime,
      'react-native': { ...native, Alert: { alert: (title: string) => { alerts.push(title) } }, PixelRatio: { get: () => 2 } },
      'react-native-view-shot': { captureRef: async () => 'file:///shot.png', releaseCapture: () => undefined },
      '../../../captureUtils': { ...captureUtils, createCaptureReadiness: (wanted: readonly string[]) => { keys = wanted; return captureUtils.createCaptureReadiness(wanted, 50) } },
      '../../../nativeSafetyModel': { documentCapture },
      '../../data/catalog': { lineForSource: () => ({}) },
      '../../data/drawingPhotos': { currentDrawingImageUri: (uri: string) => uri, requestDrawingPhotoExport: async () => true, saveToLibraryAsync: async () => { photos += 1 } },
      '../../data/usePictureLine': { readPictureLine: async () => ({ status: 'ready', xml: outline }) },
      './DrawingDocument': { DrawingDocument }, './createInkExport': { createInkExport: () => undefined },
    }, { requestAnimationFrame: (run: () => void) => setImmediate(run) })
    const saving = runtime.render(usePhotoExport).saveToPhotos(session)
    refs[0].current = {} // The offscreen view, once mounted.
    let { captureView } = runtime.render(usePhotoExport)
    for (let i = 0; i < 50 && !captureView; i += 1) {
      await settle(1)
      captureView = runtime.render(usePhotoExport).captureView
    }
    const documents = elements(captureView).filter(({ type }) => type === DrawingDocument)
    // The document decodes what it draws, and only that, as Image.onLoad would.
    for (const { props } of elements(documents, [DrawingDocument])) (props.onLoad as undefined | (() => void))?.()
    await saving
    return { guides: shown(documents[0].props.session as SavedPracticeSession).guides, keys, photos, alerts }
  }
  assert.deepEqual(await exported({ ...fish(), strokes: [fill] }), { guides: [0.24, 0.48], keys: [], photos: 1, alerts: ['Saved to Photos'] })
  assert.deepEqual(await exported({ ...toggleGuide(fish()), strokes: [fill] }), { guides: [], keys: [], photos: 1, alerts: ['Saved to Photos'] })
  assert.deepEqual(await exported(photo()), { guides: [0.24], keys: ['guide-base'], photos: 1, alerts: ['Saved to Photos'] })
  assert.deepEqual(await exported(toggleGuide(photo())), { guides: [], keys: [], photos: 1, alerts: ['Saved to Photos'] })
})

const { PressTarget } = loadHookModule<typeof import('../mobile/src/ui/PressTarget')>('mobile/src/ui/PressTarget.tsx', {
  'react/jsx-runtime': jsxRuntime, 'react-native': { Pressable: 'Pressable' }, 'expo-haptics': { impactAsync: async () => undefined, ImpactFeedbackStyle: {} },
  'react-native-reanimated': { __esModule: true, default: { createAnimatedComponent: () => 'Pressable' }, useSharedValue: () => ({}), useAnimatedStyle: () => ({}) },
  './theme': { theme }, './useReduceMotion': { useReduceMotion: () => true },
})
const { GuideSwitch } = loadHookModule<typeof import('../mobile/src/features/draw/GuideSwitch')>('mobile/src/features/draw/GuideSwitch.tsx', {
  'react/jsx-runtime': jsxRuntime, 'react-native': native, '../../ui/Icon': { Icon: 'Icon' }, '../../ui/Text': { Text: 'Text' },
  '../../ui/icons': { EyeIcon: 'Eye', EyeSlashIcon: 'EyeSlash' }, '../../ui/PressTarget': { PressTarget }, '../../ui/theme': { theme }, './guideVisibility': guideVisibility,
})
const tools = loadHookModule<typeof import('../mobile/src/features/draw/DrawTools')>('mobile/src/features/draw/DrawTools.tsx', {
  react: {}, 'react/jsx-runtime': jsxRuntime, 'react-native': native, '../../../practiceStorageModel': practiceStorageModel,
  '../../ui/CanvasButton': { CanvasButton: 'CanvasButton' }, '../../ui/Icon': { Icon: 'Icon' }, '../../ui/icons': {},
  '../../ui/PressTarget': { PressTarget }, '../../ui/theme': { theme }, './GuideSwitch': { GuideSwitch },
  './brushPresentation': { brushGlyphs: {}, drawingBrushes: [{ id: 'marker', label: 'Marker' }] }, './crayonShades': {},
  './drawingToolsModel': drawingToolsModel,
})

await check('the Outline switch is an icon and a word in a fixed child-size target, announced as on or off', async () => {
  const draw = (session: SavedPracticeSession, options: { compact: boolean; vertical: boolean; busy: boolean }) => {
    let presses = 0
    const all = elements(tools.DrawTools({
      session, lastBrush: 'marker', lastStrokeBrush: 'marker', fillAvailable: true, canRedo: false, ...options,
      onBrushTray() {}, onSize() {}, onTool() {}, onUndo() {}, onRedo() {}, onDone() {}, onGuide: () => { presses += 1 },
    }), [GuideSwitch, PressTarget])
    const index = all.findIndex(({ props }) => props.accessibilityRole === 'switch')
    const place = all.filter(({ type, props }) => type === 'CanvasButton' || props.accessibilityRole).findIndex(({ props }) => props.accessibilityRole === 'switch')
    const button = all[index]
    ;(button.props.onPress as () => void)()
    assert.equal(presses, 1)
    const inside = elements(button.props.children)
    return { place, props: button.props, style: flatten(button.props.style), glyph: inside.find(({ type }) => type === 'Icon')?.props.glyph, text: inside.find(({ type }) => type === 'Text')?.props }
  }
  for (const compact of [true, false]) for (const vertical of [true, false]) {
    const on = draw(fish(), { compact, vertical, busy: false })
    const off = draw(toggleGuide(fish()), { compact, vertical, busy: false })
    for (const { props, style, text } of [on, off]) {
      assert.equal(props.accessibilityLabel, 'Outline')
      assert.equal(text?.children, 'Outline', 'the word VoiceOver and Voice Control use is the word on screen')
      assert.deepEqual([style.width, style.height], [theme.target.child, theme.target.child])
      assert.ok(theme.type.small.fontSize * (text!.maxFontSizeMultiplier as number) <= 15, 'large text keeps the word inside the target')
    }
    assert.deepEqual([on.props.accessibilityState, off.props.accessibilityState].map((state) => (state as { checked: boolean }).checked), [true, false])
    assert.deepEqual([on.glyph, off.glyph], ['Eye', 'EyeSlash'])
    assert.notEqual(on.props.accessibilityHint, off.props.accessibilityHint)
    assert.equal(on.place, off.place, 'it never moves')
  }
  assert.equal(draw(photo(), { compact: true, vertical: false, busy: false }).text?.children, 'Photo')
  assert.equal(draw(fish(), { compact: true, vertical: false, busy: true }).props.disabled, true)
  const plain = elements(jsx(PressTarget, { children: null }), [PressTarget])[0]
  assert.equal(plain.props.accessibilityRole, 'button', 'other targets stay buttons')
})

type More = { guideHint?: string; guideOpacity: number; onOpacity: (value: number) => void }
/** The real drawing screen at one window size. `guide` is the picture's line art: a blank page has none. */
async function openScreen(source: PracticeSource, { width = 390, height = 844, fontScale = 1, guide = outline } = {}) {
  const state: { session: SavedPracticeSession; more?: More } = { session: { ...newDrawing(source), strokes: [fill] } }
  let active = createHookRuntime()
  const React = new Proxy({}, { get: (_target, name) => (active.React as unknown as Record<string | symbol, unknown>)[name] })
  const { default: DrawScreen } = loadHookModule<typeof import('../mobile/src/features/draw/DrawScreen')>('mobile/src/features/draw/DrawScreen.tsx', stubbedModules({
    react: React, 'react/jsx-runtime': jsxRuntime,
    'react-native': { ...native, useWindowDimensions: () => ({ width, height, fontScale }), Platform: { OS: 'ios' }, AppState: { addEventListener: () => ({ remove() {} }) } },
    'expo-router': { useLocalSearchParams: () => ({ id: 'fish' }), useNavigation: () => ({}), useFocusEffect: () => undefined, router: { push() {} } },
    'react-native-safe-area-context': { SafeAreaView: 'SafeAreaView', useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) },
    'react-native-gesture-handler': { Gesture: { Pan: () => ({ activeOffsetY: () => ({ failOffsetX: () => ({ onEnd: () => ({}) }) }) }) } },
    '../../data/usePictureLine': { usePictureLine: () => ({ status: 'ready', xml: guide }) },
    '../../data/catalog': { resolvePicture: () => ({}), sourceForPicture: () => source, paramsForSource: () => ({}), lineForSource: () => ({}) },
    '../../data/nativeStorage': { drawingToolPreference: { read: async () => ({ value: drawingToolsModel.emptyDrawingToolPreferences }), update: async () => undefined } },
    '../../data/drawingLibrary': { newDrawing }, '../../ui/theme': { theme }, './DrawTools': { DrawTools: 'DrawTools', ColorRail: 'ColorRail' }, './DrawingCanvas': { DrawingCanvas: 'DrawingCanvas' },
    '../../ui/CanvasButton': { CanvasButton: 'CanvasButton' }, '../../ui/PageHeader': { PageHeader: 'PageHeader' }, './crayonShades': { selectedCrayon: () => 0 },
    './canvasFeedback': { editorSurface: () => ({ canvasDisabled: false }) }, './guideVisibility': guideVisibility,
    './drawingToolsModel': drawingToolsModel, './fillGuide': { supportsFill: (svg: string, uploaded: boolean) => Boolean(svg) && !uploaded },
    './drawMoreState': { useDrawMore: () => ({ setMore: (value: More) => { state.more = value } }) },
    './useDrawSession': { useDrawSession: () => ({ session: state.session, change: (update: (value: SavedPracticeSession) => SavedPracticeSession) => { state.session = update(state.session) } }) },
  }))
  // DrawScreen, NewDrawing and PrepareDrawing each hand over to the next; the last one waits for the saved tool choice.
  let screen: Element = jsx(DrawScreen, {})
  for (let step = 0; step < 3; step += 1) {
    active = createHookRuntime()
    const open = () => active.render(screen.type as (props: unknown) => Element, screen.props)
    open()
    await settle(1)
    screen = open()
  }
  active = createHookRuntime()
  const render = () => elements(active.render(screen.type as (props: unknown) => unknown, screen.props))
  const find = (type: string) => render().find((element) => element.type === type)!
  return Object.assign(state, {
    render, find,
    openMore() {
      const button = elements(find('PageHeader').props.trailing).find(({ props }) => props.label === 'More')!
      ;(button.props.onPress as () => void)()
      return state.more!
    },
  })
}

await check('the drawing screen connects the switch and the strength slider to this drawing only', async () => {
  const screen = await openScreen(fish().source)
  const toggle = () => (screen.find('DrawTools').props.onGuide as () => void)()
  toggle()
  assert.equal(screen.session.guideHidden, true)
  assert.deepEqual(screen.session.strokes, [fill])
  toggle()
  assert.equal(screen.session.guideHidden, undefined)
  toggle()
  const more = screen.openMore()
  assert.equal(more.guideHint, 'Move this to show the hidden outline again.')
  more.onOpacity(0.5)
  assert.deepEqual([screen.session.guideHidden, screen.session.guideOpacity], [undefined, 0.5])
})

if (failed.length) {
  console.error(`Guide visibility: ${failed.length} failed, ${passed.length} passed\n- ${failed.join('\n- ')}`)
  process.exit(1)
}
console.log(`Guide visibility: ${passed.length} cases passed (synthetic data; elements recorded, no device render)\n- ${passed.join('\n- ')}`)
