import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

import type { PracticeStroke, SavedPracticeSession } from '../mobile/practiceStorageModel.ts'
import { blankPracticeSource, isUntouchedBlankDrawing } from '../mobile/src/data/blankPage.ts'
import { resolvePicture, sourceForPicture } from '../mobile/src/data/catalog.ts'
import type { PictureLine } from '../mobile/src/data/pictureLineModel.ts'
import { newDrawing } from '../mobile/src/data/drawingSession.ts'
import { isPaperCopy } from '../mobile/src/data/paperCopyIdentity.ts'
import { practiceStickerShapes } from '../mobile/src/data/practiceStickerShapes.ts'
import { strokePath } from '../mobile/src/features/draw/strokeGeometry.ts'
import * as drawingsModel from '../mobile/src/features/drawings/drawingsModel.ts'
import * as model from '../mobile/src/features/reef/reefModel.ts'
import { theme } from '../mobile/src/ui/theme.ts'
import { deferred, settle } from './native-draw-save-fixtures.ts'
import { createHookRuntime, loadHookModule } from './paper-hook-harness.ts'

const title = (message: string) => console.log(`✓ ${message}`)
const read = (file: string) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')
const mobileRequire = createRequire(new URL('../mobile/package.json', import.meta.url))

// Run the app's Skia recording and pixel scan with Skia's software WASM backend in Node.
const canvasKit = await mobileRequire('canvaskit-wasm/full')()
const { JsiSkApi } = mobileRequire('@shopify/react-native-skia/lib/commonjs/skia/web')
const skia = { ...mobileRequire('@shopify/react-native-skia/lib/commonjs/skia/types'), Skia: JsiSkApi(canvasKit) }
const { hasVisibleInk } = loadHookModule<typeof import('../mobile/src/features/draw/recordInk')>(
  'mobile/src/features/draw/recordInk.ts', { '@shopify/react-native-skia': skia },
)
const eligible = (drawing: SavedPracticeSession) => model.hasReefMarks(drawing, hasVisibleInk)

const fixture = (params: Record<string, string>, xml: string) => newDrawing(sourceForPicture(resolvePicture(params)!, xml))
const fishXml = read('shared/art/simple/fish/line.svg')
const detailedXml = read('shared/art/detailed/fish/line.svg')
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

