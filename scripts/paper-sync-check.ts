import assert from 'node:assert/strict'
import * as arTraceState from '../mobile/src/features/ar/arTraceState'
import * as gestureSession from '../mobile/src/features/paper/gestureSession'
import * as guideMotion from '../mobile/src/features/paper/guideMotion'
import * as paperLockModel from '../mobile/src/features/paper/paperLockModel'
import * as paperModel from '../mobile/src/features/paper/paperModel'
import type { GuideSetup, ScreenOrientation } from '../mobile/src/features/paper/paperModel'
import * as paperThemeModule from '../mobile/src/features/paper/paperTheme'
import * as setupPersistence from '../mobile/src/features/paper/setupPersistence'
import * as setupTracker from '../mobile/src/features/paper/setupTracker'
import { createOperationQueue } from '../mobile/practiceOperations'
import { tick, ticks, createFakeTimers, createHookRuntime, createUIThread, gestureHarness, loadHookModule, stubbedModules } from './paper-hook-harness'

// 8. The invariant in syncedValue.ts: on the JS thread, nothing derived from a shared value is read after a JS
//    write unless the read is guaranteed to observe that write. createUIThread queues every JS write until
//    `runUI`, so each case below acts in the gap where a raw `get` still returns the old value.
const themeModule = await import('../mobile/src/ui/theme')

type Element = { type: unknown; props: Record<string, unknown> }
type UI = ReturnType<typeof createUIThread>
type Synced = ReturnType<UI['synced']>
type Runtime = ReturnType<typeof createHookRuntime>
const step = (actionName: string) => ({ nativeEvent: { actionName } })
const near = (actual: number, expected: number, message: string) => assert.ok(Math.abs(actual - expected) < 1e-9, `${message}: ${actual}, expected ${expected}`)

/** React, JSX, Reanimated, Worklets and the gesture builder, over one UI thread. JSX elements land in `rendered`. */
function fakes(runtime: Runtime, ui: UI) {
  const rendered: Element[] = []
  const jsx = (type: unknown, props: Record<string, unknown>) => {
    const element = { type, props }
    rendered.push(element)
    return element
  }
  const reactions: { prepare: () => unknown; react: (now: unknown, before: unknown) => void; before: { value: unknown } }[] = []
  const { builders, chain } = gestureHarness(ui.onUI)
  const modules = {
    react: runtime.React,
    'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'Fragment' },
    'react-native': {
      AppState: { addEventListener: () => ({ remove() {} }) },
      BackHandler: { addEventListener: () => ({ remove() {} }) },
      Platform: { OS: 'ios', isPad: false },
      StyleSheet: { create: (styles: unknown) => styles, absoluteFill: {} },
      useWindowDimensions: () => ({ width: 390, height: 844 }),
      View: 'View',
    },
    'react-native-gesture-handler': { Gesture: { Pan: chain, Manual: chain }, GestureDetector: 'GestureDetector' },
    'react-native-reanimated': {
      __esModule: true,
      default: { View: 'Animated.View' },
      useAnimatedStyle: () => ({}),
      useSharedValue: <T>(initial: T) => {
        const ref = runtime.React.useRef<ReturnType<typeof ui.sharedValue<T>> | null>(null)
        ref.current ??= ui.sharedValue(initial)
        return ref.current
      },
      useAnimatedReaction: (prepare: () => unknown, react: (now: unknown, before: unknown) => void) => {
        const before = runtime.React.useRef<unknown>(null)
        const slot = runtime.React.useRef(-1)
        if (slot.current < 0) slot.current = reactions.length
        reactions[slot.current] = { prepare, react, before: { get value() { return before.current }, set value(next) { before.current = next } } }
      },
    },
    'react-native-worklets': { scheduleOnUI: ui.scheduleOnUI, scheduleOnRN: (run: (...args: unknown[]) => void, ...args: unknown[]) => run(...args) },
    'react-native-safe-area-context': { useSafeAreaInsets: () => ({ top: 47, bottom: 34, left: 0, right: 0 }) },
    '../../ui/theme': themeModule,
    './gestureSession': gestureSession,
    './guideMotion': guideMotion,
    './paperLockModel': paperLockModel,
    './paperModel': paperModel,
    './paperTheme': paperThemeModule,
    './setupPersistence': setupPersistence,
    './setupTracker': setupTracker,
  }
  return {
    modules, rendered, builders,
    find: (match: (element: Element) => boolean) => rendered.findLast(match),
    /** The UI thread catches up, and its reactions report back. */
    settle() {
      ui.runUI()
      for (const { prepare, react, before } of reactions) ui.onUI(() => { const now = prepare(); react(now, before.value); before.value = now })
    },
  }
}

const saved: Record<ScreenOrientation, GuideSetup> = {
  portrait: { x: -40, y: 30, scale: 0.8, rotation: 10, opacity: 0.25, page: 'portrait' },
  landscape: { x: 60, y: -20, scale: 1.4, rotation: -20, opacity: 0.6, page: 'landscape' },
}
const bothSaved = () => paperModel.serializeRememberedSetup(paperModel.serializeRememberedSetup(null, 'portrait', saved.portrait), 'landscape', saved.landscape)

