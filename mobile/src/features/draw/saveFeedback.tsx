import { useEffect } from 'react'
import { AccessibilityInfo, Alert } from 'react-native'
import type { StyleProp, ViewStyle } from 'react-native'

import { CanvasButton } from '../../ui/CanvasButton'
import { FloppyDiskIcon } from '../../ui/icons'
import type { SaveOutcome } from './useDrawSession'

// One save-failure language for the drawing editor and the lesson: the marks stay on screen, and one action saves
// them again. A failed Start over is a different message with no Try again, so a save retry never repeats it.

const stillHere = 'Your drawing is still here.'

/** Floats over the picture's top corner (Zoom out takes the other one), so the canvas and tools never move. */
export function SaveRetryButton({ onPress, disabled, style }: { onPress: () => void; disabled: boolean; style: StyleProp<ViewStyle> }) {
  useEffect(() => {
    AccessibilityInfo.announceForAccessibility(`Couldn’t save yet. ${stillHere} Use Save again.`)
  }, [])
  return <CanvasButton glyph={FloppyDiskIcon} label="Save again" primary haptic onPress={onPress} disabled={disabled} style={style} />
}

/** Done, Back or Next could not save. Try again repeats that same action once. */
export function alertSaveFailure(again?: () => void) {
  Alert.alert('Couldn’t save yet', `${stillHere} Try again in a moment.`, [
    { text: 'Keep drawing', style: 'cancel' },
    ...again ? [{ text: 'Try again', onPress: again }] : [],
  ])
}

export function alertStartOverFailure() {
  Alert.alert('Couldn’t start over', stillHere)
}

export function announceSaveRetry(outcome: SaveOutcome) {
  AccessibilityInfo.announceForAccessibility(outcome === 'saved' ? 'Drawing saved' : `Still couldn’t save. ${stillHere}`)
}
