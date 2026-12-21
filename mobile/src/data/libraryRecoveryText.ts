// What the galleries say when drawings are held back. Shared by the 1.x screen (mobile/App.tsx) and 2.0 My drawings.
// Truthful and safe: nothing here advises clearing work, and while unfinished library work blocks writes (a backup
// restore can't run either) nothing points to Restore. Every screen that shows it keeps Try again and a way out.
import type { LibraryReplayRepairReason } from './libraryReplay'

export type LibraryRecoveryText = { title: string; detail: string; offerRestore: boolean }

/** For a save, read or Delete that failed without a known cause: a full device is the one a person can fix. */
export const checkSpace = 'Check that there’s space on this device and try again'

/** `reason` set: unfinished library work holds drawings back. Unset: single drawings couldn't be read. */
export function libraryRecoveryText(reason: LibraryReplayRepairReason | undefined, someShown: boolean): LibraryRecoveryText {
  if (reason === 'corrupt-clear-marker') {
    return {
      title: someShown ? 'Some drawings are on hold.' : 'My drawings are on hold.',
      detail: 'We can’t tell how far Clear all got on this device. Your drawings are hidden for now. Try again in a moment, or go back.',
      offerRestore: false,
    }
  }
  if (reason === 'insufficient-space') {
    return {
      title: someShown ? 'Some drawings are waiting for space.' : 'My drawings are waiting for space.',
      detail: 'This device is full. Free up some space, then try again.',
      offerRestore: false,
    }
  }
  if (reason === 'lesson-conflict') {
    return {
      title: 'A lesson wasn’t restored.',
      detail: 'We couldn’t tell how the lesson in the backup matches the lesson here. The lesson drawing on this device and its step stayed as they were.',
      offerRestore: false,
    }
  }
  if (reason) {
    return {
      title: someShown ? 'Some drawings are still updating.' : 'My drawings are still updating.',
      detail: someShown
        ? 'Some drawings can’t open until the update finishes. Try again in a moment.'
        : 'We couldn’t finish checking your drawings. Try again in a moment, or go back.',
      offerRestore: false,
    }
  }
  return someShown
    ? { title: 'Some drawings couldn’t open.', detail: 'Your other drawings are safe. Try again, or restore a backup in Grown-ups.', offerRestore: true }
    : { title: 'My drawings couldn’t load.', detail: `${checkSpace}, or restore a backup in Grown-ups.`, offerRestore: true }
}

export type LegacyGalleryProblem = {
  reason?: LibraryReplayRepairReason
  drawingsFailed?: boolean
  settingsFailed?: boolean
}

/** The 1.x gallery has Retry and Back. A failed settings read must not hide an unrelated drawing failure. */
export function legacyGalleryProblemText(problem: LegacyGalleryProblem, someShown: boolean) {
  const { reason, drawingsFailed, settingsFailed } = problem
  const text = libraryRecoveryText(reason, someShown)
  if (reason === 'corrupt-clear-marker') return `${text.title} ${text.detail}`
  if (settingsFailed) {
    const drawings = drawingsFailed ? `${text.title} ` : ''
    return `${drawings}We couldn’t check all your favorites and lesson progress. Try again in a moment, or go back.`
  }
  if (text.offerRestore) return `${text.title} Try again in a moment, or go back.`
  return `${text.title} ${text.detail}`
}
