// Delete revokes every lease on that ID for the rest of the run, even when a restore later brings back the very same
// bytes: content comparison alone can't tell "still the drawing I opened" from "deleted, then restored". Memory only;
// nothing about the deletion is written. Also: rows from before dates were stored stay the same record across reads.
import assert from 'node:assert/strict'

import type { SavedPracticeSession } from '../mobile/practiceStorageModel'
import { drawingRecordFileName } from '../mobile/src/data/drawingRecords'
import * as storageKeys from '../mobile/src/data/storageKeys'
import type { DrawingLesson } from '../shared/lessons/drawingLessons'
import { asyncStorage, blank, check, createDisk, ink, loadLessonStorage, mountEditor, openLibrary, relaunchRead, savedDrawing, settle, strokesOf } from './native-draw-save-fixtures'
import type { DrawingLibrary } from './native-draw-save-fixtures'

type Disk = ReturnType<typeof createDisk>['disk']

/** Every file of one drawing ID, byte for byte, as a backup made before the delete would hold it. */
function filesOf(disk: Disk, id: string) {
  const name = drawingRecordFileName(id)
  return [...disk.files].filter(([file]) => file === name || file.startsWith(`${name}.`))
}

/** The gallery's Delete, then a restore that writes the identical bytes back. */
async function deleteThenRestore(disk: Disk, library: DrawingLibrary, id: string) {
  const backup = filesOf(disk, id)
  assert.ok(backup.length, 'the drawing was on disk')
  assert.equal(await library.deleteDrawing(id), true)
  for (const [file, value] of backup) disk.files.set(file, value)
}

const writesOf = (disk: Disk) => disk.log.filter((entry) => entry.startsWith('write ')).length

await check('Delete then an exact restore never lets an editor opened before the delete write, clear or reuse it', async () => {
  // The editor: Save, Back and Save again all refuse, and its marks stay for a copy.
  {
    const { disk, io } = createDisk()
    const { library } = openLibrary(io)
    const base = await savedDrawing(library)
    const editor = mountEditor(library, base, true)
    await deleteThenRestore(disk, library, base.sessionId)
    const restored = await relaunchRead(io, base.sessionId)
    editor.stroke('bb')
    const before = writesOf(disk)
    assert.equal(await editor.view.save(), 'changed', 'editor: the restored drawing is not the one it opened')
    assert.equal(await editor.view.saveLatest(), 'changed', 'editor: Back does not write either')
    editor.view.release()
    assert.equal(writesOf(disk), before, 'editor: nothing was written')
    assert.deepEqual(await relaunchRead(io, base.sessionId), restored, 'editor: the restore is untouched')
    assert.deepEqual(strokesOf(editor.render().session), [1, 2], 'editor: its marks stay on screen')
    assert.equal(await editor.view.saveCopy(), 'saved', 'editor: Save a copy keeps them')
    editor.view.release()
    assert.deepEqual(strokesOf(await relaunchRead(io, editor.render().session.sessionId)), [1, 2])
    editor.unmount()
  }
  // A clean editor (nothing new to write) can't call it saved either.
  {
    const { disk, io } = createDisk()
    const { library } = openLibrary(io)
    const base = await savedDrawing(library)
    const editor = mountEditor(library, base, true)
    await deleteThenRestore(disk, library, base.sessionId)
    assert.equal(await editor.view.saveLatest(), 'changed', 'clean editor: Next or Done does not report saved')
    editor.view.release()
    editor.unmount()
  }
  // The Done sheet's stamp, through its lease on what it read before the delete.
  {
    const { disk, io } = createDisk()
    const { library } = openLibrary(io)
    const base = await savedDrawing(library)
    const read = (await library.readDrawing(base.sessionId))!
    const sheet = library.openDrawingLease(read.sessionId, read)
    await deleteThenRestore(disk, library, base.sessionId)
    const stamped = { ...read, stamp: 'star' as const, updatedAt: new Date(Date.parse(read.updatedAt) + 1000).toISOString() }
    assert.equal(await library.saveDrawing(stamped, sheet), 'changed', 'stamp: refused')
    assert.equal((await relaunchRead(io, base.sessionId))?.stamp, undefined, 'stamp: not written onto the restore')
  }
  // Start over for an ordinary drawing: the restore isn't this editor's to remove.
  {
    const { disk, io } = createDisk()
    const { library } = openLibrary(io)
    const base = await savedDrawing(library)
    const editor = mountEditor(library, base, true)
    await deleteThenRestore(disk, library, base.sessionId)
    assert.equal(await editor.view.clear(), 'cleared', 'Start over: begins a new drawing')
    await settle()
    assert.deepEqual(strokesOf(await relaunchRead(io, base.sessionId)), [1], 'Start over: the restore stays')
    editor.unmount()
  }
  // Start over for a finished lesson, and the lesson's Draw again.
  for (const kind of ['finished lesson Start over', 'Draw again'] as const) {
    const { disk, io } = createDisk()
    const rows = asyncStorage()
    const { library, storage } = openLibrary(io, rows)
    const lesson = { id: 'simple/cat', steps: [{ say: 'Start' }, { say: 'Finish' }] } as DrawingLesson
    const progress = JSON.stringify({ version: 1, completedLessonIds: [lesson.id], stepByLessonId: { [lesson.id]: 1 } })
    await rows.setItem(storageKeys.learningProgressKey, progress)
    const { restartSavedLesson } = loadLessonStorage(rows, storage)
    const base = await savedDrawing(library, { ...blank(), sessionId: 'lesson:simple/cat', lessonFinished: true })
    const player = mountEditor(library, base, true)
    await deleteThenRestore(disk, library, base.sessionId)
    // Delete resets the step itself. Set it again, as the restore would, so only the stale editor could change it.
    await rows.setItem(storageKeys.learningProgressKey, progress)
    const outcome = kind === 'Draw again'
      ? await player.view.clear((lease, isCurrent) => restartSavedLesson(lesson, lease, isCurrent))
      : await player.view.clear()
    await settle()
    assert.equal(outcome, 'changed', kind)
    const slot = await relaunchRead(io, base.sessionId)
    assert.deepEqual(strokesOf(slot), [1], `${kind}: the restored slot is left as it was`)
    const all = await storage.loadPreviousWorkSessions()
    assert.equal(all.filter(({ sessionId }) => sessionId.startsWith('keepsake-')).length, 0, `${kind}: nothing archived`)
    assert.equal(JSON.parse((await rows.getItem(storageKeys.learningProgressKey))!).stepByLessonId[lesson.id], 1, `${kind}: progress untouched`)
    player.unmount()
  }
})

