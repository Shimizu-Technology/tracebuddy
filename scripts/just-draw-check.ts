import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'

import { drawings } from '../shared/index.ts'
import { drawingLessonById } from '../shared/lessons/drawingLessons.ts'
import type { DrawingLesson } from '../shared/lessons/drawingLessons.ts'
import { captureImageKeys } from '../mobile/captureUtils.ts'
import { continueDrawing } from '../mobile/finishFindModel.ts'
import { documentStrokeWidth } from '../mobile/practiceStorageModel.ts'
import type { PracticeSource, PracticeStroke, SavedPracticeSession } from '../mobile/practiceStorageModel.ts'
import { blankDrawingId, blankPictureId } from '../mobile/src/data/blankPage.ts'
import {
  catalogPictures, isBlankPicture, lineForSource, paramsForSource, pictureLevels, resolvePicture, sourceForPicture,
} from '../mobile/src/data/catalog.ts'
import { buildDrawingBackup, parseDrawingBackup } from '../mobile/src/data/drawingBackupModel.ts'
import * as drawingSession from '../mobile/src/data/drawingSession.ts'
import { drawingCopy, hasDrawingContent, isUntouchedBlankDrawing, newDrawing } from '../mobile/src/data/drawingSession.ts'
import { parseLessonProgress } from '../mobile/src/data/lessonAttempts.ts'
import { LibraryReplayRepairError } from '../mobile/src/data/libraryReplay.ts'
import { createPictureLineCache } from '../mobile/src/data/pictureLineModel.ts'
import * as practiceImageCleanup from '../mobile/src/data/practiceImageCleanup.ts'
import { drawingFromPracticeSource } from '../mobile/src/data/practiceSource.ts'
import * as previousWork from '../mobile/src/data/previousWork.ts'
import { learningProgressKey } from '../mobile/src/data/storageKeys.ts'
import * as lessonPractice from '../mobile/src/features/learn/lessonPractice.ts'
import { createFinishSaveFlow } from '../mobile/src/features/done/finishDestinationModel.ts'
import {
  emptyDrawingToolPreferences, pictureLevelFromSource, rememberSizeChoice, rememberToolChoice,
  resolveInitialDrawingTools, unavailableToolAlternative,
} from '../mobile/src/features/draw/drawingToolsModel.ts'
import { supportsFill } from '../mobile/src/features/draw/fillGuide.ts'
import { strokePath } from '../mobile/src/features/draw/strokeGeometry.ts'
import * as homeModel from '../mobile/src/features/home/homeModel.ts'
import { resolvePaperPicture } from '../mobile/src/features/paper/paperPicture.ts'
import * as subjectModel from '../mobile/src/features/picture/subjectModel.ts'
import { backupJson, nativeEnv } from './native-storage-fakes.ts'
import { createDisk, deferred, loadLessonStorage, mountEditor, openLibrary, relaunchRead, settle } from './native-draw-save-fixtures.ts'
import { loadHookModule } from './paper-hook-harness.ts'

const blankSourceFixture: PracticeSource = {
  kind: 'drawing',
  drawingId: blankDrawingId,
  drawingName: 'Blank page',
  drawingTheme: 'Blank page',
  drawingSvg: '',
}
const emptyBackupSettings = {
  progress: { version: 1 as const, completedLessonIds: [], stepByLessonId: {} },
  artFavorites: [],
  legacyFavorites: [],
}
const sampleDot: PracticeStroke = {
  path: 'M 500 500 L 500.01 500',
  color: '#18243A',
  width: 20,
  opacity: 0.62,
  mode: 'draw',
}
const sampleErase: PracticeStroke = {
  path: 'M 420 420 L 580 580',
  color: '#FFFFFF',
  width: 36,
  opacity: 1,
  mode: 'erase',
}
const failures: string[] = []

async function check(name: string, fn: () => void | Promise<void>) {
  try {
    await fn()
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    failures.push(`${name}: ${detail}`)
  }
}

async function flushAutosave(editor: ReturnType<typeof mountEditor>) {
  editor.timers.advance(120)
  await settle(20)
  editor.render()
}

async function galleryDrawingsFrom(
  storage: ReturnType<typeof openLibrary>['storage'],
  rows: ReturnType<typeof openLibrary>['rows'],
) {
  const shown: unknown[] = []
  const galleryLib = loadHookModule<typeof import('../mobile/src/data/drawingLibrary')>('mobile/src/data/drawingLibrary.ts', {
    'expo-router': { useFocusEffect: (effect: () => unknown) => { effect() } },
    react: {
      useCallback: (cb: unknown) => cb,
      useRef: (v: unknown) => ({ current: v }),
      useState: () => [undefined, (value: unknown) => { shown.push(value) }],
    },
    'react-native': { useWindowDimensions: () => ({ width: 390, height: 844 }) },
    './drawingImageFiles': { cleanupDrawingImagesInQueue: async () => undefined, cleanupOrphanedDrawingImages: async () => undefined },
    './nativeStorage': { previousWorkStorage: storage },
    './photoSanitizer': { migrateStoredPhotoMetadata: async () => ({ migrated: 0, skipped: 0, failed: 0, aborted: false }) },
    './drawingSession': drawingSession,
    './previousWork': previousWork,
    './practiceImageCleanup': practiceImageCleanup,
    '../features/learn/lessonPractice': lessonPractice,
    '../features/learn/lessonStorage': loadLessonStorage(rows, storage),
  })
  galleryLib.useDrawingLibrary()
  for (let i = 0; i < 2000 && !shown.some(Array.isArray); i += 1) await new Promise<void>((resolve) => setImmediate(resolve))
  const result = shown.find(Array.isArray)
  assert.ok(result, 'useDrawingLibrary must load drawings')
  return result as SavedPracticeSession[]
}

function collectElementNodes(tree: unknown) {
  const nodes: Array<{ type: string; props: Record<string, unknown>; children: unknown[] }> = []
  function walk(node: unknown) {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) { node.forEach(walk); return }
    const el = node as { type?: string; props?: Record<string, unknown>; children?: unknown[] }
    if (el.type) {
      nodes.push({ type: el.type, props: el.props ?? {}, children: el.children ?? [] })
      if (el.props?.ListHeaderComponent) walk(el.props.ListHeaderComponent)
    }
    if (el.children) walk(el.children)
  }
  walk(tree)
  return nodes
}

function createFakeReact() {
  const React = {
    Fragment: { name: 'Fragment' },
    createElement(type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) {
      const tag = typeof type === 'string'
        ? type
        : (type as { displayName?: string; name?: string })?.displayName ?? (type as { name?: string })?.name ?? 'Unknown'
      return { type: tag, props: props ?? {}, children }
    },
  }
  return React
}

function loadDrawScreenFinishFns() {
  const drawSource = readFileSync(new URL('../mobile/src/features/draw/DrawScreen.tsx', import.meta.url), 'utf8')
  const ast = ts.createSourceFile('DrawScreen.tsx', drawSource, ts.ScriptTarget.ES2023, true, ts.ScriptKind.TSX)
  const fns = new Map<string, string>()
  function collect(node: ts.Node) {
    if (ts.isFunctionDeclaration(node) && node.name && ['transact', 'afterDelete', 'finish'].includes(node.name.text)) {
      fns.set(node.name.text, node.getText())
    }
    ts.forEachChild(node, collect)
  }
  collect(ast)
  assert.equal(fns.size, 3, 'DrawScreen must define transact, afterDelete, finish')
  return ts.transpileModule(`${[...fns.values()].join('\n')}\nmodule.exports = { finish }`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
  }).outputText
}

function runDrawScreenFinish(editor: ReturnType<typeof mountEditor>) {
  const js = loadDrawScreenFinishFns()
  const events: string[] = []
  const mod = { exports: {} as { finish?: () => void } }
  runInNewContext(js, {
    module: mod,
    exports: mod.exports,
    Date,
    ...editor.view,
    running: { current: false },
    returningFromDone: editor.done,
    finishFlow: createFinishSaveFlow(),
    setBusy: () => undefined,
    alertSaveFailure: () => events.push('alertSaveFailure'),
    alertChangedElsewhere: () => events.push('alertChangedElsewhere'),
    copyHere: () => events.push('copyHere'),
    goBack: () => events.push('goBack'),
    navigation: { goBack: () => events.push('goBack') },
    router: { push: (target: unknown) => events.push(`push:${JSON.stringify(target)}`) },
  })
  mod.exports.finish!()
  return events
}

// 1. Untemplated blank page resolution: no camera, no setup, no guide fallback, no catalog art.
await check('resolvePicture resolves Just Draw blank page without catalog art', () => {
  const blank = resolvePicture({ id: blankPictureId })
  assert.ok(blank, 'resolvePicture({ id: "blank" }) must return the blank page picture')
  assert.equal(blank.id, blankPictureId)
  assert.equal(blank.level, 'simple')
  assert.deepEqual(blank.line, { kind: 'inline', xml: '' })
  assert.equal(blank.uploadedImage, undefined)
  assert.equal(isBlankPicture(blank), true)

  for (const params of [
    { id: blankPictureId, level: 'detailed' },
    { id: blankPictureId, legacy: '1' },
    { id: blankDrawingId },
    { id: blankDrawingId, legacy: '1' },
  ]) {
    const resolved = resolvePicture(params)
    assert.ok(resolved, `resolvePicture(${JSON.stringify(params)}) must resolve blank`)
    assert.deepEqual(resolved.line, { kind: 'inline', xml: '' })
    assert.equal(resolved.uploadedImage, undefined)
  }

  assert.deepEqual(pictureLevels(blankPictureId), [], 'blank page has no Simple/Detailed switch')
  assert.ok(!catalogPictures('simple').some((p) => p.id === blankPictureId), 'blank page is not catalog art (simple)')
  assert.ok(!catalogPictures('detailed').some((p) => p.id === blankPictureId), 'blank page is not catalog art (detailed)')
})

await check('blank page never opens camera/paper tracing', () => {
  assert.equal(resolvePaperPicture({ id: blankPictureId }), null)
  assert.equal(resolvePaperPicture({ id: blankDrawingId }), null)
  assert.equal(resolvePaperPicture({ id: blankPictureId, level: 'simple' }), null)
})

await check('drawingFromPracticeSource and lineForSource never fall back to catalog art on a blank source', () => {
  // Even if drawingSvg were omitted on a blank source, never fall back to drawings[0].svg.
  const withoutSvg: PracticeSource = { ...blankSourceFixture, drawingSvg: undefined }
  assert.equal(drawingFromPracticeSource(withoutSvg).drawing.svg, '')
  assert.notEqual(drawingFromPracticeSource(withoutSvg).drawing.svg, drawings[0].svg)
  assert.deepEqual(lineForSource(withoutSvg), { kind: 'inline', xml: '' })

  const blank = resolvePicture({ id: blankPictureId })
  assert.ok(blank, 'blank picture must resolve')
  const source = sourceForPicture(blank, '')
  assert.equal(source.drawingId, blankDrawingId)
  assert.equal(source.drawingSvg, '')
  assert.equal(source.uploadedImage, undefined)
  assert.equal(supportsFill(source.drawingSvg, source.kind === 'upload'), false)
  assert.deepEqual(lineForSource(source), { kind: 'inline', xml: '' })
  assert.equal(drawingFromPracticeSource(source).drawing.svg, '')
  assert.equal(drawingFromPracticeSource(source).uploadedImage, null)
  assert.deepEqual(paramsForSource(source), { id: blankPictureId, level: 'simple' })
})

