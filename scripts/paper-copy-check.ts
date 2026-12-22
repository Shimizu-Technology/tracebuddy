// Issue #111 (p2.15): Decorate a copy of a paper drawing — end-to-end checks in Node.
// Covers identity, original immutability, cancel, untouched-copy discard, reopen & full-opacity rendering,
// single-file sharing & delete safety, backup/restore round trip, #141 grown-up PhotoSave export,
// unreadable-photo & storage-full errors, and 390/1280 layout/accessibility.
import assert from 'node:assert/strict'

import * as captureUtils from '../mobile/captureUtils'
import { documentCapture } from '../mobile/nativeSafetyModel'
import type { PracticeStroke, SavedPracticeSession } from '../mobile/practiceStorageModel'
import { isUntouchedBlankDrawing } from '../mobile/src/data/blankPage'
import { catalogPictures, lineForSource, paperCopyPicture, paramsForPicture, paramsForSource, resolvePicture, sourceForPicture } from '../mobile/src/data/catalog'
import { buildDrawingBackup, parseDrawingBackup } from '../mobile/src/data/drawingBackupModel'
import * as drawingSession from '../mobile/src/data/drawingSession'
import {
  isPaperCopy,
  isPaperCopySource,
  isUntouchedDraft,
  isUntouchedPaperCopy,
  makePaperCopyDrawing,
  makePaperCopySource,
  paperCopyDrawingId,
  paperCopyErrorView,
  paperCopyTitle,
  paramsForPaperCopy,
  preparePaperCopy,
} from '../mobile/src/data/paperCopyModel'
import { isPaperKeepsake, makePaperKeepsake } from '../mobile/src/data/paperKeepsakeModel'
import { createPracticeImageCleanup, drawingImageUris } from '../mobile/src/data/practiceImageCleanup'
import { drawingTitle, keepsakeImageFolder, practiceImageFolder, rebasePracticeImageUri } from '../mobile/src/data/practiceSource'
import { LibraryReplayRepairError } from '../mobile/src/data/libraryReplay'
import { supportsFill } from '../mobile/src/features/draw/fillGuide'
import { hasGuide, toggleGuide } from '../mobile/src/features/draw/guideVisibility'
import { reopenDestination } from '../mobile/src/features/drawings/drawingsModel'
import { createPaperCopyFlow } from '../mobile/src/features/drawings/paperCopyFlow'
import { resolvePaperPicture } from '../mobile/src/features/paper/paperPicture'
import * as exportRevision from '../mobile/src/features/photos/exportRevision'
import type { PhotoSaveInputs } from '../mobile/src/features/photos/photoSession'
import { theme } from '../mobile/src/ui/theme'
import { layout, targets } from './native-layout-harness'
import { check, createDisk, failed, mountEditor, openLibrary, passed, relaunchRead, settle } from './native-draw-save-fixtures'
import { docs, nativeEnv, withinTurns } from './native-storage-fakes'
import { createHookRuntime, loadHookModule, stubbedModules } from './paper-hook-harness'
import { mount as mountPhotos } from './photo-approval-session-harness'

// Minimal complete 1x1 JPEG bytes with SOF0 + SOS + EOI (passes both isCompleteImageFile and native-storage-fakes Image.getSize).
const sampleJpegBytes = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
  0x00, 0x01, 0x00, 0x00,
  0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x01, 0x00, 0x01, 0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
  0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0xd2, 0xcf, 0x20, 0xff, 0xd9,
])
const sampleJpegBase64 = sampleJpegBytes.toString('base64')

const picture = catalogPictures('simple').find((candidate) => candidate.id === 'fish') ?? catalogPictures('simple')[0]
assert.ok(picture, 'catalog must have a sample picture')
const guideSvg = '<svg viewBox="0 0 1000 1000"><path d="M 10 10 L 90 90 Z"/></svg>'
const keepsakePhotoUri = `${docs}${keepsakeImageFolder}/work-paper-orig.jpg`

function makeSampleKeepsake(uri = keepsakePhotoUri) {
  const base = drawingSession.newDrawing(sourceForPicture(picture, guideSvg))
  return makePaperKeepsake(
    { ...base, sessionId: 'work-keepsake-orig', createdAt: '2026-12-20T09:00:00.000Z', updatedAt: '2026-12-20T09:00:00.000Z' },
    { uri, width: 1200, height: 1600 },
  )
}

const sampleStroke: PracticeStroke = {
  path: 'M 220 240 L 420 460',
  color: '#D53540',
  width: 18,
  opacity: 1,
  mode: 'draw',
}

const sampleErase: PracticeStroke = {
  path: 'M 200 200 L 500 500',
  color: '#FFFFFF',
  width: 32,
  opacity: 1,
  mode: 'erase',
}

const emptyBackupSettings = {
  progress: { version: 1 as const, completedLessonIds: [], stepByLessonId: {} },
  artFavorites: [],
  legacyFavorites: [],
}

type Element = { type: unknown; props: Record<string, unknown> }
const jsx = (type: unknown, props: Record<string, unknown>): Element => ({ type, props })
const jsxRuntime = { jsx, jsxs: jsx, Fragment: 'Fragment' }
const flatten = (style: unknown): Record<string, unknown> => Array.isArray(style) ? Object.assign({}, ...style.map(flatten)) : (style || {}) as Record<string, unknown>
const native = {
  StyleSheet: { create: <T,>(styles: T) => styles, absoluteFill: {}, hairlineWidth: 1 },
  View: 'View', Image: 'Image', ScrollView: 'ScrollView',
}

function elements(node: unknown, open: readonly unknown[] = []): Element[] {
  if (Array.isArray(node)) return node.flatMap((child) => elements(child, open))
  if (!node || typeof node !== 'object' || !('props' in node)) return []
  const element = node as Element
  if (open.includes(element.type)) return elements((element.type as (props: unknown) => unknown)(element.props), open)
  return [element, ...elements(element.props.children, open)]
}

async function flushAutosave(editor: ReturnType<typeof mountEditor>) {
  editor.timers.advance(120)
  await settle(20)
  editor.render()
}

// 1. Paper copy identity, title, catalog resolution, and non-camera guard.
await check('paper copy creates a separate editable drawing using the photo once and preserves title', () => {
  const keepsake = makeSampleKeepsake()
  const copy = makePaperCopyDrawing(keepsake)

  assert.notEqual(copy.sessionId, keepsake.sessionId, 'copy has a distinct sessionId')
  assert.equal(isPaperKeepsake(keepsake), true)
  assert.equal(isPaperKeepsake(copy), false, 'copy is an editable drawing, not a paper keepsake')
  assert.equal(isPaperCopy(keepsake), false)
  assert.equal(isPaperCopy(copy), true)
  assert.equal(isPaperCopySource(copy.source), true)
  assert.equal(copy.source.drawingId, paperCopyDrawingId)
  assert.equal(copy.source.uploadedImage?.uri, keepsake.paperPhoto.uri, 'copy references the same photo URI')
  assert.equal(copy.source.drawingSvg, '', 'no catalog SVG fallback')
  assert.equal(copy.guideOpacity, 0.66, 'keeps maximum older-2.0 guideOpacity (0.66)')
  assert.equal(copy.title, paperCopyTitle(keepsake))
  assert.equal(drawingTitle(copy), `${drawingTitle(keepsake)} copy`, 'drawingTitle preserves paper copy title')
  assert.equal(hasGuide(copy.source, ''), false, 'base photo is not a hideable tracing guide')
  assert.equal(supportsFill('', copy.source.kind === 'upload'), false, 'Fill is disabled on photo base')
  assert.deepEqual(lineForSource(copy.source), { kind: 'inline', xml: '' })

  // Shared catalog.ts helpers: direct builder and route-param round-trip produce identical sources and params.
  const params = paramsForPaperCopy(keepsake)
  const directSource = makePaperCopySource(keepsake)
  assert.deepEqual(params, paramsForSource(directSource), 'paramsForPaperCopy matches catalog paramsForSource')
  const resolved = resolvePicture(params)
  assert.ok(resolved, 'resolvePicture resolves paper copy params')
  assert.equal(resolved.id, paperCopyDrawingId)
  assert.equal(resolved.uploadedImage?.uri, keepsake.paperPhoto.uri)
  assert.equal(resolved.name, paperCopyTitle(keepsake))
  assert.deepEqual(sourceForPicture(resolved, ''), directSource, 'makePaperCopySource matches catalog sourceForPicture')
  assert.deepEqual(paramsForPicture(paperCopyPicture(resolved.name, resolved.uploadedImage!)), params)
  assert.equal(resolvePaperPicture(params), null, 'paper copy never opens camera tracing')
  assert.equal(reopenDestination(keepsake).kind, 'keepsake', 'original keeps photo viewer destination')
  assert.equal(reopenDestination(copy).kind, 'draw', 'copy reopens in Draw')
})

