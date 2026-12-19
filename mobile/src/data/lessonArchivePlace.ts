// Where an attempt's drawing goes in My drawings. One attempt can have several archives: each then has marks the others
// lack, or the child edited them apart. A restore's plan, the replay that finishes it and Draw again all decide here, and
// `keepsEveryMark` has the last word, so they can't come to different answers.
import { undatedDrawingTime } from '../../practiceStorageModel'
import type { SavedPracticeSession } from '../../practiceStorageModel'
import { laterRevision, lessonArchiveId } from '../features/learn/lessonPractice'
import { continuesDrawing, isSamePhotoFile } from './drawingSession'
import type { SamePhoto } from './drawingSession'
import { keepsEveryMark } from './lessonArtworkInvariant'

/** `needed`: another drawing was left out because this archive has its marks, so only one that shows them all may replace it. */
export type LessonArchive = { id: string; drawing: SavedPracticeSession; needed?: true }
export type ArchivePlace =
  /** `archive` already has every mark, so nothing is written. */
  | { kind: 'held'; archive: LessonArchive }
  /** The drawing is a newer version of `archive` and takes its place. */
  | { kind: 'replace'; archive: LessonArchive }
  /** It has marks no archive has, so it gets its own. */
  | { kind: 'own' }

/** Only a real edit date can prove which version is newer. */
export const isNewerDrawing = (a: SavedPracticeSession, b: SavedPracticeSession) =>
  b.updatedAt !== undatedDrawingTime && Date.parse(a.updatedAt) > Date.parse(b.updatedAt)

/** How many marks it holds: strokes, stickers and the stamp. */
const markCount = ({ strokes, stickers, stamp }: SavedPracticeSession) => strokes.length + stickers.length + (stamp ? 1 : 0)

/**
 * `archives` are the archives of the drawing's own attempt. `id` is the drawing's ID when it is an archive itself. An ID
 * alone proves nothing, because two devices can give different pictures the same one. With the marks it can show that the
 * one here is an earlier version of the same picture. `reserved` IDs belong to other archives in the same backup, so this
 * drawing may not take their place. `samePhoto`: what is known about the stickers' photos.
 */
export function placeForArchive(
  drawing: SavedPracticeSession, archives: readonly LessonArchive[], id?: string, reserved: ReadonlySet<string> = new Set(),
  samePhoto: SamePhoto = isSamePhotoFile,
): ArchivePlace {
  // The one with its ID first, then the fullest, which is the closest to it.
  const ordered = [...archives].sort((a, b) => Number(b.id === id) - Number(a.id === id) || markCount(b.drawing) - markCount(a.drawing))
  // The earlier version of this picture. That is the closest one: an earlier restore can have left the archive at its ID as
  // it was, and put the version after that at another ID.
  const earlier = ordered.filter((archive) => continuesDrawing(drawing, archive.drawing, samePhoto))
  const closest = earlier.some((archive) => archive.id === id)
    ? earlier.reduce((best, archive) => markCount(archive.drawing) > markCount(best.drawing) ? archive : best) : undefined
  const replaces = (archive: LessonArchive) => (archive.id === id || !reserved.has(archive.id))
    && isNewerDrawing(drawing, archive.drawing) && keepsEveryMark(drawing, archive.drawing, archive === closest && !archive.needed, samePhoto)

  const holder = ordered.find((archive) => keepsEveryMark(archive.drawing, drawing, archive.id === id, samePhoto) && !replaces(archive))
  if (holder) return { kind: 'held', archive: holder }
  const older = (closest && replaces(closest) ? closest : undefined) ?? ordered.find(replaces)
  return older ? { kind: 'replace', archive: older } : { kind: 'own' }
}

/** The drawing as an archive of its own, at the first revision whose ID is free. An unreadable file isn't free. */
export async function asOwnArchive(drawing: SavedPracticeSession, slotId: string, isTaken: (id: string) => boolean | Promise<boolean>) {
  let own = { ...drawing, sessionId: slotId }
  while (await isTaken(lessonArchiveId(own))) own = laterRevision(own)
  return { ...own, sessionId: lessonArchiveId(own) }
}
