import { useEffect } from 'react'
import { AccessibilityInfo } from 'react-native'
import type { StyleProp, ViewStyle } from 'react-native'

import { CanvasButton } from '../../ui/CanvasButton'
import { FloppyDiskIcon } from '../../ui/icons'
import { stillHere } from './saveFeedback'

/** Floats over the picture's top corner (Zoom out takes the other one), so the canvas and tools never move. */
export function SaveRetryButton({ onPress, disabled, style }: { onPress: () => void; disabled: boolean; style: StyleProp<ViewStyle> }) {
  useEffect(() => {
    AccessibilityInfo.announceForAccessibility(`Couldn’t save yet. ${stillHere} Use Save again.`)
  }, [])
  return <CanvasButton glyph={FloppyDiskIcon} label="Save again" primary haptic onPress={onPress} disabled={disabled} style={style} />
}