// 2. Cancel before the copy is made leaves nothing, never revives a cancelled action or discarded photo.
await check('cancel during confirm or preparing makes nothing and never revives a cancelled action or discarded photo', async () => {
  const keepsake = makeSampleKeepsake()
  let handedOff = 0
  let opened = 0

  // 2a. Cancel from confirm dialog.
  const flow = createPaperCopyFlow({
    prepare: async () => { throw new Error('prepare must not run when cancelled in confirm') },
    onReady: () => { opened += 1 },
  })
  assert.equal(flow.current.step, 'idle')
  flow.open()
  assert.equal(flow.current.step, 'confirm')
  flow.cancel()
  assert.equal(flow.current.step, 'idle')
  assert.equal(opened, 0)

  // 2b. Cancel mid-prepare while photo check is in flight -> late resolution is ignored, no handOff, no navigation.
  let resolveRead!: (value: SavedPracticeSession | null) => void
  const readPromise = new Promise<SavedPracticeSession | null>((resolve) => { resolveRead = resolve })
  const flow2 = createPaperCopyFlow({
    prepare: (isCurrent) => preparePaperCopy(keepsake.sessionId, isCurrent, {
      readKeepsake: () => readPromise,
      admitWrite: async () => undefined,
      isPhotoReadable: async () => true,
      freeDiskBytes: async () => 50 * 1024 * 1024,
      resolveUri: (uri) => uri,
      handOffPhoto: () => { handedOff += 1 },
    }),
    onReady: () => { opened += 1 },
  })
  flow2.open()
  const run = flow2.confirm()
  assert.equal(flow2.current.step, 'preparing')
  flow2.cancel()
  assert.equal(flow2.current.step, 'idle')
  resolveRead(keepsake)
  await run
  assert.equal(flow2.current.step, 'idle', 'cancelled flow stays idle after late resolution')
  assert.equal(handedOff, 0, 'cancelled prepare never hands off photo lease')
  assert.equal(opened, 0, 'cancelled prepare never navigates to Draw')

  // 2c. Discarded/deleted keepsake -> missing state with canRetry: false (never revived).
  const missingResult = await preparePaperCopy(keepsake.sessionId, () => true, {
    readKeepsake: async () => null,
    admitWrite: async () => undefined,
    isPhotoReadable: async () => true,
    freeDiskBytes: async () => 50 * 1024 * 1024,
    resolveUri: (uri) => uri,
    handOffPhoto: () => { handedOff += 1 },
  })
  assert.deepEqual(missingResult, { kind: 'missing' })
  assert.equal(paperCopyErrorView('missing').canRetry, false, 'discarded photo never offers Try again')
  assert.equal(handedOff, 0)
})

// 3. Unreadable-photo and storage-full errors give clear next steps without modifying the original.
await check('unreadable photo and storage-full errors report clear next steps and leave original untouched', async () => {
  const keepsake = makeSampleKeepsake()
  let handedOff = 0

  // Unreadable photo file.
  const unreadable = await preparePaperCopy(keepsake.sessionId, () => true, {
    readKeepsake: async () => keepsake,
    admitWrite: async () => undefined,
    isPhotoReadable: async () => false,
    freeDiskBytes: async () => 50 * 1024 * 1024,
    resolveUri: (uri) => uri,
    handOffPhoto: () => { handedOff += 1 },
  })
  assert.deepEqual(unreadable, { kind: 'unreadable-photo' })
  const unreadableView = paperCopyErrorView('unreadable-photo')
  assert.equal(unreadableView.canRetry, true)
  assert.match(unreadableView.title, /photo/i)
  assert.match(unreadableView.detail, /original/i)

  // Storage full via low free disk bytes.
  const lowSpace = await preparePaperCopy(keepsake.sessionId, () => true, {
    readKeepsake: async () => keepsake,
    admitWrite: async () => undefined,
    isPhotoReadable: async () => true,
    freeDiskBytes: async () => 64 * 1024,
    resolveUri: (uri) => uri,
    handOffPhoto: () => { handedOff += 1 },
  })
  assert.deepEqual(lowSpace, { kind: 'storage-full' })
  const fullView = paperCopyErrorView('storage-full')
  assert.equal(fullView.canRetry, true)
  assert.match(fullView.title, /space/i)
  assert.match(fullView.detail, /space/i)

  // Storage full via LibraryReplayRepairError('insufficient-space') or ENOSPC.
  const blockedSpace = await preparePaperCopy(keepsake.sessionId, () => true, {
    readKeepsake: async () => keepsake,
    admitWrite: async () => { throw new LibraryReplayRepairError('insufficient-space', 'Not enough space') },
    isPhotoReadable: async () => true,
    freeDiskBytes: async () => 50 * 1024 * 1024,
    resolveUri: (uri) => uri,
    handOffPhoto: () => { handedOff += 1 },
  })
  assert.deepEqual(blockedSpace, { kind: 'storage-full' })

  const enospc = await preparePaperCopy(keepsake.sessionId, () => true, {
    readKeepsake: async () => keepsake,
    admitWrite: async () => { throw new Error('ENOSPC: no space left on device') },
    isPhotoReadable: async () => true,
    resolveUri: (uri) => uri,
    handOffPhoto: () => { handedOff += 1 },
  })
  assert.deepEqual(enospc, { kind: 'storage-full' })
  assert.equal(handedOff, 0)

  // Flow transitions cleanly to error and recovers on retry once space returns.
  let spaceOk = false
  let readyParams: unknown = null
  const flow = createPaperCopyFlow({
    prepare: (isCurrent) => preparePaperCopy(keepsake.sessionId, isCurrent, {
      readKeepsake: async () => keepsake,
      admitWrite: async () => undefined,
      isPhotoReadable: async () => true,
      freeDiskBytes: async () => spaceOk ? 50 * 1024 * 1024 : 0,
      resolveUri: (uri) => uri,
      handOffPhoto: () => { handedOff += 1 },
    }),
    onReady: (params) => { readyParams = params },
  })
  flow.open()
  await flow.confirm()
  assert.equal(flow.current.step, 'error')
  if (flow.current.step === 'error') assert.equal(flow.current.reason, 'storage-full')
  spaceOk = true
  await flow.retry()
  assert.equal(flow.current.step, 'idle')
  assert.ok(readyParams, 'retry opens copy once space is available')
  assert.equal(handedOff, 1)
})

