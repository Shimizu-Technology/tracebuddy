import assert from 'node:assert/strict'
import * as gestureSession from '../mobile/src/features/paper/gestureSession'
import * as paperModel from '../mobile/src/features/paper/paperModel'
import type { ScreenOrientation } from '../mobile/src/features/paper/paperModel'
import * as paperThemeModule from '../mobile/src/features/paper/paperTheme'
import { paperTheme } from '../mobile/src/features/paper/paperTheme'
import * as setupPersistence from '../mobile/src/features/paper/setupPersistence'
import * as setupTracker from '../mobile/src/features/paper/setupTracker'
import { createOperationQueue } from '../mobile/practiceOperations'
import { tick, ticks, shared, runNow, gestureHarness, createFakeTimers, createHookRuntime, loadHookModule } from './paper-hook-harness'

// 7. Persistent setup read failure keeps Close accessible without exposing navigation when locked or bypassing
//    Done/Snap, and exiting cancels delayed retry/save callbacks.
await (async () => {
  const themeModule = await import('../mobile/src/ui/theme')

  // 7a. Render real PaperScreen / PaperSession across setup load failure, ready, locked, Done, and Snap states.
  {
    let activeRt = createHookRuntime()
    const react = new Proxy({}, { get: (_t, name) => (activeRt.React as Record<string | symbol, unknown>)[name] })
    const rendered: { type: unknown; props: Record<string, unknown> }[] = []
    const jsx = (type: unknown, props: Record<string, unknown>) => {
      rendered.push({ type, props })
      return { type, props }
    }
    const TopBar = Symbol('TopBar')
    const BottomBar = Symbol('BottomBar')
    const Celebration = Symbol('Celebration')
    let setupState = {
      page: 'portrait' as const, loadedOrientation: null as ScreenOrientation | null, hydrated: false, loadFailed: true, layoutKey: 0,
      beginEdit: () => null, finishEdit: () => {}, persist: () => {}, changePage: () => {}, recenter: () => {},
    }
    let closedCount = 0
    const cameraReady = { cameraOn: true, cameraReady: true, camera: 'real', access: null as string | null, granted: true, restart() {}, retry() {}, openSettings() {}, onCameraReady() {}, onMountError() {} }
    let cameraStub = cameraReady
    const stickIdle = { handedOff: false, stuck: false, releaseKey: 0, start: () => {}, cancel: () => {}, retry: () => {}, released: () => {}, blocked: () => {} }
    let stickStub = stickIdle
    let stickArgs: unknown[] = []
    const { PaperScreen } = loadHookModule<typeof import('../mobile/src/features/paper/PaperScreen')>(
      'mobile/src/features/paper/PaperScreen.tsx',
      {
        react,
        'react/jsx-runtime': { jsx, jsxs: jsx },
        'react-native': {
          Alert: { alert: () => {} },
          BackHandler: { addEventListener: () => ({ remove() {} }) },
          Image: { getSize: () => {} },
          Platform: { OS: 'ios', isPad: false },
          StyleSheet: { create: (s: unknown) => s, absoluteFill: {} },
          useWindowDimensions: () => ({ width: 390, height: 844 }),
          View: 'View',
        },
        'expo-camera': { CameraView: 'CameraView' },
        'expo-haptics': { impactAsync: async () => {}, ImpactFeedbackStyle: { Medium: 'medium' } },
        'expo-keep-awake': { activateKeepAwakeAsync: async () => {}, deactivateKeepAwake: async () => {} },
        'expo-router': { router: { back: () => { closedCount += 1 }, push: () => {}, dismissTo: () => {}, canGoBack: () => true }, useNavigation: () => ({ isFocused: () => true }) },
        'expo-router/build/react-navigation/core': { usePreventRemove: () => {} },
        'expo-status-bar': { StatusBar: 'StatusBar' },
        'react-native-reanimated': {
          default: { View: 'Animated.View' },
          useSharedValue: <T>(v: T) => {
            const ref = activeRt.React.useRef<{ get: () => T; set: (n: T) => void } | null>(null)
            if (!ref.current) { let cur = v; ref.current = { get: () => cur, set: (n: T) => { cur = n } } }
            return ref.current
          },
        },
        'react-native-view-shot': { captureRef: async () => '' },
        'react-native-safe-area-context': { useSafeAreaInsets: () => ({ top: 47, bottom: 34, left: 0, right: 0 }) },
        '../../../modules/tracebuddy-ar/src/TraceBuddyARModule': { isTraceBuddyARSupported: () => false, hasTraceBuddyCamera: () => false, canAuthorizeCameraRelease: () => false },
        '../../devKit': { devKitEnabled: false },
        '../../data/drawingPhotos': { currentDrawingImageUri: (u: string) => u },
        '../../data/paperKeepsake': { discardPaperShot: async () => {}, savePaperKeepsake: async () => {} },
        '../../data/storageKeys': { parentSetupSeenKey: 'parentSetupSeen' },
        '../../data/localSettings': { parentSetupSeenValue: '1', parseParentSetupSeen: () => true },
        '../../data/nativeStorage': { readLocalSetting: async () => '1', writeLocalSetting: async () => true },
        '../../data/usePictureLine': { usePictureLine: () => ({ status: 'ready', xml: '<svg/>' }) },
        '../../ui/Button': { Button: 'Button' },
        '../../ui/icons': { DotsThreeIcon: 'DotsThreeIcon' },
        '../../ui/Text': { Text: 'Text' },
        '../../ui/theme': themeModule,
        '../../ui/useReduceMotion': { useReduceMotion: () => false },
        './BottomCard': { BottomCard: 'BottomCard' },
        './Celebration': { Celebration },
        './FadeSlider': { FadeSlider: 'FadeSlider' },
        './GuideLayer': { GuideLayer: 'GuideLayer', GuideTouchLayer: 'GuideTouchLayer' },
        './LockBadge': { LockBadge: 'LockBadge' },
        './MoreSheet': { MoreContent: 'MoreContent' },
        './PaperControls': { BottomBar, Pill: 'Pill', TopBar },
        './paperModel': paperModel,
        './paperNavigation': { canStickToPaper: false, cameraFreeOptions: () => ({ onDraw() {} }) },
        './paperStore': {
          paperStore: { startPicture: () => () => {}, connect: () => () => {}, set: () => {}, get: () => ({ sheetOpen: false, sheetTop: null, lightLines: false, mirror: false, canUseLightLines: true, stickAvailable: false }) },
          usePaperOptions: () => ({ sheetOpen: false, sheetTop: null, lightLines: false, mirror: false, canUseLightLines: true, stickAvailable: false }),
        },
        './paperTheme': paperThemeModule,
        './PermissionCard': { PermissionCard: 'PermissionCard', CameraBusyCard: 'CameraBusyCard', CameraSwitchingCard: 'CameraSwitchingCard' },
        './PaperCamera': { PaperCamera: 'PaperCamera' },
        './paperPicture': { resolvePaperPicture: () => ({ key: 'fish', kind: 'drawing', name: 'Fish', aspect: 1, picture: { id: 'fish' } }) },
        './SnapPhoto': { SnapAim: 'SnapAim', SnapReview: 'SnapReview' },
        './snapShots': { createSnapShots: () => ({ drop() {}, close() {}, invalidate() {}, begin() {}, hold() {}, isOpen: () => true }) },
        './TableStandIn': { TableStandIn: 'TableStandIn' },
        './TipsCard': { TipsCard: 'TipsCard' },
        './useCameraAccess': { useCameraAccess: () => cameraStub },
        './useChildModeGuard': { useChildModeGuard: () => () => {} },
        './usePhotoLease': { usePhotoLease: () => {} },
        './useRememberedSetup': { useRememberedSetup: () => setupState },
        './useSceneLift': { useSceneLift: () => ({ style: {}, lift: { dx: shared(0), dy: shared(0), scale: shared(1) } }) },
        './useSnapRetirement': { useSnapRetirement: () => {} },
        './useStickHandoff': { useStickHandoff: (...args: unknown[]) => { stickArgs = args; return stickStub } },
      },
    )
    const wrapper = activeRt.render(PaperScreen as never, { params: { id: 'fish' } } as never) as { type: (props: Record<string, unknown>) => unknown; props: Record<string, unknown> }
    activeRt = createHookRuntime()
    const rerenderSession = () => {
      rendered.length = 0
      activeRt.render(wrapper.type as never, wrapper.props as never)
    }

    // Persistent setup read failure with camera and line ready: Close IS shown, More is hidden.
    rerenderSession()
    const failedTopBar = rendered.find((el) => el.type === TopBar)
    assert.ok(failedTopBar, 'TopBar with Close stays accessible during persistent setup read failure')
    assert.equal(failedTopBar.props.action, undefined, 'More stays gated while setup failed to load')
    ;(failedTopBar.props.onClose as () => void)()
    assert.equal(closedCount, 1, 'tapping Close exits normally')

    // Hydrated ready state: Close + More shown.
    setupState = { ...setupState, loadedOrientation: 'portrait', hydrated: true, loadFailed: false }
    rerenderSession()
    const readyTopBar = rendered.find((el) => el.type === TopBar)
    assert.ok(readyTopBar && readyTopBar.props.action, 'ready state shows Close and More')
    const preview = rendered.find((el) => el.type === 'PaperCamera')
    assert.equal(typeof preview?.props.onCameraLost, 'function', 'the camera\'s loss event retires Snap directly (#93 recheck)')

    // Done flow: TopBar is hidden so Close cannot bypass Celebration or Snap.
    const bottomBar = rendered.find((el) => el.type === BottomBar)
    assert.ok(bottomBar)
    ;(bottomBar.props.onDone as () => void)()
    rerenderSession()
    assert.equal(rendered.find((el) => el.type === TopBar), undefined, 'Done celebration hides TopBar')
    const celebration = rendered.find((el) => el.type === Celebration)
    assert.ok(celebration)

    // Camera permission goes away under the celebration while a stuck switch shows its busy card (#93 review):
    // in that very render the permission choices, Draw on the screen and Close are reachable, nothing covers them.
    cameraStub = { ...cameraReady, cameraOn: false, cameraReady: false, access: 'denied', granted: false }
    stickStub = { ...stickIdle, stuck: true }
    rerenderSession()
    const permission = rendered.find((el) => el.type === 'PermissionCard')
    assert.ok(permission, 'the permission choices show at once')
    assert.equal(typeof permission.props.onOpenSettings, 'function')
    assert.equal(typeof (permission.props.cameraFree as { onDraw?: unknown } | undefined)?.onDraw, 'function', 'and Draw on the screen')
    assert.ok(rendered.find((el) => el.type === TopBar), 'Close is reachable')
    assert.equal(rendered.find((el) => el.type === Celebration), undefined, 'the celebration doesn\'t cover them')
    assert.equal(rendered.find((el) => el.type === 'CameraBusyCard'), undefined, 'nor does the busy card')
    cameraStub = cameraReady
    stickStub = stickIdle
    rerenderSession()
    assert.ok(rendered.find((el) => el.type === Celebration), 'with the camera back, the celebration returns')

    // #93 recheck: the camera failed at run time (permission still granted, the preview unmounted). Stick to
    // paper may not start or keep waiting: the hand-off hears that the camera can't be used, so a stale More
    // request is refused and the ordinary Try again only restarts the preview.
    assert.equal(stickArgs[3], true, 'a working camera allows Stick to paper')
    cameraStub = { ...cameraReady, cameraOn: false, cameraReady: false, access: 'unavailable', granted: true }
    rerenderSession()
    assert.equal(stickArgs[3], false, 'an unavailable camera ends and refuses the switch')
    cameraStub = cameraReady
    rerenderSession()

    // While the switch waits for the camera's stop: a status and a way back right away, before any timeout,
    // and not over the busy card or the permission choices.
    const cancelSwitch = () => {}
    stickStub = { ...stickIdle, handedOff: true, cancel: cancelSwitch }
    rerenderSession()
    const switching = rendered.find((el) => el.type === 'CameraSwitchingCard')
    assert.ok(switching, 'the wait is visible and announced')
    assert.equal(switching.props.onBack, cancelSwitch, 'Back to the camera cancels the switch')
    stickStub = { ...stickIdle, handedOff: true, stuck: true, cancel: cancelSwitch }
    rerenderSession()
    assert.equal(rendered.find((el) => el.type === 'CameraSwitchingCard'), undefined, 'the busy card replaces it')
    assert.ok(rendered.find((el) => el.type === 'CameraBusyCard'))
    cameraStub = { ...cameraReady, cameraOn: false, cameraReady: false, access: 'denied', granted: false }
    stickStub = { ...stickIdle, handedOff: true, cancel: cancelSwitch }
    rerenderSession()
    assert.equal(rendered.find((el) => el.type === 'CameraSwitchingCard'), undefined, 'permission choices come first')
    cameraStub = cameraReady
    stickStub = stickIdle
    rerenderSession()
    ;(celebration.props.onSnap as () => void)()
    rerenderSession()
    assert.equal(rendered.find((el) => el.type === TopBar), undefined, 'Snap aim hides TopBar')
    ;(celebration.props.onKeepTracing as () => void)()
    // Return to normal via a fresh session to test Lock hiding TopBar.
    activeRt.unmount()
    activeRt = createHookRuntime()
    rerenderSession()
    const lockBar = rendered.find((el) => el.type === BottomBar)
    assert.ok(lockBar)
    ;(lockBar.props.onLock as () => void)()
    rerenderSession()
    assert.equal(rendered.find((el) => el.type === TopBar), undefined, 'locked child mode hides TopBar')
    activeRt.unmount()
  }

  // 7b. Exiting during persistent setup read failure cancels retry timers and disarms delayed callbacks.
  {
    const timers = createFakeTimers()
    let readAttempts = 0
    let writes = 0
    const rt = createHookRuntime()
    const { useRememberedSetup } = loadHookModule<typeof import('../mobile/src/features/paper/useRememberedSetup')>(
      'mobile/src/features/paper/useRememberedSetup.ts',
      {
        react: rt.React,
        'react-native': { AppState: { addEventListener: () => ({ remove() {} }) } },
        '../../data/nativeStorage': {
          readLocalSettingInQueue: async () => { readAttempts += 1; await tick(); throw new Error('disk unreadable') },
          writeLocalSettingInQueue: async () => { writes += 1; return true },
          queueSettingsOperation: createOperationQueue(),
        },
        '../../data/storageKeys': { savedAlignmentKey: 'tracebuddy.savedAlignment.v1' },
        './paperModel': paperModel,
        './paperTheme': paperThemeModule,
        './setupPersistence': setupPersistence,
        './setupTracker': setupTracker,
      },
      timers,
    )
    const values = { x: shared(0), y: shared(0), scale: shared(1), rotation: shared(0), opacity: shared(0.6) }
    const geometry = { stage: { width: 390, height: 844 }, rest: { x: 195, y: 400 }, artWidth: 300 }
    const hook = rt.render(useRememberedSetup, 'portrait', values as never, geometry, false)
    await ticks()
    assert.equal(readAttempts, 1)
    assert.equal(timers.pending(), 1, 'failed read scheduled a retry timer')
    // Exit screen while retrying!
    rt.unmount()
    assert.equal(timers.pending(), 0, 'exiting cancels pending retry timer immediately')
    // Advancing time and invoking stale callbacks after exit must neither retry nor schedule timers nor write.
    timers.advance(paperTheme.timing.loadRetryMs * 5)
    hook.beginEdit()
    hook.persist()
    hook.finishEdit(null)
    timers.advance(paperTheme.timing.saveDelayMs * 5)
    await ticks()
    assert.equal(readAttempts, 1, 'no retry runs after exit')
    assert.equal(timers.pending(), 0, 'stale callbacks after exit schedule zero timers')
    assert.equal(writes, 0, 'stale callbacks after exit write nothing')
  }
})()