// 2. Tool defaults coordinated with PR #149's resolver (Step 1.5, J1-2, J1-4, J1-5).
await check('fresh Just Draw defaults to broad crayon via #149 resolver, Simple lessons keep marker 9, and Fill on a photo falls back to last stroke brush', async () => {
  const blankSession = newDrawing(blankSourceFixture)
  const blankLevel = pictureLevelFromSource(blankSession.source)
  assert.equal(blankLevel, 'simple', 'tb2-simple-blank resolves to Simple level')

  // Fresh Just Draw with no saved tool preference -> broad crayon (crayon, width 16).
  const freshBlankTools = resolveInitialDrawingTools({
    isNewDrawing: true,
    level: blankLevel,
    fillAvailable: supportsFill('', false),
    savedSession: blankSession,
    preferences: emptyDrawingToolPreferences,
  })
  assert.equal(freshBlankTools.brushToolId, 'crayon')
  assert.equal(freshBlankTools.markerWidth, 16)

  // Artist-chosen tool overrides the broad crayon default, while eraser never becomes the default.
  const chosePencil = rememberSizeChoice(rememberToolChoice(emptyDrawingToolPreferences, 'pencil'), 5)
  const blankWithPencil = resolveInitialDrawingTools({
    isNewDrawing: true,
    level: blankLevel,
    fillAvailable: false,
    savedSession: blankSession,
    preferences: chosePencil,
  })
  assert.equal(blankWithPencil.brushToolId, 'pencil')
  assert.equal(blankWithPencil.markerWidth, 5)

  const choseEraser = rememberToolChoice(chosePencil, 'eraser')
  const blankAfterEraser = resolveInitialDrawingTools({
    isNewDrawing: true,
    level: blankLevel,
    fillAvailable: false,
    savedSession: blankSession,
    preferences: choseEraser,
  })
  assert.equal(blankAfterEraser.brushToolId, 'pencil')
  assert.equal(blankAfterEraser.markerWidth, 5)

  const choseOnlyEraser = rememberToolChoice(emptyDrawingToolPreferences, 'eraser')
  const blankAfterEraserOnly = resolveInitialDrawingTools({
    isNewDrawing: true,
    level: blankLevel,
    fillAvailable: false,
    savedSession: blankSession,
    preferences: choseOnlyEraser,
  })
  assert.equal(blankAfterEraserOnly.brushToolId, 'crayon')
  assert.equal(blankAfterEraserOnly.markerWidth, 16)

  // J1-5: LessonScreen constructs new Simple lessons with newDrawing() and has no brush control,
  // so newDrawing() must keep its previous marker/9 default instead of switching lessons to crayon 16.
  const simpleFish = resolvePicture({ id: 'fish', level: 'simple' })
  assert.ok(simpleFish)
  const simpleLessonSession = newDrawing(sourceForPicture(simpleFish, '<svg viewBox="0 0 1000 1000"><path d="M 0 0"/></svg>'))
  assert.equal(simpleLessonSession.brushToolId, 'marker', 'Simple lesson newDrawing must keep marker default')
  assert.equal(simpleLessonSession.markerWidth, 9, 'Simple lesson newDrawing must keep width 9 default')

  // J1-2: Remembered Fill must NEVER carry onto a photo (supportsFill is false); falls back to last stroke brush.
  const photoSource: PracticeSource = {
    kind: 'upload',
    drawingId: 'my-photo',
    drawingName: 'My photo',
    drawingTheme: 'Photo',
    uploadedImage: { uri: 'file:///docs/tracebuddy-uploads/photo.jpg', width: 800, height: 600 },
  }
  const photoSession = newDrawing(photoSource)
  assert.equal(supportsFill('', photoSource.kind === 'upload'), false)

  const chosePaintThenFill = rememberToolChoice(rememberToolChoice(emptyDrawingToolPreferences, 'paint'), 'fill')
  const photoWithFill = resolveInitialDrawingTools({
    isNewDrawing: true,
    level: pictureLevelFromSource(photoSource),
    fillAvailable: supportsFill('', true),
    savedSession: photoSession,
    preferences: chosePaintThenFill,
  })
  assert.equal(photoWithFill.brushToolId, 'paint', 'remembered Fill on a photo must fall back to last stroke brush')
  assert.equal(photoWithFill.lastBrush, 'paint')
  assert.equal(photoWithFill.lastStrokeBrush, 'paint')

  const choseOnlyFill = rememberToolChoice(emptyDrawingToolPreferences, 'fill')
  const photoWithFillOnly = resolveInitialDrawingTools({
    isNewDrawing: true,
    level: pictureLevelFromSource(photoSource),
    fillAvailable: supportsFill('', true),
    savedSession: photoSession,
    preferences: choseOnlyFill,
  })
  assert.equal(photoWithFillOnly.brushToolId, 'marker', 'remembered Fill on a photo without prior stroke brush falls back to marker')
  assert.equal(photoWithFillOnly.lastBrush, 'marker')

  const blankWithFill = resolveInitialDrawingTools({
    isNewDrawing: true,
    level: blankLevel,
    fillAvailable: false,
    savedSession: blankSession,
    preferences: chosePaintThenFill,
  })
  assert.equal(blankWithFill.brushToolId, 'paint', 'remembered Fill on a blank page falls back to last stroke brush')

  // J1-4: Start over keeps the artist's chosen tool (and maps Eraser back to last drawing brush).
  const { io } = createDisk()
  const { library } = openLibrary(io)
  const initial = { ...blankSession, brushToolId: 'pencil' as const, markerWidth: 5, markerColor: '#D53540' }
  const editor = mountEditor(library, initial, false)
  editor.view.change((s) => ({ ...s, strokes: [sampleDot] }))
  editor.render()
  assert.equal(await editor.view.clear(), 'cleared')
  const afterClear = editor.render().session
  assert.equal(afterClear.brushToolId, 'pencil', 'Start over keeps artist chosen brush')
  assert.equal(afterClear.markerWidth, 5, 'Start over keeps artist chosen size')
  assert.equal(afterClear.markerColor, '#D53540', 'Start over keeps artist chosen color')
  editor.view.change((s) => ({ ...s, brushToolId: 'eraser' }))
  editor.render()
  assert.equal(await editor.view.clear(undefined, 'pencil'), 'cleared')
  assert.equal(editor.render().session.brushToolId, 'pencil', 'Start over maps Eraser back to last drawing brush')
  editor.unmount()
})

// 3. Untouched blank page: exits without a false save or empty gallery tile.
await check('untouched blank page never saves or creates a gallery tile', async () => {
  const untouched = newDrawing(blankSourceFixture)
  assert.equal(hasDrawingContent(untouched), false)
  // Even finishedAt or stamp without marks must not count an untouched blank as saved content.
  assert.equal(hasDrawingContent({ ...untouched, finishedAt: '2026-12-19T10:00:00.000Z' }), false)
  assert.equal(hasDrawingContent({ ...untouched, stamp: 'star' }), false)

  const env = nativeEnv()
  const lease = env.library.openDrawingLease(untouched.sessionId, null)

  // Changing color/brush/size without drawing a mark writes nothing.
  const onlyToolChanged: SavedPracticeSession = { ...untouched, markerColor: '#D53540', markerWidth: 32, brushToolId: 'marker' }
  assert.equal(await env.library.saveDrawing(onlyToolChanged, lease, () => true, 'edit'), 'saved')
  assert.equal(env.files.size, 0, 'tool change on untouched blank writes no file')
  assert.deepEqual(await env.galleryDrawings(), [])
  assert.equal(continueDrawing(await env.galleryDrawings()), undefined)

  // Even a direct publish attempt on an untouched blank writes nothing.
  assert.equal(await env.library.saveNewDrawing({ ...untouched, finishedAt: '2026-12-19T10:00:00.000Z' }), false)
  assert.equal(env.files.size, 0, 'publishing untouched blank writes no file')
  assert.deepEqual(await env.galleryDrawings(), [])
})

// 4. J1-3: Eraser-only blank page creates no saved record or gallery tile, while a dot later erased still counts.
await check('eraser-only blank page never saves or creates a tile, while a dot later erased still counts (J1-3)', async () => {
  const base = newDrawing(blankSourceFixture)
  const eraserOnly: SavedPracticeSession = { ...base, brushToolId: 'eraser', strokes: [sampleErase] }
  assert.equal(hasDrawingContent(eraserOnly), false, 'eraser-only blank page must not count as content')
  assert.equal(isUntouchedBlankDrawing(eraserOnly), true, 'eraser-only blank page must stay untouched')

  // Back after one eraser swipe writes zero files and zero gallery tiles.
  {
    const { disk, io } = createDisk()
    const { library, storage } = openLibrary(io)
    const editor = mountEditor(library, newDrawing(blankSourceFixture), false)
    editor.view.change((s) => ({ ...s, brushToolId: 'eraser', strokes: [sampleErase] }))
    editor.render()
    await flushAutosave(editor)
    assert.equal(disk.files.size, 0, 'eraser-only autosave must write zero files')
    const leaveOutcome = await editor.view.saveLatest('leave')
    assert.equal(leaveOutcome, 'empty', 'Back on eraser-only blank must return empty')
    assert.equal(disk.files.size, 0, 'Back on eraser-only blank must write zero files')
    const saved = await storage.loadPreviousWorkSessionsWithLegacyMigration({ width: 390, height: 600 }, () => true)
    assert.equal(saved.length, 0, 'eraser-only blank must leave zero stored records')
    editor.unmount()
  }

  // Done after one eraser swipe shows no Done screen and writes zero files.
  {
    const { disk, io } = createDisk()
    const { library } = openLibrary(io)
    const editor = mountEditor(library, newDrawing(blankSourceFixture), false)
    editor.view.change((s) => ({ ...s, brushToolId: 'eraser', strokes: [sampleErase] }))
    editor.render()
    const events = runDrawScreenFinish(editor)
    await settle(24)
    assert.equal(disk.files.size, 0, 'Done on eraser-only blank must write zero files')
    assert.ok(!events.some((e) => e.startsWith('push:')), 'Done on eraser-only blank must not open /done')
    assert.ok(events.includes('goBack'), 'Done on eraser-only blank must exit cleanly')
    editor.unmount()
  }

  // A dot that was later erased STILL counts so real work is kept.
  const dotThenErased: SavedPracticeSession = { ...base, strokes: [sampleDot, sampleErase] }
  assert.equal(hasDrawingContent(dotThenErased), true, 'a dot followed by an erase stroke must still count as content')
  assert.equal(isUntouchedBlankDrawing(dotThenErased), false, 'a dot followed by an erase stroke is not untouched')

  const { disk, io } = createDisk()
  const { library } = openLibrary(io)
  const editor = mountEditor(library, newDrawing(blankSourceFixture), false)
  editor.view.change((s) => ({ ...s, strokes: [sampleDot] }))
  editor.render()
  editor.view.change((s) => ({ ...s, brushToolId: 'eraser', strokes: [...s.strokes, sampleErase] }))
  editor.render()
  assert.equal(await editor.view.saveLatest('leave'), 'saved', 'Back on dot-then-erased blank must save')
  assert.equal(disk.files.size, 1, 'dot-then-erased blank must persist on disk')
  editor.unmount()
})

