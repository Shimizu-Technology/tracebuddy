// Whether a drawing holds anything a family could lose. Recently Deleted (#107) asks this both ways: what is worth keeping
// when a drawing goes, and what another drawing must never be put over.
import type { SavedPracticeSession } from '../../practiceStorageModel'
import { isPaperCopySource, isUntouchedDraft } from './paperCopyIdentity'

/**
 * Whether the child put anything on the page: a stroke, also an eraser's, a sticker or a stamp. A page that My drawings
 * never lists has nothing: a blank page or a paper copy with only an eraser or a stamp. Its editor removes it on leaving.
 * So whatever Restore brings back can be found there, and whatever has its place can be too.
 */
export function hasDrawingMarks(session: Pick<SavedPracticeSession, 'source' | 'strokes' | 'stickers' | 'stamp' | 'paperPhoto'>) {
  return !isUntouchedDraft(session) && Boolean(session.stamp || session.strokes.length || session.stickers.length)
}

/** Marks, a photo of a paper drawing, or a photo the child chose. An untouched paper copy's photo belongs to the original. */
export function holdsWork(session: SavedPracticeSession) {
  return hasDrawingMarks(session) || Boolean(session.paperPhoto || (session.source.uploadedImage && !isPaperCopySource(session.source)))
}

/** Whether Recently Deleted keeps it. A chosen photo with nothing on it is still on the page after Start over. */
export function isWorthKeeping(session: SavedPracticeSession, reason: 'delete' | 'start-over') {
  return holdsWork(session) && (reason === 'delete' || hasDrawingMarks(session) || Boolean(session.paperPhoto))
}
