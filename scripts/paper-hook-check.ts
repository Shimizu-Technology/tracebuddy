import assert from 'node:assert/strict'

import * as paperModel from '../mobile/src/features/paper/paperModel'
import { readRememberedSetup } from '../mobile/src/features/paper/paperModel'
import type { GuideSetup, ScreenOrientation } from '../mobile/src/features/paper/paperModel'
import { paperStore } from '../mobile/src/features/paper/paperStore'
import * as paperStoreModule from '../mobile/src/features/paper/paperStore'
import * as paperThemeModule from '../mobile/src/features/paper/paperTheme'
import { paperTheme } from '../mobile/src/features/paper/paperTheme'
import * as setupPersistence from '../mobile/src/features/paper/setupPersistence'
import * as setupTracker from '../mobile/src/features/paper/setupTracker'
import { createOperationQueue } from '../mobile/practiceOperations'
import { createFakeTimers, createHookRuntime, loadHookModule } from './paper-hook-harness'

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0))
const ticks = async (count = 6) => { for (let i = 0; i < count; i += 1) await tick() }
const shared = (value: number) => {
  let current = value
  return { get: () => current, set: (next: number) => { current = next } }
}

// 1. useRememberedSetup itself: the app goes to the background in the middle of a gesture (fingers down, the
//    gesture hasn't finished, so nothing has called persist). The AppState listener's flush saves the guide as
//    it is right then, for the orientation that owns it.
await (async () => {
  let stored: string | null = null
  const appState = new Set<(state: string) => void>()
  const runtime = createHookRuntime()
  const { useRememberedSetup } = loadHookModule<typeof import('../mobile/src/features/paper/useRememberedSetup')>(
    'mobile/src/features/paper/useRememberedSetup.ts',
    {
      react: runtime.React,
      'react-native': {
        AppState: {
          addEventListener: (_type: string, listener: (state: string) => void) => {
            appState.add(listener)
            return { remove: () => appState.delete(listener) }
          },
        },
      },
      '../../data/nativeStorage': {
        readLocalSetting: async () => { await tick(); return stored },
        writeLocalSettingInQueue: async (_key: string, raw: string) => { await tick(); stored = raw },
        queueDrawingPreferencesOperation: createOperationQueue(),
      },
      '../../data/storageKeys': { savedAlignmentKey: 'tracebuddy.savedAlignment.v1' },
      './paperModel': paperModel,
      './paperTheme': paperThemeModule,
      './setupPersistence': setupPersistence,
      './setupTracker': setupTracker,
    },
  )
  const values = { x: shared(0), y: shared(0), scale: shared(1), rotation: shared(0), opacity: shared(0.5) }
  const geometry = { stage: { width: 390, height: 844 }, rest: { x: 195, y: 400 }, artWidth: 300 }
  const run = (orientation: ScreenOrientation) => runtime.render(useRememberedSetup, orientation, values as never, geometry, false)

  run('portrait')
  await ticks()
  const hook = run('portrait')
  assert.equal(hook.hydrated, true, 'loaded')
  assert.equal(appState.size, 1, 'listening to AppState')

  hook.beginEdit() // the gesture starts (useGuideGesture's onStart)
  values.x.set(33) // fingers move; the gesture never finishes
  values.y.set(-12)
  values.scale.set(1.3)
  for (const listener of appState) listener('background')
  await ticks()
  const saved: GuideSetup | undefined = readRememberedSetup(stored, 'portrait')?.setup
  assert.ok(saved, 'the background flush saved')
  assert.deepEqual({ x: saved.x, y: saved.y, scale: saved.scale }, { x: 33, y: -12, scale: 1.3 }, 'the in-progress gesture, as it was')
  assert.equal(readRememberedSetup(stored, 'landscape')?.setup, undefined, 'for portrait only')

  // Leaving the screen flushes too.
  hook.beginEdit()
  values.x.set(40)
  runtime.unmount()
  await ticks()
  assert.equal(readRememberedSetup(stored, 'portrait')?.setup.x, 40, 'closing mid-gesture saves it')
  assert.equal(appState.size, 0, 'and stops listening')
})()

