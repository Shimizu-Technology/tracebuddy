import * as DocumentPicker from 'expo-document-picker'
import * as FileSystem from 'expo-file-system/legacy'
import * as Sharing from 'expo-sharing'
import { Image, Platform } from 'react-native'

import type { TransferCommit } from '../../../shared/transferApproval'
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
import {
  artFavoritePreference, previousWorkStorage, queueDrawingPreferencesOperation, readLocalSettingInQueue, writeLocalSettingInQueue,
} from './nativeStorage'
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
  const backup = await previousWorkStorage.queuePreviousWorkWrite(async () => {
    await previousWorkStorage.migrateLegacyPracticeAutosavesInQueue(legacyCanvasSize, () => true, true)
    return queueDrawingPreferencesOperation(async () => {
      const saved = await previousWorkStorage.readSessionsInQueue()
      const { progress: stored, artFavorites, legacyFavorites } = await readBackupSettings()
      const progress = settleLessons(stored, new Map(Object.keys(stored.unfinishedLessons ?? {}).map((id) =>
        [id, saved.find(({ sessionId }) => sessionId === lessonSlotId(id)) ?? null])))
      const { drawings, lessonAttempts } = exportLessonAttempts({ drawings: saved, progress })
      const plainProgress = { version: progress.version, completedLessonIds: progress.completedLessonIds, stepByLessonId: progress.stepByLessonId }
      return buildDrawingBackup({ drawings, lessonAttempts, progress: plainProgress, artFavorites, legacyFavorites },
        (uri) => rebasePracticeImageUri(uri, FileSystem.documentDirectory),
        (uri, maxBytes) => readDrawingBackupImage(uri, FileSystem.documentDirectory, maxBytes, backupImageFiles))
    })
  })

  const date = new Date()
  const day = [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((part) => String(part).padStart(2, '0')).join('-')
  const json = JSON.stringify(backup)
  return {
    id: createPracticeSessionId(),
    name: `TraceBuddy-drawings-${day}.json`,
    count: backup.drawings.length,
    missingPhotos: backup.images.filter((image) => image.base64 === null).length,
    json,
  }
}

export async function shareDrawingBackup(backup: Awaited<ReturnType<typeof prepareDrawingBackup>>, commit: TransferCommit) {
  const cache = FileSystem.cacheDirectory
  if (!cache || !await Sharing.isAvailableAsync()) throw new Error('File sharing is unavailable')
  const directory = `${cache}drawing-backup-${backup.id}/`
  const uri = `${directory}${backup.name}`
  try {
    await FileSystem.makeDirectoryAsync(directory, { intermediates: true })
    await FileSystem.writeAsStringAsync(uri, backup.json)
    const info = await FileSystem.getInfoAsync(uri)
    if (!info.exists || info.isDirectory) throw new Error('Backup file is unavailable')
    if (info.size > maxDrawingBackupBytes) throw new DrawingBackupError('too-large')
    if (!commit()) return null
    await Sharing.shareAsync(uri, { mimeType: 'application/json', UTI: 'public.json', dialogTitle: 'Back up drawings' })
    return { missingPhotos: backup.missingPhotos }
  } finally {
    await FileSystem.deleteAsync(directory, { idempotent: true }).catch(() => undefined)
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
        isImageReadable,
        isImageLost,
        hasImage,
        async writeImage(image, kind) {
          const directory = directories[kind]
          const destination = `${directory}${createPracticeSessionId()}.${image.extension}`
          if (image.base64 === null) return destination
          imageCandidates.add(destination)
          await FileSystem.makeDirectoryAsync(directory, { intermediates: true })
          await FileSystem.writeAsStringAsync(destination, image.base64, { encoding: FileSystem.EncodingType.Base64 })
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
