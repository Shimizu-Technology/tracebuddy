import { useEffect } from 'react'
import { AccessibilityInfo, StyleSheet, View } from 'react-native'
import type { StyleProp, ViewStyle } from 'react-native'

import { Icon } from '../../ui/Icon'
import { CaretLeftIcon, CopyIcon, FloppyDiskIcon } from '../../ui/icons'
import { PressTarget } from '../../ui/PressTarget'
import { Text } from '../../ui/Text'
import { theme } from '../../ui/theme'
import { saveActionSpacing } from './canvasFeedback'
import { saveActionText } from './saveFeedback'
import type { SaveActionKind } from './saveFeedback'

/**
 * Floats inside the canvas area where `saveActionPlacement` puts it, clear of Zoom out, so the canvas and tools never
 * move. Icon plus words, so a child or caregiver can read what went wrong and what to press.
 * A warm outline rather than the coral fill, which stays Done's.
 */
export function SaveRetryButton({ kind, onPress, disabled, compact, maxWidth, maxTextScale, style }: {
  kind: SaveActionKind; onPress: () => void; disabled: boolean; compact: boolean; maxWidth: number; maxTextScale: number; style: StyleProp<ViewStyle>
}) {
  const { status, action, hint, shortStatus, shortAction } = saveActionText[kind]
  useEffect(() => {
    AccessibilityInfo.announceForAccessibility(`${status}. ${hint} Use ${action}.`)
  }, [action, hint, status])
  return (
    <PressTarget accessibilityLabel={action} accessibilityHint={`${status}. ${hint}`} haptic onPress={onPress} disabled={disabled}
      style={[styles.button, compact && styles.compact, { maxWidth }, style]}>
      <Icon glyph={kind === 'copy' ? CopyIcon : kind === 'deleted' ? CaretLeftIcon : FloppyDiskIcon} />
      <View style={styles.words}>
        <Text variant="small" maxFontSizeMultiplier={maxTextScale}>{compact ? shortStatus : status}</Text>
        <Text variant="label" maxFontSizeMultiplier={maxTextScale} style={styles.action}>{compact ? shortAction : action}</Text>
      </View>
    </PressTarget>
  )
}

const styles = StyleSheet.create({
  button: {
    minHeight: theme.target.child, flexDirection: 'row', alignItems: 'center', gap: saveActionSpacing.regular.gap,
    paddingVertical: saveActionSpacing.vertical, paddingLeft: saveActionSpacing.regular.left, paddingRight: saveActionSpacing.regular.right,
    backgroundColor: theme.pastels.butter, borderColor: theme.colors.ink, borderWidth: theme.border.emphasis,
    borderRadius: theme.radius.tile,
  },
  compact: { gap: saveActionSpacing.compact.gap, paddingLeft: saveActionSpacing.compact.left, paddingRight: saveActionSpacing.compact.right },
  words: { flexShrink: 1 },
  action: { fontFamily: theme.fontFamily[800] },
})
