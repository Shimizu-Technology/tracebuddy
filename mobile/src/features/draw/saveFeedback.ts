import { AccessibilityInfo, Alert } from 'react-native'

import { checkSpace } from '../../data/libraryRecoveryText'
import type { SaveOutcome } from './useDrawSession'

// One save-failure language for the drawing editor and the lesson: the marks stay on screen, and one action saves
// them again. A failed Start over is a different message with no Try again, so a save retry never repeats it.
// A drawing changed elsewhere offers a copy instead, so a retry never writes over the newer drawing.

export const stillHere = 'Your drawing is still here.'

export type SaveActionKind = 'retry' | 'copy' | 'deleted'

/** The words on the button over the picture, and what VoiceOver says. */
export const saveActionText: Record<SaveActionKind, { status: string; action: string; hint: string; shortStatus: string; shortAction: string }> = {
  retry: { shortStatus: 'Not saved', shortAction: 'Retry', status: 'Not saved yet', action: 'Save again', hint: stillHere },
  copy: { shortStatus: 'Changed', shortAction: 'Copy', status: 'Changed somewhere else', action: 'Save a copy', hint: 'Your marks are still here. A copy keeps them without changing the other drawing.' },
  deleted: { shortStatus: 'Deleted', shortAction: 'Back', status: 'This drawing was deleted', action: 'Go back', hint: 'New marks can’t be kept here.' },
}

/** Done, Back or Next could not save. Try again repeats that same action once. */
export function alertSaveFailure(again?: () => void) {
  Alert.alert('Couldn’t save yet', `${stillHere} ${checkSpace}.`, [
    { text: 'Keep drawing', style: 'cancel' },
    ...again ? [{ text: 'Try again', onPress: again }] : [],
  ])
}

/** A restore or another screen replaced this drawing. Saving here would write over it, so offer a copy instead. */
export function alertChangedElsewhere(saveCopy: () => void) {
  Alert.alert('This drawing changed somewhere else', saveActionText.copy.hint, [
    { text: 'Keep drawing', style: 'cancel' },
    { text: 'Save a copy', onPress: saveCopy },
  ])
}

/** Draw again in a lesson. Start over says what went wrong in its own sheet. */
export function alertStartOverFailure(retryable = false) {
  Alert.alert('Couldn’t start over', retryable ? `${stillHere} Try again.` : `${stillHere} ${checkSpace}.`)
}

/**
 * After Save again or Save a copy, once per press. A failed Save again keeps its button on the picture, so it is only
 * announced. A failed copy gets one visible alert whose Try again repeats that same copy, and no announcement on top.
 */
export function reportSaveRetry(outcome: SaveOutcome, copied: boolean, again: () => void) {
  if (outcome === 'failed' && copied) {
    Alert.alert('Couldn’t save a copy yet', `${stillHere} ${checkSpace}.`, [
      { text: 'Keep drawing', style: 'cancel' },
      { text: 'Try again', onPress: again },
    ])
    return
  }
  announceSaveRetry(outcome, copied)
}

/** After Save again or Save a copy. Deleted closes the screen and changed opens its own alert, so neither speaks here. */
export function announceSaveRetry(outcome: SaveOutcome, copied = false) {
  if (outcome === 'saved') AccessibilityInfo.announceForAccessibility(copied ? 'Saved as a new drawing' : 'Drawing saved')
  else if (outcome === 'failed') AccessibilityInfo.announceForAccessibility(`Still couldn’t save. ${stillHere}`)
}
