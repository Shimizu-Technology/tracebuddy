import assert from 'node:assert/strict'

import * as catalog from '../mobile/src/data/catalog'
import * as drawingSession from '../mobile/src/data/drawingSession'
import * as paperKeepsakeModel from '../mobile/src/data/paperKeepsakeModel'
import * as practiceSource from '../mobile/src/data/practiceSource'
import * as previousWork from '../mobile/src/data/previousWork'
import * as drawingsModel from '../mobile/src/features/drawings/drawingsModel'
import * as paperModel from '../mobile/src/features/paper/paperModel'
import * as paperPicture from '../mobile/src/features/paper/paperPicture'
import * as paperTheme from '../mobile/src/features/paper/paperTheme'
import * as snapShots from '../mobile/src/features/paper/snapShots'
import * as theme from '../mobile/src/ui/theme'
import { createFakeTimers, createHookRuntime, loadHookModule, shared, stubbedModules } from './paper-hook-harness'
import { docs, nativeEnv, recordRoot, withinTurns } from './native-storage-fakes'

const params = { id: 'fish', level: 'simple', finishSnap: 'side' }
const keptDirectory = docs + practiceSource.keepsakeImageFolder + '/'
const readyLine = { status: 'ready', xml: '<svg viewBox="0 0 100 100"><path d="M0 0L10 10"/></svg>' }
const insets = { top: 24, bottom: 24, left: 12, right: 12 }

type Element = { type: string | ((props: never) => unknown); props: Record<string, unknown> }
const jsx = (type: Element['type'], props: Element['props']) => ({ type, props })
const jsxRuntime = { jsx, jsxs: jsx, Fragment: 'Fragment' }

function* elements(node: unknown): Generator<Element> {
  if (Array.isArray(node)) {
    for (const item of node) yield* elements(item)
  } else if (node && typeof node === 'object' && 'type' in node && 'props' in node) {
    const element = node as Element
    yield element
    for (const child of Object.values(element.props)) yield* elements(child)
  }
}

function find(tree: unknown, type: string, label?: string) {
  return [...elements(tree)].find((element) => element.type === type &&
    (label === undefined || element.props.label === label || element.props.accessibilityLabel === label))
}

function requireElement(tree: unknown, type: string, label?: string) {
  const result = find(tree, type, label)
  assert.ok(result, `${label ?? type} is reachable`)
  return result
}

function press(tree: unknown, type: string, label: string) {
  const { props } = requireElement(tree, type, label)
  assert.ok(!props.disabled, `${label} is enabled`)
  ;(props.onPress as () => void)()
}

function hold() {
  let release!: () => void
  const pending = new Promise<void>((resolve) => { release = resolve })
  return { pending, release }
}

async function settle() {
  // Give a camera promise and the real library queue enough turns to reach their deterministic gates.
  for (let turn = 0; turn < 30; turn += 1) await new Promise<void>((resolve) => setImmediate(resolve))
}

const newDisk = () => nativeEnv({ kv: new Map(), files: new Map(), imageCleanup: true, sideFitEnabled: true })