// 2. useStickHandoff: the camera comes back whenever the hand-off to Stick to paper doesn't happen.
await (async () => {
  const load = (focus: { focused: boolean }) => {
    const runtime = createHookRuntime()
    const timers = createFakeTimers()
    const opened: unknown[] = []
    let restarted = 0
    let focusEffect: (() => void | (() => void)) | null = null
    let focusCleanup: void | (() => void)
    const navigation = { isFocused: () => focus.focused }
    const { useStickHandoff } = loadHookModule<typeof import('../mobile/src/features/paper/useStickHandoff')>(
      'mobile/src/features/paper/useStickHandoff.ts',
      {
        react: runtime.React,
        'expo-router': {
          useNavigation: () => navigation,
          useFocusEffect: (effect: () => void | (() => void)) => { focusEffect = effect },
        },
        './paperNavigation': { canStickToPaper: true, openStickToPaper: (...args: unknown[]) => { opened.push(args) } },
        './paperStore': paperStoreModule,
        './paperTheme': paperThemeModule,
      },
      timers,
    )
    const params = { id: 'happy-crab' }
    const restartCamera = () => { restarted += 1 }
    const render = () => runtime.render(useStickHandoff, params, undefined, restartCamera)
    const screen = {
      hook: render(),
      render() { screen.hook = render() },
      focus() {
        focus.focused = true
        focusCleanup = focusEffect?.()
        screen.render()
      },
      blur() {
        focus.focused = false
        if (typeof focusCleanup === 'function') focusCleanup()
        focusCleanup = undefined
        screen.render()
      },
    }
    if (focus.focused) screen.focus()
    return { screen, timers, opened, restarted: () => restarted, runtime }
  }

  // Waiting starts after this focus began (iPad card: no native sheet, the screen keeps focus), then something
  // else takes focus before AR opens. The camera must come back.
  {
    paperStore.set({ sheetOpen: false })
    const { screen, timers, opened } = load({ focused: true })
    screen.hook.start()
    screen.render()
    assert.equal(screen.hook.handedOff, true, 'the camera lets go')
    screen.blur()
    assert.equal(screen.hook.handedOff, false, 'blur while waiting gives the camera back')
    timers.advance(paperTheme.timing.cameraHandoffMs * 2)
    assert.equal(opened.length, 0, 'and AR never opens')
    assert.equal(timers.pending(), 0)
  }

  // The timer fires while the screen isn't focused (no blur reached it first): it declines and resets.
  {
    paperStore.set({ sheetOpen: false })
    const focus = { focused: true }
    const { screen, timers, opened } = load(focus)
    screen.hook.start()
    screen.render()
    focus.focused = false
    timers.advance(paperTheme.timing.cameraHandoffMs)
    screen.render()
    assert.equal(opened.length, 0, 'AR doesn\'t open over another screen')
    assert.equal(screen.hook.handedOff, false, 'and the camera comes back')
    screen.hook.start()
    assert.equal(timers.pending(), 1, 'Stick to paper can be tried again')
  }

  // The phone's native More sheet: the screen is blurred while More is open. Stick to paper waits for More to
  // close, the screen gets focus back, and AR opens.
  {
    paperStore.set({ sheetOpen: true })
    const { screen, timers, opened, restarted } = load({ focused: true })
    screen.blur() // More opened over it
    screen.hook.start()
    screen.render()
    paperStore.set({ sheetOpen: false }) // More closes...
    screen.focus() // ...and the screen is focused again: still waiting
    assert.equal(screen.hook.handedOff, true)
    timers.advance(paperTheme.timing.cameraHandoffMs)
    assert.equal(opened.length, 1, 'AR opens')
    screen.blur() // AR on top
    screen.focus() // back from AR
    assert.equal(screen.hook.handedOff, false, 'coming back gives the camera back')
    assert.equal(restarted(), 1, 'and restarts it')
  }
})()

