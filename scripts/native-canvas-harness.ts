// Runs DrawingCanvas's real gesture callbacks and imperative handle in Node. The UI thread is modelled as
// synchronous by default (scheduleOnUI runs at once, gesture callbacks are called directly), or with `ui: 'queued'`
// as a FIFO queue that runs only on `runUI`, so a test can let the recognizer be disabled before a queued hold runs.
// The JS thread is a FIFO queue (scheduleOnRN). Like Gesture Handler, a recognizer turned off by `.enabled(false)`
// while a finger is down is cancelled at once, and it receives no touches while off.
import * as practiceModel from '../mobile/practiceModel'
import type { PracticeStroke, SavedPracticeSession } from '../mobile/practiceStorageModel'
import * as practiceStorageModel from '../mobile/practiceStorageModel'
import type { CanvasHandle } from '../mobile/src/features/draw/DrawingCanvas'
import type { InkProps } from '../mobile/src/features/draw/inkTypes'
import * as drawingGestures from '../mobile/src/features/draw/drawingGestures'
import * as strokeGeometry from '../mobile/src/features/draw/strokeGeometry'
import * as watercolor from '../mobile/src/features/draw/watercolor'
import * as canvasFeedback from '../mobile/src/features/draw/canvasFeedback'
import { theme } from '../mobile/src/ui/theme'
import { createHookRuntime, loadHookModule } from './paper-hook-harness'

type Finger = { id: number; x: number; y: number; pointerType?: number }
type TouchEventInput = { allTouches: Finger[]; changedTouches?: Finger[]; pointerType?: number }
type ManagerEvent = 'begin' | 'activate' | 'end' | 'fail'
type Callbacks = Partial<Record<'onTouchesDown' | 'onTouchesMove' | 'onTouchesUp' | 'onTouchesCancelled' | 'onFinalize', (event: never, manager: never) => void>>

