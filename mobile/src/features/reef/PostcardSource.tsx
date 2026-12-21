import { router } from 'expo-router'

import type { SavedPracticeSession } from '../../../practiceStorageModel'
import { paperReviewModule } from '../../../modules/tracebuddy-ar/src/TraceBuddyPaperReview'
import { reefSource } from '../../data/reefScene'
import { reefPaperEnabled } from '../../devKit'
import { LockIcon } from '../../ui/icons'
import { PaperHold } from './PaperHold'
import { offerPaperEntry } from './paperEntry'

const canImport = (session: SavedPracticeSession) => Boolean(session.paperPhoto || session.source.uploadedImage)

export function AddPhotoPostcard({ session, disabled, onOpen }: {
  session: SavedPracticeSession
  disabled?: boolean
  onOpen: () => void
}) {
  if (!reefPaperEnabled || !paperReviewModule?.encodePostcard || !canImport(session)) return null
  return <PaperHold label="Make a reef postcard" glyph={LockIcon} disabled={disabled} onGesture={(gesture) => {
    const entry = offerPaperEntry(gesture, reefSource(session))
    if (!entry) return
    onOpen()
    router.push({ pathname: '/reef-paper', params: { entry } })
  }} />
}
