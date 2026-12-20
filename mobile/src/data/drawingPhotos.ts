import * as FileSystem from 'expo-file-system/legacy'
import * as ImagePicker from 'expo-image-picker'
import { Alert, Linking } from 'react-native'

import { photoAccessAllowed } from '../../practiceModel'
import type { UploadedImage } from '../../practiceStorageModel'
import { keepDrawingImages } from './drawingImageFiles'
import { currentLocalWork } from './localClearAdmission'
import { previousWorkStorage } from './nativeStorage'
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

function extension(value: string | null | undefined) {
  const name = value?.split(/[?#]/, 1)[0]?.split('/').pop() ?? ''
  let decoded = name
  try { decoded = decodeURIComponent(name) } catch { /* The original filename can still have a valid extension. */ }
  return /[^/.]\.([a-zA-Z0-9]{1,8})$/.exec(decoded)?.[1]?.toLowerCase()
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
  const uri = photo.uri.startsWith(directory) ? photo.uri
    : `${directory}${createPracticeSessionId()}.${extension(photo.fileName) ?? extension(photo.uri) ?? 'jpg'}`
  const release = keepDrawingImages([uri])
  try {
    if (uri !== photo.uri) {
      await previousWorkStorage.queuePreviousWorkWrite(async () => {
        await FileSystem.makeDirectoryAsync(directory, { intermediates: true })
        if (!isCurrent()) return
        await FileSystem.copyAsync({ from: photo.uri, to: uri })
      })
    }
    if (!isCurrent()) {
      await release()
      return null
    }
    return { photo: { uri, name: photoDrawingName, width: photo.width, height: photo.height }, release }
  } catch (error) {
    await release()
    if (!isCurrent()) return null
    throw error
  } finally {
    await discardPickedPhoto(photo.uri)
  }
}

// Saving to Photos goes only through the grown-up decision and the native TraceBuddyActions gate
// (src/features/photos). There is deliberately no direct Photos write here.
