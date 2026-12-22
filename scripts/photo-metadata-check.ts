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
import * as localClearAdmission from '../mobile/src/data/localClearAdmission'
import * as paperCopyIdentity from '../mobile/src/data/paperCopyIdentity'
import * as paperKeepsakeModel from '../mobile/src/data/paperKeepsakeModel'
import * as photoMetadata from '../mobile/src/data/photoMetadata'
import * as practiceSource from '../mobile/src/data/practiceSource'
import * as previousWork from '../mobile/src/data/previousWork'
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

const dirtyJpeg = makeDirtyJpeg(token, 6)
const dirtyJpegUpright = makeDirtyJpeg(token, 1)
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

/** Native sanitizer test double that mirrors PhotoSanitizer.swift / PhotoSanitizer.kt: strips metadata and bakes orientation. */
function makeNativeSanitizerDouble(env: ReturnType<typeof nativeEnv>) {
  const sanitizeBytes = (raw: Buffer) => {
    const report = photoMetadata.inspectImageBytes(raw)
    if (report.format === 'heif') {
      return { bytes: cleanBaseJpeg, width: 300, height: 400, ext: 'jpg' as const }
    }
    const stripped = photoMetadata.stripJpegOrPngMetadata(raw)
    if (!stripped) return null
    const turned = report.orientation !== null && report.orientation >= 5 && report.orientation <= 8
    return {
      bytes: Buffer.from(stripped.bytes),
      width: turned ? 300 : 400,
      height: turned ? 400 : 300,
      ext: stripped.extension,
    }
  }
  return {
    async sanitizeImage(sourceUri: string, destinationUri: string) {
      const rawBase64 = env.files.get(sourceUri)
      if (!rawBase64) return null
      const clean = sanitizeBytes(Buffer.from(rawBase64, 'base64'))
      if (!clean) return null
      const targetUri = destinationUri.endsWith('.auto')
        ? `${destinationUri.slice(0, -5)}.${clean.ext}`
        : destinationUri
      env.files.set(targetUri, clean.bytes.toString('base64'))
      return { uri: targetUri, width: clean.width, height: clean.height, ext: clean.ext }
    },
    async sanitizeImageToBase64(sourceUri: string) {
      const rawBase64 = env.files.get(sourceUri)
      if (!rawBase64) return null
      const clean = sanitizeBytes(Buffer.from(rawBase64, 'base64'))
      if (!clean) return null
      return { base64: clean.bytes.toString('base64'), width: clean.width, height: clean.height, ext: clean.ext }
    },
  }
}

