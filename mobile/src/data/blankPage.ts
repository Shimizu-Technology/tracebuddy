import type { PracticeSource, PracticeStroke, SavedPracticeSession } from '../../practiceStorageModel'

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
  return hasChildInk(session.strokes) || session.stickers.length > 0
}

/** A drawing has child ink to replay. The gallery keeps its history even if a later erasure hides it. */
export function hasChildInk(strokes: readonly PracticeStroke[]) {
  return strokes.some((stroke) => stroke.mode !== 'erase')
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
