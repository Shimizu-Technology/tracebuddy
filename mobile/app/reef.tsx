import { Redirect } from 'expo-router'

import { reefEnabled } from '../src/devKit'
import ReefScreen from '../src/features/reef/ReefScreen'

export default function Reef() {
  return reefEnabled ? <ReefScreen /> : <Redirect href="/" />
}
