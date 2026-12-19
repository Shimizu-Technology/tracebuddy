// The one rule for lesson artwork:
//
//   A mark a child made is never removed from every picture on a device unless the child removed it, by undo, erase or
//   Delete, on that same picture.
//
// Dates, IDs, steps and attempt records can say which picture is open and where the others go. They never say that marks
// may go: clocks move back, two devices can make the same ID, and a record can be older than the drawing. Only the marks
// themselves do. So everything that replaces, drops, holds back or deletes one version of a lesson drawing because another
// one stays asks `keepsEveryMark` first. If it says no, both stay: two pictures from one attempt are fine, a lost one isn't.
//
// An undo leaves no trace. A version with fewer marks can come from an undo, or from a device that never had them, so it
// never replaces the one that has them. Erasing does leave a trace, because the eraser is a stroke of its own. But undoing the
// eraser brings the ink back, so only the later of two versions can say that it was erased.
//
// A sticker's photo is part of the mark. Two photos count as one only when something shows that they are.
import { undatedDrawingTime } from '../../practiceStorageModel'
import type { SavedPracticeSession } from '../../practiceStorageModel'
import { continuesDrawing, hasDrawingContent, holdsDrawing, isSamePhotoFile } from './drawingSession'
import type { SamePhoto } from './drawingSession'

/**
 * Whether `goes` can go because `stays` is there. `samePicture`: both are versions of one picture (the lesson's drawing, or
 * one archive), so what was erased in the later one was erased on purpose. Between two pictures nothing says that the child
 * meant both. `samePhoto`: what is known about their stickers' photos. On one device, one file is one photo.
 */
export function keepsEveryMark(stays: SavedPracticeSession, goes: SavedPracticeSession, samePicture = false, samePhoto: SamePhoto = isSamePhotoFile) {
  // Only a real, later edit date shows which eraser came last. A tie or no date can't.
  const isLater = goes.updatedAt !== undatedDrawingTime && Date.parse(stays.updatedAt) > Date.parse(goes.updatedAt)
  return !hasDrawingContent(goes) || holdsDrawing(stays, goes, samePhoto) || (samePicture && isLater && continuesDrawing(stays, goes, samePhoto))
}