// A write that reached disk but never reported success is the editor's own until something else happens to the ID.
// After Delete and a restore of exactly those bytes it isn't any more.
await check("an editor's unconfirmed write is not adopted after Delete and an exact restore of it", async () => {
  const { disk, io } = createDisk()
  const { library } = openLibrary(io)
  const first = blank()
  const editor = mountEditor(library, first, false)
  editor.stroke('a')
  assert.equal(await editor.view.save(), 'saved')
  const file = drawingRecordFileName(first.sessionId)
  // The rename publishes the file, then the call reports failure (the process was stopping).
  disk.before = async (op, name) => {
    if (op !== 'move' || name !== `${file}.pending>${file}`) return
    disk.files.set(file, disk.files.get(`${file}.pending`)!)
    disk.files.delete(`${file}.pending`)
    throw new Error('Stopped after rename')
  }
  editor.stroke('bb')
  assert.equal(await editor.view.save(), 'failed')
  disk.before = async () => undefined
  assert.deepEqual(strokesOf(await relaunchRead(io, first.sessionId)), [1, 2], 'the unconfirmed write is on disk')
  await deleteThenRestore(disk, library, first.sessionId)
  editor.stroke('ccc')
  const before = writesOf(disk)
  assert.equal(await editor.view.saveLatest(), 'changed', 'Save again does not take the restore for its own write')
  editor.view.release()
  assert.equal(writesOf(disk), before)
  assert.deepEqual(strokesOf(await relaunchRead(io, first.sessionId)), [1, 2])
  editor.unmount()
})