// 4. Untouched copy leaves no new drawing (Back, Done, background, Undo after autosave, eraser-only, backup/gallery filtering).
await check('untouched copy leaves nothing on Back, Done, background, or Undo after autosave, while original stays untouched', async () => {
  const keepsake = makeSampleKeepsake()
  const untouched = makePaperCopyDrawing(keepsake)
  assert.equal(isUntouchedBlankDrawing(untouched), false, 'paper copy is distinct from blank page')
  assert.equal(isUntouchedPaperCopy(untouched), true)
  assert.equal(isUntouchedDraft(untouched), true)
  assert.equal(drawingSession.hasDrawingContent(untouched), false)
  assert.equal(drawingSession.hasDrawingContent({ ...untouched, finishedAt: '2026-12-20T10:00:00.000Z' }), false)
  assert.equal(drawingSession.hasDrawingContent({ ...untouched, stamp: 'star' }), false)
  assert.equal(drawingSession.hasDrawingContent({ ...untouched, strokes: [sampleErase] }), false, 'eraser-only paper copy has no content')

  // Direct publish of untouched copy writes nothing.
  const env = nativeEnv()
  env.files.set(keepsakePhotoUri, sampleJpegBase64)
  assert.equal(await env.library.saveNewDrawing(keepsake), true)
  assert.equal(await env.library.saveNewDrawing(untouched), false, 'publishing untouched paper copy is refused')
  assert.deepEqual((await env.galleryDrawings()).map((d) => d.sessionId), [keepsake.sessionId])

  // Back on untouched copy writes nothing.
  {
    const { disk, io } = createDisk()
    const { library } = openLibrary(io)
    assert.equal(await library.saveNewDrawing(keepsake), true)
    const before = await relaunchRead(io, keepsake.sessionId)
    const editor = mountEditor(library, makePaperCopyDrawing(keepsake), false)
    editor.view.change((s) => ({ ...s, markerColor: '#2959C4', brushToolId: 'crayon' }))
    editor.render()
    await flushAutosave(editor)
    assert.equal(disk.files.size, 1, 'tool change on untouched copy writes no new file')
    assert.equal(await editor.view.saveLatest('leave'), 'empty')
    assert.equal(disk.files.size, 1, 'Back on untouched copy leaves only the original')
    assert.deepEqual(await relaunchRead(io, keepsake.sessionId), before)
    editor.unmount()
  }

  // Dot -> 120ms autosave -> Undo -> Done / Back / background deletes the copy and keeps original intact.
  for (const exit of ['leave', 'done', 'background'] as const) {
    const { disk, io } = createDisk()
    const { library } = openLibrary(io)
    assert.equal(await library.saveNewDrawing(keepsake), true)
    const before = await relaunchRead(io, keepsake.sessionId)
    const copy = makePaperCopyDrawing(keepsake)
    const editor = mountEditor(library, copy, false)
    editor.view.change((s) => ({ ...s, strokes: [sampleStroke] }))
    editor.render()
    await flushAutosave(editor)
    assert.equal(disk.files.size, 2, 'autosave writes the drawn copy beside original')

    editor.view.undoStroke()
    editor.render()
    const outcome = exit === 'leave'
      ? await editor.view.saveLatest('leave')
      : exit === 'done'
        ? await editor.view.saveLatest((s) => ({ ...s, finishedAt: '2026-12-20T10:05:00.000Z' }))
        : await editor.view.saveInBackground()
    assert.equal(outcome, 'empty', `${exit} after Undo on paper copy returns empty`)
    assert.equal(disk.files.size, 1, `${exit} after Undo removes the emptied copy`)
    assert.equal(await relaunchRead(io, copy.sessionId), null)
    assert.deepEqual(await relaunchRead(io, keepsake.sessionId), before, 'original is untouched')
    editor.unmount()
  }

  // Backup filters out any leftover untouched copy.
  const built = await buildDrawingBackup(
    { drawings: [keepsake, untouched], ...emptyBackupSettings },
    (uri) => rebasePracticeImageUri(uri, docs),
    async () => ({ extension: 'jpg', base64: sampleJpegBase64 }),
  )
  assert.deepEqual(built.drawings.map((d) => d.sessionId), [keepsake.sessionId], 'backup omits untouched paper copy')

  // Gallery filter (#184): if a saved copy is undone to empty and its record cannot be deleted because storage
  // was down, My drawings must still filter out the empty copy record so no empty copy tile appears.
  {
    const galleryEnv = nativeEnv()
    galleryEnv.files.set(keepsakePhotoUri, sampleJpegBase64)
    assert.equal(await galleryEnv.library.saveNewDrawing(keepsake), true)
    const copy = makePaperCopyDrawing(keepsake)
    const editor = mountEditor(galleryEnv.library, copy, false)
    editor.view.change((s) => ({ ...s, strokes: [sampleStroke] }))
    editor.render()
    await flushAutosave(editor)
    assert.ok(await galleryEnv.library.readDrawing(copy.sessionId), 'autosave persisted the drawn copy')

    // Undo to empty and let autosave write the emptied record, then make deletion fail because storage is down.
    editor.view.undoStroke()
    editor.render()
    await flushAutosave(editor)
    galleryEnv.faults.removeFails = (uri) => uri.includes(copy.sessionId)
    // Back closes cleanly even when delete fails while storage is down, leaving the emptied record on disk.
    assert.equal(await editor.view.saveLatest('leave'), 'empty', 'Back closes cleanly when delete fails while storage is down')
    editor.unmount()
    galleryEnv.faults.removeFails = undefined

    // The emptied paper copy record is still sitting on disk, yet My drawings must not show an empty copy tile.
    const leftover = await galleryEnv.library.readDrawing(copy.sessionId)
    assert.ok(leftover && leftover.strokes.length === 0 && isPaperCopy(leftover), 'emptied copy record remained on disk after failed delete')
    const listed = await galleryEnv.galleryDrawings()
    assert.deepEqual(listed.map((d) => d.sessionId), [keepsake.sessionId], 'My drawings filters out emptied paper copy tile')
  }
})

// 5. Drawing on the copy, reopening with marks & base photo, storage-full save retry, and original immutability.
await check('drawn copy saves, reopens with marks and full-opacity base photo, handles storage-full save retry, and keeps original unchanged', async () => {
  const keepsake = makeSampleKeepsake()
  const { disk, io } = createDisk()
  const { library } = openLibrary(io)
  assert.equal(await library.saveNewDrawing(keepsake), true)
  const origBefore = await relaunchRead(io, keepsake.sessionId)

  const copy = makePaperCopyDrawing(keepsake)
  const editor = mountEditor(library, copy, false)
  editor.view.change((s) => ({ ...s, strokes: [sampleStroke] }))
  editor.render()

  // Simulate storage-full on write -> save fails cleanly without losing marks or altering original, then succeeds on retry.
  disk.before = async (op) => { if (op === 'write') throw new Error('ENOSPC: disk full') }
  assert.equal(await editor.view.saveLatest('leave'), 'failed', 'disk full reports failed save')
  assert.equal(editor.render().saveFailed, true)
  assert.equal(editor.render().session.strokes.length, 1, 'marks stay on screen after failed save')
  disk.before = async () => undefined
  assert.equal(await editor.view.saveLatest('leave'), 'saved', 'retry saves copy once space is back')
  editor.unmount()

  // Reopen both from disk.
  const reopenedCopy = await relaunchRead(io, copy.sessionId)
  const reopenedOrig = await relaunchRead(io, keepsake.sessionId)
  assert.ok(reopenedCopy, 'copy reopens from storage')
  assert.equal(isPaperCopy(reopenedCopy), true)
  assert.equal(isPaperKeepsake(reopenedCopy), false)
  assert.deepEqual(JSON.parse(JSON.stringify(reopenedCopy.strokes)), [sampleStroke])
  assert.equal(reopenedCopy.source.uploadedImage?.uri, keepsake.paperPhoto.uri)
  assert.equal(reopenDestination(reopenedCopy).kind, 'draw')
  assert.deepEqual(reopenedOrig, origBefore, 'original is completely unchanged after drawing on copy')
  assert.deepEqual(paramsForSource(reopenedOrig!.source), paramsForSource(keepsake.source), 'original retains Trace again params')

  // DrawingDocument renders paper copy base photo at full opacity (no faded guideOpacity), even if guideHidden were set.
  const { DrawingDocument } = loadHookModule<typeof import('../mobile/src/features/draw/DrawingDocument')>('mobile/src/features/draw/DrawingDocument.tsx', {
    react: { memo: <T,>(component: T) => component }, 'react/jsx-runtime': jsxRuntime, 'react-native': native,
    'react-native-svg': { SvgXml: 'SvgXml' }, '../../../KeepsakeStamp': { KeepsakeStampBadge: 'KeepsakeStampBadge' },
    '../../data/drawingPhotos': { currentDrawingImageUri: (uri: string) => uri }, '../../ui/theme': { theme },
    './PracticeInk': { PracticeInk: 'PracticeInk' }, '../../data/paperCopyIdentity': { isPaperCopy },
  })
  for (const variant of [reopenedCopy, toggleGuide(reopenedCopy)]) {
    const rendered = elements((DrawingDocument as unknown as (props: Record<string, unknown>) => unknown)({ side: 300, session: variant, guideSvg: '' }))
    const photoViews = rendered.slice(1).filter((node) => node.type === 'View' && elements(node.props.children).some((child) => child.type === 'Image' && (child.props.source as { uri: string }).uri === keepsakePhotoUri))
    assert.equal(photoViews.length, 1, 'base photo renders once')
    assert.equal(flatten(photoViews[0].props.style).opacity, undefined, 'base photo renders at full opacity (not faded by guideOpacity)')
    assert.ok(rendered.some((node) => node.type === 'PracticeInk'), 'ink renders above base photo')
  }
})

