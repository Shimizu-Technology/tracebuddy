import * as DocumentPicker from 'expo-document-picker'
import * as FileSystem from 'expo-file-system/legacy'
import * as Sharing from 'expo-sharing'
import { Image, Platform } from 'react-native'

import type { TransferCommit } from '../../../shared/transferApproval'
import { nativeFileTransfers } from '../../modules/tracebuddy-actions/src/TraceBuddyActions'
import type { SavedPracticeSession } from '../../practiceStorageModel'
import {
  buildDrawingBackup, DrawingBackupError, isDrawingImageFile, maxDrawingBackupBytes,
  mergeDrawingBackup, mergeDrawingBackupSettings, parseDrawingBackup, readDrawingBackupImage,
} from './drawingBackupModel'
import type { DrawingBackup, DrawingBackupSettings } from './drawingBackupModel'
import { cleanupDrawingImagesInQueue } from './drawingImageFiles'
import { parseLegacyFavoritePreferences } from './favoritePreference'
import { fileHasBase64, isCompleteImage, isCompleteImageFile } from './imageCompleteness'
import { exportLessonAttempts, parseLessonProgress, settleUnfinishedLesson } from './lessonAttempts'
import type { LessonProgress } from './lessonAttempts'
import { lessonSlotId } from './lessonRestoreReplay'
import { currentLocalWork } from './localClearAdmission'
import {
  artFavoritePreference, backupStagingDirectory, previousWorkStorage, queueDrawingPreferencesOperation, readLocalSettingInQueue, writeLocalSettingInQueue,
} from './nativeStorage'
import { readCleanBackupPhoto, sanitizeBackupImageBase64 } from './photoSanitizer'
import { drawingImageUris } from './practiceImageCleanup'
import { isUnreadableDrawingRecordError } from './previousWork'
import { createPracticeSessionId, keepsakeImageFolder, practiceImageFolder, rebasePracticeImageUri } from './practiceSource'
import { artFavoritesKey, drawingPreferencesKey, learningProgressKey } from './storageKeys'

async function readBackupSettings() {
  const [progress, art, legacy] = await Promise.all([
    readLocalSettingInQueue(learningProgressKey).then(parseLessonProgress),
    artFavoritePreference.readInQueue(),
    readLocalSettingInQueue(drawingPreferencesKey).then(parseLegacyFavoritePreferences),
  ])
  return { progress, artFavorites: art, legacyFavorites: legacy.favoriteIds, preferences: legacy }
}

/** What each lesson's progress is once an interrupted Draw again or Delete is settled against its drawing. */
function settleLessons(progress: LessonProgress, drawings: ReadonlyMap<string, SavedPracticeSession | null>) {
  return Object.keys(progress.unfinishedLessons ?? {}).reduce((settled, id) => {
    const drawing = drawings.get(id)
    return drawing === undefined ? settled : settleUnfinishedLesson(settled, id, drawing)
  }, progress)
}

/**
 * Lesson progress for a restore. The lesson it is about to replace is settled on disk first, so the step a failed Delete
 * still owes it is there to compare. A damaged drawing leaves its lesson as it is. Any other read error stops the restore so
 * it can be tried again: what is still unfinished has to be known first. Other lessons settle when they are next read.
 */
async function readSettledLessonProgress(lessonId?: string) {
  const progress = parseLessonProgress(await readLocalSettingInQueue(learningProgressKey))
  if (lessonId === undefined || !progress.unfinishedLessons?.[lessonId]) return progress
  let drawing: SavedPracticeSession | null
  try { drawing = await previousWorkStorage.readSessionInQueue(lessonSlotId(lessonId)) } catch (error) {
    if (!isUnreadableDrawingRecordError(error)) throw error
    return progress
  }
  const settled = settleUnfinishedLesson(progress, lessonId, drawing)
  if (settled !== progress) await writeLocalSettingInQueue(learningProgressKey, JSON.stringify(settled))
  return settled
}

async function writeMergedSettings(incoming: DrawingBackupSettings) {
  const local = await readBackupSettings()
  const merged = mergeDrawingBackupSettings(local, incoming)
  const entries = [
    // The merge is of plain progress, so this device's attempt records are carried over.
    [learningProgressKey, local.progress, { ...local.progress, ...merged.progress }],
    [artFavoritesKey, local.artFavorites, merged.artFavorites],
    [drawingPreferencesKey, local.preferences, { ...local.preferences, favoriteIds: merged.legacyFavorites }],
  ] as const
  for (const [key, previous, value] of entries) {
    const serialized = JSON.stringify(value)
    if (serialized !== JSON.stringify(previous)) await writeLocalSettingInQueue(key, serialized)
  }
}

