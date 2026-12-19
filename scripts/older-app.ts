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
import * as storageKeys from '../mobile/src/data/storageKeys'
import type { SavedPracticeSession } from '../mobile/practiceStorageModel'
import type { DrawingLesson } from '../shared/lessons/drawingLessons'
import * as lessonModel from '../shared/lessons'
import * as drawingLessons from '../shared/lessons/drawingLessons'
import { nativeEnv } from './native-storage-fakes'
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
/** Each file's path at c414810 and its git blob ID there: `git rev-parse c414810:<path>` prints it. */
const released = {
  lessonPractice: ['mobile/src/features/learn/lessonPractice.ts', 'e40a663118972bb2bbb4c037b8ac3e33c43361b2'],
  lessonStorage: ['mobile/src/features/learn/lessonStorage.ts', 'f142e0c25bb18ed7ec93c850c3c057a7d2b33879'],
  nativeStorage: ['mobile/src/data/nativeStorage.ts', 'b20e3cf67b6e194426df0ebd08e79866c7f53a07'],
  previousWork: ['mobile/src/data/previousWork.ts', '927b7d9d30aac99aa6fd4fdb849259e2d127d194'],
} as const

/** The released files whose fixture is no longer an exact copy. Needs no git history, so it also runs in a shallow clone. */
export function changedFixtures() {
  return Object.entries(released).flatMap(([name, [path, blob]]) => {
    const bytes = readFileSync(fixture(name))
    return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex') === blob ? [] : [path]
  })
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
