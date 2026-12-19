import { useEffect, useMemo } from 'react'
import { cancelAnimation, useAnimatedReaction, useAnimatedStyle, useSharedValue, withSpring } from 'react-native-reanimated'
import type { SharedValue } from 'react-native-reanimated'

import { theme } from '../../ui/theme'
import { frameBounds, sheetLift } from './guideMotion'
import type { PoseValues } from './useGuideGesture'
import type { Point, Size } from './paperModel'

export type SceneLiftValues = {
  dx: SharedValue<number>
  dy: SharedValue<number>
  scale: SharedValue<number>
}

type Options = {
  open: boolean
  /** Screen height covered from the bottom by the sheet or card. */
  cover: number
  values: PoseValues
  /** 1 while fingers are on the guide. */
  gestureActive: SharedValue<number>
  rest: Point
  page: Size
  stage: Size
  topLimit: number
  reduceMotion: boolean
}

/**
 * Temporarily fit camera and guide together between the top buttons and More. Recomputed live
 * whenever More opens, its measured height changes, or the guide moves/pinches/twists, without
 * ever clamping or overwriting the saved guide pose. While fingers are down the lift updates
 * immediately (no spring lag); `lift` exposes the active transform so gestures stay anchored in
 * screen space with zero feedback drift.
 */
export function useSceneLift({ open, cover, values, gestureActive, rest, page, stage, topLimit, reduceMotion }: Options) {
  const isOpen = useSharedValue(open ? 1 : 0)
  useEffect(() => { isOpen.set(open ? 1 : 0) }, [isOpen, open])
  const dx = useSharedValue(0)
  const dy = useSharedValue(0)
  const scale = useSharedValue(1)

  useAnimatedReaction(() => ({
    open: isOpen.get(),
    cover,
    topLimit,
    stageWidth: stage.width,
    stageHeight: stage.height,
    pageWidth: page.width,
    pageHeight: page.height,
    restX: rest.x,
    restY: rest.y,
    active: gestureActive.get(),
    x: values.x.get(),
    y: values.y.get(),
    scale: values.scale.get(),
    rotation: values.rotation.get(),
  }), (now) => {
    const margin = theme.space.md
    const held = Boolean(now.open && now.active)
    const target = now.open ? sheetLift({
      screen: stage,
      sheetHeight: cover,
      topLimit,
      center: { x: rest.x + now.x, y: rest.y + now.y },
      bounds: frameBounds(page, now.scale, now.rotation),
      margin,
    }) : { dx: 0, dy: 0, scale: 1 }
    if (held || reduceMotion) {
      cancelAnimation(dx)
      cancelAnimation(dy)
      cancelAnimation(scale)
      dx.set(target.dx)
      dy.set(target.dy)
      scale.set(target.scale)
      return
    }
    dx.set(withSpring(target.dx, theme.motion.spring))
    dy.set(withSpring(target.dy, theme.motion.spring))
    scale.set(withSpring(target.scale, theme.motion.spring))
  }, [cover, page, reduceMotion, rest, stage, topLimit, values])

  const lift = useMemo<SceneLiftValues>(() => ({ dx, dy, scale }), [dx, dy, scale])
  const style = useAnimatedStyle(() => ({ transform: [{ translateX: dx.get() }, { translateY: dy.get() }, { scale: scale.get() }] }))
  return { style, lift }
}