const pictureLines = new Map([
  [resolvePicture({ id: 'fish' })!.line, fishXml],
  [resolvePicture({ id: 'fish', level: 'detailed' })!.line, detailedXml],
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
assert.equal((await sanitized({ ...tb2Words, strokes: [dot] }))?.guideSvg, word.line.xml)
const oldWords = fixture({ text: 'Hello!', legacy: '1' }, legacyWord.line.xml)
assert.equal((await sanitized({ ...oldWords, strokes: [dot] }))?.guideSvg, legacyWord.line.xml)
assert.equal((await sanitized({ ...lesson, strokes: [dot] }))?.guideSvg, fishXml, 'lesson uses its saved gallery outline')
assert.equal((await sanitized({ ...saved, guideHidden: true }))?.guideSvg, undefined)
assert.equal((await sanitized({ ...saved, source: { ...saved.source, drawingSvg: detailedXml } }))?.guideSvg, undefined)
assert.equal((await sanitized({ ...saved, source: { ...saved.source, drawingId: 'tb2-detailed-pretend' } }))?.guideSvg, undefined)
assert.equal((await model.reefAppearance(saved, hasVisibleInk, async () => undefined))?.guideSvg, undefined, 'an absent local asset never substitutes a subject')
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
  '../../ui/PageHeader': { PageHeader: 'PageHeader' },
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
let reduceMotion = true
let repeats = 0
let cancellations = 0
const motion = createHookRuntime()
const { ReefArtwork, SwimmingDrawing } = loadHookModule<typeof import('../mobile/src/features/reef/ReefArtwork')>('mobile/src/features/reef/ReefArtwork.tsx', {
  react: motion.React, 'react/jsx-runtime': jsxRuntime, 'react-native': plain,
  'react-native-reanimated': {
    __esModule: true, default: { View: 'AnimatedView' },
    useSharedValue: (initial: number) => {
      const ref = motion.React.useRef({ get: () => initial, set: () => undefined })
      return ref.current
    },
    useAnimatedStyle: () => ({}), withDelay: (_duration: number, value: number) => value, withTiming: (value: number) => value,
    withRepeat: (value: number) => { repeats += 1; return value }, cancelAnimation: () => { cancellations += 1 },
    Easing: { inOut: (value: unknown) => value, sin: 'sin' }, ReduceMotion: { System: 'system' },
  },
  '../../ui/theme': { theme }, '../../ui/useReduceMotion': { useReduceMotion: () => reduceMotion },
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
assert.deepEqual(nodes(withGuide).filter((node) => node.type === 'SvgXml').map((node) => node.props.xml), [fishXml, star.svg, fishXml])
assert.deepEqual(nodes(withGuide).filter((node) => node.type === 'View').flatMap((node) => [node.props.style].flat() as { opacity?: number }[])
  .map((style) => style?.opacity).filter(Boolean),
  [0.31, star.opacity, 0.62])
title('The actual document tree has transparent paper, saved guide fade and no photo nodes')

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

const illustration = { ReefTurtle: 'ReefTurtle', ReefWater: 'ReefWater', ReefFishPrompt: 'ReefFishPrompt' }
let clearCount = 0
const library = { libraryClearCount: () => clearCount }
const visit = loadHookModule<typeof import('../mobile/src/features/reef/reefVisit')>('mobile/src/features/reef/reefVisit.ts', {
  '../../data/previousWork': library,
})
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
assert.ok(read('mobile/src/features/home/HomeBar.tsx').includes("router.push('/drawings')"))
const eas = JSON.parse(read('mobile/eas.json')).build
assert.equal(eas.production.env.EXPO_PUBLIC_REEF, '0')
assert.equal(eas['testflight-2'].env.EXPO_PUBLIC_REEF, '1')
for (const build of ['development', 'preview']) {
  assert.equal(eas[build].env?.EXPO_PUBLIC_TB2, undefined, `${build} keeps its original app variant`)
  assert.notEqual(eas[build].env?.EXPO_PUBLIC_REEF, '1', `${build} keeps the reef off`)
}

function mountEntry(reefEnabled: boolean) {
  const common = { ...ui, 'react/jsx-runtime': jsxRuntime, 'react-native': plain, 'expo-router': navModule, '../../devKit': { reefEnabled } }
  const { ReefTile } = loadHookModule<typeof import('../mobile/src/features/reef/ReefTile')>('mobile/src/features/reef/ReefTile.tsx',
    { ...common, './ReefIllustration': illustration })
  const { SendToReefButton } = loadHookModule<typeof import('../mobile/src/features/reef/SendToReefButton')>('mobile/src/features/reef/SendToReefButton.tsx', {
    ...common, react: { ...runtime.React, memo: (component: unknown) => component },
    './inkCoverage': { hasVisibleInk }, './reefModel': model, './reefVisit': visit,
  })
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
  const action = SendToReefButton({ saved })
  assert.equal(Boolean(tile), reefEnabled)
  assert.equal(Boolean(action), reefEnabled)
  assert.deepEqual(appNav, [], 'mounting a gallery or send button never opens the reef')
  if (action && tile) {
    const mounted = runtime.render((action as unknown as Node).type as (props: unknown) => Node, (action as unknown as Node).props)
    assert.equal(mounted.props.variant, 'secondary')
    assert.equal(mounted.props.label, 'Send to the reef')
    ;(mounted.props.onPress as () => void)()
    const link = appNav.pop() as { pathname: string; params: { offer: string } }
    assert.equal(link.pathname, '/reef')
    assert.deepEqual(visit.takeReefOffer(link.params.offer), { ...model.reefSource(saved), clearCount })
    ;((tile as unknown as Node).props.onPress as () => void)()
    assert.equal(appNav.pop(), '/reef')
    const erased = SendToReefButton({ saved: { ...saved, strokes: [dot, erase] } }) as unknown as Node
    assert.equal(runtime.render(erased.type as (props: unknown) => Node, erased.props), null)
  }
}
mountEntry(false)
mountEntry(true)
assert.deepEqual(appNav, [], 'mounting an enabled gallery or send button never opens the reef')
title('The empty gallery has a quiet reef tile and the button, tile and route disappear with the flag off')

const reefFile = 'mobile/src/features/reef/ReefScreen.tsx'
let offer: string | undefined
let focused = true
let current: SavedPracticeSession | null = saved
let loadDrawing: (id: string) => Promise<SavedPracticeSession | null> = async () => current
const navigation = { isFocused: () => focused }
function mountScreen(width = 390, height = 844, fontScale = 1) {
  const harness = createHookRuntime()
  const { default: Screen } = loadHookModule<typeof import('../mobile/src/features/reef/ReefScreen')>(reefFile, {
    ...ui, react: harness.React, 'react/jsx-runtime': jsxRuntime,
    'expo-router': {
      ...navModule, useNavigation: () => navigation, useLocalSearchParams: () => ({ offer }),
      useFocusEffect: (effect: () => void | (() => void)) => harness.React.useEffect(() => focused ? effect() : undefined, [focused, effect]),
    },
    'react-native': { ...plain, useWindowDimensions: () => ({ width, height, fontScale }) },
    'react-native-safe-area-context': { SafeAreaView: 'SafeAreaView', useSafeAreaInsets: () => ({ top: 15, bottom: 15, left: 24, right: 24 }) },
    '../../data/drawingLibrary': { readDrawing: (id: string) => loadDrawing(id) },
    '../../data/usePictureLine': { readOfflinePictureLine: readLine }, '../../data/previousWork': library,
    './inkCoverage': { hasVisibleInk }, './reefModel': model, './reefVisit': visit, './ReefIllustration': illustration,
    './ReefArtwork': { ReefArtwork: 'ReefArtwork', SwimmingDrawing: 'SwimmingDrawing' },
  })
  return { ...harness, render: () => nodes(harness.render(Screen)) }
}
const has = (tree: Node[], label: string) => tree.some((node) => node.props.label === label)
const tap = (tree: Node[], label: string) => {
  const button = tree.find((node) => node.props.label === label)
  assert.ok(button, `missing button ${label}`)
  ;(button.props.onPress as () => void)()
}
const drawFishHref = { pathname: '/draw/[id]', params: { id: 'fish', level: 'simple' } }
const empty = mountScreen()
appNav.push('/drawings', '/reef')
tap(empty.render(), 'Draw a fish')
assert.deepEqual(appNav, ['/drawings', drawFishHref], 'Draw a fish replaces the reef so a second send cannot stack reef screens')
appNav.length = 0
empty.unmount()

for (const [width, height] of [[390, 844], [844, 390], [1024, 1280], [1280, 1024], [1280, 390]]) {
  for (const fontScale of [1, 2, 3]) {
    const screen = mountScreen(width, height, fontScale)
    const tree = screen.render()
    const layout = model.reefLayout(width - 48, height - 30, fontScale)
    assert.ok(layout.contentWidth + 2 * theme.space.lg <= width - 48)
    assert.ok(layout.artworkSide + 2 * layout.swimDistance <= layout.contentWidth)
    assert.ok(layout.artworkSide + 2 * layout.swimDistance * 0.12 <= layout.sceneHeight)
    assert.equal(tree.find((node) => node.type === 'PageHeader')?.props.stacked, fontScale >= 2)
    assert.equal(tree[1].type, 'ScrollView', 'tall text, scene and controls share a scroll view')
    assert.ok(has(tree, 'Draw a fish') && tree.some((node) => node.type === 'ReefTurtle'))
    screen.unmount()
  }
}

offer = visit.offerReefDrawing(model.reefSource(saved))
const waiting = deferred<SavedPracticeSession>()
loadDrawing = () => waiting.promise
const cancelledLoad = mountScreen()
assert.ok(cancelledLoad.render().some((node) => node.props.accessibilityLabel === 'Opening the reef'))
focused = false
cancelledLoad.render()
waiting.resolve(saved)
await settle(8)
assert.equal(visit.reefOccupant(), undefined, 'a read finishing after Back cannot add its drawing')
cancelledLoad.unmount()
focused = true

offer = visit.offerReefDrawing(model.reefSource(saved))
loadDrawing = async (id) => {
  assert.equal(id, saved.sessionId)
  return current
}
const one = mountScreen()
one.render()
await settle(8)
assert.ok(one.render().some((node) => node.type === 'SwimmingDrawing'))
assert.equal(visit.reefOccupant()?.sessionId, saved.sessionId)
one.unmount()

offer = undefined
const nextRevision = (drawing: SavedPracticeSession) => new Date(Date.parse(drawing.updatedAt) + 1000).toISOString()
const edited = { ...saved, updatedAt: nextRevision(saved), stamp: 'heart' as const }
current = edited
const reopened = mountScreen()
reopened.render()
await settle(8)
const updatedFish = reopened.render().find((node) => node.type === 'SwimmingDrawing')
assert.equal((updatedFish?.props.appearance as model.ReefAppearance | undefined)?.document.stamp, edited.stamp,
  'reopening the reef shows the eligible edited drawing')
assert.equal(visit.reefOccupant()?.sessionId, saved.sessionId)
reopened.unmount()

current = mixed
offer = visit.offerReefDrawing(model.reefSource(mixed))
loadDrawing = async () => current
const preview = mountScreen()
preview.render()
await settle(8)
assert.ok(preview.render().some((node) => node.type === 'ReefArtwork'))
assert.ok(!preview.render().some((node) => node.type === 'SwimmingDrawing'))
assert.equal(visit.reefOccupant()?.sessionId, saved.sessionId, 'the prior drawing stays until approval')
tap(preview.render(), 'Cancel')
assert.equal(appNav.pop(), 'back')
preview.unmount()
assert.equal(visit.reefOccupant()?.sessionId, saved.sessionId)

offer = visit.offerReefDrawing(model.reefSource(mixed))
const accepted = mountScreen()
accepted.render()
await settle(8)
tap(accepted.render(), 'Send to the reef')
accepted.render()
await settle(8)
assert.equal(visit.reefOccupant()?.sessionId, mixed.sessionId)
assert.ok(accepted.render().some((node) => node.type === 'SwimmingDrawing'))
accepted.unmount()

offer = undefined
let fail = true
loadDrawing = async () => {
  if (fail) throw new Error('read failed')
  return current
}
const error = mountScreen()
error.render()
await settle(8)
assert.ok(has(error.render(), 'Try again') && has(error.render(), 'Go back'))
fail = false
tap(error.render(), 'Try again')
error.render()
await settle(8)
assert.ok(error.render().some((node) => node.type === 'SwimmingDrawing'), 'reopen checks the saved source')
focused = false
error.render()
focused = true
current = null
error.render()
await settle(8)
assert.ok(has(error.render(), 'Draw a fish'), 'a missing source does not show an earlier drawing')
const hasReturnedMessage = (tree: Node[]) => tree.some((node) => node.props.children === 'Your fish swam back to My drawings.')
assert.ok(hasReturnedMessage(error.render()), 'the empty reef explains a deleted drawing')
assert.equal(visit.reefOccupant(), undefined)
tap(error.render(), 'Draw a fish')
assert.deepEqual(appNav.pop(), drawFishHref)
error.unmount()

assert.ok(nodes(renderDocument({ session: paperCopy, side: 270 })).some((node) => node.type === 'Image'),
  'the regular drawing still renders the paper copy base photo')
current = paperCopy
offer = visit.offerReefDrawing(model.reefSource(paperCopy))
const paperSend = mountScreen()
paperSend.render()
await settle(8)
const paperPreview = paperSend.render().find((node) => node.type === 'ReefArtwork')
assert.ok(paperPreview, 'a paper copy must go through the safe-marks preview')
assert.equal(visit.reefOccupant(), undefined, 'preview waits for an explicit send')
const paperAppearance = paperPreview.props.appearance as model.ReefAppearance
assert.equal(Object.hasOwn(paperAppearance.document, 'source'), false)
const paperTree = nodes(renderReefArtwork(paperAppearance))
assert.ok(!paperTree.some((node) => node.type === 'Image'), 'paper copy preview has no base photo')
assert.equal(paperTree.find((node) => node.type === 'PracticeInk')?.props.strokes, paperCopy.strokes)
tap(paperSend.render(), 'Send to the reef')
paperSend.render()
await settle(8)
const paperFish = paperSend.render().find((node) => node.type === 'SwimmingDrawing')
assert.ok(paperFish, 'the paper copy sends its safe marks')
assert.ok(!nodes(renderReefArtwork(paperFish.props.appearance as model.ReefAppearance)).some((node) => node.type === 'Image'),
  'a swimming paper copy has no base photo')
paperSend.unmount()
title('A decorated paper copy previews and swims with its ink and no base photo')

current = { ...paperCopy, updatedAt: nextRevision(paperCopy), strokes: [dot, erase] }
offer = undefined
const erasedFish = mountScreen()
erasedFish.render()
await settle(8)
assert.ok(hasReturnedMessage(erasedFish.render()) && has(erasedFish.render(), 'Draw a fish'),
  'the empty reef explains a drawing whose marks have been erased')
assert.equal(visit.reefOccupant(), undefined)
erasedFish.unmount()

const stale = visit.offerReefDrawing(model.reefSource(saved))
const staleSource = visit.takeReefOffer(stale)!
assert.equal(visit.takeReefOffer(stale), undefined, 'offers are consumed once')
clearCount += 1
assert.equal(visit.selectReefDrawing(staleSource), false, 'Delete all invalidates in-flight offers')
assert.equal(visit.reefOccupant(), undefined)
title('Entry uses saved records, preview accepts or cancels, and gallery reopen handles empty, loading, retry and missing sources')
title('390pt and 1280pt layout models keep Back and drawing controls in reach in both orientations with large text')

const swim = () => motion.render(SwimmingDrawing, { appearance, side: 220, distance: 45 }) as unknown as Node
assert.notEqual(swim().type, 'AnimatedView')
assert.equal(repeats, 0)
reduceMotion = false
assert.equal(swim().type, 'AnimatedView')
assert.equal(repeats, 1)
reduceMotion = true
assert.notEqual(swim().type, 'AnimatedView')
assert.equal(cancellations, 2)
motion.unmount()
title('Reduce Motion uses a still scene and cancels a swim already in progress')
