import type { Ref } from 'react'
import type { StyleProp, View, ViewStyle } from 'react-native'

import { CanvasButton } from '../../ui/CanvasButton'
import { DownloadSimpleIcon } from '../../ui/icons'
import { photoSaveHoldWhen } from './usePhotoSave'
import type { photoSaveHoldProps } from './usePhotoSave'

/**
 * Save to Photos in the 2.0 screens: same icon, label and place as before, but it needs a hold. The label and its
 * “Hold to save” line stack as on HoldButton; the line keeps its space but hides while busy. Disabled or busy, it offers no press, hold
 * or accessible activate action at all.
 */
export function PhotoSaveButton({ hold: holdProps, busy, disabled, primary, style, ref }: {
  hold: ReturnType<typeof photoSaveHoldProps>
  busy: boolean
  disabled?: boolean
  primary?: boolean
  style?: StyleProp<ViewStyle>
  /** Focus returns here when the grown-up decision closes. */
  ref?: Ref<View>
}) {
  const unavailable = !!disabled || busy
  const { onPress, ...hold } = photoSaveHoldWhen(holdProps, !unavailable)
  return (
    <CanvasButton ref={ref} glyph={DownloadSimpleIcon} label={busy ? 'Saving…' : 'Save to Photos'} showLabel primary={primary}
      subLabel="Hold to save" subLabelHidden={busy} disabled={unavailable} onPress={onPress} hold={hold} style={style} />
  )
}
