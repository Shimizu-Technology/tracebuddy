import assert from 'node:assert/strict'

import * as gestureSession from '../mobile/src/features/paper/gestureSession'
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
      './gestureSession': gestureSession,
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

// 5. useSceneLift + useGuideGesture + useRememberedSetup: temporary fit for camera and guide through an actual
//    gesture while More opens, twists/pinches, changes measured height and closes — keeping only intentional
//    user movement across save and reload, and preserving reach & minimum scale in short phone landscape.
await (async () => {
  const guideMotion = await import('../mobile/src/features/paper/guideMotion')
  const { theme } = await import('../mobile/src/ui/theme')
  const { space } = theme

  for (const stage of [{ width: 834, height: 1194 }, { width: 844, height: 390 }, { width: 390, height: 844 }, { width: 1280, height: 960 }]) {
    const liftRuntime = createHookRuntime()
    let reaction: { prepare: () => unknown; react: (now: never, previous: never) => void } | null = null
    let previous: unknown = null
    const step = () => {
      for (let pass = 0; pass < 6 && reaction; pass += 1) {
        const now = reaction.prepare()
        if (previous && JSON.stringify(now) === JSON.stringify(previous)) return
        const before = previous
        previous = now
        reaction.react(now as never, before as never)
      }
    }
    const { useSceneLift } = loadHookModule<typeof import('../mobile/src/features/paper/useSceneLift')>(
      'mobile/src/features/paper/useSceneLift.ts',
      {
        react: liftRuntime.React,
        'react-native-reanimated': {
          useSharedValue: <T>(value: T) => {
            const ref = liftRuntime.React.useRef<{ get: () => T; set: (next: T) => void } | null>(null)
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
        './gestureSession': gestureSession,
        './guideMotion': guideMotion,
        './paperTheme': paperThemeModule,
      },
    )
    const gestureRuntime = createHookRuntime()
    const { builders, chain } = gestureHarness()
    const { useGuideGesture } = loadHookModule<typeof import('../mobile/src/features/paper/useGuideGesture')>(
      'mobile/src/features/paper/useGuideGesture.ts',
      {
        react: gestureRuntime.React,
        'react-native': { AppState: { addEventListener: () => ({ remove() {} }) } },
        'expo-haptics': {},
        'react-native-gesture-handler': { Gesture: { Manual: chain } },
        'react-native-reanimated': {
          useSharedValue: <T>(value: T) => {
            const ref = gestureRuntime.React.useRef<{ get: () => T; set: (next: T) => void } | null>(null)
            if (!ref.current) {
              let currentValue = value
              ref.current = { get: () => currentValue, set: (next: T) => { currentValue = next } }
            }
            return ref.current
          },
        },
        'react-native-worklets': { scheduleOnRN: (run: (...args: unknown[]) => void, ...args: unknown[]) => run(...args) },
        './gestureSession': gestureSession,
        './guideMotion': guideMotion,
        './paperModel': paperModel,
        './paperTheme': paperThemeModule,
      },
    )

    const phoneLandscape = stage.height === 390
    const topLimit = phoneLandscape ? 64 : 88
    const bottomLimit = stage.height - 21 - paperTheme.size.lockButton - space.xxl - space.xl
    const rest = { x: stage.width / 2, y: (topLimit + bottomLimit) / 2 }
    const page = paperModel.fitPage(stage, 'portrait', bottomLimit - topLimit)
    const values = { x: shared(0), y: shared(60), scale: shared(1.8), rotation: shared(0), opacity: shared(0.6) }
    const gestureActive = shared(0)
    const options = (open: boolean, cover: number) => ({
      open, cover, values: values as never, gestureActive: gestureActive as never,
      rest, page, stage, topLimit, reduceMotion: true,
    })

    const assertVisible = (cover: number, label: string) => {
      const bounds = guideMotion.frameBounds(page, values.scale.get(), values.rotation.get())
      const currentLift = { dx: lift.lift.dx.get(), dy: lift.lift.dy.get(), scale: lift.lift.scale.get() }
      const center = guideMotion.liftedPoint({ x: rest.x + values.x.get(), y: rest.y + values.y.get() }, stage, currentLift)
      assert.ok(center.y + bounds.height * currentLift.scale / 2 <= stage.height - cover - space.md + 1e-6, `${label}: clears card bottom`)
      assert.ok(center.y - bounds.height * currentLift.scale / 2 >= topLimit + space.md - 1e-6, `${label}: clears top buttons`)
      assert.ok(center.x - bounds.width * currentLift.scale / 2 >= space.md - 1e-6, `${label}: clears left edge`)
      assert.ok(center.x + bounds.width * currentLift.scale / 2 <= stage.width - space.md + 1e-6, `${label}: clears right edge`)
    }

    let lift = liftRuntime.render(useSceneLift, options(false, 0))
    step()
    gestureRuntime.render(useGuideGesture, {
      values: values as never, rest, stage, handlePage: page, limits: paperTheme.scale,
      enabled: true, active: gestureActive as never, lift: lift.lift as never,
      onStart: () => {}, onEnd: () => {},
    })
    const gesture = builders[builders.length - 1]
    const manager = { activate() {}, end() {} }

    // Two fingers down on a large guide before More opens (centered on the guide).
    const startCenter = { x: rest.x + values.x.get(), y: rest.y + values.y.get() }
    const r = 60
    const startA = { id: 1, x: startCenter.x - r, y: startCenter.y }
    const startB = { id: 2, x: startCenter.x + r, y: startCenter.y }
    gesture.onTouchesDown({ allTouches: [startA, startB] } as never, manager as never)
    assert.equal(gestureActive.get(), 1)

    // Open More mid-gesture (40% detent estimate).
    const estimate = paperModel.sheetCover(stage.height, null)
    lift = liftRuntime.render(useSceneLift, options(true, estimate))
    step()
    assert.equal(values.scale.get(), 1.8, 'opening More mid-gesture leaves large guide scale untouched')
    assert.equal(values.y.get(), 60, 'opening More mid-gesture leaves position untouched')
    assertVisible(estimate, `${stage.width}x${stage.height} open mid-gesture`)

    // Pure 45-degree twist around the current lifted center (same distance and midpoint):
    // must rotate without permanently shrinking scale or shifting position.
    const liftedCenter = guideMotion.liftedPoint(startCenter, stage, { dx: lift.lift.dx.get(), dy: lift.lift.dy.get(), scale: lift.lift.scale.get() })
    gesture.onTouchesUp({ allTouches: [startA, startB], changedTouches: [startA, startB] } as never, manager as never)
    step()
    const onCenterA = { id: 1, x: liftedCenter.x - r, y: liftedCenter.y }
    const onCenterB = { id: 2, x: liftedCenter.x + r, y: liftedCenter.y }
    gesture.onTouchesDown({ allTouches: [onCenterA, onCenterB] } as never, manager as never)
    step()
    const diag = r / Math.SQRT2
    const twistedA = { id: 1, x: liftedCenter.x - diag, y: liftedCenter.y - diag }
    const twistedB = { id: 2, x: liftedCenter.x + diag, y: liftedCenter.y + diag }
    gesture.onTouchesMove({ allTouches: [twistedA, twistedB] } as never, manager as never)
    step()
    assert.ok(Math.abs(values.scale.get() - 1.8) < 1e-6, `twisting with More open keeps scale 1.8 (got ${values.scale.get()})`)
    assert.ok(Math.abs(values.x.get() - 0) < 1e-6, `centered twist keeps x 0 (got ${values.x.get()})`)
    assert.ok(Math.abs(values.y.get() - 60) < 1e-6, `centered twist keeps y 60 (got ${values.y.get()})`)
    assert.ok(Math.abs(values.rotation.get() - 45) < 1e-6, `twisting applies 45° rotation (got ${values.rotation.get()})`)
    assertVisible(estimate, `${stage.width}x${stage.height} after 45° twist`)

    // Measured height grows while fingers stay down: lift refits, holding fingers still causes zero drift.
    const measuredCover = stage.height * paperTheme.size.cardMaxHeightFraction + 29
    lift = liftRuntime.render(useSceneLift, options(true, measuredCover))
    step()
    assertVisible(measuredCover, `${stage.width}x${stage.height} after measured height change`)
    const beforeStill = { x: values.x.get(), y: values.y.get(), scale: values.scale.get(), rotation: values.rotation.get() }
    gesture.onTouchesMove({ allTouches: [twistedA, twistedB] } as never, manager as never)
    step()
    assert.ok(Math.abs(values.x.get() - beforeStill.x) < 1e-9, 'holding fingers still causes zero x drift')
    assert.ok(Math.abs(values.y.get() - beforeStill.y) < 1e-9, 'holding fingers still causes zero y drift')
    assert.ok(Math.abs(values.scale.get() - beforeStill.scale) < 1e-9, 'holding fingers still causes zero scale drift')
    assert.ok(Math.abs(values.rotation.get() - beforeStill.rotation) < 1e-9, 'holding fingers still causes zero rotation drift')

    // Finish gesture and close More: lift returns to identity and saved pose keeps only intentional movement.
    gesture.onTouchesUp({ allTouches: [twistedA, twistedB], changedTouches: [twistedA, twistedB] } as never, manager as never)
    step()
    lift = liftRuntime.render(useSceneLift, options(false, 0))
    step()
    assert.deepEqual({ dx: lift.lift.dx.get(), dy: lift.lift.dy.get(), scale: lift.lift.scale.get() }, { dx: 0, dy: 0, scale: 1 })
    assert.ok(Math.abs(values.scale.get() - 1.8) < 1e-6, 'closing More keeps the large guide scale')
    assert.ok(Math.abs(values.y.get() - 60) < 1e-6, 'closing More keeps the guide position')
    assert.ok(Math.abs(values.rotation.get() - 45) < 1e-6, 'and keeps the intentional twist')

    // Save and reload through restoreSetup: the intentional large rotated pose survives intact.
    const geometry = { stage, rest, artWidth: paperModel.fitArt(page).width }
    const orientation = paperModel.screenOrientation(stage)
    const raw = paperModel.serializeRememberedSetup(null, orientation, {
      x: values.x.get(), y: values.y.get(), scale: values.scale.get(), rotation: values.rotation.get(),
      opacity: values.opacity.get(), page: 'portrait',
    })
    const reloaded = paperModel.restoreSetup(raw, orientation, geometry)
    assert.ok(Math.abs(reloaded.scale - 1.8) < 0.01, 'save and reload preserves large guide scale')
    assert.ok(Math.abs(reloaded.y - 60) < 0.01, 'save and reload preserves guide position')
    assert.ok(Math.abs(reloaded.rotation - 45) < 0.01, 'save and reload preserves twist')

    // Short phone landscape: intentional pinch down to minimum scale and drag to edge remain reachable while More is open.
    if (phoneLandscape) {
      lift = liftRuntime.render(useSceneLift, options(true, estimate))
      step()
      const mid = { x: stage.width / 2, y: topLimit + 40 }
      const a1 = { id: 1, x: mid.x - 100, y: mid.y }
      const b1 = { id: 2, x: mid.x + 100, y: mid.y }
      gesture.onTouchesDown({ allTouches: [a1, b1] } as never, manager as never)
      step()
      // Pinch way inward: clamps at minimum scale 0.35 (never collapses to 0.01).
      const a2 = { id: 1, x: mid.x - 5, y: mid.y }
      const b2 = { id: 2, x: mid.x + 5, y: mid.y }
      gesture.onTouchesMove({ allTouches: [a2, b2] } as never, manager as never)
      step()
      assert.equal(values.scale.get(), paperTheme.scale.min, 'short phone landscape preserves minimum scale 0.35')
      assertVisible(estimate, 'short phone landscape at minimum scale with More open')
      gesture.onTouchesUp({ allTouches: [a2, b2], changedTouches: [a2, b2] } as never, manager as never)
      // Corner handle drag works on the lifted screen-space handle position.
      const currentLift = { dx: lift.lift.dx.get(), dy: lift.lift.dy.get(), scale: lift.lift.scale.get() }
      const cornerScene = paperModel.pageCorner('bottomRight', { x: rest.x + values.x.get(), y: rest.y + values.y.get() }, page, values.scale.get(), values.rotation.get())
      const cornerScreen = guideMotion.liftedPoint(cornerScene, stage, currentLift)
      gesture.onTouchesDown({ allTouches: [{ id: 3, x: cornerScreen.x, y: cornerScreen.y }] } as never, manager as never)
      step()
      gesture.onTouchesMove({ allTouches: [{ id: 3, x: cornerScreen.x + 25, y: cornerScreen.y + 25 }] } as never, manager as never)
      step()
      assert.ok(values.scale.get() > paperTheme.scale.min, 'corner handle is reachable while lifted in short landscape')
      assertVisible(estimate, 'short phone landscape after corner handle drag with More open')
      gesture.onTouchesUp({ allTouches: [{ id: 3, x: cornerScreen.x + 25, y: cornerScreen.y + 25 }], changedTouches: [{ id: 3 }] } as never, manager as never)
    }
  }
})()

// 6. Delayed bridge delivery (real queued scheduleOnRN), repeat orientation (A->B->A), reset, remount,
//    cancellation, Lock/Unlock, overlapping accessibility steps, and FadeSlider lifecycle edge cases.
await (async () => {
  const guideMotion = await import('../mobile/src/features/paper/guideMotion')
  const themeModule = await import('../mobile/src/ui/theme')

  let stored: string | null = null
  const appState = new Set<(state: string) => void>()
  const setupRuntimes: ReturnType<typeof createHookRuntime>[] = []
  const currentSetupRt = () => setupRuntimes[setupRuntimes.length - 1]
  const setupReact = new Proxy({}, { get: (_t, name) => (currentSetupRt().React as Record<string | symbol, unknown>)[name] })
  const timers = createFakeTimers()
  const setupModule = loadHookModule<typeof import('../mobile/src/features/paper/useRememberedSetup')>(
    'mobile/src/features/paper/useRememberedSetup.ts',
    {
      react: setupReact,
      'react-native': {
        AppState: {
          addEventListener: (_: string, listener: (state: string) => void) => {
            appState.add(listener)
            return { remove: () => appState.delete(listener) }
          },
        },
      },
      '../../data/nativeStorage': {
        readLocalSetting: async () => { await tick(); return stored },
        writeLocalSettingInQueue: async (_k: string, raw: string) => { await tick(); stored = raw },
        queueDrawingPreferencesOperation: createOperationQueue(),
      },
      '../../data/storageKeys': { savedAlignmentKey: 'tracebuddy.savedAlignment.v1' },
      './paperModel': paperModel,
      './paperTheme': paperThemeModule,
      './setupPersistence': setupPersistence,
      './setupTracker': setupTracker,
    },
    timers,
  )

  const bridgeQueue: (() => void)[] = []
  const drainBridge = () => { while (bridgeQueue.length) bridgeQueue.shift()!() }

  const makeGuide = () => {
    const rt = createHookRuntime()
    const { builders, chain } = gestureHarness()
    const { useGuideGesture } = loadHookModule<typeof import('../mobile/src/features/paper/useGuideGesture')>(
      'mobile/src/features/paper/useGuideGesture.ts',
      {
        react: rt.React,
        'react-native': { AppState: { addEventListener: () => ({ remove() {} }) } },
        'expo-haptics': {},
        'react-native-gesture-handler': { Gesture: { Manual: chain } },
        'react-native-reanimated': {
          useSharedValue: <T>(v: T) => {
            const ref = rt.React.useRef<{ get: () => T; set: (n: T) => void } | null>(null)
            if (!ref.current) { let cur = v; ref.current = { get: () => cur, set: (n: T) => { cur = n } } }
            return ref.current
          },
        },
        'react-native-worklets': { scheduleOnRN: (fn: (...a: unknown[]) => void, ...a: unknown[]) => { bridgeQueue.push(() => fn(...a)) } },
        './gestureSession': gestureSession,
        './guideMotion': guideMotion,
        './paperModel': paperModel,
        './paperTheme': paperThemeModule,
      },
    )
    return { rt, builders, useGuideGesture }
  }

  const makeSlider = () => {
    const rt = createHookRuntime()
    const { builders, chain } = gestureHarness()
    let adjust: ((event: { nativeEvent: { actionName: string } }) => void) | null = null
    const capture = (_: unknown, props: { onAccessibilityAction?: typeof adjust }) => {
      if (props.onAccessibilityAction) adjust = props.onAccessibilityAction
      return null
    }
    const { FadeSlider } = loadHookModule<typeof import('../mobile/src/features/paper/FadeSlider')>(
      'mobile/src/features/paper/FadeSlider.tsx',
      {
        react: rt.React,
        'react/jsx-runtime': { jsx: capture, jsxs: capture },
        'react-native': { StyleSheet: { create: (s: unknown) => s }, View: 'View' },
        'react-native-gesture-handler': { Gesture: { Pan: chain }, GestureDetector: 'GestureDetector' },
        'react-native-reanimated': {
          default: { View: 'Animated.View' },
          useAnimatedStyle: () => ({}),
          useSharedValue: <T>(v: T) => {
            const ref = rt.React.useRef<{ get: () => T; set: (n: T) => void } | null>(null)
            if (!ref.current) { let cur = v; ref.current = { get: () => cur, set: (n: T) => { cur = n } } }
            return ref.current
          },
        },
        'react-native-worklets': { scheduleOnRN: (fn: (...a: unknown[]) => void, ...a: unknown[]) => { bridgeQueue.push(() => fn(...a)) } },
        '../../ui/Icon': { Icon: 'Icon' },
        '../../ui/icons': { SunIcon: 'SunIcon', SunDimIcon: 'SunDimIcon' },
        '../../ui/theme': themeModule,
        './gestureSession': gestureSession,
        './paperModel': paperModel,
        './paperTheme': paperThemeModule,
      },
    )
    return { rt, builders, FadeSlider, adjust: () => adjust }
  }

  const values = { x: shared(0), y: shared(0), scale: shared(1), rotation: shared(0), opacity: shared(0.5) }
  const geometry = { stage: { width: 390, height: 844 }, rest: { x: 195, y: 400 }, artWidth: 300 }
  const background = () => { for (const l of appState) l('background') }
  const mountSetup = () => { setupRuntimes.push(createHookRuntime()) }
  const renderSetup = (o: ScreenOrientation, frozen = false) =>
    currentSetupRt().render(setupModule.useRememberedSetup, o, values as never, geometry, frozen)

  // 6a. Repeat orientation (A -> B -> A): queued old gesture end cannot consume a new drag on portrait.
  mountSetup()
  renderSetup('portrait')
  await ticks()
  let hook = renderSetup('portrait')
  const guide = makeGuide()
  const renderGuide = (h: typeof hook, enabled = true) => guide.rt.render(guide.useGuideGesture, {
    values: values as never, rest: geometry.rest, stage: geometry.stage, limits: paperTheme.scale,
    enabled, onStart: h.beginEdit, onEnd: h.finishEdit,
  })
  renderGuide(hook)
  const g1 = guide.builders[guide.builders.length - 1]
  const manager = { activate() {}, end() {} }
  const touch = [{ id: 1, x: 100, y: 200 }]
  g1.onTouchesDown({ allTouches: touch } as never, manager as never)
  drainBridge()
  g1.onTouchesUp({ allTouches: touch, changedTouches: touch } as never, manager as never)
  const delayedOldEnd = bridgeQueue.splice(0)
  assert.equal(delayedOldEnd.length, 1, 'old gesture end is queued on the bridge')

  renderSetup('landscape'); await ticks(); renderSetup('landscape')
  renderSetup('portrait'); await ticks(); hook = renderSetup('portrait')
  renderGuide(hook)
  const g2 = guide.builders[guide.builders.length - 1]
  g2.onTouchesDown({ allTouches: touch } as never, manager as never)
  drainBridge()
  values.x.set(30)
  // Deliver delayed old end AND an overlapping accessibility adjustment while new drag is still down!
  delayedOldEnd.forEach((fn) => fn())
  hook.persist()
  timers.advance(paperTheme.timing.saveDelayMs)
  await ticks()
  background()
  await ticks()
  values.x.set(85)
  background()
  await ticks()
  assert.equal(readRememberedSetup(stored, 'portrait')?.setup.x, 85, 'delayed old end + accessibility step never consume the active drag across A->B->A and background flush')

  // 6b. Reset + remount: delayed end and delayed start from pre-reset gesture cannot touch the new drag.
  g2.onTouchesCancelled({} as never, manager as never)
  const delayedPreResetEnd = bridgeQueue.splice(0)
  g2.onTouchesDown({ allTouches: touch } as never, manager as never)
  const delayedPreResetStart = bridgeQueue.splice(0)
  setupModule.invalidateRememberedSetup()
  currentSetupRt().unmount()
  await ticks()
  stored = null
  mountSetup()
  renderSetup('portrait')
  await ticks()
  hook = renderSetup('portrait')
  const guide2 = makeGuide()
  guide2.rt.render(guide2.useGuideGesture, {
    values: values as never, rest: geometry.rest, stage: geometry.stage, limits: paperTheme.scale,
    enabled: true, onStart: hook.beginEdit, onEnd: hook.finishEdit,
  })
  const g3 = guide2.builders[guide2.builders.length - 1]
  g3.onTouchesDown({ allTouches: touch } as never, manager as never)
  drainBridge()
  values.x.set(18)
  delayedPreResetEnd.forEach((fn) => fn())
  delayedPreResetStart.forEach((fn) => fn())
  background()
  await ticks()
  values.x.set(42)
  background()
  await ticks()
  assert.equal(readRememberedSetup(stored, 'portrait')?.setup.x, 42, 'post-reset drag survives pre-reset delayed start/end')
  guide2.rt.unmount()
  drainBridge()
  await ticks()

  // 6c. FadeSlider: unmount mid-drag (Lock) without native finalize, same-orientation remount (Unlock),
  //     late start/settle on unmounted slider, double finalize, delayed callbacks during a new drag,
  //     overlapping accessibility step, and optional callbacks (PaperLockScreen shape).
  {
    const slider1 = makeSlider()
    slider1.rt.render(slider1.FadeSlider as never, {
      opacity: values.opacity, syncKey: 0, onChangeStart: hook.beginEdit, onChangeEnd: hook.finishEdit, onStep: hook.persist,
    } as never)
    const pan1 = slider1.builders[0]
    ;(pan1.onBegin as (e: { y: number }) => void)({ y: 0 })
    drainBridge()
    values.opacity.set(0.85)
    // Lock unmounts FadeSlider mid-drag without native onFinalize.
    slider1.rt.unmount()
    timers.advance(paperTheme.timing.saveDelayMs)
    await ticks()
    assert.equal(readRememberedSetup(stored, 'portrait')?.setup.opacity, 0.85, 'unmounting FadeSlider mid-drag retires and saves its edit')

    // Simulate a late native onFinalize queued from the old gesture after unmount.
    ;(pan1.onFinalize as () => void)()
    const staleSliderFinalize = bridgeQueue.splice(0)

    // Same-orientation Unlock remounts FadeSlider; user starts a new drag.
    const slider2 = makeSlider()
    slider2.rt.render(slider2.FadeSlider as never, {
      opacity: values.opacity, syncKey: 0, onChangeStart: hook.beginEdit, onChangeEnd: hook.finishEdit, onStep: hook.persist,
    } as never)
    const pan2 = slider2.builders[0]
    ;(pan2.onBegin as (e: { y: number }) => void)({ y: 0.2 })
    drainBridge()
    values.opacity.set(0.4)
    // Deliver late finalize from unmounted slider1: must not update unmounted state or consume slider2's drag!
    staleSliderFinalize.forEach((fn) => fn())
    assert.equal(slider1.rt.updatesAfterUnmount(), 0, 'unmounted FadeSlider never calls setPercent')

    // Overlapping accessibility step during slider2's drag + double finalize check on an unrelated finalize.
    slider2.adjust()?.({ nativeEvent: { actionName: 'increment' } })
    background()
    await ticks()
    values.opacity.set(0.3)
    background()
    await ticks()
    assert.equal(readRememberedSetup(stored, 'portrait')?.setup.opacity, 0.3, 'new FadeSlider drag stays active after stale finalize and accessibility step')

    // End drag 1 (queued settle), immediately start drag 2 on same mounted slider, then deliver drag 1's settle + a duplicate finalize.
    ;(pan2.onFinalize as () => void)()
    ;(pan2.onFinalize as () => void)() // double finalize must be ignored
    const drag1Settle = bridgeQueue.splice(0)
    assert.equal(drag1Settle.length, 1, 'double onFinalize only schedules once')
    ;(pan2.onBegin as (e: { y: number }) => void)({ y: 0.5 })
    drainBridge() // drag 2 starts before drag 1's settle arrives
    drag1Settle.forEach((fn) => fn()) // drag 1's settle arrives while drag 2 is down
    values.opacity.set(0.75)
    background()
    await ticks()
    values.opacity.set(0.92)
    background()
    await ticks()
    assert.equal(readRememberedSetup(stored, 'portrait')?.setup.opacity, 0.92, 'delayed settle from previous drag does not consume new drag on same slider')
    slider2.rt.unmount()

    // Unmount FadeSlider when onBegin ran on UI thread BEFORE scheduleOnRN(start) arrived on JS:
    const slider3 = makeSlider()
    slider3.rt.render(slider3.FadeSlider as never, {
      opacity: values.opacity, syncKey: 0, onChangeStart: hook.beginEdit, onChangeEnd: hook.finishEdit, onStep: hook.persist,
    } as never)
    const pan3 = slider3.builders[0]
    ;(pan3.onBegin as (e: { y: number }) => void)({ y: 0 })
    const unmountedPendingStart = bridgeQueue.splice(0)
    values.opacity.set(0.65)
    slider3.rt.unmount()
    timers.advance(paperTheme.timing.saveDelayMs)
    await ticks()
    assert.equal(readRememberedSetup(stored, 'portrait')?.setup.opacity, 0.65, 'unmount saves UI-started fade drag even before start bridge callback arrives')
    unmountedPendingStart.forEach((fn) => fn())
    assert.equal(slider3.rt.updatesAfterUnmount(), 0, 'late start after unmount does not update state')

    // PaperLockScreen usage: optional onChangeStart and onStep omitted.
    const lockSlider = makeSlider()
    let lockEnded = 0
    lockSlider.rt.render(lockSlider.FadeSlider as never, {
      opacity: values.opacity, syncKey: 0, onChangeEnd: () => { lockEnded += 1 },
    } as never)
    const lockPan = lockSlider.builders[0]
    ;(lockPan.onFinalize as () => void)() // finalize without begin
    drainBridge()
    assert.equal(lockEnded, 0, 'finalize without begin does not call onChangeEnd')
    ;(lockPan.onBegin as (e: { y: number }) => void)({ y: 0 })
    ;(lockPan.onFinalize as () => void)()
    ;(lockPan.onFinalize as () => void)()
    drainBridge()
    assert.equal(lockEnded, 1, 'PaperLockScreen optional callbacks pair cleanly once')
    lockSlider.rt.unmount()
  }

  // 6d. Reachable 48 pt edge placement preserved across failed write, turn A->B->A, reopen and retry.
  {
    let failWrites = true
    const edgeRuntimes: ReturnType<typeof createHookRuntime>[] = []
    const edgeRt = () => edgeRuntimes[edgeRuntimes.length - 1]
    const edgeReact = new Proxy({}, { get: (_t, name) => (edgeRt().React as Record<string | symbol, unknown>)[name] })
    const edgeAppState = new Set<(s: string) => void>()
    let edgeStored: string | null = null
    const edgeModule = loadHookModule<typeof import('../mobile/src/features/paper/useRememberedSetup')>(
      'mobile/src/features/paper/useRememberedSetup.ts',
      {
        react: edgeReact,
        'react-native': { AppState: { addEventListener: (_: string, l: (s: string) => void) => { edgeAppState.add(l); return { remove: () => edgeAppState.delete(l) } } } },
        '../../data/nativeStorage': {
          readLocalSetting: async () => { await tick(); return edgeStored },
          writeLocalSettingInQueue: async (_k: string, raw: string) => { await tick(); if (failWrites) throw new Error('disk full'); edgeStored = raw },
          queueDrawingPreferencesOperation: createOperationQueue(),
        },
        '../../data/storageKeys': { savedAlignmentKey: 'tracebuddy.savedAlignment.v1' },
        './paperModel': paperModel,
        './paperTheme': paperThemeModule,
        './setupPersistence': setupPersistence,
        './setupTracker': setupTracker,
      },
    )
    const edgeValues = { x: shared(0), y: shared(0), scale: shared(1), rotation: shared(0), opacity: shared(0.6) }
    const phoneGeom = { stage: { width: 390, height: 844 }, rest: { x: 195, y: 420 }, artWidth: 260 }
    const landGeom = { stage: { width: 844, height: 390 }, rest: { x: 422, y: 148.5 }, artWidth: 112 }
    const renderEdge = (o: ScreenOrientation) => edgeRt().render(edgeModule.useRememberedSetup, o, edgeValues as never, o === 'portrait' ? phoneGeom : landGeom, false)
    edgeRuntimes.push(createHookRuntime())
    renderEdge('portrait')
    await ticks()
    const h = renderEdge('portrait')
    // Place center at 48 pt from left edge (offset -147).
    const edit = h.beginEdit()
    edgeValues.x.set(48 - phoneGeom.rest.x)
    h.finishEdit(edit)
    for (const l of edgeAppState) l('background')
    await ticks()
    // Rotate away and back while writes still fail.
    renderEdge('landscape'); await ticks(); renderEdge('landscape')
    renderEdge('portrait'); await ticks(); renderEdge('portrait')
    assert.equal(phoneGeom.rest.x + edgeValues.x.get(), 48, '48 pt edge placement survives failed write and A->B->A turn')
    // Reopen while writes still fail, then recover and retry.
    edgeRt().unmount()
    await ticks()
    edgeRuntimes.push(createHookRuntime())
    renderEdge('portrait')
    await ticks()
    renderEdge('portrait')
    assert.equal(phoneGeom.rest.x + edgeValues.x.get(), 48, '48 pt edge placement survives reopen')
    failWrites = false
    for (const l of edgeAppState) l('background')
    await ticks()
    assert.equal(readRememberedSetup(edgeStored, 'portrait')?.setup.x, 48 - phoneGeom.rest.x, 'retry writes exact 48 pt edge placement')
    edgeRt().unmount()
  }

  currentSetupRt().unmount()
})()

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
        '../../../modules/tracebuddy-ar/src/TraceBuddyARModule': { isTraceBuddyARSupported: () => false },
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
        './paperNavigation': { canDrawInstead: true, canStickToPaper: false, drawOnScreenInstead: () => {} },
        './paperStore': {
          paperStore: { startPicture: () => () => {}, connect: () => () => {}, set: () => {}, get: () => ({ sheetOpen: false, sheetTop: null, lightLines: false, mirror: false, canUseLightLines: true, stickAvailable: false }) },
          usePaperOptions: () => ({ sheetOpen: false, sheetTop: null, lightLines: false, mirror: false, canUseLightLines: true, stickAvailable: false }),
        },
        './paperTheme': paperThemeModule,
        './PermissionCard': { PermissionCard: 'PermissionCard' },
        './paperPicture': { resolvePaperPicture: () => ({ key: 'fish', kind: 'drawing', name: 'Fish', aspect: 1, picture: { id: 'fish' } }) },
        './SnapPhoto': { SnapAim: 'SnapAim', SnapReview: 'SnapReview' },
        './snapShots': { createSnapShots: () => ({ drop() {}, close() {}, invalidate() {}, begin() {}, hold() {}, isOpen: () => true }) },
        './TableStandIn': { TableStandIn: 'TableStandIn' },
        './TipsCard': { TipsCard: 'TipsCard' },
        './useCameraAccess': { useCameraAccess: () => ({ cameraOn: true, cameraReady: true, camera: 'real', access: null, restart() {}, retry() {}, openSettings() {}, onCameraReady() {}, onMountError() {} }) },
        './useChildModeGuard': { useChildModeGuard: () => () => {} },
        './usePhotoLease': { usePhotoLease: () => {} },
        './useRememberedSetup': { useRememberedSetup: () => setupState },
        './useSceneLift': { useSceneLift: () => ({ style: {}, lift: { dx: shared(0), dy: shared(0), scale: shared(1) } }) },
        './useStickHandoff': { useStickHandoff: () => ({ handedOff: false, start: () => {} }) },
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

    // Done flow: TopBar is hidden so Close cannot bypass Celebration or Snap.
    const bottomBar = rendered.find((el) => el.type === BottomBar)
    assert.ok(bottomBar)
    ;(bottomBar.props.onDone as () => void)()
    rerenderSession()
    assert.equal(rendered.find((el) => el.type === TopBar), undefined, 'Done celebration hides TopBar')
    const celebration = rendered.find((el) => el.type === Celebration)
    assert.ok(celebration)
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
          readLocalSetting: async () => { readAttempts += 1; await tick(); throw new Error('disk unreadable') },
          writeLocalSettingInQueue: async () => { writes += 1 },
          queueDrawingPreferencesOperation: createOperationQueue(),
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
      'react-native-worklets': { scheduleOnRN: (run: (...args: unknown[]) => void, ...args: unknown[]) => run(...args) },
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

console.log('Paper hook checks passed: background flush, Stick hand-off, setup recovery, fade steps, delayed gesture identity, temporary More lift, edge restore, and exit safety.')