// 3. useRememberedSetup through failed saves, turns, leaving and coming back (#52, #87). One module instance
//    plays the app process: each mount gets a fresh component, the module-level state survives between them.
await (async () => {
  type Setup = Partial<GuideSetup>
  let stored: string | null = null
  let failWrites = false
  let readDelay = 1
  const runtimes: ReturnType<typeof createHookRuntime>[] = []
  const current = () => runtimes[runtimes.length - 1]
  const react = new Proxy({}, { get: (_target, name) => (current().React as Record<string | symbol, unknown>)[name] })
  const appState = new Set<(state: string) => void>()
  const queue = createOperationQueue()
  const writeRaw = async (raw: string) => {
    await tick()
    if (failWrites) throw new Error('disk full')
    stored = raw
  }
  const nativeStorage = {
    readLocalSetting: async () => { const value = stored; for (let i = 0; i < readDelay; i += 1) await tick(); return value },
    writeLocalSetting: (_key: string, serialize: () => string, isCurrent: () => boolean) =>
      queue(async () => { if (!isCurrent()) return false; await writeRaw(serialize()); return true }),
    writeLocalSettingInQueue: (_key: string, raw: string) => writeRaw(raw),
    queueDrawingPreferencesOperation: queue,
  }
  const hookModule = loadHookModule<typeof import('../mobile/src/features/paper/useRememberedSetup')>(
    'mobile/src/features/paper/useRememberedSetup.ts',
    {
      react,
      'react-native': {
        AppState: {
          addEventListener: (_type: string, listener: (state: string) => void) => {
            appState.add(listener)
            return { remove: () => appState.delete(listener) }
          },
        },
      },
      '../../data/nativeStorage': nativeStorage,
      '../../data/storageKeys': { savedAlignmentKey: 'tracebuddy.savedAlignment.v1' },
      './paperModel': paperModel,
      './paperTheme': paperThemeModule,
      './setupPersistence': setupPersistence,
      './setupTracker': setupTracker,
    },
  )
  const values = { x: shared(0), y: shared(0), scale: shared(1), rotation: shared(0), opacity: shared(0.5) }
  const geometry = { stage: { width: 390, height: 844 }, rest: { x: 195, y: 400 }, artWidth: 300 }
  const mount = () => { runtimes.push(createHookRuntime()) }
  const run = (orientation: ScreenOrientation) => current().render(hookModule.useRememberedSetup, orientation, values as never, geometry, false)
  const background = () => { for (const listener of appState) listener('background') }
  const edit = (hook: ReturnType<typeof run>, setup: Setup) => {
    hook.beginEdit()
    if (setup.x !== undefined) values.x.set(setup.x)
    if (setup.opacity !== undefined) values.opacity.set(setup.opacity)
  }
  const saved = (orientation: ScreenOrientation) => readRememberedSetup(stored, orientation)?.setup

  // Saved before: portrait x 5, landscape x -5.
  stored = paperModel.serializeRememberedSetup(paperModel.serializeRememberedSetup(null, 'portrait', { ...paperModel.defaultGuideSetup, x: 5 }), 'landscape', { ...paperModel.defaultGuideSetup, x: -5 })

  mount()
  run('portrait')
  await ticks()
  let hook = run('portrait')
  assert.equal(values.x.get(), 5, 'portrait loads')

  // A fade drag and a move, interrupted by the background while the disk is full.
  failWrites = true
  edit(hook, { x: 30, opacity: 0.8 })
  background()
  await ticks()
  assert.equal(saved('portrait')?.x, 5, 'the save failed')

  // Turn away: landscape loads; its own edit also fails to save.
  run('landscape')
  await ticks(12)
  hook = run('landscape')
  assert.equal(hook.hydrated, true)
  assert.equal(values.x.get(), -5, 'landscape shows its own setup')
  edit(hook, { x: -40 })
  hook.persist()
  background()
  await ticks()

  // And back: portrait shows the newest edit, not the older stored record.
  run('portrait')
  await ticks(12)
  hook = run('portrait')
  assert.equal(hook.hydrated, true)
  assert.deepEqual({ x: values.x.get(), opacity: values.opacity.get() }, { x: 30, opacity: 0.8 }, 'the failed portrait edit is not replaced by the stored one')

  // Leave and open the screen again, still unable to save: both orientations keep their newest edit.
  current().unmount()
  await ticks()
  mount()
  run('portrait')
  await ticks(12)
  assert.equal(run('portrait').hydrated, true)
  assert.equal(values.x.get(), 30, 'revisiting portrait keeps the newest edit')
  run('landscape')
  await ticks(12)
  assert.equal(run('landscape').hydrated, true)
  assert.equal(values.x.get(), -40, 'revisiting landscape keeps the newest edit')

  // The disk recovers: the retry writes the newest setup for each orientation.
  failWrites = false
  background()
  await ticks(12)
  assert.deepEqual({ portrait: saved('portrait')?.x, opacity: saved('portrait')?.opacity, landscape: saved('landscape')?.x },
    { portrait: 30, opacity: 0.8, landscape: -40 }, 'the retry saved the newest adjustment for each orientation')

  // A slow read finishes after the screen has closed: it must not touch the guide.
  current().unmount()
  await ticks()
  mount()
  readDelay = 8
  values.x.set(999)
  run('portrait')
  current().unmount()
  await ticks(20)
  assert.equal(values.x.get(), 999, 'a load that finishes after leaving applies nothing')
  readDelay = 1
  await ticks()
})()

