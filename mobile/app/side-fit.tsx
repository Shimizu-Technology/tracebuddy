import { Redirect } from 'expo-router'

import { sideFitEnabled } from '../src/devKit'
import { SideFitScreen } from '../src/features/sideFit/SideFitScreen'

// The private side fit trial (EXPO_PUBLIC_SIDE_FIT). Without the flag its address leads Home.
export default function SideFit() {
  return sideFitEnabled ? <SideFitScreen /> : <Redirect href="/" />
}
