import { useEffect } from 'react'
import { AccessibilityInfo, StyleSheet, View } from 'react-native'
import type { StyleProp, ViewStyle } from 'react-native'

import { Icon } from '../../ui/Icon'
import { CaretLeftIcon, CopyIcon, FloppyDiskIcon } from '../../ui/icons'
import { PressTarget } from '../../ui/PressTarget'
import { Text } from '../../ui/Text'
import { theme } from '../../ui/theme'
import { saveActionText } from './saveFeedback'
import type { SaveActionKind } from './saveFeedback'

/**
 * Floats at the top of the canvas area where `saveActionPlacement` puts it, clear of Zoom out, so the canvas and
 * tools never move. Icon plus words, so a child or caregiver can read what went wrong and what to press.
 * A warm outline rather than the coral fill, which stays Done's.
 */
export function SaveRetryButton({ kind, onPress, disabled, compact, maxWidth, style }: {
  kind: SaveActionKind; onPress: () => void; disabled: boolean; compact: boolean; maxWidth: number; style: StyleProp<ViewStyle>
}) {
  const { status, action, hint, shortStatus, shortAction } = saveActionText[kind]
  const fit = compact ? { numberOfLines: 1, adjustsFontSizeToFit: true } : {}
  useEffect(() => {
    AccessibilityInfo.announceForAccessibility(`${status}. ${hint} Use ${action}.`)
  }, [action, hint, status])
  return (
    <PressTarget accessibilityLabel={action} accessibilityHint={`${status}. ${hint}`} haptic onPress={onPress} disabled={disabled}
      style={[styles.button, compact && styles.compact, { maxWidth }, style]}>
      <Icon glyph={kind === 'copy' ? CopyIcon : kind === 'deleted' ? CaretLeftIcon : FloppyDiskIcon} />
      <View style={styles.words}>
        <Text variant="small" maxFontSizeMultiplier={1.6} {...fit}>{compact ? shortStatus : status}</Text>
        <Text variant="label" maxFontSizeMultiplier={1.6} style={styles.action} {...fit}>{compact ? shortAction : action}</Text>
      </View>
    </PressTarget>
  )
}

const styles = StyleSheet.create({
  button: {
    minHeight: theme.target.child, flexDirection: 'row', alignItems: 'center', gap: theme.space.sm,
    paddingVertical: theme.space.xs, paddingLeft: theme.space.md, paddingRight: theme.space.lg,
    backgroundColor: theme.pastels.butter, borderColor: theme.colors.ink, borderWidth: theme.border.emphasis,
    borderRadius: theme.radius.tile,
  },
  compact: {
    height: theme.target.child, gap: theme.space.xs, paddingVertical: 0,
    paddingLeft: theme.space.sm, paddingRight: theme.space.sm,
  },
  words: { flexShrink: 1 },
  action: { fontFamily: theme.fontFamily[800] },
})