// Capture the callbacks the components register with the native gesture builder.
function gestureHarness() {
  const builders: Record<string, (...args: never[]) => unknown>[] = []
  const chain = () => {
    const handlers: Record<string, (...args: never[]) => unknown> = {}
    builders.push(handlers)
    const builder: Record<string, unknown> = new Proxy({}, {
      get: (_target, name: string) => (value: unknown) => {
        if (typeof value === 'function') handlers[name] = value as never
        return builder
      },
    })
    return builder
  }
  return { builders, chain }
}

// 4. The fade slider marks the setup dirty when a drag starts, so backgrounding mid-drag still saves it.
await (async () => {
  const runtime = createHookRuntime()
  const { builders, chain } = gestureHarness()
  let adjust: (event: { nativeEvent: { actionName: string } }) => void
  const captureAction = (_: unknown, props: { onAccessibilityAction?: typeof adjust }) => {
    if (props.onAccessibilityAction) adjust = props.onAccessibilityAction
    return null
  }
  const { FadeSlider } = loadHookModule<typeof import('../mobile/src/features/paper/FadeSlider')>(
    'mobile/src/features/paper/FadeSlider.tsx',
    {
      react: runtime.React,
      'react/jsx-runtime': { jsx: captureAction, jsxs: captureAction },
      'react-native': { StyleSheet: { create: (styles: unknown) => styles }, View: 'View' },
      'react-native-gesture-handler': { Gesture: { Pan: chain }, GestureDetector: 'GestureDetector' },
      'react-native-reanimated': { default: { View: 'Animated.View' }, useAnimatedStyle: () => ({}), useSharedValue: (value: number) => runtime.React.useRef(shared(value)).current },
      'react-native-worklets': { scheduleOnRN: (run: (...args: unknown[]) => void, ...args: unknown[]) => run(...args) },
      '../../ui/Icon': { Icon: 'Icon' },
      '../../ui/icons': { SunIcon: 'SunIcon', SunDimIcon: 'SunDimIcon' },
      '../../ui/theme': await import('../mobile/src/ui/theme'),
      './paperModel': paperModel,
      './paperTheme': paperThemeModule,
    },
  )
  const opacity = shared(0.5)
  let started = 0
  let ended = 0
  let stepped = 0
  runtime.render(FadeSlider as never, {
    opacity, syncKey: 0, onChangeStart: () => { started += 1 }, onChangeEnd: () => { ended += 1 },
    onStep: () => { stepped += 1 },
  } as never)
  const pan = builders[builders.length - 1]
  assert.ok(pan.onBegin, 'the slider has a drag')
  ;(pan.onBegin as (event: { y: number }) => void)({ y: 0 })
  assert.equal(started, 1, 'touching the slider marks the setup dirty before any finish')
  adjust!({ nativeEvent: { actionName: 'decrement' } })
  assert.equal(stepped, 1, 'an accessibility adjustment persists by itself')
  assert.equal(ended, 0, 'an accessibility adjustment cannot end another drag')
  ;(pan.onFinalize as () => void)()
  assert.equal(ended, 1)
})()

