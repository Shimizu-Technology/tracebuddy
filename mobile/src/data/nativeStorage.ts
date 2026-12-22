import AsyncStorage from '@react-native-async-storage/async-storage'
import * as FileSystem from 'expo-file-system/legacy'
import { Image } from 'expo-image'
import { AppState, Platform } from 'react-native'

import type { PersistedRestoreReceipt } from '../../../shared/transferApproval'
import { paperReviewModule } from '../../modules/tracebuddy-ar/src/TraceBuddyPaperReview'
import { clearNativeTemporaryFiles, nativePhotoSanitizer } from '../../modules/tracebuddy-actions/src/TraceBuddyActions'
import { createOperationQueue, writeIfCurrent } from '../../practiceOperations'
import type { OperationGuard } from '../../practiceOperations'
import { sideFitEnabled } from '../devKit'
import { createDrawingRecords, drawingRecordFolder } from './drawingRecords'
import { createDrawingToolPreference } from './drawingToolPreferences'
import { createArtFavoritePreference } from './favoritePreference'
import { createLibraryReplayStore, LibraryReplayRepairError, libraryReplayFolder } from './libraryReplay'
import { localWorkAllowed, notifyLocalClearDeleting } from './localClearAdmission'
import { parsePendingRestoreReceipt, serializePendingRestoreReceipt } from './localSettings'
import {
  base64ToBytes, bytesToBase64, inspectImageBytes, isCleanPhotoBytes,
  maxPhotoPixelSide, photoJpegQuality, stripJpegOrPngMetadata,
} from './photoMetadata'
import { createPracticeSessionId, drawingImageFolders, drawingImagePath, rebasePracticeImageUri } from './practiceSource'
import { createPreviousWorkStorage } from './previousWork'
import type { DeletedPhotoFiles } from './recentlyDeleted'
import { isReefPicture, postcardFileOwner, PostcardSpaceError, reefFileKind } from './reefPostcardRecord'
import { createReefScenePersistence, isFilePointer } from './reefScenePersistence'
import { isDamagedLegacyReef, parseScene, referencedPostcards } from './reefSceneRecord'
import type { Scene } from './reefSceneRecord'
import { localSettingKeys, pendingRestoreReceiptKey, reefSceneKey } from './storageKeys'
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
  async stat(name) {
    const info = await FileSystem.getInfoAsync(directory + name)
    return info.exists ? { size: info.size, modificationTime: info.modificationTime } : null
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
export const backupStagingDirectory = FileSystem.cacheDirectory && `${FileSystem.cacheDirectory}drawing-backup-staging/`

const recipientReadWindowSeconds = 60 * 60
const backupHandoff = (name: string) => name.startsWith('drawing-backup-') && name !== 'drawing-backup-staging'
const generatedCaches = new Set(['drawing-backup-staging', 'clean-photo-export', 'Print', 'ImagePicker', 'Camera', 'TraceBuddyCamera', 'DocumentPicker'])

async function cacheEntries(directory: string) {
  return (await FileSystem.getInfoAsync(directory)).exists ? FileSystem.readDirectoryAsync(directory) : []
}

async function removeVerified(uri: string) {
  const failure = await FileSystem.deleteAsync(uri, { idempotent: true }).then(() => undefined, (error: unknown) => error)
  if ((await FileSystem.getInfoAsync(uri)).exists) throw failure ?? new Error('Some private files could not be removed')
}

/** Startup cleanup in the library queue, before review or drawing writes can resume. */
export async function sweepExpiredHandoffsInQueue(nowSeconds = Date.now() / 1000) {
  // Only the native camera uses this folder. Kept photos have their own file in Documents.
  const cache = FileSystem.cacheDirectory
  if (sideFitEnabled && Platform.OS === 'ios' && cache) {
    await removeVerified(cache + 'TraceBuddyCamera/').catch(() => undefined)
  }
  // Startup never deletes reef files (#248): only a grown-up's removal or Clear all does.
  // A chooser may return before the selected app reads its URI. Sweep only old handoffs.
  if (!cache) return
  const printDirectory = `${cache}Print/`
  const handoffs = [
    ...(await cacheEntries(cache)).filter(backupHandoff).map((name) => cache + name),
    ...(await cacheEntries(printDirectory)).filter((name) => name.endsWith('.pdf')).map((name) => printDirectory + name),
  ]
  for (const uri of handoffs) {
    const info = await FileSystem.getInfoAsync(uri).catch(() => null)
    if (info?.exists && info.modificationTime > 0 && nowSeconds - info.modificationTime >= recipientReadWindowSeconds) {
      await FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => undefined)
    }
  }
}

