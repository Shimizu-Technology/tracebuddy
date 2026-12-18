import assert from 'node:assert/strict'
import type { FadeSync } from '../mobile/src/features/paper/FadeSlider'
import * as gestureSession from '../mobile/src/features/paper/gestureSession'
import * as paperModel from '../mobile/src/features/paper/paperModel'
import type { ScreenOrientation } from '../mobile/src/features/paper/paperModel'
import * as paperThemeModule from '../mobile/src/features/paper/paperTheme'
import * as setupPersistence from '../mobile/src/features/paper/setupPersistence'
import * as setupTracker from '../mobile/src/features/paper/setupTracker'
import { createOperationQueue } from '../mobile/practiceOperations'
import { tick, ticks, shared, gestureHarness, createHookRuntime, loadHookModule } from './paper-hook-harness'

// 7. What VoiceOver says for the fade. Reanimated queues a JS-thread write for the UI thread, and a JS-thread read
//    returns the old value until that write lands. `lagging` models that: writes land only in `runUI`, which the
//    check calls after the render that follows a restore, so any read-back in between sees the other orientation.
const uiQueue: (() => void)[] = []
const runUI = () => { while (uiQueue.length) uiQueue.shift()!() }
const lagging = (value: number) => {
  let landed = value
  return { get: () => landed, set: (next: number) => { uiQueue.push(() => { landed = next }) }, drag: (next: number) => { landed = next } }
}

const themeModule = await import('../mobile/src/ui/theme')

type SliderView = {
  accessibilityValue?: { now: number; text: string }
  onAccessibilityAction?: (event: { nativeEvent: { actionName: string } }) => void
}

function mountSlider() {
  const runtime = createHookRuntime()
  const { builders, chain } = gestureHarness()
  let view: SliderView = {}
  const capture = (_: unknown, props: SliderView) => {
    if (props.accessibilityValue) view = props
    return null
  }
  const { FadeSlider } = loadHookModule<typeof import('../mobile/src/features/paper/FadeSlider')>(
    'mobile/src/features/paper/FadeSlider.tsx',
    {
      react: runtime.React,
      'react/jsx-runtime': { jsx: capture, jsxs: capture },
      'react-native': { StyleSheet: { create: (styles: unknown) => styles }, View: 'View' },
      'react-native-gesture-handler': { Gesture: { Pan: chain }, GestureDetector: 'GestureDetector' },
      'react-native-reanimated': { default: { View: 'Animated.View' }, useAnimatedStyle: () => ({}), useSharedValue: (value: number) => runtime.React.useRef(shared(value)).current },
      'react-native-worklets': { scheduleOnRN: (run: (...args: unknown[]) => void, ...args: unknown[]) => run(...args) },
      '../../ui/Icon': { Icon: 'Icon' },
      '../../ui/icons': { SunIcon: 'SunIcon', SunDimIcon: 'SunDimIcon' },
      '../../ui/theme': themeModule,
      './gestureSession': gestureSession,
      './paperModel': paperModel,
      './paperTheme': paperThemeModule,
    },
  )
  return {
    render: (props: { opacity: unknown; fadeSync: FadeSync; onChangeStart: unknown; onChangeEnd: unknown; onStep: unknown }) => {
      runtime.render(FadeSlider as never, props as never)
      assert.equal(view.accessibilityValue?.text, `${view.accessibilityValue?.now} percent`)
      return view.accessibilityValue!.now
    },
    pan: () => builders[builders.length - 1] as unknown as { onBegin: (event: { y: number }) => void; onFinalize: () => void },
    step: (actionName: 'increment' | 'decrement') => view.onAccessibilityAction!({ nativeEvent: { actionName } }),
    unmount: runtime.unmount,
  }
}

