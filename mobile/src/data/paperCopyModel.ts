import type { OperationGuard } from '../../practiceOperations'
import type { PracticeSource, SavedPracticeSession } from '../../practiceStorageModel'
import { paperCopyPicture, paramsForSource, sourceForPicture } from './catalog'
import type { PictureParams } from './catalog'
import { newDrawing } from './drawingSession'
import { checkSpace } from './libraryRecoveryText'
import { isLibraryReplayRepairError } from './libraryReplay'
import {
  isPaperCopy,
  isPaperCopyId,
  isPaperCopySource,
  isUntouchedDraft,
  isUntouchedPaperCopy,
  paperCopyDrawingId,
  paperCopyDrawingTheme,
} from './paperCopyIdentity'
import { isPaperKeepsake } from './paperKeepsakeModel'
import type { PaperKeepsake } from './paperKeepsakeModel'
import { drawingTitle } from './practiceSource'

export {
  isPaperCopy,
  isPaperCopyId,
  isPaperCopySource,
  isUntouchedDraft,
  isUntouchedPaperCopy,
  paperCopyDrawingId,
  paperCopyDrawingTheme,
}

/** Require at least 1 MiB of free space before starting a new decorated copy so the child's first save has room. */
export const minFreeDiskBytesForPaperCopy = 1024 * 1024

export function paperCopyTitle(keepsake: Pick<PaperKeepsake, 'source' | 'title' | 'paperPhoto'>) {
  return `${drawingTitle(keepsake)} copy`
}

/**
 * Shared with `catalog.ts` (`paperCopyPicture` / `sourceForPicture` / `paramsForSource`) so paper copies built
 * directly and paper copies resolved from navigation params cannot drift apart.
 *
 * Older 2.0 builds compatibility:
 * - `guideOpacity` is set to `0.66` by `newDrawing()`, which is the maximum pre-#183 `normalizeSavedPracticeSession`
 *   allows (`clamp(..., 0.08, 0.66)`). Storing the base photo in `stickers` instead of `source.uploadedImage` would
 *   be a data-format change and unsafe on older builds, where Start over clears `stickers` and drops the photo.
 * - Pre-#183 `normalizePracticeSource` drops `uploadedImage` unless `source.kind === 'upload'`, and pre-#183
 *   `drawingTitle` / `DrawScreen` always format non-keepsake uploads as `"My photo copy"` with the guide-strength
 *   slider (omitting the slider only for `isBlankSource`, which drops `uploadedImage`). Keeping `source.kind = 'upload'`,
 *   `drawingSvg = ''` (preventing catalog art fallback), and `guideOpacity = 0.66` is already as close as an older
 *   2.0 build can safely render without a breaking data change.
 */
export function makePaperCopySource(
  keepsake: Pick<PaperKeepsake, 'source' | 'title' | 'paperPhoto'>,
  resolvedPhotoUri = keepsake.paperPhoto.uri,
): PracticeSource {
  const title = paperCopyTitle(keepsake)
  const { width, height } = keepsake.paperPhoto
  return sourceForPicture(
    paperCopyPicture(title, {
      uri: resolvedPhotoUri,
      name: title,
      ...(width ? { width } : {}),
      ...(height ? { height } : {}),
    }),
    '',
  )
}

export function makePaperCopyDrawing(
  keepsake: PaperKeepsake,
  resolvedPhotoUri = keepsake.paperPhoto.uri,
): SavedPracticeSession {
  return newDrawing(makePaperCopySource(keepsake, resolvedPhotoUri))
}

export function paramsForPaperCopy(
  keepsake: Pick<PaperKeepsake, 'source' | 'title' | 'paperPhoto'>,
  resolvedPhotoUri = keepsake.paperPhoto.uri,
): PictureParams {
  return paramsForSource(makePaperCopySource(keepsake, resolvedPhotoUri))
}

export type PaperCopyErrorReason = 'missing' | 'unreadable-photo' | 'storage-full' | 'failed'

