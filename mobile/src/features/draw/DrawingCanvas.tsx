import { useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode, Ref } from 'react'
import { StyleSheet, View } from 'react-native'
import { Gesture, GestureDetector } from 'react-native-gesture-handler'
import Animated, { useAnimatedReaction, useAnimatedStyle, useSharedValue, withSpring } from 'react-native-reanimated'
import { scheduleOnRN, scheduleOnUI } from 'react-native-worklets'

import type { Point } from '../../../practiceModel'
import { coloringBrushTools } from '../../../practiceStorageModel'
import type { PracticeStroke, SavedPracticeSession } from '../../../practiceStorageModel'
import { CanvasButton } from '../../ui/CanvasButton'
import { MagnifyingGlassMinusIcon } from '../../ui/icons'
import { theme } from '../../ui/theme'
import { saveActionPlacement } from './canvasFeedback'
import { DrawingDocument } from './DrawingDocument'
import {
  createCanvasGestureState,
  defaultGestureView,
  emptyLivePath,
  handleTouchesCancel,
  handleTouchesDown,
  handleTouchesMove,
  handleTouchesUp,
  nextQuarterTurn,
  normalizeAngleDelta,
  settleCanvasTouches,
} from './drawingGestures'
import type { CanvasGestureState, GestureContext, GestureResult } from './drawingGestures'
import type { ToolUnavailableReason } from './drawingToolsModel'
import { prepareFillGuide, supportsFill } from './fillGuide'
import { fillDocumentScale, floodFill } from './floodFill'
import type { FillGuideIndex } from './floodFill'
import type { LiveInk } from './inkTypes'
import { SaveRetryButton } from './SaveRetryButton'
import { saveActionText } from './saveFeedback'
import type { SaveActionKind } from './saveFeedback'
import { watercolorPigment } from './watercolor'

export type CanvasHandle = {
  fit: () => void
  /** Ends the stroke in progress and resolves after every stroke already sent has reached `onStroke`. */
  flush: () => Promise<void>
  /** Flush, and take no new stroke or fill until `release`. React's `disabled` reaches the recognizer a frame or more later. */
  hold: () => Promise<void>
  release: () => void
  turn: () => void
}

type Props = {
  ref: Ref<CanvasHandle>
  /** The whole space around the square. Pinch, pan and rotate work anywhere in it, so a finger just outside the picture still counts. */
  area: { width: number; height: number }
  side: number
  session: SavedPracticeSession
  guideSvg?: string
  guideLayer?: ReactNode
  readOnly?: boolean
  disabled: boolean
  onStroke: (stroke: PracticeStroke) => void
  /**
   * A finger went down to draw. Every start is followed by exactly one end: that stroke reaching `onStroke`, or
   * `onStrokeCancel` when a pinch, a resting palm or the system withdraws it. A fill sends neither.
   */
  onStrokeStart?: () => void
  onStrokeCancel?: () => void
  onFillHint?: (hint: string | null) => void
  onFillUnavailable?: (reason: ToolUnavailableReason | null) => void
  onImageError?: (key: string) => void
  /**
   * A save that needs the child's or caregiver's next step: Save again, Save a copy after a change elsewhere, or Go
   * back from a deleted drawing. Floats in the canvas area, so nothing around the canvas moves. `disabled` defaults
   * to the canvas's own; Go back passes false so it works while the canvas is frozen.
   */
  saveAction?: { kind: SaveActionKind; onPress: () => void; disabled?: boolean }
}

type GestureManager = { begin: () => void; activate: () => void; end: () => void; fail: () => void }

function touchTime() {
  'worklet'
  return performance.now()
}