const isAppActive = () => AppState?.currentState === 'active' || AppState?.currentState == null

function waitForAndroidActive() {
  if (Platform.OS !== 'android' || isAppActive() || typeof AppState?.addEventListener !== 'function') {
    return Promise.resolve()
  }
  return new Promise<void>((resolve) => {
    let done = false
    const finish = () => {
      if (done) return
      done = true
      subscription.remove()
      resolve()
    }
    const subscription = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'active') finish()
    })
    // Re-check in case AppState became active before the listener attached.
    if (isAppActive()) finish()
  })
}

async function clearPrivateCachesInQueue() {
  const cache = FileSystem.cacheDirectory
  if (cache) {
    // Print includes PDFs made by earlier builds. ImagePicker and Camera contain original app-cache copies.
    const owned = (name: string) => generatedCaches.has(name) || backupHandoff(name) || name.startsWith('ReactNative-snapshot-image')
    for (const name of (await cacheEntries(cache)).filter(owned)) await removeVerified(cache + name)
    if ((await cacheEntries(cache)).some(owned)) throw new Error('Some private cache files could not be removed')
  }
  await clearNativeTemporaryFiles()
}

const maxExpoImageClearAttempts = 6

async function clearExpoImageCacheInQueue(waitIfBackground = true) {
  if (Platform.OS !== 'ios' && Platform.OS !== 'android') return false
  const cache = FileSystem.cacheDirectory
  const diskDirectory = Platform.OS === 'ios' ? 'com.hackemist.SDImageCache/default/' : 'image_manager_disk_cache/'
  async function clearImageCache() {
    const diskCleared = await Image.clearDiskCache().catch(() => false)
    const memoryCleared = await Image.clearMemoryCache().catch(() => false)
    return diskCleared && memoryCleared && (!cache || (await cacheEntries(cache + diskDirectory)).length === 0)
  }
  // On Android, backing out destroys the Activity so expo-image's clearDiskCache returns false immediately
  // and Alert.alert has no Activity to attach to. Wait for an active Activity while the clear marker is still
  // on disk (if the OS kills the process meanwhile, next-launch startup recovery finishes it while active).
  // Give a genuine active failure one more try, and cap total attempts so a broken wait cannot loop forever.
  // Old previews are never read back into the cleared library.
  let activeFailures = 0
  for (let attempts = 0; activeFailures < 2 && attempts < maxExpoImageClearAttempts; attempts += 1) {
    if (waitIfBackground) await waitForAndroidActive()
    if (await clearImageCache().catch(() => false)) return false
    if (Platform.OS === 'android' && !isAppActive()) {
      if (!waitIfBackground) return true
      continue
    }
    activeFailures += 1
  }
  return true
}

/**
 * Delete all removes settings only after its marker is durable, and checks they are gone. It runs inside the library
 * queue, sometimes already inside a preferences turn (a lesson restart or backup settles first), so it never
 * re-enters the preferences queue. The confirmed Delete all drains that queue before it starts.
 */
async function clearLocalSettingsInQueue(kept: readonly string[]) {
  const keys = localSettingKeys.filter((key) => !kept.includes(key))
  await AsyncStorage.multiRemove(keys)
  const left = (await AsyncStorage.multiGet(keys)).filter(([, value]) => value !== null)
  if (left.length > 0) throw new Error('Some settings could not be removed')
}

/**
 * The stored TraceBuddy images Clear all has always removed. Part of the durable clear: the marker retires only after
 * the folder is verifiably gone, so an interruption or failure retries on the next launch. Images of drawings that stay
 * are left in it. While a drawing that stays can't be read, its images aren't known, so the clear holds before this.
 */
