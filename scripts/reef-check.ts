import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

import * as practiceStorageModel from '../mobile/practiceStorageModel.ts'
import * as lessonAttempts from '../mobile/src/data/lessonAttempts.ts'
import * as paperQuarantine from '../mobile/src/data/paperQuarantine.ts'
import * as reefPostcardRecord from '../mobile/src/data/reefPostcardRecord.ts'
import { createReefScenePersistence, postcardRemovalPointer, postcardScenePointer } from '../mobile/src/data/reefScenePersistence.ts'
import * as reefSceneRecord from '../mobile/src/data/reefSceneRecord.ts'
import * as reefSnapshot from '../mobile/src/data/reefSnapshot.ts'
import { withGuideOpacity } from '../mobile/src/features/draw/guideVisibility.ts'
import type { PracticeStroke, SavedPracticeSession } from '../mobile/practiceStorageModel.ts'
import * as blankPage from '../mobile/src/data/blankPage.ts'
import { blankPracticeSource, isUntouchedBlankDrawing } from '../mobile/src/data/blankPage.ts'
import { resolvePicture, sourceForPicture } from '../mobile/src/data/catalog.ts'
import type { PictureLine } from '../mobile/src/data/pictureLineModel.ts'
import { drawingLessonById } from '../shared/lessons/drawingLessons.ts'
import type { DrawingLesson } from '../shared/lessons/drawingLessons.ts'
import { drawingRecordFileName } from '../mobile/src/data/drawingRecords.ts'
import { lessonArchiveId, lessonSessionId } from '../mobile/src/features/learn/lessonPractice.ts'
import { newDrawing } from '../mobile/src/data/drawingSession.ts'
import * as libraryReplay from '../mobile/src/data/libraryReplay.ts'
import * as legacyClearSession from '../mobile/src/data/legacyClearSession.ts'
import * as localClearAdmission from '../mobile/src/data/localClearAdmission.ts'
import { isPaperCopy } from '../mobile/src/data/paperCopyIdentity.ts'
import { practiceStickerShapes } from '../mobile/src/data/practiceStickerShapes.ts'
import * as previousWork from '../mobile/src/data/previousWork.ts'
import * as storageKeys from '../mobile/src/data/storageKeys.ts'
import { strokePath } from '../mobile/src/features/draw/strokeGeometry.ts'
import * as drawingsModel from '../mobile/src/features/drawings/drawingsModel.ts'
import * as newCard from '../mobile/src/features/reef/newCard.ts'
import * as model from '../mobile/src/features/reef/reefModel.ts'
import * as reefWorld from '../mobile/src/features/reef/reefWorld.ts'
import { theme } from '../mobile/src/ui/theme.ts'
import { deferred, settle } from './native-draw-save-fixtures.ts'
import { nativeEnv, postcardBytes, postcardFile, postcardFolder, postcardPath, recordRoot, replayRoot, withinTurns } from './native-storage-fakes.ts'
import { olderReefFixture } from './older-app.ts'
import { createFakeTimers, createHookRuntime, loadHookModule } from './paper-hook-harness.ts'

const title = (message: string) => console.log(`✓ ${message}`)
const read = (file: string) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')
const mobileRequire = createRequire(new URL('../mobile/package.json', import.meta.url))

// Run the app's Skia recording and pixel scan with Skia's software WASM backend in Node.
const canvasKit = await mobileRequire('canvaskit-wasm/full')()
const { JsiSkApi } = mobileRequire('@shopify/react-native-skia/lib/commonjs/skia/web')
const skia = { ...mobileRequire('@shopify/react-native-skia/lib/commonjs/skia/types'), Skia: JsiSkApi(canvasKit) }
const { checkVisibleInk, hasVisibleInk, inkPngDataUri } = loadHookModule<typeof import('../mobile/src/features/draw/recordInk')>(
  'mobile/src/features/draw/recordInk.ts', { '@shopify/react-native-skia': skia },
)
const eligible = (drawing: SavedPracticeSession) => model.hasReefMarks(drawing, hasVisibleInk)

assert.match(inkPngDataUri([], 32), /^data:image\/png;base64,iVBORw0KGgo/, 'decorated-copy ink can be rendered without a temporary file')

const fixture = (params: Record<string, string>, xml: string) => newDrawing(sourceForPicture(resolvePicture(params)!, xml))
const fishXml = read('shared/art/simple/fish/line.svg')
const detailedXml = read('shared/art/detailed/fish/line.svg')
const treasureXml = read('shared/art/detailed/treasure-chest/line.svg')
const fish = fixture({ id: 'fish' }, fishXml)
const detailedFish = fixture({ id: 'fish', level: 'detailed' }, detailedXml)
const letter = resolvePicture({ id: 'letter-a' })!
assert.equal(letter.line.kind, 'inline')
const letterXml = letter.line.xml
const word = resolvePicture({ text: 'Håfa Adai' })!
assert.equal(word.line.kind, 'inline')
const legacyWord = resolvePicture({ text: 'Hello!', legacy: '1' })!
assert.equal(legacyWord.line.kind, 'inline')
const photo = fixture({ photo: 'file:///kept-guide.png' }, '')
const lesson = { ...fish, sessionId: 'lesson:some-fish', lessonFinished: true as const }
const blank = newDrawing(blankPracticeSource())
const dot: PracticeStroke = {
  path: strokePath([{ x: 950, y: 958 }], 10), width: 10, opacity: 0.9, color: '#854DC4', mode: 'draw',
}
const erase: PracticeStroke = { ...dot, width: 36, mode: 'erase' }
const scribble = { ...dot, path: 'M 45 40 L 240 780 L 440 260 L 620 720' }
const shape = { ...dot, path: 'M 110 130 L 280 130 L 190 300 Z' }
const fill: PracticeStroke = { ...shape, kind: 'fill' }
const paperPhoto = { uri: 'file:///kept-on-paper.png' }
const photoSticker = {
  stickerId: 'photo', kind: 'image' as const, label: 'Photo', uri: 'file:///kept-sticker.png',
  x: 0, y: 0, width: 200, height: 300, opacity: 0.72, rotation: 7,
}
const star = { ...photoSticker, stickerId: 'star', kind: 'shape' as const, uri: undefined, ...practiceStickerShapes[1] }
const unreviewed = { ...star, stickerId: 'other', svg: '<svg><image href="https://example.invalid/image.png"/></svg>' }
const saved = { ...fish, strokes: [dot, scribble, fill], guideOpacity: 0.31, stamp: 'star' as const, stickers: [star] }
const mixed = { ...photo, paperPhoto, strokes: [dot, fill], stamp: 'star' as const, stickers: [photoSticker, unreviewed, star] }

for (const drawing of [fish, detailedFish, lesson, newDrawing(sourceForPicture(letter, letterXml)), fixture({ text: 'Håfa Adai' }, word.line.xml), blank, mixed]) {
  for (const stroke of [dot, scribble, fill, shape]) {
    assert.equal(eligible({ ...drawing, strokes: [stroke] }), true, `drawn ${stroke.path} in ${drawing.title}`)
  }
  assert.equal(eligible({ ...drawing, strokes: [dot, erase] }), false, `erased drawing ${drawing.title}`)
  assert.equal(eligible({ ...drawing, strokes: [erase, dot] }), true, 'later ink survives an eraser')
}
for (const drawing of [lesson, photo, { ...photo, paperPhoto }, { ...blank, stamp: 'star' as const }, { ...fish, stickers: [star] }]) {
  assert.equal(eligible(drawing), false, `no child ink in ${drawing.title}`)
}
assert.equal(eligible({ ...blank, strokes: [{ ...dot, path: 'M 1110 1110 L 1111 1110' }] }), false, 'ink off the page is invisible')
assert.equal(eligible({ ...blank, strokes: [{ ...dot, path: 'M invalid' }] }), false, 'malformed path adds no pixels')
assert.equal(isUntouchedBlankDrawing({ ...blank, strokes: [dot, erase] }), false, 'history still belongs in the gallery')
title('Skia counts dots, strokes, shapes and fills after erasure across all saved drawing types')

{
  const surfaceSizes: number[][] = []
  const surfaces = skia.Skia.Surface
  const makeSurface = surfaces.Make
  surfaces.Make = (width: number, height: number) => {
    surfaceSizes.push([width, height])
    return makeSurface.call(surfaces, width, height)
  }
  try {
    const manyStrokes = Array.from({ length: 300 }, (_, index) => ({
      ...scribble, path: `M ${index + 45} 40 L 240 780 L 440 260 L 620 720`,
    }))
    assert.deepEqual(checkVisibleInk(manyStrokes), { visible: true, path: 'sample' })
    assert.deepEqual(surfaceSizes.splice(0), [[8, 8]], 'a busy drawing without erasure needs only a small pixel read')

    const corner = { ...dot, path: strokePath([{ x: 999, y: 999 }], dot.width), blend: 'multiply' as const }
    assert.deepEqual(checkVisibleInk([corner]), { visible: true, path: 'sample' }, 'the 8x8 sample answers for an in-page dot at the edge')
    assert.deepEqual(surfaceSizes.splice(0), [[8, 8]], 'an in-page dot at the edge never falls back to full replay')

    // A first point near an edge with fill ink only off the page proves both sample-window limits keep the 8x8 crop on-page.
    for (const [label, path] of [
      ['past right edge', 'M 999 500 L 999 500 M 1001 499 L 1003 499 L 1003 501 Z'],
      ['past left edge', 'M 1 500 L 1 500 M -3 499 L -1 499 L -1 501 Z'],
      ['past bottom edge', 'M 500 999 L 500 999 M 499 1001 L 501 1001 L 501 1003 Z'],
      ['past top edge', 'M 500 1 L 500 1 M 499 -3 L 501 -3 L 501 -1 Z'],
    ] as const) {
      const offPage: PracticeStroke = { ...dot, kind: 'fill', width: 1, path }
      assert.deepEqual(checkVisibleInk([offPage]), { visible: false, path: 'full' }, `sample window stays inside the page (${label})`)
      assert.deepEqual(surfaceSizes.splice(0), [[8, 8], [1000, 1000]], `off-page ink near the edge falls back cleanly (${label})`)
    }

    assert.deepEqual(checkVisibleInk([dot, erase]), { visible: false, path: 'full' }, 'a later eraser can remove the sampled ink')
    assert.deepEqual(surfaceSizes.splice(0), [[1000, 1000]], 'erasure requires the complete replay')

    const invisible = { ...dot, opacity: 0 }
    assert.deepEqual(checkVisibleInk([invisible]), { visible: false, path: 'full' }, 'a sampled path alone does not prove visible ink')
    assert.deepEqual(surfaceSizes.splice(0), [[8, 8], [1000, 1000]])
    assert.deepEqual(checkVisibleInk([invisible, scribble]), { visible: true, path: 'full' }, 'an empty sample does not rule out other visible ink')
    assert.deepEqual(surfaceSizes.splice(0), [[8, 8], [1000, 1000]])

    const startsOffPage = { ...dot, path: 'M -40 500 L 300 500' }
    assert.deepEqual(checkVisibleInk([startsOffPage]), { visible: true, path: 'full' }, 'a mark starting outside the page can cross into it')
    assert.deepEqual(surfaceSizes.splice(0), [[1000, 1000]])
  } finally {
    surfaces.Make = makeSurface
  }
}
title('Reef eligibility samples the first visible mark and falls back for erasure or an inconclusive sample')

const pictureLines = new Map([
  [resolvePicture({ id: 'fish' })!.line, fishXml],
  [resolvePicture({ id: 'fish', level: 'detailed' })!.line, detailedXml],
  [resolvePicture({ id: 'treasure-chest', level: 'detailed' })!.line, treasureXml],
])
const readLine = async (line: PictureLine) => line.kind === 'inline' ? line.xml : pictureLines.get(line)
const sanitized = (drawing: SavedPracticeSession) => model.reefAppearance(drawing, hasVisibleInk, readLine)

const uploadOnly = { ...photo, strokes: [dot], stickers: [] }
assert.equal((await sanitized(uploadOnly))?.needsPreview, true, 'upload with only ink still requires a safe-marks preview')

const paperCopy = { ...fixture({ id: 'tb2-paper-copy', photo: paperPhoto.uri, photoName: 'Fish copy' }, ''), strokes: [dot] }
assert.equal(paperCopy.source.kind, 'upload')
assert.equal(paperCopy.source.drawingId, 'tb2-paper-copy')
assert.ok(isPaperCopy(paperCopy))

const appearance = await sanitized(saved)
assert.ok(appearance)
assert.equal(appearance.guideSvg, fishXml)
assert.equal(appearance.document.guideOpacity, 0.31)
assert.equal(appearance.document.stamp, 'star')
assert.equal(appearance.document.stickers[0].rotation, star.rotation)
assert.equal(appearance.document.stickers[0].opacity, star.opacity)
assert.equal(appearance.document.strokes[0], dot, 'the original outlying mark survives unchanged')
assert.equal((await sanitized({ ...detailedFish, strokes: [dot] }))?.guideSvg, detailedXml)
assert.equal((await sanitized({ ...newDrawing(sourceForPicture(letter, letterXml)), strokes: [dot] }))?.guideSvg, letterXml)
const tb2Words = fixture({ text: 'Håfa Adai' }, word.line.xml)
const typedAppearance = await sanitized({ ...tb2Words, strokes: [dot] })
assert.equal(typedAppearance?.guideSvg, word.line.xml)
assert.equal(model.snapshotForAppearance(typedAppearance!).guideSvg, word.line.xml, 'a text guide stays inline in storage')
const oldWords = fixture({ text: 'Hello!', legacy: '1' }, legacyWord.line.xml)
assert.equal((await sanitized({ ...oldWords, strokes: [dot] }))?.guideSvg, legacyWord.line.xml)
assert.equal((await sanitized({ ...lesson, strokes: [dot] }))?.guideSvg, fishXml, 'lesson uses its saved gallery outline')
assert.equal((await sanitized({ ...saved, source: { ...saved.source, drawingSvg: detailedXml } }))?.guideSvg, undefined)
assert.equal((await sanitized({ ...saved, source: { ...saved.source, drawingId: 'tb2-detailed-pretend' } }))?.guideSvg, undefined)
assert.equal((await model.reefAppearance(saved, hasVisibleInk, async () => undefined))?.guideSvg, undefined, 'an absent local asset never substitutes a subject')
{
  // The picture's shape cuts the paper (#261). A hidden outline gives one only to Fill's colors.
  const look = (changes: Partial<SavedPracticeSession>, read = readLine) => model.reefAppearance({ ...saved, ...changes }, hasVisibleInk, read)
  const drawn = saved.strokes.map((stroke) => ({ ...stroke, kind: undefined }))
  const filled = drawn.map((stroke) => ({ ...stroke, kind: 'fill' as const }))
  const shown = (await look({ strokes: drawn }))!
  const hidden = (await look({ strokes: drawn, guideHidden: true }))!
  assert.equal(shown.guideSvg, fishXml)
  assert.equal(hidden.guideSvg, undefined, 'a hidden outline can be under any drawing')
  assert.deepEqual([shown.pictureId, hidden.pictureId], [saved.source.drawingId, undefined], 'and only what is cut to the fish swims like one')
  const sent = await model.appearanceForSnapshot(model.snapshotForAppearance(hidden), readLine, saved.source.drawingId)
  assert.equal(sent.pictureId, undefined, 'on later visits too')
  assert.ok(reefSnapshot.sameSnapshot(shown, hidden) && reefSnapshot.sameSnapshot(hidden, shown), 'showing or hiding it is no change to ask about')
  assert.ok(reefSnapshot.sameSnapshot(shown, (await look({ strokes: drawn, guideOpacity: 0.9 }))!))
  const whole = (await look({ strokes: filled, guideHidden: true }))!
  assert.equal(whole.guideSvg, fishXml, 'a fish colored with Fill stays whole')
  assert.ok(reefSnapshot.sameSnapshot(whole, (await look({ strokes: filled }))!), 'whether its outline is hidden or not')
  const stored = model.snapshotForAppearance(whole)
  assert.ok(!stored.guideSvg && stored.guideRef, 'only which picture it was is stored')
  assert.equal((await model.appearanceForSnapshot(stored, readLine)).guideSvg, fishXml, 'the next visit looks the same, even without the drawing')
  assert.equal((await model.appearanceForSnapshot(stored, async () => detailedXml, saved.source.drawingId)).guideSvg, undefined,
    'a picture redrawn in an app update is not the one the child colored')
  assert.equal((await model.appearanceForSnapshot(stored, async () => { throw new Error('unreadable') }, saved.source.drawingId)).guideSvg, undefined)
  const page = { ...newDrawing(sourceForPicture(letter, letterXml)), strokes: filled, guideHidden: true }
  const colored = (await sanitized(page))!
  assert.equal((await model.appearanceForSnapshot(model.snapshotForAppearance(colored), readLine)).guideSvg, letterXml, 'a letter colored with Fill stays whole too')
}
assert.equal(await sanitized({ ...saved, strokes: [] }), null, 'stock outline and decorations never create an occupant')

const projected = await sanitized(mixed)
assert.ok(projected?.needsPreview)
assert.equal(projected.guideSvg, undefined)
assert.deepEqual(projected.document.strokes, [dot, fill])
assert.equal(projected.document.stickers.length, 1)
assert.equal(projected.document.stickers[0].svg, star.svg)
assert.equal(projected.document.stamp, 'star')
assert.doesNotMatch(JSON.stringify(projected), /file:\/\/|https:\/\/|paperPhoto|uploadedImage|backgroundColor|kept-/)
title('The reef appearance retains exact local line art and decorations and strips photos and unknown SVG')

type Node = { type: unknown; props: Record<string, unknown> }
const jsx = (type: unknown, props: Record<string, unknown>): Node => ({ type, props })
const jsxRuntime = { jsx, jsxs: jsx, Fragment: 'Fragment' }
function nodes(element: unknown): Node[] {
  if (Array.isArray(element)) return element.flatMap(nodes)
  if (!element || typeof element !== 'object' || !('type' in element)) return []
  const node = element as Node
  return [node, ...nodes(node.props.children)]
}
const styles = { create: <T,>(value: T) => value, absoluteFill: {}, hairlineWidth: 1 }
const plain = { View: 'View', Pressable: 'Pressable', ScrollView: 'ScrollView', Text: 'Text', ActivityIndicator: 'ActivityIndicator', StyleSheet: styles }
const ui = {
  '../../ui/Button': { Button: 'Button' },
  '../../ui/FullScreenPage': { FullScreenPage: 'FullScreenPage' }, '../../ui/PageHeader': { PageHeader: 'PageHeader' },
  '../../ui/PressTarget': { PressTarget: 'PressTarget' },
  '../../ui/Text': { Text: 'Text' },
  '../../ui/Tile': { Tile: 'Tile' },
  '../../ui/theme': { theme },
}
const svg = { SvgXml: 'SvgXml' }
const { DrawingDocument } = loadHookModule<typeof import('../mobile/src/features/draw/DrawingDocument')>('mobile/src/features/draw/DrawingDocument.tsx', {
  react: { memo: (component: unknown) => component },
  'react/jsx-runtime': jsxRuntime, 'react-native': { ...plain, Image: 'Image' }, 'react-native-svg': svg,
  '../../../KeepsakeStamp': { KeepsakeStampBadge: 'Stamp' },
  '../../data/drawingPhotos': { currentDrawingImageUri: (uri: string) => uri },
  '../../data/paperCopyIdentity': { isPaperCopy },
  '../../ui/theme': { theme }, './PracticeInk': { PracticeInk: 'PracticeInk' },
})
const { ReefArtwork } = loadHookModule<typeof import('../mobile/src/features/reef/ReefArtwork')>('mobile/src/features/reef/ReefArtwork.tsx', {
  'react/jsx-runtime': jsxRuntime,
  '../draw/DrawingDocument': { DrawingDocument },
})
const renderDocument = DrawingDocument as unknown as (props: Record<string, unknown>) => Node
function renderReefArtwork(appearance: model.ReefAppearance) {
  const element = ReefArtwork({ appearance, side: 270 }) as unknown as Node
  assert.equal(element.type, DrawingDocument)
  return renderDocument(element.props)
}
const document = renderReefArtwork(projected)
assert.equal(nodes(document).filter((node) => node.type === 'Image').length, 0)
assert.doesNotMatch(JSON.stringify(document.props.style), /backgroundColor/, 'ReefArtwork must omit the page background')
assert.equal(nodes(document).find((node) => node.type === 'PracticeInk')?.props.strokes, projected.document.strokes)
const withGuide = renderReefArtwork(appearance)
assert.deepEqual(nodes(withGuide).filter((node) => node.type === 'SvgXml').map((node) => node.props.xml), [star.svg],
  'the tracing outline is stored but never drawn (#261)')
assert.deepEqual(nodes(withGuide).filter((node) => node.type === 'View').flatMap((node) => [node.props.style].flat() as { opacity?: number }[])
  .map((style) => style?.opacity).filter(Boolean),
  [star.opacity])
title('The actual document tree has transparent paper, no tracing outline and no photo nodes')

const runtime = createHookRuntime()
const remote = 'https://example.invalid/metro-asset.svg'
const requested: string[] = []
const lineModule = loadHookModule<typeof import('../mobile/src/data/usePictureLine')>('mobile/src/data/usePictureLine.ts', {
  react: runtime.React,
  'react-native': { Platform: { OS: 'android' } },
  'expo-asset': { Asset: class {
    static fromModule(id: number) {
      return id === 1 ? { uri: remote, localUri: null } : { uri: 'file:///android_res/raw/fish.svg', localUri: null }
    }
    constructor(private asset: { uri: string }) {}
    async downloadAsync() { requested.push(this.asset.uri); return { localUri: 'file:///cache/fish.svg' } }
  } },
  'expo-file-system': { File: class { async text() { return fishXml } } },
  './pictureLineModel': await import('../mobile/src/data/pictureLineModel.ts'),
}, { fetch: () => { throw new Error('The reef requested the network') } })
assert.equal(await lineModule.readOfflinePictureLine({ kind: 'asset', moduleId: () => 1 }), undefined)
assert.deepEqual(requested, [])
assert.equal(await lineModule.readOfflinePictureLine({ kind: 'asset', moduleId: () => 2 }), fishXml)
assert.deepEqual(requested, ['file:///android_res/raw/fish.svg'])
title('The local guide reader rejects remote asset URIs and allows packaged Android resources')

const illustration = {
  ReefTurtle: 'ReefTurtle', ReefWater: 'ReefWater', ReefFishPrompt: 'ReefFishPrompt', ReefRipple: 'ReefRipple', ReefRock: 'ReefRock',
}
function boot(device = nativeEnv()) {
  const scene = loadHookModule<typeof import('../mobile/src/data/reefScene')>('mobile/src/data/reefScene.ts', {
    '../../practiceStorageModel': practiceStorageModel, './lessonAttempts': lessonAttempts, './reefSnapshot': reefSnapshot,
    './libraryReplay': libraryReplay, './nativeStorage': device.native, './reefPostcardRecord': reefPostcardRecord, './reefSceneRecord': reefSceneRecord, './previousWork': previousWork, './storageKeys': storageKeys,
  })
  const visit = loadHookModule<typeof import('../mobile/src/features/reef/reefVisit')>('mobile/src/features/reef/reefVisit.ts', {
    '../../data/previousWork': previousWork,
  })
  return { device, scene, visit }
}
const app = boot()
const appNav: unknown[] = []
const router = {
  push: (href: unknown) => appNav.push(href), back: () => appNav.push('back'), canGoBack: () => true,
  replace: (href: unknown) => appNav.splice(-1, 1, href),
}
const navModule = { router }
const readFlag = (value: string | undefined, os = 'ios') =>
  loadHookModule<typeof import('../mobile/src/devKit')>('mobile/src/devKit.ts', { 'react-native': { Platform: { OS: os } } }, {
    __DEV__: false, process: { env: { EXPO_PUBLIC_REEF: value } },
  }).reefEnabled
assert.equal(readFlag(undefined), false)
assert.equal(readFlag('0'), false)
assert.equal(readFlag('1'), true)
assert.equal(readFlag('1', 'web'), false)
assert.match(read('mobile/app/_layout.tsx'), /<Stack.Protected guard=\{traceBuddy2Enabled && reefEnabled\}>\s*<Stack.Screen name="reef"/)
for (const reefEnabled of [false, true]) {
  const { default: ReefRoute } = loadHookModule<{ default: () => Node }>('mobile/app/reef.tsx', {
    'react/jsx-runtime': jsxRuntime, 'expo-router': { Redirect: 'Redirect' },
    '../src/devKit': { reefEnabled }, '../src/features/reef/ReefScreen': { __esModule: true, default: 'ReefScreen' },
  })
  const entry = ReefRoute()
  assert.equal(entry.type, reefEnabled ? 'ReefScreen' : 'Redirect', 'the reef route itself respects the feature flag')
  if (!reefEnabled) assert.equal(entry.props.href, '/')
}
assert.ok(read('mobile/src/features/home/HomeBar.tsx').includes("router.push('/drawings')"))
const eas = JSON.parse(read('mobile/eas.json')).build
assert.equal(eas.production.env.EXPO_PUBLIC_REEF, '0')
assert.equal(eas['testflight-2'].env.EXPO_PUBLIC_REEF, '1')
assert.equal(eas['family-test'].env.EXPO_PUBLIC_REEF, '1', 'the private family test build shows the reef')
for (const build of ['development', 'preview']) {
  assert.equal(eas[build].env?.EXPO_PUBLIC_TB2, undefined, `${build} keeps its original app variant`)
  assert.notEqual(eas[build].env?.EXPO_PUBLIC_REEF, '1', `${build} keeps the reef off`)
}

function mountEntry(reefEnabled: boolean, reduceMotion = false) {
  const common = { ...ui, 'react/jsx-runtime': jsxRuntime, 'react-native': plain, 'expo-router': navModule, '../../devKit': { reefEnabled } }
  const { ReefTile } = loadHookModule<typeof import('../mobile/src/features/reef/ReefTile')>('mobile/src/features/reef/ReefTile.tsx',
    { ...common, './ReefIllustration': illustration })
  const timers = createFakeTimers()
  let scans = 0
  const { SendToReefButton } = loadHookModule<typeof import('../mobile/src/features/reef/SendToReefButton')>('mobile/src/features/reef/SendToReefButton.tsx', {
    ...common, react: { ...runtime.React, memo: (component: unknown) => component },
    './inkCoverage': { hasVisibleInk: (strokes: PracticeStroke[]) => { scans += 1; return hasVisibleInk(strokes) } },
    './reefModel': model, './reefVisit': app.visit, '../../data/reefScene': app.scene,
  }, { setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout })
  const { default: Gallery } = loadHookModule<typeof import('../mobile/src/features/drawings/DrawingsScreen')>('mobile/src/features/drawings/DrawingsScreen.tsx', {
    ...common,
    'react-native': { ...plain, FlatList: 'FlatList', useWindowDimensions: () => ({ width: 390, fontScale: 2 }) },
    'react-native-safe-area-context': { SafeAreaView: 'SafeAreaView', useSafeAreaInsets: () => ({ left: 0, right: 0 }) },
    '../../data/drawingLibrary': { useDrawingLibrary: () => ({ drawings: [], failed: false, refreshing: false }) },
    '../../data/practiceSource': {}, '../../ui/Icon': { Icon: 'Icon' }, '../../ui/icons': {},
    '../reef/ReefTile': { ReefTile }, './DrawingThumbnail': {}, './drawingsModel': drawingsModel,
  })
  const list = nodes(Gallery()).find((node) => node.type === 'FlatList')
  assert.equal(nodes(list?.props.ListEmptyComponent).some((node) => node.props.children === 'Your drawings will go here'), true)
  assert.equal(nodes(list?.props.ListHeaderComponent).some((node) => node.type === ReefTile), reefEnabled)
  const tile = ReefTile()
  const action = SendToReefButton({ saved, reduceMotion })
  assert.equal(Boolean(tile), reefEnabled)
  assert.equal(Boolean(action), reefEnabled)
  assert.deepEqual(appNav, [], 'mounting a gallery or send button never opens the reef')
  if (action && tile) {
    const render = (entry: Node) => runtime.render(entry.type as (props: unknown) => Node | null, entry.props)
    const eligible = action as unknown as Node
    assert.equal(render(eligible), null, 'eligibility does not block the finish sheet on mount')
    if (reduceMotion) {
      timers.advance(0)
      assert.equal(scans, 1, 'Reduce Motion skips the entry delay')
    } else {
      timers.advance(520)
      assert.equal(scans, 0, 'no raster scan during the entry animation')
      timers.advance(80)
    }
    const mounted = render(eligible)!
    assert.equal(scans, 1)
    assert.equal(mounted.props.variant, 'secondary')
    assert.equal(mounted.props.label, 'Send to the reef')
    ;(mounted.props.onPress as () => void)()
    const link = appNav.pop() as { pathname: string; params: { offer: string } }
    assert.equal(link.pathname, '/reef')
    assert.deepEqual(app.visit.takeReefOffer(link.params.offer), { ...app.scene.reefSource(saved), clearCount: previousWork.libraryClearCount() })
    ;((tile as unknown as Node).props.onPress as () => void)()
    assert.equal(appNav.pop(), '/reef')
    const erased = SendToReefButton({ saved: { ...saved, strokes: [dot, erase] }, reduceMotion }) as unknown as Node
    assert.equal(render(erased), null, 'an old eligibility result cannot show for a changed drawing')
    timers.advance(600)
    assert.equal(render(erased), null)
    assert.equal(scans, 2)
    if (!reduceMotion) {
      assert.equal(render(eligible), null)
      runtime.unmount()
      timers.advance(600)
      assert.equal(scans, 2, 'leaving the sheet cancels the queued scan')
    }
  }
}
mountEntry(false)
mountEntry(true, true)
mountEntry(true)
assert.deepEqual(appNav, [], 'mounting an enabled gallery or send button never opens the reef')
title('The empty gallery has a quiet reef tile and the button, tile and route disappear with the flag off')

const reefFile = 'mobile/src/features/reef/ReefScreen.tsx'

function mountScreen(booted = app, options: {
  paper?: boolean; cutout?: boolean; offer?: string; width?: number; height?: number; fontScale?: number
  readGuide?: typeof readLine
  /** Another build's reef screen, such as a fixture of main. */
  file?: string
  readDrawing?: (id: string) => Promise<SavedPracticeSession | null>
} = {}) {
  const { offer, width = 390, height = 844, fontScale = 1, readDrawing = booted.device.library.readDrawing, readGuide = readLine, file = reefFile } = options
  const harness = createHookRuntime()
  let focused = true
  const navigation = { isFocused: () => focused }
  const announcements: string[] = []
  const { default: Screen } = loadHookModule<typeof import('../mobile/src/features/reef/ReefScreen')>(file, {
    ...ui, react: harness.React, 'react/jsx-runtime': jsxRuntime,
    'expo-router': {
      ...navModule, useNavigation: () => navigation, useLocalSearchParams: () => ({ offer }),
      useFocusEffect: (effect: () => void | (() => void)) => harness.React.useEffect(() => focused ? effect() : undefined, [focused, effect]),
    },
    'react-native': { ...plain, AppState: booted.device.appState, useWindowDimensions: () => ({ width, height, fontScale }),
      AccessibilityInfo: { announceForAccessibility: (text: string) => announcements.push(text) } },
    'react-native-safe-area-context': { SafeAreaView: 'SafeAreaView', useSafeAreaInsets: () => ({ top: 15, bottom: 15, left: 24, right: 24 }) },
    '../../data/blankPage': blankPage, '../../data/drawingLibrary': { readDrawing },
    '../../data/usePictureLine': { readOfflinePictureLine: readGuide }, '../../data/previousWork': previousWork,
    '../../data/reefScene': booted.scene, '../../data/reefSnapshot': reefSnapshot, '../../data/reefPostcardRecord': reefPostcardRecord,
    './inkCoverage': { hasVisibleInk }, './reefModel': model, './reefVisit': booted.visit, './ReefIllustration': illustration,
    './LivingReef': { LivingReef: 'LivingReef' },
    // The build before #261, in scripts/fixtures.
    './ReefArtwork': { ReefArtwork: 'ReefArtwork', SwimmingArtwork: 'SwimmingArtwork', SwimmingDrawing: 'SwimmingDrawing' },
    '../../data/paperQuarantine': paperQuarantine,
    // The private paper trial (#128) is off here; scripts/reef-paper-check.ts covers it.
    '../../devKit': { reefPaperEnabled: options.paper ?? false, reefCutoutEnabled: options.cutout ?? false }, './PostcardArtwork': { PostcardArtwork: 'PostcardArtwork' },
    './ReefAdultAction': { ReefAdultAction: 'ReefAdultAction' },
    '../../ui/icons': { LockIcon: 'LockIcon', CaretLeftIcon: 'CaretLeftIcon', CaretRightIcon: 'CaretRightIcon' },
    '../../ui/CanvasButton': { CanvasButton: 'CanvasButton' }, './reefWorld': reefWorld,
    './paperEntry': { offerPaperEntry: () => undefined }, './newCard': newCard, './PaperHold': { PaperHold: 'PaperHold' },
  }, { fetch: () => { throw new Error('The reef requested the network') } })
  const render = () => nodes(harness.render(Screen))
  const load = async () => { render(); await settle(); return render() }
  return { ...harness, announcements, render, load, focus(next: boolean) { focused = next; return render() } }
}

const findControl = (tree: Node[], label: string) => tree.find((node) => node.props.label === label || node.props.accessibilityLabel === label)
const tap = (tree: Node[], label: string) => {
  const button = findControl(tree, label)
  assert.ok(button, `missing control ${label}`)
  ;(button.props.onPress as () => void)()
}
const message = (tree: Node[], text: string) => tree.some((node) => node.props.children === text)
type Reef = { residents: { id: string; kind: string; slot: number; entrance: boolean; appearance?: model.ReefAppearance }[]; greet?: number; preview?: boolean }
/** The screen drawings that swim. A fixture of an older build has one node each; the living reef takes them all at once. */
const swimmers = (tree: Node[]) => tree.flatMap((node): Node[] => {
  if (node.type === 'SwimmingDrawing') return [node]
  if (node.type !== 'LivingReef' || node.props.preview) return []
  const { residents, greet } = node.props as Reef
  return residents.filter(({ kind }) => kind === 'drawing').map(({ slot, entrance, appearance }) => ({
    type: 'resident', props: { slot, entrance, appearance, onRock: slot === 1, greet },
  }))
})
/** What a preview shows before a send: the one drawing in its bubble. */
const previewed = (tree: Node[]) => (tree.find((node) => node.type === 'LivingReef' && node.props.preview)?.props as Reef | undefined)?.residents[0].appearance
const drawFishHref = { pathname: '/draw/[id]', params: { id: 'fish', level: 'simple' } }
const drawFriendHref = { pathname: '/draw/[id]', params: { id: 'blank' } }
const offerDrawing = (booted: ReturnType<typeof boot>, drawing: SavedPracticeSession) =>
  booted.visit.offerReefDrawing(booted.scene.reefSource(drawing))
const { reefSceneKey } = storageKeys
// Checks that aren't about the quarantine pass an empty list, so adding an entry to the compiled list (the runbook) doesn't break them.
const unquarantined = { postcardBlocked: (card: reefPostcardRecord.ReefPostcard, enabled: boolean) => paperQuarantine.postcardBlocked(card, enabled, []) }
/** The real reader behind every postcard and cutout on screen, over a native module the check provides. */
function postcardPixels(React: ReturnType<typeof createHookRuntime>['React'], reefPaperEnabled: boolean, quarantine: unknown, paperReviewModule: unknown) {
  return loadHookModule<typeof import('../mobile/src/features/reef/usePostcardPixels')>('mobile/src/features/reef/usePostcardPixels.ts', {
    react: React, '../../devKit': { reefPaperEnabled }, '../../data/paperQuarantine': quarantine,
    '../../../modules/tracebuddy-ar/src/TraceBuddyPaperReview': { paperReviewModule },
  })
}
const slots = async (booted = app) => (await booted.scene.readReefScene()).slots
const sources = async (booted = app) => (await slots(booted)).map((friend) => {
  if (!friend) return null
  const { sessionId, createdAt, updatedAt, revision } = friend
  return { sessionId, createdAt, updatedAt, revision }
})
const saveSlot = async (slot: 0 | 1, expected: Awaited<ReturnType<typeof slots>>, drawing: SavedPracticeSession) =>
  app.scene.saveReefSlot(slot, expected, drawing, model.snapshotForAppearance((await sanitized(drawing))!), () => true)

const empty = mountScreen()
appNav.push('/drawings', '/reef')
tap(await empty.load(), 'Draw a fish')
assert.deepEqual(appNav, ['/drawings', drawFishHref], 'Draw a fish preserves the gallery return path')
appNav.length = 0
empty.unmount()

assert.ok(await app.device.library.saveNewDrawing(saved))
const firstRead = deferred()
const cancelledLoad = mountScreen(app, {
  offer: offerDrawing(app, saved), readDrawing: async () => { await firstRead.promise; return saved },
})
assert.ok(findControl(cancelledLoad.render(), 'Opening the reef'))
await settle()
cancelledLoad.focus(false)
firstRead.resolve()
await settle()
assert.deepEqual(await slots(), [null, null], 'a read finishing after Back cannot add its drawing')
cancelledLoad.focus(true)
assert.ok(findControl(await cancelledLoad.load(), 'Draw a fish'), 'an offer consumed before blur cannot revive')
cancelledLoad.unmount()

// Round 9, I2 (#248): a send that couldn't be saved is never replayed by Try again or by storage recovering. The child gets an
// explicit Send again; the drawing stays in My drawings.
const one = mountScreen(app, { offer: offerDrawing(app, saved) })
app.device.faults.setFails = (key) => key === reefSceneKey
const failedSend = await one.load()
assert.ok(findControl(failedSend, 'Send again') && !findControl(failedSend, 'Try again'), 'a failed first send offers Send again, not Try again')
assert.ok(message(failedSend, 'Your fish couldn’t join the reef') && message(failedSend, 'Your drawing is safe in My drawings.'))
app.device.faults.setFails = undefined
const unsentRecord = app.device.kv.get(reefSceneKey)
await one.load()
assert.equal(app.device.kv.get(reefSceneKey), unsentRecord, 'storage recovering saves nothing on its own')
assert.ok(await app.device.library.readDrawing(saved.sessionId), 'the drawing is still in My drawings')
// Round 10 (#248, Codex P2-3): kids double-tap. Both taps reach the same Send again; the second does nothing, and the drawing
// stays set aside until its send saves, so the fish still joins.
const sendAgainTree = one.render()
tap(sendAgainTree, 'Send again')
tap(sendAgainTree, 'Send again')
const oneTree = await one.load()
assert.equal(swimmers(oneTree).length, 1, 'a double-tapped Send again sends the fish once')
assert.equal(JSON.parse(app.device.kv.get(reefSceneKey)!).version, 2, 'sending a fish writes a v2 record')
assert.deepEqual(await sources(), [app.scene.reefSource(saved), null])
assert.equal(swimmers(oneTree)[0].props.entrance, true)
const ripple = findControl(oneTree, 'Tap the ripple')
assert.equal(ripple?.props.accessibilityRole, 'button')
assert.ok(Number((ripple?.props.style as { minHeight: number }).minHeight) >= theme.target.child)
appNav.push('/drawings', '/reef')
tap(oneTree, 'Tap the ripple')
assert.equal(swimmers(one.render())[0].props.greet, 1, 'the first drawing swims to the ripple in the open place')
tap(one.render(), 'Draw a friend')
assert.deepEqual(appNav, ['/drawings', drawFriendHref], 'a friend opens a fresh page without stacking another reef')
appNav.length = 0
one.unmount()

assert.ok(await app.device.library.saveNewDrawing(mixed))
const preview = mountScreen(app, { offer: offerDrawing(app, mixed) })
const previewTree = await preview.load()
assert.ok(previewed(previewTree))
assert.equal(swimmers(previewTree).length, 1, 'the first fish stays visible during the safe preview')
tap(previewTree, 'Cancel')
assert.equal(appNav.pop(), 'back')
preview.focus(false)
preview.focus(true)
const revisited = await preview.load()
assert.equal(swimmers(revisited).length, 1)
assert.ok(!previewed(revisited), 'a cancelled preview cannot revive on focus')
assert.deepEqual(await sources(), [app.scene.reefSource(saved), null])
preview.unmount()

const accepted = mountScreen(app, { offer: offerDrawing(app, mixed) })
const acceptedChoice = await accepted.load()
let acceptedWrites = 0
app.device.faults.setFails = (key) => { if (key === reefSceneKey) acceptedWrites += 1; return false }
tap(acceptedChoice, 'Send to the reef')
tap(acceptedChoice, 'Send to the reef')
const acceptedFish = swimmers(await accepted.load())
app.device.faults.setFails = undefined
assert.equal(acceptedWrites, 1, 'a double-tapped Send to the reef saves once (round 10)')
assert.equal(acceptedFish.length, 2, 'adding a friend keeps both drawings visible')
assert.equal(acceptedFish[0].props.entrance, false)
assert.equal(acceptedFish[1].props.entrance, true, 'the friend enters in its own bubble')
assert.equal(acceptedFish[1].props.onRock, true)
assert.deepEqual(await sources(), [app.scene.reefSource(saved), app.scene.reefSource(mixed)])
assert.equal(JSON.parse(app.device.kv.get(reefSceneKey)!).version, 2)
assert.doesNotMatch(app.device.kv.get(reefSceneKey)!, /file:|data:image|paperPhoto|uploadedImage|kept-/)
function checkFriends(fish: Node[]) {
  const displayed = fish.map(({ props }) => (props.appearance as model.ReefAppearance).document.strokes)
  assert.deepEqual(JSON.parse(JSON.stringify(displayed)), [saved.strokes, mixed.strokes])
  assert.deepEqual(fish.map(({ props }) => (props.appearance as model.ReefAppearance).guideSvg), [fishXml, undefined])
  for (const { props } of fish) {
    const safe = props.appearance as model.ReefAppearance
    const doc = renderReefArtwork(safe)
    assert.deepEqual(safe.document.stickers.map(({ svg }) => svg), [star.svg])
    assert.ok(!nodes(doc).some((node) => node.type === 'Image'))
    assert.doesNotMatch(JSON.stringify(doc.props.style), /backgroundColor/)
  }
}
checkFriends(acceptedFish)
accepted.unmount()
title('The ripple calls the swimmer, a friend joins, and both appearances keep their own ink without photos, page color or unapproved stickers')

const relaunched = boot(nativeEnv(app.device))
const reopen = mountScreen(relaunched)
const reopened = swimmers(await reopen.load())
assert.equal(reopened.length, 2)
assert.ok(reopened.every(({ props }) => props.entrance === false))
checkFriends(reopened)
assert.ok(findControl(await reopen.load(), 'Draw a friend'), 'a full reef still offers to draw')
appNav.push('/drawings', '/reef')
tap(reopen.render(), 'Draw a friend')
assert.deepEqual(appNav.splice(0), ['/drawings', drawFriendHref], 'a full reef offers another turn with a gallery return path')
;(reopen.render().find((node) => node.type === 'PageHeader')!.props.onBack as () => void)()
assert.equal(appNav.pop(), 'back', 'reopening from My drawings keeps its return path')
reopen.unmount()
const duplicate = mountScreen(relaunched, { offer: offerDrawing(relaunched, saved) })
assert.equal(swimmers(await duplicate.load()).length, 2)
assert.ok(!findControl(duplicate.render(), 'Swap the swimmer'), 'sending an unchanged occupant opens its existing seat')
duplicate.unmount()
title('Both references and approved appearances survive an offline relaunch, and an unchanged drawing keeps its seat')

for (const [width, height] of [[390, 844], [844, 390], [1024, 1280], [1280, 1024], [1280, 390], [390, 1280]]) {
  for (const fontScale of [1, 2, 3]) {
    const screen = mountScreen(relaunched, { width, height, fontScale })
    const tree = await screen.load()
    const layout = model.reefLayout(width - 48, height - 30, fontScale)
    assert.ok(layout.contentWidth + 2 * theme.space.lg <= width - 48)
    assert.ok(layout.friendSide <= layout.contentWidth / 2 && layout.friendSide <= layout.sceneHeight, 'a still postcard fits its place')
    assert.ok(2 * layout.swimmerSide <= layout.contentWidth, 'two friends fit side by side')
    assert.ok(layout.swimmerSide * 2 <= layout.sceneHeight, 'and have room to swim up and down')
    assert.ok(layout.previewSide < Math.min(layout.sceneHeight, layout.contentWidth), 'the preview fits its scene')
    assert.equal(tree.find((node) => node.type === 'PageHeader')?.props.stacked, fontScale >= 2)
    const sea = tree.find((node) => node.type === 'LivingReef')!.props as { width: number; height: number; onPage: boolean }
    assert.deepEqual([sea.width, sea.height, sea.onPage], [width, height, false], 'the reef fills the screen')
    const panel = tree.find((node) => node.type === 'ScrollView')!.props as { pointerEvents: string; contentContainerStyle: { pointerEvents?: string } }
    assert.deepEqual([panel.pointerEvents, panel.contentContainerStyle.pointerEvents], ['box-none', 'box-none'], 'its controls scroll, and the water around and between them can still be touched')
    assert.ok(findControl(tree, 'Swim left') && findControl(tree, 'Swim right'), 'every place can be reached without a drag')
    assert.equal(tree.find(({ props }) => props.label === 'Swim right')?.props.accessibilityHint, 'Kelp forest', 'an arrow says where it goes')
    // VoiceOver hears where the sea is really going, which only the sea knows.
    ;(tree.find((node) => node.type === 'LivingReef')!.props as { onGo(place: number): void }).onGo(3)
    assert.equal(screen.announcements.at(-1), 'Sunken ship')
    // Past the last place there is nothing to swim to.
    ;(tree.find((node) => node.type === 'LivingReef')!.props as { onPlace(place: number): void }).onPlace(reefWorld.places.length - 1)
    const end = screen.render()
    assert.ok(findControl(end, 'Swim left') && !findControl(end, 'Swim right'))
    assert.equal(end.find((node) => node.type === 'PageHeader')?.props.title, 'Glowing deep', 'the title says where the child is')
    assert.equal(swimmers(tree).length, 2)
    assert.ok(findControl(tree, 'The swimmer, your drawing') && findControl(tree, 'The rock friend, your drawing'))
    screen.unmount()
  }
}
title('390/1280 layout models fit both friends and keep controls scrollable in both orientations with large text')

assert.ok(nodes(renderDocument({ session: paperCopy, side: 270 })).some((node) => node.type === 'Image'),
  'the regular drawing still renders the paper copy base photo')
assert.ok(await app.device.library.saveNewDrawing(paperCopy))
const galleryBefore = await app.device.galleryDrawings()
const replacement = mountScreen(app, { offer: offerDrawing(app, paperCopy), width: 390, height: 390, fontScale: 3 })
const replacementTree = await replacement.load()
assert.ok(findControl(replacementTree, 'Swap the swimmer') && findControl(replacementTree, 'Swap the rock friend'))
assert.ok(findControl(replacementTree, 'Cancel') && message(replacementTree, 'Which friend should swap?'))
assert.equal(swimmers(replacementTree).length, 2, 'the originals remain visible while deciding')
const paperPreview = previewed(replacementTree)
assert.ok(paperPreview, 'a paper copy must go through the safe-marks preview')
assert.equal(Object.hasOwn(paperPreview.document, 'source'), false)
assert.ok(!nodes(renderReefArtwork(paperPreview)).some((node) => node.type === 'Image'))
tap(replacementTree, 'Cancel')
assert.equal(appNav.pop(), 'back')
replacement.unmount()
assert.deepEqual(await sources(), [app.scene.reefSource(saved), app.scene.reefSource(mixed)])

const failedSwap = mountScreen(app, { offer: offerDrawing(app, paperCopy), width: 1280, height: 390, fontScale: 3 })
tap(await failedSwap.load(), 'Swap the rock friend')
app.device.faults.setFails = (key) => key === reefSceneKey
const error = await failedSwap.load()
assert.ok(findControl(error, 'Send again') && findControl(error, 'Go back') && !findControl(error, 'Try again'), 'a failed swap is never retried on its own (I2)')
assert.deepEqual(await sources(), [app.scene.reefSource(saved), app.scene.reefSource(mixed)], 'a failed swap preserves the approved arrangement')
app.device.faults.setFails = undefined
tap(error, 'Send again')
assert.ok(findControl(await failedSwap.load(), 'Swap the rock friend'), 'Send again asks again before replacing either drawing')
failedSwap.unmount()

const other = { ...blank, strokes: [scribble] }
assert.ok(await app.device.library.saveNewDrawing(other))
const staleSwap = mountScreen(app, { offer: offerDrawing(app, paperCopy) })
const oldChoices = await staleSwap.load()
const beforeSwap = await slots()
assert.ok(await saveSlot(0, beforeSwap, other))
assert.equal(await saveSlot(1, beforeSwap, paperCopy), false,
  'the storage transaction rejects a stale arrangement')
tap(oldChoices, 'Swap the rock friend')
assert.ok(findControl(await staleSwap.load(), 'Swap the rock friend'), 'a stale replacement asks again')
assert.deepEqual(await sources(), [app.scene.reefSource(other), app.scene.reefSource(mixed)])
staleSwap.unmount()
assert.ok(await saveSlot(0, await slots(), saved))
assert.ok(await app.device.library.deleteDrawing(other.sessionId))

const confirmedSwap = mountScreen(app, { offer: offerDrawing(app, paperCopy) })
// Round 10: a quick second tap on the other place doesn't change the choice the first tap made.
const swapChoices = await confirmedSwap.load()
tap(swapChoices, 'Swap the rock friend')
tap(swapChoices, 'Swap the swimmer')
const swapped = swimmers(await confirmedSwap.load())
assert.equal(swapped.length, 2)
const paperFriend = swapped[1].props.appearance as model.ReefAppearance
assert.deepEqual(JSON.parse(JSON.stringify(paperFriend.document.strokes)), paperCopy.strokes)
assert.ok(!nodes(renderReefArtwork(paperFriend)).some((node) => node.type === 'Image'))
assert.deepEqual(await sources(), [app.scene.reefSource(saved), app.scene.reefSource(paperCopy)])
assert.deepEqual(await app.device.galleryDrawings(), galleryBefore, 'replacement never deletes or changes either original')
confirmedSwap.unmount()
title('A full reef previews the incoming drawing and requires a chosen seat. Cancel, retry and stale choices preserve the gallery')

const edited = { ...saved, strokes: [...saved.strokes, shape] }
async function editDrawing(booted: ReturnType<typeof boot>, drawing: SavedPracticeSession) {
  const { library } = booted.device
  const lease = library.openDrawingLease(drawing.sessionId, await library.readDrawing(drawing.sessionId))
  assert.equal(await library.saveDrawing(drawing, lease), 'saved')
}
const swimmerStrokes = (tree: Node[], slot = 0) => (swimmers(tree)[slot]?.props.appearance as model.ReefAppearance | undefined)?.document.strokes
const originalMark = (tree: Node[]) => assert.deepEqual(swimmerStrokes(tree), saved.strokes, 'the approved ink stays on the swimmer')

await editDrawing(app, edited)
const changedSource = mountScreen(app, { width: 390, height: 844, fontScale: 3 })
const afterEdit = await changedSource.load()
assert.equal(swimmers(afterEdit).length, 2, 'editing a picture never frees its place')
originalMark(afterEdit)
assert.ok(findControl(afterEdit, 'Update') && findControl(afterEdit, 'Keep the old one'))
assert.ok(!message(afterEdit, 'Your fish swam away.'))
const savedLook = (await slots())[0]?.snapshot
let keepWrites = 0
app.device.faults.setFails = (key) => { if (key === reefSceneKey) keepWrites += 1; return false }
tap(afterEdit, 'Keep the old one')
tap(afterEdit, 'Keep the old one')
originalMark(await changedSource.load())
app.device.faults.setFails = undefined
assert.equal(keepWrites, 1, 'a double-tapped Keep the old one saves its notice once (round 10)')
assert.deepEqual((await slots())[0]?.snapshot, savedLook)
changedSource.unmount()

const kept = mountScreen(boot(nativeEnv(app.device)))
assert.ok(!findControl(await kept.load(), 'Update'), 'an acknowledged edit is not announced each time the reef opens')
originalMark(kept.render())
kept.unmount()
const editedSeat = mountScreen(app, { offer: offerDrawing(app, mixed) })
assert.ok(findControl(await editedSeat.load(), 'Swap the swimmer'), 'a different friend must still ask before taking the edited fish’s place')
editedSeat.unmount()

const cancelledEdit = { ...edited, stamp: 'heart' as const }
await editDrawing(app, cancelledEdit)
for (const [width, height] of [[390, 844], [844, 390], [1024, 1280], [1280, 1024]]) {
  const cancelUpdate = mountScreen(app, { offer: offerDrawing(app, cancelledEdit), width, height, fontScale: 3 })
  assert.ok(message(cancelUpdate.render(), 'Opening the reef…'))
  assert.deepEqual(cancelUpdate.announcements, [])
  const cancelTree = await cancelUpdate.load()
  const choices = cancelTree.filter(({ props }) => ['Update', 'Keep the old one', 'Cancel'].includes(String(props.label)))
  assert.deepEqual(choices.map(({ props }) => props.label), ['Update', 'Keep the old one', 'Cancel'])
  assert.deepEqual(cancelUpdate.announcements, ['Your drawing changed. Update your fish?'])
  cancelUpdate.render()
  assert.equal(cancelUpdate.announcements.length, 1, 'rerendering does not announce the question again')
  tap(cancelTree, 'Cancel')
  assert.equal(appNav.pop(), 'back')
  cancelUpdate.focus(false)
  cancelUpdate.focus(true)
  assert.ok(!findControl(await cancelUpdate.load(), 'Update'), 'a cancelled update cannot revive on focus')
  assert.equal(cancelUpdate.announcements.length, 1, 'reopening after Cancel is quiet')
  originalMark(cancelUpdate.render())
  cancelUpdate.unmount()
}
await editDrawing(app, edited)

const failUpdate = mountScreen(app, { offer: offerDrawing(app, edited), width: 1280, height: 390, fontScale: 3 })
const updateTree = await failUpdate.load()
const beforeFailure = app.device.kv.get(reefSceneKey)
app.device.faults.setFails = (key) => key === reefSceneKey
tap(updateTree, 'Update')
originalMark(await failUpdate.load())
assert.ok(message(failUpdate.render(), 'Your fish couldn’t change. Its old look is safe.'))
assert.equal(app.device.kv.get(reefSceneKey), beforeFailure)
tap(failUpdate.render(), 'Keep the old one')
assert.ok(message(await failUpdate.load(), 'Your fish couldn’t change. Its old look is safe.'), 'the reef still says so once the question is gone')
app.device.faults.setFails = undefined
failUpdate.unmount()

const update = mountScreen(app, { offer: offerDrawing(app, edited) })
tap(await update.load(), 'Update')
assert.deepEqual(swimmerStrokes(await update.load()), edited.strokes)
assert.deepEqual((await slots())[0]?.snapshot?.document.strokes, edited.strokes, 'Update persists the previewed ink')
assert.deepEqual((await slots())[1]?.snapshot?.document.strokes, paperCopy.strokes, 'only the chosen fish changes')
update.unmount()
const erasedEdit = { ...edited, strokes: [dot, erase], createdAt: new Date(Date.parse(edited.createdAt) + 1000).toISOString() }
await editDrawing(app, erasedEdit)
const erasedFish = mountScreen(app)
const erasedTree = await erasedFish.load()
assert.deepEqual(swimmerStrokes(erasedTree), edited.strokes, 'erasing all visible ink leaves the last approved look')
assert.ok(message(erasedTree, 'Your drawing changed. Your fish kept its old look.'), 'an edited fish has different words from a deleted fish')
assert.ok(!findControl(erasedTree, 'Update'))
erasedFish.unmount()
const erasedAgain = mountScreen(app)
assert.ok(!message(await erasedAgain.load(), 'Your drawing changed. Your fish kept its old look.'), 'a notice shows once in a run')
erasedAgain.unmount()
// #248, round 8: a visit never writes the scene, so the notice is held in memory. After a relaunch it can show once more,
// and the visit still writes nothing.
const sceneBeforeVisit = [app.device.kv.get(reefSceneKey), app.device.files.get(postcardFile)]
const writesBeforeVisit = app.device.nativeWrites.length
const erasedReopen = mountScreen(boot(nativeEnv(app.device)))
assert.ok(message(await erasedReopen.load(), 'Your drawing changed. Your fish kept its old look.'), 'after a relaunch the unsaved notice shows once more')
erasedReopen.unmount()
assert.deepEqual([app.device.kv.get(reefSceneKey), app.device.files.get(postcardFile)], sceneBeforeVisit, 'the visits wrote nothing')
assert.equal(app.device.nativeWrites.length, writesBeforeVisit, 'and began no scene write')

assert.ok(await app.device.library.deleteDrawing(saved.sessionId))
const unreadableUri = recordRoot + drawingRecordFileName(paperCopy.sessionId)
app.device.faults.readFails = (uri) => uri === unreadableUri
const missing = mountScreen(app)
const missingTree = await missing.load()
assert.equal(swimmers(missingTree).length, 1, 'a temporarily unreadable source should keep its approved snapshot')
assert.equal(swimmers(missingTree)[0].props.onRock, true)
assert.ok(message(missingTree, 'Your fish swam away.'))
missing.unmount()
const deletionAgain = mountScreen(app)
assert.ok(!message(await deletionAgain.load(), 'Your fish swam away.'), 'a deletion is announced once in a run')
deletionAgain.unmount()
const deletionReopen = mountScreen(boot(nativeEnv(app.device)))
assert.ok(message(await deletionReopen.load(), 'Your fish swam away.'), 'a visit saved nothing, so a relaunch can announce it once more (#248)')
deletionReopen.unmount()
app.device.faults.readFails = undefined
title('Keep, Cancel, failed writes and erased drawings preserve approved ink. Update changes one fish. Notices show once a run, and Keep the old one survives a relaunch')

const guardApp = boot()
const withPhotoSticker = { ...saved, stickers: [photoSticker, star] }
assert.ok(await guardApp.device.library.saveNewDrawing(withPhotoSticker))
let guideAvailable = false
const guard = mountScreen(guardApp, {
  offer: offerDrawing(guardApp, withPhotoSticker),
  readGuide: async (line) => guideAvailable ? readLine(line) : undefined,
})
const oldPreview = await guard.load()
assert.ok(findControl(oldPreview, 'Send to the reef'))
guideAvailable = true
tap(oldPreview, 'Send to the reef')
const newPreview = await guard.load()
assert.equal(guardApp.device.kv.has(reefSceneKey), false, 'approval for one preview cannot add an appearance that has changed')
assert.equal(previewed(newPreview)?.guideSvg, fishXml)
tap(newPreview, 'Send to the reef')
assert.equal(swimmers(await guard.load()).length, 1)
guard.unmount()
title('A guide that becomes available after a preview forces fresh approval')

{
  const device = nativeEnv()
  const { native, kv, files, faults } = device
  const broken = '{"version":2,"slots":'
  kv.set(reefSceneKey, broken)
  const drawn = await native.readDamagedLegacyReef()
  assert.equal(drawn, broken, 'offer repair for a truncated pre-postcard record')
  const changed = JSON.stringify({ version: 2, slots: [] })
  kv.set(reefSceneKey, changed)
  assert.equal(await native.readDamagedLegacyReef(), changed, 'offer repair for unreadable legacy JSON')
  assert.equal(await native.resetDamagedLegacyReef(drawn!, () => true), false, 'a changed reef cancels the old reset')
  assert.equal(kv.get(reefSceneKey), changed)

  for (const protectedValue of [
    JSON.stringify({ version: 4, paperFile: true }), postcardScenePointer,
    '{"version":5', '{"version":', '{"version":6,"slots":', '{"paperFile":',
    JSON.stringify({ version: 3, slots: [null, null] }),
  ]) {
    kv.set(reefSceneKey, protectedValue)
    assert.equal(await native.readDamagedLegacyReef(), null, 'a protected version or paper marker must not offer reset')
    assert.equal(await native.resetDamagedLegacyReef(protectedValue, () => true), false)
    assert.equal(kv.get(reefSceneKey), protectedValue)
  }
  const markerlessV4 = JSON.stringify({ version: 4, slots: [] })
  kv.set(reefSceneKey, markerlessV4)
  assert.equal(await native.readDamagedLegacyReef(), null, 'v4 cannot be repaired even without a paper marker')
  assert.equal(await native.resetDamagedLegacyReef(markerlessV4, () => true), false)
  assert.equal(kv.get(reefSceneKey), markerlessV4)
  kv.set(reefSceneKey, broken)
  files.set(postcardFile, 'possible postcard ownership')
  assert.equal(await native.readDamagedLegacyReef(), null, 'an existing postcard directory prevents a legacy reset')
  assert.equal(await native.resetDamagedLegacyReef(broken, () => true), false)
  assert.equal(kv.get(reefSceneKey), broken)
  assert.equal(files.get(postcardFile), 'possible postcard ownership')
  files.delete(postcardFile)
  const clearMarker = replayRoot + 'clear.json'
  files.set(clearMarker, 'damaged clear marker')
  await assert.rejects(native.readDamagedLegacyReef(), 'repair stays hidden while Clear all is held')
  await assert.rejects(native.resetDamagedLegacyReef(broken, () => true))
  assert.equal(kv.get(reefSceneKey), broken)
  files.delete(clearMarker)
  const current = localClearAdmission.currentLocalWork()
  localClearAdmission.closeLocalWork(() => undefined)
  localClearAdmission.reopenLocalWork()
  let checkedReef = false
  faults.getObserved = (key) => { if (key === reefSceneKey) checkedReef = true }
  assert.equal(await native.resetDamagedLegacyReef(broken, current), false, 'a pre-clear approval cannot reset the reef after reopening')
  assert.equal(checkedReef, false, 'an already revoked approval stops before reading the setting')
  faults.getObserved = undefined
  let approved = true
  faults.readGate = (uri) => {
    if (uri === postcardFolder) approved = false
    return undefined
  }
  assert.equal(await native.resetDamagedLegacyReef(broken, () => approved), false, 'approval revoked during the file lookup stops the reset')
  assert.equal(kv.get(reefSceneKey), broken)
  title('Legacy repair refuses stale approval, a pending clear and possible postcard data')
}

const remembered = app.device.kv.get(reefSceneKey)!
// #248, round 8 (P3): a scene this build never replaces (newer, or damaged) gets the same kept classification and Clear all
// guidance as Recently Deleted, never Try again. A read that failed, or an old setting that can't be read, can be tried again.
const keptGuidance = 'This version of TraceBuddy keeps it as it is. Clear all local work in Grown-ups removes it.'
for (const [stored, heading] of [
  ['{broken', 'The reef couldn’t open'],
  [JSON.stringify({ version: 4, paperFile: true }), 'The reef is from a newer TraceBuddy'],
  [JSON.stringify({ version: 6, slots: [null, null] }), 'The reef record can’t be read'],
  [remembered, 'The reef couldn’t open'],
] as const) {
  app.device.kv.set(reefSceneKey, stored)
  app.device.faults.getFails = (key) => stored === remembered && key === reefSceneKey
  const damaged = mountScreen(app)
  const tree = await damaged.load()
  assert.equal(swimmers(tree).length, 0)
  const retryable = heading === 'The reef couldn’t open'
  assert.ok(message(tree, heading), `${stored}: ${heading}`)
  assert.equal(Boolean(findControl(tree, 'Try again')), retryable, retryable ? 'an unreadable reef uses the calm error state' : 'a kept reef offers no Try again')
  assert.equal(Boolean(message(tree, keptGuidance)), !retryable, 'a kept reef says Clear all removes it')
  assert.ok(findControl(tree, 'Go back'))
  assert.ok(!findControl(tree, 'Draw a fish'), 'an unreadable reef does not offer an empty place')
  assert.deepEqual((await app.device.galleryDrawings()).map(({ sessionId }) => sessionId).sort(),
    [mixed.sessionId, paperCopy.sessionId].sort(), 'bad reef storage does not block My drawings')
  damaged.unmount()
}
assert.ok(await app.device.library.saveNewDrawing({ ...blank, strokes: [dot] }), 'bad reef storage does not block saving ink')
app.device.faults.getFails = undefined
const newerRecord = JSON.stringify({ version: 9, slots: [null, null], later: true })
for (const version of [6, 7]) {
  const damagedIntent = JSON.stringify({ version, slots: [null, null], ...(version === 7 && { paper: reefPostcardRecord.emptyReefPaper }) })
  assert.equal(reefSceneRecord.keptReef(reefSceneRecord.parseScene(damagedIntent)), true, 'a damaged pending removal retains the wipe refusal')
  if (version === 6) assert.equal(reefSceneRecord.parseScene(damagedIntent).newer, undefined, 'a damaged v6 record is damaged, not newer (#248)')
}
app.device.kv.set(reefSceneKey, newerRecord)
assert.equal(await saveSlot(0, [null, null], mixed), false,
  'an older app never writes over a reef record from a newer app')
const newer = mountScreen(app, { offer: offerDrawing(app, mixed) })
const newerTree = await newer.load()
if (findControl(newerTree, 'Send to the reef')) {
  tap(newerTree, 'Send to the reef')
  await newer.load()
}
assert.equal(app.device.kv.get(reefSceneKey), newerRecord, 'sending from an older app leaves the newer record alone')
newer.unmount()
app.device.kv.set(reefSceneKey, '{broken')
const repair = mountScreen(app, { offer: offerDrawing(app, mixed) })
const stopped = await repair.load()
assert.ok(message(stopped, 'The reef couldn’t open') && !findControl(stopped, 'Send to the reef'))
assert.equal(app.device.kv.get(reefSceneKey), '{broken', 'a send leaves unreadable bytes alone')
assert.equal(findControl(stopped, 'Start a new reef'), undefined, 'a child cannot reset an unreadable reef')
{
  const adult = createHookRuntime()
  const { LegacyReefRepair } = loadHookModule<typeof import('../mobile/src/features/reef/LegacyReefRepair')>(
    'mobile/src/features/reef/LegacyReefRepair.tsx', {
      ...ui, react: adult.React, 'react/jsx-runtime': jsxRuntime, 'react-native': plain,
      'expo-router': { useFocusEffect: (effect: () => void | (() => void)) => adult.React.useEffect(effect, [effect]) },
      '../../data/nativeStorage': app.device.native, './ReefAdultAction': { ReefAdultAction: 'ReefAdultAction' },
    },
  )
  const renderRepair = (disabled = false) => nodes(adult.render(LegacyReefRepair, { disabled }))
  renderRepair()
  await settle()
  const action = findControl(renderRepair(), 'Start a new reef')
  assert.ok(action, 'a grown-up can opt to reset a corrupt legacy reef')
  assert.ok(renderRepair().some(({ props }) => props.accessibilityRole === 'header' && props.children === 'Reef'),
    'VoiceOver can find the Reef heading above the reset')
  assert.equal(findControl(renderRepair(true), 'Start a new reef')?.props.disabled, true, 'a disabled repair disables Start a new reef')
  assert.equal(app.device.kv.get(reefSceneKey), '{broken', 'showing the action changes nothing')
  const existingDrawings = await app.device.galleryDrawings()
  const existingFiles = new Map(app.device.files)
  const confirm = action.props.onConfirm as (current: () => boolean) => void
  app.device.faults.beforeMutation = (step) => {
    if (step === 'remove ' + reefSceneKey) throw new Error('storage is unavailable')
  }
  confirm(() => true)
  await settle()
  assert.ok(message(renderRepair(), 'The reef couldn’t be reset. Try again.'), 'a failed reset explains how to retry')
  assert.equal(app.device.kv.get(reefSceneKey), '{broken')
  app.device.faults.beforeMutation = undefined
  confirm(() => true)
  await settle()
  assert.ok(message(renderRepair(), 'The reef is ready to start again.'))
  assert.equal(app.device.kv.has(reefSceneKey), false)
  assert.deepEqual(await app.device.galleryDrawings(), existingDrawings, 'starting a new reef keeps every gallery drawing')
  assert.deepEqual(app.device.files, existingFiles, 'reset only removes the old reef setting')
  adult.unmount()
}
tap(stopped, 'Try again')
const reread = await repair.load()
assert.ok(!findControl(reread, 'Send to the reef') && !app.device.kv.has(reefSceneKey),
  'Try again only reads (I2): the send that couldn’t start is neither offered nor saved')
repair.unmount()
const sendAfterRead = mountScreen(app, { offer: offerDrawing(app, mixed) })
tap(await sendAfterRead.load(), 'Send to the reef')
assert.equal(swimmers(await sendAfterRead.load()).length, 1, 'the child can send it again from My drawings once the reef reads')
sendAfterRead.unmount()
const repaired = await slots()
assert.equal(await saveSlot(1, repaired, mixed), false, 'one drawing never takes both places')
assert.equal(await saveSlot(1, repaired, { ...paperCopy, strokes: [scribble] }), false,
  'a drawing that changed after its preview is not saved')
assert.deepEqual(await slots(), repaired)
app.device.faults.setFails = (key) => key === reefSceneKey
const resend = mountScreen(app, { offer: offerDrawing(app, mixed) })
const resent = await resend.load()
assert.ok(!findControl(resent, 'Try again') && !findControl(resent, 'Send to the reef') && swimmers(resent).length === 1,
  'sending a drawing that is already in the reef, unchanged, writes nothing')
resend.unmount()
app.device.faults.setFails = undefined
assert.ok(await saveSlot(1, repaired, paperCopy), 'the free place still takes a different, unchanged drawing')
title('Invalid, unknown and unreadable scene records fall back inside the reef. The gallery and drawing stay available')

const legacy = boot()
assert.ok(await legacy.device.library.saveNewDrawing(saved))
assert.ok(await legacy.device.library.saveNewDrawing(other))
const v1 = JSON.stringify({ version: 1, slots: [legacy.scene.reefSource(saved), null] })
legacy.device.kv.set(reefSceneKey, v1)
const legacyOpen = mountScreen(legacy)
originalMark(await legacyOpen.load())
assert.equal(legacy.device.kv.get(reefSceneKey), v1, 'a readable v1 reef opens without upgrading storage')
legacyOpen.unmount()
const legacySend = mountScreen(legacy, { offer: offerDrawing(legacy, other) })
assert.equal(swimmers(await legacySend.load()).length, 2)
legacySend.unmount()
const v2 = legacy.device.kv.get(reefSceneKey)!
assert.equal(JSON.parse(v2).version, 2)
assert.deepEqual((await slots(legacy))[0]?.snapshot?.document.strokes, saved.strokes, 'the first v2 write also saves the matching v1 appearance')

// The version check and return value from #190's parseScene. An old build rejects all v2 writes at its newer guard.
function parse190Version(raw: string, newest = 1) {
  const { version } = JSON.parse(raw)
  if (typeof version === 'number' && version > newest) return { slots: [null, null], unreadable: true, newer: true }
  return { newer: false }
}
assert.equal(parse190Version(v1).newer, false)
assert.deepEqual(parse190Version(v2), { slots: [null, null], unreadable: true, newer: true })
function sendFrom190() {
  const { newer } = parse190Version(legacy.device.kv.get(reefSceneKey)!)
  if (newer) return false
  legacy.device.kv.set(reefSceneKey, JSON.stringify({ version: 1, slots: [null, legacy.scene.reefSource(other)] }))
  return true
}
assert.equal(sendFrom190(), false)
assert.equal(legacy.device.kv.get(reefSceneKey), v2)

const sameMarks = { ...saved, updatedAt: new Date(Date.parse(saved.updatedAt) + 1000).toISOString() }
await editDrawing(legacy, sameMarks)
for (const offer of [undefined, offerDrawing(legacy, sameMarks)]) {
  const sameLook = mountScreen(legacy, { offer })
  originalMark(await sameLook.load())
  assert.ok(!findControl(sameLook.render(), 'Update'), 'saving the same visible marks again opens the existing fish')
  assert.equal(legacy.device.kv.get(reefSceneKey), v2, 'a matching appearance leaves the approved record untouched')
  sameLook.unmount()
}

const huge = { ...saved, sessionId: 'huge-fish', strokes: [{ ...dot, path: 'M 1 1' + ' L 1 1'.repeat(70_000) }] }
assert.throws(() => reefSnapshot.readReefSnapshot({ ...appearance, document: { ...appearance.document, strokes: huge.strokes } }), /too large/)
assert.throws(() => reefSnapshot.readReefSnapshot({ document: appearance.document, guideSvg: '<svg xmlns="http://www.w3.org/2000/svg"><image href="file:///photo.png"/></svg>' }), /Invalid/)
title('v1 upgrades on write, #190 leaves v2 alone, and serialized vector art is bounded')

const metadata = drawingLessonById('simple/fish')!
const fishLesson = { ...metadata, steps: Array.from({ length: metadata.stepCount }, () => ({ say: 'Draw', strokes: [], dots: [] })) } as DrawingLesson
const attemptId = lessonSessionId(fishLesson)
const firstAttempt = { ...saved, sessionId: attemptId, lessonFinished: true as const, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T01:00:00.000Z' }
const nextAttempt = { ...firstAttempt, strokes: [shape], createdAt: '2026-02-01T00:00:00.000Z', updatedAt: '2026-02-01T01:00:00.000Z' }
for (const interrupted of [false, true]) {
  const lessonApp = boot()
  assert.ok(await lessonApp.device.library.saveNewDrawing(firstAttempt))
  const firstSend = mountScreen(lessonApp, { offer: offerDrawing(lessonApp, firstAttempt) })
  originalMark(await firstSend.load())
  firstSend.unmount()

  const lease = lessonApp.device.library.openDrawingLease(attemptId, await lessonApp.device.library.readDrawing(attemptId))
  if (interrupted) lessonApp.device.faults.removeFails = (uri) => uri === recordRoot + drawingRecordFileName(attemptId)
  const restarting = lessonApp.device.lessons.restartSavedLesson(fishLesson, lease, () => true)
  if (interrupted) await assert.rejects(restarting)
  else assert.equal(await restarting, 'current')

  const afterRestart = boot(nativeEnv(lessonApp.device))
  assert.equal((await afterRestart.device.lessons.readLessonAttempt(fishLesson)).drawing, null)
  const archive = (await afterRestart.device.lessons.readDrawingToOpen(lessonArchiveId(firstAttempt)))!
  assert.equal(drawingsModel.reopenDestination(archive).kind, 'draw', 'the archived tile opens the usual editor')
  const archivedSend = mountScreen(afterRestart, { offer: offerDrawing(afterRestart, archive) })
  originalMark(await archivedSend.load())
  assert.equal(swimmers(archivedSend.render()).length, 1, 'the archived gallery picture opens the same reef friend')
  assert.ok(!findControl(archivedSend.render(), 'Update'))
  archivedSend.unmount()

  assert.ok(await afterRestart.device.library.saveNewDrawing(nextAttempt))
  const nextSend = mountScreen(afterRestart, { offer: offerDrawing(afterRestart, nextAttempt) })
  const both = await nextSend.load()
  originalMark(both)
  assert.deepEqual(swimmerStrokes(both, 1), nextAttempt.strokes, 'the next lesson attempt adds a separate friend')
  nextSend.unmount()

  const changedArchive = { ...archive, strokes: [...archive.strokes, shape] }
  await editDrawing(afterRestart, changedArchive)
  const editedArchive = mountScreen(boot(nativeEnv(afterRestart.device)))
  tap(await editedArchive.load(), 'Update')
  const afterArchiveEdit = await editedArchive.load()
  assert.deepEqual(swimmerStrokes(afterArchiveEdit), JSON.parse(JSON.stringify(changedArchive.strokes)), 'editing the archived gallery drawing can update its own fish')
  assert.deepEqual(swimmerStrokes(afterArchiveEdit, 1), nextAttempt.strokes)
  editedArchive.unmount()
}
title('Draw again and interrupted Draw again keep the archive linked and give the new attempt its own friend')

{
  const legacyArchive = boot()
  const { library, kv } = legacyArchive.device
  assert.ok(await library.saveNewDrawing(firstAttempt))
  const sent = mountScreen(legacyArchive, { offer: offerDrawing(legacyArchive, firstAttempt) })
  originalMark(await sent.load())
  sent.unmount()
  const oldScene = kv.get(reefSceneKey)!
  const lease = library.openDrawingLease(attemptId, await library.readDrawing(attemptId))
  assert.equal(await legacyArchive.device.lessons.restartSavedLesson(fishLesson, lease, () => true), 'current')
  const distinct = { ...firstAttempt, updatedAt: '2026-01-01T02:00:00.000Z', strokes: [scribble] }
  const otherArchive = { ...distinct, sessionId: lessonArchiveId(distinct) }
  assert.ok(await library.saveNewDrawing(otherArchive))
  assert.ok(await library.deleteDrawing(lessonArchiveId(firstAttempt)))
  kv.set(reefSceneKey, oldScene)
  const [item] = (await library.readRecentlyDeleted()).items
  assert.equal(await library.permanentlyRemoveDeleted({ kind: 'drawing', item }, () => true), 'removed')
  assert.deepEqual(await slots(legacyArchive), [null, null], 'purge removes the exact sent archive even with another legacy archive present')
  assert.ok(await library.readDrawing(otherArchive.sessionId))
}

{
  const restarting = boot()
  const { library, faults, kv } = restarting.device
  assert.ok(await library.saveNewDrawing(firstAttempt))
  const sent = mountScreen(restarting, { offer: offerDrawing(restarting, firstAttempt) })
  originalMark(await sent.load())
  sent.unmount()
  const lease = library.openDrawingLease(attemptId, await library.readDrawing(attemptId))
  faults.removeFails = (uri) => uri === recordRoot + drawingRecordFileName(attemptId)
  await assert.rejects(restarting.device.lessons.restartSavedLesson(fishLesson, lease, () => true))
  faults.removeFails = undefined
  assert.ok(await library.deleteDrawing(lessonArchiveId(firstAttempt)))
  assert.ok(JSON.parse(kv.get(reefSceneKey)!).slots[0].recoveryKey, 'an archive removed before opening the lesson still owns its reef place')
  const [item] = (await library.readRecentlyDeleted()).items
  assert.equal(await library.restoreDeletedDrawing(item.key), 'restored')
  const reopened = mountScreen(restarting)
  originalMark(await reopened.load())
  reopened.unmount()
}

{
  const collision = boot()
  const { library, kv } = collision.device
  assert.ok(await library.saveNewDrawing(firstAttempt))
  const firstSend = mountScreen(collision, { offer: offerDrawing(collision, firstAttempt) })
  originalMark(await firstSend.load())
  firstSend.unmount()
  const lease = library.openDrawingLease(attemptId, await library.readDrawing(attemptId))
  assert.equal(await collision.device.lessons.restartSavedLesson(fishLesson, lease, () => true), 'current')
  const archive = (await library.readDrawing(lessonArchiveId(firstAttempt)))!
  await editDrawing(collision, { ...archive, strokes: [shape] })
  const distinct = { ...firstAttempt, updatedAt: '2026-01-01T02:00:00.000Z', strokes: [scribble] }
  const secondArchiveId = lessonArchiveId(distinct)
  assert.notEqual(secondArchiveId, archive.sessionId)
  assert.ok(await library.saveNewDrawing({ ...distinct, sessionId: secondArchiveId }))
  assert.equal(await library.readDrawing(attemptId), null)
  const stored = kv.get(reefSceneKey)
  const visit = mountScreen(collision)
  const uncertain = await visit.load()
  originalMark(uncertain)
  assert.ok(!message(uncertain, 'Your fish swam away.'), 'ambiguous archives never announce a lost fish')
  assert.equal(kv.get(reefSceneKey), stored, 'the visit does not rewrite the approved look or notice')
  assert.ok(await library.readDrawing(archive.sessionId) && await library.readDrawing(secondArchiveId))
  visit.unmount()
  assert.ok(await library.saveNewDrawing(other))
  const secondSend = mountScreen(collision, { offer: offerDrawing(collision, other) })
  originalMark(await secondSend.load())
  assert.deepEqual(swimmerStrokes(secondSend.render(), 1), other.strokes)
  assert.ok(!message(secondSend.render(), 'Your fish swam away.'))
  secondSend.unmount()
  assert.ok(await library.saveNewDrawing(nextAttempt))
  const thirdSend = mountScreen(collision, { offer: offerDrawing(collision, nextAttempt) })
  const full = await thirdSend.load()
  originalMark(full)
  assert.ok(findControl(full, 'Swap the swimmer'), 'a different drawing needs consent to take the ambiguous place')
  tap(full, 'Cancel')
  assert.equal(appNav.pop(), 'back')
  thirdSend.unmount()
}

{
  const recovery = boot()
  const { library, kv } = recovery.device
  assert.ok(await library.saveNewDrawing(saved))
  assert.ok(await library.saveNewDrawing(other))
  const sent = mountScreen(recovery, { offer: offerDrawing(recovery, saved) })
  originalMark(await sent.load())
  sent.unmount()
  const companion = mountScreen(recovery, { offer: offerDrawing(recovery, other) })
  assert.equal(swimmers(await companion.load()).length, 2)
  companion.unmount()
  const before = (await slots(recovery))[1]
  const oldBackup = await recovery.device.backupModule('').prepareDrawingBackup({ width: 390, height: 844 })
  assert.ok(await library.deleteDrawing(saved.sessionId))
  const hidden = kv.get(reefSceneKey)!
  assert.equal(parse190Version(hidden).newer, true, 'the old build cannot rewrite the reef after a hide')
  assert.equal(JSON.parse(hidden).slots[0].sessionId, undefined, 'a deleted snapshot is no longer an active slot on disk')
  const [item] = (await library.readRecentlyDeleted()).items
  const reopened = boot(nativeEnv(recovery.device))
  const whileDeleted = mountScreen(reopened)
  assert.deepEqual(swimmerStrokes(await whileDeleted.load()), other.strokes)
  whileDeleted.unmount()
  assert.equal(await reopened.device.library.restoreDeletedDrawing(item.key), 'restored')
  const afterRestore = mountScreen(reopened)
  originalMark(await afterRestore.load())
  assert.deepEqual((await slots(reopened))[1], before, 'restoring leaves the other fish unchanged')
  afterRestore.unmount()

  assert.ok(await reopened.device.library.deleteDrawing(saved.sessionId))
  const [remove] = (await reopened.device.library.readRecentlyDeleted()).items
  const beforeFailedPurge = reefSceneRecord.parseScene(kv.get(reefSceneKey)!).slots[0]!
  const recoveryPath = replayRoot + 'repair/' + remove.key
  const { faults } = reopened.device
  let attempted = false
  faults.beforeMutation = (step) => { if (step === 'delete ' + recoveryPath) attempted = true }
  faults.removeFails = (uri) => uri === recoveryPath
  faults.infoFails = (uri) => attempted && uri === recoveryPath
  faults.readFails = (uri) => attempted && uri === recoveryPath
  await assert.rejects(reopened.device.library.permanentlyRemoveDeleted({ kind: 'drawing', item: remove }, () => true))
  faults.beforeMutation = faults.removeFails = faults.infoFails = faults.readFails = undefined
  assert.ok(attempted && reopened.device.files.has(recoveryPath), 'the failed unlink left the recovery file')
  const removing = reefSceneRecord.parseScene(kv.get(reefSceneKey)!).slots
  assert.deepEqual(removing[0], { ...beforeFailedPurge, removing: remove.deletedAt },
    'an unlink and readback failure leaves the fish and its removal intent with the recovery file')
  assert.equal(reopened.scene.sameReefSlots(removing, [beforeFailedPurge, removing[1]]), false,
    'a scene captured before erasure intent cannot overwrite that intent')
  assert.equal(reopened.scene.sameReefSlots(removing, [{ ...removing[0]!, recoveryDate: undefined }, removing[1]]), false,
    'a stale scene cannot overwrite the deletion time attached to a hidden fish')
  assert.ok(await reopened.device.library.saveNewDrawing(nextAttempt))
  const reserve = mountScreen(reopened, { offer: offerDrawing(reopened, nextAttempt) })
  const choice = await reserve.load()
  assert.ok(findControl(choice, 'Swap the swimmer'), 'pending erasure reserves the place until the family chooses')
  reserve.unmount()
  const oldIntent = JSON.parse(kv.get(reefSceneKey)!)
  oldIntent.version = 3
  kv.set(reefSceneKey, JSON.stringify(oldIntent))
  let retryVersion: number | undefined
  faults.beforeMutation = (step) => {
    if (step === 'delete ' + recoveryPath) retryVersion = JSON.parse(kv.get(reefSceneKey)!).version
  }
  assert.equal(await reopened.device.library.permanentlyRemoveDeleted({ kind: 'drawing', item: remove }, () => true), 'removed')
  faults.beforeMutation = undefined
  assert.equal(retryVersion, 6, 'retry upgrades a pre-existing v3 intent before unlinking')
  assert.equal((await slots(reopened))[0], null, 'Remove for good purges the dependent slot')
  assert.ok(!kv.get(reefSceneKey)!.includes(saved.strokes[2].path), 'Remove for good purges the artwork bytes')
  assert.deepEqual((await slots(reopened))[1], before, 'Remove for good preserves the other fish')

  assert.ok(await reopened.device.backupModule(oldBackup.json).pickAndRestoreDrawingBackup())
  assert.ok(await reopened.device.library.readDrawing(saved.sessionId))
  const afterPurge = mountScreen(reopened)
  assert.deepEqual(swimmerStrokes(await afterPurge.load()), other.strokes, 'bringing back ordinary work cannot revive a purged fish')
  afterPurge.unmount()
}

{
  const recovery = await sentFish()
  const { library, kv, files, faults } = recovery.device
  const primary = recordRoot + drawingRecordFileName(saved.sessionId)
  const backedUp = await recovery.device.backupModule('').prepareDrawingBackup({ width: 390, height: 844 })
  const failReef = (key: string) => key === reefSceneKey
  const liveFiles = new Map(files)
  let staged = false
  faults.beforeMutation = (step) => { if (step.includes('staging/recently-deleted')) staged = true }
  faults.getFails = failReef
  await assert.rejects(library.deleteDrawing(saved.sessionId))
  assert.equal(staged, false, 'Delete reads the reef before staging recovery')
  assert.deepEqual(files, liveFiles, 'a failed reef read leaves Delete with no staged recovery write')
  faults.getFails = faults.beforeMutation = undefined
  assert.ok(await library.deleteDrawing(saved.sessionId))
  const [item] = (await library.readRecentlyDeleted()).items
  const recoveryPath = replayRoot + 'repair/' + item.key
  const keptFiles = new Map(files)
  faults.getFails = failReef
  await assert.rejects(library.restoreDeletedDrawing(item.key))
  assert.ok(!files.has(primary), 'a failed reef read stops Restore before it publishes the drawing')
  await assert.rejects(library.permanentlyRemoveDeleted({ kind: 'drawing', item }, () => true))
  assert.deepEqual(files, keptFiles, 'failed reef reads leave Restore and Remove for good with no pending file writes')
  faults.getFails = undefined

  let unlinked = false
  let pendingAtUnlink: string | undefined
  faults.beforeMutation = (step) => {
    if (step !== 'delete ' + recoveryPath) return
    unlinked = true
    pendingAtUnlink = kv.get(reefSceneKey)
  }
  faults.infoFails = (uri) => unlinked && uri === recoveryPath
  await assert.rejects(library.permanentlyRemoveDeleted({ kind: 'drawing', item }, () => true))
  assert.ok(unlinked && !files.has(recoveryPath), 'the unlink landed before its failed acknowledgement')
  assert.equal(reefSceneRecord.parseScene(kv.get(reefSceneKey)!).slots[0]?.removing, item.deletedAt,
    'the erasure intent survives an unlink that could not be acknowledged')
  assert.equal(JSON.parse(pendingAtUnlink!).version, 6, 'the rollback fence is durable before the unlink')
  const reopened = boot(nativeEnv(recovery.device))
  assert.ok(await reopened.device.backupModule(backedUp.json).pickAndRestoreDrawingBackup())
  assert.ok(await reopened.device.library.readDrawing(saved.sessionId))
  for (const version of [1, 2, 3, 5]) {
    assert.equal(parse190Version(kv.get(reefSceneKey)!, version).newer, true,
      'an older reader refuses the pending vector scene even after backup has returned the drawing')
  }
  const fenced = kv.get(reefSceneKey)
  assert.equal((await slots(reopened))[0], null, 'erasure completes before gallery candidates can claim a removed fish')
  // #248, round 8: reconciliation only reads. The place shows empty, and the fence stays until the next save ends it.
  assert.equal(kv.get(reefSceneKey), fenced, 'reconciliation writes nothing')
  assert.equal(JSON.parse(kv.get(reefSceneKey)!).version, 6, 'so the rollback fence stays until a save')
  assert.ok(await reopened.scene.saveReefSlot(0, await slots(reopened), saved,
    model.snapshotForAppearance((await sanitized(saved))!), () => true), 'sending the drawing again is a save')
  assert.equal(JSON.parse(kv.get(reefSceneKey)!).version, 2, 'the rollback fence ends with the next save')
}

{
  const recovery = await sentFish()
  const { library, faults, kv } = recovery.device
  assert.ok(await library.deleteDrawing(saved.sessionId))
  const [item] = (await library.readRecentlyDeleted()).items
  const hidden = kv.get(reefSceneKey)
  faults.removeFails = (uri) => uri === replayRoot + 'repair/' + item.key
  await assert.rejects(library.permanentlyRemoveDeleted({ kind: 'drawing', item }, () => true))
  assert.equal(kv.get(reefSceneKey), hidden, 'a verified failed unlink of a readable item clears the fence immediately')
  const reopened = boot(nativeEnv(recovery.device))
  const primary = recordRoot + drawingRecordFileName(saved.sessionId)
  let writing = false
  reopened.device.faults.beforeMutation = (step) => { if (step.endsWith(' to ' + primary)) writing = true }
  reopened.device.faults.getFails = (key) => writing && key === reefSceneKey
  assert.equal(await reopened.device.library.restoreDeletedDrawing(item.key), 'restored', 'the original kept drawing can still be restored after an unlink failure')
  assert.ok(writing, 'the restore loses reef read access as the drawing lands')
  reopened.device.faults.beforeMutation = reopened.device.faults.getFails = undefined
  const restored = mountScreen(reopened)
  originalMark(await restored.load())
  restored.unmount()
}

for (const beforeRestore of ['direct', 'reconcile', 'verified failed retry'] as const) {
  const recovery = await sentFish()
  const { library, files, kv, faults } = recovery.device
  assert.ok(await library.deleteDrawing(saved.sessionId))
  const [item] = (await library.readRecentlyDeleted()).items
  const path = replayRoot + 'repair/' + item.key
  const later = JSON.parse(files.get(path)!)
  later.deleted.at = new Date(Date.parse(item.deletedAt) + 1000).toISOString()
  let attempted = false
  faults.beforeMutation = (step) => { if (step === 'delete ' + path) attempted = true }
  faults.infoFails = (uri) => attempted && uri === path
  await assert.rejects(library.permanentlyRemoveDeleted({ kind: 'drawing', item }, () => true))
  assert.ok(!files.has(path), 'the first removal actually unlinked its recovery file')
  // A later delete of identical drawing bytes can reuse the file name.
  files.set(path, JSON.stringify(later))
  const reopened = boot(nativeEnv(recovery.device))
  if (beforeRestore === 'reconcile') {
    assert.equal((await slots(reopened))[0], null, 'reconcile erases a pending fish when the same key holds a later deletion')
    assert.ok(files.has(path), 'reconcile leaves the later drawing recoverable')
  }
  if (beforeRestore === 'verified failed retry') {
    const [laterItem] = (await reopened.device.library.readRecentlyDeleted()).items
    assert.notEqual(laterItem.deletedAt, item.deletedAt)
    reopened.device.faults.removeFails = (uri) => uri === path
    await assert.rejects(reopened.device.library.permanentlyRemoveDeleted({ kind: 'drawing', item: laterItem }, () => true), /injected EIO removing/)
    reopened.device.faults.removeFails = undefined
    assert.ok(files.has(path))
    assert.equal(reefSceneRecord.parseScene(kv.get(reefSceneKey)!).slots[0]?.removing, item.deletedAt,
      'verified retention of a later deletion cannot cancel the earlier reef intent')
  }
  assert.equal(await reopened.device.library.restoreDeletedDrawing(item.key), 'restored')
  assert.equal(reefSceneRecord.parseScene(kv.get(reefSceneKey)!).slots[0], null, 'an earlier removal cannot be reversed by a later recovery file at the same key')
}
title('Reef read failures write nothing and an uncertain unlink leaves durable evidence for Restore or erasure')

{
  const recovery = await sentFish()
  const { library, kv, files, faults } = recovery.device
  assert.ok(await library.saveNewDrawing(other))
  const companion = mountScreen(recovery, { offer: offerDrawing(recovery, other) })
  assert.equal(swimmers(await companion.load()).length, 2)
  companion.unmount()
  assert.ok(await library.deleteDrawing(saved.sessionId))
  assert.ok(await library.deleteDrawing(other.sessionId))
  const { items } = await library.readRecentlyDeleted()
  const target = items.find(({ session }) => session.sessionId === saved.sessionId)!
  const neighbor = items.find(({ session }) => session.sessionId === other.sessionId)!
  const deletedAt = target.deletedAt
  const neighborPath = replayRoot + 'repair/' + neighbor.key
  const neighborFile = JSON.parse(files.get(neighborPath)!)
  neighborFile.deleted.at = deletedAt
  files.set(neighborPath, JSON.stringify(neighborFile))
  const [first, second] = reefSceneRecord.parseScene(kv.get(reefSceneKey)!).slots
  assert.equal(first?.recoveryKey, target.key)
  assert.equal(second?.recoveryKey, neighbor.key)
  // Both dated intents are valid, but they belong to different files.
  kv.set(reefSceneKey, reefSceneRecord.serializeReefScene([
    { ...first!, removing: deletedAt }, { ...second!, recoveryDate: deletedAt, removing: deletedAt },
  ]))
  const targetPath = replayRoot + 'repair/' + target.key
  faults.removeFails = (uri) => uri === targetPath
  await assert.rejects(library.permanentlyRemoveDeleted({ kind: 'drawing', item: target }, () => true), /injected EIO removing/)
  const [retained, unrelated] = reefSceneRecord.parseScene(kv.get(reefSceneKey)!).slots
  assert.equal(retained?.removing, undefined, 'verified retention clears the targeted intent')
  assert.equal(unrelated?.removing, deletedAt, 'verified retention cannot clear another key’s intent with the same deletion time')
  assert.ok(files.has(targetPath) && files.has(neighborPath))
}

for (const failure of ['dated intent', 'verified legacy retention', 'uncertain legacy unlink'] as const) {
  const recovery = await sentFish()
  const { library, files, kv, faults } = recovery.device
  assert.ok(await library.deleteDrawing(saved.sessionId))
  const [item] = (await library.readRecentlyDeleted()).items
  const path = replayRoot + 'repair/' + item.key
  const legacy = failure !== 'dated intent'
  const verifyRetained = failure === 'verified legacy retention'
  if (legacy) {
    const raw = JSON.parse(kv.get(reefSceneKey)!)
    delete raw.slots[0].recoveryDate
    kv.set(reefSceneKey, JSON.stringify(raw))
  }
  const before = kv.get(reefSceneKey)
  let attempted = false
  faults.beforeMutation = (step) => { if (step === 'delete ' + path) attempted = true }
  faults.readFails = (uri) => uri === path
  faults.removeFails = (uri) => uri === path
  faults.infoFails = (uri) => !verifyRetained && attempted && uri === path
  assert.deepEqual((await library.readRecentlyDeleted()).unreadableKeys, [item.key])
  await assert.rejects(library.permanentlyRemoveDeleted({ kind: 'unreadable', key: item.key }, () => true))
  assert.ok(attempted && files.has(path))
  if (verifyRetained) assert.equal(kv.get(reefSceneKey), before, 'verified retention undoes an unreadable legacy item’s removal intent')
  else if (!legacy) assert.equal(reefSceneRecord.parseScene(kv.get(reefSceneKey)!).slots[0]?.removing, item.deletedAt,
    'a key-only intent retains the original deletion time when readback fails')
  const reopened = boot(nativeEnv(recovery.device))
  assert.equal(await reopened.device.library.restoreDeletedDrawing(item.key), 'restored')
  const restored = mountScreen(reopened)
  const tree = await restored.load()
  if (failure === 'uncertain legacy unlink') {
    assert.equal(swimmers(tree).length, 0, 'an undated, unverified old removal cannot reactivate fish')
    assert.ok(await reopened.device.library.readDrawing(saved.sessionId), 'uncertain legacy history cannot lose the drawing')
  } else originalMark(tree)
  restored.unmount()
}
title('A failed Remove for good on an unreadable drawing keeps the matching fish restorable')

{
  const recovery = await sentFish()
  const { library, faults, kv } = recovery.device
  const legacy = kv.get(reefSceneKey)!
  const edited = { ...saved, updatedAt: new Date(Date.parse(saved.updatedAt) + 1000).toISOString(), strokes: [shape] }
  await editDrawing(recovery, edited)
  assert.ok(await library.deleteDrawing(saved.sessionId))
  const [item] = (await library.readRecentlyDeleted()).items
  kv.set(reefSceneKey, legacy)
  let readReef = false
  let checkedOwner = false
  let wroteIntent = false
  faults.getObserved = (key) => { if (key === reefSceneKey) readReef = true }
  faults.readGate = (uri) => {
    if (readReef && uri === recordRoot + drawingRecordFileName(saved.sessionId)) checkedOwner = true
    return undefined
  }
  faults.beforeMutation = (step) => { if (step === 'set ' + reefSceneKey) wroteIntent = true }
  assert.equal(await library.permanentlyRemoveDeleted({ kind: 'drawing', item }, () => !checkedOwner), 'revoked')
  assert.ok(checkedOwner)
  assert.equal(wroteIntent, false, 'approval revoked while checking ownership never writes removal intent')
  assert.equal(kv.get(reefSceneKey), legacy)
  assert.equal((await library.readRecentlyDeleted()).items[0].key, item.key)
}

{
  const recovery = await sentFish(boot(), firstAttempt)
  const { library, files } = recovery.device
  assert.ok(await library.deleteDrawing(attemptId))
  const [item] = (await library.readRecentlyDeleted()).items
  const path = replayRoot + 'repair/' + item.key
  const copyPlan = JSON.parse(files.get(path)!)
  copyPlan.deleted.copy = lessonArchiveId(firstAttempt).replace(/Z$/, '+00:00')
  const alias = path.replace(/\.json$/, '.again.json')
  files.set(alias, JSON.stringify(copyPlan))
  const restarted = boot(nativeEnv(recovery.device))
  restarted.device.faults.getFails = (key) => key === reefSceneKey
  const before = new Map(files)
  let mutated = false
  restarted.device.faults.beforeMutation = () => { mutated = true }
  await assert.rejects(restarted.device.library.permanentlyRemoveDeleted({ kind: 'drawing', item }, () => true), /injected EIO getting/)
  assert.equal(mutated, false, 'Remove for good reads the reef before removing an unfinished archive or recovery alias')
  assert.deepEqual(files, before)
}

{
  const recovery = await sentFish()
  const { library, faults, files, kv } = recovery.device
  const primary = recordRoot + drawingRecordFileName(saved.sessionId)
  const live = files.get(primary)!
  assert.ok(await library.deleteDrawing(saved.sessionId))
  const [item] = (await library.readRecentlyDeleted()).items
  const olderPath = replayRoot + 'repair/' + item.key
  const newerPath = olderPath.replace(/\.json$/, '.again.json')
  const held = kv.get(reefSceneKey)
  files.set(primary, live)
  let stagedSibling = false
  faults.beforeMutation = (step) => { if (step.endsWith(' to ' + newerPath)) stagedSibling = true }
  faults.removeFails = (uri) => uri === primary
  await assert.rejects(library.deleteDrawing(saved.sessionId))
  assert.ok(stagedSibling, 'a new recovery sibling was staged before the failed delete')
  assert.equal(kv.get(reefSceneKey), held, 'undo never unhides the fish belonging to the older recovery sibling')
  assert.ok(files.has(primary) && files.has(olderPath) && !files.has(newerPath))
}
title('Removal admission and Delete undo preserve older recovery files and their reef slots')

{
  const recovery = await sentFish()
  const { scene, device } = recovery
  const { library, faults, files, kv } = device
  assert.ok(await library.deleteDrawing(saved.sessionId))
  const [item] = (await library.readRecentlyDeleted()).items
  const path = replayRoot + 'repair/' + item.key
  let attempted = false
  faults.beforeMutation = (step) => { if (step === 'delete ' + path) attempted = true }
  faults.removeFails = (uri) => uri === path
  faults.infoFails = (uri) => attempted && uri === path
  await assert.rejects(library.permanentlyRemoveDeleted({ kind: 'drawing', item }, () => true))
  faults.beforeMutation = faults.removeFails = faults.infoFails = undefined
  const vector = kv.get(reefSceneKey)!
  assert.equal(JSON.parse(vector).version, 6)
  const invalidVector = JSON.stringify({ ...JSON.parse(vector), paper: reefPostcardRecord.emptyReefPaper })
  assert.equal(reefSceneRecord.parseScene(invalidVector).damaged, true, 'a v6 vector removal refuses postcard data')
  const card = { id: '11111111-0000-4000-8000-000000000011', checksum: '1'.repeat(64) }
  let seed: string | undefined
  let pointerAtPublication: string | undefined
  faults.afterSet = (key) => { if (key === reefSceneKey) seed = files.get(postcardFile) }
  faults.beforeMutation = (step) => {
    if (step === 'published ' + postcardFile && files.has(postcardPath(card.id))) pointerAtPublication = kv.get(reefSceneKey)
  }
  assert.ok(await scene.changeReefPostcard(await scene.readReefScene(), 1, { kind: 'keep', postcard: card }, () => true))
  faults.afterSet = faults.beforeMutation = undefined
  assert.equal(pointerAtPublication, postcardRemovalPointer, 'the first postcard publishes behind the removal fence')
  assert.ok(seed, 'the postcard pointer is set only after seeding the compatible file')
  assert.equal(JSON.parse(seed).version, 5, 'a pending vector scene seeds a v5 file before publishing its first postcard')
  assert.deepEqual(reefSceneRecord.parseScene(seed).slots, reefSceneRecord.parseScene(vector).slots)
  assert.equal(kv.get(reefSceneKey), postcardRemovalPointer, 'the postcard pointer carries the rollback refusal')
  const pending = files.get(postcardFile)!
  assert.equal(JSON.parse(pending).version, 5, 'the pending postcard file stays readable as v5')
  assert.equal(parse190Version(kv.get(reefSceneKey)!, 5).newer, true, 'pre-removal readers refuse the pending pointer')
  assert.equal(reefSceneRecord.parseScene(pending).slots[0]?.removing, item.deletedAt)
  assert.deepEqual(reefSceneRecord.parseScene(pending).paper?.postcards, [null, card])
  assert.ok(!kv.get(reefSceneKey)?.includes(card.id), 'the ordinary setting never contains postcard references')
  assert.equal(await library.permanentlyRemoveDeleted({ kind: 'drawing', item }, () => true), 'removed')
  assert.equal(kv.get(reefSceneKey), postcardScenePointer, 'the ordinary pointer returns when the intent finishes')
  assert.equal(files.get(postcardPath(card.id)), postcardBytes(card.id))
}

{
  const recovery = await sentFish()
  const { scene, device } = recovery
  const { library, faults, files, kv } = device
  const companion = { id: '11111111-0000-4000-8000-000000000012', checksum: '2'.repeat(64) }
  assert.ok(await library.saveNewDrawing(other))
  assert.ok(await scene.changeReefPostcard(await scene.readReefScene(), 1,
    { kind: 'keep', postcard: companion, source: scene.reefSource(other) }, () => true))
  assert.ok(await library.saveNewDrawing(mixed))
  assert.ok(await library.saveNewDrawing(paperCopy))
  assert.ok(await library.saveNewDrawing(nextAttempt))
  assert.ok(await library.deleteDrawing(saved.sessionId))
  const [item] = (await library.readRecentlyDeleted()).items
  const path = replayRoot + 'repair/' + item.key
  const current = () => true
  const beforeIntent = files.get(postcardFile)

  faults.setFails = (key) => key === reefSceneKey
  await assert.rejects(library.permanentlyRemoveDeleted({ kind: 'drawing', item }, current))
  assert.equal(kv.get(reefSceneKey), postcardScenePointer)
  assert.equal(files.get(postcardFile), beforeIntent, 'a failed fence write never publishes the removal intent')
  assert.ok(files.has(path))
  faults.setFails = undefined

  faults.writeFails = (uri) => uri === postcardFile
  await assert.rejects(library.permanentlyRemoveDeleted({ kind: 'drawing', item }, current))
  assert.equal(kv.get(reefSceneKey), postcardRemovalPointer, 'the pointer fences rollback before the file write begins')
  assert.equal(files.get(postcardFile), beforeIntent)
  assert.ok(files.has(path), 'a failed intent write cannot reach the unlink')
  faults.writeFails = undefined
  await scene.readReefScene()
  // #248, round 8: a read never writes. A fence whose intent never landed stays until the next save clears it.
  assert.equal(kv.get(reefSceneKey), postcardRemovalPointer, 'a read leaves a fence whose intent never landed')
  assert.equal(files.get(postcardFile), beforeIntent, 'and leaves the scene as it is')

  let attempted = false
  faults.beforeMutation = (step) => { if (step === 'delete ' + path) attempted = true }
  faults.removeFails = (uri) => uri === path
  faults.infoFails = (uri) => attempted && uri === path
  await assert.rejects(library.permanentlyRemoveDeleted({ kind: 'drawing', item }, current))
  faults.beforeMutation = faults.removeFails = faults.infoFails = undefined
  const pending = files.get(postcardFile)!
  assert.equal(JSON.parse(pending).version, 5)
  assert.equal(kv.get(reefSceneKey), postcardRemovalPointer)
  assert.deepEqual(reefSceneRecord.parseScene(pending).slots[1]?.postcard, companion, 'a pending removal keeps the other fish’s linked postcard')
  const padded = pending.padEnd(reefSnapshot.maxReefRecordLength + 1, ' ')
  assert.equal(reefSceneRecord.parseScene(padded).slots[0]?.removing, item.deletedAt, 'a fenced v5 file uses the postcard record limit')
  const orphan = postcardPath('11111111-0000-4000-8000-000000000099')
  files.set(orphan, 'a file left by an interrupted publication')
  await device.native.sweepExpiredHandoffsInQueue()
  // Round 7 (#248): startup never deletes a reef file. The unnamed PNG is a leftover a grown-up can remove.
  assert.ok(files.has(orphan), 'startup leaves an unreferenced PNG while the pointer is fenced')
  assert.deepEqual(await device.native.readReefFolderInQueue(), {
    state: 'readable', sources: { scene: pending, setting: postcardRemovalPointer }, keep: [companion.id],
    leftovers: ['11111111-0000-4000-8000-000000000099.png'], kept: [],
  }, 'and lists it as a leftover')
  assert.equal(files.get(postcardPath(companion.id)), postcardBytes(companion.id))
  files.delete(orphan)

  for (const [name, version] of [['#190', 1], ['#209', 2], ['#214', 3], ['#224', 5], ['#226', 5]] as const) {
    // The older JS readers know only the exact ordinary pointer. Their native reader refuses a v7 file.
    const rollbackPersistence: typeof createReefScenePersistence = (settings, key, nativeFile) => {
      const read = async () => {
        const setting = await settings.getItem(key)
        if (version < 5 || setting !== postcardScenePointer) return { record: setting, setting }
        const record = await nativeFile.read()
        if (JSON.parse(record).version > 5) throw new Error('The postcard scene is missing')
        return { record, setting }
      }
      return { ...createReefScenePersistence(settings, key, nativeFile),
        readSnapshot: read, read: async () => (await read()).record,
      }
    }
    const lower = boot(nativeEnv({ kv: new Map(kv), files: new Map(files) }, rollbackPersistence))
    assert.equal(parse190Version(lower.device.kv.get(reefSceneKey)!, version).newer, true, name + ' refuses the rollback pointer')
    const refused = mountScreen(lower, { paper: version === 5 })
    const tree = await refused.load()
    // This screen classifies the fence as newer (#248, round 8): kept, with Clear all guidance and no Try again.
    assert.ok(message(tree, 'The reef is from a newer TraceBuddy') && !findControl(tree, 'Draw a fish') && !findControl(tree, 'Try again'), name + ' refuses the Reef calmly')
    refused.unmount()
    const rolledBack = lower.device.library
    assert.equal(await rolledBack.deleteDrawing(mixed.sessionId), true, name + ' can Delete while the Reef is fenced')
    const lease = rolledBack.openDrawingLease(paperCopy.sessionId, await rolledBack.readDrawing(paperCopy.sessionId))
    assert.equal(await rolledBack.startOverDrawing(paperCopy, lease, current), 'saved', name + ' can Start over while the Reef is fenced')
    assert.equal(await rolledBack.restoreDeletedDrawing(item.key), 'restored', name + ' can Restore while the Reef is fenced')
    const gone = (await rolledBack.readRecentlyDeleted()).items.find(({ session }) => session.sessionId === mixed.sessionId)!
    if (version > 1) {
      assert.equal(await rolledBack.permanentlyRemoveDeleted({ kind: 'drawing', item: gone }, current), 'removed',
        name + ' can Remove for good while the Reef is fenced')
    }
    assert.ok(await rolledBack.readDrawing(saved.sessionId))
    assert.equal(lower.device.kv.get(reefSceneKey), postcardRemovalPointer)
    assert.equal(lower.device.files.get(postcardFile), pending)
    assert.equal(lower.device.files.get(postcardPath(companion.id)), postcardBytes(companion.id))
  }

  // Verified retention on a retry can narrow the existing dated intent right away.
  kv.set(reefSceneKey, postcardScenePointer) // A pending v5 intent from before the fence.
  let markerAtRetry: string | undefined
  faults.beforeMutation = (step) => { if (step === 'delete ' + path) markerAtRetry = kv.get(reefSceneKey) }
  faults.removeFails = (uri) => uri === path
  await assert.rejects(library.permanentlyRemoveDeleted({ kind: 'drawing', item }, current))
  faults.beforeMutation = faults.removeFails = undefined
  assert.equal(markerAtRetry, postcardRemovalPointer, 'retry fences a pre-existing v5 intent before touching the recovery file')
  assert.equal(kv.get(reefSceneKey), postcardScenePointer, 'confirmed retry failure clears the postcard fence without a reef visit')
  assert.equal(reefSceneRecord.parseScene(files.get(postcardFile)!).slots[0]?.removing, undefined)
  assert.ok(files.has(path))

  faults.removeFails = (uri) => uri === path
  await assert.rejects(library.permanentlyRemoveDeleted({ kind: 'drawing', item }, current))
  faults.removeFails = undefined
  assert.equal(kv.get(reefSceneKey), postcardScenePointer, 'a confirmed first failure also clears the postcard fence')

  let unlinked = false
  let cleanedBeforePointer = false
  faults.beforeMutation = (step) => {
    if (step === 'delete ' + path) unlinked = true
    if (unlinked && step === 'set ' + reefSceneKey) {
      cleanedBeforePointer = reefSceneRecord.parseScene(files.get(postcardFile)!).slots[0] === null
    }
  }
  faults.setFails = (key) => unlinked && key === reefSceneKey
  assert.equal(await library.permanentlyRemoveDeleted({ kind: 'drawing', item }, current), 'removed')
  faults.beforeMutation = faults.setFails = undefined
  assert.ok(cleanedBeforePointer, 'the native file drops the intent before the ordinary pointer can return')
  assert.equal(kv.get(reefSceneKey), postcardRemovalPointer, 'failed pointer cleanup leaves the older build fenced')
  assert.ok(!files.has(path))
  assert.equal((await scene.readReefScene()).slots[0], null, 'the current read shows the removal finished')
  // #248, round 8: the read writes nothing. The leftover fence stays until the next save clears it.
  assert.equal(kv.get(reefSceneKey), postcardRemovalPointer, 'a read never clears the fence')
  assert.deepEqual(reefSceneRecord.parseScene(files.get(postcardFile)!).slots[1]?.postcard, companion)
  assert.equal(files.get(postcardPath(companion.id)), postcardBytes(companion.id), 'finishing the removal does not sweep the companion PNG')
}
title('Pending postcard removals keep v5 bytes under a fence that lets earlier drawing actions continue')

{
  const recovery = boot()
  const { kv, files } = recovery.device
  // Native storage can read these bytes, but the incomplete drawing source makes the scene unreadable.
  const damaged = JSON.stringify({ version: 5, slots: [{ sessionId: saved.sessionId }, null], paper: reefPostcardRecord.emptyReefPaper })
  kv.set(reefSceneKey, postcardRemovalPointer)
  files.set(postcardFile, damaged)
  assert.equal((await recovery.scene.readReefScene()).unreadable, true)
  assert.equal(kv.get(reefSceneKey), postcardRemovalPointer, 'read-time repair keeps the fence on an unreadable postcard scene')
  assert.equal(files.get(postcardFile), damaged)
}

{
  const occupied = boot()
  const { library, kv, faults } = occupied.device
  assert.ok(await library.saveNewDrawing(saved))
  assert.ok(await library.saveNewDrawing(other))
  const send = mountScreen(occupied, { offer: offerDrawing(occupied, saved) })
  originalMark(await send.load())
  send.unmount()
  const before = kv.get(reefSceneKey)
  faults.setFails = (key) => key === reefSceneKey
  await assert.rejects(library.deleteDrawing(saved.sessionId))
  faults.setFails = undefined
  assert.ok(await library.readDrawing(saved.sessionId), 'a failed hide write leaves the drawing in My drawings')
  assert.equal(kv.get(reefSceneKey), before)

  assert.ok(await library.deleteDrawing(saved.sessionId))
  const [item] = (await library.readRecentlyDeleted()).items
  const replacement = mountScreen(occupied, { offer: offerDrawing(occupied, other) })
  assert.deepEqual(swimmerStrokes(await replacement.load()), other.strokes)
  const withReplacement = kv.get(reefSceneKey)
  replacement.unmount()
  assert.equal(await library.restoreDeletedDrawing(item.key), 'restored')
  assert.ok(await library.readDrawing(saved.sessionId))
  assert.equal(kv.get(reefSceneKey), withReplacement, 'restoring a drawing cannot touch its replacement fish')
  const reopened = mountScreen(boot(nativeEnv(occupied.device)), { width: 1280, height: 800, fontScale: 3 })
  assert.equal(swimmers(await reopened.load()).length, 1)
  assert.deepEqual(swimmerStrokes(reopened.render()), other.strokes, 'the restored drawing stays out of every other place')
  reopened.unmount()
}
title('Delete, Restore and Remove for good reconcile the exact place and preserve its companion, including after a relaunch')

async function sentFish(booted = boot(), drawing = saved) {
  assert.ok(await booted.device.library.saveNewDrawing(drawing))
  const sent = mountScreen(booted, { offer: offerDrawing(booted, drawing) })
  assert.equal(swimmers(await sent.load()).length, 1)
  sent.unmount()
  return booted
}

for (const eraseSentFirst of [false, true]) {
  const recovery = await sentFish(boot(), firstAttempt)
  const { library, kv } = recovery.device
  const previousScene = kv.get(reefSceneKey)!
  const lease = library.openDrawingLease(attemptId, await library.readDrawing(attemptId))
  assert.equal(await recovery.device.lessons.restartSavedLesson(fishLesson, lease, () => true), 'current')
  const sentId = lessonArchiveId(firstAttempt)
  const divergent = { ...firstAttempt, strokes: [shape], updatedAt: '2026-01-01T02:00:00.000Z' }
  const otherId = lessonArchiveId(divergent)
  assert.ok(await library.saveNewDrawing({ ...divergent, sessionId: otherId }))
  // Simulate an older build that deletes both archives without hiding the v2 slot.
  kv.delete(reefSceneKey)
  assert.ok(await library.deleteDrawing(sentId))
  assert.ok(await library.deleteDrawing(otherId))
  kv.set(reefSceneKey, previousScene)
  const items = (await library.readRecentlyDeleted()).items
  const first = items.find(({ session }) => session.sessionId === (eraseSentFirst ? sentId : otherId))!
  assert.equal(await library.permanentlyRemoveDeleted({ kind: 'drawing', item: first }, () => true), 'removed')
  if (eraseSentFirst) {
    assert.deepEqual(JSON.parse(kv.get(reefSceneKey)!).slots, [null, null], 'removing the exact sent archive erases its fish even with a divergent recovery copy')
  } else {
    assert.equal(kv.get(reefSceneKey), previousScene, 'absence of a live archive does not take the fish from its real recovery copy')
    const sent = (await library.readRecentlyDeleted()).items.find(({ session }) => session.sessionId === sentId)!
    assert.equal(await library.permanentlyRemoveDeleted({ kind: 'drawing', item: sent }, () => true), 'removed')
    assert.deepEqual(JSON.parse(kv.get(reefSceneKey)!).slots, [null, null])
  }
}

{
  const recovery = await sentFish()
  const { library, kv } = recovery.device
  assert.ok(await library.saveNewDrawing(other))
  const companion = mountScreen(recovery, { offer: offerDrawing(recovery, other) })
  assert.equal(swimmers(await companion.load()).length, 2)
  companion.unmount()
  assert.ok(await library.deleteDrawing(saved.sessionId))
  assert.ok(await library.deleteDrawing(other.sessionId))
  const hidden = kv.get(reefSceneKey)!
  const items = (await library.readRecentlyDeleted()).items
  kv.delete(reefSceneKey)
  // Both fish now have stale keys, but only one belongs to this removal.
  for (const drawing of [saved, other]) {
    const original = items.find(({ session }) => session.sessionId === drawing.sessionId)!
    assert.equal(await library.restoreDeletedDrawing(original.key), 'restored')
    await editDrawing(recovery, { ...drawing, strokes: [...drawing.strokes, shape] })
    assert.ok(await library.deleteDrawing(drawing.sessionId))
  }
  const editedItem = (await library.readRecentlyDeleted()).items.find(({ session }) => session.sessionId === saved.sessionId)!
  assert.notEqual(editedItem.key, JSON.parse(hidden).slots[0].recoveryKey)
  kv.set(reefSceneKey, hidden)
  const upgraded = boot(nativeEnv(recovery.device))
  assert.equal(await upgraded.device.library.permanentlyRemoveDeleted({ kind: 'drawing', item: editedItem }, () => true), 'removed')
  const after = JSON.parse(kv.get(reefSceneKey)!).slots
  assert.equal(after[0], null, 'Remove for good drops the stale-key snapshot before any reef visit')
  assert.deepEqual(after[1], JSON.parse(hidden).slots[1], 'direct erasure leaves unrelated hidden fish unchanged')
}

for (const competingCopy of [false, true]) {
  const recovery = await sentFish()
  const { library, kv } = recovery.device
  const previousScene = kv.get(reefSceneKey)!
  kv.delete(reefSceneKey)
  const edited = { ...saved, strokes: [...saved.strokes, shape], updatedAt: new Date(Date.parse(saved.updatedAt) + 1000).toISOString() }
  await editDrawing(recovery, edited)
  assert.ok(await library.deleteDrawing(saved.sessionId))
  const [item] = (await library.readRecentlyDeleted()).items
  if (competingCopy) {
    const divergent = { ...saved, strokes: [scribble], updatedAt: new Date(Date.parse(saved.updatedAt) + 2000).toISOString() }
    assert.ok(await library.saveNewDrawing(divergent))
    assert.ok(await library.deleteDrawing(saved.sessionId))
  }
  kv.set(reefSceneKey, previousScene)
  assert.equal(await library.permanentlyRemoveDeleted({ kind: 'drawing', item }, () => true), 'removed')
  if (competingCopy) {
    assert.equal(kv.get(reefSceneKey), previousScene, 'a second recovery copy makes ownership of an unkeyed snapshot uncertain')
  } else {
    assert.deepEqual(JSON.parse(kv.get(reefSceneKey)!).slots, [null, null], 'erase legacy marks when the edited recovery copy is the sole owner')
  }
}
title('Remove for good verifies archive and legacy ownership and erases a stale-key fish without opening the reef')

async function staleFishForRemoval(drawing = saved) {
  const recovery = await sentFish(boot(), drawing)
  const { library, kv } = recovery.device
  assert.ok(await library.deleteDrawing(drawing.sessionId))
  const [original] = (await library.readRecentlyDeleted()).items
  const hidden = kv.get(reefSceneKey)!
  // An older build edits the restored drawing and puts it back without updating the reef.
  kv.delete(reefSceneKey)
  assert.equal(await library.restoreDeletedDrawing(original.key), 'restored')
  await editDrawing(recovery, { ...drawing, strokes: [...drawing.strokes, shape] })
  assert.ok(await library.deleteDrawing(drawing.sessionId))
  const [item] = (await library.readRecentlyDeleted()).items
  assert.notEqual(item.key, original.key)
  return { recovery, item, hidden }
}

function corruptLiveRecord(device: ReturnType<typeof nativeEnv>, drawing: SavedPracticeSession) {
  // A permissive read falls back to the earlier row even though the corrupt primary may still hold the fish's drawing.
  const primary = recordRoot + drawingRecordFileName(drawing.sessionId)
  device.files.set(primary, '{corrupt')
  device.files.delete(primary + '.previous')
  device.kv.set(previousWork.previousWorkSessionKey(drawing.sessionId), JSON.stringify({ ...drawing, createdAt: '2000-01-01T00:00:00.000Z' }))
}

for (const claimant of ['unreadable recovery', 'kept copy', 'pending library', 'live drawing', 'live lesson archive'] as const) {
  const drawing = claimant === 'live lesson archive' ? firstAttempt : saved
  const { recovery, item, hidden } = await staleFishForRemoval(drawing)
  const { library, kv, files } = recovery.device
  const divergent = { ...drawing, strokes: [shape], updatedAt: new Date(Date.parse(drawing.updatedAt) + 2000).toISOString() }
  if (claimant === 'pending library') {
    // This journal holds a scoped upgrade, so targeted removal can continue without inferring absence.
    files.set(replayRoot + 'intents/legacy-upgrade-unknown.json', '!')
  } else if (claimant === 'live lesson archive') {
    assert.ok(await library.saveNewDrawing({ ...divergent, sessionId: lessonArchiveId(divergent) }))
  } else {
    assert.ok(await library.saveNewDrawing(divergent))
    if (claimant !== 'live drawing') {
      assert.ok(await library.deleteDrawing(drawing.sessionId))
      if (claimant === 'unreadable recovery') {
        const unreadable = (await library.readRecentlyDeleted()).items.find(({ key }) => key !== item.key)!
        files.set(replayRoot + 'repair/' + unreadable.key, '{unreadable')
      }
    }
  }
  kv.set(reefSceneKey, hidden)
  const upgraded = boot(nativeEnv(recovery.device))
  assert.equal(await upgraded.device.library.permanentlyRemoveDeleted({ kind: 'drawing', item }, () => true), 'removed')
  // Check the bytes before opening the reef so load-time reconciliation can't mask a wrong purge.
  assert.equal(kv.get(reefSceneKey), hidden, `a stale-key removal preserves the fish (${claimant})`)
}

{
  const recovery = await sentFish()
  const { library, kv } = recovery.device
  const reusedAt = new Date(Date.parse(saved.createdAt) + 1000).toISOString()
  await editDrawing(recovery, { ...saved, createdAt: reusedAt, updatedAt: reusedAt, strokes: [scribble] })
  assert.ok(await library.deleteDrawing(saved.sessionId))
  const [held] = (await library.readRecentlyDeleted()).items
  const hidden = kv.get(reefSceneKey)!
  assert.equal(reefSceneRecord.parseScene(hidden).slots[0]?.recoveryKey, held.key)
  kv.delete(reefSceneKey)
  assert.ok(await library.saveNewDrawing({ ...saved, strokes: [shape] }))
  assert.ok(await library.deleteDrawing(saved.sessionId))
  const target = (await library.readRecentlyDeleted()).items.find(({ key }) => key !== held.key)!
  kv.set(reefSceneKey, hidden)
  assert.equal(await library.permanentlyRemoveDeleted({ kind: 'drawing', item: target }, () => true), 'removed')
  assert.equal(kv.get(reefSceneKey), hidden, 'a key still held by another creation protects the hidden fish')
}

for (const exactSent of [false, true]) {
  const recovery = await sentFish()
  const { library, kv, files } = recovery.device
  const scene = kv.get(reefSceneKey)!
  kv.delete(reefSceneKey)
  if (!exactSent) await editDrawing(recovery, { ...saved, strokes: [...saved.strokes, shape] })
  assert.ok(await library.deleteDrawing(saved.sessionId))
  const [item] = (await library.readRecentlyDeleted()).items
  if (exactSent) {
    assert.ok(await library.saveNewDrawing(other))
    assert.ok(await library.deleteDrawing(other.sessionId))
    const unreadable = (await library.readRecentlyDeleted()).items.find(({ key }) => key !== item.key)!
    files.set(replayRoot + 'repair/' + unreadable.key, '{unreadable')
  } else {
    corruptLiveRecord(recovery.device, saved)
  }
  kv.set(reefSceneKey, scene)
  const upgraded = boot(nativeEnv(recovery.device))
  assert.equal(await upgraded.device.library.permanentlyRemoveDeleted({ kind: 'drawing', item }, () => true), 'removed')
  if (exactSent) {
    assert.deepEqual(JSON.parse(kv.get(reefSceneKey)!).slots, [null, null], 'the exact sent revision can be purged despite an unreadable recovery file')
  } else {
    assert.equal(kv.get(reefSceneKey), scene, 'a corrupt live record leaves ownership of an unkeyed fish uncertain')
  }
}

{
  const { recovery, item, hidden } = await staleFishForRemoval()
  corruptLiveRecord(recovery.device, saved)
  recovery.device.kv.set(reefSceneKey, hidden)
  const upgraded = boot(nativeEnv(recovery.device))
  await assert.doesNotReject(
    async () => assert.equal(await upgraded.device.library.permanentlyRemoveDeleted({ kind: 'drawing', item }, () => true), 'removed'),
    'a corrupt live record does not prevent removal of the recovery file',
  )
  assert.equal(recovery.device.kv.get(reefSceneKey), hidden, 'a corrupt live record keeps the stale-key fish')
}

{
  const archive = { ...firstAttempt, sessionId: lessonArchiveId(firstAttempt) }
  const recovery = await sentFish(boot(), archive)
  const { library, kv } = recovery.device
  const scene = kv.get(reefSceneKey)!
  kv.delete(reefSceneKey)
  await editDrawing(recovery, { ...archive, strokes: [...archive.strokes, shape] })
  assert.ok(await library.deleteDrawing(archive.sessionId))
  const [item] = (await library.readRecentlyDeleted()).items
  assert.ok(await library.saveNewDrawing({ ...firstAttempt, strokes: [scribble] }))
  kv.set(reefSceneKey, scene)
  assert.equal(await library.permanentlyRemoveDeleted({ kind: 'drawing', item }, () => true), 'removed')
  assert.ok(await library.readDrawing(attemptId))
  assert.equal(kv.get(reefSceneKey), scene, 'the active lesson slot can still own an unkeyed archive fish')
}
title('Remove for good keeps fish when the owner is live, unreadable, or held by pending work')

{
  const recovery = await sentFish()
  const { library, kv } = recovery.device
  assert.ok(await library.deleteDrawing(saved.sessionId))
  const [removed] = (await library.readRecentlyDeleted()).items
  const hidden = kv.get(reefSceneKey)!
  kv.delete(reefSceneKey)
  assert.equal(await library.restoreDeletedDrawing(removed.key), 'restored')
  await editDrawing(recovery, { ...saved, strokes: [...saved.strokes, shape] })
  assert.ok(await library.deleteDrawing(saved.sessionId))
  const [deletedAgain] = (await library.readRecentlyDeleted()).items
  assert.notEqual(deletedAgain.key, removed.key)
  kv.set(reefSceneKey, hidden)

  const upgraded = boot(nativeEnv(recovery.device))
  const whileDeleted = mountScreen(upgraded)
  assert.equal(swimmers(await whileDeleted.load()).length, 0)
  const [rebound] = await slots(upgraded)
  assert.equal(rebound?.recoveryKey, removed.key, 'an older build’s edit and re-delete cannot prove ownership')
  assert.deepEqual(rebound?.snapshot, reefSceneRecord.parseScene(hidden).slots[0]?.snapshot, 'uncertain ownership keeps the approved marks hidden')
  whileDeleted.unmount()
  assert.equal(await upgraded.device.library.restoreDeletedDrawing(deletedAgain.key), 'restored')
  const afterRestore = mountScreen(upgraded)
  assert.equal(swimmers(await afterRestore.load()).length, 0, 'restoring an unverified replacement recovery file cannot revive the fish')
  afterRestore.unmount()
}

{
  const recovery = await sentFish()
  const { library, kv, files } = recovery.device
  assert.ok(await library.deleteDrawing(saved.sessionId))
  const [item] = (await library.readRecentlyDeleted()).items
  const hidden = kv.get(reefSceneKey)!
  const path = replayRoot + 'repair/' + item.key
  files.set(path.replace(/\.json$/, '.again.json'), files.get(path)!)
  files.delete(path)
  const upgraded = boot(nativeEnv(recovery.device))
  assert.equal((await upgraded.device.library.readRecentlyDeleted()).items[0].key, item.key.replace(/\.json$/, '.again.json'))
  assert.equal((await slots(upgraded))[0]?.recoveryKey, item.key, 'the alternate recovery file name still holds the same hidden fish')
  assert.equal(kv.get(reefSceneKey), hidden)
}

{
  const recovery = await sentFish()
  const { library, kv } = recovery.device
  assert.ok(await library.deleteDrawing(saved.sessionId))
  const [item] = (await library.readRecentlyDeleted()).items
  const hidden = JSON.parse(kv.get(reefSceneKey)!)
  hidden.slots[1] = hidden.slots[0]
  kv.set(reefSceneKey, JSON.stringify(hidden))
  assert.equal(await library.restoreDeletedDrawing(item.key), 'restored')
  const after = JSON.parse(kv.get(reefSceneKey)!).slots
  assert.equal(after[0].sessionId, saved.sessionId)
  assert.equal(after[1], null, 'the second hidden slot sees the fish already brought back in the first slot')
}

for (const where of ['My drawings', 'Recently Deleted'] as const) {
  const recovery = await sentFish(boot(), firstAttempt)
  const { library, kv } = recovery.device
  assert.ok(await library.deleteDrawing(attemptId))
  const [item] = (await library.readRecentlyDeleted()).items
  const hidden = kv.get(reefSceneKey)!
  kv.delete(reefSceneKey)
  assert.equal(await library.permanentlyRemoveDeleted({ kind: 'drawing', item }, () => true), 'removed')
  for (const [index, stroke] of [shape, scribble].entries()) {
    const drawing = { ...firstAttempt, strokes: [stroke], updatedAt: new Date(Date.parse(firstAttempt.updatedAt) + index).toISOString() }
    const archive = { ...drawing, sessionId: lessonArchiveId(drawing) }
    assert.ok(await library.saveNewDrawing(archive))
    if (where === 'Recently Deleted') assert.ok(await library.deleteDrawing(archive.sessionId))
  }
  kv.set(reefSceneKey, hidden)
  const upgraded = boot(nativeEnv(recovery.device))
  assert.equal((await slots(upgraded))[0]?.recoveryKey, item.key)
  assert.equal(kv.get(reefSceneKey), hidden, `two plausible lesson archives in ${where} leave the slot unchanged`)
}

for (const action of ['restore', 'edited restore', 'purge', 'backup after purge', 'unreadable recovery', 'unreadable drawing', 'corrupt drawing'] as const) {
  const recovery = await sentFish()
  const { library, kv } = recovery.device
  assert.ok(await library.saveNewDrawing(other))
  assert.ok(await recovery.scene.saveReefSlot(1, await slots(recovery), other, model.snapshotForAppearance((await sanitized(other))!), () => true))
  const before = (await slots(recovery))[1]
  const drawingBackup = action === 'backup after purge'
    ? await recovery.device.backupModule('').prepareDrawingBackup({ width: 390, height: 844 }) : undefined
  if (action === 'restore') await editDrawing(recovery, { ...saved, strokes: [scribble] })
  assert.ok(await library.deleteDrawing(saved.sessionId))
  const [item] = (await library.readRecentlyDeleted()).items
  const hidden = kv.get(reefSceneKey)!

  // The older build performs drawing recovery while its reef reader leaves v3 alone.
  kv.delete(reefSceneKey)
  if (action === 'restore' || action === 'edited restore' || action === 'unreadable drawing' || action === 'corrupt drawing') {
    assert.equal(await library.restoreDeletedDrawing(item.key), 'restored')
    if (action === 'edited restore') {
      await editDrawing(recovery, { ...saved, strokes: [shape], updatedAt: new Date(Date.parse(saved.updatedAt) + 1000).toISOString() })
    }
  } else if (action === 'purge' || action === 'backup after purge') {
    assert.equal(await library.permanentlyRemoveDeleted({ kind: 'drawing', item }, () => true), 'removed')
    if (drawingBackup) assert.ok(await recovery.device.backupModule(drawingBackup.json).pickAndRestoreDrawingBackup())
  }
  kv.set(reefSceneKey, hidden)
  const reopened = boot(nativeEnv(recovery.device))
  if (action === 'unreadable recovery') {
    reopened.device.faults.readFails = (uri) => uri === replayRoot + 'repair/' + item.key
  } else if (action === 'unreadable drawing') {
    reopened.device.faults.readFails = (uri) => uri === recordRoot + drawingRecordFileName(saved.sessionId)
  } else if (action === 'corrupt drawing') {
    corruptLiveRecord(recovery.device, saved)
  }
  const screen = mountScreen(reopened)
  const tree = await screen.load()
  if (action === 'restore' || action === 'edited restore' || action === 'backup after purge') {
    assert.ok(await reopened.device.library.readDrawing(saved.sessionId), 'the rollback drawing is available in My drawings')
    assert.equal(swimmers(tree).length, 1, 'rollback cannot revive a fish based only on a matching gallery drawing')
    const retained = reefSceneRecord.parseScene(kv.get(reefSceneKey)!).slots[0]
    assert.equal(retained?.recoveryKey, item.key, 'a matching drawing alone leaves the old reef appearance hidden')
    assert.deepEqual(retained?.snapshot, reefSceneRecord.parseScene(hidden).slots[0]?.snapshot)
  } else if (action === 'purge') {
    assert.equal(swimmers(tree).length, 1)
    // #248, round 8: reconciliation only reads. The place shows empty, the visit writes nothing, and the next save drops it.
    assert.equal((await slots(reopened))[0], null, 'a rollback purge shows the orphaned reef place empty on reopen')
    assert.equal(kv.get(reefSceneKey), hidden, 'and the visit writes nothing')
  } else {
    assert.equal(kv.get(reefSceneKey), hidden, 'an unreadable library or recovery file leaves every reef byte alone')
  }
  assert.deepEqual(reefSceneRecord.parseScene(kv.get(reefSceneKey)!).slots[1], before, 'rollback reconciliation leaves the companion alone')
  screen.unmount()
}
title('Rollback keeps uncertain marks hidden and backup restore cannot revive a fish based on drawing bytes alone')

{
  const recovery = await sentFish()
  const { library, kv } = recovery.device
  const lease = library.openDrawingLease(saved.sessionId, await library.readDrawing(saved.sessionId))
  assert.equal(await library.startOverDrawing(saved, lease, () => true), 'saved')
  const [older] = (await library.readRecentlyDeleted()).items
  const newer = { ...saved, strokes: [shape], updatedAt: new Date(Date.parse(saved.updatedAt) + 1000).toISOString() }
  assert.ok(await library.saveNewDrawing(newer))
  const sent = mountScreen(recovery, { offer: offerDrawing(recovery, newer) })
  assert.deepEqual(swimmerStrokes(await sent.load()), newer.strokes)
  sent.unmount()
  const before = kv.get(reefSceneKey)
  assert.equal(await library.permanentlyRemoveDeleted({ kind: 'drawing', item: older }, () => true), 'removed')
  assert.equal(kv.get(reefSceneKey), before, 'permanent removal of an older version leaves the new fish at the reused ID')
}

{
  const recovery = await sentFish()
  const { library, kv, faults } = recovery.device
  const primary = recordRoot + drawingRecordFileName(saved.sessionId)
  faults.removeFails = (uri) => uri === primary
  await assert.rejects(library.deleteDrawing(saved.sessionId))
  faults.removeFails = undefined
  // Check the raw record before the reef opens, so reconciliation cannot mask an undo that forgot to restore.
  const before = kv.get(reefSceneKey)!
  assert.equal(JSON.parse(before).version, 2, 'undoing the delete makes its fish active again')
  assert.deepEqual((await library.readRecentlyDeleted()).items, [])
  assert.ok(await library.deleteDrawing(saved.sessionId))
  const [item] = (await library.readRecentlyDeleted()).items
  const hidden = kv.get(reefSceneKey)!
  let approved = true
  faults.beforeMutation = (step) => { if (step === 'set ' + reefSceneKey) approved = false }
  assert.equal(await library.permanentlyRemoveDeleted({ kind: 'drawing', item }, () => approved), 'revoked')
  faults.beforeMutation = undefined
  assert.equal(kv.get(reefSceneKey), hidden, 'a revoked unlink puts the hidden fish back')

  const record = JSON.parse(hidden)
  record.slots[1] = JSON.parse(before).slots[0]
  const [hiddenFriend] = reefSceneRecord.parseScene(hidden).slots
  assert.equal(recovery.scene.sameReefSlots([hiddenFriend, null], [{ ...hiddenFriend!, recoveryKey: 'other.json' }, null]), false)
  for (const badKey of ['wrong-suffix', 'x'.repeat(257) + '.json']) {
    const damaged = reefSceneRecord.parseScene(JSON.stringify({
      ...record, slots: [{ ...record.slots[0], recoveryKey: badKey }, record.slots[1]],
    }))
    assert.equal(damaged.slots[0], null)
    assert.deepEqual(damaged.slots[1], reefSceneRecord.parseScene(before).slots[0])
  }
  kv.set(reefSceneKey, JSON.stringify(record))
  assert.ok((await slots(recovery))[1], 'reading a hidden slot beside an active copy keeps the active one')
  assert.equal(await library.restoreDeletedDrawing(item.key), 'restored')
  assert.deepEqual(JSON.parse(kv.get(reefSceneKey)!).slots, [null, record.slots[1]], 'restore never puts the same drawing in both places')
  const expected = await slots(recovery)
  assert.equal(await recovery.scene.saveReefSlot(0, expected, saved, expected[1]!.snapshot!, () => true), false, 'a direct send cannot add a second fish')
}

for (const legacyRecord of [false, true]) {
  const recovery = boot()
  const { library, kv, faults } = recovery.device
  assert.ok(await library.saveNewDrawing(saved))
  const sent = mountScreen(recovery, { offer: offerDrawing(recovery, saved) })
  originalMark(await sent.load())
  sent.unmount()
  const original = kv.get(reefSceneKey)!
  assert.ok(await library.deleteDrawing(saved.sessionId))
  const [item] = (await library.readRecentlyDeleted()).items
  if (legacyRecord) {
    kv.set(reefSceneKey, original)
    assert.equal(await library.permanentlyRemoveDeleted({ kind: 'drawing', item }, () => true), 'removed')
    assert.deepEqual(await slots(recovery), [null, null], 'purge removes a snapshot left by a pre-recovery build')
  } else {
    faults.setFails = (key) => key === reefSceneKey
    await assert.rejects(library.restoreDeletedDrawing(item.key), /injected ENOSPC/)
    faults.setFails = undefined
    // #248, round 8: launch finishes the interrupted Restore but never writes the reef. The place stays hidden, as after an
    // older build's restore, and nothing is written, until the drawing is sent again.
    const before = kv.get(reefSceneKey)
    const reopened = boot(nativeEnv(recovery.device))
    const relaunched = mountScreen(reopened)
    assert.equal(swimmers(await relaunched.load()).length, 0, 'the interrupted restore leaves the place hidden')
    relaunched.unmount()
    assert.ok(await reopened.device.library.readDrawing(saved.sessionId), 'the drawing itself is back in My drawings')
    assert.equal(kv.get(reefSceneKey), before, 'launch and the visit write nothing')
    const resent = mountScreen(reopened, { offer: offerDrawing(reopened, saved) })
    originalMark(await resent.load())
    resent.unmount()
  }
}

for (const style of ['v1', 'v2', 'rollback', 'rollback v1 collision', 'replay', 'held'] as const) {
  const recovery = boot()
  const { library } = recovery.device
  assert.ok(await library.saveNewDrawing(firstAttempt))
  const sent = mountScreen(recovery, { offer: offerDrawing(recovery, firstAttempt) })
  originalMark(await sent.load())
  sent.unmount()
  if (style === 'v1' || style === 'rollback v1 collision') {
    recovery.device.kv.set(reefSceneKey, JSON.stringify({ version: 1, slots: [recovery.scene.reefSource(firstAttempt), null] }))
  }
  assert.ok(await library.deleteDrawing(attemptId))
  const [item] = (await library.readRecentlyDeleted()).items
  assert.ok(await library.saveNewDrawing(nextAttempt))
  if (style === 'held') {
    assert.ok(await library.saveNewDrawing({ ...firstAttempt, sessionId: lessonArchiveId(firstAttempt) }))
  }
  if (style === 'rollback v1 collision') {
    assert.ok(await library.saveNewDrawing({ ...firstAttempt, sessionId: lessonArchiveId(firstAttempt), strokes: [shape] }))
  }
  const hidden = recovery.device.kv.get(reefSceneKey)!
  if (style.startsWith('rollback')) recovery.device.kv.delete(reefSceneKey)
  if (style === 'replay') {
    recovery.device.faults.setFails = (key) => key === reefSceneKey
    await assert.rejects(library.restoreDeletedDrawing(item.key), /injected ENOSPC/)
  } else {
    assert.equal(await library.restoreDeletedDrawing(item.key), 'copied')
  }
  if (style.startsWith('rollback')) recovery.device.kv.set(reefSceneKey, hidden)
  recovery.device.faults.setFails = undefined
  const restarted = boot(nativeEnv(recovery.device))
  const [friend] = await slots(restarted)
  // #248, round 8: launch finishing an interrupted restore ('replay') never writes the reef, so that place stays hidden too.
  const staysHidden = style.startsWith('rollback') || style === 'replay'
  if (staysHidden) assert.equal(friend?.recoveryKey, item.key, 'a copy restored during rollback or finished at launch does not unhide the fish')
  else assert.ok(lessonAttempts.lessonArchiveParts(friend!.sessionId), 'the fish follows an explicit restore out of the lesson slot')
  assert.equal((await library.readDrawing(attemptId))?.strokes[0]?.path, nextAttempt.strokes[0].path)
  const reopened = mountScreen(restarted)
  const scene = await reopened.load()
  if (staysHidden) assert.equal(swimmers(scene).length, 0)
  else originalMark(scene)
  assert.ok(!findControl(reopened.render(), 'Update'))
  reopened.unmount()
}

const busyReef = boot()
const treasure = fixture({ id: 'treasure-chest', level: 'detailed' }, treasureXml)
const fortyFills = Array.from({ length: 40 }, (_, index) => {
  const x = 45 + (index % 8) * 115
  const y = 45 + Math.floor(index / 8) * 170
  // Keep enough points to exercise the cap, with a closed, visible region for each fill.
  const edge = Array.from({ length: 240 }, (_, i) => `L ${(x + i / 4).toFixed(3)} ${(y + (i % 4) / 4).toFixed(3)}`).join(' ')
  return { ...fill, path: `M ${x} ${y} ${edge} L ${x + 60} ${y + 35} L ${x} ${y + 35} Z` }
})
const coloredTreasure = { ...treasure, strokes: fortyFills }
assert.ok(await busyReef.device.library.saveNewDrawing(coloredTreasure))
const treasureSend = mountScreen(busyReef, { offer: offerDrawing(busyReef, coloredTreasure) })
const sentTreasure = await treasureSend.load()
assert.equal(swimmerStrokes(sentTreasure)?.length, 40, 'a large bundled guide and forty fills fit in one fish')
assert.equal((swimmers(sentTreasure)[0].props.appearance as model.ReefAppearance).guideSvg, treasureXml)
const treasureRecord = busyReef.device.kv.get(reefSceneKey)!
assert.ok(!treasureRecord.includes('viewBox'), 'the bundled guide SVG stays out of storage')
const treasureSlot = (await slots(busyReef))[0]!
assert.equal(treasureSlot.snapshot?.guideRef?.drawingId, treasure.source.drawingId)
treasureSend.unmount()

for (const missingId of [true, false]) {
  const record = JSON.parse(treasureRecord)
  if (missingId) record.slots[0].snapshot.guideRef.drawingId = 'tb2-detailed-guide-removed'
  const raw = JSON.stringify(record)
  busyReef.device.kv.set(reefSceneKey, raw)
  const reopen = mountScreen(boot(nativeEnv(busyReef.device)), {
    readGuide: async (line) => missingId ? readLine(line) : fishXml,
  })
  const marksOnly = await reopen.load()
  assert.equal(swimmerStrokes(marksOnly)?.length, fortyFills.length, 'an unknown or changed guide leaves its fish’s marks')
  assert.deepEqual(swimmerStrokes(marksOnly), fortyFills)
  assert.equal(Boolean((swimmers(marksOnly)[0].props.appearance as model.ReefAppearance).guideSvg), false,
    missingId ? 'the unknown guide is hidden' : 'the changed packaged guide is hidden')
  assert.equal(busyReef.device.kv.get(reefSceneKey), raw)
  reopen.unmount()
}
busyReef.device.kv.set(reefSceneKey, treasureRecord)
const tooBig = { ...newDrawing(treasure.source), strokes: [...fortyFills, ...fortyFills] }
assert.ok(await busyReef.device.library.saveNewDrawing(tooBig))
const storedTooBig = (await busyReef.device.library.readDrawing(tooBig.sessionId))!
assert.equal(busyReef.scene.reefSource(storedTooBig).revision, busyReef.scene.reefSource(tooBig).revision, 'the over-cap fixture was saved whole')
const candidateTooBig = await sanitized(storedTooBig)
assert.ok(candidateTooBig, 'the over-cap picture still has visible ink')
assert.throws(() => model.snapshotForAppearance(candidateTooBig), /Reef snapshot is too large/)
const oversized = mountScreen(busyReef, { offer: offerDrawing(busyReef, tooBig) })
const oversizedTree = await oversized.load()
assert.ok(message(oversizedTree, 'This drawing is too big to join the reef.'), 'over-cap art gets an honest explanation: '
  + oversizedTree.map((node) => node.props.children).filter((value): value is string => typeof value === 'string').join(' | '))
assert.equal(busyReef.device.kv.get(reefSceneKey), treasureRecord)
oversized.unmount()

const oversizedRecord = treasureRecord.padEnd(reefSnapshot.maxReefRecordLength + 1, ' ')
busyReef.device.kv.set(reefSceneKey, oversizedRecord)
assert.deepEqual((await busyReef.scene.readReefScene()).slots, [null, null], 'a record bigger than the row cap is rejected')
assert.equal(busyReef.device.kv.get(reefSceneKey), oversizedRecord)

const badSticker = { ...appearance.document.stickers[0], svg: unreviewed.svg }
assert.throws(() => reefSnapshot.readReefSnapshot({
  document: { ...appearance.document, stickers: [badSticker] },
}), /Invalid reef sticker/, 'the reader rejects a stored SVG outside the shape catalog')

for (const badSlot of [0, 1] as const) {
  const brokenSlot = { ...app.scene.reefSource(saved), snapshot: { document: { strokes: 'broken' } } }
  const record = JSON.stringify({ version: 2, slots: badSlot === 0 ? [brokenSlot, treasureSlot] : [treasureSlot, brokenSlot] })
  busyReef.device.kv.set(reefSceneKey, record)
  const partial = mountScreen(busyReef)
  const tree = await partial.load()
  assert.equal(swimmerStrokes(tree)?.length, fortyFills.length, 'one damaged slot does not hide its valid neighbor')
  assert.deepEqual(swimmerStrokes(tree), fortyFills)
  assert.equal(swimmers(tree)[0].props.onRock, badSlot === 0, 'the good fish keeps its seat')
  assert.equal((await slots(busyReef))[badSlot], null)
  assert.equal(busyReef.device.kv.get(reefSceneKey), record, 'a read never repairs the record on disk')
  partial.unmount()
}
title('Bundled guides stay out of the cap, missing guides show marks, and a damaged slot leaves its neighbor untouched')

const cleared = boot()
assert.ok(await cleared.device.library.saveNewDrawing(saved))
const sendBeforeClear = mountScreen(cleared, { offer: offerDrawing(cleared, saved) })
assert.equal(swimmers(await sendBeforeClear.load()).length, 1)
sendBeforeClear.unmount()
const clearKey = cleared.device.kv.get(reefSceneKey)
const backUp = cleared.device.backupModule('')
const backup = await backUp.prepareDrawingBackup({ width: 390, height: 500 })
assert.ok(!backup.json.includes(reefSceneKey) && !Object.hasOwn(JSON.parse(backup.json), 'slots'))
const restore = cleared.device.backupModule(backup.json)
assert.ok(await restore.pickAndRestoreDrawingBackup(), 'ordinary restore works with an occupied reef')
assert.equal(cleared.device.kv.get(reefSceneKey), clearKey, 'ordinary restore leaves the scene record alone')

const envelope = JSON.parse(backup.json)
const forgedScene = { version: 2, slots: [{ ...cleared.scene.reefSource(saved), snapshot: { document: mixed } }, null] }
const forgedReef = cleared.device.backupModule(JSON.stringify({ ...envelope, [reefSceneKey]: forgedScene, ...forgedScene, version: 1 }))
assert.ok(await forgedReef.pickAndRestoreDrawingBackup(), 'an extra reef field is ignored while ordinary drawings restore')
assert.equal(cleared.device.kv.get(reefSceneKey), clearKey, 'a backup cannot introduce a reef snapshot containing photos')
const forgedPhoto = cleared.device.backupModule(JSON.stringify({
  ...envelope, drawings: [{ ...envelope.drawings[0], paperPhoto: { uri: 'https://example.invalid/unapproved.png' } }],
}))
await assert.rejects(forgedPhoto.pickAndRestoreDrawingBackup(), { reason: 'invalid' })
assert.equal((await cleared.device.library.readDrawing(saved.sessionId))?.paperPhoto, undefined)

const capturedSource = deferred()
const releaseSource = deferred()
const readingBeforeClear = mountScreen(cleared, { readDrawing: async (id) => {
  const drawing = await cleared.device.library.readDrawing(id)
  capturedSource.resolve()
  await releaseSource.promise
  return drawing
} })
readingBeforeClear.render()
await withinTurns(capturedSource.promise, 'reopened reef source read')
const staleOffer = offerDrawing(cleared, saved)
const storage = cleared.device.native.previousWorkStorage
await storage.queuePreviousWorkWrite(storage.clearAllSessionsInQueue)
assert.equal(cleared.device.kv.has(reefSceneKey), false, 'Delete all removed the reef key without visiting the reef')
assert.ok(await restore.pickAndRestoreDrawingBackup(), 'the original returns from backup in the same app run')
assert.ok(await cleared.device.library.readDrawing(saved.sessionId))
releaseSource.resolve()
const afterClear = await readingBeforeClear.load()
assert.equal(swimmers(afterClear).length, 0, 'a reopened reef read that crosses Delete all cannot show a restored fish')
assert.ok(findControl(afterClear, 'Draw a fish'))
readingBeforeClear.unmount()

const staleAfterClear = mountScreen(cleared, { offer: staleOffer })
assert.equal(swimmers(await staleAfterClear.load()).length, 0, 'a pre-clear offer cannot add its fish after backup restore')
assert.equal(cleared.device.kv.has(reefSceneKey), false)
staleAfterClear.unmount()
const afterRelaunch = mountScreen(boot(nativeEnv(cleared.device)))
assert.equal(swimmers(await afterRelaunch.load()).length, 0)
afterRelaunch.unmount()
title('Delete all clears the separate record, rejects stale reopened reads and offers, and backup restore brings back only drawings')

{
  const disabled = boot()
  assert.equal(readFlag(undefined), false)
  assert.ok(await disabled.device.library.saveNewDrawing(saved))
  const sent = mountScreen(disabled, { offer: offerDrawing(disabled, saved) })
  originalMark(await sent.load())
  sent.unmount()
  assert.ok(await disabled.device.library.deleteDrawing(saved.sessionId))
  assert.equal(JSON.parse(disabled.device.kv.get(reefSceneKey)!).version, 3)
  const { runLocalClear } = loadHookModule<typeof import('../mobile/src/data/localClear')>('mobile/src/data/localClear.ts', {
    '../../modules/tracebuddy-actions/src/TraceBuddyActions': { nativeFileTransfers: disabled.device.nativeFileTransfers },
    './legacyClearSession': legacyClearSession, './localClearAdmission': localClearAdmission, './nativeStorage': disabled.device.native,
  })
  assert.equal((await runLocalClear('clear')).kind, 'complete')
  assert.equal(disabled.device.kv.has(reefSceneKey), false, 'Clear all removes even a hidden reef when the feature defaults off')
  assert.deepEqual((await disabled.device.library.readRecentlyDeleted()).items, [])
}

{
  const app = boot()
  const { scene, device } = app
  const card = (n: number) => ({ id: '00000000-0000-4000-8000-' + String(n).padStart(12, '0'), checksum: n.toString(16).padStart(64, '0') })
  const read = () => scene.readReefScene()
  const current = () => true
  const keep = async (n: number, slot: 0 | 1) => scene.changeReefPostcard(await read(), slot, { kind: 'keep', postcard: card(n) }, current)
  const move = async (n: number, slot: 0 | 1, kind: 'restore' | 'remove' | 'erase') =>
    scene.changeReefPostcard(await read(), slot, { kind, id: card(n).id }, current)

  const empty = await read()
  device.faults.setFails = (key) => key === reefSceneKey
  await assert.rejects(keep(1, 0), /ENOSPC/)
  assert.equal(device.kv.has(reefSceneKey), false)
  assert.equal(device.files.has(postcardPath(card(1).id)), false, 'only legacy art may be staged before the rollback guard')
  delete device.faults.setFails
  assert.ok(await keep(1, 0))
  assert.equal(device.kv.get(reefSceneKey), postcardScenePointer)
  for (const version of [1, 2, 3]) {
    assert.deepEqual(parse190Version(device.kv.get(reefSceneKey)!, version), { slots: [null, null], unreadable: true, newer: true },
      'the #190, #209 and #214 parsers refuse to replace the postcard pointer')
  }
  assert.equal(device.files.get(postcardPath(card(1).id)), postcardBytes(card(1).id))
  assert.ok(!device.files.get(postcardFile)?.includes(postcardBytes(card(1).id)), 'the metadata has no PNG bytes')
  assert.equal(await scene.changeReefPostcard(empty, 0, { kind: 'keep', postcard: card(3) }, current), false, 'stale destination')
  assert.equal(await keep(1, 1), false, 'retrying an already published request cannot make a duplicate')
  const prior = device.files.get(postcardFile)
  device.faults.writeFails = (path) => path === postcardFile
  await assert.rejects(keep(2, 0), /write failure/)
  assert.equal(device.files.get(postcardFile), prior)
  delete device.faults.writeFails
  assert.ok(await keep(2, 0))
  assert.ok(await keep(3, 1))
  assert.deepEqual((await read()).paper?.recovery, [card(1)])
  assert.ok(await move(1, 1, 'restore'))
  assert.deepEqual((await read()).paper?.postcards, [card(2), card(1)])
  assert.deepEqual((await read()).paper?.recovery, [card(3)])
  assert.equal(await move(1, 0, 'restore'), false)
  assert.ok(await move(2, 0, 'remove'))
  assert.ok(await move(3, 0, 'restore'))
  assert.deepEqual((await read()).paper?.postcards, [card(3), card(1)])
  assert.ok(await move(2, 0, 'erase'))
  assert.equal(device.files.has(postcardPath(card(2).id)), false, 'erasing recovery reclaims its PNG')

  const stage = postcardFile.replace('scene.json', 'scene.pending')
  device.files.set(stage, 'an interrupted stage')
  device.files.set(postcardFolder + 'postcard.pending', 'interrupted image bytes')
  device.files.set(postcardPath(card(9).id), 'a renamed PNG without a committed reference')
  // What interrupted scene writes leave: main's fixed names and this build's own (#248, round 8).
  const token = '0A1B2C3D-4E5F-4A6B-8C7D-9E0F1A2B3C4D'
  device.files.set(postcardFolder + '.staging/postcard.png', 'a staged postcard from main’s writer')
  device.files.set(postcardFolder + 'scene.ready', 'a finished scene from main’s writer')
  device.files.set(postcardFolder + `.staging-${token}/postcard.png`, 'a staged postcard')
  device.files.set(postcardFolder + `scene.${token}.ready`, 'a finished scene')
  // Round 7 (#248): startup never deletes a reef file. What an interrupted write left is listed as leftover files, and only
  // a grown-up's Remove leftover files removes exactly those. Round 8: only names the strict rules recognise; anything else
  // is listed for Clear all.
  const partialDeviceRestore = nativeEnv({ kv: new Map(), files: new Map(device.files) })
  await device.native.sweepExpiredHandoffsInQueue()
  assert.ok(device.files.has(stage) && device.files.has(postcardFolder + 'postcard.pending') && device.files.has(postcardPath(card(9).id)),
    'startup deletes nothing, with the flags off')
  const interrupted = [card(9).id + '.png', '.staging', 'scene.ready', `.staging-${token}`, `scene.${token}.ready`].sort()
  const listed = await device.native.readReefFolderInQueue()
  assert.ok(listed.state === 'readable' && [...listed.leftovers].sort().join() === interrupted.join(), 'they are leftovers')
  assert.ok(listed.state === 'readable' && [...listed.kept].sort().join() === ['postcard.pending', 'scene.pending'].join(),
    'names the rules don’t recognise are left for Clear all')
  assert.ok(await scene.removeReefLeftovers(listed.state === 'readable' ? listed.leftovers : [], current), 'a grown-up removes them')
  assert.ok(![...device.files.keys()].some((uri) => interrupted.some((name) => uri === postcardFolder + name || uri.startsWith(postcardFolder + name + '/'))),
    'exactly those entries are gone, staging folders included')
  assert.ok(device.files.has(stage) && device.files.has(postcardFolder + 'postcard.pending'), 'what the rules don’t recognise stays')
  device.files.delete(stage)
  device.files.delete(postcardFolder + 'postcard.pending')
  assert.ok(device.files.has(postcardFile), 'a verified pointer still owns the published file')
  await partialDeviceRestore.native.sweepExpiredHandoffsInQueue()
  assert.ok(partialDeviceRestore.files.has(postcardFile), 'a restore without a pointer keeps its files until a grown-up removes them')
  const restored = await partialDeviceRestore.native.readReefFolderInQueue()
  assert.ok(restored.state === 'readable' && restored.sources.scene !== null && restored.sources.setting === null
    && !restored.leftovers.includes('scene.json') && !restored.leftovers.includes(card(1).id + '.png') && !restored.kept.includes(card(1).id + '.png'),
    'a picture the restored scene file names is never a leftover, and not left to Clear all either (round 9)')
  const adoptedView = await boot(partialDeviceRestore).scene.readReefScene()
  assert.ok(adoptedView.paper?.recovery.some(({ id }) => id === card(1).id), 'Recently Deleted lists it, for a grown-up to remove or restore')
  assert.ok(restored.state === 'readable' && restored.leftovers.includes(card(9).id + '.png'), 'a picture no source names is a leftover')
  // The actual recovery controls show the selected artwork and require an adult action for the explicit swap.
  assert.ok(await move(3, 0, 'remove'))
  assert.ok(await keep(6, 0))
  const recovery = createHookRuntime()
  const { PostcardRecovery } = loadHookModule<typeof import('../mobile/src/features/reef/PostcardRecovery')>(
    'mobile/src/features/reef/PostcardRecovery.tsx', {
      ...ui, react: recovery.React, 'react/jsx-runtime': jsxRuntime,
      'expo-router': { useFocusEffect: (effect: () => void | (() => void)) => recovery.React.useEffect(effect, [effect]) },
      'react-native': plain, '../../data/localClearAdmission': localClearAdmission, '../../data/reefScene': scene,
      '../../devKit': { reefPaperEnabled: true, reefEnabled: true }, '../../data/paperQuarantine': unquarantined,
      '../../data/drawingLibrary': { readDrawing: device.library.readDrawing },
      './PostcardArtwork': { PostcardArtwork: 'PostcardArtwork' }, './ReefAdultAction': { ReefAdultAction: 'ReefAdultAction' },
    },
  )
  let recoveredCount = -1
  const onCount = (count: number) => { recoveredCount = count }
  const recoveryView = () => nodes(recovery.render(PostcardRecovery, { onCount }))
  recoveryView()
  await settle()
  let recoveryTree = recoveryView()
  assert.equal(recoveredCount, 1)
  assert.equal(recoveryTree.find(({ type }) => type === 'PostcardArtwork')?.props.card.id, card(3).id)
  tap(recoveryTree, 'Restore postcard')
  recoveryTree = recoveryView()
  assert.equal(recoveryTree.some(({ type, props }) => type === 'ReefAdultAction' && props.label === 'Restore postcard'), false,
    'a full reef needs an explicit destination before adult approval')
  assert.deepEqual(recoveryTree.filter(({ type }) => type === 'PostcardArtwork').map(({ props }) => props.card.id),
    [card(3).id, card(6).id, card(1).id], 'choose with the exact two occupied postcards visible')
  tap(recoveryTree, 'First reef place')
  recoveryTree = recoveryView()
  const adult = recoveryTree.find(({ type, props }) => type === 'ReefAdultAction' && props.label === 'Restore postcard')
  assert.ok(adult)
  assert.deepEqual((await read()).paper?.postcards, [card(6), card(1)], 'selecting does not swap')
  ;(adult.props.onConfirm as (current: () => boolean) => void)(current)
  await settle()
  assert.deepEqual((await read()).paper?.postcards, [card(3), card(1)])
  assert.deepEqual((await read()).paper?.recovery, [card(6)])
  recovery.unmount()
  assert.ok(await move(6, 0, 'erase'))

  const relaunch = boot(nativeEnv(device))
  assert.deepEqual((await relaunch.scene.readReefScene()).paper, (await read()).paper)
  for (const [width, height] of [[390, 844], [844, 390], [1280, 1600], [1600, 1280]]) {
    const screen = mountScreen(relaunch, { width, height, fontScale: 2.5, paper: true })
    const tree = await screen.load()
    assert.equal(tree.filter(({ type }) => type === 'PostcardArtwork').length, 2)
    assert.ok(tree.some(({ type }) => type === 'ScrollView'))
    assert.ok(findControl(tree, 'Remove the first postcard'))
    assert.ok(findControl(tree, 'Remove the second postcard'))
    screen.unmount()
  }
  // With paper off the cards keep their places, so a grown-up can still remove each one (#248). PostcardArtwork shows a placeholder.
  const hidden = mountScreen(relaunch)
  const hiddenTree = await hidden.load()
  assert.equal(hiddenTree.filter(({ type }) => type === 'PostcardArtwork').length, 2)
  assert.ok(findControl(hiddenTree, 'Remove the first postcard') && findControl(hiddenTree, 'Remove the second postcard'), 'paper off keeps per-postcard removal')
  hidden.unmount()

  assert.ok(await device.library.saveNewDrawing(saved))
  const pendingSwap = mountScreen(app, { paper: true, offer: offerDrawing(app, saved) })
  const swapTree = await pendingSwap.load()
  const swapFirst = findControl(swapTree, 'Swap the first postcard')
  assert.ok(swapFirst, 'screen drawings need the adult action before replacing a postcard')
  ;(swapFirst.props.onConfirm as (isCurrent?: () => boolean) => void)()
  const stillAtSwap = findControl(await pendingSwap.load(), 'Swap the first postcard')
  assert.ok(stillAtSwap, 'without adult authority a postcard swap cannot leave the choice screen')
  ;(stillAtSwap.props.onConfirm as (isCurrent: () => boolean) => void)(current)
  device.setAppState('background')
  device.setAppState('active')
  await pendingSwap.load()
  assert.equal((await read()).paper?.postcards[0]?.id, card(3).id, 'the adult swap approval cannot survive losing the foreground')
  // The same foreground journey must work when the grown-up actually confirms.
  const freshSwap = findControl(await pendingSwap.load(), 'Swap the first postcard')
  assert.ok(freshSwap)
  ;(freshSwap.props.onConfirm as (isCurrent: () => boolean) => void)(current)
  assert.equal(swimmers(await pendingSwap.load()).length, 1)
  assert.deepEqual((await read()).paper?.recovery, [card(3)])
  pendingSwap.unmount()
  assert.ok(await move(3, 0, 'restore'))
  const stored = await read()
  const vector = model.snapshotForAppearance((await sanitized(saved))!)
  assert.equal(await scene.saveReefSlot(0, stored.slots, saved, vector, current, stored.slots, stored.paper), false, 'ordinary swap cannot evict standalone art')
  assert.ok(await scene.saveReefSlot(0, stored.slots, saved, vector, current, stored.slots, stored.paper, true))
  assert.deepEqual((await read()).paper?.recovery, [card(3)])
  assert.ok(await move(3, 0, 'restore'))
  assert.ok(await device.library.readDrawing(saved.sessionId), 'swapping a gallery fish leaves its source alone')

  assert.ok(await scene.changeReefPostcard(await read(), 0, { kind: 'keep', postcard: card(4), source: scene.reefSource(saved) }, current))
  assert.equal((await read()).slots[0]?.postcard?.id, card(4).id)
  assert.ok(await device.library.deleteDrawing(saved.sessionId))
  assert.ok((await read()).slots[0]?.recoveryKey, 'a gallery derivative hides with its source')
  const [deleted] = (await device.library.readRecentlyDeleted()).items
  assert.ok(deleted)
  assert.equal(await device.library.restoreDeletedDrawing(deleted.key), 'restored')
  assert.equal((await read()).slots[0]?.postcard?.id, card(4).id)

  const beforeChecksum = await read()
  const oldSlot = beforeChecksum.slots[0]!
  const changedPostcard = { ...oldSlot, postcard: { ...card(4), checksum: 'f'.repeat(64) } }
  assert.equal(scene.sameReefSlots(beforeChecksum.slots, [changedPostcard, null]), false, 'same id with a changed checksum is a stale result')

  const backup = device.backupModule('')
  const readsBeforeBackup = device.photoReads.length
  const prepared = await backup.prepareDrawingBackup({ width: 1000, height: 1000 })
  assert.ok(device.photoReads.slice(readsBeforeBackup).every(({ uri }) => !uri.startsWith(postcardFolder)),
    'drawing backup does not read any postcard file')
  assert.ok(!prepared.json.includes(card(4).id) && !prepared.json.includes(card(3).id)
    && !prepared.json.includes(postcardBytes(card(4).id)) && !prepared.json.includes(postcardFolder))
  const oldReview = scene.reefSource(saved)
  const backupSource = boot()
  const revised = { ...saved, updatedAt: new Date(Date.parse(saved.updatedAt) + 3000).toISOString(), strokes: [shape] }
  assert.ok(await backupSource.device.library.saveNewDrawing(revised))
  const laterBackup = await backupSource.device.backupModule('').prepareDrawingBackup({ width: 1000, height: 1000 })
  const beforeRestore = device.files.get(postcardFile)
  assert.ok(await device.backupModule(laterBackup.json).pickAndRestoreDrawingBackup())
  const afterBackup = await device.library.readDrawing(saved.sessionId)
  assert.deepEqual(afterBackup?.strokes.map(({ path }) => path), revised.strokes.map(({ path }) => path))
  assert.equal(afterBackup?.updatedAt, revised.updatedAt)
  assert.equal(await scene.changeReefPostcard(await read(), 0, { kind: 'keep', postcard: card(7), source: oldReview }, current), false,
    'a later backup version revokes the result reviewed from the earlier revision even when the scene itself stayed unchanged')
  assert.equal(device.files.get(postcardFile), beforeRestore)
  assert.equal(device.files.has(postcardPath(card(7).id)), false)
  for (const mode of ['clear', 'delete'] as const) {
    const cleared = boot(nativeEnv({ kv: new Map(device.kv), files: new Map(device.files) }))
    const { runLocalClear } = loadHookModule<typeof import('../mobile/src/data/localClear')>('mobile/src/data/localClear.ts', {
      '../../modules/tracebuddy-actions/src/TraceBuddyActions': { nativeFileTransfers: cleared.device.nativeFileTransfers },
      './legacyClearSession': legacyClearSession, './localClearAdmission': localClearAdmission, './nativeStorage': cleared.device.native,
    })
    const stale = await cleared.scene.readReefScene()
    assert.equal(await cleared.device.native.writePendingRestoreReceipt({
      scope: 'drawing backups', receipt: { title: 'Restore paused', detail: 'Try the same backup again.' },
    }), true)
    const epoch = replayRoot + 'staging/restore-receipt/epoch.txt'
    assert.ok(cleared.device.files.has(epoch))
    const storage = cleared.device.native.previousWorkStorage
    if (mode === 'clear') assert.equal((await runLocalClear('clear')).kind, 'complete')
    else await storage.queuePreviousWorkWrite(storage.clearAllSessionsInQueue)
    assert.equal(cleared.device.kv.has(reefSceneKey), false)
    assert.equal([...cleared.device.files.keys()].some((path) => path.startsWith(postcardFolder)), false,
      'flag-off erasure removes the scene and both active and recovered PNGs')
    assert.equal(cleared.device.files.has(epoch), false, 'Clear all still erases the restore receipt epoch')
    assert.equal(cleared.device.kv.has(storageKeys.pendingRestoreReceiptKey), false)
    assert.equal(await cleared.scene.changeReefPostcard(stale, 0, { kind: 'keep', postcard: card(5) }, current), false)
  }
  title('Postcard transactions preserve both homes, reject stale writes and keep postcard bytes out of drawing backups and cleared installs')
}

{
  const app = boot()
  const { scene, device } = app
  const live = { id: '11111111-0000-4000-8000-000000000001', checksum: '1'.repeat(64) }
  const recovered = { id: '11111111-0000-4000-8000-000000000002', checksum: '2'.repeat(64) }
  const linked = { id: '11111111-0000-4000-8000-000000000003', checksum: '3'.repeat(64) }
  const current = () => true
  async function keep(card: typeof live, slot: 0 | 1, source?: typeof saved) {
    return scene.changeReefPostcard(await scene.readReefScene(), slot, { kind: 'keep', postcard: card, source: source && scene.reefSource(source) }, current)
  }
  assert.ok(await device.library.saveNewDrawing(saved))
  const fromDrawing = mountScreen(app, { offer: offerDrawing(app, saved) })
  originalMark(await fromDrawing.load())
  fromDrawing.unmount()
  assert.ok(await keep(recovered, 1))
  assert.ok(await keep(live, 1))
  const paperBefore = (await scene.readReefScene()).paper
  const pngsBefore = [live, recovered].map(({ id }) => device.files.get(postcardPath(id)))
  const edited = { ...saved, updatedAt: new Date(Date.parse(saved.updatedAt) + 1000).toISOString(), strokes: [shape] }
  await editDrawing(app, edited)
  const sceneBeforeVisit = device.files.get(postcardFile)
  const writesBeforeVisit = device.nativeWrites.length
  const visited = mountScreen(app, { paper: true })
  const visitedTree = await visited.load()
  assert.ok(findControl(visitedTree, 'Update'), 'a reef visit notes the updated drawing')
  const noticed = await scene.readReefScene()
  assert.equal(noticed.slots[0]?.noticed, scene.reefSource(edited).revision, 'the notice is held for this run')
  assert.deepEqual(noticed.paper, paperBefore, 'a notice preserves active and recovered references')
  // #248, round 8: a visit never writes the scene. The notice is held in memory until the next reef save.
  assert.equal(device.files.get(postcardFile), sceneBeforeVisit, 'the visit leaves the scene file as it was')
  assert.equal(device.nativeWrites.length, writesBeforeVisit, 'and begins no scene write')
  assert.deepEqual([live, recovered].map(({ id }) => device.files.get(postcardPath(id))), pngsBefore,
    'a notice leaves both separate PNGs byte-identical')
  visited.unmount()

  const valid = device.files.get(postcardFile)!
  const damaged = JSON.parse(valid)
  damaged.slots[0].revision = 'bad-revision'
  const bad = JSON.stringify(damaged, null, 2)
  device.files.set(postcardFile, bad)
  const parsed = reefSceneRecord.parseScene(bad)
  assert.equal(parsed.damaged, true, 'a semantically damaged v5 record retains the wipe refusal')
  assert.equal(parsed.newer, undefined, 'a damaged record isn’t called newer (#248)')
  const snapshot = noticed.slots[0]!.snapshot!
  assert.equal(await scene.saveReefSlot(0, [null, null], edited, snapshot, current), false, 'a direct send refuses damaged postcard data')
  const blocked = mountScreen(app, { paper: true, offer: offerDrawing(app, edited) })
  const tree = await blocked.load()
  // #248, round 8 (P3): a torn or damaged v5 gets the kept classification and Clear all guidance, never Try again.
  assert.ok(message(tree, 'The reef record can’t be read') && !findControl(tree, 'Try again') && findControl(tree, 'Go back'))
  assert.ok(message(tree, 'This version of TraceBuddy keeps it as it is. Clear all local work in Grown-ups removes it.'))
  for (const label of ['Send to the reef', 'Draw a fish', 'Draw a friend', 'Add a paper drawing', 'Swap the swimmer']) {
    assert.equal(findControl(tree, label), undefined, 'unreadable reef must not offer places: ' + label)
  }
  assert.equal(device.files.get(postcardFile), bad)
  assert.deepEqual([live, recovered].map(({ id }) => device.files.get(postcardPath(id))), pngsBefore)
  blocked.unmount()
  device.files.set(postcardFile, valid)
  device.files.delete(postcardPath(live.id))
  assert.equal(await device.library.deleteDrawing(edited.sessionId), true, 'deleting a drawing with no link to the missing postcard still works')
  const withoutPNG = await scene.readReefScene()
  assert.deepEqual(withoutPNG.paper, paperBefore, 'the delete preserves active and recovered references even with a missing PNG')
  assert.equal(device.files.get(postcardPath(recovered.id)), pngsBefore[1])
  const open = mountScreen(app, { paper: true })
  const missingCard = (await open.load()).find(({ type }) => type === 'PostcardArtwork')
  assert.deepEqual(missingCard?.props.card, live, 'the Reef still mounts the card with the missing file')
  open.unmount()
  const display = createHookRuntime()
  const { PostcardArtwork } = loadHookModule<typeof import('../mobile/src/features/reef/PostcardArtwork')>(
    'mobile/src/features/reef/PostcardArtwork.tsx', {
      './usePostcardPixels': postcardPixels(display.React, true, unquarantined, {
        async readPostcardURL(id: string) {
          const path = postcardPath(id)
          if (!device.files.has(path)) throw new Error('The PNG is missing')
          return path
        },
      }),
      ...ui, react: display.React, 'react/jsx-runtime': jsxRuntime, 'react-native': plain,
      'expo-image': { Image: 'Image' },
    },
  )
  const painted = () => nodes(display.render(PostcardArtwork, { card: live, side: 112 }))
  painted()
  await settle()
  assert.ok(message(painted(), 'This postcard couldn’t open.'), 'a missing file reports an error on its own card')
  assert.ok(!painted().some(({ type }) => type === 'Image'))
  display.unmount()
  const [deletedEdited] = (await device.library.readRecentlyDeleted()).items
  assert.equal(await device.library.restoreDeletedDrawing(deletedEdited.key), 'restored')
  device.files.set(postcardPath(live.id), pngsBefore[0]!)

  assert.ok(await device.library.saveNewDrawing(firstAttempt))
  assert.ok(await keep(linked, 0, firstAttempt))
  assert.ok(await device.library.deleteDrawing(attemptId))
  const [item] = (await device.library.readRecentlyDeleted()).items
  assert.ok(await device.library.saveNewDrawing(nextAttempt))
  assert.equal(await device.library.restoreDeletedDrawing(item.key), 'copied')
  // Read the raw scene: the normal reconciliation would otherwise mask a dropped postcard.
  const restored = reefSceneRecord.parseScene(device.files.get(postcardFile)!).slots[0]
  assert.notEqual(restored?.sessionId, firstAttempt.sessionId)
  assert.deepEqual(restored?.postcard, linked, 'a restore to a different gallery ID keeps its postcard and checksum')
  assert.equal(device.files.get(postcardPath(linked.id)), postcardBytes(linked.id))

  assert.ok(restored)
  assert.ok(await device.library.deleteDrawing(restored.sessionId))
  const [again] = (await device.library.readRecentlyDeleted()).items
  const hidden = device.files.get(postcardFile)
  let approved = true
  device.faults.beforeMutation = (step) => { if (step === 'published ' + postcardFile) approved = false }
  assert.equal(await device.library.permanentlyRemoveDeleted({ kind: 'drawing', item: again }, () => approved), 'revoked')
  device.faults.beforeMutation = undefined
  assert.equal(device.files.get(postcardFile), hidden, 'undo of a revoked purge restores its prior postcard reference')
  assert.equal(device.files.get(postcardPath(linked.id)), postcardBytes(linked.id), 'a tentative purge cannot collect a file needed by undo')
  assert.equal(await device.library.permanentlyRemoveDeleted({ kind: 'drawing', item: again }, current), 'removed')
  // Round 7 (#248): removing the drawing for good never deletes its postcard. It goes to Recently Deleted, and only Remove
  // postcard for good deletes the file.
  assert.equal(device.files.get(postcardPath(linked.id)), postcardBytes(linked.id), 'a finished purge keeps the postcard file')
  const purged = await scene.readReefScene()
  assert.deepEqual(purged.paper?.recovery[0], linked, 'its postcard is in Recently Deleted')
  assert.ok(await scene.changeReefPostcard(purged, 0, { kind: 'erase', id: linked.id }, current))
  assert.equal(device.files.has(postcardPath(linked.id)), false, 'Remove postcard for good deletes it')
  title('Reef visits preserve postcard files, malformed scenes refuse sends, and copied gallery restores keep their postcard')
}

{
  const app = nativeEnv()
  const runtime = createHookRuntime()
  const approval = await import('../shared/approvalItem.ts')
  const { ReefAdultAction } = loadHookModule<typeof import('../mobile/src/features/reef/ReefAdultAction')>(
    'mobile/src/features/reef/ReefAdultAction.tsx', {
      ...ui, react: runtime.React, 'react/jsx-runtime': jsxRuntime,
      'expo-router': { useFocusEffect: (effect: () => void | (() => void)) => runtime.React.useEffect(effect, [effect]) },
      'react-native': { ...plain, AppState: app.appState, AccessibilityInfo: { announceForAccessibility: () => undefined } },
      '../../../../shared/approvalItem': approval,
      '../../data/localClearAdmission': localClearAdmission, '../../ui/icons': { LockIcon: 'LockIcon' },
      './paperReviewModel': await import('../mobile/src/features/reef/paperReviewModel.ts'),
      './PaperHold': { PaperHold: 'PaperHold' },
    },
  )
  const approvals: (() => boolean)[] = []
  const onConfirm = (current: () => boolean) => approvals.push(current)
  const view = () => nodes(runtime.render(ReefAdultAction, { label: 'Restore postcard', detail: 'Bring it back', onConfirm }))
  function activate(kind: 'tap' | 'accessibility') {
    const button = findControl(view(), 'Restore postcard')
    assert.ok(button)
    ;(button.props.onGesture as (gesture: unknown) => void)({ kind })
  }
  activate('tap')
  assert.ok(findControl(view(), 'Restore postcard'), 'an ordinary tap cannot open the adult check')
  activate('accessibility')
  function answer(right: boolean) {
    const tree = view()
    const question = tree.find(({ props }) => String(props.accessibilityLabel).includes(' plus '))
    assert.ok(question)
    const math = String(question.props.accessibilityLabel).match(/(\d+) plus (\d+)/)!
    const total = Number(math[1]) + Number(math[2])
    const choice = tree.find(({ props }) => /^\d+$/.test(String(props.label)) && (Number(props.label) === total) === right)
    assert.ok(choice)
    tap(tree, String(choice.props.label))
    // Round 10 (#248): a quick second tap on the same answer does nothing.
    if (right) tap(tree, String(choice.props.label))
  }
  answer(false)
  assert.equal(approvals.length, 0)
  answer(true)
  assert.equal(approvals.length, 1, 'a double-tapped right answer approves once')
  assert.equal(approvals[0](), true)
  app.setAppState('background')
  app.setAppState('active')
  assert.equal(approvals[0](), false, 'a recovery approval is revoked across background and return')
  runtime.unmount()
  title('Recovery requires a grown-up answer in VoiceOver and drops approval on interruption')
}

{
  // These modules are the exact merge-base readers. Native CutoutChecks runs the
  // same revision's Swift reader against bytes written by the new file writer.
  const base = 'scripts/fixtures/app-15ca9e72/'
  const oldPostcard = loadHookModule<typeof reefPostcardRecord>(base + 'reefPostcardRecord.ts.txt', {})
  const oldRecord = loadHookModule<typeof reefSceneRecord>(base + 'reefSceneRecord.ts.txt', {
    '../../practiceStorageModel': practiceStorageModel, './lessonAttempts': lessonAttempts,
    './libraryReplay': libraryReplay, './reefPostcardRecord': oldPostcard, './reefSnapshot': reefSnapshot,
  })
  const { createReefScenePersistence: oldPersistence } = loadHookModule<{ createReefScenePersistence: (
    settings: Parameters<typeof createReefScenePersistence>[0], key: string,
    file: Pick<Parameters<typeof createReefScenePersistence>[2], 'read' | 'write'> & { sweep(): Promise<void> }
  ) => ReturnType<typeof createReefScenePersistence> }>(
    base + 'reefScenePersistence.ts.txt', { './reefPostcardRecord': oldPostcard, './reefSceneRecord': oldRecord },
  )
  const active = { id: 'AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA', checksum: 'a'.repeat(64) }
  const removed = { id: 'BBBBBBBB-BBBB-BBBB-BBBB-BBBBBBBBBBBB', checksum: 'b'.repeat(64) }
  const opaque = (id: string) => postcardFolder + id + '.cutout.png'
  for (const paper of [
    { postcards: [active, null], recovery: [] },
    { postcards: [null, null], recovery: [removed] },
    { postcards: [active, null], recovery: [removed] },
  ]) {
    const previous = nativeEnv({
      kv: new Map([[reefSceneKey, postcardScenePointer]]),
      files: new Map([
        [postcardFile, JSON.stringify({ version: 5, slots: [null, null], paper })],
        ...(paper.postcards[0] ? [[opaque(active.id), 'active cutout pixels']] as const : []),
        ...(paper.recovery.length ? [[opaque(removed.id), 'recovered cutout pixels']] as const : []),
      ]),
    }, (settings, key, file) => oldPersistence(settings, key, {
      ...file,
      // The pre-cutout bridge returns the raw file. CutoutChecks.swift runs its actual native read and sweep.
      read: async () => (await file.existing?.()) ?? '',
      sweep: async () => {},
    }))
    const { library, native, files } = previous
    const before = await native.readLocalSetting(reefSceneKey)
    assert.deepEqual(oldRecord.parseScene(before).paper, paper, 'main reads the cutout references without a new kind')
    assert.ok(!files.has(postcardPath(active.id)) && !files.has(postcardPath(removed.id)), 'main has no postcard PNG for either reference')

    assert.ok(await library.saveNewDrawing(saved))
    assert.ok(await library.saveNewDrawing(other))
    assert.ok(await library.deleteDrawing(saved.sessionId))
    const removedDrawing = (await library.readRecentlyDeleted()).items.find(({ session }) => session.sessionId === saved.sessionId)!
    assert.equal(await library.restoreDeletedDrawing(removedDrawing.key), 'restored')
    const lease = library.openDrawingLease(other.sessionId, await library.readDrawing(other.sessionId))
    assert.equal(await library.startOverDrawing(other, lease, () => true), 'saved')
    const startedOver = (await library.readRecentlyDeleted()).items.find(({ session }) => session.sessionId === other.sessionId)!
    assert.equal(await library.permanentlyRemoveDeleted({ kind: 'drawing', item: startedOver }, () => true), 'removed')
    assert.ok(await library.readDrawing(saved.sessionId))
    assert.equal(await library.readDrawing(other.sessionId), null)
    assert.deepEqual((await library.readRecentlyDeleted()).items, [])
    await native.sweepExpiredHandoffsInQueue()
    assert.deepEqual(oldRecord.parseScene(await native.readLocalSetting(reefSceneKey)).paper, paper)
    if (paper.postcards[0]) assert.equal(files.get(opaque(active.id)), 'active cutout pixels')
    if (paper.recovery.length) assert.equal(files.get(opaque(removed.id)), 'recovered cutout pixels')
  }
  title('the merge-base reader can Delete, Start over, Restore, and Remove for good with active and recovered cutouts')
}

// Paper containment (#248): removal with paper off, the compiled quarantine list, and an older build over this build's data.
{
  const quarantine = paperQuarantine
  type Art = typeof quarantine.quarantinedPaperArt
  type Card = reefPostcardRecord.ReefPostcard
  const v1: Art = [{ kind: 'postcard', version: 1 }]
  const card = (n: number): Card => ({ id: '22222222-0000-4000-8000-' + String(n).padStart(12, '0'), checksum: n.toString(16).padStart(64, '0') })
  const current = () => true
  // The compiled policy. A quarantine release changes this line on purpose (docs/PAPER_PRIVACY_CHECK.md, Quarantine).
  assert.deepEqual(quarantine.quarantinedPaperArt, [], 'a build ships with an empty quarantine list')
  assert.equal(quarantine.postcardBlocked(card(1), true),
    quarantine.quarantinedPaperArt.some(({ kind, version }) => kind === 'postcard' && version === 1), 'the default list is the compiled one')
  // Quarantine behaviour, with explicit lists.
  assert.equal(quarantine.postcardBlocked(card(1), true, []), false, 'paper on, nothing quarantined: the postcard shows')
  assert.equal(quarantine.postcardBlocked(card(1), false, []), true, 'paper off never shows a postcard')
  assert.equal(quarantine.postcardBlocked(card(1), true, v1), true, 'a quarantined version is blocked even with paper on')
  assert.equal(quarantine.postcardBlocked(card(1), true, [{ kind: 'postcard', version: 2 }]), false, 'another version is not')

  const releasedCutout = { ...card(1), kind: 'cutout' as const }
  const cutoutQuarantine: Art = [{ kind: 'cutout', version: 1 }]
  assert.equal(quarantine.postcardBlocked(releasedCutout, true, v1), false, 'a still postcard quarantine does not block a cutout')
  assert.equal(quarantine.postcardBlocked(releasedCutout, true, cutoutQuarantine), true, 'a cutout can be quarantined separately')
  assert.equal(quarantine.postcardBlocked(card(1), true, cutoutQuarantine), false, 'a cutout quarantine does not block a still postcard')

  /** The real PostcardArtwork over a native reader that records every file it is asked for. */
  function artwork(paperEnabled: boolean, list: Art = []) {
    const display = createHookRuntime()
    const reads: string[] = []
    const { PostcardArtwork } = loadHookModule<typeof import('../mobile/src/features/reef/PostcardArtwork')>(
      'mobile/src/features/reef/PostcardArtwork.tsx', {
        ...ui, react: display.React, 'react/jsx-runtime': jsxRuntime, 'react-native': plain, 'expo-image': { Image: 'Image' },
        './usePostcardPixels': postcardPixels(display.React, paperEnabled,
          { postcardBlocked: (shown: Card, enabled: boolean) => quarantine.postcardBlocked(shown, enabled, list) }, {
            async readPostcardURL(id: string) { reads.push(id); return postcardPath(id) },
            async readCutoutURL(id: string) { reads.push(id); return postcardFolder + id + '.cutout.png' },
          }),
      },
    )
    async function paint(props: Record<string, unknown>) {
      const draw = () => nodes(display.render(PostcardArtwork as (props: unknown) => Node, props))
      draw()
      await settle()
      return draw()
    }
    return { paint, reads, unmount: () => display.unmount() }
  }
  const placeholder = (tree: Node[]) => tree.some(({ props }) => props.accessibilityLabel === 'A paper drawing')
    && !tree.some(({ type }) => type === 'Image')
  async function checkPlaceholders(tree: Node[], paperEnabled: boolean, list: Art = []) {
    const art = artwork(paperEnabled, list)
    const shown = tree.filter(({ type }) => type === 'PostcardArtwork')
    for (const { props } of shown) assert.ok(placeholder(await art.paint(props)), 'a blocked postcard shows the placeholder')
    assert.deepEqual(art.reads, [], 'a blocked postcard file is never even opened')
    art.unmount()
    return shown.map(({ props }) => props.card as Card)
  }
  /** The real Recently Deleted postcard section. */
  /** The real Recently Deleted postcard section. `reload` is the parent reloading (its revision changes). */
  function recovery(booted: Pick<ReturnType<typeof boot>, 'device' | 'scene'>, paperEnabled: boolean, list: Art = [],
    file = 'mobile/src/features/reef/PostcardRecovery.tsx', reefOn = true, traceBuddy2 = true) {
    const runtime = createHookRuntime()
    const { PostcardRecovery } = loadHookModule<typeof import('../mobile/src/features/reef/PostcardRecovery')>(file, {
      ...ui, react: runtime.React, 'react/jsx-runtime': jsxRuntime,
      'expo-router': { useFocusEffect: (effect: () => void | (() => void)) => runtime.React.useEffect(effect, [effect]) },
      'react-native': plain, '../../data/localClearAdmission': localClearAdmission, '../../data/reefScene': booted.scene,
      '../../devKit': { reefPaperEnabled: reefOn && paperEnabled, reefEnabled: reefOn, traceBuddy2Enabled: traceBuddy2 },
      '../../data/paperQuarantine': { postcardBlocked: (shown: Card, enabled: boolean) => quarantine.postcardBlocked(shown, enabled, list) },
      '../../data/drawingLibrary': { readDrawing: booted.device.library.readDrawing },
      './PostcardArtwork': { PostcardArtwork: 'PostcardArtwork' }, './ReefAdultAction': { ReefAdultAction: 'ReefAdultAction' },
    })
    let count = -1
    let revision = 0
    const onCount = (next: number) => { count = next }
    const view = () => nodes(runtime.render(PostcardRecovery as (props: unknown) => Node, { onCount, revision }))
    const load = async () => { view(); await settle(); return view() }
    return { view, load, count: () => count, reload() { revision += 1; return load() }, unmount: () => runtime.unmount() }
  }
  const adultActions = (tree: Node[], label: string) => tree.filter(({ type, props }) => type === 'ReefAdultAction' && props.label === label)
  /**
   * Round 7 (#248): what the reef folder holds, read only. 'leftovers' when an entry no source names is there that the strict
   * name rules recognise; round 8: 'unlisted' when the only such entries are ones left to Clear all.
   */
  const folderState = async (booted: Pick<ReturnType<typeof boot>, 'device'>) => {
    const found = await booted.device.native.readReefFolderInQueue()
    return found.state !== 'readable' ? found.state : found.leftovers.length ? 'leftovers' as const
      : found.kept.length ? 'unlisted' as const : 'clean' as const
  }
  const confirm = (control: Node | undefined) => {
    assert.ok(control, 'missing grown-up action')
    ;(control.props.onConfirm as (isCurrent: () => boolean) => void)(current)
  }

  {
    const app = boot()
    const { scene, device } = app
    const keep = async (shown: Card, slot: 0 | 1, source?: SavedPracticeSession) =>
      scene.changeReefPostcard(await scene.readReefScene(), slot, { kind: 'keep', postcard: shown, source: source && scene.reefSource(source) }, current)
    assert.ok(await device.library.saveNewDrawing(saved), 'setup: save')
    assert.ok(await device.library.saveNewDrawing(other), 'setup: save')
    assert.ok(await keep(card(1), 0), 'setup: keep')
    assert.ok(await keep(card(2), 1, saved), 'setup: keep')

    const off = mountScreen(app)
    let tree = await off.load()
    assert.deepEqual(await checkPlaceholders(tree, false), [card(1), card(2)], 'with paper off both postcards keep their places as placeholders')
    assert.equal(findControl(tree, 'Add a paper drawing'), undefined, 'paper entry stays off')
    assert.ok(findControl(tree, 'Remove the second postcard'), 'a postcard made from a drawing can be removed with paper off')
    confirm(findControl(tree, 'Remove the first postcard'))
    await off.load()
    tree = await off.load()
    assert.deepEqual((await scene.readReefScene()).paper, { postcards: [null, null], recovery: [card(1)] },
      'with paper off a grown-up removes one postcard to Recently Deleted')
    assert.equal(device.files.get(postcardPath(card(1).id)), postcardBytes(card(1).id))
    confirm(findControl(tree, 'Remove the second postcard'))
    await off.load()
    assert.equal((await scene.readReefScene()).slots[1], null)
    // Round 7 (#248): a drawing's postcard goes to Recently Deleted too. Only Remove postcard for good deletes its file.
    assert.deepEqual((await scene.readReefScene()).paper?.recovery, [card(2), card(1)], 'the removed postcard of a drawing goes to Recently Deleted')
    assert.equal(device.files.get(postcardPath(card(2).id)), postcardBytes(card(2).id), 'and its file stays')
    assert.ok(await device.library.readDrawing(saved.sessionId), 'its drawing stays in My drawings')
    off.unmount()

    const play = mountScreen(app, { offer: offerDrawing(app, other) })
    assert.equal(swimmers(await play.load()).length, 1, 'screen play keeps working with paper off')
    play.unmount()
    assert.equal((await scene.readReefScene()).slots[0]?.sessionId, other.sessionId)

    // Fill both places with postcards, as a paper-on build could have, then offer a screen drawing with paper off.
    const fresh = boot()
    assert.ok(await fresh.device.library.saveNewDrawing(other), 'setup: save')
    for (const [slot, n] of [[0, 3], [1, 4]] as const) {
      assert.ok(await fresh.scene.changeReefPostcard(await fresh.scene.readReefScene(), slot, { kind: 'keep', postcard: card(n) }, current), 'setup: keep')
    }
    const swap = mountScreen(fresh, { offer: offerDrawing(fresh, other) })
    const swapTree = await swap.load()
    confirm(findControl(swapTree, 'Swap the first postcard'))
    assert.equal(swimmers(await swap.load()).length, 1, 'with paper off a grown-up can still swap a postcard for a screen fish')
    swap.unmount()
    assert.deepEqual((await fresh.scene.readReefScene()).paper, { postcards: [null, card(4)], recovery: [card(3)] })

    const deleted = recovery(app, false)
    let list = await deleted.load()
    assert.equal(deleted.count(), 2)
    assert.deepEqual(list.filter(({ type }) => type === 'PostcardArtwork').map(({ props }) => props.card), [card(2), card(1)])
    assert.equal(findControl(list, 'Restore postcard'), undefined, 'with paper off a postcard can’t come back into view')
    for (const n of [2, 1]) {
      const [erase] = adultActions(list, 'Remove postcard for good')
      confirm(erase)
      await deleted.load()
      list = await deleted.load()
      assert.equal(device.files.has(postcardPath(card(n).id)), false, 'Remove postcard for good deletes its file')
    }
    assert.deepEqual((await scene.readReefScene()).paper?.recovery, [], 'with paper off a grown-up removes a postcard for good')
    deleted.unmount()
    title('With paper off each postcard shows as a placeholder, a grown-up can remove it, and screen play keeps working')
  }

  // A device restore brings back the pointer and the files. The first launch, offline, already blocks quarantined postcards.
  const writer = boot()
  {
    const { scene, device } = writer
    assert.ok(await device.library.saveNewDrawing(saved), 'setup: save')
    const sent = mountScreen(writer, { offer: offerDrawing(writer, saved) })
    originalMark(await sent.load())
    sent.unmount()
    for (const n of [5, 6]) assert.ok(await scene.changeReefPostcard(await scene.readReefScene(), 1, { kind: 'keep', postcard: card(n) }, current), 'setup: keep')
    assert.deepEqual((await scene.readReefScene()).paper, { postcards: [null, card(6)], recovery: [card(5)] })
  }
  const restored = boot(nativeEnv({ kv: new Map(writer.device.kv), files: new Map(writer.device.files) }))
  {
    const { scene, device } = restored
    await device.native.sweepExpiredHandoffsInQueue()
    assert.equal(device.kv.get(reefSceneKey), postcardScenePointer, 'the restored pointer is present')
    assert.ok([5, 6].every((n) => device.files.get(postcardPath(card(n).id)) === postcardBytes(card(n).id)), 'and so are both PNGs')
    assert.ok(![...device.kv.values(), ...device.files.values()].some((value) => value.includes('quarantine')), 'nothing about quarantine is saved')

    const control = artwork(true)
    assert.ok(!placeholder(await control.paint({ card: card(6), side: 200 })), 'the control shows the picture')
    assert.deepEqual(control.reads, [card(6).id], 'the control: an empty list opens the postcard')
    control.unmount()

    const visit = mountScreen(restored, { paper: true })
    const tree = await visit.load()
    assert.deepEqual(await checkPlaceholders(tree, true, v1), [card(6)], 'a quarantined postcard is blocked before its first display')
    assert.equal(swimmers(tree).length, 1, 'the screen fish still swims')
    confirm(findControl(tree, 'Remove the second postcard'))
    await visit.load()
    visit.unmount()
    assert.deepEqual((await scene.readReefScene()).paper, { postcards: [null, null], recovery: [card(6), card(5)] },
      'a grown-up can remove a quarantined postcard')

    const deleted = recovery(restored, true, v1)
    const list = await deleted.load()
    assert.deepEqual(await checkPlaceholders(list, true, v1), [card(6), card(5)], 'Recently Deleted shows quarantined postcards as placeholders')
    assert.equal(findControl(list, 'Restore postcard'), undefined, 'a quarantined postcard can’t be restored into view')
    confirm(adultActions(list, 'Remove postcard for good')[0])
    await deleted.load()
    deleted.unmount()
    assert.deepEqual((await scene.readReefScene()).paper?.recovery, [card(5)])
    assert.equal(device.files.has(postcardPath(card(6).id)), false, 'a quarantined postcard is removed for good')

    assert.ok(await device.library.saveNewDrawing(other), 'setup: save')
    const play = mountScreen(restored, { paper: true, offer: offerDrawing(restored, other) })
    assert.equal(swimmers(await play.load()).length, 2, 'screen play keeps working under quarantine')
    play.unmount()
    title('A compiled quarantine blocks a restored postcard before its first display, offline, and removal still works')
  }

  // A postcard made from a drawing that is now in Recently Deleted can still be removed on its own (#250 review).
  {
    const app = boot()
    const { scene, device } = app
    assert.ok(await device.library.saveNewDrawing(saved), 'setup: save')
    assert.ok(await scene.changeReefPostcard(await scene.readReefScene(), 0,
      { kind: 'keep', postcard: card(7), source: scene.reefSource(saved) }, current), 'setup: keep')
    assert.ok(await device.library.deleteDrawing(saved.sessionId), 'setup: delete the source')
    const before = (await scene.readReefScene()).slots[0]
    assert.ok(before?.recoveryKey && before.postcard?.id === card(7).id, 'the postcard is hidden with its drawing')
    const reef = mountScreen(app, { paper: true })
    assert.equal((await reef.load()).filter(({ type }) => type === 'PostcardArtwork').length, 0, 'the reef hides it')
    reef.unmount()
    const noticed = (await scene.readReefScene()).slots[0]

    const deleted = recovery(app, true)
    const list = await deleted.load()
    const shown = list.filter(({ type }) => type === 'PostcardArtwork')
    assert.deepEqual(shown.map(({ props }) => [props.card, props.hidden]), [[card(7), true]], 'Recently Deleted lists it, always hidden')
    const art = artwork(true)
    assert.ok(placeholder(await art.paint(shown[0].props)), 'with paper on, a hidden postcard is still only a placeholder')
    assert.deepEqual(art.reads, [], 'and its file is never opened')
    art.unmount()
    assert.equal(findControl(list, 'Restore postcard'), undefined, 'it can’t be restored without its drawing')
    assert.ok(deleted.count() >= 1, 'Recently Deleted counts it')
    confirm(adultActions(list, 'Remove postcard for good')[0])
    await deleted.load()
    await deleted.load()
    deleted.unmount()
    const after = (await scene.readReefScene()).slots[0]
    assert.equal(after?.postcard, undefined, 'only the postcard goes')
    assert.deepEqual({ ...after, postcard: undefined }, { ...noticed, postcard: undefined }, 'the drawing’s reef place and recovery stay as they were')
    assert.equal(device.files.has(postcardPath(card(7).id)), false, 'its PNG is gone')
    const [item] = (await device.library.readRecentlyDeleted()).items
    assert.equal(item?.session.sessionId, saved.sessionId, 'the drawing is still in Recently Deleted')
    assert.equal(await device.library.restoreDeletedDrawing(item.key), 'restored', 'and can come back')
    const back = mountScreen(app, { paper: true })
    assert.equal((await back.load()).filter(({ type }) => type === 'PostcardArtwork').length, 0, 'without the removed postcard')
    back.unmount()
    title('A postcard whose drawing is in Recently Deleted can be removed for good on its own, as a placeholder')
  }

  // Round 7 (#248). Remove postcard for good deletes exactly its own files, and nothing deletes on its own: what a failed or
  // interrupted deletion leaves is a leftover, and only a grown-up's Remove leftover files removes it.
  {
    const app = boot()
    const { scene, device } = app
    for (const n of [8, 9]) {
      assert.ok(await scene.changeReefPostcard(await scene.readReefScene(), 0, { kind: 'keep', postcard: card(n) }, current), 'setup: keep')
      assert.ok(await scene.changeReefPostcard(await scene.readReefScene(), 0, { kind: 'remove', id: card(n).id }, current), 'setup: remove')
    }
    const sidecar = (n: number) => postcardFolder + card(n).id + '.cutout.png'
    for (const n of [8, 9]) device.files.set(sidecar(n), 'cutout')
    const deleted = recovery(app, true)
    let list = await deleted.load()
    assert.equal(adultActions(list, 'Remove leftover files').length, 0, 'no leftovers while the scene names every file')
    const removeCard = (n: number) => confirm(adultActions(list, 'Remove postcard for good')[list.filter(({ type }) => type === 'PostcardArtwork')
      .findIndex(({ props }) => props.card.id === card(n).id)])

    // A clean removal: the scene stops naming it, then exactly its picture and sidecar go, and nothing else.
    device.nativeRemovals.length = 0
    const unrelated = postcardFolder + 'notes.png'
    device.files.set(unrelated, 'a leftover that isn’t this postcard’s')
    removeCard(9)
    await deleted.load()
    assert.ok(device.files.has(unrelated), 'another leftover stays for Remove leftover files')
    device.files.delete(unrelated)
    list = await deleted.load()
    assert.ok(!device.files.has(postcardPath(card(9).id)) && !device.files.has(sidecar(9)), 'its picture and sidecar are gone')
    assert.deepEqual(device.nativeRemovals.map(({ names }) => [...names].sort()), [[card(9).id + '.cutout.png', card(9).id + '.png'].sort()],
      'native was asked to remove exactly its own files')
    assert.equal(device.nativeRemovals[0].record, device.files.get(postcardFile), 'against the scene that no longer names it')
    assert.ok(device.files.has(postcardPath(card(8).id)) && device.files.has(sidecar(8)), 'the other postcard’s files stay')

    // A failed deletion: the file stays as a leftover. Nothing says it will try again, and nothing does.
    device.faults.removeFails = (uri) => uri === postcardPath(card(8).id)
    removeCard(8)
    await deleted.load()
    list = await deleted.load()
    assert.deepEqual((await scene.readReefScene()).paper?.recovery, [], 'the record no longer names it')
    assert.ok(device.files.has(postcardPath(card(8).id)), 'the injected failure left the PNG')
    assert.ok(!message(list, 'Removing…') && !message(list, 'A postcard is still on this device. TraceBuddy will try again.')
      && !findControl(list, 'Try again'), 'no retry loop and no Try again for a deletion')
    assert.ok(list.some(({ props }) => typeof props.children === 'string' && /pictures? from the reef (?:is|are) still on this device/.test(props.children)),
      'Recently Deleted counts it as a leftover')
    device.faults.removeFails = undefined
    const before = new Map(device.files)
    await device.native.sweepExpiredHandoffsInQueue()
    const relaunched = boot(nativeEnv({ kv: new Map(device.kv), files: new Map(device.files) }))
    await relaunched.device.native.sweepExpiredHandoffsInQueue()
    const reef = mountScreen(relaunched)
    await reef.load()
    reef.unmount()
    const visit = recovery(relaunched, true)
    await visit.load()
    visit.unmount()
    assert.equal(await relaunched.scene.hasStoredPostcards(), 'pictures', 'the backup note shows for the leftover')
    assert.deepEqual([...relaunched.device.files.keys()].sort(), [...before.keys()].sort(), 'launching and visiting delete nothing')
    assert.deepEqual([...device.files.keys()].sort(), [...before.keys()].sort())

    // Remove leftover files removes exactly the entries it listed, behind the grown-up hold. Round 8 (#248): a PNG counts as a
    // picture and anything else as a file, and only names the strict rules recognise are listed for removal. The rest get
    // Clear all guidance.
    const stagingToken = '5A6B7C8D-9E0F-4A1B-8C2D-3E4F5A6B7C8D'
    device.files.set(postcardFolder + `.staging-${stagingToken}/postcard.png`, 'an interrupted write’s staging folder')
    device.files.set(postcardFolder + card(8).id + '.png.tmp', 'a temporary file')
    device.files.set(postcardFolder + 'notes.png', 'a file that matches no postcard name')
    list = await deleted.reload()
    assert.ok(message(list, '2 pictures and 1 other file from the reef are still on this device. Remove them?'), 'the picture, its sidecar and the staging folder')
    assert.ok(message(list, '1 picture and 1 other file from the reef are still on this device. Only Clear all local work in Grown-ups removes them.'),
      'two names no rule recognises are left to Clear all, counted as a picture and a file')
    assert.equal(adultActions(list, 'Remove leftover files')[0]?.props.detail, 'These files will be gone from TraceBuddy.')
    device.files.set(postcardPath(card(9).id), 'a picture that arrives after the list was shown')
    confirm(adultActions(list, 'Remove leftover files')[0])
    await deleted.load()
    list = await deleted.load()
    assert.ok(device.files.has(postcardPath(card(8).id)) && device.files.has(postcardPath(card(9).id)), 'a list that changed removes nothing')
    assert.ok(message(list, '3 pictures and 1 other file from the reef are still on this device. Remove them?'), 'and is shown again')
    confirm(adultActions(list, 'Remove leftover files')[0])
    await deleted.load()
    list = await deleted.load()
    assert.deepEqual([...device.files.keys()].filter((uri) => uri.startsWith(postcardFolder)).sort(),
      [postcardFile, postcardFolder + card(8).id + '.png.tmp', postcardFolder + 'notes.png'].sort(), 'only the scene and the unrecognised names are left')
    assert.equal(adultActions(list, 'Remove leftover files').length, 0, 'and the removal line goes')
    assert.ok(message(list, '1 picture and 1 other file from the reef are still on this device. Only Clear all local work in Grown-ups removes them.'))
    assert.equal(await scene.hasStoredPostcards(), 'files', 'the backup note says reef files')
    device.files.delete(postcardFolder + card(8).id + '.png.tmp')
    device.files.delete(postcardFolder + 'notes.png')
    assert.equal(await scene.hasStoredPostcards(), false, 'so does the backup note')
    deleted.unmount()
    title('Remove postcard for good deletes exactly its own files; anything left is a leftover only a grown-up removes')
  }

  {
    const app = boot()
    const { device } = app
    const first = { ...card(91), kind: 'cutout' as const }
    const second = { ...card(92), kind: 'cutout' as const }
    const orphan = card(93)
    const ownFiles = (ref: Card) => [ref.id + '.cutout.png', ref.id + '.cutout-kind']
    const [displaced, kept, leftovers] = [first, second, orphan].map(ownFiles)
    const record = reefSceneRecord.serializeReefScene([null, null], { postcards: [null, null], recovery: [first, second] }, true)
    device.files.set(postcardFile, record)
    for (const ref of [first, second, orphan]) {
      const [png, marker] = ownFiles(ref)
      device.files.set(postcardFolder + png, 'approved cutout PNG')
      device.files.set(postcardFolder + marker, ref.checksum)
    }
    // The restored scene has no pointer. Launch and adoption of its cutouts must both be read-only.
    const originally = [...device.files]
    await device.native.sweepExpiredHandoffsInQueue()
    const deleted = recovery(app, true)
    let list = await deleted.load()
    assert.deepEqual([...device.files], originally, 'launch and Recently Deleted leave the scene, sidecars and stray markers alone')
    assert.deepEqual((await app.scene.readReefScene()).paper?.recovery, [first, second], 'dormant adoption retains the art kind')
    const found = await device.native.readReefFolderInQueue()
    assert.deepEqual(found.state === 'readable' && [...found.leftovers].sort(), [...leftovers].sort(), 'both orphan files are listed')
    const tiles = list.filter(({ type }) => type === 'PostcardArtwork')
    const art = artwork(true)
    const labels = []
    for (const { props } of tiles) {
      const shown = await art.paint(props)
      labels.push(shown.find(({ props }) => props.accessibilityRole === 'image')?.props.accessibilityLabel)
    }
    assert.deepEqual(labels, ['Paper drawing cutout 1', 'Paper drawing cutout 2'])
    assert.deepEqual(art.reads, [], 'the cutout flag blocks opening those images')
    art.unmount()
    assert.equal(findControl(list, 'Restore postcard'), undefined)
    confirm(adultActions(list, 'Remove postcard for good')[0])
    await settle()
    list = await deleted.load()
    assert.deepEqual((await app.scene.readReefScene()).paper?.recovery, [second], 'the write carries forward the other cutout')
    assert.deepEqual(device.nativeRemovals.at(-1)?.names.sort(), [...displaced].sort(), 'the exact grown-up action names both owned files')
    for (const name of displaced) assert.ok(!device.files.has(postcardFolder + name))
    for (const name of [...kept, ...leftovers]) assert.ok(device.files.has(postcardFolder + name))
    confirm(adultActions(list, 'Remove leftover files')[0])
    await settle()
    for (const name of leftovers) assert.ok(!device.files.has(postcardFolder + name))
    for (const name of kept) assert.ok(device.files.has(postcardFolder + name))
    deleted.unmount()
    title('Flag-off cutouts have distinct labels; only named files go with either grown-up removal')
  }

  // Records from before #261 left out the picture when its outline was hidden. The drawing that made one puts it back.
  {
    const app = boot()
    const colored = { ...saved, sessionId: 'colored-fish', strokes: [fill], guideHidden: true }
    assert.ok(await app.device.library.saveNewDrawing(colored), 'setup: save')
    const { guideRef, ...older } = model.snapshotForAppearance((await sanitized(colored))!)
    assert.ok(guideRef && await app.scene.saveReefSlot(0, [null, null], colored, older, current), 'setup: an older record')
    const screen = mountScreen(app)
    const tree = await screen.load()
    const [fish] = (tree.find((node) => node.type === 'LivingReef')!.props as Reef).residents
    assert.equal(fish.appearance?.guideSvg, fishXml, 'the fish is whole again')
    assert.ok(!tree.some((node) => /^Update/.test(String(node.props.label ?? node.props.children))), 'without a question')
    screen.unmount()

    // Moving Guide strength shows a hidden outline again. The marks are the same, so there is nothing to ask.
    const traced = { ...colored, sessionId: 'traced-fish', strokes: [dot, scribble] }
    assert.ok(await app.device.library.saveNewDrawing(traced), 'setup: save')
    const penOnly = model.snapshotForAppearance((await sanitized(traced))!)
    const { slots: before } = await app.scene.readReefScene()
    assert.ok(await app.scene.saveReefSlot(1, before, traced, penOnly, current), 'setup: a pen drawing sent with its outline hidden')
    for (const drawing of [colored, traced]) await editDrawing(app, withGuideOpacity(drawing, 0.6))
    const stored = await app.scene.readReefScene()
    for (const offer of [undefined, offerDrawing(app, withGuideOpacity(colored, 0.6)), offerDrawing(app, withGuideOpacity(traced, 0.6))]) {
      const visit = mountScreen(app, { offer })
      const seen = await visit.load()
      const looks = (seen.find((node) => node.type === 'LivingReef')!.props as Reef).residents.map(({ appearance }) => appearance)
      assert.deepEqual(looks.map((look) => [look?.guideSvg, look?.pictureId]), [[fishXml, colored.source.drawingId], [undefined, undefined]], 'each keeps its paper')
      assert.ok(!findControl(seen, 'Update'), 'without a question')
      visit.unmount()
    }
    assert.deepEqual(await app.scene.readReefScene(), stored, 'and nothing is written')

    // New marks are still a change, and the approved ones stay until the child says so.
    await editDrawing(app, { ...colored, strokes: [fill, shape] })
    const asked = mountScreen(app)
    const question = await asked.load()
    assert.ok(findControl(question, 'Update'))
    assert.deepEqual(swimmerStrokes(question), [fill])
    const wholeFish = (tree: Node[]) => (tree.find((node) => node.type === 'LivingReef')!.props as Reef).residents[0].appearance?.guideSvg
    assert.equal(wholeFish(question), fishXml, 'whole while they decide')
    tap(question, 'Keep the old one')
    await settle()
    asked.unmount()
    const later = mountScreen(boot(nativeEnv(app.device)))
    const decided = await later.load()
    assert.ok(!findControl(decided, 'Update'))
    assert.deepEqual([swimmerStrokes(decided), wholeFish(decided)], [[fill], fishXml], 'and after keeping the old one and opening the app again')
    later.unmount()
    title('An older fish colored with Fill is whole again on the next visit, and Guide strength never asks to update a fish')
  }

  // A cutout approved on the paper screen swims in like a sent drawing, once, and one that won't open is read out (#261).
  {
    const app = boot()
    const { scene, device } = app
    const [home, joins] = [{ ...card(93), kind: 'cutout' as const }, { ...card(94), kind: 'cutout' as const }]
    // Native writes these beside a cutout's scene entry (#132).
    for (const { id, checksum } of [home, joins]) {
      device.files.set(postcardFolder + id + '.cutout.png', 'cutout pixels')
      device.files.set(postcardFolder + id + '.cutout-kind', checksum)
    }
    assert.ok(await scene.changeReefPostcard(await scene.readReefScene(), 0, { kind: 'keep', postcard: home }, current), 'setup: keep')
    assert.ok(await device.library.saveNewDrawing(other), 'setup: save')
    const screen = mountScreen(app, { paper: true, cutout: true })
    const living = (tree: Node[]) => tree.find((node) => node.type === 'LivingReef')!.props as Reef & { onCutoutFailed(id: string): void }
    const entrances = (tree: Node[]) => living(tree).residents.map(({ kind, slot, entrance }) => [kind, slot, entrance])
    assert.deepEqual(entrances(await screen.load()), [['cutout', 0, false]], 'a cutout that was here before just swims')
    screen.focus(false)
    assert.ok(await scene.changeReefPostcard(await scene.readReefScene(), 1, { kind: 'keep', postcard: joins }, current), 'setup: approve')
    newCard.announceNewCard(joins.id)
    screen.focus(true)
    let tree = await screen.load()
    assert.deepEqual(entrances(tree), [['cutout', 0, false], ['cutout', 1, true]], 'the new one arrives')
    const stills = (nodes: Node[]) => nodes.filter((node) => node.type === 'PostcardArtwork').map((node) => (node.props.card as { id: string }).id)
    assert.deepEqual(stills(tree), [])
    living(tree).onCutoutFailed(joins.id)
    tree = screen.render()
    assert.deepEqual(living(tree).residents.map(({ slot }) => slot), [0])
    assert.deepEqual(stills(tree), [joins.id], 'its place says so where VoiceOver can read it')
    screen.focus(false)
    screen.focus(true)
    assert.deepEqual(entrances(await screen.load()), [['cutout', 0, false], ['cutout', 1, false]], 'the next visit tries again, without another arrival')
    screen.unmount()
    // The paper screen can also open from a saved drawing, before the reef has been seen.
    newCard.announceNewCard(home.id)
    const first = mountScreen(app, { paper: true, cutout: true })
    assert.deepEqual(entrances(await first.load()), [['cutout', 0, true], ['cutout', 1, false]], 'a cutout arrives on the first visit too')
    first.unmount()
    title('A newly approved cutout arrives once, and one that won’t open is shown where VoiceOver reads it')
  }

  // Removing a postcard right after sending a screen fish works on the first try (#252).
  {
    const app = boot()
    const { scene, device } = app
    assert.ok(await scene.changeReefPostcard(await scene.readReefScene(), 1, { kind: 'keep', postcard: card(10) }, current), 'setup: keep')
    assert.ok(await device.library.saveNewDrawing(other), 'setup: save')
    const sent = mountScreen(app, { offer: offerDrawing(app, other) })
    let tree = await sent.load()
    assert.equal(swimmers(tree).length, 1, 'the screen fish joins')
    confirm(findControl(tree, 'Remove the second postcard'))
    await sent.load()
    tree = await sent.load()
    sent.unmount()
    assert.ok(!message(tree, 'The reef changed or couldn’t save. Try again.'), 'no stale-scene error')
    assert.deepEqual((await scene.readReefScene()).paper, { postcards: [null, null], recovery: [card(10)] }, 'the first try removes it')
    assert.equal((await scene.readReefScene()).slots[0]?.sessionId, other.sessionId, 'the screen fish stays')
    title('Removing a postcard right after a send uses the scene just saved')
  }

  // Round 7 (#248). A device restore that brings back the reef folder without its pointer keeps every file. Main deleted the
  // folder at launch. Round 9 (Codex P2-2): the restored scene file's postcards are listed one by one in Recently Deleted, in
  // a production build with both flags off, and Remove postcard for good adopts the record inside the grown-up's action (I1).
  {
    const { scene, device } = boot()
    assert.ok(await scene.changeReefPostcard(await scene.readReefScene(), 0, { kind: 'keep', postcard: card(12) }, current), 'setup: keep')
    assert.ok(await scene.changeReefPostcard(await scene.readReefScene(), 1, { kind: 'keep', postcard: card(14) }, current), 'setup: keep')
    const reefOnly = new Map([...device.files].filter(([uri]) => uri.startsWith(postcardFolder)))
    assert.ok(reefOnly.has(postcardPath(card(12).id)), 'setup: the PNG is in the reef folder')
    const restored = boot(nativeEnv({ kv: new Map(), files: reefOnly }))
    await restored.device.native.sweepExpiredHandoffsInQueue()
    assert.ok(restored.device.files.has(postcardPath(card(12).id)) && restored.device.files.has(postcardFile), 'launch deletes nothing')
    assert.equal(await restored.scene.hasStoredPostcards(), 'pictures', 'the backup note shows')
    const sceneBytes = restored.device.files.get(postcardFile)
    // Production: EXPO_PUBLIC_REEF=0 and EXPO_PUBLIC_REEF_PAPER=0.
    const deleted = recovery(restored, false, [], undefined, false)
    let list = await deleted.load()
    const shown = list.filter(({ type }) => type === 'PostcardArtwork').map(({ props }) => (props.card as Card).id).sort()
    assert.deepEqual(shown, [card(12).id, card(14).id].sort(), 'Recently Deleted lists each restored postcard')
    assert.equal(adultActions(list, 'Remove postcard for good').length, 2, 'each with Remove postcard for good')
    assert.ok(!list.some(({ props }) => typeof props.children === 'string' && /Only Clear all local work/.test(props.children)), 'and no Clear all line')
    assert.equal(adultActions(list, 'Remove leftover files').length, 0, 'it is never a leftover')
    assert.equal(findControl(list, 'Restore postcard'), undefined, 'with paper off it can only be removed')
    assert.deepEqual(restored.device.nativeWrites, [], 'the visit writes nothing')
    assert.equal(restored.device.files.get(postcardFile), sceneBytes)
    confirm(adultActions(list, 'Remove postcard for good').find((control) =>
      list.indexOf(control) > list.findIndex(({ type, props }) => type === 'PostcardArtwork' && (props.card as Card).id === card(12).id)))
    await deleted.load()
    list = await deleted.load()
    assert.equal(restored.device.files.has(postcardPath(card(12).id)), false, 'a grown-up removes that one for good')
    assert.ok(restored.device.files.has(postcardPath(card(14).id)), 'and only that one')
    assert.ok(!message(list, 'The reef changed or couldn’t save. Try again.'), 'it reports success')
    const after = await restored.device.native.readReefFolderInQueue()
    assert.ok(after.state === 'readable' && after.keep.join() === card(14).id && !after.keep.includes(card(12).id), 'no source names it any more')
    assert.deepEqual(list.filter(({ type }) => type === 'PostcardArtwork').map(({ props }) => (props.card as Card).id), [card(14).id],
      'the other stays listed')
    confirm(adultActions(list, 'Remove postcard for good')[0])
    await deleted.load()
    await deleted.load()
    assert.equal(restored.device.files.has(postcardPath(card(14).id)), false)
    assert.equal(await restored.scene.hasStoredPostcards(), false, 'nothing of the reef is left')
    deleted.unmount()
    title('A restore without a pointer lists each postcard in Recently Deleted, flags off, for a grown-up to remove for good')
  }

  // Round 10 (#248, Codex P2-2): a postcard any source names is listed and removable whichever of its files are there: its
  // picture, its sidecar, both or neither, named inline in the setting, by a scene file without a pointer, or behind the
  // pointer. Removal drops the name from every source and deletes whichever owned files exist. Production flags (reef and
  // paper off). Each Remove postcard for good is confirmed twice, as a quick double tap does: one removal, no error.
  {
    const C = card(90)
    const sidecarOf = (id: string) => postcardFolder + id + '.cutout.png'
    const record = JSON.stringify({ version: 5, slots: [null, null], paper: { postcards: [null, null], recovery: [C] } })
    const subsets = { 'picture only': [true, false], 'sidecar only': [false, true], both: [true, true], neither: [false, false] } as const
    let runs = 0
    for (const source of ['inline', 'file', 'pointer'] as const) {
      for (const [subset, [png, side]] of Object.entries(subsets)) {
        const label = `${source}, ${subset}`
        const files = new Map<string, string>()
        if (source !== 'inline') files.set(postcardFile, record)
        if (png) files.set(postcardPath(C.id), postcardBytes(C.id))
        if (side) files.set(sidecarOf(C.id), 'cutout')
        const kv = new Map<string, string>(source === 'inline' ? [[reefSceneKey, record]] : source === 'pointer' ? [[reefSceneKey, postcardScenePointer]] : [])
        const app = boot(nativeEnv({ kv, files }))
        const deleted = recovery(app, false, [], undefined, false)
        let list = await deleted.load()
        assert.deepEqual(list.filter(({ type }) => type === 'PostcardArtwork').map(({ props }) => (props.card as Card).id), [C.id], `${label}: it is listed`)
        assert.equal(adultActions(list, 'Remove postcard for good').length, 1, `${label}: with Remove postcard for good`)
        assert.equal(adultActions(list, 'Remove leftover files').length, 0, `${label}: none of its files is a leftover`)
        assert.ok(!list.some(({ props }) => typeof props.children === 'string' && /Clear all local work/.test(props.children)), `${label}: no Clear all line`)
        const remove = adultActions(list, 'Remove postcard for good')[0]
        confirm(remove)
        confirm(remove)
        await deleted.load()
        list = await deleted.load()
        assert.ok(!message(list, 'The reef changed or couldn’t save. Try again.'), `${label}: it reports success, once`)
        assert.ok(![postcardPath(C.id), sidecarOf(C.id)].some((uri) => app.device.files.has(uri)), `${label}: every file it had is gone`)
        assert.ok(app.device.nativeRemovals.length <= 1, `${label}: one removal`)
        const folder = await app.device.native.readReefFolderInQueue()
        assert.ok(folder.state === 'readable' && !folder.keep.includes(C.id) && !folder.leftovers.length && !folder.kept.length,
          `${label}: no source names it, and nothing is left over`)
        assert.ok(!list.some(({ type }) => type === 'PostcardArtwork'), `${label}: it is no longer listed`)
        deleted.unmount()
        runs += 1
      }
    }
    assert.equal(runs, 12)
    title('A postcard any source names is listed and removed whichever of its files are there, and a double confirm removes once')
  }

  // Round 10 (#248, Codex P2-3): a quick second confirm while a change runs does nothing, for Remove leftover files and Restore.
  {
    const { scene, device } = boot()
    assert.ok(await scene.changeReefPostcard(await scene.readReefScene(), 0, { kind: 'keep', postcard: card(91) }, current), 'setup: keep')
    assert.ok(await scene.changeReefPostcard(await scene.readReefScene(), 0, { kind: 'remove', id: card(91).id }, current), 'setup: to Recently Deleted')
    device.files.set(postcardPath(card(92).id), postcardBytes(card(92).id))
    const deleted = recovery({ scene, device }, true)
    let list = await deleted.load()
    const leftovers = adultActions(list, 'Remove leftover files')[0]
    confirm(leftovers)
    confirm(leftovers)
    await deleted.load()
    list = await deleted.load()
    assert.equal(device.nativeRemovals.length, 1, 'a double-confirmed Remove leftover files removes once')
    assert.ok(!device.files.has(postcardPath(card(92).id)) && !message(list, 'The reef changed or couldn’t save. Try again.'))
    tap(list, 'Restore postcard')
    list = deleted.view()
    const restore = adultActions(list, 'Restore postcard')[0]
    const writes = device.nativeWrites.length
    confirm(restore)
    confirm(restore)
    await deleted.load()
    list = await deleted.load()
    assert.equal(device.nativeWrites.length, writes + 1, 'a double-confirmed Restore saves once')
    assert.ok(!message(list, 'The reef changed or couldn’t save. Try again.'), 'and reports no error')
    assert.deepEqual((await scene.readReefScene()).paper, { postcards: [card(91), null], recovery: [] }, 'the postcard is back')
    deleted.unmount()
    title('A double-confirmed Remove leftover files or Restore postcard acts once')
  }

  // Round 11 (#248, Codex): the 1.x screen opens Recently Deleted too, but has no Grown-ups (app/_layout.tsx guards it). Each
  // build names its own clear button, by its exact label: Clear all local work in Grown-ups (2.0), Clear local work on the home
  // screen (1.x, as App.tsx labels it).
  {
    const app = readFileSync('mobile/App.tsx', 'utf8')
    assert.equal((app.match(/\? 'Clearing\.\.\.' : 'Clear local work'\}/g) ?? []).length, 2, 'setup: both 1.x buttons are labelled Clear local work')
    for (const traceBuddy2 of [true, false]) {
      const place = traceBuddy2 ? 'Clear all local work in Grown-ups' : 'Clear local work on the home screen'
      const other = traceBuddy2 ? 'Clear local work on the home screen' : 'in Grown-ups'
      const lines = (tree: Node[]) => tree.flatMap(({ props }) => typeof props.children === 'string' ? [props.children] : [])
      // A scene file this build can't read, behind the pointer: the whole folder is kept for the clear.
      const keptDevice = nativeEnv({ kv: new Map([[reefSceneKey, postcardScenePointer]]), files: new Map([[postcardFile, '{"version":5,"slots":[null,'],
        [postcardPath(card(95).id), postcardBytes(card(95).id)]]) })
      const keptList = recovery(boot(keptDevice), false, [], undefined, false, traceBuddy2)
      const keptLines = lines(await keptList.load())
      keptList.unmount()
      assert.ok(keptLines.includes(`Reef postcards this version of TraceBuddy can’t open are still on this device. ${place} removes them.`),
        `${traceBuddy2 ? '2.0' : '1.x'}: the kept folder names ${place}`)
      // A name the rules don't recognise, beside a readable reef: only the clear removes it.
      const unlistedDevice = nativeEnv({ files: new Map([[postcardFolder + 'notes.png', 'notes']]) })
      const unlistedList = recovery(boot(unlistedDevice), false, [], undefined, false, traceBuddy2)
      const unlistedLines = lines(await unlistedList.load())
      unlistedList.unmount()
      assert.ok(unlistedLines.includes(`1 picture from the reef is still on this device. Only ${place} removes it.`),
        `${traceBuddy2 ? '2.0' : '1.x'}: a name only the clear removes names ${place}`)
      assert.ok(![...keptLines, ...unlistedLines].some((line) => line.includes(other)), `${traceBuddy2 ? '2.0' : '1.x'}: never the other build’s button`)
    }
    title('Recently Deleted names the clear button each build has: Grown-ups in 2.0, Clear local work on the 1.x home screen')
  }

  // Review round 3 (#250). A postcard whose drawing record is gone (a restore without it) can still be removed, with paper off.
  {
    const { scene, device } = boot()
    assert.ok(await device.library.saveNewDrawing(saved), 'setup: save')
    assert.ok(await scene.changeReefPostcard(await scene.readReefScene(), 0,
      { kind: 'keep', postcard: card(16), source: scene.reefSource(saved) }, current), 'setup: keep')
    const restored = boot(nativeEnv({
      kv: new Map([...device.kv].filter(([key]) => key === reefSceneKey)),
      files: new Map([...device.files].filter(([uri]) => uri.startsWith(postcardFolder))),
    }))
    assert.equal(await restored.device.library.readDrawing(saved.sessionId), null, 'setup: the drawing record is gone')
    assert.equal((await restored.scene.readReefScene()).slots[0]?.postcard?.id, card(16).id, 'setup: the scene still names the postcard')
    const deleted = recovery(restored, false)
    const list = await deleted.load()
    const shown = list.filter(({ type }) => type === 'PostcardArtwork')
    assert.deepEqual(shown.map(({ props }) => [props.card, props.hidden]), [[card(16), true]], 'Recently Deleted lists it as a placeholder')
    assert.ok(message(list, 'Its drawing is no longer on this device.'))
    confirm(adultActions(list, 'Remove postcard for good')[0])
    await deleted.load()
    await deleted.load()
    deleted.unmount()
    assert.equal((await restored.scene.readReefScene()).slots[0]?.postcard, undefined, 'the postcard is removed')
    assert.equal(restored.device.files.has(postcardPath(card(16).id)), false, 'and its PNG is gone')
    title('A postcard whose drawing record is missing is listed in Recently Deleted and can be removed for good')
  }

  // Review round 3 (#250). Production pins EXPO_PUBLIC_REEF=0. Postcards from a reef build stay removable from Recently Deleted.
  {
    const app = boot()
    const { scene, device } = app
    assert.equal(await scene.hasStoredPostcards(), false, 'an empty reef holds no postcards')
    assert.ok(await device.library.saveNewDrawing(saved), 'setup: save')
    assert.ok(await scene.changeReefPostcard(await scene.readReefScene(), 0,
      { kind: 'keep', postcard: card(17), source: scene.reefSource(saved) }, current), 'setup: keep')
    assert.ok(await scene.changeReefPostcard(await scene.readReefScene(), 1, { kind: 'keep', postcard: card(18) }, current), 'setup: keep')
    assert.ok(await scene.changeReefPostcard(await scene.readReefScene(), 1, { kind: 'keep', postcard: card(19) }, current), 'setup: keep')
    assert.deepEqual((await scene.readReefScene()).paper, { postcards: [null, card(19)], recovery: [card(18)] }, 'setup: one placed, one recovered')
    assert.equal(await scene.hasStoredPostcards(), 'pictures', 'the device holds postcards')

    const deleted = recovery(app, true, [], undefined, false)
    let list = await deleted.load()
    const shown = list.filter(({ type }) => type === 'PostcardArtwork')
    assert.deepEqual(shown.map(({ props }) => props.card), [card(17), card(19), card(18)], 'with the reef off, every postcard is listed')
    assert.ok(placeholder(await artwork(false).paint(shown[2].props)), 'a recovered one is a placeholder too')
    assert.ok(shown.slice(0, 2).every(({ props }) => props.hidden === true), 'reef-place postcards are always placeholders')
    assert.equal(findControl(list, 'Restore postcard'), undefined, 'nothing can be restored into a reef this build doesn’t have')
    assert.ok(message(list, 'The reef isn’t in this version of TraceBuddy.'))
    assert.equal(deleted.count(), 3)
    for (let left = 3; left > 0; left -= 1) {
      const actions = adultActions(list, 'Remove postcard for good')
      assert.equal(actions.length, left, 'each postcard has its own Remove for good')
      confirm(actions[0])
      await deleted.load()
      list = await deleted.load()
    }
    deleted.unmount()
    const after = await scene.readReefScene()
    assert.deepEqual(after.paper, { postcards: [null, null], recovery: [] }, 'every standalone postcard is gone')
    assert.equal(after.slots[0]?.postcard, undefined, 'the drawing’s postcard is gone')
    assert.equal(after.slots[0]?.sessionId, saved.sessionId, 'and the drawing keeps its reef place')
    assert.ok(await device.library.readDrawing(saved.sessionId), 'and stays in My drawings')
    assert.deepEqual([...device.files.keys()].filter((uri) => uri.startsWith(postcardFolder) && uri.endsWith('.png')), [], 'no postcard file is left')
    assert.equal(await scene.hasStoredPostcards(), false)
    assert.equal(await folderState(app), 'clean')
    const screen = readFileSync('mobile/src/features/drawings/RecentlyDeletedScreen.tsx', 'utf8')
    assert.ok(!/reefEnabled|devKit/.test(screen), 'Recently Deleted’s postcard section does not depend on the reef flag')
    assert.match(screen, /<PostcardRecovery onCount=\{setPostcards\} revision=\{revision\} \/>/)
    title('With the reef off (production), every stored postcard is a placeholder in Recently Deleted that a grown-up can remove')
  }

  // Review round 3 (#250). Restoring the drawing on Recently Deleted reloads the postcard section with it.
  {
    const app = boot()
    const { scene, device } = app
    assert.ok(await device.library.saveNewDrawing(saved), 'setup: save')
    assert.ok(await scene.changeReefPostcard(await scene.readReefScene(), 0,
      { kind: 'keep', postcard: card(20), source: scene.reefSource(saved) }, current), 'setup: keep')
    assert.ok(await device.library.deleteDrawing(saved.sessionId), 'setup: delete the source')
    const deleted = recovery(app, true)
    assert.ok(message(await deleted.load(), 'Its drawing is in Recently Deleted.'), 'setup: listed')
    const [item] = (await device.library.readRecentlyDeleted()).items
    assert.equal(await device.library.restoreDeletedDrawing(item.key), 'restored')
    const list = await deleted.reload()
    assert.ok(!message(list, 'Its drawing is in Recently Deleted.'), 'after the parent reloads, the restored drawing’s postcard is no longer listed')
    assert.equal(list.filter(({ type }) => type === 'PostcardArtwork').length, 0)
    assert.equal(deleted.count(), 0, 'and its count follows')
    deleted.unmount()
    assert.equal((await scene.readReefScene()).slots[0]?.postcard?.id, card(20).id, 'the postcard is back with its drawing')
    title('Restoring a drawing reloads Recently Deleted’s postcard section')
  }

  const kept = 'Reef postcards this version of TraceBuddy can’t open are still on this device. Clear all local work in Grown-ups removes them.'
  // Review round 4 (#250). With no pointer, a scene this build can't read (newer or damaged) keeps its folder at startup and on
  // every retry, and a postcard save won't replace it.
  {
    const newer = JSON.stringify({ version: 9, slots: [null, null], paper: { postcards: [card(21), null], recovery: [] } })
    for (const [kind, record] of [['newer', newer], ['damaged', '{"version":5,"slots":[nu']] as const) {
      const cutout = postcardFolder + card(21).id + '.cutout.png'
      const restoredFiles = () => new Map([[postcardFile, record], [postcardPath(card(21).id), postcardBytes(card(21).id)], [cutout, 'cutout']])
      const app = boot(nativeEnv({ kv: new Map(), files: restoredFiles() }))
      const { scene, device } = app
      const intact = () => [postcardFile, postcardPath(card(21).id), cutout].every((uri) => device.files.has(uri))
        && device.files.get(postcardFile) === record
      await device.native.sweepExpiredHandoffsInQueue()
      assert.ok(intact(), `${kind}: startup keeps the scene, its PNG and its sidecar`)
      assert.equal(await folderState(app), 'kept', `${kind}: the folder is kept for Clear all`)
      assert.ok(intact(), `${kind}: and leaves every file`)
      assert.equal(await scene.hasStoredPostcards(), 'files', `${kind}: Grown-ups says reef files are on the device (a scene it can’t read is one)`)
      const deleted = recovery(app, true)
      const list = await deleted.load()
      assert.ok(message(list, kept), `${kind}: Recently Deleted says they’re still here and how to remove them`)
      assert.equal(findControl(list, 'Try again'), undefined, `${kind}: no Try again that would never remove them`)
      assert.ok(deleted.count() > 0, `${kind}: and its count keeps the section open`)
      deleted.unmount()
      const reef = mountScreen(app, { paper: true })
      await reef.load()
      reef.unmount()
      assert.ok(intact(), `${kind}: visits leave every file`)
      const saveOver = await scene.changeReefPostcard(await scene.readReefScene(), 0, { kind: 'keep', postcard: card(22) }, current).catch((error: unknown) => error)
      assert.equal((saveOver as Error)?.name, 'ReefSceneKeptError', `${kind}: a postcard save refuses to replace the scene, and says why`)
      assert.equal((saveOver as { newer?: boolean }).newer, kind === 'newer', `${kind}: telling a newer scene from a damaged one`)
      assert.ok(intact(), `${kind}: and leaves every file`)
      await device.native.sweepExpiredHandoffsInQueue()
      assert.ok(intact(), `${kind}: the next launch keeps them`)
      // With no scene at all, round 7 keeps the folder too: its files are leftovers a grown-up can remove.
      const bare = boot(nativeEnv({ kv: new Map(), files: new Map([...restoredFiles()].filter(([uri]) => uri !== postcardFile)) }))
      await bare.device.native.sweepExpiredHandoffsInQueue()
      assert.equal([...bare.device.files.keys()].filter((uri) => uri.startsWith(postcardFolder)).length, 2, `${kind}: with no scene at all, startup deletes nothing`)
      assert.equal(await folderState(bare), 'leftovers', `${kind}: and they are leftovers`)
    }
    // A reef that started over with a screen fish (a vector-only setting, no pointer) owns no postcard file either.
    const vector = boot(nativeEnv({ kv: new Map([[reefSceneKey, '{"version":2,"slots":[null,null]}']]),
      files: new Map([[postcardPath(card(21).id), postcardBytes(card(21).id)],
        [postcardFile, JSON.stringify({ version: 5, slots: [null, null], paper: { postcards: [null, null], recovery: [] } })]]) }))
    await vector.device.native.sweepExpiredHandoffsInQueue()
    assert.equal(await folderState(vector), 'leftovers', 'behind a vector-only setting, a PNG is a leftover a grown-up can remove')
    assert.ok(vector.device.files.has(postcardPath(card(21).id)), 'and stays')
    assert.equal(await vector.scene.hasStoredPostcards(), 'pictures', 'and counts for the backup note')
    title('Without a pointer, a newer or damaged scene keeps its folder for Clear all, and a save won’t replace it')
  }

  // Review round 5 (#250, CodeRabbit). The save path rechecks its guard after reading the scene file, before any write.
  {
    const app = boot(nativeEnv({ kv: new Map(), files: new Map() }))
    let live = true
    app.device.faults.readGate = (uri) => { if (uri === postcardFile) live = false; return undefined }
    const writes: string[] = []
    app.device.faults.beforeMutation = (what) => { writes.push(what) }
    const outcome = await app.scene.changeReefPostcard(await app.scene.readReefScene(), 0, { kind: 'keep', postcard: card(33) }, () => live)
    assert.equal(outcome, false, 'a Clear all that starts while the scene file is read stops the save')
    assert.deepEqual(writes.filter((what) => what.includes('.reef')), [], 'nothing is written to the reef folder')
    assert.equal(app.device.files.has(postcardFile), false, 'and no scene appears')
    assert.equal(app.device.kv.get(reefSceneKey), undefined, 'and no pointer')
    // Over a restored newer scene, a save Clear all overtook stops quietly instead of showing the refusal.
    const newer = boot(nativeEnv({ kv: new Map(), files: new Map([[postcardFile, '{"version":9,"slots":[null,null]}']]) }))
    let open = true
    newer.device.faults.readGate = (uri) => { if (uri === postcardFile) open = false; return undefined }
    const stopped = await newer.scene.changeReefPostcard(await newer.scene.readReefScene(), 0, { kind: 'keep', postcard: card(33) }, () => open)
      .catch((error: unknown) => error)
    assert.equal(stopped, false, 'a save Clear all overtook stops without the refusal')
    app.device.faults.readGate = undefined
    app.device.faults.readFails = (uri) => uri === postcardFile
    app.device.files.set(postcardFile, '{"version":9,"slots":[null,null]}')
    const failed = await app.scene.changeReefPostcard(await app.scene.readReefScene(), 0, { kind: 'keep', postcard: card(33) }, current).catch((error: unknown) => error)
    assert.notEqual((failed as Error)?.name, 'ReefSceneKeptError', 'a read that fails is an ordinary, retryable failure')
    assert.equal(app.device.files.get(postcardFile), '{"version":9,"slots":[null,null]}', 'and replaces nothing')
    title('A postcard save rechecks its guard after reading the scene file, and a failed read is retryable')
  }

  // Review round 4 (#250). A postcard whose drawing record can't be opened is removable from Recently Deleted.
  {
    const app = boot()
    const { scene, device } = app
    assert.ok(await device.library.saveNewDrawing(saved), 'setup: save')
    assert.ok(await scene.changeReefPostcard(await scene.readReefScene(), 0,
      { kind: 'keep', postcard: card(23), source: scene.reefSource(saved) }, current), 'setup: keep')
    device.files.set(recordRoot + drawingRecordFileName(saved.sessionId), '{torn')
    await assert.rejects(device.library.readDrawing(saved.sessionId), 'setup: the drawing record can’t be read')
    const reef = mountScreen(app, { paper: true })
    const shownInReef = await reef.load()
    reef.unmount()
    assert.equal(findControl(shownInReef, 'Remove the first postcard'), undefined, 'setup: the reef can’t show it without its drawing')
    const deleted = recovery(app, true)
    const list = await deleted.load()
    const shown = list.filter(({ type }) => type === 'PostcardArtwork')
    assert.deepEqual(shown.map(({ props }) => [props.card, props.hidden]), [[card(23), true]], 'Recently Deleted lists it as a placeholder')
    assert.ok(message(list, 'Its drawing can’t be opened on this device.'), 'and says why')
    confirm(adultActions(list, 'Remove postcard for good')[0])
    await deleted.load()
    await deleted.load()
    deleted.unmount()
    const after = (await scene.readReefScene()).slots[0]
    assert.equal(after?.postcard, undefined, 'the postcard is removed')
    assert.equal(after?.sessionId, saved.sessionId, 'and only the postcard: the drawing keeps its reef place')
    assert.equal(device.files.has(postcardPath(card(23).id)), false, 'its PNG is gone')
    assert.equal(device.files.get(recordRoot + drawingRecordFileName(saved.sessionId)), '{torn', 'the drawing record is left as it was')
    title('A postcard whose drawing record can’t be opened is listed in Recently Deleted and can be removed for good')
  }

  // Review round 4 (#250, CodeRabbit r5020230641). The backup note follows the files on disk, not only the scene.
  {
    const app = boot()
    const { scene, device } = app
    assert.ok(await scene.changeReefPostcard(await scene.readReefScene(), 0, { kind: 'keep', postcard: card(24) }, current), 'setup: keep')
    assert.equal(await scene.hasStoredPostcards(), 'pictures', 'a postcard the scene names')
    assert.ok(await scene.changeReefPostcard(await scene.readReefScene(), 0, { kind: 'remove', id: card(24).id }, current), 'setup: remove')
    device.faults.removeFails = (uri) => uri === postcardPath(card(24).id)
    assert.ok(await scene.changeReefPostcard(await scene.readReefScene(), 0, { kind: 'erase', id: card(24).id }, current), 'setup: erase the last one')
    assert.deepEqual((await scene.readReefScene()).paper, { postcards: [null, null], recovery: [] }, 'setup: the scene names no postcard')
    assert.ok(device.files.has(postcardPath(card(24).id)), 'setup: the injected failure left the PNG')
    assert.equal(await scene.hasStoredPostcards(), 'pictures', 'a PNG left by a failed removal still counts')
    device.faults.removeFails = undefined
    assert.equal(await scene.hasStoredPostcards(), 'pictures', 'asking only reads, even once deletion would work')
    assert.ok(device.files.has(postcardPath(card(24).id)), 'and the file is still there')
    assert.ok(await scene.removeReefLeftovers([card(24).id + '.png'], current), 'setup: a grown-up removes the leftover')
    assert.equal(await scene.hasStoredPostcards(), false, 'then nothing counts')

    assert.ok(await scene.changeReefPostcard(await scene.readReefScene(), 1, { kind: 'keep', postcard: card(25) }, current), 'setup: keep')
    device.faults.getFails = (key) => key === reefSceneKey
    const failed = await scene.readReefScene()
    assert.ok(failed.unreadable && !failed.newer, 'setup: a storage read that fails is unreadable, not newer')
    assert.equal(await scene.hasStoredPostcards(), 'pictures', 'a failed storage read with a postcard file on disk still counts')
    device.faults.getFails = undefined
    const sceneFile = device.files.get(postcardFile)!
    device.files.set(postcardFile, '{"version":5,"slots":[nu')
    assert.equal((await scene.readReefScene()).unreadable, true, 'setup: the scene can’t be read')
    assert.equal(await scene.hasStoredPostcards(), 'files', 'an unreadable scene with its PNG still there counts, as files')
    device.files.delete(postcardPath(card(25).id))
    // Round 5: a damaged scene.json is itself a file this build leaves alone, so it counts and Recently Deleted says Clear all.
    assert.equal(await scene.hasStoredPostcards(), 'files', 'a damaged scene with no PNG left still counts, as files')
    assert.equal(await folderState(app), 'kept', 'behind this build’s pointer, a damaged scene is kept for Clear all')
    const deleted = recovery(app, true)
    const damagedList = await deleted.load()
    assert.ok(message(damagedList, kept), 'Recently Deleted gives the Clear all guidance')
    assert.equal(findControl(damagedList, 'Try again'), undefined, 'and no Try again')
    assert.ok(deleted.count() > 0, 'and counts the message, so Recently Deleted shows its header')
    deleted.unmount()
    device.files.set(postcardFile, sceneFile)
    assert.equal(await scene.hasStoredPostcards(), false, 'a readable scene with no PNG: nothing a backup holds')
    device.kv.set(reefSceneKey, JSON.stringify({ version: 9, paperFile: true }))
    assert.equal(await scene.hasStoredPostcards(), false, 'the settings pointer isn’t read: a newer pointer alone doesn’t count')
    title('Grown-ups’ backup note follows reef files on disk: named, left over, behind an unreadable scene')
  }

  // Review round 5 (#250). Opening Grown-ups only reads the reef folder: no reconciliation, sweep or write, ever.
  {
    const app = boot()
    const { scene, device } = app
    assert.ok(await device.library.saveNewDrawing(other), 'setup: save')
    const sent = mountScreen(app, { offer: offerDrawing(app, other) })
    await sent.load()
    sent.unmount()
    assert.ok(await device.library.saveNewDrawing(saved), 'setup: save')
    assert.ok(await scene.changeReefPostcard(await scene.readReefScene(), 1,
      { kind: 'keep', postcard: card(26), source: scene.reefSource(saved) }, current), 'setup: keep')
    for (const drawing of [other, saved]) assert.ok(await device.library.deleteDrawing(drawing.sessionId), 'setup: delete')
    // A partial restore: the scene names two hidden friends whose Recently Deleted copies didn't come back. Reconciliation
    // would drop the screen fish (round 6 keeps the postcard's friend, invariant A).
    for (const { key } of (await device.library.readRecentlyDeleted()).items) {
      for (const uri of [...device.files.keys()].filter((name) => name.endsWith(key))) device.files.delete(uri)
    }
    assert.equal(reefSceneRecord.parseScene(device.files.get(postcardFile)!).slots.filter(Boolean).length, 2, 'setup: two hidden friends')
    const snapshot = () => JSON.stringify([[...device.kv].sort(), [...device.files].sort()])
    const before = snapshot()
    const mutations: string[] = []
    device.faults.beforeMutation = (what) => { mutations.push(what) }
    assert.equal(await scene.hasStoredPostcards(), 'pictures', 'the approved PNG is on disk')
    device.faults.getFails = () => true
    assert.equal(await scene.hasStoredPostcards(), 'pictures', 'a failed settings read doesn’t hide it: the pointer is never read')
    device.faults.getFails = undefined
    assert.deepEqual(mutations, [], 'asking attempts no write or delete')
    assert.equal(snapshot(), before, 'and storage is byte for byte the same')
    const grownUps = readFileSync('mobile/src/features/home/GrownUpsScreen.tsx', 'utf8')
    assert.match(grownUps, /import \{ hasStoredPostcards \} from '\.\.\/\.\.\/data\/reefScene'/, 'Grown-ups takes only this check from the reef')
    device.faults.beforeMutation = undefined
    const reconciled = await scene.readReefScene()
    assert.ok(reconciled.slots.some((friend, slot) => friend === null && reefSceneRecord.parseScene(device.files.get(postcardFile)!).slots[slot]),
      'setup check: reconciliation changes what this scene shows')
    // #248, round 8: and since reconciliation only reads, reading the reef leaves storage byte for byte the same too.
    assert.equal(snapshot(), before, 'reading the reef itself writes nothing')
    title('Opening Grown-ups or the reef never changes storage, even over a scene reconciliation would change')
  }

  // Review round 5 (#250). A damaged Recently Deleted copy affects only its own reef slot.
  {
    const app = boot()
    const { scene, device } = app
    assert.ok(await device.library.saveNewDrawing(saved), 'setup: save')
    assert.ok(await scene.changeReefPostcard(await scene.readReefScene(), 0,
      { kind: 'keep', postcard: card(27), source: scene.reefSource(saved) }, current), 'setup: keep')
    assert.ok(await scene.changeReefPostcard(await scene.readReefScene(), 1, { kind: 'keep', postcard: card(28) }, current), 'setup: keep')
    assert.ok(await device.library.deleteDrawing(saved.sessionId), 'setup: delete the source')
    const [item] = (await device.library.readRecentlyDeleted()).items
    const copy = [...device.files.keys()].find((key) => key.endsWith(item.key))!
    device.files.set(copy, '{torn')
    const read = await scene.readReefScene()
    assert.ok(!read.unreadable, 'the reef stays readable')
    assert.deepEqual(read.damagedRecovery, [item.key], 'only that slot is unknown')
    const hiddenSlot = JSON.stringify(read.slots[0])
    const reef = mountScreen(app, { paper: true })
    await reef.load()
    reef.unmount()
    assert.equal(JSON.stringify((await scene.readReefScene()).slots[0]), hiddenSlot, 'a reef visit notes nothing on the damaged slot')
    const deleted = recovery(app, true, [], undefined, false)
    let list = await deleted.load()
    assert.ok(!message(list, 'Reef postcards couldn’t open.'), 'Recently Deleted doesn’t give up on the whole reef')
    assert.deepEqual(list.filter(({ type }) => type === 'PostcardArtwork').map(({ props }) => props.card), [card(27), card(28)], 'both postcards are listed')
    assert.ok(message(list, 'Its drawing can’t be opened on this device.'), 'the damaged slot’s postcard says why')
    assert.ok(message(list, 'The reef isn’t in this version of TraceBuddy.'), 'the readable one is listed as usual')
    for (let left = 2; left > 0; left -= 1) {
      const actions = adultActions(list, 'Remove postcard for good')
      assert.equal(actions.length, left, 'each has its own Remove for good')
      confirm(actions[0])
      await deleted.load()
      list = await deleted.load()
    }
    deleted.unmount()
    const after = await scene.readReefScene()
    assert.equal(after.slots[0]?.postcard, undefined, 'the damaged slot’s postcard is removed')
    assert.equal(after.slots[0]?.recoveryKey, item.key, 'and only the postcard: the slot keeps its recovery')
    assert.equal(after.paper?.postcards[1], null, 'the readable postcard is removed')
    assert.ok(![card(27), card(28)].some(({ id }) => device.files.has(postcardPath(id))), 'both PNGs are gone')

    // While any copy can't be read it could be any hidden friend's, so reconciliation drops no hidden friend at all.
    const two = boot()
    for (const [drawing, n, slot] of [[saved, 34, 0], [other, 35, 1]] as const) {
      assert.ok(await two.device.library.saveNewDrawing(drawing), 'setup: save')
      assert.ok(await two.scene.changeReefPostcard(await two.scene.readReefScene(), slot,
        { kind: 'keep', postcard: card(n), source: two.scene.reefSource(drawing) }, current), 'setup: keep')
      assert.ok(await two.device.library.deleteDrawing(drawing.sessionId), 'setup: delete')
    }
    const copies = (await two.device.library.readRecentlyDeleted()).items.map(({ key }) => [...two.device.files.keys()].find((uri) => uri.endsWith(key))!)
    two.device.files.set(copies[0], '{torn')
    two.device.files.delete(copies[1])
    const both = await two.scene.readReefScene()
    assert.deepEqual(both.slots.map((friend) => friend?.postcard?.id), [card(34).id, card(35).id], 'a hidden friend whose copy is gone stays while another copy can’t be read')
    assert.ok([34, 35].every((n) => two.device.files.has(postcardPath(card(n).id))), 'and so do both PNGs')
    // A hidden friend with no postcard is dropped once its copy is gone, but not while another copy can't be read.
    const three = boot()
    for (const [drawing, slot] of [[saved, 0], [other, 1]] as const) {
      assert.ok(await three.device.library.saveNewDrawing(drawing), 'setup: save')
      assert.ok(await three.scene.saveReefSlot(slot, (await three.scene.readReefScene()).slots, drawing,
        model.snapshotForAppearance((await sanitized(drawing))!), () => true), 'setup: add the fish')
      assert.ok(await three.device.library.deleteDrawing(drawing.sessionId), 'setup: delete')
    }
    const plain = (await three.device.library.readRecentlyDeleted()).items.map(({ key }) => [...three.device.files.keys()].find((uri) => uri.endsWith(key))!)
    three.device.files.set(plain[0], '{torn')
    three.device.files.delete(plain[1])
    assert.ok((await three.scene.readReefScene()).slots.every(Boolean), 'a postcard-less hidden friend whose copy is gone stays while another copy can’t be read')
    title('A damaged Recently Deleted copy makes only its own slot unknown; every readable postcard stays removable')
  }

  // Review round 5 (#250). `<id>.<anything>.png` belongs to `<id>`, as #245's cutout sidecar does.
  {
    const app = boot()
    const { scene, device } = app
    assert.ok(await scene.changeReefPostcard(await scene.readReefScene(), 0, { kind: 'keep', postcard: card(29) }, current), 'setup: keep')
    assert.ok(await scene.changeReefPostcard(await scene.readReefScene(), 1, { kind: 'keep', postcard: card(30) }, current), 'setup: keep')
    const sidecar = (n: number) => postcardFolder + card(n).id + '.cutout.png'
    for (const n of [29, 30]) device.files.set(sidecar(n), 'cutout')
    assert.ok(await scene.changeReefPostcard(await scene.readReefScene(), 1, { kind: 'remove', id: card(30).id }, current), 'setup: remove')
    device.faults.removeFails = (uri) => uri === sidecar(30)
    assert.ok(await scene.changeReefPostcard(await scene.readReefScene(), 0, { kind: 'erase', id: card(30).id }, current), 'erase saves the record')
    assert.ok(device.files.has(sidecar(30)) && !device.files.has(postcardPath(card(30).id)), 'setup: only the sidecar is left')
    assert.equal(await folderState(app), 'leftovers', 'a sidecar left behind is a leftover')
    assert.equal(await scene.hasStoredPostcards(), 'pictures', 'and counts for the backup note')
    device.faults.removeFails = undefined
    await device.native.sweepExpiredHandoffsInQueue()
    assert.ok(device.files.has(sidecar(30)), 'nothing retries it on its own')
    assert.ok(await scene.removeReefLeftovers([card(30).id + '.cutout.png'], current), 'a grown-up removes it')
    assert.equal(device.files.has(sidecar(30)), false, 'the unreferenced sidecar is gone')
    assert.ok(device.files.has(sidecar(29)) && device.files.has(postcardPath(card(29).id)), 'a referenced postcard keeps its sidecar')
    device.files.set(postcardFolder + 'notes.png', 'not a postcard')
    assert.equal(await folderState(app), 'unlisted', 'a PNG named for no postcard is left for Clear all (round 8)')
    await device.native.sweepExpiredHandoffsInQueue()
    assert.ok(device.files.has(postcardFolder + 'notes.png'), 'and is never deleted on its own')
    device.files.delete(postcardFolder + 'notes.png')

    // No pointer and a readable v5 scene: launch deletes nothing. The scene file still names the picture and its sidecar, so
    // neither is a leftover. Round 9: the postcard is listed in Recently Deleted, so neither is left to Clear all either.
    const restored = boot(nativeEnv({ kv: new Map(), files: new Map([...device.files].filter(([uri]) => uri.startsWith(postcardFolder))) }))
    await restored.device.native.sweepExpiredHandoffsInQueue()
    const found = await restored.device.native.readReefFolderInQueue()
    assert.ok(found.state === 'readable' && found.sources.setting === null && !found.leftovers.length && !found.kept.length
      && found.keep.includes(card(29).id), 'both files are named, never leftovers')
    assert.ok((await restored.scene.readReefScene()).paper?.recovery.some(({ id }) => id === card(29).id), 'and its postcard is listed')
    title('A postcard’s sidecars belong to it: kept while it’s named, removed with it, and a leftover otherwise')
  }

  // Review round 5 (#250). Every cleanup status reaches Recently Deleted; a read that fails is retried, never kept.
  {
    // A newer pointer with a PNG: kept, with the Clear all guidance and no Try again.
    const newer = boot(nativeEnv({ kv: new Map([[reefSceneKey, JSON.stringify({ version: 9, paperFile: true })]]),
      files: new Map([[postcardPath(card(31).id), postcardBytes(card(31).id)]]) }))
    assert.equal(await folderState(newer), 'kept')
    const shown = recovery(newer, true)
    const list = await shown.load()
    assert.ok(message(list, kept), 'Recently Deleted gives the Clear all guidance behind a newer pointer')
    assert.equal(findControl(list, 'Try again'), undefined, 'with no Try again')
    assert.ok(!message(list, 'Reef postcards couldn’t open.'))
    shown.unmount()
    assert.ok(newer.device.files.has(postcardPath(card(31).id)), 'the PNG stays')

    // No pointer and a scene.json whose read fails (I/O): nothing is deleted, and it is pending, not kept.
    const sceneV5 = JSON.stringify({ version: 5, slots: [null, null], paper: { postcards: [card(32), null], recovery: [] } })
    const flaky = boot(nativeEnv({ kv: new Map(), files: new Map([[postcardFile, sceneV5], [postcardPath(card(32).id), postcardBytes(card(32).id)]]) }))
    flaky.device.faults.readFails = (uri) => uri === postcardFile
    await flaky.device.native.sweepExpiredHandoffsInQueue()
    assert.ok(flaky.device.files.has(postcardPath(card(32).id)), 'a failed read deletes nothing')
    assert.equal(await folderState(flaky), 'unknown', 'and is unknown, so a later try reads it again')
    const flakyList = await recovery(flaky, true).load()
    assert.ok(!message(flakyList, kept), 'one flaky read doesn’t send anyone to Clear all')
    // Round 9: the reef read adopts the scene file's postcards, so it fails with that read, and Try again reads both again.
    assert.ok(message(flakyList, 'Reef postcards couldn’t open.') && findControl(flakyList, 'Try again'), 'Try again is for the read')
    flaky.device.faults.readFails = undefined
    assert.equal(await folderState(flaky), 'clean', 'once the read works, the picture its scene file names is neither a leftover nor left to Clear all')
    assert.ok((await flaky.scene.readReefScene()).paper?.recovery.some(({ id }) => id === card(32).id), 'it is listed in Recently Deleted (round 9)')

    // A reef read that fails with nothing to clean up: a retryable message, counted so Recently Deleted shows it.
    const unread = boot()
    unread.device.faults.getFails = (key) => key === reefSceneKey
    const unreadView = recovery(unread, true)
    const unreadList = await unreadView.load()
    assert.ok(message(unreadList, 'Reef postcards couldn’t open.') && findControl(unreadList, 'Try again'), 'a failed read can be tried again')
    assert.equal(unreadView.count(), 1, 'and it is counted on its own, so Recently Deleted shows its header')
    unreadView.unmount()
    title('Kept files get the Clear all guidance on every path, and a failed read can be tried again instead of kept')
  }

  // Review round 6 (#250). Invariant A: only a grown-up's removal or Clear all takes a postcard. B: replacing a place that
  // holds any postcard needs a grown-up. C: JS validates the scene and native removes only what JS tells it to.
  {
    const third = { ...newDrawing(blankPracticeSource()), strokes: [shape] }
    const fileScene = (device: ReturnType<typeof nativeEnv>) => reefSceneRecord.parseScene(device.files.get(postcardFile) ?? null)
    const listed = (tree: Node[]) => tree.filter(({ type }) => type === 'PostcardArtwork').map(({ props }) => (props.card as Card).id)
    const copiesOf = (device: ReturnType<typeof nativeEnv>, key: string) => [...device.files.keys()].filter((uri) => uri.endsWith(key))
    /** Remove a drawing for good with its second scene write failing: the tombstone is saved, the copy unlinked, the scene unfinished. */
    async function interruptedRemoval(device: ReturnType<typeof nativeEnv>, item: { key: string }) {
      let writes = 0
      device.faults.writeFails = (uri) => uri === postcardFile && ++writes === 2
      const target = (await device.library.readRecentlyDeleted()).items.find(({ key }) => key === item.key)!
      await assert.rejects(device.library.permanentlyRemoveDeleted({ kind: 'drawing', item: target }, current), /Injected postcard write failure/)
      device.faults.writeFails = undefined
      assert.deepEqual(copiesOf(device, item.key), [], 'setup: the copy was unlinked')
    }

    // P2-1: a restore that didn't bring back a drawing's Recently Deleted copy. Its postcard keeps its place and file.
    {
      const app = boot()
      const { scene, device } = app
      assert.ok(await device.library.saveNewDrawing(saved), 'setup: save')
      assert.ok(await scene.changeReefPostcard(await scene.readReefScene(), 0,
        { kind: 'keep', postcard: card(40), source: scene.reefSource(saved) }, current), 'setup: keep')
      assert.ok(await device.library.deleteDrawing(saved.sessionId), 'setup: delete')
      const [item] = (await device.library.readRecentlyDeleted()).items
      for (const uri of copiesOf(device, item.key)) device.files.delete(uri)
      await device.native.sweepExpiredHandoffsInQueue()
      const deleted = recovery(app, true)
      let list = await deleted.load()
      assert.ok(device.files.has(postcardPath(card(40).id)), 'launching and opening Recently Deleted keep the postcard file')
      assert.equal(fileScene(device).slots[0]?.postcard?.id, card(40).id, 'and its place in the scene')
      assert.deepEqual((await scene.readReefScene()).orphanedRecovery, [item.key])
      assert.deepEqual(list.filter(({ type }) => type === 'PostcardArtwork').map(({ props }) => [(props.card as Card).id, props.hidden]),
        [[card(40).id, true]], 'it is listed as the placeholder')
      assert.ok(message(list, 'Its drawing is no longer on this device.'), 'saying its drawing is gone')
      // The reef keeps that place taken: a new drawing goes to the other place.
      assert.ok(await device.library.saveNewDrawing(other), 'setup: save')
      const reef = mountScreen(app, { offer: offerDrawing(app, other) })
      await reef.load()
      reef.unmount()
      assert.deepEqual(fileScene(device).slots.map((friend) => friend?.sessionId), [saved.sessionId, other.sessionId], 'a send takes the free place')
      list = await deleted.reload()
      confirm(adultActions(list, 'Remove postcard for good')[0])
      await deleted.load()
      await deleted.load()
      deleted.unmount()
      assert.equal(device.files.has(postcardPath(card(40).id)), false, 'a grown-up removes it')
      assert.equal((await scene.readReefScene()).slots[0], null, 'and with its postcard gone, the empty place is let go')
      title('A drawing whose copy didn’t come back keeps its postcard as a placeholder until a grown-up removes it')
    }

    // P2-2: a removal for good interrupted after its copy was unlinked, beside an unrelated damaged copy. Round 7: finishing it
    // erases only the drawing's reef place. Its postcard goes to Recently Deleted, and only a grown-up deletes the file.
    {
      const app = boot()
      const { scene, device } = app
      for (const drawing of [saved, third]) assert.ok(await device.library.saveNewDrawing(drawing), 'setup: save')
      assert.ok(await scene.changeReefPostcard(await scene.readReefScene(), 0,
        { kind: 'keep', postcard: card(41), source: scene.reefSource(saved) }, current), 'setup: keep')
      for (const drawing of [saved, third]) assert.ok(await device.library.deleteDrawing(drawing.sessionId), 'setup: delete')
      const items = (await device.library.readRecentlyDeleted()).items
      const target = items.find(({ session }) => session.sessionId === saved.sessionId)!
      const unrelated = items.find(({ session }) => session.sessionId === third.sessionId)!
      // A kill right after the tombstone is saved, before its copy is unlinked.
      let killed: { kv: Map<string, string>; files: Map<string, string> } | undefined
      device.faults.beforeMutation = (step) => {
        if (step === 'published ' + postcardFile && !killed) killed = { kv: new Map(device.kv), files: new Map(device.files) }
      }
      await interruptedRemoval(device, target)
      device.faults.beforeMutation = undefined
      for (const uri of copiesOf(device, unrelated.key)) device.files.set(uri, '{torn')
      const tomb = fileScene(device).slots[0]
      assert.ok(tomb?.removing && tomb.postcard?.id === card(41).id, 'setup: the tombstone and its postcard are in the scene')
      assert.equal(await scene.hasStoredPostcards(), 'pictures', 'Grown-ups says it’s here')
      // Codex, round 8: what an earlier interrupted write staged (main's fixed names) is here too.
      const staged = [postcardFolder + '.staging/postcard.png', postcardFolder + 'scene.ready']
      device.files.set(staged[0], postcardBytes(card(42).id))
      device.files.set(staged[1], 'a finished scene an interrupted write left')
      const tombstoned = device.files.get(postcardFile)
      const writesBefore = device.nativeWrites.length
      const deleted = recovery(app, true, [], undefined, false)
      const shownList = await deleted.load()
      deleted.unmount()
      // #248, round 8: the visit reconciles in memory and writes nothing. The removal shows finished.
      assert.equal(device.files.get(postcardFile), tombstoned, 'opening Recently Deleted writes no scene')
      assert.equal(device.nativeWrites.length, writesBefore, 'and begins no scene write')
      assert.ok(staged.every((uri) => device.files.has(uri)), 'so the staged postcard is still there')
      const shownScene = await scene.readReefScene()
      assert.equal(shownScene.slots[0], null, 'the recorded removal of the drawing shows finished despite the unrelated damaged copy')
      assert.deepEqual(shownScene.paper?.recovery, [card(41)], 'its postcard shows in Recently Deleted')
      assert.deepEqual(listed(shownList), [card(41).id])
      assert.equal(device.files.get(postcardPath(card(41).id)), postcardBytes(card(41).id), 'and its file stays')
      const folder = await device.native.readReefFolderInQueue()
      assert.ok(folder.state === 'readable' && folder.keep.includes(card(41).id) && [...folder.leftovers].sort().join() === ['.staging', 'scene.ready'].join(),
        'the scene still names it, so it is no leftover; what the interrupted write left is')
      assert.ok(copiesOf(device, unrelated.key).length > 0, 'the damaged copy is left alone')
      const later = recovery(app, true, [], undefined, false)
      confirm(adultActions(await later.load(), 'Remove postcard for good')[0])
      await later.load()
      later.unmount()
      assert.equal(device.files.has(postcardPath(card(41).id)), false, 'a grown-up removes it')
      assert.equal(fileScene(device).slots[0], null, 'and that save stores the finished removal')
      assert.ok(staged.every((uri) => device.files.has(uri)), 'the save never touches another write’s staging')
      for (const uri of staged) device.files.delete(uri)

      // Killed before the unlink: the drawing is still in Recently Deleted, so its postcard is listed, never hidden.
      const early = boot(nativeEnv(killed!))
      const tombstone = fileScene(early.device).slots[0]
      assert.ok(tombstone?.removing, 'setup: the tombstone was saved first')
      const reef = mountScreen(early, { paper: true })
      assert.equal((await reef.load()).filter(({ type }) => type === 'PostcardArtwork').length, 0, 'the reef hides it with its drawing')
      reef.unmount()
      const listedEarly = recovery(early, true)
      const list = await listedEarly.load()
      assert.deepEqual(listed(list), [card(41).id], 'Recently Deleted lists it')
      assert.ok(message(list, 'Its drawing is in Recently Deleted.'))
      confirm(adultActions(list, 'Remove postcard for good')[0])
      await listedEarly.load()
      await listedEarly.load()
      listedEarly.unmount()
      assert.equal(early.device.files.has(postcardPath(card(41).id)), false, 'and a grown-up can remove it')
      title('An interrupted removal for good finishes on its own record, keeps its postcard in Recently Deleted, and never hides it')
    }

    // P2-3: with paper off, the ordinary swap button can't replace a place whose (hidden) drawing carries a postcard.
    {
      const app = boot()
      const { scene, device } = app
      for (const drawing of [saved, other, third]) assert.ok(await device.library.saveNewDrawing(drawing), 'setup: save')
      assert.ok(await scene.changeReefPostcard(await scene.readReefScene(), 0,
        { kind: 'keep', postcard: card(42), source: scene.reefSource(saved) }, current), 'setup: keep')
      const sent = mountScreen(app, { offer: offerDrawing(app, other) })
      await sent.load()
      sent.unmount()
      assert.ok(await device.library.deleteDrawing(saved.sessionId), 'setup: delete')
      const [item] = (await device.library.readRecentlyDeleted()).items
      for (const uri of copiesOf(device, item.key)) device.files.set(uri, '{torn')
      const swap = mountScreen(app, { offer: offerDrawing(app, third) })
      const tree = await swap.load()
      assert.equal(findControl(tree, 'Swap the swimmer'), undefined, 'no ordinary swap over a place holding a postcard')
      assert.ok(findControl(tree, 'Swap the rock friend'), 'the other place swaps as usual')
      const stored = await scene.readReefScene()
      const snapshot = model.snapshotForAppearance((await sanitized(third))!)
      assert.equal(await scene.saveReefSlot(0, stored.slots, third, snapshot, current, stored.slots, stored.paper), false,
        'saving over it without a grown-up is refused')
      confirm(findControl(tree, 'Swap the first postcard'))
      await swap.load()
      swap.unmount()
      const after = fileScene(device)
      assert.equal(after.slots[0]?.sessionId, third.sessionId, 'a grown-up can swap it')
      assert.deepEqual(after.paper?.recovery, [card(42)], 'and the postcard goes to Recently Deleted, as the action says')
      assert.ok(device.files.has(postcardPath(card(42).id)), 'its file stays')

      // Updating a drawing keeps its own postcard beside it.
      const own = boot()
      assert.ok(await own.device.library.saveNewDrawing(other), 'setup: save')
      assert.ok(await own.scene.changeReefPostcard(await own.scene.readReefScene(), 0,
        { kind: 'keep', postcard: card(43), source: own.scene.reefSource(other) }, current), 'setup: keep')
      const changed = { ...other, updatedAt: new Date(Date.parse(other.updatedAt) + 1000).toISOString(), strokes: [shape] }
      await editDrawing(own, changed)
      const update = mountScreen(own, { offer: offerDrawing(own, changed) })
      tap(await update.load(), 'Update')
      await update.load()
      update.unmount()
      const updated = fileScene(own.device).slots[0]
      assert.equal(updated?.revision, own.scene.reefSource(changed).revision, 'the update lands')
      assert.deepEqual(updated?.postcard, card(43), 'with the drawing’s postcard still beside it')
      assert.ok(own.device.files.has(postcardPath(card(43).id)))

      // Every other way a place is replaced keeps a drawing's postcard too: a new postcard for that drawing, restoring a
      // postcard into its place, a new standalone postcard there, and a notice save that would leave the place out.
      const more = boot()
      assert.ok(await more.device.library.saveNewDrawing(other), 'setup: save')
      const keepIn = async (slot: 0 | 1, n: number, source?: SavedPracticeSession) => more.scene.changeReefPostcard(await more.scene.readReefScene(),
        slot, { kind: 'keep', postcard: card(n), source: source && more.scene.reefSource(source) }, current)
      const recovered = async () => (await more.scene.readReefScene()).paper?.recovery.map(({ id }) => id)
      assert.ok(await keepIn(1, 51) && await keepIn(1, 52) && await keepIn(0, 53, other), 'setup: keep')
      assert.ok(await keepIn(0, 54, other), 'a new postcard for the same drawing')
      assert.equal((await recovered())?.[0], card(53).id, 'keeps the drawing’s old postcard in Recently Deleted')
      assert.ok(await more.scene.changeReefPostcard(await more.scene.readReefScene(), 0, { kind: 'restore', id: card(51).id }, current), 'restore into its place')
      assert.equal((await recovered())?.[0], card(54).id, 'restoring a postcard into a drawing’s place keeps that drawing’s postcard')
      assert.ok(await keepIn(0, 55, other) && await keepIn(0, 56), 'a new standalone postcard over a drawing’s postcard')
      assert.equal((await recovered())?.[0], card(55).id, 'keeps the drawing’s postcard')
      assert.ok(await keepIn(0, 57, other), 'setup: keep')
      const noticed = await more.scene.readReefScene()
      const sceneBeforeNotice = more.device.files.get(postcardFile)
      assert.ok(await more.scene.saveReefNotices(noticed.slots, [null, noticed.slots[1]], current), 'a notice save without that place')
      // #248, round 8: notices are held in memory and never write the scene, so nothing can leave the place out.
      assert.equal(more.device.files.get(postcardFile), sceneBeforeNotice, 'a notice save writes no scene')
      assert.deepEqual((await more.scene.readReefScene()).slots[0]?.postcard, card(57), 'still keeps the postcard in its place')
      assert.ok([51, 52, 53, 54, 55, 56, 57].every((n) => more.device.files.has(postcardPath(card(n).id))), 'and no file was deleted')
      title('Replacing a place that holds any postcard needs a grown-up and keeps the postcard; an update keeps its own')
    }

    // Round 7 #2 (and round 6 P2-4): a postcard scene JS can't fully read is damaged, never stripped. Codex's fixtures: a
    // postcard inside a version 6 recovery wrapper, and version 2 places with a postcard or a malformed value. Nothing deletes
    // a file on its own, and only a readable scene lets a grown-up remove leftovers.
    {
      const sidecar = postcardFolder + card(44).id + '.cutout.png'
      const source = { sessionId: 'gone', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', revision: 'aaaaaaaaaaaaaaaa-1' }
      const emptyPaper = { postcards: [null, null], recovery: [] }
      const reefSnapshotFixture = JSON.parse(JSON.stringify(reefSnapshot.readReefSnapshot({
        document: { strokes: saved.strokes, stickers: [star], guideOpacity: 0.3, stamp: 'star' },
        guideRef: { drawingId: 'tb2-simple-fish', revision: '609185eb1cda71b2-18932' },
      })))
      const fixtures: [string, unknown][] = [
        ['a postcard inside a version 6 recovery wrapper', { version: 6, slots: [{ recoveryKey: 'gone.json', removing: true, friend: { ...source, postcard: card(44) } }, null] }],
        ['a postcard in a version 2 place', { version: 2, slots: [{ ...source, postcard: card(44) }, null] }],
        ['a malformed version 2 place', { version: 2, slots: [{ ...source, revision: 'not-a-revision' }, { ...source, sessionId: 'kept' }] }],
        ['a malformed version 5 place', { version: 5, slots: [{ ...source, revision: 'not-a-revision', postcard: card(44) }, null], paper: emptyPaper }],
        ['an unknown field in a version 5 place', { version: 5, slots: [{ ...source, postcard: card(44), extra: 1 }, null], paper: emptyPaper }],
        ['an unknown field in the paper record', { version: 5, slots: [null, null], paper: { ...emptyPaper, postcards: [card(44), null], extra: 1 } }],
        ['an unknown top-level field', { version: 5, slots: [null, null], paper: { ...emptyPaper, postcards: [card(44), null] }, extra: 1 }],
        ['a removal outside its wrapper', { version: 6, slots: [{ ...source, removing: true }, null] }],
        ['an unknown field in a recovery wrapper', { version: 5, slots: [{ recoveryKey: 'kept.json', extra: 1, friend: source }, null], paper: emptyPaper }],
        // Codex, round 8: a field nested inside an otherwise valid snapshot. Remove leftovers then erased its PNG.
        ['a postcard inside a version 2 snapshot', { version: 2, slots: [{ ...source, snapshot: { ...reefSnapshotFixture, postcard: card(44) } }, null] }],
        // Round 8: version 1 friends never held a snapshot.
        ['a snapshot in a version 1 friend', { version: 1, slots: [{ ...source, snapshot: reefSnapshotFixture }, null] }],
        ['a postcard inside a version 5 stroke', { version: 5, slots: [{ ...source, snapshot: { ...reefSnapshotFixture,
          document: { ...reefSnapshotFixture.document, strokes: [{ ...reefSnapshotFixture.document.strokes[0], postcard: card(44) }] } } }, null], paper: emptyPaper }],
      ]
      for (const [label, fixture] of fixtures) {
        const raw = JSON.stringify(fixture)
        assert.equal(reefSceneRecord.parseScene(raw, true).unreadable, true, `${label}: the strict reader refuses it`)
        const device = nativeEnv({ kv: new Map([[reefSceneKey, postcardScenePointer]]), files: new Map([[postcardFile, raw],
          [postcardPath(card(44).id), postcardBytes(card(44).id)], [sidecar, 'cutout'], [postcardPath(card(45).id), postcardBytes(card(45).id)]]) })
        const app = boot(device)
        const read = await app.scene.readReefScene()
        assert.ok(read.unreadable && app.scene.keptReef(read), `${label}: behind the pointer it is damaged, not stripped`)
        await device.native.sweepExpiredHandoffsInQueue()
        assert.equal(await folderState(app), 'kept', `${label}: kept for Clear all`)
        const shown = recovery(app, true)
        const list = await shown.load()
        shown.unmount()
        assert.ok(message(list, kept) && !findControl(list, 'Try again') && !adultActions(list, 'Remove leftover files').length,
          `${label}: Recently Deleted gives the Clear all guidance, with no per-file removal`)
        assert.equal(await app.scene.changeReefPostcard(read, 0, { kind: 'keep', postcard: card(43) }, current), false, `${label}: a save refuses it`)
        assert.deepEqual(device.nativeRemovals, [], `${label}: native is never asked to remove a file`)
        assert.equal(device.files.get(postcardFile), raw, `${label}: the scene is never replaced`)
        assert.ok([postcardPath(card(44).id), sidecar, postcardPath(card(45).id)].every((uri) => device.files.has(uri)), `${label}: nothing is deleted`)
      }
      // In an old vector-only setting (no postcard file), main's rule stays: one malformed place is left out, its neighbor stays.
      const legacy = reefSceneRecord.parseScene(JSON.stringify(fixtures[2][1]))
      assert.deepEqual(legacy.slots.map((friend) => friend?.sessionId ?? null), [null, 'kept'], 'a vector-only setting keeps the readable neighbor')
      assert.equal(reefSceneRecord.parseScene(JSON.stringify(fixtures[1][1])).unreadable, true, 'but a misplaced postcard field is never stripped there either')
      const v1 = reefSceneRecord.parseScene(JSON.stringify(fixtures.find(([label]) => label === 'a snapshot in a version 1 friend')![1]))
      assert.ok(v1.unreadable && v1.damaged, 'a version 1 setting with a snapshot is damaged, not read with the snapshot dropped')

      // Once the scene reads, launch still deletes nothing. The unnamed picture is a leftover, and a grown-up removes exactly it.
      const device = nativeEnv({ kv: new Map([[reefSceneKey, postcardScenePointer]]), files: new Map([[postcardFile, JSON.stringify(fixtures[0][1])],
        [postcardPath(card(44).id), postcardBytes(card(44).id)], [sidecar, 'cutout'], [postcardPath(card(45).id), postcardBytes(card(45).id)]]) })
      const app = boot(device)
      const fixed = JSON.stringify({ version: 5, slots: [null, null], paper: { postcards: [card(44), null], recovery: [] } })
      device.files.set(postcardFile, fixed)
      await device.native.sweepExpiredHandoffsInQueue()
      assert.ok(device.files.has(postcardPath(card(45).id)), 'launch deletes nothing')
      assert.ok(await app.scene.removeReefLeftovers([card(45).id + '.png'], current))
      assert.deepEqual(device.nativeRemovals, [{ record: fixed, setting: postcardScenePointer, keep: [card(44).id], names: [card(45).id + '.png'] }],
        'native gets every source JS read, what they name, and the exact names')
      assert.ok(device.files.has(sidecar) && device.files.has(postcardPath(card(44).id)), 'a named postcard keeps its picture and sidecar')
      assert.equal(device.files.has(postcardPath(card(45).id)), false, 'the leftover goes')
      title('A postcard scene JS can’t fully read is damaged, never stripped, and nothing deletes a file on its own')
    }

    // Round 8 #2 (#248): strictness is structural. Every object at every level has its own allowed keys, for every version
    // (reefRecordShapes). A stray `postcard`, `paperFile` or unknown key injected at any depth of any record makes it
    // damaged, and no deletion is authorized: no leftover is listed, Remove leftover files refuses, and native refuses too.
    {
      const source = { sessionId: 'gone', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', revision: 'aaaaaaaaaaaaaaaa-1' }
      const snap = JSON.parse(JSON.stringify(reefSnapshot.readReefSnapshot({
        document: { strokes: saved.strokes, stickers: [star], guideOpacity: 0.3, stamp: 'star' },
        guideRef: { drawingId: 'tb2-simple-fish', revision: '609185eb1cda71b2-18932' },
      })))
      const other = { ...source, sessionId: 'other' }
      const wrapper = (friend: object, extra: object = {}) => ({ recoveryKey: 'kept.json', recoveryDate: '2026-01-01T00:00:00.000Z', ...extra, friend })
      const fixtures: [string, Record<string, unknown>][] = [
        ['v1', { version: 1, slots: [source, other] }],
        ['v2', { version: 2, slots: [{ ...source, snapshot: snap, noticed: 'deleted' }, { ...other, snapshot: snap }] }],
        ['v3', { version: 3, slots: [wrapper({ ...source, snapshot: snap }), { ...other, snapshot: snap }] }],
        ['v3 removal', { version: 3, slots: [wrapper({ ...source, snapshot: snap }, { removing: true }), null] }],
        ['v5', { version: 5, slots: [wrapper({ ...source, snapshot: snap, postcard: card(60) }), { ...other, snapshot: snap, postcard: card(61) }],
          paper: { postcards: [null, null], recovery: [card(62)] } }],
        ['v5 placed', { version: 5, slots: [null, null], paper: { postcards: [card(60), card(61)], recovery: [card(62)] } }],
        ['v6', { version: 6, slots: [wrapper({ ...source, snapshot: snap }, { removing: '2026-01-01T00:00:00.000Z' }), null] }],
      ]
      const stray = card(63)
      const injections: [string, unknown][] = [['postcard', stray], ['paperFile', true], ['unexpected', 1]]
      const device = nativeEnv()
      const app = boot(device)
      const pictures = [60, 61, 62, 63].map((n) => postcardPath(card(n).id))
      // Every object in a record, with a way to put a key into it.
      function objects(value: unknown, path: string, found: { path: string; node: Record<string, unknown> }[] = []) {
        if (Array.isArray(value)) value.forEach((item, index) => objects(item, `${path}[${index}]`, found))
        else if (value && typeof value === 'object') {
          found.push({ path, node: value as Record<string, unknown> })
          for (const [key, child] of Object.entries(value)) objects(child, `${path}.${key}`, found)
        }
        return found
      }
      let cases = 0
      for (const [label, fixture] of fixtures) {
        const version = fixture.version as number
        const clean = JSON.stringify(fixture)
        assert.equal(reefSceneRecord.parseScene(clean, true).unreadable, undefined, `${label}: the fixture itself reads`)
        for (const { path } of objects(fixture, 'record')) {
          for (const [key, value] of injections) {
            const mutated = JSON.parse(clean)
            const target = objects(mutated, 'record').find((entry) => entry.path === path)!.node
            // A version 5 friend may hold a postcard: injecting one there is no stray. Nothing else may.
            if (key in target || (key === 'postcard' && version === 5 && 'sessionId' in target)) continue
            target[key] = value
            const raw = JSON.stringify(mutated)
            const where = `${label}: ${key} at ${path}`
            const read = reefSceneRecord.parseScene(raw)
            assert.ok(read.unreadable && read.damaged, `${where}: the record is damaged`)
            assert.ok(reefSceneRecord.parseScene(raw, true).unreadable, `${where}: the strict reader refuses it too`)
            device.kv.clear()
            device.files.clear()
            if (version >= 5) {
              device.kv.set(reefSceneKey, postcardScenePointer)
              device.files.set(postcardFile, raw)
            } else device.kv.set(reefSceneKey, raw)
            for (const uri of pictures) device.files.set(uri, 'picture')
            const folder = await device.native.readReefFolderInQueue()
            assert.equal(folder.state, 'kept', `${where}: no per-file removal`)
            assert.equal(await app.scene.removeReefLeftovers([stray.id + '.png'], current), false, `${where}: Remove leftover files refuses`)
            // Native checks too: a postcard mentioned anywhere in a source is never removed, even by a hand-made request.
            if (key === 'postcard') {
              await assert.rejects(device.paperReview.removeReefFiles(JSON.stringify({
                scene: device.files.get(postcardFile) ?? null, setting: device.kv.get(reefSceneKey) ?? null, keep: [], names: [stray.id + '.png'],
              })), `${where}: native refuses even a hand-made request`)
            }
            assert.ok(pictures.every((uri) => device.files.has(uri)), `${where}: nothing is deleted`)
            cases += 1
          }
          // A stray postcard where a plain value belongs, inside a list, is damage too.
          const mutated = JSON.parse(clean)
          const target = objects(mutated, 'record').find((entry) => entry.path === path)!.node
          const plainKey = Object.keys(target).find((key) => key !== 'version' && (typeof target[key] !== 'object' || target[key] === null))
          if (plainKey) {
            target[plainKey] = [stray]
            const read = reefSceneRecord.parseScene(JSON.stringify(mutated))
            assert.ok(read.unreadable && read.damaged, `${label}: a postcard in a list at ${path}.${plainKey} is damaged`)
            cases += 1
          }
        }
      }
      assert.ok(cases > 150, `every level of every fixture is covered (${cases} cases)`)
      // The table covers every version and every object a record can hold.
      for (const version of [1, 2, 3, 5, 6]) {
        assert.deepEqual(Object.keys(reefSceneRecord.reefRecordShapes(version)).sort(),
          ['document', 'friend', 'guideRef', 'paper', 'postcard', 'recovery', 'scene', 'snapshot', 'sticker', 'stroke'])
      }
      title(`A stray postcard, paperFile or unknown key at any depth of any record version is damaged and authorizes no deletion (${cases} cases)`)
    }

    // P3: one strict ASCII name rule, the same table in JS and Swift (scripts/postcard-native-check.sh passes it to Swift).
    {
      const table = JSON.parse(read('mobile/modules/tracebuddy-ar/tests/postcard-file-names.json')).names as { name: string; owner: string | null; kind: string | null }[]
      assert.ok(table.length >= 30)
      for (const { name, owner, kind } of table) {
        assert.equal(reefPostcardRecord.postcardFileOwner(name) ?? null, owner, `owner of ${JSON.stringify(name)}`)
        assert.equal(reefPostcardRecord.reefFileKind(name) ?? null, kind, `kind of ${JSON.stringify(name)}`)
      }
      assert.match(read('scripts/postcard-native-check.sh'), /postcard-check" mobile\/modules\/tracebuddy-ar\/tests\/postcard-file-names\.json/)
      // A name the rule doesn't own is never deleted automatically, and (round 8) never one by one: Clear all removes it.
      const app = boot()
      assert.ok(await app.scene.changeReefPostcard(await app.scene.readReefScene(), 0, { kind: 'keep', postcard: card(49) }, current), 'setup: keep')
      const lettered = '6D1E9A7C-3B2F-4E8A-9C1D-2F4B5A6C7D8E'
      const strays = [lettered + '..png', lettered + '.Cutout.png', lettered.toLowerCase() + '.png', lettered + '.png.tmp']
      for (const name of strays) app.device.files.set(postcardFolder + name, 'not ours')
      await app.device.native.sweepExpiredHandoffsInQueue()
      assert.ok(strays.every((name) => app.device.files.has(postcardFolder + name)), 'files that aren’t strictly a postcard’s stay')
      const found = await app.device.native.readReefFolderInQueue()
      assert.ok(found.state === 'readable' && !found.leftovers.length && [...found.kept].sort().join() === [...strays].sort().join(), 'each is left for Clear all')
      // Native refuses a name that belongs to a postcard the scene names, anything that isn't a plain entry, and any name the
      // strict rules don't recognise.
      const request = (names: string[]) => JSON.stringify({ ...found.state === 'readable' && found.sources, keep: found.state === 'readable' ? found.keep : [], names })
      for (const name of [card(49).id + '.png', card(49).id + '.cutout.png', 'scene.json', '../escape.png', 'a/b.png', '', ...strays]) {
        await assert.rejects(app.device.paperReview.removeReefFiles(request([name])), `native refuses ${JSON.stringify(name)}`)
      }
      assert.ok(app.device.files.has(postcardPath(card(49).id)), 'and the named postcard stays')
      title('Swift and JS own exactly the same postcard file names, and never delete one they don’t')
    }

    // The round 7 property: whatever the Recently Deleted copy, an interrupted removal, the scene file and the pointer,
    // opening Grown-ups, opening Recently Deleted, visiting the reef and launching never delete any reef file. Every file is
    // either listed under a postcard or counted as a leftover (or the whole folder is kept for Clear all), and Grown-ups'
    // backup note shows whenever any file besides a readable scene is there.
    {
      type Copy = 'present' | 'missing' | 'damaged'
      async function base(copy: Copy, interrupted: boolean) {
        const app = boot()
        const { scene, device } = app
        for (const drawing of [saved, other]) assert.ok(await device.library.saveNewDrawing(drawing), 'setup: save')
        const keep = async (slot: 0 | 1, n: number, source?: SavedPracticeSession) => assert.ok(await scene.changeReefPostcard(await scene.readReefScene(),
          slot, { kind: 'keep', postcard: card(n), source: source && scene.reefSource(source) }, current), 'setup: keep')
        await keep(0, 46, saved)
        await keep(1, 47)
        await keep(1, 48, other)
        device.files.set(postcardFolder + card(46).id + '.cutout.png', 'cutout')
        device.files.set(postcardFolder + card(47).id + '.png.tmp', 'a temporary file')
        // What a Remove postcard for good whose deletion failed leaves: a picture no scene names.
        device.files.set(postcardPath(card(50).id), postcardBytes(card(50).id))
        for (const drawing of [saved, ...interrupted ? [other] : []]) assert.ok(await device.library.deleteDrawing(drawing.sessionId), 'setup: delete')
        const items = (await device.library.readRecentlyDeleted()).items
        if (interrupted) await interruptedRemoval(device, items.find(({ session }) => session.sessionId === other.sessionId)!)
        const savedKey = items.find(({ session }) => session.sessionId === saved.sessionId)!.key
        for (const uri of copiesOf(device, savedKey)) {
          if (copy === 'missing') device.files.delete(uri)
          if (copy === 'damaged') device.files.set(uri, '{torn')
        }
        return device
      }
      const reefFiles = (device: ReturnType<typeof nativeEnv>) => [...device.files.keys()].filter((uri) => uri.startsWith(postcardFolder)).sort()
      let runs = 0
      for (const copy of ['present', 'missing', 'damaged'] as const) {
        for (const interrupted of [false, true]) {
          const device = await base(copy, interrupted)
          assert.ok(!fileScene(device).unreadable, 'setup: a readable scene')
          for (const sceneFile of ['readable', 'damaged', 'newer'] as const) {
            for (const pointer of [true, false]) {
              const record = JSON.parse(device.files.get(postcardFile)!)
              if (sceneFile === 'damaged') record.paper.recovery[0] = { ...record.paper.recovery[0], extra: true }
              if (sceneFile === 'newer') record.version = 8
              const kv = new Map(device.kv)
              if (!pointer) kv.delete(reefSceneKey)
              const files = new Map(device.files).set(postcardFile, JSON.stringify(record))
              const label = `${copy} copy, ${interrupted ? 'an interrupted removal, ' : ''}${sceneFile} scene, ${pointer ? 'pointer' : 'no pointer'}`
              for (const actions of [['grown-ups', 'reef'], ['launch'], ['recently-deleted'], ['launch', 'recently-deleted']] as const) {
                const app = boot(nativeEnv({ kv: new Map(kv), files: new Map(files) }))
                const before = reefFiles(app.device)
                assert.ok(before.length > 1, 'setup: pictures on disk')
                let tree: Node[] | undefined
                for (const action of actions) {
                  if (action === 'grown-ups') assert.ok(await app.scene.hasStoredPostcards(), `${label}: Grown-ups notes the files`)
                  if (action === 'launch') await app.device.native.sweepExpiredHandoffsInQueue()
                  if (action === 'reef') {
                    const reef = mountScreen(app, { paper: true })
                    await reef.load()
                    reef.unmount()
                  }
                  if (action === 'recently-deleted') {
                    const view = recovery(app, false, [], undefined, false)
                    tree = await view.load()
                    view.unmount()
                  }
                }
                const steps = `${label}, ${actions.join(' then ')}`
                assert.deepEqual(reefFiles(app.device), before, `${steps}: no reef file is deleted`)
                assert.deepEqual(app.device.nativeRemovals, [], `${steps}: native is never asked to remove one`)
                // Round 8 (#248): no visit or launch writes the scene, or begins a native write.
                assert.deepEqual([app.device.kv.get(reefSceneKey), app.device.files.get(postcardFile)], [kv.get(reefSceneKey), files.get(postcardFile)],
                  `${steps}: the setting and the scene file are byte for byte the same`)
                assert.deepEqual(app.device.nativeWrites, [], `${steps}: no scene write begins`)
                if (tree) {
                  const folder = await app.device.native.readReefFolderInQueue()
                  if (folder.state === 'kept') assert.ok(message(tree, kept), `${steps}: a kept folder gets the Clear all guidance`)
                  else {
                    assert.equal(folder.state, 'readable', `${steps}: the folder reads`)
                    const leftovers = folder.state === 'readable' ? folder.leftovers : []
                    const unlisted = folder.state === 'readable' ? folder.kept : []
                    const shown = listed(tree)
                    for (const uri of before.filter((path) => path !== postcardFile)) {
                      const name = uri.slice(postcardFolder.length).split('/')[0]
                      const owner = reefPostcardRecord.postcardFileOwner(name)
                      const asPostcard = Boolean(owner && shown.includes(owner))
                      assert.ok(asPostcard || leftovers.includes(name) || unlisted.includes(name),
                        `${steps}: ${name} is listed under its postcard, counted as a leftover, or left for Clear all`)
                      // Round 8, P2-3: the same file never shows as both a postcard and a leftover.
                      assert.ok(!(asPostcard && leftovers.includes(name)), `${steps}: ${name} is never both a postcard and a leftover`)
                    }
                    assert.ok(leftovers.length > 0, `${steps}: setup: leftovers`)
                    assert.ok(tree.some(({ props }) => typeof props.children === 'string'
                      && /from the reef (?:is|are) still on this device\. Remove (?:it|them)\?$/.test(props.children)), `${steps}: the leftover count is shown`)
                    if (unlisted.length) {
                      assert.ok(tree.some(({ props }) => typeof props.children === 'string'
                        && /still on this device\. Only Clear all local work in Grown-ups removes (?:it|them)\.$/.test(props.children)), `${steps}: the Clear all line is shown`)
                    }
                  }
                }
                runs += 1
              }
            }
          }
        }
      }
      assert.equal(runs, 3 * 2 * 3 * 2 * 4)
      title('Across copy, interrupted removal, scene and pointer states, no automatic path deletes a reef file, and every file is listed, counted or kept')
    }

    // Round 7, P2-1: a save never silently drops a postcard the scene file on disk names. A restore brought back the folder
    // without its pointer; the first save carries the restored postcard to Recently Deleted.
    {
      const first = boot()
      assert.ok(await first.scene.changeReefPostcard(await first.scene.readReefScene(), 0, { kind: 'keep', postcard: card(60) }, current), 'setup: keep')
      const reefOnly = new Map([...first.device.files].filter(([uri]) => uri.startsWith(postcardFolder)))
      const app = boot(nativeEnv({ kv: new Map(), files: new Map(reefOnly) }))
      assert.equal(await folderState(app), 'clean', 'before the save, the picture the restored scene file names is never a leftover')
      assert.deepEqual((await app.scene.readReefScene()).paper, { postcards: [null, null], recovery: [card(60)] },
        'and Recently Deleted already lists it (round 9), without a write')
      assert.deepEqual(app.device.nativeWrites, [])
      assert.ok(await app.scene.changeReefPostcard(await app.scene.readReefScene(), 0, { kind: 'keep', postcard: card(61) }, current), 'the save lands')
      assert.deepEqual((await app.scene.readReefScene()).paper, { postcards: [card(61), null], recovery: [card(60)] }, 'the restored postcard is in Recently Deleted')
      assert.ok([60, 61].every((n) => app.device.files.has(postcardPath(card(n).id))), 'both pictures stay')
      assert.equal(await folderState(app), 'clean', 'and the scene names both')
      // Round 10 (Codex P2-2): a postcard the file names is carried even when its picture is gone. It stays named, listed in
      // Recently Deleted, and only a grown-up's Remove postcard for good takes the name out.
      const gone = boot(nativeEnv({ kv: new Map(), files: new Map([...reefOnly].filter(([uri]) => uri !== postcardPath(card(60).id))) }))
      assert.ok(await gone.scene.changeReefPostcard(await gone.scene.readReefScene(), 0, { kind: 'keep', postcard: card(61) }, current), 'the save lands')
      assert.deepEqual((await gone.scene.readReefScene()).paper, { postcards: [card(61), null], recovery: [card(60)] },
        'a postcard whose picture is gone is still carried')
      title('A save carries a restored postcard to Recently Deleted instead of dropping it')
    }

    // Round 7, CodeRabbit r5023253038: Remove leftover files checks the grown-up's approval again right before native
    // removes anything. An approval that ended while the folder was read (backgrounded, lost focus) removes nothing.
    {
      const app = boot()
      assert.ok(await app.scene.changeReefPostcard(await app.scene.readReefScene(), 0, { kind: 'keep', postcard: card(66) }, current), 'setup: keep')
      const stray = postcardPath(card(69).id)
      app.device.files.set(stray, 'a leftover')
      const found = await app.device.native.readReefFolderInQueue()
      const listed = found.state === 'readable' ? found.leftovers : []
      assert.deepEqual(listed, [card(69).id + '.png'], 'setup: one leftover')
      let live = true
      app.device.faults.readGate = (uri) => { if (uri.includes('/.reef')) live = false; return undefined }
      assert.equal(await app.scene.removeReefLeftovers(listed, () => live), false, 'an approval that ends during the read is cancelled')
      app.device.faults.readGate = undefined
      assert.ok(app.device.files.has(stray), 'nothing is removed')
      assert.deepEqual(app.device.nativeRemovals, [], 'native is never asked')
      assert.equal(await app.scene.removeReefLeftovers(listed, current), true, 'a fresh approval removes it')
      assert.equal(app.device.files.has(stray), false)
      title('Remove leftover files is cancelled if the grown-up’s approval ends before native removes anything')
    }

    // Round 8, P2-1 (#248): the scene writer stages under names of its own (the fake models TraceBuddyPostcardFile.write).
    // An interrupted write leaves them; no visit or launch writes, and a later save never removes or replaces them. They
    // show as leftover files a grown-up removes, staging folder included.
    {
      const app = boot()
      const { scene, device } = app
      assert.ok(await device.library.saveNewDrawing(saved), 'setup: save')
      assert.ok(await scene.changeReefPostcard(await scene.readReefScene(), 0,
        { kind: 'keep', postcard: card(70), source: scene.reefSource(saved) }, current), 'setup: keep')
      const committed = device.files.get(postcardFile)
      device.faults.postcardWriteStops = (step) => step === 'ready'
      await assert.rejects(scene.changeReefPostcard(await scene.readReefScene(), 1, { kind: 'keep', postcard: card(71) }, current), /killed/)
      device.faults.postcardWriteStops = undefined
      const left = () => [...device.files.keys()].filter((uri) => uri.startsWith(postcardFolder + '.staging-') || /\/scene\.[0-9A-F-]{36}\.ready$/.test(uri))
      const stranded = left()
      assert.equal(stranded.length, 2, 'the interrupted write left its staging folder and finished scene')
      assert.equal(device.files.get(postcardFile), committed, 'and the committed scene is unchanged')
      const relaunched = boot(nativeEnv({ kv: new Map(device.kv), files: device.files }))
      await relaunched.device.native.sweepExpiredHandoffsInQueue()
      const reef = mountScreen(relaunched, { paper: true })
      await reef.load()
      reef.unmount()
      const visit = recovery(relaunched, true)
      let list = await visit.load()
      assert.deepEqual(relaunched.device.nativeWrites, [], 'launch and the visits begin no scene write')
      assert.deepEqual(left(), stranded, 'what the interrupted write left is still there')
      assert.ok(message(list, '2 files from the reef are still on this device. Remove them?'),
        'Recently Deleted counts the staging folder (the postcard inside it included) and the finished scene as files')
      // A save beside them never removes or replaces them.
      assert.ok(await relaunched.scene.changeReefPostcard(await relaunched.scene.readReefScene(), 1, { kind: 'keep', postcard: card(72) }, current), 'a later save')
      assert.ok(stranded.every((uri) => device.files.has(uri)) && left().length === 2, 'a later save leaves another write’s staging alone')
      list = await visit.reload()
      confirm(adultActions(list, 'Remove leftover files')[0])
      await visit.load()
      list = await visit.load()
      assert.deepEqual(left(), [], 'Remove leftover files removes the staging folder and finished scene')
      assert.ok([70, 72].every((n) => device.files.has(postcardPath(card(n).id))), 'and leaves every named postcard')
      assert.equal(adultActions(list, 'Remove leftover files').length, 0)
      visit.unmount()
      title('An interrupted scene write leaves its own staging; nothing but a grown-up’s Remove leftover files removes it')
    }

    // Round 8, P2-3 (#248): leftovers are entries no readable source names. A readable inline v5 setting (no pointer) names its
    // postcard, so its picture is shown as a postcard and never also as a leftover, and native refuses its removal.
    {
      const inline = JSON.stringify({ version: 5, slots: [null, null], paper: { postcards: [card(73), null], recovery: [card(74)] } })
      const device = nativeEnv({ kv: new Map([[reefSceneKey, inline]]), files: new Map([
        [postcardPath(card(73).id), postcardBytes(card(73).id)], [postcardPath(card(74).id), postcardBytes(card(74).id)],
        [postcardPath(card(75).id), postcardBytes(card(75).id)],
      ]) })
      const app = boot(device)
      const folder = await device.native.readReefFolderInQueue()
      assert.ok(folder.state === 'readable' && folder.sources.setting === inline && folder.sources.scene === null, 'setup: the inline setting is a source')
      assert.ok(folder.state === 'readable' && [...folder.keep].sort().join() === [card(73).id, card(74).id].sort().join(), 'it names both postcards')
      assert.ok(folder.state === 'readable' && folder.leftovers.join() === card(75).id + '.png', 'only the picture nothing names is a leftover')
      const shown = recovery(app, true)
      const list = await shown.load()
      shown.unmount()
      assert.deepEqual(listed(list), [card(74).id], 'Recently Deleted shows the recovered postcard')
      assert.ok(message(list, '1 picture from the reef is still on this device. Remove it?'), 'and counts one leftover, not three')
      // Native gets the setting's exact bytes and checks what it names, whatever JS asks.
      for (const keep of [[], [card(73).id, card(74).id]]) {
        await assert.rejects(device.paperReview.removeReefFiles(JSON.stringify({ scene: null, setting: inline, keep, names: [card(73).id + '.png'] })),
          `native refuses a postcard the inline setting names (keep ${keep.length})`)
      }
      await assert.rejects(device.paperReview.removeReefFiles(JSON.stringify({ scene: null, keep: [], names: [card(75).id + '.png'] })),
        'native refuses a request missing a source')
      await assert.rejects(device.paperReview.removeReefFiles(JSON.stringify({ scene: null, setting: inline, keep: [card(73).id, card(74).id], names: [card(75).id + '.png'], skip: true })),
        'or one with anything extra')
      await assert.rejects(device.paperReview.removeReefFiles(JSON.stringify({ scene: null, setting: inline, keep: [card(73).id], names: [card(75).id + '.png'] })),
        'or a keep set that leaves out a postcard the setting names, even for a file nothing names')
      await assert.rejects(device.paperReview.removeReefFiles(JSON.stringify({ scene: null, setting: postcardScenePointer, keep: [], names: [card(75).id + '.png'] })),
        'and a pointer without its scene')
      assert.ok(await app.scene.removeReefLeftovers([card(75).id + '.png'], current), 'a grown-up removes the real leftover')
      assert.deepEqual(device.nativeRemovals.at(-1), { record: null, setting: inline, keep: [card(73).id, card(74).id], names: [card(75).id + '.png'] },
        'with the exact bytes of every source')
      assert.ok([73, 74].every((n) => device.files.has(postcardPath(card(n).id))) && !device.files.has(postcardPath(card(75).id)), 'exactly it goes')
      // Any source this build can't read: no per-file removal at all.
      device.kv.set(reefSceneKey, inline.replace('"recovery"', '"recovery","extra":1,"x"'))
      device.files.set(postcardPath(card(75).id), postcardBytes(card(75).id))
      assert.equal((await device.native.readReefFolderInQueue()).state, 'kept', 'an unreadable setting allows no per-file removal')
      assert.equal(await app.scene.removeReefLeftovers([card(75).id + '.png'], current), false)
      assert.ok(device.files.has(postcardPath(card(75).id)))
      title('Leftovers respect every readable source: an inline setting’s postcard is never both a postcard and a leftover')
    }

    // Round 9, I1 (#248, Codex P2-1): a write never shrinks the set of postcards the readable sources name. A is in an inline v5
    // setting, B in a readable scene file with no pointer. Moving A to Recently Deleted migrates to the file in three steps: the
    // reef as it was (A and B), the pointer, then the new record. An interruption at any step leaves both named and listed.
    {
      const A = card(80)
      const B = card(81)
      const inline = JSON.stringify({ version: 5, slots: [null, null], paper: { postcards: [A, null], recovery: [] } })
      const dormant = JSON.stringify({ version: 5, slots: [null, null], paper: { postcards: [null, null], recovery: [B] } })
      const setup = () => nativeEnv({ kv: new Map([[reefSceneKey, inline]]), files: new Map([
        [postcardFile, dormant], [postcardPath(A.id), postcardBytes(A.id)], [postcardPath(B.id), postcardBytes(B.id)],
      ]) })
      const named = async (device: ReturnType<typeof nativeEnv>) => {
        const relaunched = boot(nativeEnv({ kv: new Map(device.kv), files: new Map(device.files) }))
        const folder = await relaunched.device.native.readReefFolderInQueue()
        const ids = reefSceneRecord.referencedPostcards(await relaunched.scene.readReefScene()).map(({ id }) => id)
        return { folder, ids, relaunched }
      }
      // Each kill point of the move: the first (legacy) write's steps, the pointer, the second write's steps.
      const points: [string, (device: ReturnType<typeof nativeEnv>) => void][] = [
        ...(['staged', 'ready', 'image'] as const).flatMap((step) => [1, 2].map((write) => [`write ${write} at ${step}`,
          (device: ReturnType<typeof nativeEnv>) => { device.faults.postcardWriteStops = (at) => at === step && device.nativeWrites.length === write }] as [string, (device: ReturnType<typeof nativeEnv>) => void])),
        ['the pointer', (device) => { device.faults.setFails = (key) => key === reefSceneKey }],
        ['the second write failing', (device) => { device.faults.writeFails = (uri) => uri === postcardFile && device.nativeWrites.length === 2 }],
        // Round 10 (Codex P2-1): the first write reports saved but never lands (power loss, a file system that lies). The
        // pointer must not move to the old file, alone or when the second write then fails.
        ['the first write lost', (device) => { device.faults.postcardWriteLost = () => device.nativeWrites.length === 1 }],
        ['the first write lost, then the second failing', (device) => {
          device.faults.postcardWriteLost = () => device.nativeWrites.length === 1
          device.faults.writeFails = (uri) => uri === postcardFile && device.nativeWrites.length === 2
        }],
      ]
      for (const [label, fault] of points) {
        const device = setup()
        const app = boot(device)
        const before = await app.scene.readReefScene()
        assert.deepEqual(reefSceneRecord.referencedPostcards(before).map(({ id }) => id).sort(), [A.id, B.id].sort(), `${label}: setup: both are shown`)
        fault(device)
        const moved = await app.scene.changeReefPostcard(before, 0, { kind: 'remove', id: A.id }, current).catch(() => false)
        device.faults.postcardWriteStops = undefined
        device.faults.setFails = undefined
        device.faults.writeFails = undefined
        device.faults.postcardWriteLost = undefined
        assert.equal(moved, false, `${label}: the move doesn't report success`)
        if (label.startsWith('the first write lost')) {
          assert.equal(device.kv.get(reefSceneKey), inline, `${label}: the pointer never moves to a file that wasn’t read back`)
          assert.equal(device.nativeWrites.length, 1, `${label}: and nothing more is written`)
        }
        const { folder, ids, relaunched } = await named(device)
        assert.ok(folder.state === 'readable' && [A.id, B.id].every((id) => folder.keep.includes(id)), `${label}: a readable source still names both`)
        assert.ok(folder.state === 'readable' && ![A, B].some(({ id }) => folder.leftovers.includes(id + '.png') || folder.kept.includes(id + '.png')),
          `${label}: neither picture is a leftover or left to Clear all`)
        assert.deepEqual([...ids].sort(), [A.id, B.id].sort(), `${label}: and the reef still shows both`)
        // Trying the move again finishes it, and both stay named.
        const retried = await relaunched.scene.changeReefPostcard(await relaunched.scene.readReefScene(), 0, { kind: 'remove', id: A.id }, current)
        assert.ok(retried, `${label}: the move can be done again`)
        const done = (await relaunched.scene.readReefScene()).paper
        assert.ok(done && [A.id, B.id].every((id) => done.recovery.some((other) => other.id === id)), `${label}: both are in Recently Deleted`)
      }
      // Uninterrupted, the move lands with both named, and the first record held both.
      const device = setup()
      const app = boot(device)
      assert.ok(await app.scene.changeReefPostcard(await app.scene.readReefScene(), 0, { kind: 'remove', id: A.id }, current))
      assert.equal(device.nativeWrites.length, 2)
      assert.deepEqual(reefSceneRecord.referencedPostcards(reefSceneRecord.parseScene(device.nativeWrites[0])).map(({ id }) => id).sort(),
        [A.id, B.id].sort(), 'the first record of the migration is the reef as it was, both postcards named')
      title('A migration interrupted at any step leaves every postcard named and listed (I1)')
    }

    // Round 11 (#248, Codex P2-1; CodeRabbit r5025713836): an older reef with a malformed screen-fish place still opens, because
    // its reader leaves that place empty, as main does. The first postcard save writes the reef as it reads, never the raw
    // setting, so the strict read-back accepts it and postcard saves never lock. A record that doesn't read back as written is
    // never published at scene.json, and the next attempt starts clean.
    {
      const source = { sessionId: 'gone', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', revision: 'aaaaaaaaaaaaaaaa-1' }
      const malformed = JSON.stringify({ version: 2, slots: [{ ...source, revision: 'not-a-revision' }, { ...source, sessionId: 'kept' }] })
      const device = nativeEnv({ kv: new Map([[reefSceneKey, malformed]]) })
      const app = boot(device)
      const shown = await app.scene.readReefScene()
      assert.ok(!shown.unreadable && shown.slots[0] === null && shown.slots[1]?.sessionId === 'kept', 'setup: it opens, the malformed place empty')
      assert.ok(await app.scene.changeReefPostcard(shown, 0, { kind: 'keep', postcard: card(93) }, current), 'the first postcard save lands')
      assert.equal(device.kv.get(reefSceneKey), postcardScenePointer, 'the pointer moved')
      assert.ok(!reefSceneRecord.parseScene(device.files.get(postcardFile)!, true).unreadable, 'to a file that reads strictly')
      assert.ok(!device.nativeWrites.some((record) => record.includes('not-a-revision')), 'the malformed place was never written')
      const after = await app.scene.readReefScene()
      assert.ok(!app.scene.postcardsLocked(after) && after.paper?.postcards[0]?.id === card(93).id && after.slots[1]?.sessionId === 'kept',
        'the postcard is in the reef beside the other fish, and nothing is locked')
      assert.ok(await app.scene.changeReefPostcard(after, 0, { kind: 'remove', id: card(93).id }, current), 'the next postcard save lands too')

      const failing = nativeEnv({ kv: new Map([[reefSceneKey, malformed]]) })
      const second = boot(failing)
      failing.faults.stagedReadBackDiffers = () => failing.nativeWrites.length === 1
      assert.equal(await second.scene.changeReefPostcard(await second.scene.readReefScene(), 0, { kind: 'keep', postcard: card(94) }, current)
        .catch(() => false), false, 'a first record that doesn’t read back as written is refused')
      failing.faults.stagedReadBackDiffers = undefined
      assert.equal(failing.kv.get(reefSceneKey), malformed, 'the setting stays in force')
      assert.ok(!failing.files.has(postcardFile), 'nothing was published at scene.json')
      assert.ok(![...failing.files.keys()].some((uri) => uri.startsWith(postcardFolder) && /\.ready$|\.staging-/.test(uri)), 'and the write left none of its own staging')
      const reread = await second.scene.readReefScene()
      assert.ok(!second.scene.postcardsLocked(reread) && !reread.dormant, 'postcard saves aren’t locked')
      assert.ok(await second.scene.changeReefPostcard(reread, 0, { kind: 'keep', postcard: card(94) }, current), 'and the next attempt lands')
      assert.equal(failing.kv.get(reefSceneKey), postcardScenePointer)
      title('An older reef with a malformed screen-fish place takes its first postcard, and a record that doesn’t read back is never published')
    }

    // Round 12 (#248, Codex P2): the reader fills defaults and clamps values, so a screen fish can read larger than it was
    // stored. Every snapshot read from a record is written back exactly as stored, and every record is checked by the parse
    // that reads it back before native sees it, so a reef that opens always takes its first postcard, and nothing locks.
    const snapshotLimit = 256 * 1024
    const fishSource = (sessionId: string) => ({ sessionId, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', revision: 'aaaaaaaaaaaaaaaa-1' })
    /** A stored snapshot exactly `length` long whose second stroke leaves out its opacity, as Codex's legacy fixture does. */
    const nearLimitSnapshot = (length: number, missingOpacity = true) => {
      const stroke = () => ({ path: 'M 0 0 L 10 10', color: '#123456', width: 4, opacity: 0.8, mode: 'draw' }) as Record<string, unknown>
      const second = stroke()
      if (missingOpacity) delete second.opacity
      const strokes = [stroke(), second]
      const snapshot = { document: { strokes, stickers: [], guideOpacity: 0.5 } }
      strokes[0].path += ' '.repeat(length - JSON.stringify(snapshot).length)
      assert.equal(JSON.stringify(snapshot).length, length, 'setup: the stored snapshot’s length')
      return snapshot
    }
    {
      const stored = nearLimitSnapshot(262_140)
      const setting = JSON.stringify({ version: 2, slots: [{ ...fishSource('big'), snapshot: stored }, null] })
      const A = card(95)
      const device = nativeEnv({ kv: new Map([[reefSceneKey, setting]]) })
      const app = boot(device)
      const shown = await app.scene.readReefScene()
      const fish = shown.slots[0]
      assert.ok(!shown.unreadable && fish?.snapshot, 'setup: the reef opens with the screen fish')
      assert.equal(JSON.stringify(fish.snapshot).length, 262_154, 'setup: as read, its opacity filled in, it is past the 262,144 limit (Codex’s repro)')
      // The first record is checked too. A save whose own record leaves the fish out still writes the reef as it was first.
      const replacing = nativeEnv({ kv: new Map([[reefSceneKey, setting]]), files: new Map([[postcardPath(A.id), postcardBytes(A.id)]]) })
      const outcome = await replacing.native.writeLocalSettingInQueue(reefSceneKey,
        JSON.stringify({ version: 5, slots: [null, null], paper: { postcards: [null, null], recovery: [A] } }), current).catch((error: unknown) => error)
      const replaced = boot(nativeEnv({ kv: new Map(replacing.kv), files: new Map(replacing.files) }))
      assert.ok(!replaced.scene.postcardsLocked(await replaced.scene.readReefScene()), 'a save that replaces the fish locks nothing')
      assert.equal(outcome, true, 'and it lands')
      assert.deepEqual(JSON.parse(replacing.nativeWrites[0]).slots[0].snapshot, stored, 'its first record holds the fish exactly as stored')
      assert.ok(await app.scene.changeReefPostcard(shown, 1, { kind: 'keep', postcard: A }, current), 'the first postcard save lands')
      assert.equal(device.kv.get(reefSceneKey), postcardScenePointer, 'the pointer moved')
      assert.equal(device.nativeWrites.length, 2, 'setup: the first record, then the record')
      for (const [index, record] of device.nativeWrites.entries()) {
        assert.ok(!reefSceneRecord.parseScene(record, true).unreadable, `write ${index + 1} reads strictly`)
        assert.deepEqual(JSON.parse(record).slots[0].snapshot, stored, `write ${index + 1} holds the fish exactly as stored`)
      }
      const relaunched = boot(nativeEnv({ kv: new Map(device.kv), files: new Map(device.files) }))
      const after = await relaunched.scene.readReefScene()
      assert.ok(!after.unreadable && !relaunched.scene.postcardsLocked(after), 'after a relaunch nothing is locked')
      assert.deepEqual(after.slots[0]?.snapshot, fish.snapshot, 'and the fish is the one the reef showed')
      assert.equal(after.paper?.postcards[1]?.id, A.id)
      assert.ok(await relaunched.scene.changeReefPostcard(after, 1, { kind: 'remove', id: A.id }, current), 'the next postcard save lands too')
      assert.deepEqual(JSON.parse(relaunched.device.nativeWrites.at(-1)!).slots[0].snapshot, stored, 'still exactly as stored')
      // A snapshot made from a drawing has no stored form, so it is checked at the size it is written.
      assert.throws(() => reefSnapshot.newReefSnapshot(stored), reefSnapshot.ReefSnapshotTooLargeError, 'a new snapshot written past the limit is too large to join')
      assert.ok(reefSnapshot.readReefSnapshot(stored), 'while the stored one still reads')
      assert.ok(reefSnapshot.newReefSnapshot(nearLimitSnapshot(262_140, false)), 'and a new one that fits as written joins')
      title('A screen fish that reads larger than it was stored keeps its place: the first postcard save writes it as stored (Codex’s repro)')
    }

    // The gate itself: a record that wouldn't pass the parse that reads it back is refused before anything is written, in
    // each branch, and the next save isn't locked.
    {
      const oversize = JSON.stringify({ version: 5, slots: [{ ...fishSource('over'), snapshot: nearLimitSnapshot(snapshotLimit + 1, false) }, null],
        paper: { postcards: [null, null], recovery: [] } })
      const empty = JSON.stringify({ version: 5, slots: [null, null], paper: { postcards: [null, null], recovery: [] } })
      const refused = async (device: ReturnType<typeof nativeEnv>, record: string, label: string) => {
        const setting = device.kv.get(reefSceneKey)
        const files = new Map(device.files)
        await assert.rejects(device.native.writeLocalSettingInQueue(reefSceneKey, record, current), reefPostcardRecord.isReefRecordRefused, `${label}: it is refused`)
        assert.equal(device.kv.get(reefSceneKey), setting, `${label}: the setting is unchanged`)
        assert.deepEqual(device.nativeWrites, [], `${label}: native is never called`)
        assert.deepEqual(device.files, files, `${label}: and nothing is on disk that wasn’t`)
        const app = boot(device)
        assert.ok(!app.scene.postcardsLocked(await app.scene.readReefScene()), `${label}: nothing is locked`)
      }
      const pointed = nativeEnv({ kv: new Map([[reefSceneKey, postcardScenePointer]]), files: new Map([[postcardFile, empty]]) })
      await refused(pointed, oversize, 'the file in force')
      // A vector-only record bound for the file is read back strictly there, so a place its setting reader would leave empty
      // is refused, not published.
      await refused(pointed, JSON.stringify({ version: 2, slots: [{ ...fishSource('kept'), revision: 'not-a-revision' }, null] }), 'the file in force, a vector-only record')
      assert.ok(await pointed.native.writeLocalSettingInQueue(reefSceneKey, empty, current), 'the file in force: the next save lands')
      const migrating = nativeEnv({ kv: new Map([[reefSceneKey, '{"version":2,"slots":[null,null]}']]) })
      await refused(migrating, oversize, 'a migration')
      assert.ok(await migrating.native.writeLocalSettingInQueue(reefSceneKey, empty, current), 'a migration: the next save lands')
      const setting = nativeEnv({ kv: new Map([[reefSceneKey, '{"version":2,"slots":[null,null]}']]) })
      await refused(setting, '{"version":2,"slots":[null,null,null]}', 'the setting')
      assert.ok(await setting.native.writeLocalSettingInQueue(reefSceneKey, '{"version":2,"slots":[null,null]}', current), 'the setting: the next save lands')
      // The setting is read back by its own reader, which leaves a malformed older place empty, so putting an older setting
      // back as it was (drawing recovery's cancel) still works.
      const older = JSON.stringify({ version: 2, slots: [{ ...fishSource('kept'), revision: 'not-a-revision' }, null] })
      assert.ok(await setting.native.writeLocalSettingInQueue(reefSceneKey, older, current), 'an older setting can be put back as it was')
      assert.equal(setting.kv.get(reefSceneKey), older)
      title('A record that wouldn’t pass the parse that reads it back is refused before anything is written, and nothing locks')
    }

    // A property check over generated older settings (version 1 to 3): missing and out-of-range stroke values, stickers whose
    // id and label the reader replaces, stamps and guides it drops, malformed places, recovery entries, and snapshots stored
    // within 40 characters of the limit. Every reef that opens takes its first postcard with every screen fish it showed, and
    // every record written reads strictly; a save that didn't land would have to be refused before any write, unlocked.
    {
      let seed = 24812
      const random = () => {
        seed = (seed + 0x6D2B79F5) | 0
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296
      }
      const pick = <T,>(items: readonly T[]) => items[Math.floor(random() * items.length)]
      const maybe = (chance: number) => random() < chance
      const word = (max: number) => 'x'.repeat(Math.floor(random() * (max + 1)))
      const stroke = () => {
        const value: Record<string, unknown> = { path: 'M 0 0 L 10 10' + ' L 20 5'.repeat(Math.floor(random() * 4)), width: pick([1e-300, 0.0001, 1, 4, 999]) }
        if (maybe(0.8)) value.color = pick(['#123', '#123456', 'red', 'rgba(1,2,3,0.5)'])
        if (maybe(0.7)) value.opacity = pick([0, 0.01, 0.5, 0.9, 1, 3, 'x'])
        if (maybe(0.7)) value.mode = pick(['draw', 'erase', 'other'])
        if (maybe(0.2)) value.kind = 'fill'
        if (maybe(0.2)) value.blend = pick(['multiply', 'normal'])
        if (maybe(0.2)) value.lessonStep = pick([0, 3, -1, 1.5])
        if (maybe(0.2)) value.dasharray = pick([[1, 2], ['a'], []])
        return value
      }
      const sticker = () => ({ kind: 'shape', svg: pick(practiceStickerShapes).svg, stickerId: word(30), label: word(30),
        x: random() * 100, y: random() * 100, width: 40, height: 40, opacity: random(), rotation: pick([0, 45]) })
      const snapshot = () => {
        const strokes = Array.from({ length: 1 + Math.floor(random() * 4) }, stroke)
        const value = { document: { strokes, stickers: Array.from({ length: Math.floor(random() * 3) }, sticker), guideOpacity: pick([0, 0.4, 1]),
          ...(maybe(0.3) && { guideHidden: pick([true, false]) }), ...(maybe(0.3) && { stamp: pick(['star', 'nope']) }) } }
        if (maybe(0.6)) {
          const pad = snapshotLimit - Math.floor(random() * 40) - JSON.stringify(value).length
          if (pad > 0) strokes[0].path += ' '.repeat(pad)
        }
        return value
      }
      const friend = (sessionId: string, version: number) => {
        const source = { ...fishSource(sessionId), ...(maybe(0.1) && { revision: 'not-a-revision' }) }
        if (version === 1) return source
        const value = { ...source, ...(maybe(0.85) && { snapshot: snapshot() }), ...(maybe(0.2) && { noticed: pick(['deleted', 'bbbbbbbbbbbbbbbb-2', 'bad']) }) }
        return version === 3 && maybe(0.3)
          ? { recoveryKey: `${sessionId}.json`, ...(maybe(0.5) && { recoveryDate: '2026-01-02T00:00:00.000Z' }), friend: value } : value
      }
      const cases = 321
      let landed = 0
      let unopened = 0
      let grown = 0
      for (let index = 0; index < cases; index += 1) {
        const version = pick([1, 2, 3])
        const twin = maybe(0.05)
        const setting = JSON.stringify({ version, slots: [0, 1].map((slot) => maybe(0.2) ? null : friend(twin ? `fuzz-${index}` : `fuzz-${index}-${slot}`, version)) })
        const A = card(1000 + index)
        const device = nativeEnv({ kv: new Map([[reefSceneKey, setting]]), files: new Map([[postcardPath(A.id), postcardBytes(A.id)]]) })
        const app = boot(device)
        const shown = await app.scene.readReefScene()
        if (shown.unreadable) {
          unopened += 1
          continue
        }
        if (shown.slots.some((fish) => fish?.snapshot && JSON.stringify(fish.snapshot).length > snapshotLimit)) grown += 1
        const record = reefSceneRecord.serializeReefScene(shown.slots, { postcards: [null, null], recovery: [A] })
        const outcome = await device.native.writeLocalSettingInQueue(reefSceneKey, record, current).catch((error: unknown) => error)
        const label = `case ${index} (version ${version}, ${setting.length} characters)`
        const relaunched = boot(nativeEnv({ kv: new Map(device.kv), files: new Map(device.files) }))
        const reread = await relaunched.scene.readReefScene()
        assert.ok(!reread.unreadable && !relaunched.scene.postcardsLocked(reread), `${label}: nothing is locked`)
        if (outcome === true) {
          landed += 1
          assert.equal(device.kv.get(reefSceneKey), postcardScenePointer, `${label}: the pointer moved`)
          for (const written of device.nativeWrites) assert.ok(!reefSceneRecord.parseScene(written, true).unreadable, `${label}: every write reads strictly`)
          assert.deepEqual(reread.slots, shown.slots, `${label}: every screen fish the reef showed is still there, as it showed`)
          assert.deepEqual(reread.paper?.recovery.map(({ id }) => id), [A.id], `${label}: with the postcard`)
        } else {
          assert.ok(reefPostcardRecord.isReefRecordRefused(outcome), `${label}: a save that doesn’t land is refused (${String(outcome)})`)
          assert.equal(device.kv.get(reefSceneKey), setting, `${label}: the setting stays`)
          assert.deepEqual(device.nativeWrites, [], `${label}: before anything is written`)
          assert.ok(!device.files.has(postcardFile), `${label}: and nothing new is on disk`)
        }
      }
      assert.equal(landed, cases - unopened, `every reef that opens takes its first postcard (${landed} of ${cases - unopened}): the stored form keeps every screen fish`)
      assert.ok(grown >= 20 && landed >= 200, `the cases reach the drift: ${grown} read past the limit as stored, ${landed} landed`)
      title(`Every generated older reef that opens takes its first postcard with every screen fish, read back strictly (${cases} cases)`)
    }

    // Native's limit is never the first to refuse: the longest record the strict reader passes, three UTF-8 bytes for every
    // UTF-16 unit (the most any unit takes), still fits native's scene limit. PostcardChecks.swift writes one that long.
    {
      const swift = read('mobile/modules/tracebuddy-ar/ios/TraceBuddyPostcardFile.swift')
      const [, megabytes] = /private static let maxSceneBytes = (\d+) \* 1024 \* 1024\n/.exec(swift) ?? []
      assert.ok(megabytes, 'setup: native’s scene limit')
      assert.ok(3 * reefSceneRecord.maxPostcardSceneLength <= Number(megabytes) * 1024 * 1024,
        `the strict reader’s ${reefSceneRecord.maxPostcardSceneLength} units fit native’s ${megabytes} MiB`)
      const checks = read('mobile/modules/tracebuddy-ar/tests/PostcardChecks.swift')
      assert.ok(checks.includes(`let jsLimit = ${reefSceneRecord.maxPostcardSceneLength}`), 'and the Swift check writes a record that long')
      title('Native’s scene limit is above the longest record the strict reader passes')
    }

    // Round 9, I1 (Codex P2-1b): both sources name A. Remove postcard for good reports success only once no source names it, and
    // never puts it back in Recently Deleted. Interrupted, it reports failure and A stays listed for another try.
    {
      const A = card(82)
      const B = card(83)
      const inline = JSON.stringify({ version: 5, slots: [null, null], paper: { postcards: [null, null], recovery: [A] } })
      const dormant = JSON.stringify({ version: 5, slots: [null, null], paper: { postcards: [null, null], recovery: [A, B] } })
      const setup = () => nativeEnv({ kv: new Map([[reefSceneKey, inline]]), files: new Map([
        [postcardFile, dormant], [postcardPath(A.id), postcardBytes(A.id)], [postcardPath(B.id), postcardBytes(B.id)],
      ]) })
      for (const write of [0, 1, 2]) {
        const device = setup()
        const app = boot(device)
        const shown = await app.scene.readReefScene()
        assert.deepEqual(shown.paper?.recovery.map(({ id }) => id).sort(), [A.id, B.id].sort(), 'setup: both are listed')
        if (write) device.faults.postcardWriteStops = (at) => at === 'ready' && device.nativeWrites.length === write
        const removed = await app.scene.changeReefPostcard(shown, 0, { kind: 'erase', id: A.id }, current).catch(() => false)
        device.faults.postcardWriteStops = undefined
        const relaunched = boot(nativeEnv({ kv: new Map(device.kv), files: new Map(device.files) }))
        const folder = await relaunched.device.native.readReefFolderInQueue()
        const recovery = (await relaunched.scene.readReefScene()).paper?.recovery.map(({ id }) => id) ?? []
        if (!write) {
          assert.equal(removed, true, 'the first Remove for good succeeds')
          assert.ok(folder.state === 'readable' && !folder.keep.includes(A.id), 'and no source names A any more')
          assert.deepEqual(recovery, [B.id], 'A is never put back in Recently Deleted')
          assert.equal(device.files.has(postcardPath(A.id)), false, 'its picture is gone')
          assert.ok(device.files.has(postcardPath(B.id)), 'B stays')
        } else {
          assert.equal(removed, false, `interrupted at write ${write}: it doesn't report success`)
          assert.ok(folder.state === 'readable' && [A.id, B.id].every((id) => folder.keep.includes(id)), `write ${write}: both stay named`)
          assert.deepEqual([...recovery].sort(), [A.id, B.id].sort(), `write ${write}: and listed, for another try`)
          assert.ok(device.files.has(postcardPath(A.id)), `write ${write}: its picture stays`)
          assert.ok(await relaunched.scene.changeReefPostcard(await relaunched.scene.readReefScene(), 0, { kind: 'erase', id: A.id }, current),
            `write ${write}: the next try succeeds`)
          assert.deepEqual((await relaunched.scene.readReefScene()).paper?.recovery.map(({ id }) => id), [B.id])
        }
      }
      // The check is made against a fresh read, not the write's report: a write that reports success while its scene never lands
      // leaves the postcard named, so the removal reports failure and deletes nothing.
      const pointedLost = nativeEnv({ kv: new Map([[reefSceneKey, postcardScenePointer]]), files: new Map([
        [postcardFile, dormant], [postcardPath(A.id), postcardBytes(A.id)], [postcardPath(B.id), postcardBytes(B.id)]]) })
      const pointedApp = boot(pointedLost)
      pointedLost.faults.postcardWriteLost = () => true
      assert.equal(await pointedApp.scene.changeReefPostcard(await pointedApp.scene.readReefScene(), 0, { kind: 'erase', id: A.id }, current), false,
        'a removal whose scene never landed doesn’t report success')
      pointedLost.faults.postcardWriteLost = undefined
      assert.ok(pointedLost.files.has(postcardPath(A.id)), 'and its picture stays, still named')
      title('Remove postcard for good succeeds only once no source names the postcard, and never brings it back (I1)')
    }

    // Round 9, I1: the write guard itself. A record that names less than the sources is refused, in each branch.
    {
      const A = card(84)
      const B = card(85)
      const record = (recovery: Card[]) => JSON.stringify({ version: 5, slots: [null, null], paper: { postcards: [null, null], recovery } })
      // The file in force.
      const pointed = nativeEnv({ kv: new Map([[reefSceneKey, postcardScenePointer]]), files: new Map([
        [postcardFile, record([A, B])], [postcardPath(A.id), postcardBytes(A.id)], [postcardPath(B.id), postcardBytes(B.id)]]) })
      assert.equal(await pointed.native.writeLocalSettingInQueue(reefSceneKey, record([B]), current), false, 'a record dropping a postcard the file names is refused')
      assert.equal(pointed.files.get(postcardFile), record([A, B]))
      assert.equal(await pointed.native.writeLocalSettingInQueue(reefSceneKey, record([B]), current, null, B.id), false, 'naming another postcard as dropped doesn’t help')
      assert.ok(await pointed.native.writeLocalSettingInQueue(reefSceneKey, record([B]), current, null, A.id), 'only Remove for good’s own postcard may go')
      // An inline setting replaced by a record without paper.
      const inlineOnly = nativeEnv({ kv: new Map([[reefSceneKey, record([A])]]), files: new Map([[postcardPath(A.id), postcardBytes(A.id)]]) })
      assert.equal(await inlineOnly.native.writeLocalSettingInQueue(reefSceneKey, JSON.stringify({ version: 2, slots: [null, null] }), current), false,
        'a vector-only record never replaces an inline scene that names a postcard')
      assert.equal(inlineOnly.kv.get(reefSceneKey), record([A]))
      // A migration whose new record leaves out the scene file's postcard.
      const migrating = nativeEnv({ kv: new Map([[reefSceneKey, record([A])]]), files: new Map([
        [postcardFile, record([B])], [postcardPath(A.id), postcardBytes(A.id)], [postcardPath(B.id), postcardBytes(B.id)]]) })
      assert.ok(await migrating.native.writeLocalSettingInQueue(reefSceneKey, record([A]), current), 'the scene file’s postcard is carried in')
      assert.deepEqual(reefSceneRecord.referencedPostcards(reefSceneRecord.parseScene(migrating.files.get(postcardFile)!)).map(({ id }) => id).sort(), [A.id, B.id].sort())
      // A setting this build can't read: what it names is unknown, so no migration replaces it.
      const damagedSetting = record([A]).replace('"recovery"', '"stray":1,"recovery"')
      const unknownSetting = nativeEnv({ kv: new Map([[reefSceneKey, damagedSetting]]), files: new Map([[postcardPath(A.id), postcardBytes(A.id)]]) })
      assert.equal(await unknownSetting.native.writeLocalSettingInQueue(reefSceneKey, record([A]), current), false, 'a damaged setting is never migrated over')
      assert.ok(unknownSetting.kv.get(reefSceneKey) === damagedSetting && !unknownSetting.files.has(postcardFile))
      const leaving = nativeEnv({ kv: new Map([[reefSceneKey, record([A])]]), files: new Map([[postcardPath(A.id), postcardBytes(A.id)]]) })
      assert.equal(await leaving.native.writeLocalSettingInQueue(reefSceneKey, record([]), current), false, 'a migration that drops the setting’s postcard is refused')
      assert.equal(leaving.files.has(postcardFile), false, 'before anything is written')
      title('The write guard refuses any record that names fewer postcards than the sources, except Remove for good’s own (I1)')
    }

    // Round 9, I3 (Codex P3-4): a readable inline postcard beside a scene file this build can't read. Every postcard write is
    // refused, so neither screen offers a postcard control: they list it with the Clear all guidance.
    {
      const A = card(86)
      const inline = JSON.stringify({ version: 5, slots: [null, null], paper: { postcards: [A, null], recovery: [card(87)] } })
      const device = nativeEnv({ kv: new Map([[reefSceneKey, inline]]), files: new Map([
        [postcardFile, '{"version":5,"slots":[null,'], [postcardPath(A.id), postcardBytes(A.id)], [postcardPath(card(87).id), postcardBytes(card(87).id)]]) })
      const app = boot(device)
      const shown = await app.scene.readReefScene()
      assert.equal(shown.dormant, 'damaged', 'the torn scene file marks the reef')
      assert.ok(app.scene.postcardsLocked(shown))
      const deleted = recovery(app, true)
      const list = await deleted.load()
      deleted.unmount()
      assert.ok(message(list, kept), 'Recently Deleted gives the Clear all guidance')
      assert.ok(list.some(({ type, props }) => type === 'PostcardArtwork' && (props.card as Card).id === card(87).id), 'and still lists the postcard')
      assert.equal(adultActions(list, 'Remove postcard for good').length, 0, 'with no Remove postcard for good')
      assert.equal(findControl(list, 'Restore postcard'), undefined, 'and no Restore')
      const reef = mountScreen(app, { paper: true })
      const tree = await reef.load()
      reef.unmount()
      assert.equal(findControl(tree, 'Remove the first postcard'), undefined, 'the reef offers no postcard removal')
      assert.ok(message(tree, 'Some reef files can’t be read by this version of TraceBuddy. Clear all local work in Grown-ups removes them.'))
      assert.equal(await app.scene.changeReefPostcard(shown, 0, { kind: 'erase', id: card(87).id }, current).catch(() => false), false,
        'the write those controls would need is refused')
      assert.deepEqual(device.nativeWrites, [], 'and nothing is written')
      title('A postcard control is offered only when its write can pass: a torn scene file leaves Clear all guidance (I3)')
    }

    // Round 10 (#248, Codex P3-4): I3 for every write. Beside that torn scene file, a scene with paper saves through the file,
    // so a send or a swap is never tried: the guidance shows up front, with no Send again, no proposal and no write. A scene
    // without paper saves only its setting, which still works, so a screen fish still joins there.
    {
      const torn = '{"version":5,"slots":[null,'
      const lockedReef = async (inline: string, label: string) => {
        const device = nativeEnv({ kv: new Map([[reefSceneKey, inline]]), files: new Map([[postcardFile, torn],
          [postcardPath(card(88).id), postcardBytes(card(88).id)], [postcardPath(card(89).id), postcardBytes(card(89).id)]]) })
        const app = boot(device)
        assert.ok(await device.library.saveNewDrawing(saved), 'setup: save')
        assert.ok(app.scene.reefWritesLocked(await app.scene.readReefScene()), `${label}: setup: locked`)
        const reef = mountScreen(app, { offer: offerDrawing(app, saved) })
        const tree = await reef.load()
        await reef.load()
        reef.unmount()
        assert.ok(message(tree, 'This drawing can’t join the reef right now. Your drawing is safe in My drawings.'), `${label}: it says so up front`)
        assert.ok(message(tree, 'Some reef files can’t be read by this version of TraceBuddy. Clear all local work in Grown-ups removes them.'),
          `${label}: with the Clear all guidance`)
        for (const control of ['Send again', 'Send to the reef', 'Swap the swimmer', 'Swap the rock friend', 'Swap the first postcard', 'Keep the old one', 'Update']) {
          assert.equal(findControl(tree, control), undefined, `${label}: no ${control}`)
        }
        assert.ok(!message(tree, 'Your fish couldn’t join the reef'), `${label}: nothing failed, because nothing was tried`)
        assert.equal(device.kv.get(reefSceneKey), inline, `${label}: the setting is unchanged`)
        assert.deepEqual(device.nativeWrites, [], `${label}: and nothing is written`)
        assert.ok(await device.library.readDrawing(saved.sessionId), `${label}: the drawing is still in My drawings`)
      }
      await lockedReef(JSON.stringify({ version: 5, slots: [null, null], paper: { postcards: [card(88), null], recovery: [] } }), 'a send')
      await lockedReef(JSON.stringify({ version: 5, slots: [null, null], paper: { postcards: [card(88), card(89)], recovery: [] } }), 'a swap')
      // No paper: the setting alone changes, so the send is offered and lands.
      const vectorOnly = nativeEnv({ kv: new Map([[reefSceneKey, '{"version":2,"slots":[null,null]}']]), files: new Map([[postcardFile, torn]]) })
      const plain = boot(vectorOnly)
      assert.ok(await vectorOnly.library.saveNewDrawing(saved), 'setup: save')
      assert.equal(plain.scene.reefWritesLocked(await plain.scene.readReefScene()), false, 'a scene without paper isn’t locked')
      const reef = mountScreen(plain, { offer: offerDrawing(plain, saved) })
      const sent = await reef.load()
      reef.unmount()
      assert.equal(swimmers(sent).length, 1, 'its fish joins')
      assert.equal(vectorOnly.files.get(postcardFile), torn, 'and the torn file is left as it is')
      title('A locked reef offers no send or swap and shows why up front; a reef without paper still takes a fish (I3)')
    }

    // Round 12: a record the gate refuses. Sending again would build the same record, so the reef says the drawing can't join
    // right now, with no Send again, and the drawing stays in My drawings. Nothing locks: once the record can pass, it joins.
    {
      const paperScene = JSON.stringify({ version: 5, slots: [null, null], paper: { postcards: [null, null], recovery: [] } })
      const device = nativeEnv({ kv: new Map([[reefSceneKey, postcardScenePointer]]), files: new Map([[postcardFile, paperScene]]) })
      const app = boot(device)
      assert.ok(await device.library.saveNewDrawing(saved), 'setup: save')
      device.faults.refuseRecord = () => true
      const reef = mountScreen(app, { offer: offerDrawing(app, saved) })
      const tree = await reef.load()
      reef.unmount()
      device.faults.refuseRecord = undefined
      assert.ok(message(tree, 'This drawing can’t join the reef right now. Your drawing is safe in My drawings.'), 'it says the drawing can’t join')
      assert.equal(findControl(tree, 'Send again'), undefined, 'with no Send again, which would build the same record')
      assert.ok(!message(tree, 'Your fish couldn’t join the reef'))
      assert.equal(swimmers(tree).length, 0, 'no fish joined')
      assert.equal(device.files.get(postcardFile), paperScene, 'the scene file is unchanged')
      assert.ok(await device.library.readDrawing(saved.sessionId), 'the drawing is still in My drawings')
      assert.ok(!app.scene.reefWritesLocked(await app.scene.readReefScene()), 'nothing is locked')
      const again = mountScreen(app, { offer: offerDrawing(app, saved) })
      const sent = await again.load()
      again.unmount()
      assert.equal(swimmers(sent).length, 1, 'offered again once the record can pass, it joins')
      title('A send whose record the gate refuses says the drawing can’t join right now, with no Send again, and locks nothing')
    }

    // Round 7, CodeRabbit r5023253056: a postcard whose drawing's own copy is missing while another copy can't be read
    // doesn't claim its drawing is in Recently Deleted. Where the drawing is can't be told; the postcard can still be removed.
    {
      const app = boot()
      const { scene, device } = app
      for (const drawing of [saved, third]) assert.ok(await device.library.saveNewDrawing(drawing), 'setup: save')
      const keep = async (slot: 0 | 1, n: number, source: SavedPracticeSession) => assert.ok(await scene.changeReefPostcard(await scene.readReefScene(),
        slot, { kind: 'keep', postcard: card(n), source: scene.reefSource(source) }, current), 'setup: keep')
      await keep(0, 67, saved)
      await keep(1, 68, third)
      for (const drawing of [saved, third]) assert.ok(await device.library.deleteDrawing(drawing.sessionId), 'setup: delete')
      const items = (await device.library.readRecentlyDeleted()).items
      const keyOf = (drawing: SavedPracticeSession) => items.find(({ session }) => session.sessionId === drawing.sessionId)!.key
      for (const uri of copiesOf(device, keyOf(saved))) device.files.delete(uri)
      for (const uri of copiesOf(device, keyOf(third))) device.files.set(uri, '{torn')
      const read = await scene.readReefScene()
      assert.deepEqual(read.damagedRecovery, [keyOf(third)], 'only the unreadable copy is damaged')
      assert.deepEqual(read.unknownRecovery, [keyOf(saved)], 'the missing one is unknown')
      assert.equal(read.slots[0]?.postcard?.id, card(67).id, 'and its place and postcard stay')
      const deleted = recovery(app, true)
      let list = await deleted.load()
      assert.ok(message(list, 'TraceBuddy can’t tell where its drawing is.'), 'it says so, neutrally')
      assert.ok(!message(list, 'Its drawing is in Recently Deleted.'), 'without claiming the drawing is in Recently Deleted')
      const at = list.filter(({ type }) => type === 'PostcardArtwork').findIndex(({ props }) => props.card.id === card(67).id)
      confirm(adultActions(list, 'Remove postcard for good')[at])
      await deleted.load()
      list = await deleted.load()
      assert.equal(list.filter(({ type }) => type === 'PostcardArtwork').length, 1, 'its tile goes')
      assert.equal(device.files.has(postcardPath(card(67).id)), false, 'a grown-up can still remove it')
      deleted.unmount()
      title('A postcard whose drawing can’t be placed says so neutrally, and a grown-up can still remove it')
    }

    // Round 7, P2-4: one damaged drawing in the gallery marks only what it could be, never the whole reef, with the reef off.
    {
      const app = boot()
      const { scene, device } = app
      for (const drawing of [saved, third, other]) assert.ok(await device.library.saveNewDrawing(drawing), 'setup: save')
      const keep = async (slot: 0 | 1, n: number, source: SavedPracticeSession) => assert.ok(await scene.changeReefPostcard(await scene.readReefScene(),
        slot, { kind: 'keep', postcard: card(n), source: scene.reefSource(source) }, current), 'setup: keep')
      await keep(0, 62, saved)
      await keep(1, 63, third)
      for (const drawing of [saved, third]) assert.ok(await device.library.deleteDrawing(drawing.sessionId), 'setup: delete')
      const items = (await device.library.readRecentlyDeleted()).items
      const keyOf = (drawing: SavedPracticeSession) => items.find(({ session }) => session.sessionId === drawing.sessionId)!.key
      for (const uri of copiesOf(device, keyOf(saved))) device.files.delete(uri)
      device.files.set(recordRoot + drawingRecordFileName(other.sessionId), '{torn')
      const read = await scene.readReefScene()
      assert.equal(read.unreadable, undefined, 'the reef stays readable')
      assert.deepEqual(read.damagedRecovery, [keyOf(saved)], 'only the place the damaged drawing could be is unknown')
      assert.equal(read.slots[1]?.recoveryKey, keyOf(third), 'the other hidden friend is untouched')
      const deleted = recovery(app, true, [], undefined, false)
      let list = await deleted.load()
      assert.ok(!message(list, 'Reef postcards couldn’t be opened.'), 'the postcards are listed')
      assert.deepEqual(list.filter(({ type }) => type === 'PostcardArtwork').map(({ props }) => (props.card as Card).id).sort(),
        [card(62).id, card(63).id].sort())
      const at = list.filter(({ type }) => type === 'PostcardArtwork').findIndex(({ props }) => props.card.id === card(62).id)
      confirm(adultActions(list, 'Remove postcard for good')[at])
      await deleted.load()
      list = await deleted.load()
      assert.equal(list.filter(({ type }) => type === 'PostcardArtwork').length, 1, 'its tile goes')
      assert.equal(device.files.has(postcardPath(card(62).id)), false, 'a grown-up removes it with the reef off')
      assert.ok(device.files.has(postcardPath(card(63).id)), 'and only it')
      deleted.unmount()
      // When reconciliation can't run at all, the reef still reads: only its hidden places are unknown.
      device.faults.listFails = (uri) => uri.startsWith(recordRoot)
      const unlisted = await scene.readReefScene()
      assert.equal(unlisted.unreadable, undefined, 'a failed gallery scan leaves the reef readable')
      assert.ok(unlisted.damagedRecovery?.includes(keyOf(third)), 'its hidden place is unknown')
      device.faults.listFails = undefined
      title('A damaged gallery drawing marks only itself, and the reef stays readable with the reef off')
    }

    // Round 7, P2-5: updating a drawing keeps its postcard on screen, without reopening the reef.
    {
      const app = boot()
      const { scene, device } = app
      assert.ok(await device.library.saveNewDrawing(saved), 'setup: save')
      assert.ok(await scene.changeReefPostcard(await scene.readReefScene(), 0, { kind: 'keep', postcard: card(64), source: scene.reefSource(saved) }, current), 'setup: keep')
      const edited = { ...saved, updatedAt: new Date(Date.parse(saved.updatedAt) + 1000).toISOString(), strokes: [shape] }
      await editDrawing(app, edited)
      const reef = mountScreen(app, { paper: true, offer: offerDrawing(app, edited) })
      const shownIds = (tree: Node[]) => tree.filter(({ type }) => type === 'PostcardArtwork').map(({ props }) => (props.card as Card).id)
      let tree = await reef.load()
      assert.ok(shownIds(tree).includes(card(64).id), 'setup: the postcard shows')
      tap(tree, 'Update')
      tree = await reef.load()
      assert.equal(fileScene(device).slots[0]?.revision, scene.reefSource(edited).revision, 'setup: the update landed')
      assert.equal(fileScene(device).slots[0]?.postcard?.id, card(64).id, 'the saved scene keeps the postcard')
      assert.ok(shownIds(tree).includes(card(64).id), 'and the screen still shows it')
      reef.unmount()
      title('Updating a drawing keeps its postcard showing')
    }

    // Round 7, P3: a scene file native can't read behind the pointer is damaged, which only Clear all fixes. A failed read of
    // the file is a real I/O error, which Try again can.
    {
      const { device } = boot()
      assert.ok(await boot(device).scene.changeReefPostcard(await boot(device).scene.readReefScene(), 0, { kind: 'keep', postcard: card(65) }, current), 'setup: keep')
      const torn = boot(nativeEnv({ kv: new Map(device.kv), files: new Map(device.files).set(postcardFile, '{"version":5,"slots":[') }))
      const tornRead = await torn.scene.readReefScene()
      assert.ok(tornRead.unreadable && torn.scene.keptReef(tornRead), 'a torn file is damaged')
      // Any file besides a readable scene shows the backup note, even one that is no postcard's picture.
      for (const name of [card(65).id + '.png.tmp', card(65).id + '.cutout.png', 'notes.txt']) {
        const only = boot(nativeEnv({ kv: new Map(device.kv), files: new Map([[postcardFile, device.files.get(postcardFile)!], [postcardFolder + name, 'x']]) }))
        assert.equal(await only.scene.hasStoredPostcards(), name.endsWith('.png') ? 'pictures' : 'files', `the note shows for ${name}, as reef files when it isn’t a PNG`)
      }
      // A pointer whose scene file is gone, beside files: they may be its pictures, so the folder is kept for Clear all.
      const sceneless = boot(nativeEnv({ kv: new Map(device.kv), files: new Map([[postcardPath(card(65).id), postcardBytes(card(65).id)]]) }))
      assert.equal(await folderState(sceneless), 'kept', 'no per-file removal without the scene that could name them')
      // A reef that can't be read counts as one row, even with nothing left in its folder.
      const unopened = boot(nativeEnv({ kv: new Map([[reefSceneKey, '{"version":2,"slots":[']]), files: new Map() }))
      const unopenedView = recovery(unopened, true)
      const unopenedTree = await unopenedView.load()
      assert.ok((await unopened.scene.readReefScene()).unreadable, 'setup: the setting is unreadable')
      assert.ok(message(unopenedTree, 'Reef postcards couldn’t open.') && unopenedView.count() === 1, 'one row says so')
      unopenedView.unmount()
      let list = await recovery(torn, true).load()
      assert.ok(message(list, kept), 'with the Clear all guidance')
      assert.equal(findControl(list, 'Try again'), undefined, 'and no Try again')
      const failing = boot(nativeEnv({ kv: new Map(device.kv), files: new Map(device.files) }))
      failing.device.faults.readFails = (uri) => uri === postcardFile
      const failed = await failing.scene.readReefScene()
      assert.ok(failed.unreadable && !failing.scene.keptReef(failed), 'a failed read is not damage')
      list = await recovery(failing, true).load()
      assert.ok(findControl(list, 'Try again'), 'so Try again shows')
      failing.device.faults.readFails = undefined
      assert.ok(!(await failing.scene.readReefScene()).unreadable, 'and the next try reads')
      title('A torn scene file is damaged; only a failed read offers Try again')
    }
  }

  // main at ad79984, the build before this one, over what this build wrote: no crash, no lost drawing or postcard.
  {
    const oldPostcards = loadHookModule<typeof reefPostcardRecord>(olderReefFixture('reefPostcardRecord.ts'), {})
    const oldRecord = loadHookModule<typeof reefSceneRecord>(olderReefFixture('reefSceneRecord.ts'), {
      '../../practiceStorageModel': practiceStorageModel, './lessonAttempts': lessonAttempts, './libraryReplay': libraryReplay,
      './reefPostcardRecord': oldPostcards, './reefSnapshot': reefSnapshot,
    })
    const oldPersistence = loadHookModule<typeof import('../mobile/src/data/reefScenePersistence')>(olderReefFixture('reefScenePersistence.ts'), {
      './reefPostcardRecord': oldPostcards, './reefSceneRecord': oldRecord,
    })
    const device = nativeEnv({ kv: new Map(restored.device.kv), files: new Map(restored.device.files) }, oldPersistence.createReefScenePersistence)
    const oldScene = loadHookModule<typeof import('../mobile/src/data/reefScene')>(olderReefFixture('reefScene.ts'), {
      '../../practiceStorageModel': practiceStorageModel, './lessonAttempts': lessonAttempts, './reefSnapshot': reefSnapshot,
      './libraryReplay': libraryReplay, './nativeStorage': device.native, './reefPostcardRecord': oldPostcards,
      './reefSceneRecord': oldRecord, './previousWork': previousWork, './storageKeys': storageKeys,
    })
    const older = { device, scene: oldScene, visit: restored.visit }
    await device.native.sweepExpiredHandoffsInQueue()
    const read = await oldScene.readReefScene()
    assert.equal(read.unreadable, undefined, 'the older reader opens the scene this build wrote')
    assert.deepEqual(read.paper, (await restored.scene.readReefScene()).paper)
    assert.equal(device.files.get(postcardPath(card(5).id)), postcardBytes(card(5).id), 'its startup sweep keeps the recovered PNG')
    for (const paper of [false, true]) {
      const screen = mountScreen(older, { paper, file: olderReefFixture('ReefScreen.tsx') })
      const tree = await screen.load()
      assert.ok(!message(tree, 'The reef couldn’t open'), 'the older reef opens')
      assert.equal(swimmers(tree).length, 2, 'both screen fish swim in the older build')
      screen.unmount()
    }
    const oldRecovery = recovery(older, true, [], olderReefFixture('PostcardRecovery.tsx'))
    const list = await oldRecovery.load()
    assert.equal(oldRecovery.count(), 1)
    assert.ok(findControl(list, 'Restore postcard'), 'the older build can still bring the postcard back')
    oldRecovery.unmount()
    for (const drawing of [saved, other]) assert.ok(await device.library.readDrawing(drawing.sessionId), 'drawings survive the rollback')
    title('The build before containment opens what this build wrote without losing a drawing or a postcard')
  }
}