// 6. Single-file image reference counting: deleting original keeps copy's photo; deleting copy keeps original's; deleting both cleans up.
await check('deleting original keeps copy image, deleting copy keeps original image, deleting both keeps it for Recently Deleted', async () => {
  const keepsake = makeSampleKeepsake()
  const drawnCopy: SavedPracticeSession = { ...makePaperCopyDrawing(keepsake), strokes: [sampleStroke] }

  const files = new Set([keepsakePhotoUri])
  let records: SavedPracticeSession[] = [keepsake, drawnCopy]
  const cleanup = createPracticeImageCleanup(docs, {
    list: async (directory) => [...files].filter((uri) => uri.startsWith(directory)).map((uri) => uri.slice(directory.length)),
    readReferences: async () => records.flatMap((record) => drawingImageUris(record)),
    remove: async (uri) => { files.delete(uri) },
  })

  // Delete original -> copy still references the photo -> file stays.
  records = [drawnCopy]
  await cleanup.sweep(drawingImageUris(keepsake))
  assert.ok(files.has(keepsakePhotoUri), 'deleting original must keep the copy image')

  // Reverse: restore both, delete copy -> original still references the photo -> file stays.
  records = [keepsake]
  await cleanup.sweep(drawingImageUris(drawnCopy))
  assert.ok(files.has(keepsakePhotoUri), 'deleting copy must keep the original image')

  // Delete both -> file is cleaned up.
  records = []
  await cleanup.sweep(drawingImageUris(keepsake))
  assert.equal(files.has(keepsakePhotoUri), false, 'deleting both removes the unreferenced photo')

  // Also verify via real drawingImageFiles.ts + drawingLibrary.ts over nativeEnv (end-to-end storage + real cleanup).
  const env = nativeEnv()
  const drawingImageFiles = loadHookModule<typeof import('../mobile/src/data/drawingImageFiles')>('mobile/src/data/drawingImageFiles.ts', {
    '@react-native-async-storage/async-storage': { __esModule: true, default: env.asyncStorage },
    'expo-file-system/legacy': env.fileSystem,
    '../../practiceStorageModel': await import('../mobile/practiceStorageModel'),
    './localSettings': await import('../mobile/src/data/localSettings'),
    './nativeStorage': env.native,
    './practiceImageCleanup': await import('../mobile/src/data/practiceImageCleanup'),
    './storageKeys': await import('../mobile/src/data/storageKeys'),
  })
  const realLibrary = loadHookModule<typeof import('../mobile/src/data/drawingLibrary')>('mobile/src/data/drawingLibrary.ts', {
    'expo-router': { useFocusEffect: () => undefined },
    react: { useCallback: (cb: unknown) => cb, useRef: (v: unknown) => ({ current: v }), useState: () => [undefined, () => undefined] },
    'react-native': { useWindowDimensions: () => ({ width: 390, height: 844 }) },
    './drawingImageFiles': drawingImageFiles,
    './nativeStorage': env.native,
    './photoSanitizer': { migrateStoredPhotoMetadata: async () => ({ migrated: 0, skipped: 0, failed: 0, aborted: false }) },
    './drawingSession': drawingSession,
    './previousWork': await import('../mobile/src/data/previousWork'),
    './practiceImageCleanup': await import('../mobile/src/data/practiceImageCleanup'),
    '../features/learn/lessonPractice': await import('../mobile/src/features/learn/lessonPractice'),
    '../features/learn/lessonStorage': env.lessons,
  })
  env.files.set(keepsakePhotoUri, sampleJpegBase64)
  assert.equal(await realLibrary.saveNewDrawing(keepsake), true)
  assert.equal(await realLibrary.saveNewDrawing(drawnCopy), true)
  assert.equal(await realLibrary.deleteDrawing(keepsake.sessionId), true)
  assert.ok(env.files.has(keepsakePhotoUri), 'deleteDrawing(original) keeps photo for copy')
  assert.equal(await realLibrary.readDrawing(keepsake.sessionId), null)
  const remaining = await realLibrary.readDrawing(drawnCopy.sessionId)
  assert.ok(remaining && isPaperCopy(remaining) && remaining.strokes.length === 1)
  assert.equal(await realLibrary.deleteDrawing(drawnCopy.sessionId), true)
  // Both are in Recently Deleted (#107) and can come back, so their photo stays until nothing can need it.
  assert.ok(env.files.has(keepsakePhotoUri), 'the photo of drawings in Recently Deleted stays')
  const { items } = await realLibrary.readRecentlyDeleted()
  assert.deepEqual(items.map(({ session }) => session.sessionId).sort(), [keepsake.sessionId, drawnCopy.sessionId].sort())
  for (const { key } of items) assert.equal(await realLibrary.restoreDeletedDrawing(key), 'restored')
  for (const { sessionId } of items.map(({ session }) => session)) assert.ok((await realLibrary.readDrawing(sessionId)), 'both are back')
  assert.ok(env.files.has(keepsakePhotoUri), 'the photo is there for both')
})

// 7. Backup and restore round trip: photo stored once, both original and copy survive, marks survive, and copy-only survives.
await check('base photo and marks survive backup and restore round trip with photo stored once', async () => {
  const keepsake = makeSampleKeepsake()
  const drawnCopy: SavedPracticeSession = {
    ...makePaperCopyDrawing(keepsake),
    strokes: [sampleStroke],
    stamp: 'star',
    finishedAt: '2026-12-20T10:10:00.000Z',
    updatedAt: '2026-12-20T10:10:00.000Z',
  }

  // Export from device A.
  const deviceA = nativeEnv()
  deviceA.files.set(keepsakePhotoUri, sampleJpegBase64)
  assert.equal(await deviceA.library.saveNewDrawing(keepsake), true)
  assert.equal(await deviceA.library.saveNewDrawing(drawnCopy), true)
  await deviceA.backupModule('').shareDrawingBackup({ width: 390, height: 844 })
  const rawBackup = deviceA.shared.at(-1)!
  const parsed = parseDrawingBackup(rawBackup)
  assert.equal(parsed.images.length, 1, 'shared photo is stored once in the backup')
  assert.equal(parsed.drawings.length, 2)
  const backedOrig = parsed.drawings.find((d) => d.sessionId === keepsake.sessionId)!
  const backedCopy = parsed.drawings.find((d) => d.sessionId === drawnCopy.sessionId)!
  assert.equal(backedOrig.paperPhoto?.uri, 'tracebuddy-image:0')
  assert.equal(backedCopy.source.uploadedImage?.uri, 'tracebuddy-image:0')

  // Restore into fresh device B (with real image cleanup enabled) — both share one file in keepsakes/.
  const photoFilesOf = (env: ReturnType<typeof nativeEnv>) => [...env.files.keys()].filter((uri) =>
    uri.startsWith(`${docs}${keepsakeImageFolder}/`) || uri.startsWith(`${docs}${practiceImageFolder}/`))
  const deviceB = nativeEnv({ kv: new Map(), files: new Map(), imageCleanup: true })
  const restored = await withinTurns(deviceB.backupModule(rawBackup).pickAndRestoreDrawingBackup(), 'restore both')
  assert.ok(restored)
  assert.equal(restored.added, 2)
  assert.equal(restored.missingPhotos, 0)
  const restoredOrig = await deviceB.library.readDrawing(keepsake.sessionId)
  const restoredCopy = await deviceB.library.readDrawing(drawnCopy.sessionId)
  assert.ok(restoredOrig && isPaperKeepsake(restoredOrig), 'restored original stays a paper keepsake')
  assert.ok(restoredCopy && isPaperCopy(restoredCopy), 'restored copy stays an editable paper copy')
  assert.deepEqual(JSON.parse(JSON.stringify(restoredCopy.strokes)), [sampleStroke], 'copy marks survive restore')
  assert.equal(restoredCopy.stamp, 'star', 'copy stamp survives restore')
  assert.equal(restoredCopy.title, drawnCopy.title, 'copy title survives restore')
  const sharedUri = restoredOrig.paperPhoto.uri
  assert.ok(sharedUri.includes(`/${keepsakeImageFolder}/`), 'shared restored photo lives in keepsakes/')
  assert.equal(restoredCopy.source.uploadedImage!.uri, sharedUri, 'restored copy references the keepsake file')
  assert.deepEqual(photoFilesOf(deviceB), [sharedUri], 'restore writes one photo file on disk, not two')
  assert.equal(deviceB.files.get(sharedUri), sampleJpegBase64)

  // A later backup made from device B still stores the photo once.
  await deviceB.backupModule('').shareDrawingBackup({ width: 390, height: 844 })
  const secondBackup = parseDrawingBackup(deviceB.shared.at(-1)!)
  assert.equal(secondBackup.images.length, 1, 'later backup from restored device stores the shared photo once')

  // Order independence: restoring when the copy appears BEFORE the keepsake still writes one keepsake file.
  const copyFirstRaw = JSON.stringify({ ...parsed, drawings: [backedCopy, backedOrig] })
  const deviceBRev = nativeEnv({ kv: new Map(), files: new Map(), imageCleanup: true })
  const restoredRev = await withinTurns(deviceBRev.backupModule(copyFirstRaw).pickAndRestoreDrawingBackup(), 'restore copy before keepsake')
  assert.equal(restoredRev?.added, 2)
  const revOrig = await deviceBRev.library.readDrawing(keepsake.sessionId)
  const revCopy = await deviceBRev.library.readDrawing(drawnCopy.sessionId)
  assert.ok(revOrig && isPaperKeepsake(revOrig) && revCopy && isPaperCopy(revCopy))
  assert.ok(revOrig.paperPhoto.uri.includes(`/${keepsakeImageFolder}/`))
  assert.equal(revCopy.source.uploadedImage!.uri, revOrig.paperPhoto.uri, 'copy-first restore still shares one keepsake file')
  assert.deepEqual(photoFilesOf(deviceBRev), [revOrig.paperPhoto.uri])

  // Real cleanupOrphanedDrawingImages sweep after restore: keeps the photo while either drawing needs it,
  // and deletes it once both are permanently removed (tested in both deletion orders).
  const removeForGood = async (env: ReturnType<typeof nativeEnv>, sessionId: string) => {
    const item = (await env.library.readRecentlyDeleted()).items.find(({ session }) => session.sessionId === sessionId)!
    assert.equal(await env.library.permanentlyRemoveDeleted({ kind: 'drawing', item }, () => true), 'removed')
  }
  await deviceB.drawingImageFiles.cleanupOrphanedDrawingImages()
  assert.deepEqual(photoFilesOf(deviceB), [sharedUri], 'cleanup keeps shared photo while both restored drawings exist')
  assert.equal(await deviceB.library.deleteDrawing(keepsake.sessionId), true)
  await removeForGood(deviceB, keepsake.sessionId)
  await deviceB.drawingImageFiles.cleanupOrphanedDrawingImages()
  assert.deepEqual(photoFilesOf(deviceB), [sharedUri], 'cleanup keeps shared photo after original is permanently removed while copy stays')
  assert.equal(await deviceB.library.deleteDrawing(drawnCopy.sessionId), true)
  await removeForGood(deviceB, drawnCopy.sessionId)
  await deviceB.drawingImageFiles.cleanupOrphanedDrawingImages()
  assert.deepEqual(photoFilesOf(deviceB), [], 'cleanup removes shared photo once both drawings are permanently removed')

  // Reverse deletion order on deviceBRev: remove copy first -> photo stays for keepsake -> remove keepsake -> photo deleted.
  assert.equal(await deviceBRev.library.deleteDrawing(drawnCopy.sessionId), true)
  await removeForGood(deviceBRev, drawnCopy.sessionId)
  await deviceBRev.drawingImageFiles.cleanupOrphanedDrawingImages()
  assert.deepEqual(photoFilesOf(deviceBRev), [revOrig.paperPhoto.uri], 'cleanup keeps shared photo after copy is permanently removed while keepsake stays')
  assert.equal(await deviceBRev.library.deleteDrawing(keepsake.sessionId), true)
  await removeForGood(deviceBRev, keepsake.sessionId)
  await deviceBRev.drawingImageFiles.cleanupOrphanedDrawingImages()
  assert.deepEqual(photoFilesOf(deviceBRev), [], 'cleanup removes shared photo after keepsake is also permanently removed')

  // Deleting original on device A before backing up -> copy alone still backs up and restores its photo + marks.
  assert.equal(await deviceA.library.deleteDrawing(keepsake.sessionId), true)
  await deviceA.backupModule('').shareDrawingBackup({ width: 390, height: 844 })
  const copyOnlyBackup = deviceA.shared.at(-1)!
  const deviceC = nativeEnv({ kv: new Map(), files: new Map(), imageCleanup: true })
  const restoredCopyOnly = await withinTurns(deviceC.backupModule(copyOnlyBackup).pickAndRestoreDrawingBackup(), 'restore copy only')
  assert.equal(restoredCopyOnly?.added, 1)
  assert.equal(restoredCopyOnly?.missingPhotos, 0)
  const restoredAlone = await deviceC.library.readDrawing(drawnCopy.sessionId)
  assert.ok(restoredAlone && isPaperCopy(restoredAlone))
  assert.deepEqual(JSON.parse(JSON.stringify(restoredAlone.strokes)), [sampleStroke])
  assert.equal(deviceC.files.get(restoredAlone.source.uploadedImage!.uri), sampleJpegBase64)
  await deviceC.drawingImageFiles.cleanupOrphanedDrawingImages()
  assert.equal(deviceC.files.get(restoredAlone.source.uploadedImage!.uri), sampleJpegBase64, 'cleanup keeps copy-only restored photo')
})