function open(disk = newDisk(), { enabled = true, starting = false, line = readyLine } = {}) {
  const runtime = createHookRuntime()
  let activeRuntime = createHookRuntime()
  const react = new Proxy({}, { get: (_, key) => Reflect.get(activeRuntime.React, key) })
  const timers = createFakeTimers()
  const dimensions = { width: 390, height: 844, fontScale: 1 }
  type NavigationEvent = { preventDefault: () => void }
  const navListeners = new Map<string, Set<(event: NavigationEvent) => void>>()
  let focused = true
  const emit = (event: string) => {
    if (event === 'blur') focused = false
    if (event === 'focus') focused = true
    let prevented = false
    navListeners.get(event)?.forEach((listener) => listener({ preventDefault: () => { prevented = true } }))
    return prevented
  }
  const navigation = {
    isFocused: () => focused,
    getState: () => ({ index: 0, routes: [{ name: 'paper' }] }),
    addListener(event: string, listener: (event: NavigationEvent) => void) {
      const listeners = navListeners.get(event) ?? new Set()
      listeners.add(listener)
      navListeners.set(event, listeners)
      return () => listeners.delete(listener)
    },
  }
  const routeCalls: string[] = []
  const haptics: string[] = []
  const announced: string[] = []
  let nativeRemovalBlocked = false
  const hardwareBack = new Set<() => boolean>()
  const ordinaryCamera = {
    camera: starting ? 'starting' : 'live', cameraReady: !starting, cameraOn: !starting, access: null as null | 'denied',
    granted: !starting, openSettings: () => routeCalls.push('settings'), restart: () => routeCalls.push('camera restart'),
  }
  const paper = {
    Platform: { OS: 'ios' }, StyleSheet: { create: <T>(value: T) => value, absoluteFill: {} },
    View: 'View', ScrollView: 'ScrollView', Image: 'Image',
    BackHandler: { addEventListener: (_event: string, handler: () => boolean) => {
      hardwareBack.add(handler)
      return { remove: () => hardwareBack.delete(handler) }
    } },
    AppState: disk.appState, useWindowDimensions: () => dimensions,
    AccessibilityInfo: { announceForAccessibility: (text: string) => announced.push(text) },
  }
  const safeArea = { useSafeAreaInsets: () => insets }
  const router = { back: () => { routeCalls.push('back'); emit('beforeRemove') }, push: () => routeCalls.push('push'), dismissTo: () => routeCalls.push('dismiss') }
  const steadySetup = { page: 'portrait', hydrated: true, changePage: () => undefined }
  const state = { capturing: null as Promise<void> | null, delivering: null as Promise<void> | null, confirmingKeep: null as Promise<void> | null, next: 1 }
  const takePhoto = async () => {
    const uri = disk.fileSystem.cacheDirectory + `TraceBuddyCamera/snap-${state.next++}.jpg`
    await state.capturing
    disk.files.set(uri, Buffer.from(uri).toString('base64'))
    return { uri, width: 3024, height: 4032 }
  }

  const keepsake = loadHookModule<typeof import('../mobile/src/data/paperKeepsake')>('mobile/src/data/paperKeepsake.ts', {
    'expo-file-system/legacy': disk.fileSystem,
    './catalog': catalog,
    './drawingImageFiles': disk.drawingImageFiles,
    './drawingSession': drawingSession,
    './nativeStorage': disk.native,
    './paperKeepsakeModel': paperKeepsakeModel,
    './photoSanitizer': {
      sanitizePhotoToExactFile: async (from: string, to: string) => {
        await disk.fileSystem.copyAsync({ from, to })
        return {}
      },
    },
    './practiceSource': practiceSource,
    './previousWork': previousWork,
  })
  const { useSnapRetirement } = loadHookModule<typeof import('../mobile/src/features/paper/useSnapRetirement')>('mobile/src/features/paper/useSnapRetirement.ts', {
    react: runtime.React, 'react-native': paper, 'expo-router': { useNavigation: () => navigation },
  })
  const { PaperScreen } = loadHookModule<typeof import('../mobile/src/features/paper/PaperScreen')>('mobile/src/features/paper/PaperScreen.tsx', stubbedModules({
    react, 'react/jsx-runtime': jsxRuntime, 'react-native': paper,
    'react-native-safe-area-context': safeArea,
    'react-native-reanimated': { default: { View: 'Animated.View' }, useSharedValue: shared },
    'expo-router': { router, useNavigation: () => navigation },
    'expo-router/build/react-navigation/core': { usePreventRemove: (blocked: boolean) => { nativeRemovalBlocked = blocked } },
    'expo-keep-awake': { activateKeepAwakeAsync: async () => {}, deactivateKeepAwake: async () => {} },
    'expo-haptics': {
      NotificationFeedbackType: { Success: 'success' }, notificationAsync: async (value: string) => haptics.push(value),
      ImpactFeedbackStyle: { Medium: 'medium' }, impactAsync: async () => undefined,
    },
    '../../../modules/tracebuddy-ar/src/TraceBuddyARModule': { hasTraceBuddyCamera: () => true, isTraceBuddyARSupported: () => true, canAuthorizeCameraRelease: () => true },
    '../../devKit': { sideFitEnabled: enabled },
    '../../data/paperKeepsake': keepsake,
    '../../data/nativeStorage': { readLocalSetting: async () => 'seen' },
    '../../data/localSettings': { parseParentSetupSeen: () => true },
    '../../data/usePictureLine': { usePictureLine: () => line },
    '../../ui/theme': theme,
    './Celebration': { Celebration: 'Celebration' },
    './GuideLayer': { GuideLayer: 'GuideLayer', GuideTouchLayer: 'GuideTouchLayer' },
    './LockBadge': { LockBadge: 'LockBadge' },
    './PaperCamera': { PaperCamera: 'PaperCamera' },
    './PaperControls': { TopBar: 'TopBar', BottomBar: 'BottomBar', Pill: 'Pill' },
    './paperModel': paperModel,
    './paperNavigation': {
      cameraFreeOptions: (_navigation: unknown, _params: unknown, picture: catalog.Picture) => ({
        steps: 'open', fromDrawing: false,
        onDraw: () => routeCalls.push(`draw ${picture.id}`),
        onSteps: () => routeCalls.push(`steps ${picture.id}`),
      }),
    },
    './paperPicture': paperPicture,
    './paperStore': { usePaperOptions: () => ({}), paperStore: { startPicture() {}, connect() {}, set() {} } },
    './paperTheme': paperTheme,
    './PermissionCard': { PermissionCard: 'PermissionCard' },
    './SnapPhoto': { SnapAim: 'SnapAim', SnapReview: 'SnapReview' },
    './snapShots': {
      ...snapShots,
      async captureShot(...args: Parameters<typeof snapShots.captureShot>) {
        const result = await snapShots.captureShot(...args)
        await state.delivering
        return result
      },
      async keepReviewedShot(shots: snapShots.SnapShots, shot: Parameters<typeof snapShots.keepReviewedShot>[1], save: Parameters<typeof snapShots.keepReviewedShot>[2]) {
        const result = await snapShots.keepReviewedShot(shots, shot, async (...args) => {
          const written = await save(...args)
          await state.confirmingKeep
          return written
        })
        await state.delivering
        return result
      },
    },
    './useCameraAccess': { useCameraAccess: () => ordinaryCamera },
    './useChildModeGuard': { useChildModeGuard: () => () => undefined },
    './useRememberedSetup': { useRememberedSetup: () => steadySetup },
    './useSceneLift': { useSceneLift: () => ({}) },
    './useSnapRetirement': { useSnapRetirement },
    './useStickHandoff': { useStickHandoff: () => ({ handedOff: false, releaseKey: 0 }) },
  }), timers)

  const screen = activeRuntime.render(PaperScreen, { params }) as unknown as Element
  activeRuntime = runtime
  let reviewRuntime = createHookRuntime()
  let previousShot: string | null = null
  function renderControl(name: 'SnapAim' | 'SnapReview', control: Element) {
    if (name === 'SnapReview') {
      const uri = (control.props.shot as { uri: string }).uri
      if (uri !== previousShot) {
        reviewRuntime.unmount()
        reviewRuntime = createHookRuntime()
        previousShot = uri
      }
    }
    const child = name === 'SnapReview' ? reviewRuntime : createHookRuntime()
    const withFailureNotice = (type: Element['type'], props: Element['props']) =>
      typeof type === 'function' && type.name === 'KeepFailed' ? type(props as never) : jsx(type, props)
    const components = loadHookModule<typeof import('../mobile/src/features/paper/SnapPhoto')>('mobile/src/features/paper/SnapPhoto.tsx', stubbedModules({
      react: child.React, 'react/jsx-runtime': { ...jsxRuntime, jsx: withFailureNotice }, 'react-native': paper,
      'react-native-safe-area-context': safeArea,
      '../../ui/theme': theme, '../../ui/Button': { Button: 'Button' }, '../../ui/Text': { Text: 'Text' },
      '../../ui/PressTarget': { PressTarget: 'PressTarget' },
      './PaperControls': { GlassButton: 'GlassButton', Pill: 'Pill' },
      './paperTheme': paperTheme,
    }))
    return child.render(components[name] as (props: never) => unknown, control.props as never)
  }
  let announcedPills = new Set<unknown>()
  function render() {
    const tree = runtime.render(screen.type as (props: never) => unknown, screen.props as never)
    const preview = find(tree, 'PaperCamera')
    if (preview) (preview.props.nativeRef as { current: unknown }).current = { takePhoto }
    // The real Pill's effect speaks when an announcing pill mounts or its message changes.
    const nextPills = new Set([...elements(tree)].filter((node) => node.type === 'Pill' && node.props.announce).map((node) => node.props.text))
    for (const text of nextPills) if (!announcedPills.has(text)) paper.AccessibilityInfo.announceForAccessibility(text as string)
    announcedPills = nextPills
    return tree
  }
  function aim() { return renderControl('SnapAim', requireElement(render(), 'SnapAim')) }
  function review() { return renderControl('SnapReview', requireElement(render(), 'SnapReview')) }
  function recovery() {
    const props = requireElement(render(), 'PermissionCard').props
    const child = createHookRuntime()
    const { PermissionCard } = loadHookModule<typeof import('../mobile/src/features/paper/PermissionCard')>('mobile/src/features/paper/PermissionCard.tsx', stubbedModules({
      react: child.React, 'react/jsx-runtime': jsxRuntime, 'react-native': paper,
      'react-native-safe-area-context': safeArea,
      '../../ui/theme': theme, '../../ui/Button': { Button: 'Button' }, '../../ui/Text': { Text: 'Text' },
      './BottomCard': { BottomCard: 'BottomCard' }, './paperTheme': paperTheme,
    }))
    return child.render(PermissionCard, props as Parameters<typeof PermissionCard>[0])
  }
  async function shoot() { press(aim(), 'PressTarget', 'Take the photo'); await settle(); return review() }
  const sessions = () => disk.native.previousWorkStorage.loadPreviousWorkSessions()
  const tempFiles = () => [...disk.files.keys()].filter((uri) => uri.includes('/TraceBuddyCamera/'))
  const keptFiles = () => [...disk.files.keys()].filter((uri) => uri.startsWith(keptDirectory))
  const back = () => [...hardwareBack].at(-1)?.()
  return { render, aim, review, recovery, shoot, sessions, tempFiles, keptFiles, emit, back, runtime, dimensions, announced, haptics, timers,
    nativeRemovalBlocked: () => nativeRemovalBlocked, ordinaryCamera, state, routeCalls, disk }
}