// 5. useSceneLift: More opens while two fingers are already on the guide (iPad card). The visible band is set
//    at once and the guide is pulled into it, without waiting for the fingers to move.
await (async () => {
  const runtime = createHookRuntime()
  let reaction: { prepare: () => unknown; react: (now: never, previous: never) => void } | null = null
  let previous: unknown = null
  const step = () => {
    for (let pass = 0; pass < 5 && reaction; pass += 1) {
      const now = reaction.prepare()
      if (previous && JSON.stringify(now) === JSON.stringify(previous)) return
      const before = previous
      previous = now
      reaction.react(now as never, before as never)
    }
  }
  const guideMotion = await import('../mobile/src/features/paper/guideMotion')
  const { theme } = await import('../mobile/src/ui/theme')
  const { useSceneLift } = loadHookModule<typeof import('../mobile/src/features/paper/useSceneLift')>(
    'mobile/src/features/paper/useSceneLift.ts',
    {
      react: runtime.React,
      'react-native-reanimated': {
        useSharedValue: <T>(value: T) => {
          const ref = runtime.React.useRef<{ get: () => T; set: (next: T) => void } | null>(null)
          if (!ref.current) {
            let currentValue = value
            ref.current = { get: () => currentValue, set: (next: T) => { currentValue = next } }
          }
          return ref.current
        },
        useAnimatedReaction: (prepare: () => unknown, react: (now: never, previous: never) => void) => { reaction = { prepare, react } },
        useAnimatedStyle: (style: () => { transform: unknown }) => ({ get transform() { return style().transform } }),
        cancelAnimation: () => undefined,
        withSpring: (value: number) => value,
      },
      '../../ui/theme': { theme },
      './guideMotion': guideMotion,
      './paperTheme': paperThemeModule,
    },
  )
  const { space } = theme
  for (const stage of [{ width: 834, height: 1194 }, { width: 844, height: 390 }, { width: 1280, height: 960 }]) {
    const phone = stage.height === 390
    const topLimit = phone ? 64 : 88
    const bottomLimit = stage.height - 21 - paperTheme.size.lockButton - space.xxl - space.xl
    const rest = { x: stage.width / 2, y: (topLimit + bottomLimit) / 2 }
    const page = paperModel.fitPage(stage, 'portrait', bottomLimit - topLimit)
    const values = { x: shared(0), y: shared(120), scale: shared(1), rotation: shared(32) }
    const gestureActive = shared(1)
    const options = (open: boolean, cover: number) => ({
      open, cover, values: values as never, gestureActive: gestureActive as never,
      rest, page, stage, topLimit, reduceMotion: true,
    })
    runtime.render(useSceneLift, options(false, 0))
    step()
    const estimate = paperModel.sheetCover(stage.height, null)
    // Include the old tall landscape card as a worst case, even though phones now cap More at 40%.
    for (const cover of [estimate, stage.height * paperTheme.size.cardMaxHeightFraction + 29]) {
      const lift = runtime.render(useSceneLift, options(true, cover))
      step()
      const band = lift.band.get()
      assert.ok(band, 'the band is set when More opens during a gesture')
      assert.equal(values.scale.get(), 1, 'opening More cannot shrink the saved guide')
      assert.equal(values.y.get(), 120, 'opening More cannot move the saved guide')
      const bounds = guideMotion.frameBounds(page, values.scale.get(), values.rotation.get())
      const { transform: [{ translateX: dx }, { translateY: dy }, { scale }] } = lift.style
      const center = guideMotion.liftedPoint({ x: rest.x, y: rest.y + values.y.get() }, stage, { dx, dy, scale })
      assert.ok(center.y + bounds.height * scale / 2 <= stage.height - cover - space.md + 1e-6, 'frame clears measured card')
      assert.ok(center.y - bounds.height * scale / 2 >= topLimit + space.md - 1e-6, 'frame clears buttons')
      assert.ok(rest.y + values.y.get() + bounds.height / 2 <= band.bottom + 1e-6)
      assert.ok(rest.y + values.y.get() - bounds.height / 2 >= band.top - 1e-6)
      for (const rotation of [0, 45, 90]) {
        const pose = guideMotion.clampToBand({ x: 0, y: 500, scale: 1, rotation }, page, rest, band)
        assert.ok(pose.scale >= paperTheme.scale.min)
        const frame = guideMotion.frameBounds(page, pose.scale, rotation)
        assert.ok(rest.y + pose.y + frame.height / 2 <= band.bottom + 1e-6)
        assert.ok(rest.y + pose.y - frame.height / 2 >= band.top - 1e-6)
      }
    }
    const closed = runtime.render(useSceneLift, options(false, 0))
    step()
    assert.equal(closed.band.get(), null)
    assert.equal(values.scale.get(), 1)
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
      'react-native-reanimated': { useSharedValue: (value: number) => runtime.React.useRef(shared(value)).current },
      'react-native-worklets': { scheduleOnRN: (run: () => void) => run() },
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
    active, onStart: () => { edits++ }, onEnd: () => { edits-- },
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

console.log('Paper hook checks passed: background flush, Stick hand-off, setup recovery, fade steps, interrupted gestures and More bounds.')