function storage(initial: string | null) {
  let stored = initial
  const queue = createOperationQueue()
  const read = async () => { await tick(); return stored }
  return {
    module: {
      readLocalSetting: read, readLocalSettingInQueue: read,
      writeLocalSettingInQueue: async (_key: string, raw: string) => { await tick(); stored = raw; return true },
      queueDrawingPreferencesOperation: queue, queueSettingsOperation: queue,
    },
    setup: (orientation: ScreenOrientation) => paperModel.readRememberedSetup(stored, orientation)?.setup,
  }
}

/** useRememberedSetup on a lagging UI thread, opened in portrait with both orientations saved. */
async function openSetup() {
  const ui = createUIThread()
  const runtime = createHookRuntime()
  const timers = createFakeTimers()
  const backing = storage(bothSaved())
  const listeners = new Set<(state: string) => void>()
  const { useRememberedSetup } = loadHookModule<typeof import('../mobile/src/features/paper/useRememberedSetup')>(
    'mobile/src/features/paper/useRememberedSetup.ts',
    {
      ...fakes(runtime, ui).modules,
      'react-native': { AppState: { addEventListener: (_: string, listener: (state: string) => void) => { listeners.add(listener); return { remove: () => listeners.delete(listener) } } } },
      '../../data/nativeStorage': backing.module,
      '../../data/storageKeys': { savedAlignmentKey: 'tracebuddy.savedAlignment.v1' },
    },
    timers,
  )
  const values = { x: ui.synced(0), y: ui.synced(0), scale: ui.synced(1), rotation: ui.synced(0), opacity: ui.synced(0.5) }
  const geometry = { stage: { width: 844, height: 844 }, rest: { x: 422, y: 422 }, artWidth: 300 }
  const render = (orientation: ScreenOrientation) => runtime.render(useRememberedSetup, orientation, values as never, geometry, false)
  const turn = async (orientation: ScreenOrientation) => { render(orientation); await ticks(12); return render(orientation) }
  const events = {
    turn: (orientation: ScreenOrientation) => { render(orientation) },
    Close: () => runtime.unmount(),
    background: () => listeners.forEach((listener) => listener('background')),
  }
  const hook = await turn('portrait')
  ui.runUI()
  return { ui, values, timers, backing, render, turn, events, hook }
}

// 8a. Turn to landscape, then turn back, close or go to the background before the UI thread has applied
//     landscape's values. Portrait's values are still in the shared values and must not be saved as landscape's.
{
  const observed: Record<string, unknown> = {}
  for (const event of ['turn', 'Close', 'background'] as const) {
    const screen = await openSetup()
    await screen.turn('landscape')
    assert.ok(screen.ui.queued() > 0, 'the restore has not reached the UI thread')
    screen.events[event]('portrait')
    await ticks(12)
    observed[event] = { portrait: screen.backing.setup('portrait'), landscape: screen.backing.setup('landscape') }
  }
  assert.deepEqual(observed, { turn: saved, Close: saved, background: saved }, 'each orientation keeps its own setup when a flush beats the restore')
}

// 8b. A page flip or Recenter, flushed before the UI thread has applied it, is saved as the person left it.
{
  const observed: Record<string, unknown> = {}
  for (const event of ['turn', 'Close', 'background'] as const) {
    const flipped = await openSetup()
    flipped.hook.changePage('landscape')
    flipped.events[event]('landscape')
    await ticks(12)
    const centered = await openSetup()
    centered.hook.recenter()
    centered.events[event]('landscape')
    await ticks(12)
    observed[event] = [flipped.backing.setup('portrait'), centered.backing.setup('portrait')]
  }
  const expected = [{ ...saved.portrait, x: 0, y: 0, scale: 1, rotation: 0, page: 'landscape' }, { ...saved.portrait, x: 0, y: 0 }]
  assert.deepEqual(observed, { turn: expected, Close: expected, background: expected }, 'an edit is saved even when the UI thread has not applied it')
}

// 8c. Once the writes have landed, a drag in flight on the UI thread is saved although no JS callback has run
//     (kept from fedbf5b), also right after a JS write that has landed.
for (const before of ['restore', 'Recenter'] as const) {
  for (const event of ['turn', 'Close', 'background'] as const) {
    const screen = await openSetup()
    if (before === 'Recenter') screen.hook.recenter()
    screen.ui.runUI()
    screen.ui.onUI(() => { screen.values.x.set(77); screen.values.scale.set(1.1) })
    screen.events[event]('landscape')
    await ticks(12)
    assert.deepEqual(screen.backing.setup('portrait'), { ...saved.portrait, x: 77, y: before === 'Recenter' ? 0 : 30, scale: 1.1 }, `${event} saves the drag in flight after a ${before}`)
  }
}