async function clearStoredImagesInQueue(kept: readonly string[]) {
  let failure: unknown
  let failed = false
  try {
    await clearPrivateCachesInQueue()
    if (FileSystem.documentDirectory) {
      const uris = new Set(kept.map((uri) => rebasePracticeImageUri(uri, FileSystem.documentDirectory)))
      for (const folder of drawingImageFolders) {
        const directory = `${FileSystem.documentDirectory}${folder}/`
        const info = () => FileSystem.getInfoAsync(directory)
        const listUnused = async () => (await info()).exists
          ? (await FileSystem.readDirectoryAsync(directory)).map((name) => directory + name).filter((uri) => !uris.has(uri)) : []
        if ([...uris].some((uri) => uri.startsWith(directory))) {
          for (const uri of await listUnused()) await FileSystem.deleteAsync(uri, { idempotent: true })
          if ((await listUnused()).length > 0) throw new Error('Stored images could not be removed')
        } else {
          await FileSystem.deleteAsync(directory, { idempotent: true })
          if ((await info()).exists) throw new Error('Stored images could not be removed')
        }
      }
    }
  } catch (error) {
    failure = error
    failed = true
  }
  const cachesLeft = await clearExpoImageCacheInQueue(!failed)
  if (failed) throw failure
  return cachesLeft
}

const stagedPhoto = replayDirectory && `${replayDirectory}staging/recently-deleted-photo/photo.pending`
const base64 = { encoding: FileSystem.EncodingType.Base64 }

async function cleanDeletedPhotoBytes(sourceUri: string, rawBase64: string): Promise<string> {
  if (!rawBase64) return rawBase64
  const rawBytes = base64ToBytes(rawBase64)
  if (rawBytes.length === 0 || isCleanPhotoBytes(rawBytes)) return rawBase64
  const report = inspectImageBytes(rawBytes)
  if (!report.hasMetadata) return rawBase64
  if (nativePhotoSanitizer) {
    const clean = await nativePhotoSanitizer.sanitizeImageToBase64(sourceUri, maxPhotoPixelSide, photoJpegQuality).catch(() => null)
    if (clean?.base64 && isCleanPhotoBytes(base64ToBytes(clean.base64))) return clean.base64
  }
  const stripped = stripJpegOrPngMetadata(rawBytes)
  return stripped ? bytesToBase64(stripped.bytes) : rawBase64
}

/** Photos by their place under Documents. A restored one appears whole: it is read back before the move that publishes it. */
const photoFiles: DeletedPhotoFiles | undefined = FileSystem.documentDirectory && stagedPhoto ? {
  path: (uri) => drawingImagePath(uri, FileSystem.documentDirectory),
  exists: async (path) => (await FileSystem.getInfoAsync(FileSystem.documentDirectory + path)).exists,
  async read(path) {
    const uri = FileSystem.documentDirectory + path
    const raw = await FileSystem.readAsStringAsync(uri, base64)
    return cleanDeletedPhotoBytes(uri, raw)
  },
  async restore(path, bytes) {
    const uri = FileSystem.documentDirectory + path
    try {
      await FileSystem.makeDirectoryAsync(stagedPhoto.slice(0, stagedPhoto.lastIndexOf('/') + 1), { intermediates: true })
      await FileSystem.writeAsStringAsync(stagedPhoto, bytes, base64)
      const cleanBytes = await cleanDeletedPhotoBytes(stagedPhoto, bytes)
      if (cleanBytes !== bytes) await FileSystem.writeAsStringAsync(stagedPhoto, cleanBytes, base64)
      if (await FileSystem.readAsStringAsync(stagedPhoto, base64) !== cleanBytes) throw new Error('A photo failed readback verification')
      await FileSystem.makeDirectoryAsync(uri.slice(0, uri.lastIndexOf('/') + 1), { intermediates: true })
      // A move can land and still report a failure. Only what is there counts.
      await FileSystem.moveAsync({ from: stagedPhoto, to: uri }).catch(() => undefined)
      if (!(await FileSystem.getInfoAsync(uri)).exists) throw new Error('A photo could not be put back')
    } finally {
      await FileSystem.deleteAsync(stagedPhoto, { idempotent: true }).catch(() => undefined)
    }
  },
} : undefined

const postcardFolder = FileSystem.documentDirectory && `${FileSystem.documentDirectory}tracebuddy-keepsakes/.reef/`

/** The raw scene file, read without the native version check so a newer one can be recognized. */
async function existingPostcardScene() {
  const scene = postcardFolder && postcardFolder + 'scene.json'
  if (!scene || !(await FileSystem.getInfoAsync(scene)).exists) return null
  return FileSystem.readAsStringAsync(scene)
}

