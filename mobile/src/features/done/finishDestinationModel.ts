import type { KeepsakeStamp } from '../../../finishFindModel'
import type { SavedPracticeSession } from '../../../practiceStorageModel'
import { theme } from '../../ui/theme'

export type FinishSavePhase = 'idle' | 'saving' | 'confirmed' | 'failed'

export type FinishSaveOutcome = 'saved' | 'empty' | 'failed' | 'deleted' | 'changed'

export type FinishSaveState = {
  phase: FinishSavePhase
  attemptId: number
  confirmedAttemptId: number | null
  confirmationToken: string | null
  savingLabel: 'Saving…' | 'Done'
}

export type FinishAttempt = {
  attemptId: number
  token: string
}

export type FinishSettleResult =
  | { kind: 'confirmed'; attemptId: number; token: string }
  | { kind: 'failed'; attemptId: number }
  | { kind: 'other'; attemptId: number; outcome: Exclude<FinishSaveOutcome, 'saved' | 'failed'> }
  | { kind: 'stale' }

export const initialFinishSaveState: FinishSaveState = {
  phase: 'idle',
  attemptId: 0,
  confirmedAttemptId: null,
  confirmationToken: null,
  savingLabel: 'Done',
}

/**
 * Coordinates the Done save lifecycle on a single drawing screen mount:
 * - Synchronous re-entry guard: repeated Done taps while a save is in flight never start a duplicate confirmation.
 * - Supersession and cancellation guard: only the latest active attempt can confirm; stale or canceled attempts
 *   can never emit a late "saved" confirmation or double animation.
 * - Failed saves keep the canvas intact and return to a retryable `failed` state without confirming.
 *
 * Attempt numbers and tokens are per-mount identifiers for this editor instance, not globally unique across remounts;
 * `DoneSheet` deduplicates confirmation animation and VoiceOver announcements via `finishConfirmationKey` and
 * `doneSheetConfirmation`.
 */
export function createFinishSaveFlow(onChange?: (state: FinishSaveState) => void) {
  let state: FinishSaveState = initialFinishSaveState
  let activeAttemptId: number | null = null
  let activeSessionId: string | null = null
  let nextAttempt = 0

  function emit(next: FinishSaveState) {
    state = next
    onChange?.(state)
  }

  return {
    snapshot(): FinishSaveState {
      return state
    },
    isSaving(): boolean {
      return activeAttemptId !== null
    },
    begin(sessionId: string, options?: { supersede?: boolean }): FinishAttempt | null {
      if (activeAttemptId !== null && !options?.supersede) return null
      const attemptId = ++nextAttempt
      const token = `${sessionId}:${attemptId}`
      activeAttemptId = attemptId
      activeSessionId = sessionId
      emit({
        phase: 'saving',
        attemptId,
        confirmedAttemptId: state.confirmedAttemptId,
        confirmationToken: state.confirmationToken,
        savingLabel: 'Saving…',
      })
      return { attemptId, token }
    },
    settle(attemptId: number, outcome: FinishSaveOutcome): FinishSettleResult {
      if (activeAttemptId !== attemptId || !activeSessionId) return { kind: 'stale' }
      const sessionId = activeSessionId
      activeAttemptId = null
      activeSessionId = null
      if (outcome === 'saved') {
        const token = `${sessionId}:${attemptId}`
        emit({
          phase: 'confirmed',
          attemptId,
          confirmedAttemptId: attemptId,
          confirmationToken: token,
          savingLabel: 'Done',
        })
        return { kind: 'confirmed', attemptId, token }
      }
      if (outcome === 'failed') {
        emit({
          phase: 'failed',
          attemptId,
          confirmedAttemptId: state.confirmedAttemptId,
          confirmationToken: state.confirmationToken,
          savingLabel: 'Done',
        })
        return { kind: 'failed', attemptId }
      }
      emit({
        phase: 'idle',
        attemptId,
        confirmedAttemptId: state.confirmedAttemptId,
        confirmationToken: state.confirmationToken,
        savingLabel: 'Done',
      })
      return { kind: 'other', attemptId, outcome }
    },
    cancel() {
      activeAttemptId = null
      activeSessionId = null
      if (state.phase !== 'idle' || state.savingLabel !== 'Done') {
        emit({
          ...state,
          phase: 'idle',
          savingLabel: 'Done',
        })
      }
    },
    reset() {
      activeAttemptId = null
      activeSessionId = null
      if (state.phase !== 'idle' || state.savingLabel !== 'Done') {
        emit({
          ...state,
          phase: 'idle',
          savingLabel: 'Done',
        })
      }
    },
  }
}