// 8d. The latch itself: versions, not values, decide what has landed.
{
  const ui = createUIThread()
  const value = ui.synced(1)
  value.write(2)
  value.write(1)
  assert.equal(value.read(), 1)
  ui.runSome(1)
  assert.equal(value.get(), 2, 'the first write landed')
  assert.equal(value.read(), 1, 'and does not count as the newest')
  ui.runUI()
  ui.onUI(() => value.set(5))
  assert.equal(value.read(), 5, 'after the newest write, the UI thread\'s own changes are read')
}

function mountFade(ui: UI, generations: number[] = []) {
  const runtime = createHookRuntime()
  const harness = fakes(runtime, ui)
  const { FadeSlider } = loadHookModule<typeof import('../mobile/src/features/paper/FadeSlider')>('mobile/src/features/paper/FadeSlider.tsx', stubbedModules({
    ...harness.modules, './gestureSession': recordGenerations(generations),
  }))
  const box = () => harness.find((element) => element.props.accessibilityRole === 'adjustable')!.props
  return {
    render: (props: Record<string, unknown>) => { runtime.render(FadeSlider as never, props as never) },
    step: (actionName: string) => { (box().onAccessibilityAction as (event: unknown) => void)(step(actionName)) },
    spoken: () => (box().accessibilityValue as { now: number }).now,
  }
}

function recordGenerations(generations: number[]) {
  return {
    createGestureSessionHost: () => {
      const host = gestureSession.createGestureSessionHost<unknown>()
      return { ...host, activate: (...args: Parameters<typeof host.activate>) => { generations.push(args[0]); return host.activate(...args) } }
    },
  }
}

// 8e. VoiceOver fade steps: right after a restore, and two in a row, before the UI thread has applied anything.
{
  const screen = await openSetup()
  screen.ui.onUI(() => screen.values.opacity.set(0.25))
  await screen.turn('landscape')
  screen.ui.runUI()
  const hook = await screen.turn('portrait') // fade back to 25, still 60 for a raw read
  const slider = mountFade(screen.ui)
  const render = (current: typeof hook) => slider.render({
    opacity: screen.values.opacity, fadeSync: current.fadeSync, onChangeStart: current.beginEdit, onChangeEnd: current.finishEdit, onStep: current.persist,
  })
  render(hook)
  const spoken = [slider.spoken()]
  for (let i = 0; i < 2; i += 1) {
    slider.step('increment')
    render(screen.render('portrait'))
    spoken.push(slider.spoken())
  }
  assert.deepEqual(spoken, [25, 30, 35], 'each step starts from the newest fade')
  screen.events.background()
  await ticks()
  near(screen.backing.setup('portrait')!.opacity, 0.35, 'the stepped fade is saved before it lands')
  screen.ui.runUI()
  near(screen.values.opacity.get(), 0.35, 'and lands')
  // Lock and Unlock mount a new slider: it speaks the stepped fade without reading the shared value in render.
  const remounted = mountFade(screen.ui)
  const now = screen.render('portrait')
  remounted.render({ opacity: { ...screen.values.opacity, get: () => assert.fail('read while rendering'), read: () => assert.fail('read while rendering') }, fadeSync: now.fadeSync, onChangeEnd: () => {} })
  assert.equal(remounted.spoken(), 35)
}

// 8f. Session numbers stay distinct when the effect runs again before the UI thread has the last one.
{
  const ui = createUIThread()
  const fade: number[] = []
  const slider = mountFade(ui, fade)
  for (let i = 0; i < 3; i += 1) slider.render({ opacity: ui.synced(0.5), fadeSync: { key: 0, opacity: 0.5 }, onChangeEnd: () => i })
  assert.deepEqual(fade, [1, 2, 3], 'fade slider')

  const runtime = createHookRuntime()
  const guide: number[] = []
  const { useGuideGesture } = loadHookModule<typeof import('../mobile/src/features/paper/useGuideGesture')>('mobile/src/features/paper/useGuideGesture.ts', stubbedModules({
    ...fakes(runtime, ui).modules, './gestureSession': recordGenerations(guide),
  }))
  const values = { x: ui.synced(0), y: ui.synced(0), scale: ui.synced(1), rotation: ui.synced(0) }
  for (let i = 0; i < 3; i += 1) {
    runtime.render(useGuideGesture, {
      values: values as never, rest: { x: 195, y: 400 }, stage: { width: 390, height: 844 }, limits: paperThemeModule.paperTheme.scale, enabled: true, onStart: () => i, onEnd: () => {},
    })
  }
  assert.deepEqual(guide, [1, 2, 3], 'guide gesture')
}

// 8f2. A fade drag that begins before the slider's first generation reaches the UI thread (generation 0) is still
//      retired when the slider's callbacks change, so later moves can't change the fade without a live session.
{
  const ui = createUIThread()
  const runtime = createHookRuntime()
  const harness = fakes(runtime, ui)
  const { FadeSlider } = loadHookModule<typeof import('../mobile/src/features/paper/FadeSlider')>('mobile/src/features/paper/FadeSlider.tsx', stubbedModules(harness.modules))
  const opacity = ui.synced(0.5)
  const render = (onChangeEnd: () => void) => runtime.render(FadeSlider as never, { opacity, fadeSync: { key: 0, opacity: 0.5 }, onChangeEnd } as never)
  render(() => {})
  const pan = () => harness.builders.findLast((handlers) => handlers.onBegin)! as Record<string, (event: { y: number }) => void>
  pan().onBegin({ y: 0.2 }) // track height 1 until layout; generation 1 hasn't reached the UI thread yet
  render(() => {}) // a callback change retires generation 1
  ui.runUI()
  const before = opacity.read()
  pan().onChange({ y: 0.8 })
  ui.runUI()
  near(opacity.read(), before, 'a retired generation-0 drag no longer moves the fade')
}

