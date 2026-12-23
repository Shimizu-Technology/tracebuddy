import { Redirect } from 'expo-router'
import { SafeAreaProvider } from 'react-native-safe-area-context'

import { reefPaperEnabled } from '../src/devKit'
import PaperReviewScreen from '../src/features/reef/PaperReviewScreen'

// The private paper import trial (EXPO_PUBLIC_REEF_PAPER, #128). Without the flag its address leads Home.
export default function ReefPaper() {
  return reefPaperEnabled ? <SafeAreaProvider><PaperReviewScreen /></SafeAreaProvider> : <Redirect href="/" />
}
