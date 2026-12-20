import { useEffect } from 'react'
import { StyleSheet, View } from 'react-native'
import Animated, {
  cancelAnimation, Easing, ReduceMotion, useAnimatedStyle, useSharedValue, withDelay, withRepeat, withTiming,
} from 'react-native-reanimated'

import { theme } from '../../ui/theme'
import { useReduceMotion } from '../../ui/useReduceMotion'
import { DrawingDocument } from '../draw/DrawingDocument'
import type { ReefAppearance } from './reefModel'

export function ReefArtwork({ appearance, side }: { appearance: ReefAppearance; side: number }) {
  return <DrawingDocument side={side} session={appearance.document} guideSvg={appearance.guideSvg} transparent />
}

export function SwimmingDrawing({ appearance, side, distance }: { appearance: ReefAppearance; side: number; distance: number }) {
  const reduceMotion = useReduceMotion(true)
  const x = useSharedValue(0)
  const bubble = useSharedValue(0)

  useEffect(() => {
    if (reduceMotion) {
      x.set(0)
      bubble.set(0)
      return
    }
    x.set(-1)
    bubble.set(1)
    x.set(withRepeat(withTiming(1, {
      duration: 4700, easing: Easing.inOut(Easing.sin), reduceMotion: ReduceMotion.System,
    }), -1, true, undefined, ReduceMotion.System))
    bubble.set(withDelay(360, withTiming(0, { duration: 520, reduceMotion: ReduceMotion.System })))
    return () => {
      cancelAnimation(x)
      cancelAnimation(bubble)
    }
  }, [bubble, reduceMotion, x])

  const swimming = useAnimatedStyle(() => ({
    transform: [{ translateX: x.get() * distance }, { translateY: x.get() * -distance * 0.12 }],
  }))
  const bubbleStyle = useAnimatedStyle(() => ({ opacity: bubble.get() }))

  if (reduceMotion) return <ReefArtwork appearance={appearance} side={side} />
  return (
    <Animated.View style={swimming}>
      <View pointerEvents="none" style={{ width: side, height: side }}>
        <Animated.View style={[styles.bubble, bubbleStyle]} />
        <ReefArtwork appearance={appearance} side={side} />
      </View>
    </Animated.View>
  )
}

const styles = StyleSheet.create({
  bubble: {
    ...StyleSheet.absoluteFill,
    backgroundColor: '#FFFFFF44',
    borderColor: theme.colors.surface,
    borderWidth: 2,
    borderRadius: theme.radius.full,
  },
})