// 8. Export of the copy (and the original) goes through the #141 grown-up PhotoSave approval flow.
await check('export of decorated copy composites base photo + ink through #141 grown-up approval flow, while original exports raw photo', async () => {
  function expand(node: unknown): Element[] {
    if (Array.isArray(node)) return node.flatMap(expand)
    if (!node || typeof node !== 'object' || !('props' in node)) return []
    const element = node as Element
    if (typeof element.type === 'function') return expand((element.type as (props: unknown) => unknown)(element.props))
    return [element, ...expand(element.props.children)]
  }
  const triggerLoads = (all: Element[]) => { for (const { props } of all) (props.onLoad as undefined | (() => void))?.() }

  const { DrawingDocument } = loadHookModule<typeof import('../mobile/src/features/draw/DrawingDocument')>('mobile/src/features/draw/DrawingDocument.tsx', {
    react: { memo: <T,>(component: T) => component }, 'react/jsx-runtime': jsxRuntime, 'react-native': native,
    'react-native-svg': { SvgXml: 'SvgXml' }, '../../../KeepsakeStamp': { KeepsakeStampBadge: 'KeepsakeStampBadge' },
    '../../data/drawingPhotos': { currentDrawingImageUri: (uri: string) => uri }, '../../ui/theme': { theme },
    './PracticeInk': { PracticeInk: 'PracticeInk' }, '../../data/paperCopyIdentity': { isPaperCopy },
  })

  async function runPhotoExport(session: SavedPracticeSession) {
    const runtime = createHookRuntime()
    const previewRuntime = createHookRuntime()
    const refs: { current: unknown }[] = []
    let exportKeys: readonly string[] = []
    let previewKeys: readonly string[] = []
    let capturedInkStrokes: readonly PracticeStroke[] | undefined
    let inputs!: PhotoSaveInputs & { renderPreview: (side: number, events: { onReady: () => void; onError: () => void }) => unknown }
    const readiness = (record: (wanted: readonly string[]) => void) => ({
      ...captureUtils,
      createCaptureReadiness: (wanted: readonly string[]) => { record(wanted); return captureUtils.createCaptureReadiness(wanted, 50) },
    })
    const shared = {
      'react/jsx-runtime': jsxRuntime,
      '../../data/catalog': { lineForSource },
      '../../data/drawingPhotos': { currentDrawingImageUri: (uri: string) => uri },
      '../../data/paperCopyIdentity': { isPaperCopy },
      '../../data/photoSanitizer': { stageCleanPhotoForExport: async (uri: string) => ({ uri, release: async () => undefined }) },
      './DrawingDocument': { DrawingDocument },
    }
    const previewUtils = readiness((wanted) => { previewKeys = wanted })
    const ApprovalPreview = loadHookModule<typeof import('../mobile/src/features/draw/ApprovalPreview')>('mobile/src/features/draw/ApprovalPreview.tsx', {
      ...shared, react: previewRuntime.React, 'react-native': native, '../../../captureUtils': previewUtils,
      '../../data/usePictureLine': { usePictureLine: () => ({ status: 'ready', xml: '' }) },
      '../photos/usePreviewReadiness': loadHookModule('mobile/src/features/photos/usePreviewReadiness.ts', { react: previewRuntime.React, '../../../captureUtils': previewUtils }),
    })
    const { usePhotoExport } = loadHookModule<typeof import('../mobile/src/features/draw/usePhotoExport')>('mobile/src/features/draw/usePhotoExport.tsx', {
      ...shared,
      react: { ...runtime.React, useRef: (initial: unknown) => { const ref = runtime.React.useRef(initial); refs.push(ref); return ref } },
      'react-native': { ...native, PixelRatio: { get: () => 2 }, Platform: { OS: 'ios' } },
      'react-native-view-shot': { captureRef: async () => 'file:///exported-copy.png', releaseCapture: () => undefined },
      '../../../captureUtils': readiness((wanted) => { exportKeys = wanted }),
      '../../../nativeSafetyModel': { documentCapture },
      '../../data/practiceSource': { drawingTitle },
      '../../data/nativeStorage': { previousWorkStorage: { queuePreviousWorkWrite: async (run: () => Promise<unknown>) => run() } },
      '../../data/usePictureLine': { readPictureLine: async () => ({ status: 'ready', xml: '' }) },
      '../photos/exportRevision': exportRevision,
      './ApprovalPreview': ApprovalPreview,
      './createInkExport': { createInkExport: (strokes: readonly PracticeStroke[]) => { capturedInkStrokes = strokes; return { uri: 'file:///ink.png', release() {} } } },
      '../photos/usePhotoSave': { usePhotoSave: (given: typeof inputs) => { inputs = given; return { sheet: null } } },
    }, { requestAnimationFrame: (run: () => void) => setImmediate(run) })
    const render = () => elements(runtime.render(usePhotoExport, session).captureView).filter(({ type }) => type === DrawingDocument)
    render()
    refs[0].current = {}

    const photos = mountPhotos('ios', { item: inputs.item, stage: inputs.stage, enabled: true })
    photos.flow.start()
    await photos.runFrames()
    assert.equal(photos.flow.current.step, 'challenge', 'export requires grown-up challenge')
    await photos.answer()
    assert.equal(photos.flow.current.step, 'decide', 'export requires grown-up approval preview')
    let preview = 'loading'
    const drawn = previewRuntime.render(() => expand(inputs.renderPreview(300, { onReady: () => { preview = 'ready' }, onError: () => { preview = 'error' } })))
    triggerLoads(drawn)
    await settle(1)
    assert.equal(preview, 'ready', 'approval preview loads completely')
    previewRuntime.unmount()
    photos.flow.previewReady(photos.flowId(), inputs.item!.revision)
    const saving = photos.flow.decide(photos.flowId())
    if (!session.paperPhoto) {
      let documents = render()
      for (let i = 0; i < 50 && !documents.length; i += 1) {
        await settle(1)
        documents = render()
      }
      assert.equal(documents.length, 1, 'offscreen DrawingDocument captures copy with base photo and ink')
      triggerLoads(elements(documents, [DrawingDocument]))
    }
    await saving
    await settle(1)
    return { exportKeys, previewKeys, capturedInkStrokes, saved: photos.native.saved.map(({ file }) => file), step: photos.flow.current.step }
  }

  const keepsake = makeSampleKeepsake()
  const drawnCopy: SavedPracticeSession = { ...makePaperCopyDrawing(keepsake), strokes: [sampleStroke], stamp: 'sun' }

  const copyExport = await runPhotoExport(drawnCopy)
  assert.equal(copyExport.step, 'saved')
  assert.deepEqual(copyExport.previewKeys, ['guide-base'])
  assert.deepEqual(copyExport.exportKeys, ['guide-base', 'ink'])
  assert.deepEqual(copyExport.capturedInkStrokes, [sampleStroke])
  assert.deepEqual(copyExport.saved, ['file:///exported-copy.png'])

  // Safeguard (#184): even if guideHidden is set on a paper copy (e.g. from an older build),
  // both ApprovalPreview and usePhotoExport still include the base photo readiness key ('guide-base').
  const hiddenCopyExport = await runPhotoExport(toggleGuide(drawnCopy))
  assert.equal(hiddenCopyExport.step, 'saved')
  assert.deepEqual(hiddenCopyExport.previewKeys, ['guide-base'])
  assert.deepEqual(hiddenCopyExport.exportKeys, ['guide-base', 'ink'])
  assert.deepEqual(hiddenCopyExport.capturedInkStrokes, [sampleStroke])
  assert.deepEqual(hiddenCopyExport.saved, ['file:///exported-copy.png'])

  const origExport = await runPhotoExport(keepsake)
  assert.equal(origExport.step, 'saved')
  assert.deepEqual(origExport.saved, [keepsakePhotoUri], 'original still exports its raw paper photo')
})

