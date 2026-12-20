import type { SavedPracticeSession } from '../../../practiceStorageModel'
import type { LibraryReplayRepairReason } from '../../data/libraryReplay'
import { checkSpace, libraryRecoveryText } from '../../data/libraryRecoveryText'
import { isPaperKeepsake } from '../../data/paperKeepsakeModel'
import type { PaperKeepsake } from '../../data/paperKeepsakeModel'
import { drawingTitle } from '../../data/practiceSource'
import { isUnreadableDrawingRecordError } from '../../data/previousWorkRecord'
import { theme } from '../../ui/theme'
import { lessonDestination, lessonForSession } from '../learn/lessonPractice'

export type ReopenDestination =
  | { kind: 'keepsake'; href: { pathname: '/keepsake/[sessionId]'; params: { sessionId: string } } }
  | { kind: 'lesson'; href: ReturnType<typeof lessonDestination> }
  | { kind: 'draw'; href: { pathname: '/draw/[id]'; params: { id: string; sessionId: string } } }

/**
 * Where a saved drawing reopens from Home or My drawings:
 * - a paper keepsake opens its photo viewer;
 * - an unfinished active lesson opens directly at the lesson player (resuming at its saved step);
 * - a finished lesson, an archived lesson or an ordinary drawing opens in Draw.
 */
export function reopenDestination(
  session: Pick<SavedPracticeSession, 'sessionId' | 'source' | 'paperPhoto' | 'lessonFinished'>,
): ReopenDestination {
  if (isPaperKeepsake(session)) {
    return { kind: 'keepsake', href: { pathname: '/keepsake/[sessionId]', params: { sessionId: session.sessionId } } }
  }
  const lesson = lessonForSession(session.sessionId)
  if (lesson && !session.lessonFinished) {
    return { kind: 'lesson', href: lessonDestination(lesson) }
  }
  return { kind: 'draw', href: { pathname: '/draw/[id]', params: { id: session.source.drawingId, sessionId: session.sessionId } } }
}

export type DrawingsLibrarySnapshot<T = SavedPracticeSession> = {
  drawings: readonly T[] | undefined
  failed: boolean
  loadFailed?: boolean
  unreadableCount?: number
  blockedBy?: LibraryReplayRepairReason
}

export type DrawingsNotice =
  | { kind: 'blocked'; blockedBy: LibraryReplayRepairReason; title: string; detail: string; offerRestore: boolean }
  | { kind: 'failed'; title: string; detail: string; offerRestore: boolean }
  | { kind: 'unreadable'; unreadableCount: number; title: string; detail: string; offerRestore: true }

export type DrawingsViewState<T = SavedPracticeSession> =
  | { kind: 'loading' }
  | { kind: 'empty' }
  | { kind: 'unreadable'; unreadableCount: number; title: string; detail: string; offerRestore: true }
  | { kind: 'failed'; blockedBy?: LibraryReplayRepairReason; title: string; detail: string; offerRestore: boolean }
  | { kind: 'ready'; drawings: readonly T[]; notice: DrawingsNotice | null }

/**
 * Distinct My drawings states: loading, empty, unreadable-item, failed-load (or blocked), and ready
 * (with an optional notice that also separates blocked, failed refresh and unreadable items).
 */
export function drawingsViewState<T = SavedPracticeSession>(input: DrawingsLibrarySnapshot<T>): DrawingsViewState<T> {
  const { drawings, failed, loadFailed = false, unreadableCount = 0, blockedBy } = input

  if (drawings && drawings.length > 0) {
    if (!failed) return { kind: 'ready', drawings, notice: null }
    if (blockedBy) {
      const recovery = libraryRecoveryText(blockedBy, true)
      return { kind: 'ready', drawings, notice: { kind: 'blocked', blockedBy, ...recovery } }
    }
    if (loadFailed) {
      return {
        kind: 'ready',
        drawings,
        notice: {
          kind: 'failed',
          title: 'My drawings couldn’t refresh.',
          detail: `Showing the drawings loaded earlier. ${checkSpace}.`,
          offerRestore: false,
        },
      }
    }
    const count = Math.max(1, unreadableCount)
    return {
      kind: 'ready',
      drawings,
      notice: {
        kind: 'unreadable',
        unreadableCount: count,
        title: count === 1 ? 'A drawing couldn’t open.' : 'Some drawings couldn’t open.',
        detail: 'Your other drawings and photos are safe. Try again, or restore a backup in Grown-ups.',
        offerRestore: true,
      },
    }
  }

  if (!failed) {
    return drawings === undefined ? { kind: 'loading' } : { kind: 'empty' }
  }

  if (blockedBy) {
    const recovery = libraryRecoveryText(blockedBy, false)
    return { kind: 'failed', blockedBy, ...recovery }
  }

  if (!loadFailed && unreadableCount > 0) {
    return {
      kind: 'unreadable',
      unreadableCount,
      title: unreadableCount === 1 ? 'A drawing couldn’t open.' : 'Your drawings couldn’t open.',
      detail: unreadableCount === 1
        ? 'Its saved file couldn’t be read. Your photos weren’t removed. Try again, or restore a backup in Grown-ups.'
        : 'Their saved files couldn’t be read. Your photos weren’t removed. Try again, or restore a backup in Grown-ups.',
      offerRestore: true,
    }
  }

  const recovery = libraryRecoveryText(undefined, false)
  return { kind: 'failed', ...recovery }
}