// 5. J1-1: Undo after 120 ms autosave, then Done / Back / background deletes the record through the lease,
// shows no Done screen, leaves no tile, and excludes any leftover empty record from backups.
// While the editor stays open, the record stays safe for Undo -> Redo.
await check('undo after 120 ms autosave deletes emptied blank on Done, Back, and background, keeps Undo->Redo safe while open, and excludes empty records from backups (J1-1)', async () => {
  // 5a. While the editor stays open: dot -> 120 ms autosave -> Undo -> record kept -> Redo -> Done saves dot.
  {
    const { disk, io } = createDisk()
    const { library } = openLibrary(io)
    const initial = newDrawing(blankSourceFixture)
    const editor = mountEditor(library, initial, false)
    editor.view.change((s) => ({ ...s, strokes: [sampleDot] }))
    editor.render()
    await flushAutosave(editor)
    assert.equal(disk.files.size, 1, '120 ms autosave must persist the dot')

    editor.view.undoStroke()
    editor.render()
    await flushAutosave(editor)
    assert.equal(disk.files.size, 1, 'while editor stays open, emptied blank record stays on disk for Redo safety')

    editor.view.redoStroke()
    editor.render()
    assert.equal(editor.view.session.strokes.length, 1, 'Redo restores the dot')
    const events = runDrawScreenFinish(editor)
    await settle(24)
    assert.equal(disk.files.size, 1, 'Redo then Done keeps the saved drawing')
    assert.ok(events.some((e) => e.includes('/done')), 'Redo then Done opens /done')
    editor.unmount()
  }

  // 5b. Dot -> 120 ms autosave -> Undo -> Done (both immediately and after a second autosave):
  // deletes record through lease, returns empty, no /done screen, no tile, not in backup.
  for (const waitAfterUndo of [false, true]) {
    const { disk, io } = createDisk()
    const { library, storage } = openLibrary(io)
    const initial = newDrawing(blankSourceFixture)
    const editor = mountEditor(library, initial, false)
    editor.view.change((s) => ({ ...s, strokes: [sampleDot] }))
    editor.render()
    await flushAutosave(editor)
    assert.equal(disk.files.size, 1, 'autosave writes dot before Undo')

    editor.view.undoStroke()
    editor.render()
    if (waitAfterUndo) await flushAutosave(editor)

    const events = runDrawScreenFinish(editor)
    await settle(24)
    assert.equal(disk.files.size, 0, `Done after Undo (waitAfterUndo=${waitAfterUndo}) must delete the record`)
    assert.ok(!events.some((e) => e.startsWith('push:')), `Done after Undo must not push /done (got ${events.join(', ')})`)
    assert.ok(events.includes('goBack'), `Done after Undo must leave cleanly (got ${events.join(', ')})`)
    const stored = await storage.loadPreviousWorkSessionsWithLegacyMigration({ width: 390, height: 600 }, () => true)
    assert.equal(stored.length, 0, 'Done after Undo leaves zero stored records')
    const backup = await buildDrawingBackup({ drawings: stored, ...emptyBackupSettings }, (uri) => uri, async () => {
      throw new Error('No images expected')
    })
    assert.equal(backup.drawings.length, 0, 'Done after Undo leaves zero drawings in backup')
    editor.unmount()
  }

  // 5c. Dot -> 120 ms autosave -> Undo -> Back (both immediately and after second autosave):
  // deletes record through lease, returns empty, no record, no tile, not in backup.
  for (const waitAfterUndo of [false, true]) {
    const { disk, io } = createDisk()
    const { library, storage } = openLibrary(io)
    const editor = mountEditor(library, newDrawing(blankSourceFixture), false)
    editor.view.change((s) => ({ ...s, strokes: [sampleDot] }))
    editor.render()
    await flushAutosave(editor)
    assert.equal(disk.files.size, 1, 'autosave writes dot before Undo (Back)')

    editor.view.undoStroke()
    editor.render()
    if (waitAfterUndo) await flushAutosave(editor)

    const outcome = await editor.view.saveLatest('leave')
    assert.equal(outcome, 'empty', `Back after Undo (waitAfterUndo=${waitAfterUndo}) must return empty`)
    assert.equal(disk.files.size, 0, `Back after Undo (waitAfterUndo=${waitAfterUndo}) must delete the record`)
    const stored = await storage.loadPreviousWorkSessionsWithLegacyMigration({ width: 390, height: 600 }, () => true)
    assert.equal(stored.length, 0, 'Back after Undo leaves zero stored records')
    editor.unmount()
  }

  // 5d. Dot -> 120 ms autosave -> Undo -> background:
  // deletes record through lease, returns empty, no record/tile/backup; returning and pressing Redo still saves cleanly.
  {
    const { disk, io } = createDisk()
    const { library, storage } = openLibrary(io)
    const editor = mountEditor(library, newDrawing(blankSourceFixture), false)
    editor.view.change((s) => ({ ...s, strokes: [sampleDot] }))
    editor.render()
    await flushAutosave(editor)
    assert.equal(disk.files.size, 1, 'autosave writes dot before Undo (background)')

    editor.view.undoStroke()
    editor.render()
    const bgOutcome = await editor.view.saveInBackground()
    assert.equal(bgOutcome, 'empty', 'backgrounding after Undo must return empty')
    assert.equal(disk.files.size, 0, 'backgrounding after Undo must delete the record')
    const stored = await storage.loadPreviousWorkSessionsWithLegacyMigration({ width: 390, height: 600 }, () => true)
    assert.equal(stored.length, 0, 'backgrounding after Undo leaves zero stored records')

    // Returning to foreground and tapping Redo must still be able to re-save through the same lease.
    editor.view.redoStroke()
    editor.render()
    assert.equal(await editor.view.saveLatest('leave'), 'saved', 'Redo after background discard must re-save cleanly')
    assert.equal(disk.files.size, 1, 'Redo after background discard writes the dot back to disk')
    editor.unmount()
  }

  // 5d-lease. If another writer replaced the blank record while open, Undo + Back/Done must NOT delete the replacement.
  {
    const { disk, io } = createDisk()
    const { library } = openLibrary(io)
    const initial = newDrawing(blankSourceFixture)
    const editor = mountEditor(library, initial, false)
    editor.view.change((s) => ({ ...s, strokes: [sampleDot] }))
    editor.render()
    await flushAutosave(editor)
    assert.equal(disk.files.size, 1)

    const committed = await library.readDrawing(initial.sessionId)
    assert.ok(committed)
    const replaced: SavedPracticeSession = {
      ...committed,
      strokes: [sampleDot, { ...sampleDot, path: 'M 200 200 L 240 240' }],
    }
    const otherLease = library.openDrawingLease(initial.sessionId, committed)
    assert.equal(await library.saveDrawing(replaced, otherLease), 'saved')

    editor.view.undoStroke()
    editor.render()
    assert.equal(await editor.view.saveLatest('leave'), 'empty', 'Undo + Back leaves cleanly without deleting a record replaced elsewhere')
    assert.equal(disk.files.size, 1, 'replaced record stays intact on disk')
    assert.equal((await library.readDrawing(initial.sessionId))?.strokes.length, 2)
    editor.unmount()
  }

  // 5e. Backup excludes any leftover empty blank record (even with finishedAt or eraser-only strokes).
  const keptBlank: SavedPracticeSession = { ...newDrawing(blankSourceFixture), sessionId: 'blank-kept', strokes: [sampleDot] }
  const leftoverEmpty: SavedPracticeSession = {
    ...newDrawing(blankSourceFixture),
    sessionId: 'blank-empty-finished',
    finishedAt: '2026-12-19T10:00:00.000Z',
    strokes: [],
  }
  const leftoverErasedOnly: SavedPracticeSession = {
    ...newDrawing(blankSourceFixture),
    sessionId: 'blank-erased-only',
    strokes: [sampleErase],
  }
  const filteredBackup = await buildDrawingBackup(
    { drawings: [keptBlank, leftoverEmpty, leftoverErasedOnly], ...emptyBackupSettings },
    (uri) => uri,
    async () => { throw new Error('Blank backup must not read image files') },
  )
  assert.deepEqual(
    filteredBackup.drawings.map((d) => d.sessionId),
    ['blank-kept'],
    'buildDrawingBackup must exclude leftover empty or eraser-only blank records',
  )
})

// 5f. A lesson's drawing is named by its attempt record, so a backup can't leave it out, whatever page it is on.
await check('a lesson drawing with a blank source and no marks stays in the backup, and its attempt restores undamaged', async () => {
  const metadata = drawingLessonById('simple/fish')!
  const lesson = { ...metadata, strokeWidth: 9, steps: Array.from({ length: metadata.stepCount }, () => ({ say: 'Draw', strokes: [], dots: [] })) } as DrawingLesson
  const id = lessonPractice.lessonSessionId(lesson)
  const env = nativeEnv()
  // Draw again on a finished picture is what starts the lesson's attempt record.
  const first: SavedPracticeSession = {
    ...newDrawing(blankSourceFixture), sessionId: id, strokes: [sampleDot], lessonFinished: true,
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z', finishedAt: '2026-01-02T00:00:00.000Z',
  }
  const firstLease = env.library.openDrawingLease(id, null)
  assert.equal(await env.library.saveDrawing(first, firstLease), 'saved')
  assert.equal(await env.lessons.saveLessonProgress(lesson, lesson.steps.length - 1, true, firstLease, () => true), 'current')
  assert.equal(await env.lessons.restartSavedLesson(lesson, firstLease, () => true), 'current')

  // The new attempt's only mark is undone, so its drawing looks like an untouched blank page.
  const lease = env.library.openDrawingLease(id, null)
  const drawn: SavedPracticeSession = { ...newDrawing(blankSourceFixture), sessionId: id, strokes: [{ ...sampleDot, lessonStep: 0 }] }
  assert.equal(await env.library.saveDrawing(drawn, lease), 'saved')
  const undone: SavedPracticeSession = { ...drawn, strokes: [], updatedAt: drawingSession.nextEditTime(drawn.updatedAt) }
  assert.equal(isUntouchedBlankDrawing(undone), true, 'the fixture looks like an untouched blank page')
  assert.equal(await env.library.saveDrawing(undone, lease, () => true, 'edit'), 'saved')
  assert.equal(await env.lessons.saveLessonProgress(lesson, 2, false, lease, () => true), 'current')

  await env.backupModule('').shareDrawingBackup({ width: 370, height: 564 })
  const file = env.shared.at(-1)!
  const backup = parseDrawingBackup(file)
  assert.ok(backup.drawings.some(({ sessionId }) => sessionId === id), 'the lesson drawing stays in the backup')
  assert.equal(backup.drawings.length, 2, 'beside the finished picture')
  assert.equal(backup.damagedLessons, undefined, 'its attempt is not damaged')
  assert.equal(backup.lessonAttempts?.length, 1)
  const attempt = backup.lessonAttempts[0]
  assert.equal(attempt.drawing?.createdAt, drawn.createdAt, 'its attempt names it')

  const other = nativeEnv()
  const result = await other.backupModule(file).pickAndRestoreDrawingBackup()
  assert.deepEqual([result?.added, result?.conflicts, result?.recordConflicts], [2, 0, undefined])
  const restored = await other.lessons.readLessonAttempt(lesson)
  assert.equal(restored.drawing?.createdAt, drawn.createdAt)
  const progress = parseLessonProgress(other.kv.get(learningProgressKey) ?? null)
  assert.equal(progress.stepByLessonId[lesson.id], 2, 'the lesson resumes at its step')
  assert.equal(progress.lessonAttempts?.byLessonId[lesson.id]?.active.id, attempt.active.id, 'as the same attempt')
})

