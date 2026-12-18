// The 2.0 editor's save path, end to end in Node: the real useDrawSession hook (effects and autosave timer
// included), the real drawing library and Previous Work queue, and the real record files over an in-memory disk
// that can pause, fail or "crash" at any file operation. Each case reorders or interrupts a save and then checks
// what a relaunch would read from disk, not only what the hook reported.
import assert from 'node:assert/strict'

import * as practiceOperations from '../mobile/practiceOperations'
import type { PracticeStroke, SavedPracticeSession } from '../mobile/practiceStorageModel'
import { createDrawingRecords, drawingRecordFileName } from '../mobile/src/data/drawingRecords'
import * as drawingSession from '../mobile/src/data/drawingSession'
import * as practiceImageCleanup from '../mobile/src/data/practiceImageCleanup'
import { createPreviousWorkStorage } from '../mobile/src/data/previousWork'
import { createFakeTimers, createHookRuntime, loadHookModule } from './paper-hook-harness'

type DrawingLibrary = typeof import('../mobile/src/data/drawingLibrary')
type Op = 'list' | 'exists' | 'read' | 'write' | 'move' | 'remove'

class Crash extends Error {}

const settle = async (count = 12) => { for (let i = 0; i < count; i += 1) await new Promise<void>((resolve) => setImmediate(resolve)) }
function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}

/** A drawing folder kept in memory. `before` runs ahead of every operation and may pause or throw. */
function createDisk() {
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
    async read(name: string) { await step('read', name); return files.get(name) ?? null },
    async write(name: string, value: string) { await step('write', name); files.set(name, value) },
    async move(from: string, to: string) {
      await step('move', `${from}>${to}`)
      const value = files.get(from)
      if (value === undefined) throw new Error(`No file ${from}`)
      files.set(to, value)
      files.delete(from)
    },
    async remove(name: string) { await step('remove', name); files.delete(name) },
  }
  return { disk, io }
}

const asyncStorage = () => {
  const rows = new Map<string, string>()
  return {
    getAllKeys: async () => [...rows.keys()],
    getItem: async (key: string) => rows.get(key) ?? null,
    setItem: async (key: string, value: string) => { rows.set(key, value) },
    removeItem: async (key: string) => { rows.delete(key) },
  }
}

/** The real drawingLibrary module over one disk. Opening it again models a relaunch on the same files. */
function openLibrary(io: ReturnType<typeof createDisk>['io'], rows = asyncStorage()) {
  const storage = createPreviousWorkStorage(rows, createDrawingRecords(io))
  const library = loadHookModule<DrawingLibrary>('mobile/src/data/drawingLibrary.ts', {
    'expo-router': { useFocusEffect: () => undefined },
    react: { useCallback: (callback: unknown) => callback, useState: () => [undefined, () => undefined] },
    'react-native': { useWindowDimensions: () => ({ width: 390, height: 844 }) },
    './drawingImageFiles': { cleanupDrawingImagesInQueue: async () => undefined, cleanupOrphanedDrawingImages: async () => undefined },
    './nativeStorage': { previousWorkStorage: storage },
    './drawingSession': drawingSession,
    './practiceImageCleanup': practiceImageCleanup,
  })
  return { library, storage }
}

function mountEditor(library: DrawingLibrary, initial: SavedPracticeSession, wasSaved: boolean) {
  const timers = createFakeTimers()
  const runtime = createHookRuntime()
  const { useDrawSession } = loadHookModule<typeof import('../mobile/src/features/draw/useDrawSession')>(
    'mobile/src/features/draw/useDrawSession.ts',
    { react: runtime.React, '../../../practiceOperations': practiceOperations, '../../data/drawingLibrary': library },
    { setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout },
  )
  const render = () => runtime.render(useDrawSession, initial, wasSaved)
  let view = render()
  return {
    timers,
    get view() { return view },
    /** Re-render after state changes so effects (the autosave timer) run as they would on device. */
    render() { view = render(); return view },
    stroke(label: string) { view.change((value) => ({ ...value, strokes: [...value.strokes, ink(label)] })); return this.render() },
    unmount: () => runtime.unmount(),
  }
}

