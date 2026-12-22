// Shared fixtures for the native draw save checks: an in-memory drawing folder that can pause, fail or "crash" at
// any file operation, the real drawing library and Previous Work queue over it, and the real useDrawSession hook
// with fake timers. Each focused check file registers its cases with `check`; native-draw-save-check.ts runs them all.
import assert from 'node:assert/strict'

import * as practiceOperations from '../mobile/practiceOperations'
import type { PracticeStroke, SavedPracticeSession } from '../mobile/practiceStorageModel'
import { createDrawingRecords } from '../mobile/src/data/drawingRecords'
import * as drawingSession from '../mobile/src/data/drawingSession'
import * as lessonAttempts from '../mobile/src/data/lessonAttempts'
import * as practiceImageCleanup from '../mobile/src/data/practiceImageCleanup'
import * as previousWork from '../mobile/src/data/previousWork'
import { createPreviousWorkStorage } from '../mobile/src/data/previousWork'
import * as storageKeys from '../mobile/src/data/storageKeys'
import type { CanvasHandle } from '../mobile/src/features/draw/DrawingCanvas'
import * as drawingHistory from '../mobile/src/features/draw/drawingHistory'
import * as lessonPractice from '../mobile/src/features/learn/lessonPractice'
import { moveFile, statOf } from './file-times'
import { createFakeTimers, createHookRuntime, loadHookModule } from './paper-hook-harness'

export type DrawingLibrary = typeof import('../mobile/src/data/drawingLibrary')
export type Op = 'list' | 'exists' | 'read' | 'write' | 'move' | 'remove'

export class Crash extends Error {}

export const settle = async (count = 12) => { for (let i = 0; i < count; i += 1) await new Promise<void>((resolve) => setImmediate(resolve)) }
export function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}

/** A drawing folder kept in memory. `before` runs ahead of every operation and may pause or throw. */
export function createDisk() {
  const files = new Map<string, string>()
  const log: string[] = []
  const disk = {
    files,
    log,
    before: (async () => undefined) as (op: Op, name: string) => Promise<void>,
  }
  const step = async (op: Op, name: string) => { log.push(`${op} ${name}`); await disk.before(op, name) }
  const io = {
    async list() { await step('list', ''); return [...files.keys()] },
    async exists(name: string) { await step('exists', name); return files.has(name) },
    stat: async (name: string) => statOf(files, name),
    async read(name: string) { await step('read', name); return files.get(name) ?? null },
    async write(name: string, value: string) { await step('write', name); files.set(name, value) },
    async move(from: string, to: string) {
      await step('move', `${from}>${to}`)
      const value = files.get(from)
      if (value === undefined) throw new Error(`No file ${from}`)
      moveFile(files, from, to)
    },
    async remove(name: string) { await step('remove', name); files.delete(name) },
  }
  return { disk, io }
}

export const asyncStorage = () => {
  const rows = new Map<string, string>()
  return {
    getAllKeys: async () => [...rows.keys()],
    getItem: async (key: string) => rows.get(key) ?? null,
    setItem: async (key: string, value: string) => { rows.set(key, value) },
    removeItem: async (key: string) => { rows.delete(key) },
  }
}

/** The real drawingLibrary module over one disk. Opening it again models a relaunch on the same files. */
export function openLibrary(io: ReturnType<typeof createDisk>['io'], rows = asyncStorage()) {
  const storage = createPreviousWorkStorage(rows, createDrawingRecords(io))
  const library = loadHookModule<DrawingLibrary>('mobile/src/data/drawingLibrary.ts', {
    'expo-router': { useFocusEffect: () => undefined },
    react: { useCallback: (callback: unknown) => callback, useState: () => [undefined, () => undefined] },
    'react-native': { useWindowDimensions: () => ({ width: 390, height: 844 }) },
    './drawingImageFiles': { cleanupDrawingImagesInQueue: async () => undefined, cleanupOrphanedDrawingImages: async () => undefined },
    './nativeStorage': { previousWorkStorage: storage },
    './photoSanitizer': { migrateStoredPhotoMetadata: async () => ({ migrated: 0, skipped: 0, failed: 0, aborted: false }) },
    './drawingSession': drawingSession,
    './previousWork': previousWork,
    './practiceImageCleanup': practiceImageCleanup,
    '../features/learn/lessonPractice': lessonPractice,
    '../features/learn/lessonStorage': loadLessonStorage(rows, storage),
  })
  return { library, storage, rows }
}

