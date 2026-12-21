// Recovering a lesson from Recently Deleted once it has started again (#108): the older drawing comes back as one picture of
// its own, however often that is interrupted or tried again, and the lesson's newer drawing and step stay as they are. A
// backup read before or during that brings only the attempts that aren't in Recently Deleted.
// The real storage, library, lesson and backup modules run over in-memory files and settings. A relaunch is a fresh set of
// modules on the same device. Synthetic data only. No device render.
import assert from 'node:assert/strict'
import { drawingLessonById } from '../shared/lessons/drawingLessons'
import type { DrawingLesson } from '../shared/lessons/drawingLessons'
import type { PracticeStroke, SavedPracticeSession } from '../mobile/practiceStorageModel'
import { newDrawing } from '../mobile/src/data/drawingSession'
import { drawingRestoreText } from '../mobile/src/data/drawingRestoreText'
import { drawingRecordFileName } from '../mobile/src/data/drawingRecords'
import { lessonArchiveParts, parseLessonProgress } from '../mobile/src/data/lessonAttempts'
import { isLibraryReplayRepairError, recentlyDeletedPhotoPrefix, recentlyDeletedPrefix } from '../mobile/src/data/libraryReplay'
import { drawingSignature, isUnreadableDrawingRecordError, openDrawingLease, previousWorkSessionKey } from '../mobile/src/data/previousWork'
import { learningProgressKey } from '../mobile/src/data/storageKeys'
import { reopenDestination } from '../mobile/src/features/drawings/drawingsModel'
import { restoreMessage, settledRestore } from '../mobile/src/features/drawings/recentlyDeletedModel'
import { lessonArchiveId, lessonSessionId } from '../mobile/src/features/learn/lessonPractice'
import { copyFiles } from './file-times'
import { png } from './image-fixtures'
import { docs, nativeEnv, recordRoot, replayRoot, withinTurns } from './native-storage-fakes'
import { olderApp } from './older-app'

