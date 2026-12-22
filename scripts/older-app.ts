// The storage code of the released app (main at c414810, before the library journal) over a device's files, for checking a
// rollback. fixtures/app-c414810 holds that commit's files unchanged. What they import is the current module where the part
// they use hasn't changed since.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import * as practiceOperations from '../mobile/practiceOperations'
import * as practiceStorageModel from '../mobile/practiceStorageModel'
import * as drawingRecords from '../mobile/src/data/drawingRecords'
import * as drawingSession from '../mobile/src/data/drawingSession'
import * as favoritePreference from '../mobile/src/data/favoritePreference'
import * as legacyPractice from '../mobile/src/data/legacyPractice'
import * as localSettings from '../mobile/src/data/localSettings'
import * as practiceImageCleanup from '../mobile/src/data/practiceImageCleanup'
import * as previousWorkRecord from '../mobile/src/data/previousWorkRecord'
import * as storageKeys from '../mobile/src/data/storageKeys'
import type { SavedPracticeSession } from '../mobile/practiceStorageModel'
import type { DrawingLesson } from '../shared/lessons/drawingLessons'
import * as lessonModel from '../shared/lessons'
import * as drawingLessons from '../shared/lessons/drawingLessons'
import { nativeEnv, recordRoot, replayRoot } from './native-storage-fakes'
import { loadHookModule } from './paper-hook-harness'

type OlderNative = { previousWorkStorage: {
  readPreviousWorkSession: (id: string) => Promise<SavedPracticeSession | null>
  loadPreviousWorkSessions: () => Promise<SavedPracticeSession[]>
  savePreviousWorkSession: (session: SavedPracticeSession, isCurrent: () => boolean) => Promise<boolean>
} }
type OlderLessons = {
  saveLessonProgress: (lesson: DrawingLesson, step: number, finished?: boolean) => Promise<void>
  restartSavedLesson: (lesson: DrawingLesson, drawing: SavedPracticeSession, isCurrent: () => boolean) => Promise<boolean>
}

const fixture = (name: string) => `scripts/fixtures/app-c414810/${name}.ts.txt`
const journalFixture = (name: string) => `scripts/fixtures/app-1d3ed6bf/${name}.ts.txt`
/** Each file's path at c414810 and its git blob ID there: `git rev-parse c414810:<path>` prints it. */
const released = {
  lessonPractice: ['mobile/src/features/learn/lessonPractice.ts', 'e40a663118972bb2bbb4c037b8ac3e33c43361b2'],
  lessonStorage: ['mobile/src/features/learn/lessonStorage.ts', 'f142e0c25bb18ed7ec93c850c3c057a7d2b33879'],
  nativeStorage: ['mobile/src/data/nativeStorage.ts', 'b20e3cf67b6e194426df0ebd08e79866c7f53a07'],
  previousWork: ['mobile/src/data/previousWork.ts', '927b7d9d30aac99aa6fd4fdb849259e2d127d194'],
} as const
/** The pre-#151 journal reader at 1d3ed6bf (`git rev-parse 1d3ed6bf:<path>`), before `lesson-restore` existed. */
const journalReleased = {
  libraryReplay: ['mobile/src/data/libraryReplay.ts', 'ab71d9f6961e31a3108fc5c21ea9be5c2560a4b8'],
  legacyUpgradeReplay: ['mobile/src/data/legacyUpgradeReplay.ts', '951e53a0065ceb8ba8be6ce48626df8b38f79051'],
  previousWork: ['mobile/src/data/previousWork.ts', '8c8f971f114f679e0d41e8ebaba0fb60725076c4'],
} as const

/**
 * The reef reader and screens of main at ad79984 (`git rev-parse ad79984:<path>`), the build before paper containment
 * (#248). scripts/reef-check.ts runs them over a scene the newer build wrote, to check a rollback.
 */