// 8f3. A drag that begins and ends before the slider's first session reaches the UI thread still belongs to that
//      session, so VoiceOver speaks the fade it left.
{
  const ui = createUIThread()
  const runtime = createHookRuntime()
  const harness = fakes(runtime, ui)
  const { FadeSlider } = loadHookModule<typeof import('../mobile/src/features/paper/FadeSlider')>('mobile/src/features/paper/FadeSlider.tsx', stubbedModules(harness.modules))
  const opacity = ui.synced(0.5)
  const onChangeEnd = () => {}
  const render = () => runtime.render(FadeSlider as never, { opacity, fadeSync: { key: 0, opacity: 0.5 }, onChangeEnd } as never)
  render()
  const pan = harness.builders.findLast((handlers) => handlers.onBegin)! as Record<string, (event?: { y: number }) => void>
  pan.onBegin({ y: 0.2 })
  pan.onFinalize()
  ui.runUI()
  render()
  const spoken = (harness.find((element) => element.props.accessibilityRole === 'adjustable')!.props.accessibilityValue as { now: number }).now
  assert.equal(spoken, paperModel.fadePercent(opacity.read()), 'the spoken fade follows a drag made before the first session landed')
}

// 8g. The guide's VoiceOver actions, its sharp-drawing size, and where its VoiceOver box sits.
{
  const ui = createUIThread()
  const runtime = createHookRuntime()
  const harness = fakes(runtime, ui)
  let gesture: { onEnd: (edit?: unknown) => void } | null = null
  const { GuideTouchLayer } = loadHookModule<typeof import('../mobile/src/features/paper/GuideLayer')>('mobile/src/features/paper/GuideLayer.tsx', stubbedModules({
    ...harness.modules,
    'react-native-reanimated': { ...harness.modules['react-native-reanimated'], useAnimatedStyle: (style: () => unknown) => ({ animated: style }) },
    './useGuideGesture': { useGuideGesture: (options: typeof gesture) => { gesture = options } },
  }))
  const values = { x: ui.synced(0), y: ui.synced(0), scale: ui.synced(1), rotation: ui.synced(0), opacity: ui.synced(0.5) }
  const renderScale = ui.sharedValue(1)
  const sceneStyle = { transform: 'More lifts the scene' }
  const root = runtime.render(GuideTouchLayer as never, {
    pictureName: 'Fish', values, guide: values, renderScale, page: { width: 300, height: 400 }, center: { x: 195, y: 400 }, stage: { width: 390, height: 844 },
    locked: false, gestureActive: ui.sharedValue(0), lift: {}, sceneStyle, onGestureStart: () => null, onGestureEnd: () => {}, onAdjust: () => {},
  } as never) as unknown as Element
  const box = harness.find((element) => element.props.accessibilityRole === 'adjustable')!
  const act = box.props.onAccessibilityAction as (event: unknown) => void
  for (const action of ['increment', 'bigger', 'turnRight', 'turnRight']) act(step(action))
  ui.runUI()
  near(values.scale.get(), 1.2, 'two size steps')
  assert.equal(Math.abs(values.rotation.get()), 180, 'two quarter turns')
  near(renderScale.get(), 1.2, 'the picture is laid out at the stepped size')

  values.scale.write(1.7) // a restore, and a gesture that ends before it has landed
  gesture!.onEnd()
  ui.runUI()
  near(renderScale.get(), 1.7, 'the end of a gesture lays the picture out at the size that is on screen')

  // The detector and its touch surface stay in screen coordinates. Only the VoiceOver box moves with the scene.
  assert.equal(root.type, 'GestureDetector')
  const surface = root.props.children as Element
  assert.ok(!JSON.stringify(surface.props.style).includes('More lifts'), 'the touch surface does not move')
  const scene = surface.props.children as Element
  assert.equal(scene.type, 'Animated.View')
  assert.ok((scene.props.style as unknown[]).includes(sceneStyle), 'the VoiceOver box follows More\'s lift')
  assert.equal(scene.props.children, box)

  // #156: the box covers the guide as it is now, not the resting page: moved, resized and turned with it.
  values.x.write(-40)
  values.y.write(25)
  values.scale.write(0.5)
  values.rotation.write(30)
  ui.runUI()
  const boxStyle = (box.props.style as unknown[]).find((style) => typeof (style as { animated?: unknown })?.animated === 'function') as { animated: () => Record<string, unknown> } | undefined
  assert.ok(boxStyle, 'the VoiceOver box has a live style')
  assert.deepEqual(boxStyle.animated(), {
    left: 195 - 150 / 2, top: 400 - 200 / 2, width: 150, height: 200,
    transform: [{ translateX: -40 }, { translateY: 25 }, { rotate: '30deg' }],
  }, 'the VoiceOver box follows the guide\'s position, size and turn')
}

