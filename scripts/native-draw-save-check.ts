// The 2.0 editor's save path, end to end in Node: the real useDrawSession hook (effects and autosave timer
// included), the real DrawingCanvas gesture callbacks where touches matter, the real drawing library and Previous
// Work queue, and the real record files over an in-memory disk that can pause, fail or "crash" at any file
// operation. Each case reorders or interrupts a save and then checks what a relaunch would read from disk, not only
// what the hook reported. The lesson player uses the same hook, so these cases cover its saves too.
import assert from 'node:assert/strict'

import * as practiceOperations from '../mobile/practiceOperations'
import type { PracticeStroke, SavedPracticeSession } from '../mobile/practiceStorageModel'
import { createDrawingRecords, drawingRecordFileName } from '../mobile/src/data/drawingRecords'
import * as drawingSession from '../mobile/src/data/drawingSession'
import { parseLearningProgress } from '../mobile/src/data/localSettings'
import * as practiceImageCleanup from '../mobile/src/data/practiceImageCleanup'
import * as previousWork from '../mobile/src/data/previousWork'
import { createPreviousWorkStorage } from '../mobile/src/data/previousWork'
import * as storageKeys from '../mobile/src/data/storageKeys'
import type { CanvasHandle } from '../mobile/src/features/draw/DrawingCanvas'
import * as lessonPractice from '../mobile/src/features/learn/lessonPractice'
import type { DrawingLesson } from '../../shared/lessons/drawingLessons'
import { mountCanvas } from './native-canvas-harness'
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
    './previousWork': previousWork,
    './practiceImageCleanup': practiceImageCleanup,
  })
  return { library, storage, rows }
}

/** A canvas with nothing in progress, for cases about storage rather than touches. */
const stillCanvas = (): { current: CanvasHandle } => ({
  current: { fit() {}, turn() {}, release() {}, flush: async () => undefined, hold: async () => undefined },
})

function mountEditor(library: DrawingLibrary, initial: SavedPracticeSession, wasSaved: boolean, canvas: { current: CanvasHandle | null } = stillCanvas()) {
  const timers = createFakeTimers()
  const runtime = createHookRuntime()
  const { useDrawSession } = loadHookModule<typeof import('../mobile/src/features/draw/useDrawSession')>(
    'mobile/src/features/draw/useDrawSession.ts',
    { react: runtime.React, '../../../practiceOperations': practiceOperations, '../../data/drawingLibrary': library },
    { setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout },
  )
  const render = () => runtime.render(useDrawSession, initial, wasSaved, canvas)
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
  assert.equal(await leaving, 'saved', 'the requested revision reached disk')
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
  const done = editor.view.save().then((outcome) => { announced = true; return outcome })
  await settle()
  assert.equal(announced, false, 'Done waits while the latest stroke is not on disk')
  gate.resolve()
  assert.equal(await done, 'saved')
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
  assert.deepEqual(results, ['saved', 'saved', 'saved'])
  assert.equal(pendingWrites(), 1)
  assert.equal(await editor.view.save(), 'saved', 'an unchanged drawing needs no write')
  assert.equal(pendingWrites(), 1)
  editor.unmount()
})

// A failed write keeps the marks on screen, says so, and one Save again commits them without another edit.
await check('a failed save keeps the marks and one Save again commits them', async () => {
  const { disk, io } = createDisk()
  const { library } = openLibrary(io)
  const first = blank()
  const editor = mountEditor(library, first, false)
  editor.stroke('a')
  assert.equal(await editor.view.save(), 'saved')
  disk.before = async (op, name) => { if (op === 'move' && name.startsWith(drawingRecordFileName(first.sessionId) + '.pending')) throw new Error('Disk full') }
  editor.stroke('bb')
  assert.equal(await editor.view.save(), 'failed')
  let view = editor.render()
  assert.equal(view.saveFailed, true, 'failure is shown')
  assert.equal(view.dirty, true)
  assert.deepEqual(strokesOf(view.session), [1, 2], 'current marks stay on screen')
  assert.deepEqual(strokesOf(await relaunchRead(io, first.sessionId)), [1], 'the last committed drawing is still readable')
  assert.equal(await editor.view.saveLatest(), 'failed', 'Save again while the disk still fails says so')
  editor.view.release()
  disk.before = async () => undefined
  assert.equal(await editor.view.saveLatest(), 'saved', 'one Save again saves the same marks')
  editor.view.release()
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
    const outcome = await latest
    const view = editor.render()
    if (order === 'old fails, new succeeds') {
      assert.equal(outcome, 'saved', order)
      assert.equal(view.saveFailed, false, order)
      assert.equal(view.dirty, false, order)
      assert.deepEqual(strokesOf(await relaunchRead(io, first.sessionId)), [1, 2], order)
    } else {
      assert.equal(outcome, 'failed', `${order}: never announce the unsaved stroke`)
      assert.equal(view.saveFailed, true, order)
      assert.equal(view.dirty, true, `${order}: the older success can't clear the newer dirty flag`)
      assert.deepEqual(strokesOf(await relaunchRead(io, first.sessionId)), [1], order)
      disk.before = async () => undefined
      assert.equal(await editor.view.saveLatest(), 'saved', order)
      editor.view.release()
      assert.deepEqual(strokesOf(await relaunchRead(io, first.sessionId)), [1, 2], order)
    }
    editor.unmount()
  }
})

