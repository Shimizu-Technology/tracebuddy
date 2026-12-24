import { router, useFocusEffect } from 'expo-router'
import { memo, useCallback, useEffect, useRef, useState } from 'react'

import type { SavedPracticeSession } from '../../../practiceStorageModel'
import { reefEnabled } from '../../devKit'
import { Button } from '../../ui/Button'
import { hasVisibleInk } from './inkCoverage'
import { hasReefMarks } from './reefModel'
import { offerReefDrawing } from './reefVisit'

type SendToReefProps = { saved: SavedPracticeSession; reduceMotion: boolean; disabled?: boolean }

export function SendToReefButton(props: SendToReefProps) {
  return reefEnabled ? <EnabledSendToReefButton {...props} /> : null
}

// Let both finish screens enter before the synchronous Skia readback. The drawing sheet's fly-in runs for 520 ms.
const eligibilityDelay = 600

const EnabledSendToReefButton = memo(function EnabledSendToReefButton({ saved, reduceMotion, disabled }: SendToReefProps) {
  const [eligibleStrokes, setEligibleStrokes] = useState<SavedPracticeSession['strokes']>()
  const sent = useRef(false)
  useFocusEffect(useCallback(() => { sent.current = false }, []))
  const { strokes } = saved
  useEffect(() => {
    const timer = setTimeout(() => {
      let eligible = false
      try { eligible = hasReefMarks({ strokes }, hasVisibleInk) } catch { /* Leave the button out if the drawing cannot be checked. */ }
      setEligibleStrokes(eligible ? strokes : undefined)
    }, reduceMotion ? 0 : eligibilityDelay)
    return () => clearTimeout(timer)
  }, [reduceMotion, strokes])
  if (eligibleStrokes !== strokes) return null

  return <Button label="Send to the reef" variant="secondary" disabled={disabled} onPress={() => {
    if (sent.current) return
    sent.current = true
    const offer = offerReefDrawing(saved)
    router.push({ pathname: '/reef', params: { offer } })
  }} />
})
