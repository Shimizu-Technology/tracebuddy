import * as FileSystem from 'expo-file-system/legacy'

import { nativePhotoSanitizer } from '../../modules/tracebuddy-actions/src/TraceBuddyActions'
import type { NativePhotoSanitizer } from '../../modules/tracebuddy-actions/src/TraceBuddyActions'
import { DrawingBackupError, isDrawingImageFile } from './drawingBackupModel'
import { isCompleteImage } from './imageCompleteness'
import { currentLocalWork } from './localClearAdmission'
import { previousWorkStorage } from './nativeStorage'
import {
  base64ToBytes, bytesToBase64, inspectImageBytes, isCleanPhotoBytes,
  maxPhotoPixelSide, photoJpegQuality, stripJpegOrPngMetadata,
} from './photoMetadata'
import { createPracticeSessionId, drawingImageFolders } from './practiceSource'

const base64Encoding = { encoding: FileSystem.EncodingType.Base64 } as const
const safePhotoFileName = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/
const migrationTempPrefix = '.clean-'
const migrationBackupPrefix = '.orig-'
const migrationTempSuffix = '.pending'

export type SanitizedStoredPhoto = {
  uri: string
  width?: number
  height?: number
  ext: 'jpg' | 'png'
}

export type PhotoFileIO = {
  documentDirectory: string | null
  cacheDirectory: string | null
  getInfo: (uri: string) => Promise<{ exists: false } | { exists: true; isDirectory: boolean; size: number }>
  list: (directory: string) => Promise<string[]>
  makeDirectory: (directory: string) => Promise<void>
  readBase64: (uri: string) => Promise<string>
  writeBase64: (uri: string, base64: string) => Promise<void>
  move: (from: string, to: string) => Promise<void>
  remove: (uri: string) => Promise<void>
  native: NativePhotoSanitizer | null
}

const defaultPhotoFileIO: PhotoFileIO = {
  documentDirectory: FileSystem.documentDirectory,
  cacheDirectory: FileSystem.cacheDirectory,
  getInfo: (uri) => FileSystem.getInfoAsync(uri),
  list: async (directory) => (await FileSystem.getInfoAsync(directory)).exists ? FileSystem.readDirectoryAsync(directory) : [],
  makeDirectory: (directory) => FileSystem.makeDirectoryAsync(directory, { intermediates: true }),
  readBase64: (uri) => FileSystem.readAsStringAsync(uri, base64Encoding),
  writeBase64: (uri, base64) => FileSystem.writeAsStringAsync(uri, base64, base64Encoding),
  move: (from, to) => FileSystem.moveAsync({ from, to }),
  remove: (uri) => FileSystem.deleteAsync(uri, { idempotent: true }),
  native: nativePhotoSanitizer,
}

function fileExtension(uri: string) {
  return /\.([a-z0-9]{1,8})$/i.exec(uri)?.[1]?.toLowerCase() ?? 'jpg'
}

/**
 * Re-encodes an imported photo into a clean JPEG or PNG inside `destinationDirectory` before saving it.
 * Uses the native pixel re-encoder on iOS/Android (which bakes EXIF orientation into pixels and caps size);
 * falls back to strict JPEG/PNG metadata allowlist stripping only when the native module is absent, and
 * refuses any format or file whose metadata cannot be stripped.
 */
export async function sanitizeImportedPhotoToFile(
  sourceUri: string,
  destinationDirectory: string,
  baseName: string,
  fallbackSize?: { width?: number; height?: number },
  io: PhotoFileIO = defaultPhotoFileIO,
): Promise<SanitizedStoredPhoto> {
  await io.makeDirectory(destinationDirectory)
  if (io.native) {
    const clean = await io.native.sanitizeImage(
      sourceUri,
      `${destinationDirectory}${baseName}.auto`,
      maxPhotoPixelSide,
      photoJpegQuality,
    )
    if (!clean) throw new Error('Could not re-encode photo without metadata')
    return { uri: clean.uri, width: clean.width, height: clean.height, ext: clean.ext }
  }
  const rawBase64 = await io.readBase64(sourceUri)
  const rawBytes = base64ToBytes(rawBase64)
  const stripped = stripJpegOrPngMetadata(rawBytes)
  if (!stripped) throw new Error('Could not strip photo metadata')
  const destinationUri = `${destinationDirectory}${baseName}.${stripped.extension}`
  const tempUri = `${destinationDirectory}${migrationTempPrefix}${createPracticeSessionId()}${migrationTempSuffix}`
  const cleanBase64 = bytesToBase64(stripped.bytes)
  try {
    await io.writeBase64(tempUri, cleanBase64)
    const readBack = await io.readBase64(tempUri)
    if (readBack !== cleanBase64 || !isCleanPhotoBytes(base64ToBytes(readBack))) {
      throw new Error('Sanitized photo failed verification')
    }
    await io.move(tempUri, destinationUri)
    return { uri: destinationUri, width: fallbackSize?.width, height: fallbackSize?.height, ext: stripped.extension }
  } catch (error) {
    await io.remove(tempUri).catch(() => undefined)
    throw error
  }
}

