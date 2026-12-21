import { completeGuidedLesson, normalizeLearningProgress, updateLearningStep } from '../../../../shared/lessons'
import type { LearningProgress } from '../../../../shared/lessons'
import { drawingLessonById } from '../../../../shared/lessons/drawingLessons'
import type { DrawingLesson, DrawingLessonMetadata } from '../../../../shared/lessons/drawingLessons'
import { hasDrawingContent } from '../../data/drawingSession'
import type { LessonProgress } from '../../data/lessonAttempts'
import { keepsEveryMark } from '../../data/lessonArtworkInvariant'
import { isUnreadableDrawingRecordError } from '../../data/previousWorkRecord'
import { momentAfter, savedTime } from '../../../practiceStorageModel'
import type { SavedPracticeSession } from '../../../practiceStorageModel'
import { theme } from '../../ui/theme'

const lessonSessionPrefix = 'lesson:'

export function lessonDestination(lesson: DrawingLessonMetadata, options?: { cards?: boolean }) {
  return {
    pathname: '/learn/[level]/[id]' as const,
    params: { level: lesson.level, id: lesson.pictureId, ...(options?.cards ? { cards: '1' as const } : {}) },
  }
}

export function lessonSessionId(lesson: Pick<DrawingLessonMetadata, 'id'>) {
  return lessonSessionPrefix + lesson.id
}

export function lessonForSession(sessionId: string) {
  if (sessionId.startsWith(lessonSessionPrefix)) return drawingLessonById(sessionId.slice(lessonSessionPrefix.length))
}

/** Reopening a blank lesson uses the restart's time floor, even if the device clock went back. */
export function freshLessonDrawing(
  lesson: DrawingLesson, draft: SavedPracticeSession, progress: LessonProgress, archived: SavedPracticeSession | null,
) {
  const startedAt = progress.lessonAttempts?.byLessonId[lesson.id]?.active.startedAt ?? draft.createdAt
  const afterArchive = archived ? momentAfter(archived.updatedAt) : Date.parse(draft.createdAt)
  const createdAt = new Date(Math.max(Date.parse(draft.createdAt), Date.parse(startedAt), afterArchive)).toISOString()
  return { ...draft, sessionId: lessonSessionId(lesson), title: lesson.title, createdAt, updatedAt: createdAt }
}

export function lessonResume(progress: LearningProgress, lesson: DrawingLesson, drawing: SavedPracticeSession | null) {
  const step = normalizeLearningProgress(progress).stepByLessonId[lesson.id] ?? 0
  const finished = drawing?.sessionId === lessonSessionId(lesson) && drawing.lessonFinished === true
  return { step: finished ? lesson.steps.length - 1 : step, finished }
}

export function recordLessonProgress<T extends LearningProgress>(progress: T, lesson: DrawingLesson, step: number, finished = false): T {
  return { ...progress, ...(finished ? completeGuidedLesson(progress, lesson) : updateLearningStep(progress, lesson, step)) }
}

type LessonId = Pick<DrawingLessonMetadata, 'id'>

/** Adds a finished lesson to the history. The step it resumes at is left alone. */
export function recordLessonCompletion<T extends LearningProgress>(progress: T, { id }: LessonId): T {
  if (progress.completedLessonIds.includes(id)) return progress
  return { ...progress, completedLessonIds: [...progress.completedLessonIds, id] }
}

/** The slot's attempt is leaving it (Draw again or Delete): the next one starts at the first step, history intact. */
export function endLessonAttempt<T extends LearningProgress>(progress: T, lesson: LessonId, drawing: SavedPracticeSession | null): T {
  // A finish interrupted before its history was written still counts once the finished drawing leaves the slot.
  const kept = drawing?.lessonFinished ? recordLessonCompletion(progress, lesson) : progress
  return { ...kept, stepByLessonId: { ...kept.stepByLessonId, [lesson.id]: 0 } }
}

/** One archive per finished picture: the same attempt and revision always has the same ID. */
export function lessonArchiveId(drawing: SavedPracticeSession) {
  return `keepsake-${drawing.sessionId}-${savedTime(drawing.createdAt)}-${savedTime(drawing.updatedAt)}`
}

/** The same drawing one moment later, for when its archive's ID already belongs to an archive without some of its marks. */
export function laterRevision(drawing: SavedPracticeSession): SavedPracticeSession {
  return { ...drawing, updatedAt: new Date(momentAfter(drawing.updatedAt)).toISOString() }
}

/** A lesson slot whose marks were all undone or cleared stays resumable, but it is not a picture for the gallery. */
export function isEmptyLessonAttempt(session: SavedPracticeSession) {
  return lessonForSession(session.sessionId) !== undefined && !hasDrawingContent(session)
}

export function lessonPlayerLayout(
  window: { width: number; height: number; fontScale: number },
  insets: { left: number; right: number } = { left: 0, right: 0 },
) {
  const safeWidth = Math.max(0, window.width - insets.left - insets.right)
  return {
    sideBySide: window.width > window.height,
    // Large text puts the lesson title on its own row in both portrait and landscape so the buttons never squeeze it.
    stackedHeader: window.fontScale >= theme.layout.stackedHeaderFontScale,
    // Six 64 pt child targets need two rows of three when safe-area width is narrow so every button stays reachable without clipping.
    compactControls: safeWidth < 520,
    safeWidth,
  }
}

type LessonDrawingRecords = {
  readSessionInQueue: (id: string) => Promise<SavedPracticeSession | null>
  writeSessionInQueue: (drawing: SavedPracticeSession) => Promise<unknown>
  deleteSessionInQueue: (id: string, before: SavedPracticeSession | null) => Promise<void>
}

/**
 * The step is reset before the archive exists. So once a stop leaves both the archive and the slot behind, the step
 * already says which of them is over (`readLessonAttempt` finishes that restart), and a stop before the archive
 * changes nothing: the finished drawing is still in its slot. An archive already at this revision's ID is only enough when
 * it has every mark: two versions can share a time. One nobody can read stays for repair, and its ID is taken.
 */
export async function preserveLessonDrawing(
  records: LessonDrawingRecords,
  drawing: SavedPracticeSession,
  isCurrent: () => boolean,
  resetProgress: () => Promise<void>,
  isArchiveIdTaken: (id: string) => boolean = () => false,
) {
  if (!isCurrent()) return false
  const latest = await records.readSessionInQueue(drawing.sessionId)
  const original = latest && Date.parse(latest.updatedAt) > Date.parse(drawing.updatedAt) ? latest : drawing
  if (!isCurrent()) return false
  await resetProgress()
  if (!isCurrent()) return false
  const at = async (id: string) => records.readSessionInQueue(id).catch((error: unknown) => {
    if (!isUnreadableDrawingRecordError(error)) throw error
    return 'unreadable' as const
  })
  let kept = original
  let archive = await at(lessonArchiveId(kept))
  while (archive === 'unreadable' || (archive ? !keepsEveryMark(archive, original) : isArchiveIdTaken(lessonArchiveId(kept)))) {
    kept = laterRevision(kept)
    archive = await at(lessonArchiveId(kept))
  }
  if (!archive) {
    if (!isCurrent()) return false
    await records.writeSessionInQueue({ ...kept, sessionId: lessonArchiveId(kept) })
  }
  if (!isCurrent()) return false
  await records.deleteSessionInQueue(drawing.sessionId, latest)
  return isCurrent()
}
