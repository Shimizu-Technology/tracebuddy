import type { ReactNode, Ref } from 'react'
import type { PressableProps, StyleProp, View, ViewStyle } from 'react-native'
import { Pressable } from 'react-native'
import * as Haptics from 'expo-haptics'
import Animated, { ReduceMotion, useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated'

import { theme } from './theme'
import { useReduceMotion } from './useReduceMotion'

export type PressTargetProps = Pick<PressableProps, 'accessibilityLabel' | 'accessibilityHint' | 'disabled' | 'onPress' | 'onLongPress' | 'delayLongPress' | 'onAccessibilityAction' | 'onAccessibilityTap' | 'accessibilityActions' | 'testID'> & {
  children: ReactNode
  haptic?: boolean
  selected?: boolean
  /** Makes the target a switch that screen readers announce as on or off. */
  checked?: boolean
  style?: StyleProp<ViewStyle>
  /** For returning focus to this target (React 19 passes ref as a prop). */
  ref?: Ref<View>
}

const AnimatedPressable = Animated.createAnimatedComponent(Pressable)

export function PressTarget({ disabled, haptic, onPress, selected, checked, style, ...props }: PressTargetProps) {
  const reduceMotion = useReduceMotion()
  const scale = useSharedValue(1)
  const animatedStyle = useAnimatedStyle(() => ({ transform: [{ scale: scale.get() }] }))

  function setPressed(pressed: boolean) {
    if (reduceMotion) return
    scale.set(withTiming(pressed ? theme.motion.press.scale : 1, {
      duration: theme.motion.press.duration,
      reduceMotion: ReduceMotion.System,
    }))
  }

  const isDisabled = disabled || !onPress
  return (
    <AnimatedPressable
      {...props}
      accessibilityRole={checked === undefined ? 'button' : 'switch'}
      accessibilityState={{ disabled: isDisabled, selected, checked }}
      disabled={isDisabled}
      onPress={(event) => {
        if (haptic) void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => undefined)
        onPress?.(event)
      }}
      onPressIn={() => setPressed(true)}
      onPressOut={() => setPressed(false)}
      style={[style, animatedStyle, isDisabled && { opacity: theme.opacity.disabled }]}
    />
  )
}
