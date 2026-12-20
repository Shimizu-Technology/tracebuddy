import { useEffect, useState, useSyncExternalStore } from 'react'
import { Alert, Platform, StyleSheet, useWindowDimensions } from 'react-native'
import { Nunito_600SemiBold } from '@expo-google-fonts/nunito/600SemiBold'
import { Nunito_700Bold } from '@expo-google-fonts/nunito/700Bold'
import { Nunito_800ExtraBold } from '@expo-google-fonts/nunito/800ExtraBold'
import { useFonts } from 'expo-font'
import { SplashScreen, Stack } from 'expo-router'
import { GestureHandlerRootView } from 'react-native-gesture-handler'
import { SafeAreaProvider } from 'react-native-safe-area-context'

import { devKitEnabled, reefEnabled, reefPaperEnabled, traceBuddy2Enabled } from '../src/devKit'
import { localClearState, runLocalClear, subscribeLocalClear } from '../src/data/localClear'
import { repairFilesLeftMessage } from '../src/data/legacyClearSession'
import { DrawMoreProvider } from '../src/features/draw/DrawMoreProvider'
import { LocalClearRecovery } from '../src/features/home/ClearLocalWork'
import { smallSheetOptions } from '../src/ui/Sheet'
import { theme } from '../src/ui/theme'
import { useReduceMotion } from '../src/ui/useReduceMotion'

void SplashScreen.preventAutoHideAsync().catch(() => undefined)

const fontTimeoutMs = 2500
const fonts = {
  [theme.fontFamily[600]]: Nunito_600SemiBold,
  [theme.fontFamily[700]]: Nunito_700Bold,
  [theme.fontFamily[800]]: Nunito_800ExtraBold,
}

// Give direct links a back destination without putting kit links on the home screen.
// eslint-disable-next-line react-refresh/only-export-components -- Expo Router reads this route export.
export const unstable_settings = { initialRouteName: 'index' }

export default function RootLayout() {
  const [loaded, error] = useFonts(fonts)
  const [timedOut, setTimedOut] = useState(false)
  const reduceMotion = useReduceMotion()
  const { height, fontScale } = useWindowDimensions()
  const iPad = Platform.OS === 'ios' && Platform.isPad
  const expandedKeepsake = iPad || height < theme.layout.compactLandscapeHeight || fontScale >= theme.layout.stackedHeaderFontScale
  const ready = loaded || Boolean(error) || timedOut
  const sheet = { ...smallSheetOptions, sheetResizeAnimationEnabled: !reduceMotion }
  const clear = useSyncExternalStore(subscribeLocalClear, localClearState)
  useEffect(() => { void runLocalClear('retry') }, [])
  useEffect(() => {
    if (clear.phase !== 'ready' || clear.revision === 0) return
    if (clear.result === 'cleared') Alert.alert('Local work cleared', 'Pick a picture to start again.')
    if (clear.result === 'repair-left') {
      Alert.alert('Local work cleared', repairFilesLeftMessage)
    }
  }, [clear])

  useEffect(() => {
    if (ready) return
    const timer = setTimeout(() => setTimedOut(true), fontTimeoutMs)
    return () => clearTimeout(timer)
  }, [ready])

  useEffect(() => {
    if (ready) void SplashScreen.hideAsync().catch(() => undefined)
  }, [ready])

  if (!ready) return null

  return (
    <GestureHandlerRootView style={styles.root}>
      <SafeAreaProvider>
        {clear.phase === 'checking' || clear.phase === 'held' ? <LocalClearRecovery checking={clear.phase === 'checking'} /> :
        <DrawMoreProvider key={clear.revision}>
          <Stack screenOptions={{ headerShown: false, animation: reduceMotion ? 'none' : 'default' }}>
            <Stack.Screen name="index" />
            {/* The 1.x screen opens this too, so what was deleted there can come back. */}
            <Stack.Screen name="recently-deleted" />
            <Stack.Protected guard={traceBuddy2Enabled}>
              <Stack.Screen name="grown-ups" />
              <Stack.Screen name="drawings" />
              <Stack.Screen name="keepsake/[sessionId]" />
              <Stack.Screen name="group/[id]" />
              <Stack.Screen name="draw/[id]" options={{ gestureEnabled: false }} />
              <Stack.Screen name="learn/[level]/[id]" options={{ gestureEnabled: false }} />
              <Stack.Screen name="side-fit" options={{ gestureEnabled: false }} />
              <Stack.Screen name="picture/[id]" options={{
                ...sheet, sheetAllowedDetents: [0.7, 1], sheetInitialDetentIndex: iPad ? 1 : 0, sheetLargestUndimmedDetentIndex: 'none',
              }} />
              <Stack.Screen name="my-name" options={{ ...sheet, sheetAllowedDetents: [0.82, 1], sheetLargestUndimmedDetentIndex: 'none' }} />
              <Stack.Screen name="done" options={{ ...sheet, sheetAllowedDetents: [0.72, 1], sheetInitialDetentIndex: expandedKeepsake ? 1 : 0, sheetLargestUndimmedDetentIndex: 'none' }} />
              <Stack.Screen name="draw-more" options={{ ...sheet, sheetAllowedDetents: [theme.sheet.drawDetent] }} />
              <Stack.Screen name="drawing-menu" options={{ ...sheet, sheetAllowedDetents: [0.45, 1], sheetLargestUndimmedDetentIndex: 'none' }} />
            </Stack.Protected>
            <Stack.Protected guard={traceBuddy2Enabled && reefEnabled}>
              <Stack.Screen name="reef" options={{ presentation: 'fullScreenModal' }} />
            </Stack.Protected>
            <Stack.Protected guard={traceBuddy2Enabled && reefPaperEnabled}>
              <Stack.Screen name="reef-paper" options={{ presentation: 'fullScreenModal', gestureEnabled: false }} />
            </Stack.Protected>
            <Stack.Protected guard={devKitEnabled}>
              <Stack.Screen name="dev/kit" />
              <Stack.Screen
                name="dev/kit-sheet"
                options={{ ...smallSheetOptions, sheetResizeAnimationEnabled: !reduceMotion }}
              />
            </Stack.Protected>
          </Stack>
        </DrawMoreProvider>}
      </SafeAreaProvider>
    </GestureHandlerRootView>
  )
}

const styles = StyleSheet.create({ root: { flex: 1 } })
