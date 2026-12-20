import { hasKeepsakeContent } from '../../finishFindModel'
import { defaultMarkerColor, makePracticeSessionTitle, momentAfter, normalizeSavedPracticeSession } from '../../practiceStorageModel'
import type { PracticeSource, SavedPracticeSession } from '../../practiceStorageModel'
import { blankPracticeSource, hasVisibleBlankMark, isBlankSource } from './blankPage'
import { isPaperCopySource } from './paperCopyIdentity'
import { mapDrawingImageUris } from './practiceImageCleanup'
import { createPracticeSessionId, drawingTitle, photoDrawingName, rebasePracticeImageUri } from './practiceSource'

export { isUntouchedBlankDrawing } from './blankPage'
export { hasDrawingMarks, isWorthKeeping } from './drawingWork'
export { isUntouchedDraft, isUntouchedPaperCopy } from './paperCopyIdentity'

export function hasDrawingContent(session: SavedPracticeSession) {
  if ((isBlankSource(session.source) || isPaperCopySource(session.source)) && !session.paperPhoto) {
    return hasVisibleBlankMark(session)
  }
  return Boolean(session.lessonFinished) || hasKeepsakeContent(session.strokes.length, session.stickers.length, session.stamp, session.finishedAt)
}

/** When an edit of a drawing last saved at `previous` happened: always later, even after the device's clock moved back. */
export function nextEditTime(previous: string) {
  const next = momentAfter(previous)
  return new Date(Number.isFinite(next) ? Math.max(Date.now(), next) : Date.now()).toISOString()
}

/** Whether the photo at `there` is known to show what the one at `here` does. Both are a sticker's saved address. */
export type SamePhoto = (there: string, here: string) => boolean

/** One file, also after an app update moved the app's folder. Files are never written twice, so it is one photo. */
export const isSamePhotoFile: SamePhoto = (there, here) => rebasePracticeImageUri(there, 'documents:/') === rebasePracticeImageUri(here, 'documents:/')

type Mark = { mark: string; photo?: string }

/** A drawing's marks as storage writes them, so a stroke just drawn equals the same stroke read back. */
function canonicalMarks(session: SavedPracticeSession) {
  const whole = mapDrawingImageUris(session, () => '')
  const normal = normalizeSavedPracticeSession(whole)
  // The photos are read from the session itself, so its stickers have to be the same ones.
  const { strokes, stickers, stamp } = normal?.stickers.length === whole.stickers.length ? normal : whole
  return {
    strokes: strokes.map((stroke) => ({ erases: stroke.mode === 'erase', mark: JSON.stringify(stroke) })),
    others: [
      ...stickers.map((sticker, i): Mark => ({ mark: JSON.stringify(sticker), photo: sticker.kind === 'image' ? session.stickers[i].uri : undefined })),
      ...(stamp ? [{ mark: JSON.stringify(stamp) }] : []),
    ],
  }
}

/**
 * Whether `other` still shows every mark in `drawing`. It may have more. Dates say nothing about that. `samePhoto` says which
 * of two stickers' photos are one: without proof they are two, and both have to stay.
 *
 * An eraser is a stroke on top of the ones before it: those are still in the list, but the child no longer sees them. So
 * `other` holds nothing it erased since, and the shared strokes have to be in the same order, because an eraser only
 * clears what came before it. Erasing on purpose in one picture is never a reason to drop another picture that still has
 * the marks: nothing says the child meant both. Erasers that both have change nothing.
 */
export function holdsDrawing(other: SavedPracticeSession, drawing: SavedPracticeSession, samePhoto: SamePhoto = isSamePhotoFile) {
  const [there, here] = [canonicalMarks(other), canonicalMarks(drawing)]
  const erasers = ({ strokes }: typeof there) => strokes.filter(({ erases }) => erases).length
  if (erasers(there) !== erasers(here)) return false
  let next = 0
  for (const { mark } of there.strokes) if (mark === here.strokes[next]?.mark) next += 1
  return next === here.strokes.length && hasAll(there.others, here.others, samePhoto)
}

/**
 * Whether `later` is `earlier` with only more strokes on top, erasers included, so whatever it no longer shows was erased
 * in this same picture. A hand-drawn stroke never repeats, so two pictures that went on apart can't look like this.
 */
export function continuesDrawing(later: SavedPracticeSession, earlier: SavedPracticeSession, samePhoto: SamePhoto = isSamePhotoFile) {
  const [there, here] = [canonicalMarks(later), canonicalMarks(earlier)]
  return here.strokes.every(({ mark }, i) => mark === there.strokes[i]?.mark) && hasAll(there.others, here.others, samePhoto)
}

/** Whether `marks` has each of `needed`, as many times as it is there. */
function hasAll(marks: readonly Mark[], needed: readonly Mark[], samePhoto: SamePhoto) {
  const left = [...marks]
  return needed.every(({ mark, photo }) => {
    const at = left.findIndex((other) => other.mark === mark && (photo === undefined || other.photo === undefined ? photo === other.photo : samePhoto(other.photo, photo)))
    if (at !== -1) left.splice(at, 1)
    return at !== -1
  })
}

export function newDrawing(source: PracticeSource): SavedPracticeSession {
  const now = new Date().toISOString()
  const normalizedSource = isBlankSource(source) ? { ...blankPracticeSource(), drawingName: source.drawingName || blankPracticeSource().drawingName } : source
  const paperCopy = isPaperCopySource(normalizedSource)
  return {
    version: 2,
    sessionId: createPracticeSessionId(),
    // 2.0 uses "Practice" for a letter style, so typed words keep their own name instead of the 1.x "… practice" title.
    // Paper photo copies also keep their own "<original> copy" name.
    title: normalizedSource.kind === 'upload'
      ? (paperCopy ? normalizedSource.drawingName : photoDrawingName)
      : normalizedSource.kind === 'custom' ? normalizedSource.drawingName : makePracticeSessionTitle(normalizedSource),
    source: normalizedSource,
    createdAt: now,
    updatedAt: now,
    strokes: [],
    stickers: [],
    canvasWidth: 1000,
    canvasHeight: 1000,
    guideOpacity: paperCopy ? 0.66 : 0.24,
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
