import * as FileSystem from 'expo-file-system/legacy'

import { nativePhotoSanitizer } from '../../modules/tracebuddy-actions/src/TraceBuddyActions'
import type { NativePhotoSanitizer } from '../../modules/tracebuddy-actions/src/TraceBuddyActions'
import { DrawingBackupError, isDrawingImageFile } from './drawingBackupModel'
import { isCompleteImage, isCompleteImageFile } from './imageCompleteness'
import { libraryReplayFolder, recentlyDeletedPhotoPrefix } from './libraryReplay'
import { currentLocalWork } from './localClearAdmission'
import { previousWorkStorage } from './nativeStorage'
import {
  base64ToBytes, bytesToBase64, canStripSafelyWithoutReencode, inspectImageBytes, isCleanPhotoBytes,
  maxPhotoPixelSide, photoJpegQuality, stripJpegOrPngMetadata,
} from './photoMetadata'
import { createPracticeSessionId, drawingImageFolders, practiceImageFolder } from './practiceSource'

const base64Encoding = { encoding: FileSystem.EncodingType.Base64 } as const
const safePhotoFileName = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/
const migrationTempPrefix = '.clean-'
const migrationBackupPrefix = '.orig-'
const migrationTempSuffix = '.pending'
const migrationRdTempPrefix = '.clean-rd-'
const migrationRdBackupPrefix = '.orig-rd-'
const cleanStateFileName = '.clean-state.json'
const defaultNativeTimeoutMs = 30_000

export type SanitizedStoredPhoto = {
  uri: string
  width?: number
  height?: number
  ext: 'jpg' | 'png'
}

export type PhotoFileInfo =
  | { exists: false }
  | { exists: true; isDirectory: boolean; size: number; modificationTime?: number }

export type PhotoFileIO = {
  documentDirectory: string | null
  cacheDirectory: string | null
  getInfo: (uri: string) => Promise<PhotoFileInfo>
  list: (directory: string) => Promise<string[]>
  makeDirectory: (directory: string) => Promise<void>
  readBase64: (uri: string) => Promise<string>
  readBase64Range?: (uri: string, position: number, length: number) => Promise<string>
  writeBase64: (uri: string, base64: string) => Promise<void>
  readText?: (uri: string) => Promise<string>
  writeText?: (uri: string, value: string) => Promise<void>
  move: (from: string, to: string) => Promise<void>
  remove: (uri: string) => Promise<void>
  native: NativePhotoSanitizer | null
  nativeTimeoutMs?: number
  queueWrite?: <T>(operation: () => Promise<T>) => Promise<T>
}

const defaultPhotoFileIO: PhotoFileIO = {
  documentDirectory: FileSystem.documentDirectory,
  cacheDirectory: FileSystem.cacheDirectory,
  getInfo: (uri) => FileSystem.getInfoAsync(uri),
  list: async (directory) => (await FileSystem.getInfoAsync(directory)).exists ? FileSystem.readDirectoryAsync(directory) : [],
  makeDirectory: (directory) => FileSystem.makeDirectoryAsync(directory, { intermediates: true }),
  readBase64: (uri) => FileSystem.readAsStringAsync(uri, base64Encoding),
  readBase64Range: (uri, position, length) =>
    FileSystem.readAsStringAsync(uri, { encoding: FileSystem.EncodingType.Base64, position, length }),
  writeBase64: (uri, base64) => FileSystem.writeAsStringAsync(uri, base64, base64Encoding),
  readText: (uri) => FileSystem.readAsStringAsync(uri),
  writeText: (uri, value) => FileSystem.writeAsStringAsync(uri, value),
  move: (from, to) => FileSystem.moveAsync({ from, to }),
  remove: (uri) => FileSystem.deleteAsync(uri, { idempotent: true }),
  native: nativePhotoSanitizer,
}

function fileExtension(uri: string) {
  return /\.([a-z0-9]{1,8})$/i.exec(uri)?.[1]?.toLowerCase() ?? 'jpg'
}

function nativeTimeout(io: PhotoFileIO) {
  return io.nativeTimeoutMs ?? defaultNativeTimeoutMs
}

function withNativeTimeout<T>(promise: Promise<T>, fallback: T, timeoutMs: number): Promise<T> {
  if (timeoutMs <= 0) return promise.catch(() => fallback)
  return new Promise<T>((resolve) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      resolve(fallback)
    }, timeoutMs)
    promise.then(
      (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(value)
      },
      () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(fallback)
      },
    )
  })
}