/**
 * Re-encodes `sourceUri` directly to the exact `destinationUri` path (keeping the caller's chosen filename,
 * e.g. for `savePaperKeepsake` where retry attempts share one file identity).
 */
export async function sanitizePhotoToExactFile(
  sourceUri: string,
  destinationUri: string,
  io: PhotoFileIO = defaultPhotoFileIO,
): Promise<{ width?: number; height?: number }> {
  const parent = destinationUri.slice(0, destinationUri.lastIndexOf('/') + 1)
  if (parent) await io.makeDirectory(parent)
  if (io.native) {
    const clean = await io.native.sanitizeImage(sourceUri, destinationUri, maxPhotoPixelSide, photoJpegQuality)
    if (!clean) throw new Error('Could not re-encode photo without metadata')
    return { width: clean.width, height: clean.height }
  }
  const rawBase64 = await io.readBase64(sourceUri)
  const stripped = stripJpegOrPngMetadata(base64ToBytes(rawBase64))
  if (!stripped) throw new Error('Could not strip photo metadata')
  const tempUri = `${parent}${migrationTempPrefix}${createPracticeSessionId()}${migrationTempSuffix}`
  const cleanBase64 = bytesToBase64(stripped.bytes)
  try {
    await io.writeBase64(tempUri, cleanBase64)
    const readBack = await io.readBase64(tempUri)
    if (readBack !== cleanBase64 || !isCleanPhotoBytes(base64ToBytes(readBack))) {
      throw new Error('Sanitized photo failed verification')
    }
    await io.move(tempUri, destinationUri)
    return {}
  } catch (error) {
    await io.remove(tempUri).catch(() => undefined)
    throw error
  }
}

/**
 * Produces a clean, metadata-free base64 copy of a stored drawing image for a backup export.
 * Already-clean JPEGs/PNGs are exported without recompression; photos from earlier builds (or HEIC/other
 * containers) are re-encoded cleanly at export time so no camera metadata leaves the device.
 */
export async function readCleanBackupPhoto(
  uri: string,
  documentDirectory: string | null,
  maxBytes: number,
  io: PhotoFileIO = defaultPhotoFileIO,
): Promise<{ extension: string; base64: string | null }> {
  const extension = fileExtension(uri)
  if (!isDrawingImageFile(uri, documentDirectory)) return { extension, base64: null }
  const info = await io.getInfo(uri)
  if (!info.exists || info.isDirectory || info.size === 0) return { extension, base64: null }

  if (info.size <= maxBytes) {
    const rawBase64 = await io.readBase64(uri)
    if (!rawBase64) return { extension, base64: null }
    const rawBytes = base64ToBytes(rawBase64)
    const report = inspectImageBytes(rawBytes)
    if (isCleanPhotoBytes(rawBytes)) {
      return { extension: report.format === 'png' ? 'png' : 'jpg', base64: rawBase64 }
    }
    if (!io.native) {
      const stripped = stripJpegOrPngMetadata(rawBytes)
      if (!stripped) return { extension, base64: null }
      if (stripped.bytes.length > maxBytes) throw new DrawingBackupError('too-large')
      return { extension: stripped.extension, base64: bytesToBase64(stripped.bytes) }
    }
  } else if (!io.native) {
    throw new DrawingBackupError('too-large')
  }

  const sanitized = await io.native!.sanitizeImageToBase64(uri, maxPhotoPixelSide, photoJpegQuality)
  if (!sanitized || !sanitized.base64) return { extension, base64: null }
  const cleanBytes = base64ToBytes(sanitized.base64)
  if (!isCleanPhotoBytes(cleanBytes)) return { extension: sanitized.ext, base64: null }
  if (cleanBytes.length > maxBytes) throw new DrawingBackupError('too-large')
  return { extension: sanitized.ext, base64: sanitized.base64 }
}

/**
 * Ensures a photo being handed to Save to Photos (such as a saved paper keepsake from an earlier build)
 * is a clean, metadata-free copy. Releases any temporary copy once Photos handoff finishes.
 */
export async function stageCleanPhotoForExport(
  sourceUri: string,
  io: PhotoFileIO = defaultPhotoFileIO,
): Promise<{ uri: string; release: () => Promise<void> }> {
  const noop = async () => undefined
  try {
    const rawBase64 = await io.readBase64(sourceUri)
    if (rawBase64 && isCleanPhotoBytes(base64ToBytes(rawBase64))) {
      return { uri: sourceUri, release: noop }
    }
  } catch {
    // Fall through to native sanitization.
  }
  const cache = io.cacheDirectory
  if (!cache) throw new Error('Cache storage is unavailable')
  const directory = `${cache}clean-photo-export/`
  const clean = await sanitizeImportedPhotoToFile(sourceUri, directory, createPracticeSessionId(), undefined, io)
  return {
    uri: clean.uri,
    release: () => io.remove(clean.uri).catch(() => undefined),
  }
}

export type PhotoMigrationResult = {
  migrated: number
  skipped: number
  failed: number
  aborted: boolean
}