// 6. Actual useDrawSession + DrawScreen finish() exits cleanly on untouched blank without saving or pushing /done,
// and saves + opens /done once a single dot is present.
await check('useDrawSession + DrawScreen finish() skips save and /done on untouched blank, saves on 1 dot', async () => {
  async function runFinish(withDot: boolean) {
    const { disk, io } = createDisk()
    const { library } = openLibrary(io)
    const initial = newDrawing(blankSourceFixture)
    const editor = mountEditor(library, initial, false)
    if (withDot) {
      editor.view.change((s) => ({ ...s, strokes: [sampleDot] }))
      editor.render()
    }
    const events = runDrawScreenFinish(editor)
    await settle(24)
    editor.unmount()
    return { events, files: disk.files }
  }

  const untouched = await runFinish(false)
  assert.equal(untouched.files.size, 0, 'untouched blank Done must write zero files')
  assert.ok(!untouched.events.some((e) => e.startsWith('push:')), `untouched blank Done must not open /done (got ${untouched.events.join(', ')})`)
  assert.ok(untouched.events.includes('goBack'), `untouched blank Done must exit cleanly (got ${untouched.events.join(', ')})`)

  const withDot = await runFinish(true)
  assert.equal(withDot.files.size, 1, '1-dot blank Done must write 1 file')
  assert.ok(withDot.events.some((e) => e.includes('/done')), '1-dot blank Done must open /done')
})

// 7. One deliberate dot persists through save, finish, reopen, copy, export, and backup/restore round trip
// with NO guide or catalog art on any path.
await check('one dot persists through save, finish, reopen, copy, export, and backup round trip with blank background', async () => {
  const blank = resolvePicture({ id: blankPictureId })
  assert.ok(blank, 'blank picture must resolve')
  const fresh = newDrawing(sourceForPicture(blank, ''))
  const dotWidth = documentStrokeWidth(16, 1.35, 390, 1)
  const dot: PracticeStroke = {
    path: strokePath([{ x: 500, y: 500 }], dotWidth),
    color: fresh.markerColor,
    width: dotWidth,
    opacity: 0.62,
    mode: 'draw',
    dasharray: [1, 5],
  }
  assert.equal(dot.path, 'M 500 500 L 500.01 500')

  const env = nativeEnv()
  const lease = env.library.openDrawingLease(fresh.sessionId, null)
  const withDot: SavedPracticeSession = { ...fresh, brushToolId: 'crayon', markerWidth: 16, strokes: [dot], updatedAt: '2026-12-19T10:01:00.000Z' }
  assert.equal(hasDrawingContent(withDot), true)

  // Save draft (Back/autosave) and finish (Done).
  assert.equal(await env.library.saveDrawing(withDot, lease, () => true, 'edit'), 'saved')
  const finished: SavedPracticeSession = { ...withDot, finishedAt: '2026-12-19T10:02:00.000Z', updatedAt: '2026-12-19T10:02:00.000Z' }
  assert.equal(await env.library.saveDrawing(finished, lease, () => true, 'edit'), 'saved')

  // Reopen from storage & gallery.
  const reopened = await env.library.readDrawing(fresh.sessionId)
  assert.ok(reopened, 'saved 1-dot blank must reopen')
  assert.deepEqual(reopened.strokes, [dot])
  assert.equal(reopened.source.drawingId, blankDrawingId)
  assert.equal(reopened.source.drawingSvg, '')
  assert.equal(reopened.source.uploadedImage, undefined)
  assert.deepEqual(lineForSource(reopened.source), { kind: 'inline', xml: '' })
  assert.equal(drawingFromPracticeSource(reopened.source).drawing.svg, '')

  const galleryAfterSave = await env.galleryDrawings()
  assert.equal(galleryAfterSave.length, 1)
  assert.equal(continueDrawing(galleryAfterSave)?.sessionId, fresh.sessionId)

  // Copy preserves exact 1 dot on a blank background with a distinct ID.
  assert.equal(await env.library.copyDrawing(reopened), true)
  const galleryAfterCopy = await env.galleryDrawings()
  assert.equal(galleryAfterCopy.length, 2)
  const copied = galleryAfterCopy.find((item) => item.sessionId !== fresh.sessionId)
  assert.ok(copied, 'copy must appear in gallery')
  assert.deepEqual(copied.strokes, [dot])
  assert.equal(copied.source.drawingId, blankDrawingId)
  assert.equal(copied.source.drawingSvg, '')
  assert.equal(copied.source.uploadedImage, undefined)
  assert.deepEqual(lineForSource(copied.source), { kind: 'inline', xml: '' })
  assert.equal(drawingFromPracticeSource(copied.source).drawing.svg, '')

  // Export path: guide resolves to empty inline XML (no asset read, no catalog fallback) and zero photo keys.
  const lineCache = createPictureLineCache(async () => { throw new Error('Blank export must not load any catalog asset') })
  for (const version of [reopened, copied]) {
    const exportedGuide = await lineCache.read(lineForSource(version.source))
    assert.deepEqual(exportedGuide, { status: 'ready', xml: '' })
    assert.deepEqual(captureImageKeys(version.source.uploadedImage?.uri, false, version.stickers), [])
  }

  // Backup round trip (plus an old-style catalog drawing to prove old backups stay readable).
  const legacyFish = {
    ...newDrawing({
      kind: 'drawing', drawingId: 'fish', drawingName: 'Fish', drawingTheme: 'Ocean',
      drawingSvg: '<svg viewBox="0 0 1000 1000"><path d="M 10 10 L 90 90"/></svg>',
    }),
    sessionId: 'work-old-fish',
    createdAt: '2026-10-01T09:00:00.000Z',
    updatedAt: '2026-10-01T09:05:00.000Z',
    strokes: [{ path: 'M 20 20 L 40 40', color: '#18243A', width: 12, opacity: 1, mode: 'draw' as const }],
  }
  const serializedBackup = await backupJson({ drawings: [reopened, copied, legacyFish] })
  const parsedBackup = parseDrawingBackup(serializedBackup)
  assert.equal(parsedBackup.images.length, 0)
  assert.equal(parsedBackup.drawings.length, 3)

  // Direct buildDrawingBackup round trip includes blank drawings cleanly.
  const built = await buildDrawingBackup(
    { drawings: [reopened, copied], ...emptyBackupSettings },
    (uri) => uri,
    async () => { throw new Error('Blank backup must not read any image files') },
  )
  assert.equal(built.drawings.length, 2)
  assert.equal(built.images.length, 0)

  // Older reader check: drawingSvg is '' (not undefined), so `source.drawingSvg ?? drawings[0].svg` stays ''.
  for (const backedUp of parsedBackup.drawings.filter((d) => d.sessionId !== legacyFish.sessionId)) {
    assert.equal(backedUp.source.kind, 'drawing')
    assert.equal(backedUp.source.drawingSvg, '')
    assert.equal(backedUp.source.drawingSvg ?? drawings[0].svg, '')
    assert.deepEqual(backedUp.strokes, [dot])
  }

  // Restore into a fresh device.
  const restoredEnv = nativeEnv()
  const restore = await restoredEnv.backupModule(serializedBackup).pickAndRestoreDrawingBackup()
  assert.ok(restore)
  assert.equal(restore.added, 3)
  const restoredGallery = await restoredEnv.galleryDrawings()
  assert.equal(restoredGallery.length, 3)
  for (const id of [reopened.sessionId, copied.sessionId]) {
    const restored = await restoredEnv.library.readDrawing(id)
    assert.ok(restored, `restored blank ${id} must exist`)
    assert.deepEqual(restored.strokes, [dot])
    assert.equal(restored.source.drawingId, blankDrawingId)
    assert.equal(restored.source.drawingSvg, '')
    assert.equal(restored.source.uploadedImage, undefined)
    assert.deepEqual(lineForSource(restored.source), { kind: 'inline', xml: '' })
    assert.equal(drawingFromPracticeSource(restored.source).drawing.svg, '')
  }

  // Direct copy of restored drawing still stays blank with exact dot.
  const copyOfRestored = drawingCopy(await restoredEnv.library.readDrawing(reopened.sessionId) as SavedPracticeSession)
  assert.deepEqual(copyOfRestored.strokes, [dot])
  assert.equal(copyOfRestored.source.drawingSvg, '')
})

// 8. DrawingDocument renders ZERO guide SvgXml or guide Image for a blank drawing.
await check('DrawingDocument renders blank background with zero guide SvgXml on blank page', () => {
  const source = readFileSync(new URL('../mobile/src/features/draw/DrawingDocument.tsx', import.meta.url), 'utf8')
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023, jsx: ts.JsxEmit.React },
  }).outputText
  const React = createFakeReact()
  const exports: { DrawingDocument?: (props: Record<string, unknown>) => unknown } = {}
  runInNewContext(js, {
    exports,
    React,
    require(name: string) {
      if (name === 'react') return { ...React, memo: (fn: unknown) => fn }
      if (name === 'react-native') return {
        Image: { name: 'Image' },
        View: { name: 'View' },
        StyleSheet: { create: (s: unknown) => s, absoluteFill: {} },
      }
      if (name === 'react-native-svg') return { SvgXml: { name: 'SvgXml' } }
      if (name === '../../../KeepsakeStamp') return { KeepsakeStampBadge: { name: 'KeepsakeStampBadge' } }
      if (name === '../../data/drawingPhotos') return { currentDrawingImageUri: (uri: string) => uri }
      if (name === '../../data/paperCopyIdentity') return { isPaperCopy: () => false }
      if (name === '../../ui/theme') return { theme: { colors: { surface: '#FFFFFF' } } }
      if (name === './PracticeInk') return { PracticeInk: { name: 'PracticeInk' } }
      throw new Error(`Unexpected import ${name}`)
    },
  })
  const session = { ...newDrawing(blankSourceFixture), strokes: [sampleDot] }
  const nodes = collectElementNodes(exports.DrawingDocument!({ side: 390, session, guideSvg: '' }))
  const renderedTypes = nodes.map((n) => n.type)
  assert.ok(renderedTypes.includes('PracticeInk'), 'ink layer must render')
  assert.ok(!renderedTypes.includes('SvgXml'), 'blank page must render zero SvgXml guide nodes')
  assert.ok(!renderedTypes.includes('Image'), 'blank page must render zero guide Image nodes')
})