function ordinaryPreview(screen: ReturnType<typeof open>) {
  const tree = screen.render()
  const preview = requireElement(tree, 'PaperCamera')
  assert.equal(preview.props.wanted, true, 'ordinary preview still wants the camera')
  assert.equal(preview.props.sideFit, undefined, 'ordinary camera uses no upright pipeline or tracker')
  requireElement(tree, 'GuideLayer')
  requireElement(tree, 'BottomBar')
  assert.equal(find(tree, 'SnapAim'), undefined, 'the optional Snap ends')
  assert.equal(find(tree, 'SnapReview'), undefined, 'review stays closed')
  assert.equal(find(tree, 'Celebration'), undefined, 'Keep or Skip returns straight to live preview')
  assert.deepEqual(screen.routeCalls, [], 'no route change, AR restart or export')
}

async function reopenPhoto(disk: ReturnType<typeof nativeEnv>, sessionId: string) {
  const loader = createHookRuntime()
  let active = loader
  const exports: string[] = []
  const { default: PaperKeepsakeScreen } = loadHookModule<typeof import('../mobile/src/features/drawings/PaperKeepsakeScreen')>('mobile/src/features/drawings/PaperKeepsakeScreen.tsx', stubbedModules({
    react: new Proxy({}, { get: (_, name) => Reflect.get(active.React, name) }),
    'react/jsx-runtime': jsxRuntime,
    'expo-router': { useLocalSearchParams: () => ({ sessionId }), router: { replace: (to: string) => exports.push(to) } },
    'react-native': {
      ActivityIndicator: 'ActivityIndicator', View: 'View', Image: 'Image', ScrollView: 'ScrollView',
      StyleSheet: { create: (styles: unknown) => styles, absoluteFill: {} },
      useWindowDimensions: () => ({ width: 390, height: 844, fontScale: 1 }),
    },
    'react-native-safe-area-context': { useSafeAreaInsets: () => insets },
    '../../data/drawingLibrary': disk.library,
    '../../data/drawingImageFiles': disk.drawingImageFiles,
    '../../data/drawingPhotos': { currentDrawingImageUri: (uri: string) => uri },
    '../../data/practiceSource': practiceSource,
    '../../data/practiceImageCleanup': { drawingImageUris: () => [] },
    '../../ui/theme': theme,
    '../paper/paperTheme': paperTheme,
    './drawingsModel': drawingsModel,
    './usePaperCopy': { usePaperCopy: () => ({}) },
    '../draw/usePhotoExport': { usePhotoExport: () => ({ hold: () => exports.push('Photos') }) },
  }))
  loader.render(PaperKeepsakeScreen)
  await settle()
  const view = loader.render(PaperKeepsakeScreen) as unknown as Element
  assert.equal(typeof view.type, 'function', 'the saved photo viewer opens without a redirect')
  active = createHookRuntime()
  const image = requireElement(active.render(view.type as (props: never) => unknown, view.props as never), 'Image')
  assert.deepEqual(exports, [], 'reopening does not start Photos or change destination')
  return (image.props.source as { uri: string }).uri
}