const backupImageFiles = {
  getInfo: (uri: string) => FileSystem.getInfoAsync(uri),
  readBase64: (uri: string) => FileSystem.readAsStringAsync(uri, { encoding: FileSystem.EncodingType.Base64 }),
  readCleanImage: (uri: string, maxBytes: number) => readCleanBackupPhoto(uri, FileSystem.documentDirectory, maxBytes),
}

/** A saved photo's file. Null when there is nothing in it, or it is outside the photo folders, where some addresses throw. */
async function photoFile(savedUri: string) {
  const uri = rebasePracticeImageUri(savedUri, FileSystem.documentDirectory)
  if (!isDrawingImageFile(uri, FileSystem.documentDirectory)) return null
  const info = await FileSystem.getInfoAsync(uri)
  if (!info.exists || info.isDirectory || info.size === 0) return null
  const read = (position: number, length: number) =>
    FileSystem.readAsStringAsync(uri, { encoding: FileSystem.EncodingType.Base64, position, length })
  return { uri, size: info.size, read }
}

/**
 * Whether the whole picture is there. Image.getSize rejects bytes that aren't a picture but reads only the header, so the
 * file is also checked to its end. Not expo-image's loader: it keeps its own disk copy, which could outlive a deleted photo.
 */
async function isImageReadable(savedUri: string, written?: string) {
  try {
    const file = await photoFile(savedUri)
    if (!file || !(written === undefined ? await isCompleteImageFile(file.size, file.read) : isCompleteImage(written))) return false
    return await new Promise<boolean>((resolve) => Image.getSize(file.uri, (width, height) => resolve(width > 0 && height > 0), () => resolve(false)))
  } catch { return false }
}

/**
 * Whether a photo is structurally known to be gone or damaged (missing, empty, truncated, invalid container, or outside
 * our photo folders). Transient read errors and decoder rejections of structurally complete files are unknown (false).
 */
async function isImageLost(savedUri: string, written?: string) {
  if (written !== undefined && !isCompleteImage(written)) return true
  try {
    const file = await photoFile(savedUri)
    return !file || (written === undefined && !await isCompleteImageFile(file.size, file.read))
  } catch { return false }
}

/** Whether a saved photo is exactly the backup's, or neither has one. Returns 'unknown' when a read fails. */
async function hasImage(savedUri: string, base64: string | null): Promise<boolean | 'unknown'> {
  try {
    const file = await photoFile(savedUri)
    return file && base64 !== null ? await fileHasBase64(file.size, file.read, base64) : !file && base64 === null
  } catch { return 'unknown' }
}

