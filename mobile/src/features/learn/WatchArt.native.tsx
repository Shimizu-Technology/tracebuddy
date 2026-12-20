import { Canvas, Circle, Group, Path } from '@shopify/react-native-skia'
import { useEffect, useEffectEvent, useMemo, useRef } from 'react'
import { AppState, StyleSheet, View } from 'react-native'
import { Easing, ReduceMotion, cancelAnimation, useDerivedValue, useSharedValue, withTiming } from 'react-native-reanimated'
import type { SharedValue } from 'react-native-reanimated'
import { scheduleOnRN } from 'react-native-worklets'

import { theme } from '../../ui/theme'
import { StillExample } from './LessonArt'
import type { WatchArtProps } from './WatchArt'
import { demoTimeline } from './lessonCue'
import type { DemoStroke } from './lessonCue'

const pencilBody = 'M 0 0 L 8 -23 L 53 -68 Q 55 -70 58 -67 L 68 -57 Q 70 -55 68 -53 L 23 -8 Z'
const pencilLead = 'M 0 0 L 4 -13 L 13 -4 Z'
const pencilBand = 'M 45 -60 L 60 -45'
const announceMs = 200

function WatchPencil({ clock, stroke, width }: { clock: SharedValue<number>; stroke: DemoStroke; width: number }) {
  const opacity = useDerivedValue(() => {
    const time = clock.get()
    return time >= stroke.start - announceMs && time < stroke.start + stroke.duration ? 1 : 0
  })
  const startDotOpacity = useDerivedValue(() => clock.get() < stroke.start ? 1 : 0)
  const transform = useDerivedValue(() => {
    const fraction = Math.max(0, Math.min(1, (clock.get() - stroke.start) / stroke.duration))
    const index = fraction * (stroke.pen.length - 1)
    const low = Math.floor(index)
    const high = Math.min(low + 1, stroke.pen.length - 1)
    const [x, y] = stroke.pen[low]
    const [nextX, nextY] = stroke.pen[high]
    return [{ translateX: x + (nextX - x) * (index - low) }, { translateY: y + (nextY - y) * (index - low) }]
  })
  return (
    <Group opacity={opacity} transform={transform}>
      <Circle cx={0} cy={0} r={Math.max(8, width * 0.85)} color={theme.colors.coral} opacity={startDotOpacity} />
      <Path path={pencilBody} color={theme.colors.coral} />
      <Path path={pencilBody} color={theme.colors.ink} style="stroke" strokeWidth={3} strokeJoin="round" />
      <Path path={pencilBand} color={theme.colors.ink} style="stroke" strokeWidth={3} />
      <Path path={pencilLead} color={theme.colors.ink} />
    </Group>
  )
}

/**
 * One short demonstration stroke over the step's guide. It never takes touches: the canvas under it accepts ink
 * from the first contact. `onFinish` runs once, only for the playback that finished.
 */
export function WatchArt({ lesson, step, side, onFinish }: WatchArtProps) {
  const timeline = useMemo(() => demoTimeline(lesson.steps[step]), [lesson, step])
  if (!timeline.stroke) return <StillExample lesson={lesson} step={step} />
  return <DemoStrokeArt stroke={timeline.stroke} end={timeline.end} width={lesson.strokeWidth} side={side} onFinish={onFinish} />
}

function DemoStrokeArt({ stroke, end, width, side, onFinish }: { stroke: DemoStroke; end: number; width: number; side: number; onFinish: () => void }) {
  const clock = useSharedValue(0)
  const playing = useRef(false)
  const progress = useDerivedValue(() => Math.max(0, Math.min(1, (clock.get() - stroke.start) / stroke.duration)))
  const visible = useDerivedValue(() => progress.get() > 0 ? 1 : 0)

  // A new onFinish each render must not restart the stroke: the effect below plays it once per mount.
  const finished = useEffectEvent(() => onFinish())

  useEffect(() => {
    function notifyFinish() {
      if (!playing.current) return
      playing.current = false
      finished()
    }
    // Plays once. Leaving the foreground cancels it, and the lesson yields instead of replaying it on return.
    function cancelPlayback() {
      playing.current = false
      cancelAnimation(clock)
    }
    const listener = AppState.addEventListener('change', (status) => { if (status !== 'active') cancelPlayback() })
    if (AppState.currentState === 'active' || AppState.currentState == null) {
      playing.current = true
      clock.set(withTiming(end, { duration: end, easing: Easing.linear, reduceMotion: ReduceMotion.Never }, (finished) => {
        if (finished) scheduleOnRN(notifyFinish)
      }))
    }
    return () => {
      listener.remove()
      cancelPlayback()
    }
  }, [clock, end])

  return (
    <View style={StyleSheet.absoluteFill} pointerEvents="none">
      <Canvas style={[StyleSheet.absoluteFill, { width: side, height: side }]}>
        <Group transform={[{ scale: side / 1000 }]}>
          <Path path={stroke.d} end={progress} opacity={visible} style="stroke" strokeWidth={width}
            strokeCap="round" strokeJoin="round" color={theme.colors.ink} />
          <WatchPencil clock={clock} stroke={stroke} width={width} />
        </Group>
      </Canvas>
    </View>
  )
}