export const savedToMyDrawingsText = 'Saved to My drawings'
export const savedToMyDrawingsDetail = 'Find it anytime in My drawings.'
export const savedToMyDrawingsAnnouncement = 'Saved to My drawings.'

export const savedDrawingOnlyText = 'Drawing saved'
export const savedDrawingOnlyDetail = 'Your drawing is safe here. Refresh My drawings if you don’t see it yet.'
export const savedDrawingOnlyAnnouncement = 'Drawing saved.'

/**
 * Separates a committed save on disk (`saved-only`) from verified availability in My drawings
 * (`in-my-drawings`), for example when an unretired legacy autosave row can cause the gallery's
 * legacy migration to hold the drawing back until a later refresh.
 */
export type FinishDestinationAvailability = 'in-my-drawings' | 'saved-only'

export type FinishDestinationPresentation = {
  availability: FinishDestinationAvailability
  mode: 'still' | 'animated'
  animateEntry: boolean
  statusLabel: string
  detailLabel: string
  destinationLabel: string | null
  announcement: string
}

/**
 * Presentation contract for showing the finished thumbnail entering My drawings.
 * Reduce Motion gets a still equivalent with the same clear "Saved to My drawings" state.
 * When gallery visibility is not yet verified (`saved-only`), the sheet shows a calm saved state
 * without promising that My drawings lists the drawing yet.
 */
export function finishDestinationPresentation(
  reduceMotion: boolean,
  availability: FinishDestinationAvailability = 'in-my-drawings',
): FinishDestinationPresentation {
  if (availability === 'saved-only') {
    return {
      availability,
      mode: 'still',
      animateEntry: false,
      statusLabel: savedDrawingOnlyText,
      detailLabel: savedDrawingOnlyDetail,
      destinationLabel: null,
      announcement: savedDrawingOnlyAnnouncement,
    }
  }
  return {
    availability,
    mode: reduceMotion ? 'still' : 'animated',
    animateEntry: !reduceMotion,
    statusLabel: savedToMyDrawingsText,
    detailLabel: savedToMyDrawingsDetail,
    destinationLabel: 'My drawings',
    announcement: savedToMyDrawingsAnnouncement,
  }
}

export type FinishConfirmationDecision = {
  animate: boolean
  announce: string | null
  presentation: FinishDestinationPresentation
}

export type FinishConfirmationSession = Pick<SavedPracticeSession, 'sessionId' | 'updatedAt' | 'finishedAt'>

/**
 * Confirmation key derived from the drawing's `sessionId` and saved revision (`finishedAt` + `updatedAt`),
 * rather than a per-mount counter that restarts at `:1`.
 */
export function finishConfirmationKey(session: FinishConfirmationSession): string {
  return `${session.sessionId}:${session.finishedAt ?? ''}:${session.updatedAt}`
}

/**
 * Ensures each confirmed save key animates at most once (and never under Reduce Motion)
 * and announces the save result to VoiceOver once, even across re-renders, rotations,
 * stamp changes, or sheet remounts (including deep-link remounts of an earlier revision
 * later in the same app run). Keys stay for the process lifetime so stamp toggles or later
 * saves never evict an older revision and cause it to re-announce.
 */
export function createFinishConfirmation() {
  const presentedKeys = new Set<string>()
  const animatedKeys = new Set<string>()
  const announcedKeys = new Set<string>()

  return {
    confirm(
      key: string,
      reduceMotion: boolean,
      availability: FinishDestinationAvailability = 'in-my-drawings',
    ): FinishConfirmationDecision {
      const presentation = finishDestinationPresentation(reduceMotion, availability)
      const firstPresentation = !presentedKeys.has(key)
      if (firstPresentation) presentedKeys.add(key)
      const animate = firstPresentation && presentation.animateEntry && !animatedKeys.has(key)
      if (animate) animatedKeys.add(key)
      const announce = !announcedKeys.has(key) ? presentation.announcement : null
      if (announce) announcedKeys.add(key)
      return { animate, announce, presentation }
    },
    /** Records a later revision (for example after adding a stamp on the Done sheet) so remounts do not replay confirmation. */
    markPresented(key: string) {
      presentedKeys.add(key)
      announcedKeys.add(key)
    },
    hasAnimated(key: string) {
      return animatedKeys.has(key)
    },
    hasAnnounced(key: string) {
      return announcedKeys.has(key)
    },
    clear() {
      presentedKeys.clear()
      animatedKeys.clear()
      announcedKeys.clear()
    },
  }
}

