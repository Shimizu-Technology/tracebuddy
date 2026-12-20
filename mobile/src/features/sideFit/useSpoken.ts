import { useEffect, useState } from 'react'
import { AccessibilityInfo } from 'react-native'

/** Speaks a step or a message once when it appears; a live region does nothing on iOS. */
export function useSpoken(text: string | null) {
  useEffect(() => { if (text) AccessibilityInfo.announceForAccessibility(text) }, [text])
}

export function useScreenReader() {
  const [on, setOn] = useState(false)
  useEffect(() => {
    let active = true
    void AccessibilityInfo.isScreenReaderEnabled().then((enabled) => { if (active) setOn(enabled) }).catch(() => undefined)
    const subscription = AccessibilityInfo.addEventListener('screenReaderChanged', setOn)
    return () => {
      active = false
      subscription.remove()
    }
  }, [])
  return on
}
