// Photo metadata check (#247): feeds synthetic JPEG/PNG/HEIC fixtures carrying GPS coordinates,
// camera make/model, EXIF orientation 6, XMP, IPTC, COM, trailing bytes, and an UNAPPROVED-<random>
// marker through My photo import, 1.x import, paper keepsake save, backup export, Save to Photos,
// worksheet print/share, safe in-place migration, and old-backup restore + re-export.
//
// Pass a git ref (for example `origin/main`) to verify the checks fail against main's behavior.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import ts from 'typescript'

import * as catalog from '../mobile/src/data/catalog'
import * as drawingSession from '../mobile/src/data/drawingSession'
import * as imageCompleteness from '../mobile/src/data/imageCompleteness'
import * as libraryReplay from '../mobile/src/data/libraryReplay'
import * as localClearAdmission from '../mobile/src/data/localClearAdmission'
import * as paperCopyIdentity from '../mobile/src/data/paperCopyIdentity'
import * as paperKeepsakeModel from '../mobile/src/data/paperKeepsakeModel'
import * as photoMetadata from '../mobile/src/data/photoMetadata'
import * as practiceSource from '../mobile/src/data/practiceSource'
import * as previousWork from '../mobile/src/data/previousWork'
import { undatedDrawingTime } from '../mobile/practiceStorageModel'
import { buildWorksheetHtml, drawings as sharedDrawings } from '../shared'
import * as captureUtils from '../mobile/captureUtils'
import { documentCapture } from '../mobile/nativeSafetyModel'
import { photoAccessAllowed } from '../mobile/practiceModel'
import * as exportRevision from '../mobile/src/features/photos/exportRevision'
import { createHookRuntime, loadHookModule } from './paper-hook-harness'
import { backupJson, docs, nativeEnv } from './native-storage-fakes'

const baseline = process.argv[2]
const token = `UNAPPROVED-${randomBytes(6).toString('hex')}`
const readSource = (file: string) => baseline
  ? execFileSync('git', ['show', `${baseline}:${file}`], { encoding: 'utf8' })
  : readFileSync(file, 'utf8')

// Minimal valid 1x1 baseline JPEG (SOI + DQT + SOF0 + DHT + SOS + 1x1 entropy data + EOI).
const cleanBaseJpeg = Buffer.from(
  '/9j/2wBDAAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQH/'
  + 'wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==',
  'base64',
)

// Minimal valid 1x1 clean PNG (IHDR + IDAT + IEND).
const cleanBasePng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
)

function u16BE(value: number) {
  return Buffer.from([(value >> 8) & 0xff, value & 0xff])
}