/**
 * Safely migrates existing stored photos in place without risking data loss:
 * - removes leftover `.clean-*.pending` files from any previously interrupted run;
 * - skips files that are already clean metadata-free JPEGs/PNGs;
 * - keeps every original intact until a clean copy is written, read back, and verified metadata-free;
 * - stops cleanly if `isCurrent()` turns false (e.g. Clear all).
 */
export async function migrateStoredPhotoFiles(
  isCurrent: () => boolean,
  io: PhotoFileIO = defaultPhotoFileIO,
): Promise<PhotoMigrationResult> {
  const result: PhotoMigrationResult = { migrated: 0, skipped: 0, failed: 0, aborted: false }
  if (!io.documentDirectory) return result
  const directories = drawingImageFolders.map((folder) => `${io.documentDirectory}${folder}/`)

  for (const directory of directories) {
    if (!isCurrent()) {
      result.aborted = true
      return result
    }
    let entries: string[]
    try {
      entries = await io.list(directory)
    } catch {
      continue
    }

    // Clean up any temporary files abandoned by an interrupted earlier migration, and recover any orphaned backup.
    const entrySet = new Set(entries)
    for (const entry of entries) {
      if (entry.startsWith(migrationTempPrefix) && entry.endsWith(migrationTempSuffix)) {
        await io.remove(directory + entry).catch(() => undefined)
      } else if (entry.startsWith(migrationBackupPrefix) && entry.endsWith(migrationTempSuffix)) {
        const originalName = entry.slice(migrationBackupPrefix.length, -migrationTempSuffix.length)
        if (safePhotoFileName.test(originalName) && !entrySet.has(originalName)) {
          await io.move(directory + entry, directory + originalName).catch(() => undefined)
          entrySet.add(originalName)
        } else {
          await io.remove(directory + entry).catch(() => undefined)
        }
      }
    }

    for (const entry of entries) {
      if (!isCurrent()) {
        result.aborted = true
        return result
      }
      if (!safePhotoFileName.test(entry)) continue
      const uri = directory + entry
      try {
        const info = await io.getInfo(uri)
        if (!info.exists || info.isDirectory || info.size === 0) continue
        const rawBase64 = await io.readBase64(uri)
        if (!rawBase64) continue
        const rawBytes = base64ToBytes(rawBase64)
        if (isCleanPhotoBytes(rawBytes)) {
          result.skipped += 1
          continue
        }
        if (io.native) {
          // Native sanitizeImage writes to a sibling .pending file, reads back & verifies exact bytes +
          // zero metadata + decode dimensions, and atomically replaces `uri` via replaceItemAt / atomic move.
          const replaced = await io.native.sanitizeImage(uri, uri, maxPhotoPixelSide, photoJpegQuality)
          if (!replaced) {
            result.failed += 1
            continue
          }
          result.migrated += 1
          continue
        }
        // Without the native pixel re-encoder, never drop a non-1 EXIF orientation tag without rotating pixels,
        // and never touch non-JPEG/PNG formats. Leave the original untouched; export-time cleaning still covers it.
        const report = inspectImageBytes(rawBytes)
        if ((report.format !== 'jpeg' && report.format !== 'png') || (report.orientation !== null && report.orientation !== 1)) {
          result.failed += 1
          continue
        }
        const stripped = stripJpegOrPngMetadata(rawBytes)
        if (!stripped) {
          result.failed += 1
          continue
        }
        const cleanBase64 = bytesToBase64(stripped.bytes)
        if (!isCompleteImage(cleanBase64) || !isCleanPhotoBytes(stripped.bytes)) {
          result.failed += 1
          continue
        }
        const tempUri = `${directory}${migrationTempPrefix}${createPracticeSessionId()}${migrationTempSuffix}`
        const backupUri = `${directory}${migrationBackupPrefix}${entry}${migrationTempSuffix}`
        try {
          await io.writeBase64(tempUri, cleanBase64)
          const readBack = await io.readBase64(tempUri)
          if (readBack !== cleanBase64 || !isCleanPhotoBytes(base64ToBytes(readBack))) {
            throw new Error('Clean copy failed readback verification')
          }
          if (!isCurrent()) {
            await io.remove(tempUri).catch(() => undefined)
            result.aborted = true
            return result
          }
          // Preserve the original under a temporary backup name until the clean copy is in place.
          await io.move(uri, backupUri)
          try {
            await io.move(tempUri, uri)
          } catch (moveError) {
            await io.move(backupUri, uri).catch(() => undefined)
            throw moveError
          }
          await io.remove(backupUri).catch(() => undefined)
          result.migrated += 1
        } catch {
          await io.remove(tempUri).catch(() => undefined)
          result.failed += 1
        }
      } catch {
        result.failed += 1
      }
    }
  }
  return result
}

/** Runs the safe in-place migration inside the library write queue so it never races saves, deletes, or Clear all. */
export function migrateStoredPhotoMetadata(): Promise<PhotoMigrationResult> {
  const isCurrent = currentLocalWork()
  return previousWorkStorage.queuePreviousWorkWrite(() => migrateStoredPhotoFiles(isCurrent))
}
