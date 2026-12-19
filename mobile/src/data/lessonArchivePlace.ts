// Where an attempt's drawing goes in My drawings. One attempt can have several archives: each then has marks the others
// lack, or the child edited them apart. A restore's plan and the replay that finishes it both decide here, so they can't
// come to different answers. Dates alone never drop a picture: a clock can move back.
import { undatedDrawingTime } from '../../practiceStorageModel'
import type { SavedPracticeSession } from '../../practiceStorageModel'
import { laterRevision, lessonArchiveId } from '../features/learn/lessonPractice'
import { holdsDrawing } from './drawingSession'
import { isSameLessonDrawing, lessonArchiveParts } from './lessonAttempts'

/** `needed`: another drawing was left out because this archive has its marks, so only one with all of them may replace it. */
export type LessonArchive = { id: string; drawing: SavedPracticeSession; needed?: true }
export type ArchivePlace =
  /** `archive` already has every mark, so nothing is written. */
  | { kind: 'held'; archive: LessonArchive }
  /** The drawing is a newer version of `archive` and takes its place. */
  | { kind: 'replace'; archive: LessonArchive }
  /** It has marks no archive has, so it gets its own. */
  | { kind: 'own' }

/** Only a real edit date can prove which version is newer. */
const isNewer = (a: SavedPracticeSession, b: SavedPracticeSession) =>
  b.updatedAt !== undatedDrawingTime && Date.parse(a.updatedAt) > Date.parse(b.updatedAt)

const isUnedited = ({ id, drawing }: LessonArchive) => lessonArchiveParts(id)?.endedAt === drawing.updatedAt

/**
 * `archives` are the archives of the drawing's own attempt. `id` is the drawing's ID when it is an archive itself: the
 * one here with that ID began as the same picture, so a newer version of it can replace it once nobody edited it here.
 * `reserved` IDs belong to other archives in the same backup, so this drawing may not take their place.
 */
export function placeForArchive(
  drawing: SavedPracticeSession, archives: readonly LessonArchive[], id?: string, reserved: ReadonlySet<string> = new Set(),
): ArchivePlace {
  const newestFirst = [...archives].sort((a, b) => Date.parse(b.drawing.updatedAt) - Date.parse(a.drawing.updatedAt))
  const same = archives.find((archive) => archive.id === id)
  const related = newestFirst.filter((archive) => isSameLessonDrawing(archive.drawing, drawing))
  // Every stroke was replaced since, and only the attempt record still connects the two. As for the drawing in the
  // lesson, the newest version is the picture. Another archive in the backup is a picture of its own instead.
  const redrawn = id === undefined ? (related.length ? undefined : newestFirst.at(0)) : same && !related.includes(same) ? same : undefined
  if (redrawn && isNewer(drawing, redrawn.drawing)) return redrawn.needed ? { kind: 'own' } : { kind: 'replace', archive: redrawn }
  if (redrawn) return { kind: 'held', archive: redrawn }
  if (same && isUnedited(same) && !same.needed && isNewer(drawing, same.drawing)) return { kind: 'replace', archive: same }
  const ordered = same ? [same, ...related.filter((archive) => archive !== same)] : related
  const replaces = (archive: LessonArchive) => (archive === same || !reserved.has(archive.id))
    && isNewer(drawing, archive.drawing) && holdsDrawing(drawing, archive.drawing)
  const holder = ordered.find((archive) => holdsDrawing(archive.drawing, drawing) && !replaces(archive))
  if (holder) return { kind: 'held', archive: holder }
  const older = ordered.find(replaces)
  return older ? { kind: 'replace', archive: older } : { kind: 'own' }
}

/** The drawing as an archive of its own, at the first revision whose ID is free. An unreadable file isn't free. */
export async function asOwnArchive(drawing: SavedPracticeSession, slotId: string, isTaken: (id: string) => boolean | Promise<boolean>) {
  let own = { ...drawing, sessionId: slotId }
  while (await isTaken(lessonArchiveId(own))) own = laterRevision(own)
  return { ...own, sessionId: lessonArchiveId(own) }
}
