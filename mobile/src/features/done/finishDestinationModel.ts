import type { KeepsakeStamp } from '../../../finishFindModel'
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
 * Coordinates the Done save lifecycle on the drawing screen:
 * - Synchronous re-entry guard: repeated Done taps while a save is in flight never start a duplicate confirmation.
 * - Supersession and cancellation guard: only the latest active attempt can confirm; stale or canceled attempts
 *   can never emit a late "saved" confirmation or double animation.
 * - Failed saves keep the canvas intact and return to a retryable `failed` state without confirming.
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

export type FinishDestinationPresentation = {
  mode: 'still' | 'animated'
  animateEntry: boolean
  statusLabel: string
  detailLabel: string
  destinationLabel: string
  announcement: string
}

/**
 * Presentation contract for showing the finished thumbnail entering My drawings.
 * Reduce Motion gets a still equivalent with the same clear "Saved to My drawings" state.
 */
export function finishDestinationPresentation(reduceMotion: boolean): FinishDestinationPresentation {
  return {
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

/**
 * Ensures each confirmed save key animates at most once (and never under Reduce Motion)
 * and announces the save result to VoiceOver once, even across re-renders, rotations,
 * or stamp changes.
 */
export function createFinishConfirmation() {
  let presentedKey: string | null = null
  let animatedKey: string | null = null
  let announcedKey: string | null = null

  return {
    confirm(key: string, reduceMotion: boolean): FinishConfirmationDecision {
      const presentation = finishDestinationPresentation(reduceMotion)
      const firstPresentation = presentedKey !== key
      if (firstPresentation) presentedKey = key
      const animate = firstPresentation && presentation.animateEntry && animatedKey !== key
      if (animate) animatedKey = key
      const announce = announcedKey !== key ? presentation.announcement : null
      if (announce) announcedKey = key
      return { animate, announce, presentation }
    },
    hasAnimated(key: string) {
      return animatedKey === key
    },
    hasAnnounced(key: string) {
      return announcedKey === key
    },
  }
}

export type StampFailureKind = 'failed' | 'deleted' | 'changed'

export type StampFeedback = {
  kind: StampFailureKind
  stamp: KeepsakeStamp
  title: string
  detail: string
  canRetry: boolean
}

/**
 * User-facing feedback when saving an optional stamp on the Done sheet fails.
 * A storage failure keeps the saved drawing intact and lets the child or caregiver retry
 * that exact stamp; a deleted or replaced drawing never offers Retry to revive or overwrite it.
 */
export function stampFailureFeedback(kind: StampFailureKind, stamp: KeepsakeStamp): StampFeedback {
  if (kind === 'deleted') {
    return {
      kind,
      stamp,
      title: 'This drawing was deleted.',
      detail: 'The stamp was not added.',
      canRetry: false,
    }
  }
  if (kind === 'changed') {
    return {
      kind,
      stamp,
      title: 'This drawing changed somewhere else.',
      detail: 'The stamp was not added. Go back to see the newer drawing.',
      canRetry: false,
    }
  }
  return {
    kind,
    stamp,
    title: 'Couldn’t save the stamp.',
    detail: 'Your drawing is still saved in My drawings. Try adding the stamp again.',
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