// 9. Start over and Copy on a decorated paper copy preserve base photo and identity without touching the original.
await check('Start over and Copy on a decorated paper copy preserve base photo and keep original unchanged', async () => {
  const keepsake = makeSampleKeepsake()
  const { io } = createDisk()
  const { library } = openLibrary(io)
  assert.equal(await library.saveNewDrawing(keepsake), true)
  const origBefore = await relaunchRead(io, keepsake.sessionId)

  const copy = makePaperCopyDrawing(keepsake)
  const editor = mountEditor(library, copy, false)
  editor.view.change((s) => ({ ...s, strokes: [sampleStroke] }))
  editor.render()
  assert.equal(await editor.view.saveLatest('leave'), 'saved')

  // Copy via library keeps base photo and strokes under a distinct ID.
  const savedCopy = await relaunchRead(io, copy.sessionId)
  assert.ok(savedCopy)
  assert.equal(await library.copyDrawing(savedCopy), true)

  // Start over clears marks while keeping base photo and paper copy identity.
  assert.equal(await editor.view.clear(), 'cleared')
  const afterClear = editor.render().session
  assert.equal(isPaperCopy(afterClear), true)
  assert.equal(afterClear.strokes.length, 0)
  assert.equal(afterClear.source.uploadedImage?.uri, keepsakePhotoUri)
  assert.equal(afterClear.title, paperCopyTitle(keepsake))
  // Leaving without drawing after Start over leaves no empty copy.
  assert.equal(await editor.view.saveLatest('leave'), 'empty')
  editor.unmount()

  assert.deepEqual(await relaunchRead(io, keepsake.sessionId), origBefore, 'original keepsake stays unchanged')
})

// 10. PaperCopyModal renders accessible confirm, preparing, and error states with 48pt+ targets at 390/1280 and large text.
await check('PaperCopyModal covers confirm, preparing, and error states with reachable adult targets across 390/1280 and large text', () => {
  const { PressTarget } = loadHookModule<typeof import('../mobile/src/ui/PressTarget')>('mobile/src/ui/PressTarget.tsx', {
    'react/jsx-runtime': jsxRuntime, 'react-native': { Pressable: 'Pressable' },
    'expo-haptics': { impactAsync: async () => undefined, ImpactFeedbackStyle: {} },
    'react-native-reanimated': { __esModule: true, default: { createAnimatedComponent: () => 'Pressable' }, useSharedValue: () => ({}), useAnimatedStyle: () => ({}) },
    './theme': { theme }, './useReduceMotion': { useReduceMotion: () => true },
  })
  const { Button } = loadHookModule<typeof import('../mobile/src/ui/Button')>('mobile/src/ui/Button.tsx', {
    'react/jsx-runtime': jsxRuntime, 'react-native': native,
    './PressTarget': { PressTarget }, './StableLabel': { StableLabel: 'StableLabel' }, './Text': { Text: 'Text' }, './theme': { theme },
  })
  const runtime = createHookRuntime()
  const { PaperCopyModal } = loadHookModule<typeof import('../mobile/src/features/drawings/PaperCopyModal')>('mobile/src/features/drawings/PaperCopyModal.tsx', {
    react: runtime.React,
    'react/jsx-runtime': jsxRuntime,
    'react-native': {
      ...native,
      Modal: 'Modal', Pressable: 'Pressable', ActivityIndicator: 'ActivityIndicator',
      Platform: { OS: 'ios' },
      AccessibilityInfo: { setAccessibilityFocus: () => undefined },
      findNodeHandle: () => null,
    },
    'react-native-safe-area-context': { useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) },
    '../../../KeepsakeEscape': { __esModule: true, default: 'KeepsakeEscape' },
    '../../data/paperCopyModel': { paperCopyErrorView },
    '../../ui/Button': { Button },
    '../../ui/Text': { Text: 'Text' },
    '../../ui/theme': { theme },
    '../../ui/useReduceMotion': { useReduceMotion: () => true },
  }, { requestAnimationFrame: () => 0, cancelAnimationFrame: () => undefined })

  const open = [Button, PressTarget]
  const renderModal = (state: Parameters<typeof PaperCopyModal>[0]['state']) => {
    const events: string[] = []
    const tree = runtime.render(PaperCopyModal, {
      state,
      onConfirm: () => events.push('confirm'),
      onRetry: () => events.push('retry'),
      onCancel: () => events.push('cancel'),
      onMissingBack: () => events.push('missing-back'),
    })
    return { tree, all: elements(tree, open), events }
  }

  // Confirm state: heading, buttons, modal semantics, scrollable content.
  const confirm = renderModal({ step: 'confirm' })
  assert.ok(confirm.all.some((el) => el.type === 'ScrollView'), 'modal content scrolls for small landscape & large text')
  assert.ok(confirm.all.some((el) => el.props.accessibilityViewIsModal === true))
  assert.ok(confirm.all.some((el) => el.type === 'Text' && el.props.accessibilityRole === 'header' && el.props.children === 'Decorate a copy?'))
  const confirmButtons = confirm.all.filter((el) => el.type === 'Pressable' && el.props.accessibilityRole === 'button')
  assert.equal(confirmButtons.length, 2)
  ;(confirmButtons[0].props.onPress as () => void)()
  ;(confirmButtons[1].props.onPress as () => void)()
  assert.deepEqual(confirm.events, ['confirm', 'cancel'])

  // Layout targets inside modal width at 390 and 1280 with large text.
  for (const width of [390, 844, 800, 1280]) {
    for (const fontScale of [1, 2, 3.12]) {
      const sheetWidth = Math.min(width, 520) - theme.space.md * 2
      const scroll = confirm.all.find((el) => el.type === 'ScrollView')!
      const contentBox = layout(jsx('View', { style: scroll.props.contentContainerStyle, children: scroll.props.children }), sheetWidth, { fontScale, open })
      const hits = targets(contentBox).filter((hit) => hit.words.includes('Decorate a copy') || hit.words.includes('Cancel'))
      assert.equal(hits.length, 2, `Modal at ${width}px ${fontScale}x must have both buttons`)
      for (const hit of hits) {
        assert.ok(hit.height >= theme.target.adult, `Modal button ${hit.words.join(' ')} at ${width}px ${fontScale}x must be >= 48pt`)
        assert.ok(hit.x >= -0.01 && hit.x + hit.width <= sheetWidth + 0.01, `Modal button ${hit.words.join(' ')} must fit inside ${sheetWidth}px`)
      }
    }
  }

  // Preparing state: progressbar + Cancel.
  const preparing = renderModal({ step: 'preparing' })
  assert.ok(preparing.all.some((el) => el.props.accessibilityRole === 'progressbar'))
  assert.ok(preparing.all.some((el) => el.type === 'Text' && el.props.children === 'Cancel'))

  // Error states: missing has Go back only (no Try again); unreadable-photo and storage-full have Try again + Cancel.
  const missing = renderModal({ step: 'error', reason: 'missing' })
  assert.ok(!missing.all.some((el) => el.type === 'Text' && el.props.children === 'Try again'), 'missing photo never offers Try again')
  assert.ok(missing.all.some((el) => el.type === 'Text' && el.props.children === 'Go back'))

  for (const reason of ['unreadable-photo', 'storage-full', 'failed'] as const) {
    const err = renderModal({ step: 'error', reason })
    assert.ok(err.all.some((el) => el.type === 'Text' && el.props.accessibilityLiveRegion === 'polite'))
    assert.ok(err.all.some((el) => el.type === 'Text' && el.props.children === 'Try again'))
    assert.ok(err.all.some((el) => el.type === 'Text' && el.props.children === 'Cancel'))
  }
})