function yieldTurn(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof setImmediate === 'function') setImmediate(resolve)
    else setTimeout(resolve, 0)
  })
}

/**
 * Checks whether a local image file is structurally complete without loading the whole file as base64 into JS.
 * If `getInfo` or range reads are unsupported for a URI (for example Android `content://` picker URIs),
 * returns `true` so the native sanitizer performs its own full structural check before decoding.
 */
async function isFileCompleteForSanitize(uri: string, io: PhotoFileIO, knownInfo?: PhotoFileInfo): Promise<boolean> {
  let info = knownInfo
  if (!info) {
    try {
      info = await io.getInfo(uri)
    } catch {
      return true
    }
  }
  if (!info.exists || info.isDirectory || info.size <= 0) return false
  if (io.readBase64Range) {
    try {
      return await isCompleteImageFile(info.size, (position, length) => io.readBase64Range!(uri, position, length))
    } catch {
      return true
    }
  }
  try {
    const raw = await io.readBase64(uri)
    if (!raw) return false
    const bytes = base64ToBytes(raw)
    const report = inspectImageBytes(bytes)
    if (report.format === 'jpeg' || report.format === 'png') return report.complete
    return isCompleteImage(raw)
  } catch {
    return true
  }
}

/**
 * Re-encodes an imported photo into a clean JPEG or PNG inside `destinationDirectory` before saving it.
 * Uses the native pixel re-encoder on iOS/Android (which bakes EXIF orientation into pixels and caps size);
 * falls back to strict JPEG/PNG metadata allowlist stripping only when safe (orientation 1, no CMYK/ICC),
 * and refuses truncated files or any photo whose metadata cannot be stripped safely.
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
    if (!await isFileCompleteForSanitize(sourceUri, io)) {
      throw new Error('Photo file is incomplete')
    }
    const clean = await withNativeTimeout(
      io.native.sanitizeImage(
        sourceUri,
        `${destinationDirectory}${baseName}.auto`,
        maxPhotoPixelSide,
        photoJpegQuality,
      ),
      null,
      nativeTimeout(io),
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
    if (!await isFileCompleteForSanitize(sourceUri, io)) {
      throw new Error('Photo file is incomplete')
    }
    const clean = await withNativeTimeout(
      io.native.sanitizeImage(sourceUri, destinationUri, maxPhotoPixelSide, photoJpegQuality),
      null,
      nativeTimeout(io),
    )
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
 * Cleans base64 photo bytes from a backup or Recently Deleted recovery copy.
 * Returns null for incomplete/damaged files or inputs that cannot be cleaned safely (so damaged-photo
 * detection on restore stays intact and un-rotatable orientations are never damaged).
 */