for (const keepMounted of [false, true]) {
  const label = keepMounted ? 'slider stays mounted' : 'slider remounts, as PaperScreen does while a turn loads'
  let stored: string | null = paperModel.serializeRememberedSetup(
    paperModel.serializeRememberedSetup(null, 'portrait', { ...paperModel.defaultGuideSetup, opacity: 0.25 }),
    'landscape', { ...paperModel.defaultGuideSetup, opacity: 0.6 },
  )
  const runtime = createHookRuntime()
  const { useRememberedSetup } = loadHookModule<typeof import('../mobile/src/features/paper/useRememberedSetup')>(
    'mobile/src/features/paper/useRememberedSetup.ts',
    {
      react: runtime.React,
      'react-native': { AppState: { addEventListener: () => ({ remove() {} }) } },
      '../../data/nativeStorage': {
        readLocalSettingInQueue: async () => { await tick(); return stored },
        writeLocalSettingInQueue: async (_key: string, raw: string) => { await tick(); stored = raw; return true },
        queueSettingsOperation: createOperationQueue(),
      },
      '../../data/storageKeys': { savedAlignmentKey: 'tracebuddy.savedAlignment.v1' },
      './paperModel': paperModel,
      './paperTheme': paperThemeModule,
      './setupPersistence': setupPersistence,
      './setupTracker': setupTracker,
    },
  )
  const values = { x: lagging(0), y: lagging(0), scale: lagging(1), rotation: lagging(0), opacity: lagging(0.5) }
  const geometry = { stage: { width: 390, height: 844 }, rest: { x: 195, y: 400 }, artWidth: 300 }
  let orientation: ScreenOrientation = 'portrait'
  let slider: ReturnType<typeof mountSlider> | null = null
  /** One PaperScreen render: the hook, then the slider while the controls are on screen. Returns the spoken percent. */
  const render = (locked = false) => {
    const hook = runtime.render(useRememberedSetup, orientation, values as never, geometry, locked)
    if (locked || (!hook.hydrated && !keepMounted)) {
      slider?.unmount()
      slider = null
      return { hook, spoken: null }
    }
    slider ??= mountSlider()
    const spoken = slider.render({
      opacity: values.opacity, fadeSync: hook.fadeSync, onChangeStart: hook.beginEdit, onChangeEnd: hook.finishEdit, onStep: hook.persist,
    })
    return { hook, spoken }
  }
  const turn = async (next: ScreenOrientation) => {
    orientation = next
    render()
    await ticks(12)
    const { spoken } = render() // before the UI thread has applied the restored values
    runUI()
    assert.equal(render().spoken, spoken, `${label}: the spoken fade doesn't change once the writes land`)
    return spoken
  }

  const spoken = { opened: await turn('portrait'), firstTurn: await turn('landscape'), secondTurn: await turn('portrait') }
  assert.deepEqual(spoken, { opened: 25, firstTurn: 60, secondTurn: 25 }, `${label}: each orientation speaks its own saved fade`)

  // VoiceOver steps speak the new fade at once, although the write hasn't landed.
  slider!.step('increment')
  const stepped = Math.round(paperModel.stepFade(0.25, 1) * 100)
  assert.equal(render().spoken, stepped, `${label}: a step speaks its own result`)
  runUI()

  // A page flip or Recenter doesn't touch the fade, so it leaves the spoken value and the key alone.
  const before = render().hook.fadeSync.key
  render().hook.changePage('landscape')
  assert.equal(render().spoken, stepped, `${label}: a page flip keeps the spoken fade`)
  render().hook.recenter()
  assert.equal(render().spoken, stepped, `${label}: Recenter keeps the spoken fade`)
  assert.equal(render().hook.fadeSync.key, before, `${label}: neither is a fade restore`)
  runUI()

  // Drag, then Lock and Unlock: the slider that mounts speaks the dragged fade, not the restored one.
  slider!.pan().onBegin({ y: 0 })
  runUI()
  values.opacity.drag(0.8)
  slider!.pan().onFinalize()
  assert.equal(render().spoken, 80, `${label}: a drag speaks its result`)
  render(true)
  assert.equal(render().spoken, 80, `${label}: Unlock speaks the dragged fade`)

  // Turning away and back restores the dragged fade, not the one saved first.
  assert.equal(await turn('landscape'), 60, `${label}: landscape is unchanged by portrait's edits`)
  assert.equal(await turn('portrait'), 80, `${label}: portrait speaks its newest fade`)
  slider!.unmount()
  runtime.unmount()
  await ticks()
}