async function reefFolderNames() {
  const folder = postcardFolder
  if (!folder || !(await FileSystem.getInfoAsync(folder)).exists) return []
  return FileSystem.readDirectoryAsync(folder)
}

const reefSceneStorage = createReefScenePersistence(AsyncStorage, reefSceneKey, {
  existing: existingPostcardScene,
  names: reefFolderNames,
  async read() {
    const native = paperReviewModule
    if (!native?.readPostcardScene) throw new Error('Postcard storage is unavailable')
    return native.readPostcardScene()
  },
  async write(record, request) {
    const native = paperReviewModule
    if (!native?.writePostcardScene) throw new Error('Postcard storage is unavailable')
    const result = await native.writePostcardScene(record, request)
    if (result === 'full') throw new PostcardSpaceError()
    return result === 'saved'
  },
})

/**
 * Every source TraceBuddy reads to decide which reef files are named (#248): the scene file's exact bytes and the reef
 * setting's (a pointer, an inline scene, or null when absent). Native gets both with every removal and refuses if either changed.
 */
export type ReefSources = { scene: string | null; setting: string | null }

/**
 * What the reef folder holds, read only (#248). Nothing in TraceBuddy deletes a reef file on its own: startup, visits,
 * reconciliation and retries only read and report.
 *
 * - 'unknown': a read failed, and a later try can fix it.
 * - 'kept': a source this build can't read (a newer or damaged scene, a setting it can't read, or a pointer whose scene is
 *   gone), so TraceBuddy can't tell what the reef names. Nothing goes one by one; only Clear all removes the folder.
 * - 'readable': `keep` is every postcard any source names: the scene in force, the scene file even without a pointer, and an
 *   inline scene in the setting. Recently Deleted lists each of them (a scene file's postcards without a pointer are adopted
 *   there, round 9). `leftovers` is every entry none of them names that the strict name rules recognise (a postcard picture or
 *   sidecar, or what an interrupted scene write left), which Remove leftover files may delete. `kept` is every other entry, a
 *   name the rules don't recognise, which only Clear all removes. `scene.json` itself is never listed.
 */
export type ReefFolder =
  | { state: 'unknown' }
  | { state: 'kept'; kept: string[] }
  | { state: 'readable'; sources: ReefSources; keep: string[]; leftovers: string[]; kept: string[] }

export async function readReefFolderInQueue(): Promise<ReefFolder> {
  if (Platform.OS !== 'ios' || !postcardFolder) return { state: 'readable', sources: { scene: null, setting: null }, keep: [], leftovers: [], kept: [] }
  let setting: string | null
  let names: string[]
  let scene: string | null
  try {
    setting = await AsyncStorage.getItem(reefSceneKey)
    names = await reefFolderNames()
    scene = names.length ? await existingPostcardScene() : null
  } catch {
    return { state: 'unknown' }
  }
  const entries = names.filter((name) => name !== 'scene.json')
  const pointer = isFilePointer(setting)
  const fileScene = scene === null ? undefined : parseScene(scene, true)
  const settingScene = setting === null || pointer ? undefined : parseScene(setting)
  if (fileScene?.unreadable || settingScene?.unreadable || (pointer && scene === null)) {
    return entries.length || scene !== null ? { state: 'kept', kept: entries } : { state: 'readable', sources: { scene, setting }, keep: [], leftovers: [], kept: [] }
  }
  const ids = (found: Scene | undefined) => found ? referencedPostcards(found).map(({ id }) => id) : []
  // Every postcard a source names is listed in Recently Deleted or the reef, so its files are neither leftovers nor kept.
  const keep = new Set([...ids(fileScene), ...ids(settingScene)])
  const leftovers: string[] = []
  const kept: string[] = []
  for (const name of entries) {
    const owner = postcardFileOwner(name)
    if (owner !== undefined && keep.has(owner)) continue
    if (reefFileKind(name)) leftovers.push(name)
    else kept.push(name)
  }
  return { state: 'readable', sources: { scene, setting }, keep: [...keep], leftovers, kept }
}

/**
 * Native removes exactly `names`, after checking the sources are still exactly these bytes, that every postcard they name is in
 * `keep`, that no name belongs to a postcard in `keep` or one mentioned anywhere in either source, and that every name is one
 * the strict rules recognise (#248). If any check fails, nothing is removed.
 */
