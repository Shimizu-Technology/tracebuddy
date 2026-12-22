import { useEffect } from 'react'
import type { ReactNode } from 'react'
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

type SwimProps = { side: number; distance: number; entrance: boolean; greet: boolean; onRock: boolean }

export function SwimmingDrawing({ appearance, ...motion }: SwimProps & { appearance: ReefAppearance }) {
  return <SwimmingArtwork {...motion}><ReefArtwork appearance={appearance} side={motion.side} /></SwimmingArtwork>
}

export function SwimmingArtwork({ children, side, distance, entrance, greet, onRock, wobble = false }: SwimProps & {
  children: ReactNode; wobble?: boolean
}) {
  const reduceMotion = useReduceMotion(true)
  const x = useSharedValue(0)
  const bubble = useSharedValue(0)

  useEffect(() => {
    if (reduceMotion) return
    bubble.set(entrance ? 1 : 0)
    if (entrance) {
      bubble.set(withDelay(360, withTiming(0, { duration: 520, reduceMotion: ReduceMotion.System })))
    }
    return () => cancelAnimation(bubble)
  }, [bubble, entrance, reduceMotion])

  useEffect(() => {
    if (reduceMotion) {
      x.set(0)
    } else if (greet || (onRock && !wobble)) {
      if (onRock && entrance) x.set(-1)
      x.set(withTiming(greet ? 1 : 0, {
        duration: 740, easing: Easing.inOut(Easing.sin), reduceMotion: ReduceMotion.System,
      }))
    } else {
      if (entrance) x.set(-0.35)
      x.set(withRepeat(withTiming(0.25, {
        duration: 2350, easing: Easing.inOut(Easing.sin), reduceMotion: ReduceMotion.System,
      }), -1, true, undefined, ReduceMotion.System))
    }
    return () => cancelAnimation(x)
  }, [entrance, greet, onRock, reduceMotion, wobble, x])

  const swimming = useAnimatedStyle(() => ({
    transform: [
      { translateX: onRock ? (greet || wobble ? -x.get() * distance : 0) : x.get() * distance },
      { translateY: onRock && !greet && !wobble ? x.get() * distance : x.get() * -distance * 0.12 },
      { rotate: wobble ? `${x.get() * 12}deg` : '0deg' },
    ],
  }), [distance, greet, onRock, wobble])
  const bubbleStyle = useAnimatedStyle(() => ({ opacity: bubble.get() }))

  if (reduceMotion) return children
  return (
    <Animated.View style={swimming}>
      <View pointerEvents="none" style={{ width: side, height: side }}>
        <Animated.View style={[styles.bubble, bubbleStyle]} />
        {children}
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