export type PreparePaperCopyOutcome =
  | { kind: 'ready'; params: PictureParams; photoUri: string }
  | { kind: 'canceled' }
  | { kind: PaperCopyErrorReason }

export type PreparePaperCopyIO = {
  readKeepsake: (sessionId: string) => Promise<SavedPracticeSession | null>
  admitWrite: () => Promise<void>
  isPhotoReadable: (uri: string) => Promise<boolean>
  freeDiskBytes?: () => Promise<number | null>
  resolveUri: (uri: string) => string
  handOffPhoto: (uri: string) => void
}

export function isStorageFullError(error: unknown) {
  if (isLibraryReplayRepairError(error) && error.reason === 'insufficient-space') return true
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  return /\bENOSPC\b|no space left|disk full|storage full|out of space|not enough.*space/i.test(message)
}

/**
 * Checks that the original paper keepsake still exists, its photo file is readable, and the library can accept a new
 * drawing before handing off the photo lease to Draw. Never modifies the original or writes a drawing record.
 * Canceling via `isCurrent` at any point stops without handing off or opening Draw.
 */
export async function preparePaperCopy(
  keepsakeId: string,
  isCurrent: OperationGuard,
  io: PreparePaperCopyIO,
): Promise<PreparePaperCopyOutcome> {
  if (!isCurrent()) return { kind: 'canceled' }

  let saved: SavedPracticeSession | null
  try {
    saved = await io.readKeepsake(keepsakeId)
  } catch (error) {
    if (!isCurrent()) return { kind: 'canceled' }
    return { kind: isStorageFullError(error) ? 'storage-full' : 'failed' }
  }
  if (!isCurrent()) return { kind: 'canceled' }
  if (!saved || !isPaperKeepsake(saved)) return { kind: 'missing' }

  const photoUri = io.resolveUri(saved.paperPhoto.uri)
  let readable: boolean
  try {
    readable = await io.isPhotoReadable(photoUri)
  } catch (error) {
    if (!isCurrent()) return { kind: 'canceled' }
    return { kind: isStorageFullError(error) ? 'storage-full' : 'unreadable-photo' }
  }
  if (!isCurrent()) return { kind: 'canceled' }
  if (!readable) return { kind: 'unreadable-photo' }

  try {
    await io.admitWrite()
  } catch (error) {
    if (!isCurrent()) return { kind: 'canceled' }
    return { kind: isStorageFullError(error) ? 'storage-full' : 'failed' }
  }
  if (!isCurrent()) return { kind: 'canceled' }

  if (io.freeDiskBytes) {
    let freeBytes: number | null
    try {
      freeBytes = await io.freeDiskBytes()
    } catch {
      freeBytes = null
    }
    if (!isCurrent()) return { kind: 'canceled' }
    if (typeof freeBytes === 'number' && Number.isFinite(freeBytes) && freeBytes < minFreeDiskBytesForPaperCopy) {
      return { kind: 'storage-full' }
    }
  }

  if (!isCurrent()) return { kind: 'canceled' }
  io.handOffPhoto(photoUri)
  return { kind: 'ready', params: paramsForPaperCopy(saved, photoUri), photoUri }
}

export type PaperCopyErrorView = {
  title: string
  detail: string
  canRetry: boolean
}

export function paperCopyErrorView(reason: PaperCopyErrorReason): PaperCopyErrorView {
  if (reason === 'missing') {
    return {
      title: 'This photo isn’t here anymore.',
      detail: 'Go back to My drawings to pick another picture.',
      canRetry: false,
    }
  }
  if (reason === 'unreadable-photo') {
    return {
      title: 'This photo couldn’t be read.',
      detail: 'Your original photo wasn’t changed. Try again, or go back.',
      canRetry: true,
    }
  }
  if (reason === 'storage-full') {
    return {
      title: 'Not enough space to make a copy.',
      detail: 'Free up some space on this device, then try again. Your original photo wasn’t changed.',
      canRetry: true,
    }
  }
  return {
    title: 'Couldn’t open a copy right now.',
    detail: `${checkSpace}. Your original photo wasn’t changed.`,
    canRetry: true,
  }
}
