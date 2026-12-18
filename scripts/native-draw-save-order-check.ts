// Ordering of edits, repeated Done, failures and backgrounding: older writes never decide newer work.
import assert from 'node:assert/strict'
import { drawingRecordFileName } from '../mobile/src/data/drawingRecords'
import { settle, deferred, createDisk, openLibrary, stillCanvas, mountEditor, strokesOf, blank, relaunchRead, check } from './native-draw-save-fixtures'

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

await check('Undo of the first stroke waits for an older queued autosave before leaving', async () => {
  const { io } = createDisk()
  const { library, storage } = openLibrary(io)
  const first = { ...blank(), sessionId: 'lesson:simple/fish' }
  const editor = mountEditor(library, first, false)
  const gate = deferred()
  const blocker = storage.queuePreviousWorkWrite(() => gate.promise)
  editor.stroke('a')
  editor.timers.advance(120)
  await settle()
  editor.view.change((value) => ({ ...value, strokes: [] }))
  let left = false
  const back = editor.view.saveLatest().then((result) => { left = true; return result })
  await settle()
  const leftEarly = left
  gate.resolve()
  await blocker
  assert.equal(await back, 'saved')
  await settle()
  assert.deepEqual(strokesOf(await relaunchRead(io, first.sessionId)), [])
  assert.equal(leftEarly, false)
  editor.unmount()
})

await check('Undo before any write leaves no new empty record', async () => {
  const { io } = createDisk()
  const { library } = openLibrary(io)
  const first = blank()
  const editor = mountEditor(library, first, false)
  editor.stroke('a')
  editor.view.change((value) => ({ ...value, strokes: [] }))
  assert.equal(await editor.view.saveLatest(), 'saved')
  assert.equal(await relaunchRead(io, first.sessionId), null)
  editor.unmount()
})

await check('a failed clean check does not flag ink drawn during that check', async () => {
  const { disk, io } = createDisk()
  const { library } = openLibrary(io)
  const editor = mountEditor(library, blank(), false)
  editor.stroke('a')
  assert.equal(await editor.view.save(), 'saved')
  const gate = deferred()
  let reading = false
  disk.before = async (op) => {
    if (op === 'read') { reading = true; await gate.promise; throw new Error('Read failed') }
  }
  const pending = editor.view.saveInBackground()
  await settle()
  assert.ok(reading)
  editor.stroke('bb')
  gate.resolve()
  assert.equal(await pending, 'failed')
  assert.equal(editor.render().saveFailed, false)
  assert.equal(editor.view.dirty, true)
  disk.before = async () => undefined
  assert.equal(await editor.view.save(), 'saved')
  assert.deepEqual(strokesOf(await relaunchRead(io, editor.view.session.sessionId)), [1, 2])
  editor.unmount()
})

await check('Back can leave clean work during a read error but still protects ink and pending stamps', async () => {
  const { disk, io } = createDisk()
  const { library } = openLibrary(io)
  const editor = mountEditor(library, blank(), false)
  editor.stroke('a')
  assert.equal(await editor.view.save(), 'saved')
  disk.before = async (op) => { if (op === 'read') throw new Error('Read failed') }
  assert.equal(await editor.view.saveLatest('leave'), 'saved')
  editor.view.release()
  assert.equal(await editor.view.saveLatest(), 'failed', 'Next still verifies the record')
  editor.view.release()
  editor.done.current = editor.view.session.sessionId
  assert.equal(await editor.view.saveLatest('leave'), 'failed', 'Done still needs its stamp')
  editor.done.current = null
  editor.view.release()
  editor.stroke('bb')
  assert.equal(await editor.view.saveLatest('leave'), 'failed', 'Back cannot discard ink')
  assert.equal(editor.render().dirty, true)
  editor.unmount()
})
