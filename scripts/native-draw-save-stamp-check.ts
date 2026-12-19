// Return from the Done sheet: its stamp write and the editor reading it back.
import assert from 'node:assert/strict'
import { drawingRecordFileName } from '../mobile/src/data/drawingRecords'
import { createDisk, deferred, openLibrary, settle, mountEditor, strokesOf, blank, relaunchRead, check, replacement } from './native-draw-save-fixtures'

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

// Start over right after returning from Done: the stamp read still in flight (or failed) decides what this editor
// knows. Start over waits for it, so it removes or empties the stamped drawing that is this editor's own, and a read
// that still fails leaves the drawing and its marks exactly as they were instead of claiming a fresh start.
await check('Start over after return from Done waits for the stamp read, and a failing read leaves the drawing', async () => {
  for (const kind of ['drawing', 'finished lesson'] as const) {
    for (const read of ['delayed', 'failed'] as const) {
      const label = `${kind}, ${read} read`
      const { disk, io } = createDisk()
      const { library, storage } = openLibrary(io)
      const first = kind === 'drawing' ? blank() : { ...blank(), sessionId: 'lesson:simple/cat', lessonFinished: true as const }
      const editor = mountEditor(library, first, false)
      editor.stroke('a')
      assert.equal(await editor.view.saveLatest(), 'saved', label) // Done
      editor.view.release()
      await storage.savePreviousWorkSession({ ...editor.view.session, stamp: 'star' }, () => true) // the Done sheet
      const file = drawingRecordFileName(first.sessionId)
      const gate = deferred()
      let failing = read === 'failed'
      disk.before = async (op, name) => {
        if (op !== 'read' || name !== file) return
        if (failing) throw new Error('Read failed')
        await gate.promise
      }
      void editor.view.refreshStamp(first.sessionId) // focus on return, not awaited
      editor.stroke('bb')
      const clearing = editor.view.clear()
      await settle()
      gate.resolve()
      const outcome = await clearing
      disk.before = async () => undefined
      await settle()
      const slot = await relaunchRead(io, first.sessionId)
      if (read === 'failed') {
        assert.equal(outcome, 'failed', `${label}: Start over does not claim success`)
        assert.deepEqual(strokesOf(editor.render().session), [1, 2], `${label}: the marks stay on screen`)
        assert.equal(slot?.stamp, 'star', `${label}: the stamped drawing is untouched`)
        assert.deepEqual(strokesOf(slot), [1], label)
        failing = false
        assert.equal(await editor.view.clear(), 'cleared', `${label}: once the read works, Start over goes ahead`)
        await settle()
      } else assert.equal(outcome, 'cleared', label)
      const after = await relaunchRead(io, first.sessionId)
      if (kind === 'drawing') assert.equal(after, null, `${label}: this editor's own stamped drawing is removed`)
      else {
        assert.deepEqual(strokesOf(after), [], `${label}: the lesson slot is emptied`)
        assert.equal(after?.lessonFinished, true)
      }
      assert.equal(editor.render().changedElsewhere, false, `${label}: its own stamp is not someone else's change`)
      editor.unmount()
    }
  }
})

await check('background and a trailing autosave while Done is open defer to its stamp', async () => {
  const { io } = createDisk()
  const { library, storage } = openLibrary(io)
  const first = blank()
  const editor = mountEditor(library, first, false)
  editor.stroke('a')
  assert.equal(await editor.view.saveLatest(), 'saved')
  editor.done.current = first.sessionId
  editor.view.release()
  await storage.savePreviousWorkSession({ ...editor.view.session, stamp: 'star' }, () => true)
  editor.timers.advance(120)
  await editor.view.saveInBackground()
  await settle()
  assert.equal(editor.render().changedElsewhere, false)
  const focus = editor.view.refreshStamp(first.sessionId)
  editor.done.current = null
  await focus
  editor.stroke('bb')
  assert.equal(await editor.view.saveLatest(), 'saved')
  const saved = await relaunchRead(io, first.sessionId)
  assert.equal(saved?.stamp, 'star')
  assert.deepEqual(strokesOf(saved), [1, 2])
  editor.unmount()
})

