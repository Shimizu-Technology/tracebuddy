// The real mobile/src/data/nativeStorage.ts and drawingBackup.ts over in-memory AsyncStorage and Expo file APIs.
// Synthetic data only. Faults model a failed record removal (a committed Delete all that stops part way).
import * as practiceOperations from '../mobile/practiceOperations'
import * as practiceStorageModel from '../mobile/practiceStorageModel'
import * as lessonPractice from '../mobile/src/features/learn/lessonPractice'
import * as drawingBackupModel from '../mobile/src/data/drawingBackupModel'
import * as drawingRecords from '../mobile/src/data/drawingRecords'
import * as drawingSession from '../mobile/src/data/drawingSession'
import * as drawingToolPreferences from '../mobile/src/data/drawingToolPreferences'
import * as favoritePreference from '../mobile/src/data/favoritePreference'
import * as imageCompleteness from '../mobile/src/data/imageCompleteness'
import * as lessonAttempts from '../mobile/src/data/lessonAttempts'
import * as lessonRestoreReplay from '../mobile/src/data/lessonRestoreReplay'
import * as libraryReplay from '../mobile/src/data/libraryReplay'
import * as localClearAdmission from '../mobile/src/data/localClearAdmission'
import * as localSettings from '../mobile/src/data/localSettings'
import * as photoMetadata from '../mobile/src/data/photoMetadata'
import * as practiceImageCleanup from '../mobile/src/data/practiceImageCleanup'
import * as practiceSource from '../mobile/src/data/practiceSource'
import * as previousWork from '../mobile/src/data/previousWork'
import * as reefPostcardRecord from '../mobile/src/data/reefPostcardRecord'
import * as reefSceneRecord from '../mobile/src/data/reefSceneRecord'
import * as reefScenePersistence from '../mobile/src/data/reefScenePersistence'
import * as storageKeys from '../mobile/src/data/storageKeys'
import type { NativePhotoSanitizer } from '../mobile/modules/tracebuddy-actions/src/TraceBuddyActions'
import type { SavedPracticeSession } from '../mobile/practiceStorageModel'
import { randomUUID } from 'node:crypto'

import { deleteFile, modificationTime, moveFile, noteWrite } from './file-times'
import { loadHookModule } from './paper-hook-harness'

export const docs = 'file:///sandbox/Documents/'
export const replayRoot = `${docs}${libraryReplay.libraryReplayFolder}/`
export const postcardFolder = docs + 'tracebuddy-keepsakes/.reef/'
export const postcardFile = postcardFolder + 'scene.json'
export const postcardPath = (id: string) => postcardFolder + id + '.png'
export const postcardBytes = (id: string) => 'synthetic-postcard-pixels-' + id
export const recordRoot = `${docs}${drawingRecords.drawingRecordFolder}/`

type NativeStorage = typeof import('../mobile/src/data/nativeStorage')
type DrawingBackup = typeof import('../mobile/src/data/drawingBackup')
type LessonStorage = typeof import('../mobile/src/features/learn/lessonStorage')

