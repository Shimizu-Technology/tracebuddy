// The real mobile/src/data/nativeStorage.ts and drawingBackup.ts over in-memory AsyncStorage and Expo file APIs.
// Synthetic data only. Faults model a failed record removal (a committed Delete all that stops part way).
import * as practiceOperations from '../mobile/practiceOperations'
import * as lessonPractice from '../mobile/src/features/learn/lessonPractice'
import * as drawingBackupModel from '../mobile/src/data/drawingBackupModel'
import * as drawingRecords from '../mobile/src/data/drawingRecords'
import * as drawingSession from '../mobile/src/data/drawingSession'
import * as favoritePreference from '../mobile/src/data/favoritePreference'
import * as libraryReplay from '../mobile/src/data/libraryReplay'
import * as localSettings from '../mobile/src/data/localSettings'
import * as practiceImageCleanup from '../mobile/src/data/practiceImageCleanup'
import * as practiceSource from '../mobile/src/data/practiceSource'
import * as previousWork from '../mobile/src/data/previousWork'
import * as storageKeys from '../mobile/src/data/storageKeys'
import type { SavedPracticeSession } from '../mobile/practiceStorageModel'
import { loadHookModule } from './paper-hook-harness'

export const docs = 'file:///sandbox/Documents/'
export const replayRoot = `${docs}${libraryReplay.libraryReplayFolder}/`
export const recordRoot = `${docs}${drawingRecords.drawingRecordFolder}/`

type NativeStorage = typeof import('../mobile/src/data/nativeStorage')
type DrawingBackup = typeof import('../mobile/src/data/drawingBackup')
type LessonStorage = typeof import('../mobile/src/features/learn/lessonStorage')

