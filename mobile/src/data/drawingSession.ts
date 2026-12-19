import { hasKeepsakeContent } from '../../finishFindModel'
import { defaultMarkerColor, makePracticeSessionTitle } from '../../practiceStorageModel'
import type { PracticeSource, SavedPracticeSession } from '../../practiceStorageModel'
import { blankPracticeSource, hasVisibleBlankMark, isBlankSource } from './blankPage'
import { createPracticeSessionId, drawingTitle, photoDrawingName } from './practiceSource'

export { isUntouchedBlankDrawing } from './blankPage'

export function hasDrawingContent(session: SavedPracticeSession) {
  if (isBlankSource(session.source) && !session.paperPhoto) {
    return hasVisibleBlankMark(session)
  }
  return Boolean(session.lessonFinished) || hasKeepsakeContent(session.strokes.length, session.stickers.length, session.stamp, session.finishedAt)
}

export function newDrawing(source: PracticeSource): SavedPracticeSession {
  const now = new Date().toISOString()
  const normalizedSource = isBlankSource(source) ? { ...blankPracticeSource(), drawingName: source.drawingName || blankPracticeSource().drawingName } : source
  return {
    version: 2,
    sessionId: createPracticeSessionId(),
    // 2.0 uses "Practice" for a letter style, so typed words keep their own name instead of the 1.x "… practice" title.
    title: normalizedSource.kind === 'upload' ? photoDrawingName : normalizedSource.kind === 'custom' ? normalizedSource.drawingName : makePracticeSessionTitle(normalizedSource),
    source: normalizedSource,
    createdAt: now,
    updatedAt: now,
    strokes: [],
    stickers: [],
    canvasWidth: 1000,
    canvasHeight: 1000,
    guideOpacity: 0.24,
    guideOnTop: true,
    markerColor: defaultMarkerColor,
    markerWidth: 9,
    brushToolId: 'marker',
  }
}

export function drawingCopy(original: SavedPracticeSession) {
  const copy = newDrawing(original.source)
  return {
    ...original,
    source: copy.source,
    lessonFinished: undefined,
    sessionId: copy.sessionId,
    title: `${drawingTitle(original)} copy`,
    createdAt: copy.createdAt,
    updatedAt: copy.updatedAt,
  }
}
