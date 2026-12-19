import { hasKeepsakeContent } from '../../finishFindModel'
import { defaultMarkerColor, makePracticeSessionTitle } from '../../practiceStorageModel'
import type { PracticeSource, SavedPracticeSession } from '../../practiceStorageModel'
import { mapDrawingImageUris } from './practiceImageCleanup'
import { createPracticeSessionId, drawingTitle, photoDrawingName } from './practiceSource'

export function hasDrawingContent(session: SavedPracticeSession) {
  return Boolean(session.lessonFinished) || hasKeepsakeContent(session.strokes.length, session.stickers.length, session.stamp, session.finishedAt)
}

/** When an edit of a drawing last saved at `previous` happened: always later, even after the device's clock moved back. */
export function nextEditTime(previous: string) {
  const before = Date.parse(previous)
  return new Date(Number.isFinite(before) ? Math.max(Date.now(), before + 1) : Date.now()).toISOString()
}

/** Whether every mark in `drawing` is also in `other`, which may have more. Dates and photo files say nothing about that. */
export function holdsDrawing(other: SavedPracticeSession, drawing: SavedPracticeSession) {
  const marks = (session: SavedPracticeSession) => {
    const { strokes, stickers, stamp } = mapDrawingImageUris(session, () => '')
    return [...strokes, ...stickers, ...(stamp ? [stamp] : [])].map((mark) => JSON.stringify(mark))
  }
  const left = new Map<string, number>()
  for (const mark of marks(other)) left.set(mark, (left.get(mark) ?? 0) + 1)
  return marks(drawing).every((mark) => {
    const count = left.get(mark) ?? 0
    left.set(mark, count - 1)
    return count > 0
  })
}

export function newDrawing(source: PracticeSource): SavedPracticeSession {
  const now = new Date().toISOString()
  return {
    version: 2,
    sessionId: createPracticeSessionId(),
    // 2.0 uses "Practice" for a letter style, so typed words keep their own name instead of the 1.x "… practice" title.
    title: source.kind === 'upload' ? photoDrawingName : source.kind === 'custom' ? source.drawingName : makePracticeSessionTitle(source),
    source,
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
  return { ...original, lessonFinished: undefined, sessionId: copy.sessionId, title: `${drawingTitle(original)} copy`, createdAt: copy.createdAt, updatedAt: copy.updatedAt }
}
