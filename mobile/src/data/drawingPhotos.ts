import * as FileSystem from 'expo-file-system/legacy'
import * as ImagePicker from 'expo-image-picker'
import { Alert, Linking } from 'react-native'

import { photoAccessAllowed } from '../../practiceModel'
import type { UploadedImage } from '../../practiceStorageModel'
import { keepDrawingImages } from './drawingImageFiles'
import { currentLocalWork } from './localClearAdmission'
import { previousWorkStorage } from './nativeStorage'
import { sanitizeImportedPhotoToFile } from './photoSanitizer'
import { createPracticeSessionId, photoDrawingName, practiceImageFolder, rebasePracticeImageUri } from './practiceSource'

function showPermissionRecovery(canAskAgain: boolean, message: string) {
  Alert.alert('Photo permission needed', message, [
    { text: 'Cancel', style: 'cancel' },
    ...(!canAskAgain ? [{
      text: 'Open Settings',
      onPress: () => void Linking.openSettings().catch(() => Alert.alert('Open Settings', 'Choose TraceBuddy in Settings to change Photos access.')),
    }] : []),
  ])
}

export function currentDrawingImageUri(uri: string) {
  return rebasePracticeImageUri(uri, FileSystem.documentDirectory)
}

export async function discardPickedPhoto(uri: string) {
  const directory = FileSystem.cacheDirectory && `${FileSystem.cacheDirectory}ImagePicker/`
  if (directory && uri.startsWith(directory)) await FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => undefined)
}

export async function pickDrawingPhoto(): Promise<{ photo: UploadedImage; release: () => Promise<void> } | null> {
  const isCurrent = currentLocalWork()
  if (!isCurrent()) return null
  const permission = await ImagePicker.requestMediaLibraryPermissionsAsync()
  if (!isCurrent()) return null
  if (!photoAccessAllowed(permission)) {
    showPermissionRecovery(permission.canAskAgain, 'Allow photo access to pick a picture to draw.')
    return null
  }
  const result = await ImagePicker.launchImageLibraryAsync({
    mediaTypes: ['images'], quality: 1, allowsMultipleSelection: false,
  })
  if (result.canceled || !result.assets[0]) return null
  const photo = result.assets[0]
  if (!isCurrent()) {
    await discardPickedPhoto(photo.uri)
    return null
  }
  if (!FileSystem.documentDirectory) throw new Error('App storage is unavailable')
  const directory = `${FileSystem.documentDirectory}${practiceImageFolder}/`
  const baseName = createPracticeSessionId()
  // Pin both possible re-encoded extensions (.jpg or .png) before writing so an orphan sweep cannot touch the new file.
  const candidates = photo.uri.startsWith(directory)
    ? [photo.uri]
    : [`${directory}${baseName}.jpg`, `${directory}${baseName}.png`]
  const release = keepDrawingImages(candidates)
  let savedUri = photo.uri
  let savedWidth = photo.width
  let savedHeight = photo.height
  try {
    if (!photo.uri.startsWith(directory)) {
      const sanitized = await previousWorkStorage.queuePreviousWorkWrite(async () => {
        await FileSystem.makeDirectoryAsync(directory, { intermediates: true })
        if (!isCurrent()) return null
        return sanitizeImportedPhotoToFile(photo.uri, directory, baseName, { width: photo.width, height: photo.height })
      })
      if (!sanitized) {
        await release()
        return null
      }
      savedUri = sanitized.uri
      savedWidth = sanitized.width ?? photo.width
      savedHeight = sanitized.height ?? photo.height
    }
  } catch (error) {
    await release()
    if (!isCurrent()) return null
    throw error
  } finally {
    await discardPickedPhoto(photo.uri)
  }
  if (!isCurrent()) {
    await release()
    return null
  }
  return { photo: { uri: savedUri, name: photoDrawingName, width: savedWidth, height: savedHeight }, release }
}

// Saving to Photos goes only through the grown-up decision and the native TraceBuddyActions gate
// (src/features/photos). There is deliberately no direct Photos write here.