// 8g2. #156: the dashed frame and the VoiceOver box cover the same guide, 10 points apart on every side, through
//      a drag, a pinch, a turn, More lifting the scene part way and all the way, More closing, and a new layout.
{
  const ui = createUIThread()
  const runtime = createHookRuntime()
  const harness = fakes(runtime, ui)
  type Live = { animated: () => Record<string, unknown> }
  const { GuideLayer, GuideTouchLayer } = loadHookModule<typeof import('../mobile/src/features/paper/GuideLayer')>('mobile/src/features/paper/GuideLayer.tsx', stubbedModules({
    ...harness.modules,
    'react-native-reanimated': { ...harness.modules['react-native-reanimated'], useAnimatedStyle: (style: () => unknown) => ({ animated: style }) },
    './useGuideGesture': { useGuideGesture: () => undefined },
  }))
  const { outset } = paperThemeModule.paperTheme.size.frame
  assert.equal(outset, 10)
  const values = { x: ui.synced(0), y: ui.synced(0), scale: ui.synced(1), rotation: ui.synced(0), opacity: ui.synced(0.5) }
  let lift = { dx: 0, dy: 0, scale: 1 }
  // On paper lifts the frame's layer and the box's layer with this one style (8h checks it reaches the box).
  const sceneStyle: Live = { animated: () => ({ transform: [{ translateX: lift.dx }, { translateY: lift.dy }, { scale: lift.scale }] }) }
  let layout = { stage: { width: 390, height: 844 }, page: { width: 300, height: 400 }, center: { x: 195, y: 400 } }
  const render = () => {
    harness.rendered.length = 0
    runtime.render(GuideLayer as never, {
      picture: { kind: 'drawing', name: 'Fish', aspect: 0.75 }, guideSvg: '<svg/>', values, renderScale: ui.sharedValue(1),
      page: layout.page, center: layout.center, locked: false, lightLines: false, mirror: false, reduceMotion: true,
    } as never)
    runtime.render(GuideTouchLayer as never, {
      pictureName: 'Fish', values, guide: values, renderScale: ui.sharedValue(1), page: layout.page, center: layout.center, stage: layout.stage,
      locked: false, gestureActive: ui.sharedValue(0), lift: {}, sceneStyle, onGestureStart: () => null, onGestureEnd: () => {}, onAdjust: () => {},
    } as never)
  }
  const live = (element: Element) => (element.props.style as unknown[]).flat().filter((style): style is Live => typeof (style as Live)?.animated === 'function').map((style) => style.animated())
  const liftOf = (styles: Record<string, unknown>[]) => {
    const transform = styles.flatMap((style) => (style.transform as Record<string, number>[] | undefined) ?? [])
    const get = (key: string, fallback: number) => transform.find((entry) => key in entry)?.[key] ?? fallback
    return { dx: get('translateX', 0), dy: get('translateY', 0), scale: get('scale', 1) }
  }
  /** Where a layer's box lands on screen: its own pose, then the scene's lift. */
  const onScreen = (box: Record<string, unknown>, sceneLift: { dx: number; dy: number; scale: number }) => {
    const [moveX, moveY, turn] = box.transform as [{ translateX: number }, { translateY: number }, { rotate: string }]
    const center = guideMotion.liftedPoint({
      x: (box.left as number) + (box.width as number) / 2 + moveX.translateX,
      y: (box.top as number) + (box.height as number) / 2 + moveY.translateY,
    }, layout.stage, sceneLift)
    return { center, width: (box.width as number) * sceneLift.scale, height: (box.height as number) * sceneLift.scale, rotate: turn.rotate }
  }
  const compare = (label: string) => {
    ui.runUI()
    render()
    const boxElement = harness.find((element) => element.props.accessibilityRole === 'adjustable')!
    const boxScene = harness.find((element) => element.props.children === boxElement)!
    const frameElement = harness.find((element) => element.type === 'Animated.View' && !element.props.accessible
      && live(element).some((style) => 'left' in style && !('opacity' in style)))!
    assert.ok(frameElement, `${label}: the dashed frame is drawn`)
    const frameStyle = live(frameElement).find((style) => 'left' in style)!
    const boxStyle = live(boxElement).find((style) => 'left' in style)!
    const frame = onScreen(frameStyle, lift)
    const box = onScreen(boxStyle, liftOf(live(boxScene)))
    near(box.center.x, frame.center.x, `${label}: the box and the frame share a centre (x)`)
    near(box.center.y, frame.center.y, `${label}: the box and the frame share a centre (y)`)
    near(frame.width, box.width + outset * 2 * lift.scale, `${label}: the frame is 10 points wider on each side`)
    near(frame.height, box.height + outset * 2 * lift.scale, `${label}: the frame is 10 points taller on each side`)
    near(box.width, layout.page.width * values.scale.get() * lift.scale, `${label}: the box is the page at this size`)
    assert.equal(box.rotate, frame.rotate, `${label}: the box and the frame turn together`)
    assert.equal(box.rotate, `${values.rotation.get()}deg`, `${label}: at the guide's turn`)
  }
  const moreOpen = (cover: number) => {
    const bounds = guideMotion.frameBounds(layout.page, values.scale.get(), values.rotation.get())
    const center = { x: layout.center.x + values.x.get(), y: layout.center.y + values.y.get() }
    lift = guideMotion.sheetLift({ screen: layout.stage, sheetHeight: cover, topLimit: 88, center, bounds, margin: themeModule.theme.space.md })
  }

  compare('at rest')
  values.x.write(-40)
  values.y.write(25)
  compare('after a drag')
  values.scale.write(0.6)
  compare('after a pinch')
  values.rotation.write(30)
  compare('after a turn')
  moreOpen(330)
  assert.ok(lift.scale === 1 && lift.dy !== 0, `More part way lifts without shrinking (${JSON.stringify(lift)})`)
  compare('More lifts the scene part way')
  moreOpen(640)
  assert.ok(lift.scale < 1, `More all the way shrinks the scene (${JSON.stringify(lift)})`)
  compare('More lifts the scene all the way')
  lift = { dx: 0, dy: 0, scale: 1 }
  compare('More closed')
  layout = { stage: { width: 844, height: 390 }, page: { width: 220, height: 170 }, center: { x: 422, y: 200 } }
  compare('after the device turns')
  moreOpen(200)
  assert.ok(lift.scale < 1, `More shrinks the scene in landscape (${JSON.stringify(lift)})`)
  compare('More open in landscape')
}