/** A canvas with nothing in progress, for cases about storage rather than touches. */
export const stillCanvas = (): { current: CanvasHandle } => ({
  current: { fit() {}, turn() {}, release() {}, flush: async () => undefined, hold: async () => undefined },
})

export function mountEditor(library: DrawingLibrary, initial: SavedPracticeSession, wasSaved: boolean, canvas: { current: CanvasHandle | null } = stillCanvas()) {
  const timers = createFakeTimers()
  const runtime = createHookRuntime()
  const { useDrawSession } = loadHookModule<typeof import('../mobile/src/features/draw/useDrawSession')>(
    'mobile/src/features/draw/useDrawSession.ts',
    { react: runtime.React, '../../../practiceOperations': practiceOperations, '../../data/drawingLibrary': library, './drawingHistory': drawingHistory },
    { setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout },
  )
  const done = { current: null as string | null }
  const render = () => runtime.render(useDrawSession, initial, wasSaved, canvas, done)
  let view = render()
  return {
    timers, done,
    get view() { return view },
    /** Re-render after state changes so effects (the autosave timer) run as they would on device. */
    render() { view = render(); return view },
    stroke(label: string) { view.change((value) => ({ ...value, strokes: [...value.strokes, ink(label)] })); return this.render() },
    unmount: () => runtime.unmount(),
  }
}

export const ink = (label: string): PracticeStroke => ({ path: `M 0 0 L ${label.length} 1`, color: '#18243A', width: 9, opacity: 1, mode: 'draw', dasharray: [label.length] })
export const strokesOf = (session: SavedPracticeSession | null | undefined) => session?.strokes.map((stroke) => stroke.dasharray?.[0]) ?? null
export const blank = () => drawingSession.newDrawing({ kind: 'drawing', drawingId: 'cat', drawingName: 'Cat', drawingTheme: 'Animals' })

export async function relaunchRead(io: ReturnType<typeof createDisk>['io'], id: string) {
  const { storage } = openLibrary(io)
  const all = await storage.loadPreviousWorkSessions()
  return all.find((session) => session.sessionId === id) ?? null
}

export const passed: string[] = []
export const failed: string[] = []
export async function check(name: string, run: () => Promise<void>) {
  try {
    await run()
    passed.push(name)
  } catch (error) {
    failed.push(`${name}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/** A different drawing under the same ID, as a restore or a second editor would commit it. Same updatedAt on purpose. */
export const replacement = (session: SavedPracticeSession) => ({ ...session, strokes: [ink('zzzz')], title: 'Restored' })

export async function savedDrawing(library: DrawingLibrary, initial = blank()) {
  const seed = mountEditor(library, initial, false)
  seed.stroke('a')
  assert.equal(await seed.view.save(), 'saved')
  seed.unmount()
  return (await library.readDrawing(initial.sessionId))!
}

/** The real lessonStorage over the same queue and AsyncStorage rows, as LessonScreen uses it. */
export function loadLessonStorage(rows: ReturnType<typeof asyncStorage>, storage: ReturnType<typeof createPreviousWorkStorage>) {
  return loadHookModule<typeof import('../mobile/src/features/learn/lessonStorage')>('mobile/src/features/learn/lessonStorage.ts', {
    '@react-native-async-storage/async-storage': { __esModule: true, default: rows },
    '../../../practiceOperations': practiceOperations,
    '../../data/lessonAttempts': lessonAttempts,
    '../../data/nativeStorage': { previousWorkStorage: storage, queueDrawingPreferencesOperation: practiceOperations.createOperationQueue(), readLocalSetting: rows.getItem,
      readLocalSettingInQueue: rows.getItem, queueSettingsOperation: storage.queuePreviousWorkWrite,
      writeLocalSettingInQueue: (key: string, value: string, isCurrent = () => true) => practiceOperations.writeIfCurrent(isCurrent, () => rows.setItem(key, value)) },
    '../../data/previousWork': previousWork,
    '../../data/storageKeys': storageKeys,
    './lessonPractice': lessonPractice,
  })
}