// New picture dismisses Done and the editor together. The editor receives beforeRemove
// without first regaining focus, so no refreshStamp callback has run.
await check('New picture leaves directly from Done with the stamp and no duplicate', async () => {
  for (const action of ['stamp', 'retry', 'replace', 'delete'] as const) {
    const { disk, io } = createDisk()
    const { library, storage } = openLibrary(io)
    const first = blank()
    const editor = mountEditor(library, first, false)
    editor.stroke('a')
    assert.equal(await editor.view.saveLatest(), 'saved')
    editor.done.current = first.sessionId
    editor.view.release()
    const base = (await library.readDrawing(first.sessionId))!
    const sheet = library.openDrawingLease(first.sessionId, base)
    assert.equal(await library.saveDrawing({ ...base, stamp: 'star' }, sheet), 'saved')
    if (action === 'replace') await storage.queuePreviousWorkWrite(() => storage.writeSessionInQueue(replacement(base)))
    if (action === 'delete') await library.deleteDrawing(first.sessionId)
    if (action === 'retry') {
      disk.before = async (op) => { if (op === 'read') throw new Error('Unavailable') }
      assert.equal(await editor.view.saveLatest(), 'failed')
      editor.view.release()
      disk.before = async () => undefined
    }
    const before = disk.log.filter((entry) => entry.startsWith('write ')).length
    assert.equal(await editor.view.saveLatest(), action === 'delete' ? 'deleted' : action === 'replace' ? 'changed' : 'saved', action)
    assert.equal(disk.log.filter((entry) => entry.startsWith('write ')).length, before)
    const saved = await storage.loadPreviousWorkSessions()
    assert.equal(saved.length, action === 'delete' ? 0 : 1)
    if (action === 'stamp' || action === 'retry') {
      assert.equal(editor.render().session.stamp, 'star')
      assert.equal(saved[0].stamp, 'star')
      assert.equal(editor.view.changedElsewhere, false)
    }
    editor.unmount()
  }
})

// New picture could not read the saved record, then the child returned via Keep drawing
// instead of retrying navigation. Focus alone must reconcile the status as well as the art.
await check('Keep drawing clears a failed New picture read only when no edits are outstanding', async () => {
  for (const mode of ['stamped', 'unchanged', 'unsaved'] as const) {
    const { disk, io } = createDisk()
    const { library, storage } = openLibrary(io)
    const first = blank()
    const editor = mountEditor(library, first, false)
    editor.stroke('a')
    assert.equal(await editor.view.saveLatest(), 'saved')
    editor.done.current = first.sessionId
    if (mode !== 'unchanged') await storage.savePreviousWorkSession({ ...editor.view.session, stamp: 'star' }, () => true)
    disk.before = async (op) => { if (op === 'read') throw new Error('Read failed') }
    assert.equal(await editor.view.saveLatest(), 'failed')
    assert.equal(editor.render().saveFailed, true)

    const gate = deferred()
    disk.before = async (op) => { if (op === 'read') await gate.promise }
    disk.log.length = 0
    const focus = editor.view.refreshStamp(first.sessionId)
    editor.done.current = null
    editor.view.release()
    if (mode === 'unsaved') editor.stroke('bb')
    gate.resolve()
    assert.equal(await focus, true)
    const view = editor.render()
    assert.equal(view.saveFailed, mode === 'unsaved', mode)
    assert.equal(view.dirty, mode === 'unsaved')
    assert.equal(view.session.stamp, mode === 'unchanged' ? undefined : 'star')
    assert.equal(disk.log.some((op) => op.startsWith('write ')), false)
    if (mode === 'unsaved') {
      assert.equal(await view.saveLatest(), 'saved')
      assert.deepEqual(strokesOf(await relaunchRead(io, first.sessionId)), [1, 2])
      assert.equal(editor.render().saveFailed, false)
    }
    editor.unmount()
  }
})

await check('Start over during a stamp read opens a fresh drawing without touching a replacement or reusing a lesson slot', async () => {
  for (const lessonFinished of [false, true]) for (const deleted of [false, true]) for (const pending of [false, true]) {
    const { io } = createDisk()
    const { library, storage } = openLibrary(io)
    const editor = mountEditor(library, { ...blank(), lessonFinished }, false)
    const first = editor.stroke('a').session
    assert.equal(await editor.view.save(), 'saved')
    if (deleted) await library.deleteDrawing(first.sessionId)
    else await storage.savePreviousWorkSession(replacement(first), () => true)
    const read = editor.view.refreshStamp(first.sessionId)
    if (!pending) await read
    const reset = await editor.view.clear()
    await read
    assert.equal(reset, lessonFinished ? (deleted ? 'deleted' : 'changed') : 'cleared')
    assert.equal(editor.render().session.sessionId === first.sessionId, lessonFinished)
    assert.deepEqual(strokesOf(await relaunchRead(io, first.sessionId)), deleted ? null : [4])
    editor.unmount()
  }
})