const mayBeSaved = 'Your photo may already be in My drawings.'
const unknownKeep = 'We couldn’t tell if the photo was kept. Tap Try again to check.'
const confirmedKeep = 'This photo is in My drawings.'

async function unconfirmedKeep(screen: ReturnType<typeof open>) {
  const review = await screen.shoot()
  screen.disk.faults.moveLost = (uri) => {
    if (!uri.startsWith(recordRoot)) return false
    screen.disk.faults.infoFails = (uri) => uri.startsWith(recordRoot)
    return true
  }
  press(review, 'Button', 'Keep it')
  await settle()
  return review
}

// Exercise each review probe independently, so a failure in P1 can't hide P2 or P3.
const probes: [string, () => Promise<void>][] = []
for (const action of ['Skip photo', 'Retake', 'Android Back'] as const) {
  probes.push([action, async () => {
    const screen = open()
    const review = await screen.shoot()
    const delivery = hold()
    screen.state.confirmingKeep = delivery.pending
    press(review, 'Button', 'Keep it')
    await settle()
    assert.equal((await screen.sessions()).length, 1, action + ': the Keep wrote before its confirmation arrived')
    // A press queued before React disables the review must have the same rule.
    if (action === 'Android Back') assert.equal(screen.back(), true)
    else (requireElement(review, 'Button', action).props.onPress as () => void)()
    await settle()
    assert.equal((await screen.sessions()).length, 1, action + ': the selected Keep still publishes once')
    const saving = screen.review()
    assert.ok(screen.nativeRemovalBlocked(), 'the native stack also keeps the unsettled review on screen')
    assert.ok(screen.emit('beforeRemove'), 'a route removal cannot dismiss a pending Keep')
    if (action !== 'Android Back') {
      assert.equal(requireElement(saving, 'Button', action).props.disabled, true, action + ' is disabled until the Keep settles')
    } else {
      assert.equal(screen.back(), true)
      requireElement(screen.render(), 'SnapReview')
    }
    delivery.release()
    await settle()
    ordinaryPreview(screen)
    assert.equal((await screen.sessions()).length, 1, action + ': the single confirmed photo stays in My drawings')
    assert.deepEqual(screen.tempFiles(), [], action + ': the temporary capture is discarded')
  }])
}
probes.push(['Unknown outcome', async () => {
  const screen = open()
  const oldReview = await unconfirmedKeep(screen)
  const uncertain = screen.review()
  assert.equal(find(uncertain, 'Button', 'Skip photo'), undefined, 'an unknown outcome offers no Skip photo')
  assert.equal(find(uncertain, 'Button', 'Retake'), undefined, 'an unknown outcome offers no Retake')
  for (const label of ['Skip photo', 'Retake']) {
    (requireElement(oldReview, 'Button', label).props.onPress as () => void)()
  }
  assert.equal(screen.back(), true)
  assert.ok(screen.emit('beforeRemove'), 'Back cannot dismiss an unknown Keep')
  assert.ok(screen.announced.includes(unknownKeep), 'VoiceOver hears how to check the unknown save')
  ;(requireElement(uncertain, 'Image').props.onError as () => void)()
  const unreadable = screen.review()
  assert.ok(![...elements(unreadable)].some((node) => node.props.children === 'This photo couldn’t open. Take it again.'),
    'an unreadable review cannot suggest Retake before reconciliation')
  screen.disk.faults.infoFails = screen.disk.faults.moveLost = undefined
  press(unreadable, 'Button', 'Try again')
  await settle()
  ordinaryPreview(screen)
  assert.ok([...elements(screen.render())].some((node) => node.type === 'Pill' && node.props.text === 'This photo is in My drawings.'),
    'a successful check tells the family the photo was kept')
  assert.equal((await screen.sessions()).length, 1, 'Try again reconciles the existing photo without a duplicate')
}])
probes.push(['Interruption with unknown outcome', async () => {
  for (const interruption of ['background', 'permission', 'blur'] as const) {
    const screen = open()
    await unconfirmedKeep(screen)
    screen.review()
    if (interruption === 'background') {
      screen.disk.setAppState('background')
      screen.render()
      screen.disk.setAppState('active')
    } else if (interruption === 'permission') {
      screen.ordinaryCamera.access = 'denied'
      screen.ordinaryCamera.cameraOn = screen.ordinaryCamera.cameraReady = screen.ordinaryCamera.granted = false
      const card = screen.recovery()
      assert.ok([...elements(card)].some((node) => node.type === 'Text' && node.props.children === mayBeSaved),
        'permission recovery shows where the photo may be')
      assert.ok(screen.announced.some((text) => text.includes(mayBeSaved)), 'permission recovery reads the notice with VoiceOver')
      screen.ordinaryCamera.access = null
      screen.ordinaryCamera.cameraOn = screen.ordinaryCamera.cameraReady = screen.ordinaryCamera.granted = true
    } else {
      screen.emit('blur')
      const covered = screen.render()
      assert.ok(![...elements(covered)].some((node) => node.props.text === mayBeSaved),
        'a covering screen delays presentation of the interrupted Keep notice')
      screen.emit('focus')
    }
    const tree = screen.render()
    assert.ok([...elements(tree)].some((node) => node.type === 'Pill' && node.props.text === mayBeSaved),
      interruption + ': the preview explains where the photo may be')
    assert.equal(screen.announced.filter((text) => text.includes(mayBeSaved)).length, 1, interruption + ': the notice is announced once')
    ordinaryPreview(screen)
    screen.disk.faults.infoFails = screen.disk.faults.moveLost = undefined
    assert.equal((await screen.sessions()).length, 1, interruption + ': the possibly saved photo remains in My drawings')
    assert.deepEqual(screen.tempFiles(), [], interruption + ': the temporary capture is discarded')
    if (interruption === 'permission') {
      screen.ordinaryCamera.access = 'denied'
      const laterCard = screen.recovery()
      assert.ok(![...elements(laterCard)].some((node) => node.type === 'Text' && node.props.children === mayBeSaved),
        'a second permission card does not inherit the notice from recovery')
    }
  }
}])
probes.push(['Interruption while confirmation settles', async () => {
  const screen = open()
  const review = await screen.shoot()
  const delivery = hold()
  screen.state.confirmingKeep = delivery.pending
  press(review, 'Button', 'Keep it')
  await settle()
  assert.equal((await screen.sessions()).length, 1, 'the record lands before the camera interruption')
  screen.render()
  screen.disk.setAppState('inactive')
  screen.disk.setAppState('active')
  delivery.release()
  await settle()
  ordinaryPreview(screen)
  assert.ok([...elements(screen.render())].some((node) => node.type === 'Pill' && node.props.text === mayBeSaved),
    'an interruption before the Keep settles discloses the possibly saved photo')
  assert.equal((await screen.sessions()).length, 1, 'an interruption cannot create another photo')
  assert.deepEqual(screen.haptics, [], 'an interrupted Keep gives the notice without a late success cue')
}])
probes.push(['Queued aim controls', async () => {
  const screen = open()
  const oldAim = screen.aim()
  await screen.shoot()
  press(oldAim, 'PressTarget', 'Take the photo')
  await settle()
  assert.equal(screen.state.next, 2, 'a queued aiming shutter cannot replace a photo already in review')
  const delivery = hold()
  screen.state.confirmingKeep = delivery.pending
  press(screen.review(), 'Button', 'Keep it')
  await settle()
  press(oldAim, 'Button', 'Skip photo')
  requireElement(screen.render(), 'SnapReview')
  delivery.release()
  await settle()
  ordinaryPreview(screen)
  assert.equal((await screen.sessions()).length, 1, 'a queued aiming Skip cannot dismiss an unsettled Keep')
}])