const ink = (label: string): PracticeStroke => ({ path: `M 0 0 L ${label.length} 1`, color: '#18243A', width: 9, opacity: 1, mode: 'draw', dasharray: [label.length] })
const strokesOf = (session: SavedPracticeSession | null | undefined) => session?.strokes.map((stroke) => stroke.dasharray?.[0]) ?? null
const blank = () => drawingSession.newDrawing({ kind: 'drawing', drawingId: 'cat', drawingName: 'Cat', drawingTheme: 'Animals' })

async function relaunchRead(io: ReturnType<typeof createDisk>['io'], id: string) {
  const { storage } = openLibrary(io)
  const all = await storage.loadPreviousWorkSessions()
  return all.find((session) => session.sessionId === id) ?? null
}

const passed: string[] = []
const failed: string[] = []
async function check(name: string, run: () => Promise<void>) {
  try {
    await run()
    passed.push(name)
  } catch (error) {
    failed.push(`${name}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

// A save that finished writing the revision it was asked for is a saved drawing, even when an edit arrived while
// it was writing and no newer write has started yet. Reporting false here showed "Could not save" on Done or
// Back although the drawing was on disk.
await check('a committed target reports saved even after a later edit', async () => {
  const { disk, io } = createDisk()
  const { library } = openLibrary(io)
  const first = blank()
  const editor = mountEditor(library, first, false)
  const gate = deferred()
  disk.before = async (op) => { if (op === 'write') await gate.promise }
  editor.stroke('a')
  const leaving = editor.view.save()
  await settle()
  editor.view.change((value) => ({ ...value, guideOpacity: 0.5 })) // no render: autosave hasn't started for it
  gate.resolve()
  disk.before = async () => undefined
  assert.equal(await leaving, true, 'the requested revision reached disk')
  assert.deepEqual(strokesOf(await relaunchRead(io, first.sessionId)), [1])
  const after = editor.render()
  assert.equal(after.dirty, true, 'the older completion leaves the newer edit unsaved')
  assert.equal(after.saveFailed, false)
  editor.timers.advance(120)
  await settle()
  assert.equal(editor.render().dirty, false, 'autosave then commits the newer edit')
  assert.equal((await relaunchRead(io, first.sessionId))?.guideOpacity, 0.5)
  editor.unmount()
})

// Strokes keep arriving while an autosave writes. Leave or Done saves the latest stroke, the older write can't
// replace it, and only the matching commit is announced.
await check('rapid edits during a slow autosave end with the newest strokes on disk', async () => {
  const { disk, io } = createDisk()
  const { library } = openLibrary(io)
  const first = blank()
  const editor = mountEditor(library, first, false)
  const gate = deferred()
  let writes = 0
  disk.before = async (op) => { if (op === 'write' && ++writes === 1) await gate.promise }
  editor.stroke('a')
  editor.timers.advance(120) // autosave of [a] starts and pauses on disk
  await settle()
  editor.stroke('bb')
  editor.stroke('ccc')
  editor.timers.advance(400) // coalesced: no second autosave while the first is pending
  let announced = false
  const done = editor.view.save().then((saved) => { announced = saved; return saved })
  await settle()
  assert.equal(announced, false, 'Done waits while the latest stroke is not on disk')
  gate.resolve()
  assert.equal(await done, true)
  assert.deepEqual(strokesOf(await relaunchRead(io, first.sessionId)), [1, 2, 3])
  editor.timers.advance(1000)
  await settle()
  assert.deepEqual(strokesOf(await relaunchRead(io, first.sessionId)), [1, 2, 3], 'no late write replaces the newest strokes')
  assert.equal(editor.render().dirty, false)
  editor.unmount()
})

// Repeated Done (or Back right after Done) for one revision writes it once and both callers agree.
await check('repeated Done for one revision writes once', async () => {
  const { disk, io } = createDisk()
  const { library } = openLibrary(io)
  const first = blank()
  const editor = mountEditor(library, first, false)
  editor.stroke('a')
  editor.view.change((value) => ({ ...value, finishedAt: '2026-12-18T00:00:00.000Z' }))
  const pendingWrites = () => disk.log.filter((entry) => entry.startsWith('write ') && entry.endsWith('.pending')).length
  const results = await Promise.all([editor.view.save(), editor.view.save(), editor.view.save()])
  assert.deepEqual(results, [true, true, true])
  assert.equal(pendingWrites(), 1)
  assert.equal(await editor.view.save(), true, 'an unchanged drawing needs no write')
  assert.equal(pendingWrites(), 1)
  editor.unmount()
})

// A failed write keeps the marks on screen, says so, and one Retry saves them without another edit.
await check('a failed save keeps the marks and one retry commits them', async () => {
  const { disk, io } = createDisk()
  const { library } = openLibrary(io)
  const first = blank()
  const editor = mountEditor(library, first, false)
  editor.stroke('a')
  assert.equal(await editor.view.save(), true)
  disk.before = async (op, name) => { if (op === 'move' && name.startsWith(drawingRecordFileName(first.sessionId) + '.pending')) throw new Error('Disk full') }
  editor.stroke('bb')
  assert.equal(await editor.view.save(), false)
  let view = editor.render()
  assert.equal(view.saveFailed, true, 'failure is shown')
  assert.equal(view.dirty, true)
  assert.deepEqual(strokesOf(view.session), [1, 2], 'current marks stay on screen')
  assert.deepEqual(strokesOf(await relaunchRead(io, first.sessionId)), [1], 'the last committed drawing is still readable')
  disk.before = async () => undefined
  assert.equal(await editor.view.retry(), true, 'one Retry saves the same marks')
  view = editor.render()
  assert.equal(view.saveFailed, false)
  assert.equal(view.dirty, false)
  assert.deepEqual(strokesOf(await relaunchRead(io, first.sessionId)), [1, 2])
  editor.unmount()
})

// The latest revision's failure isn't hidden by an older success, and an older failure can't flag newer work.
await check('older completions never decide the newer revision', async () => {
  for (const order of ['old fails, new succeeds', 'old succeeds, new fails'] as const) {
    const { disk, io } = createDisk()
    const { library } = openLibrary(io)
    const first = blank()
    const editor = mountEditor(library, first, false)
    const gate = deferred()
    let writes = 0
    disk.before = async (op) => {
      if (op !== 'write') return
      writes += 1
      if (writes === 1) {
        await gate.promise
        if (order === 'old fails, new succeeds') throw new Error('Write failed')
      } else if (order === 'old succeeds, new fails') throw new Error('Write failed')
    }
    editor.stroke('a')
    editor.timers.advance(120)
    await settle()
    editor.stroke('bb')
    const latest = editor.view.save()
    gate.resolve()
    const saved = await latest
    const view = editor.render()
    if (order === 'old fails, new succeeds') {
      assert.equal(saved, true, order)
      assert.equal(view.saveFailed, false, order)
      assert.equal(view.dirty, false, order)
      assert.deepEqual(strokesOf(await relaunchRead(io, first.sessionId)), [1, 2], order)
    } else {
      assert.equal(saved, false, `${order}: never announce the unsaved stroke`)
      assert.equal(view.saveFailed, true, order)
      assert.equal(view.dirty, true, `${order}: the older success can't clear the newer dirty flag`)
      assert.deepEqual(strokesOf(await relaunchRead(io, first.sessionId)), [1], order)
      disk.before = async () => undefined
      assert.equal(await editor.view.retry(), true, order)
      assert.deepEqual(strokesOf(await relaunchRead(io, first.sessionId)), [1, 2], order)
    }
    editor.unmount()
  }
})

