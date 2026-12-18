import { useEffect } from 'react'
import { cancelAnimation, useAnimatedReaction, useAnimatedStyle, useSharedValue, withSpring } from 'react-native-reanimated'
import type { SharedValue } from 'react-native-reanimated'

import { theme } from '../../ui/theme'
import { bandInScene, frameBounds, sheetLift } from './guideMotion'
import type { Band } from './guideMotion'
import { paperTheme } from './paperTheme'
import type { PoseValues } from './useGuideGesture'
import type { Point, Size } from './paperModel'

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
 * Fit camera and guide together between the top buttons and More. Compute the lift immediately
 * when More opens mid-gesture or its measured height changes. Hold it steady as fingers move,
 * and let the gesture clamp to the visible area in scene coordinates. Opening or closing the
 * panel never edits the remembered guide position or scale.
 */
export function useSceneLift({ open, cover, values, gestureActive, rest, page, stage, topLimit, reduceMotion }: Options) {
  const isOpen = useSharedValue(open ? 1 : 0)
  useEffect(() => { isOpen.set(open ? 1 : 0) }, [isOpen, open])
  const dx = useSharedValue(0)
  const dy = useSharedValue(0)
  const scale = useSharedValue(1)
  const band = useSharedValue<Band | null>(null)

  useAnimatedReaction(() => ({
    open: isOpen.get(),
    cover,
    active: gestureActive.get(),
    x: values.x.get(),
    y: values.y.get(),
    scale: values.scale.get(),
    rotation: values.rotation.get(),
  }), (now, previous) => {
    const margin = theme.space.md
    const held = now.open && now.active
    // A card can report its real height after opening. Refit at that point even if neither finger moves.
    if (held && previous?.active && previous.open && previous.cover === cover) return
    const bounds = frameBounds(page, now.scale, now.rotation)
    if (held) {
      // Keep room to turn even the smallest frame through any angle without shrinking the stored scale.
      const minimum = frameBounds(page, paperTheme.scale.min, 0)
      const diagonal = Math.hypot(minimum.width, minimum.height)
      bounds.width = Math.max(bounds.width, diagonal)
      bounds.height = Math.max(bounds.height, diagonal)
    }
    const target = now.open ? sheetLift({
      screen: stage,
      sheetHeight: cover,
      topLimit,
      center: { x: rest.x + now.x, y: rest.y + now.y },
      bounds,
      margin,
    }) : { dx: 0, dy: 0, scale: 1 }
    if (held) {
      cancelAnimation(dx)
      cancelAnimation(dy)
      cancelAnimation(scale)
      const screenBand = { top: topLimit + margin, bottom: stage.height - cover - margin, left: margin, right: stage.width - margin }
      band.set(bandInScene(screenBand, stage, target))
    } else {
      band.set(null)
    }
    if (held || reduceMotion) {
      dx.set(target.dx)
      dy.set(target.dy)
      scale.set(target.scale)
      return
    }
    dx.set(withSpring(target.dx, theme.motion.spring))
    dy.set(withSpring(target.dy, theme.motion.spring))
    scale.set(withSpring(target.scale, theme.motion.spring))
  }, [cover, page, reduceMotion, rest, stage, topLimit, values])

  const style = useAnimatedStyle(() => ({ transform: [{ translateX: dx.get() }, { translateY: dy.get() }, { scale: scale.get() }] }))
  return { style, band }
}
