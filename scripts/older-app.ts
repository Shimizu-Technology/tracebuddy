// The storage code of the released app (main at c414810, before the library journal) over a device's files, for checking a
// rollback. fixtures/app-c414810 holds that commit's files unchanged. What they import is the current module where the part
// they use hasn't changed since.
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

export function olderApp(device: Parameters<typeof nativeEnv>[0]) {
  const env = nativeEnv(device)
  const load = <T>(name: string, modules: Record<string, unknown>) => loadHookModule<T>(`scripts/fixtures/app-c414810/${name}.ts.txt`, modules)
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
