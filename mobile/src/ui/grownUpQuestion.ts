import { Alert, Platform } from 'react-native'

/** How long a grown-up gate is held before its question. */
export const grownUpHoldMs = 2000

/**
 * The grown-up question every parent gate asks after its hold: Open grown-up settings (HoldButton's `parentGate`) and the 1.x
 * screen's Clear local work (#248, round 10), so both clears pass the same check. Only the right answer goes on. `onClose`
 * runs whichever answer is chosen.
 */
export function askGrownUp(onConfirm: () => void, onClose: () => void = () => undefined) {
  // React Native Web's Alert does nothing, so use the browser's confirm there.
  if (Platform.OS === 'web') {
    const confirm = (globalThis as { confirm?: (message: string) => boolean }).confirm
    const ok = confirm?.('Grown-ups only. Continue?') === true
    onClose()
    if (ok) onConfirm()
    return
  }
  Alert.alert('Grown-ups only', 'What is 4 + 5?', [
    { text: '7', onPress: onClose },
    { text: '9', onPress: () => {
      onClose()
      onConfirm()
    } },
    { text: '11', onPress: onClose },
  ], { cancelable: false })
}

/** What a tap on a grown-up hold says: a tap never confirms, so a child can't clear work with two taps. */
export function explainGrownUpHold(label: string) {
  Alert.alert('Grown-ups only', `Touch and hold ${label} to continue.`)
}