// 8h. PaperScreen: nudges, Recenter then a nudge, and the size the picture is laid out at after a restore.
{
  const open = async () => {
    const ui = createUIThread()
    let runtime = createHookRuntime()
    const react = new Proxy({}, { get: (_target, name) => (runtime.React as Record<string | symbol, unknown>)[name] })
    const { modules: baseModules, find } = fakes({ ...runtime, React: react as Runtime['React'] }, ui)
    const appState: ((state: string) => void)[] = []
    const modules = {
      ...baseModules,
      'react-native': { ...baseModules['react-native'], AppState: { addEventListener: (_: string, listener: (state: string) => void) => { appState.push(listener); return { remove() {} } } } },
    }
    const backing = storage(bothSaved())
    let tracker: ReturnType<typeof setupTracker.createSetupTracker> | null = null
    const withStorage = stubbedModules({
      ...modules, '../../data/nativeStorage': backing.module, '../../data/storageKeys': { savedAlignmentKey: 'alignment', parentSetupSeenKey: 'seen' },
      './setupTracker': { ...setupTracker, createSetupTracker: (deps: Parameters<typeof setupTracker.createSetupTracker>[0]) => (tracker = setupTracker.createSetupTracker(deps)) },
    })
    // More's lift, as a live style: each read gives the lift as it is now.
    let lift = { dx: 0, dy: 0, scale: 1 }
    const sceneStyle = { animated: () => ({ transform: [{ translateX: lift.dx }, { translateY: lift.dy }, { scale: lift.scale }] }) }
    type Handlers = { nudge: (dx: number, dy: number) => void; request: (request: string) => void }
    let handlers: Handlers | null = null
    const { PaperScreen } = loadHookModule<typeof import('../mobile/src/features/paper/PaperScreen')>('mobile/src/features/paper/PaperScreen.tsx', stubbedModules({
      ...modules,
      'expo-keep-awake': { activateKeepAwakeAsync: async () => {}, deactivateKeepAwake: async () => {} },
      'expo-router': { router: {}, useNavigation: () => ({ isFocused: () => true }) },
      '../../data/nativeStorage': backing.module,
      '../../data/localSettings': { parseParentSetupSeen: () => true },
      '../../data/usePictureLine': { usePictureLine: () => ({ status: 'ready', xml: '<svg/>' }) },
      './FadeSlider': { FadeSlider: 'FadeSlider' },
      './GuideLayer': { GuideLayer: 'GuideLayer', GuideTouchLayer: 'GuideTouchLayer' },
      './paperStore': {
        paperStore: { startPicture: () => () => {}, connect: (next: Handlers) => { handlers = next; return () => {} }, set: () => {}, get: () => ({}) },
        usePaperOptions: () => ({ sheetOpen: false, sheetTop: null }),
      },
      './paperPicture': { resolvePaperPicture: () => ({ key: 'fish', kind: 'drawing', name: 'Fish', aspect: 1, picture: { id: 'fish' } }) },
      './snapShots': { createSnapShots: () => ({ drop() {}, close() {}, invalidate() {} }) },
      './useCameraAccess': { useCameraAccess: () => ({ cameraOn: true, cameraReady: true, camera: 'real', access: null, granted: true }) },
      './useRememberedSetup': loadHookModule('mobile/src/features/paper/useRememberedSetup.ts', withStorage),
      './useSceneLift': { useSceneLift: () => ({ style: sceneStyle, lift: {} }) },
      './useStickHandoff': { useStickHandoff: () => ({ handedOff: false, stuck: false, releaseKey: 0 }) },
    }))
    const session = runtime.render(PaperScreen as never, { params: { id: 'fish' } } as never) as unknown as { type: (props: unknown) => unknown; props: unknown }
    runtime = createHookRuntime()
    const render = () => runtime.render(session.type as never, session.props as never)
    render()
    await ticks(12)
    render()
    const guideElement = find((element) => element.type === 'GuideLayer')!
    const guide = guideElement.props
    const touch = find((element) => element.type === 'GuideTouchLayer')!.props
    const slider = find((element) => element.type === 'FadeSlider')!.props
    /** The layer the dashed frame is drawn in: the parent of GuideLayer. */
    const frameParent = find((element) => [element.props.children].flat(Infinity).includes(guideElement))!
    const background = () => appState.forEach((listener) => listener('background'))
    return {
      ui, values: guide.values as Record<string, Synced>, renderScale: guide.renderScale as Synced, touch, slider, background, backing, frameParent,
      tracker: () => tracker!, setLift: (next: typeof lift) => { lift = next }, act: () => handlers!,
    }
  }

  const restored = await open()
  restored.ui.runUI()
  near(restored.values.scale.get(), saved.portrait.scale, 'the restored size landed')
  near(restored.renderScale.get(), saved.portrait.scale, 'and the picture is laid out at it')
  // #156: the dashed frame's layer and the VoiceOver box's layer get the same lift, as More opens part way, all
  // the way, lowers and closes. (8g checks that GuideTouchLayer puts its sceneStyle on the box's parent.)
  type LiveStyle = { animated: () => { transform: unknown } }
  const liftOn = (style: unknown) => [style].flat(Infinity)
    .filter((entry): entry is LiveStyle => typeof (entry as LiveStyle | null)?.animated === 'function')
    .map((entry) => entry.animated().transform)
  for (const [label, lift] of [
    ['More part way', { dx: 0, dy: -120, scale: 1 }],
    ['More all the way', { dx: 6, dy: -210, scale: 0.6 }],
    ['More lowering', { dx: 2, dy: -70, scale: 0.85 }],
    ['More closed', { dx: 0, dy: 0, scale: 1 }],
  ] as const) {
    restored.setLift(lift)
    const expected = [{ translateX: lift.dx }, { translateY: lift.dy }, { scale: lift.scale }]
    assert.deepEqual(liftOn(restored.touch.sceneStyle), [expected], `${label}: the VoiceOver box's layer gets the lift`)
    assert.deepEqual(liftOn(restored.frameParent.props.style), [expected], `${label}: the dashed frame's layer gets the same lift`)
  }

  const nudged = await open()
  nudged.act().nudge(8, 0)
  nudged.act().nudge(8, 4)
  nudged.ui.runUI()
  assert.deepEqual([nudged.values.x.get(), nudged.values.y.get()], [saved.portrait.x + 16, saved.portrait.y + 4], 'every nudge counts')

  nudged.act().request('center')
  nudged.act().nudge(8, 0)
  nudged.ui.runUI()
  assert.deepEqual([nudged.values.x.get(), nudged.values.y.get()], [8, 0], 'a nudge after Recenter starts from the middle')

  // #52: the fade slider, wired as On paper wires it, starts an edit when a drag begins. Backgrounding mid-drag
  // saves the fade as it is then, and the end of the drag saves where it stopped.
  const faded = await open()
  const sliderRuntime = createHookRuntime()
  const sliderHarness = fakes(sliderRuntime, faded.ui)
  const { FadeSlider } = loadHookModule<typeof import('../mobile/src/features/paper/FadeSlider')>('mobile/src/features/paper/FadeSlider.tsx', stubbedModules(sliderHarness.modules))
  sliderRuntime.render(FadeSlider as never, faded.slider as never)
  faded.ui.runUI()
  const fadePan = sliderHarness.builders.findLast((handlers) => handlers.onBegin)! as Record<string, (event?: { y: number }) => void>
  assert.equal(faded.tracker().isDirty(), false, 'no edit before the drag')
  faded.ui.onUI(() => fadePan.onBegin({ y: 0.2 }))
  // #52's timing: the edit opens at touch-down, before any move or release.
  assert.equal(faded.tracker().isDirty(), true, 'touch-down opens an edit')
  const midDrag = (faded.slider.opacity as Synced).read()
  assert.notEqual(midDrag, saved.portrait.opacity, 'the drag changed the fade')
  faded.background()
  await ticks(12)
  // The stored fade is rounded to hundredths.
  const savedFade = (expected: number, message: string) => assert.ok(Math.abs(faded.backing.setup('portrait')!.opacity - expected) <= 0.005 + 1e-9, `${message}: ${faded.backing.setup('portrait')!.opacity}, expected ${expected}`)
  savedFade(midDrag, 'backgrounding mid-drag saves the fade as it is')
  assert.equal(faded.tracker().isDirty(), true, 'the edit stays open through a flush until the finger lifts')
  faded.ui.onUI(() => fadePan.onChange({ y: 0.7 }))
  faded.ui.onUI(() => fadePan.onFinalize())
  faded.ui.runUI()
  const final = (faded.slider.opacity as Synced).read()
  assert.notEqual(final, midDrag, 'the drag went on after the flush')
  await new Promise((resolve) => setTimeout(resolve, paperThemeModule.paperTheme.timing.saveDelayMs + 50))
  await ticks(12)
  savedFade(final, 'the end of the drag saves where it stopped')
}

