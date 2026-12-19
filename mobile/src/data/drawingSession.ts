import { hasKeepsakeContent } from '../../finishFindModel'
import { defaultMarkerColor, makePracticeSessionTitle, normalizeSavedPracticeSession } from '../../practiceStorageModel'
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

/** A drawing's marks as storage writes them, so a stroke just drawn equals the same stroke read back. */
function canonicalMarks(session: SavedPracticeSession) {
  const whole = mapDrawingImageUris(session, () => '')
  const { strokes, stickers, stamp } = normalizeSavedPracticeSession(whole) ?? whole
  return {
    strokes: strokes.map((stroke) => ({ erases: stroke.mode === 'erase', mark: JSON.stringify(stroke) })),
    others: [...stickers, ...(stamp ? [stamp] : [])].map((mark) => JSON.stringify(mark)),
  }
}

/**
 * Whether `other` still shows every mark in `drawing`. It may have more. Dates and photo files say nothing about that.
 *
 * An eraser is a stroke on top of the ones before it: those are still in the list, but the child no longer sees them. So
 * `other` holds nothing it erased since, and the shared strokes have to be in the same order, because an eraser only
 * clears what came before it. Erasing on purpose in one picture is never a reason to drop another picture that still has
 * the marks: nothing says the child meant both. Erasers that both have change nothing.
 */
export function holdsDrawing(other: SavedPracticeSession, drawing: SavedPracticeSession) {
  const [there, here] = [canonicalMarks(other), canonicalMarks(drawing)]
  const erasers = ({ strokes }: typeof there) => strokes.filter(({ erases }) => erases).length
  if (erasers(there) !== erasers(here)) return false
  let next = 0
  for (const { mark } of there.strokes) if (mark === here.strokes[next]?.mark) next += 1
  return next === here.strokes.length && hasAll(there.others, here.others)
}

/**
 * Whether `later` is `earlier` with only more strokes on top, erasers included, so whatever it no longer shows was erased
 * in this same picture. A hand-drawn stroke never repeats, so two pictures that went on apart can't look like this.
 */
export function continuesDrawing(later: SavedPracticeSession, earlier: SavedPracticeSession) {
  const [there, here] = [canonicalMarks(later), canonicalMarks(earlier)]
  return here.strokes.every(({ mark }, i) => mark === there.strokes[i]?.mark) && hasAll(there.others, here.others)
}

/** Whether `marks` has each of `needed`, as many times as it is there. */
function hasAll(marks: readonly string[], needed: readonly string[]) {
  const left = [...marks]
  return needed.every((mark) => {
    const at = left.indexOf(mark)
    if (at !== -1) left.splice(at, 1)
    return at !== -1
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