// Background, then inactive: two flushes of one revision share the write, and drawing stays open.
await check('backgrounding twice shares one write and never holds the canvas', async () => {
  const { disk, io } = createDisk()
  const { library } = openLibrary(io)
  const first = blank()
  const canvas = stillCanvas()
  const calls: string[] = []
  canvas.current = { ...canvas.current, flush: async () => { calls.push('flush') }, hold: async () => { calls.push('hold') } }
  const editor = mountEditor(library, first, false, canvas)
  editor.stroke('a')
  const outcomes = await Promise.all([editor.view.saveInBackground(), editor.view.saveInBackground()])
  assert.deepEqual(outcomes, ['saved', 'saved'])
  assert.equal(disk.log.filter((entry) => entry.startsWith('write ')).length, 1)
  assert.deepEqual(calls, ['flush', 'flush'], 'a background save finishes the stroke but leaves drawing on')
  editor.stroke('bb')
  assert.deepEqual(strokesOf(editor.render().session), [1, 2], 'the next stroke is taken')
  editor.unmount()
})

// Done, Back and Save again close the gap between the button and the save. The real canvas recognizer refuses a
// first touch or a fill tap that lands after the press (React's disabled prop arrives later), the stroke already
// under the finger is kept, a control tapped in the gap can't change the drawing, and the save waits for the newest
// revision even when an older autosave is still writing.
await check('Done holds the recognizer: the stroke in progress is saved, later touches and fills are refused', async () => {
  for (const tool of ['marker', 'fill'] as const) {
    const { disk, io } = createDisk()
    const { library } = openLibrary(io)
    const first = { ...blank(), brushToolId: tool }
    const handle: { current: CanvasHandle | null } = { current: null }
    let addStroke: (stroke: PracticeStroke) => void = () => undefined
    const pen = mountCanvas(first, { fill: tool === 'fill', onStroke: (stroke) => addStroke(stroke) })
    handle.current = pen.handle
    const editor = mountEditor(library, first, false, handle)
    // The canvas's onStroke reaches the editor's change(), as DrawScreen's addStroke does.
    addStroke = (stroke) => editor.view.change((value) => ({ ...value, strokes: [...value.strokes, stroke] }))
    await settle() // Fill prepares its guide.
    const gate = deferred()
    let writes = 0
    disk.before = async (op) => { if (op === 'write' && ++writes === 1) await gate.promise }
    if (tool === 'fill') {
      pen.down({ id: 1, x: 40, y: 40 })
      pen.up({ id: 1, x: 40, y: 40 })
    } else pen.draw(1)
    await settle()
    editor.render()
    editor.timers.advance(120) // An autosave of the first mark starts and pauses on disk.
    await settle()
    if (tool === 'marker') {
      pen.down({ id: 2, x: 10, y: 10 })
      pen.move({ id: 2, x: 90, y: 90 }) // Still under the finger when Done is pressed.
    }
    const done = editor.view.saveLatest((value) => ({ ...value, finishedAt: '2026-12-18T00:00:00.000Z' }))
    if (tool === 'marker') pen.up({ id: 2, x: 90, y: 90 })
    pen.down({ id: 3, x: 150, y: 150 }) // A first touch after the press, before the gesture is disabled.
    pen.move({ id: 3, x: 200, y: 220 })
    pen.up({ id: 3, x: 200, y: 220 })
    await settle()
    editor.view.change((value) => ({ ...value, markerWidth: 30 })) // A tool tapped in the same gap.
    gate.resolve()
    assert.equal(await done, 'saved', tool)
    const expected = tool === 'fill' ? 1 : 2
    const saved = await relaunchRead(io, first.sessionId)
    assert.equal(saved?.strokes.length, expected, `${tool}: the accepted mark${tool === 'fill' ? '' : ' and the stroke under the finger'} only`)
    assert.equal(saved?.finishedAt, '2026-12-18T00:00:00.000Z', `${tool}: Done's own change is in the same save`)
    assert.equal(saved?.markerWidth, first.markerWidth, `${tool}: a control tapped after Done changes nothing`)
    assert.equal(editor.render().session.markerWidth, first.markerWidth, `${tool}: not even on screen, where Done would leave it unsaved`)
    assert.equal(editor.render().dirty, false, `${tool}: nothing is left to save after Done`)
    assert.equal(pen.strokes.length, expected, `${tool}: the recognizer refused the late touch`)
    editor.view.release()
    if (tool === 'fill') {
      pen.down({ id: 4, x: 60, y: 60 })
      pen.up({ id: 4, x: 60, y: 60 })
    } else pen.draw(4)
    await settle()
    assert.equal(strokesOf(editor.render().session)?.length, expected + 1, `${tool}: after release the canvas takes marks again`)
    editor.unmount()
  }
})

