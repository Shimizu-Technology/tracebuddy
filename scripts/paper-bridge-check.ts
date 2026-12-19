import assert from 'node:assert/strict'
import * as gestureSession from '../mobile/src/features/paper/gestureSession'
import * as paperModel from '../mobile/src/features/paper/paperModel'
import { readRememberedSetup } from '../mobile/src/features/paper/paperModel'
import type { ScreenOrientation } from '../mobile/src/features/paper/paperModel'
import * as paperThemeModule from '../mobile/src/features/paper/paperTheme'
import { paperTheme } from '../mobile/src/features/paper/paperTheme'
import * as setupPersistence from '../mobile/src/features/paper/setupPersistence'
import * as setupTracker from '../mobile/src/features/paper/setupTracker'
import { createOperationQueue } from '../mobile/practiceOperations'
import { tick, ticks, shared, runNow, gestureHarness, createFakeTimers, createHookRuntime, loadHookModule } from './paper-hook-harness'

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
        readLocalSettingInQueue: async () => { await tick(); return stored },
        writeLocalSettingInQueue: async (_k: string, raw: string) => { await tick(); stored = raw; return true },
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
        'react-native-worklets': { scheduleOnUI: runNow, scheduleOnRN: (fn: (...a: unknown[]) => void, ...a: unknown[]) => { bridgeQueue.push(() => fn(...a)) } },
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
        'react-native-worklets': { scheduleOnUI: runNow, scheduleOnRN: (fn: (...a: unknown[]) => void, ...a: unknown[]) => { bridgeQueue.push(() => fn(...a)) } },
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

  // The tokens that reach beginEdit and finishEdit. Every flush saves what is on screen, so a saved pose alone
  // doesn't prove which edit a callback started or ended.
  const trackEdits = (h: Pick<ReturnType<typeof renderSetup>, 'beginEdit' | 'finishEdit'>) => {
    const started: ReturnType<typeof h.beginEdit>[] = []
    const ended: ReturnType<typeof h.beginEdit>[] = []
    return {
      started, ended,
      beginEdit: () => { const edit = h.beginEdit(); started.push(edit); return edit },
      finishEdit: (edit?: ReturnType<typeof h.beginEdit>) => { ended.push(edit ?? null); h.finishEdit(edit) },
    }
  }

  // 6a. Repeat orientation (A -> B -> A): queued old gesture end cannot consume a new drag on portrait.
  mountSetup()
  renderSetup('portrait')
  await ticks()
  let hook = renderSetup('portrait')
  const guide = makeGuide()
  const renderGuide = (h: Pick<typeof hook, 'beginEdit' | 'finishEdit'>, enabled = true) => guide.rt.render(guide.useGuideGesture, {
    values: values as never, rest: geometry.rest, stage: geometry.stage, limits: paperTheme.scale,
    enabled, onStart: h.beginEdit, onEnd: h.finishEdit,
  })
  const firstDrag = trackEdits(hook)
  renderGuide(firstDrag)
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
  const portraitAgain = trackEdits(hook)
  renderGuide(portraitAgain)
  assert.deepEqual(firstDrag.ended, firstDrag.started, 'the turn ended the old drag with its own token')
  const g2 = guide.builders[guide.builders.length - 1]
  g2.onTouchesDown({ allTouches: touch } as never, manager as never)
  drainBridge()
  values.x.set(30)
  // Deliver delayed old end AND an overlapping accessibility adjustment while new drag is still down!
  delayedOldEnd.forEach((fn) => fn())
  assert.equal(portraitAgain.started.length, 1)
  assert.ok(portraitAgain.started[0], 'the new drag has its own token')
  assert.notDeepEqual(portraitAgain.started[0], firstDrag.started[0])
  assert.deepEqual(portraitAgain.ended, [], 'the delayed old end does not end the new drag')
  assert.equal(firstDrag.ended.length, 1, 'nor ends the old one twice')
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
  assert.deepEqual(portraitAgain.ended, [], 'the accessibility step and the flushes left the drag open')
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
  const afterReset = trackEdits(hook)
  const guide2 = makeGuide()
  guide2.rt.render(guide2.useGuideGesture, {
    values: values as never, rest: geometry.rest, stage: geometry.stage, limits: paperTheme.scale,
    enabled: true, onStart: afterReset.beginEdit, onEnd: afterReset.finishEdit,
  })
  const g3 = guide2.builders[guide2.builders.length - 1]
  g3.onTouchesDown({ allTouches: touch } as never, manager as never)
  drainBridge()
  values.x.set(18)
  delayedPreResetEnd.forEach((fn) => fn())
  delayedPreResetStart.forEach((fn) => fn())
  assert.equal(afterReset.started.length, 1, 'only the new drag started an edit')
  assert.ok(afterReset.started[0])
  assert.deepEqual(afterReset.ended, [], 'callbacks from before the reset do not end it')
  background()
  await ticks()
  values.x.set(42)
  background()
  await ticks()
  assert.equal(readRememberedSetup(stored, 'portrait')?.setup.x, 42, 'post-reset drag survives pre-reset delayed start/end')
  guide2.rt.unmount()
  drainBridge()
  assert.deepEqual(afterReset.ended, afterReset.started, 'leaving ends exactly that edit, once')
  await ticks()

  // A quick guide drag can finish in full before JS gets either bridge callback.
  const quickGuide = makeGuide()
  quickGuide.rt.render(quickGuide.useGuideGesture, {
    values: values as never, rest: geometry.rest, stage: geometry.stage, limits: paperTheme.scale,
    enabled: true, onStart: hook.beginEdit, onEnd: hook.finishEdit,
  })
  const quickGesture = quickGuide.builders[0]
  quickGesture.onTouchesDown({ allTouches: touch } as never, manager as never)
  values.x.set(60)
  quickGesture.onTouchesUp({ allTouches: touch, changedTouches: touch } as never, manager as never)
  quickGuide.rt.unmount()
  drainBridge()
  timers.advance(paperTheme.timing.saveDelayMs)
  await ticks()
  assert.equal(readRememberedSetup(stored, 'portrait')?.setup.x, 60, 'save a completed guide drag before bridge delivery')

  // 6c. FadeSlider: unmount mid-drag (Lock) without native finalize, same-orientation remount (Unlock),
  //     late start/settle on unmounted slider, double finalize, delayed callbacks during a new drag,
  //     overlapping accessibility step, and optional callbacks (PaperLockScreen shape).
  // A finalize queued on the bridge while the drag is live, then delivered after the slider unmounts, updates nothing.
  {
    const slider0 = makeSlider()
    slider0.rt.render(slider0.FadeSlider as never, { opacity: values.opacity, fadeSync: { key: 0, opacity: 0.5 }, onChangeEnd: () => {} } as never)
    const pan0 = slider0.builders[0]
    ;(pan0.onBegin as (e: { y: number }) => void)({ y: 0.3 })
    drainBridge()
    ;(pan0.onFinalize as () => void)()
    const queued = bridgeQueue.splice(0)
    assert.equal(queued.length, 1, 'the finalize is waiting on the bridge')
    slider0.rt.unmount()
    queued.forEach((deliver) => deliver())
    assert.equal(slider0.rt.updatesAfterUnmount(), 0, 'a finalize queued before unmount updates nothing after it')
  }
  {
    const slider1 = makeSlider()
    slider1.rt.render(slider1.FadeSlider as never, {
      opacity: values.opacity, fadeSync: { key: 0, opacity: 0.5 }, onChangeStart: hook.beginEdit, onChangeEnd: hook.finishEdit, onStep: hook.persist,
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
    const fadeEdits = trackEdits(hook)
    const slider2 = makeSlider()
    slider2.rt.render(slider2.FadeSlider as never, {
      opacity: values.opacity, fadeSync: { key: 0, opacity: 0.5 }, onChangeStart: fadeEdits.beginEdit, onChangeEnd: fadeEdits.finishEdit, onStep: hook.persist,
    } as never)
    const pan2 = slider2.builders[0]
    ;(pan2.onBegin as (e: { y: number }) => void)({ y: 0.2 })
    drainBridge()
    values.opacity.set(0.4)
    // Deliver late finalize from unmounted slider1: must not update unmounted state or consume slider2's drag!
    staleSliderFinalize.forEach((fn) => fn())
    assert.equal(slider1.rt.updatesAfterUnmount(), 0, 'unmounted FadeSlider never calls setPercent')
    assert.equal(fadeEdits.started.length, 1)
    assert.ok(fadeEdits.started[0])
    assert.deepEqual(fadeEdits.ended, [], 'the late finalize does not end the new slider\'s drag')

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
    assert.equal(fadeEdits.started.length, 2)
    assert.notDeepEqual(fadeEdits.started[1], fadeEdits.started[0], 'each drag has its own token')
    assert.deepEqual(fadeEdits.ended, [fadeEdits.started[0]], 'drag 1\'s settle ends drag 1 only')
    values.opacity.set(0.75)
    background()
    await ticks()
    values.opacity.set(0.92)
    background()
    await ticks()
    assert.equal(readRememberedSetup(stored, 'portrait')?.setup.opacity, 0.92, 'delayed settle from previous drag does not consume new drag on same slider')
    slider2.rt.unmount()
    assert.deepEqual(fadeEdits.ended, fadeEdits.started, 'removing the slider ends drag 2 with its own token')

    // Unmount FadeSlider when onBegin ran on UI thread BEFORE scheduleOnRN(start) arrived on JS:
    const slider3 = makeSlider()
    slider3.rt.render(slider3.FadeSlider as never, {
      opacity: values.opacity, fadeSync: { key: 0, opacity: 0.5 }, onChangeStart: hook.beginEdit, onChangeEnd: hook.finishEdit, onStep: hook.persist,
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

    // JS is busy throughout a quick drag and release. Lock removes the slider before either callback arrives.
    const quick = makeSlider()
    quick.rt.render(quick.FadeSlider as never, {
      opacity: values.opacity, fadeSync: { key: 0, opacity: 0.5 }, onChangeStart: hook.beginEdit, onChangeEnd: hook.finishEdit,
    } as never)
    const quickPan = quick.builders[0]
    quickPan.onBegin({ y: 0 } as never)
    values.opacity.set(0.42)
    quickPan.onFinalize()
    quick.rt.unmount()
    drainBridge()
    timers.advance(paperTheme.timing.saveDelayMs)
    await ticks()
    assert.equal(readRememberedSetup(stored, 'portrait')?.setup.opacity, 0.42, 'save a completed drag before bridge delivery')
    quickPan.onChange({ y: 0 } as never)
    assert.equal(values.opacity.get(), 0.42, 'late slider motion after Lock cannot overwrite the new opacity')

    // PaperLockScreen usage: optional onChangeStart and onStep omitted.
    const lockSlider = makeSlider()
    let lockEnded = 0
    lockSlider.rt.render(lockSlider.FadeSlider as never, {
      opacity: values.opacity, fadeSync: { key: 0, opacity: 0.5 }, onChangeEnd: () => { lockEnded += 1 },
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
    assert.equal(lockEnded, 1, 'unmount does not repeat an already delivered drag')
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
          readLocalSettingInQueue: async () => { await tick(); return edgeStored },
          writeLocalSettingInQueue: async (_k: string, raw: string) => { await tick(); if (failWrites) throw new Error('disk full'); edgeStored = raw; return true },
          queueSettingsOperation: createOperationQueue(),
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

  // The setup owner can flush before the child slider retires or either bridge
  // callback arrives. Each event must preserve the outgoing portrait values.
  const observed: (number | undefined)[] = []
  for (const [event, opacity] of [['turn', 0.38], ['close', 0.73], ['background', 0.57]] as const) {
    const slider = makeSlider()
    slider.rt.render(slider.FadeSlider as never, {
      opacity: values.opacity, fadeSync: { key: 0, opacity: 0.5 }, onChangeStart: hook.beginEdit, onChangeEnd: hook.finishEdit,
    } as never)
    const pan = slider.builders[0]
    pan.onBegin({ y: 0 } as never)
    values.opacity.set(opacity)
    pan.onFinalize()
    assert.equal(bridgeQueue.length, 2)
    if (event === 'turn') renderSetup('landscape')
    else if (event === 'close') currentSetupRt().unmount()
    else background()
    await ticks()
    observed.push(readRememberedSetup(stored, 'portrait')?.setup.opacity)
    slider.rt.unmount()
    drainBridge()
    if (event === 'close') mountSetup()
    renderSetup('portrait')
    await ticks()
    hook = renderSetup('portrait')
  }
  assert.deepEqual(observed, [0.38, 0.73, 0.57], 'turn, Close, and background preserve quick Fade edits before callbacks')

  currentSetupRt().unmount()
})()
