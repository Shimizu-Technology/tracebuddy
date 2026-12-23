import type { ReactNode, Ref } from 'react'
import { StyleSheet, View } from 'react-native'
import type { StyleProp, ViewStyle } from 'react-native'

import { Icon } from './Icon'
import type { IconGlyph } from './Icon'
import { PressTarget } from './PressTarget'
import type { PressTargetProps } from './PressTarget'
import { Text } from './Text'
import { theme } from './theme'

type Props = {
  glyph: IconGlyph
  label: string
  accessibilityHint?: string
  onPress: () => void
  selected?: boolean
  disabled?: boolean
  primary?: boolean
  showLabel?: boolean
  haptic?: boolean
  children?: ReactNode
  style?: StyleProp<ViewStyle>
  /** Press props for a deliberate hold (see photoSaveHoldProps). */
  hold?: Pick<PressTargetProps, 'onLongPress' | 'delayLongPress' | 'accessibilityHint' | 'accessibilityActions' | 'onAccessibilityAction' | 'onAccessibilityTap'>
  /** A short second line under the label, stacked as on HoldButton (for example “Hold to save”). */
  subLabel?: string
  /** Keeps the second line's space but hides it (for example while busy), so the label doesn't jump. */
  subLabelHidden?: boolean
  ref?: Ref<View>
}

export function CanvasButton({ glyph, label, accessibilityHint, onPress, selected, disabled, primary, showLabel, haptic, children, style, hold, subLabel, subLabelHidden, ref }: Props) {
  return (
    <PressTarget
      {...hold}
      ref={ref}
      onPress={onPress}
      accessibilityLabel={label}
      accessibilityHint={accessibilityHint ?? hold?.accessibilityHint}
      selected={selected}
      disabled={disabled}
      haptic={haptic}
      style={[styles.button, primary && styles.primary, selected && styles.selected, showLabel && styles.label, style]}
    >
      <Icon glyph={glyph} />
      {showLabel && (subLabel ? <View style={styles.stack}>
        <Text variant="body" style={styles.text}>{label}</Text>
        <Text variant="small" tone={primary ? 'ink' : 'muted'} style={[styles.sub, subLabelHidden && styles.hidden]}
          accessibilityElementsHidden={subLabelHidden} importantForAccessibility={subLabelHidden ? 'no-hide-descendants' : 'auto'}>{subLabel}</Text>
      </View> : <Text variant="body" style={styles.text}>{label}</Text>)}
      {children}
    </PressTarget>
  )
}

const styles = StyleSheet.create({
  button: {
    minWidth: theme.target.child, minHeight: theme.target.child,
    alignItems: 'center', justifyContent: 'center', flexDirection: 'row', gap: theme.space.sm,
    backgroundColor: theme.colors.surface, borderRadius: theme.radius.full,
  },
  label: { paddingVertical: theme.space.sm, paddingHorizontal: theme.space.lg, flexShrink: 1 },
  primary: { backgroundColor: theme.colors.coral },
  selected: { backgroundColor: theme.pastels.peach },
  text: { fontFamily: theme.fontFamily[800], flexShrink: 1, textAlign: 'center' },
  stack: { flexShrink: 1, alignItems: 'center' },
  sub: { flexShrink: 1, textAlign: 'center' },
  hidden: { opacity: 0 },
})
