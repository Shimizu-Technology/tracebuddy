import type { SavedPracticeSession } from '../../../practiceStorageModel'
import { isPaperCopySource } from '../../data/paperCopyIdentity'

/**
 * Hides or shows the picture's guide. Like its strength, this is how the drawing looks rather than a mark on it: the
 * ink, fills and strength stay as they are, so Undo never brings the guide back and a toggle never clears Redo.
 */
export function toggleGuide(session: SavedPracticeSession): SavedPracticeSession {
  return { ...session, guideHidden: session.guideHidden ? undefined : true }
}

/** Choosing a strength shows a hidden guide again, so the slider never changes something nobody can see. */
export function withGuideOpacity(session: SavedPracticeSession, guideOpacity: number): SavedPracticeSession {
  return guideOpacity === session.guideOpacity ? session : { ...session, guideOpacity, guideHidden: undefined }
}

/** An uploaded picture's guide is the photo itself, so the control names that. */
export function guideName(session: Pick<SavedPracticeSession, 'source'>) {
  return session.source.kind === 'upload' ? 'Photo' : 'Outline'
}

/** Whether the page has anything to hide: line art or an uploaded photo. A blank page or paper copy base photo has neither. */
export function hasGuide(source: SavedPracticeSession['source'], guideSvg: string | undefined) {
  if (isPaperCopySource(source)) return false
  return Boolean(guideSvg?.trim()) || Boolean(source.kind === 'upload' && source.uploadedImage)
}
