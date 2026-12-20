import type { PracticeSource, SavedPracticeSession } from '../../practiceStorageModel'
import { hasVisibleBlankMark, isUntouchedBlankDrawing } from './blankPage'

export const paperCopyDrawingId = 'tb2-paper-copy'
export const paperCopyDrawingTheme = 'Paper photo copy'

export function isPaperCopyId(id: string | undefined) {
  return id === paperCopyDrawingId
}

export function isPaperCopySource(
  source: Pick<PracticeSource, 'kind' | 'drawingId' | 'uploadedImage'> | null | undefined,
) {
  return Boolean(
    source
    && source.kind === 'upload'
    && isPaperCopyId(source.drawingId)
    && source.uploadedImage?.uri,
  )
}

export function isPaperCopy(
  session: Partial<Pick<SavedPracticeSession, 'source' | 'paperPhoto'>> | null | undefined,
) {
  return Boolean(session && !session.paperPhoto && isPaperCopySource(session.source))
}

export function isUntouchedPaperCopy(
  session: Pick<SavedPracticeSession, 'source' | 'strokes' | 'stickers' | 'paperPhoto'>,
) {
  return isPaperCopy(session) && !hasVisibleBlankMark(session)
}

/**
 * Drawings that should never be published or listed while empty: an untouched blank page
 * or an untouched decorated copy of a paper photo.
 */
export function isUntouchedDraft(
  session: Pick<SavedPracticeSession, 'source' | 'strokes' | 'stickers' | 'paperPhoto'>,
) {
  return isUntouchedBlankDrawing(session) || isUntouchedPaperCopy(session)
}