// 11. PaperKeepsakeScreen exposes Decorate a copy alongside Save to Photos and Trace again across 390/1280 both orientations & large text.
await check('PaperKeepsakeScreen keeps Decorate a copy, Save to Photos, and Trace again reachable at 390/1280 in both orientations with large text', async () => {
  const keepsake = makeSampleKeepsake()
  const { PressTarget } = loadHookModule<typeof import('../mobile/src/ui/PressTarget')>('mobile/src/ui/PressTarget.tsx', {
    'react/jsx-runtime': jsxRuntime, 'react-native': { Pressable: 'Pressable' },
    'expo-haptics': { impactAsync: async () => undefined, ImpactFeedbackStyle: {} },
    'react-native-reanimated': { __esModule: true, default: { createAnimatedComponent: () => 'Pressable' }, useSharedValue: () => ({}), useAnimatedStyle: () => ({}) },
    './theme': { theme }, './useReduceMotion': { useReduceMotion: () => true },
  })
  const { Button } = loadHookModule<typeof import('../mobile/src/ui/Button')>('mobile/src/ui/Button.tsx', {
    'react/jsx-runtime': jsxRuntime, 'react-native': native,
    './PressTarget': { PressTarget }, './StableLabel': { StableLabel: 'StableLabel' }, './Text': { Text: 'Text' }, './theme': { theme },
  })
  const { CanvasButton } = loadHookModule<typeof import('../mobile/src/ui/CanvasButton')>('mobile/src/ui/CanvasButton.tsx', {
    'react/jsx-runtime': jsxRuntime, 'react-native': native,
    './Icon': { Icon: 'Icon' }, './PressTarget': { PressTarget }, './Text': { Text: 'Text' }, './theme': { theme },
  })
  const { PhotoSaveButton } = loadHookModule<typeof import('../mobile/src/features/photos/PhotoSaveButton')>('mobile/src/features/photos/PhotoSaveButton.tsx', {
    'react/jsx-runtime': jsxRuntime, '../../ui/CanvasButton': { CanvasButton }, '../../ui/icons': { DownloadSimpleIcon: 'Download' },
    './usePhotoSave': { photoSaveHoldWhen: () => ({ onPress: () => undefined }) },
  })

  for (const win of [
    { name: '390 portrait', width: 390, height: 844 },
    { name: '390 landscape', width: 844, height: 390 },
    { name: '1280 portrait', width: 800, height: 1280 },
    { name: '1280 landscape', width: 1280, height: 800 },
  ]) {
    for (const fontScale of [1, 2, 3.12]) {
      let opened = 0
      const outerRuntime = createHookRuntime()
      const innerRuntime = createHookRuntime()
      let activeRuntime = outerRuntime
      const React = new Proxy({}, { get: (_target, name) => (activeRuntime.React as unknown as Record<string | symbol, unknown>)[name] })
      const { default: PaperKeepsakeScreen } = loadHookModule<typeof import('../mobile/src/features/drawings/PaperKeepsakeScreen')>(
        'mobile/src/features/drawings/PaperKeepsakeScreen.tsx',
        stubbedModules({
          react: React,
          'react/jsx-runtime': jsxRuntime,
          'react-native': { ...native, ActivityIndicator: 'ActivityIndicator', useWindowDimensions: () => ({ ...win, fontScale }) },
          'react-native-safe-area-context': { useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) },
          'expo-router': { useLocalSearchParams: () => ({ sessionId: keepsake.sessionId }), router: { canGoBack: () => true, back: () => undefined, push: () => undefined, replace: () => undefined } },
          '../../data/drawingLibrary': { readDrawing: async () => keepsake },
          '../../data/drawingPhotos': { currentDrawingImageUri: (uri: string) => uri },
          '../../data/drawingImageFiles': { keepDrawingImages: () => async () => undefined },
          '../../data/practiceImageCleanup': { drawingImageUris },
          '../../data/practiceSource': { drawingTitle },
          '../../ui/Button': { Button },
          '../../ui/CanvasButton': { CanvasButton },
          '../../ui/icons': { PaintBrushIcon: 'PaintBrush', XIcon: 'X' },
          '../../ui/Text': { Text: 'Text' },
          '../../ui/theme': { theme },
          '../draw/usePhotoExport': { usePhotoExport: () => ({ hold: {}, saving: false, returnFocus: { current: null }, captureView: null, end: () => undefined }) },
          '../photos/PhotoSaveButton': { PhotoSaveButton },
          '../paper/paperTheme': await import('../mobile/src/features/paper/paperTheme'),
          '../paper/usePhotoLease': { photoHandoff: { handOff: () => undefined } },
          './drawingsModel': await import('../mobile/src/features/drawings/drawingsModel'),
          './usePaperCopy': { usePaperCopy: () => ({ open: () => { opened += 1 }, cancel: () => undefined, busy: false, preparing: false, returnFocus: { current: null }, modal: null }) },
        }),
      )
      outerRuntime.render(PaperKeepsakeScreen)
      await settle(4)
      const keepsakeEl = outerRuntime.render(PaperKeepsakeScreen) as unknown as Element
      activeRuntime = innerRuntime
      const rendered = innerRuntime.render(keepsakeEl.type as (props: unknown) => unknown, keepsakeEl.props)
      const open = [PhotoSaveButton, CanvasButton, Button, PressTarget]
      const all = elements(rendered, open)
      const scroll = all.find((el) => el.type === 'ScrollView')!
      assert.ok(scroll, `${win.name} at ${fontScale}x: action bar must scroll`)
      const wide = win.width > win.height
      const containerWidth = wide ? 240 : Math.min(win.width - theme.space.lg * 2, 560)
      const box = layout(jsx('View', { style: scroll.props.contentContainerStyle, children: scroll.props.children }), containerWidth, { fontScale, open })
      const hits = targets(box).filter((h) => h.label !== 'undefined' || h.words.includes('Trace again'))
      const names = hits.map((h) => h.label !== 'undefined' ? h.label : h.words.join(' '))
      assert.ok(names.includes('Save to Photos'), `${win.name} ${fontScale}x: has Save to Photos`)
      assert.ok(names.includes('Decorate a copy'), `${win.name} ${fontScale}x: has Decorate a copy`)
      assert.ok(names.includes('Trace again'), `${win.name} ${fontScale}x: has Trace again`)
      for (const hit of hits) {
        const hitName = hit.label !== 'undefined' ? hit.label : hit.words.join(' ')
        assert.ok(hit.x >= -0.01 && hit.x + hit.width <= containerWidth + 0.01, `${win.name} ${fontScale}x: ${hitName} fits in ${containerWidth}px`)
        assert.ok(hit.height >= theme.target.adult, `${win.name} ${fontScale}x: ${hitName} meets touch target`)
      }
      const decorateBtn = all.find((el) => el.type === 'Pressable' && el.props.accessibilityLabel === 'Decorate a copy')!
      ;(decorateBtn.props.onPress as () => void)()
      assert.equal(opened, 1, 'Decorate a copy opens the confirmation flow')
    }
  }
})

