// Whether a drawing holds anything a family could lose. Recently Deleted (#107) asks this both ways: what is worth keeping
// when a drawing goes, and what another drawing must never be put over.
import type { SavedPracticeSession } from '../../practiceStorageModel'
import { hasVisibleBlankMark, isBlankSource } from './blankPage'
import { isPaperCopySource } from './paperCopyIdentity'

/**
 * Whether the child put anything on the page: a stroke, also an eraser's, a sticker or a stamp. Only an eraser on a blank
 * page or a paper copy is nothing: My drawings never lists such a page, and its editor removes it on leaving.
 */
export function hasDrawingMarks({ source, strokes, stickers, stamp }: Pick<SavedPracticeSession, 'source' | 'strokes' | 'stickers' | 'stamp'>) {
  if (stamp || hasVisibleBlankMark({ strokes, stickers })) return true
  return strokes.length > 0 && !isBlankSource(source) && !isPaperCopySource(source)
}

/** Marks, a photo of a paper drawing, or a photo the child chose. An untouched paper copy's photo belongs to the original. */
export function holdsWork(session: SavedPracticeSession) {
  return hasDrawingMarks(session) || Boolean(session.paperPhoto || (session.source.uploadedImage && !isPaperCopySource(session.source)))
}

/** Whether Recently Deleted keeps it. A chosen photo with nothing on it is still on the page after Start over. */
export function isWorthKeeping(session: SavedPracticeSession, reason: 'delete' | 'start-over') {
  return holdsWork(session) && (reason === 'delete' || hasDrawingMarks(session) || Boolean(session.paperPhoto))
}