export async function sanitizeBackupImageBase64(
  base64: string,
  extension: string,
  io: PhotoFileIO = defaultPhotoFileIO,
): Promise<{ base64: string; extension: 'jpg' | 'png' } | null> {
  if (!base64 || !isCompleteImage(base64)) return null
  const rawBytes = base64ToBytes(base64)
  if (rawBytes.length === 0) return null
  const report = inspectImageBytes(rawBytes)
  if (isCleanPhotoBytes(rawBytes)) {
    return { base64, extension: report.format === 'png' ? 'png' : 'jpg' }
  }
  if (io.native && io.cacheDirectory) {
    const safeExt = /^[a-z0-9]{1,8}$/i.test(extension) ? extension.toLowerCase() : 'img'
    const dir = `${io.cacheDirectory}clean-photo-export/`
    const tempUri = `${dir}.restore-${createPracticeSessionId()}.${safeExt}`
    try {
      await io.makeDirectory(dir)
      await io.writeBase64(tempUri, base64)
      const clean = await withNativeTimeout(
        io.native.sanitizeImageToBase64(tempUri, maxPhotoPixelSide, photoJpegQuality),
        null,
        nativeTimeout(io),
      )
      if (!clean || !clean.base64) return null
      if (!isCleanPhotoBytes(base64ToBytes(clean.base64))) return null
      return { base64: clean.base64, extension: clean.ext }
    } catch {
      return null
    } finally {
      await io.remove(tempUri).catch(() => undefined)
    }
  }
  const stripped = stripJpegOrPngMetadata(rawBytes)
  if (!stripped) return null
  return { base64: bytesToBase64(stripped.bytes), extension: stripped.extension }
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
    if ((report.format === 'jpeg' || report.format === 'png') && !report.complete) {
      return { extension, base64: null }
    }
  } else if (!io.native) {
    throw new DrawingBackupError('too-large')
  }

  if (!await isFileCompleteForSanitize(uri, io, info)) {
    return { extension, base64: null }
  }
  const sanitized = await withNativeTimeout(
    io.native!.sanitizeImageToBase64(uri, maxPhotoPixelSide, photoJpegQuality),
    null,
    nativeTimeout(io),
  )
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
    if (io.native?.isCleanImageFile) {
      if (await withNativeTimeout(io.native.isCleanImageFile(sourceUri), false, nativeTimeout(io))) {
        return { uri: sourceUri, release: noop }
      }
    } else {
      const rawBase64 = await io.readBase64(sourceUri)
      if (rawBase64 && isCleanPhotoBytes(base64ToBytes(rawBase64))) {
        return { uri: sourceUri, release: noop }
      }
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

type CleanFileStamp = { size: number; mtime: number }
type CleanStateMap = Record<string, CleanFileStamp>

function fileStamp(info: Extract<PhotoFileInfo, { exists: true }>): CleanFileStamp {
  return { size: info.size, mtime: info.modificationTime ?? 0 }
}

function stampMatches(stamp: CleanFileStamp | undefined, info: Extract<PhotoFileInfo, { exists: true }>) {
  return stamp !== undefined && stamp.size === info.size && stamp.mtime === (info.modificationTime ?? 0)
}

async function readCleanState(stateUri: string, io: PhotoFileIO): Promise<CleanStateMap> {
  if (!io.readText) return {}
  try {
    const info = await io.getInfo(stateUri)
    if (!info.exists || info.isDirectory) return {}
    const raw = await io.readText(stateUri)
    const parsed = JSON.parse(raw) as { version?: unknown; files?: Record<string, unknown> }
    if (parsed?.version !== 1 || typeof parsed.files !== 'object' || parsed.files === null) return {}
    const out: CleanStateMap = {}
    for (const [key, value] of Object.entries(parsed.files)) {
      if (typeof value === 'object' && value !== null) {
        const { size, mtime } = value as { size?: unknown; mtime?: unknown }
        if (typeof size === 'number' && Number.isFinite(size) && typeof mtime === 'number' && Number.isFinite(mtime)) {
          out[key] = { size, mtime }
        }
      }
    }
    return out
  } catch {
    return {}
  }
}

async function writeCleanState(stateUri: string, state: CleanStateMap, io: PhotoFileIO): Promise<void> {
  if (!io.writeText) return
  const keys = Object.keys(state)
  if (keys.length === 0) {
    await io.remove(stateUri).catch(() => undefined)
    return
  }
  const parent = stateUri.slice(0, stateUri.lastIndexOf('/') + 1)
  const tempUri = `${stateUri}.pending`
  try {
    if (parent) await io.makeDirectory(parent)
    await io.writeText(tempUri, JSON.stringify({ version: 1, files: state }))
    await io.remove(stateUri).catch(() => undefined)
    await io.move(tempUri, stateUri)
  } catch {
    await io.remove(tempUri).catch(() => undefined)
  }
}

async function replaceFileSafely(tempUri: string, destinationUri: string, backupUri: string, io: PhotoFileIO): Promise<boolean> {
  if (io.native?.replaceImageAtomically) {
    const replaced = await withNativeTimeout(
      io.native.replaceImageAtomically(tempUri, destinationUri),
      false,
      nativeTimeout(io),
    )
    if (replaced) return true
  }
  try {
    await io.move(destinationUri, backupUri)
    try {
      await io.move(tempUri, destinationUri)
    } catch (moveError) {
      await io.move(backupUri, destinationUri).catch(() => undefined)
      throw moveError
    }
    await io.remove(backupUri).catch(() => undefined)
    return true
  } catch {
    await io.remove(tempUri).catch(() => undefined)
    return false
  }
}

/**
 * Safely migrates existing stored photos (uploads, paper keepsakes, and Recently Deleted photo copies)
 * in the background without blocking drawing saves or risking data loss:
 * - records per-file clean state (`size` + `mtime`) in `.clean-state.json` so later launches skip clean
 *   files without reading them and interrupted runs resume where they left off;
 * - checks cleanliness with a cheap native check when available instead of decoding base64 in JS;
 * - skips structurally incomplete/truncated files so they are never damaged;
 * - performs slow native decode/re-encode to a sibling `.pending` file OUTSIDE the library write queue
 *   and acquires the write queue ONLY per file for the fast stat re-check + atomic swap;
 * - recovers orphaned `.orig-*.pending` backups and removes stale `.clean-*.pending` temp files;
 * - stops cleanly if `isCurrent()` turns false (e.g. Clear all).
 */
export async function migrateStoredPhotoFiles(
  isCurrent: () => boolean,
  io: PhotoFileIO = defaultPhotoFileIO,
): Promise<PhotoMigrationResult> {
  const result: PhotoMigrationResult = { migrated: 0, skipped: 0, failed: 0, aborted: false }
  if (!io.documentDirectory) return result
  const queueWrite = io.queueWrite ?? previousWorkStorage.queuePreviousWorkWrite
  const uploadsDirectory = `${io.documentDirectory}${practiceImageFolder}/`
  const repairDirectory = `${io.documentDirectory}${libraryReplayFolder}/repair/`
  const stateUri = `${uploadsDirectory}${cleanStateFileName}`
  const state = await readCleanState(stateUri, io)
  let stateDirty = false
  const seenKeys = new Set<string>()
  const timeoutMs = nativeTimeout(io)

  // Step 1: Recover any interrupted backups and remove stale temp files (per-directory, quick queue turn only when needed).
  for (const folder of drawingImageFolders) {
    if (!isCurrent()) {
      result.aborted = true
      return result
    }
    const directory = `${io.documentDirectory}${folder}/`
    let entries: string[]
    try {
      entries = await io.list(directory)
    } catch {
      continue
    }
    const pendingEntries = entries.filter((entry) =>
      entry.endsWith(migrationTempSuffix)
      && (entry.startsWith(migrationTempPrefix) || entry.startsWith(migrationBackupPrefix)),
    )
    if (pendingEntries.length > 0) {
      await queueWrite(async () => {
        if (!isCurrent()) return
        const currentEntries = new Set(await io.list(directory).catch(() => [] as string[]))
        for (const entry of pendingEntries) {
          if (!currentEntries.has(entry)) continue
          if (entry.startsWith(migrationRdBackupPrefix) && entry.endsWith(migrationTempSuffix)) {
            const rdName = entry.slice(migrationRdBackupPrefix.length, -migrationTempSuffix.length)
            if (rdName.startsWith(recentlyDeletedPhotoPrefix) && rdName.endsWith('.json')) {
              const target = repairDirectory + rdName
              const targetInfo = await io.getInfo(target).catch(() => ({ exists: true as const }))
              if (!targetInfo.exists) {
                await io.move(directory + entry, target).catch(() => undefined)
              } else {
                await io.remove(directory + entry).catch(() => undefined)
              }
            } else {
              await io.remove(directory + entry).catch(() => undefined)
            }
          } else if (entry.startsWith(migrationTempPrefix) && entry.endsWith(migrationTempSuffix)) {
            await io.remove(directory + entry).catch(() => undefined)
          } else if (entry.startsWith(migrationBackupPrefix) && entry.endsWith(migrationTempSuffix)) {
            const originalName = entry.slice(migrationBackupPrefix.length, -migrationTempSuffix.length)
            if (safePhotoFileName.test(originalName) && !currentEntries.has(originalName)) {
              await io.move(directory + entry, directory + originalName).catch(() => undefined)
              currentEntries.add(originalName)
            } else {
              await io.remove(directory + entry).catch(() => undefined)
            }
          }
        }
      })
    }
  }

  // Step 2: Migrate stored photos in uploads/ and keepsakes/ one file at a time.
  for (const folder of drawingImageFolders) {
    if (!isCurrent()) {
      result.aborted = true
      return result
    }
    const directory = `${io.documentDirectory}${folder}/`
    let entries: string[]
    try {
      entries = await io.list(directory)
    } catch {
      continue
    }

    for (const entry of entries) {
      if (!isCurrent()) {
        result.aborted = true
        return result
      }
      if (!safePhotoFileName.test(entry)) continue
      const key = `${folder}/${entry}`
      const uri = directory + entry
      seenKeys.add(key)

      try {
        const beforeInfo = await io.getInfo(uri)
        if (!beforeInfo.exists || beforeInfo.isDirectory || beforeInfo.size === 0) continue

        if (stampMatches(state[key], beforeInfo)) {
          result.skipped += 1
          continue
        }

        await yieldTurn()
        if (!isCurrent()) {
          result.aborted = true
          return result
        }

        // Cheap clean check outside the write queue: use native check when available so clean files never cross base64 into JS.
        if (io.native?.isCleanImageFile) {
          const alreadyClean = await withNativeTimeout(io.native.isCleanImageFile(uri), false, timeoutMs)
          if (alreadyClean) {
            state[key] = fileStamp(beforeInfo)
            stateDirty = true
            result.skipped += 1
            continue
          }
        }

        // Before re-encoding, verify structural completeness so truncated JPEGs/PNGs are left untouched.
        if (!await isFileCompleteForSanitize(uri, io, beforeInfo)) {
          result.failed += 1
          continue
        }

        const tempUri = `${directory}${migrationTempPrefix}${createPracticeSessionId()}${migrationTempSuffix}`
        const backupUri = `${directory}${migrationBackupPrefix}${entry}${migrationTempSuffix}`
        let prepared = false

        if (io.native) {
          // If native doesn't expose isCleanImageFile (e.g. older wrapper/stub), check completeness/cleanliness before re-encoding.
          if (!io.native.isCleanImageFile) {
            const rawBase64 = await io.readBase64(uri)
            if (rawBase64 && isCleanPhotoBytes(base64ToBytes(rawBase64))) {
              state[key] = fileStamp(beforeInfo)
              stateDirty = true
              result.skipped += 1
              continue
            }
          }
          // Heavy decode + pixel re-encode runs OUTSIDE the library write queue into a sibling temp file.
          const sanitized = await withNativeTimeout(
            io.native.sanitizeImage(uri, tempUri, maxPhotoPixelSide, photoJpegQuality),
            null,
            timeoutMs,
          )
          prepared = sanitized !== null
          if (!prepared) await io.remove(tempUri).catch(() => undefined)
        } else {
          const rawBase64 = await io.readBase64(uri)
          if (!rawBase64) continue
          const rawBytes = base64ToBytes(rawBase64)
          if (isCleanPhotoBytes(rawBytes)) {
            state[key] = fileStamp(beforeInfo)
            stateDirty = true
            result.skipped += 1
            continue
          }
          const report = inspectImageBytes(rawBytes)
          if (!canStripSafelyWithoutReencode(report)) {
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
          try {
            await io.writeBase64(tempUri, cleanBase64)
            const readBack = await io.readBase64(tempUri)
            if (readBack !== cleanBase64 || !isCleanPhotoBytes(base64ToBytes(readBack))) {
              throw new Error('Clean copy failed readback verification')
            }
            prepared = true
          } catch {
            await io.remove(tempUri).catch(() => undefined)
          }
        }

        if (!prepared) {
          result.failed += 1
          continue
        }

        // Acquire the library write queue ONLY for this single file's stat re-check, atomic swap, and state update.
        const beforeStamp = fileStamp(beforeInfo)
        const outcome = await queueWrite(async () => {
          if (!isCurrent()) {
            await io.remove(tempUri).catch(() => undefined)
            return 'aborted' as const
          }
          const currentInfo = await io.getInfo(uri).catch(() => ({ exists: false as const }))
          if (!currentInfo.exists || currentInfo.isDirectory || !stampMatches(beforeStamp, currentInfo)) {
            // File was removed or modified while re-encoding in the background: discard the stale temp copy.
            await io.remove(tempUri).catch(() => undefined)
            return 'changed' as const
          }
          const swapped = await replaceFileSafely(tempUri, uri, backupUri, io)
          if (!swapped) return 'failed' as const
          const afterInfo = await io.getInfo(uri).catch(() => ({ exists: false as const }))
          if (afterInfo.exists && !afterInfo.isDirectory) {
            state[key] = fileStamp(afterInfo)
            stateDirty = false
            await writeCleanState(stateUri, state, io)
          }
          return 'migrated' as const
        })

        if (outcome === 'aborted') {
          result.aborted = true
          return result
        }
        if (outcome === 'migrated') result.migrated += 1
        else if (outcome === 'failed') result.failed += 1
      } catch {
        result.failed += 1
      }
    }
  }

  // Step 3: Clean existing Recently Deleted photo recovery copies (`recently-deleted-photo-*.json`) per file.
  if (io.readText && io.writeText) {
    const repairEntries = await io.list(repairDirectory).catch(() => [] as string[])
    for (const entry of repairEntries) {
      if (!isCurrent()) {
        result.aborted = true
        return result
      }
      if (!entry.startsWith(recentlyDeletedPhotoPrefix) || !entry.endsWith('.json')) continue
      const key = `rd/${entry}`
      const uri = repairDirectory + entry
      seenKeys.add(key)

      try {
        const beforeInfo = await io.getInfo(uri)
        if (!beforeInfo.exists || beforeInfo.isDirectory || beforeInfo.size === 0) continue
        if (stampMatches(state[key], beforeInfo)) {
          result.skipped += 1
          continue
        }
        await yieldTurn()
        if (!isCurrent()) {
          result.aborted = true
          return result
        }
        const rawText = await io.readText(uri)
        let parsed: { version?: unknown; path?: unknown; base64?: unknown }
        try {
          parsed = JSON.parse(rawText) as { version?: unknown; path?: unknown; base64?: unknown }
        } catch {
          continue
        }
        if (parsed.version !== 1 || typeof parsed.path !== 'string' || typeof parsed.base64 !== 'string') continue
        const rawBytes = base64ToBytes(parsed.base64)
        if (isCleanPhotoBytes(rawBytes)) {
          state[key] = fileStamp(beforeInfo)
          stateDirty = true
          result.skipped += 1
          continue
        }
        const cleaned = await sanitizeBackupImageBase64(parsed.base64, fileExtension(parsed.path), io)
        if (!cleaned) {
          result.failed += 1
          continue
        }
        // Stage temp files under uploads/ (never inside repair/) so repair/ never contains stray .pending files.
        await io.makeDirectory(uploadsDirectory)
        const tempUri = `${uploadsDirectory}${migrationRdTempPrefix}${createPracticeSessionId()}.json${migrationTempSuffix}`
        const backupUri = `${uploadsDirectory}${migrationRdBackupPrefix}${entry}${migrationTempSuffix}`
        const nextText = JSON.stringify({ version: 1, path: parsed.path, base64: cleaned.base64 })
        try {
          await io.writeText(tempUri, nextText)
          const readBack = await io.readText(tempUri)
          if (readBack !== nextText) throw new Error('Recently Deleted clean copy failed readback')
        } catch {
          await io.remove(tempUri).catch(() => undefined)
          result.failed += 1
          continue
        }
        const beforeStamp = fileStamp(beforeInfo)
        const outcome = await queueWrite(async () => {
          if (!isCurrent()) {
            await io.remove(tempUri).catch(() => undefined)
            return 'aborted' as const
          }
          const currentInfo = await io.getInfo(uri).catch(() => ({ exists: false as const }))
          if (!currentInfo.exists || currentInfo.isDirectory || !stampMatches(beforeStamp, currentInfo)) {
            await io.remove(tempUri).catch(() => undefined)
            return 'changed' as const
          }
          try {
            await io.move(uri, backupUri)
            try {
              await io.move(tempUri, uri)
            } catch (moveError) {
              await io.move(backupUri, uri).catch(() => undefined)
              throw moveError
            }
            await io.remove(backupUri).catch(() => undefined)
          } catch {
            await io.remove(tempUri).catch(() => undefined)
            return 'failed' as const
          }
          const afterInfo = await io.getInfo(uri).catch(() => ({ exists: false as const }))
          if (afterInfo.exists && !afterInfo.isDirectory) {
            state[key] = fileStamp(afterInfo)
            stateDirty = false
            await writeCleanState(stateUri, state, io)
          }
          return 'migrated' as const
        })
        if (outcome === 'aborted') {
          result.aborted = true
          return result
        }
        if (outcome === 'migrated') result.migrated += 1
        else if (outcome === 'failed') result.failed += 1
      } catch {
        result.failed += 1
      }
    }
  }

  // Prune entries for photos that no longer exist and persist newly verified clean files.
  for (const key of Object.keys(state)) {
    if (!seenKeys.has(key)) {
      delete state[key]
      stateDirty = true
    }
  }
  if (stateDirty && isCurrent()) {
    await queueWrite(async () => {
      if (!isCurrent()) return
      await writeCleanState(stateUri, state, io)
    })
  }
  return result
}

let activeMigration: Promise<PhotoMigrationResult> | null = null

/**
 * Runs the safe background in-place migration without holding the library write queue across scans.
 * Deduplicates concurrent calls so relaunching a focus effect never runs two migrations at once.
 */
export function migrateStoredPhotoMetadata(): Promise<PhotoMigrationResult> {
  if (activeMigration) return activeMigration
  const isCurrent = currentLocalWork()
  const run = migrateStoredPhotoFiles(isCurrent).finally(() => {
    if (activeMigration === run) activeMigration = null
  })
  activeMigration = run
  return run
}