// What Delete revokes: only leases taken before it, only on that ID. A new editor opened afterwards, editors of other
// drawings, brand new drawings and an empty lesson slot all keep working.
await check('Delete revokes only older leases on its own ID; new editors, other drawings and empty lessons save', async () => {
  const { disk, io } = createDisk()
  const rows = asyncStorage()
  const { library, storage } = openLibrary(io, rows)
  const base = await savedDrawing(library)
  const other = await savedDrawing(library, { ...blank(), title: 'Other' })
  const bystander = mountEditor(library, other, true)
  await deleteThenRestore(disk, library, base.sessionId)

  const reopened = mountEditor(library, (await library.readDrawing(base.sessionId))!, true)
  reopened.stroke('bb')
  assert.equal(await reopened.view.saveLatest(), 'saved', 'an editor opened on the restore saves')
  reopened.view.release()
  assert.deepEqual(strokesOf(await relaunchRead(io, base.sessionId)), [1, 2])
  reopened.unmount()

  bystander.stroke('bb')
  assert.equal(await bystander.view.save(), 'saved', 'another drawing is unaffected')

  const third = await savedDrawing(library, { ...blank(), title: 'Third' })
  const thirdEditor = mountEditor(library, third, true)
  await deleteThenRestore(disk, library, other.sessionId)
  thirdEditor.stroke('bb')
  assert.equal(await thirdEditor.view.save(), 'saved', 'deleting another ID revokes nothing here')
  thirdEditor.unmount()
  bystander.unmount()

  const fresh = mountEditor(library, blank(), false)
  fresh.stroke('a')
  assert.equal(await fresh.view.save(), 'saved', 'a brand new drawing saves')
  fresh.unmount()

  const lesson = { id: 'simple/dog', steps: [{ say: 'Start' }] } as DrawingLesson
  const { restartSavedLesson } = loadLessonStorage(rows, storage)
  const empty = { ...blank(), sessionId: 'lesson:simple/dog' }
  const player = mountEditor(library, empty, false)
  player.stroke('a')
  assert.equal(await player.view.save(), 'saved', 'an empty lesson slot takes its first stroke')
  assert.equal(await player.view.clear((lease, isCurrent) => restartSavedLesson(lesson, lease, isCurrent)), 'cleared', 'its own Draw again')
  player.stroke('bb')
  assert.equal(await player.view.save(), 'saved', 'and the new attempt saves after its own removal')
  assert.deepEqual(strokesOf(await relaunchRead(io, empty.sessionId)), [2])
  player.unmount()
})

// Rows saved before dates were stored have none. Reading one must give the same record every time, so an editor
// that opened it can still save after the clock moves on, while a real change and real dates keep their meaning.
await check('a readable row without dates stays the same record across reads as time passes', async () => {
  const { disk, io } = createDisk()
  const { library } = openLibrary(io)
  const undated = (strokes: string[], title = 'Old cat') => {
    const row: Partial<SavedPracticeSession> = { ...blank(), sessionId: 'work-undated', title, strokes: strokes.map(ink) }
    delete row.createdAt
    delete row.updatedAt
    return JSON.stringify(row)
  }
  const file = drawingRecordFileName('work-undated')
  disk.files.set(file, undated(['a']))
  const dated: SavedPracticeSession[] = []
  for (const [title, at] of [['Older', '2026-01-01T00:00:00.000Z'], ['Newer', '2026-06-01T00:00:00.000Z']] as const) {
    const drawing = { ...blank(), title, createdAt: at, updatedAt: at }
    await library.saveNewDrawing(drawing)
    dated.push(drawing)
  }
  const opened = (await library.readDrawing('work-undated'))!
  await new Promise((resolve) => setTimeout(resolve, 5))
  const again = (await library.readDrawing('work-undated'))!
  assert.equal(again.updatedAt, opened.updatedAt, 'two reads agree on the date')
  assert.equal(again.createdAt, opened.createdAt)
  const editor = mountEditor(library, opened, true)
  await new Promise((resolve) => setTimeout(resolve, 5))
  editor.stroke('bb')
  assert.equal(await editor.view.save(), 'saved', 'the editor that opened it still saves')
  const all = await openLibrary(io).storage.loadPreviousWorkSessions()
  assert.equal(all.filter(({ sessionId }) => sessionId === 'work-undated').length, 1, 'one record, not a copy')
  assert.deepEqual(strokesOf(all.find(({ sessionId }) => sessionId === 'work-undated')), [1, 2])
  editor.unmount()

  // A real change to an undated row is still a change.
  disk.files.set(file, undated(['a'], 'Before'))
  const second = mountEditor(library, (await library.readDrawing('work-undated'))!, true)
  disk.files.set(file, undated(['zzzz'], 'Someone else'))
  second.stroke('bb')
  assert.equal(await second.view.save(), 'changed', 'different content is still detected')
  second.unmount()

  // Real dates keep their order and value.
  const gallery = await openLibrary(io).storage.loadPreviousWorkSessions()
  const order = gallery.filter(({ title }) => title === 'Older' || title === 'Newer').map(({ title, updatedAt }) => [title, updatedAt])
  assert.deepEqual(order, [['Newer', dated[1].updatedAt], ['Older', dated[0].updatedAt]])
})
