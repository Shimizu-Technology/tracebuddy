import { Redirect } from 'expo-router'

import { reefEnabled } from '../src/devKit'
import ReefCrewScreen from '../src/features/reef/ReefCrewScreen'

export default function ReefCrew() {
  return reefEnabled ? <ReefCrewScreen /> : <Redirect href="/" />
}
