import { StyleSheet, View } from 'react-native'
import type { StyleProp, TextStyle } from 'react-native'

import { Text } from './Text'
import type { TextVariant } from './theme'

type Props = {
  label: string
  /** The longest label this place ever shows (say "Trying again" for "Try again"). It sets the size. */
  reserve: string
  variant?: TextVariant
  style?: StyleProp<TextStyle>
}

// Swaps between short status words without moving or resizing the button around them: the box is always
// sized by `reserve`, and the current label is drawn centered on top. Screen readers use the parent's label.
export function StableLabel({ label, reserve, variant = 'body', style }: Props) {
  const same = label === reserve
  return (
    <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      <Text variant={variant} style={[styles.center, style, !same && styles.hidden]}>{reserve}</Text>
      {!same && (
        <View style={styles.overlay}>
          <Text variant={variant} style={[styles.center, style]}>{label}</Text>
        </View>
      )}
    </View>
  )
}

const styles = StyleSheet.create({
  center: { textAlign: 'center' },
  hidden: { opacity: 0 },
  overlay: { ...StyleSheet.absoluteFillObject, justifyContent: 'center' },
})