// Background, then inactive: two flushes of one revision share the write.
await check('backgrounding twice shares one write', async () => {
  const { disk, io } = createDisk()
  const { library } = openLibrary(io)
  const first = blank()
  const editor = mountEditor(library, first, false)
  editor.stroke('a')
  const [inactive, background] = await Promise.all([editor.view.save(), editor.view.save()])
  assert.equal(inactive && background, true)
  assert.equal(disk.log.filter((entry) => entry.startsWith('write ')).length, 1)
  editor.unmount()
})

// A process stop between any two file operations reopens the last committed drawing, never nothing, never a mix.
await check('an interrupted write reopens the last committed drawing', async () => {
  const first = blank()
  let stops = 0
  for (let stopAt = 1; ; stopAt += 1) {
    const { disk, io } = createDisk()
    const { library } = openLibrary(io)
    const editor = mountEditor(library, first, false)
    editor.stroke('a')
    assert.equal(await editor.view.save(), true)
    disk.log.length = 0
    let crashed = false
    disk.before = async () => { if (disk.log.length === stopAt) { crashed = true; throw new Crash('Process stopped') } }
    editor.stroke('bb')
    const saved = await editor.view.save()
    editor.unmount()
    if (!crashed) { assert.equal(saved, true); break }
    stops += 1
    disk.before = async () => undefined
    const reopened = await relaunchRead(io, first.sessionId)
    const strokes = strokesOf(reopened)
    assert.ok(strokes, `stop at step ${stopAt}: the drawing still opens`)
    if (saved) assert.deepEqual(strokes, [1, 2], `stop at step ${stopAt}: a reported save is on disk`)
    else assert.ok(JSON.stringify(strokes) === '[1]' || JSON.stringify(strokes) === '[1,2]', `stop at step ${stopAt}: ${JSON.stringify(strokes)}`)
    const { storage } = openLibrary(io)
    await storage.loadPreviousWorkSessions()
    assert.ok(![...disk.files.keys()].some((name) => name.endsWith('.pending')), `stop at step ${stopAt}: no staging file survives the next launch`)
  }
  assert.ok(stops >= 5, 'every file operation of the save was interrupted once')
})