const reefReleased = {
  'reefPostcardRecord.ts': ['mobile/src/data/reefPostcardRecord.ts', '230be2d8e44f00bb8dcd01386a70225f2f9ccac6'],
  'reefSceneRecord.ts': ['mobile/src/data/reefSceneRecord.ts', '83c326d87378edc41ab48e5c093f973c9293bff6'],
  'reefScenePersistence.ts': ['mobile/src/data/reefScenePersistence.ts', 'b6afd442a701d082b053e4b15931830928944b10'],
  'reefScene.ts': ['mobile/src/data/reefScene.ts', 'f3fbbb1dac9dd68757f440005564d17111223d28'],
  'ReefScreen.tsx': ['mobile/src/features/reef/ReefScreen.tsx', '3f88514e00af2805395a8c6b05cff54d76e17755'],
  'PostcardRecovery.tsx': ['mobile/src/features/reef/PostcardRecovery.tsx', '7b460430ae559226aa763a99798970f7b137a887'],
  'PostcardArtwork.tsx': ['mobile/src/features/reef/PostcardArtwork.tsx', '26760bb417cdbf23c1f32daeae6e9f77ef8d86e1'],
} as const
export const olderReefFixture = (name: keyof typeof reefReleased) => `scripts/fixtures/app-ad79984/${name}.txt`

/** The released files whose fixture is no longer an exact copy. Needs no git history, so it also runs in a shallow clone. */
export function changedFixtures() {
  const check = (entries: readonly (readonly [string, readonly [string, string]])[], pathOf: (name: string) => string) =>
    entries.flatMap(([name, [path, blob]]) => {
      const bytes = readFileSync(pathOf(name))
      return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex') === blob ? [] : [path]
    })
  return [
    ...check(Object.entries(released), fixture),
    ...check(Object.entries(journalReleased), journalFixture),
    ...check(Object.entries(reefReleased), (name) => olderReefFixture(name as keyof typeof reefReleased)),
  ]
}

export function olderApp(device: Parameters<typeof nativeEnv>[0]) {
  const env = nativeEnv(device)
  const load = <T>(name: keyof typeof released, modules: Record<string, unknown>) => loadHookModule<T>(fixture(name), modules)
  const asyncStorage = { __esModule: true, default: env.asyncStorage }
  const previousWork = load('previousWork', {
    '../../practiceOperations': practiceOperations, '../../practiceStorageModel': practiceStorageModel, './drawingRecords': drawingRecords,
    './legacyPractice': legacyPractice, './storageKeys': storageKeys,
  })
  const native = load<OlderNative>('nativeStorage', {
    '@react-native-async-storage/async-storage': asyncStorage, 'expo-file-system/legacy': env.fileSystem, '../../practiceOperations': practiceOperations,
    './drawingRecords': drawingRecords, './favoritePreference': favoritePreference, './previousWork': previousWork,
  })
  const lessonPractice = load('lessonPractice', {
    '../../../../shared/lessons': lessonModel, '../../../../shared/lessons/drawingLessons': drawingLessons, '../../data/drawingSession': drawingSession,
  })
  const lessons = load<OlderLessons>('lessonStorage', {
    '@react-native-async-storage/async-storage': asyncStorage, '../../data/localSettings': localSettings, '../../data/nativeStorage': native,
    '../../data/storageKeys': storageKeys, './lessonPractice': lessonPractice,
  })
  return { ...env, native, lessons }
}

type OlderJournalReplay = {
  createLibraryReplayStore: (io: unknown) => { collectReferencedImageUris: () => Promise<string[]> }
}
type OlderJournalPreviousWork = {
  createPreviousWorkStorage: (storage: unknown, files: unknown, replay: unknown) => {
    readPreviousWorkSession: (id: string) => Promise<SavedPracticeSession | null>
    loadPreviousWorkSessions: (isCurrent?: () => boolean, onUnreadable?: (reason?: string) => void) => Promise<SavedPracticeSession[]>
    savePreviousWorkSession: (session: SavedPracticeSession, isCurrent: () => boolean) => Promise<boolean>
  }
}