// 9. BrushTray visual alternative + DrawMoreSheet hides Guide strength and Trace on paper when omitted for a blank page.
await check('BrushTray offers tappable visual brush alternative when Fill is unavailable and DrawMoreSheet hides camera/guide', () => {
  const React = createFakeReact()

  // Mount PR #149's BrushTray with fillAvailable=false
  const pickersSource = readFileSync(new URL('../mobile/src/features/draw/DrawingPickers.tsx', import.meta.url), 'utf8')
  const pickersJs = ts.transpileModule(pickersSource, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023, jsx: ts.JsxEmit.React },
  }).outputText
  const pickersExports: { BrushTray?: (props: Record<string, unknown>) => unknown } = {}
  runInNewContext(pickersJs, {
    exports: pickersExports,
    React,
    require(name: string) {
      if (name === 'react') return {
        ...React,
        useState: (init: unknown) => [typeof init === 'function' ? (init as () => unknown)() : init, () => undefined],
      }
      if (name === 'react-native') return {
        AccessibilityInfo: { announceForAccessibility: () => undefined },
        ScrollView: { name: 'ScrollView' }, View: { name: 'View' },
        StyleSheet: { create: (s: unknown) => s },
      }
      if (name === '../../../practiceStorageModel') return { watercolorOpacity: 0.72 }
      if (name === '../../ui/Icon') return { Icon: { name: 'Icon' } }
      if (name === '../../ui/PressTarget') return { PressTarget: { name: 'PressTarget' } }
      if (name === '../../ui/Text') return { Text: { name: 'Text' } }
      if (name === '../../ui/theme') return {
        theme: {
          colors: { ink: '#172033', surface: '#FFFFFF', background: '#FFFDF8' },
          pastels: { peach: '#FFE3D6', butter: '#FFF3C4' },
          target: { child: 64, adult: 48, minimum: 44 }, space: { xs: 4, sm: 8, md: 12, lg: 16 },
          radius: { tile: 24, full: 999 }, fontFamily: { 800: 'Nunito_800ExtraBold' },
          border: { emphasis: 2 }, floatingShadow: {}, crayon: { shading: '#17203333' },
          opacity: { disabled: 0.4 },
        },
      }
      if (name === './brushPresentation') return {
        brushGlyphs: { marker: 'M', crayon: 'C', paint: 'W', pencil: 'P', fill: 'F', eraser: 'E' },
        drawingBrushes: [
          { id: 'marker', label: 'Marker' }, { id: 'crayon', label: 'Crayon' },
          { id: 'paint', label: 'Watercolor' }, { id: 'pencil', label: 'Pencil' }, { id: 'fill', label: 'Fill' },
        ],
      }
      if (name === './crayonShades') return { crayons: Array.from({ length: 15 }, (_, i) => ({ value: `#00000${i}`, shades: [] })) }
      if (name === './PracticeInk') return { PracticeInk: { name: 'PracticeInk' } }
      if (name === './watercolor') return { watercolorPigment: (c: string) => c }
      throw new Error(`Unexpected BrushTray import ${name}`)
    },
  })
  const picked: string[] = []
  const trayNodes = collectElementNodes(pickersExports.BrushTray!({
    selected: 'crayon',
    fillAvailable: false,
    alternative: unavailableToolAlternative('unsupported-picture', 'crayon', 'simple'),
    alignRight: false,
    onPick: (tool: string) => picked.push(tool),
  }))
  const altButton = trayNodes.find((n) => n.type === 'PressTarget' && n.props.accessibilityLabel === 'Use Crayon')
  assert.ok(altButton, 'BrushTray must render a visual "Use Crayon" alternative when Fill is unavailable')
  ;(altButton.props.onPress as () => void)()
  assert.deepEqual(picked, ['crayon'], 'tapping the visual alternative selects Crayon')

  // Mount DrawMoreSheet with blank-page actions (no onOpacity, no onPaper)
  const moreSource = readFileSync(new URL('../mobile/src/features/draw/DrawMoreSheet.tsx', import.meta.url), 'utf8')
  const moreJs = ts.transpileModule(moreSource, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023, jsx: ts.JsxEmit.React },
  }).outputText
  const moreExports: { default?: () => unknown } = {}
  runInNewContext(moreJs, {
    exports: moreExports,
    React,
    require(name: string) {
      if (name === 'react') return {
        useEffect: () => undefined, useRef: (v: unknown) => ({ current: v }),
        useState: (init: unknown) => [typeof init === 'function' ? (init as () => unknown)() : init, () => undefined],
      }
      if (name === '@react-native-community/slider') return { __esModule: true, default: { name: 'Slider' } }
      if (name === 'expo-router') return { router: { back: () => undefined, replace: () => undefined } }
      if (name === 'expo-router/react-navigation') return { usePreventRemove: () => undefined }
      if (name === 'react-native') return {
        Platform: { OS: 'ios', isPad: false }, ScrollView: { name: 'ScrollView' }, View: { name: 'View' },
        StyleSheet: { create: (s: unknown) => s }, useWindowDimensions: () => ({ fontScale: 1 }),
      }
      if (name === '../../ui/CanvasButton') return { CanvasButton: { name: 'CanvasButton' } }
      if (name === '../../ui/HoldButton') return { HoldButton: { name: 'HoldButton' } }
      if (name === '../../ui/icons') return { CameraIcon: 'Cam', CornersOutIcon: 'Fit', TrashIcon: 'Trash' }
      if (name === '../../ui/Text') return { Text: { name: 'Text' } }
      if (name === '../../ui/theme') return {
        theme: {
          colors: { background: '#FFFDF8', coral: '#FF7A5C', hairline: '#ECE7DC' },
          target: { child: 64 }, space: { xs: 4, lg: 16, xl: 24 },
          fontFamily: { 800: 'Nunito_800ExtraBold' }, layout: { stackedHeaderFontScale: 2 },
        },
      }
      if (name === '../drawings/RemovalSheet') return { RemovalSheet: { name: 'RemovalSheet' } }
      if (name === '../drawings/useRemovalCheck') return { useRemovalCheck: () => ({ state: { step: 'idle' }, open: () => undefined }) }
      if (name === './drawMoreState') return {
        useDrawMore: () => ({ more: { onFit: () => undefined, startOver: async () => null, endStartOver: () => undefined } }),
      }
      if (name === './saveFeedback') return { alertSaveFailure: () => undefined }
      throw new Error(`Unexpected DrawMoreSheet import ${name}`)
    },
  })
  const moreNodes = collectElementNodes(moreExports.default!())
  assert.ok(!moreNodes.some((n) => n.type === 'Slider'), 'blank DrawMoreSheet must not render Guide strength slider')
  assert.ok(!moreNodes.some((n) => n.props.label === 'Trace on paper instead'), 'blank DrawMoreSheet must not render camera/paper trace button')
  assert.ok(moreNodes.some((n) => n.props.label === 'Fit to screen'), 'blank DrawMoreSheet keeps Fit to screen')
  assert.ok(moreNodes.some((n) => n.props.label === 'Start over'), 'blank DrawMoreSheet keeps Start over')
})

// 10. J1-7: Mounted PictureSheet redirects blank page straight to /draw/blank without showing camera/mode choices.
await check('PictureSheet redirects blank page directly to /draw/blank in a mounted render (J1-7)', () => {
  const React = createFakeReact()
  const sheetSource = readFileSync(new URL('../mobile/src/features/picture/PictureSheet.tsx', import.meta.url), 'utf8')
  const sheetJs = ts.transpileModule(sheetSource, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023, jsx: ts.JsxEmit.React },
  }).outputText

  function renderSheet(params: Record<string, string>) {
    const sheetExports: { default?: () => unknown } = {}
    runInNewContext(sheetJs, {
      exports: sheetExports,
      React,
      require(name: string) {
        if (name === 'react') return {
          ...React,
          useCallback: (fn: unknown) => fn,
          useEffect: () => undefined,
          useRef: (v: unknown) => ({ current: v }),
          useState: (init: unknown) => [typeof init === 'function' ? (init as () => unknown)() : init, () => undefined],
        }
        if (name === 'react-native') return {
          Alert: { alert: () => undefined }, ScrollView: { name: 'ScrollView' }, View: { name: 'View' },
          StyleSheet: { create: (s: unknown) => s }, useWindowDimensions: () => ({ height: 844, fontScale: 1 }),
        }
        if (name === 'expo-router') return {
          Redirect: { name: 'Redirect' },
          router: { back: () => undefined, replace: () => undefined, push: () => undefined },
          useFocusEffect: () => undefined,
          useLocalSearchParams: () => params,
          useNavigation: () => ({ dispatch: () => undefined }),
        }
        if (name === 'expo-router/build/react-navigation/routers') return { StackActions: { replace: () => ({}) } }
        if (name === '../../../../shared/lessons/drawingLessons') return { drawingLessonForPicture: () => undefined }
        if (name === '../../data/blankPage') return { blankPictureId }
        if (name === '../../data/catalog') return { isBlankPicture, pictureLevels, resolvePicture }
        if (name === '../../data/localSettings') return { parseModePreference: () => 'screen', serializeModePreference: () => '' }
        if (name === '../../data/nativeStorage') return { readLocalSetting: async () => null, writeLocalSetting: async () => undefined }
        if (name === '../../data/storageKeys') return { modePreferenceKey: 'mode' }
        if (name === '../../data/drawingImageFiles') return { keepDrawingImages: () => async () => undefined }
        if (name === '../../data/usePictureLine') return { readPictureLine: async () => undefined }
        if (name === '../learn/lessonPractice') return { lessonDestination: () => ({}) }
        if (name === '../paper/usePhotoLease') return { photoHandoff: { handOff: () => undefined } }
        if (name === '../home/useFavorites') return { useFavorites: () => ({ ids: [], status: 'loading' }) }
        if (name === './SubjectChoices') return { SubjectChoices: { name: 'SubjectChoices' } }
        if (name === './subjectModel') return subjectModel
        if (name === './PictureArt') return { PictureArt: { name: 'PictureArt' } }
        if (name === './PictureModeIllustration') return { PictureModeIllustration: { name: 'PictureModeIllustration' } }
        if (name === './picturePastel') return { picturePastel: { fun: 'peach', animals: 'sky' } }
        if (name === '../../ui/Icon') return { Icon: { name: 'Icon' } }
        if (name === '../../ui/icons') return { PencilSimpleIcon: 'Pencil' }
        if (name === '../../ui/Button') return { Button: { name: 'Button' } }
        if (name === '../../ui/PressTarget') return { PressTarget: { name: 'PressTarget' } }
        if (name === '../../ui/Text') return { Text: { name: 'Text' } }
        if (name === '../../ui/theme') return {
          theme: {
            colors: { background: '#FFFDF8', surface: '#FFFFFF', coral: '#FF7A5C', hairline: '#ECE7DC', ink: '#172033' },
            pastels: { sky: '#D9EEFF', peach: '#FFE3D6', butter: '#FFF3C4' },
            target: { child: 64, adult: 48 }, space: { xs: 4, sm: 8, md: 12, lg: 16, xl: 24 },
            radius: { tile: 24, sheet: 28, full: 999 }, fontFamily: { 800: 'Nunito_800ExtraBold' },
            border: { emphasis: 2 }, layout: { stackedHeaderFontScale: 2, picturePreviewMax: 240 },
            sample: { maxContentWidth: 520 },
          },
        }
        throw new Error(`Unexpected PictureSheet import ${name}`)
      },
    })
    return sheetExports.default!() as { type?: string; props?: Record<string, unknown> }
  }

  for (const id of [blankPictureId, blankDrawingId]) {
    const rendered = renderSheet({ id })
    assert.equal(rendered?.type, 'Redirect', `PictureSheet({ id: "${id}" }) must render Redirect`)
    assert.deepEqual(
      JSON.parse(JSON.stringify(rendered?.props?.href)),
      { pathname: '/draw/[id]', params: { id: blankPictureId } },
      `PictureSheet({ id: "${id}" }) must redirect to /draw/blank`,
    )
  }
})

