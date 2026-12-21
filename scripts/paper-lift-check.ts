import assert from 'node:assert/strict'
import * as gestureSession from '../mobile/src/features/paper/gestureSession'
import * as paperModel from '../mobile/src/features/paper/paperModel'
import * as paperThemeModule from '../mobile/src/features/paper/paperTheme'
import { paperTheme } from '../mobile/src/features/paper/paperTheme'
import { shared, runNow, gestureHarness, createHookRuntime, loadHookModule } from './paper-hook-harness'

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
      'react-native-worklets': { scheduleOnUI: runNow, scheduleOnRN: (run: (...args: unknown[]) => void, ...args: unknown[]) => run(...args) },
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
    opacity, fadeSync: { key: 0, opacity: 0.5 }, onChangeStart: () => { started += 1 }, onChangeEnd: () => { ended += 1 },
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
        'react-native-worklets': { scheduleOnUI: runNow, scheduleOnRN: (run: (...args: unknown[]) => void, ...args: unknown[]) => run(...args) },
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
    // On an iPad the fingers can rest for a few frames before the other hand opens More, so the lift's previous
    // frame already saw the gesture as active.
    step()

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