async function openWithNotice(text: string) {
  const screen = open()
  await unconfirmedKeep(screen)
  const review = screen.review()
  if (text === confirmedKeep) {
    screen.disk.faults.infoFails = screen.disk.faults.moveLost = undefined
    press(review, 'Button', 'Try again')
    await settle()
  } else {
    screen.disk.setAppState('background')
    screen.disk.setAppState('active')
  }
  const hasNotice = () => [...elements(screen.render())].some((node) => node.type === 'Pill' && node.props.text === text)
  assert.ok(hasNotice(), 'the save notice appears on return to live preview')
  return { screen, hasNotice }
}

for (const text of [mayBeSaved, confirmedKeep]) {
  probes.push([`Timer for ${text}`, async () => {
    const { screen, hasNotice } = await openWithNotice(text)
    screen.timers.advance(paperTheme.paperTheme.timing.keepNoticeMs - 1)
    assert.ok(hasNotice(), 'the save notice remains readable for its full duration')
    screen.timers.advance(1)
    assert.equal(hasNotice(), false, 'the save notice expires on its own')
  }])
  probes.push([`One announcement for ${text}`, async () => {
    const { screen, hasNotice } = await openWithNotice(text)
    ;(requireElement(screen.render(), 'BottomBar').props.onPage as () => void)()
    screen.render()
    screen.timers.advance(paperTheme.paperTheme.timing.toastMs)
    assert.ok(hasNotice(), 'the notice remains readable after the shorter page toast')
    assert.equal(screen.announced.filter((announcement) => announcement.includes(text)).length, 1,
      'VoiceOver does not repeat the notice after a toast')
  }])
}

