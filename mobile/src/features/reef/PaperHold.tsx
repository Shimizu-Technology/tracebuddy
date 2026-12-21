import { useLayoutEffect, useRef } from 'react'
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
 *
 * A hold counts only if nothing interrupted it: if the button is disabled, or `session` changes (the screen's sign
 * that what the hold is for changed), while a finger is down, that press is over. Only a fresh press can count, and
 * the hold reports the session it began under.
 */
export function PaperHold({ label, glyph, disabled, session, onGesture }: {
  label: string
  glyph: IconGlyph
  disabled?: boolean
  session?: number
  onGesture: (gesture: PaperGesture) => void
}) {
  const progress = useSharedValue(0)
  const reduceMotion = useReduceMotion()
  const fill = useAnimatedStyle(() => ({ width: `${progress.get() * 100}%` }))
  const pressed = useRef<{ at: number; session?: number } | null>(null)
  // What the button is now, for a long-press callback created by an earlier render. A layout effect, so it is current
  // before any touch can reach a render: a press that starts on the render where the button wakes belongs to the new
  // session, and nothing later ends it (#203).
  const now = useRef({ disabled, session })
  useLayoutEffect(() => {
    const before = now.current
    now.current = { disabled, session }
    if (!disabled && session === before.session) return
    // Disabled, or for something new: a press under way is over.
    pressed.current = null
    cancelAnimation(progress)
    progress.set(0)
  }, [disabled, session, progress])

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
        pressed.current = { at: Date.now(), session: now.current.session }
        if (!reduceMotion) progress.set(withTiming(1, { duration: paperHoldMs, easing: Easing.linear, reduceMotion: ReduceMotion.Never }))
      }}
      onPressOut={() => {
        cancelAnimation(progress)
        progress.set(0)
      }}
      onLongPress={() => {
        const press = pressed.current
        pressed.current = null
        // A change of session or a moment disabled has already cleared `pressed`, so the press is in the current session.
        if (!press || now.current.disabled) return
        onGesture(press.session === undefined ? { kind: 'hold', heldMs: Date.now() - press.at } : { kind: 'hold', heldMs: Date.now() - press.at, session: press.session })
      }}
      onPress={() => {
        pressed.current = null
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
