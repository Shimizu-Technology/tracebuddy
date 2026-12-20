import { router } from 'expo-router'
import { memo, useMemo } from 'react'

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

const EnabledSendToReefButton = memo(function EnabledSendToReefButton({ saved, disabled }: { saved: SavedPracticeSession; disabled?: boolean }) {
  const eligible = useMemo(() => {
    try { return hasReefMarks({ strokes: saved.strokes }, hasVisibleInk) } catch { return false }
  }, [saved.strokes])
  if (!eligible) return null

  return <Button label="Send to the reef" variant="secondary" disabled={disabled} onPress={() => {
    const offer = offerReefDrawing(reefSource(saved))
    router.push({ pathname: '/reef', params: { offer } })
  }} />
})