probes.push(['Notice waits for the foreground', async () => {
  const screen = open()
  await unconfirmedKeep(screen)
  screen.review()
  screen.disk.setAppState('background')
  screen.render()
  screen.timers.advance(paperTheme.paperTheme.timing.keepNoticeMs * 2)
  assert.equal(screen.announced.filter((text) => text.includes(mayBeSaved)).length, 0, 'a backgrounded notice has not been announced')
  screen.disk.setAppState('active')
  assert.ok([...elements(screen.render())].some((node) => node.type === 'Pill' && node.props.text === mayBeSaved),
    'a background trip cannot expire an unseen notice')
}])

probes.push(['Leave before the notice renders', async () => {
  const screen = open()
  await unconfirmedKeep(screen)
  screen.review()
  screen.disk.setAppState('inactive')
  screen.emit('blur')
  screen.disk.setAppState('active')
  screen.emit('focus')
  assert.ok(![...elements(screen.render())].some((node) => node.props.text === mayBeSaved),
    'leaving also clears a notice queued before the screen could render it')
}])

for (const action of ['Done', 'Snap', 'lock', 'leaving', 'permission'] as const) {
  probes.push([`Clear notice on ${action}`, async () => {
    const { screen, hasNotice } = await openWithNotice(mayBeSaved)
    const bar = requireElement(screen.render(), 'BottomBar').props
    if (action === 'Done' || action === 'Snap') {
      ;(bar.onDone as () => void)()
      const celebration = requireElement(screen.render(), 'Celebration').props
      if (action === 'Snap') {
        ;(celebration.onSnap as () => void)()
        ;(requireElement(screen.render(), 'SnapAim').props.onBack as () => void)()
      }
      ;(requireElement(screen.render(), 'Celebration').props.onKeepTracing as () => void)()
    } else if (action === 'lock') {
      ;(bar.onLock as () => void)()
      ;(requireElement(screen.render(), 'LockBadge').props.onUnlock as () => void)()
      screen.render()
      screen.timers.advance(paperTheme.paperTheme.timing.toastMs)
    } else if (action === 'leaving') {
      screen.emit('blur')
      screen.emit('focus')
    } else {
      screen.ordinaryCamera.access = 'denied'
      screen.ordinaryCamera.cameraOn = screen.ordinaryCamera.cameraReady = screen.ordinaryCamera.granted = false
      const card = screen.recovery()
      assert.ok(![...elements(card)].some((node) => node.type === 'Text' && node.props.children === mayBeSaved),
        'an unrelated permission card does not show an earlier save notice')
      screen.ordinaryCamera.access = null
      screen.ordinaryCamera.cameraOn = screen.ordinaryCamera.cameraReady = screen.ordinaryCamera.granted = true
    }
    assert.equal(hasNotice(), false, `${action} clears the save notice rather than temporarily hiding it`)
  }])
}
const failures: Error[] = []
for (const [name, check] of probes) {
  try {
    await check()
  } catch (error) {
    failures.push(new Error(name, { cause: error }))
  }
}
if (failures.length) throw new AggregateError(failures, 'Side Snap review probes')