/** Pass an earlier env's `kv` and `files` to model a relaunch on the same device. */
export function nativeEnv(
  device?: {
    kv: Map<string, string>
    files: Map<string, string>
    imageCleanup?: boolean
    platform?: 'ios' | 'android'
    sideFitEnabled?: boolean
    nativePhotoSanitizer?: NativePhotoSanitizer | null
  },
  createReefScenePersistence = reefScenePersistence.createReefScenePersistence,
) {
  const kv = device?.kv ?? new Map<string, string>()
  const files = device?.files ?? new Map<string, string>()
  const platform = device?.platform ?? 'ios'
  const faults: {
    removeFails?: (uri: string) => boolean
    removeGate?: (uri: string) => Promise<void> | undefined
    writeFails?: (uri: string) => boolean
    /** A failed AsyncStorage write, for example of one setting. */
    setFails?: (key: string) => boolean
    /** Holds an AsyncStorage write until the returned promise settles. */
    setGate?: (key: string) => Promise<void> | undefined
    /** Runs right after an AsyncStorage write lands, for example to copy the device as a kill then would leave it. */
    afterSet?: (key: string) => void
    skipMove?: (destination: string) => boolean
    /** Holds a file lookup (for example the clear marker read) until the returned promise settles. */
    readGate?: (uri: string) => Promise<void> | undefined
    /** Holds a file write, or a copy to this destination, until the returned promise settles. */
    writeGate?: (uri: string) => Promise<void> | undefined
    copyFails?: (destination: string) => boolean
    /** The move lands, then reports a failure (a lost acknowledgement). */
    moveLost?: (destination: string) => boolean
    /** The file is there but its bytes can't be read. */
    readFails?: (uri: string) => boolean
    /** The row is there but can't be read, for example because it is too large for Android. */
    getFails?: (key: string) => boolean
    /** Looking the file up throws. */
    infoFails?: (uri: string) => boolean
    /** Native image decode (`Image.getSize`) rejects even when file reads succeed. */
    decodeFails?: (uri: string) => boolean
    pickerGate?: Promise<void>
    shareAccessGate?: Promise<boolean>
    makeDirectoryGate?: (uri: string) => Promise<void> | undefined
    beforeMutation?: (step: string) => void
    shareFile?: (uri: string) => Promise<boolean>
    cacheModifiedAt?: (uri: string) => number | undefined
    removeIgnored?: (uri: string) => boolean
    getObserved?: (key: string) => void
    imageDiskClear?: 'fails' | 'leaves-files'
    onImageDiskClear?: () => void
    imageMemoryClearFails?: boolean
    nativeTemporaryClearFails?: boolean
    postcardFull?: boolean
    /** Listing this directory fails (EIO). */
    listFails?: (uri: string) => boolean
    /** The native scene write stops (a kill) at this step, leaving what it made so far: 'staged', 'ready' or 'image'. */
    postcardWriteStops?: (step: 'staged' | 'ready' | 'image') => boolean
    /** A write that reports success while its scene never lands (a restore put the old file back, say): round 9, I1. */
    postcardWriteLost?: () => boolean
    /** As Swift's read-back of the staged record (#248, round 11): it doesn't read back as written, so nothing is published. */
    stagedReadBackDiffers?: () => boolean
    /** Stands in for the JS gate's refusal (#248, round 12), so the screens' copy for it can be checked. */
    refuseRecord?: () => boolean
  } = {}
  const appStateListeners = new Set<(state: string) => void>()
  const appState = {
    currentState: 'active',
    addEventListener(_event: string, listener: (state: string) => void) {
      appStateListeners.add(listener)
      return { remove: () => appStateListeners.delete(listener) }
    },
  }
  const setAppState = (next: string) => {
    appState.currentState = next
    for (const listener of [...appStateListeners]) listener(next)
  }
  /** Every native reef file removal: the sources JS read (`record` is the scene's bytes, or null), its keep list and names (#248). */
  const nativeRemovals: { record: string | null; setting: string | null; keep: string[]; names: string[] }[] = []
  /** Every native scene write that began, with its record (#248): a visit or launch adds none. */
  const nativeWrites: string[] = []
  /** The setting each scene write carried (#248, round 10), in the same order as `nativeWrites`. */
  const nativeCarried: Array<string | null> = []
  /** Every photo read, with how many bytes it returned. */
  const photoReads: { uri: string; bytes: number }[] = []
  // Photos are kept here as base64 text. JSON state/recovery sidecars and everything else are UTF-8 text.
  const isPhoto = (uri: string) =>
    !uri.endsWith('.json') && !uri.endsWith('.json.pending')
    && practiceSource.drawingImageFolders.some((folder) => uri.startsWith(`${docs}${folder}/`))
  /** Every AsyncStorage write and removal, in the order they landed. */
  const log: string[] = []
  const cacheCalls: ('image-disk' | 'image-memory' | 'native-temporary')[] = []
  /** State the gallery hook set, for galleryDrawings. */
  const gallery: unknown[] = []
  const children = (dir: string) => [...new Set([...files.keys()].filter((uri) => uri.startsWith(dir)).map((uri) => uri.slice(dir.length).split('/')[0]))]
  const isDir = (uri: string) => [...files.keys()].some((key) => key.startsWith(uri.endsWith('/') ? uri : `${uri}/`))
  const asyncStorage = {
    getAllKeys: async () => [...kv.keys()],
    getItem: async (key: string) => {
      faults.getObserved?.(key)
      if (faults.getFails?.(key)) throw new Error(`injected EIO getting ${key}`)
      return kv.get(key) ?? null
    },
    setItem: async (key: string, value: string) => {
      await faults.setGate?.(key)
      faults.beforeMutation?.(`set ${key}`)
      if (faults.setFails?.(key)) throw new Error(`injected ENOSPC setting ${key}`)
      log.push(`set ${key} ${value}`)
      kv.set(key, value)
      faults.afterSet?.(key)
    },
    removeItem: async (key: string) => {
      faults.beforeMutation?.(`remove ${key}`)
      log.push(`remove ${key}`)
      kv.delete(key)
    },
    multiRemove: async (keys: readonly string[]) => {
      keys.forEach((key) => {
        faults.beforeMutation?.(`remove ${key}`)
        if (kv.has(key)) log.push(`remove ${key}`)
        kv.delete(key)
      })
    },
    multiGet: async (keys: readonly string[]) => keys.map((key) => [key, kv.get(key) ?? null]),
  }
  const fileSystem = {
    __esModule: true,
    documentDirectory: docs,
    cacheDirectory: 'file:///sandbox/Caches/',
    EncodingType: { Base64: 'base64', UTF8: 'utf8' },
    async getInfoAsync(uri: string) {
      await faults.readGate?.(uri)
      if (!uri.startsWith('file://')) throw new Error(`Unsupported scheme for location '${uri}'`)
      if (faults.infoFails?.(uri)) throw new Error(`injected EIO looking up ${uri}`)
      const cacheTime = uri.startsWith(fileSystem.cacheDirectory) ? faults.cacheModifiedAt?.(uri) ?? Date.now() / 1000 : undefined
      if (files.has(uri)) return { exists: true, isDirectory: false, size: Buffer.byteLength(files.get(uri)!, isPhoto(uri) ? 'base64' : 'utf8'), modificationTime: cacheTime ?? modificationTime(files, uri), uri }
      return isDir(uri) ? { exists: true, isDirectory: true, size: 0, modificationTime: cacheTime ?? 1, uri } : { exists: false, isDirectory: false, uri }
    },
    async readDirectoryAsync(uri: string) {
      if (faults.listFails?.(uri)) throw new Error(`injected EIO listing ${uri}`)
      return children(uri.endsWith('/') ? uri : `${uri}/`)
    },
    async readAsStringAsync(uri: string, options: { position?: number; length?: number } = {}) {
      await faults.readGate?.(uri)
      if (!files.has(uri)) throw new Error(`No file ${uri}`)
      if (faults.readFails?.(uri)) throw new Error(`injected EIO reading ${uri}`)
      if (!isPhoto(uri)) return files.get(uri)!
      const all = Buffer.from(files.get(uri)!, 'base64')
      // Android reads a range only when it gets both.
      const { position, length } = options
      const bytes = position !== undefined && length !== undefined ? all.subarray(position, position + length) : all
      photoReads.push({ uri, bytes: bytes.length })
      return bytes.toString('base64')
    },
    async writeAsStringAsync(uri: string, value: string) {
      await faults.writeGate?.(uri)
      faults.beforeMutation?.(`write ${uri}`)
      if (faults.writeFails?.(uri)) throw new Error(`injected ENOSPC writing ${uri}`)
      files.set(uri, value)
      noteWrite(files, uri)
    },
    async makeDirectoryAsync(uri: string) {
      await faults.makeDirectoryGate?.(uri)
      faults.beforeMutation?.(`mkdir ${uri}`)
    },
    async copyAsync({ from, to }: { from: string; to: string }) {
      await faults.writeGate?.(to)
      if (faults.copyFails?.(to)) throw new Error(`injected ENOSPC copying to ${to}`)
      if (!files.has(from)) throw new Error(`No file ${from}`)
      files.set(to, files.get(from)!)
      noteWrite(files, to)
    },
    async moveAsync({ from, to }: { from: string; to: string }) {
      faults.beforeMutation?.(`move ${from} to ${to}`)
      if (faults.skipMove?.(to)) return
      for (const key of [...files.keys()]) {
        if (key === from || key.startsWith(`${from}/`)) {
          moveFile(files, key, to + key.slice(from.length))
        }
      }
      if (faults.moveLost?.(to)) throw new Error(`injected lost acknowledgement moving to ${to}`)
    },
    async deleteAsync(uri: string) {
      const wait = faults.removeGate?.(uri)
      if (wait) await wait
      faults.beforeMutation?.(`delete ${uri}`)
      if (faults.removeFails?.(uri)) throw new Error(`injected EIO removing ${uri}`)
      if (faults.removeIgnored?.(uri)) return
      const dir = uri.endsWith('/') ? uri : `${uri}/`
      for (const key of [...files.keys()]) if (key === uri || key.startsWith(dir)) deleteFile(files, key)
    },
    getFreeDiskStorageAsync: async () => 1e9,
  }
  // As TraceBuddyPostcardFile.references (main's validator): versions 1-3 name nothing, 5 and 6 are checked strictly.
  function nativeReferences(record: string): string[] {
    const fail = () => { throw new Error('The postcard scene is missing') }
    const parsed = JSON.parse(record)
    const version = parsed?.version
    if ([1, 2, 3].includes(version)) return []
    if (version !== 5 && version !== 6 && version !== 8) fail()
    const { slots, paper } = parsed
    if (!Array.isArray(slots) || slots.length !== 2) fail()
    type Ref = { id: unknown; checksum: unknown }
    const ref = (value: unknown): Ref | null => {
      if (value === undefined || value === null) return null
      const { id, checksum, kind } = value as Ref & { kind?: unknown }
      if (typeof id !== 'string' || typeof checksum !== 'string' || (kind !== undefined && (version !== 8 || kind !== 'cutout'))) fail()
      return { id, checksum }
    }
    const slotRefs = slots.flatMap((slot: { friend?: { postcard?: unknown }; postcard?: unknown } | null) => {
      if (slot !== null && (typeof slot !== 'object' || Array.isArray(slot))) fail()
      const found = ref(slot?.friend?.postcard) ?? ref(slot?.postcard)
      return found ? [found] : []
    })
    if (version === 6) {
      if ((paper !== undefined && paper !== null) || slotRefs.length) fail()
      return []
    }
    if (!paper || !Array.isArray(paper.postcards) || paper.postcards.length !== 2 || !Array.isArray(paper.recovery)) fail()
    const kept = [...paper.postcards.map(ref), ...paper.recovery.map(ref), ...slotRefs].filter((card): card is Ref => card !== null)
    const valid = (card: Ref) => /^[0-9A-F]{8}(?:-[0-9A-F]{4}){3}-[0-9A-F]{12}$/.test(card.id as string) && /^[0-9a-f]{64}$/.test(card.checksum as string)
    if (!kept.every(valid) || new Set(kept.map(({ id }) => id)).size !== kept.length) fail()
    return kept.map(({ id }) => id as string)
  }

  /** The fake TraceBuddyPaperReview module: the postcard file functions, mirroring TraceBuddyPostcardFile. */
  const paperReview = {
    async readPostcardScene() {
      if (faults.readFails?.(postcardFile)) throw new Error('injected EIO reading the postcard scene')
      const found = files.get(postcardFile)
      if (!found) throw new Error('The postcard scene is missing')
      const ids = nativeReferences(found)
      if (!ids.length || JSON.parse(found).version !== 5) return found
      const scene = JSON.parse(found)
      let cutouts = false
      const attach = (ref: { id: string; checksum: string; kind?: string } | null | undefined) => {
        if (!ref) return
        const base = postcardFolder + ref.id
        if ((files.has(base + '.cutout.png') && !files.has(base + '.png')) || files.get(base + '.cutout-kind') === ref.checksum
          || files.has(base + '.' + ref.checksum + '.cutout-kind')) {
          ref.kind = 'cutout'
          cutouts = true
        }
      }
      for (const slot of scene.slots) attach(slot?.friend?.postcard ?? slot?.postcard)
      for (const ref of [...scene.paper.postcards, ...scene.paper.recovery]) attach(ref)
      return cutouts ? JSON.stringify({ ...scene, version: 8 }) : found
    },
    // As TraceBuddyPostcardFile.write (#248, round 8): each write stages under its own names (`.staging-<UUID>/`,
    // `scene.<UUID>.ready`), publishes by rename, and removes only what it created. Another write's staging stays.
    async writePostcardScene(record: string, request: string | null, carried: string | null = null) {
      if (faults.refuseRecord?.()) throw new reefPostcardRecord.ReefRecordRefusedError()
      nativeWrites.push(record)
      nativeCarried.push(carried)
      if (request && faults.postcardFull) return 'full'
      const ids = nativeReferences(record)
      if (JSON.parse(record).version === 8) throw new Error('The scene file must be readable on rollback')
      if (faults.writeFails?.(postcardFile)) throw new Error('Injected postcard write failure')
      if (request && !ids.includes(request)) throw new Error('The new file needs a reference')
      // As Swift (#248, round 10), for every write: a reference whose picture is missing must already be named by the scene
      // file or by the setting a migration carries. Nothing else may introduce one.
      let previous: string[] | undefined
      for (const id of ids) {
        if (id === request || files.has(postcardPath(id))) continue
        if (!previous) {
          const prior = files.get(postcardFile)
          previous = [...(prior === undefined ? [] : nativeReferences(prior)), ...(carried === null ? [] : nativeReferences(carried))]
        }
        if (!previous.includes(id)) throw new Error('The postcard file is missing')
      }
      const token = randomUUID().toUpperCase()
      const staging = `${postcardFolder}.staging-${token}/`
      const ready = `${postcardFolder}scene.${token}.ready`
      if (files.has(ready) || isDir(staging)) throw new Error('The staging name is taken')
      const created = [staging, ready]
      const image = request ? postcardPath(request) : undefined
      const hadImage = image !== undefined && files.has(image)
      let published = false
      const stop = (step: 'staged' | 'ready' | 'image') => {
        if (faults.postcardWriteStops?.(step)) throw Object.assign(new Error(`killed at ${step}`), { killed: true })
      }
      try {
        files.set(staging + 'scene.json', record)
        if (request && !hadImage) files.set(staging + 'postcard.png', postcardBytes(request))
        stop('staged')
        moveFile(files, staging + 'scene.json', ready)
        if (faults.stagedReadBackDiffers?.()) throw new Error('The staged record didn’t read back as written')
        stop('ready')
        if (request && !hadImage) moveFile(files, staging + 'postcard.png', image!)
        stop('image')
        if (faults.postcardWriteLost?.()) {
          for (const key of [...files.keys()]) if (key === ready || key.startsWith(staging)) deleteFile(files, key)
          return 'saved'
        }
        moveFile(files, ready, postcardFile)
        published = true
      } catch (error) {
        if ((error as { killed?: boolean }).killed) throw error
        // Not a kill: like Swift's defer, remove only what this write created.
        for (const uri of created) for (const key of [...files.keys()]) if (key === uri || key.startsWith(uri)) deleteFile(files, key)
        if (!hadImage && image && !published) deleteFile(files, image)
        throw error
      }
      for (const key of [...files.keys()]) if (key.startsWith(staging)) deleteFile(files, key)
      faults.beforeMutation?.(`published ${postcardFile}`)
      return 'saved'
    },
    // As TraceBuddyPostcardFile.remove (#248, round 8): exactly the names given, and nothing if any check fails.
    async removeReefFiles(request: string) {
      const refuse = (why: string) => { throw new Error(`Not a reef file this removal may delete: ${why}`) }
      const parsed: unknown = JSON.parse(request)
      if (typeof parsed !== 'object' || !parsed || Array.isArray(parsed)
        || Object.keys(parsed).sort().join() !== 'keep,names,scene,setting') refuse('request')
      const { scene, setting, keep, names } = parsed as { scene: unknown; setting: unknown; keep: unknown; names: unknown }
      const text = (value: unknown) => value === null || typeof value === 'string'
      const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === 'string')
      if (!text(scene) || !text(setting) || !strings(keep) || !strings(names)) refuse('request')
      nativeRemovals.push({ record: scene as string | null, setting: setting as string | null, keep: [...keep as string[]], names: [...names as string[]] })
      if (faults.readFails?.(postcardFile)) throw new Error('injected EIO reading the postcard scene')
      if ((files.get(postcardFile) ?? null) !== scene) refuse('the postcard scene changed')
      const named = new Set<string>()
      const mentioned = new Set<string>()
      const scan = (record: string) => {
        const visit = (value: unknown) => {
          if (typeof value === 'string') for (const [id] of value.matchAll(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi)) mentioned.add(id.toUpperCase())
          else if (Array.isArray(value)) value.forEach(visit)
          else if (value && typeof value === 'object') for (const [key, child] of Object.entries(value)) { visit(key); visit(child) }
        }
        visit(JSON.parse(record))
        for (const id of nativeReferences(record)) named.add(id)
      }
      if (scene !== null) scan(scene as string)
      if (setting !== null) {
        if (reefScenePersistence.isFilePointer(setting as string)) {
          if (scene === null) refuse('a pointer with no scene')
        } else scan(setting as string)
      }
      const kept = new Set(keep as string[])
      if ([...named].some((id) => !kept.has(id))) refuse('a named postcard left out of keep')
      const plain = (name: string) => name !== '' && name !== '.' && name !== '..' && name !== 'scene.json' && !name.includes('/') && !name.includes('\0')
      for (const name of names as string[]) {
        const owner = reefPostcardRecord.postcardFileOwner(name)
        if (!plain(name) || !reefPostcardRecord.reefFileKind(name) || (owner !== undefined && (kept.has(owner) || mentioned.has(owner)))) refuse(name)
      }
      for (const name of names as string[]) await fileSystem.deleteAsync(postcardFolder + name, { idempotent: true })
    },
  }

  const native = loadHookModule<NativeStorage>('mobile/src/data/nativeStorage.ts', {
    '../devKit': { sideFitEnabled: device?.sideFitEnabled ?? false },
    '@react-native-async-storage/async-storage': { __esModule: true, default: asyncStorage },
    'expo-file-system/legacy': fileSystem,
    'expo-image': { Image: {
      async clearDiskCache() {
        cacheCalls.push('image-disk')
        faults.onImageDiskClear?.()
        // Matches ExpoImageModule.kt:188: Android clearDiskCache returns false straight away when no Activity is active.
        if (platform === 'android' && appState.currentState !== 'active') return false
        if (faults.imageDiskClear === 'fails') return false
        if (faults.imageDiskClear !== 'leaves-files') {
          const dir = platform === 'ios' ? 'com.hackemist.SDImageCache/default/' : 'image_manager_disk_cache/'
          for (const path of files.keys()) if (path.startsWith(fileSystem.cacheDirectory + dir)) deleteFile(files, path)
        }
        return true
      },
      async clearMemoryCache() {
        cacheCalls.push('image-memory')
        return !faults.imageMemoryClearFails
      },
    } },
    'react-native': { AppState: appState, Platform: { OS: platform } },
    '../../modules/tracebuddy-actions/src/TraceBuddyActions': {
      nativePhotoSanitizer: device?.nativePhotoSanitizer ?? null,
      async clearNativeTemporaryFiles() {
        cacheCalls.push('native-temporary')
        if (faults.nativeTemporaryClearFails) throw new Error('injected EIO clearing native temporary files')
      },
    },
    '../../practiceOperations': practiceOperations,
    '../../modules/tracebuddy-ar/src/TraceBuddyPaperReview': { paperReviewModule: paperReview },
    './reefScenePersistence': { ...reefScenePersistence, createReefScenePersistence },
    './reefSceneRecord': reefSceneRecord,
    './reefPostcardRecord': reefPostcardRecord,
    './drawingRecords': drawingRecords,
    './drawingToolPreferences': drawingToolPreferences,
    './favoritePreference': favoritePreference,
    './libraryReplay': libraryReplay,
    './localClearAdmission': localClearAdmission,
    './localSettings': localSettings,
    './photoMetadata': photoMetadata,
    './practiceSource': practiceSource,
    './previousWork': previousWork,
    './storageKeys': storageKeys,
  })
  const imageCleanup = device?.imageCleanup ?? false
  const drawingImageFiles = imageCleanup ? loadHookModule<typeof import('../mobile/src/data/drawingImageFiles')>('mobile/src/data/drawingImageFiles.ts', {
    '@react-native-async-storage/async-storage': { __esModule: true, default: asyncStorage },
    'expo-file-system/legacy': fileSystem,
    '../../practiceStorageModel': practiceStorageModel,
    './localSettings': localSettings,
    './nativeStorage': native,
    './practiceImageCleanup': practiceImageCleanup,
    './storageKeys': storageKeys,
  }) : {
    cleanupDrawingImagesInQueue: async () => undefined,
    cleanupOrphanedDrawingImages: async () => undefined,
    keepDrawingImages: () => async () => undefined,
  }
  /** Every backup shared through backupModule, as the file's text. */
  const shared: string[] = []
  let transferEpoch = 0
  const nativeFileTransfers = {
    transferEpoch: () => transferEpoch,
    cancelTransfers: () => { transferEpoch += 1 },
    async shareFile(epoch: number, uri: string) {
      if (faults.shareFile && !await faults.shareFile(uri)) return false
      if (epoch !== transferEpoch) return false
      shared.push(files.get(uri)!)
      return true
    },
  }
  const photoSanitizer = loadHookModule<typeof import('../mobile/src/data/photoSanitizer')>('mobile/src/data/photoSanitizer.ts', {
    'expo-file-system/legacy': fileSystem,
    '../../modules/tracebuddy-actions/src/TraceBuddyActions': { nativePhotoSanitizer: device?.nativePhotoSanitizer ?? null },
    './drawingBackupModel': drawingBackupModel,
    './imageCompleteness': imageCompleteness,
    './libraryReplay': libraryReplay,
    './localClearAdmission': localClearAdmission,
    './nativeStorage': native,
    './photoMetadata': photoMetadata,
    './practiceSource': practiceSource,
  })
  /** drawingBackup.ts whose picker returns `backupJson` once. */
  function backupModule(backupJson: string) {
    const picked = `file:///sandbox/Caches/picked-${files.size}.json`
    const api = loadHookModule<DrawingBackup>('mobile/src/data/drawingBackup.ts', {
      'expo-document-picker': {
        __esModule: true,
        async getDocumentAsync() {
          await faults.pickerGate
          files.set(picked, backupJson)
          return { canceled: false, assets: [{ uri: picked, name: 'TraceBuddy-drawings-2026-12-01.json', size: backupJson.length }] }
        },
      },
      'expo-file-system/legacy': fileSystem,
      'expo-sharing': { __esModule: true, isAvailableAsync: async () => faults.shareAccessGate ?? true },
      '../../modules/tracebuddy-actions/src/TraceBuddyActions': { nativeFileTransfers },
      'react-native': {
        Platform: { OS: 'ios' },
        // Like iOS and Android, reads the size from a PNG or JPEG header and never notices that the rest is missing.
        Image: {
          getSize(uri: string, onSize: (width: number, height: number) => void, onError: (error: unknown) => void) {
            if (faults.decodeFails?.(uri)) return onError(new Error(`Could not decode ${uri}`))
            const bytes = Buffer.from(faults.readFails?.(uri) ? '' : files.get(uri) ?? '', 'base64')
            const header = bytes.toString('latin1')
            if ((header.startsWith('\x89PNG') && bytes.length >= 33) || /^\xff\xd8\xff[^]*\xff\xc0[^]{17}/.test(header)) onSize(80, 80)
            else onError(new Error(`Could not decode ${uri}`))
          },
        },
      },
      './drawingBackupModel': drawingBackupModel,
      './drawingImageFiles': drawingImageFiles,
      './favoritePreference': favoritePreference,
      './imageCompleteness': imageCompleteness,
      './lessonAttempts': lessonAttempts,
      './lessonRestoreReplay': lessonRestoreReplay,
      './localClearAdmission': localClearAdmission,
      './localSettings': localSettings,
      './nativeStorage': native,
      './photoSanitizer': photoSanitizer,
      './practiceImageCleanup': practiceImageCleanup,
      './practiceSource': practiceSource,
      './previousWork': previousWork,
      './storageKeys': storageKeys,
    })
    return {
      ...api,
      // The storage suites start at the already-approved boundary.
      shareDrawingBackup: async (size: { width: number; height: number }) =>
        api.shareDrawingBackup(await api.prepareDrawingBackup(size), () => true),
      sharePreparedBackup: api.shareDrawingBackup,
      async pickAndRestoreDrawingBackup() {
        const selection = await api.pickDrawingBackup(() => true)
        return selection ? api.restoreDrawingBackup(selection.backup, () => true) : null
      },
    }
  }
  /** The real lessonStorage.ts over the same storage. */
  const lessons = loadHookModule<LessonStorage>('mobile/src/features/learn/lessonStorage.ts', {
    '../../../practiceOperations': practiceOperations,
    '../../data/lessonAttempts': lessonAttempts,
    '../../data/localSettings': localSettings,
    '../../data/previousWork': previousWork,
    '../../data/nativeStorage': native,
    '../../data/storageKeys': storageKeys,
    './lessonPractice': lessonPractice,
  })
  /** The real drawingLibrary.ts (read, save, Delete and the gallery hook) over the same storage. */
  const library = loadHookModule<typeof import('../mobile/src/data/drawingLibrary')>('mobile/src/data/drawingLibrary.ts', {
    'expo-router': { useFocusEffect: (effect: () => unknown) => { effect() } },
    react: { useCallback: (callback: unknown) => callback, useRef: (current: unknown) => ({ current }), useState: () => [undefined, (value: unknown) => { gallery.push(value) }] },
    'react-native': { useWindowDimensions: () => ({ width: 390, height: 844 }) },
    './drawingImageFiles': drawingImageFiles,
    './nativeStorage': native,
    './photoSanitizer': { migrateStoredPhotoMetadata: async () => ({ migrated: 0, skipped: 0, failed: 0, aborted: false }) },
    './drawingSession': drawingSession,
    './previousWork': previousWork,
    './practiceImageCleanup': practiceImageCleanup,
    '../features/learn/lessonPractice': lessonPractice,
    '../features/learn/lessonStorage': lessons,
  })
  /** The drawings My drawings shows on focus. */
  async function galleryDrawings() {
    gallery.length = 0
    library.useDrawingLibrary()
    for (let i = 0; i < 2000 && !gallery.some(Array.isArray); i += 1) await new Promise<void>((resolve) => setImmediate(resolve))
    const shown = gallery.find(Array.isArray)
    if (!shown) throw new Error('My drawings never loaded')
    return shown as SavedPracticeSession[]
  }
  const markers = () => [...files.keys()].filter((uri) => uri.startsWith(`${replayRoot}clear`))
  return { kv, files, faults, log, cacheCalls, photoReads, nativeRemovals, nativeWrites, nativeCarried, paperReview, native, nativeFileTransfers, backupModule, shared, lessons, library, galleryDrawings, markers, asyncStorage, fileSystem, imageCleanup, drawingImageFiles, appState, setAppState }
}

/** A valid v1 backup as the app writes it. */
export async function backupJson(
  contents: Partial<Parameters<typeof drawingBackupModel.buildDrawingBackup>[0]> = {},
  readImage: Parameters<typeof drawingBackupModel.buildDrawingBackup>[2] = async () => { throw new Error('No images in this fixture') },
) {
  const backup = await drawingBackupModel.buildDrawingBackup(
    { drawings: [], progress: localSettings.parseLearningProgress(null), artFavorites: [], legacyFavorites: [], ...contents },
    (uri) => uri,
    readImage,
  )
  return JSON.stringify(backup)
}

/** Settles queued promises without waiting on timers. A deadlock fails the check instead of hanging. */
export async function withinTurns<T>(promise: Promise<T>, label: string): Promise<T> {
  let outcome: { ok: true; value: T } | { ok: false; error: unknown } | undefined
  void promise.then((value) => { outcome = { ok: true, value } }, (error: unknown) => { outcome = { ok: false, error } })
  for (let i = 0; i < 2000 && !outcome; i += 1) await new Promise<void>((resolve) => setImmediate(resolve))
  if (!outcome) throw new Error(`${label} never finished (queue deadlock)`)
  if (!outcome.ok) throw outcome.error
  return outcome.value
}