// 11. J1-7: Pressing the Home Just Draw card in a mounted render routes straight to /draw/blank (and guards double-taps).
// `sideFit` stands in for the private builds' EXPO_PUBLIC_SIDE_FIT flag; `query` is what the search field holds.
function mountHome(sideFit: boolean, query = '') {
  const React = createFakeReact()
  const homeSource = readFileSync(new URL('../mobile/src/features/home/HomeScreen.tsx', import.meta.url), 'utf8')
  const homeJs = ts.transpileModule(homeSource, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023, jsx: ts.JsxEmit.React },
  }).outputText

  const pushed: unknown[] = []
  const refs: Array<{ current: unknown }> = []
  let refIndex = 0
  const homeExports: { default?: () => unknown } = {}
  runInNewContext(homeJs, {
    exports: homeExports,
    React,
    require(name: string) {
      if (name === 'react') return {
        ...React,
        useCallback: (fn: unknown) => fn,
        useEffect: () => undefined,
        useRef: (init: unknown) => {
          if (!refs[refIndex]) refs[refIndex] = { current: init }
          return refs[refIndex++]
        },
        // Home's only string state is the search query.
        useState: (init: unknown) => [init === '' ? query : typeof init === 'function' ? (init as () => unknown)() : init, () => undefined],
      }
      if (name === 'react-native') return {
        Alert: { alert: () => undefined }, FlatList: { name: 'FlatList' },
        TextInput: { name: 'TextInput' }, View: { name: 'View' },
        StyleSheet: { create: (s: unknown) => s }, useWindowDimensions: () => ({ width: 390, height: 844 }),
      }
      if (name === 'expo-router') return {
        router: { push: (target: unknown) => pushed.push(target), setParams: () => undefined },
        useFocusEffect: (cb: () => void) => cb(),
        useLocalSearchParams: () => ({}),
      }
      if (name === 'react-native-safe-area-context') return { SafeAreaView: { name: 'SafeAreaView' } }
      if (name === '../../../finishFindModel') return { continueDrawing }
      if (name === '../../data/blankPage') return { blankPictureId }
      if (name === '../../data/catalog') return { catalogPictures, resolvePicture }
      if (name === '../../data/drawingLibrary') return {
        useDrawingLibrary: () => ({ drawings: [], failed: false, refreshing: false, reload: () => undefined }),
      }
      if (name === '../../data/drawingPhotos') return { pickDrawingPhoto: async () => null }
      if (name === '../../data/pictureGroups') return { groupsForPictures: () => [] }
      if (name === '../../ui/Icon') return { Icon: { name: 'Icon' } }
      if (name === '../../devKit') return { sideFitEnabled: sideFit }
      if (name === '../../ui/icons') return { FishSimpleIcon: 'Fish', ImageIcon: 'Img', PencilLineIcon: 'PencilLine', TextAaIcon: 'Text' }
      if (name === '../../ui/PressTarget') return { PressTarget: { name: 'PressTarget' } }
      if (name === '../../ui/Text') return { Text: { name: 'Text' } }
      if (name === '../../ui/theme') return {
        theme: {
          colors: { background: '#FFFDF8', surface: '#FFFFFF', coral: '#FF7A5C', hairline: '#ECE7DC', ink: '#172033', muted: '#667085' },
          pastels: { sky: '#D9EEFF', peach: '#FFE3D6', butter: '#FFF3C4' },
          target: { child: 64, adult: 48 }, space: { xs: 4, sm: 8, md: 12, lg: 16, xl: 24 },
          radius: { tile: 24, full: 999 }, fontFamily: { 800: 'Nunito_800ExtraBold' },
          border: { emphasis: 2 }, floatingShadow: {},
          type: { body: { fontSize: 16 } },
          layout: {
            threeColumns: 768, stackedHeaderFontScale: 2, compactLandscapeHeight: 500,
            homeTitleWidth: 320, favoriteTileWidth: 140,
          },
        },
      }
      if (name === '../learn/LessonShelf') return { LessonShelf: { name: 'LessonShelf' } }
      if (name === '../picture/PictureArt') return { PictureArt: { name: 'PictureArt' } }
      if (name === '../picture/PictureTile') return { PictureTile: { name: 'PictureTile' } }
      if (name === '../picture/picturePastel') return { picturePastel: {} }
      if (name === '../picture/usePictureGrid') return {
        usePictureGrid: () => ({ contentWidth: 390, fontScale: 1, columns: 2, tileWidth: 160 }),
      }
      if (name === './ArtistChoice') return { ArtistChoice: { name: 'ArtistChoice' } }
      if (name === './HomeBar') return { HomeBar: { name: 'HomeBar' }, Wordmark: { name: 'Wordmark' } }
      if (name === './homeModel') return homeModel
      if (name === './PictureShelf') return { PictureShelf: { name: 'PictureShelf' }, PictureShelfPlaceholder: { name: 'PictureShelfPlaceholder' } }
      if (name === './RecentWork') return { RecentWork: { name: 'RecentWork' } }
      if (name === './RetryNotice') return { RetryNotice: { name: 'RetryNotice' } }
      // The stored style is still loading: pictures wait for it, but a blank page doesn't need it.
      if (name === './useArtistLevel') return { useArtistLevel: () => ({ reading: { status: 'loading' }, opening: 'pending', needsChoice: false }) }
      if (name === './useFavorites') return { useFavorites: () => ({ ids: [], status: 'loading' }) }
      throw new Error(`Unexpected HomeScreen import ${name}`)
    },
  })

  return { nodes: collectElementNodes(homeExports.default!()), pushed }
}

await check('HomeScreen Just Draw card navigates directly to /draw/blank when pressed in a mounted render (J1-7)', () => {
  const { nodes, pushed } = mountHome(false)
  const justDrawButton = nodes.find((n) => n.type === 'PressTarget' && n.props.accessibilityLabel === 'Just Draw')
  assert.ok(justDrawButton, 'HomeScreen must render a PressTarget labeled "Just Draw"')
  assert.equal(typeof justDrawButton.props.onPress, 'function', 'Just Draw PressTarget must have an onPress handler')

  ;(justDrawButton.props.onPress as () => void)()
  assert.deepEqual(
    JSON.parse(JSON.stringify(pushed)),
    [{ pathname: '/draw/[id]', params: { id: blankPictureId } }],
    'tapping Just Draw navigates straight to /draw/blank',
  )

  // Double-tap before focus returns must not push a second blank screen.
  ;(justDrawButton.props.onPress as () => void)()
  assert.equal(pushed.length, 1, 'double-tapping Just Draw must not push twice')
})

// Fish from the side is the private builds' headline: a big card right under Just Draw, and nowhere else on Home.
// Production (flag off) has no trace of it.
await check('Fish from the side sits directly under Just Draw only when the side-fit flag is on, and hides during search', () => {
  type Node = { type: string; props: Record<string, unknown>; children: unknown[] }
  const isSideFit = (n: Node | undefined) => typeof n?.props.accessibilityLabel === 'string' && n.props.accessibilityLabel.startsWith('Fish from the side')
  const text = (nodes: Node[]) => JSON.stringify(nodes.map((n) => n.children))
  // The Home header's own rendered children, in order: conditionals that render nothing drop out, but a section
  // (a fragment, a shelf) stays one entry, so "next" means nothing at all sits between two of them.
  const headerOf = (nodes: Node[]) => {
    const list = nodes.find((n) => n.type === 'FlatList')
    assert.ok(list, 'Home renders its FlatList')
    const header = list.props.ListHeaderComponent as Node
    return (header.children.flat(Infinity) as unknown[]).filter((child): child is Node => !!child && typeof child === 'object')
  }
  {
    const { nodes } = mountHome(false)
    assert.equal(nodes.filter(isSideFit).length, 0, 'flag off: no side-fit entry')
    assert.ok(!text(nodes).includes('Fish from the side'), 'flag off: Home never says Fish from the side')
  }
  const { nodes, pushed } = mountHome(true)
  assert.equal(nodes.filter(isSideFit).length, 1, 'flag on: exactly one side-fit entry')
  const header = headerOf(nodes)
  const justDraw = header.findIndex((n) => n.props.accessibilityLabel === 'Just Draw')
  assert.ok(justDraw >= 0, 'Just Draw is a direct child of the Home header')
  assert.ok(isSideFit(header[justDraw + 1]), 'the side-fit card is the Home header\'s very next child after Just Draw, with no section between')
  const card = header[justDraw + 1]
  const flat = (style: unknown): unknown[] => Array.isArray(style) ? style.flatMap(flat) : [style]
  const [justDrawShape] = flat(header[justDraw].props.style)
  assert.equal(flat(card.props.style)[0], justDrawShape, 'the side-fit card shares Just Draw\'s card shape')
  assert.ok(text([card]).includes('Fish from the side'), 'its title stays "Fish from the side"')
  ;(card.props.onPress as () => void)()
  assert.deepEqual(pushed, ['/side-fit'], 'it opens the side-fit trial')
  // Search results hide both big cards.
  {
    const { nodes } = mountHome(true, 'fish')
    assert.equal(nodes.filter(isSideFit).length, 0, 'flag on, searching: no side-fit card')
    assert.ok(!nodes.some((n) => n.props.accessibilityLabel === 'Just Draw'), 'flag on, searching: no Just Draw card either')
  }
})

const plainStrokes = (strokes: PracticeStroke[] | undefined) => (
  strokes?.map(({ path, color, width, opacity, mode }) => ({ path, color, width, opacity, mode }))
)