{
  const screen = open()
  const preview = requireElement(screen.render(), 'PaperCamera')
  assert.equal(find(screen.render(), 'GuideLayer'), undefined, 'side-fit opens ordinary Snap with the guide hidden')
  assert.equal(preview.props.sideFit, undefined)
  const first = await screen.shoot()
  const [rejected] = screen.tempFiles()
  press(first, 'Button', 'Retake')
  assert.equal(screen.disk.files.has(rejected), false, 'Retake discards the first photo')
  const second = await screen.shoot()
  const [chosen] = screen.tempFiles()
  screen.disk.faults.copyFails = (uri) => uri.startsWith(keptDirectory)
  press(second, 'Button', 'Keep it')
  await settle()
  const failed = screen.review()
  assert.equal(find(failed, 'Image')?.props.accessibilityLabel, 'The photo of your drawing')
  assert.ok(screen.announced.includes('Couldn’t keep the photo. Tap Try again or Retake.'), 'VoiceOver hears the save error')
  assert.deepEqual(await screen.sessions(), [], 'a failed save has published nothing')
  assert.deepEqual(screen.tempFiles(), [chosen], 'the chosen review waits for Retry')
  const bytes = screen.disk.files.get(chosen)
  screen.disk.faults.copyFails = undefined
  press(failed, 'Button', 'Try again')
  await settle()
  ordinaryPreview(screen)
  assert.equal(requireElement(screen.render(), 'PaperCamera').props.nativeRef, preview.props.nativeRef, 'Keep uses the same ordinary camera')
  ;(requireElement(screen.render(), 'BottomBar').props.onDone as () => void)()
  const later = requireElement(screen.render(), 'Celebration')
  assert.deepEqual([later.props.kept, later.props.returning], [false, false], 'an ordinary Done can start a fresh celebration after side-fit Snap')
  ;(later.props.onSnap as () => void)()
  assert.equal(find(screen.aim(), 'Button', 'Skip photo'), undefined, 'the side-fit entry is spent once ordinary preview returns')
  const [kept] = await screen.sessions()
  assert.equal((await screen.sessions()).length, 1, 'Retake and Retry keep exactly one photo')
  assert.equal(screen.disk.files.get(kept.paperPhoto!.uri), bytes, 'the library has the guide-free still that was confirmed')
  assert.equal(catalog.paramsForSource(kept.source).id, 'fish', 'the photo belongs to the traced Fish')
  assert.deepEqual(screen.tempFiles(), [], 'both capture files were discarded')
  const again = open(screen.disk)
  press(again.aim(), 'Button', 'Skip photo')
  ordinaryPreview(again)
  assert.equal((await again.sessions()).length, 1, 'skipping on a second run keeps only the first photo')

  const abandoned = screen.disk.fileSystem.cacheDirectory + 'TraceBuddyCamera/abandoned.jpg'
  screen.disk.files.set(abandoned, 'old temporary photo')
  const reopened = nativeEnv({ kv: screen.disk.kv, files: screen.disk.files, imageCleanup: true, sideFitEnabled: true })
  const { runLocalClear } = loadHookModule<typeof import('../mobile/src/data/localClear')>('mobile/src/data/localClear.ts', stubbedModules({
    './nativeStorage': reopened.native,
  }))
  assert.equal((await runLocalClear('retry')).kind, 'complete')
  assert.equal(reopened.files.has(abandoned), false, 'cold start discards an abandoned camera file before opening the library')
  const [row] = await reopened.native.previousWorkStorage.loadPreviousWorkSessions()
  const destination = drawingsModel.reopenDestination(row)
  assert.equal(destination.kind, 'keepsake', 'My drawings opens the photo viewer directly')
  assert.ok(destination.kind === 'keepsake')
  const uri = await reopenPhoto(reopened, destination.href.params.sessionId)
  assert.equal(uri, row.paperPhoto!.uri)
  assert.equal(reopened.files.get(uri), bytes, 'reopening shows the same app-local photo')
  assert.deepEqual(reopened.shared, [], 'opening and keeping never hand a file to an export')
}

{
  const screen = open()
  const delivery = hold()
  screen.state.delivering = delivery.pending
  const aim = screen.aim()
  press(aim, 'PressTarget', 'Take the photo')
  await settle()
  assert.equal(screen.tempFiles().length, 1, 'the shot is on disk before React opens review')
  press(aim, 'Button', 'Skip photo')
  delivery.release()
  await settle()
  ordinaryPreview(screen)
  assert.deepEqual(screen.tempFiles(), [], 'skipping also discards a capture whose result is already on its way')
}

for (const action of ['Skip', 'Back', 'interrupt'] as const) {
  const screen = open()
  const parked = hold()
  screen.state.capturing = parked.pending
  const aim = screen.aim()
  press(aim, 'PressTarget', 'Take the photo')
  if (action === 'Skip') press(aim, 'Button', 'Skip photo')
  if (action === 'Back') screen.emit('beforeRemove')
  if (action === 'interrupt') { screen.disk.setAppState('inactive'); screen.disk.setAppState('active') }
  parked.release()
  await settle()
  const next = screen.render()
  assert.equal(find(next, 'SnapReview'), undefined, `${action}: late capture cannot reopen the review`)
  assert.deepEqual(screen.tempFiles(), [], `${action}: late capture is discarded`)
  assert.deepEqual(await screen.sessions(), [], `${action}: nothing is kept`)
  if (action === 'Skip') {
    press(aim, 'PressTarget', 'Take the photo')
    await settle()
    assert.equal(screen.state.next, 2, 'even a queued shutter tap after Skip takes no photo')
  }
}

{
  const screen = open()
  press(await screen.shoot(), 'Button', 'Skip photo')
  ordinaryPreview(screen)
  assert.deepEqual(await screen.sessions(), [], 'P4: Skip before starting a Keep writes nothing')
  assert.deepEqual(screen.tempFiles(), [], 'P4: Skip before starting a Keep removes the temporary file')
}