async function removeReefFiles(folder: Extract<ReefFolder, { state: 'readable' }>, names: string[]) {
  if (!names.length) return
  const native = paperReviewModule
  if (!native?.removeReefFiles) throw new Error('Postcard storage is unavailable')
  await native.removeReefFiles(JSON.stringify({ ...folder.sources, keep: folder.keep, names }))
}

/**
 * Remove postcard for good, after the scene that no longer names it is saved (#248): that postcard's picture and every
 * sidecar it owns (`<id>.png`, `<id>.<x>.png`, by the shared strict name table), nothing else. If a file stays, it shows as
 * a leftover with Remove leftover files. Nothing retries on its own. Run in the library queue.
 *
 * The removal has succeeded only once no readable source names the postcard any more (#248, I1): false while one still does,
 * or while the sources can't be read.
 */
export async function removePostcardFilesInQueue(id: string) {
  const folder = await readReefFolderInQueue()
  if (folder.state !== 'readable' || folder.keep.includes(id)) return false
  await removeReefFiles(folder, folder.leftovers.filter((name) => postcardFileOwner(name) === id)).catch(() => undefined)
  return true
}

/**
 * Remove leftover files: exactly the entries the grown-up was shown, directories included, and only those still left over
 * now (#248). Returns false when the folder changed, so the list is read again, or when the grown-up's approval ended while
 * the folder was read (the app went to the background or the screen lost focus): nothing is removed then. Run in the
 * library queue.
 */
export async function removeReefLeftoversInQueue(listed: readonly string[], isCurrent: () => boolean) {
  const folder = await readReefFolderInQueue()
  if (folder.state !== 'readable') return false
  const now = new Set(folder.leftovers)
  if (listed.length !== now.size || listed.some((name) => !now.has(name))) return false
  if (!isCurrent()) return false
  await removeReefFiles(folder, [...listed])
  return true
}

/**
 * What the reef folder holds that a device backup can include (#248), for Grown-ups' note: 'pictures' when every entry
 * besides the scene is a PNG, 'files' when anything else is there or the scene can't be read, and false for nothing (or
 * only a readable scene). Strictly read-only: it reads only the folder, never the settings pointer, and never reconciles or
 * writes. A failed read counts as 'files'.
 */
export async function reefFilesOnDevice(): Promise<false | 'pictures' | 'files'> {
  if (Platform.OS !== 'ios' || !postcardFolder) return false
  try {
    const names = await reefFolderNames()
    const entries = names.filter((name) => name !== 'scene.json')
    if (entries.some((name) => !isReefPicture(name))) return 'files'
    const raw = names.length ? await existingPostcardScene() : null
    if (raw !== null && parseScene(raw, true).unreadable === true) return 'files'
    return entries.length ? 'pictures' : false
  } catch {
    return 'files'
  }
}

export const previousWorkStorage = createPreviousWorkStorage(AsyncStorage, files, libraryReplay, {
  allowNewWork: localWorkAllowed,
  onClearDeleting: notifyLocalClearDeleting,
  clearSettingsInQueue: clearLocalSettingsInQueue,
  clearImagesInQueue: clearStoredImagesInQueue,
  photoFiles,
  reefSceneStorage,
})

/**
 * Settings follow the library's Delete all. While any clear marker is present (a clear running, one that failed
 * after it was confirmed, or a damaged marker) no setting is read or written in a queue: a cached choice can't be
 * written back over the clear, and a damaged marker never lets anything through or authorizes removal.
 */
async function settingsHold() {
  const state = libraryReplay ? await libraryReplay.readClearMarker() : 'none'
  if (state === 'none') return null
  return new LibraryReplayRepairError(state === 'damaged' ? 'corrupt-clear-marker' : 'pending-operation', 'Delete all is still finishing')
}

/**
 * Every standalone settings read or write takes the library queue first and then the preferences queue, the same
 * order backup, restore, lesson restart and Clear all use. Joining the library queue happens at the call, so accepted
 * work runs in call order across both kinds of caller even while a marker lookup is slow. Inside its library turn
 * (never inside the preferences queue) a confirmed Delete all that a transient fault left behind finishes first, so a
 * current choice recovers once the fault lifts. If the clear still can't finish, or the marker is damaged, the call's
 * own hold rejects it and nothing is written. Callers already inside a queue use the InQueue functions instead.
 */