/** Concise Home notice that keeps blocked, failed-load/refresh and unreadable-item states distinct. */
export function recentWorkNotice(input: {
  hasDrawings: boolean
  loadFailed?: boolean
  unreadableCount?: number
  blockedBy?: LibraryReplayRepairReason
}): string {
  const { hasDrawings, loadFailed = false, unreadableCount = 0, blockedBy } = input
  if (blockedBy) return libraryRecoveryText(blockedBy, hasDrawings).title
  if (loadFailed) return hasDrawings ? 'My drawings could not update.' : 'My drawings could not load.'
  if (unreadableCount > 0) return unreadableCount === 1 ? 'A drawing could not open.' : 'Some drawings could not open.'
  return hasDrawings ? 'Some drawings could not open.' : 'My drawings could not load.'
}

export type SingleItemStatus = 'loading' | 'ready' | 'missing' | 'unreadable' | 'failed'

export type SingleItemReadOutcome =
  | { ok: true; session: SavedPracticeSession | null }
  | { ok: false; error: unknown }

/** Maps a single-item read outcome to its non-loading status: corrupt -> unreadable, other error -> failed, null -> missing. */
export function singleItemReadStatus(outcome: SingleItemReadOutcome): Exclude<SingleItemStatus, 'loading'> {
  if (!outcome.ok) return isUnreadableDrawingRecordError(outcome.error) ? 'unreadable' : 'failed'
  return outcome.session ? 'ready' : 'missing'
}

export type KeepsakeReadResolution =
  | { kind: 'ready'; session: PaperKeepsake }
  | { kind: 'redirect'; href: ReopenDestination['href'] }
  | { kind: 'status'; status: 'missing' | 'unreadable' | 'failed' }

/** Resolves a read on PaperKeepsakeScreen: keepsakes stay here, non-keepsake records redirect to their real destination. */
export function resolveKeepsakeRead(outcome: SingleItemReadOutcome): KeepsakeReadResolution {
  const status = singleItemReadStatus(outcome)
  if (status !== 'ready' || !outcome.ok || !outcome.session) {
    return { kind: 'status', status: status === 'ready' ? 'missing' : status }
  }
  if (isPaperKeepsake(outcome.session)) {
    return { kind: 'ready', session: outcome.session }
  }
  return { kind: 'redirect', href: reopenDestination(outcome.session).href }
}

export type DrawFallbackView =
  | { kind: 'loading' }
  | { kind: 'missing'; title: string; detail: string; canRetry: false }
  | { kind: 'error'; title: string; detail: string; canRetry: boolean }

/**
 * Fallback view for DrawScreen when a saved drawing or guide line is not ready.
 * A deleted/missing drawing matches `singleItemViewState('missing', 'drawing')` with no Try again.
 */
export function drawFallbackViewState(input: {
  sessionId?: string
  loaded: SavedPracticeSession | null | undefined
  readFailed: boolean
  lineStatus: 'loading' | 'ready' | 'error'
}): DrawFallbackView {
  const { sessionId, loaded, readFailed, lineStatus } = input
  if (lineStatus === 'loading' || Boolean(sessionId && loaded === undefined)) {
    return { kind: 'loading' }
  }
  if (sessionId && loaded === null && !readFailed && lineStatus !== 'error') {
    const missing = singleItemViewState('missing', 'drawing')
    if (missing.kind === 'missing') return missing
  }
  if (!sessionId) {
    // A new drawing from a picture: its line failed to load, or the picture isn't in the catalog.
    const canRetry = lineStatus === 'error'
    return {
      kind: 'error',
      title: 'This picture couldn’t open.',
      detail: canRetry ? 'Try again, or go back to pick another picture.' : 'Go back to pick another picture.',
      canRetry,
    }
  }
  return {
    kind: 'error',
    title: 'This drawing couldn’t open.',
    detail: `${readFailed ? checkSpace : 'Try again'}, or go back to My drawings.`,
    canRetry: true,
  }
}