// 12. J2-1: Emptied page that changed elsewhere returns 'empty' on Back, Done, and Save a copy, leaving the replacing record intact.
await check('Back and Done on an emptied blank page that changed elsewhere return empty and keep the replacing record intact (J2-1)', async () => {
  const secondStroke: PracticeStroke = { ...sampleDot, path: 'M 200 200 L 240 240' }

  // 12a. Delete-time 'changed': dot -> autosave -> replaced elsewhere -> Undo -> Back and Done return 'empty'.
  {
    const { disk, io } = createDisk()
    const { library } = openLibrary(io)
    const initial = newDrawing(blankSourceFixture)
    const editor = mountEditor(library, initial, false)
    editor.view.change((s) => ({ ...s, strokes: [sampleDot] }))
    editor.render()
    await flushAutosave(editor)
    assert.equal(disk.files.size, 1)

    const committed = (await library.readDrawing(initial.sessionId))!
    const replaced: SavedPracticeSession = { ...committed, strokes: [sampleDot, secondStroke] }
    assert.equal(await library.saveDrawing(replaced, library.openDrawingLease(initial.sessionId, committed)), 'saved')

    editor.view.undoStroke()
    editor.render()
    assert.equal(await editor.view.saveLatest('leave'), 'empty', 'Back on emptied page changed elsewhere must return empty')
    editor.view.release()
    assert.equal(await editor.view.saveLatest((v) => ({ ...v, finishedAt: '2026-12-19T10:00:00.000Z' })), 'empty', 'Done on emptied page changed elsewhere must return empty')
    editor.view.release()
    assert.equal(disk.files.size, 1, 'replacing record stays intact on disk')
    assert.deepEqual(plainStrokes((await relaunchRead(io, initial.sessionId))?.strokes), [sampleDot, secondStroke])
    editor.unmount()
  }

  // 12b. changed.current already set (e.g. verify() on focus return) before Undo: Back hits changed.current and returns 'empty'.
  {
    const { disk, io } = createDisk()
    const { library } = openLibrary(io)
    const initial = newDrawing(blankSourceFixture)
    const editor = mountEditor(library, initial, false)
    editor.view.change((s) => ({ ...s, strokes: [sampleDot] }))
    editor.render()
    await flushAutosave(editor)

    const committed = (await library.readDrawing(initial.sessionId))!
    const replaced: SavedPracticeSession = { ...committed, strokes: [sampleDot, secondStroke] }
    assert.equal(await library.saveDrawing(replaced, library.openDrawingLease(initial.sessionId, committed)), 'saved')

    await editor.view.verify()
    assert.equal(editor.render().changedElsewhere, true, 'verify detects the replacing record')

    editor.view.undoStroke()
    editor.render()
    assert.equal(await editor.view.saveLatest('leave'), 'empty', 'Back with changed.current already set on emptied page must return empty')
    editor.view.release()
    assert.equal(disk.files.size, 1, 'replacing record stays intact on disk')
    assert.deepEqual(plainStrokes((await relaunchRead(io, initial.sessionId))?.strokes), [sampleDot, secondStroke])
    editor.unmount()
  }
})

await check('Save a copy from an emptied blank page that changed elsewhere returns empty and keeps the replacing record intact (J2-1)', async () => {
  const secondStroke: PracticeStroke = { ...sampleDot, path: 'M 200 200 L 240 240' }
  const { disk, io } = createDisk()
  const { library } = openLibrary(io)
  const initial = newDrawing(blankSourceFixture)
  const editor = mountEditor(library, initial, false)
  editor.view.change((s) => ({ ...s, strokes: [sampleDot] }))
  editor.render()
  await flushAutosave(editor)

  const committed = (await library.readDrawing(initial.sessionId))!
  const replaced: SavedPracticeSession = { ...committed, strokes: [sampleDot, secondStroke] }
  assert.equal(await library.saveDrawing(replaced, library.openDrawingLease(initial.sessionId, committed)), 'saved')

  await editor.view.verify()
  assert.equal(editor.render().changedElsewhere, true, 'verify detects the replacing record')

  editor.view.undoStroke()
  editor.render()
  assert.equal(await editor.view.saveCopy(), 'empty', 'Save a copy from emptied page that changed elsewhere must return empty')
  editor.view.release()
  assert.equal(disk.files.size, 1, 'no empty copy is written and replacing record stays intact')
  assert.deepEqual(plainStrokes((await relaunchRead(io, initial.sessionId))?.strokes), [sampleDot, secondStroke])

  // If the user stays and taps Redo, Save a copy still saves the restored dot without touching the replacement.
  editor.view.redoStroke()
  editor.render()
  assert.equal(await editor.view.saveCopy(), 'saved', 'Redo then Save a copy saves the restored mark as a new drawing')
  editor.view.release()
  const copyId = editor.render().session.sessionId
  assert.notEqual(copyId, initial.sessionId)
  assert.equal(disk.files.size, 2)
  assert.deepEqual(plainStrokes((await relaunchRead(io, copyId))?.strokes), [sampleDot])
  assert.deepEqual(plainStrokes((await relaunchRead(io, initial.sessionId))?.strokes), [sampleDot, secondStroke])
  editor.unmount()
})

// 13. J2-2: Back on an emptied, already-saved page with failing storage returns 'empty', and no tile or backup entry appears.
await check('Back on an emptied, already-saved blank page with failing storage returns empty and shows no tile or backup entry (J2-2)', async () => {
  for (const failOn of ['read', 'remove'] as const) {
    const { disk, io } = createDisk()
    const { library, storage, rows } = openLibrary(io)
    const initial = newDrawing(blankSourceFixture)
    const editor = mountEditor(library, initial, false)
    editor.view.change((s) => ({ ...s, strokes: [sampleDot] }))
    editor.render()
    await flushAutosave(editor)
    assert.equal(disk.files.size, 1)

    editor.view.undoStroke()
    editor.render()
    await flushAutosave(editor)
    assert.equal(editor.view.dirty, false, `${failOn}: emptied page is already saved`)

    disk.before = async (op) => {
      if (op === failOn) throw new Error(`Storage failed on ${failOn}`)
    }
    const outcome = await editor.view.saveLatest('leave')
    assert.equal(outcome, 'empty', `${failOn}: Back on already-saved emptied page must return empty when storage fails`)
    assert.equal(editor.render().saveFailed, false, `${failOn}: Back must not flag saveFailed`)
    editor.view.release()

    // Once storage recovers, confirm the leftover empty record on disk produces zero gallery tiles and zero backup entries.
    disk.before = async () => undefined
    assert.equal(disk.files.size, 1, `${failOn}: leftover empty record remains on disk after failed delete`)
    const rawStored = await storage.loadPreviousWorkSessions()
    assert.equal(rawStored.length, 1, `${failOn}: raw storage still contains the leftover empty record`)
    assert.equal(rawStored[0].strokes.length, 0)

    const gallery = await galleryDrawingsFrom(storage, rows)
    assert.deepEqual(gallery, [], `${failOn}: gallery filters out the leftover empty record`)
    assert.equal(continueDrawing(gallery), undefined, `${failOn}: Continue hides the leftover empty record`)

    const backup = await buildDrawingBackup(
      { drawings: rawStored, ...emptyBackupSettings },
      (uri) => uri,
      async () => { throw new Error('No images expected') },
    )
    assert.deepEqual(backup.drawings, [], `${failOn}: backup excludes the leftover empty record`)
    editor.unmount()
  }

  // Contrast: if the Undo has NOT been saved yet (disk still holds the dot), failing storage must still return 'failed'.
  {
    const { disk, io } = createDisk()
    const { library } = openLibrary(io)
    const editor = mountEditor(library, newDrawing(blankSourceFixture), false)
    editor.view.change((s) => ({ ...s, strokes: [sampleDot] }))
    editor.render()
    await flushAutosave(editor)
    editor.view.undoStroke()
    editor.render()
    disk.before = async () => { throw new Error('Storage down') }
    assert.equal(await editor.view.saveLatest('leave'), 'failed', 'unsaved Undo with failing storage must not silently leave dot on disk')
    editor.unmount()
  }

  // Contrast: deleted elsewhere stays separate from storage throws and still returns 'deleted'.
  {
    const { io } = createDisk()
    const { library } = openLibrary(io)
    const initial = newDrawing(blankSourceFixture)
    const editor = mountEditor(library, initial, false)
    editor.view.change((s) => ({ ...s, strokes: [sampleDot] }))
    editor.render()
    await flushAutosave(editor)
    editor.view.undoStroke()
    editor.render()
    await flushAutosave(editor)
    assert.equal(await library.deleteDrawing(initial.sessionId), true)
    assert.equal(await editor.view.saveLatest('leave'), 'deleted', 'deleted elsewhere must still return deleted')
    editor.unmount()
  }
})

// 14. Races: a stroke or a Redo during each disk step of the empty-page delete always leaves final ink on disk.
await check('stroke or Redo during each disk step of empty-page delete leaves final ink on disk', async () => {
  const newStroke: PracticeStroke = { ...sampleDot, path: 'M 250 250 L 350 350', color: '#D53540' }
  for (const action of ['stroke', 'redo'] as const) {
    let steps = 0
    for (let pauseAt = 1; ; pauseAt += 1) {
      const { disk, io } = createDisk()
      const { library } = openLibrary(io)
      const initial = newDrawing(blankSourceFixture)
      const editor = mountEditor(library, initial, false)
      editor.view.change((s) => ({ ...s, strokes: [sampleDot] }))
      editor.render()
      await flushAutosave(editor)
      assert.equal(disk.files.size, 1)

      editor.view.undoStroke()
      editor.render()

      disk.log.length = 0
      const gate = deferred()
      let paused = false
      let pausedOp = ''
      disk.before = async (op, name) => {
        if (!paused && disk.log.length === pauseAt) {
          paused = true
          pausedOp = `${op} ${name}`
          await gate.promise
        }
      }

      const discarding = editor.view.saveInBackground()
      await settle(24)
      if (!paused) {
        assert.equal(await discarding, 'empty')
        editor.unmount()
        break
      }
      steps += 1

      if (action === 'stroke') {
        editor.view.change((s) => ({ ...s, strokes: [...s.strokes, newStroke] }))
      } else {
        editor.view.redoStroke()
      }
      editor.render()

      disk.before = async () => undefined
      gate.resolve()
      assert.equal(await discarding, 'saved', `${action} during step ${pauseAt} (${pausedOp}) must save final ink`)
      await settle(24)

      const saved = await relaunchRead(io, initial.sessionId)
      assert.ok(saved, `${action} during step ${pauseAt} (${pausedOp}): record must exist on disk`)
      assert.deepEqual(
        plainStrokes(saved.strokes),
        action === 'stroke' ? [newStroke] : [sampleDot],
        `${action} during step ${pauseAt} (${pausedOp}): final ink must be on disk`,
      )
      editor.unmount()
    }
    assert.ok(steps >= 4, `${action}: must exercise every disk step of empty-page delete (read + 3 removes), saw ${steps}`)
  }
})

