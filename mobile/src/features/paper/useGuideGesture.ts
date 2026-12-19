import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AppState } from 'react-native'
import * as Haptics from 'expo-haptics'
import { Gesture } from 'react-native-gesture-handler'
import type { TouchData } from 'react-native-gesture-handler'
import { useSharedValue } from 'react-native-reanimated'
import type { SharedValue } from 'react-native-reanimated'
import { scheduleOnRN, scheduleOnUI } from 'react-native-worklets'

import { createGestureSessionHost } from './gestureSession'
import { dragFrame, handleFrame, pairFrame, startTurn, unliftedPoint } from './guideMotion'
import type { Pose, ScaleLimits, SceneLift, Turn } from './guideMotion'
import { hitHandle, normalizeDegrees } from './paperModel'
import type { Point, Size } from './paperModel'
import { paperTheme } from './paperTheme'
import type { SceneLiftValues } from './useSceneLift'

/** The guide's pose for worklets. JS code uses PoseSync (syncedValue.ts). */
export type PoseValues = {
  x: SharedValue<number>
  y: SharedValue<number>
  scale: SharedValue<number>
  rotation: SharedValue<number>
}

type Options<TEdit = unknown> = {
  values: PoseValues
  /** Where the guide's center rests with no offset, and the stage it must stay on. */
  rest: Point
  stage: Size
  /** The page at scale 1, for the corner handles. Leave out where the guide has no on-screen frame. */
  handlePage?: Size
  limits: ScaleLimits
  enabled: boolean
  /** Set to 1 while fingers are on the guide. */
  active?: SharedValue<number>
  /** Temporary scene transform (camera + guide together) while More is open; touch points are in screen space. */
  lift?: SceneLiftValues
  onStart: () => TEdit
  onEnd: (edit?: TEdit) => void
}

const idle = 0
const dragging = 1
const resizing = 2
const pinching = 3

function snapHaptic() {
  void Haptics.selectionAsync().catch(() => undefined)
}

/**
 * Drag, pinch and twist as one gesture. Each frame turns the fingers' movement into a single transform, so
 * any mix of moving, spreading and turning keeps the picture under the fingers. Adding or lifting a finger
 * starts a fresh baseline, so switching from a corner drag to two fingers never jumps.
 */
