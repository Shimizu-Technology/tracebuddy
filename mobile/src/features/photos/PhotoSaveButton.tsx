import { StyleSheet } from 'react-native'
import type { StyleProp, ViewStyle } from 'react-native'

import { CanvasButton } from '../../ui/CanvasButton'
import { DownloadSimpleIcon } from '../../ui/icons'
import { Text } from '../../ui/Text'
import { photoSaveHoldProps } from './usePhotoSave'

/** Save to Photos in the 2.0 screens: same icon, label and place as before, but it needs a hold. */
export function PhotoSaveButton({ start, busy, disabled, primary, style }: {
  start: () => void
  busy: boolean
  disabled?: boolean
  primary?: boolean
  style?: StyleProp<ViewStyle>
}) {
  const { onPress, ...hold } = photoSaveHoldProps(start)
  return (
    <CanvasButton glyph={DownloadSimpleIcon} label={busy ? 'Saving…' : 'Save to Photos'} showLabel primary={primary}
      disabled={disabled || busy} onPress={onPress} hold={hold} style={style}>
      <Text variant="small" tone={primary ? 'ink' : 'muted'} style={styles.hint}>Hold to save</Text>
    </CanvasButton>
  )
}

const styles = StyleSheet.create({
  hint: { flexShrink: 1 },
})
