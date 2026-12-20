import type { ReactNode } from 'react'
import { StyleSheet, View } from 'react-native'
import type { StyleProp, ViewStyle } from 'react-native'

import { Icon } from '../../ui/Icon'
import type { IconGlyph } from '../../ui/Icon'
import { PressTarget } from '../../ui/PressTarget'
import type { PressTargetProps } from '../../ui/PressTarget'
import { Text } from '../../ui/Text'
import { theme } from '../../ui/theme'

type Props = Pick<PressTargetProps, 'accessibilityHint' | 'checked' | 'disabled' | 'haptic' | 'selected'> & {
  /** The word under the icon. */
  label: string
  /** For screen readers when the word alone isn't enough. Starts with the word, so Voice Control finds it. */
  accessibilityLabel?: string
  glyph?: IconGlyph
  /** Drawn in place of an icon. */
  children?: ReactNode
  primary?: boolean
  /** How far the word grows with the system text size. It never widens the button, so no tool moves. */
  maxTextScale?: number
  onPress: () => void
  style?: StyleProp<ViewStyle>
}

/** A drawing tool: an icon over its word, in a rounded square so the word has the button's full width. */
export function ToolButton({ label, accessibilityLabel = label, glyph, children, primary, selected, maxTextScale = 1.3, style, ...target }: Props) {
  return (
    <PressTarget {...target} accessibilityLabel={accessibilityLabel} selected={selected}
      style={[styles.button, primary && styles.primary, selected && styles.selected, style]}>
      <View style={styles.picture}>{glyph ? <Icon glyph={glyph} /> : children}</View>
      <Text variant="small" numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.82} maxFontSizeMultiplier={maxTextScale}
        style={styles.word}>{label}</Text>
    </PressTarget>
  )
}

const styles = StyleSheet.create({
  button: {
    flexBasis: theme.target.child, flexGrow: 1, minWidth: theme.target.child, minHeight: theme.target.child,
    alignItems: 'center', justifyContent: 'center', paddingHorizontal: theme.space.xs, paddingVertical: theme.space.xs,
    backgroundColor: theme.colors.surface, borderRadius: theme.radius.tile,
  },
  primary: { backgroundColor: theme.colors.coral },
  selected: { backgroundColor: theme.pastels.peach },
  picture: { height: theme.icon.size, justifyContent: 'center' },
  word: { alignSelf: 'stretch', textAlign: 'center', fontFamily: theme.fontFamily[800] },
})