export type SingleItemView =
  | { kind: 'loading'; label: string }
  | { kind: 'ready' }
  | { kind: 'missing'; title: string; detail: string; canRetry: false }
  | { kind: 'unreadable'; title: string; detail: string; canRetry: true }
  | { kind: 'failed'; title: string; detail: string; canRetry: true }

/**
 * Distinct single-item states for reopening one photo keepsake or opening drawing options.
 * A missing (deleted or discarded) item never offers Retry to revive it; unreadable and failed reads do.
 */
export function singleItemViewState(status: SingleItemStatus, item: 'photo' | 'drawing'): SingleItemView {
  if (status === 'ready') return { kind: 'ready' }
  if (status === 'loading') return { kind: 'loading', label: item === 'photo' ? 'Loading photo…' : 'Loading drawing…' }
  if (status === 'missing') {
    return {
      kind: 'missing',
      title: item === 'photo' ? 'This photo isn’t here anymore.' : 'This drawing isn’t here anymore.',
      detail: 'Go back to My drawings to pick another picture.',
      canRetry: false,
    }
  }
  if (status === 'unreadable') {
    return {
      kind: 'unreadable',
      title: item === 'photo' ? 'This photo couldn’t open.' : 'This drawing couldn’t open.',
      detail: item === 'photo'
        ? 'Its saved file couldn’t be read. Your photo wasn’t removed. Try again, or go back.'
        : 'Its saved file couldn’t be read. Your drawing wasn’t removed. Try again, or go back.',
      canRetry: true,
    }
  }
  return {
    kind: 'failed',
    title: item === 'photo' ? 'This photo couldn’t load.' : 'This drawing couldn’t load.',
    detail: `${checkSpace}, or go back.`,
    canRetry: true,
  }
}

export function drawingDateLabel(updatedAt: string, now = Date.now()) {
  const date = new Date(updatedAt)
  // An old drawing saved without a date has the fixed undated time.
  if (!Number.isFinite(date.getTime()) || date.getTime() <= 0) return 'Saved drawing'
  const elapsed = now - date.getTime()
  if (elapsed >= 0 && elapsed < 60_000) return 'Just now'
  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })
}

export function drawingAccessibility(
  session: Pick<SavedPracticeSession, 'sessionId' | 'source' | 'title' | 'paperPhoto' | 'lessonFinished' | 'updatedAt'>,
  now?: number,
) {
  const title = drawingTitle(session)
  const when = drawingDateLabel(session.updatedAt, now)
  const dest = reopenDestination(session)
  if (dest.kind === 'keepsake') {
    return { label: `${title}, ${when}`, hint: 'Open photo. Long-press for drawing options.' }
  }
  if (dest.kind === 'lesson') {
    return { label: `${title}, lesson, ${when}`, hint: 'Continue lesson. Long-press for drawing options.' }
  }
  return { label: `${title}, ${when}`, hint: 'Open drawing. Long-press for drawing options.' }
}

export function drawingsGridLayout(contentWidth: number, fontScale: number) {
  const largeText = fontScale >= theme.layout.stackedHeaderFontScale
  const columns = largeText
    ? (contentWidth >= theme.layout.fourColumns ? 3 : contentWidth >= theme.layout.threeColumns ? 2 : 1)
    : (contentWidth >= theme.layout.fourColumns ? 4 : contentWidth >= theme.layout.threeColumns ? 3 : 2)
  const horizontal = theme.space.lg * 2 + theme.space.md * (columns - 1)
  const tileWidth = Math.max(theme.target.child, Math.floor((contentWidth - horizontal) / columns))
  const maxThumb = tileWidth - theme.space.sm * 2
  const thumbnailSide = Math.max(1, columns === 1 ? Math.min(maxThumb, theme.layout.keepsakePreviewMax) : maxThumb)
  return { columns, tileWidth, thumbnailSide, stackedHeader: largeText }
}