// 15. Pending stamp: a later Redo after emptying the blank page restores both the dot and the stamp.
await check('pending stamp on an emptied blank page is restored alongside the dot on a later Redo', async () => {
  const { disk, io } = createDisk()
  const { library } = openLibrary(io)
  const initial = newDrawing(blankSourceFixture)
  const editor = mountEditor(library, initial, false)
  editor.view.change((s) => ({ ...s, strokes: [sampleDot] }))
  editor.render()
  assert.equal(await editor.view.saveLatest((v) => ({ ...v, finishedAt: '2026-12-19T10:00:00.000Z' })), 'saved')
  editor.view.release()

  const committed = (await library.readDrawing(initial.sessionId))!
  const sheetLease = library.openDrawingLease(initial.sessionId, committed)
  assert.equal(
    await library.saveDrawing({ ...committed, stamp: 'star', updatedAt: '2026-12-19T10:00:05.000Z' }, sheetLease),
    'saved',
  )

  const gate = deferred()
  let gated = false
  disk.before = async (op) => {
    if (op === 'read' && !gated) {
      gated = true
      await gate.promise
    }
  }

  const stampSync = editor.view.refreshStamp(initial.sessionId)
  await settle(10)
  assert.equal(gated, true, 'stamp read is pending on disk')

  editor.view.undoStroke()
  editor.render()
  const discarding = editor.view.saveInBackground()
  await settle(10)

  disk.before = async () => undefined
  gate.resolve()
  assert.equal(await stampSync, true, 'pending stamp read completes')
  assert.equal(await discarding, 'empty', 'backgrounding emptied page deletes the stamped record')
  assert.equal(disk.files.size, 0, 'disk has zero files while page is empty')

  editor.view.redoStroke()
  editor.render()
  assert.deepEqual(editor.view.session.strokes, [sampleDot], 'Redo restores the dot')
  assert.equal(editor.view.session.stamp, 'star', 'Redo preserves the pending stamp')

  assert.equal(await editor.view.saveLatest('leave'), 'saved', 'saving after Redo persists both dot and stamp')
  const reopened = await relaunchRead(io, initial.sessionId)
  assert.ok(reopened)
  assert.deepEqual(plainStrokes(reopened.strokes), [sampleDot], 'reopened drawing holds the dot')
  assert.equal(reopened.stamp, 'star', 'reopened drawing holds the stamp')
  editor.unmount()
})

// 16. Emptying a copy deletes only the copy (both gallery copy and Save-a-copy after changedElsewhere).
await check('emptying a copied blank page deletes only the copy and leaves the original intact', async () => {
  // 16a. Gallery copy opened, emptied, and left.
  {
    const { disk, io } = createDisk()
    const { library, storage } = openLibrary(io)
    const initial = newDrawing(blankSourceFixture)
    const first = mountEditor(library, initial, false)
    first.view.change((s) => ({ ...s, strokes: [sampleDot] }))
    first.render()
    assert.equal(await first.view.saveLatest('leave'), 'saved')
    first.unmount()

    const original = (await library.readDrawing(initial.sessionId))!
    assert.equal(await library.copyDrawing(original), true)
    assert.equal(disk.files.size, 2)
    const copy = (await storage.loadPreviousWorkSessions()).find((s) => s.sessionId !== original.sessionId)!
    assert.ok(copy)

    const copyEditor = mountEditor(library, copy, true)
    copyEditor.view.undoStroke()
    copyEditor.render()
    assert.equal(await copyEditor.view.saveLatest('leave'), 'empty', 'emptying a gallery copy returns empty')
    assert.equal(disk.files.size, 1, 'only the copy is deleted')
    assert.equal(await relaunchRead(io, copy.sessionId), null, 'the copy is gone from disk')
    assert.deepEqual(plainStrokes((await relaunchRead(io, original.sessionId))?.strokes), [sampleDot], 'the original drawing stays intact')
    copyEditor.unmount()
  }

  // 16b. Copy created via saveCopy() after changedElsewhere, then emptied and left.
  {
    const secondStroke: PracticeStroke = { ...sampleDot, path: 'M 200 200 L 240 240' }
    const { disk, io } = createDisk()
    const { library } = openLibrary(io)
    const initial = newDrawing(blankSourceFixture)
    const editor = mountEditor(library, initial, false)
    editor.view.change((s) => ({ ...s, strokes: [sampleDot] }))
    editor.render()
    await flushAutosave(editor)

    const committed = (await library.readDrawing(initial.sessionId))!
    const replaced: SavedPracticeSession = { ...committed, strokes: [sampleDot, secondStroke] }
    assert.equal(await library.saveDrawing(replaced, library.openDrawingLease(initial.sessionId, committed)), 'saved')

    editor.view.change((s) => ({ ...s, strokes: [...s.strokes, secondStroke] }))
    editor.render()
    assert.equal(await editor.view.save(), 'changed')
    assert.equal(await editor.view.saveCopy(), 'saved')
    editor.view.release()
    const copyId = editor.render().session.sessionId
    assert.notEqual(copyId, initial.sessionId)
    assert.equal(disk.files.size, 2)

    editor.view.undoStroke()
    editor.view.undoStroke()
    editor.render()
    assert.equal(editor.view.session.strokes.length, 0)
    assert.equal(await editor.view.saveLatest('leave'), 'empty', 'emptying a saveCopy() drawing returns empty')
    assert.equal(disk.files.size, 1, 'only the copy is deleted')
    assert.equal(await relaunchRead(io, copyId), null, 'the copy is gone from disk')
    assert.deepEqual(plainStrokes((await relaunchRead(io, initial.sessionId))?.strokes), [sampleDot, secondStroke], 'the original slot stays intact')
    editor.unmount()
  }
})

// 17. #167 (CodeRabbit on #153): double failure in deleteSessionInQueue (remove rejects AND read-back fails transiently).
await check('failed discard with transient read-back error keeps lease when file survived, and reports deleted when file was actually removed', async () => {
  // Case A: remove fails BEFORE deleting the file, and the read-back check also fails transiently.
  // The lease must NOT be revoked, so a subsequent Redo save succeeds instead of showing a false changed-elsewhere alert.
  {
    const { disk, io } = createDisk()
    const { library } = openLibrary(io)
    const initial = newDrawing(blankSourceFixture)
    const editor = mountEditor(library, initial, false)
    editor.view.change((s) => ({ ...s, strokes: [sampleDot] }))
    editor.render()
    assert.equal(await editor.view.save(), 'saved')

    editor.view.undoStroke()
    editor.render()
    assert.equal(editor.view.session.strokes.length, 0)

    let failedRemove = false
    disk.before = async (op) => {
      if (op === 'remove') {
        failedRemove = true
        throw new Error('transient remove error')
      }
      if (op === 'read' && failedRemove) throw new Error('transient read-back error')
    }
    assert.equal(await editor.view.saveLatest('leave'), 'failed', 'double failure fails discard without losing editor state')
    editor.view.release()
    disk.before = async () => undefined
    assert.equal(disk.files.size, 1, 'the drawing file survived on disk')

    editor.view.redoStroke()
    editor.render()
    assert.equal(await editor.view.saveLatest('leave'), 'saved', 'Redo save succeeds cleanly (no false changed-elsewhere notice)')
    assert.equal(editor.render().changedElsewhere, false)
    editor.unmount()
  }

  // Case B: remove ACTUALLY deletes the file before rejecting, and read-back also fails transiently.
  // Once reads recover, the next save/check still detects the missing file as deleted (never silently revives it).
  {
    const { disk, io } = createDisk()
    const { library } = openLibrary(io)
    const initial = newDrawing(blankSourceFixture)
    const editor = mountEditor(library, initial, false)
    editor.view.change((s) => ({ ...s, strokes: [sampleDot] }))
    editor.render()
    assert.equal(await editor.view.save(), 'saved')

    editor.view.undoStroke()
    editor.render()

    let removedAndFailed = false
    disk.before = async (op, name) => {
      if (op === 'remove' && disk.files.has(name)) {
        disk.files.delete(name) // The file really left disk before the error was reported.
        removedAndFailed = true
        throw new Error('post-unlink error')
      }
      if (op === 'read' && removedAndFailed) throw new Error('transient read-back error')
    }
    assert.equal(await editor.view.saveLatest('leave'), 'failed')
    editor.view.release()
    disk.before = async () => undefined
    assert.equal(disk.files.size, 0, 'the drawing file was actually removed')

    editor.view.redoStroke()
    editor.render()
    assert.equal(await editor.view.saveLatest('leave'), 'deleted', 'a genuine removal is still detected as deleted once reads recover')
    editor.unmount()
  }

  // Case C: remove fails leaving corrupt bytes on disk -> read-back throws UnreadableDrawingRecordError -> lease IS revoked.
  {
    const { disk, io } = createDisk()
    const { library } = openLibrary(io)
    const initial = newDrawing(blankSourceFixture)
    const editor = mountEditor(library, initial, false)
    editor.view.change((s) => ({ ...s, strokes: [sampleDot] }))
    editor.render()
    assert.equal(await editor.view.save(), 'saved')
    const before = (await library.readDrawing(initial.sessionId))!
    const lease = library.openDrawingLease(initial.sessionId, before)

    disk.before = async (op, name) => {
      if (op === 'remove' && disk.files.has(name)) {
        disk.files.set(name, '{corrupt')
        throw new Error('corrupt partial remove')
      }
    }
    await assert.rejects(library.deleteLeasedDrawing(lease, () => true))
    disk.before = async () => undefined
    // Even if identical bytes were later restored, the lease was revoked by the corrupt read-back.
    for (const key of disk.files.keys()) disk.files.set(key, JSON.stringify(before))
    assert.equal(await library.checkDrawing(lease), 'changed', 'corrupt read-back revokes the lease')
    editor.unmount()
  }

  // Case D (PR #234 review finding 3): when delete fails with insufficient-space AND read-back fails transiently,
  // deleteSessionInQueue throws the delete's original insufficient-space error (not the read-back error) and keeps the lease.
  {
    const { disk, io } = createDisk()
    const { library } = openLibrary(io)
    const initial = newDrawing(blankSourceFixture)
    const editor = mountEditor(library, initial, false)
    editor.view.change((s) => ({ ...s, strokes: [sampleDot] }))
    editor.render()
    assert.equal(await editor.view.save(), 'saved')
    const before = (await library.readDrawing(initial.sessionId))!
    const lease = library.openDrawingLease(initial.sessionId, before)

    let failedRemove = false
    disk.before = async (op) => {
      if (op === 'remove') {
        failedRemove = true
        throw new LibraryReplayRepairError('insufficient-space', 'Device full during delete')
      }
      if (op === 'read' && failedRemove) throw new Error('transient read-back error')
    }
    await assert.rejects(
      library.deleteLeasedDrawing(lease, () => true),
      (error: unknown) => error instanceof LibraryReplayRepairError && error.reason === 'insufficient-space',
      'original insufficient-space error is preserved even when read-back also fails',
    )
    disk.before = async () => undefined
    assert.equal(await library.checkDrawing(lease), 'saved', 'lease stays current while intact file survived')
    editor.unmount()
  }
})

if (failures.length > 0) {
  console.error(`Just Draw checks failed (${failures.length}):`)
  for (const failure of failures) console.error(`- ${failure}`)
  process.exit(1)
}

console.log('Just Draw checks passed: one-tap blank entry, untouched/emptied exit (no save/tile/backup), eraser-only guard, single-dot persistence across save/finish/reopen/copy/export/backup/restore, zero guide/catalog fallback, and #149 tool coordination')
