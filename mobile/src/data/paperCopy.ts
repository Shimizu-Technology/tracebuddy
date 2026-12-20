import * as FileSystem from 'expo-file-system/legacy'
import { Image } from 'react-native'

import type { OperationGuard } from '../../practiceOperations'
import { photoHandoff } from '../features/paper/usePhotoLease'
import { isDrawingImageFile } from './drawingBackupModel'
import { currentDrawingImageUri } from './drawingPhotos'
import { isCompleteImageFile } from './imageCompleteness'
import { previousWorkStorage } from './nativeStorage'
import { preparePaperCopy } from './paperCopyModel'
import type { PreparePaperCopyOutcome } from './paperCopyModel'
import { createPracticeSessionId, rebasePracticeImageUri } from './practiceSource'

async function isSavedPaperPhotoReadable(savedUri: string) {
  const uri = rebasePracticeImageUri(savedUri, FileSystem.documentDirectory)
  if (!isDrawingImageFile(uri, FileSystem.documentDirectory)) return false
  const info = await FileSystem.getInfoAsync(uri)
  if (!info.exists || info.isDirectory || info.size === 0) return false
  const read = (position: number, length: number) =>
    FileSystem.readAsStringAsync(uri, { encoding: FileSystem.EncodingType.Base64, position, length })
  if (!await isCompleteImageFile(info.size, read)) return false
  return await new Promise<boolean>((resolve) =>
    Image.getSize(uri, (width, height) => resolve(width > 0 && height > 0), () => resolve(false)))
}

/**
 * Prepares a separate editable copy of a saved paper keepsake on this device.
 * Validates the keepsake record, photo file completeness/decode, library admission and free space
 * before handing off the photo lease to Draw.
 */
export function prepareSavedPaperCopy(
  keepsakeId: string,
  isCurrent: OperationGuard,
): Promise<PreparePaperCopyOutcome> {
  return preparePaperCopy(keepsakeId, isCurrent, {
    readKeepsake: (id) => previousWorkStorage.queuePreviousWorkWrite(() => previousWorkStorage.readSessionInQueue(id)),
    admitWrite: () => previousWorkStorage.queuePreviousWorkWrite(() => previousWorkStorage.admitSessionInQueue(createPracticeSessionId())),
    isPhotoReadable: isSavedPaperPhotoReadable,
    freeDiskBytes: () => FileSystem.getFreeDiskStorageAsync().catch(() => null),
    resolveUri: currentDrawingImageUri,
    handOffPhoto: (uri) => photoHandoff.handOff(uri),
  })
}