export function queueSettingsOperation<T>(operation: () => Promise<T>): Promise<T> {
  return previousWorkStorage.queuePreviousWorkWrite(async () => {
    if (await settingsHold().catch(() => null)) await previousWorkStorage.settleLibraryInQueue().catch(() => undefined)
    return queueDrawingPreferencesOperation(operation)
  })
}

/** For callers that already hold a queue. Never waits on either queue. */
export async function readLocalSettingInQueue(key: LocalSettingKey) {
  const held = await settingsHold()
  if (held) throw held
  return key === reefSceneKey ? reefSceneStorage.read() : AsyncStorage.getItem(key)
}

/**
 * The reef as stored, for callers that already hold a queue (#248): its record, with a scene file's postcards adopted when
 * there is no pointer, and `dormant` when a scene file without a pointer can't be read.
 */
export async function readStoredReefInQueue() {
  const held = await settingsHold()
  if (held) throw held
  return reefSceneStorage.readSnapshot()
}

export function readStoredReef() {
  return queueSettingsOperation(readStoredReefInQueue)
}

export function readLocalSetting(key: LocalSettingKey) {
  return queueSettingsOperation(() => readLocalSettingInQueue(key))
}

export function writeLocalSetting(key: LocalSettingKey, serialize: () => string, isCurrent: OperationGuard) {
  return queueSettingsOperation(async () => isCurrent() && writeLocalSettingInQueue(key, serialize(), isCurrent))
}

export async function writeLocalSettingInQueue(key: LocalSettingKey, value: string, isCurrent: OperationGuard = () => true, postcardRequest: string | null = null,
  droppingPostcard: string | null = null) {
  const held = await settingsHold()
  if (held) throw held
  // The screen can close while the marker lookup is pending. Recheck just before handing off the value.
  return key === reefSceneKey ? reefSceneStorage.write(value, isCurrent, postcardRequest, undefined, droppingPostcard)
    : writeIfCurrent(isCurrent, () => AsyncStorage.setItem(key, value))
}

export function removeLocalSetting(key: LocalSettingKey, isCurrent: OperationGuard = () => true) {
  return queueSettingsOperation(async () => isCurrent() && removeLocalSettingInQueue(key, isCurrent))
}

export async function removeLocalSettingInQueue(key: LocalSettingKey, isCurrent: OperationGuard = () => true) {
  const held = await settingsHold()
  if (held) throw held
  return writeIfCurrent(isCurrent, () => AsyncStorage.removeItem(key))
}

async function readDamagedLegacyReefInQueue() {
  const held = await settingsHold()
  if (held) throw held
  const raw = await AsyncStorage.getItem(reefSceneKey)
  const docs = FileSystem.documentDirectory
  if (raw === null || !docs || !isDamagedLegacyReef(raw)) return null
  // A damaged setting may be all that remains of a postcard pointer. Do not
  // reset it if the file store could still own approved art.
  const folder = await FileSystem.getInfoAsync(docs + 'tracebuddy-keepsakes/.reef/')
  return folder.exists ? null : raw
}

export function readDamagedLegacyReef() {
  return queueSettingsOperation(readDamagedLegacyReefInQueue)
}

export function resetDamagedLegacyReef(expected: string, isCurrent: OperationGuard) {
  return queueSettingsOperation(async () => {
    if (!isCurrent() || await readDamagedLegacyReefInQueue() !== expected) return false
    return removeLocalSettingInQueue(reefSceneKey, isCurrent)
  })
}

// Bound to a token under tracebuddy-replay/staging/ so an older build's Clear all (which removes staging/
// but does not know pendingRestoreReceiptKey) invalidates any pre-clear receipt, and closing/superseding
// removes both the epoch token and the AsyncStorage key so a single-store removal failure cannot replay it.
const restoreReceiptEpochDirectory = replayDirectory && `${replayDirectory}staging/restore-receipt/`
const restoreReceiptEpochFile = restoreReceiptEpochDirectory && `${restoreReceiptEpochDirectory}epoch.txt`