/**
 * Module-scope confirmation guard shared across DoneSheet remounts (for example deep links
 * opening `/done` again or view remounts for the same saved revision).
 */
export const doneSheetConfirmation = createFinishConfirmation()

export type StampFailureKind = 'failed' | 'deleted' | 'changed'
export type StampAction = 'add' | 'remove'

export type StampFeedback = {
  kind: StampFailureKind
  stamp: KeepsakeStamp
  title: string
  detail: string
  canRetry: boolean
}

/**
 * User-facing feedback when adding or removing an optional stamp on the Done sheet fails.
 * A storage failure keeps the saved drawing intact and lets the child or caregiver retry
 * that exact stamp; a deleted or replaced drawing never offers Retry to revive or overwrite it.
 */
export function stampFailureFeedback(
  kind: StampFailureKind,
  stamp: KeepsakeStamp,
  action: StampAction = 'add',
  availability: FinishDestinationAvailability = 'in-my-drawings',
): StampFeedback {
  const verb = action === 'remove' ? 'removed' : 'added'
  if (kind === 'deleted') {
    return {
      kind,
      stamp,
      title: 'This drawing isn’t here anymore.',
      detail: `The stamp was not ${verb}. Go back to My drawings to pick another picture.`,
      canRetry: false,
    }
  }
  if (kind === 'changed') {
    return {
      kind,
      stamp,
      title: 'This drawing changed somewhere else.',
      detail: `The stamp was not ${verb}. Go back to My drawings to see the newer drawing.`,
      canRetry: false,
    }
  }
  const savedWhere = availability === 'in-my-drawings' ? 'Your drawing is still saved in My drawings.' : 'Your drawing is still saved.'
  return {
    kind,
    stamp,
    title: action === 'remove' ? 'Couldn’t remove the stamp.' : 'Couldn’t save the stamp.',
    detail: action === 'remove'
      ? `${savedWhere} Try removing the stamp again.`
      : `${savedWhere} Try adding the stamp again.`,
    canRetry: true,
  }
}

export type DoneSheetLayout = {
  twoColumn: boolean
  stackedActions: boolean
  previewSide: number
  destinationThumbSide: number
  flightDistance: number
}

/**
 * Responsive layout for the Done sheet across 390px and 1280px viewports in both orientations
 * and with large text. Wide landscape splits preview/destination and controls into two columns;
 * large text or narrow widths stack controls vertically so labels stay readable and reachable.
 */
export function doneSheetLayout({ width, height, fontScale }: {
  width: number
  height: number
  fontScale: number
}): DoneSheetLayout {
  const largeText = fontScale >= theme.layout.stackedHeaderFontScale
  const landscape = width > height
  const twoColumn = landscape && width >= 600 && !largeText
  const contentWidth = Math.min(width, twoColumn ? 860 : theme.sample.maxContentWidth)
  const horizontalPadding = theme.space.lg * 2
  const innerWidth = Math.max(theme.target.child * 2, contentWidth - horizontalPadding)
  const columnWidth = twoColumn ? Math.floor((innerWidth - theme.space.xl) / 2) : innerWidth
  const maxPreview = twoColumn
    ? Math.min(theme.layout.keepsakePreviewMax, columnWidth - theme.space.md, Math.max(120, height * 0.42))
    : Math.min(theme.layout.keepsakePreviewMax, columnWidth - theme.space.xl, Math.max(120, height * 0.28))
  const previewSide = Math.max(96, Math.floor(maxPreview))
  const destinationThumbSide = Math.max(44, Math.min(56, Math.floor(previewSide * 0.3)))
  const stackedActions = largeText || columnWidth < 340
  const flightDistance = Math.max(48, Math.min(120, Math.round(previewSide * 0.48)))
  return { twoColumn, stackedActions, previewSide, destinationThumbSide, flightDistance }
}
