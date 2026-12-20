import { StyleSheet } from 'react-native'

import { PressTarget } from './PressTarget'
import { StableLabel } from './StableLabel'
import type { PressTargetProps } from './PressTarget'
import { Text } from './Text'
import { theme } from './theme'

const fills = {
  primary: theme.colors.coral,
  secondary: theme.pastels.peach,
  quiet: undefined,
}

type Props = Omit<PressTargetProps, 'children'> & {
  label: string
  /** The longest label this button switches to, so changing the words never resizes it. */
  reserveLabel?: string
  variant?: keyof typeof fills
  target?: 'child' | 'adult'
}

export function Button({ label, reserveLabel, variant = 'primary', target = 'child', style, ...props }: Props) {
  return (
    <PressTarget
      accessibilityLabel={reserveLabel ? label : undefined}
      {...props}
      style={[styles.button, style, {
        backgroundColor: fills[variant],
        minHeight: theme.target[target],
        minWidth: theme.target[target],
      }]}
    >
      {reserveLabel
        ? <StableLabel label={label} reserve={reserveLabel} />
        : <Text variant="body" style={styles.label}>{label}</Text>}
    </PressTarget>
  )
}

const styles = StyleSheet.create({
  button: {
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 1,
    paddingHorizontal: theme.space.xl,
    paddingVertical: theme.space.md,
    borderRadius: theme.radius.full,
  },
  label: { textAlign: 'center' },
})