/**
 * The pre-#151 journal reader (main at 1d3ed6bf, before `lesson-restore` was added to `validKinds`) over a device's
 * files. Used to verify that rolling back while a lesson restore is pending holds only that lesson, never the whole library.
 */
export function olderJournalApp(device: Parameters<typeof nativeEnv>[0]) {
  const env = nativeEnv(device)
  const load = <T>(name: keyof typeof journalReleased, modules: Record<string, unknown>) => loadHookModule<T>(journalFixture(name), modules)
  const libraryReplay = load<OlderJournalReplay>('libraryReplay', {
    './practiceImageCleanup': practiceImageCleanup,
  })
  const legacyUpgradeReplay = load('legacyUpgradeReplay', {
    '../../practiceStorageModel': practiceStorageModel,
    './legacyPractice': legacyPractice,
    './libraryReplay': libraryReplay,
    './storageKeys': storageKeys,
  })
  const previousWork = load<OlderJournalPreviousWork>('previousWork', {
    '../../practiceOperations': practiceOperations,
    '../../practiceStorageModel': practiceStorageModel,
    './drawingRecords': drawingRecords,
    './legacyPractice': legacyPractice,
    './legacyUpgradeReplay': legacyUpgradeReplay,
    './libraryReplay': libraryReplay,
    './practiceImageCleanup': practiceImageCleanup,
    './previousWorkRecord': previousWorkRecord,
    './storageKeys': storageKeys,
  })
  const fs = env.fileSystem
  const fullPath = (relative: string) => `${replayRoot}${relative}`
  const replay = libraryReplay.createLibraryReplayStore({
    list: async (subdir: string) => {
      const info = await fs.getInfoAsync(fullPath(subdir))
      if (!info.exists || !info.isDirectory) return []
      return fs.readDirectoryAsync(fullPath(subdir))
    },
    exists: async (relative: string) => (await fs.getInfoAsync(fullPath(relative))).exists,
    read: async (relative: string) => {
      const info = await fs.getInfoAsync(fullPath(relative))
      if (!info.exists || info.isDirectory) return null
      return fs.readAsStringAsync(fullPath(relative))
    },
    write: async (relative: string, value: string) => {
      const path = fullPath(relative)
      await fs.makeDirectoryAsync(path.slice(0, path.lastIndexOf('/') + 1), { intermediates: true })
      await fs.writeAsStringAsync(path, value)
    },
    moveNoOverwrite: async (from: string, to: string) => {
      const destination = fullPath(to)
      if ((await fs.getInfoAsync(destination)).exists) throw new Error(`${to} already exists`)
      await fs.makeDirectoryAsync(destination.slice(0, destination.lastIndexOf('/') + 1), { intermediates: true })
      await fs.moveAsync({ from: fullPath(from), to: destination })
    },
    remove: async (relative: string) => fs.deleteAsync(fullPath(relative), { idempotent: true }),
    getFreeDiskSpace: () => fs.getFreeDiskStorageAsync(),
  })
  const recordPath = (name: string) => `${recordRoot}${name}`
  const files = drawingRecords.createDrawingRecords({
    list: async () => {
      const info = await fs.getInfoAsync(recordRoot)
      if (!info.exists || !info.isDirectory) return []
      return fs.readDirectoryAsync(recordRoot)
    },
    exists: async (name: string) => (await fs.getInfoAsync(recordPath(name))).exists,
    read: async (name: string) => {
      const path = recordPath(name)
      const info = await fs.getInfoAsync(path)
      if (!info.exists || info.isDirectory) return null
      return fs.readAsStringAsync(path)
    },
    write: async (name: string, value: string) => {
      await fs.makeDirectoryAsync(recordRoot, { intermediates: true })
      await fs.writeAsStringAsync(recordPath(name), value)
    },
    move: (from: string, to: string) => fs.moveAsync({ from: recordPath(from), to: recordPath(to) }),
    remove: (name: string) => fs.deleteAsync(recordPath(name), { idempotent: true }),
  })
  const storage = previousWork.createPreviousWorkStorage(env.asyncStorage, files, replay)
  return { ...env, replay, storage }
}
