// Runs DrawingCanvas's real gesture callbacks and imperative handle in Node. The UI thread is modelled as
// synchronous (scheduleOnUI runs at once, gesture callbacks are called directly) and the JS thread as a FIFO
// queue (scheduleOnRN), so a test can place a touch before or after a flush the way a device orders them.
import * as practiceModel from '../mobile/practiceModel'
import type { PracticeStroke, SavedPracticeSession } from '../mobile/practiceStorageModel'
import * as practiceStorageModel from '../mobile/practiceStorageModel'
import type { CanvasHandle } from '../mobile/src/features/draw/DrawingCanvas'
import * as strokeGeometry from '../mobile/src/features/draw/strokeGeometry'
import * as watercolor from '../mobile/src/features/draw/watercolor'
import { theme } from '../mobile/src/ui/theme'
import { createHookRuntime, loadHookModule } from './paper-hook-harness'

type Finger = { id: number; x: number; y: number }
type Callbacks = Partial<Record<'onTouchesDown' | 'onTouchesMove' | 'onTouchesUp' | 'onTouchesCancelled' | 'onFinalize', (event: never, manager: never) => void>>

export function mountCanvas(session: SavedPracticeSession, options: { fill?: boolean; onStroke?: (stroke: PracticeStroke) => void } = {}) {
  const runtime = createHookRuntime()
  const shared = <T,>(initial: T) => {
    const slot = runtime.React.useRef<{ get: () => T; set: (value: T) => void } | null>(null)
    if (!slot.current) {
      let value = initial
      slot.current = { get: () => value, set: (next: T) => { value = next } }
    }
    return slot.current
  }
  let callbacks: Callbacks = {}
  const builder = () => {
    const found: Callbacks = {}
    const chain: Record<string, unknown> = new Proxy({}, {
      get: (_target, name: string) => (callback: unknown) => {
        if (name.startsWith('on')) found[name as keyof Callbacks] = callback as Callbacks[keyof Callbacks]
        return chain
      },
    })
    callbacks = found
    return chain
  }
  const strokes: PracticeStroke[] = []
  const jsQueue = (run: (...args: never[]) => void, ...args: never[]) => setImmediate(() => run(...args))
  const React = {
    ...runtime.React,
    useLayoutEffect: runtime.React.useEffect,
    useImperativeHandle: (ref: { current: unknown }, make: () => unknown) => { ref.current = make() },
  }
  const { DrawingCanvas } = loadHookModule<typeof import('../mobile/src/features/draw/DrawingCanvas')>('mobile/src/features/draw/DrawingCanvas.tsx', {
    react: React,
    'react/jsx-runtime': { jsx: () => null, jsxs: () => null, Fragment: 'Fragment' },
    'react-native': { StyleSheet: { create: <T,>(styles: T) => styles }, View: 'View' },
    'react-native-gesture-handler': { Gesture: { Manual: builder }, GestureDetector: 'GestureDetector' },
    'react-native-reanimated': {
      __esModule: true, default: { View: 'Animated.View' }, useSharedValue: shared, withSpring: <T,>(value: T) => value,
      useAnimatedReaction: () => undefined, useAnimatedStyle: () => ({}),
    },
    'react-native-worklets': { scheduleOnUI: (run: () => void) => run(), scheduleOnRN: jsQueue },
    '../../../practiceModel': practiceModel,
    '../../../practiceStorageModel': practiceStorageModel,
    '../../ui/CanvasButton': { CanvasButton: 'CanvasButton' },
    '../../ui/icons': { MagnifyingGlassMinusIcon: 'MagnifyingGlassMinusIcon' },
    '../../ui/theme': { theme },
    './DrawingDocument': { DrawingDocument: 'DrawingDocument' },
    './fillGuide': { prepareFillGuide: async () => ({}), supportsFill: () => Boolean(options.fill) },
    './floodFill': { fillDocumentScale: 1, floodFill: () => ({ status: 'filled', path: 'M 1 1 Z' }) },
    './SaveRetryButton': { SaveRetryButton: 'SaveRetryButton' },
    './strokeGeometry': strokeGeometry,
    './watercolor': watercolor,
  }, {
    requestAnimationFrame: (run: () => void) => setImmediate(run),
    cancelAnimationFrame: (handle: NodeJS.Immediate) => clearImmediate(handle),
  })
  const ref: { current: CanvasHandle | null } = { current: null }
  const props = {
    ref, area: { width: 300, height: 300 }, side: 300, session, guideSvg: options.fill ? '<svg/>' : undefined,
    disabled: false, onStroke: (stroke: PracticeStroke) => { strokes.push(stroke); options.onStroke?.(stroke) },
  }
  runtime.render(DrawingCanvas, props)
  const manager = { begin() {}, activate() {}, end() {}, fail() {} }
  const call = (name: keyof Callbacks, event: unknown) => callbacks[name]?.(event as never, manager as never)
  return {
    strokes,
    get handle() { return ref.current! },
    down(finger: Finger) { call('onTouchesDown', { allTouches: [finger] }) },
    move(finger: Finger) { call('onTouchesMove', { allTouches: [finger] }) },
    up(finger: Finger) { call('onTouchesUp', { changedTouches: [finger], allTouches: [finger] }) },
    /** A whole stroke: down, a few moves and up. */
    draw(id: number, from = 20) {
      this.down({ id, x: from, y: from })
      for (let step = 1; step <= 4; step += 1) this.move({ id, x: from + step * 20, y: from + step * 10 })
      this.up({ id, x: from + 80, y: from + 40 })
    },
  }
}