export async function prepareDrawingBackup(legacyCanvasSize: { width: number; height: number }) {
  const isCurrent = currentLocalWork()
  const requireCurrent = () => { if (!isCurrent()) throw new Error('Backup preparation ended') }
  const backup = await previousWorkStorage.queuePreviousWorkWrite(async () => {
    requireCurrent()
    await previousWorkStorage.migrateLegacyPracticeAutosavesInQueue(legacyCanvasSize, isCurrent, true)
    return queueDrawingPreferencesOperation(async () => {
      requireCurrent()
      const saved = await previousWorkStorage.readSessionsInQueue()
      requireCurrent()
      const { progress: stored, artFavorites, legacyFavorites } = await readBackupSettings()
      const progress = settleLessons(stored, new Map(Object.keys(stored.unfinishedLessons ?? {}).map((id) =>
        [id, saved.find(({ sessionId }) => sessionId === lessonSlotId(id)) ?? null])))
      const { drawings, lessonAttempts } = exportLessonAttempts({ drawings: saved, progress })
      const plainProgress = { version: progress.version, completedLessonIds: progress.completedLessonIds, stepByLessonId: progress.stepByLessonId }
      return buildDrawingBackup({ drawings, lessonAttempts, progress: plainProgress, artFavorites, legacyFavorites },
        (uri) => rebasePracticeImageUri(uri, FileSystem.documentDirectory),
        (uri, maxBytes) => {
          requireCurrent()
          return readDrawingBackupImage(uri, FileSystem.documentDirectory, maxBytes, backupImageFiles)
        })
    })
  })

  requireCurrent()
  const date = new Date()
  const day = [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((part) => String(part).padStart(2, '0')).join('-')
  const json = JSON.stringify(backup)
  return {
    id: createPracticeSessionId(),
    name: `TraceBuddy-drawings-${day}.json`,
    count: backup.drawings.length,
    missingPhotos: backup.images.filter((image) => image.base64 === null).length,
    isCurrent,
    json,
  }
}

export async function shareDrawingBackup(backup: Awaited<ReturnType<typeof prepareDrawingBackup>>, commit: TransferCommit, isApproved = () => true) {
  const isCurrent = () => backup.isCurrent() && isApproved()
  const cache = FileSystem.cacheDirectory
  if (!isCurrent()) return null
  if (!cache || !backupStagingDirectory || !nativeFileTransfers || !await Sharing.isAvailableAsync()) throw new Error('File sharing is unavailable')
  if (!isCurrent()) return null
  const directory = `${cache}drawing-backup-${backup.id}/`
  const uri = `${directory}${backup.name}`
  const staging = `${backupStagingDirectory}${backup.id}/`
  const stagedUri = `${staging}${backup.name}`
  let handedOff = false
  try {
    // Clear can revoke immediately and then drain an already accepted write. An abandoned staged file is covered
    // by the durable clear. A chooser that already has the file uses the separate handoff path.
    await previousWorkStorage.queuePreviousWorkWrite(async () => {
      if (!isCurrent()) return
      await FileSystem.makeDirectoryAsync(staging, { intermediates: true })
      if (!isCurrent()) return
      await FileSystem.writeAsStringAsync(stagedUri, backup.json)
      const info = await FileSystem.getInfoAsync(stagedUri)
      if (!info.exists || info.isDirectory) throw new Error('Backup file is unavailable')
      if (info.size > maxDrawingBackupBytes) throw new DrawingBackupError('too-large')
      if (!isCurrent()) return
      await FileSystem.makeDirectoryAsync(directory, { intermediates: true })
      if (isCurrent()) await FileSystem.moveAsync({ from: stagedUri, to: uri })
    })
    if (!isCurrent()) return null
    const epoch = nativeFileTransfers.transferEpoch()
    if (!commit()) return null
    handedOff = await nativeFileTransfers.shareFile(epoch, uri, 'application/json', 'Back up drawings')
    if (!handedOff) return null
    return { missingPhotos: backup.missingPhotos }
  } finally {
    await FileSystem.deleteAsync(staging, { idempotent: true }).catch(() => undefined)
    // Android receivers can still read their URI after the chooser returns.
    if (!handedOff || Platform.OS !== 'android') await FileSystem.deleteAsync(directory, { idempotent: true }).catch(() => undefined)
  }
}

/** The format has no creation timestamp. Use the generated filename or the file provider’s modification date. */
export function drawingBackupDate(name: string, lastModified: number | undefined) {
  const day = /^TraceBuddy-drawings-(\d{4}-\d{2}-\d{2})(?:[ .(]|$)/i.exec(name)?.[1]
  const date = day ? new Date(`${day}T12:00:00Z`) : null
  if (date && Number.isFinite(date.valueOf()) && date.toISOString().startsWith(day!)) {
    return `Backup dated ${date.toLocaleDateString(undefined, { dateStyle: 'long', timeZone: 'UTC' })}`
  }
  const modified = lastModified ? new Date(lastModified) : null
  return modified && Number.isFinite(modified.valueOf())
    ? `File modified ${modified.toLocaleDateString(undefined, { dateStyle: 'long' })}`
    : 'Backup date unavailable'
}

export async function pickDrawingBackup(isCurrent: () => boolean) {
  // iOS already imports a private copy in its picker. Android's content URI
  // may need the Expo cache copy before the file can be inspected and read.
  const picked = await DocumentPicker.getDocumentAsync({ type: 'application/json', copyToCacheDirectory: Platform.OS !== 'ios' })
  if (picked.canceled) return null

  const { uri, name, size, lastModified } = picked.assets[0]
  try {
    if (!isCurrent()) return null
    if (size !== undefined && size > maxDrawingBackupBytes) throw new DrawingBackupError('too-large')
    const info = await FileSystem.getInfoAsync(uri)
    if (!info.exists || info.isDirectory || info.size === 0) throw new DrawingBackupError('invalid')
    if (info.size > maxDrawingBackupBytes) throw new DrawingBackupError('too-large')
    const raw = await FileSystem.readAsStringAsync(uri)
    if (!isCurrent()) return null
    const backup = parseDrawingBackup(raw)
    return { id: createPracticeSessionId(), name, date: drawingBackupDate(name, lastModified), backup }
  } finally {
    await FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => undefined)
  }
}

/** A confirmation given while a removal was queued must be made again against the new recovery list. */
export class DrawingRestoreNeedsConfirmation extends Error {}

export async function restoreDrawingBackup(backup: DrawingBackup, commit: TransferCommit) {
  const removalRevision = previousWorkStorage.deletedRemovalRevision()
  const root = FileSystem.documentDirectory
  if (!root) throw new Error('App storage is unavailable')
  const directories = { drawing: `${root}${practiceImageFolder}/`, keepsake: `${root}${keepsakeImageFolder}/` }
  return previousWorkStorage.queuePreviousWorkWrite(() => queueDrawingPreferencesOperation(async () => {
    if (removalRevision !== previousWorkStorage.deletedRemovalRevision()) throw new DrawingRestoreNeedsConfirmation()
    // Admission comes first, inside both queues, before any drawing, image or setting is written or a favorite list
    // is migrated: even a backup with no drawings waits while a clear or any other library work is unfinished.
    await previousWorkStorage.admitLibraryInQueue()
    if (!commit()) return null
    const imageCandidates = new Set<string>()
    const cleanedIncoming = new Map<string, Promise<{ base64: string; extension: 'jpg' | 'png' } | null>>()
    const cleanedLocal = new Map<string, Promise<string | null>>()
    const writtenByUri = new Map<string, string>()

    function cleanIncoming(base64: string, extension: string) {
      let pending = cleanedIncoming.get(base64)
      if (!pending) {
        pending = sanitizeBackupImageBase64(base64, extension).catch(() => null)
        cleanedIncoming.set(base64, pending)
      }
      return pending
    }

    function cleanLocal(uri: string) {
      let pending = cleanedLocal.get(uri)
      if (!pending) {
        pending = readCleanBackupPhoto(uri, root, maxDrawingBackupBytes).then((img) => img.base64, () => null)
        cleanedLocal.set(uri, pending)
      }
      return pending
    }

    /** Matches exact bytes first, then clean bytes so pre-PR backups match migrated local photos and Recently Deleted holds. */
    async function hasMatchingImage(savedUri: string, base64: string | null): Promise<boolean | 'unknown'> {
      const exact = await hasImage(savedUri, base64)
      if (exact === true || exact === 'unknown' || base64 === null) return exact
      try {
        const file = await photoFile(savedUri)
        if (!file) return false
        const ext = /\.([a-z0-9]{1,8})$/i.exec(file.uri)?.[1]?.toLowerCase() ?? 'jpg'
        const cleaned = await cleanIncoming(base64, ext)
        if (cleaned && cleaned.base64 !== base64) {
          if (await fileHasBase64(file.size, file.read, cleaned.base64)) return true
        }
        const target = cleaned?.base64 ?? base64
        const localClean = await cleanLocal(file.uri)
        return localClean !== null && localClean === target
      } catch {
        return 'unknown'
      }
    }

    try {
      return await mergeDrawingBackup(backup, {
        readDrawing: async (id) => {
          const drawing = await previousWorkStorage.readSessionInQueue(id)
          drawingImageUris(drawing).forEach((uri) => imageCandidates.add(uri))
          return drawing
        },
        listDrawingIds: previousWorkStorage.listSessionIdsInQueue,
        isRecordFileDamaged: previousWorkStorage.isRecordFileDamagedInQueue,
        writeDrawing: previousWorkStorage.writeSessionInQueue,
        readLessonProgress: readSettledLessonProgress,
        commitLesson: previousWorkStorage.commitLessonInQueue,
        drawingDigest: previousWorkStorage.drawingDigest,
        isImageReadable: (savedUri, written) => isImageReadable(savedUri, writtenByUri.get(savedUri) ?? written),
        isImageLost: (savedUri, written) => isImageLost(savedUri, writtenByUri.get(savedUri) ?? written),
        hasImage: hasMatchingImage,
        async writeImage(image, kind) {
          const cleaned = image.base64 === null ? null : await cleanIncoming(image.base64, image.extension)
          const extension = cleaned?.extension ?? image.extension
          const data = cleaned?.base64 ?? image.base64
          const directory = directories[kind]
          const destination = `${directory}${createPracticeSessionId()}.${extension}`
          if (data === null) return destination
          imageCandidates.add(destination)
          writtenByUri.set(destination, data)
          await FileSystem.makeDirectoryAsync(directory, { intermediates: true })
          await FileSystem.writeAsStringAsync(destination, data, { encoding: FileSystem.EncodingType.Base64 })
          return destination
        },
        writeSettings: writeMergedSettings,
        async readRecentlyDeleted() {
          const { items, unreadable } = await previousWorkStorage.listRecentlyDeletedInQueue()
          return { drawings: items.map(({ session }) => session), unreadable }
        },
      })
    } finally {
      await cleanupDrawingImagesInQueue([...imageCandidates])
    }
  }))
}
