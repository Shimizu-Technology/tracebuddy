import { useRef } from 'react'
import { Pressable, StyleSheet, View } from 'react-native'
import Animated, { cancelAnimation, Easing, ReduceMotion, useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated'

import { Icon } from '../../ui/Icon'
import type { IconGlyph } from '../../ui/Icon'
import { Text } from '../../ui/Text'
import { theme } from '../../ui/theme'
import { useReduceMotion } from '../../ui/useReduceMotion'
import { paperHoldMs } from './paperReviewModel'
import type { PaperGesture } from './paperReviewModel'

const paperHoldHint = 'Grown-ups: touch and hold. With VoiceOver, double-tap.'

/**
 * A grown-up's deliberate hold for the paper review. It reports what happened, measured here (a tap, a hold and how
 * long, or the accessible activation that VoiceOver's double-tap, its actions rotor, Switch Control and keyboards use) and
 * the flow decides: a tap never counts, and the accessible activation opens the grown-up question rather than
 * approving anything by itself.
 */
export function PaperHold({ label, glyph, disabled, onGesture }: {
  label: string
  glyph: IconGlyph
  disabled?: boolean
  onGesture: (gesture: PaperGesture) => void
}) {
  const progress = useSharedValue(0)
  const reduceMotion = useReduceMotion()
  const fill = useAnimatedStyle(() => ({ width: `${progress.get() * 100}%` }))
  const pressedAt = useRef<number | null>(null)

  return (
    <Pressable
      accessibilityRole="button" accessibilityLabel={label} accessibilityHint={paperHoldHint}
      accessibilityState={{ disabled: Boolean(disabled) }}
      accessibilityActions={disabled ? [] : [{ name: 'activate', label }]}
      onAccessibilityAction={({ nativeEvent }) => { if (!disabled && nativeEvent.actionName === 'activate') onGesture({ kind: 'accessibility' }) }}
      // VoiceOver's double-tap (accessibilityActivate) comes here on iOS, not to onPress or the rotor action.
      onAccessibilityTap={() => { if (!disabled) onGesture({ kind: 'accessibility' }) }}
      disabled={disabled} delayLongPress={paperHoldMs}
      onPressIn={() => {
        pressedAt.current = Date.now()
        if (!reduceMotion) progress.set(withTiming(1, { duration: paperHoldMs, easing: Easing.linear, reduceMotion: ReduceMotion.Never }))
      }}
      onPressOut={() => {
        cancelAnimation(progress)
        progress.set(0)
      }}
      onLongPress={() => {
        const at = pressedAt.current
        pressedAt.current = null
        if (!disabled && at !== null) onGesture({ kind: 'hold', heldMs: Date.now() - at })
      }}
      onPress={() => {
        pressedAt.current = null
        if (!disabled) onGesture({ kind: 'tap' })
      }}
      style={({ pressed }) => [styles.button, pressed && styles.pressed, disabled && styles.disabled]}
    >
      {({ pressed }) => (
        <>
          <Animated.View pointerEvents="none" style={[styles.progress, fill]} />
          <Icon glyph={glyph} />
          <View style={styles.text}>
            <Text variant="body" style={styles.label}>{label}</Text>
            <Text variant="label" tone="muted">{reduceMotion && pressed ? 'Keep holding…' : 'Grown-ups: touch and hold'}</Text>
          </View>
        </>
      )}
    </Pressable>
  )
}

const styles = StyleSheet.create({
  button: {
    minHeight: theme.target.child, minWidth: theme.target.child, paddingHorizontal: theme.space.lg, paddingVertical: theme.space.sm,
    borderRadius: theme.radius.tile, overflow: 'hidden', backgroundColor: theme.pastels.butter,
    flexDirection: 'row', alignItems: 'center', gap: theme.space.md,
  },
  pressed: { backgroundColor: theme.pastels.peach },
  label: { fontFamily: theme.fontFamily[800] },
  progress: { position: 'absolute', top: 0, bottom: 0, left: 0, backgroundColor: theme.pastels.rose },
  text: { flex: 1 },
  disabled: { opacity: theme.opacity.disabled },
})