// A turn or Lock can remove the recognizer before native cancellation arrives.
for (const stop of ['disable', 'unmount']) {
  const runtime = createHookRuntime()
  const { builders, chain } = gestureHarness()
  const { useGuideGesture } = loadHookModule<typeof import('../mobile/src/features/paper/useGuideGesture')>(
    'mobile/src/features/paper/useGuideGesture.ts',
    {
      react: runtime.React,
      'react-native': { AppState: { addEventListener: () => ({ remove() {} }) } },
      'expo-haptics': {},
      'react-native-gesture-handler': { Gesture: { Manual: chain } },
      'react-native-reanimated': {
        useSharedValue: <T>(value: T) => {
          const ref = runtime.React.useRef<{ get: () => T; set: (next: T) => void } | null>(null)
          if (!ref.current) { let current = value; ref.current = { get: () => current, set: (next: T) => { current = next } } }
          return ref.current
        },
      },
      'react-native-worklets': { scheduleOnUI: runNow, scheduleOnRN: (run: (...args: unknown[]) => void, ...args: unknown[]) => run(...args) },
      './gestureSession': gestureSession,
      './guideMotion': await import('../mobile/src/features/paper/guideMotion'),
      './paperModel': paperModel,
      './paperTheme': paperThemeModule,
    },
  )
  let edits = 0
  const active = shared(0)
  const options = {
    values: { x: shared(0), y: shared(0), scale: shared(1), rotation: shared(0) },
    rest: { x: 195, y: 400 }, stage: { width: 390, height: 844 }, limits: paperTheme.scale,
    active, onStart: () => { edits++; return edits }, onEnd: () => { edits-- },
  }
  runtime.render(useGuideGesture, { ...options, enabled: true } as never)
  const gesture = builders[0]
  const manager = { activate() {}, end() {} }
  const allTouches = [{ id: 1, x: 80, y: 160 }, { id: 2, x: 160, y: 80 }]
  gesture.onTouchesDown({ allTouches } as never, manager as never)
  assert.equal(active.get(), 1)
  assert.equal(edits, 1)
  if (stop === 'unmount') runtime.unmount()
  else runtime.render(useGuideGesture, { ...options, enabled: false } as never)
  assert.equal(active.get(), 0, stop)
  assert.equal(edits, 0, stop)
  gesture.onTouchesCancelled({} as never, manager as never)
  assert.equal(edits, 0, 'late cancellation does not end a second edit')
}