function makePhotoSanitizerModule(env: ReturnType<typeof nativeEnv>, native: ReturnType<typeof makeNativeSanitizerDouble> | null) {
  return loadHookModule<typeof import('../mobile/src/data/photoSanitizer')>('mobile/src/data/photoSanitizer.ts', {
    'expo-file-system/legacy': env.fileSystem,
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
    './imageCompleteness': { isCompleteImage: () => true },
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
    const native = useNative ? makeNativeSanitizerDouble(env) : null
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
  const native = makeNativeSanitizerDouble(env)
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
  const native = makeNativeSanitizerDouble(env)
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

  const native = makeNativeSanitizerDouble(env)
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
  const native = makeNativeSanitizerDouble(env)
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

  // Verify native Save to Photos gates also enforce sanitization directly.
  const swiftActions = readSource('mobile/modules/tracebuddy-actions/ios/TraceBuddyActionsModule.swift')
  const ktStorage = readSource('mobile/modules/tracebuddy-actions/android/src/main/java/expo/modules/tracebuddyactions/PhotoStorage.kt')
  assert.ok(swiftActions.includes('PhotoSanitizer.isCleanImageData') && swiftActions.includes('PhotoSanitizer.sanitize'),
    'iOS TraceBuddyActionsModule.stageCopy enforces PhotoSanitizer')
  assert.ok(ktStorage.includes('PhotoSanitizerMath.isCleanJpegOrPng') && ktStorage.includes('PhotoSanitizer.sanitize'),
    'Android PhotoStorage.readSource enforces PhotoSanitizer')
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

  const native = makeNativeSanitizerDouble(env)
  const photoSanitizer = makePhotoSanitizerModule(env, native)
  const result = await photoSanitizer.migrateStoredPhotoFiles(() => true)
  assert.equal(result.aborted, false)
  assert.equal(result.failed, 0)
  assert.equal(result.migrated, 2, 'migrated both dirty files')
  assert.equal(result.skipped, 1, 'skipped already-clean file')
  assertCleanPhotoBuffer(Buffer.from(env.files.get(dirtyJpegUri)!, 'base64'), 'migrated JPEG')
  assertCleanPhotoBuffer(Buffer.from(env.files.get(dirtyPngUri)!, 'base64'), 'migrated PNG')
  assert.equal(env.files.get(alreadyCleanUri), cleanBaseJpeg.toString('base64'), 'clean file stayed untouched')
  assert.equal(env.files.has(staleTempUri), false, 'stale .clean-*.pending removed')
  assert.equal(env.files.has(orphanedBackupUri), false, 'orphaned .orig- backup moved back')
  assert.equal(env.files.get(`${uploads}recovered.jpg`), cleanBaseJpeg.toString('base64'), 'orphaned original recovered')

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

// 8. Old backups being restored keep working, and re-exporting them strips metadata
await check('old backups containing EXIF/GPS photos still restore and re-export cleanly without metadata', async () => {
  const env = nativeEnv()
  const drawing = {
    ...drawingSession.newDrawing({
      kind: 'upload', drawingId: 'my-photo', drawingName: 'My photo', drawingTheme: 'Local image',
      uploadedImage: { uri: `${docs}${practiceSource.practiceImageFolder}/old-origin.jpg`, name: 'My photo', width: 400, height: 300 },
    }),
    sessionId: 'work-old-backup',
    strokes: [{ path: 'M 0 0 L 100 100', color: '#18243A', width: 10, opacity: 1, mode: 'draw' as const }],
  }
  // Construct an old backup carrying the raw dirty GPS + UNAPPROVED JPEG (as earlier builds produced).
  const oldBackupRaw = await backupJson(
    { drawings: [drawing] },
    async () => ({ extension: 'jpg', base64: dirtyJpeg.toString('base64') }),
  )
  const oldBackupImageBytes = Buffer.from((JSON.parse(oldBackupRaw) as { images: { base64: string }[] }).images[0].base64, 'base64')
  assert.ok(oldBackupImageBytes.includes(Buffer.from(token, 'utf8')), 'old backup fixture contains the dirty metadata photo')

  const backups = env.backupModule(oldBackupRaw)
  const restored = await backups.pickAndRestoreDrawingBackup()
  assert.ok(restored && restored.added === 1 && restored.missingPhotos === 0, 'old backup restored cleanly')
  const loaded = await env.native.previousWorkStorage.loadPreviousWorkSessions()
  assert.equal(loaded.length, 1)
  assert.ok(loaded[0].source.uploadedImage?.uri)

  // Re-export from the device: metadata MUST be stripped at export time even before migration runs!
  if (!baseline) {
    const reexported = await backups.prepareDrawingBackup({ width: 370, height: 564 })
    assert.equal(reexported.json.includes(token), false, 're-exported backup stripped UNAPPROVED marker')
    assert.equal(reexported.json.includes('TraceCam'), false, 're-exported backup stripped camera make')
    const reParsed = JSON.parse(reexported.json) as { images: { base64: string | null }[] }
    assert.equal(reParsed.images.length, 1)
    assert.ok(reParsed.images[0].base64)
    assertCleanPhotoBuffer(Buffer.from(reParsed.images[0].base64!, 'base64'), 're-exported restored old backup photo')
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