function u32BE(value: number) {
  return Buffer.from([(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff])
}

function jpegSegment(marker: number, payload: Buffer) {
  return Buffer.concat([Buffer.from([0xff, marker]), u16BE(payload.length + 2), payload])
}

/** Builds a real TIFF/EXIF APP1 payload with Make, Model, ImageDescription, Orientation, EXIF SubIFD, and GPS SubIFD. */
function buildExifPayload(markerToken: string, orientation: number): Buffer {
  const header = Buffer.concat([Buffer.from('MM'), u16BE(42), u32BE(8)])
  const make = Buffer.from('TraceCam\0', 'ascii')
  const model = Buffer.from(`Model-${markerToken}\0`, 'ascii')
  const desc = Buffer.from(`Desc-${markerToken}\0`, 'ascii')
  const userComment = Buffer.from(`ASCII\x00\x00\x00${markerToken}`, 'ascii')
  const lens = Buffer.from(`Lens-${markerToken}\0`, 'ascii')

  // Layout inside TIFF buffer (offsets from start of TIFF header):
  // 0..7: TIFF header
  // IFD0: 6 entries (Make, Model, ImageDescription, Orientation, ExifIFDPointer, GPSInfoIFDPointer)
  const ifd0Offset = 8
  const ifd0Size = 2 + 6 * 12 + 4
  const exifIfdOffset = ifd0Offset + ifd0Size
  const exifIfdSize = 2 + 2 * 12 + 4
  const gpsIfdOffset = exifIfdOffset + exifIfdSize
  const gpsIfdSize = 2 + 4 * 12 + 4
  let dataCursor = gpsIfdOffset + gpsIfdSize

  const alloc = (buf: Buffer) => {
    const offset = dataCursor
    dataCursor += buf.length
    return { offset, buf }
  }
  const makeData = alloc(make)
  const modelData = alloc(model)
  const descData = alloc(desc)
  const commentData = alloc(userComment)
  const lensData = alloc(lens)
  // GPSLatitude: 13 deg, 26 min, 39.48 sec (Guam synthetic coordinates)
  const latData = alloc(Buffer.concat([u32BE(13), u32BE(1), u32BE(26), u32BE(1), u32BE(3948), u32BE(100)]))
  // GPSLongitude: 144 deg, 47 min, 37.32 sec
  const lonData = alloc(Buffer.concat([u32BE(144), u32BE(1), u32BE(47), u32BE(1), u32BE(3732), u32BE(100)]))

  const entry = (tag: number, type: number, count: number, valueOrOffset: number) =>
    Buffer.concat([u16BE(tag), u16BE(type), u32BE(count), u32BE(valueOrOffset)])
  const shortEntry = (tag: number, value: number) =>
    Buffer.concat([u16BE(tag), u16BE(3), u32BE(1), u16BE(value), u16BE(0)])
  const ascii4Entry = (tag: number, text: string) =>
    Buffer.concat([u16BE(tag), u16BE(2), u32BE(text.length), Buffer.from(text.padEnd(4, '\0'), 'ascii').subarray(0, 4)])

  const ifd0 = Buffer.concat([
    u16BE(6),
    entry(0x010e, 2, desc.length, descData.offset),
    entry(0x010f, 2, make.length, makeData.offset),
    entry(0x0110, 2, model.length, modelData.offset),
    shortEntry(0x0112, orientation),
    entry(0x8769, 4, 1, exifIfdOffset),
    entry(0x8825, 4, 1, gpsIfdOffset),
    u32BE(0),
  ])
  const exifIfd = Buffer.concat([
    u16BE(2),
    entry(0x9286, 7, userComment.length, commentData.offset),
    entry(0xa434, 2, lens.length, lensData.offset),
    u32BE(0),
  ])
  const gpsIfd = Buffer.concat([
    u16BE(4),
    ascii4Entry(0x0001, 'N\0'),
    entry(0x0002, 5, 3, latData.offset),
    ascii4Entry(0x0003, 'E\0'),
    entry(0x0004, 5, 3, lonData.offset),
    u32BE(0),
  ])

  return Buffer.concat([
    Buffer.from('Exif\0\0', 'ascii'),
    header,
    ifd0,
    exifIfd,
    gpsIfd,
    makeData.buf,
    modelData.buf,
    descData.buf,
    commentData.buf,
    lensData.buf,
    latData.buf,
    lonData.buf,
  ])
}

/** Builds a synthetic JPEG carrying GPS, camera make/model, EXIF, XMP, IPTC, COM, orientation, and trailing UNAPPROVED marker. */
function makeDirtyJpeg(markerToken: string, orientation = 6): Buffer {
  const jfif = Buffer.from([0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x48, 0x00, 0x48, 0x00, 0x00])
  const exif = buildExifPayload(markerToken, orientation)
  const xmp = Buffer.from(`http://ns.adobe.com/xap/1.0/\x00<x:xmpmeta><dc:description>${markerToken}</dc:description></x:xmpmeta>`, 'utf8')
  const iptc = Buffer.from(`Photoshop 3.0\x008BIM\x04\x04\x00\x00\x00\x00${markerToken}`, 'binary')
  const com = Buffer.from(`comment:${markerToken}`, 'utf8')
  const trailing = Buffer.from(`TRAILING-${markerToken}`, 'utf8')
  return Buffer.concat([
    cleanBaseJpeg.subarray(0, 2),
    jpegSegment(0xe0, jfif),
    jpegSegment(0xe1, exif),
    jpegSegment(0xe1, xmp),
    jpegSegment(0xed, iptc),
    jpegSegment(0xfe, com),
    cleanBaseJpeg.subarray(2),
    trailing,
  ])
}

/** Builds a synthetic PNG carrying eXIf, tEXt, iTXt, tIME chunks and trailing bytes with the marker. */
function makeDirtyPng(markerToken: string): Buffer {
  const chunk = (type: string, body: Buffer) => Buffer.concat([u32BE(body.length), Buffer.from(type, 'ascii'), body, u32BE(0)])
  const beforeIend = cleanBasePng.subarray(0, cleanBasePng.length - 12)
  const iend = cleanBasePng.subarray(cleanBasePng.length - 12)
  return Buffer.concat([
    beforeIend,
    chunk('eXIf', buildExifPayload(markerToken, 1).subarray(6)),
    chunk('tEXt', Buffer.from(`Comment\x00${markerToken}`, 'utf8')),
    chunk('iTXt', Buffer.from(`Description\x00\x00\x00\x00\x00${markerToken}`, 'utf8')),
    chunk('tIME', Buffer.from([0x07, 0xea, 12, 22, 10, 0, 0])),
    iend,
    Buffer.from(`TRAILING-${markerToken}`, 'utf8'),
  ])
}

/** Builds a synthetic HEIC container carrying Exif/GPS and the marker. */
function makeDirtyHeic(markerToken: string): Buffer {
  const box = (type: string, body: Buffer) => Buffer.concat([u32BE(body.length + 8), Buffer.from(type, 'ascii'), body])
  return Buffer.concat([
    box('ftyp', Buffer.from('heic\0\0\0\0mif1heic', 'ascii')),
    box('meta', Buffer.concat([Buffer.from('Exif'), buildExifPayload(markerToken, 6)])),
    box('mdat', Buffer.from([1, 2, 3, 4])),
  ])
}

function makeCmykApp14Jpeg(markerToken: string): Buffer {
  // Valid baseline JPEG carrying an Adobe APP14 color transform marker (0xEE) and EXIF metadata.
  const app14 = jpegSegment(0xee, Buffer.from([0x41, 0x64, 0x6f, 0x62, 0x65, 0x00, 0x64, 0x00, 0x00, 0x00, 0x00, 0x02]))
  const exif = jpegSegment(0xe1, buildExifPayload(markerToken, 1))
  return Buffer.concat([cleanBaseJpeg.subarray(0, 2), app14, exif, cleanBaseJpeg.subarray(2)])
}

const dirtyJpeg = makeDirtyJpeg(token, 6)
const dirtyJpegUpright = makeDirtyJpeg(token, 1)
const dirtyCmykJpeg = makeCmykApp14Jpeg(token)
const eoiPos = dirtyJpegUpright.indexOf(Buffer.from([0xff, 0xd9]))
const truncatedJpeg = dirtyJpegUpright.subarray(0, eoiPos - 2)
const dirtyPng = makeDirtyPng(token)
const dirtyHeic = makeDirtyHeic(token)

function assertCleanPhotoBuffer(buf: Buffer, label: string) {
  const report = photoMetadata.inspectImageBytes(buf)
  assert.equal(report.complete, true, `${label}: image must be structurally complete`)
  assert.equal(report.hasMetadata, false, `${label}: no metadata may survive (found: ${report.findings.join(', ')})`)
  assert.equal(report.needsReencode, false, `${label}: output must not need re-encoding`)
  assert.ok(report.format === 'jpeg' || report.format === 'png', `${label}: expected jpeg or png, got ${report.format}`)
  for (const forbidden of [token, 'UNAPPROVED-', 'TraceCam', 'Photoshop', '8BIM', 'http://ns.adobe.com/xap', 'Exif\0\0', 'TRAILING-']) {
    assert.equal(buf.includes(Buffer.from(forbidden, 'utf8')), false, `${label}: output bytes still contain ${forbidden}`)
  }
}

/** Loads a module from either current disk or `<baseline>` via git show. */
function loadFromSource<T>(file: string, modules: Record<string, unknown>, globals: Record<string, unknown> = {}) {
  const source = readSource(file)
  const { outputText } = ts.transpileModule(source, {
    fileName: file,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  })
  const mod = { exports: {} as T }
  const names = Object.keys(globals)
  const fn = new Function('require', 'module', 'exports', ...names, outputText)
  fn((specifier: string) => {
    if (specifier in modules) return modules[specifier]
    throw new Error(`Unstubbed import ${specifier} in ${file}`)
  }, mod, mod.exports, ...names.map((name) => globals[name]))
  return mod.exports
}

/** Native sanitizer test double that mirrors PhotoSanitizer.swift / PhotoSanitizer.kt: strips metadata, bakes orientation, keeps PNG as PNG. */
function makeNativeSanitizerDouble(
  files: Map<string, string>,
  hooks?: {
    onSanitizeImage?: (sourceUri: string, destinationUri: string) => Promise<void> | void
    onIsClean?: (sourceUri: string) => void
  },
) {
  const counts = { sanitizeImage: 0, sanitizeImageToBase64: 0, isCleanImageFile: 0, replaceImageAtomically: 0 }
  const sanitizeBytes = (raw: Buffer) => {
    const base64 = raw.toString('base64')
    if (!imageCompleteness.isCompleteImage(base64)) return null
    const report = photoMetadata.inspectImageBytes(raw)
    if (report.format === 'heif') {
      return { bytes: cleanBaseJpeg, width: 300, height: 400, ext: 'jpg' as const }
    }
    if (report.format === 'png') {
      const stripped = photoMetadata.stripJpegOrPngMetadata(raw)
      return { bytes: Buffer.from(stripped ? stripped.bytes : cleanBasePng), width: 400, height: 300, ext: 'png' as const }
    }
    if (report.format === 'jpeg') {
      const turned = report.orientation !== null && report.orientation >= 5 && report.orientation <= 8
      const stripped = photoMetadata.stripJpegOrPngMetadata(raw)
      return {
        bytes: Buffer.from(stripped ? stripped.bytes : cleanBaseJpeg),
        width: turned ? 300 : 400,
        height: turned ? 400 : 300,
        ext: 'jpg' as const,
      }
    }
    return null
  }
  return {
    counts,
    async sanitizeImage(sourceUri: string, destinationUri: string) {
      counts.sanitizeImage += 1
      await hooks?.onSanitizeImage?.(sourceUri, destinationUri)
      const rawBase64 = files.get(sourceUri)
      if (!rawBase64) return null
      const clean = sanitizeBytes(Buffer.from(rawBase64, 'base64'))
      if (!clean) return null
      const targetUri = destinationUri.endsWith('.auto')
        ? `${destinationUri.slice(0, -5)}.${clean.ext}`
        : destinationUri
      files.set(targetUri, clean.bytes.toString('base64'))
      return { uri: targetUri, width: clean.width, height: clean.height, ext: clean.ext }
    },
    async sanitizeImageToBase64(sourceUri: string) {
      counts.sanitizeImageToBase64 += 1
      const rawBase64 = files.get(sourceUri)
      if (!rawBase64) return null
      const clean = sanitizeBytes(Buffer.from(rawBase64, 'base64'))
      if (!clean) return null
      return { base64: clean.bytes.toString('base64'), width: clean.width, height: clean.height, ext: clean.ext }
    },
    async isCleanImageFile(sourceUri: string) {
      counts.isCleanImageFile += 1
      hooks?.onIsClean?.(sourceUri)
      const rawBase64 = files.get(sourceUri)
      if (!rawBase64) return false
      return photoMetadata.isCleanPhotoBytes(Buffer.from(rawBase64, 'base64'))
    },
    async replaceImageAtomically(tempUri: string, destinationUri: string) {
      counts.replaceImageAtomically += 1
      const cleanBase64 = files.get(tempUri)
      if (!cleanBase64 || !photoMetadata.isCleanPhotoBytes(Buffer.from(cleanBase64, 'base64'))) return false
      files.set(destinationUri, cleanBase64)
      files.delete(tempUri)
      return true
    },
  }
}

/** Extends nativeEnv's fileSystem so base64 range reads & byte sizes also work for ImagePicker/Camera cache fixtures. */
function makeBinaryAwareFs(env: ReturnType<typeof nativeEnv>) {
  const isCachePhoto = (uri: string) =>
    uri.startsWith(`${env.fileSystem.cacheDirectory}ImagePicker/`)
    || uri.startsWith(`${env.fileSystem.cacheDirectory}Camera/`)
    || uri.startsWith(`${env.fileSystem.cacheDirectory}clean-photo-export/`)
  return {
    ...env.fileSystem,
    async getInfoAsync(uri: string) {
      const info = await env.fileSystem.getInfoAsync(uri)
      if (info.exists && !info.isDirectory && isCachePhoto(uri) && env.files.has(uri)) {
        return { ...info, size: Buffer.byteLength(env.files.get(uri)!, 'base64') }
      }
      return info
    },
    async readAsStringAsync(uri: string, options: { encoding?: string; position?: number; length?: number } = {}) {
      if (isCachePhoto(uri) && env.files.has(uri)) {
        const all = Buffer.from(env.files.get(uri)!, 'base64')
        const { position, length } = options
        const bytes = position !== undefined && length !== undefined ? all.subarray(position, position + length) : all
        return bytes.toString('base64')
      }
      return env.fileSystem.readAsStringAsync(uri, options)
    },
  }
}

function makePhotoSanitizerModule(env: ReturnType<typeof nativeEnv>, native: ReturnType<typeof makeNativeSanitizerDouble> | null) {
  return loadHookModule<typeof import('../mobile/src/data/photoSanitizer')>('mobile/src/data/photoSanitizer.ts', {
    'expo-file-system/legacy': makeBinaryAwareFs(env),
    '../../modules/tracebuddy-actions/src/TraceBuddyActions': { nativePhotoSanitizer: native },
    './drawingBackupModel': loadHookModule('mobile/src/data/drawingBackupModel.ts', {
      '../../../shared': { drawingById: () => undefined, normalizeLearningProgress: (v: unknown) => v },
      '../../../shared/lessons/drawingLessons': { drawingLessonById: () => undefined },
      '../features/learn/lessonPractice': { lessonForSession: () => undefined },
      '../../practiceStorageModel': { undatedDrawingTime: '' },
      './paperCopyIdentity': paperCopyIdentity,
      './drawingRecords': { canUseDrawingRecordFile: () => true },
      './legacyFavoriteSubjects': { legacyFavoriteSubjects: new Set(), mergeLegacyFavoriteSubjects: (a: string[]) => a },
      './legacyPractice': { isHistoricalLegacyPracticeSessionId: () => false },
      './drawingRestoreIdentity': {},
      './lessonAttempts': {},
      './lessonRestore': {},
      './practiceImageCleanup': {},
      './photoMetadata': photoMetadata,
      './practiceSource': practiceSource,
      './previousWork': previousWork,
    }),
    './imageCompleteness': imageCompleteness,
    './libraryReplay': libraryReplay,
    './localClearAdmission': localClearAdmission,
    './nativeStorage': env.native,
    './photoMetadata': photoMetadata,
    './practiceSource': practiceSource,
  })
}

const failures: string[] = []
async function check(name: string, run: () => Promise<void> | void) {
  try {
    await run()
    console.log(`PASS ${name}`)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error(`FAIL ${name}: ${message}`)
    failures.push(`${name}: ${message}`)
  }
}

// Sanity-check the fixtures themselves first: they MUST carry GPS, EXIF, XMP, IPTC, COM, and the UNAPPROVED token.
await check('synthetic fixtures carry GPS, camera make/model, XMP, IPTC, COM and UNAPPROVED marker', () => {
  const jpegReport = photoMetadata.inspectImageBytes(dirtyJpeg)
  assert.equal(jpegReport.format, 'jpeg')
  assert.equal(jpegReport.complete, true)
  assert.equal(jpegReport.hasMetadata, true)
  assert.equal(jpegReport.orientation, 6)
  for (const expected of ['JPEG:EXIF', 'JPEG:XMP', 'JPEG:IPTC', 'JPEG:COM', 'JPEG:trailing-bytes']) {
    assert.ok(jpegReport.findings.includes(expected), `missing ${expected} in ${jpegReport.findings.join(', ')}`)
  }
  assert.ok(dirtyJpeg.includes(Buffer.from(token, 'utf8')))
  assert.ok(dirtyJpeg.includes(Buffer.from('TraceCam', 'utf8')))

  const pngReport = photoMetadata.inspectImageBytes(dirtyPng)
  assert.equal(pngReport.format, 'png')
  assert.equal(pngReport.complete, true)
  assert.equal(pngReport.hasMetadata, true)
  for (const expected of ['PNG:eXIf', 'PNG:tEXt', 'PNG:iTXt', 'PNG:tIME', 'PNG:trailing-bytes']) {
    assert.ok(pngReport.findings.includes(expected), `missing ${expected} in ${pngReport.findings.join(', ')}`)
  }

  const heicReport = photoMetadata.inspectImageBytes(dirtyHeic)
  assert.equal(heicReport.format, 'heif')
  assert.equal(heicReport.hasMetadata, true)
  assert.equal(heicReport.needsReencode, true)
})

// 1. New import: 2.0 My photo (`pickDrawingPhoto`)
await check('2.0 My photo import strips GPS, camera make/model, XMP, IPTC, COM, orientation and UNAPPROVED marker', async () => {
  for (const useNative of [true, false]) {
    const env = nativeEnv()
    const pickedPath = `${env.fileSystem.cacheDirectory}ImagePicker/picked-${useNative ? 'native' : 'fallback'}.jpg`
    const fixture = useNative ? dirtyJpeg : dirtyJpegUpright
    env.files.set(pickedPath, fixture.toString('base64'))
    const native = useNative ? makeNativeSanitizerDouble(env.files) : null
    const photoSanitizer = baseline ? undefined : makePhotoSanitizerModule(env, native)
    // Make fileSystem.readAsStringAsync read base64 from ImagePicker cache too (matching Expo FileSystem).
    const fs = {
      ...env.fileSystem,
      async readAsStringAsync(uri: string) {
        if (!env.files.has(uri)) throw new Error(`No file ${uri}`)
        return env.files.get(uri)!
      },
    }
    const drawingPhotos = loadFromSource<typeof import('../mobile/src/data/drawingPhotos')>('mobile/src/data/drawingPhotos.ts', {
      'expo-file-system/legacy': fs,
      'expo-image-picker': {
        requestMediaLibraryPermissionsAsync: async () => ({ granted: true, status: 'granted', canAskAgain: true }),
        launchImageLibraryAsync: async () => ({
          canceled: false,
          assets: [{ uri: pickedPath, fileName: 'IMG_0001.JPG', width: 400, height: 300 }],
        }),
      },
      'react-native': { Alert: { alert: () => undefined }, Linking: { openSettings: async () => undefined } },
      '../../practiceModel': { photoAccessAllowed },
      './drawingImageFiles': env.drawingImageFiles,
      './localClearAdmission': localClearAdmission,
      './nativeStorage': env.native,
      ...(photoSanitizer ? { './photoSanitizer': photoSanitizer } : {}),
      './practiceSource': practiceSource,
    })
    const picked = await drawingPhotos.pickDrawingPhoto()
    assert.ok(picked, 'pickDrawingPhoto returned a photo')
    const savedRaw = env.files.get(picked.photo.uri)
    assert.ok(savedRaw, 'saved file exists in app storage')
    const savedBytes = Buffer.from(savedRaw, 'base64')
    assertCleanPhotoBuffer(savedBytes, `My photo import (${useNative ? 'native' : 'fallback'})`)
    if (useNative) {
      assert.equal(picked.photo.width, 300, 'orientation 6 width baked into upright dimensions')
      assert.equal(picked.photo.height, 400, 'orientation 6 height baked into upright dimensions')
    }
    assert.equal(env.files.has(pickedPath), false, 'ImagePicker temporary copy discarded')
    await picked.release()
  }
})

// 2. New import: 1.x `persistUploadedImage` in mobile/App.tsx
await check('1.x persistUploadedImage strips metadata from picked local images and image stickers', async () => {
  const env = nativeEnv()
  const source = `${env.fileSystem.cacheDirectory}ImagePicker/legacy-pick.jpg`
  env.files.set(source, dirtyJpeg.toString('base64'))
  const native = makeNativeSanitizerDouble(env.files)
  const photoSanitizer = baseline ? undefined : makePhotoSanitizerModule(env, native)
  const appSource = readSource('mobile/App.tsx')
  const extract = (name: string) => {
    const start = appSource.indexOf(`async function ${name}(`)
    assert.ok(start >= 0, `${name} exists in mobile/App.tsx`)
    const open = appSource.indexOf('{', start)
    let depth = 0
    for (let i = open; i < appSource.length; i += 1) {
      if (appSource[i] === '{') depth += 1
      else if (appSource[i] === '}' && --depth === 0) return appSource.slice(start, i + 1)
    }
    throw new Error(`Unclosed ${name}`)
  }
  const fnBody = ts.transpileModule(`${extract('persistUploadedImage')}\nreturn persistUploadedImage`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText
  const activeStoredImageUris = new Set<string>()
  const deps: Record<string, unknown> = {
    FileSystem: env.fileSystem,
    queuePreviousWorkWrite: env.native.previousWorkStorage.queuePreviousWorkWrite,
    uploadedWorkDirectory: `${docs}${practiceSource.practiceImageFolder}/`,
    activeStoredImageUris,
    createPracticeSessionId: () => 'legacy-clean',
    discardPickedPhoto: async (uri: string) => { env.files.delete(uri) },
    uploadedImageFileName: () => 'legacy-clean.jpg',
    ...(photoSanitizer ? { sanitizeImportedPhotoToFile: photoSanitizer.sanitizeImportedPhotoToFile } : {}),
  }
  const persistUploadedImage = new Function(...Object.keys(deps), fnBody)(...Object.values(deps)) as (
    uri: string, fallbackName: string, isCurrent: () => boolean,
  ) => Promise<string | null>
  const savedUri = await persistUploadedImage(source, 'IMG_0001.JPG', () => true)
  assert.ok(savedUri, 'persistUploadedImage returned a URI')
  const savedBytes = Buffer.from(env.files.get(savedUri)!, 'base64')
  assertCleanPhotoBuffer(savedBytes, '1.x persistUploadedImage')
  assert.equal(env.files.has(source), false, 'picker cache file discarded')
})

// 3. New snapped paper keepsake (`savePaperKeepsake`)
await check('savePaperKeepsake strips camera metadata before saving paper photo', async () => {
  const env = nativeEnv()
  const shotUri = `${env.fileSystem.cacheDirectory}Camera/snap.jpg`
  env.files.set(shotUri, dirtyJpeg.toString('base64'))
  const native = makeNativeSanitizerDouble(env.files)
  const photoSanitizer = baseline ? undefined : makePhotoSanitizerModule(env, native)
  const keepsakeMod = loadFromSource<typeof import('../mobile/src/data/paperKeepsake')>('mobile/src/data/paperKeepsake.ts', {
    'expo-file-system/legacy': env.fileSystem,
    './catalog': catalog,
    './drawingImageFiles': env.drawingImageFiles,
    './drawingSession': drawingSession,
    './nativeStorage': env.native,
    './paperKeepsakeModel': paperKeepsakeModel,
    ...(photoSanitizer ? { './photoSanitizer': photoSanitizer } : {}),
    './practiceSource': practiceSource,
    './previousWork': previousWork,
  })
  const picture = catalog.catalogPictures('simple')[0]
  const outcome = await keepsakeMod.savePaperKeepsake(
    picture,
    '<svg viewBox="0 0 100 100"><path d="M0 0h10v10z"/></svg>',
    { uri: shotUri, width: 400, height: 300 },
    () => true,
  )
  assert.equal(outcome.kind, 'kept')
  assert.ok(outcome.kind === 'kept')
  const savedBytes = Buffer.from(env.files.get(outcome.keepsake.paperPhoto.uri)!, 'base64')
  assertCleanPhotoBuffer(savedBytes, 'savePaperKeepsake')
})

// 4. Backup export of earlier-build photos (JPEG with GPS, PNG with tEXt/eXIf, HEIC, and paper keepsake)
await check('backup export strips metadata from existing earlier-build photos (JPEG, PNG, HEIC, keepsakes)', async () => {
  const env = nativeEnv()
  const uploadJpegUri = `${docs}${practiceSource.practiceImageFolder}/old-gps.jpg`
  const uploadPngUri = `${docs}${practiceSource.practiceImageFolder}/old-meta.png`
  const uploadHeicUri = `${docs}${practiceSource.practiceImageFolder}/old-camera.heic`
  const keepsakeUri = `${docs}${practiceSource.keepsakeImageFolder}/old-paper.jpg`
  env.files.set(uploadJpegUri, dirtyJpeg.toString('base64'))
  env.files.set(uploadPngUri, dirtyPng.toString('base64'))
  env.files.set(uploadHeicUri, dirtyHeic.toString('base64'))
  env.files.set(keepsakeUri, dirtyJpeg.toString('base64'))

  const makeUploadSession = (id: string, uri: string) => ({
    ...drawingSession.newDrawing({
      kind: 'upload', drawingId: 'my-photo', drawingName: 'My photo', drawingTheme: 'Local image',
      uploadedImage: { uri, name: 'My photo', width: 400, height: 300 },
    }),
    sessionId: id,
    strokes: [{ path: 'M 10 10 L 90 90', color: '#18243A', width: 12, opacity: 1, mode: 'draw' as const }],
  })
  const keepsakeDrawing = paperKeepsakeModel.makePaperKeepsake(
    drawingSession.newDrawing({
      kind: 'drawing', drawingId: 'butterfly', drawingName: 'Butterfly', drawingTheme: 'Animals',
      drawingSvg: '<svg viewBox="0 0 100 100"><path d="M0 0h10v10z"/></svg>',
    }),
    { uri: keepsakeUri, width: 400, height: 300 },
  )
  await env.native.previousWorkStorage.savePreviousWorkSession(makeUploadSession('work-jpg', uploadJpegUri), () => true)
  await env.native.previousWorkStorage.savePreviousWorkSession(makeUploadSession('work-png', uploadPngUri), () => true)
  await env.native.previousWorkStorage.savePreviousWorkSession(makeUploadSession('work-heic', uploadHeicUri), () => true)
  await env.native.previousWorkStorage.savePreviousWorkSession(keepsakeDrawing, () => true)

  const native = makeNativeSanitizerDouble(env.files)
  const photoSanitizer = baseline ? undefined : makePhotoSanitizerModule(env, native)
  const backupModel = loadFromSource<typeof import('../mobile/src/data/drawingBackupModel')>('mobile/src/data/drawingBackupModel.ts', {
    '../../../shared': { drawingById: () => undefined, normalizeLearningProgress: (v: unknown) => v },
    '../../../shared/lessons/drawingLessons': { drawingLessonById: () => undefined },
    '../features/learn/lessonPractice': { lessonForSession: () => undefined },
    '../../practiceStorageModel': { undatedDrawingTime: '' },
    './paperCopyIdentity': paperCopyIdentity,
    './drawingRecords': { canUseDrawingRecordFile: () => true },
    './legacyFavoriteSubjects': { legacyFavoriteSubjects: new Set(), mergeLegacyFavoriteSubjects: (a: string[]) => a },
    './legacyPractice': { isHistoricalLegacyPracticeSessionId: () => false },
    './drawingRestoreIdentity': {},
    './lessonAttempts': {
      lessonArchiveParts: () => undefined,
      lessonDrawingRole: () => undefined,
      parseBackupLessonAttempts: () => ({ attempts: [], damaged: [] }),
    },
    './lessonRestore': {},
    './practiceImageCleanup': await import('../mobile/src/data/practiceImageCleanup'),
    ...(baseline ? {} : { './photoMetadata': photoMetadata }),
    './practiceSource': practiceSource,
    './previousWork': previousWork,
  })
  const backupMod = loadFromSource<typeof import('../mobile/src/data/drawingBackup')>('mobile/src/data/drawingBackup.ts', {
    'expo-document-picker': { __esModule: true },
    'expo-file-system/legacy': env.fileSystem,
    'expo-sharing': { __esModule: true, isAvailableAsync: async () => true },
    'react-native': { Image: {}, Platform: { OS: 'ios' } },
    '../../modules/tracebuddy-actions/src/TraceBuddyActions': { nativeFileTransfers: env.nativeFileTransfers },
    './drawingBackupModel': backupModel,
    './drawingImageFiles': env.drawingImageFiles,
    './favoritePreference': await import('../mobile/src/data/favoritePreference'),
    './imageCompleteness': await import('../mobile/src/data/imageCompleteness'),
    './lessonAttempts': await import('../mobile/src/data/lessonAttempts'),
    './lessonRestoreReplay': await import('../mobile/src/data/lessonRestoreReplay'),
    './localClearAdmission': localClearAdmission,
    './nativeStorage': env.native,
    ...(photoSanitizer ? { './photoSanitizer': photoSanitizer } : {}),
    './practiceImageCleanup': await import('../mobile/src/data/practiceImageCleanup'),
    './previousWork': previousWork,
    './practiceSource': practiceSource,
    './storageKeys': await import('../mobile/src/data/storageKeys'),
  })

  const prepared = await backupMod.prepareDrawingBackup({ width: 370, height: 564 })
  assert.equal(prepared.json.includes(token), false, 'exported backup JSON must not contain UNAPPROVED marker')
  assert.equal(prepared.json.includes('TraceCam'), false, 'exported backup JSON must not contain camera make')
  const parsed = backupModel.parseDrawingBackup(prepared.json)
  assert.equal(parsed.images.length, 4, 'all 4 drawings images exported cleanly')
  for (const [index, img] of parsed.images.entries()) {
    assert.ok(img.base64, `backup image ${index} has clean bytes`)
    assertCleanPhotoBuffer(Buffer.from(img.base64!, 'base64'), `backup export image ${index} (.${img.extension})`)
  }
  await backupMod.shareDrawingBackup(prepared, () => true)
  assert.equal(env.shared.length, 1, 'backup was handed to share sheet')
  assert.equal(env.shared[0].includes(token), false, 'shared backup file contains no UNAPPROVED marker')

  // Without native sanitizer, HEIC must NOT leak raw metadata bytes (refused as base64: null instead).
  if (!baseline) {
    const noNativeSanitizer = makePhotoSanitizerModule(env, null)
    const heicResult = await noNativeSanitizer.readCleanBackupPhoto(uploadHeicUri, docs, 24 * 1024 * 1024)
    assert.equal(heicResult.base64, null, 'HEIC without native re-encoder is never exported with raw metadata')
  }
})

// 5. Save to Photos export of an earlier-build paper keepsake (`usePhotoExport` + native gates)
await check('Save to Photos cleans earlier-build paper keepsake before handoff and removes temporary file', async () => {
  const env = nativeEnv()
  const keepsakeUri = `${docs}${practiceSource.keepsakeImageFolder}/old-keepsake.jpg`
  env.files.set(keepsakeUri, dirtyJpeg.toString('base64'))
  const native = makeNativeSanitizerDouble(env.files)
  const photoSanitizer = baseline ? undefined : makePhotoSanitizerModule(env, native)

  const keepsake = paperKeepsakeModel.makePaperKeepsake(
    drawingSession.newDrawing({
      kind: 'drawing', drawingId: 'butterfly', drawingName: 'Butterfly', drawingTheme: 'Animals',
      drawingSvg: '<svg viewBox="0 0 100 100"><path d="M0 0h10v10z"/></svg>',
    }),
    { uri: keepsakeUri, width: 400, height: 300 },
  )
  const runtime = createHookRuntime()
  let stage!: import('../mobile/src/features/photos/photoSaveFlow').PhotoStage
  const { usePhotoExport } = loadFromSource<typeof import('../mobile/src/features/draw/usePhotoExport')>('mobile/src/features/draw/usePhotoExport.tsx', {
    react: runtime.React,
    'react/jsx-runtime': { jsx: () => null, jsxs: () => null, Fragment: 'Fragment' },
    'react-native': { PixelRatio: { get: () => 2 }, Platform: { OS: 'ios' }, StyleSheet: { create: (v: unknown) => v }, View: 'View' },
    'react-native-view-shot': { captureRef: async () => '', releaseCapture: () => undefined },
    '../../../captureUtils': captureUtils,
    '../../../nativeSafetyModel': { documentCapture },
    '../../data/catalog': { lineForSource: () => ({}) },
    '../../data/drawingPhotos': { currentDrawingImageUri: (uri: string) => uri },
    '../../data/nativeStorage': { previousWorkStorage: { queuePreviousWorkWrite: async (run: () => Promise<unknown>) => run() } },
    '../../data/paperCopyIdentity': paperCopyIdentity,
    ...(photoSanitizer ? { '../../data/photoSanitizer': photoSanitizer } : {}),
    '../../data/practiceSource': practiceSource,
    '../../data/usePictureLine': { readPictureLine: async () => ({ status: 'ready', xml: '<svg/>' }) },
    '../photos/exportRevision': exportRevision,
    '../photos/usePhotoSave': { usePhotoSave: (input: { stage: typeof stage }) => { stage = input.stage; return { sheet: null, holdProps: {}, end: () => undefined, busy: false, returnFocus: () => undefined } } },
    './ApprovalPreview': {},
    './DrawingDocument': {},
    './createInkExport': { createInkExport: () => undefined },
  })
  runtime.render(usePhotoExport, keepsake)

  let handedOffUri: string | null = null
  let handedOffBytes: Buffer | null = null
  await stage({
    item: exportRevision.drawingPhotoItem(keepsake)!,
    isCurrent: () => true,
    onEnd: () => undefined,
    handOff: async (uri: string) => {
      handedOffUri = uri
      handedOffBytes = Buffer.from(env.files.get(uri)!, 'base64')
    },
  })
  assert.ok(handedOffUri && handedOffBytes, 'Save to Photos handed off a file')
  assertCleanPhotoBuffer(handedOffBytes, 'Save to Photos keepsake export')
  assert.notEqual(handedOffUri, keepsakeUri, 'dirty keepsake was exported via a clean temporary copy')
  assert.equal(env.files.has(handedOffUri), false, 'temporary clean copy was removed after Photos handoff')

  // Verify native Save to Photos gates also enforce sanitization directly and derive format from bytes.
  const swiftActions = readSource('mobile/modules/tracebuddy-actions/ios/TraceBuddyActionsModule.swift')
  const ktStorage = readSource('mobile/modules/tracebuddy-actions/android/src/main/java/expo/modules/tracebuddyactions/PhotoStorage.kt')
  assert.ok(swiftActions.includes('PhotoSanitizer.detectedCleanExtension') && swiftActions.includes('PhotoSanitizer.sanitize'),
    'iOS TraceBuddyActionsModule.stageCopy enforces PhotoSanitizer and derives format from bytes')
  assert.ok(ktStorage.includes('PhotoSanitizerMath.detectedCleanExtension') && ktStorage.includes('PhotoSanitizer.sanitize'),
    'Android PhotoStorage.readSource enforces PhotoSanitizer and derives format from bytes')
})

// 6. Worksheet print & share never include user photo metadata
await check('worksheet print and share produce SVG/PDF HTML free of user photos and metadata markers', async () => {
  const html = buildWorksheetHtml(sharedDrawings[0], { title: sharedDrawings[0].name })
  assert.equal(html.includes(token), false)
  assert.equal(html.includes('tracebuddy-uploads'), false)
  assert.equal(html.includes('tracebuddy-keepsakes'), false)
  const captured: string[] = []
  const env = nativeEnv()
  const worksheetMod = loadFromSource<typeof import('../mobile/src/features/transfers/nativeWorksheetTransfer')>(
    'mobile/src/features/transfers/nativeWorksheetTransfer.ts',
    {
      'expo-file-system/legacy': env.fileSystem,
      'expo-print': {
        async printToFileAsync({ html: rendered }: { html: string }) {
          const uri = `${env.fileSystem.cacheDirectory}worksheet.pdf`
          env.files.set(uri, rendered)
          return { uri }
        },
      },
      'expo-sharing': { isAvailableAsync: async () => true },
      'react-native': { Platform: { OS: 'ios' } },
      '../../../../shared/transferApproval': await import('../shared/transferApproval'),
      '../../../modules/tracebuddy-actions/src/TraceBuddyActions': {
        nativeFileTransfers: {
          transferEpoch: () => 1,
          printFile: async (_epoch: number, uri: string) => { captured.push(env.files.get(uri)!); return true },
          shareFile: async (_epoch: number, uri: string) => { captured.push(env.files.get(uri)!); return true },
        },
      },
      '../../data/localClearAdmission': localClearAdmission,
      '../../data/nativeStorage': env.native,
    },
  )
  for (const action of ['print', 'share'] as const) {
    const req = worksheetMod.nativeWorksheetTransfer(action, sharedDrawings[0].id, sharedDrawings[0].name, html)
    const prepared = await req.prepare()
    await prepared.execute(() => true, () => true)
  }
  assert.equal(captured.length, 2)
  for (const payload of captured) {
    assert.equal(payload.includes(token), false)
    assert.equal(payload.includes('TraceCam'), false)
  }
})

// 7. Safe one-time in-place migration (only present on fixed branch)
await check('safe in-place migration cleans earlier-build photos, skips clean ones, and never loses a photo on failure', async () => {
  assert.equal(baseline, undefined, 'in-place photo metadata migration does not exist on baseline')
  const env = nativeEnv()
  const uploads = `${docs}${practiceSource.practiceImageFolder}/`
  const keepsakes = `${docs}${practiceSource.keepsakeImageFolder}/`
  const dirtyJpegUri = `${uploads}old-photo.jpg`
  const dirtyPngUri = `${keepsakes}old-keepsake.png`
  const alreadyCleanUri = `${uploads}already-clean.jpg`
  const staleTempUri = `${uploads}.clean-abandoned.pending`
  const orphanedBackupUri = `${uploads}.orig-recovered.jpg.pending`
  env.files.set(dirtyJpegUri, dirtyJpeg.toString('base64'))
  env.files.set(dirtyPngUri, dirtyPng.toString('base64'))
  env.files.set(alreadyCleanUri, cleanBaseJpeg.toString('base64'))
  env.files.set(staleTempUri, 'stale')
  env.files.set(orphanedBackupUri, cleanBaseJpeg.toString('base64'))

  const native = makeNativeSanitizerDouble(env.files)
  const photoSanitizer = makePhotoSanitizerModule(env, native)
  const result = await photoSanitizer.migrateStoredPhotoFiles(() => true)
  assert.equal(result.aborted, false)
  assert.equal(result.failed, 0)
  assert.equal(result.migrated, 2, 'migrated both dirty files')
  assert.equal(result.skipped, 2, 'skipped already-clean file and recovered clean file')
  assertCleanPhotoBuffer(Buffer.from(env.files.get(dirtyJpegUri)!, 'base64'), 'migrated JPEG')
  assertCleanPhotoBuffer(Buffer.from(env.files.get(dirtyPngUri)!, 'base64'), 'migrated PNG')
  assert.equal(env.files.get(alreadyCleanUri), cleanBaseJpeg.toString('base64'), 'clean file stayed untouched')
  assert.equal(env.files.has(staleTempUri), false, 'stale .clean-*.pending removed')
  assert.equal(env.files.has(orphanedBackupUri), false, 'orphaned .orig- backup moved back')
  assert.equal(env.files.get(`${uploads}recovered.jpg`), cleanBaseJpeg.toString('base64'), 'orphaned original recovered at exact referenced path')

  // Simulate an interrupted non-atomic fallback where the dirty original was moved aside as .orig-<name>.pending.
  const interruptedEnv = nativeEnv()
  const interruptedTarget = `${uploads}interrupted-photo.jpg`
  interruptedEnv.files.set(`${uploads}.orig-interrupted-photo.jpg.pending`, dirtyJpeg.toString('base64'))
  interruptedEnv.files.set(`${uploads}.clean-halfway.pending`, 'partial')
  const interruptedNative = makeNativeSanitizerDouble(interruptedEnv.files)
  const interruptedSanitizer = makePhotoSanitizerModule(interruptedEnv, interruptedNative)
  const interruptedResult = await interruptedSanitizer.migrateStoredPhotoFiles(() => true)
  assert.equal(interruptedResult.aborted, false)
  assert.equal(interruptedResult.failed, 0)
  assert.ok(interruptedEnv.files.has(interruptedTarget), 'interrupted non-atomic fallback recovered exact referenced path')
  assertCleanPhotoBuffer(Buffer.from(interruptedEnv.files.get(interruptedTarget)!, 'base64'), 'recovered interrupted photo cleaned')
  assert.equal(interruptedEnv.files.has(`${uploads}.orig-interrupted-photo.jpg.pending`), false, 'backup removed after recovery')
  assert.equal(interruptedEnv.files.has(`${uploads}.clean-halfway.pending`), false, 'stale temp removed after recovery')

  // Fault safety: disk-full write failure in fallback mode leaves original photo 100% intact and leaves zero temp files.
  const faultEnv = nativeEnv()
  const safeOriginalUri = `${uploads}precious.jpg`
  const originalBase64 = dirtyJpegUpright.toString('base64')
  faultEnv.files.set(safeOriginalUri, originalBase64)
  faultEnv.faults.writeFails = (uri) => uri.includes('.clean-')
  const noNative = makePhotoSanitizerModule(faultEnv, null)
  const faultResult = await noNative.migrateStoredPhotoFiles(() => true)
  assert.equal(faultResult.failed, 1)
  assert.equal(faultEnv.files.get(safeOriginalUri), originalBase64, 'original photo preserved intact on write failure')
  assert.deepEqual([...faultEnv.files.keys()], [safeOriginalUri], 'no temp file left behind after write failure')

  // Abort mid-migration: Clear all stops migration cleanly without losing the photo.
  const abortEnv = nativeEnv()
  abortEnv.files.set(safeOriginalUri, originalBase64)
  const abortMod = makePhotoSanitizerModule(abortEnv, null)
  const abortResult = await abortMod.migrateStoredPhotoFiles(() => false)
  assert.equal(abortResult.aborted, true)
  assert.equal(abortEnv.files.get(safeOriginalUri), originalBase64)
})

// 8. Non-blocking, resumable, per-file-queued background migration with clean-state marker & zero-read relaunch
await check('background migration does not block drawing saves, is resumable, and skips clean files without reading them', async () => {
  assert.equal(baseline, undefined, 'background photo migration does not exist on baseline')
  const files = new Map<string, string>()
  const kv = new Map<string, string>()
  const uploads = `${docs}${practiceSource.practiceImageFolder}/`
  const photo1 = `${uploads}photo-1.jpg`
  const photo2 = `${uploads}photo-2.jpg`
  const cleanPhoto = `${uploads}already-clean.jpg`
  files.set(photo1, dirtyJpeg.toString('base64'))
  files.set(photo2, dirtyJpeg.toString('base64'))
  files.set(cleanPhoto, cleanBaseJpeg.toString('base64'))

  let releaseSlowEncode!: () => void
  let enteredSlowEncode!: () => void
  const enteredPromise = new Promise<void>((resolve) => { enteredSlowEncode = resolve })
  const slowGate = new Promise<void>((resolve) => { releaseSlowEncode = resolve })

  const native = makeNativeSanitizerDouble(files, {
    async onSanitizeImage(sourceUri) {
      if (sourceUri === photo1) {
        enteredSlowEncode()
        await slowGate
      }
    },
  })
  const env = nativeEnv({ kv, files, nativePhotoSanitizer: native })
  const photoSanitizer = makePhotoSanitizerModule(env, native)

  // Start background migration. It pauses inside native sanitizeImage on photo1.
  let migrationFinished = false
  const migrationPromise = photoSanitizer.migrateStoredPhotoMetadata().finally(() => { migrationFinished = true })
  await enteredPromise

  // While migration is mid-re-encode, save a child's drawing on queuePreviousWorkWrite: it MUST complete immediately!
  const childDrawing = {
    ...drawingSession.newDrawing({
      kind: 'drawing', drawingId: 'butterfly', drawingName: 'Butterfly', drawingTheme: 'Animals',
      drawingSvg: '<svg viewBox="0 0 100 100"><path d="M0 0h10v10z"/></svg>',
    }),
    sessionId: 'child-save-during-migration',
    strokes: [{ path: 'M 1 1 L 20 20', color: '#18243A', width: 8, opacity: 1, mode: 'draw' as const }],
  }
  await env.native.previousWorkStorage.savePreviousWorkSession(childDrawing, () => true)
  assert.equal(migrationFinished, false, 'drawing save finished while migration was still mid-re-encode')

  // Release migration and verify all files finish cleanly and clean-state marker is written.
  releaseSlowEncode()
  const firstRun = await migrationPromise
  assert.equal(firstRun.aborted, false)
  assert.equal(firstRun.migrated, 2)
  assert.equal(firstRun.skipped, 1)
  assert.ok(files.has(`${uploads}.clean-state.json`), 'clean-state marker persisted')

  // Relaunch: second run MUST skip all 3 clean files with ZERO photo reads and ZERO native calls!
  env.photoReads.length = 0
  const callsBefore = { ...native.counts }
  const secondRun = await photoSanitizer.migrateStoredPhotoFiles(() => true)
  assert.equal(secondRun.migrated, 0)
  assert.equal(secondRun.skipped, 3)
  assert.equal(env.photoReads.length, 0, 'second launch performed zero photo file reads')
  assert.equal(native.counts.isCleanImageFile, callsBefore.isCleanImageFile, 'second launch performed zero native clean checks')
  assert.equal(native.counts.sanitizeImage, callsBefore.sanitizeImage, 'second launch performed zero native re-encodes')

  // Resumability: abort after migrating file 1 of 2; next run skips file 1 with zero reads and finishes file 2.
  const resumeFiles = new Map<string, string>()
  const r1 = `${uploads}resume-1.jpg`
  const r2 = `${uploads}resume-2.jpg`
  resumeFiles.set(r1, dirtyJpeg.toString('base64'))
  resumeFiles.set(r2, dirtyJpeg.toString('base64'))
  let keepGoing = true
  const resumeNative = makeNativeSanitizerDouble(resumeFiles, {
    onSanitizeImage(sourceUri) {
      if (sourceUri === r2) keepGoing = false
    },
  })
  const resumeEnv = nativeEnv({ kv: new Map(), files: resumeFiles, nativePhotoSanitizer: resumeNative })
  const resumeSanitizer = makePhotoSanitizerModule(resumeEnv, resumeNative)
  const partial = await resumeSanitizer.migrateStoredPhotoFiles(() => keepGoing)
  assert.equal(partial.aborted, true, 'partial run stopped when interrupted')
  assert.equal(partial.migrated, 1, 'first file migrated and recorded before abort')
  assertCleanPhotoBuffer(Buffer.from(resumeFiles.get(r1)!, 'base64'), 'resumable file 1 already clean')

  resumeEnv.photoReads.length = 0
  const checksBeforeResume = resumeNative.counts.isCleanImageFile
  const resumed = await resumeSanitizer.migrateStoredPhotoFiles(() => true)
  assert.equal(resumed.aborted, false)
  assert.equal(resumed.skipped, 1, 'file 1 skipped via clean-state marker on resume')
  assert.equal(resumed.migrated, 1, 'file 2 migrated on resume')
  assert.equal(resumeNative.counts.isCleanImageFile, checksBeforeResume + 1, 'only remaining file checked natively on resume')
  assertCleanPhotoBuffer(Buffer.from(resumeFiles.get(r2)!, 'base64'), 'resumable file 2 cleaned')
})

// 9. Truncated JPEGs left untouched + native timeout guard + fallback orientation/CMYK guards
await check('truncated JPEGs are left untouched, stalled native calls time out, and fallback refuses orientation 2-8 and CMYK', async () => {
  assert.equal(baseline, undefined, 'guards do not exist on baseline')
  const uploads = `${docs}${practiceSource.practiceImageFolder}/`

  // Truncated JPEG left untouched during migration and rejected on import.
  const truncFiles = new Map<string, string>()
  const truncUri = `${uploads}truncated.jpg`
  const truncBase64 = truncatedJpeg.toString('base64')
  truncFiles.set(truncUri, truncBase64)
  const truncNative = makeNativeSanitizerDouble(truncFiles)
  const truncEnv = nativeEnv({ kv: new Map(), files: truncFiles, nativePhotoSanitizer: truncNative })
  const truncSanitizer = makePhotoSanitizerModule(truncEnv, truncNative)
  const truncMig = await truncSanitizer.migrateStoredPhotoFiles(() => true)
  assert.equal(truncMig.migrated, 0)
  assert.equal(truncMig.failed, 1)
  assert.equal(truncFiles.get(truncUri), truncBase64, 'truncated JPEG left untouched by migration')
  assert.equal(truncNative.counts.sanitizeImage, 0, 'native sanitizeImage never called on truncated JPEG')
  await assert.rejects(
    () => truncSanitizer.sanitizeImportedPhotoToFile(truncUri, uploads, 'imported-trunc'),
    /incomplete|re-encode/i,
    'truncated JPEG rejected on import',
  )

  // Stalled native worker promise settles via nativeTimeoutMs instead of hanging forever.
  const stallEnv = nativeEnv()
  const stallSrc = `${stallEnv.fileSystem.cacheDirectory}stall.jpg`
  stallEnv.files.set(stallSrc, dirtyJpegUpright.toString('base64'))
  const stallNative = {
    sanitizeImage: () => new Promise<null>(() => undefined),
    sanitizeImageToBase64: () => new Promise<null>(() => undefined),
  }
  const stallSanitizer = makePhotoSanitizerModule(stallEnv, stallNative as ReturnType<typeof makeNativeSanitizerDouble>)
  await assert.rejects(
    () => stallSanitizer.sanitizeImportedPhotoToFile(stallSrc, uploads, 'stalled', undefined, {
      documentDirectory: stallEnv.fileSystem.documentDirectory,
      cacheDirectory: stallEnv.fileSystem.cacheDirectory,
      getInfo: (uri) => stallEnv.fileSystem.getInfoAsync(uri),
      list: (dir) => stallEnv.fileSystem.readDirectoryAsync(dir),
      makeDirectory: (dir) => stallEnv.fileSystem.makeDirectoryAsync(dir),
      readBase64: (uri) => stallEnv.fileSystem.readAsStringAsync(uri),
      writeBase64: (uri, data) => stallEnv.fileSystem.writeAsStringAsync(uri, data),
      move: (from, to) => stallEnv.fileSystem.moveAsync({ from, to }),
      remove: (uri) => stallEnv.fileSystem.deleteAsync(uri),
      native: stallNative,
      nativeTimeoutMs: 25,
    }),
    /re-encode/i,
    'stalled native sanitizeImage times out cleanly',
  )

  // Fallback (no native module) refuses orientation 6 and CMYK/APP14 JPEGs rather than rotating sideways or inverting colors.
  assert.equal(photoMetadata.inspectImageBytes(dirtyCmykJpeg).hasCmykOrAdobeTransform, true, 'CMYK/APP14 detected')
  assert.equal(photoMetadata.stripJpegOrPngMetadata(dirtyJpeg), null, 'fallback refuses orientation-6 JPEG')
  assert.equal(photoMetadata.stripJpegOrPngMetadata(dirtyCmykJpeg), null, 'fallback refuses CMYK/APP14 JPEG')
  assert.ok(photoMetadata.stripJpegOrPngMetadata(dirtyJpegUpright), 'fallback still strips safe orientation-1 RGB JPEG')
  assert.ok(photoMetadata.stripJpegOrPngMetadata(dirtyPng), 'fallback still strips safe sRGB PNG')

  const fbEnv = nativeEnv()
  const orient6Uri = `${fbEnv.fileSystem.cacheDirectory}rot6.jpg`
  const cmykUri = `${fbEnv.fileSystem.cacheDirectory}cmyk.jpg`
  fbEnv.files.set(orient6Uri, dirtyJpeg.toString('base64'))
  fbEnv.files.set(cmykUri, dirtyCmykJpeg.toString('base64'))
  const fbSanitizer = makePhotoSanitizerModule(fbEnv, null)
  await assert.rejects(() => fbSanitizer.sanitizeImportedPhotoToFile(orient6Uri, uploads, 'rot6'), /strip photo metadata/i)
  await assert.rejects(() => fbSanitizer.sanitizeImportedPhotoToFile(cmykUri, uploads, 'cmyk'), /strip photo metadata/i)
})

// 10. Recently Deleted photo recovery copies are cleaned both on delete and by background migration
await check('Recently Deleted photo copies are cleaned without breaking recovery', async () => {
  assert.equal(baseline, undefined, 'Recently Deleted photo cleaning does not exist on baseline')
  const files = new Map<string, string>()
  const kv = new Map<string, string>()
  const native = makeNativeSanitizerDouble(files)
  const env = nativeEnv({ kv, files, nativePhotoSanitizer: native })
  const uploads = `${docs}${practiceSource.practiceImageFolder}/`
  const photoUri = `${uploads}rd-dirty.jpg`
  files.set(photoUri, dirtyJpeg.toString('base64'))

  // Seed a pre-existing dirty Recently Deleted photo copy (as an earlier build would have left in repair/).
  const repairDir = `${docs}${libraryReplay.libraryReplayFolder}/repair/`
  const legacyRdPhotoUri = `${repairDir}${libraryReplay.recentlyDeletedPhotoPrefix}legacy123.json`
  files.set(legacyRdPhotoUri, JSON.stringify({
    version: 1,
    path: `${practiceSource.practiceImageFolder}/rd-dirty.jpg`,
    base64: dirtyJpeg.toString('base64'),
  }))

  const photoSanitizer = makePhotoSanitizerModule(env, native)
  const mig = await photoSanitizer.migrateStoredPhotoFiles(() => true)
  assert.equal(mig.failed, 0)
  assert.equal(mig.migrated, 2, 'cleaned both uploads photo and legacy Recently Deleted photo copy')
  const cleanedRdRecord = JSON.parse(files.get(legacyRdPhotoUri)!) as { version: number; path: string; base64: string }
  assertCleanPhotoBuffer(Buffer.from(cleanedRdRecord.base64, 'base64'), 'migrated Recently Deleted photo JSON copy')
  // Confirm no stray .pending files were ever left in repair/.
  const repairFiles = [...files.keys()].filter((uri) => uri.startsWith(repairDir))
  assert.deepEqual(repairFiles, [legacyRdPhotoUri], 'no temp files left inside repair/')

  // Also verify deleting a drawing with an un-migrated dirty photo writes a CLEAN copy into Recently Deleted.
  const freshPhotoUri = `${uploads}fresh-dirty.jpg`
  files.set(freshPhotoUri, dirtyJpeg.toString('base64'))
  const drawing = {
    ...drawingSession.newDrawing({
      kind: 'upload', drawingId: 'my-photo', drawingName: 'My photo', drawingTheme: 'Local image',
      uploadedImage: { uri: freshPhotoUri, name: 'My photo', width: 400, height: 300 },
    }),
    sessionId: 'work-rd-clean-on-delete',
    strokes: [{ path: 'M 0 0 L 20 20', color: '#18243A', width: 10, opacity: 1, mode: 'draw' as const }],
  }
  await env.native.previousWorkStorage.savePreviousWorkSession(drawing, () => true)
  assert.equal(await env.library.deleteDrawing(drawing.sessionId), true, 'drawing moved to Recently Deleted')
  const rdPhotoFiles = [...files.keys()].filter((uri) => uri.startsWith(`${repairDir}${libraryReplay.recentlyDeletedPhotoPrefix}`))
  assert.ok(rdPhotoFiles.length >= 1, 'Recently Deleted created a photo copy on delete')
  assert.ok(rdPhotoFiles.some((uri) => uri !== legacyRdPhotoUri), 'Recently Deleted created a new photo copy for the deleted drawing')
  for (const uri of rdPhotoFiles) {
    const rec = JSON.parse(files.get(uri)!) as { base64: string }
    assertCleanPhotoBuffer(Buffer.from(rec.base64, 'base64'), `Recently Deleted photo copy ${uri}`)
  }
})

// 11. Old backups clean photos on restore, avoid duplicates after migration, and respect Recently Deleted hold
await check('old backups clean on restore, match migrated photos without duplicates, and respect Recently Deleted hold', async () => {
  const files = new Map<string, string>()
  const kv = new Map<string, string>()
  const native = makeNativeSanitizerDouble(files)
  const env = nativeEnv({ kv, files, nativePhotoSanitizer: native })
  const uploads = `${docs}${practiceSource.practiceImageFolder}/`
  // Shared legacy ID with undated time and 0 strokes: restore identity relies on matching the photo bytes!
  const sharedDrawing = {
    ...drawingSession.newDrawing({
      kind: 'upload', drawingId: 'my-photo', drawingName: 'My photo', drawingTheme: 'Local image',
      uploadedImage: { uri: `${uploads}old-origin.jpg`, name: 'My photo', width: 400, height: 300 },
    }),
    sessionId: 'legacy-shared-photo-drawing',
    createdAt: undatedDrawingTime,
    updatedAt: undatedDrawingTime,
    strokes: [],
  }
  // Construct an old backup carrying the raw dirty GPS + UNAPPROVED JPEG (as earlier builds produced).
  const oldBackupRaw = await backupJson(
    { drawings: [sharedDrawing] },
    async () => ({ extension: 'jpg', base64: dirtyJpeg.toString('base64') }),
  )
  const oldBackupImageBytes = Buffer.from((JSON.parse(oldBackupRaw) as { images: { base64: string }[] }).images[0].base64, 'base64')
  assert.ok(oldBackupImageBytes.includes(Buffer.from(token, 'utf8')), 'old backup fixture contains the dirty metadata photo')

  const backups = env.backupModule(oldBackupRaw)
  const restored = await backups.pickAndRestoreDrawingBackup()
  assert.ok(restored && restored.added === 1 && restored.missingPhotos === 0, 'old backup restored cleanly')
  const loaded = await env.native.previousWorkStorage.loadPreviousWorkSessions()
  assert.equal(loaded.length, 1)
  const restoredUri = loaded[0].source.uploadedImage?.uri
  assert.ok(restoredUri, 'restored drawing has a photo URI')

  if (!baseline) {
    // 1. Restore wrote CLEAN bytes directly to disk (no metadata-bearing photo written back).
    assertCleanPhotoBuffer(Buffer.from(files.get(restoredUri)!, 'base64'), 'photo cleaned immediately on restore')

    // 2. Restoring the SAME pre-PR dirty backup again must NOT create a duplicate drawing or photo!
    const secondRestore = await env.backupModule(oldBackupRaw).pickAndRestoreDrawingBackup()
    assert.ok(secondRestore && secondRestore.added === 0 && secondRestore.unchanged === 1,
      `repeat restore after cleaning must not duplicate (got ${JSON.stringify(secondRestore)})`)
    assert.equal((await env.native.previousWorkStorage.loadPreviousWorkSessions()).length, 1, 'still 1 drawing after repeat restore')

    // 3. Re-export from the device: metadata MUST stay stripped.
    const reexported = await backups.prepareDrawingBackup({ width: 370, height: 564 })
    assert.equal(reexported.json.includes(token), false, 're-exported backup stripped UNAPPROVED marker')
    assert.equal(reexported.json.includes('TraceCam'), false, 're-exported backup stripped camera make')
    const reParsed = JSON.parse(reexported.json) as { images: { base64: string | null }[] }
    assert.equal(reParsed.images.length, 1)
    assert.ok(reParsed.images[0].base64)
    assertCleanPhotoBuffer(Buffer.from(reParsed.images[0].base64!, 'base64'), 're-exported restored old backup photo')

    // 4. Pre-PR device photo migrated in place -> restoring pre-PR dirty backup matches it (0 duplicates)
    //    AND if moved to Recently Deleted, the Recently Deleted hold STILL blocks restoring the pre-PR backup!
    const migFiles = new Map<string, string>()
    const migKv = new Map<string, string>()
    const migNative = makeNativeSanitizerDouble(migFiles)
    const migEnv = nativeEnv({ kv: migKv, files: migFiles, nativePhotoSanitizer: migNative })
    const prePrUri = `${uploads}pre-pr-photo.jpg`
    migFiles.set(prePrUri, dirtyJpeg.toString('base64'))
    const prePrDrawing = { ...sharedDrawing, source: { ...sharedDrawing.source, uploadedImage: { uri: prePrUri, name: 'My photo', width: 400, height: 300 } } }
    await migEnv.native.previousWorkStorage.savePreviousWorkSession(prePrDrawing, () => true)
    const migSanitizer = makePhotoSanitizerModule(migEnv, migNative)
    await migSanitizer.migrateStoredPhotoFiles(() => true)
    assertCleanPhotoBuffer(Buffer.from(migFiles.get(prePrUri)!, 'base64'), 'pre-PR photo migrated in place')

    const afterMigRestore = await migEnv.backupModule(oldBackupRaw).pickAndRestoreDrawingBackup()
    assert.ok(afterMigRestore && afterMigRestore.added === 0 && afterMigRestore.unchanged === 1,
      `restoring pre-PR backup after in-place migration must not duplicate (got ${JSON.stringify(afterMigRestore)})`)

    // Delete the migrated drawing into Recently Deleted, then restore the pre-PR dirty backup: hold MUST still apply!
    assert.equal(await migEnv.library.deleteDrawing(prePrDrawing.sessionId), true, 'migrated drawing moved to Recently Deleted')
    assert.equal((await migEnv.native.previousWorkStorage.loadPreviousWorkSessions()).length, 0, 'drawing is in Recently Deleted')
    const blockedByRd = await migEnv.backupModule(oldBackupRaw).pickAndRestoreDrawingBackup()
    assert.ok(blockedByRd && blockedByRd.recentlyDeleted === 1 && blockedByRd.added === 0,
      `Recently Deleted hold must still block pre-PR backup after migration (got ${JSON.stringify(blockedByRd)})`)
    assert.equal((await migEnv.native.previousWorkStorage.loadPreviousWorkSessions()).length, 0, 'deleted drawing stayed out of My drawings')
  }
})

// 9. Wording in docs/PRIVACY.md and in-app privacyNotes.ts
await check('docs/PRIVACY.md and in-app privacyNotes.ts state photos are stored without location data', () => {
  const privacyDoc = readSource('docs/PRIVACY.md')
  assert.match(privacyDoc, /without location data/i, 'docs/PRIVACY.md must say photos are stored without location data')
  const notes = readSource('mobile/src/features/home/privacyNotes.ts')
  assert.match(notes, /without location data/i, 'in-app privacyNotes.ts must say photos are stored without location data')
})

if (failures.length > 0) {
  console.error(`\nPhoto metadata checks failed (${failures.length}):\n${failures.map((f) => `- ${f}`).join('\n')}`)
  process.exit(1)
}
console.log('Photo metadata checks passed: import, backup export, Save to Photos, worksheet, migration, old-backup restore, and privacy wording.')