export function DrawingCanvas({
  ref, area, side, session, guideSvg, guideLayer, readOnly, disabled,
  onStroke, onStrokeStart, onStrokeCancel, onFillHint, onFillUnavailable, onImageError, saveAction,
}: Props) {
  const gestureState = useSharedValue<CanvasGestureState>(createCanvasGestureState())
  // Tracks the displayed transform; follows two-finger gestures immediately and springs on Fit, Zoom out, and Turn.
  const visualX = useSharedValue(0)
  const visualY = useSharedValue(0)
  const visualScale = useSharedValue(1)
  const visualRotation = useSharedValue(0)
  const [zoomed, setZoomed] = useState(false)
  const offset = { x: (area.width - side) / 2, y: (area.height - side) / 2 }
  const livePath = useSharedValue(emptyLivePath)
  const liveWidth = useSharedValue(1)
  const preparedFillGuide = useRef<{ guide: string; index: FillGuideIndex | null }>(null)
  const held = useSharedValue(false)
  // `disabled` (busy, a sheet or picker) refuses new touches at once, but the recognizer stays on until the touch
  // under the finger is settled on the UI thread. Switching it off first would cancel that touch and lose a dot.
  const paused = useSharedValue(false)
  const [settled, setSettled] = useState({ disabled, off: disabled })
  if (settled.disabled !== disabled) setSettled({ disabled, off: false }) // Off only once the pause below has run.
  const recognizing = !settled.off
  const [lastCommit, setLastCommit] = useState(0)
  const brush = coloringBrushTools.find(({ id }) => id === session.brushToolId) ?? coloringBrushTools[0]
  const filling = brush.id === 'fill'
  const fillGuide = supportsFill(guideSvg, session.source.kind === 'upload') ? guideSvg : undefined
  const canFill = Boolean(fillGuide)

  useEffect(() => {
    if (!filling || readOnly || !fillGuide) return
    let current = true
    if (preparedFillGuide.current?.guide === fillGuide && !preparedFillGuide.current.index) preparedFillGuide.current = null
    let rasterFrame: number | undefined
    // Let the selected tool paint before rasterization occupies the JS thread.
    const firstFrame = requestAnimationFrame(() => {
      rasterFrame = requestAnimationFrame(() => {
        if (!current) return
        void prepareFillGuide(fillGuide).then((index) => {
          if (current) preparedFillGuide.current = { guide: fillGuide, index }
        })
      })
    })
    return () => {
      current = false
      cancelAnimationFrame(firstFrame)
      if (rasterFrame !== undefined) cancelAnimationFrame(rasterFrame)
    }
  }, [fillGuide, filling, readOnly])

  const markerWidth = session.markerWidth
  const color = session.markerColor
  const style = useMemo<LiveInk['style']>(() => ({
    color: brush.id === 'paint' ? watercolorPigment(color) : color,
    opacity: brush.opacity, mode: brush.mode, dasharray: brush.dasharray,
    ...(brush.id === 'paint' && { blend: 'multiply' }),
  }), [brush, color])
  const live = useMemo(() => ({ path: livePath, width: liveWidth, style }), [livePath, liveWidth, style])

  function commit(stroke: PracticeStroke, serial: number) {
    setLastCommit(serial)
    onStroke(stroke)
  }

  function strokeStarted() {
    onStrokeStart?.()
  }

  function strokeCancelled() {
    onStrokeCancel?.()
  }

  function applyFill(point: Point) {
    if (readOnly) return
    if (!fillGuide) {
      onFillHint?.(null)
      onFillUnavailable?.('unsupported-picture')
      return
    }
    const ready = preparedFillGuide.current
    if (ready?.guide !== fillGuide) {
      onFillHint?.('Getting Fill ready. Tap again in a moment.')
      return
    }
    if (!ready.index) {
      onFillHint?.(null)
      onFillUnavailable?.('guide-failed')
      return
    }
    const result = floodFill(
      ready.index,
      point.x / fillDocumentScale,
      point.y / fillDocumentScale,
      { scale: fillDocumentScale },
    )
    if (result.status === 'limit') {
      onFillHint?.(null)
      onFillUnavailable?.('region-limit')
    }
    if (result.status === 'filled') {
      onFillHint?.(null)
      onFillUnavailable?.(null)
      onStroke({ kind: 'fill', mode: 'draw', path: result.path, color, opacity: 1, width: 1 })
    }
  }

  function applyResult(result: GestureResult, manager?: GestureManager) {
    'worklet'
    const previousView = gestureState.get().view
    gestureState.set(result.state)
    const nextView = result.state.view
    const snapView = Boolean(result.effects.claim || result.effects.snapRotation)
    if (snapView || nextView.x !== previousView.x) visualX.set(nextView.x)
    if (snapView || nextView.y !== previousView.y) visualY.set(nextView.y)
    if (snapView || nextView.scale !== previousView.scale) visualScale.set(nextView.scale)
    if (snapView || nextView.rotation !== previousView.rotation) {
      visualRotation.set(nextView.rotation)
    }
    if (result.effects.claim && manager) {
      manager.begin()
      manager.activate()
    }
    if (result.effects.liveWidth !== undefined) liveWidth.set(result.effects.liveWidth)
    if (result.effects.livePath !== undefined) livePath.set(result.effects.livePath)
    if (result.effects.commit) {
      scheduleOnRN(commit, result.effects.commit.stroke, result.effects.commit.serial)
    }
    // A palm under a landing stylus withdraws one stroke and starts the next in one result: the end goes first.
    if (result.effects.strokeCancel !== undefined) scheduleOnRN(strokeCancelled)
    if (result.effects.strokeStart !== undefined) scheduleOnRN(strokeStarted)
    if (result.effects.fillPoint) {
      scheduleOnRN(applyFill, result.effects.fillPoint)
    }
    if (result.effects.end && manager) manager.end()
    if (result.effects.fail && manager) manager.fail()
  }

  function settleFingers() {
    'worklet'
    applyResult(settleCanvasTouches(gestureState.get()))
  }

  useImperativeHandle(ref, () => ({
    fit: () => scheduleOnUI(() => {
      'worklet'
      settleFingers()
      const current = gestureState.get()
      gestureState.set({ ...current, view: defaultGestureView })
      visualX.set(withSpring(defaultGestureView.x, theme.motion.spring))
      visualY.set(withSpring(defaultGestureView.y, theme.motion.spring))
      visualScale.set(withSpring(defaultGestureView.scale, theme.motion.spring))
      const startRotation = normalizeAngleDelta(visualRotation.get())
      if (startRotation === 0) {
        visualRotation.set(0)
      } else {
        visualRotation.set(startRotation)
        visualRotation.set(withSpring(0, theme.motion.spring))
      }
    }),
    turn: () => scheduleOnUI(() => {
      'worklet'
      settleFingers()
      const current = gestureState.get()
      const next = nextQuarterTurn(current.view.rotation)
      gestureState.set({ ...current, view: { ...current.view, rotation: next } })
      visualRotation.set(withSpring(next, theme.motion.spring))
    }),
    flush: () => settle('flush'),
    hold: () => settle('hold'),
    release: () => scheduleOnUI(() => {
      'worklet'
      held.set(false)
    }),
  }))

  function settle(mode: 'flush' | 'hold' | 'pause') {
    return new Promise<void>((resolve) => {
      // The completion runs on the JS queue after every commit already sent
      // by the UI recognizer, including one finalized by this flush.
      scheduleOnUI(() => {
        'worklet'
        if (mode === 'hold') held.set(true)
        if (mode === 'pause') paused.set(true)
        settleFingers()
        scheduleOnRN(resolve)
      })
    })
  }

  // The one input boundary for every reason the canvas turns off: the same settle as `hold`, queued behind any hold
  // already asked for, so the touch in progress is committed once (as 'finish') before the recognizer can cancel it.
  useLayoutEffect(() => {
    if (!disabled) {
      scheduleOnUI(() => {
        'worklet'
        paused.set(false)
      })
      return
    }
    let current = true
    void settle('pause').then(() => {
      if (current) setSettled((value) => value.disabled ? { ...value, off: true } : value)
    })
    return () => { current = false }
  // eslint-disable-next-line react-hooks/exhaustive-deps -- settle only reads shared values and stable callbacks
  }, [disabled])

  useLayoutEffect(() => {
    const serial = lastCommit
    if (!serial) return
    scheduleOnUI(() => {
      'worklet'
      const current = gestureState.get()
      if (current.sequence === serial && !current.active) livePath.set(emptyLivePath)
    })
  }, [gestureState, lastCommit, livePath])

  const previousSide = useRef(side)
  useLayoutEffect(() => {
    const ratio = side / previousSide.current
    previousSide.current = side
    if (ratio === 1) return
    scheduleOnUI(() => {
      'worklet'
      const current = gestureState.get()
      const nextX = current.view.x * ratio
      const nextY = current.view.y * ratio
      gestureState.set({
        ...current,
        view: { ...current.view, x: nextX, y: nextY },
      })
      visualX.set(nextX)
      visualY.set(nextY)
    })
  }, [gestureState, side, visualX, visualY])

  function zoomOut() {
    scheduleOnUI(() => {
      'worklet'
      settleFingers()
      const current = gestureState.get()
      gestureState.set({ ...current, view: { ...current.view, x: 0, y: 0, scale: 1 } })
      visualX.set(withSpring(0, theme.motion.spring))
      visualY.set(withSpring(0, theme.motion.spring))
      visualScale.set(withSpring(1, theme.motion.spring))
    })
  }

  useAnimatedReaction(() => gestureState.get().view.scale > 1.01, (now, before) => {
    if (now !== before) scheduleOnRN(setZoomed, now)
  })

  const turned = useAnimatedStyle(() => ({ transform: [{ rotate: `${visualRotation.get()}deg` }] }))

  const transform = useAnimatedStyle(() => ({
    transform: [
      { translateX: visualX.get() },
      { translateY: visualY.get() },
      { scale: visualScale.get() },
    ],
  }))

  const gestureContext = (): GestureContext => {
    'worklet'
    return {
      offset,
      side,
      now: touchTime(),
      readOnly: Boolean(readOnly),
      filling,
      canFill,
      brush: {
        markerWidth,
        widthMultiplier: brush.widthMultiplier,
        color: style.color,
        opacity: style.opacity,
        mode: style.mode,
        dasharray: style.dasharray,
        blend: style.blend,
      },
    }
  }

  const gesture = Gesture.Manual()
    .enabled(recognizing)
    .shouldCancelWhenOutside(false)
    .onTouchesDown((event, manager) => {
      if (held.get() || paused.get()) return
      applyResult(handleTouchesDown(gestureState.get(), event, gestureContext()), manager)
    })
    .onTouchesMove((event) => {
      if (held.get() || paused.get()) return
      applyResult(handleTouchesMove(gestureState.get(), event, gestureContext()))
    })
    .onTouchesUp((event, manager) => {
      applyResult(handleTouchesUp(gestureState.get(), event, gestureContext()), manager)
    })
    .onTouchesCancelled((_event, manager) => {
      applyResult(handleTouchesCancel(gestureState.get(), true), manager)
    })
    .onFinalize(() => {
      applyResult(handleTouchesCancel(gestureState.get(), false))
    })

  const showZoomOut = zoomed && !disabled
  const placement = saveAction && saveActionPlacement(area, side, showZoomOut, saveActionText[saveAction.kind])

  return (
    <View style={{ width: area.width, height: area.height }}>
      <GestureDetector gesture={gesture}>
        <View
          collapsable={false}
          accessible
          accessibilityLabel={readOnly ? 'Lesson picture' : 'Drawing canvas'}
          accessibilityHint={readOnly
            ? 'Use two fingers to zoom, move, and turn.'
            : filling
              ? 'Tap an area to fill it. Use two fingers to zoom, move, and turn.'
              : 'Draw with one finger or stylus. Use two fingers to zoom, move, and turn.'}
          style={[styles.area, { width: area.width, height: area.height }]}
        >
          <View style={[styles.viewport, { width: side, height: side }]}>
            <Animated.View pointerEvents="none" style={[styles.document, transform]}>
              <Animated.View style={[{ width: side, height: side }, turned]}>
                <DrawingDocument side={side} session={session} guideSvg={guideSvg} guideLayer={guideLayer}
                  live={readOnly || filling ? undefined : live} onImageError={onImageError} />
              </Animated.View>
            </Animated.View>
          </View>
        </View>
      </GestureDetector>
      {/* A sibling of the gesture area, so tapping it never leaves a dot on the picture. */}
      {saveAction && placement && <SaveRetryButton kind={saveAction.kind} onPress={saveAction.onPress} disabled={saveAction.disabled ?? disabled}
        compact={placement.compact} maxWidth={placement.maxWidth} maxTextScale={placement.maxTextScale} style={[styles.floating, { top: placement.top, left: placement.left }]} />}
      {showZoomOut && (
        <CanvasButton glyph={MagnifyingGlassMinusIcon} label="Zoom out" accessibilityHint="Returns the picture to full size." haptic onPress={zoomOut}
          style={[styles.floating, { top: offset.y + theme.space.sm, right: offset.x + theme.space.sm }]} />
      )}
    </View>
  )
}

const styles = StyleSheet.create({
  area: { alignItems: 'center', justifyContent: 'center' },
  viewport: { overflow: 'hidden', backgroundColor: theme.colors.surface, borderRadius: theme.radius.tile },
  floating: { position: 'absolute', ...theme.floatingShadow },
  document: { transformOrigin: 'top left' },
})