export function mountCanvas(session: SavedPracticeSession, options: {
  fill?: boolean
  readOnly?: boolean
  ui?: 'sync' | 'queued'
  now?: () => number
  onStroke?: (stroke: PracticeStroke) => void
  onStrokeStart?: () => void
  onStrokeCancel?: () => void
  onFillUnavailable?: (reason: string | null) => void
} = {}) {
  const runtime = createHookRuntime()
  let zoomed: () => boolean = () => false
  const shared = <T,>(initial: T) => {
    const slot = runtime.React.useRef<{ get: () => T; set: (value: T) => void } | null>(null)
    if (!slot.current) {
      let value = initial
      slot.current = { get: () => value, set: (next: T) => { value = next } }
    }
    return slot.current
  }
  let callbacks: Callbacks = {}
  let enabled = true
  const builder = () => {
    const found: Callbacks = {}
    const chain: Record<string, unknown> = new Proxy({}, {
      get: (_target, name: string) => (callback: unknown) => {
        if (name.startsWith('on')) found[name as keyof Callbacks] = callback as Callbacks[keyof Callbacks]
        if (name === 'enabled') enabled = callback as boolean
        return chain
      },
    })
    callbacks = found
    return chain
  }
  const uiQueue: (() => void)[] = []
  const scheduleOnUI = (run: () => void) => { if (options.ui === 'queued') uiQueue.push(run); else run() }
  const strokes: PracticeStroke[] = []
  const springs: number[] = []
  const managerEvents: ManagerEvent[] = []
  const jsQueue = (run: (...args: never[]) => void, ...args: never[]) => setImmediate(() => run(...args))
  const React = {
    ...runtime.React,
    useLayoutEffect: runtime.React.useEffect,
    useImperativeHandle: (ref: { current: unknown }, make: () => unknown) => { ref.current = make() },
  }
  let ink: InkProps
  const jsx = (type: string, props: { side: number; live?: InkProps['live']; session: SavedPracticeSession }) => {
    if (type === 'DrawingDocument') ink = { side: props.side, live: props.live, strokes: props.session.strokes }
    return null
  }
  const { DrawingCanvas } = loadHookModule<typeof import('../mobile/src/features/draw/DrawingCanvas')>('mobile/src/features/draw/DrawingCanvas.tsx', {
    react: React,
    'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'Fragment' },
    'react-native': { StyleSheet: { create: <T,>(styles: T) => styles }, View: 'View' },
    'react-native-gesture-handler': { Gesture: { Manual: builder }, GestureDetector: 'GestureDetector' },
    'react-native-reanimated': {
      __esModule: true, default: { View: 'Animated.View' }, useSharedValue: shared,
      withSpring: <T,>(value: T) => { if (typeof value === 'number') springs.push(value); return value },
      useAnimatedReaction: (read: () => boolean) => { zoomed = read }, useAnimatedStyle: () => ({}),
    },
    'react-native-worklets': { scheduleOnUI, scheduleOnRN: jsQueue },
    '../../../practiceModel': practiceModel,
    '../../../practiceStorageModel': practiceStorageModel,
    '../../ui/CanvasButton': { CanvasButton: 'CanvasButton' },
    '../../ui/icons': { MagnifyingGlassMinusIcon: 'MagnifyingGlassMinusIcon' },
    '../../ui/theme': { theme },
    './canvasFeedback': canvasFeedback,
    './DrawingDocument': { DrawingDocument: 'DrawingDocument' },
    './drawingGestures': drawingGestures,
    './fillGuide': { prepareFillGuide: async () => ({}), supportsFill: () => Boolean(options.fill) },
    './floodFill': { fillDocumentScale: 1, floodFill: () => ({ status: 'filled', path: 'M 1 1 Z' }) },
    './saveFeedback': { saveActionText: {} },
    './SaveRetryButton': { SaveRetryButton: 'SaveRetryButton' },
    './strokeGeometry': strokeGeometry,
    './watercolor': watercolor,
  }, {
    requestAnimationFrame: (run: () => void) => setImmediate(run),
    cancelAnimationFrame: (handle: NodeJS.Immediate) => clearImmediate(handle),
    ...(options.now ? { performance: { now: options.now } } : {}),
  })
  const ref: { current: CanvasHandle | null } = { current: null }
  const props: { disabled: boolean } & Record<string, unknown> = {
    ref, area: { width: 300, height: 300 }, side: 300, session, guideSvg: options.fill ? '<svg/>' : undefined,
    disabled: false, readOnly: options.readOnly,
    onStroke: (stroke: PracticeStroke) => { strokes.push(stroke); options.onStroke?.(stroke) },
    onStrokeStart: options.onStrokeStart, onStrokeCancel: options.onStrokeCancel,
    onFillUnavailable: options.onFillUnavailable,
  }
  const manager = {
    begin() { managerEvents.push('begin') },
    activate() { managerEvents.push('activate') },
    end() { managerEvents.push('end') },
    fail() { managerEvents.push('fail') },
  }
  const call = (name: keyof Callbacks, event: unknown) => { if (enabled) callbacks[name]?.(event as never, manager as never) }
  const down = new Set<number>()
  /** Renders with the current props. A recognizer switched off with a finger down is cancelled, as on device. */
  const render = () => {
    const was = enabled
    runtime.render(DrawingCanvas, props)
    if (was && !enabled && down.size) {
      callbacks.onTouchesCancelled?.({ changedTouches: [], allTouches: [] } as never, manager as never)
      callbacks.onFinalize?.({} as never, manager as never)
      down.clear()
    }
  }
  render()
  return {
    strokes,
    springs,
    managerEvents,
    get ink() { return ink },
    get zoomed() { return zoomed() },
    get handle() { return ref.current! },
    get enabled() { return enabled },
    /** The screen changes `disabled` (Done, Back, Save again busy, a sheet or picker open). */
    setDisabled(disabled: boolean) { props.disabled = disabled; render() },
    /** The screen passes a changed session (another brush, such as Fill). */
    setSession(next: SavedPracticeSession) { props.session = next; render() },
    /** Re-render after the canvas's own state changed, as React would. */
    render,
    /** Runs the UI work queued by scheduleOnUI, in order. */
    runUI() { while (uiQueue.length) uiQueue.shift()!() },
    /** The system takes the touches (a call, Control Center): cancelled without a lift. */
    cancel() { call('onTouchesCancelled', { changedTouches: [], allTouches: [] }); call('onFinalize', {}); down.clear() },
    touchesDown(event: TouchEventInput) {
      if (enabled) for (const touch of event.allTouches) down.add(touch.id)
      call('onTouchesDown', event)
    },
    touchesMove(event: TouchEventInput) { call('onTouchesMove', event) },
    touchesUp(event: TouchEventInput) {
      call('onTouchesUp', event)
      for (const touch of event.changedTouches ?? event.allTouches) down.delete(touch.id)
    },
    down(finger: Finger) { if (enabled) down.add(finger.id); call('onTouchesDown', { allTouches: [finger] }) },
    move(finger: Finger) { call('onTouchesMove', { allTouches: [finger] }) },
    up(finger: Finger) { call('onTouchesUp', { changedTouches: [finger], allTouches: [finger] }); down.delete(finger.id) },
    movePair(first: Finger, second: Finger) { call('onTouchesMove', { allTouches: [first, second] }) },
    pinch(first: Finger, second: Finger) { if (enabled) { down.add(first.id); down.add(second.id) }; call('onTouchesDown', { allTouches: [first, second] }) },
    /** A whole stroke: down, a few moves and up. */
    draw(id: number, from = 20) {
      this.down({ id, x: from, y: from })
      for (let step = 1; step <= 4; step += 1) this.move({ id, x: from + step * 20, y: from + step * 10 })
      this.up({ id, x: from + 80, y: from + 40 })
    },
  }
}