// Returning from Done reads the stamp the Done sheet saved. Back (or any save) right then waits for that read, so
// it can't write the old stamp over it, and a read that fails fails the save instead of reporting stale success.
await check('a stamp read on return from Done is never overwritten by Back', async () => {
  const { disk, io } = createDisk()
  const { library, storage } = openLibrary(io)
  const first = blank()
  const editor = mountEditor(library, first, false)
  editor.stroke('a')
  assert.equal(await editor.view.saveLatest(), 'saved') // Done
  editor.view.release()
  await storage.savePreviousWorkSession({ ...editor.view.session, stamp: 'star' }, () => true) // the Done sheet
  void editor.view.refreshStamp(first.sessionId) // focus on return, not awaited
  editor.stroke('bb')
  assert.equal(await editor.view.saveLatest(), 'saved') // Back at once
  editor.view.release()
  let saved = await relaunchRead(io, first.sessionId)
  assert.equal(saved?.stamp, 'star', 'the Done stamp survives Back')
  assert.deepEqual(strokesOf(saved), [1, 2], 'and so does the newest stroke')

  await storage.savePreviousWorkSession({ ...editor.render().session, stamp: 'heart' }, () => true)
  let failRead = true
  disk.before = async (op, name) => { if (failRead && op === 'read' && name === drawingRecordFileName(first.sessionId)) throw new Error('Read failed') }
  void editor.view.refreshStamp(first.sessionId)
  editor.stroke('ccc')
  assert.equal(await editor.view.saveLatest(), 'failed', 'an unknown stamp is not saved over')
  editor.view.release()
  assert.equal(editor.render().saveFailed, true, 'Save again is offered')
  failRead = false
  assert.equal((await relaunchRead(io, first.sessionId))?.stamp, 'heart', 'the failed save wrote nothing')
  assert.equal(await editor.view.saveLatest(), 'saved', 'Save again reads the stamp, then saves')
  editor.view.release()
  saved = await relaunchRead(io, first.sessionId)
  assert.equal(saved?.stamp, 'heart')
  assert.deepEqual(strokesOf(saved), [1, 2, 3])
  editor.unmount()
})

