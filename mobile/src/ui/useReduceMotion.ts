import { useEffect, useState } from 'react'
import { AccessibilityInfo } from 'react-native'

let latestReduceMotion: boolean | undefined

/** Reads the current system Reduce Motion setting and updates the cached value for upcoming mounts. */
export async function readReduceMotion(): Promise<boolean | undefined> {
  try {
    const enabled = await AccessibilityInfo.isReduceMotionEnabled()
    latestReduceMotion = enabled
    return enabled
  } catch {
    return undefined
  }
}

// Follows the system Reduce Motion setting while the app runs. Reanimated's useReducedMotion is read once at launch.
export function useReduceMotion(initial = false) {
  const [reduceMotion, setReduceMotion] = useState(() => latestReduceMotion ?? initial)
  useEffect(() => {
    let active = true
    const update = (enabled: boolean) => {
      latestReduceMotion = enabled
      if (active) setReduceMotion(enabled)
    }
    void AccessibilityInfo.isReduceMotionEnabled().then(update).catch(() => undefined)
    const subscription = AccessibilityInfo.addEventListener('reduceMotionChanged', update)
    return () => {
      active = false
      subscription.remove()
    }
  }, [])
  return reduceMotion
}