export function useGuideGesture<TEdit = unknown>({ values, rest, stage, handlePage, limits, enabled, active, lift, onStart, onEnd }: Options<TEdit>) {
  const mode = useSharedValue(idle)
  const touches = useSharedValue<TouchData[]>([])
  const turn = useSharedValue<Turn>({ raw: 0, snappedTo: Number.NaN })
  const handleStart = useSharedValue({ touch: { x: 0, y: 0 }, scale: 1, rotation: 0, liftDx: 0, liftDy: 0, liftScale: 1 })
  // Starts at the first session's number, so no gesture can begin under a generation that no session owns.
  const sessionGen = useSharedValue(1)
  const nextGestureId = useSharedValue(0)
  const activeGestureId = useSharedValue(0)
  const activeGestureGen = useSharedValue(0)
  // Only JS starts sessions, so this ref is the one source of their numbers. `sessionGen` is its copy for the
  // gesture, never read back here: before the UI thread runs the last `set`, that would give the same number twice.
  const lastGen = useRef(0)
  const [sessions] = useState(() => createGestureSessionHost<TEdit>())
  // When the app stops being active iOS cancels the touches, and a last move can arrive with a jumped position.
  // Nothing moves the guide until the app is active again.
  const suspended = useSharedValue(0)
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => suspended.set(state === 'active' ? 0 : 1))
    return () => subscription.remove()
  }, [suspended])

  // Pair each gesture's start/end by (sessionGen, gestureSeq) within this enabled callback session,
  // and retire any open gesture on disable, unmount, rotation or reset so delayed bridge callbacks
  // can never consume a newer gesture.
  useEffect(() => {
    if (!enabled) return
    const gen = ++lastGen.current
    sessionGen.set(gen)
    // Reading nextGestureId here is safe: only the gesture writes it.
    const retire = sessions.activate(gen, nextGestureId.get(), onStart, onEnd)
    return () => {
      scheduleOnUI(() => {
        'worklet'
        if (mode.get() === idle) return
        mode.set(idle)
        touches.set([])
        active?.set(0)
        activeGestureId.set(0)
        activeGestureGen.set(0)
      })
      retire(nextGestureId.get())
    }
  }, [active, activeGestureGen, activeGestureId, enabled, mode, nextGestureId, onEnd, onStart, sessionGen, sessions, touches])

  const handleStartRN = useCallback((gen: number, seq: number) => {
    sessions.start(gen, seq)
  }, [sessions])

  const handleEndRN = useCallback((gen: number, seq: number) => {
    sessions.settle(gen, seq)
  }, [sessions])

  return useMemo(() => {
    const readLift = (): SceneLift | null => {
      'worklet'
      if (!lift) return null
      return { dx: lift.dx.get(), dy: lift.dy.get(), scale: lift.scale.get() }
    }
    const toScene = (point: Point, currentLift: SceneLift | null): Point => {
      'worklet'
      return currentLift ? unliftedPoint(point, stage, currentLift) : point
    }
    const pose = (): Pose => {
      'worklet'
      return { x: values.x.get(), y: values.y.get(), scale: values.scale.get(), rotation: values.rotation.get() }
    }
    const apply = (next: Pose) => {
      'worklet'
      values.x.set(next.x)
      values.y.set(next.y)
      values.scale.set(next.scale)
      values.rotation.set(next.rotation)
    }
    const baseline = (activeTouches: TouchData[]) => {
      'worklet'
      touches.set(activeTouches.slice(0, 2))
      turn.set(startTurn(values.rotation.get()))
      if (activeTouches.length >= 2) {
        mode.set(pinching)
        return
      }
      if (activeTouches.length === 0) {
        mode.set(idle)
        return
      }
      const currentLift = readLift()
      const touch = toScene({ x: activeTouches[0].x, y: activeTouches[0].y }, currentLift)
      const now = pose()
      const hitRadius = currentLift ? paperTheme.size.handleHit / Math.max(0.1, currentLift.scale) : undefined
      const onHandle = handlePage ? hitHandle(touch, { x: rest.x + now.x, y: rest.y + now.y }, handlePage, now.scale, now.rotation, hitRadius) : null
      handleStart.set({
        touch,
        scale: now.scale,
        rotation: now.rotation,
        liftDx: currentLift?.dx ?? 0,
        liftDy: currentLift?.dy ?? 0,
        liftScale: currentLift?.scale ?? 1,
      })
      mode.set(onHandle ? resizing : dragging)
    }
    const remaining = (all: TouchData[], changed: TouchData[]) => {
      'worklet'
      return all.filter((touch) => !changed.some((lifted) => lifted.id === touch.id))
    }
    const finish = () => {
      'worklet'
      if (mode.get() === idle) return
      const seq = activeGestureId.get()
      const gen = activeGestureGen.get()
      values.rotation.set(normalizeDegrees(values.rotation.get()))
      mode.set(idle)
      touches.set([])
      active?.set(0)
      activeGestureId.set(0)
      activeGestureGen.set(0)
      if (seq !== 0) scheduleOnRN(handleEndRN, gen, seq)
    }

    return Gesture.Manual()
      .enabled(enabled)
      .onTouchesDown((event, manager) => {
        if (!enabled) return
        if (mode.get() === idle) {
          const gen = sessionGen.get()
          const seq = nextGestureId.get() + 1
          nextGestureId.set(seq)
          activeGestureId.set(seq)
          activeGestureGen.set(gen)
          manager.activate()
          active?.set(1)
          scheduleOnRN(handleStartRN, gen, seq)
        }
        baseline(event.allTouches)
      })
      .onTouchesMove((event) => {
        if (!enabled || mode.get() === idle || suspended.get()) return
        const previous = touches.get()
        const find = (id: number) => event.allTouches.find((touch) => touch.id === id)
        // A finger can't travel this far between two frames: take it as a glitch and start a new baseline.
        const jumped = previous.some((touch) => {
          const now = find(touch.id)
          return now ? Math.hypot(now.x - touch.x, now.y - touch.y) > paperTheme.size.maxTouchJump : false
        })
        if (jumped) {
          baseline(event.allTouches)
          return
        }
        const currentLift = readLift()
        if (mode.get() === pinching && previous.length === 2) {
          const a = find(previous[0].id)
          const b = find(previous[1].id)
          if (!a || !b) return
          const next = pairFrame(
            pose(),
            turn.get(),
            [toScene(previous[0], currentLift), toScene(previous[1], currentLift)],
            [toScene(a, currentLift), toScene(b, currentLift)],
            rest,
            stage,
            limits,
          )
          apply(next.pose)
          turn.set(next.turn)
          if (next.snapped) scheduleOnRN(snapHaptic)
          touches.set([a, b])
          return
        }
        if (previous.length !== 1) return
        const touch = find(previous[0].id)
        if (!touch) return
        const currScene = toScene(touch, currentLift)
        if (mode.get() === resizing) {
          const start = handleStart.get()
          const liftDx = currentLift?.dx ?? 0
          const liftDy = currentLift?.dy ?? 0
          const liftScale = currentLift?.scale ?? 1
          const liftChanged = start.liftDx !== liftDx || start.liftDy !== liftDy || start.liftScale !== liftScale
          const nowPose = pose()
          const anchor = liftChanged
            ? { touch: toScene(previous[0], currentLift), scale: nowPose.scale, rotation: turn.get().raw, liftDx, liftDy, liftScale }
            : start
          if (liftChanged) handleStart.set(anchor)
          const next = handleFrame(nowPose, turn.get(), anchor, currScene, rest, limits)
          apply(next.pose)
          turn.set(next.turn)
          if (next.snapped) scheduleOnRN(snapHaptic)
        } else {
          apply(dragFrame(pose(), toScene(previous[0], currentLift), currScene, rest, stage))
        }
        touches.set([touch])
      })
      .onTouchesUp((event, manager) => {
        const left = remaining(event.allTouches, event.changedTouches)
        if (left.length === 0) {
          finish()
          manager.end()
          return
        }
        baseline(left)
      })
      .onTouchesCancelled((_event, manager) => {
        finish()
        manager.end()
      })
  }, [active, activeGestureGen, activeGestureId, enabled, handleEndRN, handlePage, handleStart, handleStartRN, lift, limits, mode, nextGestureId, rest, sessionGen, stage, suspended, touches, turn, values])
}