/** Pass an earlier env's `kv` and `files` to model a relaunch on the same device. */
export function nativeEnv(device?: { kv: Map<string, string>; files: Map<string, string> }) {
  const kv = device?.kv ?? new Map<string, string>()
  const files = device?.files ?? new Map<string, string>()
  const faults: {
    removeFails?: (uri: string) => boolean
    writeFails?: (uri: string) => boolean
    /** A failed AsyncStorage write, for example of one setting. */
    setFails?: (key: string) => boolean
    skipMove?: (destination: string) => boolean
    /** Holds a file lookup (for example the clear marker read) until the returned promise settles. */
    readGate?: (uri: string) => Promise<void> | undefined
  } = {}
  /** Every AsyncStorage write and removal, in the order they landed. */
  const log: string[] = []
  /** State the gallery hook set, for galleryDrawings. */
  const gallery: unknown[] = []
  const children = (dir: string) => [...new Set([...files.keys()].filter((uri) => uri.startsWith(dir)).map((uri) => uri.slice(dir.length).split('/')[0]))]
  const isDir = (uri: string) => [...files.keys()].some((key) => key.startsWith(uri.endsWith('/') ? uri : `${uri}/`))
  const asyncStorage = {
    getAllKeys: async () => [...kv.keys()],
    getItem: async (key: string) => kv.get(key) ?? null,
    setItem: async (key: string, value: string) => {
      if (faults.setFails?.(key)) throw new Error(`injected ENOSPC setting ${key}`)
      log.push(`set ${key} ${value}`)
      kv.set(key, value)
    },
    removeItem: async (key: string) => { log.push(`remove ${key}`); kv.delete(key) },
    multiRemove: async (keys: readonly string[]) => { keys.forEach((key) => { if (kv.has(key)) log.push(`remove ${key}`); kv.delete(key) }) },
    multiGet: async (keys: readonly string[]) => keys.map((key) => [key, kv.get(key) ?? null]),
  }
  const fileSystem = {
    __esModule: true,
    documentDirectory: docs,
    cacheDirectory: 'file:///sandbox/Caches/',
    EncodingType: { Base64: 'base64', UTF8: 'utf8' },
    async getInfoAsync(uri: string) {
      await faults.readGate?.(uri)
      if (files.has(uri)) return { exists: true, isDirectory: false, size: files.get(uri)!.length, uri }
      return isDir(uri) ? { exists: true, isDirectory: true, size: 0, uri } : { exists: false, isDirectory: false, uri }
    },
    readDirectoryAsync: async (uri: string) => children(uri.endsWith('/') ? uri : `${uri}/`),
    async readAsStringAsync(uri: string) {
      await faults.readGate?.(uri)
      if (!files.has(uri)) throw new Error(`No file ${uri}`)
      return files.get(uri)!
    },
    async writeAsStringAsync(uri: string, value: string) {
      if (faults.writeFails?.(uri)) throw new Error(`injected ENOSPC writing ${uri}`)
      files.set(uri, value)
    },
    makeDirectoryAsync: async () => undefined,
    async moveAsync({ from, to }: { from: string; to: string }) {
      if (faults.skipMove?.(to)) return
      for (const key of [...files.keys()]) {
        if (key === from || key.startsWith(`${from}/`)) {
          files.set(to + key.slice(from.length), files.get(key)!)
          files.delete(key)
        }
      }
    },
    async deleteAsync(uri: string) {
      if (faults.removeFails?.(uri)) throw new Error(`injected EIO removing ${uri}`)
      const dir = uri.endsWith('/') ? uri : `${uri}/`
      for (const key of [...files.keys()]) if (key === uri || key.startsWith(dir)) files.delete(key)
    },
    getFreeDiskStorageAsync: async () => 1e9,
  }
  const native = loadHookModule<NativeStorage>('mobile/src/data/nativeStorage.ts', {
    '@react-native-async-storage/async-storage': { __esModule: true, default: asyncStorage },
    'expo-file-system/legacy': fileSystem,
    '../../practiceOperations': practiceOperations,
    './drawingRecords': drawingRecords,
    './favoritePreference': favoritePreference,
    './libraryReplay': libraryReplay,
    './practiceSource': practiceSource,
    './previousWork': previousWork,
    './storageKeys': storageKeys,
  })
  /** drawingBackup.ts whose picker returns `backupJson` once. */
  function backupModule(backupJson: string) {
    const picked = `file:///sandbox/Caches/picked-${files.size}.json`
    return loadHookModule<DrawingBackup>('mobile/src/data/drawingBackup.ts', {
      'expo-document-picker': {
        __esModule: true,
        async getDocumentAsync() {
          files.set(picked, backupJson)
          return { canceled: false, assets: [{ uri: picked, size: backupJson.length }] }
        },
      },
      'expo-file-system/legacy': fileSystem,
      'expo-sharing': { __esModule: true, isAvailableAsync: async () => false, shareAsync: async () => undefined },
      'react-native': { Platform: { OS: 'ios' } },
      './drawingBackupModel': drawingBackupModel,
      './drawingImageFiles': { cleanupDrawingImagesInQueue: async () => undefined },
      './favoritePreference': favoritePreference,
      './localSettings': localSettings,
      './nativeStorage': native,
      './practiceImageCleanup': practiceImageCleanup,
      './practiceSource': practiceSource,
      './storageKeys': storageKeys,
    })
  }
  /** The real lessonStorage.ts over the same storage. */
  const lessons = loadHookModule<LessonStorage>('mobile/src/features/learn/lessonStorage.ts', {
    '../../../practiceOperations': practiceOperations,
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
    './drawingImageFiles': { cleanupDrawingImagesInQueue: async () => undefined, cleanupOrphanedDrawingImages: async () => undefined },
    './nativeStorage': native,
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
  return { kv, files, faults, log, native, backupModule, lessons, library, galleryDrawings, markers }
}

/** A valid v1 backup as the app writes it. */
export async function backupJson(contents: Partial<Parameters<typeof drawingBackupModel.buildDrawingBackup>[0]> = {}) {
  const backup = await drawingBackupModel.buildDrawingBackup(
    { drawings: [], progress: localSettings.parseLearningProgress(null), artFavorites: [], legacyFavorites: [], ...contents },
    (uri) => uri,
    async () => { throw new Error('No images in this fixture') },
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
