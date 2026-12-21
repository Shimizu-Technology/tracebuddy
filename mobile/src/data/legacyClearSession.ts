// The 1.x screen's cached editor during a confirmed Clear all. mobile/App.tsx keeps the last opened drawing in a ref
// so Back can return to it. Once a grown-up confirms Clear all that copy is stale: Back must not mount it while the
// clear runs, and a committed clear that failed part way (and finishes on the next settle) must not leave it editable.
import { isLibraryReplayRepairError } from './libraryReplay'
import type { ClearLeftovers } from './previousWork'

const startAgainMessage = 'Pick a picture to start again.'
const repairFilesLeftDetail = 'This device couldn’t erase some repair files. TraceBuddy can’t open them.'
export const repairFilesLeftMessage = `${repairFilesLeftDetail} ${startAgainMessage}`
export const photoCacheLeftMessage = 'TraceBuddy couldn’t clear all cached photo previews. Deleting the app removes its cache.'

export function clearLeftoverMessage(leftovers: ClearLeftovers | undefined) {
  if (leftovers?.repairLeft && leftovers.cachesLeft) {
    return `${repairFilesLeftDetail}\n\n${photoCacheLeftMessage}\n\n${startAgainMessage}`
  }
  if (leftovers?.repairLeft) return repairFilesLeftMessage
  if (leftovers?.cachesLeft) return photoCacheLeftMessage
}

/** True only for a failure that proves nothing was removed: the clear marker never became durable. */
export function clearRemovedNothing(error: unknown) {
  return isLibraryReplayRepairError(error) && (error.reason === 'clear-not-started' || error.reason === 'clear-unreadable-drawing')
}

/**
 * Takes the cached drawing away at confirmation. `settle` hands it back only after a proven precommit failure, and
 * only when nothing else took its place meanwhile. Any other outcome, including a failure after the marker was
 * saved, leaves it gone: replay will finish removing it.
 */
export function beginLegacyClear<T>(cached: { current: T | null }) {
  const snapshot = cached.current
  cached.current = null
  return {
    settle(error?: unknown) {
      if (error !== undefined && clearRemovedNothing(error) && cached.current === null) cached.current = snapshot
      return cached.current
    },
  }
}

/** Back and other routes to cached artwork wait while a clear runs. */
export function cachedWorkReachable(clearInProgress: boolean) {
  return !clearInProgress
}