async function readRestoreReceiptEpochInQueue() {
  if (!restoreReceiptEpochFile) return null
  const info = await FileSystem.getInfoAsync(restoreReceiptEpochFile)
  if (!info.exists || info.isDirectory) return null
  const value = (await FileSystem.readAsStringAsync(restoreReceiptEpochFile)).trim()
  return value.length > 0 && value.length <= 128 ? value : null
}

async function ensureRestoreReceiptEpochInQueue() {
  if (!restoreReceiptEpochDirectory || !restoreReceiptEpochFile) return undefined
  const existing = await readRestoreReceiptEpochInQueue()
  if (existing) return existing
  const next = createPracticeSessionId()
  await FileSystem.makeDirectoryAsync(restoreReceiptEpochDirectory, { intermediates: true })
  await FileSystem.writeAsStringAsync(restoreReceiptEpochFile, next)
  return next
}

export function readPendingRestoreReceipt(isCurrent: OperationGuard = () => true): Promise<PersistedRestoreReceipt | null> {
  return queueSettingsOperation(async () => {
    const raw = await readLocalSettingInQueue(pendingRestoreReceiptKey)
    if (raw === null) return null
    const parsed = parsePendingRestoreReceipt(raw)
    if (!parsed) {
      if (isCurrent()) await AsyncStorage.removeItem(pendingRestoreReceiptKey).catch(() => undefined)
      return null
    }
    if (restoreReceiptEpochFile) {
      const epoch = await readRestoreReceiptEpochInQueue()
      if (!epoch || parsed.generation !== epoch) {
        if (isCurrent()) await AsyncStorage.removeItem(pendingRestoreReceiptKey).catch(() => undefined)
        return null
      }
    }
    return { scope: parsed.scope, receipt: parsed.receipt }
  })
}

let restoreReceiptRevocation: Promise<unknown> = Promise.resolve()

/**
 * Closing a result must outlast a write already landing in the settings queue, even if the app is then killed
 * before the queued clear runs. This deletes the epoch at once, outside the queue, so that key reads as stale.
 * A write that starts after it waits for the delete, so it can't pick up the epoch being deleted.
 */
export function revokePendingRestoreReceipt(): Promise<boolean> {
  const file = restoreReceiptEpochFile
  if (!file) return Promise.resolve(false)
  const revoked = restoreReceiptRevocation.then(() => FileSystem.deleteAsync(file, { idempotent: true })).then(() => true, () => false)
  restoreReceiptRevocation = revoked
  return revoked
}

export function writePendingRestoreReceipt(entry: PersistedRestoreReceipt, isCurrent: OperationGuard = () => true): Promise<boolean> {
  return queueSettingsOperation(async () => {
    const held = await settingsHold()
    if (held) throw held
    await restoreReceiptRevocation
    if (!isCurrent()) return false
    const generation = await ensureRestoreReceiptEpochInQueue()
    if (!isCurrent()) return false
    return writeLocalSettingInQueue(pendingRestoreReceiptKey, serializePendingRestoreReceipt({ ...entry, generation }), isCurrent)
  })
}

export function clearPendingRestoreReceipt(isCurrent: OperationGuard = () => true): Promise<boolean> {
  return queueSettingsOperation(async () => {
    const held = await settingsHold()
    if (held) throw held
    if (!isCurrent()) return false
    let failure: unknown
    if (restoreReceiptEpochFile) {
      try {
        await FileSystem.deleteAsync(restoreReceiptEpochFile, { idempotent: true })
      } catch (error) {
        failure = error
      }
    }
    if (!isCurrent()) return false
    try {
      await AsyncStorage.removeItem(pendingRestoreReceiptKey)
    } catch (error) {
      failure ??= error
    }
    if (failure !== undefined) throw failure
    return true
  })
}

/** Reading favorites can migrate them (a write), so they take the same admission as every other setting. */
const artFavorites = createArtFavoritePreference(readLocalSettingInQueue, writeLocalSettingInQueue, queueSettingsOperation)

export const artFavoritePreference = {
  readInQueue: artFavorites.readInQueue,
  read: artFavorites.read,
  toggle: artFavorites.toggle,
  set: artFavorites.set,
}

const drawingTools = createDrawingToolPreference(readLocalSettingInQueue, writeLocalSettingInQueue, queueSettingsOperation)

export const drawingToolPreference = {
  readInQueue: drawingTools.readInQueue,
  read: drawingTools.read,
  update: drawingTools.update,
}
