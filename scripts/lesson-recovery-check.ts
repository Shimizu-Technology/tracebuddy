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
import { drawingSignature, openDrawingLease } from '../mobile/src/data/previousWork'
import { learningProgressKey } from '../mobile/src/data/storageKeys'
import { reopenDestination } from '../mobile/src/features/drawings/drawingsModel'
import { lessonArchiveId, lessonSessionId } from '../mobile/src/features/learn/lessonPractice'
import { copyFiles } from './file-times'
import { png } from './image-fixtures'
import { docs, nativeEnv, recordRoot, withinTurns } from './native-storage-fakes'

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

await test('the copy can be changed before a stopped recovery is finished, and it is still the only one', async () => {
  const env = await restarted()
  const key = (await items(env))[0].key
  // The copy is there, but nothing can leave Recently Deleted for now.
  env.faults.removeFails = isItemFile
  await assert.rejects(env.library.restoreDeletedDrawing(key))
  const [picture] = await pictures(env)
  assert.equal(marks((await withinTurns(env.lessons.readLessonAttempt(fish), 'Learn')).drawing)![0], 7, 'the lesson opens meanwhile')
  await save(env, { ...picture, strokes: [ink(2)], updatedAt: '2026-01-09T00:00:00.000Z' })
  await assert.rejects(env.library.restoreDeletedDrawing(key))
  clearFaults(env)
  for (const here of [env, relaunch(env)]) {
    await here.library.restoreDeletedDrawing(key)
    assert.deepEqual([(await pictures(here)).map(marks), await kept(here)], [[[2]], []])
  }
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

if (failed.length) {
  console.error(`Lesson recovery: ${failed.length} failed, ${passed.length} passed\n${failed.map((line) => `- ${line}`).join('\n')}`)
  process.exit(1)
}
console.log(`Lesson recovery: ${passed.length} cases passed\n${passed.map((name) => `- ${name}`).join('\n')}`)
