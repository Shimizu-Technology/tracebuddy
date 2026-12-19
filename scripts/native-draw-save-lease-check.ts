// One lease check in the queue for every writer of an existing record: stale editors, Start over and Draw again.
import assert from 'node:assert/strict'
import * as storageKeys from '../mobile/src/data/storageKeys'
import type { DrawingLesson } from '../shared/lessons/drawingLessons'
import { settle, createDisk, asyncStorage, openLibrary, mountEditor, strokesOf, blank, relaunchRead, check, replacement, savedDrawing, loadLessonStorage } from './native-draw-save-fixtures'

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
    const { restartSavedLesson } = loadLessonStorage(rows, storage)
    const first = { ...blank(), sessionId: 'lesson:simple/cat', lessonFinished: true as const }
    const base = await savedDrawing(library, first)
    const player = mountEditor(library, base, true)
    if (ahead === 'delete') assert.equal(await library.deleteDrawing(first.sessionId), true)
    if (ahead === 'newer save') await storage.queuePreviousWorkWrite(() => storage.writeSessionInQueue(replacement(base)))
    // Delete resets the step itself. Set it again, so only a stale restart could change it from here.
    await rows.setItem(storageKeys.learningProgressKey, JSON.stringify(progress))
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