await check('retry clears a failed stamp read even when the drawing and stamp are unchanged', async () => {
  const { disk, io } = createDisk()
  const { library } = openLibrary(io)
  const first = blank()
  const editor = mountEditor(library, first, false)
  editor.stroke('a')
  assert.equal(await editor.view.saveLatest(), 'saved')
  editor.view.release()

  let writes = 0
  let failRead = true
  disk.before = async (op, name) => {
    if (op === 'write') writes++
    if (failRead && op === 'read' && name === drawingRecordFileName(first.sessionId)) throw new Error('Read failed')
  }
  // Keep drawing without picking a stamp, then immediately press Back.
  void editor.view.refreshStamp(first.sessionId)
  assert.equal(await editor.view.saveLatest(), 'failed')
  editor.view.release()
  assert.equal(editor.render().saveFailed, true)

  failRead = false
  assert.equal(await editor.view.saveLatest(), 'saved')
  editor.view.release()
  assert.equal(editor.render().saveFailed, false, 'a successful read removes Save again')
  assert.equal(writes, 0, 'the committed revision did not need another write')
  assert.deepEqual(strokesOf(await relaunchRead(io, first.sessionId)), [1])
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
    assert.equal(await editor.view.save(), 'saved')
    disk.log.length = 0
    let crashed = false
    disk.before = async () => { if (disk.log.length === stopAt) { crashed = true; throw new Crash('Process stopped') } }
    editor.stroke('bb')
    const saved = await editor.view.save() === 'saved'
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

// Clear in the editor wins over a save that was already waiting.
await check('a delayed save after Clear cannot bring the drawing back', async () => {
  const { disk, io } = createDisk()
  const { library } = openLibrary(io)
  const first = blank()
  const editor = mountEditor(library, first, false)
  editor.stroke('a')
  assert.equal(await editor.view.save(), 'saved')
  const gate = deferred()
  disk.before = async (op) => { if (op === 'write') await gate.promise }
  editor.stroke('bb')
  editor.timers.advance(120) // the autosave's write pauses on disk
  await settle()
  const removed = editor.view.clear()
  assert.equal(await editor.view.save(), 'failed', 'a save asked for during Clear cannot reserve the old strokes')
  gate.resolve()
  disk.before = async () => undefined
  assert.equal(await removed, 'cleared')
  editor.timers.advance(1000)
  await settle()
  assert.equal(await relaunchRead(io, first.sessionId), null, 'the drawing stays deleted')
  assert.deepEqual(strokesOf(editor.render().session), [], 'Clear leaves a blank canvas')
  assert.equal(await editor.view.save(), 'saved')
  assert.equal(await relaunchRead(io, first.sessionId), null, "the blank canvas doesn't recreate it")
  editor.unmount()
})

// The gallery's Delete revokes every editor that opened the drawing, at the library's write boundary. Whether a stale
// save reaches the queue before or after the delete, the drawing stays deleted, the editor learns it was deleted
// (so Back and Done leave instead of offering a retry forever), and nothing is kept on disk about the deletion.
await check('gallery Delete wins over a stale editor save in either order, and fresh edits still save', async () => {
  for (const order of ['save queued first', 'delete queued first'] as const) {
    const { disk, io } = createDisk()
    const { library } = openLibrary(io)
    const first = blank()
    const other = { ...blank(), title: 'Other' }
    const editor = mountEditor(library, first, false)
    const bystander = mountEditor(library, other, false)
    editor.stroke('a')
    bystander.stroke('a')
    assert.equal(await editor.view.save(), 'saved')
    assert.equal(await bystander.view.save(), 'saved')
    const filesBefore = disk.files.size
    editor.stroke('bb')
    const gate = deferred()
    disk.before = async (op) => { if (op === 'list' || op === 'read') await gate.promise }
    let stale: Promise<string>
    let removed: Promise<boolean>
    if (order === 'save queued first') {
      stale = editor.view.save()
      await settle()
      removed = library.deleteDrawing(first.sessionId)
    } else {
      removed = library.deleteDrawing(first.sessionId)
      await settle()
      stale = editor.view.save()
    }
    gate.resolve()
    disk.before = async () => undefined
    assert.equal(await removed, true, order)
    const outcome = await stale
    assert.equal(outcome, order === 'save queued first' ? 'saved' : 'deleted', `${order}: the stale save's own result`)
    editor.stroke('ccc')
    assert.equal(await editor.view.saveLatest(), 'deleted', `${order}: a later save is refused and says why`)
    editor.view.release()
    editor.timers.advance(1000)
    await settle()
    assert.equal(editor.render().saveFailed, false, `${order}: no retry for a drawing that is gone`)
    assert.equal(await relaunchRead(io, first.sessionId), null, `${order}: the drawing stays deleted`)
    assert.equal(disk.files.size, filesBefore - 1, `${order}: the delete leaves no record behind`)
    bystander.stroke('bb')
    assert.equal(await bystander.view.save(), 'saved', `${order}: another drawing's editor is untouched`)
    editor.unmount()
    bystander.unmount()

    // A lesson reuses its drawing ID. Opened again after the delete, it is a fresh editor and saves normally.
    const reopened = mountEditor(library, { ...first, strokes: [] }, false)
    reopened.stroke('a')
    assert.equal(await reopened.view.save(), 'saved', `${order}: a fresh edit with the same ID saves`)
    assert.deepEqual(strokesOf(await relaunchRead(io, first.sessionId)), [1])
    reopened.unmount()
  }
})

// A failed Start over is its own error: it never turns on save Retry, Retry never repeats it, and the marks it left
// on screen are still saved. Before, it flagged a save failure, and Save again then announced "Drawing saved" with
// nothing written.
await check('a failed Start over keeps the drawing and never becomes a save retry', async () => {
  const { io } = createDisk()
  const { library } = openLibrary(io)
  const first = blank()
  let deletes = 0
  const failingDelete: DrawingLibrary = { ...library, deleteLeasedDrawing: async () => { deletes += 1; throw new Error('Disk busy') } }
  const editor = mountEditor(failingDelete, first, false)
  editor.stroke('a')
  assert.equal(await editor.view.save(), 'saved')
  assert.equal(await editor.view.clear(), 'failed')
  await settle()
  assert.equal(editor.render().saveFailed, false, 'with everything saved, a failed Start over shows no save retry')
  editor.stroke('bb')
  assert.equal(await editor.view.clear(), 'failed')
  await settle()
  const view = editor.render()
  assert.equal(view.saveFailed, false, 'no save retry for a failed Start over')
  assert.deepEqual(strokesOf(view.session), [1, 2], 'the drawing is still here')
  assert.deepEqual(strokesOf(await relaunchRead(io, first.sessionId)), [1, 2], 'its marks are saved, not lost to the revoked autosave')
  assert.equal(await editor.view.saveLatest(), 'saved')
  editor.view.release()
  assert.equal(deletes, 2, 'saving never repeats the delete')
  editor.unmount()
})

// ── Second review of #134: every writer of an existing record goes through one lease check in the queue ──

/** A different drawing under the same ID, as a restore or a second editor would commit it. Same updatedAt on purpose. */
const replacement = (session: SavedPracticeSession) => ({ ...session, strokes: [ink('zzzz')], title: 'Restored' })

async function savedDrawing(library: DrawingLibrary, initial = blank()) {
  const seed = mountEditor(library, initial, false)
  seed.stroke('a')
  assert.equal(await seed.view.save(), 'saved')
  seed.unmount()
  return (await library.readDrawing(initial.sessionId))!
}

await check('an unreadable replacement stays untouched while the editor saves its marks as a copy', async () => {
  const { disk, io } = createDisk()
  const { library } = openLibrary(io)
  const base = await savedDrawing(library)
  const editor = mountEditor(library, base, true)
  const file = drawingRecordFileName(base.sessionId)
  const damaged = '{"strokes":['
  disk.files.set(file, damaged)
  editor.stroke('bb')
  assert.equal(await editor.view.save(), 'changed')
  assert.equal(await library.deleteLeasedDrawing(library.openDrawingLease(base.sessionId, base), () => true), 'changed')
  assert.equal(await editor.view.saveCopy(), 'saved')
  const copy = editor.render().session
  assert.notEqual(copy.sessionId, base.sessionId)
  const reopened = openLibrary(io)
  let unreadable = 0
  const gallery = await reopened.storage.loadPreviousWorkSessionsWithLegacyMigration(
    { width: 390, height: 844 }, () => true, () => { unreadable += 1 },
  )
  assert.equal(unreadable, 1)
  assert.deepEqual(gallery.map((drawing) => drawing.sessionId), [copy.sessionId])
  assert.deepEqual(strokesOf(gallery[0]), [1, 2])
  assert.equal(disk.files.get(file), damaged)
  editor.unmount()
})

// The editor holds a lease on the record it opened. A restore or another editor that commits first wins, even when
// both have the same edit time; the stale editor neither writes nor retries forever, and Save a copy keeps its marks.
await check('an editor opened before another commit never writes over it, and keeps its marks as a copy', async () => {
  for (const writer of ['restore', 'second editor'] as const) {
    const { disk, io } = createDisk()
    const { library, storage } = openLibrary(io)
    const base = await savedDrawing(library)
    const stale = mountEditor(library, base, true)
    if (writer === 'restore') {
      await storage.queuePreviousWorkWrite(() => storage.writeSessionInQueue(replacement(base)))
    } else {
      const other = mountEditor(library, base, true)
      other.view.change(() => replacement(base))
      assert.equal(await other.view.save(), 'saved', `${writer}: the first writer saves`)
      other.unmount()
    }
    const newer = await relaunchRead(io, base.sessionId)
    assert.equal(newer?.updatedAt === base.updatedAt || writer === 'second editor', true, `${writer}: the restore ties on time`)
    stale.stroke('bb')
    const writes = () => disk.log.filter((entry) => entry.startsWith('write ')).length
    const before = writes()
    assert.equal(await stale.view.save(), 'changed', `${writer}: the stale save is refused`)
    assert.equal(await stale.view.saveLatest(), 'changed', `${writer}: Save again does not retry over it`)
    stale.view.release()
    stale.timers.advance(1000)
    await settle()
    assert.equal(writes(), before, `${writer}: nothing was written`)
    let view = stale.render()
    assert.equal(view.changedElsewhere, true, `${writer}: the editor offers a copy`)
    assert.equal(view.saveFailed, false, `${writer}: not an endless Save again`)
    assert.deepEqual(strokesOf(view.session), [1, 2], `${writer}: the marks stay on screen`)
    assert.deepEqual(await relaunchRead(io, base.sessionId), newer, `${writer}: the newer drawing is untouched`)

    assert.equal(await stale.view.saveCopy(), 'saved', `${writer}: Save a copy`)
    stale.view.release()
    view = stale.render()
    assert.notEqual(view.session.sessionId, base.sessionId, `${writer}: the copy is a new drawing`)
    assert.equal(view.changedElsewhere, false)
    assert.deepEqual(strokesOf(await relaunchRead(io, view.session.sessionId)), [1, 2], `${writer}: the copy holds the marks`)
    stale.stroke('ccc')
    assert.equal(await stale.view.save(), 'saved', `${writer}: editing goes on in the copy`)
    assert.deepEqual(strokesOf(await relaunchRead(io, view.session.sessionId)), [1, 2, 3])
    assert.deepEqual(await relaunchRead(io, base.sessionId), newer, `${writer}: and never reaches the newer drawing`)
    stale.unmount()
  }
})

// The same editor's own writes are never mistaken for someone else's: a write interrupted after it reached disk
// (reported failed or never reported) is recognized on retry, so the retry saves instead of offering a copy.
await check("the editor's own interrupted writes still count as its own on retry", async () => {
  for (let stopAt = 1; stopAt <= 12; stopAt += 1) {
    const { disk, io } = createDisk()
    const { library } = openLibrary(io)
    const first = blank()
    const editor = mountEditor(library, first, false)
    editor.stroke('a')
    assert.equal(await editor.view.save(), 'saved')
    disk.log.length = 0
    let stopped = false
    disk.before = async () => { if (!stopped && disk.log.length === stopAt) { stopped = true; throw new Crash('Interrupted') } }
    editor.stroke('bb')
    const outcome = await editor.view.save()
    disk.before = async () => undefined
    if (outcome === 'failed') {
      assert.equal(editor.render().saveFailed, true, `stop ${stopAt}: Save again is offered`)
      assert.equal(await editor.view.saveLatest(), 'saved', `stop ${stopAt}: one retry saves`)
      editor.view.release()
    } else assert.equal(outcome, 'saved', `stop ${stopAt}`)
    assert.equal(editor.render().changedElsewhere, false, `stop ${stopAt}: never mistaken for another writer`)
    assert.deepEqual(strokesOf(await relaunchRead(io, first.sessionId)), [1, 2], `stop ${stopAt}`)
    editor.unmount()
  }
})

// Next, Done and Back on a drawing with nothing new to write still check the record: a deleted or replaced drawing
// is never reported saved, so a lesson can't record progress for it.
await check('a clean Next, Done or Back reports a deleted or replaced drawing, never saved', async () => {
  for (const change of ['deleted', 'changed'] as const) {
    const { io } = createDisk()
    const { library, storage } = openLibrary(io)
    const base = await savedDrawing(library)
    const editor = mountEditor(library, base, true)
    if (change === 'deleted') assert.equal(await library.deleteDrawing(base.sessionId), true)
    else await storage.queuePreviousWorkWrite(() => storage.writeSessionInQueue(replacement(base)))
    assert.equal(await editor.view.saveLatest(), change, change)
    editor.view.release()
    assert.equal(editor.render().saveFailed, false, `${change}: no Save again`)
    assert.equal(await editor.view.saveInBackground(), change, `${change}: backgrounding writes nothing either`)
    const after = await relaunchRead(io, base.sessionId)
    assert.deepEqual(after && strokesOf(after), change === 'deleted' ? null : [4], change)
    editor.unmount()
  }
})

// The Done sheet writes a stamp through its own lease on the record it read. Delete or another save ahead of it
// wins, a failed read writes nothing, and the editor takes back a stamp-only change but nothing else.
await check('a Done stamp lands only on the drawing the sheet read, and the editor takes it back', async () => {
  for (const ahead of ['nothing', 'delete', 'another save', 'failed read'] as const) {
    const { disk, io } = createDisk()
    const { library, storage } = openLibrary(io)
    const first = blank()
    const editor = mountEditor(library, first, false)
    editor.stroke('a')
    assert.equal(await editor.view.saveLatest(), 'saved') // Done
    editor.view.release()
    const read = (await library.readDrawing(first.sessionId))!
    const sheet = library.openDrawingLease(read.sessionId, read) // DoneSheet's lease on what it opened
    if (ahead === 'delete') assert.equal(await library.deleteDrawing(first.sessionId), true)
    if (ahead === 'another save') await storage.queuePreviousWorkWrite(() => storage.writeSessionInQueue(replacement(read)))
    if (ahead === 'failed read') disk.before = async (op, name) => { if (op === 'read' && name === drawingRecordFileName(first.sessionId)) throw new Error('Read failed') }
    const stamped = { ...read, stamp: 'star' as const, updatedAt: new Date(Date.parse(read.updatedAt) + 1000).toISOString() }
    const outcome = await library.saveDrawing(stamped, sheet).catch(() => 'failed')
    disk.before = async () => undefined
    const onDisk = await relaunchRead(io, first.sessionId)
    void editor.view.refreshStamp(first.sessionId) // Keep drawing
    editor.stroke('bb')
    const back = await editor.view.saveLatest()
    editor.view.release()
    const after = await relaunchRead(io, first.sessionId)
    if (ahead === 'nothing') {
      assert.equal(outcome, 'saved')
      assert.equal(back, 'saved', 'the stamp-only change is taken in, not treated as a conflict')
      assert.equal(after?.stamp, 'star')
      assert.deepEqual(strokesOf(after), [1, 2])
    } else if (ahead === 'delete') {
      assert.equal(outcome, 'deleted', 'the stamp is refused')
      assert.equal(onDisk, null, 'and does not bring the drawing back')
      assert.equal(back, 'deleted')
      assert.equal(after, null, 'nor does the editor')
    } else if (ahead === 'another save') {
      assert.equal(outcome, 'changed')
      assert.equal(onDisk?.stamp, undefined)
      assert.equal(back, 'changed', 'the editor does not adopt a different drawing')
      assert.deepEqual(strokesOf(after), [4])
    } else {
      assert.equal(outcome, 'failed')
      assert.deepEqual(strokesOf(onDisk), [1])
      assert.equal(onDisk?.stamp, undefined, 'a failed read writes nothing')
      assert.equal(back, 'saved')
      assert.deepEqual(strokesOf(after), [1, 2])
    }
    editor.unmount()
  }
})

// Start over in the editor: an ordinary drawing is removed only if it is still this editor's, and the fresh drawing
// starts clean. A finished lesson's slot is rewritten only while it holds what the editor knew.
await check('Start over never removes a replacement or revives a deleted lesson, and starts fresh', async () => {
  for (const ahead of ['nothing', 'delete', 'replacement'] as const) {
    for (const kind of ['drawing', 'finished lesson'] as const) {
      const label = `${kind}, ${ahead} ahead`
      const { io } = createDisk()
      const { library, storage } = openLibrary(io)
      const first = kind === 'drawing' ? blank() : { ...blank(), sessionId: 'lesson:simple/cat', lessonFinished: true as const }
      const base = await savedDrawing(library, first)
      const editor = mountEditor(library, base, true)
      editor.stroke('bb')
      assert.equal(await editor.view.save(), 'saved', label)
      const committed = (await library.readDrawing(first.sessionId))!
      if (ahead === 'delete') assert.equal(await library.deleteDrawing(first.sessionId), true)
      if (ahead === 'replacement') await storage.queuePreviousWorkWrite(() => storage.writeSessionInQueue(replacement(committed)))
      const outcome = await editor.view.clear()
      await settle()
      const slot = await relaunchRead(io, first.sessionId)
      if (kind === 'drawing') {
        assert.equal(outcome, 'cleared', `${label}: Start over always begins a new drawing`)
        assert.deepEqual(slot && strokesOf(slot), ahead === 'replacement' ? [4] : null, `${label}: only its own drawing is removed`)
        const view = editor.render()
        assert.notEqual(view.session.sessionId, first.sessionId)
        editor.stroke('a')
        assert.equal(await editor.view.save(), 'saved', `${label}: the fresh drawing saves, inheriting nothing`)
        assert.equal(editor.render().changedElsewhere, false)
      } else if (ahead === 'nothing') {
        assert.equal(outcome, 'cleared', label)
        assert.deepEqual(strokesOf(slot), [], `${label}: the slot is emptied`)
        assert.equal(slot?.lessonFinished, true)
        editor.stroke('a')
        assert.equal(await editor.view.save(), 'saved', `${label}: new marks after Start over save`)
      } else {
        assert.equal(outcome, ahead === 'delete' ? 'deleted' : 'changed', label)
        assert.deepEqual(slot && strokesOf(slot), ahead === 'delete' ? null : [4], `${label}: left as it was`)
        assert.equal(await editor.view.saveLatest(), ahead === 'delete' ? 'deleted' : 'changed', `${label}: no later save revives or overwrites it`)
        editor.view.release()
        assert.deepEqual((await relaunchRead(io, first.sessionId)) && strokesOf(await relaunchRead(io, first.sessionId)), ahead === 'delete' ? null : [4])
      }
      editor.unmount()
    }
  }
})

// Lesson Draw again through the real lessonStorage: it archives and resets only the attempt this player knows.
await check('Draw again acts only on the lesson it knows; a real restart archives once and new marks save', async () => {
  const lesson = { id: 'simple/cat', steps: [{ say: 'Start' }, { say: 'Finish' }] } as DrawingLesson
  for (const ahead of ['nothing', 'delete', 'newer save'] as const) {
    const { io } = createDisk()
    const rows = asyncStorage()
    const { library, storage } = openLibrary(io, rows)
    const progress = { version: 1, completedLessonIds: [lesson.id], stepByLessonId: { [lesson.id]: 1 } }
    await rows.setItem(storageKeys.learningProgressKey, JSON.stringify(progress))
    const { restartSavedLesson } = loadHookModule<typeof import('../mobile/src/features/learn/lessonStorage')>('mobile/src/features/learn/lessonStorage.ts', {
      '@react-native-async-storage/async-storage': { __esModule: true, default: rows },
      '../../data/localSettings': { parseLearningProgress },
      '../../data/nativeStorage': { previousWorkStorage: storage, queueDrawingPreferencesOperation: practiceOperations.createOperationQueue(), readLocalSetting: rows.getItem },
      '../../data/storageKeys': storageKeys,
      './lessonPractice': lessonPractice,
    })
    const first = { ...blank(), sessionId: 'lesson:simple/cat', lessonFinished: true as const }
    const base = await savedDrawing(library, first)
    const player = mountEditor(library, base, true)
    if (ahead === 'delete') assert.equal(await library.deleteDrawing(first.sessionId), true)
    if (ahead === 'newer save') await storage.queuePreviousWorkWrite(() => storage.writeSessionInQueue(replacement(base)))
    const outcome = await player.view.clear((lease, isCurrent) => restartSavedLesson(lesson, lease, isCurrent))
    await settle()
    const all = await storage.loadPreviousWorkSessions()
    const archives = all.filter(({ sessionId }) => sessionId.startsWith('keepsake-'))
    const step = JSON.parse((await rows.getItem(storageKeys.learningProgressKey))!).stepByLessonId[lesson.id]
    if (ahead === 'nothing') {
      assert.equal(outcome, 'cleared')
      assert.equal(archives.length, 1, 'the finished picture is archived once')
      assert.deepEqual(strokesOf(archives[0]), [1])
      assert.equal(step, 0)
      assert.equal(await relaunchRead(io, first.sessionId), null, 'the slot is empty for the new attempt')
      player.stroke('bb')
      assert.equal(await player.view.save(), 'saved', 'real edits after the restart save')
      assert.deepEqual(strokesOf(await relaunchRead(io, first.sessionId)), [2])
    } else {
      assert.equal(outcome, ahead === 'delete' ? 'deleted' : 'changed', ahead)
      assert.equal(archives.length, 0, `${ahead}: nothing is archived`)
      assert.equal(step, 1, `${ahead}: progress is untouched`)
      const slot = await relaunchRead(io, first.sessionId)
      assert.deepEqual(slot && strokesOf(slot), ahead === 'delete' ? null : [4], `${ahead}: the slot is left alone`)
    }
    player.unmount()
  }
})

if (failed.length) {
  console.error(`Native draw save: ${failed.length} failed\n- ${failed.join('\n- ')}`)
  process.exit(1)
}
console.log(`Native draw save: ${passed.length} cases passed (real hook, canvas recognizer, library, queue and record files; no device render)\n- ${passed.join('\n- ')}`)
