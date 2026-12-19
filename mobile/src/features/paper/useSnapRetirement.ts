import { useEffect, useRef } from 'react'
import { AppState } from 'react-native'
import { useNavigation } from 'expo-router'

/**
 * Ends Snap's capture in flight and its unkept review whenever the picture in front stops being this screen's
 * live camera: the app goes inactive (Control Center, the lock screen, the background), another screen covers
 * On paper (its own More sheet doesn't), or the camera is lost. Closing the screen is handled by the shots
 * ledger itself. Readiness alone isn't enough: the Simulator's stand-in stays "ready" through all of these.
 */
export function useSnapRetirement(retire: () => void, cameraLost: boolean) {
  const navigation = useNavigation()
  const latest = useRef(retire)
  useEffect(() => { latest.current = retire }, [retire])

  useEffect(() => {
    const app = AppState.addEventListener('change', (state) => { if (state !== 'active') latest.current() })
    const blur = navigation.addListener('blur', () => {
      const state = navigation.getState()
      if (state?.routes[state.index]?.name !== 'more') latest.current()
    })
    return () => {
      app.remove()
      blur()
    }
  }, [navigation])

  useEffect(() => { if (cameraLost) latest.current() }, [cameraLost])
}