// 12. DrawingMenu offers Decorate a copy for paper keepsakes while keeping Trace again, Save to Photos, and Delete.
await check('DrawingMenu offers Decorate a copy for paper keepsakes and normal Copy/Start fresh for decorated copies', async () => {
  const keepsake = makeSampleKeepsake()
  const copy = { ...makePaperCopyDrawing(keepsake), strokes: [sampleStroke] }

  async function renderMenu(session: SavedPracticeSession) {
    const runtime = createHookRuntime()
    const { default: DrawingMenu } = loadHookModule<typeof import('../mobile/src/features/drawings/DrawingMenu')>(
      'mobile/src/features/drawings/DrawingMenu.tsx',
      stubbedModules({
        react: runtime.React,
        'react/jsx-runtime': jsxRuntime,
        'react-native': { ...native, ActivityIndicator: 'ActivityIndicator', Alert: { alert: () => undefined } },
        'expo-router': { useLocalSearchParams: () => ({ sessionId: session.sessionId }), router: { canGoBack: () => true, back: () => undefined, replace: () => undefined } },
        'expo-router/react-navigation': { usePreventRemove: () => undefined },
        '../../data/drawingLibrary': { readDrawing: async () => session, copyDrawing: async () => true, deleteDrawing: async () => true },
        '../../data/drawingImageFiles': { keepDrawingImages: () => async () => undefined },
        '../../data/practiceImageCleanup': { drawingImageUris },
        '../../data/practiceSource': { drawingTitle },
        '../../ui/Button': { Button: 'Button' },
        '../../ui/CanvasButton': { CanvasButton: 'CanvasButton' },
        '../../ui/HoldButton': { HoldButton: 'HoldButton' },
        '../../ui/Text': { Text: 'Text' },
        '../../ui/theme': { theme },
        '../draw/usePhotoExport': { usePhotoExport: () => ({ hold: {}, saving: false, returnFocus: { current: null }, captureView: null, end: () => undefined }) },
        '../photos/PhotoSaveButton': { PhotoSaveButton: 'PhotoSaveButton' },
        './drawingMenuChange': await import('../mobile/src/features/drawings/drawingMenuChange'),
        './drawingsModel': await import('../mobile/src/features/drawings/drawingsModel'),
        './usePaperCopy': { usePaperCopy: () => ({ open: () => undefined, cancel: () => undefined, busy: false, preparing: false, returnFocus: { current: null }, modal: null }) },
      }),
    )
    runtime.render(DrawingMenu)
    await settle(4)
    return elements(runtime.render(DrawingMenu))
  }

  const keepsakeMenu = await renderMenu(keepsake)
  const keepsakeLabels = keepsakeMenu.filter((el) => el.type === 'CanvasButton' || el.type === 'HoldButton').map((el) => el.props.label)
  assert.deepEqual(keepsakeLabels, ['Decorate a copy', 'Trace again', 'Delete'])
  assert.ok(keepsakeMenu.some((el) => el.type === 'PhotoSaveButton'))

  const copyMenu = await renderMenu(copy)
  const copyLabels = copyMenu.filter((el) => el.type === 'CanvasButton' || el.type === 'HoldButton').map((el) => el.props.label)
  assert.deepEqual(copyLabels, ['Copy', 'Start fresh', 'Delete'])
  assert.ok(copyMenu.some((el) => el.type === 'PhotoSaveButton'))
})

// 13. DrawScreen on a paper copy shows copy title, hides guide toggle/strength/Trace on paper, and shows clear photo error next step.
await check('DrawScreen on a paper copy shows copy title, omits guide/paper options, and reports unreadable base photo clearly', async () => {
  const keepsake = makeSampleKeepsake()
  const params = paramsForPaperCopy(keepsake)
  const state: { session: SavedPracticeSession; more?: Record<string, unknown> } = { session: makePaperCopyDrawing(keepsake) }
  let active = createHookRuntime()
  const React = new Proxy({}, { get: (_target, name) => (active.React as unknown as Record<string | symbol, unknown>)[name] })
  const catalogMod = await import('../mobile/src/data/catalog')
  const drawingToolsModel = await import('../mobile/src/features/draw/drawingToolsModel')
  const finishDestinationModel = await import('../mobile/src/features/done/finishDestinationModel')
  const guideVisibility = await import('../mobile/src/features/draw/guideVisibility')
  const { default: DrawScreen } = loadHookModule<typeof import('../mobile/src/features/draw/DrawScreen')>(
    'mobile/src/features/draw/DrawScreen.tsx',
    stubbedModules({
      react: React, 'react/jsx-runtime': jsxRuntime,
      'react-native': { ...native, useWindowDimensions: () => ({ width: 390, height: 844, fontScale: 1 }), Platform: { OS: 'ios' }, AppState: { addEventListener: () => ({ remove() {} }) }, BackHandler: { addEventListener: () => ({ remove() {} }) } },
      'expo-router': { useLocalSearchParams: () => params, useNavigation: () => ({}), useRoute: () => ({ key: 'draw-stub' }), useFocusEffect: () => undefined, router: { push() {} } },
      'react-native-safe-area-context': { SafeAreaView: 'SafeAreaView', useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) },
      'react-native-gesture-handler': { Gesture: { Pan: () => ({ activeOffsetY: () => ({ failOffsetX: () => ({ onEnd: () => ({}) }) }) }) } },
      '../../data/usePictureLine': { usePictureLine: () => ({ status: 'ready', xml: '' }) },
      '../../data/blankPage': await import('../mobile/src/data/blankPage'),
      '../../data/paperCopyIdentity': await import('../mobile/src/data/paperCopyIdentity'),
      '../../data/catalog': catalogMod,
      '../../data/nativeStorage': { drawingToolPreference: { read: async () => ({ value: drawingToolsModel.emptyDrawingToolPreferences }), update: async () => undefined } },
      '../../data/drawingLibrary': { newDrawing: drawingSession.newDrawing },
      '../../data/drawingImageFiles': { keepDrawingImages: () => async () => undefined },
      '../../data/practiceImageCleanup': { drawingImageUris },
      '../paper/usePhotoLease': { photoHandoff: { hold: () => async () => undefined } },
      '../../ui/theme': { theme },
      '../done/finishDestinationModel': finishDestinationModel,
      './DrawTools': { DrawTools: 'DrawTools', ColorRail: 'ColorRail' },
      './DrawingCanvas': { DrawingCanvas: 'DrawingCanvas' },
      './BrushSizes': { BrushSizes: 'BrushSizes' },
      './DrawingPickers': { BrushTray: 'BrushTray', ShadeFan: 'ShadeFan' },
      '../../ui/CanvasButton': { CanvasButton: 'CanvasButton' },
      '../../ui/PageHeader': { PageHeader: 'PageHeader' },
      '../../ui/Text': { Text: 'Text' },
      './crayonShades': { selectedCrayon: () => 0 },
      './canvasFeedback': { editorSurface: () => ({ canvasDisabled: false }) },
      './guideVisibility': guideVisibility,
      './drawingToolsModel': drawingToolsModel,
      './fillGuide': { supportsFill },
      './drawMoreState': { useDrawMore: () => ({ setMore: (value: Record<string, unknown>) => { state.more = value } }) },
      './useDrawSession': {
        useDrawSession: (initial: SavedPracticeSession) => {
          state.session = initial
          return { session: state.session, change: (update: (value: SavedPracticeSession) => SavedPracticeSession) => { state.session = update(state.session) } }
        },
      },
    }),
  )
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
  const find = (type: string) => render().find((el) => el.type === type)!
  assert.equal(find('PageHeader').props.title, paperCopyTitle(keepsake), 'DrawScreen shows paper copy title, not My photo')
  assert.equal(find('DrawTools').props.onGuide, undefined, 'paper copy has no Outline/Photo hide switch')
  const moreBtn = elements(find('PageHeader').props.trailing).find((el) => el.props.label === 'More')!
  ;(moreBtn.props.onPress as () => void)()
  assert.equal(state.more?.guideOpacity, undefined, 'More omits Guide strength for paper copy')
  assert.equal(state.more?.onPaper, undefined, 'More omits Trace on paper for paper copy')
  // Trigger onLayout so DrawingCanvas mounts, then simulate onImageError.
  const layoutEl = render().find((el) => typeof el.props.onLayout === 'function')!
  ;(layoutEl.props.onLayout as (event: object) => void)({ nativeEvent: { layout: { width: 300, height: 300 } } })
  ;(find('DrawingCanvas').props.onImageError as () => void)()
  const statusTexts = render().filter((el) => el.type === 'Text' && el.props.accessibilityLiveRegion === 'polite').map((el) => el.props.children)
  assert.ok(statusTexts.some((text) => typeof text === 'string' && text.includes('couldn’t open')), 'unreadable base photo announces clear next step')
})

if (failed.length) {
  console.error(`Paper copy checks: ${failed.length} failed, ${passed.length} passed\n- ${failed.join('\n- ')}`)
  process.exit(1)
}
console.log(`Paper copy checks passed (${passed.length} cases)\n- ${passed.join('\n- ')}`)
