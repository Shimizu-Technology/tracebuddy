import AsyncStorage from '@react-native-async-storage/async-storage'
import * as FileSystem from 'expo-file-system/legacy'

import { createOperationQueue, writeIfCurrent } from '../../practiceOperations'
import type { OperationGuard } from '../../practiceOperations'
import { createDrawingRecords, drawingRecordFolder } from './drawingRecords'
import { createArtFavoritePreference } from './favoritePreference'
import { createLibraryReplayStore, libraryReplayFolder } from './libraryReplay'
import { practiceImageFolder } from './practiceSource'
import { createPreviousWorkStorage } from './previousWork'
import { localSettingKeys } from './storageKeys'
import type { LocalSettingKey } from './storageKeys'

const directory = FileSystem.documentDirectory && `${FileSystem.documentDirectory}${drawingRecordFolder}/`
const files = directory ? createDrawingRecords({
  async list() {
    return (await FileSystem.getInfoAsync(directory)).exists ? FileSystem.readDirectoryAsync(directory) : []
  },
  exists: async (name) => (await FileSystem.getInfoAsync(directory + name)).exists,
  async read(name) {
    const uri = directory + name
    return (await FileSystem.getInfoAsync(uri)).exists ? FileSystem.readAsStringAsync(uri) : null
  },
  async write(name, value) {
    await FileSystem.makeDirectoryAsync(directory, { intermediates: true })
    await FileSystem.writeAsStringAsync(directory + name, value)
  },
  move: (from, to) => FileSystem.moveAsync({ from: directory + from, to: directory + to }),
  remove: (name) => FileSystem.deleteAsync(directory + name, { idempotent: true }),
}) : undefined

const replayDirectory = FileSystem.documentDirectory && `${FileSystem.documentDirectory}${libraryReplayFolder}/`
const libraryReplay = replayDirectory ? createLibraryReplayStore({
  async list(subdir) {
    const uri = subdir ? `${replayDirectory}${subdir}/` : replayDirectory
    return (await FileSystem.getInfoAsync(uri)).exists ? FileSystem.readDirectoryAsync(uri) : []
  },
  exists: async (path) => (await FileSystem.getInfoAsync(replayDirectory + path)).exists,
  async read(path) {
    const uri = replayDirectory + path
    return (await FileSystem.getInfoAsync(uri)).exists ? FileSystem.readAsStringAsync(uri) : null
  },
  async write(path, value) {
    const uri = replayDirectory + path
    const parent = uri.slice(0, uri.lastIndexOf('/') + 1)
    await FileSystem.makeDirectoryAsync(parent, { intermediates: true })
    await FileSystem.writeAsStringAsync(uri, value)
  },
  async moveNoOverwrite(from, to) {
    const fromUri = replayDirectory + from
    const toUri = replayDirectory + to
    if ((await FileSystem.getInfoAsync(toUri)).exists) {
      throw new Error(`Refusing to overwrite committed intent ${to}`)
    }
    const parent = toUri.slice(0, toUri.lastIndexOf('/') + 1)
    await FileSystem.makeDirectoryAsync(parent, { intermediates: true })
    // Destination does not exist on the same volume, so iOS moveItem and Android renameTo publish atomically.
    await FileSystem.moveAsync({ from: fromUri, to: toUri })
  },
  remove: (path) => FileSystem.deleteAsync(replayDirectory + path, { idempotent: true }),
  getFreeDiskSpace: () => FileSystem.getFreeDiskStorageAsync(),
}) : undefined

export const queueDrawingPreferencesOperation = createOperationQueue()

/**
 * Delete all removes settings only after its marker is durable, and checks they are gone. It runs inside the library
 * queue, sometimes already inside a preferences turn (a lesson restart or backup settles first), so it never
 * re-enters the preferences queue. The confirmed Delete all drains that queue before it starts.
 */
async function clearLocalSettingsInQueue() {
  await AsyncStorage.multiRemove(localSettingKeys)
  const left = (await AsyncStorage.multiGet(localSettingKeys)).filter(([, value]) => value !== null)
  if (left.length > 0) throw new Error('Some settings could not be removed')
}

const storedImageDirectory = FileSystem.documentDirectory && `${FileSystem.documentDirectory}${practiceImageFolder}/`

/**
 * The stored TraceBuddy images Clear all has always removed. Part of the durable clear: the marker retires only after
 * the folder is verifiably gone, so an interruption or failure retries on the next launch.
 */
async function clearStoredImagesInQueue() {
  if (!storedImageDirectory) return
  await FileSystem.deleteAsync(storedImageDirectory, { idempotent: true })
  if ((await FileSystem.getInfoAsync(storedImageDirectory)).exists) throw new Error('Stored images could not be removed')
}

export const previousWorkStorage = createPreviousWorkStorage(AsyncStorage, files, libraryReplay, {
  clearSettingsInQueue: clearLocalSettingsInQueue,
  clearImagesInQueue: clearStoredImagesInQueue,
})

export function readLocalSetting(key: LocalSettingKey) {
  return AsyncStorage.getItem(key)
}

export function writeLocalSetting(key: LocalSettingKey, serialize: () => string, isCurrent: OperationGuard) {
  return queueDrawingPreferencesOperation(() => writeIfCurrent(isCurrent, () => writeLocalSettingInQueue(key, serialize())))
}

export function writeLocalSettingInQueue(key: LocalSettingKey, value: string) {
  return AsyncStorage.setItem(key, value)
}

export const artFavoritePreference = createArtFavoritePreference(
  readLocalSetting,
  writeLocalSettingInQueue,
  queueDrawingPreferencesOperation,
)
