import type { PracticeSource, SavedPracticeSession } from '../../practiceStorageModel'

export const blankPictureId = 'blank'
export const blankDrawingId = 'tb2-simple-blank'
export const blankDrawingName = 'Blank page'
export const blankDrawingTheme = 'Blank page'

export function isBlankId(id: string | undefined) {
  return id === blankPictureId || id === blankDrawingId
}

export function isBlankSource(source: Pick<PracticeSource, 'drawingId'> | null | undefined) {
  return Boolean(source && isBlankId(source.drawingId))
}

export function hasVisibleBlankMark(
  session: Pick<SavedPracticeSession, 'strokes' | 'stickers'>,
) {
  return session.strokes.some((stroke) => stroke.mode !== 'erase') || session.stickers.length > 0
}

export function isUntouchedBlankDrawing(
  session: Pick<SavedPracticeSession, 'source' | 'strokes' | 'stickers' | 'paperPhoto'>,
) {
  return isBlankSource(session.source)
    && !session.paperPhoto
    && !hasVisibleBlankMark(session)
}

export function blankPracticeSource(): PracticeSource {
  return {
    kind: 'drawing',
    drawingId: blankDrawingId,
    drawingName: blankDrawingName,
    drawingTheme: blankDrawingTheme,
    // Empty string (not undefined) keeps older readers from falling back to catalog art.
    drawingSvg: '',
  }
}

/** Whether the child put anything on the page. A finished page with nothing on it has none. */
export function hasDrawingMarks({ strokes, stickers, stamp }: Pick<SavedPracticeSession, 'strokes' | 'stickers' | 'stamp'>) {
  return hasVisibleBlankMark({ strokes, stickers }) || Boolean(stamp)
}
