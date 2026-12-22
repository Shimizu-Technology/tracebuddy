// Hiding the outline (2.0 drawing screen), end to end in Node: the real editor hook, canvas callbacks, drawing document,
// thumbnail, Photos export, library, record files, backup and restore. Views are recorded as elements, not drawn.
import assert from 'node:assert/strict'

import * as captureUtils from '../mobile/captureUtils'
import { documentCapture } from '../mobile/nativeSafetyModel'
import * as practiceStorageModel from '../mobile/practiceStorageModel'
import type { PracticeSource, PracticeStroke, SavedPracticeSession } from '../mobile/practiceStorageModel'
import * as blankPage from '../mobile/src/data/blankPage'
import * as paperCopyIdentity from '../mobile/src/data/paperCopyIdentity'
import * as catalog from '../mobile/src/data/catalog'
import type { PictureLine } from '../mobile/src/data/pictureLineModel'
import { drawingCopy, newDrawing } from '../mobile/src/data/drawingSession'
import { isWorthKeeping } from '../mobile/src/data/drawingWork'
import { normalizePreviousWorkSession } from '../mobile/src/data/previousWork'
import * as finishDestinationModel from '../mobile/src/features/done/finishDestinationModel'
import { guideName, toggleGuide, withGuideOpacity } from '../mobile/src/features/draw/guideVisibility'
import * as guideVisibility from '../mobile/src/features/draw/guideVisibility'
import * as drawingToolsModel from '../mobile/src/features/draw/drawingToolsModel'
import * as exportRevision from '../mobile/src/features/photos/exportRevision'
import type { PhotoSaveInputs } from '../mobile/src/features/photos/photoSession'
import { theme } from '../mobile/src/ui/theme'
import { mountCanvas } from './native-canvas-harness'
import { layout, targets } from './native-layout-harness'
import { check, createDisk, failed, mountEditor, openLibrary, passed, relaunchRead, settle } from './native-draw-save-fixtures'
import { backupJson, nativeEnv, recordRoot, withinTurns } from './native-storage-fakes'
import { createHookRuntime, loadHookModule, stubbedModules } from './paper-hook-harness'
import { mount as mountPhotos } from './photo-approval-session-harness'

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
  '../../data/drawingPhotos': { currentDrawingImageUri: (uri: string) => uri }, '../../data/paperCopyIdentity': paperCopyIdentity, '../../ui/theme': { theme }, './PracticeInk': { PracticeInk: 'PracticeInk' },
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