// Delete wins over any save that was already waiting: neither Clear nor the gallery's Delete can be undone by a
// write that finishes late.
await check('a delayed save after deletion cannot bring the drawing back', async () => {
  for (const route of ['clear in editor', 'delete after leaving'] as const) {
    const { disk, io } = createDisk()
    const { library } = openLibrary(io)
    const first = blank()
    const editor = mountEditor(library, first, false)
    editor.stroke('a')
    assert.equal(await editor.view.save(), true)
    const gate = deferred()
    disk.before = async (op) => { if (op === 'write') await gate.promise }
    editor.stroke('bb')
    editor.timers.advance(120) // the autosave's write pauses on disk
    await settle()
    let removed: Promise<boolean>
    if (route === 'clear in editor') {
      removed = editor.view.clear()
      // A save asked for during Clear cannot reserve the old strokes.
      assert.equal(await editor.view.save(), false)
    } else {
      const leaving = editor.view.save()
      removed = leaving.then(() => library.deleteDrawing(first.sessionId))
    }
    gate.resolve()
    disk.before = async () => undefined
    assert.equal(await removed, true, route)
    editor.timers.advance(1000)
    await settle()
    assert.equal(await relaunchRead(io, first.sessionId), null, `${route}: the drawing stays deleted`)
    if (route === 'clear in editor') {
      assert.deepEqual(strokesOf(editor.render().session), [], 'Clear leaves a blank canvas')
      assert.equal(await editor.view.save(), true)
      assert.equal(await relaunchRead(io, first.sessionId), null, `${route}: the blank canvas doesn't recreate it`)
    }
    editor.unmount()
  }
})

if (failed.length) {
  console.error(`Native draw save: ${failed.length} failed\n- ${failed.join('\n- ')}`)
  process.exit(1)
}
console.log(`Native draw save: ${passed.length} cases passed (real hook, library, queue and record files; no device render)\n- ${passed.join('\n- ')}`)
