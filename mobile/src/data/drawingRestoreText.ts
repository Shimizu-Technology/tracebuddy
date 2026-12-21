// What Grown-ups says after a restore: one sentence for each thing that happened, then what to do about anything left.
import type { DrawingRestoreResult } from './drawingBackupModel'

const drawings = (count: number) => `${count} ${count === 1 ? 'drawing' : 'drawings'}`

export function drawingRestoreDetails(result: DrawingRestoreResult) {
  const { added, updated, unchanged, skipped, conflicts, restartConflicts, recordConflicts = 0, incomplete, missingPhotos, deferred = 0, unfinished, settingsFailed, recentlyDeleted = 0 } = result
  const details = []
  if (added) details.push(`Added ${drawings(added)}.`)
  if (updated) details.push(`Updated ${drawings(updated)}.`)
  if (unchanged) details.push(`Kept ${drawings(unchanged)} already on this device.`)
  if (recentlyDeleted) details.push(`Left out ${drawings(recentlyDeleted)} because ${recentlyDeleted === 1 ? 'it’s' : 'they’re'} in Recently Deleted on this device.`)
  if (deferred) details.push(`${drawings(deferred)} ${deferred === 1 ? 'is' : 'are'} still waiting because a photo couldn’t be opened.`)
  if (skipped) details.push(`Skipped ${drawings(skipped)} because a photo in the backup is missing or unreadable. ${skipped === 1 ? 'The version' : 'The versions'} on this device ${skipped === 1 ? 'is' : 'are'} safe.`)
  const left = conflicts - restartConflicts - recordConflicts
  if (left) details.push(`Left out ${left} lesson ${left === 1 ? 'drawing' : 'drawings'} because we couldn’t tell how ${left === 1 ? 'it matches' : 'they match'} the lesson here.`)
  if (restartConflicts) details.push(`${restartConflicts === 1 ? 'A lesson was' : `${restartConflicts} lessons were`} started again in the backup, but we couldn’t tell how that matches the lesson here.`)
  if (recordConflicts) details.push(`Part of the backup is damaged, so we couldn’t tell how ${recordConflicts === 1 ? 'a lesson in it matches' : `${recordConflicts} lessons in it match`} the lesson here.`)
  if (conflicts) {
    details.push(conflicts === 1
      ? 'The lesson drawing on this device and its step stayed as they were.'
      : 'The lesson drawings on this device and their steps stayed as they were.')
  }
  if (incomplete) details.push(`${drawings(incomplete)} here ${incomplete === 1 ? 'has' : 'have'} a missing or unreadable photo.`)
  if (missingPhotos) details.push(missingPhotos === 1 ? 'One photo couldn’t be restored.' : `${missingPhotos} photos couldn’t be restored.`)
  if (unfinished) details.push(`${drawings(unfinished)} not restored yet.`)
  if (settingsFailed) details.push('Favorites and lesson progress couldn’t be saved.')
  return details.join(' ')
}

/** The message for a restore that reached the end of the file. */
export function drawingRestoreText(result: DrawingRestoreResult) {
  const { skipped, conflicts, incomplete, settingsFailed, recentlyDeleted, deferred = 0, retryablePhotos = 0, photoReadFailed } = result
  const photoWaiting = Boolean(deferred || retryablePhotos || photoReadFailed)
  const waitingCount = deferred + (retryablePhotos || (photoReadFailed ? skipped + incomplete : 0))
  const needsNewBackup = skipped + incomplete > retryablePhotos
  const next = [
    recentlyDeleted && `To bring ${recentlyDeleted === 1 ? 'it' : 'them'} back, open Recently Deleted in Grown-ups.`,
    settingsFailed && 'Restore the same file again to finish.',
    photoWaiting && `Try the same backup again. If ${waitingCount === 1 ? 'it still doesn’t' : 'they still don’t'} come back, the photo may not open on this device.`,
    needsNewBackup && 'To bring the photos back, make a new backup on a device that still has them.',
  ].filter(Boolean)
  return {
    title: next.length || conflicts ? 'Some things weren’t restored' : 'Restore complete',
    message: [drawingRestoreDetails(result) || 'There were no drawings to add.', ...next].join(' '),
  }
}