for (const action of ['Draw', 'step cards'] as const) {
  const screen = open()
  const review = await screen.shoot()
  const copy = hold()
  screen.disk.faults.writeGate = (uri) => uri.startsWith(keptDirectory) ? copy.pending : undefined
  press(review, 'Button', 'Keep it')
  await settle()
  assert.equal(requireElement(screen.review(), 'Button', 'Keeping…').props.disabled, true, 'a pending Keep refuses a second save tap')
  if (action === 'Draw' || action === 'step cards') {
    screen.ordinaryCamera.access = 'denied'
    screen.ordinaryCamera.cameraOn = screen.ordinaryCamera.cameraReady = screen.ordinaryCamera.granted = false
    const recovering = screen.render()
    const card = requireElement(recovering, 'PermissionCard')
    assert.equal(card.props.access, 'denied', 'the usual denied recovery card replaces Snap')
    ;(card.props.onOpenSettings as () => void)()
    const choices = card.props.cameraFree as { onDraw: () => void; onSteps: () => void }
    if (action === 'Draw') choices.onDraw()
    else choices.onSteps()
    assert.deepEqual(screen.routeCalls, ['settings', action === 'Draw' ? 'draw fish' : 'steps fish'], 'Settings and camera-free Fish both remain reachable')
    // A permission result after leaving for Draw updates the camera only. It cannot re-enter optional Snap.
    screen.ordinaryCamera.access = null
    screen.ordinaryCamera.cameraOn = screen.ordinaryCamera.cameraReady = screen.ordinaryCamera.granted = true
  }
  copy.release()
  await settle()
  assert.deepEqual(await screen.sessions(), [], `${action}: late save publishes no record`)
  assert.deepEqual(screen.keptFiles(), [], `${action}: no staged photo remains`)
  assert.deepEqual(screen.tempFiles(), [], `${action}: no temporary photo remains`)
  const next = screen.render()
  assert.equal(find(next, 'SnapReview'), undefined, `${action}: late save cannot reopen review`)
  assert.equal(find(next, 'SnapAim'), undefined, `${action}: late callbacks cannot reopen Snap`)
}

for (const label of ['Draw on the screen', 'Follow step cards']) {
  const screen = open(undefined, { starting: true })
  screen.ordinaryCamera.access = 'denied'
  press(screen.recovery(), 'Button', label)
  screen.ordinaryCamera.access = null
  screen.ordinaryCamera.cameraOn = screen.ordinaryCamera.cameraReady = screen.ordinaryCamera.granted = true
  assert.equal(find(screen.render(), 'SnapAim'), undefined, label + ' ends an optional Snap before the camera recovers')
}

{
  const screen = open(undefined, { starting: true })
  const loading = screen.aim()
  assert.equal(requireElement(loading, 'Pill').props.text, 'Starting the camera…')
  assert.equal(find(screen.render(), 'TopBar'), undefined, 'the waiting Snap shows one exit control')
  assert.equal(requireElement(loading, 'PressTarget', 'Take the photo').props.disabled, true)
  press(loading, 'Button', 'Skip photo')
  screen.ordinaryCamera.cameraOn = screen.ordinaryCamera.cameraReady = screen.ordinaryCamera.granted = true
  assert.equal(find(screen.render(), 'SnapAim'), undefined, 'Skip is available before permission or frames arrive')
}

{
  const screen = open(undefined, { line: { status: 'error', xml: '' } })
  press(await screen.shoot(), 'Button', 'Keep it')
  await settle()
  assert.equal((await screen.sessions()).length, 1, 'a guide that cannot reload does not block keeping a guide-free photo')
}

for (const [width, height] of [[390, 844], [844, 390], [1280, 1600], [1600, 1280]]) {
  const screen = open()
  Object.assign(screen.dimensions, { width, height, fontScale: 3 })
  requireElement(screen.aim(), 'Button', 'Skip photo')
  const review = await screen.shoot()
  const actions = requireElement(review, 'ScrollView')
  for (const label of ['Retake', 'Keep it', 'Skip photo']) requireElement(actions, 'Button', label)
  assert.equal(requireElement(review, 'Image').props.accessibilityLabel, 'The photo of your drawing')
  screen.runtime.unmount()
}

{
  const screen = open(undefined, { enabled: false })
  ordinaryPreview(screen)
  const { props } = requireElement(screen.render(), 'BottomBar')
  ;(props.onDone as () => void)()
  const celebration = requireElement(screen.render(), 'Celebration')
  ;(celebration.props.onSnap as () => void)()
  assert.ok(find(screen.aim(), 'GlassButton', 'Back'), 'ordinary Snap still goes back to the celebration')
  assert.equal(find(screen.aim(), 'Button', 'Skip photo'), undefined, 'flag off keeps the usual Snap controls')
  const disk = nativeEnv()
  const abandoned = disk.fileSystem.cacheDirectory + 'TraceBuddyCamera/previous.jpg'
  disk.files.set(abandoned, 'old camera file')
  await withinTurns(disk.native.sweepExpiredHandoffsInQueue(), 'ordinary startup cleanup')
  assert.ok(disk.files.has(abandoned), 'flag off keeps ordinary cold-start behavior')
}

console.log('Side-fit Snap checks passed')
