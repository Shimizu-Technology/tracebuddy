// What the galleries say when drawings are held back. Shared by the 1.x screen (mobile/App.tsx) and 2.0 My drawings.
// Truthful and safe: nothing here advises clearing work, and while unfinished library work blocks writes (a backup
// restore can't run either) nothing points to Restore. Every screen that shows it keeps Try again and a way out.
import type { LibraryReplayRepairReason } from './libraryReplay'

export type LibraryRecoveryText = { title: string; detail: string; offerRestore: boolean }

/** `reason` set: unfinished library work holds drawings back. Unset: single drawings couldn't be read. */
export function libraryRecoveryText(reason: LibraryReplayRepairReason | undefined, someShown: boolean): LibraryRecoveryText {
  if (reason === 'corrupt-clear-marker') {
    return {
      title: someShown ? 'Some drawings are on hold.' : 'My drawings are on hold.',
      detail: 'We can’t tell how far Clear all got on this device. Your drawings are hidden for now. Try again in a moment, or go back.',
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
    : { title: 'My drawings couldn’t load.', detail: 'Check that there’s space on this device and try again, or restore a backup in Grown-ups.', offerRestore: true }
}
