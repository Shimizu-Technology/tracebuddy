// Interrupted writes, Clear, Delete and unreadable records: what a relaunch reads from disk.
import assert from 'node:assert/strict'
import { drawingRecordFileName } from '../mobile/src/data/drawingRecords'
import { Crash, settle, deferred, createDisk, openLibrary, mountEditor, strokesOf, blank, relaunchRead, check, savedDrawing } from './native-draw-save-fixtures'
import type { DrawingLibrary } from './native-draw-save-fixtures'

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
  const failingDelete: DrawingLibrary = { ...library, startOverDrawing: async () => { deletes += 1; throw new Error('Disk busy') } }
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

await check('a failed removal keeps editing safe only if the original is still on disk', async () => {
  for (const removed of [false, true]) {
    const { disk, io } = createDisk()
    const { library, storage } = openLibrary(io)
    const base = await savedDrawing(library)
    const editor = mountEditor(library, base, true)
    const file = drawingRecordFileName(base.sessionId)
    disk.before = async (op, name) => {
      if (op !== 'remove' || name !== file) return
      disk.before = async () => undefined
      if (removed) disk.files.delete(name)
      throw new Error('Removal interrupted')
    }
    if (removed) {
      await assert.rejects(library.deleteDrawing(base.sessionId), /Removal interrupted/)
      await storage.queuePreviousWorkWrite(() => storage.writeSessionInQueue(base))
      editor.stroke('bb')
      assert.equal(await editor.view.save(), 'changed', 'removal reached disk before failure and restore')
      assert.deepEqual(strokesOf(await relaunchRead(io, base.sessionId)), [1])
    } else {
      editor.stroke('bb')
      assert.equal(await editor.view.clear(), 'failed')
      await settle()
      assert.equal(await editor.view.saveLatest(), 'saved', 'failed Start over left the same drawing')
      editor.view.release()
      assert.equal(editor.render().changedElsewhere, false)
      assert.deepEqual(strokesOf(await relaunchRead(io, base.sessionId)), [1, 2])
    }
    editor.unmount()
  }
})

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

await check('finished lesson Start over advances the saved and open page times past the clock and fallback copy', async () => {
  const { disk, io } = createDisk()
  const { library } = openLibrary(io)
  const future = '2090-01-01T00:00:00.000Z'
  const base = await savedDrawing(library, { ...blank(), sessionId: 'lesson:simple/fish', lessonFinished: true, createdAt: future, updatedAt: future })
  const editor = mountEditor(library, base, true)
  for (const time of ['2090-01-01T00:00:00.002Z', '2090-01-01T00:00:00.003Z']) {
    assert.equal(await editor.view.clear(), 'cleared')
    const open = editor.render().session
    const saved = await library.readDrawing(base.sessionId)
    assert.deepEqual([open.createdAt, open.updatedAt, saved?.createdAt, saved?.updatedAt], [time, time, time, time])
  }
  const fallbackTime = '2090-01-01T00:00:00.004Z'
  disk.files.set(`${drawingRecordFileName(base.sessionId)}.previous`, JSON.stringify({
    ...editor.render().session, createdAt: fallbackTime, updatedAt: fallbackTime,
  }))
  assert.equal(await editor.view.clear(), 'cleared')
  const open = editor.render().session
  const saved = await library.readDrawing(base.sessionId)
  assert.equal(open.createdAt, '2090-01-01T00:00:00.005Z')
  assert.deepEqual([open.createdAt, open.updatedAt], [saved?.createdAt, saved?.updatedAt])
  editor.unmount()
})

await check('a reset that publishes before throwing never leaves old marks marked saved over a blank lesson', async () => {
  for (const loseRead of [false, true]) {
    const { disk, io } = createDisk()
    const { library } = openLibrary(io)
    const base = await savedDrawing(library, { ...blank(), lessonFinished: true, sessionId: 'lesson:simple/fish' })
    const editor = mountEditor(library, base, true)
    const file = drawingRecordFileName(base.sessionId)
    let moved = false
    disk.before = async (op, name) => {
      if (moved && loseRead && op === 'read') throw new Error('Read unavailable')
      if (op !== 'move' || name !== file + '.pending>' + file) return
      disk.files.set(file, disk.files.get(file + '.pending')!)
      disk.files.delete(file + '.pending')
      moved = true
      throw new Error('Lost rename acknowledgement')
    }
    const result = await editor.view.clear()
    disk.before = async () => undefined
    assert.equal(moved, true)
    assert.deepEqual(strokesOf(await relaunchRead(io, base.sessionId)), [])
    assert.equal(result, loseRead ? 'failed' : 'cleared')
    assert.deepEqual(strokesOf(editor.render().session), loseRead ? [1] : [])
    assert.equal(await editor.view.saveLatest(), loseRead ? 'changed' : 'saved')
    editor.unmount()
  }
})

await check('repeated staging failures retain only the last uncertain write until the next read', async () => {
  const { disk, io } = createDisk()
  const { library } = openLibrary(io)
  const first = await savedDrawing(library)
  const lease = library.openDrawingLease(first.sessionId, first)
  disk.before = async (op) => { if (op === 'write') throw new Error('Disk full') }
  for (let i = 1; i <= 20; i++) {
    await assert.rejects(library.saveDrawing({ ...first, strokes: Array(i).fill(first.strokes[0]) }, lease))
    assert.equal(typeof lease.unconfirmed, 'string')
    assert.equal(JSON.parse(lease.unconfirmed!).strokes.length, i)
  }
  assert.equal(await library.checkDrawing(lease), 'saved')
  assert.equal(lease.unconfirmed, null)
})
