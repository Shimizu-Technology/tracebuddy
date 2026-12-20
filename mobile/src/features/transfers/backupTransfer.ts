import { DrawingRestoreNeedsConfirmation, pickDrawingBackup, prepareDrawingBackup, restoreDrawingBackup, shareDrawingBackup } from '../../data/drawingBackup'
import { DrawingBackupError, DrawingPhotoReadError, DrawingRestoreWriteError, maxDrawingBackupMiB } from '../../data/drawingBackupModel'
import { drawingRestoreDetails, drawingRestoreText } from '../../data/drawingRestoreText'
import { isLibraryReplayRepairError } from '../../data/libraryReplay'
import { libraryRecoveryText } from '../../data/libraryRecoveryText'
import type { TransferRequest } from '../../../../shared/transferApproval'

export type PickedDrawingBackup = NonNullable<Awaited<ReturnType<typeof pickDrawingBackup>>>

export const backupContents = 'Backups include saved drawings, available photos used in them, lesson progress, and favorites.'

export function drawingCount(count: number) {
  return `${count} ${count === 1 ? 'drawing' : 'drawings'}`
}

const unreadableRecoveryRecord = 'Nothing was restored. Open Recently Deleted in Grown-ups. Try again there, or remove the unreadable drawing before you restore this backup.'
const unreadableDrawing = 'A saved drawing could not be read. Open My drawings and try again.'

const messages = {
  backup: {
    invalid: unreadableDrawing,
    'too-large': `Your library is larger than TraceBuddy’s ${maxDrawingBackupMiB} MB backup limit. You can save individual drawings to Photos from My drawings.`,
    'unreadable-deleted': unreadableDrawing,
  },
  restore: {
    invalid: 'Choose a drawings backup made by TraceBuddy.',
    'too-large': `This file is larger than TraceBuddy’s ${maxDrawingBackupMiB} MB restore limit. Choose a smaller backup.`,
    'unreadable-deleted': 'Nothing was restored. A photo couldn’t be read. Try the same backup again.',
  },
}

export function backupProblem(action: 'backup' | 'restore', error: unknown) {
  const title = action === 'backup' ? 'Could not back up drawings' : 'Could not restore drawings'
  if (action === 'restore' && error instanceof DrawingBackupError && error.reason === 'unreadable-deleted' && error.unreadableRecoveryRecords > 0) {
    return { title, detail: unreadableRecoveryRecord }
  }
  if (error instanceof DrawingRestoreNeedsConfirmation) {
    return { title: 'Confirm the restore again', detail: 'A drawing was removed from Recently Deleted. Choose the backup again to review what could come back.' }
  }
  const blocked = isLibraryReplayRepairError(error) ? error
    : error instanceof DrawingRestoreWriteError && isLibraryReplayRepairError(error.cause) ? error.cause : undefined
  if (blocked) {
    const done = error instanceof DrawingRestoreWriteError ? drawingRestoreDetails(error.result) : ''
    return { title, detail: [done, libraryRecoveryText(blocked.reason, false).detail].filter(Boolean).join(' ') }
  }
  if (error instanceof DrawingPhotoReadError) {
    return { title, detail: 'A photo on this device couldn’t be read right now. Nothing was restored or removed. Try the same backup again.' }
  }
  if (error instanceof DrawingBackupError) return { title, detail: messages[action][error.reason] }
  if (error instanceof DrawingRestoreWriteError) {
    const retry = error.cause instanceof DrawingPhotoReadError
      ? 'A photo couldn’t be read right now. Try the same backup again.'
      : 'Try the same file again when there’s space on this device.'
    return { title: 'Restore stopped', detail: [drawingRestoreDetails(error.result), retry].filter(Boolean).join(' ') }
  }
  return { title, detail: action === 'backup'
    ? 'Check that file sharing is available and there’s space on this device, then try again.'
    : 'Check that the backup is available in Files and there’s space on this device, then choose it again.' }
}

export function backupTransfer(size: { width: number; height: number }): TransferRequest {
  return {
    action: 'backup',
    async prepare() {
      const backup = await prepareDrawingBackup(size)
      const count = backup.count === 0 ? 'There are no saved drawings. You can still back up lesson progress and favorites.' : `This backup has ${drawingCount(backup.count)}.`
      const missing = backup.missingPhotos ? ` ${backup.missingPhotos} ${backup.missingPhotos === 1 ? 'photo is' : 'photos are'} missing from this copy.` : ''
      return {
        // A unique revision names this immutable JSON snapshot, which may be up to 32 MB.
        item: { itemId: backup.name, revision: backup.id },
        title: 'Back up your drawings?',
        detail: `${count} ${backupContents}${missing} The backup can leave this device if you send it to someone or save it in a folder that syncs, such as iCloud Drive or Google Drive.`,
        confirmLabel: 'Open share sheet',
        async execute(commit) { await shareDrawingBackup(backup, commit) },
      }
    },
    failure: (error) => backupProblem('backup', error),
  }
}

export function restoreTransfer(selection: PickedDrawingBackup): TransferRequest {
  return {
    action: 'restore',
    prepare: () => ({
      item: { itemId: selection.name, revision: selection.id },
      title: 'Restore this backup?',
      detail: `${selection.name}. ${selection.date} · ${drawingCount(selection.backup.drawings.length)}. ${backupContents} Drawings and other items you permanently removed could come back. Restoring adds items to TraceBuddy on this device. The original backup stays where you chose it.`,
      confirmLabel: 'Restore this backup',
      async execute(commit) {
        const result = await restoreDrawingBackup(selection.backup, commit)
        if (!result) return
        const { title, message } = drawingRestoreText(result)
        return { title, detail: message }
      },
    }),
    failure: (error) => backupProblem('restore', error),
  }
}
