import { router } from 'expo-router'
import { memo, useEffect, useState } from 'react'

import type { SavedPracticeSession } from '../../../practiceStorageModel'
import { reefSource } from '../../data/reefScene'
import { reefEnabled } from '../../devKit'
import { Button } from '../../ui/Button'
import { hasVisibleInk } from './inkCoverage'
import { hasReefMarks } from './reefModel'
import { offerReefDrawing } from './reefVisit'

export function SendToReefButton(props: { saved: SavedPracticeSession; disabled?: boolean }) {
  return reefEnabled ? <EnabledSendToReefButton {...props} /> : null
}

// Let both finish screens enter before the synchronous Skia readback. The drawing sheet's fly-in runs for 520 ms.
const eligibilityDelay = 600

const EnabledSendToReefButton = memo(function EnabledSendToReefButton({ saved, disabled }: { saved: SavedPracticeSession; disabled?: boolean }) {
  const [eligibleStrokes, setEligibleStrokes] = useState<SavedPracticeSession['strokes']>()
  const { strokes } = saved
  useEffect(() => {
    const timer = setTimeout(() => {
      let eligible = false
      try { eligible = hasReefMarks({ strokes }, hasVisibleInk) } catch { /* Leave the button out if the drawing cannot be checked. */ }
      setEligibleStrokes(eligible ? strokes : undefined)
    }, eligibilityDelay)
    return () => clearTimeout(timer)
  }, [strokes])
  if (eligibleStrokes !== strokes) return null

  return <Button label="Send to the reef" variant="secondary" disabled={disabled} onPress={() => {
    const offer = offerReefDrawing(reefSource(saved))
    router.push({ pathname: '/reef', params: { offer } })
  }} />
})