const passed: string[] = []
const failed: string[] = []
async function test(name: string, run: () => Promise<void>) {
  try {
    await run()
    passed.push(name)
  } catch (error) {
    failed.push(`${name}: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
  }
}

type Env = ReturnType<typeof nativeEnv>
const metadata = drawingLessonById('simple/fish')!
const fish = { ...metadata, strokeWidth: 9, steps: Array.from({ length: metadata.stepCount }, () => ({ say: 'Draw', strokes: [], dots: [] })) } as DrawingLesson
const slotId = lessonSessionId(fish)
const ink = (mark: number): PracticeStroke => ({ path: `M ${mark} 0 L ${mark} 9`, color: '#18243A', width: 4, opacity: 1, mode: 'draw' })
const marks = (drawing: SavedPracticeSession | null | undefined) => drawing?.strokes.map(({ path }) => Number(path.split(' ')[1]))
const photo = `${docs}tracebuddy-uploads/shell.png`
/** The two attempts are years apart, so whenever this runs, a Draw again in it falls between them. */
const lessonDrawing = (strokes: number[], year: number, more: Partial<SavedPracticeSession> = {}): SavedPracticeSession => ({
  ...newDrawing({ kind: 'drawing', drawingId: 'fish', drawingName: 'Fish', drawingTheme: 'Ocean' }), sessionId: slotId, title: 'Fish',
  createdAt: `${year}-01-01T00:00:00.000Z`, updatedAt: `${year}-01-01T01:00:00.000Z`, strokes: strokes.map(ink), ...more,
})
const older = lessonDrawing([1, 2], 2025, { stickers: [{ stickerId: 'shell', kind: 'image', label: 'Shell', x: 5, y: 5, width: 90, height: 90, rotation: 0, opacity: 1, uri: photo }] })
const newer = lessonDrawing([7], 2090)

const relaunch = (env: Env) => nativeEnv(env)
const copyOf = (env: Env) => nativeEnv({ kv: new Map(env.kv), files: copyFiles(env.files) })
const clearFaults = (env: Env) => { for (const key of Object.keys(env.faults)) delete env.faults[key as keyof Env['faults']] }
const gallery = (env: Env) => withinTurns(env.galleryDrawings(), 'My drawings')
const pictures = async (env: Env) => (await gallery(env)).filter(({ sessionId }) => sessionId !== slotId)
const items = async (env: Env) => (await withinTurns(env.library.readRecentlyDeleted(), 'Recently Deleted')).items
const kept = async (env: Env) => (await items(env)).map(({ session }) => marks(session))
const stepOf = (env: Env) => parseLessonProgress(env.kv.get(learningProgressKey) ?? null).stepByLessonId[fish.id] ?? 0
const isItemFile = (uri: string) => uri.includes(recentlyDeletedPrefix) && !uri.includes(recentlyDeletedPhotoPrefix)
/** What the child sees on opening the lesson, and everything stored about its progress. */
const lessonNow = async (env: Env) => {
  const { drawing } = await withinTurns(relaunch(env).lessons.readLessonAttempt(fish), 'Learn')
  return [drawing && drawingSignature(drawing), env.kv.get(learningProgressKey)]
}
async function save(env: Env, drawing: SavedPracticeSession) {
  assert.equal(await env.library.saveDrawing(drawing, openDrawingLease(drawing.sessionId, await env.library.readDrawing(drawing.sessionId))), 'saved')
}
async function saveLesson(env: Env, drawing: SavedPracticeSession, step: number) {
  await save(env, drawing)
  assert.equal(await env.lessons.saveLessonProgress(fish, step, false, openDrawingLease(slotId, drawing), () => true), 'current')
}
const drawAgain = async (env: Env) => assert.equal(await env.lessons.restartSavedLesson(fish, openDrawingLease(slotId, await env.library.readDrawing(slotId)), () => true), 'current')
const share = async (env: Env) => { await withinTurns(env.backupModule('').shareDrawingBackup({ width: 370, height: 564 }), 'backup'); return env.shared.at(-1)! }
const restore = async (env: Env, json: string) => (await withinTurns(env.backupModule(json).pickAndRestoreDrawingBackup(), 'restore'))!

/** The older attempt at step 2 is deleted, and then the lesson has a newer one at step 1. */
async function restarted() {
  const env = nativeEnv()
  env.files.set(photo, png)
  await saveLesson(env, older, 2)
  assert.equal(await env.library.deleteDrawing(slotId), true)
  await saveLesson(env, newer, 1)
  return env
}

await test('a lesson that started again keeps its drawing and step, and the older work is one picture that can be edited', async () => {
  const env = await restarted()
  const before = await lessonNow(env)
  const [item] = await items(env)
  assert.equal(await env.library.restoreDeletedDrawing(item.key), 'copied')
  for (const here of [env, relaunch(env)]) {
    const found = await pictures(here)
    assert.deepEqual([found.map(marks), await kept(here), await lessonNow(here)], [[[1, 2]], [], before])
    assert.equal(found[0].stickers[0].uri, photo, 'with its photo')
    assert.ok(here.files.has(photo))
  }
  const [picture] = await pictures(env)
  assert.equal(reopenDestination(picture).kind, 'draw', 'it opens as a drawing, not as the lesson')
  const open = (await env.lessons.readDrawingToOpen(picture.sessionId))!
  assert.equal(await env.library.saveDrawing({ ...open, strokes: [...open.strokes, ink(3)], updatedAt: '2026-01-09T00:00:00.000Z' }, openDrawingLease(open.sessionId, open)), 'saved')
  assert.deepEqual([(await pictures(relaunch(env))).map(marks), await lessonNow(env)], [[[1, 2, 3]], before])
  // The lesson goes on as any other: finishing it and drawing again leaves both pictures.
  await saveLesson(env, { ...newer, lessonFinished: true, updatedAt: '2090-01-06T00:00:00.000Z' }, fish.steps.length - 1)
  await drawAgain(env)
  assert.deepEqual([(await pictures(relaunch(env))).map(marks).sort(), stepOf(env)], [[[1, 2, 3], [7]], 0])
})

await test('a free lesson gets its drawing back at its own step, not a copy', async () => {
  const env = await restarted()
  const [item] = await items(env)
  assert.equal(await env.library.deleteDrawing(slotId), true)
  assert.equal(await env.library.restoreDeletedDrawing(item.key), 'restored')
  assert.deepEqual([(await gallery(relaunch(env))).map(({ sessionId, strokes }) => [sessionId, strokes.length]), stepOf(env)], [[[slotId, 2]], 2])
})

await test('a lesson that moved on without any marks, or whose drawing can’t be read, isn’t touched either', async () => {
  for (const how of ['moved on', 'damaged'] as const) {
    const env = await restarted()
    const file = `${recordRoot}${drawingRecordFileName(slotId)}`
    if (how === 'moved on') {
      await env.library.deleteDrawing(slotId)
      env.kv.set(learningProgressKey, JSON.stringify({ ...parseLessonProgress(env.kv.get(learningProgressKey)!), stepByLessonId: { [fish.id]: 3 } }))
    } else {
      env.files.delete(`${file}.previous`)
      env.files.set(file, '{torn')
    }
    const progress = env.kv.get(learningProgressKey)
    const item = (await items(env)).find(({ session }) => marks(session)![0] === 1)!
    assert.equal(await env.library.restoreDeletedDrawing(item.key), 'copied', how)
    assert.equal(env.kv.get(learningProgressKey), progress, how)
    assert.equal(env.files.get(file), how === 'damaged' ? '{torn' : undefined, how)
    const back = (await env.native.previousWorkStorage.loadPreviousWorkSessions(() => true, () => undefined)).filter(({ sessionId }) => sessionId !== slotId)
    assert.deepEqual(back.map(marks), [[1, 2]], how)
  }
})

await test('interrupted at any write and tried twice more, there is exactly one copy and the lesson never changes', async () => {
  const start = await restarted()
  const before = await lessonNow(start)
  const key = (await items(start))[0].key
  const seen = new Set<string>()
  for (const kind of ['stops', 'one write fails', 'a move loses its answer'] as const) {
    for (let at = 1; at < 80; at += 1) {
      const env = copyOf(start)
      let writes = 0
      const fails = () => kind === 'stops' ? (writes += 1) >= at : (writes += 1) === at
      if (kind === 'a move loses its answer') env.faults.moveLost = fails
      else Object.assign(env.faults, { writeFails: fails, setFails: fails, removeFails: fails, copyFails: fails })
      const first = await withinTurns(env.library.restoreDeletedDrawing(key).catch(() => 'failed'), 'Restore')
      clearFaults(env)
      const label = `${kind} at ${at}`
      const written = [...env.files.keys()].some((uri) => uri.startsWith(recordRoot) && uri.includes('keepsake') && uri.endsWith('.json'))
      seen.add(`${first}, ${written ? 'with' : 'without'} the copy`)
      // Only looking never creates it: until it is there, it is still in Recently Deleted.
      const looked = relaunch(copyOf(env))
      assert.equal((await pictures(looked)).length + (await kept(looked)).length, 1, `${label}: in one place`)
      if (!written) assert.deepEqual([await pictures(looked), await kept(looked)], [[], [[1, 2]]], `${label}: nothing comes back by itself`)
      // The same app goes on, or it was relaunched. The second try still has the key the screen showed.
      for (const device of [env, copyOf(env)]) {
        for (let again = 0; again < 2; again += 1) {
          const here = device === env ? env : relaunch(device)
          assert.ok(['copied', 'missing'].includes(await withinTurns(here.library.restoreDeletedDrawing(key), 'Restore again')), label)
          assert.deepEqual([(await pictures(here)).map(marks), await kept(here)], [[[1, 2]], []], `${label}: one copy`)
        }
        assert.deepEqual([await lessonNow(device), [...device.files.keys()].filter(isItemFile)], [before, []], `${label}: the lesson`)
      }
      if (writes < at) break
    }
  }
  assert.deepEqual([...seen].sort(), ['copied, with the copy', 'failed, with the copy', 'failed, without the copy'], 'the stops fall on both sides of the copy')
})

/** The older work is at its copy, and its file can't leave Recently Deleted for now. */
async function stoppedAfterCopy() {
  const env = await restarted()
  const key = (await items(env))[0].key
  env.faults.removeFails = isItemFile
  await assert.rejects(env.library.restoreDeletedDrawing(key))
  const copy = [...env.files.keys()].filter((uri) => uri.startsWith(`${recordRoot}keepsake`) && uri.endsWith('.json'))
  assert.equal(copy.length, 1)
  return { env, key, file: copy[0], picture: JSON.parse(env.files.get(copy[0])!) as SavedPracticeSession }
}

await test('until a recovery is finished, its copy and every backup wait, and the lesson goes on', async () => {
  const json = (await backups()).active
  const { env, key, picture } = await stoppedAfterCopy()
  for (const here of [env, relaunch(env)]) {
    here.faults.removeFails = isItemFile
    const before = JSON.stringify([...here.files].filter(([uri]) => !uri.includes('picked-')))
    for (const [what, run] of Object.entries({
      delete: () => here.library.deleteDrawing(picture.sessionId),
      edit: () => here.library.saveDrawing({ ...picture, strokes: [ink(9)] }, openDrawingLease(picture.sessionId, picture)),
      restore: () => restore(here, json), 'back up': () => share(here),
    })) {
      const error = await withinTurns(run().then(() => null, (cause: unknown) => cause), what)
      assert.ok(isLibraryReplayRepairError(error) && error.reason === 'pending-operation', `${what}: ${String(error)}`)
    }
    assert.equal(JSON.stringify([...here.files].filter(([uri]) => !uri.includes('picked-'))), before, 'nothing changed')
    const { drawing } = await withinTurns(here.lessons.readLessonAttempt(fish), 'Learn')
    assert.deepEqual(marks(drawing), [7])
    assert.equal(await here.lessons.saveLessonProgress(fish, 1, false, openDrawingLease(slotId, drawing), () => true), 'current')
  }
  // Then the copy is like any other picture: deleted, it is in Recently Deleted once, and the old key brings nothing back.
  clearFaults(env)
  assert.equal(await env.library.deleteDrawing(picture.sessionId), true)
  for (const here of [env, relaunch(env)]) {
    assert.equal(await here.library.restoreDeletedDrawing(key), 'missing')
    assert.deepEqual([await pictures(here), await kept(here)], [[], [[1, 2]]])
  }
})

await test('a copy that was drawn over completely before its recovery is finished is still the only one', async () => {
  // The app before this one doesn't hold the copy back, so it can be changed there.
  for (const retry of ['after a relaunch', 'as the first to get through'] as const) {
    const { env, key, file, picture } = await stoppedAfterCopy()
    env.files.set(file, JSON.stringify({ ...picture, strokes: [ink(9)], stickers: [], updatedAt: '2026-01-09T00:00:00.000Z' }))
    clearFaults(env)
    const here = relaunch(env)
    let outcome: string | undefined
    if (retry !== 'after a relaunch') {
      // Both reads before the Restore itself still can't finish it.
      let failures = 0
      here.faults.removeFails = (uri) => isItemFile(uri) && (failures += 1) <= 2
      outcome = await here.library.restoreDeletedDrawing(key)
      assert.deepEqual([outcome, failures > 2], ['copied', true])
    }
    assert.deepEqual([(await pictures(here)).map(marks), await kept(here)], [[[9]], []], retry)
    await here.library.restoreDeletedDrawing(key)
    assert.deepEqual([(await pictures(here)).map(marks), await kept(here)], [[[9]], []], retry)
  }
})

await test('two versions of one attempt in Recently Deleted never come back at the same ID, also after the lesson’s own Draw again', async () => {
  const plan = (env: Env) => [...env.files].filter(([uri]) => isItemFile(uri)).flatMap(([, raw]) => (JSON.parse(raw) as { deleted: { copy?: string } }).deleted.copy ?? [])
  async function twoVersions() {
    const env = nativeEnv()
    const version = (last: number, ms: number) => lessonDrawing([1, last], 2025, { updatedAt: `2025-01-01T01:00:00.00${ms}Z` })
    await save(env, { ...version(2, 0), sessionId: lessonArchiveId(version(2, 0)) })
    for (const drawing of [version(3, 0), version(4, 1)]) {
      await save(env, drawing)
      await env.library.deleteDrawing(slotId)
    }
    const keyOf = async (last: number) => (await items(env)).find(({ session }) => marks(session)![1] === last)!.key
    return { env, first: await keyOf(3), second: await keyOf(4) }
  }
  const stop = async (env: Env, key: string) => {
    env.faults.writeFails = (uri) => uri.startsWith(recordRoot)
    await assert.rejects(env.library.restoreDeletedDrawing(key))
    clearFaults(env)
    assert.equal(plan(env).length, 1, 'its ID is saved first')
  }
  const all = [[1, 2], [1, 3], [1, 4]]
  // The other version is recovered next to it.
  const { env, first, second } = await twoVersions()
  await saveLesson(env, newer, 1)
  await stop(env, first)
  const [reserved] = plan(env)
  assert.equal(await env.library.restoreDeletedDrawing(second), 'copied')
  const next = relaunch(env)
  assert.deepEqual([[...(await pictures(next)).map(marks), ...await kept(next)].sort(), (await pictures(next)).some(({ sessionId }) => sessionId === reserved)], [all, false])
  assert.equal(await next.library.restoreDeletedDrawing(first), 'copied')
  assert.deepEqual([(await pictures(next)).map(marks).sort(), (await pictures(next)).some(({ sessionId }) => sessionId === reserved), await kept(next)], [all, true, []])
  // A recovered picture that is deleted too still has its ID to come back to.
  const deleted = await twoVersions()
  await saveLesson(deleted.env, newer, 1)
  assert.equal(await deleted.env.library.restoreDeletedDrawing(deleted.first), 'copied')
  const picture = (await pictures(deleted.env)).find((drawing) => marks(drawing)![1] === 3)!
  await deleted.env.library.deleteDrawing(picture.sessionId)
  assert.equal(await deleted.env.library.restoreDeletedDrawing(deleted.second), 'copied')
  const back = (await items(deleted.env)).find(({ session }) => session.sessionId === picture.sessionId)!
  assert.equal(await deleted.env.library.restoreDeletedDrawing(back.key), 'restored')
  assert.deepEqual((await pictures(deleted.env)).map(marks).sort(), all)
  // Or it goes back into the lesson, and Draw again archives it at the next free time, which is the one the first has saved.
  const again = await twoVersions()
  await saveLesson(again.env, newer, 1)
  await stop(again.env, again.first)
  await again.env.library.deleteDrawing(slotId)
  assert.equal(await again.env.library.restoreDeletedDrawing(again.second), 'restored')
  await drawAgain(again.env)
  const later = relaunch(again.env)
  assert.deepEqual([...(await pictures(later)).map(marks), ...await kept(later)].sort(), [...all, [7]])
})

await test('a second stopped try names the same copy, or a new one when the first is damaged, and is finished the same way', async () => {
  // The ID that was taken when the first try saved its own is free by the second.
  const env = nativeEnv()
  const archive = { ...older, strokes: [ink(1)], stickers: [], sessionId: lessonArchiveId(older) }
  env.files.set(photo, png)
  await save(env, archive)
  await saveLesson(env, older, 2)
  await env.library.deleteDrawing(slotId)
  await saveLesson(env, newer, 1)
  const key = (await items(env))[0].key
  env.faults.writeFails = (uri) => uri.startsWith(recordRoot)
  await assert.rejects(env.library.restoreDeletedDrawing(key))
  clearFaults(env)
  const named = () => [...env.files].filter(([uri]) => isItemFile(uri)).flatMap(([, raw]) => (JSON.parse(raw) as { deleted: { copy?: string } }).deleted.copy ?? [])
  const [first] = named()
  const committed = await env.library.readDrawing(archive.sessionId)
  assert.equal(await env.library.deleteLeasedDrawing(openDrawingLease(archive.sessionId, committed), () => true), 'saved')
  env.faults.removeFails = isItemFile
  await assert.rejects(env.library.restoreDeletedDrawing(key))
  clearFaults(env)
  const next = relaunch(env)
  assert.deepEqual([(await pictures(next)).map(({ sessionId }) => sessionId), (await pictures(next)).map(marks), await kept(next)], [[first], [[1, 2]], []])
  // A damaged copy isn't one: the kept drawing stays, and gets another. Its two files then name two IDs.
  const damaged = await stoppedAfterCopy()
  damaged.env.files.set(damaged.file, '{torn')
  damaged.env.files.delete(`${damaged.file}.previous`)
  clearFaults(damaged.env)
  assert.deepEqual(await kept(damaged.env), [[1, 2]])
  damaged.env.faults.removeFails = isItemFile
  await assert.rejects(damaged.env.library.restoreDeletedDrawing(damaged.key))
  assert.equal([...damaged.env.files.keys()].filter(isItemFile).length, 2)
  clearFaults(damaged.env)
  const after = relaunch(damaged.env)
  assert.deepEqual(await kept(after), [])
  assert.deepEqual((await after.native.previousWorkStorage.loadPreviousWorkSessions(() => true, () => undefined)).filter(({ sessionId }) => sessionId !== slotId).map(marks), [[1, 2]])
  assert.equal(after.files.get(damaged.file), '{torn')
})

await test('a later deletion of the same drawing isn’t taken for the one that came back', async () => {
  const { env } = await stoppedAfterCopy()
  clearFaults(env)
  const [file] = [...env.files.keys()].filter((uri) => isItemFile(uri) && uri.endsWith('.again.json'))
  const value = JSON.parse(env.files.get(file)!)
  delete value.deleted.copy
  value.deleted.at = '2099-01-01T00:00:00.000Z'
  env.files.set(file.replace('.again.json', '.json'), JSON.stringify(value))
  const next = relaunch(env)
  assert.deepEqual([(await pictures(next)).map(marks), await kept(next)], [[[1, 2]], [[1, 2]]])
})

await test('a damaged archive, or a damaged file at the kept drawing’s other name, doesn’t stop a recovery', async () => {
  const env = await restarted()
  const archive = `${recordRoot}${drawingRecordFileName(lessonArchiveId(older))}`
  env.files.set(archive, '{torn')
  const [file] = [...env.files.keys()].filter(isItemFile)
  env.files.set(file.replace(/\.json$/, '.again.json'), '{torn')
  assert.equal(await env.library.restoreDeletedDrawing((await items(env))[0].key), 'copied')
  assert.equal(env.files.get(archive), '{torn')
  assert.deepEqual([...env.files.keys()].filter(isItemFile), [])
  const found = await env.native.previousWorkStorage.loadPreviousWorkSessions(() => true, () => undefined)
  assert.deepEqual(found.map(marks).sort(), [[1, 2], [7]])
})

await test('a photo that goes missing before a recovery is finished is put back first, and its copy isn’t given up before that', async () => {
  const { env } = await stoppedAfterCopy()
  clearFaults(env)
  env.files.delete(photo)
  const next = relaunch(env)
  next.faults.writeFails = (uri) => uri.includes('recently-deleted-photo/')
  assert.equal((await kept(next)).length, 1, 'it stays until then')
  assert.ok([...next.files.keys()].some((uri) => uri.includes(recentlyDeletedPhotoPrefix)))
  clearFaults(next)
  assert.deepEqual([(await pictures(next)).map(marks), await kept(next), next.files.get(photo)], [[[1, 2]], [], png])
  // Lost for good, with its copy: the picture is in My drawings, so it isn't a deleted drawing any more.
  const lost = (await stoppedAfterCopy()).env
  clearFaults(lost)
  for (const uri of [...lost.files.keys()]) if (uri === photo || uri.includes(recentlyDeletedPhotoPrefix)) lost.files.delete(uri)
  assert.deepEqual([(await pictures(relaunch(lost))).map(marks), await kept(relaunch(lost))], [[[1, 2]], []])
})

await test('a full device keeps it in Recently Deleted, and a lost photo is never passed over', async () => {
  const full = await restarted()
  const free = full.fileSystem.getFreeDiskStorageAsync
  full.fileSystem.getFreeDiskStorageAsync = async () => 1000
  const error = await full.library.restoreDeletedDrawing((await items(full))[0].key).catch((cause: unknown) => cause)
  assert.ok(isLibraryReplayRepairError(error) && error.reason === 'insufficient-space', String(error))
  full.fileSystem.getFreeDiskStorageAsync = free
  assert.deepEqual([await pictures(full), await kept(full)], [[], [[1, 2]]])
  const lost = await restarted()
  lost.files.delete(photo)
  for (const uri of lost.files.keys()) if (uri.includes(recentlyDeletedPhotoPrefix)) lost.files.delete(uri)
  assert.equal(await lost.library.restoreDeletedDrawing((await items(lost))[0].key), 'photo-lost')
  assert.deepEqual([await pictures(lost), await kept(lost)], [[], [[1, 2]]])
})

await test('a picture that already has every mark is the copy, and one in Recently Deleted keeps its place', async () => {
  for (const archiveStays of [true, false]) {
    const env = nativeEnv()
    env.files.set(photo, png)
    await saveLesson(env, older, 2)
    // Draw again left this picture, and a backup put the same drawing in the lesson again.
    await save(env, { ...older, sessionId: lessonArchiveId(older), ...(archiveStays ? {} : { strokes: [ink(1)] }) })
    await env.library.deleteDrawing(slotId)
    if (!archiveStays) await env.library.deleteDrawing(lessonArchiveId(older))
    await saveLesson(env, newer, 1)
    for (const { key } of await items(env)) assert.ok(['copied', 'restored'].includes(await env.library.restoreDeletedDrawing(key)))
    assert.deepEqual([(await pictures(relaunch(env))).map(marks).sort(), await kept(env), stepOf(env)], [archiveStays ? [[1, 2]] : [[1], [1, 2]], [], 1])
  }
})

/** The two file names of the one drawing here, the second last. */
const namesOf = (env: Env) => {
  const [file] = [...env.files.keys()].filter(isItemFile)
  const base = file.replace(/(\.again)?\.json$/, '')
  return [`${base}.json`, `${base}.again.json`]
}
/** Both the photo and the copy of it that was kept are gone. */
const losePhoto = (env: Env, uri = photo) => {
  for (const [name, raw] of [...env.files]) if (name === uri || (name.includes(recentlyDeletedPhotoPrefix) && raw.includes(uri.slice(docs.length)))) env.files.delete(name)
}
const approve = (item: Awaited<ReturnType<typeof items>>[number]) => ({ item, isCurrent: () => true })

await test('from either file name, stopped at any write, the drawing is never in both places', async () => {
  for (const name of [0, 1]) {
    const start = await restarted()
    const names = namesOf(start)
    const raw = start.files.get(names[0])!
    start.files.delete(names[0])
    start.files.set(names[name], raw)
    const [{ key }] = await items(start)
    for (let at = 1; at < 80; at += 1) {
      const env = copyOf(start)
      let writes = 0
      const fails = () => (writes += 1) >= at
      Object.assign(env.faults, { writeFails: fails, setFails: fails, removeFails: fails, copyFails: fails })
      await env.library.restoreDeletedDrawing(key).catch(() => undefined)
      const next = relaunch(copyOf(env))
      assert.equal((await pictures(next)).length + (await kept(next)).length, 1, `name ${name}, stop at ${at}`)
      if (writes < at) break
    }
  }
})

await test('Remove for good stopped between its files, when only one of them names the picture that is back, leaves it in one place', async () => {
  const { env, key, file } = await stoppedAfterCopy()
  env.files.set(file, '{torn')
  env.files.delete(`${file}.previous`)
  clearFaults(env)
  const [item] = await items(env)
  env.faults.removeFails = isItemFile
  await assert.rejects(env.library.restoreDeletedDrawing(key))
  clearFaults(env)
  for (let at = 1; at <= 4; at += 1) {
    const device = copyOf(env)
    let removals = 0
    device.faults.removeFails = (uri) => isItemFile(uri) && (removals += 1) >= at
    await device.library.permanentlyRemoveDeleted({ kind: 'drawing', item }, () => true).catch(() => undefined)
    const next = relaunch(device)
    const found = await next.native.previousWorkStorage.loadPreviousWorkSessions(() => true, () => undefined)
    assert.deepEqual([found.map(marks).sort(), await kept(next), next.files.get(file)], [[[1, 2], [7]], [], '{torn'], `stop at ${at}`)
  }
})

await test('when one photo of a picture that is back is lost, the others are put back before their copies go', async () => {
  const star = `${docs}tracebuddy-uploads/star.png`
  for (const finish of ['a relaunch', 'Restore', 'Remove for good'] as const) {
    const env = nativeEnv()
    env.files.set(photo, png)
    env.files.set(star, png)
    await saveLesson(env, { ...older, stickers: [...older.stickers, { ...older.stickers[0], x: 200, uri: star }] }, 2)
    await env.library.deleteDrawing(slotId)
    await saveLesson(env, newer, 1)
    const [item] = await items(env)
    env.faults.removeFails = isItemFile
    await assert.rejects(env.library.restoreDeletedDrawing(item.key))
    losePhoto(env)
    env.files.delete(star)
    const next = relaunch(env)
    if (finish !== 'a relaunch') {
      // The read before it can't finish it.
      let failures = 0
      next.faults.removeFails = (uri) => isItemFile(uri) && (failures += 1) <= 2
      if (finish === 'Restore') assert.equal(await next.library.restoreDeletedDrawing(item.key), 'copied')
      else assert.equal(await next.library.permanentlyRemoveDeleted({ kind: 'drawing', item }, () => true).catch(() => next.library.permanentlyRemoveDeleted({ kind: 'drawing', item }, () => true)), 'removed')
    } else clearFaults(next)
    clearFaults(next)
    assert.deepEqual([(await pictures(next)).map(marks), await kept(next), next.files.get(star), next.files.has(photo)], [[[1, 2]], [], png, false], finish)
    assert.deepEqual([...next.files.keys()].filter((uri) => uri.includes(recentlyDeletedPhotoPrefix)), [])
  }
})

await test('while the copy can’t be read, the copy waits and the lesson goes on', async () => {
  const { env, key, file, picture } = await stoppedAfterCopy()
  clearFaults(env)
  const next = relaunch(env)
  const before = [...next.files.keys()].filter(isItemFile)
  const shown = copyOf(env)
  shown.files.delete(file)
  shown.files.delete(`${file}.previous`)
  const [item] = await items(shown)
  next.faults.readFails = (uri) => uri.startsWith(file)
  const { drawing } = await withinTurns(next.lessons.readLessonAttempt(fish), 'Learn')
  assert.deepEqual(marks(drawing), [7])
  assert.equal(await next.lessons.saveLessonProgress(fish, 1, false, openDrawingLease(slotId, drawing), () => true), 'current')
  const storage = next.native.previousWorkStorage
  const error = await storage.queuePreviousWorkWrite(() => storage.admitSessionInQueue(picture.sessionId)).then(() => null, (cause: unknown) => cause)
  assert.ok(isLibraryReplayRepairError(error) && error.reason === 'pending-operation' && error.targetSessionIds?.includes(picture.sessionId), String(error))
  await assert.rejects(next.library.permanentlyRemoveDeleted({ kind: 'drawing', item }, () => true), 'nothing shows yet whether its photos are needed')
  await next.library.deleteDrawing(slotId)
  before.push(...[...next.files.keys()].filter((uri) => isItemFile(uri) && !before.includes(uri)))
  await assert.rejects(next.library.restoreDeletedDrawing(key), 'it never makes a second one instead')
  assert.deepEqual([...next.files.keys()].filter(isItemFile).sort(), before.sort(), 'both files stay until the copy can be read')
  clearFaults(next)
  assert.deepEqual([(await pictures(next)).map(marks), await kept(next)], [[[1, 2]], [[7]]])
})

await test('while the file that names the copy can’t be read, Restore makes no second one', async () => {
  const { env, key } = await stoppedAfterCopy()
  clearFaults(env)
  const next = relaunch(env)
  const [, plan] = namesOf(next)
  next.faults.readFails = (uri) => uri === plan
  await assert.rejects(next.library.restoreDeletedDrawing(key))
  assert.equal((await pictures(next)).length, 1)
  clearFaults(next)
  assert.deepEqual([(await pictures(next)).map(marks), await kept(next)], [[[1, 2]], []], 'the next read finishes it')
})

await test('the same drawing deleted again after it came back as a picture is its own deletion', async () => {
  const env = await restarted()
  const [{ key }] = await items(env)
  assert.equal(await env.library.restoreDeletedDrawing(key), 'copied')
  await env.library.deleteDrawing(slotId)
  await save(env, older)
  await env.library.deleteDrawing(slotId)
  const again = (await items(env)).find(({ session }) => marks(session)![0] === 1)!
  let failures = 0
  env.faults.removeFails = (uri) => isItemFile(uri) && (failures += 1) === 1
  await assert.rejects(env.library.restoreDeletedDrawing(again.key))
  assert.deepEqual((await env.library.readRecentlyDeleted()).copied, [], 'it went back into the lesson this time')
  assert.deepEqual(marks(await env.library.readDrawing(slotId)), [1, 2])
})

await test('a copy next to another picture of the same attempt has a time of its own, in its ID and in the picture', async () => {
  const env = await restarted()
  const archive = { ...older, strokes: [ink(1)], stickers: [], sessionId: lessonArchiveId(older) }
  await save(env, archive)
  assert.equal(await env.library.restoreDeletedDrawing((await items(env))[0].key), 'copied')
  const copy = (await pictures(env)).find(({ sessionId }) => sessionId !== archive.sessionId)!
  const { endedAt } = lessonArchiveParts(copy.sessionId)!
  assert.deepEqual([marks(copy), endedAt === older.updatedAt], [[1, 2], false], 'no two pictures of one attempt end at the same time')
  assert.equal(copy.updatedAt, endedAt)
})

/** A drawing that isn't a lesson, with a photo of its own that is lost. */
async function lostPicture(env: Env) {
  const uri = `${docs}tracebuddy-uploads/hat.png`
  env.files.set(uri, png)
  await save(env, { ...lessonDrawing([4], 2024), sessionId: 'hat', stickers: [{ ...older.stickers[0], uri }] })
  await env.library.deleteDrawing('hat')
  losePhoto(env, uri)
  return (await items(env)).find(({ session }) => session.sessionId === 'hat')!
}

await test('rule (a): one relaunch finishes a lesson’s copy, a marks-only restore and an interrupted delete together', async () => {
  const env = await restarted()
  const hat = await lostPicture(env)
  const cat = { ...lessonDrawing([6], 2023), sessionId: 'cat' }
  await save(env, cat)
  const beforeDelete = new Map(env.files)
  await env.library.deleteDrawing('cat')
  for (const [uri, raw] of beforeDelete) if (!env.files.has(uri)) env.files.set(uri, raw) // Stopped before it left My drawings.
  const lesson = (await items(copyOf(env))).find(({ session }) => session.sessionId === slotId)!
  env.faults.removeFails = isItemFile
  const marksOnly = await env.library.restoreDeletedDrawing(hat.key, approve(hat)).then(() => 'done', () => 'stopped')
  const copied = await env.library.restoreDeletedDrawing(lesson.key).then(() => 'done', () => 'stopped')
  assert.deepEqual([marksOnly, copied], ['stopped', 'stopped'])
  clearFaults(env)
  const next = relaunch(env)
  const found = await gallery(next)
  assert.deepEqual([found.map(marks).sort(), await kept(next), [...next.files.keys()].filter((uri) => uri.includes('/repair/'))], [[[1, 2], [4], [6], [7]], [], []])
  assert.deepEqual([found.find(({ sessionId }) => sessionId === 'hat')!.stickers, stepOf(next)], [[], 1])
})

await test('rule (b): a marks-only decision counts for the same deletion under either file name', async () => {
  // The list showed one name, and the file has the other by the time of the decision.
  for (const from of [0, 1]) {
    const env = nativeEnv()
    const shown = await lostPicture(env)
    const names = namesOf(env)
    const raw = env.files.get(names[0])!
    env.files.delete(names[0])
    env.files.set(names[1 - from], raw)
    const item = { ...shown, key: names[from].slice(names[from].lastIndexOf('/') + 1) }
    const start = copyOf(env)
    assert.equal(await env.library.restoreDeletedDrawing(item.key, approve(item)), 'restored')
    assert.deepEqual([(await gallery(env)).map(marks), await kept(env)], [[[4]], []])
    // Or the file moves after the decision was saved and the drawing written.
    start.faults.removeFails = isItemFile
    await assert.rejects(start.library.restoreDeletedDrawing(item.key, approve(item)))
    clearFaults(start)
    start.files.delete(names[1 - from])
    start.files.set(names[from], raw)
    const next = relaunch(start)
    // The decision also stays while the file can't be read.
    next.faults.readFails = (uri) => uri === names[from]
    await gallery(next)
    clearFaults(next)
    const after = relaunch(next)
    assert.deepEqual([(await gallery(after)).map(marks), await kept(after), [...after.files.keys()].filter((uri) => uri.includes('/repair/'))], [[[4]], [], []], `renamed to ${from}`)
  }
})

await test('rule (c): marks without the photo come back as a picture beside a newer attempt, stopped at any write', async () => {
  const start = await restarted()
  losePhoto(start)
  const before = await lessonNow(start)
  const [item] = await items(start)
  assert.equal(item.photo, 'marks-only')
  assert.equal(await start.library.restoreDeletedDrawing(item.key), 'photo-lost')
  let asked = 0
  const late = copyOf(start)
  assert.equal(await late.library.restoreDeletedDrawing(item.key, { item, isCurrent: () => (asked += 1) < 3 }), 'changed', 'leaving before the write stops it')
  assert.deepEqual([await pictures(late), await kept(late)], [[], [[1, 2]]])
  const seen = new Set<string>()
  for (const kind of ['stops', 'one write fails', 'a move loses its answer'] as const) {
    for (let at = 1; at < 80; at += 1) {
      const env = copyOf(start)
      let writes = 0
      const fails = () => kind === 'stops' ? (writes += 1) >= at : (writes += 1) === at
      if (kind === 'a move loses its answer') env.faults.moveLost = fails
      else Object.assign(env.faults, { writeFails: fails, setFails: fails, removeFails: fails, copyFails: fails })
      const outcome = await env.library.restoreDeletedDrawing(item.key, approve(item)).catch(() => 'failed')
      seen.add(outcome)
      const next = relaunch(env)
      const label = `${kind} at ${at}`
      const left = await items(next)
      if (left.length > 0) assert.equal(await next.library.restoreDeletedDrawing(left[0].key, approve(left[0])), 'copied', label)
      const found = await pictures(next)
      assert.deepEqual([found.map(marks), found.map(({ stickers }) => stickers), await kept(next), await lessonNow(next)], [[[1, 2]], [[]], [], before], label)
      if (writes < at) break
    }
  }
  assert.deepEqual([...seen].sort(), ['copied', 'failed'])
})

/** The backup an app without attempt records makes. */
function withoutRecords(json: string) {
  const backup = JSON.parse(json)
  delete backup.envelopeVersion
  delete backup.lessonAttempts
  return JSON.stringify(backup)
}
/** The older attempt, as a backup has it while it is the lesson, and after Draw again with or without a newer drawing. */
async function backups() {
  const other = nativeEnv()
  other.files.set(photo, png)
  await saveLesson(other, older, 2)
  const active = await share(other)
  await drawAgain(other)
  const archivedAlone = await share(other)
  await saveLesson(other, lessonDrawing([8], 2091), 3)
  return { active, archivedAlone, archived: await share(other) }
}

await test('a backup never brings the older attempt out of Recently Deleted, active or archived, and the newer one is at its own step', async () => {
  const files = await backups()
  for (const [form, file] of Object.entries(files)) {
    for (const json of [file, withoutRecords(file)]) {
      for (const here of ['a newer attempt', 'an empty lesson'] as const) {
        const env = await restarted()
        if (here === 'an empty lesson') {
          await env.library.deleteDrawing(slotId)
          const extra = (await items(env)).find(({ session }) => marks(session)![0] === 7)!
          for (const [uri, raw] of [...env.files]) if (isItemFile(uri) && raw.includes(extra.session.createdAt)) env.files.delete(uri)
        }
        const label = `${form}${json === file ? '' : ' without records'}, ${here}`
        const result = await restore(env, json)
        assert.equal(result.recentlyDeleted, 1, label)
        assert.match(drawingRestoreText(result).message, /Left out 1 drawing because it’s in Recently Deleted on this device\..*To bring it back, open Recently Deleted in Grown-ups\./s, label)
        const { drawing, progress } = await relaunch(env).lessons.readLessonAttempt(fish)
        // The backup's own newer attempt was drawn later than the one here, so it is the lesson and the one here a picture.
        const [lesson, step, others] = form === 'archived' ? [[8], 3, here === 'a newer attempt' ? [[7]] : []] : here === 'a newer attempt' ? [[7], 1, []] : [undefined, 0, []]
        assert.deepEqual([marks(drawing), progress.stepByLessonId[fish.id] ?? 0, (await pictures(env)).map(marks), await kept(env)], [lesson, step, others, [[1, 2]]], label)
        // It can still be recovered, next to whatever the lesson has now.
        const outcome = await env.library.restoreDeletedDrawing((await items(env))[0].key)
        assert.equal(outcome, lesson ? 'copied' : 'restored', label)
        const after = await relaunch(env).lessons.readLessonAttempt(fish)
        assert.deepEqual([marks(after.drawing), after.progress.stepByLessonId[fish.id]], lesson ? [lesson, step] : [[1, 2], 2], label)
      }
    }
  }
})

await test('a backup read while a recovery is unfinished, or after it, leaves one older picture and the lesson as it was', async () => {
  const { active, archivedAlone } = await backups()
  for (const json of [active, withoutRecords(active), archivedAlone, withoutRecords(archivedAlone)]) {
    for (const stopped of ['before the copy', 'after the copy', 'not'] as const) {
      const env = await restarted()
      const before = (await lessonNow(env))[0]
      const key = (await items(env))[0].key
      if (stopped === 'before the copy') env.faults.writeFails = (uri) => uri.startsWith(recordRoot)
      if (stopped === 'after the copy') env.faults.removeFails = isItemFile
      const outcome = await env.library.restoreDeletedDrawing(key).catch(() => 'failed')
      assert.equal(outcome, stopped === 'not' ? 'copied' : 'failed')
      clearFaults(env)
      for (const here of [env, relaunch(copyOf(env))]) {
        const result = await restore(here, json)
        assert.deepEqual([result.added, result.conflicts, result.recentlyDeleted], [0, 0, stopped === 'before the copy' ? 1 : undefined], stopped)
        assert.deepEqual([(await pictures(here)).length + (await kept(here)).length, (await lessonNow(here))[0], stepOf(here)], [1, before, 1], stopped)
        assert.ok(['copied', 'missing'].includes(await here.library.restoreDeletedDrawing(key)))
        const [picture, ...more] = await pictures(relaunch(here))
        assert.deepEqual([marks(picture), lessonArchiveParts(picture.sessionId)?.createdAt, more, await kept(here)], [[1, 2], older.createdAt, [], []], stopped)
      }
    }
  }
})

await test('#195: a damaged lesson file exposing a stale earlier attempt never lets Draw again or Restore duplicate a deleted archive', async () => {
  for (const variant of ['step > 0', 'step 0', 'older progress'] as const) {
    const env = nativeEnv()
    env.files.set(photo, png)
    await saveLesson(env, older, 2)
    await drawAgain(env)
    const [archive] = await pictures(env)
    const colored: SavedPracticeSession = {
      ...archive, strokes: [...archive.strokes, ink(3)], updatedAt: '2026-01-09T00:00:00.000Z',
    }
    await save(env, colored)
    if (variant === 'step 0') await save(env, newer)
    else await saveLesson(env, newer, 2)
    const backup = await share(env)
    if (variant === 'older progress') {
      // An older app drops lessonAttempts when writing plain step progress.
      env.kv.set(learningProgressKey, JSON.stringify({ version: 1, completedLessonIds: [], stepByLessonId: { [fish.id]: 2 } }))
    }
    const slotFile = recordRoot + drawingRecordFileName(slotId)
    if (variant === 'step 0') assert.equal(await env.library.deleteDrawing(archive.sessionId), true, variant)
    env.files.set(slotFile, '{torn')
    env.files.delete(`${slotFile}.previous`)
    env.kv.set(previousWorkSessionKey(slotId), JSON.stringify({ ...colored, sessionId: slotId, updatedAt: older.updatedAt }))
    if (variant !== 'step 0') assert.equal(await env.library.deleteDrawing(archive.sessionId), true, variant)
    // Learn must not open the stale fallback copy, and Draw again must not re-archive it or destroy the damaged file.
    await assert.rejects(relaunch(env).lessons.readLessonAttempt(fish), isUnreadableDrawingRecordError, `${variant}: Learn stays blocked`)
    const lease = openDrawingLease(slotId, await env.library.readDrawing(slotId))
    await assert.rejects(env.lessons.restartSavedLesson(fish, lease, () => true), isUnreadableDrawingRecordError, `${variant}: Draw again refuses damaged slot`)
    assert.deepEqual([await pictures(env), await kept(env), env.files.get(slotFile)], [[], [[1, 2, 3]], '{torn'], `${variant}: deleted archive stays only in Recently Deleted`)
    // Restoring from Recently Deleted brings the archive back cleanly without colliding or duplicating.
    const restored = copyOf(env)
    assert.equal(await restored.library.restoreDeletedDrawing((await items(restored))[0].key), 'restored', variant)
    assert.deepEqual([(await pictures(restored)).map(marks), await kept(restored)], [[[1, 2, 3]], []], `${variant}: recovered cleanly`)
    // Restoring a backup over the damaged slot brings back the newer attempt without reviving the deleted archive.
    const repaired = copyOf(env)
    const result = await restore(repaired, backup)
    assert.equal(result.recentlyDeleted, 1, `${variant}: backup leaves deleted archive out`)
    assert.deepEqual([(await pictures(repaired)).map(marks), await kept(repaired)], [[], [[1, 2, 3]]], `${variant}: backup does not revive deleted archive`)
    const reopened = await relaunch(repaired).lessons.readLessonAttempt(fish)
    assert.deepEqual(marks(reopened.drawing), [7], `${variant}: newer attempt is restored`)
  }
})

await test('#195: an interrupted Draw again on an unfinished lesson settles before the archive is edited or deleted', async () => {
  const env = nativeEnv()
  env.files.set(photo, png)
  await saveLesson(env, older, 2)
  let writes = 0
  env.faults.removeFails = () => (writes += 1) >= 1
  await assert.rejects(env.lessons.restartSavedLesson(fish, openDrawingLease(slotId, await env.library.readDrawing(slotId)), () => true))
  clearFaults(env)
  // Both slot and archive exist on disk after the interrupted restart of an unfinished lesson.
  const archiveId = lessonArchiveId(older)
  assert.ok(env.files.has(recordRoot + drawingRecordFileName(archiveId)))
  assert.ok(env.files.has(recordRoot + drawingRecordFileName(slotId)))
  // Loading My drawings settles the interrupted unfinished restart to a single tile (settleInterruptedRestarts).
  const loaded = copyOf(env)
  assert.deepEqual((await gallery(loaded)).map(({ sessionId }) => sessionId), [archiveId], 'gallery settles unfinished interrupted restart')
  assert.equal(await loaded.library.readDrawing(slotId), null, 'slot settled on gallery load')
  // Opening or deleting the archive settles the slot so a later Draw again cannot duplicate the deleted archive.
  const edited = copyOf(env)
  const opened = (await edited.lessons.readDrawingToOpen(archiveId))!
  await save(edited, { ...opened, strokes: [...opened.strokes, ink(3)], updatedAt: '2026-01-09T00:00:00.000Z' })
  await save(edited, { ...opened, updatedAt: '2026-01-09T00:01:00.000Z' })
  assert.equal(await edited.library.deleteDrawing(archiveId), true)
  assert.equal(await edited.library.readDrawing(slotId), null, 'slot settled before archive edit/delete')
  assert.deepEqual([(await gallery(edited)).map(marks), await kept(edited)], [[], [[1, 2]]])
  // Direct delete without opening also settles the unfinished restart slot.
  assert.equal(await env.library.deleteDrawing(archiveId), true)
  assert.equal(await env.library.readDrawing(slotId), null, 'slot settled on direct delete')
  assert.deepEqual([(await gallery(env)).map(marks), await kept(env)], [[], [[1, 2]]])
})

await test('#202 finding 1: deleting a damaged lesson tile and restoring it leaves a healthy lesson that opens and supports Draw again', async () => {
  const env = nativeEnv()
  env.files.set(photo, png)
  await saveLesson(env, older, 2)
  await drawAgain(env)
  const [archive] = await pictures(env)
  await saveLesson(env, newer, 2)
  const slotFile = recordRoot + drawingRecordFileName(slotId)
  env.files.set(slotFile, '{torn')
  env.files.delete(`${slotFile}.previous`)
  env.kv.set(previousWorkSessionKey(slotId), JSON.stringify(older))
  assert.equal(await env.library.deleteDrawing(archive.sessionId), true)
  assert.equal(await env.library.deleteDrawing(slotId), true)
  const slotItem = (await items(env)).find(({ session }) => session.sessionId === slotId)!
  assert.equal(await env.library.restoreDeletedDrawing(slotItem.key), 'restored')
  const reopened = await relaunch(env).lessons.readLessonAttempt(fish)
  assert.deepEqual(marks(reopened.drawing), [1, 2], 'healthy restored lesson opens in Learn')
  // Even restoring the deleted archive alongside the restored healthy lesson keeps Learn open (withRecoveredLesson).
  const bothRestored = copyOf(env)
  const bothArchiveItem = (await items(bothRestored)).find(({ session }) => session.sessionId === archive.sessionId)!
  assert.equal(await bothRestored.library.restoreDeletedDrawing(bothArchiveItem.key), 'restored')
  assert.deepEqual(marks((await relaunch(bothRestored).lessons.readLessonAttempt(fish)).drawing), [1, 2], 'Learn stays open after archive also returns')
  await drawAgain(env)
  const archived = await pictures(relaunch(env))
  assert.deepEqual(archived.map(marks), [[1, 2]], 'Draw again succeeds on the healthy restored lesson')
  assert.notEqual(archived[0].sessionId, archive.sessionId, 'Draw again skips the Recently Deleted archive ID')
  const archiveItem = (await items(env)).find(({ session }) => session.sessionId === archive.sessionId)!
  assert.equal(await env.library.restoreDeletedDrawing(archiveItem.key), 'restored', 'deleted archive still restores cleanly')
})

await test('#202 finding 2: an older app’s Draw again onto a Recently Deleted archive ID keeps the deletion unless the live copy has new marks, crash-safely', async () => {
  // Side A: Recently Deleted covers live (equal marks with newer edit date, or colored [1,2,3] vs uncolored stale [1,2]) -> keep the deletion and remove the stale live archive.
  for (const staleHasExtraMark of [true, false] as const) {
    const env = nativeEnv()
    env.files.set(photo, png)
    await saveLesson(env, older, 2)
    await drawAgain(env)
    const [archive] = await pictures(env)
    const colored: SavedPracticeSession = {
      ...archive, strokes: [...archive.strokes, ink(3)], updatedAt: '2026-01-09T00:00:00.000Z',
    }
    await save(env, colored)
    await saveLesson(env, newer, 2)
    const slotFile = recordRoot + drawingRecordFileName(slotId)
    env.files.set(slotFile, '{torn')
    env.files.delete(`${slotFile}.previous`)
    const stale = staleHasExtraMark ? { ...colored, sessionId: slotId, updatedAt: older.updatedAt } : older
    env.kv.set(previousWorkSessionKey(slotId), JSON.stringify(stale))
    assert.equal(await env.library.deleteDrawing(archive.sessionId), true)
    // An older build runs Draw again on the stale slot, writing directly onto the deleted archive's ID.
    const old = olderApp(env)
    const slot = (await old.native.previousWorkStorage.readPreviousWorkSession(slotId))!
    assert.equal(await old.lessons.restartSavedLesson(fish, slot, () => true), true)
    // Also verify crash safety: stopping at each removal write still settles cleanly on relaunch.
    const archiveFile = recordRoot + drawingRecordFileName(archive.sessionId)
    for (let stopAt = 1; stopAt <= 3; stopAt += 1) {
      const interrupted = copyOf(env)
      let removals = 0
      interrupted.faults.removeFails = (uri) => uri.startsWith(archiveFile) && (removals += 1) >= stopAt
      await gallery(interrupted)
      clearFaults(interrupted)
      const after = relaunch(interrupted)
      assert.deepEqual([(await pictures(after)).map(marks), await kept(after)], [[], [[1, 2, 3]]], `staleHasExtraMark=${staleHasExtraMark} stopAt=${stopAt}`)
      assert.ok(after.files.has(photo), 'photo stays intact')
    }
    // Clean settle keeps the colored drawing in Recently Deleted and removes the stale live copy; Restore still brings it back.
    const next = relaunch(env)
    assert.deepEqual([(await pictures(next)).map(marks), await kept(next)], [[], [[1, 2, 3]]], `staleHasExtraMark=${staleHasExtraMark}`)
    assert.equal(await next.library.restoreDeletedDrawing((await items(next))[0].key), 'restored')
    assert.deepEqual([(await pictures(relaunch(next))).map(marks), await kept(relaunch(next))], [[[1, 2, 3]], []])
  }

  // Side B: Live copy at the deleted archive ID has real new marks that Recently Deleted lacks -> keep the fuller live copy in My drawings and remove the redundant Recently Deleted entry, crash-safely.
  const newerLive = nativeEnv()
  newerLive.files.set(photo, png)
  await saveLesson(newerLive, older, 2)
  await drawAgain(newerLive)
  const [deletedArchive] = await pictures(newerLive)
  assert.equal(await newerLive.library.deleteDrawing(deletedArchive.sessionId), true)
  // Older app writes a fuller version [1, 2, 3] at the deleted archive's ID (and loses the live photo file so settle must restore it from Recently Deleted first).
  const fuller: SavedPracticeSession = { ...deletedArchive, strokes: [...deletedArchive.strokes, ink(3)], updatedAt: '2026-01-09T00:00:00.000Z' }
  assert.equal(await olderApp(newerLive).native.previousWorkStorage.savePreviousWorkSession(fuller, () => true), true)
  newerLive.files.delete(photo)
  for (let stopAt = 1; stopAt <= 3; stopAt += 1) {
    const interrupted = copyOf(newerLive)
    let ops = 0
    const fail = () => (ops += 1) >= stopAt
    interrupted.faults.writeFails = (uri) => uri === photo && fail()
    interrupted.faults.removeFails = (uri) => isItemFile(uri) && fail()
    await gallery(interrupted)
    clearFaults(interrupted)
    const after = relaunch(interrupted)
    assert.deepEqual([(await pictures(after)).map(marks), await kept(after)], [[[1, 2, 3]], []], `liveHasNewMarks stopAt=${stopAt}`)
    assert.equal(after.files.get(photo), png, 'photo restored before Recently Deleted copy went')
  }
})

await test('#202 finding 3a: lessonSide treats an ended slot at step > 0 as hidden even after its archive is deleted', async () => {
  const env = nativeEnv()
  env.files.set(photo, png)
  await saveLesson(env, older, 2)
  await drawAgain(env)
  const [archive] = await pictures(env)
  // Save newer attempt with an earlier wall-clock timestamp than the stale copy (clock moved back).
  const earlierClockNewer = { ...newer, createdAt: '2025-01-01T00:30:00.000Z', updatedAt: '2025-01-01T00:31:00.000Z' }
  await saveLesson(env, earlierClockNewer, 2)
  const sameAttemptBackup = await share(env)
  // Unrelated newer attempt from another device that never knew about the local attempt.
  const other = nativeEnv()
  await saveLesson(other, lessonDrawing([9], 2095), 2)
  const unrelatedBackup = await share(other)
  // Tear the slot exposing stale `older` and delete `archive` so local archives are empty.
  const slotFile = recordRoot + drawingRecordFileName(slotId)
  env.files.set(slotFile, '{torn')
  env.files.delete(`${slotFile}.previous`)
  env.kv.set(previousWorkSessionKey(slotId), JSON.stringify(older))
  assert.equal(await env.library.deleteDrawing(archive.sessionId), true)
  // Unrelated newer backup must report a conflict instead of overwriting the damaged newer attempt.
  const conflicted = copyOf(env)
  const conflictResult = await restore(conflicted, unrelatedBackup)
  assert.equal(conflictResult.conflicts, 1, 'unrelated backup conflicts with hidden damaged attempt')
  assert.equal(conflicted.files.get(slotFile), '{torn', 'damaged slot stays intact on conflict')
  // Backup of the same newer attempt repairs the damaged slot even though its timestamp is earlier than stale `older`.
  const repaired = copyOf(env)
  const repairResult = await restore(repaired, sameAttemptBackup)
  assert.equal(repairResult.conflicts, 0, 'matching attempt repairs hidden damaged slot despite earlier clock')
  assert.deepEqual(marks((await relaunch(repaired).lessons.readLessonAttempt(fish)).drawing), [7])
})

await test('#202 finding 3b: lessonRestoreReplay avoids Recently Deleted IDs when archiving a displaced slot on replay', async () => {
  const env = nativeEnv()
  env.files.set(photo, png)
  await saveLesson(env, older, 2)
  const editedAt = '2025-01-01T02:00:00.000Z'
  // Diverges from `older` ([1, 2]) so replay's `archive()` must allocate `place.kind === 'own'` via `asOwnArchive`.
  const editedSlot: SavedPracticeSession = { ...older, strokes: [ink(1), ink(3)], updatedAt: editedAt }
  // Put a distinct version at `lessonArchiveId(editedSlot)` into Recently Deleted so its ID is reserved.
  const deletedArchive: SavedPracticeSession = { ...older, sessionId: lessonArchiveId(editedSlot), strokes: [ink(1), ink(4)], updatedAt: editedAt }
  await save(env, deletedArchive)
  assert.equal(await env.library.deleteDrawing(deletedArchive.sessionId), true)
  const other = nativeEnv()
  await saveLesson(other, newer, 2)
  const backup = await share(other)
  // Stop restore right after the intent is published and the planned archive is written, before the slot is replaced.
  let writes = 0
  env.faults.removeFails = (uri) => uri.includes(drawingRecordFileName(slotId)) && (writes += 1) >= 1
  await assert.rejects(restore(env, backup))
  clearFaults(env)
  // Simulate an older app replacing stroke 2 with stroke 3 in the slot before replay finishes.
  assert.equal(await olderApp(env).native.previousWorkStorage.savePreviousWorkSession(editedSlot, () => true), true)
  // Relaunch finishes replay; `editedSlot` must not overwrite `deletedArchive`'s reserved ID.
  const next = relaunch(env)
  const found = await pictures(next)
  assert.ok(found.some((item) => JSON.stringify(marks(item)) === JSON.stringify([1, 3])), 'replay archived the edited slot')
  assert.equal(found.some((item) => item.sessionId === deletedArchive.sessionId), false, 'replay skipped Recently Deleted archive ID')
  assert.equal(await next.library.restoreDeletedDrawing((await items(next))[0].key), 'restored', 'deleted archive still restores cleanly')
})

await test('#202 finding 3c & 4: Draw again skips Recently Deleted IDs without photo I/O, rejects on temporary read failures, and ignores corrupt Recently Deleted files', async () => {
  const env = nativeEnv()
  env.files.set(photo, png)
  await saveLesson(env, older, 2)
  // Interrupted Draw again leaves both slot and archive; older app removes a stroke from the archive, then new app deletes it.
  let removals = 0
  env.faults.removeFails = () => (removals += 1) >= 1
  await assert.rejects(env.lessons.restartSavedLesson(fish, openDrawingLease(slotId, await env.library.readDrawing(slotId)), () => true))
  clearFaults(env)
  const archiveId = lessonArchiveId(older)
  const archive = (await env.library.readDrawing(archiveId))!
  const trimmed: SavedPracticeSession = { ...archive, strokes: [ink(1)], updatedAt: '2026-01-09T00:00:00.000Z' }
  assert.equal(await olderApp(env).native.previousWorkStorage.savePreviousWorkSession(trimmed, () => true), true)
  assert.equal(await env.library.deleteDrawing(archiveId), true)
  const [keptFile] = [...env.files.keys()].filter(isItemFile)
  // Part 1 (Finding 4 - temporary read failure): rejects rather than silently reusing a readable entry's ID.
  const transient = copyOf(env)
  transient.faults.readFails = (uri) => uri === keptFile
  const transientLease = openDrawingLease(slotId, await transient.library.readDrawing(slotId))
  await assert.rejects(transient.lessons.restartSavedLesson(fish, transientLease, () => true), /recovery copy could not be read/, 'transient read failure blocks Draw again')
  assert.equal(transient.files.has(recordRoot + drawingRecordFileName(archiveId)), false, 'did not write over unreadable entry ID')
  // Part 2 (Round 2 Finding 2 - corrupt file): a corrupt Recently Deleted file cannot name or restore an ID, so Draw again still succeeds and skips readable reserved IDs.
  const withCorrupt = copyOf(env)
  withCorrupt.files.set(`${keptFile.slice(0, keptFile.lastIndexOf('/') + 1)}${recentlyDeletedPrefix}corrupt.json`, '{torn')
  await drawAgain(withCorrupt)
  const afterCorrupt = await pictures(relaunch(withCorrupt))
  assert.deepEqual(afterCorrupt.map(marks), [[1, 2]], 'corrupt Recently Deleted file does not block Draw again')
  assert.notEqual(afterCorrupt[0].sessionId, archiveId, 'still skipped the readable Recently Deleted archive ID')
  // Part 3 (Finding 4 - no photo I/O & Finding 3c - preserveLessonDrawing skips reserved ID): fail all photo reads/infos and verify Draw again still succeeds and picks a free ID.
  env.faults.readFails = (uri) => uri.includes('tracebuddy-uploads/') || uri.includes(recentlyDeletedPhotoPrefix)
  env.faults.infoFails = (uri) => uri.includes('tracebuddy-uploads/') || uri.includes(recentlyDeletedPhotoPrefix)
  await drawAgain(env)
  clearFaults(env)
  const found = await pictures(relaunch(env))
  assert.deepEqual(found.map(marks), [[1, 2]])
  assert.notEqual(found[0].sessionId, archiveId, 'preserveLessonDrawing skipped Recently Deleted ID')
  assert.equal(await env.library.restoreDeletedDrawing((await items(env))[0].key), 'restored', 'deleted archive still restores cleanly')
})

await test('#202 round 2 finding 3: an ended slot at step > 0 with a healthy file and no archive opens in Learn and allows Draw again (exists && step)', async () => {
  const env = nativeEnv()
  await saveLesson(env, { ...older, stickers: [] }, 2)
  await drawAgain(env)
  const [archive] = await pictures(env)
  await saveLesson(env, newer, 2)
  // Delete the archive so no archive of `older` is in My drawings, and replace the slot with a healthy (non-torn) copy of `older` while progress still has `older` in `ended` at step 2.
  assert.equal(await env.library.deleteDrawing(archive.sessionId), true)
  const slotFile = recordRoot + drawingRecordFileName(slotId)
  env.files.set(slotFile, JSON.stringify({ ...older, stickers: [] }))
  env.files.delete(`${slotFile}.previous`)
  // Without a visible archive or a damaged file, Learn opens and Draw again succeeds (fails if `exists && step` is changed to `if (step)`).
  const opened = await relaunch(env).lessons.readLessonAttempt(fish)
  assert.deepEqual([marks(opened.drawing), opened.progress.stepByLessonId[fish.id]], [[1, 2], 2], 'healthy ended slot without archive opens in Learn')
  await drawAgain(env)
  const archived = await pictures(relaunch(env))
  assert.deepEqual(archived.map(marks), [[1, 2]], 'Draw again succeeds on healthy ended slot without archive')
  assert.notEqual(archived[0].sessionId, archive.sessionId, 'Draw again still skips the deleted archive ID')
})

await test('#202 finding 5: a damaged lesson file over an older row of the same attempt blocks Learn, while a legacy-only row still opens', async () => {
  // Torn primary file over an older AsyncStorage row of the same attempt blocks Learn and Draw again and keeps `{torn`.
  const torn = nativeEnv()
  await saveLesson(torn, older, 2)
  const slotFile = recordRoot + drawingRecordFileName(slotId)
  torn.files.set(slotFile, '{torn')
  torn.files.delete(`${slotFile}.previous`)
  torn.kv.set(previousWorkSessionKey(slotId), JSON.stringify({ ...older, strokes: [ink(1)], updatedAt: '2025-01-01T00:30:00.000Z' }))
  await assert.rejects(relaunch(torn).lessons.readLessonAttempt(fish), isUnreadableDrawingRecordError, 'damaged file over stale same-attempt row blocks Learn')
  const lease = openDrawingLease(slotId, await torn.library.readDrawing(slotId))
  await assert.rejects(torn.lessons.restartSavedLesson(fish, lease, () => true), isUnreadableDrawingRecordError, 'damaged file over stale same-attempt row blocks Draw again')
  assert.equal(torn.files.get(slotFile), '{torn', 'damaged file stays intact for repair')
  // A 1.x legacy-only AsyncStorage row with no record file still opens cleanly and supports Draw again.
  const legacy = nativeEnv()
  legacy.kv.set(previousWorkSessionKey(slotId), JSON.stringify({ ...older, stickers: [] }))
  legacy.kv.set(learningProgressKey, JSON.stringify({ version: 1, completedLessonIds: [], stepByLessonId: { [fish.id]: 2 } }))
  const opened = await relaunch(legacy).lessons.readLessonAttempt(fish)
  assert.deepEqual([marks(opened.drawing), opened.progress.stepByLessonId[fish.id]], [[1, 2], 2], 'legacy-only row still opens')
  await drawAgain(legacy)
  assert.deepEqual((await pictures(relaunch(legacy))).map(marks), [[1, 2]], 'legacy-only row supports Draw again')
})

await test('#197: stale returned entry is cleared on a post-move readback fault and in finishReturn so settledRestore reports restored', async () => {
  // Part A: exact #197 replay — keepWhile clears `returned` before publishRecentlyDeleted can fail on target readback.
  const env = await restarted()
  const [item1] = await items(env)
  assert.equal(await env.library.restoreDeletedDrawing(item1.key), 'copied')
  assert.equal(await env.library.deleteDrawing(slotId), true)
  env.faults.readFails = (uri) => uri.endsWith(item1.key)
  await assert.rejects(env.library.startOverDrawing(older, openDrawingLease(slotId, null), () => true))
  clearFaults(env)
  const afterStartOver = await env.library.readRecentlyDeleted()
  const again = afterStartOver.items.find(({ session }) => marks(session)![0] === 1)!
  assert.ok(again, 'older landed in Recently Deleted despite readback fault')
  assert.deepEqual(afterStartOver.copied, [], 'keepWhile cleared stale returned entry ahead of publishRecentlyDeleted')
  let failures = 0
  env.faults.removeFails = (uri) => isItemFile(uri) && (failures += 1) === 1
  await assert.rejects(env.library.restoreDeletedDrawing(again.key))
  clearFaults(env)
  const found = await env.library.readRecentlyDeleted()
  assert.deepEqual(marks(await env.library.readDrawing(slotId)), [1, 2])
  assert.deepEqual(found.copied, [], 'copied list stays empty after settling into the free slot')
  assert.equal(settledRestore(again, 'failed', found), 'restored', 'receipt says restored, not copied')

  // Part B: finishReturn clears `returned` even if keepWhile took the reused path (or a recovery file reappeared without !reused).
  const reused = await restarted()
  const [first] = await items(reused)
  const [savedFile] = [...reused.files.keys()].filter(isItemFile)
  const savedRaw = reused.files.get(savedFile)!
  assert.equal(await reused.library.restoreDeletedDrawing(first.key), 'copied')
  assert.equal(await reused.library.deleteDrawing(slotId), true)
  // Re-plant the recovery file while `returned` still maps `older` -> copy, then run Start over (reused = true) and restore with a step-3 fault.
  reused.files.set(savedFile, savedRaw)
  assert.equal(await reused.library.startOverDrawing(older, openDrawingLease(slotId, null), () => true), 'saved')
  const [replanted] = (await items(reused)).filter(({ session }) => marks(session)![0] === 1)
  let removeCount = 0
  reused.faults.removeFails = (uri) => isItemFile(uri) && (removeCount += 1) === 1
  await assert.rejects(reused.library.restoreDeletedDrawing(replanted.key))
  clearFaults(reused)
  const settled = await reused.library.readRecentlyDeleted()
  assert.deepEqual(marks(await reused.library.readDrawing(slotId)), [1, 2])
  assert.deepEqual(settled.copied, [], 'finishReturn cleared stale returned entry')
  assert.equal(settledRestore(replanted, 'failed', settled), 'restored', 'receipt says restored after finishReturn')
})

await test('#197: stale deleted-marks-return plan with mismatched deletedAt does not settle a newer deletion', async () => {
  const env = nativeEnv()
  const hat = await lostPicture(env)
  const marksOnly: SavedPracticeSession = { ...hat.session, stickers: [] }
  // Put the marks-only drawing at live `'hat'` (matching `plan.session`) and plant a stale plan whose `deletedAt` differs from `hat.deletedAt`.
  await save(env, marksOnly)
  const stalePlan = JSON.stringify({ version: 1, deletedAt: '2020-01-01T00:00:00.000Z', session: marksOnly })
  env.files.set(`${replayRoot}repair/deleted-marks-return-${hat.key}`, stalePlan)
  const next = relaunch(env)
  assert.deepEqual(await kept(next), [[4]], 'current recovery file stays in Recently Deleted when plan deletedAt mismatches')
  assert.equal(next.files.has(`${replayRoot}repair/deleted-marks-return-${hat.key}`), false, 'stale plan is removed')
})

await test('#197: marks-only restore accepts a renamed key alias and rejects an unrelated key', async () => {
  for (const from of [0, 1]) {
    const env = nativeEnv()
    const shown = await lostPicture(env)
    const names = namesOf(env)
    const raw = env.files.get(names[0])!
    env.files.delete(names[0])
    env.files.set(names[from], raw)
    const currentKey = names[from].slice(names[from].lastIndexOf('/') + 1)
    const aliasKey = names[1 - from].slice(names[1 - from].lastIndexOf('/') + 1)
    // `key` is the renamed alias while `marksApproval.item.key` holds the current key.
    assert.equal(
      await env.library.restoreDeletedDrawing(aliasKey, approve({ ...shown, key: currentKey })),
      'restored',
      `from=${from}: renamed key matches marksApproval.item.key`,
    )
    assert.deepEqual([(await gallery(env)).map(marks), await kept(env)], [[[4]], []], `from=${from}`)
  }
  // An unrelated key must still be rejected as 'changed'.
  const mismatch = nativeEnv()
  const hat = await lostPicture(mismatch)
  const other = { ...lessonDrawing([9], 2024), sessionId: 'dog' }
  await save(mismatch, other)
  await mismatch.library.deleteDrawing('dog')
  const dog = (await items(mismatch)).find(({ session }) => session.sessionId === 'dog')!
  assert.equal(await mismatch.library.restoreDeletedDrawing(dog.key, approve(hat)), 'changed', 'unrelated key is rejected')
  assert.deepEqual((await kept(mismatch)).sort(), [[4], [9]])
})

await test('#205: diverged archive copies stay untouched and Restore returns diverged with a clear message, while erased continuations settle', async () => {
  // Part A: child undoes mark 2 and draws mark 3 ([1, 3]), deletes the archive, and an older app writes stale [1, 2] back onto the archive ID.
  const env = nativeEnv()
  env.files.set(photo, png)
  await saveLesson(env, older, 2)
  await drawAgain(env)
  const [archive] = await pictures(env)
  const diverged: SavedPracticeSession = {
    ...archive, strokes: [ink(1), ink(3)], updatedAt: '2026-01-09T00:00:00.000Z',
  }
  await save(env, diverged)
  await saveLesson(env, newer, 2)
  const slotFile = recordRoot + drawingRecordFileName(slotId)
  env.files.set(slotFile, '{torn')
  env.files.delete(`${slotFile}.previous`)
  env.kv.set(previousWorkSessionKey(slotId), JSON.stringify(older))
  assert.equal(await env.library.deleteDrawing(archive.sessionId), true)
  const old = olderApp(env)
  const slot = (await old.native.previousWorkStorage.readPreviousWorkSession(slotId))!
  assert.equal(await old.lessons.restartSavedLesson(fish, slot, () => true), true)

  // Relaunch twice: neither copy loses marks and undone mark 2 is never revived into [1, 3].
  const next = relaunch(relaunch(env))
  assert.deepEqual([(await pictures(next)).map(marks), await kept(next)], [[[1, 2]], [[1, 3]]], 'both diverged copies stay intact')
  const [deletedItem] = await items(next)
  assert.equal(await next.library.restoreDeletedDrawing(deletedItem.key), 'diverged', 'Restore reports diverged instead of taken')
  const message = restoreMessage(deletedItem, 'diverged')
  assert.equal(message.title, 'Another version of Fish is in My drawings')
  assert.equal(message.detail, 'Each one has marks the other doesn’t, so both are kept. To bring this one back, delete Fish in My drawings, then restore this one. The one you delete will wait here in Recently Deleted.')
  // Way out: deleting My drawings' [1, 2] keeps both in Recently Deleted, then restoring [1, 3] succeeds with [1, 2] still safe.
  assert.equal(await next.library.deleteDrawing(archive.sessionId), true)
  assert.deepEqual((await kept(next)).sort(), [[1, 2], [1, 3]])
  const target = (await items(next)).find(({ session }) => marks(session)![1] === 3)!
  assert.equal(await next.library.restoreDeletedDrawing(target.key), 'restored')
  assert.deepEqual([(await pictures(relaunch(next))).map(marks), await kept(relaunch(next))], [[[1, 3]], [[1, 2]]])

  // Part B: strictly later erased continuation on the same archive ID ([1, 2, eraser] at T2 vs [1, 2] at T1) settles safely to one place.
  const eraser: PracticeStroke = { path: 'M 2 0 L 2 9', color: '#18243A', width: 4, opacity: 1, mode: 'erase' }
  const erasedDeleted = nativeEnv()
  erasedDeleted.files.set(photo, png)
  await saveLesson(erasedDeleted, older, 2)
  await drawAgain(erasedDeleted)
  const [erasedArchive] = await pictures(erasedDeleted)
  await save(erasedDeleted, { ...erasedArchive, strokes: [...erasedArchive.strokes, eraser], updatedAt: '2026-01-09T00:00:00.000Z' })
  await saveLesson(erasedDeleted, newer, 2)
  erasedDeleted.files.set(slotFile, '{torn')
  erasedDeleted.files.delete(`${slotFile}.previous`)
  erasedDeleted.kv.set(previousWorkSessionKey(slotId), JSON.stringify(older))
  assert.equal(await erasedDeleted.library.deleteDrawing(erasedArchive.sessionId), true)
  const oldErased = olderApp(erasedDeleted)
  assert.equal(await oldErased.lessons.restartSavedLesson(fish, (await oldErased.native.previousWorkStorage.readPreviousWorkSession(slotId))!, () => true), true)
  const afterErased = relaunch(erasedDeleted)
  assert.deepEqual([await pictures(afterErased), (await items(afterErased)).map(({ session }) => session.strokes.length)], [[], [3]], 'erased deleted archive settles over stale live copy')

  // Reverse direction: live archive has a strictly later erased continuation over an older deleted copy -> keeps live copy and clears Recently Deleted.
  const erasedLive = nativeEnv()
  erasedLive.files.set(photo, png)
  await saveLesson(erasedLive, older, 2)
  await drawAgain(erasedLive)
  const [liveArchive] = await pictures(erasedLive)
  assert.equal(await erasedLive.library.deleteDrawing(liveArchive.sessionId), true)
  const newerErasedLive: SavedPracticeSession = { ...liveArchive, strokes: [...liveArchive.strokes, eraser], updatedAt: '2026-01-09T00:00:00.000Z' }
  assert.equal(await olderApp(erasedLive).native.previousWorkStorage.savePreviousWorkSession(newerErasedLive, () => true), true)
  const afterErasedLive = relaunch(erasedLive)
  assert.deepEqual([(await pictures(afterErasedLive)).map(({ strokes }) => strokes.length), await kept(afterErasedLive)], [[3], []], 'erased live archive settles over older deleted copy')
})

if (failed.length) {
  console.error(`Lesson recovery: ${failed.length} failed, ${passed.length} passed\n${failed.map((line) => `- ${line}`).join('\n')}`)
  process.exit(1)
}
console.log(`Lesson recovery: ${passed.length} cases passed\n${passed.map((name) => `- ${name}`).join('\n')}`)