await check('a Fill tap makes the same mark with the outline hidden or visible', async () => {
  async function tapped(session: SavedPracticeSession) {
    const canvas = mountCanvas({ ...session, brushToolId: 'fill' }, { fill: true })
    await settle()
    canvas.down({ id: 1, x: 100, y: 100 })
    canvas.up({ id: 1, x: 100, y: 100 })
    await settle()
    return canvas.strokes
  }
  const drawing = fish()
  const visible = await tapped(drawing)
  assert.deepEqual(visible.map(({ kind }) => kind), ['fill'])
  assert.deepEqual(await tapped(toggleGuide(drawing)), visible)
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

await check('Save to Photos previews and exports the hidden guide as hidden, without waiting for a photo it never draws', async () => {
  /** Opens every component in a tree, so a preview made of nested components shows what it draws. */
  function expand(node: unknown): Element[] {
    if (Array.isArray(node)) return node.flatMap(expand)
    if (!node || typeof node !== 'object' || !('props' in node)) return []
    const element = node as Element
    if (typeof element.type === 'function') return expand((element.type as (props: unknown) => unknown)(element.props))
    return [element, ...expand(element.props.children)]
  }
  const load = (all: Element[]) => { for (const { props } of all) (props.onLoad as undefined | (() => void))?.() }

  async function exported(session: SavedPracticeSession) {
    const runtime = createHookRuntime()
    const previewRuntime = createHookRuntime()
    const refs: { current: unknown }[] = []
    let keys: readonly string[] = []
    let previewKeys: readonly string[] = []
    let inputs!: PhotoSaveInputs & { renderPreview: (side: number, events: { onReady: () => void; onError: () => void }) => unknown }
    const readiness = (record: (wanted: readonly string[]) => void) => ({
      ...captureUtils, createCaptureReadiness: (wanted: readonly string[]) => { record(wanted); return captureUtils.createCaptureReadiness(wanted, 50) },
    })
    const shared = {
      'react/jsx-runtime': jsxRuntime, '../../data/catalog': { lineForSource: () => ({}) },
      '../../data/drawingPhotos': { currentDrawingImageUri: (uri: string) => uri }, '../../data/paperCopyIdentity': paperCopyIdentity,
      '../../data/photoSanitizer': { stageCleanPhotoForExport: async (uri: string) => ({ uri, release: async () => undefined }) }, './DrawingDocument': { DrawingDocument },
    }
    const previewUtils = readiness((wanted) => { previewKeys = wanted })
    const ApprovalPreview = loadHookModule<typeof import('../mobile/src/features/draw/ApprovalPreview')>('mobile/src/features/draw/ApprovalPreview.tsx', {
      ...shared, react: previewRuntime.React, 'react-native': native, '../../../captureUtils': previewUtils,
      '../../data/usePictureLine': { usePictureLine: () => ({ status: 'ready', xml: outline }) },
      '../photos/usePreviewReadiness': loadHookModule('mobile/src/features/photos/usePreviewReadiness.ts', { react: previewRuntime.React, '../../../captureUtils': previewUtils }),
    })
    const { usePhotoExport } = loadHookModule<typeof import('../mobile/src/features/draw/usePhotoExport')>('mobile/src/features/draw/usePhotoExport.tsx', {
      ...shared,
      react: { ...runtime.React, useRef: (initial: unknown) => { const ref = runtime.React.useRef(initial); refs.push(ref); return ref } },
      'react-native': { ...native, PixelRatio: { get: () => 2 }, Platform: { OS: 'ios' } },
      'react-native-view-shot': { captureRef: async () => 'file:///shot.png', releaseCapture: () => undefined },
      '../../../captureUtils': readiness((wanted) => { keys = wanted }),
      '../../../nativeSafetyModel': { documentCapture }, '../../data/practiceSource': { drawingTitle: () => '' },
      '../../data/nativeStorage': { previousWorkStorage: { queuePreviousWorkWrite: async (run: () => Promise<unknown>) => run() } },
      '../../data/usePictureLine': { readPictureLine: async () => ({ status: 'ready', xml: outline }) },
      '../photos/exportRevision': exportRevision, './ApprovalPreview': ApprovalPreview, './createInkExport': { createInkExport: () => undefined },
      '../photos/usePhotoSave': { usePhotoSave: (given: typeof inputs) => { inputs = given; return { sheet: null } } },
    }, { requestAnimationFrame: (run: () => void) => setImmediate(run) })
    const render = () => elements(runtime.render(usePhotoExport, session).captureView).filter(({ type }) => type === DrawingDocument)
    render()
    refs[0].current = {} // The offscreen view, once mounted.

    // The production approval session, from the hold to Photos, with the hook's own item, stage and preview.
    const photos = mountPhotos('ios', { item: inputs.item, stage: inputs.stage, enabled: true })
    photos.flow.start()
    await photos.runFrames()
    await photos.answer()
    assert.equal(photos.flow.current.step, 'decide')
    let preview = 'loading'
    const drawn = previewRuntime.render(() => expand(inputs.renderPreview(300, { onReady: () => { preview = 'ready' }, onError: () => { preview = 'error' } })))
    // Each document decodes what it draws, and only that, as Image.onLoad would.
    load(drawn)
    await settle(1)
    assert.equal(preview, 'ready', 'the preview answers from what it draws, so Save enables')
    previewRuntime.unmount()
    photos.flow.previewReady(photos.flowId(), inputs.item!.revision)
    const saving = photos.flow.decide(photos.flowId())
    let documents = render()
    for (let i = 0; i < 50 && !documents.length; i += 1) {
      await settle(1)
      documents = render()
    }
    load(elements(documents, [DrawingDocument]))
    await saving
    await settle(1)
    return {
      guides: shown(documents[0].props.session as SavedPracticeSession).guides, keys, previewKeys,
      photos: photos.native.saved.map(({ file }) => file), step: photos.flow.current.step,
    }
  }
  const saved = { photos: ['file:///shot.png'], step: 'saved' }
  assert.deepEqual(await exported({ ...fish(), strokes: [fill] }), { guides: [0.24, 0.48], keys: [], previewKeys: [], ...saved })
  assert.deepEqual(await exported({ ...toggleGuide(fish()), strokes: [fill] }), { guides: [], keys: [], previewKeys: [], ...saved })
  assert.deepEqual(await exported(photo()), { guides: [0.24], keys: ['guide-base'], previewKeys: ['guide-base'], ...saved })
  assert.deepEqual(await exported(toggleGuide(photo())), { guides: [], keys: [], previewKeys: [], ...saved })

  // #167 (from #141 merge review): assert the rendered "Saved to Photos" heading and copy in PhotoSaveSheet's saved step.
  const sheetRuntime = createHookRuntime()
  const { PhotoSaveSheet } = loadHookModule<typeof import('../mobile/src/features/photos/PhotoSaveSheet')>('mobile/src/features/photos/PhotoSaveSheet.tsx', {
    react: sheetRuntime.React,
    'react/jsx-runtime': jsxRuntime,
    'react-native': {
      ...native,
      AccessibilityInfo: { announceForAccessibility: () => undefined, setAccessibilityFocus: () => undefined },
      ActivityIndicator: 'ActivityIndicator',
      Linking: { openSettings: async () => undefined },
      Modal: 'Modal',
      Platform: { OS: 'ios' },
      findNodeHandle: () => null,
      useWindowDimensions: () => ({ width: 390, height: 844 }),
    },
    'react-native-safe-area-context': { useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) },
    '../../../KeepsakeEscape': { __esModule: true, default: 'KeepsakeEscape' },
    '../../ui/Button': { Button: 'Button' },
    '../../ui/Text': { Text: 'Text' },
    '../../ui/theme': { theme },
    '../../ui/useReduceMotion': { useReduceMotion: () => true },
    './photoSaveFlow': { isPhotoSaveBusy: () => false },
    './sheetDismissal': { createSheetDismissal: () => ({ committed: () => false, frame: () => undefined, unmounted: () => undefined, nativeDismissed: () => undefined }) },
    './sheetFocus': { createSheetFocus: () => ({ committed: () => undefined, shown: () => undefined, unmounted: () => undefined }) },
  }, { requestAnimationFrame: () => 0, cancelAnimationFrame: () => undefined })
  const textOf = (value: unknown): string => Array.isArray(value) ? value.map(textOf).join('') : typeof value === 'string' || typeof value === 'number' ? String(value) : ''
  const rendered = elements(sheetRuntime.render(PhotoSaveSheet as never, {
    state: { step: 'saved', flowId: 1 },
    flow: { end: () => undefined, dismiss: () => undefined } as never,
    title: 'Fish',
    revision: 'rev-1',
    renderPreview: () => null,
  } as never))
  sheetRuntime.unmount()
  const header = rendered.find(({ type, props }) => type === 'Text' && props.accessibilityRole === 'header')
  assert.equal(textOf(header?.props.children), 'Saved to Photos', 'PhotoSaveSheet renders the Saved to Photos heading')
  const texts = rendered.filter(({ type }) => type === 'Text').map(({ props }) => textOf(props.children))
  assert.ok(texts.includes('A copy of Fish is in Photos. Your drawing is still in My drawings.'), `PhotoSaveSheet renders the saved copy, got: ${JSON.stringify(texts)}`)
  assert.ok(rendered.some(({ type, props }) => type === 'Button' && props.label === 'Done'), 'PhotoSaveSheet renders the Done button')
})

const { PressTarget } = loadHookModule<typeof import('../mobile/src/ui/PressTarget')>('mobile/src/ui/PressTarget.tsx', {
  'react/jsx-runtime': jsxRuntime, 'react-native': { Pressable: 'Pressable' }, 'expo-haptics': { impactAsync: async () => undefined, ImpactFeedbackStyle: {} },
  'react-native-reanimated': { __esModule: true, default: { createAnimatedComponent: () => 'Pressable' }, useSharedValue: () => ({}), useAnimatedStyle: () => ({}) },
  './theme': { theme }, './useReduceMotion': { useReduceMotion: () => true },
})
const { ToolButton } = loadHookModule<typeof import('../mobile/src/features/draw/ToolButton')>('mobile/src/features/draw/ToolButton.tsx', {
  'react/jsx-runtime': jsxRuntime, 'react-native': native, '../../ui/Icon': { Icon: 'Icon' }, '../../ui/Text': { Text: 'Text' },
  '../../ui/PressTarget': { PressTarget }, '../../ui/theme': { theme },
})
const { GuideSwitch } = loadHookModule<typeof import('../mobile/src/features/draw/GuideSwitch')>('mobile/src/features/draw/GuideSwitch.tsx', {
  'react/jsx-runtime': jsxRuntime, 'react-native': native, '../../ui/icons': { EyeIcon: 'Eye', EyeSlashIcon: 'EyeSlash' },
  '../../ui/theme': { theme }, './guideVisibility': guideVisibility, './ToolButton': { ToolButton },
})
const { CanvasButton } = loadHookModule<typeof import('../mobile/src/ui/CanvasButton')>('mobile/src/ui/CanvasButton.tsx', {
  'react/jsx-runtime': jsxRuntime, 'react-native': native, './Icon': { Icon: 'Icon' }, './PressTarget': { PressTarget }, './Text': { Text: 'Text' }, './theme': { theme },
})
const sizes = loadHookModule<typeof import('../mobile/src/features/draw/BrushSizes')>('mobile/src/features/draw/BrushSizes.tsx', {
  'react/jsx-runtime': jsxRuntime, 'react-native': native, '../../../practiceStorageModel': practiceStorageModel,
  '../../ui/PressTarget': { PressTarget }, '../../ui/theme': { theme },
})
const tools = loadHookModule<typeof import('../mobile/src/features/draw/DrawTools')>('mobile/src/features/draw/DrawTools.tsx', {
  react: {}, 'react/jsx-runtime': jsxRuntime, 'react-native': native, '../../../practiceStorageModel': practiceStorageModel,
  '../../ui/CanvasButton': { CanvasButton }, '../../ui/Icon': { Icon: 'Icon' }, '../../ui/icons': {},
  '../../ui/PressTarget': { PressTarget }, '../../ui/theme': { theme }, './GuideSwitch': { GuideSwitch },
  './brushPresentation': { brushGlyphs: {}, drawingBrushes: [{ id: 'marker', label: 'Marker' }] }, './crayonShades': {},
  './drawingToolsModel': drawingToolsModel, './BrushSizes': sizes, './ToolButton': { ToolButton },
})

/** The components a toolbar is made of, for `elements` and `layout` to open. */
const toolParts: unknown[] = [tools.DrawTools, GuideSwitch, ToolButton, sizes.BrushSizes, sizes.SizeDot, CanvasButton, PressTarget]

await check('the Outline switch is an icon and a word in a child-size target, announced as on or off', async () => {
  const draw = (session: SavedPracticeSession, options: { compact: boolean; vertical: boolean; busy: boolean }) => {
    let presses = 0
    const all = elements(tools.DrawTools({
      session, lastBrush: 'marker', lastStrokeBrush: 'marker', fillAvailable: true, canRedo: false, ...options,
      onBrushTray() {}, onSizeTray() {}, onSize() {}, onTool() {}, onUndo() {}, onRedo() {}, onDone() {}, onGuide: () => { presses += 1 },
    }), toolParts)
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
      assert.deepEqual([style.minWidth, style.minHeight], [theme.target.child, theme.target.child])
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

type More = { sessionId?: string; startOver?: () => Promise<{ remove: (isCurrent: () => boolean) => Promise<string> }>; guideHint?: string; guideOpacity?: number; onOpacity?: (value: number) => void; onPaper?: () => unknown }
/**
 * The real drawing screen at one window size. `guide` is the picture's line art: a blank page has none.
 * `justDraw` opens the route Home's Just Draw card does, with the real catalog choosing the page and its line art.
 */
async function openScreen(source: PracticeSource, { width = 390, height = 844, fontScale = 1, guide = outline, justDraw = false } = {}) {
  const state: { session: SavedPracticeSession; more?: More; clears: unknown[][]; outcome: string } = { clears: [], outcome: 'cleared', session: { ...newDrawing(source), strokes: [fill] } }
  // Just Draw starts from the page the screen itself made, plus one mark.
  let started = !justDraw
  const start = (initial: SavedPracticeSession) => {
    if (!started) state.session = { ...initial, strokes: [tail] }
    started = true
    return state.session
  }
  let active = createHookRuntime()
  const React = new Proxy({}, { get: (_target, name) => (active.React as unknown as Record<string | symbol, unknown>)[name] })
  const { default: DrawScreen } = loadHookModule<typeof import('../mobile/src/features/draw/DrawScreen')>('mobile/src/features/draw/DrawScreen.tsx', stubbedModules({
    react: React, 'react/jsx-runtime': jsxRuntime,
    'react-native': { ...native, useWindowDimensions: () => ({ width, height, fontScale }), Platform: { OS: 'ios' }, AppState: { addEventListener: () => ({ remove() {} }) }, BackHandler: { addEventListener: () => ({ remove() {} }) } },
    'expo-router': { useLocalSearchParams: () => ({ id: justDraw ? blankPage.blankPictureId : 'fish' }), useNavigation: () => ({}), useRoute: () => ({ key: 'draw-stub' }), useFocusEffect: () => undefined, router: { push() {} } },
    'react-native-safe-area-context': { SafeAreaView: 'SafeAreaView', useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) },
    'react-native-gesture-handler': { Gesture: { Pan: () => ({ activeOffsetY: () => ({ failOffsetX: () => ({ onEnd: () => ({}) }) }) }) } },
    '../../data/usePictureLine': { usePictureLine: (from?: { line?: PictureLine }) => ({ status: 'ready', xml: justDraw ? (from?.line as { xml: string }).xml : guide }) },
    '../../data/blankPage': blankPage,
    '../../data/paperCopyIdentity': paperCopyIdentity,
    '../paper/usePhotoLease': { photoHandoff: { hold: () => async () => undefined } },
    '../../data/catalog': justDraw ? catalog : { resolvePicture: () => ({}), sourceForPicture: () => source, paramsForSource: () => ({}), lineForSource: () => ({}) },
    '../../data/nativeStorage': { drawingToolPreference: { read: async () => ({ value: drawingToolsModel.emptyDrawingToolPreferences }), update: async () => undefined } },
    '../../data/drawingLibrary': { newDrawing, isWorthKeeping }, '../../ui/theme': { theme }, '../done/finishDestinationModel': finishDestinationModel, './DrawTools': { DrawTools: 'DrawTools', ColorRail: 'ColorRail' }, './DrawingCanvas': { DrawingCanvas: 'DrawingCanvas' }, './BrushSizes': { BrushSizes: 'BrushSizes' }, './DrawingPickers': { BrushTray: 'BrushTray', ShadeFan: 'ShadeFan' },
    '../../ui/CanvasButton': { CanvasButton: 'CanvasButton' }, '../../ui/PageHeader': { PageHeader: 'PageHeader' }, './crayonShades': { selectedCrayon: () => 0 },
    './canvasFeedback': { editorSurface: () => ({ canvasDisabled: false }) }, './guideVisibility': guideVisibility,
    './drawingToolsModel': drawingToolsModel, './fillGuide': { supportsFill: (svg: string, uploaded: boolean) => Boolean(svg) && !uploaded },
    './drawMoreState': { useDrawMore: () => ({ setMore: (value: More) => { state.more = value } }) },
    './useDrawSession': { useDrawSession: (initial: SavedPracticeSession) => ({ session: start(initial), change: (update: (value: SavedPracticeSession) => SavedPracticeSession) => { state.session = update(state.session) }, freeze: async () => state.session, release() {}, clear: async (...args: unknown[]) => { state.clears.push(args); return state.outcome } }) },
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
  // The canvas appears once the screen has measured the room for it.
  const room = render().find(({ props }) => props.onLayout)!
  ;(room.props.onLayout as (event: object) => void)({ nativeEvent: { layout: { width: 300, height: 300 } } })
  return Object.assign(state, {
    render, find,
    /** Turns the device, or resizes the window, while the screen stays open. */
    resize(to: { width: number; height: number }) { ({ width, height } = to) },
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
  assert.equal(screen.find('DrawingCanvas').props.guideSvg, outline, 'the canvas still gets the hidden guide, because Fill reads its boundaries')
  assert.deepEqual(screen.session.strokes, [fill])
  toggle()
  assert.equal(screen.session.guideHidden, undefined)
  toggle()
  const more = screen.openMore()
  assert.equal(more.guideHint, 'Move this to show the hidden outline again.')
  more.onOpacity!(0.5)
  assert.deepEqual([screen.session.guideHidden, screen.session.guideOpacity], [undefined, 0.5])
})

await check('Start over in More clears only the page that was read, and only while its check is open', async () => {
  const screen = await openScreen(fish().source)
  const more = screen.openMore()
  assert.equal(more.sessionId, screen.session.sessionId)
  const page = screen.session
  const target = await more.startOver!()
  assert.equal(await target.remove(() => false), 'failed')
  assert.deepEqual(screen.clears, [], 'a check that is over never reaches the editor')
  const isCurrent = () => true
  assert.equal(await target.remove(isCurrent), 'done')
  const approval = screen.clears[0][2] as { page: unknown; isCurrent: unknown }
  assert.deepEqual([approval.page === page, approval.isCurrent === isCurrent], [true, true])
  screen.outcome = 'edited'
  assert.equal(await target.remove(isCurrent), 'changed')
  screen.outcome = 'retry'
  assert.equal(await target.remove(isCurrent), 'failed', 'a one-off read failure does not close Start over as done')
  screen.outcome = 'full'
  assert.equal(await target.remove(isCurrent), 'full')
  screen.outcome = 'failed'
  assert.equal(await target.remove(isCurrent), 'failed')
})

/** The real More sheet over what the screen gave it. */
function openSheet(more: More) {
  const runtime = createHookRuntime()
  const { default: DrawMoreSheet } = loadHookModule<typeof import('../mobile/src/features/draw/DrawMoreSheet')>('mobile/src/features/draw/DrawMoreSheet.tsx', stubbedModules({
    react: runtime.React, 'react/jsx-runtime': jsxRuntime,
    'react-native': { ...native, Platform: { OS: 'ios' }, useWindowDimensions: () => ({ width: 390, height: 844, fontScale: 1 }) },
    '@react-native-community/slider': { __esModule: true, default: 'Slider' }, 'expo-router': { router: {} },
    '../../ui/CanvasButton': { CanvasButton }, '../../ui/HoldButton': { HoldButton: 'HoldButton' }, '../../ui/Text': { Text: 'Text' }, '../../ui/theme': { theme },
    './drawMoreState': { useDrawMore: () => ({ more }) }, '../drawings/useRemovalCheck': { useRemovalCheck: () => ({ state: { step: 'idle' } }) },
  }))
  return () => elements(runtime.render(DrawMoreSheet as () => unknown))
}

await check('moving Guide strength in More shows the outline and takes the hint away, on screen and for VoiceOver', async () => {
  const screen = await openScreen(fish().source)
  const strength = screen.session.guideOpacity
  ;(screen.find('DrawTools').props.onGuide as () => void)()
  const open = openSheet(screen.openMore())
  const sheet = () => {
    const all = open()
    const slider = all.find(({ type }) => type === 'Slider')!
    return {
      move: slider.props.onValueChange as (value: number) => void, hint: slider.props.accessibilityHint,
      words: all.filter(({ type }) => type === 'Text').map(({ props }) => props.children),
    }
  }
  const hint = 'Move this to show the hidden outline again.'
  assert.equal(sheet().hint, hint)
  assert.ok(sheet().words.includes(hint))
  sheet().move(strength * 100)
  assert.equal(screen.session.guideHidden, true, 'the slider settling where it was shows nothing')
  assert.equal(sheet().hint, hint, 'so the hint stays')
  sheet().move(50)
  assert.deepEqual([screen.session.guideHidden, screen.session.guideOpacity], [undefined, 0.5])
  assert.equal(sheet().hint, undefined)
  assert.deepEqual(sheet().words, ['Guide strength'])
  sheet().move(strength * 100)
  assert.equal(sheet().hint, undefined, 'moving back does not hide the outline, so the hint does not return')
})

/** `unsafe` is the height the system keeps at the top and bottom: the home bar, and an iPad's status bar. */
const windows = [
  { name: '390 portrait', width: 390, height: 844, unsafe: 47 + 34 }, { name: '390 landscape', width: 844, height: 390, unsafe: 0 + 21 },
  { name: '1280 portrait', width: 800, height: 1280, unsafe: 24 + 20 }, { name: '1280 landscape', width: 1280, height: 800, unsafe: 24 + 20 },
]
const fontScales = [1, 1.35, 2, 3.12]
/** The toolbar as the drawing screen sets it up for a window: its own props, in the width its container leaves. */
async function toolbar(source: PracticeSource, size: { width: number; height: number; fontScale: number; guide?: string; justDraw?: boolean }, hidden = false) {
  const screen = await openScreen(source, size)
  if (hidden) (screen.find('DrawTools').props.onGuide as () => void)()
  const props = screen.find('DrawTools').props as Parameters<typeof tools.DrawTools>[0]
  const beside = screen.render().find(({ type, props: { children } }) => type === 'ScrollView' && (children as Element)?.type === 'DrawTools')
  const width = beside ? flatten(beside.props.style).width as number : size.width
  const box = layout(jsx(tools.DrawTools, { ...props, canRedo: true }), width, { fontScale: size.fontScale, open: toolParts })
  const all = targets(box)
  const height = box.height + (beside ? 2 * (flatten(beside.props.contentContainerStyle).paddingVertical as number) : 0)
  return { all, width, height, rows: new Set(all.map(({ y }) => Math.round(y))).size }
}

/** What PageHeader takes above a side column: its buttons or its one-line title, whichever is taller, and its bottom padding. */
function headerHeight(fontScale: number) {
  const measure = (element: Element) => layout(element, 400, { fontScale, open: toolParts }).height
  const button = measure(jsx(CanvasButton, { glyph: 'More', label: 'More', onPress() {} }))
  return Math.max(button, measure(jsx('Text', { variant: 'heading', numberOfLines: 1, children: 'Fish' }))) + theme.space.sm
}

/** Checks one page's toolbar in one window at every text size, with its guide shown and hidden. */
async function checkToolbar(source: PracticeSource, size: (typeof windows)[number] & { justDraw?: boolean }, expected: string[], guide?: string) {
  const places: string[] = []
  const landscape = size.width > size.height
  for (const fontScale of fontScales) for (const hidden of guide === '' && source.kind !== 'upload' ? [false] : [false, true]) {
    const at = `${size.name} at ${fontScale}x${hidden ? ', hidden' : ''}`
    const { all, width, height: toolbarHeight, rows } = await toolbar(source, { ...size, fontScale, guide }, hidden)
    // Phone portrait keeps two rows under the colors; a side column must fit a phone held sideways without scrolling.
    assert.ok(rows <= (landscape ? 3 : 2), `${at}: ${rows} rows`)
    if (landscape) {
      const available = size.height - size.unsafe - headerHeight(fontScale)
      assert.ok(toolbarHeight <= available, `${at}: the side column is ${toolbarHeight} tall in ${available}`)
    }
    for (const { label, x, width: wide, height, truncated } of all) {
      assert.ok(x >= -0.01 && x + wide <= width + 0.01, `${at}: ${label} runs from ${x} to ${x + wide} in ${width}`)
      assert.ok(x + wide <= width - theme.space.sm + 0.01, `${at}: ${label} is ${width - x - wide} from the right edge`)
      assert.ok(wide >= theme.target.child && height >= theme.target.child, `${at}: ${label} is ${wide} x ${height}`)
      assert.equal(truncated, false, `${at}: ${label} is cut off`)
      if (landscape && !label.endsWith('brush size')) assert.ok(wide >= 65 - 0.01, `${at}: ${label} is ${wide} wide in the side column`)
    }
    const wide = (word: string) => all.find(({ words }) => words.includes(word))!.width
    for (const neighbor of ['Undo', 'Redo']) assert.ok(wide('Done') >= wide(neighbor) + theme.space.lg, `${at}: Done is ${wide('Done')} wide beside ${neighbor} at ${wide(neighbor)}`)
    const words = all.flatMap((target) => target.words).filter((word) => word !== 'Size')
    assert.deepEqual(words, expected, at)
    assert.ok(all.some((target) => target.words.includes('Size')) || all.filter(({ label }) => label.endsWith('brush size')).length === 4, `${at}: no sizes`)
    places.push(JSON.stringify(all.map(({ label, x, width: across }) => [label, Math.round(x), Math.round(across)])))
  }
  assert.equal(new Set(places).size, 1, 'no tool moves sideways when the outline hides or the text grows')
}

const blank = blankPage.blankPracticeSource()
for (const size of windows) {
  await check(`${size.name}: every tool fits, at least 64 pt, with its whole word and Done widest, at every text size`, () =>
    checkToolbar(fish().source, size, ['Brush', 'Fill', 'Eraser', 'Outline', 'Undo', 'Redo', 'Done']))
  await check(`${size.name}: the Just Draw page has no Outline switch, and its toolbar fits the same way`, () =>
    checkToolbar(blank, { ...size, justDraw: true }, ['Brush', 'Eraser', 'Undo', 'Redo', 'Done'], ''))
  await check(`${size.name}: a photo has a Photo switch though it has no line art, and its toolbar fits the same way`, () =>
    checkToolbar(photo().source, size, ['Brush', 'Eraser', 'Photo', 'Undo', 'Redo', 'Done'], ''))
}

await check('an upright tablet keeps every tool in one row from 800 pt wide, and in two on anything narrower', async () => {
  // The narrowest tablet, an iPad mini, inner widths of 690 and 784, then the 10.2 and 10.9 inch iPads.
  for (const [width, expected] of [[theme.layout.threeColumns, 2], [706, 2], [744, 2], [800, 1], [810, 1], [820, 1]]) for (const fontScale of fontScales) {
    const { all, rows } = await toolbar(fish().source, { width, height: 1280, fontScale })
    assert.equal(rows, expected, `${width} wide at ${fontScale}x: ${rows} rows`)
    for (const { label, x, width: wide } of all) assert.ok(x >= theme.space.sm - 0.01 && x + wide <= width - theme.space.sm + 0.01, `${width} wide: ${label} runs from ${x} to ${x + wide}`)
  }
})

await check('on an upright phone, Size opens all four sizes over the picture and choosing one closes them', async () => {
  const screen = await openScreen(fish().source)
  assert.equal(screen.find('BrushSizes'), undefined)
  ;(screen.find('DrawTools').props.onSizeTray as () => void)()
  ;(screen.find('BrushSizes').props.onSize as (size: number) => void)(32)
  assert.equal(screen.session.markerWidth, 32)
  assert.equal(screen.find('BrushSizes'), undefined)
  const { all } = await toolbar(fish().source, { ...windows[0], fontScale: 1 })
  assert.equal(all.find(({ words }) => words.includes('Size'))?.label, 'Size, Round', 'it says which size is in use')
  const open = targets(layout(jsx(sizes.BrushSizes, { session: fish(), floating: true, onSize() {} }), 390, { fontScale: 1, open: toolParts }))
  assert.deepEqual(open.map(({ width, height }) => [width, height]), Array(4).fill([64, 64]))
})

await check('the Outline switch is a rounded square whose word can shrink to fit, for a photo too', async () => {
  const button = elements(jsx(GuideSwitch, { session: photo(), disabled: false, onPress() {} }), toolParts)[0]
  const style = flatten(button.props.style)
  assert.equal(style.borderRadius, theme.radius.tile)
  assert.equal(style.paddingHorizontal, theme.space.xs)
  const word = elements(button.props.children).find(({ type }) => type === 'Text')!
  assert.deepEqual([word.props.adjustsFontSizeToFit, word.props.minimumFontScale], [true, 0.82])
})

await check('turning the phone, or growing the window to tablet size, closes the sizes over the picture', async () => {
  for (const to of [{ width: 844, height: 390 }, { width: 800, height: 1280 }]) {
    const screen = await openScreen(fish().source)
    ;(screen.find('DrawTools').props.onSizeTray as () => void)()
    assert.ok(screen.find('BrushSizes'))
    screen.resize(to)
    assert.equal(screen.find('BrushSizes'), undefined, `${to.width} x ${to.height}: the toolbar has the sizes, so a second set stays open over the picture`)
    assert.equal(screen.find('DrawingCanvas').props.disabled, false, 'drawing works again')
    screen.resize({ width: 390, height: 844 })
    assert.equal(screen.find('BrushSizes'), undefined, 'turning back does not open them again')
    ;(screen.find('DrawTools').props.onBrushTray as () => void)()
    assert.ok(screen.find('BrushTray'))
    screen.resize(to)
    assert.ok(screen.find('BrushTray'), 'the brush tray has no copy in the toolbar, so it stays')
  }
})

await check('a Just Draw page has no Outline switch, hint or strength in More, and never draws a guide, even with a stray hidden choice', async () => {
  for (const guideHidden of [undefined, true] as const) {
    const screen = await openScreen(blank, { justDraw: true })
    assert.equal(screen.find('PageHeader').props.title, blankPage.blankDrawingName)
    assert.deepEqual(screen.session.strokes, [tail], 'the session is the one the screen made')
    screen.session = { ...screen.session, guideHidden }
    const props = screen.find('DrawTools').props as Parameters<typeof tools.DrawTools>[0]
    assert.equal(props.onGuide, undefined)
    const toolbarParts = elements(tools.DrawTools(props), toolParts)
    assert.ok(toolbarParts.some(({ props: { accessibilityLabel } }) => accessibilityLabel === 'Done'), 'the toolbar is there')
    assert.equal(toolbarParts.some(({ props: { accessibilityRole } }) => accessibilityRole === 'switch'), false)
    const more = screen.openMore()
    assert.deepEqual([more.guideHint, more.guideOpacity, more.onOpacity, more.onPaper], [undefined, undefined, undefined, undefined])
    const sheet = openSheet(more)()
    assert.ok(sheet.some(({ type }) => type === 'HoldButton'), 'the sheet is there, with Start over')
    assert.equal(sheet.some(({ type, props: { children } }) => type === 'Slider' || children === 'Guide strength'), false)
    const { guideSvg } = screen.find('DrawingCanvas').props as { guideSvg: string }
    const page = shown(screen.session, { guideSvg })
    assert.equal(page.all.some(({ type }) => type === 'SvgXml' || type === 'Image'), false, 'no empty guide is mounted')
    assert.deepEqual(page.ink, [[tail]])
  }
})

await check('hiding the outline on the screen leaves its fills, and the next Fill, identical', async () => {
  const screen = await openScreen(fish().source)
  async function page() {
    const { session, guideSvg } = screen.find('DrawingCanvas').props as { session: SavedPracticeSession; guideSvg: string }
    const canvas = mountCanvas({ ...session, brushToolId: 'fill' }, { fill: true })
    await settle()
    canvas.down({ id: 1, x: 100, y: 100 })
    canvas.up({ id: 1, x: 100, y: 100 })
    await settle()
    const { guides, ink } = shown(session, { guideSvg })
    return { guides: guides.length, fills: { ink, next: canvas.strokes, boundaries: guideSvg } }
  }
  const toggle = () => (screen.find('DrawTools').props.onGuide as () => void)()
  const before = await page()
  assert.equal(before.guides, 2)
  assert.deepEqual(before.fills.ink, [[fill]])
  assert.deepEqual(before.fills.next.map(({ kind }) => kind), ['fill'])
  toggle()
  const hidden = await page()
  assert.equal(hidden.guides, 0)
  assert.deepEqual(hidden.fills, before.fills)
  toggle()
  assert.deepEqual(await page(), before)
})

await check('line art that is only spaces is no guide', async () => {
  for (const svg of [undefined, '', ' \n\t ']) assert.equal(guideVisibility.hasGuide(blank, svg), false)
  assert.equal(guideVisibility.hasGuide(blank, `\n${outline}`), true)
  assert.equal(guideVisibility.hasGuide(photo().source, ' '), true, 'a photo is its own guide')
  assert.equal((await openScreen(blank, { guide: ' \n ' })).find('DrawTools').props.onGuide, undefined)
})

if (failed.length) {
  console.error(`Guide visibility: ${failed.length} failed, ${passed.length} passed\n- ${failed.join('\n- ')}`)
  process.exit(1)
}
console.log(`Guide visibility: ${passed.length} cases passed (synthetic data; elements recorded, no device render)\n- ${passed.join('\n- ')}`)