// 8i. Stick to paper: VoiceOver steps, a Lock right after one, and the fade and size restored after placing.
{
  const ui = createUIThread()
  let runtime = createHookRuntime()
  const react = new Proxy({}, { get: (_target, name) => (runtime.React as Record<string | symbol, unknown>)[name] })
  const { modules, find, settle, rendered } = fakes({ ...runtime, React: react as Runtime['React'] }, ui)
  const timers = createFakeTimers()
  const arState = { ...arTraceState, currentARGuide: () => 'file:///guide.png' }
  const { PaperLockScreen } = loadHookModule<typeof import('../mobile/src/features/paper/PaperLockScreen')>('mobile/src/features/paper/PaperLockScreen.tsx', stubbedModules({
    ...modules,
    'expo-haptics': { impactAsync: async () => {}, ImpactFeedbackStyle: {} },
    'expo-keep-awake': { activateKeepAwakeAsync: async () => {}, deactivateKeepAwake: async () => {} },
    '../../../modules/tracebuddy-ar/src/TraceBuddyARModule': { isTraceBuddyARSupported: () => true },
    '../../data/usePictureLine': { usePictureLine: () => ({ status: 'ready', xml: '<svg/>' }) },
    '../ar/arTraceState': arState,
    './FadeSlider': { FadeSlider: 'FadeSlider' },
    './PaperControls': { BottomBar: 'BottomBar', Pill: 'Pill', TopBar: 'TopBar' },
    './paperPicture': { resolvePaperPicture: () => ({ key: 'fish', kind: 'drawing', name: 'Fish', aspect: 1, picture: { id: 'fish' } }), stickHandoffIntent: () => 0 },
    './useCameraAccess': { useCameraAccess: () => ({ granted: true, access: null }) },
    './useChildModeGuard': { useChildModeGuard: () => () => {} },
    './useStickPlacement': loadHookModule('mobile/src/features/paper/useStickPlacement.ts', stubbedModules({ ...modules, '../ar/arTraceState': arState }), timers),
  }), timers)
  const session = runtime.render(PaperLockScreen as never, { params: { id: 'fish' } } as never) as unknown as { type: (props: unknown) => unknown; props: unknown }
  runtime = createHookRuntime()
  const render = () => { rendered.length = 0; runtime.render(session.type as never, session.props as never) }
  const size = () => find((element) => element.props.guideImageUri !== undefined)!.props.scale as number
  const act = (action: string) => (find((element) => element.props.accessibilityRole === 'adjustable')!.props.onAccessibilityAction as (event: unknown) => void)(step(action))
  const slider = () => find((element) => element.type === 'FadeSlider')!.props as { opacity: Synced; fadeSync: { key: number; opacity: number } }
  const press = (type: string, prop: string) => {
    const { props } = find((element) => element.type === type)!
    const target = prop === 'reset' ? (props.action as { onPress: () => void }).onPress : props[prop] as () => void
    target()
    render()
  }

  render()
  // The mounted AR view sees the paper, so Lock can place.
  const arView = find((element) => element.props.guideImageUri !== undefined)!.props as { attach: (key: number) => void; onStateChange: (event: unknown) => void }
  arView.attach(1)
  arView.onStateChange({ nativeEvent: {
    viewKey: 1, arSession: 1, resetRevision: 0, placeRevision: 0, cancelRevision: 0, guideImageUri: 'file:///guide.png',
    session: 'running', tracking: 'normal', reason: 'none', anchor: 'surfaceFound', placement: 'preview', candidateFresh: true,
  } })
  render()
  settle()
  act('decrement')
  act('decrement')
  settle()
  render()
  near(size(), 0.68, 'two steps before either landed')

  ui.onUI(() => (slider().opacity.shared ?? slider().opacity).set(0.35))
  settle()
  render()
  act('increment')
  press('BottomBar', 'onLock') // before the step has landed
  near(size(), 0.78, 'the placed guide has the size of the last step')
  settle()

  // Still placing: the slider stays on screen and its fade moves, but only the placed fade counts.
  ui.onUI(() => (slider().opacity.shared ?? slider().opacity).set(0.9))
  const before = slider().fadeSync
  press('TopBar', 'reset')
  assert.notEqual(slider().fadeSync.key, before.key, 'the slider hears about the restored fade')
  near(slider().fadeSync.opacity, 0.35, 'which is the placed one')
  act('increment') // before the restore has landed
  settle()
  render()
  near(size(), 0.88, 'a step after the restore starts from the restored size')
  near(slider().opacity.get?.() ?? slider().opacity.read(), 0.35, 'the restored fade landed')
}
