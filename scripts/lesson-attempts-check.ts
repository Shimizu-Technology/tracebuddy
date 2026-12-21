// Two devices that each have a lesson, and backups going both ways (#92). Draw again stays active, every other picture is
// kept once, the step always belongs to the drawing that is open, and what can't be told apart leaves this device alone.
// The real lessonStorage.ts, drawingBackup.ts, drawingLibrary.ts and nativeStorage.ts run over in-memory fakes; a
// relaunch is a fresh set of modules on the same device. Synthetic data only. No device render.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { drawingLessonById } from '../shared/lessons/drawingLessons'
import type { DrawingLesson } from '../shared/lessons/drawingLessons'
import type { PracticeStroke, SavedPracticeSession } from '../mobile/practiceStorageModel'
import { undatedDrawingTime as undatedTime } from '../mobile/practiceStorageModel'
import { DrawingRestoreWriteError } from '../mobile/src/data/drawingBackupModel'
import { drawingRestoreText } from '../mobile/src/data/drawingRestoreText'
import { libraryRecoveryText } from '../mobile/src/data/libraryRecoveryText'
import { drawingRecordFileName } from '../mobile/src/data/drawingRecords'
import { holdsDrawing, newDrawing, nextEditTime } from '../mobile/src/data/drawingSession'
import { archiveCovers, decideLessonRole, lessonSide, mergeLessonRecord, parseLessonAttemptRecord, parseLessonProgress } from '../mobile/src/data/lessonAttempts'
import type { BackupLessonAttempt, LessonAttemptRecord } from '../mobile/src/data/lessonAttempts'
import { openDrawingLease, previousWorkSessionKey } from '../mobile/src/data/previousWork'
import { learningProgressKey } from '../mobile/src/data/storageKeys'
import { clearRemovedNothing } from '../mobile/src/data/legacyClearSession'
import { isEmptyLessonAttempt, lessonArchiveId, lessonResume, lessonSessionId } from '../mobile/src/features/learn/lessonPractice'
import { png, pngBlue, pngRed } from './image-fixtures'
import { createLibraryReplayStore, digestReplayPayload, LibraryReplayRepairError, recentlyDeletedPrefix } from '../mobile/src/data/libraryReplay'
import { copyFiles, setFileTimeSource } from './file-times'
import { backupJson, docs, nativeEnv, recordRoot, replayRoot, withinTurns } from './native-storage-fakes'
import { changedFixtures, olderApp, olderJournalApp } from './older-app'
import { mountEditor } from './native-draw-save-fixtures'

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
const last = fish.steps.length - 1
const slotId = lessonSessionId(fish)
const butterfly = 'simple/butterfly'
/** The fixtures' clock. Draw again uses the real one, which is later than 2026 and earlier than `late`. */
const day = (value: number) => `2026-01-${String(value).padStart(2, '0')}T00:00:00.000Z`
const late = (value: number) => `2090-01-${String(value).padStart(2, '0')}T00:00:00.000Z`
/** A stroke's name, as the coordinates of its path. */
const ink = (name: string, lessonStep = 0): PracticeStroke => ({ path: `M ${[...name].map((letter) => letter.charCodeAt(0)).join(' ')}`, color: '#18243A', width: 4, opacity: 1, mode: 'draw', lessonStep })
const marks = (drawing: SavedPracticeSession | null | undefined) => drawing?.strokes.map(({ path }) => String.fromCharCode(...path.slice(2).split(' ').map(Number))).join(' ') ?? null

/** One attempt's drawing. `strokes` is one word per stroke. */
function fishDrawing(strokes: string, created: string, updated: string, more: Partial<SavedPracticeSession> = {}): SavedPracticeSession {
  return {
    ...newDrawing({ kind: 'drawing', drawingId: 'fish', drawingName: 'Fish', drawingTheme: 'Ocean' }),
    sessionId: slotId, title: 'Fish', createdAt: created, updatedAt: updated, strokes: strokes ? strokes.split(' ').map((name) => ink(name)) : [], ...more,
  }
}

const relaunch = (env: Env) => nativeEnv(env)
const copyOf = (env: Env) => nativeEnv({ kv: new Map(env.kv), files: copyFiles(env.files) })
const all = (env: Env) => env.native.previousWorkStorage.loadPreviousWorkSessions()
const progressOf = (env: Env) => parseLessonProgress(env.kv.get(learningProgressKey) ?? null)
const recordOf = (env: Env) => progressOf(env).lessonAttempts?.byLessonId[fish.id]
/** As the lesson player saves: the drawing through its lease, then the step that goes with it. */
async function save(env: Env, drawing: SavedPracticeSession, step: number, lesson = fish) {
  const id = lessonSessionId(lesson)
  const lease = openDrawingLease(id, await env.library.readDrawing(id))
  assert.equal(await env.library.saveDrawing({ ...drawing, sessionId: id }, lease), 'saved')
  assert.equal(await env.lessons.saveLessonProgress(lesson, step, drawing.lessonFinished === true, lease, () => true), 'current')
}
const finished = (strokes: string, created: string, updated: string) => fishDrawing(strokes, created, updated, { lessonFinished: true, finishedAt: updated })
async function drawAgain(env: Env, lesson = fish) {
  const id = lessonSessionId(lesson)
  const lease = openDrawingLease(id, await env.library.readDrawing(id))
  return env.lessons.restartSavedLesson(lesson, lease, () => true)
}
async function share(env: Env) {
  await withinTurns(env.backupModule('').shareDrawingBackup({ width: 370, height: 564 }), 'backup')
  return env.shared.at(-1)!
}
const restore = (env: Env, json: string) => withinTurns(env.backupModule(json).pickAndRestoreDrawingBackup(), 'restore')
/** The same file as an app without attempt records writes it. */
function asOlderApp(json: string) {
  const { envelopeVersion, lessonAttempts, ...older } = JSON.parse(json)
  assert.ok(envelopeVersion && lessonAttempts)
  return JSON.stringify(older)
}
/** What opening the lesson shows after a relaunch. */
async function opened(env: Env, lesson = fish) {
  const { drawing, progress } = await withinTurns(relaunch(env).lessons.readLessonAttempt(lesson), 'open the lesson')
  return { marks: marks(drawing), ...lessonResume(progress, lesson, drawing) }
}
/** My drawings without the active lesson drawing. */
const archived = async (env: Env) => (await all(env)).filter(({ sessionId }) => sessionId !== slotId).map(marks).sort()
async function assertFish(env: Env, expected: { open: string | null; step: number; finished?: boolean; archives: string[]; butterfly?: number }, label: string) {
  assert.deepEqual(await opened(env), { marks: expected.open, step: expected.step, finished: expected.finished ?? false }, `${label}: the lesson`)
  assert.deepEqual(await archived(env), expected.archives, `${label}: every other picture, once`)
  assert.equal((await relaunch(env).galleryDrawings()).some(isEmptyLessonAttempt), false, `${label}: no empty tile`)
  const savedButterfly = progressOf(env).stepByLessonId[butterfly]
  if (expected.butterfly !== undefined) {
    assert.equal(savedButterfly, expected.butterfly, `${label}: another lesson keeps its step`)
  } else {
    assert.ok(savedButterfly === undefined || savedButterfly === 3, `${label}: another lesson keeps its step`)
  }
}
/** The marks of everything in Recently Deleted. */
const recentlyDeleted = async (env: Env) => (await relaunch(env).library.readRecentlyDeleted()).items.map(({ session }) => marks(session)).sort()
/** As on a device whose last app had no Recently Deleted: what was deleted there is gone, so a backup can bring it back. */
function forgetDeleted(env: Env) {
  for (const uri of [...env.files.keys()]) if (uri.startsWith(`${replayRoot}repair/${recentlyDeletedPrefix}`)) env.files.delete(uri)
}
const state = async (env: Env) => JSON.stringify([await all(env), progressOf(env)])

// --- The families' two devices ------------------------------------------------------------------------------------------
/** Finished A on one device, and a second device restored from its backup. */
async function pair() {
  const first = nativeEnv()
  first.kv.set(learningProgressKey, JSON.stringify({ version: 1, completedLessonIds: [], stepByLessonId: { [butterfly]: 3 } }))
  await save(first, finished('a1 a2', day(1), day(2)), last)
  const second = nativeEnv()
  await restore(second, await share(first))
  await assertFish(second, { open: 'a1 a2', step: last, finished: true, archives: [], butterfly: 3 }, 'the copy')
  return [first, second] as const
}
const newerA = finished('a1 a2 a3', day(1), late(5))

for (const [ink, B] of [['before the first stroke', null], ['after ink', fishDrawing('b1 b2', day(10), day(11))]] as const) {
  const open = { open: B && 'b1 b2', step: B ? 1 : 0 }
  await test(`Draw again stays active ${ink}, and the newer marks on the old picture are kept once, in both directions`, async () => {
    const [first, second] = await pair()
    assert.equal(await drawAgain(first), 'current')
    if (B) await save(first, B, 1)
    await save(second, newerA, last)
    const [fromFirst, fromSecond] = [await share(first), await share(second)]
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const there = await restore(second, fromFirst)
      assert.equal(there?.conflicts, 0)
      await assertFish(second, { ...open, archives: ['a1 a2 a3'] }, `restart onto the newer picture, time ${attempt + 1}`)
      const back = await restore(first, fromSecond)
      assert.deepEqual([back?.added, back?.updated, back?.conflicts], [0, attempt === 0 ? 1 : 0, 0])
      await assertFish(first, { ...open, archives: ['a1 a2 a3'] }, `newer picture onto the restart, time ${attempt + 1}`)
    }
    // Their next backups agree too, and nothing changes any more.
    for (const [from, to] of [[first, second], [second, first]]) {
      const before = await state(to)
      await restore(to, await share(from))
      assert.equal(await state(to), before)
    }
    assert.ok(progressOf(second).completedLessonIds.includes(fish.id), 'completion history is separate')
  })
}

await test('A then B then C: the last attempt stays active on both devices and A and B are each kept once', async () => {
  const [first, second] = await pair()
  const A = copyOf(first)
  await drawAgain(first)
  await save(first, finished('b1', day(10), day(11)), last)
  await restore(second, await share(first))
  const B = copyOf(second)
  await assertFish(second, { open: 'b1', step: last, finished: true, archives: ['a1 a2'] }, 'B')
  await drawAgain(first)
  await save(first, fishDrawing('c1', day(12), day(13)), 1)
  const C = await share(first)
  // Straight from A to C, from B to C, and B with marks newer than anything in C.
  for (const [label, device, newer] of [['A', A, false], ['B', B, false], ['newer B', copyOf(B), true]] as const) {
    if (newer) await save(device, finished('b1 b2', day(10), late(1)), last)
    const older = await share(device)
    const expected = { open: 'c1', step: 1, archives: ['a1 a2', newer ? 'b1 b2' : 'b1'] }
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await restore(device, C)
      await assertFish(device, expected, `C onto ${label}`)
    }
    const other = copyOf(first)
    await restore(other, older)
    await assertFish(other, expected, `${label} onto C`)
  }
  assert.deepEqual(recordOf(A)?.ended.map(({ drawing }) => drawing), [day(1), day(10)])
})

await test('an attempt that is still empty travels, and each device drawing in it keeps both drawings', async () => {
  const [first, second] = await pair()
  await drawAgain(first)
  const result = await restore(second, await share(first))
  await assertFish(second, { open: null, step: 0, archives: ['a1 a2'] }, 'empty B')
  assert.equal(result?.unchanged, 1, 'A was already here')
  assert.equal(recordOf(second)?.active.id, recordOf(first)?.active.id, 'one new attempt, not two')
  await save(first, fishDrawing('left', day(10), late(1)), 1)
  await save(second, fishDrawing('right', day(11), late(2)), 2)
  const [fromFirst, fromSecond] = [await share(first), await share(second)]
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await restore(second, fromFirst)
    await assertFish(second, { open: 'right', step: 2, archives: ['a1 a2', 'left'] }, 'the newer one stays')
    await restore(first, fromSecond)
    await assertFish(first, { open: 'right', step: 2, archives: ['a1 a2', 'left'] }, 'the newer one takes over with its own step')
  }
  await restore(first, await share(second))
  await assertFish(first, { open: 'right', step: 2, archives: ['a1 a2', 'left'] }, 'and they agree')
})

await test('the step is never the highest of two attempts, and one attempt takes the step of its newer version', async () => {
  const [first, second] = [nativeEnv(), nativeEnv()]
  await save(first, fishDrawing('a1 a2 a3 a4', day(1), day(2)), 3)
  await save(second, fishDrawing('x1', day(5), day(6)), 1)
  await restore(first, await share(second))
  await assertFish(first, { open: 'x1', step: 1, archives: ['a1 a2 a3 a4'] }, 'unrelated and newer')
  const one = nativeEnv()
  await save(one, fishDrawing('a1 a2', day(1), day(3)), 1)
  const older = nativeEnv()
  await save(older, fishDrawing('a1 a2 a3', day(1), day(2)), 2)
  await restore(one, await share(older))
  // Nothing says whether `a3` was undone or drawn on the other device only, so the version with it is kept as a picture.
  await assertFish(one, { open: 'a1 a2', step: 1, archives: ['a1 a2 a3'] }, 'the older version does not move the step')
  await restore(older, await share(one))
  await assertFish(older, { open: 'a1 a2', step: 1, archives: ['a1 a2 a3'] }, 'the newer version brings its own step')
})

await test('the same drawing and step survive Delete here and a restore', async () => {
  const [first] = await pair()
  await drawAgain(first)
  await save(first, fishDrawing('b1 b2', day(10), day(11)), 1)
  const json = await share(first)
  assert.equal(await first.library.deleteDrawing(slotId), true)
  await assertFish(first, { open: null, step: 0, archives: ['a1 a2'] }, 'deleted')
  assert.equal((await restore(first, json))?.recentlyDeleted, 1)
  await assertFish(first, { open: null, step: 0, archives: ['a1 a2'] }, 'a backup leaves it in Recently Deleted')
  assert.deepEqual(await recentlyDeleted(first), ['b1 b2'])
  forgetDeleted(first)
  await restore(first, json)
  await assertFish(first, { open: 'b1 b2', step: 1, archives: ['a1 a2'] }, 'brought back')
})

// --- Backups from before attempt records ----------------------------------------------------------------------------------
/** Finished A from an app without attempt records: a backup of it, and one after its Draw again (and maybe new ink). */
async function olderBackups(B: SavedPracticeSession | null = null) {
  const env = nativeEnv()
  await save(env, finished('a1 a2', day(1), day(2)), last)
  const active = asOlderApp(await share(env))
  await drawAgain(env)
  if (B) await save(env, B, 1)
  return { active, archive: asOlderApp(await share(env)) }
}

await test('one older backup adopted separately on two devices stays one lesson, even with nothing left of its first strokes', async () => {
  const { active } = await olderBackups()
  const [first, second] = [nativeEnv(), nativeEnv()]
  await restore(first, active)
  await restore(second, active)
  assert.equal(recordOf(first)?.active.origin, recordOf(second)?.active.origin)
  assert.ok(recordOf(first)?.active.origin)
  await save(first, finished('a1 a2 left', day(1), day(20)), last)
  await save(second, finished('right only', day(1), day(21)), last)
  const [fromFirst, fromSecond] = [await share(first), await share(second)]
  // It is one attempt, so nothing is a conflict and the newer version is open. The other one's marks are in no other picture.
  for (const [device, file] of [[second, fromFirst], [first, fromSecond]] as const) assert.equal((await restore(device, file))?.conflicts, 0)
  for (const device of [first, second]) await assertFish(device, { open: 'right only', step: last, finished: true, archives: ['a1 a2 left'] }, 'one lesson')
  // A real second attempt after that is still a second attempt.
  await drawAgain(second)
  await save(second, fishDrawing('b1', day(22), day(23)), 1)
  await restore(first, await share(second))
  await assertFish(first, { open: 'b1', step: 1, archives: ['a1 a2 left', 'right only'] }, 'B')
})

for (const [name, B] of [['an empty restart', null], ['a second attempt with ink', fishDrawing('b1', day(10), day(11))]] as const) {
  await test(`an older app's active picture and its archive with ${name} are one attempt, in both orders`, async () => {
    const { active, archive } = await olderBackups(B)
    for (const order of [[active, archive], [archive, active]]) {
      const env = nativeEnv()
      for (let attempt = 0; attempt < 2; attempt += 1) for (const json of order) await restore(env, json)
      await assertFish(env, { open: B && 'b1', step: B ? 1 : 0, archives: ['a1 a2'] }, name)
    }
    // With marks made here since, the newer picture still goes to the one archive.
    const env = nativeEnv()
    await restore(env, active)
    await save(env, newerA, last)
    for (let attempt = 0; attempt < 2; attempt += 1) await restore(env, archive)
    await assertFish(env, { open: B && 'b1', step: B ? 1 : 0, archives: ['a1 a2 a3'] }, `${name}, newer here`)
  })
}

await test('an older backup taken between the archive and the empty slot is one finished restart', async () => {
  const env = nativeEnv()
  const A = finished('a1 a2', day(1), day(2))
  await save(env, A, last)
  const json = JSON.parse(asOlderApp(await share(env)))
  json.drawings.push({ ...json.drawings[0], sessionId: lessonArchiveId(A) })
  json.progress.stepByLessonId[fish.id] = 0
  const interrupted = JSON.stringify(json)
  for (const target of [nativeEnv(), env]) {
    for (let attempt = 0; attempt < 2; attempt += 1) await restore(target, interrupted)
    await assertFish(target, { open: null, step: 0, archives: ['a1 a2'] }, 'finished once')
  }
})

await test('a missing drawing alone never counts as a restart', async () => {
  const [first] = await pair()
  const json = JSON.parse(asOlderApp(await share(first)))
  json.drawings = []
  json.progress.stepByLessonId = { [fish.id]: 0 }
  const before = await state(first)
  assert.equal((await restore(first, JSON.stringify(json)))?.conflicts, 0)
  assert.equal(await state(first), before)
})

// --- What can't be told apart -----------------------------------------------------------------------------------------------
async function assertLeftAlone(env: Env, json: string, label: string, conflicts = 1) {
  const before = await state(env)
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const result = await restore(env, json)
    assert.equal(result?.conflicts, conflicts, `${label}: reported`)
    const { title, message } = drawingRestoreText(result!)
    assert.equal(title, 'Some things weren’t restored')
    assert.match(message, /Left out \d lesson drawings? because we couldn’t tell how (it matches|they match) the lesson here\. The lesson drawings? on this device and (its step|their steps) stayed as they were\./)
    assert.equal(await state(env), before, `${label}: this device is untouched`)
  }
}

await test('two different drawings with one creation time are never mixed', async () => {
  const [first, second] = [nativeEnv(), nativeEnv()]
  await save(first, finished('a1 a2', day(1), day(2)), last)
  await save(second, finished('z1 z2', day(1), day(3)), last)
  await assertLeftAlone(first, await share(second), 'the newer one')
  await assertLeftAlone(second, await share(first), 'the older one')
  // Nor when one of them is already an archive.
  await drawAgain(second)
  await assertLeftAlone(first, await share(second), 'an archive of the other drawing')
  await assertLeftAlone(first, asOlderApp(await share(second)), 'an archive from an older app')
})

await test('an older archive with nothing that shows a restart leaves the active picture alone', async () => {
  const { active, archive } = await olderBackups()
  const env = nativeEnv()
  await restore(env, active)
  await save(env, newerA, last)
  const unclear = JSON.parse(archive)
  unclear.progress.stepByLessonId[fish.id] = 4
  await assertLeftAlone(env, JSON.stringify(unclear), 'step 4 with no drawing')
})

type Backup = { drawings: SavedPracticeSession[]; lessonAttempts: BackupLessonAttempt[]; progress: { stepByLessonId: Record<string, number> } }
const damage: [string, (backup: Backup, entry: BackupLessonAttempt) => void][] = [
  ['no active attempt', (_, entry) => { delete (entry as Partial<BackupLessonAttempt>).active }],
  ['a cycle', (_, entry) => { entry.ended.push({ ...entry.ended[0], id: entry.active.id, drawing: day(9) }) }],
  ['an active drawing that also ended', (_, entry) => { entry.ended.push({ id: 'attempt-x', drawing: entry.drawing!.createdAt, updatedAt: null }) }],
  ['one attempt ended twice', (_, entry) => { entry.ended.push(entry.ended[0]) }],
  ['a drawing that is not in the file', (backup) => { backup.drawings = backup.drawings.filter(({ sessionId }) => sessionId !== slotId) }],
  ['another revision of the drawing', (_, entry) => { entry.drawing!.updatedAt = day(28) }],
  ['a step the lesson does not have', (_, entry) => { entry.step = 99 }],
  ['a bad date', (_, entry) => { entry.active.startedAt = 'yesterday' }],
  ['two records for the lesson', (backup, entry) => { backup.lessonAttempts.push({ ...entry, step: 2 }) }],
  ['one attempt in two lessons', (backup, entry) => { backup.lessonAttempts.push({ ...entry, lessonId: butterfly, drawing: null, ended: [] }) }],
  ['not a list', (backup) => { (backup as { lessonAttempts: unknown }).lessonAttempts = 'lost' }],
]
await test('a damaged or contradictory record leaves the lesson here alone and still restores everything else', async () => {
  const [first, second] = await pair()
  await drawAgain(first)
  await save(first, fishDrawing('b1 b2', day(10), day(11)), 1)
  const other = { ...fishDrawing('crab', day(3), day(4)), sessionId: 'work-crab' }
  assert.equal(await first.library.saveNewDrawing(other), true)
  const json = await share(first)
  await save(second, newerA, last)
  for (const [label, change] of damage) {
    const backup = JSON.parse(json) as Backup
    change(backup, backup.lessonAttempts[0])
    const raw = JSON.stringify(backup)
    const env = copyOf(second)
    const result = await restore(env, raw)
    assert.equal(result?.added, 1, `${label}: the other drawing`)
    assert.ok(result!.conflicts >= 1, label)
    await assertFish(env, { open: 'a1 a2 a3', step: last, finished: true, archives: ['crab'] }, label)
    // On a device without the lesson its pictures are still worth having, from a safe first step.
    const empty = nativeEnv()
    await restore(empty, raw)
    const art = label === 'a drawing that is not in the file' ? null : 'b1 b2'
    await assertFish(empty, { open: art, step: 0, archives: ['a1 a2', 'crab'] }, `${label}, on a new device`)
  }
})

await test('a damaged record on this device is read as an older app would', async () => {
  const [first] = await pair()
  await drawAgain(first)
  await save(first, fishDrawing('b1', day(10), day(11)), 1)
  const progress = JSON.parse(first.kv.get(learningProgressKey)!)
  for (const bad of [null, 'x', { version: 7, byLessonId: {} }, { version: 1, byLessonId: { [fish.id]: { active: {}, ended: [] } } }]) {
    const env = copyOf(first)
    env.kv.set(learningProgressKey, JSON.stringify({ ...progress, lessonAttempts: bad }))
    await assertFish(env, { open: 'b1', step: 1, archives: ['a1 a2'] }, JSON.stringify(bad))
    const [, second] = await pair()
    await restore(second, await share(env))
    await assertFish(second, { open: 'b1', step: 1, archives: ['a1 a2'] }, 'its archive and second drawing still show the restart')
  }
})

// --- Photos -------------------------------------------------------------------------------------------------------------------
await test('a photo missing on one side never makes a second lesson or replaces a whole picture', async () => {
  const photo = `${docs}tracebuddy-uploads/sticker.png`
  const sticker = { stickerId: 's', kind: 'image' as const, label: 'Shell', x: 1, y: 1, width: 90, height: 90, rotation: 0, opacity: 1, uri: photo }
  const A = { ...finished('a1 a2', day(1), day(2)), stickers: [sticker] }
  const source = nativeEnv()
  source.files.set(photo, png)
  await save(source, A, last)
  const whole = asOlderApp(await share(source))
  const without = JSON.parse(whole)
  without.images[0].base64 = null
  const [first, second] = [nativeEnv(), nativeEnv()]
  await restore(first, whole)
  assert.equal((await restore(second, JSON.stringify(without)))?.incomplete, 1)
  assert.equal(recordOf(first)?.active.origin, recordOf(second)?.active.origin, 'a missing file is not another drawing')
  // The device without the photo starts over. The other keeps its own whole picture as the archive.
  await drawAgain(second)
  await restore(first, await share(second))
  await assertFish(first, { open: null, step: 0, archives: ['a1 a2'] }, 'restart')
  const [kept] = await all(first)
  assert.equal(first.files.get(kept.stickers[0].uri!), png, 'with its photo')
  // And the complete copy repairs the other archive.
  await restore(second, await share(first))
  const [repaired] = await all(second)
  assert.equal(second.files.get(repaired.stickers[0].uri!), png)
  await assertFish(second, { open: null, step: 0, archives: ['a1 a2'] }, 'repaired')
  // An unrelated newer attempt without its photo doesn't take the lesson from a whole drawing.
  const other = nativeEnv()
  await save(other, fishDrawing('w1', day(4), day(5)), 1)
  const newer = JSON.parse(JSON.stringify(without))
  newer.drawings[0].updatedAt = late(1)
  assert.equal((await restore(other, JSON.stringify(newer)))?.incomplete, 1)
  await assertFish(other, { open: 'w1', step: 1, archives: ['a1 a2'] }, 'incomplete and unrelated')
})

// --- Stops, full devices and retries ---------------------------------------------------------------------------------------------
type Stop = (env: Env, stopAt: number) => () => number
/** From write `stopAt` on, nothing lands: a full device, or the app closing. */
const stops: Stop = (env, stopAt) => {
  let writes = 0
  const stopped = () => (writes += 1) >= stopAt
  env.faults.writeFails = stopped
  env.faults.copyFails = stopped
  env.faults.setFails = stopped
  env.faults.removeFails = stopped
  return () => writes
}
/** Only write `stopAt` fails, and everything after it lands. */
const oneFails: Stop = (env, stopAt) => {
  let writes = 0
  const fails = () => (writes += 1) === stopAt
  env.faults.writeFails = fails
  env.faults.setFails = fails
  env.faults.removeFails = fails
  return () => writes
}

await test('a restore stopped at any write opens one whole attempt at its own step, and a retry finishes it', async () => {
  for (const B of [null, fishDrawing('b1 b2', day(10), day(11))]) {
    const [first, second] = await pair()
    await drawAgain(first)
    if (B) await save(first, B, 1)
    await save(second, newerA, last)
    for (const [direction, target, json] of [['restart arrives', second, await share(first)], ['newer picture arrives', first, await share(second)]] as const) {
      const done = { open: B && 'b1 b2', step: B ? 1 : 0, archives: ['a1 a2 a3'] }
      const ended = { marks: done.open, step: done.step, finished: false }
      const untouched = await opened(target)
      for (const [kind, stop] of [['stop', stops], ['one failure', oneFails]] as const) {
        let reached = 0
        for (let stopAt = 1; ; stopAt += 1) {
          const label = `${direction}, ${kind} at write ${stopAt}`
          const env = copyOf(target)
          const writes = stop(env, stopAt)
          const error = await restore(env, json).then(() => null, (cause: unknown) => cause)
          if (writes() < stopAt) break
          reached += 1
          if (error) assert.ok(error instanceof DrawingRestoreWriteError, label)
          // Nothing is mixed: the lesson is what it was, or what the restore makes it.
          const after = await opened(env)
          assert.ok([untouched, ended].some((whole) => JSON.stringify(whole) === JSON.stringify(after)), `${label}: ${JSON.stringify(after)}`)
          const pictures = await all(relaunch(env))
          assert.ok(pictures.some((drawing) => /^a1 a2/.test(marks(drawing)!)), `${label}: A is never lost`)
          const again = relaunch(env)
          await restore(again, json)
          await restore(again, json)
          await assertFish(again, done, `${label}, retried`)
          assert.deepEqual([...again.files.keys()].filter((uri) => uri.startsWith(`${replayRoot}intents`)), [], `${label}: nothing left pending`)
        }
        assert.ok(reached >= 5, `${direction}: the sweep reached the journal, archive, slot and step writes (${reached})`)
      }
    }
  }
})

await test('a lost confirmation at any move still ends with one whole lesson', async () => {
  const [first, second] = await pair()
  await drawAgain(first)
  await save(first, fishDrawing('b1', day(10), day(11)), 1)
  await save(second, newerA, last)
  const json = await share(first)
  for (let at = 1; ; at += 1) {
    const env = copyOf(second)
    let moves = 0
    env.faults.moveLost = () => (moves += 1) === at
    await restore(env, json).catch(() => undefined)
    if (moves < at) { assert.ok(at > 3); break }
    const again = relaunch(env)
    await restore(again, json)
    await assertFish(again, { open: 'b1', step: 1, archives: ['a1 a2 a3'] }, `move ${at}`)
  }
})

await test('while a restore is unfinished nothing newer takes its place, other drawings work, and a retry needs no file', async () => {
  const [first, second] = await pair()
  await drawAgain(first)
  await save(first, fishDrawing('b1', day(10), day(11)), 1)
  const crab = { ...fishDrawing('crab', day(3), day(4)), sessionId: 'work-crab' }
  await second.library.saveNewDrawing(crab)
  const json = await share(first)
  const editor = openDrawingLease(slotId, await second.library.readDrawing(slotId))
  const slotFile = recordRoot + drawingRecordFileName(slotId)
  const full = (uri: string) => uri.startsWith(slotFile)
  second.faults.writeFails = full
  await assert.rejects(restore(second, json), DrawingRestoreWriteError)
  const journal = () => [...second.files].filter(([uri]) => uri.startsWith(replayRoot)).map(([uri, value]) => `${uri} ${value}`)
  const pending = journal()
  assert.ok(pending.some((entry) => entry.includes('intents/lesson-restore-')))

  const env = relaunch(second)
  env.faults.writeFails = full
  await assert.rejects(env.lessons.readLessonAttempt(fish), undefined, 'the lesson asks to try again')
  await assert.rejects(env.library.saveDrawing(finished('a1 a2 x', day(1), late(9)), editor), undefined, 'an open editor cannot write over it')
  await assert.rejects(env.library.deleteDrawing(slotId))
  await assert.rejects(env.lessons.restartSavedLesson(fish, editor, () => true))
  await assert.rejects(restore(env, asOlderApp(await share(first))), undefined, 'another restore waits')
  await assert.rejects(env.backupModule('').shareDrawingBackup({ width: 370, height: 564 }), undefined, 'a backup waits')
  assert.deepEqual(journal(), pending, 'the unfinished restore is exactly as it was')
  assert.equal(marks(await env.library.readDrawing('work-crab')), 'crab')
  const tiles = await env.galleryDrawings()
  assert.deepEqual(tiles.map(marks), ['crab'], 'the gallery holds the lesson back and shows the rest')

  env.faults.writeFails = undefined
  await assertFish(env, { open: 'b1', step: 1, archives: ['a1 a2', 'crab'] }, 'finished on the next read')
  assert.equal(await env.library.saveDrawing(finished('a1 a2 x', day(1), late(9)), editor), 'changed', 'the old editor offers a copy')
  await assertFish(env, { open: 'b1', step: 1, archives: ['a1 a2', 'crab'] }, 'and B is untouched')
})

await test('a full device stops before anything changes, and each lesson in a file finishes on its own', async () => {
  const [first, second] = await pair()
  await drawAgain(first)
  await save(first, fishDrawing('b1', day(10), day(11)), 1)
  const before = await state(second)
  second.faults.writeFails = (uri) => uri.startsWith(replayRoot)
  await assert.rejects(restore(second, await share(first)), (error) => error instanceof DrawingRestoreWriteError && error.result.unfinished === 2)
  assert.equal(await state(second), before)
  // A device that fills up part way says so, instead of only asking to try again.
  const midway = copyOf(second)
  midway.faults.writeFails = (uri) => uri.startsWith(recordRoot)
  midway.fileSystem.getFreeDiskStorageAsync = async () => 1e9
  await assert.rejects(restore(midway, await share(first)))
  midway.fileSystem.getFreeDiskStorageAsync = async () => 1000
  const reasons: unknown[] = []
  await midway.native.previousWorkStorage.loadPreviousWorkSessions(() => true, (reason) => reasons.push(reason))
  assert.deepEqual(reasons, ['insufficient-space'])
  assert.match(libraryRecoveryText('insufficient-space', true).detail, /This device is full/)
  midway.faults.writeFails = undefined
  await assertFish(midway, { open: 'b1', step: 1, archives: ['a1 a2'] }, 'with space again')
  const tooFull = relaunch(second)
  tooFull.fileSystem.getFreeDiskStorageAsync = async () => 1000
  await assert.rejects(restore(tooFull, await share(first)))
  assert.equal(await state(tooFull), before)
})

await test('a damaged unfinished restore holds only its own lesson', async () => {
  const [first, second] = await pair()
  await drawAgain(first)
  await second.library.saveNewDrawing({ ...fishDrawing('crab', day(3), day(4)), sessionId: 'work-crab' })
  second.faults.setFails = (key) => key === learningProgressKey
  await assert.rejects(restore(second, await share(first)))
  const intent = [...second.files.keys()].find((uri) => uri.startsWith(`${replayRoot}intents/`))!
  second.files.set(intent, '{torn')
  const env = relaunch(second)
  await assert.rejects(env.lessons.readLessonAttempt(fish))
  assert.equal(marks(await env.library.readDrawing('work-crab')), 'crab')
  assert.deepEqual((await env.galleryDrawings()).map(marks), ['crab'])
})

await test('a lesson an older app changed while its restore was unfinished keeps that work', async () => {
  const [first, second] = await pair()
  await drawAgain(first)
  await save(first, fishDrawing('b1', day(10), day(11)), 1)
  // Stop once the change is staged and before any of it lands.
  second.faults.writeFails = (uri) => uri.startsWith(recordRoot)
  await assert.rejects(restore(second, await share(first)))
  // The older app knows nothing about the journal and saves as usual.
  const edited = finished('a1 a2 rolled-back', day(1), late(1))
  second.files.set(recordRoot + drawingRecordFileName(slotId), JSON.stringify(edited))
  const env = relaunch(second)
  // As a restore begun now would do it: B replaced A, and A keeps its newest marks in My drawings.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await assertFish(env, { open: 'b1', step: 1, archives: ['a1 a2 rolled-back'] }, `time ${attempt + 1}`)
    assert.equal((await restore(env, await share(first)))?.conflicts, 0)
  }
})

// --- This device ------------------------------------------------------------------------------------------------------------------
await test('Draw again stopped at any write, then backed up: the other device gets one attempt', async () => {
  for (let stopAt = 1; ; stopAt += 1) {
    const [first, second] = await pair()
    const beforeId = recordOf(first)?.active.id
    const writes = stops(first, stopAt)
    await drawAgain(first).catch(() => undefined)
    if (writes() < stopAt) { assert.ok(stopAt > 4); break }
    // Capture the persisted successor ID immediately after the injected stop, before recovery or backup can change it.
    const committedId = recordOf(first)?.active.id
    const started = committedId && committedId !== beforeId ? committedId : undefined
    const env = relaunch(first)
    const json = await share(env)
    await restore(second, json)
    const here = await opened(env)
    assert.ok(here.marks === null ? here.step === 0 : here.finished, `stop ${stopAt}`)
    if (started) assert.equal(recordOf(env)?.active.id, started, `stop ${stopAt}: recovery keeps the committed successor ID`)
    await assertFish(second, { open: here.marks, step: here.step, finished: here.finished, archives: here.marks === null ? ['a1 a2'] : [], butterfly: 3 }, `stop ${stopAt}`)
    if (here.marks !== null) await drawAgain(env)
    if (started) assert.equal(recordOf(env)?.active.id, started, `stop ${stopAt}: trying again goes on with the same new attempt`)
    assert.equal(recordOf(env)?.ended.length, 1, `stop ${stopAt}: one restart, however many tries`)
    await assertFish(env, { open: null, step: 0, archives: ['a1 a2'], butterfly: 3 }, `stop ${stopAt}, tried again`)
  }
})

await test('a picture that went on after a failed Draw again is the active attempt, here and in a backup', async () => {
  const [first, second] = await pair()
  first.faults.writeFails = (uri) => uri.startsWith(recordRoot) // The archive can't be written.
  await assert.rejects(drawAgain(first))
  const env = relaunch(first)
  await assertFish(env, { open: 'a1 a2', step: last, finished: true, archives: [] }, 'still here')
  await save(env, finished('a1 a2 more', day(1), late(1)), last)
  assert.deepEqual(recordOf(env)?.ended, [], 'the restart that never happened is gone')
  await restore(second, await share(env))
  await assertFish(second, { open: 'a1 a2 more', step: last, finished: true, archives: [] }, 'there too')
})

await test('a stale copy of the replaced picture never opens as the new attempt', async () => {
  const A = finished('a1 a2', day(1), day(2))
  for (const step of [0, 1]) {
    const [first, second] = await pair()
    await drawAgain(first)
    await save(first, fishDrawing('b1', day(10), day(11)), step)
    await restore(second, await share(first))
    const file = recordRoot + drawingRecordFileName(slotId)
    // The restore leaves no older copy behind for a damaged file to fall back to.
    assert.equal(second.files.has(`${file}.previous`), false)
    second.files.set(file, '{torn')
    await assert.rejects(opened(second))
    // One that is there anyway, from an older app's storage.
    second.kv.set(previousWorkSessionKey(slotId), JSON.stringify(A))
    if (step === 1) {
      await assert.rejects(opened(second), undefined, 'B had a step of its own, so A is not B')
      assert.equal(second.files.get(file), '{torn', 'the damaged drawing is left for repair')
    } else await assertFish(second, { open: null, step: 0, archives: ['a1 a2'] }, 'never A at B\'s step')
  }
  // The restore itself clears an older app's row under the drawing it replaces.
  const [first, second] = await pair()
  second.kv.set(previousWorkSessionKey(slotId), JSON.stringify(A))
  await drawAgain(first)
  await save(first, fishDrawing('b1', day(10), day(11)), 1)
  await restore(second, await share(first))
  assert.equal(second.kv.has(previousWorkSessionKey(slotId)), false)
})

await test('an unreadable drawing here gives way to a whole one, and never to an empty attempt', async () => {
  const [first, second] = await pair()
  const file = recordRoot + drawingRecordFileName(slotId)
  const backup = await share(first)
  second.files.set(file, '{torn')
  await drawAgain(first)
  const result = await restore(second, await share(first))
  assert.equal(second.files.get(file), '{torn')
  assert.deepEqual([result?.conflicts, result?.restartConflicts], [1, 1], 'the restart that was left out is reported')
  assert.match(drawingRestoreText(result!).message, /A lesson was started again in the backup, but we couldn’t tell how that matches the lesson here\. The lesson drawing on this device and its step stayed as they were\./)
  await restore(second, backup)
  assert.deepEqual((await opened(second)).marks, 'a1 a2')
})

// --- After a review (#151) -----------------------------------------------------------------------------------------------------------
/** No record says an attempt ended twice, or ended and is active. */
function assertSound(env: Env, label: string) {
  const raw = JSON.parse(env.kv.get(learningProgressKey) ?? '{}') as ReturnType<typeof progressOf>
  for (const [id, value] of Object.entries(raw.lessonAttempts?.byLessonId ?? {})) {
    assert.ok(parseLessonAttemptRecord(value), `${label}: ${id} ${JSON.stringify(value)}`)
  }
  const { active, ended } = raw.lessonAttempts?.byLessonId[fish.id] ?? { active: { id: '' }, ended: [] }
  assert.equal(new Set([active.id, ...ended.map(({ id }) => id)]).size, ended.length + 1, `${label}: one ID, one attempt`)
}
const pendingIntents = (env: Env) => [...env.files.keys()].filter((uri) => uri.startsWith(`${replayRoot}intents`))
const setAside = (env: Env) => [...env.files.keys()].filter((uri) => uri.startsWith(`${replayRoot}repair`))
/** Stops a restore at every write in turn. Each time the lesson is whole, and a relaunch and a retry end the same way. */
async function sweep(target: Env, json: string, done: Parameters<typeof assertFish>[1], label: string) {
  const before = await opened(target)
  const after = { marks: done.open, step: done.step, finished: done.finished ?? false }
  for (const stop of [stops, oneFails]) {
    for (let stopAt = 1; ; stopAt += 1) {
      const env = copyOf(target)
      const writes = stop(env, stopAt)
      await restore(env, json).catch(() => undefined)
      if (writes() < stopAt) { assert.ok(stopAt > 4, label); break }
      const here = await opened(env)
      assert.ok([before, after].some((whole) => JSON.stringify(whole) === JSON.stringify(here)), `${label}, write ${stopAt}: ${JSON.stringify(here)}`)
      const again = relaunch(env)
      assert.equal((await restore(again, json))?.conflicts, 0, `${label}, write ${stopAt}`)
      await assertFish(again, done, `${label}, write ${stopAt}`)
      assertSound(again, `${label}, write ${stopAt}`)
      assert.deepEqual(pendingIntents(again), [], `${label}, write ${stopAt}`)
    }
  }
}

await test('a drawing made after Delete is its own attempt: it syncs both ways, stopped at any write or not', async () => {
  const { active } = await olderBackups()
  for (const rotates of [true, false]) {
    const label = rotates ? 'deleted' : 'deleted on a full device'
    const [first, second] = [nativeEnv(), nativeEnv()]
    await restore(first, active)
    await restore(second, active)
    const old = recordOf(first)!.active
    assert.ok(old.origin)
    if (!rotates) {
      // Nothing but the attempt's name would be written, and that can't be.
      await save(first, fishDrawing('a1', day(1), day(3)), 0)
      first.kv.set(learningProgressKey, JSON.stringify({ ...progressOf(first), completedLessonIds: [fish.id] }))
      first.faults.setFails = () => true
    }
    assert.equal(await first.library.deleteDrawing(slotId), true, label)
    first.faults.setFails = undefined
    forgetDeleted(first)
    const fresh = recordOf(first)!
    assert.deepEqual([fresh.active.id === old.id, fresh.active.origin === old.origin, fresh.ended.length], rotates ? [false, false, 0] : [true, true, 0], label)
    await save(first, fishDrawing('x1', day(10), day(11)), 1)
    const [fromFirst, fromSecond] = [await share(first), await share(second)]
    const done = { open: 'x1', step: 1, archives: ['a1 a2'] }
    await sweep(second, fromFirst, done, `${label}, new drawing arrives`)
    await sweep(first, fromSecond, done, `${label}, old drawing arrives`)
    for (let attempt = 0; attempt < 2; attempt += 1) {
      for (const [env, json] of [[second, fromFirst], [first, fromSecond]] as const) {
        assert.equal((await restore(env, json))?.conflicts, 0)
        await assertFish(env, done, label)
        assertSound(env, label)
        assert.ok(recordOf(env)?.ended.some(({ drawing }) => drawing === day(1)), `${label}: the history is there, not dropped`)
      }
    }
  }
})

await test('Delete keeps what replaced what, and an empty lesson after Delete never outranks a drawing made in it later', async () => {
  const [first, second] = await pair()
  const A = await share(second)
  await drawAgain(first)
  await save(first, fishDrawing('b1', day(10), day(11)), 1)
  const ended = recordOf(first)!.ended
  await first.library.deleteDrawing(slotId)
  assert.deepEqual(recordOf(first)!.ended, ended)
  await restore(first, A)
  await assertFish(first, { open: null, step: 0, archives: ['a1 a2'] }, 'the replaced picture stays replaced')
  // Another device keeps its lesson when a backup only says this one is empty, and takes the next drawing from here.
  const other = nativeEnv()
  await save(other, fishDrawing('w1', day(12), day(13)), 2)
  await restore(other, await share(first))
  await assertFish(other, { open: 'w1', step: 2, archives: ['a1 a2'] }, 'empty here')
  await save(first, fishDrawing('x1', day(14), day(15)), 1)
  const fromOther = await share(other)
  await restore(other, await share(first))
  await restore(first, fromOther)
  for (const env of [other, first]) {
    await assertFish(env, { open: 'x1', step: 1, archives: ['a1 a2', 'w1'] }, 'the newer drawing')
    assertSound(env, 'the newer drawing')
  }
})

await test('the same picture started over on two devices: one restart is active, and every ID is used once', async () => {
  for (const order of [['left', 'right'], ['right', 'left']] as const) {
    const [first, second] = await pair()
    await drawAgain(first)
    await new Promise((resolve) => setTimeout(resolve, 5)) // Started at one instant, each device would keep its own.
    await drawAgain(second)
    assert.notEqual(recordOf(first)?.active.id, recordOf(second)?.active.id)
    // Both empty first, so each knows the other's restart before anything is drawn in it.
    const [emptyFirst, emptySecond] = [await share(first), await share(second)]
    const [one, two] = [copyOf(first), copyOf(second)]
    await restore(one, emptySecond)
    await restore(two, emptyFirst)
    assert.equal(recordOf(one)?.active.id, recordOf(two)?.active.id, 'they agree while both are empty')
    await save(first, fishDrawing('left', day(10), late(order.indexOf('left') + 1)), 1)
    await save(second, fishDrawing('right', day(11), late(order.indexOf('right') + 1)), 2)
    const done = { open: order[1], step: order[1] === 'left' ? 1 : 2, archives: ['a1 a2', order[0]] }
    const [fromFirst, fromSecond] = [await share(first), await share(second)]
    for (let attempt = 0; attempt < 2; attempt += 1) {
      for (const [env, json] of [[first, fromSecond], [second, fromFirst], [one, fromFirst], [one, fromSecond], [two, fromSecond], [two, fromFirst]] as const) {
        assert.equal((await restore(env, json))?.conflicts, 0)
        assertSound(env, 'siblings')
      }
    }
    for (const env of [first, second, one, two]) await assertFish(env, done, `${order[1]} is newer`)
  }
})

await test('merged records use each ID once, keep Draw again\'s own ID and the origin, and repeated or shared IDs are refused', async () => {
  const at = (id: string, drawing: string | null, origin?: string) => ({ id, drawing, updatedAt: drawing, ...(origin ? { origin } : {}) })
  const side = (active: { id: string; drawing: string | null; origin?: string } | null, ended: LessonAttemptRecord['ended']) =>
    ({ active: active && { startedAt: day(20), ...active }, ended, slot: null })
  const open = { id: 'attempt-c', drawing: day(20) }
  for (const refs of [[at('attempt-b', null), at('attempt-b', day(10))], [at('attempt-b', day(10)), at('attempt-b', null)]]) {
    const { ended } = mergeLessonRecord(side(open, [refs[0]]), side(null, [refs[1]]), false)
    assert.deepEqual(ended, [at('attempt-b', day(10))], 'the drawing takes the empty entry\'s place')
  }
  for (const refs of [[at(`first-${day(10)}`, day(10)), at('attempt-b', day(10), 'o')], [at('attempt-b', day(10)), at(`first-${day(10)}`, day(10), 'o')]]) {
    const { ended } = mergeLessonRecord(side(open, [refs[0]]), side(null, [refs[1]]), false)
    assert.deepEqual(ended, [at('attempt-b', day(10), 'o')])
  }
  const same = mergeLessonRecord(side({ id: `first-${day(20)}`, drawing: day(20), origin: 'o' }, []), side(open, []), false)
  assert.deepEqual(same.active, { id: 'attempt-c', startedAt: day(20), origin: 'o' })
  // An ID that is wrongly the same on both sides still gives a record that can be read.
  const clash = mergeLessonRecord(side({ id: `first-${day(1)}`, drawing: day(20) }, []), side({ id: `first-${day(1)}`, drawing: day(1) }, [at(`first-${day(1)}`, day(2))]), true)
  assert.ok(parseLessonAttemptRecord(clash), JSON.stringify(clash))
  assert.deepEqual(clash.ended.map(({ drawing }) => drawing).sort(), [day(1), day(2)])

  const active = { id: 'attempt-c', startedAt: day(20) }
  assert.equal(parseLessonAttemptRecord({ active, ended: [at('attempt-b', day(1)), at('attempt-b', day(2))] }), null)
  assert.equal(parseLessonAttemptRecord({ active, ended: [at('attempt-b', null), at('attempt-b', day(2))] }), null)
  const saved = { version: 1, completedLessonIds: [], stepByLessonId: {}, lessonAttempts: { version: 1, byLessonId: {
    [fish.id]: { active, ended: [] }, [butterfly]: { active: { id: 'attempt-d', startedAt: day(1) }, ended: [at('attempt-c', day(1))] }, 'simple/cat': { active: { id: 'attempt-e', startedAt: day(1) }, ended: [] },
  } } }
  assert.deepEqual(Object.keys(parseLessonProgress(JSON.stringify(saved)).lessonAttempts!.byLessonId), ['simple/cat'])
})

await test('two devices that each say their own attempt replaced the other\'s are a conflict, and neither changes', async () => {
  const A = fishDrawing('a1', day(1), day(2))
  const B = fishDrawing('b1', day(3), day(4))
  const [first, second] = [nativeEnv(), nativeEnv()]
  await save(first, A, 1)
  await save(second, B, 2)
  const [fromA, fromB] = [await share(first), await share(second)]
  await restore(first, fromB)
  await assertFish(first, { open: 'b1', step: 2, archives: ['a1'] }, 'B is newer')
  // The same A went on elsewhere, so there it is the newer one.
  const elsewhere = nativeEnv()
  await restore(elsewhere, fromA)
  await save(elsewhere, fishDrawing('a1 a2', day(1), day(6)), 3)
  await restore(second, await share(elsewhere))
  await assertFish(second, { open: 'a1 a2', step: 3, archives: ['b1'] }, 'A is newer')
  for (const [env, json] of [[first, await share(second)], [second, await share(first)]] as const) {
    const before = await state(env)
    const result = await restore(env, json)
    assert.ok(result!.conflicts >= 1)
    assert.match(drawingRestoreText(result!).message, /The lesson drawings? on this device and (its step|their steps) stayed as they were\./)
    assert.equal(await state(env), before)
  }
})

const flutter = { ...drawingLessonById('simple/butterfly')!, strokeWidth: 9 } as DrawingLesson
flutter.steps = Array.from({ length: flutter.stepCount }, () => ({ say: 'Draw', strokes: [], dots: [] }))
await test('a backup with two restarted lessons that stops at any write keeps each lesson whole, and a retry finishes both', async () => {
  const [first, second] = await pair()
  for (const env of [first, second]) await save(env, finished('f1 f2', day(5), day(6)), flutter.steps.length - 1, flutter)
  await drawAgain(first)
  await save(first, fishDrawing('b1', day(10), day(11)), 1)
  await drawAgain(first, flutter)
  await save(first, fishDrawing('g1', day(12), day(13)), 2, flutter)
  const json = await share(first)
  const was = [await opened(second), await opened(second, flutter)]
  const will = [{ marks: 'b1', step: 1, finished: false }, { marks: 'g1', step: 2, finished: false }]
  const seen = new Set<string>()
  for (const stop of [stops, oneFails]) {
    for (let stopAt = 1; ; stopAt += 1) {
      const env = copyOf(second)
      const writes = stop(env, stopAt)
      const error = await restore(env, json).then(() => null, (cause: unknown) => cause)
      if (writes() < stopAt) break
      if (error instanceof DrawingRestoreWriteError) seen.add(String(error.result.unfinished))
      const now = [await opened(env), await opened(env, flutter)]
      now.forEach((lesson, i) => assert.ok([was[i], will[i]].some((whole) => JSON.stringify(whole) === JSON.stringify(lesson)), `write ${stopAt}: ${JSON.stringify(now)}`))
      const again = relaunch(env)
      assert.equal((await restore(again, json))?.conflicts, 0)
      assert.deepEqual([await opened(again), await opened(again, flutter)], will, `write ${stopAt}`)
      assert.deepEqual((await all(again)).map(marks).sort(), ['a1 a2', 'b1', 'f1 f2', 'g1'], `write ${stopAt}`)
      assertSound(again, `write ${stopAt}`)
    }
  }
  assert.deepEqual([...seen].sort(), ['2', '4'], 'it stopped in the first lesson and in the second')
})

await test('a restart whose earlier pictures were all deleted still arrives, and is reported when it can\'t', async () => {
  const [first, second] = await pair()
  await drawAgain(first)
  for (const { sessionId } of await all(first)) await first.library.deleteDrawing(sessionId)
  const json = await share(first)
  assert.deepEqual([JSON.parse(json).drawings.length, JSON.parse(json).lessonAttempts.length], [0, 1])
  for (let attempt = 0; attempt < 2; attempt += 1) {
    assert.equal((await restore(second, json))?.conflicts, 0)
    await assertFish(second, { open: null, step: 0, archives: ['a1 a2'] }, 'the restart')
  }
  const reported = async (env: Env, file: string, label: string, restarts = 1) => {
    const before = await state(env)
    const result = await restore(env, file)
    assert.deepEqual([result?.conflicts, result?.restartConflicts, result?.unfinished], [1, restarts, 0], label)
    const { title, message } = drawingRestoreText(result!)
    assert.equal(title, 'Some things weren’t restored')
    assert.match(message, /The lesson drawing on this device and its step stayed as they were\./)
    assert.equal(await state(env), before, label)
  }
  // This device says the opposite: the picture it has replaced that restart.
  const [, third] = await pair()
  const record = JSON.parse(json).lessonAttempts[0]
  third.kv.set(learningProgressKey, JSON.stringify({ ...progressOf(third), lessonAttempts: { version: 1, byLessonId: { [fish.id]: {
    active: { id: `first-${day(1)}`, startedAt: day(1) }, ended: [{ id: record.active.id, drawing: day(9), updatedAt: day(9) }],
  } } } }))
  await reported(third, json, 'each replaced the other')
  const damaged = JSON.parse(json)
  damaged.lessonAttempts[0].step = 99
  await reported((await pair())[1], JSON.stringify(damaged), 'a damaged record and no drawing', 0)
  const empty = nativeEnv()
  assert.equal((await restore(empty, JSON.stringify(damaged)))?.conflicts, 0)
  await assertFish(empty, { open: null, step: 0, archives: [] }, 'nothing here to match')
})

await test('an older archive adopted on two devices is one attempt, and both pictures stay after all its first strokes are replaced on both', async () => {
  for (const B of [null, fishDrawing('b1', day(10), day(11))]) {
    const { archive: json } = await olderBackups(B)
    const own = nativeEnv()
    await save(own, fishDrawing('w1', day(20), day(21)), 2)
    const [first, second] = [nativeEnv(), nativeEnv()]
    for (const env of [first, second, own]) await restore(env, json)
    const recolor = async (env: Env, strokes: string, updated: string) => {
      const picture = (await all(env)).find((drawing) => marks(drawing) === 'a1 a2')!
      const lease = openDrawingLease(picture.sessionId, await env.library.readDrawing(picture.sessionId))
      assert.equal(await env.library.saveDrawing({ ...picture, strokes: [ink(strokes)], updatedAt: updated }, lease), 'saved')
    }
    await recolor(first, 'left', late(1))
    await recolor(second, 'right', late(2))
    await recolor(own, 'own', late(3))
    const [fromFirst, fromSecond, fromOwn] = [await share(first), await share(second), await share(own)]
    for (const [env, files] of [[first, [fromSecond]], [second, [fromFirst]]] as const) for (const file of files) assert.equal((await restore(env, file))?.conflicts, 0)
    const open = { open: B && 'b1', step: B ? 1 : 0 }
    for (const env of [first, second]) await assertFish(env, { ...open, archives: ['left', 'right'] }, 'neither has the other\'s marks')
    // A device that kept its own lesson saves the origin too.
    assert.equal((await restore(own, fromSecond))?.conflicts, 0)
    assert.equal((await restore(first, fromOwn))?.conflicts, 0)
    assert.equal((await archived(first)).filter((value) => value === 'own').length, 1)
  }
})

await test('a damaged record leaves out every drawing of that lesson when the lesson is here, and says so', async () => {
  const [first, second] = await pair()
  await drawAgain(first)
  await save(first, finished('b1', day(10), day(11)), last)
  await drawAgain(first)
  await save(first, fishDrawing('c1', day(12), day(13)), 1)
  const backup = JSON.parse(await share(first)) as Backup
  backup.lessonAttempts[0].step = 99
  const before = await state(second)
  const result = await restore(second, JSON.stringify(backup))
  assert.deepEqual([result?.added, result?.updated, result?.unchanged, result?.conflicts], [0, 0, 1, 2], 'A is here already, B and C stay out')
  assert.match(drawingRestoreText(result!).message, /Left out 2 lesson drawings because we couldn’t tell how they match the lesson here\. The lesson drawings on this device and their steps stayed as they were\./)
  assert.equal(await state(second), before)
})

/** Where a restore that replaces the lesson's drawing can stop. */
const points = {
  'before anything landed': (env: Env) => { env.faults.writeFails = (uri) => uri.startsWith(recordRoot) },
  'with the old drawing archived and still in the lesson': (env: Env) => { env.faults.removeFails = (uri) => uri.startsWith(recordRoot + drawingRecordFileName(slotId)) },
  'with the old drawing out and the new one not in': (env: Env) => { env.faults.writeFails = (uri) => uri.startsWith(recordRoot + drawingRecordFileName(slotId)) },
  'with the new drawing in and the old step': (env: Env) => { env.faults.setFails = (key) => key === learningProgressKey },
}
const works = (env: Env) => {
  env.faults.writeFails = undefined
  env.faults.setFails = undefined
  env.faults.removeFails = undefined
}

/** A device whose restore of `json` stopped at `point`, with the staged change rewritten as another build might have left it. */
async function stagedChange(target: Env, json: string, edit: (change: Record<string, unknown>) => unknown, point: keyof typeof points) {
  const env = copyOf(target)
  points[point](env)
  await assert.rejects(restore(env, json))
  works(env)
  const [uri] = pendingIntents(env)
  const intent = JSON.parse(env.files.get(uri)!)
  const payload = JSON.stringify(edit(JSON.parse(env.files.get(replayRoot + intent.stagedInputFile)!)))
  env.files.set(replayRoot + intent.stagedInputFile, payload)
  env.files.set(uri, JSON.stringify({ ...intent, inputDigest: digestReplayPayload(payload) }))
  return relaunch(env)
}
type Places = { progress: { after: { record: LessonAttemptRecord } } }
const selfCycle = (change: Record<string, unknown>) => {
  const { record } = (change as Places).progress.after
  record.ended.push({ id: record.active.id, drawing: day(9), updatedAt: day(9) })
  return change
}

await test('a staged restore that contradicts itself is abandoned with the lesson intact, reported once, and blocks nothing', async () => {
  const [first, second] = await pair()
  await drawAgain(first)
  await save(first, fishDrawing('b1', day(10), day(11)), 1)
  const json = await share(first)
  const before = await state(second)
  const [untouched, copied, blank, mixed] = Object.keys(points) as (keyof typeof points)[]
  for (const [label, edit, point] of [['its record', selfCycle, untouched], ['its record, once archived', selfCycle, copied], ['its shape', () => ({ kind: 'lesson-restore' }), untouched]] as const) {
    const env = await stagedChange(second, json, edit, point)
    const reasons: unknown[] = []
    const load = (target: Env) => target.native.previousWorkStorage.loadPreviousWorkSessions(() => true, (reason) => reasons.push(reason))
    await load(env)
    await load(env)
    assert.deepEqual(reasons, ['lesson-conflict', 'lesson-conflict'], `${label}: until a gallery has shown it`)
    // A restart before My drawings acknowledges the conflict must keep the notice persisted.
    const reopened = relaunch(env)
    await load(reopened)
    assert.deepEqual(reasons, ['lesson-conflict', 'lesson-conflict', 'lesson-conflict'], `${label}: survives a restart before acknowledgement`)
    await reopened.native.previousWorkStorage.noteLessonConflictShown()
    await load(reopened)
    const afterAck = relaunch(reopened)
    await load(afterAck)
    assert.equal(reasons.length, 3, `${label}: and then no more, even after another restart`)
    assert.match(libraryRecoveryText('lesson-conflict', true).detail, /The lesson drawing on this device and its step stayed as they were\./)
    assert.equal(await state(afterAck), before, label)
    assert.deepEqual(pendingIntents(afterAck), [], label)
    await share(afterAck)
    assert.equal((await restore(afterAck, json))?.conflicts, 0)
    await assertFish(afterAck, { open: 'b1', step: 1, archives: ['a1 a2'], butterfly: 3 }, `${label}, restored again`)
  }
  // PR #234 review finding 1: a gallery load already queued ahead of noteLessonConflictShown() must never re-add
  // the acknowledged conflict back into memory from lesson-conflicts.json.
  {
    const env = await stagedChange(second, json, selfCycle, untouched)
    const reasons: unknown[] = []
    const load = (target: Env, tag?: string) => target.native.previousWorkStorage.loadPreviousWorkSessions(() => true, (reason) => reasons.push(tag ? `${tag}:${reason}` : reason))
    await load(env)
    const queued = load(env, 'queued')
    const ack = env.native.previousWorkStorage.noteLessonConflictShown()
    await Promise.all([queued, ack])
    const afterAck: unknown[] = []
    await env.native.previousWorkStorage.loadPreviousWorkSessions(() => true, (reason) => afterAck.push(reason))
    assert.deepEqual(afterAck, [], 'a seen conflict notice never comes back after a queued read')
    const afterRestart: unknown[] = []
    await relaunch(env).native.previousWorkStorage.loadPreviousWorkSessions(() => true, (reason) => afterRestart.push(reason))
    assert.deepEqual(afterRestart, [], 'nor after a restart')
  }
  // #235 A: if the first read of lesson-conflicts.json throws so conflictsLoaded stays false, a gallery read
  // queued before noteLessonConflictShown() must still skip the acknowledged lesson (even if deleting the file fails too).
  for (const deleteFailsDuringQueued of [false, true]) {
    const env = await stagedChange(second, json, selfCycle, untouched)
    await env.native.previousWorkStorage.settleLibraryInQueue()
    let failFirstRead = true
    env.faults.readFails = (uri) => {
      if (failFirstRead && uri.endsWith('lesson-conflicts.json')) {
        failFirstRead = false
        return true
      }
      return false
    }
    const reasons: string[] = []
    const load = (target: Env, tag: string) => target.native.previousWorkStorage.loadPreviousWorkSessions(() => true, (reason) => reasons.push(`${tag}:${reason}`))
    await load(env, 'first')
    if (deleteFailsDuringQueued) env.faults.removeFails = (uri) => uri.endsWith('lesson-conflicts.json')
    const queued = load(env, 'queued')
    const ack = env.native.previousWorkStorage.noteLessonConflictShown()
    await Promise.all([queued, ack])
    await load(env, 'after')
    assert.deepEqual(reasons, ['first:lesson-conflict'], `#235 A (deleteFails=${deleteFailsDuringQueued}): seen notice never returns after failed first read`)
    if (deleteFailsDuringQueued) {
      env.faults.removeFails = undefined
      await load(env, 'retry')
    }
    const afterRestart: string[] = []
    await relaunch(env).native.previousWorkStorage.loadPreviousWorkSessions(() => true, (reason) => afterRestart.push(String(reason)))
    assert.deepEqual(afterRestart, [], `#235 A (deleteFails=${deleteFailsDuringQueued}): nor after a restart`)
  }
  // PR #234 review finding 2a: a conflict never shown, then Delete all, then a restart reports no notice.
  {
    const env = await stagedChange(second, json, selfCycle, untouched)
    const seen: unknown[] = []
    await env.native.previousWorkStorage.loadPreviousWorkSessions(() => true, (reason) => seen.push(reason))
    assert.deepEqual(seen, ['lesson-conflict'], 'conflict persisted before Delete all')
    await env.native.previousWorkStorage.queueLocalClear(() => env.native.previousWorkStorage.clearAllSessionsInQueue())
    const afterDeleteAll: unknown[] = []
    await relaunch(env).native.previousWorkStorage.loadPreviousWorkSessions(() => true, (reason) => afterDeleteAll.push(reason))
    assert.deepEqual(afterDeleteAll, [], 'Delete all clears the persisted conflict notice across a restart')
  }
  // PR #234 review finding 2b: a conflict never shown, then a good restore of the same lesson, then a restart reports no notice.
  {
    const env = await stagedChange(second, json, selfCycle, untouched)
    const seen: unknown[] = []
    await env.native.previousWorkStorage.loadPreviousWorkSessions(() => true, (reason) => seen.push(reason))
    assert.deepEqual(seen, ['lesson-conflict'], 'conflict persisted before good restore')
    assert.equal((await restore(env, json))?.conflicts, 0)
    const afterGoodRestore: unknown[] = []
    await relaunch(env).native.previousWorkStorage.loadPreviousWorkSessions(() => true, (reason) => afterGoodRestore.push(reason))
    assert.deepEqual(afterGoodRestore, [], 'a good restore of the same lesson clears the persisted conflict notice across a restart')
  }
  // #235 B: if removing a cleanly restored lesson from lesson-conflicts.json fails, in-run loads skip it and the next
  // queue turn retries the removal so a restart does not show the stale notice either.
  {
    const env = await stagedChange(second, json, selfCycle, untouched)
    await env.native.previousWorkStorage.settleLibraryInQueue()
    const fresh = relaunch(env)
    assert.ok(fresh.files.has(`${replayRoot}lesson-conflicts.json`), 'setup: conflict file persisted before good restore')
    fresh.faults.removeFails = (uri) => uri.endsWith('lesson-conflicts.json')
    fresh.faults.writeFails = (uri) => uri.endsWith('lesson-conflicts.json')
    assert.equal((await restore(fresh, json))?.conflicts, 0)
    assert.ok(fresh.files.has(`${replayRoot}lesson-conflicts.json`), 'fault kept lesson-conflicts.json on disk during restore')
    const whileFailing: unknown[] = []
    await fresh.native.previousWorkStorage.loadPreviousWorkSessions(() => true, (reason) => whileFailing.push(reason))
    assert.deepEqual(whileFailing, [], '#235 B: cleanly restored lesson is skipped in memory while file delete still fails')
    fresh.faults.removeFails = undefined
    fresh.faults.writeFails = undefined
    await fresh.native.previousWorkStorage.settleLibraryInQueue()
    assert.equal(fresh.files.has(`${replayRoot}lesson-conflicts.json`), false, '#235 B: next queue turn retries and removes lesson-conflicts.json')
    const afterRestart: unknown[] = []
    await relaunch(fresh).native.previousWorkStorage.loadPreviousWorkSessions(() => true, (reason) => afterRestart.push(reason))
    assert.deepEqual(afterRestart, [], '#235 B: no stale conflict notice after restart once retry lands')
  }
  // A brand-new conflict for a previously dismissed lesson (whose delete is still pending) is still shown and persisted.
  {
    const env = await stagedChange(second, json, selfCycle, untouched)
    await env.native.previousWorkStorage.settleLibraryInQueue()
    env.faults.removeFails = (uri) => uri.endsWith('lesson-conflicts.json')
    env.faults.writeFails = (uri) => uri.endsWith('lesson-conflicts.json')
    assert.equal((await restore(env, json))?.conflicts, 0)
    env.faults.removeFails = undefined
    env.faults.writeFails = undefined
    // Stage a second contradictory intent against env's current state (without restarting or flushing dismissedLessons).
    const third = copyOf(first)
    await drawAgain(third)
    await save(third, fishDrawing('c1', day(12), day(13)), 1)
    const stagedAgain = await stagedChange(env, await share(third), selfCycle, untouched)
    for (const [uri, content] of stagedAgain.files) {
      if (uri.startsWith(replayRoot) && !uri.endsWith('lesson-conflicts.json')) env.files.set(uri, content)
    }
    const freshReasons: unknown[] = []
    await env.native.previousWorkStorage.loadPreviousWorkSessions(() => true, (reason) => freshReasons.push(reason))
    assert.deepEqual(freshReasons, ['lesson-conflict'], 'a new abandoned restore for the same lesson is not suppressed by an earlier dismissal')
    const afterRestart: unknown[] = []
    await relaunch(env).native.previousWorkStorage.loadPreviousWorkSessions(() => true, (reason) => afterRestart.push(reason))
    assert.deepEqual(afterRestart, ['lesson-conflict'], 'and the new unseen conflict survives a restart until acknowledged')
  }
  // #237 review (CodeRabbit): a lesson abandoned again after a load reported it, but before the gallery acknowledged
  // that load, is a new conflict. The acknowledgement of the older load must not dismiss it.
  {
    const env = await stagedChange(second, json, selfCycle, untouched)
    const shown: unknown[] = []
    await env.native.previousWorkStorage.loadPreviousWorkSessions(() => true, (reason) => shown.push(reason))
    assert.deepEqual(shown, ['lesson-conflict'], 'setup: the first conflict is reported')
    const third = copyOf(first)
    await drawAgain(third)
    await save(third, fishDrawing('c1', day(12), day(13)), 1)
    const stagedAgain = await stagedChange(env, await share(third), selfCycle, untouched)
    for (const [uri, content] of stagedAgain.files) {
      if (uri.startsWith(replayRoot) && !uri.endsWith('lesson-conflicts.json')) env.files.set(uri, content)
    }
    await env.native.previousWorkStorage.settleLibraryInQueue()
    assert.ok(pendingIntents(env).length === 0, 'setup: the second restore was abandoned')
    await env.native.previousWorkStorage.noteLessonConflictShown()
    const afterAck: unknown[] = []
    await env.native.previousWorkStorage.loadPreviousWorkSessions(() => true, (reason) => afterAck.push(reason))
    assert.deepEqual(afterAck, ['lesson-conflict'], 'acknowledging an older load does not dismiss a newer conflict for the same lesson')
    const afterRestart: unknown[] = []
    await relaunch(env).native.previousWorkStorage.loadPreviousWorkSessions(() => true, (reason) => afterRestart.push(reason))
    assert.deepEqual(afterRestart, ['lesson-conflict'], 'and the newer conflict survives a restart until it is acknowledged')
  }
  // If persisting the conflict notice fails, the intent stays pending rather than retiring and losing the notice.
  {
    const env = await stagedChange(second, json, selfCycle, untouched)
    env.faults.writeFails = (uri) => uri.endsWith('lesson-conflicts.json')
    const reasons: unknown[] = []
    await env.native.previousWorkStorage.loadPreviousWorkSessions(() => true, (reason) => reasons.push(reason))
    assert.ok(pendingIntents(env).length > 0, 'intent is not retired before persisting the conflict notice')
    env.faults.writeFails = undefined
    const recovered = relaunch(env)
    const laterReasons: unknown[] = []
    await recovered.native.previousWorkStorage.loadPreviousWorkSessions(() => true, (reason) => laterReasons.push(reason))
    assert.deepEqual(laterReasons, ['lesson-conflict'], 'notice is persisted and reported once writes recover')
    assert.deepEqual(pendingIntents(recovered), [])
  }
  // Once the old drawing has left the lesson, keeping it isn't possible: the restore finishes without the bad record.
  for (const point of [blank, mixed]) {
    const env = await stagedChange(second, json, selfCycle, point)
    await assertFish(env, { open: 'b1', step: 1, archives: ['a1 a2'] }, `finished ${point}`)
    assert.equal(recordOf(env), undefined)
  }
  // Nothing like it is staged in the first place.
  const env = copyOf(second)
  const place = { step: last, record: recordOf(second) }
  const { active } = recordOf(second)!
  const change = { kind: 'lesson-restore' as const, lessonId: fish.id, records: [], by: 'record' as const, archives: [], slot: { from: day(1), to: day(1), state: null } }
  const storage = env.native.previousWorkStorage
  const committed = await storage.queuePreviousWorkWrite(() => storage.commitLessonInQueue({
    ...change, progress: { before: place, after: { step: 1, record: { active, ended: [{ id: active.id, drawing: day(9), updatedAt: null }] } }, completed: false },
  }))
  assert.equal(committed, false)
  assert.equal(await state(env), before)
  assert.deepEqual([...env.files.keys()].filter((uri) => uri.startsWith(replayRoot)), [])
})

// The released app's own storage code (fixtures/app-c414810) over a device where this build stopped part way.
type Place = { open: string | null; step: number; finished?: boolean; archives: string[]; butterfly?: number }
async function rollBack(target: Env, json: string, point: keyof typeof points, work: (app: ReturnType<typeof olderApp>) => Promise<unknown>, done: Place, label: string) {
  const stopped = copyOf(target)
  points[point](stopped)
  await assert.rejects(restore(stopped, json))
  const rolled = { kv: new Map(stopped.kv), files: copyFiles(stopped.files) }
  await work(olderApp(rolled))
  assert.equal('lessonAttempts' in JSON.parse(rolled.kv.get(learningProgressKey)!), false, 'the older app drops every record')
  // This build returns, and may be stopped again at any write.
  for (let stopAt = 1; ; stopAt += 1) {
    const env = nativeEnv({ kv: new Map(rolled.kv), files: copyFiles(rolled.files) })
    const writes = stops(env, stopAt)
    await env.native.previousWorkStorage.loadPreviousWorkSessions(() => true, () => undefined).catch(() => undefined)
    const finishedHere = writes() < stopAt
    const again = relaunch(env)
    const shown = `${label}, ${point}, stopped at write ${stopAt}`
    await assertFish(again, done, shown)
    assertSound(again, shown)
    assert.deepEqual(pendingIntents(again), [], shown)
    assert.deepEqual(setAside(again).map((uri) => JSON.parse(again.files.get(uri)!).session).filter((drawing) => !done.archives.some((shownMarks) => shownMarks.startsWith(marks(drawing)!))), [], `${shown}: nothing is hidden`)
    assert.equal((await restore(again, json))?.conflicts, 0, shown)
    await assertFish(again, done, `${shown}, the same file again`)
    if (finishedHere) return
  }
}

await test('the released app editing another lesson during an unfinished restore changes nothing about how it ends', async () => {
  for (const B of [null, fishDrawing('b1', day(10), day(11))]) {
    const [first, second] = await pair()
    await drawAgain(first)
    if (B) await save(first, B, 1)
    const json = await share(first)
    const edit = async (app: ReturnType<typeof olderApp>) => {
      await app.native.previousWorkStorage.loadPreviousWorkSessions()
      await app.lessons.saveLessonProgress(flutter, 3)
      assert.equal(progressOf(app).stepByLessonId[fish.id], last)
    }
    for (const point of Object.keys(points) as (keyof typeof points)[]) {
      if (!B && point === 'with the old drawing out and the new one not in') continue // Nothing new goes in.
      await rollBack(second, json, point, edit, { open: B && 'b1', step: B ? 1 : 0, archives: ['a1 a2'], butterfly: 3 }, B ? 'B' : 'empty B')
    }
  }
})

await test('whatever the released app does to the lesson during an unfinished restore, one attempt is open at its own step', async () => {
  const [first, second] = await pair()
  await drawAgain(first)
  await save(first, fishDrawing('b1', day(10), day(11)), 1)
  const json = await share(first)
  const [old, copied, blank, mixed] = Object.keys(points) as (keyof typeof points)[]
  type App = ReturnType<typeof olderApp>
  const put = (drawing: SavedPracticeSession, step: number, done = false) => async (app: App) => {
    await app.native.previousWorkStorage.savePreviousWorkSession(drawing, () => true)
    await app.lessons.saveLessonProgress(fish, step, done)
  }
  const restored = { open: 'b1', step: 1, archives: ['a1 a2'] }
  for (const point of [old, copied]) await rollBack(second, json, point, put(finished('a1 a2 a3', day(1), late(1)), last, true), { ...restored, archives: ['a1 a2 a3'] }, 'the old picture went on')
  for (const point of [old, copied, blank]) await rollBack(second, json, point, (app) => app.lessons.saveLessonProgress(fish, 2), restored, 'only the step moved')
  await rollBack(second, json, mixed, (app) => app.lessons.saveLessonProgress(fish, 2), restored, 'only the step moved')
  await rollBack(second, json, blank, put(fishDrawing('c1', late(1), late(2)), last), { open: 'c1', step: last, archives: ['a1 a2', 'b1'] }, 'a third drawing on the blank page')
  await rollBack(second, json, mixed, put(fishDrawing('b1 b2', day(10), late(2)), last), { open: 'b1 b2', step: 1, archives: ['a1 a2'] }, 'the new drawing went on at the old step')
  await rollBack(second, json, mixed, put(fishDrawing('b1 b2', day(10), late(2)), 2), { open: 'b1 b2', step: 2, archives: ['a1 a2'] }, 'the new drawing went on and moved')
  await rollBack(second, json, mixed, async (app) => {
    const B = (await app.native.previousWorkStorage.readPreviousWorkSession(slotId))!
    const done = { ...B, lessonFinished: true, updatedAt: late(2) }
    await put(done, last, true)(app)
    assert.equal(await app.lessons.restartSavedLesson(fish, done, () => true), true)
    await put(fishDrawing('c1', late(3), late(4)), 1)(app)
  }, { open: 'c1', step: 1, archives: ['a1 a2', 'b1'] }, 'Draw again there')

  // Nothing but time chose between these two, so the old drawing is the newer one once it goes on.
  const [one, two] = [nativeEnv(), nativeEnv()]
  await save(one, fishDrawing('a1', day(1), day(2)), 3)
  await save(two, fishDrawing('x1', day(5), day(6)), 1)
  one.kv.set(learningProgressKey, JSON.stringify({ ...progressOf(one), stepByLessonId: { ...progressOf(one).stepByLessonId, [butterfly]: 3 } }))
  for (const point of [old, copied]) await rollBack(one, await share(two), point, put(fishDrawing('a1 a2', day(1), late(1)), 4), { open: 'a1 a2', step: 4, archives: ['x1'] }, 'unrelated')
})

const mixed = 'with the new drawing in and the old step'
const put = async (app: ReturnType<typeof olderApp>, drawing: SavedPracticeSession, step: number) => {
  await app.native.previousWorkStorage.savePreviousWorkSession(drawing, () => true)
  await app.lessons.saveLessonProgress(fish, step, drawing.lessonFinished === true)
}

await test('the restored drawing with every stroke replaced in the released app is still that attempt, at its own step', async () => {
  const [first, second] = await pair()
  await drawAgain(first)
  await save(first, fishDrawing('b1', day(10), day(11)), 1)
  const json = await share(first)
  await rollBack(second, json, mixed, (app) => put(app, fishDrawing('b2', day(10), late(1)), last), { open: 'b2', step: 1, archives: ['a1 a2', 'b1'] }, 'B drawn over')
  await rollBack(second, json, mixed, (app) => put(app, fishDrawing('b2', day(10), late(1)), 2), { open: 'b2', step: 2, archives: ['a1 a2', 'b1'] }, 'B drawn over, and moved')
})

await test('the restored drawing that the released app finished and replaced with Draw again is never brought back', async () => {
  const [first, second] = await pair()
  await drawAgain(first)
  const blankLesson = nativeEnv()
  blankLesson.kv.set(learningProgressKey, JSON.stringify({ version: 1, completedLessonIds: [], stepByLessonId: { [butterfly]: 3 } }))
  type App = ReturnType<typeof olderApp>
  const restart = (app: App, drawing: SavedPracticeSession) => app.lessons.restartSavedLesson(fish, drawing, () => true)
  const open = async (app: App) => (await app.native.previousWorkStorage.readPreviousWorkSession(slotId))!

  await save(first, fishDrawing('b1', day(10), day(11)), 1)
  const started = await share(first)
  for (const strokes of ['b1 b2', 'b2']) {
    // An undo leaves no trace, so the version from the backup is kept as a picture when the one that went on lacks its marks.
    const pictures = ['a1 a2', ...(strokes === 'b2' ? ['b1'] : []), strokes]
    const done = finished(strokes, day(10), late(1))
    const finishAndRestart = async (app: App) => {
      await put(app, done, last)
      assert.equal(await restart(app, done), true)
    }
    await rollBack(second, started, mixed, finishAndRestart, { open: null, step: 0, archives: pictures }, `B finished as ${strokes}, then Draw again`)
    await rollBack(second, started, mixed, async (app) => {
      await finishAndRestart(app)
      await app.lessons.saveLessonProgress(fish, 2)
    }, { open: null, step: 2, archives: pictures }, `B finished as ${strokes}, then Draw again, and moved`)
    await rollBack(second, started, mixed, async (app) => {
      await finishAndRestart(app)
      await put(app, fishDrawing('c1', late(3), late(4)), 1)
    }, { open: 'c1', step: 1, archives: pictures }, `B finished as ${strokes}, then a third drawing`)
    await rollBack(blankLesson, started, mixed, finishAndRestart, { open: null, step: 0, archives: pictures }, `a lesson that was blank, B finished as ${strokes}`)
  }

  // B was already finished in the backup, so Draw again there archives exactly what was restored.
  await save(first, finished('b1', day(10), day(12)), last)
  await rollBack(second, await share(first), mixed, async (app) => assert.equal(await restart(app, await open(app)), true), { open: null, step: 0, archives: ['a1 a2', 'b1'] }, 'Draw again at once')
})

await test('an archive from before the restore, or from the backup itself, is no sign of a later Draw again', async () => {
  const blank = 'with the old drawing out and the new one not in'
  /** A finished picture whose Draw again stopped after archiving it, and that went on: an archive and a newer drawing. */
  const wentOn = async () => {
    const env = nativeEnv()
    env.kv.set(learningProgressKey, JSON.stringify({ version: 1, completedLessonIds: [], stepByLessonId: { [butterfly]: 3 } }))
    const picture = finished('b1', day(10), day(11))
    await save(env, picture, last)
    assert.equal(await env.library.saveDrawing({ ...picture, sessionId: lessonArchiveId(picture) }, openDrawingLease(lessonArchiveId(picture), null)), 'saved')
    await save(env, fishDrawing('b1 b2', day(10), day(12)), 2)
    return env
  }
  const finish = async (target: Env, json: string, label: string) => {
    const env = copyOf(target)
    points[blank](env)
    await assert.rejects(restore(env, json))
    const again = relaunch(env)
    assert.equal((await all(again)).find(({ sessionId }) => sessionId === slotId)?.strokes.length, label === 'here' ? 3 : 2, label)
    assert.deepEqual(pendingIntents(again), [], label)
    return again
  }
  const here = await wentOn()
  const newer = nativeEnv()
  await save(newer, fishDrawing('b1 b2 b3', day(10), day(13)), 3)
  await finish(here, await share(newer), 'here')
  const [, second] = await pair()
  await finish(second, await share(here), 'in the backup')
})

await test('an older backup\'s lesson drawing that loses to the one here is one attempt, and both pictures stay after all its strokes are replaced on both', async () => {
  const source = { kv: new Map<string, string>(), files: new Map<string, string>() }
  const released = olderApp(source)
  await released.native.previousWorkStorage.savePreviousWorkSession(fishDrawing('x1', day(1), day(2)), () => true)
  await released.lessons.saveLessonProgress(fish, 3)
  const json = asOlderApp(await share(nativeEnv(source)))
  const [first, second] = [nativeEnv(), nativeEnv()]
  for (const [env, own, recolored, time] of [[first, 'left', 'x2', 1], [second, 'right', 'x3', 2]] as const) {
    await save(env, fishDrawing(own, day(20 + time), day(20 + time)), time)
    assert.equal((await restore(env, json))?.conflicts, 0)
    await assertFish(env, { open: own, step: time, archives: ['x1'] }, 'the drawing here is newer')
    const picture = (await all(env)).find((drawing) => marks(drawing) === 'x1')!
    const lease = openDrawingLease(picture.sessionId, await env.library.readDrawing(picture.sessionId))
    assert.equal(await env.library.saveDrawing({ ...picture, strokes: [ink(recolored)], updatedAt: late(time) }, lease), 'saved')
  }
  const [fromFirst, fromSecond] = [await share(first), await share(second)]
  for (const [env, file] of [[first, fromSecond], [second, fromFirst]] as const) {
    assert.equal((await restore(env, file))?.conflicts, 0)
    await assertFish(env, { open: 'right', step: 2, archives: ['left', 'x2', 'x3'] }, 'neither has the other\'s marks')
  }
})

// --- Follow-ups from #148's review (#158) -----------------------------------------------------------------------------------------------
const slotFile = recordRoot + drawingRecordFileName(slotId)
const isSlot = (uri: string) => uri.startsWith(slotFile)
const isProgress = (key: string) => key === learningProgressKey
const unfinishedOf = (env: Env) => progressOf(env).unfinishedLessons?.[fish.id]
const setStep = (env: Env, step: number) => {
  const progress = progressOf(env)
  env.kv.set(learningProgressKey, JSON.stringify({ ...progress, stepByLessonId: { ...progress.stepByLessonId, [fish.id]: step } }))
}
/** As an older app leaves the progress: no attempt records, and nothing about what is unfinished. */
function withoutRecords(env: Env) {
  const { version, completedLessonIds, stepByLessonId } = progressOf(env)
  env.kv.set(learningProgressKey, JSON.stringify({ version, completedLessonIds, stepByLessonId }))
}
/** A finished and Draw again archived it, but the slot could not be emptied. */
async function stuckRestart(older = false) {
  const env = nativeEnv()
  await save(env, finished('a1 a2', day(1), day(2)), last)
  env.faults.removeFails = isSlot
  await assert.rejects(drawAgain(env))
  env.faults.removeFails = undefined
  if (older) withoutRecords(env)
  const ids = (await all(env)).map(({ sessionId }) => sessionId)
  assert.equal(ids.length, 2, 'the slot and its archive')
  return { env, archiveId: ids.find((id) => id !== slotId)! }
}
/** Only a Delete all whose marker is torn: the whole library is held. */
const holdLibrary = (env: Env) => env.files.set(`${replayRoot}clear.json`, '{torn')

await test('a finished lesson opens while its archive can\'t be read, nothing is removed, and the restart finishes later', async () => {
  for (const older of [true, false]) {
    const { env, archiveId } = await stuckRestart(older)
    const archiveFile = recordRoot + drawingRecordFileName(archiveId)
    const label = older ? 'an older app\'s restart' : 'a recorded restart'
    const held = copyOf(env)
    holdLibrary(held)
    await assert.rejects(opened(held), (error: Error) => error.name === 'LibraryReplayRepairError', `${label}: a held library still holds the lesson`)
    const files = new Map(env.files)
    const faulty = nativeEnv(env)
    faulty.faults.readFails = (uri) => uri === archiveFile
    const { drawing } = await faulty.lessons.readLessonAttempt(fish)
    assert.equal(marks(drawing), 'a1 a2', label)
    assert.deepEqual(new Map(env.files), files, `${label}: both drawings are still there`)
    await assertFish(env, { open: null, step: 0, archives: ['a1 a2'] }, `${label}, once it can be read`)
  }
  // B got past its first step and an old copy of A shows through: that is still not B, whether or not A's archive opens.
  const { env, archiveId } = await stuckRestart()
  const progress = progressOf(env)
  env.kv.set(learningProgressKey, JSON.stringify({ ...progress, unfinishedLessons: undefined }))
  setStep(env, 1)
  env.faults.readFails = (uri) => uri === recordRoot + drawingRecordFileName(archiveId)
  await assert.rejects(env.lessons.readLessonAttempt(fish))
})

await test('an archive opens and can be deleted while a later attempt can\'t be read, unless a restart still needs it', async () => {
  for (const step of [0, 1]) {
    const env = nativeEnv()
    await save(env, finished('a1 a2', day(1), day(2)), last)
    await drawAgain(env)
    // At the first step only the drawing is saved: no step is written that could tell B from a restart.
    if (step) await save(env, fishDrawing('b1', day(10), day(11)), step)
    else assert.equal(await env.library.saveDrawing(fishDrawing('b1', day(10), day(11)), openDrawingLease(slotId, null)), 'saved')
    const archiveId = (await all(env)).find(({ sessionId }) => sessionId !== slotId)!.sessionId
    const held = copyOf(env)
    holdLibrary(held)
    await assert.rejects(held.lessons.readDrawingToOpen(archiveId), undefined, 'a held library holds the archive too')
    env.faults.readFails = isSlot
    assert.equal(marks(await withinTurns(env.lessons.readDrawingToOpen(archiveId), 'open')), 'a1 a2', `step ${step}: opens`)
    assert.equal(await withinTurns(env.library.deleteDrawing(archiveId), 'delete'), true, `step ${step}: deletes`)
    env.faults.readFails = undefined
    await assertFish(env, { open: 'b1', step, archives: [] }, `step ${step}: B is untouched`)
  }
  for (const older of [true, false]) {
    const { env, archiveId } = await stuckRestart(older)
    env.faults.readFails = isSlot
    const before = new Map(env.files)
    await assert.rejects(env.lessons.readDrawingToOpen(archiveId), undefined, 'the restart needs it as it is')
    await assert.rejects(env.library.deleteDrawing(archiveId))
    assert.deepEqual(new Map(env.files), before)
    env.faults.readFails = undefined
    await assertFish(env, { open: null, step: 0, archives: ['a1 a2'] }, 'and then finishes')
  }
})

/** A drawing at step 3 whose Delete reset the step, could not remove it, and could not put the step back. */
async function failedDelete(recorded: boolean) {
  const env = nativeEnv()
  if (recorded) {
    await save(env, finished('a1 a2', day(1), day(2)), last)
    await drawAgain(env)
  }
  await save(env, fishDrawing('b1', day(10), day(10)), 1)
  const earlier = await share(env)
  await save(env, fishDrawing('b1 b2', day(10), day(11)), 3)
  const before = { earlier, record: recordOf(env), archives: recorded ? ['a1 a2'] : [] }
  let sets = 0
  env.faults.removeFails = isSlot
  env.faults.setFails = (key) => isProgress(key) && (sets += 1) > 1
  await assert.rejects(env.library.deleteDrawing(slotId))
  assert.equal(progressOf(env).stepByLessonId[fish.id], 0, 'the step on disk is still the reset one')
  env.faults.removeFails = undefined
  return { env, ...before }
}

await test('a Delete whose rollback fails too gives the drawing its step and record back later', async () => {
  for (const recorded of [false, true]) {
    const label = recorded ? 'with a record' : 'without a record'
    const { env, record, archives, earlier } = await failedDelete(recorded)
    assert.deepEqual(await opened(copyOf(env)), { marks: 'b1 b2', step: 3, finished: false }, label)
    const full = nativeEnv(env)
    full.faults.setFails = isProgress
    assert.equal((await full.lessons.readLessonAttempt(fish)).progress.stepByLessonId[fish.id], 3, `${label}: even on a full device`)
    // A backup made before the lesson opens again carries the real step, and so does a restore here.
    const other = nativeEnv()
    await restore(other, await share(env))
    await assertFish(other, { open: 'b1 b2', step: 3, archives }, `${label}: in a backup`)
    for (const json of [await share(env), earlier, asOlderApp(earlier)]) {
      const restored = copyOf(env)
      await restore(restored, json)
      await assertFish(restored, { open: 'b1 b2', step: 3, archives }, `${label}: after a restore`)
    }
    // Trying again needs no room, and nothing of the earlier try comes back with the next drawing.
    const again = nativeEnv({ kv: new Map(env.kv), files: copyFiles(env.files) })
    again.faults.setFails = isProgress
    assert.equal(await again.library.deleteDrawing(slotId), true, `${label}: Delete on a full device`)
    again.faults.setFails = undefined
    await assertFish(again, { open: null, step: 0, archives }, `${label}: deleted`)
    await save(again, fishDrawing('c1', day(20), day(21)), 1)
    await assertFish(again, { open: 'c1', step: 1, archives }, `${label}: the next drawing has its own step`)
    // Going on in a player that was open the whole time saves its own step.
    await save(env, fishDrawing('b1 b2 b3', day(10), day(12)), 4).catch(() => undefined)
    env.faults.setFails = undefined
    await save(env, fishDrawing('b1 b2 b3', day(10), day(12)), 4)
    assert.deepEqual([recordOf(env), unfinishedOf(env)], [record, undefined], `${label}: the attempt is the same one`)
    await assertFish(env, { open: 'b1 b2 b3', step: 4, archives }, `${label}: went on`)
  }
})

await test('a Delete that worked is never undone, even if a restore brings the same drawing back', async () => {
  const env = nativeEnv()
  await save(env, fishDrawing('b1 b2', day(10), day(11)), 1)
  const json = await share(env)
  await save(env, fishDrawing('b1 b2 b3', day(10), day(12)), 3)
  let sets = 0
  env.faults.setFails = (key) => isProgress(key) && (sets += 1) > 1 // Only the note that it finished is lost.
  assert.equal(await env.library.deleteDrawing(slotId), true)
  env.faults.setFails = undefined
  assert.equal(unfinishedOf(env)?.action, 'delete')
  await assertFish(copyOf(env), { open: null, step: 0, archives: [] }, 'deleted')
  const next = copyOf(env)
  assert.equal(await next.library.saveDrawing(fishDrawing('c1', day(20), day(21)), openDrawingLease(slotId, null)), 'saved')
  await assertFish(next, { open: 'c1', step: 0, archives: [] }, 'the next drawing doesn\'t get the deleted one\'s step')
  forgetDeleted(env)
  await restore(env, json)
  await assertFish(env, { open: 'b1 b2', step: 1, archives: [] }, 'the backup\'s drawing at the backup\'s step')
})

await test('a step that was saved after its player ended says so, and still lets nothing move on', async () => {
  for (const ends of ['before the write', 'during the write'] as const) {
    const env = nativeEnv()
    await save(env, fishDrawing('b1', day(10), day(11)), 1)
    let active = true
    const lease = openDrawingLease(slotId, await env.library.readDrawing(slotId))
    const { setItem, getItem } = env.asyncStorage
    if (ends === 'during the write') env.asyncStorage.setItem = async (key, value) => { active = false; await setItem(key, value) }
    else env.asyncStorage.getItem = async (key) => { if (isProgress(key)) active = false; return getItem(key) }
    const status = await env.lessons.saveLessonProgress(fish, 2, false, lease, () => active)
    const written = progressOf(env).stepByLessonId[fish.id] === 2
    assert.deepEqual([status, written], ends === 'during the write' ? ['committed', true] : ['revoked', false], ends)
  }
})

await test('a backup from before Draw again, whose settings can\'t be saved, never has its drawing placed and removed again', async () => {
  for (const older of [false, true]) {
    const [first] = await pair()
    const json = await share(first)
    await drawAgain(first)
    if (older) withoutRecords(first)
    const backup = JSON.parse(json)
    backup.artFavorites = ['animals/cat']
    for (const way of ['Learn', 'My drawings']) {
      const label = `${way}, ${older ? 'an older app\'s restart' : 'recorded'}`
      const env = copyOf(first)
      env.faults.setFails = () => true
      const slots: string[] = []
      env.faults.writeGate = (uri) => { if (isSlot(uri)) slots.push(uri); return undefined }
      // The restore only adds an origin to A's record. It stops there and finishes at the next read.
      await assert.rejects(restore(env, JSON.stringify(backup)), DrawingRestoreWriteError, label)
      assert.deepEqual(slots, [], `${label}: nothing is put in the lesson that recovery could take for a leftover`)
      const after = relaunch(env)
      if (way === 'My drawings') assert.deepEqual((await after.galleryDrawings()).map(marks), ['a1 a2'], label)
      await assertFish(after, { open: null, step: 0, archives: ['a1 a2'] }, label)
      await restore(after, JSON.stringify(backup))
      await assertFish(after, { open: null, step: 0, archives: ['a1 a2'] }, `${label}, retried`)
    }
  }
})

await test('a finished drawing a restore put in the lesson stays there, whatever else could not be saved', async () => {
  // A newer attempt arrives in the empty lesson, and its step can't be written.
  const [first] = await pair()
  await drawAgain(first)
  const other = nativeEnv()
  await save(other, finished('c1 c2', late(1), late(2)), last)
  for (const way of ['Learn', 'My drawings']) {
    const env = copyOf(first)
    env.faults.setFails = isProgress
    await assert.rejects(restore(env, await share(other)), DrawingRestoreWriteError)
    const after = relaunch(env)
    if (way === 'My drawings') assert.deepEqual((await after.galleryDrawings()).map(marks).sort(), ['a1 a2', 'c1 c2'])
    await assertFish(after, { open: 'c1 c2', step: last, finished: true, archives: ['a1 a2'] }, way)
  }
  // A file whose record is damaged: its drawing is restored at the first step, next to an identical archive.
  const A = finished('a1 a2', day(1), day(2))
  const source = nativeEnv()
  await save(source, A, last)
  await source.library.saveNewDrawing({ ...A, sessionId: lessonArchiveId(A) })
  const damaged = JSON.parse(await share(source))
  damaged.lessonAttempts = 'lost'
  const env = nativeEnv()
  await restore(env, JSON.stringify(damaged))
  assert.equal(progressOf(env).stepByLessonId[fish.id], 0)
  await assertFish(env, { open: 'a1 a2', step: last, finished: true, archives: ['a1 a2'] }, 'no Draw again happened here')
  await drawAgain(env)
  await assertFish(env, { open: null, step: 0, archives: ['a1 a2'] }, 'and Draw again still keeps one')
})

await test('a later step from a restore or anywhere else never cancels an interrupted Draw again', async () => {
  const source = nativeEnv()
  await save(source, finished('a1 a2', day(1), day(2)), last)
  const done = { open: null, step: 0, archives: ['a1 a2'] }
  for (const older of [false, true]) {
    const { env } = await stuckRestart(older)
    const json = older ? asOlderApp(await share(source)) : await share(source)
    const restored = copyOf(env)
    assert.equal((await restore(restored, json))?.conflicts, 0)
    assert.equal(unfinishedOf(restored), undefined, 'the restore finished it')
    await assertFish(restored, done, `restored, ${older ? 'older' : 'recorded'}`)
    await sweep(env, json, done, `restored and stopped, ${older ? 'older' : 'recorded'}`)
  }
  for (const way of ['Learn', 'My drawings', 'delete the archive', 'a backup', 'a restore'] as const) {
    const { env, archiveId } = await stuckRestart()
    setStep(env, last)
    if (way === 'My drawings') assert.deepEqual((await env.galleryDrawings()).map(({ sessionId }) => sessionId), [archiveId], 'one tile')
    if (way === 'delete the archive') {
      assert.equal(await env.library.deleteDrawing(archiveId), true)
      await assertFish(env, { ...done, archives: [] }, way)
      continue
    }
    if (way === 'a restore') await restore(env, await share(source))
    const there = way === 'a backup' ? nativeEnv() : env
    if (way === 'a backup') await restore(there, await share(env))
    await assertFish(there, done, way)
    assert.equal(unfinishedOf(there), undefined, `${way}: nothing is unfinished`)
    await save(there, fishDrawing('b1', day(10), day(11)), 2)
    await assertFish(there, { open: 'b1', step: 2, archives: ['a1 a2'] }, `${way}, then B`)
  }
})

await test('marks made after a failed Draw again are never lost with the slot: only an archive that has them replaces it', async () => {
  for (const colored of [false, true]) {
    const { env, archiveId } = await stuckRestart()
    // The player is still open: the child draws on, and Draw again can't write this time.
    const lease = openDrawingLease(slotId, await env.library.readDrawing(slotId))
    assert.equal(await env.library.saveDrawing(finished('a1 a2 more', day(1), day(3)), lease), 'saved')
    if (colored) {
      // The older archive was colored later than that.
      const archive = (await env.lessons.readDrawingToOpen(archiveId))!
      assert.equal(await env.library.saveDrawing({ ...archive, updatedAt: day(4), strokes: [...archive.strokes, ink('color')] }, openDrawingLease(archiveId, archive)), 'saved')
    }
    env.faults.writeFails = (uri) => uri.startsWith(recordRoot)
    await assert.rejects(drawAgain(env))
    env.faults.writeFails = undefined
    const label = colored ? 'colored archive' : 'older archive'
    const older = colored ? 'a1 a2 color' : 'a1 a2'
    for (const way of ['Learn', 'a restore', 'a backup'] as const) {
      const here = copyOf(env)
      const there = way === 'a backup' ? nativeEnv() : here
      if (way !== 'Learn') await restore(there, await share(way === 'a restore' ? nativeEnv() : here))
      if (way !== 'a backup') await opened(there)
      const pictures = (await all(there)).map(marks)
      assert.ok(pictures.includes('a1 a2 more'), `${label}, ${way}: ${JSON.stringify(pictures)}`)
      if (way !== 'a backup') assert.ok(pictures.includes(older), `${label}, ${way}`)
    }
  }
})

// --- Gemini review A1 -------------------------------------------------------------------------------------------------------
/** Only the first progress write lands, so what comes after the reset is lost. */
function firstSettingOnly(env: Env) {
  let sets = 0
  env.faults.setFails = (key) => isProgress(key) && (sets += 1) > 1
}
/** Settles the library as My drawings does, without opening the lesson, which would tidy up after itself. */
const settleLibrary = (env: Env) => env.native.previousWorkStorage.loadPreviousWorkSessions(() => true, () => undefined)

await test('a failed Delete of a drawing that then can\'t be read never changes what a restore put in the lesson', async () => {
  const other = nativeEnv()
  await save(other, finished('y1', day(1), day(2)), last)
  await drawAgain(other)
  await save(other, fishDrawing('a1', day(10), day(10)), 1)
  const json = await share(other)
  const env = nativeEnv()
  await save(env, fishDrawing('a1 a2', day(10), day(11)), 3)
  env.faults.removeFails = isSlot
  firstSettingOnly(env)
  await assert.rejects(env.library.deleteDrawing(slotId))
  env.faults.removeFails = undefined
  env.faults.setFails = undefined
  assert.deepEqual(unfinishedOf(env), { action: 'delete', drawing: day(10), before: { step: 3 } })
  for (const uri of [...env.files.keys()].filter(isSlot)) env.files.set(uri, '{torn')
  const done = { open: 'a1', step: 1, archives: ['y1'] }
  for (const stop of [stops, oneFails]) {
    for (let stopAt = 1; ; stopAt += 1) {
      const device = copyOf(env)
      const writes = stop(device, stopAt)
      await restore(device, json).catch(() => undefined)
      const whole = writes() < stopAt
      const label = whole ? 'restored' : `stopped at write ${stopAt}`
      const after = relaunch(device)
      await settleLibrary(after)
      if (await after.library.readDrawing(slotId).catch(() => null)) {
        assert.equal(unfinishedOf(after), undefined, `${label}: nothing is left to undo the restore`)
        await assertFish(after, done, label)
      }
      await restore(after, json)
      await assertFish(after, done, `${label}, restored again`)
      assert.deepEqual(recordOf(after)?.ended.map(({ drawing }) => drawing), [day(1)], `${label}: the history stays`)
      if (whole) { assert.ok(stopAt > 4); break }
    }
  }
})

await test('a restore waits for a lesson drawing that can\'t be read for now, instead of keeping a Delete that is over', async () => {
  const env = nativeEnv()
  await save(env, fishDrawing('b1 b2', day(10), day(11)), 1)
  const json = await share(env)
  await save(env, fishDrawing('b1 b2 b3', day(10), day(12)), 3)
  firstSettingOnly(env)
  assert.equal(await env.library.deleteDrawing(slotId), true)
  env.faults.setFails = undefined
  assert.equal(unfinishedOf(env)?.action, 'delete')
  forgetDeleted(env)
  const before = [new Map(env.kv), new Map(env.files)]
  let failed = false
  env.faults.infoFails = (uri) => !failed && isSlot(uri) && (failed = true)
  const error = await restore(env, json).then(() => null, (cause: unknown) => cause)
  if (!error) await assertFish(copyOf(env), { open: 'b1 b2', step: 1, archives: [] }, 'after one failed read')
  assert.ok(error, 'the restore stops, to be tried again')
  assert.deepEqual([new Map(env.kv), new Map(env.files)], before, 'nothing changed')
  await restore(env, json)
  assert.equal(unfinishedOf(env), undefined)
  await assertFish(env, { open: 'b1 b2', step: 1, archives: [] }, 'tried again')
})

await test('a restore that empties the lesson leaves no unfinished Draw again behind, stopped at any write or not', async () => {
  const source = nativeEnv()
  await save(source, finished('a1 a2', day(1), day(2)), last)
  const json = await share(source)
  const { env } = await stuckRestart()
  assert.equal(unfinishedOf(env)?.action, 'restart')
  let emptied = 0
  for (let stopAt = 1; ; stopAt += 1) {
    const device = copyOf(env)
    const writes = stops(device, stopAt)
    await restore(device, json).catch(() => undefined)
    const whole = writes() < stopAt
    const label = whole ? 'restored' : `stopped at write ${stopAt}`
    const after = relaunch(device)
    const ids = (await settleLibrary(after)).map(({ sessionId }) => sessionId)
    if (!ids.includes(slotId)) {
      emptied += 1
      assert.equal(unfinishedOf(after), undefined, `${label}: the lesson is empty, so nothing is unfinished`)
    }
    await assertFish(after, { open: null, step: 0, archives: ['a1 a2'] }, label)
    if (whole) break
  }
  assert.ok(emptied > 1, 'it also stopped after the lesson was emptied')
})

await test('marks saved after a failed Draw again stay, even when the clock moved back or stood still', async () => {
  for (const [clock, at] of [['moved back', day(4)], ['stood still', day(5)]] as const) {
    for (const colored of [false, true]) {
      const env = nativeEnv()
      await save(env, finished('a1 a2', day(1), day(5)), last)
      env.faults.removeFails = isSlot
      await assert.rejects(drawAgain(env))
      env.faults.removeFails = undefined
      const archiveId = (await all(env)).find(({ sessionId }) => sessionId !== slotId)!.sessionId
      const lease = openDrawingLease(slotId, await env.library.readDrawing(slotId))
      assert.equal(await env.library.saveDrawing(finished('a1 a2 more', day(1), at), lease), 'saved')
      if (colored) {
        const archive = (await env.library.readDrawing(archiveId))!
        assert.equal(await env.library.saveDrawing({ ...archive, updatedAt: day(6), strokes: [...archive.strokes, ink('color')] }, openDrawingLease(archiveId, archive)), 'saved')
      }
      const older = colored ? 'a1 a2 color' : 'a1 a2'
      const newerAttempt = nativeEnv()
      await save(newerAttempt, fishDrawing('c1', late(1), late(2)), 1)
      const ways: Record<string, (device: Env) => Promise<unknown>> = {
        Learn: opened,
        'My drawings': (device) => device.galleryDrawings(),
        'opening the archive': (device) => device.lessons.readDrawingToOpen(archiveId),
        'a backup': async (device) => {
          const pictures = JSON.parse(await share(device)).drawings.map(marks)
          assert.ok(pictures.includes('a1 a2 more'), `${clock}, backup: ${JSON.stringify(pictures)}`)
        },
        'a restore': async (device) => restore(device, await share(nativeEnv())),
        'a restore of a newer attempt': async (device) => restore(device, await share(newerAttempt)),
        'Draw again': async (device) => assert.equal(await drawAgain(device), 'current'),
      }
      for (const [way, act] of Object.entries(ways)) {
        const label = `${clock}, ${colored ? 'colored archive' : 'archive'}, ${way}`
        const device = copyOf(env)
        await act(device)
        await opened(device)
        const pictures = (await all(device)).map(marks)
        assert.ok(pictures.includes('a1 a2 more'), `${label}: ${JSON.stringify(pictures)}`)
        assert.ok(pictures.includes(older), `${label}: ${JSON.stringify(pictures)}`)
        if (way === 'Draw again') await assertFish(device, { open: null, step: 0, archives: [older, 'a1 a2 more'].sort() }, label)
      }
    }
  }
})

await test('a drawing an older app saved with its clock moved back is kept when the restore finishes', async () => {
  const [first, second] = await pair()
  await drawAgain(first)
  await save(first, fishDrawing('b1', day(10), day(11)), 1)
  const json = await share(first)
  const env = copyOf(second)
  points['with the old drawing archived and still in the lesson'](env)
  await assert.rejects(restore(env, json))
  const older = olderApp({ kv: env.kv, files: env.files })
  await older.native.previousWorkStorage.savePreviousWorkSession(finished('a1 a2 more', day(1), day(2)), () => true)
  await assertFish(relaunch(env), { open: 'b1', step: 1, archives: ['a1 a2', 'a1 a2 more'] }, 'finished')
})

await test('every edit is saved at a later time than the one before, whatever the clock says', async () => {
  const env = nativeEnv()
  await save(env, fishDrawing('a1', day(1), late(5)), 1)
  const editor = mountEditor(env.library, (await env.library.readDrawing(slotId))!, true)
  let before = late(5)
  for (const name of ['b', 'bb', 'bbb']) {
    editor.stroke(name)
    const { updatedAt } = editor.view.session
    assert.ok(Date.parse(updatedAt) > Date.parse(before), `${updatedAt} is after ${before}`)
    before = updatedAt
  }
  assert.equal(await editor.view.save(), 'saved')
  assert.equal((await env.library.readDrawing(slotId))?.updatedAt, before)
})

await test('a Draw again whose step can\'t be saved keeps its drawing until it can', async () => {
  const { env } = await stuckRestart()
  setStep(env, 3)
  env.faults.setFails = isProgress
  const error = await env.lessons.readLessonAttempt(fish).then(() => null, (cause: unknown) => cause)
  assert.ok((await all(env)).some(({ sessionId }) => sessionId === slotId), 'the lesson is not emptied at step 3')
  assert.ok(error, 'and the child can try again')
  env.faults.setFails = undefined
  await assertFish(env, { open: null, step: 0, archives: ['a1 a2'] }, 'once there is room')
})

await test('a failed Delete of a lesson that had no step gives back no step, so it never looks started over', async () => {
  const env = nativeEnv()
  const A = finished('a1 a2', day(1), day(2))
  await env.library.saveNewDrawing(A)
  await env.library.saveNewDrawing({ ...A, sessionId: lessonArchiveId(A) })
  assert.equal(progressOf(env).stepByLessonId[fish.id], undefined)
  env.faults.removeFails = isSlot
  firstSettingOnly(env)
  await assert.rejects(env.library.deleteDrawing(slotId))
  env.faults.removeFails = undefined
  env.faults.setFails = undefined
  await assertFish(env, { open: 'a1 a2', step: last, finished: true, archives: ['a1 a2'] }, 'still in the lesson')
  assert.equal(progressOf(env).stepByLessonId[fish.id], undefined)
})

await test('an archive an older app colored still finishes its Draw again before it is opened or deleted', async () => {
  for (const older of [false, true]) {
    for (const way of ['delete', 'open', 'My drawings'] as const) {
      const label = `${way}, ${older ? 'an older app\'s restart' : 'recorded'}`
      const { env, archiveId } = await stuckRestart(older)
      const app = olderApp({ kv: env.kv, files: env.files })
      const archive = (await app.native.previousWorkStorage.readPreviousWorkSession(archiveId))!
      await app.native.previousWorkStorage.savePreviousWorkSession({ ...archive, updatedAt: late(1), strokes: [...archive.strokes, ink('color')] }, () => true)
      const after = relaunch(env)
      if (way === 'delete') assert.equal(await withinTurns(after.library.deleteDrawing(archiveId), way), true)
      if (way === 'open') assert.equal(marks(await withinTurns(after.lessons.readDrawingToOpen(archiveId), way)), 'a1 a2 color')
      if (way === 'My drawings') assert.deepEqual((await after.galleryDrawings()).map(marks), ['a1 a2 color'], label)
      assert.equal((await all(after)).some(({ sessionId }) => sessionId === slotId), false, `${label}: the lesson is empty`)
      await assertFish(after, { open: null, step: 0, archives: way === 'delete' ? [] : ['a1 a2 color'] }, label)
    }
  }
})

await test('an older app\'s restart is recognized by any of its archives, and an archive only covers what it holds', async () => {
  const slot = finished('a1 a2', day(1), day(5))
  const archiveOf = (drawing: SavedPracticeSession) => ({ ...drawing, sessionId: lessonArchiveId(drawing) })
  const exact = archiveOf(slot)
  const earlier = archiveOf(finished('a1', day(1), day(3)))
  for (const archives of [[exact, earlier], [earlier, exact]]) {
    const side = lessonSide({ slot, archives, step: 0 })
    assert.deepEqual([side.slot, side.leftover], [null, slot], 'whichever comes first')
  }
  assert.equal(lessonSide({ slot, archives: [earlier], step: 0 }).leftover, null)
  const more = finished('a1 a2 more', day(1), day(5))
  const colored = { ...exact, updatedAt: day(6), strokes: [...exact.strokes, ink('color')] }
  assert.deepEqual([exact, colored].map((archive) => archiveCovers(archive, slot)), [true, true])
  assert.deepEqual([exact, colored, earlier].map((archive) => archiveCovers(archive, more)), [false, false, false])
})

// --- Gemini review A2 -------------------------------------------------------------------------------------------------------
const archiveOf = (drawing: SavedPracticeSession, more: Partial<SavedPracticeSession> = {}): SavedPracticeSession => ({ ...drawing, sessionId: lessonArchiveId(drawing), ...more })
const inks = (names: string) => names.split(' ').map((name) => ink(name))
const eraser: PracticeStroke = { ...ink('rub'), mode: 'erase' }
/** A device with these archives, started over, and maybe a drawing in the lesson. */
async function withArchives(archives: SavedPracticeSession[], open?: SavedPracticeSession, step = 0) {
  const env = nativeEnv()
  env.kv.set(learningProgressKey, JSON.stringify({ version: 1, completedLessonIds: [], stepByLessonId: { [butterfly]: 3, [fish.id]: step } }))
  for (const archive of archives) assert.equal(await env.library.saveNewDrawing(archive), true)
  if (open) await env.library.saveNewDrawing(open)
  return env
}
/** A finished, Draw again that can't empty the slot, marks saved with the clock moved back, then Draw again: two pictures. */
async function twoPictures(colored: boolean) {
  const env = nativeEnv()
  await save(env, finished('a1 a2', day(1), day(5)), last)
  env.faults.removeFails = isSlot
  await assert.rejects(drawAgain(env))
  env.faults.removeFails = undefined
  const archiveId = (await all(env)).find(({ sessionId }) => sessionId !== slotId)!.sessionId
  assert.equal(await env.library.saveDrawing(finished('a1 a2 more', day(1), day(4)), openDrawingLease(slotId, await env.library.readDrawing(slotId))), 'saved')
  if (colored) {
    const archive = (await env.library.readDrawing(archiveId))!
    assert.equal(await env.library.saveDrawing({ ...archive, updatedAt: day(6), strokes: inks('a1 a2 color') }, openDrawingLease(archiveId, archive)), 'saved')
  }
  assert.equal(await drawAgain(env), 'current')
  return env
}

for (const colored of [false, true]) {
  await test(`two pictures from one attempt${colored ? ', one colored since,' : ''} both come back from a backup, in any order and stopped at any write`, async () => {
    const source = await twoPictures(colored)
    const pictures = [colored ? 'a1 a2 color' : 'a1 a2', 'a1 a2 more']
    const done = { open: null, step: 0, archives: pictures }
    assert.deepEqual(await archived(source), pictures)
    const json = await share(source)
    const reversed = JSON.parse(json)
    reversed.drawings.reverse()
    for (const [order, file] of [['as saved', json], ['reversed', JSON.stringify(reversed)], ['older', asOlderApp(json)]]) {
      const label = `${colored ? 'colored' : 'plain'}, ${order}`
      const fresh = nativeEnv()
      const first = await restore(fresh, file)
      assert.deepEqual([await archived(fresh), first?.added, first?.conflicts], [pictures, 2, 0], label)
      const again = await restore(fresh, file)
      assert.deepEqual([await archived(fresh), again?.unchanged], [pictures, 2], `${label}, again`)
    }
    const back = copyOf(source)
    await back.native.previousWorkStorage.queuePreviousWorkWrite(back.native.previousWorkStorage.clearAllSessionsInQueue)
    await restore(back, json)
    assert.deepEqual(await archived(back), pictures, 'after Delete all')
    await sweep(nativeEnv(), json, done, 'a fresh device')
    await sweep((await pair())[1], json, done, 'a device with the first picture still in the lesson')
  })
}

await test('a newer version of either of two archives is kept up to date, whichever is newer here', async () => {
  for (const change of ['a1 a2', 'a1 a2 more']) {
    const source = await twoPictures(false)
    const device = nativeEnv()
    await restore(device, await share(source))
    const picture = (await all(source)).find((drawing) => marks(drawing) === change)!
    const edited = { ...picture, updatedAt: late(1), strokes: [...picture.strokes, ink('new')] }
    assert.equal(await source.library.saveDrawing(edited, openDrawingLease(picture.sessionId, picture)), 'saved')
    const result = await restore(device, await share(source))
    assert.deepEqual(await archived(device), [`${change} new`, change === 'a1 a2' ? 'a1 a2 more' : 'a1 a2'].sort(), change)
    assert.deepEqual([result?.updated, result?.unchanged, result?.conflicts], [1, 1, 0], change)
  }
})

await test('archives with one ID but different marks on two devices are both kept, and the devices then agree', async () => {
  const base = finished('a1 a2', day(1), day(5))
  const version = (strokes: string, updatedAt: string) => archiveOf(base, { updatedAt, strokes: inks(strokes) })
  for (const [left, right, label] of [
    [version('a1 a2 left', day(6)), version('a1 a2 right', day(7)), 'both edited'],
    [version('a1 a2 left', day(5)), version('a1 a2 right', day(5)), 'neither edited'],
  ] as const) {
    const [one, two] = [await withArchives([left]), await withArchives([right])]
    const [fromOne, fromTwo] = [await share(one), await share(two)]
    for (let time = 0; time < 2; time += 1) {
      for (const [env, json] of [[one, fromTwo], [two, fromOne]] as const) {
        assert.equal((await restore(env, json))?.conflicts, 0)
        assert.deepEqual(await archived(env), ['a1 a2 left', 'a1 a2 right'], `${label}, time ${time + 1}`)
      }
    }
    await restore(one, await share(two))
    assert.deepEqual(await archived(one), ['a1 a2 left', 'a1 a2 right'], `${label}, both ways`)
    // Their IDs may be crossed now. Going on with one of them on one device never costs the other device either picture.
    const picture = (await all(two)).find((drawing) => marks(drawing) === 'a1 a2 left')!
    assert.equal(await two.library.saveDrawing({ ...picture, updatedAt: late(1), strokes: [...picture.strokes, ink('new')] }, openDrawingLease(picture.sessionId, picture)), 'saved')
    const json = JSON.parse(await share(two))
    for (const drawings of [json.drawings, [...json.drawings].reverse()]) {
      const env = copyOf(one)
      await restore(env, JSON.stringify({ ...json, drawings }))
      const pictures = await archived(env)
      for (const expected of ['a1 a2 left new', 'a1 a2 right']) assert.ok(pictures.includes(expected), `${label}: ${JSON.stringify(pictures)}`)
    }
  }
})

const colorA = finished('a1 a2', day(1), day(2))
const coloredA = archiveOf(colorA, { updatedAt: day(3), strokes: inks('a1 a2 color') })
const plainA = archiveOf(finished('a1 a2', day(1), day(1)))
async function savedInOlderApp(env: Env, drawing: SavedPracticeSession) {
  const app = olderApp({ kv: env.kv, files: env.files })
  await app.native.previousWorkStorage.savePreviousWorkSession(drawing, () => true)
  return relaunch(env)
}
// Path A: the lesson holds attempt A, which went on in an older app while the restore of B was unfinished.
for (const [label, archives] of [['a colored archive', [coloredA]], ['a colored archive listed first', [coloredA, plainA]], ['a colored archive listed last', [plainA, coloredA]]] as const) {
  await test(`finishing a stopped restore never writes the lesson's old drawing over ${label}`, async () => {
    const other = nativeEnv()
    await save(other, fishDrawing('b1', day(10), day(11)), 1)
    const env = await withArchives([...archives], colorA, last)
    points['before anything landed'](env)
    await assert.rejects(restore(env, await share(other)))
    const after = await savedInOlderApp(env, finished('a1 a2 slotMore', day(1), day(4)))
    await assertFish(after, { open: 'b1', step: 1, archives: ['a1 a2 color', 'a1 a2 slotMore'] }, label)
    await restore(after, await share(other))
    await assertFish(after, { open: 'b1', step: 1, archives: ['a1 a2 color', 'a1 a2 slotMore'] }, `${label}, restored again`)
  })
}
// Path B: the backup has both, and an older app's new attempt keeps its drawing out of the lesson.
await test('finishing a stopped restore never writes the backup\'s lesson drawing over a colored archive', async () => {
  const source = await withArchives([coloredA], finished('a1 a2 slotMore', day(1), day(4)), last)
  const blank = nativeEnv()
  points['before anything landed'](blank)
  await assert.rejects(restore(blank, await share(source)))
  const after = await savedInOlderApp(blank, fishDrawing('c1', late(1), late(2)))
  for (let time = 0; time < 2; time += 1) {
    assert.deepEqual((await all(after)).map(marks).sort(), ['a1 a2 color', 'a1 a2 slotMore', 'c1'], `time ${time + 1}`)
    await restore(after, await share(source))
  }
})

await test('a colored archive from before the restore never stands in for the backup\'s newer drawing', async () => {
  const env = await withArchives([archiveOf(colorA, { updatedAt: day(6), strokes: inks('a1 a2 color') })], finished('a1 a2', day(1), day(4)), last)
  const source = await withArchives([], finished('a1 a2 more', day(1), day(5)), last)
  points['with the old drawing out and the new one not in'](env)
  await assert.rejects(restore(env, await share(source)))
  assert.deepEqual((await all(relaunch(env))).map(marks).sort(), ['a1 a2 color', 'a1 a2 more'])
})

await test('a backup\'s colored archive arrives even when that attempt\'s drawing stays in the lesson here', async () => {
  const source = await withArchives([coloredA], colorA, last)
  for (const updatedAt of [day(2), day(8)]) {
    const env = await withArchives([], finished('a1 a2 more', day(1), updatedAt), last)
    await restore(env, await share(source))
    assert.deepEqual(await archived(env), ['a1 a2 color'], updatedAt)
    assert.equal((await opened(env)).marks, 'a1 a2 more')
  }
})

await test('two archives in a backup stay two where one of them already is, in any order', async () => {
  const base = archiveOf(finished('a1 a2', day(1), day(5)))
  const more = archiveOf(finished('a1 a2 more', day(1), day(6)))
  for (const archives of [[base, more], [more, base]]) {
    const json = JSON.parse(await share(await withArchives(archives)))
    json.drawings.sort((a: SavedPracticeSession) => a.sessionId === archives[0].sessionId ? -1 : 1)
    const env = await withArchives([base])
    await restore(env, JSON.stringify(json))
    assert.deepEqual(await archived(env), ['a1 a2', 'a1 a2 more'])
  }
})

await test('which attempt is active doesn\'t depend on which of its archives is listed first', async () => {
  const done = archiveOf(finished('a1 a2', day(1), day(3)))
  const open = archiveOf(fishDrawing('a1 a2 more', day(1), day(5)))
  const other = archiveOf(finished('z1', day(1), day(4)))
  const incoming = lessonSide({ slot: finished('a1 a2', day(1), day(2)), archives: [], step: last })
  for (const archives of [[done, open, other], [open, other, done], [other, done, open]]) {
    const side = lessonSide({ slot: null, archives, step: 0 })
    assert.deepEqual([side.active?.inferred, side.active?.startedAt], [true, day(5).replace('.000Z', '.001Z')], 'it was started over after the latest one')
    assert.equal(side.ended.find(({ drawing }) => drawing === day(1))?.updatedAt, day(5), 'it ended with its latest revision')
    assert.deepEqual(decideLessonRole(side, incoming), { active: 'local', by: 'record' })
  }
})

await test('a stopped restore gives a drawing the first free ID, past a file that can\'t be read', async () => {
  const A = finished('a1 a2', day(1), day(4))
  const colored = archiveOf(A, { updatedAt: day(6), strokes: inks('a1 a2 color') })
  const other = nativeEnv()
  await save(other, fishDrawing('b1', day(10), day(11)), 1)
  const env = await withArchives([colored], finished('a1 a2', day(1), day(3)), last)
  const torn = recordRoot + drawingRecordFileName(lessonArchiveId({ ...A, updatedAt: new Date(Date.parse(day(4)) + 1).toISOString() }))
  env.files.set(torn, '{torn')
  points['before anything landed'](env)
  await assert.rejects(restore(env, await share(other)))
  const app = olderApp({ kv: env.kv, files: env.files })
  await app.native.previousWorkStorage.savePreviousWorkSession(finished('a1 a2 slotMore', day(1), day(4)), () => true)
  const after = relaunch(env)
  const shown = (await settleLibrary(after)).map(marks).sort()
  assert.equal(after.files.get(torn), '{torn', 'the damaged file is left for repair')
  assert.deepEqual(shown, ['a1 a2 color', 'a1 a2 slotMore', 'b1'])
})

await test('a planned archive that an older app changed meanwhile is compared again, and both pictures stay', async () => {
  const A = finished('a1 a2', day(1), day(2))
  const mine = archiveOf(A)
  const source = await withArchives([archiveOf(A, { updatedAt: day(5), strokes: inks('a1 a2 theirs') })])
  for (const updatedAt of [day(4), day(6)]) {
    const env = await withArchives([mine])
    points['before anything landed'](env)
    await assert.rejects(restore(env, await share(source)))
    const app = olderApp({ kv: env.kv, files: env.files })
    await app.native.previousWorkStorage.savePreviousWorkSession({ ...mine, updatedAt, strokes: inks('a1 a2 mine') }, () => true)
    assert.deepEqual(await archived(relaunch(env)), ['a1 a2 mine', 'a1 a2 theirs'], updatedAt)
  }
})

await test('the lesson\'s drawing is kept when the archive the plan relied on is gone before the restore finishes', async () => {
  const A = finished('a1 a2', day(1), day(2))
  const other = nativeEnv()
  await save(other, fishDrawing('b1', day(10), day(11)), 1)
  const env = await withArchives([archiveOf(A)], A, last)
  points['with the old drawing archived and still in the lesson'](env)
  await assert.rejects(restore(env, await share(other)))
  env.files.delete(recordRoot + drawingRecordFileName(lessonArchiveId(A)))
  assert.deepEqual((await all(relaunch(env))).map(marks).sort(), ['a1 a2', 'b1'])
})

await test('a stamp on another attempt\'s archive never stands in for this attempt\'s stamp', async () => {
  const stamped = (strokes: string, created: string, updated: string) => fishDrawing(strokes, created, updated, { stamp: 'star', lessonFinished: true, finishedAt: updated })
  const unrelated = archiveOf(stamped('z1', day(1), day(2)))
  // This attempt has an archive without the stamp and with a later date, so only its own stamp tells them apart.
  const mine = stamped('', day(3), day(4))
  const earlier = archiveOf(finished('', day(3), day(5)))
  const env = await withArchives([unrelated, earlier], mine, last)
  const other = nativeEnv()
  await save(other, fishDrawing('b1', day(10), day(11)), 1)
  await restore(env, await share(other))
  const kept = (await all(env)).filter(({ createdAt, stamp }) => createdAt === day(3) && stamp === 'star')
  assert.equal(kept.length, 1, 'the stamp is still in My drawings')
})

await test('a backup of an older app\'s stopped Draw again stays over when that app colored the archive', async () => {
  const { env, archiveId } = await stuckRestart(true)
  const app = olderApp({ kv: env.kv, files: env.files })
  const archive = (await app.native.previousWorkStorage.readPreviousWorkSession(archiveId))!
  await app.native.previousWorkStorage.savePreviousWorkSession({ ...archive, updatedAt: late(1), strokes: [...archive.strokes, ink('color')] }, () => true)
  const json = await share(relaunch(env))
  for (const file of [json, asOlderApp(json)]) {
    const there = nativeEnv()
    await restore(there, file)
    await assertFish(there, { open: null, step: 0, archives: ['a1 a2 color'] }, 'on another device')
  }
})

await test('an archive holds only what it still shows: an eraser hides what came before it', async () => {
  const drawing = finished('a1 a2', day(1), day(5))
  const rubbed = (...strokes: PracticeStroke[]) => ({ ...drawing, strokes })
  const [a1, a2] = drawing.strokes
  assert.equal(holdsDrawing(rubbed(a1, a2, eraser), drawing), false, 'erased after')
  assert.equal(holdsDrawing(rubbed(a1, a2, eraser, ink('more')), rubbed(a1, a2, eraser)), true, 'both erased the same')
  assert.equal(holdsDrawing(rubbed(a1, a2, eraser), rubbed(a1, eraser, a2)), false, 'the same eraser, but over another mark')
  assert.equal(holdsDrawing(drawing, rubbed(a1, a2, eraser)), false, 'the other way round, the eraser isn\'t there')
  assert.equal(archiveCovers(archiveOf(drawing, { updatedAt: day(6), strokes: [a1, a2, eraser] }), drawing), false)

  // Erased elsewhere: an older app erased in the archive of a Draw again that still has to empty the lesson.
  const { env, archiveId } = await stuckRestart()
  const app = olderApp({ kv: env.kv, files: env.files })
  const archive = (await app.native.previousWorkStorage.readPreviousWorkSession(archiveId))!
  await app.native.previousWorkStorage.savePreviousWorkSession({ ...archive, updatedAt: late(1), strokes: [...archive.strokes, eraser] }, () => true)
  const after = relaunch(env)
  await opened(after)
  assert.ok((await all(after)).some(({ strokes }) => strokes.length === 2 && strokes.every(({ mode }) => mode === 'draw')), 'the picture with every mark is still here')

  // Erased on purpose on this device, in the one picture: that is still an edit like any other, here and in a backup.
  const here = nativeEnv()
  await save(here, finished('a1 a2', day(1), day(2)), last)
  await drawAgain(here)
  const there = nativeEnv()
  await restore(there, await share(here))
  const [own] = await all(here)
  assert.equal(await here.library.saveDrawing({ ...own, updatedAt: late(1), strokes: [...own.strokes, eraser] }, openDrawingLease(own.sessionId, own)), 'saved')
  await opened(here)
  assert.deepEqual((await all(here)).map(({ strokes }) => strokes.length), [3], 'the erased marks don\'t come back')
  await restore(there, await share(here))
  assert.deepEqual((await all(there)).map(({ strokes }) => strokes.length), [3], 'and the other device gets the edit')
})

await test('marks erased in the backup\'s archive are not erased from the drawing that leaves the lesson here', async () => {
  const A = finished('a1 a2', day(1), day(5))
  const source = await withArchives([archiveOf(A, { updatedAt: day(6), strokes: [...A.strokes, eraser] })], fishDrawing('b1', day(10), day(11)), 1)
  const json = await share(source)
  for (const archives of [[], [archiveOf(A)]]) {
    const env = await withArchives(archives, A, last)
    await restore(env, json)
    const pictures = (await all(env)).map(({ strokes }) => strokes.map(({ mode }) => mode).join(' ')).sort()
    assert.deepEqual(pictures, ['draw', 'draw draw', 'draw draw erase'], `${archives.length} archives here`)
  }
})

await test('a mark is the same mark whatever order its fields were written in', async () => {
  const drawing = finished('a1 a2', day(1), day(5))
  const sticker = { stickerId: 's', kind: 'shape' as const, label: 'Star', x: 1, y: 1, width: 90, height: 90, rotation: 0, opacity: 1, svg: '<svg/>' }
  const turned = <T extends object>(value: T) => Object.fromEntries(Object.entries(value).reverse()) as T
  const one = { ...drawing, stickers: [sticker] }
  const two = { ...one, strokes: one.strokes.map(turned), stickers: [turned(sticker)] }
  assert.deepEqual([holdsDrawing(one, two), holdsDrawing(two, one)], [true, true])
  assert.equal(holdsDrawing(drawing, two), false, 'a missing sticker still counts')
})

await test('Draw again and Delete stopped at any write, in any order with a restore, keep every picture', async () => {
  const [first] = await pair()
  const json = await share(first)
  for (const action of ['draw again', 'delete'] as const) {
    for (const stop of [stops, oneFails]) {
      for (let stopAt = 1; ; stopAt += 1) {
        const label = `${action}, write ${stopAt}`
        const env = copyOf(first)
        const writes = stop(env, stopAt)
        await (action === 'delete' ? env.library.deleteDrawing(slotId) : drawAgain(env)).catch(() => undefined)
        if (writes() < stopAt) break
        for (const restored of [false, true]) {
          const after = copyOf(env)
          if (restored) await restore(after, json)
          const here = await opened(after)
          assert.ok(here.marks === null ? here.step === 0 : here.marks === 'a1 a2' && here.finished, `${label}: ${JSON.stringify(here)}`)
          const pictures = (await all(after)).map(marks)
          assert.deepEqual([...pictures, ...await recentlyDeleted(after)], ['a1 a2'], `${label}, restored ${restored}: in one place`)
          assertSound(after, label)
          if (here.marks === null) assert.equal(unfinishedOf(after), undefined, `${label}: nothing is left unfinished`)
        }
      }
    }
  }
})

// --- Gemini review A3 -------------------------------------------------------------------------------------------------------
/** Each archive's marks, with the eraser as `rub`. */
const pictures = async (env: Env) => (await all(env)).filter(({ sessionId }) => sessionId !== slotId).map(marks).sort()
/** The same file again changes nothing at all. */
async function restoreTwice(env: Env, json: string, label: string) {
  assert.equal((await restore(env, json))?.conflicts, 0, label)
  const before = await state(env)
  const again = await restore(env, json)
  assert.deepEqual([again?.added, again?.updated, again?.conflicts], [0, 0, 0], `${label}, again`)
  assert.equal(await state(env), before, `${label}: the same file again changes nothing`)
}
async function editArchive(env: Env, from: string, strokes: PracticeStroke[], updatedAt: string) {
  const picture = (await all(env)).find((drawing) => drawing.sessionId !== slotId && marks(drawing) === from)!
  assert.equal(await env.library.saveDrawing({ ...picture, strokes, updatedAt }, openDrawingLease(picture.sessionId, picture)), 'saved')
}

await test('A3-1: the same backup twice keeps the picture that left the lesson next to the archive erased elsewhere', async () => {
  const A = finished('a1 a2', day(1), day(5))
  const source = await withArchives([archiveOf(A, { updatedAt: day(6), strokes: [...A.strokes, eraser] })], fishDrawing('b1', day(10), day(11)), 1)
  const env = await withArchives([archiveOf(A)], A, last)
  await restoreTwice(env, await share(source), 'erased elsewhere')
  assert.deepEqual(await pictures(env), ['a1 a2', 'a1 a2 rub'])
  // Going on with the erased picture there updates that picture here, not the one it was erased from.
  await editArchive(source, 'a1 a2 rub', [...A.strokes, eraser, ink('color')], day(7))
  await restoreTwice(env, await share(source), 'colored after that')
  assert.deepEqual(await pictures(env), ['a1 a2', 'a1 a2 rub color'])
  await editArchive(source, 'a1 a2 rub color', [...A.strokes, eraser, ink('color'), { ...eraser, path: ink('rubbed').path }], day(8))
  await restoreTwice(env, await share(source), 'erased once more')
  assert.deepEqual(await pictures(env), ['a1 a2', 'a1 a2 rub color rubbed'])
})

await test('A3-1: the same backup twice keeps both when only the attempt\'s ID connects them', async () => {
  const [first, second] = await pair()
  await drawAgain(first)
  await restore(second, await share(first))
  await save(second, finished('b1', day(10), day(11)), last)
  await drawAgain(second)
  const replaced = nativeEnv()
  await restore(replaced, await share(second))
  await editArchive(replaced, 'b1', inks('b2'), day(12))
  await restoreTwice(second, await share(replaced), 'every stroke replaced')
  assert.deepEqual(await pictures(second), ['a1 a2', 'b1', 'b2'])
})

await test('A3-1: two devices that gave different pictures one ID keep both', async () => {
  const at = new Date(Date.parse(day(5)) + 1).toISOString()
  const [left, right] = ['a1 a2 more1', 'a1 a2 more2'].map((strokes) => archiveOf(finished(strokes, day(1), at)))
  for (const [here, there] of [[left, right], [right, { ...left, updatedAt: day(6) }]]) {
    const env = await withArchives([here])
    await restoreTwice(env, await share(await withArchives([there])), 'one ID')
    assert.deepEqual(await pictures(env), ['a1 a2 more1', 'a1 a2 more2'])
  }
})

await test('A3-2: a damaged lesson drawing with an old copy under it can be deleted, its archives work, and a backup restores over it', async () => {
  const [first, second] = await pair()
  await drawAgain(first)
  await save(first, fishDrawing('b1', day(10), day(11)), 1)
  const B = await share(first)
  await restore(second, B)
  const older = await share((await pair())[0])
  second.files.set(recordRoot + drawingRecordFileName(slotId), '{torn')
  second.kv.set(previousWorkSessionKey(slotId), JSON.stringify(finished('a1 a2', day(1), day(2))))
  await assert.rejects(opened(second), undefined, 'A is not B')
  const archiveId = lessonArchiveId(finished('a1 a2', day(1), day(2)))

  const shown = copyOf(second)
  assert.ok((await shown.galleryDrawings()).some(({ sessionId }) => sessionId === slotId), 'its tile is there to delete')
  assert.equal(marks(await withinTurns(shown.lessons.readDrawingToOpen(archiveId), 'open')), 'a1 a2', 'the archive opens')
  assert.equal(await withinTurns(copyOf(second).library.deleteDrawing(archiveId), 'delete the archive'), true)
  assert.equal(await withinTurns(shown.library.deleteDrawing(slotId), 'delete the lesson'), true)
  await assertFish(shown, { open: null, step: 0, archives: ['a1 a2'] }, 'deleted')

  await sweepDamaged(second, B, { open: 'b1', step: 1, archives: ['a1 a2'] }, 'the same attempt')
  await drawAgain(first)
  await save(first, fishDrawing('c1', day(12), day(13)), 2)
  await sweepDamaged(second, await share(first), { open: 'c1', step: 2, archives: ['a1 a2', 'b1'] }, 'one that replaced it')
  // A backup that knows nothing about B, or whose lesson is empty, still can't take its place.
  await drawAgain(first)
  for (const [json, conflicts] of [[older, 0], [await share(first), 1]] as const) {
    const env = copyOf(second)
    const result = await restore(env, json)
    assert.equal(result?.conflicts, conflicts)
    assert.equal(env.files.get(recordRoot + drawingRecordFileName(slotId)), '{torn')
    // The pictures from its other attempts still come.
    assert.deepEqual(await archived(env), conflicts ? ['a1 a2', 'b1', 'c1'] : ['a1 a2'])
  }
})
/** Restores over a damaged lesson drawing, also stopped at every write. */
async function sweepDamaged(target: Env, json: string, done: Place, label: string) {
  for (let stopAt = 1; ; stopAt += 1) {
    const env = copyOf(target)
    const writes = stops(env, stopAt)
    await restore(env, json).catch(() => undefined)
    const whole = writes() < stopAt
    const after = relaunch(env)
    assert.equal((await restore(after, json))?.conflicts, 0, `${label}, stopped at ${stopAt}`)
    await assertFish(after, done, `${label}, stopped at ${stopAt}`)
    assertSound(after, label)
    if (whole) break
  }
}

await test('A3-3: an archive that can\'t be read never blocks Draw again', async () => {
  const env = nativeEnv()
  await save(env, finished('a1 a2', day(1), day(2)), last)
  const torn = recordRoot + drawingRecordFileName(lessonArchiveId(finished('', day(1), day(2))))
  env.files.set(torn, '{torn')
  assert.equal(await drawAgain(env), 'current')
  assert.equal(env.files.get(torn), '{torn', 'the damaged file is left for repair')
  const shown = await settleLibrary(relaunch(env))
  assert.deepEqual(shown.map(({ sessionId, strokes }) => [sessionId === slotId, strokes.length]), [[false, 2]])
  assert.deepEqual(await opened(env), { marks: null, step: 0, finished: false })
  // A file that only can't be read for now is no reason to make another archive.
  const busy = nativeEnv()
  await save(busy, finished('a1 a2', day(1), day(2)), last)
  busy.files.set(torn, JSON.stringify(archiveOf(finished('a1 a2', day(1), day(2)))))
  busy.faults.readFails = (uri) => uri === torn
  await assert.rejects(drawAgain(busy))
  busy.faults.readFails = undefined
  await assertFish(busy, { open: null, step: 0, archives: ['a1 a2'] }, 'finished once it can be read')
})

await test('A3-4: a lesson that went on apart on two devices keeps both, the newer one open at its own step', async () => {
  for (const [base, left, right] of [['a1', 'a1 d1', 'a1 d2'], ['a1 a2', 'a1 a2 d1', 'a1']] as const) {
    const first = nativeEnv()
    await save(first, fishDrawing(base, day(1), day(2)), 1)
    const second = nativeEnv()
    await restore(second, await share(first))
    await save(first, fishDrawing(left, day(1), day(3)), 2)
    await save(second, fishDrawing(right, day(1), day(4)), 3)
    const [fromFirst, fromSecond] = [await share(first), await share(second)]
    const done = { open: right, step: 3, archives: [left] }
    await sweep(first, fromSecond, done, `${right} arrives`)
    await sweep(second, fromFirst, done, `${left} arrives`)
    await restoreTwice(first, fromSecond, `${right} onto ${left}`)
    await restoreTwice(second, fromFirst, `${left} onto ${right}`)
    // Going on from there, the pictures stay two.
    await save(second, fishDrawing(`${right} more`, day(1), day(6)), 4)
    await restoreTwice(first, await share(second), 'more')
    for (const env of [first]) await assertFish(env, { open: `${right} more`, step: 4, archives: [left] }, 'more')
  }
})

await test('A3-4: what is only erased or added in the one lesson drawing still replaces it', async () => {
  const first = nativeEnv()
  await save(first, fishDrawing('a1 a2', day(1), day(2)), 1)
  const second = nativeEnv()
  await restore(second, await share(first))
  await save(second, { ...fishDrawing('', day(1), day(3)), strokes: [...inks('a1 a2'), eraser, ink('a3')] }, 2)
  await restoreTwice(first, await share(second), 'erased')
  await assertFish(first, { open: 'a1 a2 rub a3', step: 2, archives: [] }, 'the same picture')
})

await test('A3-4: an older app that goes on with the lesson while its own attempt is being restored never hides either version', async () => {
  for (const [updatedAt, open, kept] of [[day(6), 'a1 mine', 'a1 theirs'], [day(4), 'a1 theirs', 'a1 mine']] as const) {
    for (const point of Object.keys(points) as (keyof typeof points)[]) {
      const env = nativeEnv()
      await save(env, fishDrawing('a1', day(1), day(2)), 1)
      const source = nativeEnv()
      await save(source, fishDrawing('a1 theirs', day(1), day(5)), 3)
      const json = await share(source)
      points[point](env)
      // Nothing leaves the lesson for an archive here, so it can also finish at once.
      await restore(env, json).catch(() => undefined)
      const after = await savedInOlderApp(env, fishDrawing('a1 mine', day(1), updatedAt))
      const shown = (await settleLibrary(after)).map(marks)
      const label = `${point}, ${updatedAt}: ${JSON.stringify(shown)}`
      const pending = pendingIntents(env).length === 0
      assert.ok(shown.includes('a1 mine'), label)
      if (point !== 'with the new drawing in and the old step') assert.ok(shown.includes('a1 theirs') || pending, label)
      await restore(after, json)
      await restore(after, json)
      assert.deepEqual((await all(after)).map(marks).sort(), ['a1 mine', 'a1 theirs'], label)
      if (point === 'before anything landed') assert.deepEqual([(await opened(after)).marks, await pictures(after)], [open, [kept]], label)
    }
  }
})

await test('A3-4: a colored archive and the same one drawn over on another device are both kept, whichever is newer', async () => {
  for (const [colored, redrawn] of [[day(8), day(9)], [day(9), day(8)]]) {
    const { archive: json } = await olderBackups()
    const [first, second] = [nativeEnv(), nativeEnv()]
    for (const env of [first, second]) await restore(env, json)
    await editArchive(first, 'a1 a2', inks('a1 a2 color'), colored)
    await editArchive(second, 'a1 a2', inks('over'), redrawn)
    const [fromFirst, fromSecond] = [await share(first), await share(second)]
    await restoreTwice(first, fromSecond, 'drawn over')
    await restoreTwice(second, fromFirst, 'colored')
    for (const env of [first, second]) assert.deepEqual(await pictures(env), ['a1 a2 color', 'over'])
  }
})

// --- Gemini review A4 -------------------------------------------------------------------------------------------------------
await test('A4-1: a damaged backup restored again reports nothing once all its drawings are here', async () => {
  const [first] = await pair()
  await drawAgain(first)
  const backup = JSON.parse(await share(first)) as Backup
  delete (backup.lessonAttempts[0] as Partial<BackupLessonAttempt>).active
  const json = JSON.stringify(backup)
  const env = nativeEnv()
  const added = await restore(env, json)
  assert.deepEqual([added?.added, added?.conflicts, added?.restartConflicts], [1, 0, 0])
  const before = await state(env)
  for (let time = 0; time < 2; time += 1) {
    const again = await restore(env, json)
    assert.deepEqual([again?.unchanged, again?.conflicts, again?.restartConflicts], [1, 0, 0], 'everything in it is here')
    assert.equal(await state(env), before)
  }
  // A drawing that is left out is reported, and so is a damaged record that came with no drawing at all.
  const inUse = nativeEnv()
  await save(inUse, fishDrawing('x1', day(5), day(6)), 1)
  const leftOut = await restore(inUse, json)
  assert.deepEqual([leftOut?.conflicts, leftOut?.restartConflicts], [1, 0])
  const alone = await restore(inUse, JSON.stringify({ ...backup, drawings: [] }))
  assert.deepEqual([alone?.conflicts, alone?.restartConflicts, alone?.recordConflicts], [1, 0, 1])
})

await test('A4-2: the fullest archive counts stickers and the stamp, so a later version of it makes no third picture', async () => {
  const star = { stickerId: 's', kind: 'shape' as const, label: 'Star', x: 1, y: 1, width: 90, height: 90, rotation: 0, opacity: 1, svg: '<svg/>' }
  const A = finished('a1 a2', day(1), day(5))
  for (const [label, more] of [['a sticker', { stickers: [star] }], ['a stamp', { stamp: 'sun' as const }]] as const) {
    // Both have the same strokes. The one at the backup's ID has less, and was edited last, so nothing replaces it.
    const plain = archiveOf(A, { updatedAt: day(9) })
    const full = archiveOf({ ...A, ...more, updatedAt: day(6) })
    const env = await withArchives([plain, full])
    const later = archiveOf(A, { ...more, updatedAt: day(8), strokes: [...A.strokes, eraser] })
    await restoreTwice(env, await share(await withArchives([later])), label)
    const shown = (await all(env)).map((drawing) => [marks(drawing), drawing.stickers.length + (drawing.stamp ? 1 : 0)]).sort()
    assert.deepEqual(shown, [['a1 a2 rub', 1], ['a1 a2', 0]], label)
  }
})

await test('A4-4: a restored drawing an older app went on with keeps its own step, even when the attempt record can\'t be used', async () => {
  const [first, second] = await pair()
  await drawAgain(first)
  await save(first, fishDrawing('b1', day(10), day(11)), 1)
  const json = await share(first)
  // `b2`: every stroke replaced, so the backup's version is a picture of its own.
  for (const [strokes, archives] of [['b1 b2', ['a1 a2']], ['b2', ['a1 a2', 'b1']]] as const) {
    const stopped = await stagedChange(second, json, selfCycle, mixed)
    const env = await savedInOlderApp(stopped, fishDrawing(strokes, day(10), late(1)))
    await assertFish(env, { open: strokes, step: 1, archives: [...archives] }, strokes)
    assert.deepEqual([recordOf(env), pendingIntents(env), setAside(env)], [undefined, [], []], strokes)
  }
})

// Found by lesson-artwork-fuzz-check.ts. The seeds are from before its generators changed in A4.
await test('fuzz: two drawings that only share a creation time give the same answer each time the file is restored', async () => {
  // Seeds 82 and 15218: the first restore brought one archive, which then made the rest look connected.
  const archive = archiveOf(finished('x1', day(1), day(2)))
  const other = archiveOf(finished('y1', day(1), day(3)))
  const env = await withArchives([archive])
  const json = await share(await withArchives([other], fishDrawing('c1', day(5), day(6)), 1))
  await restoreTwice(env, json, 'only the time is the same')
  assert.deepEqual(await pictures(env), ['x1', 'y1'])
  // With one of them in the lesson it stays a conflict, and all of it is left out both times. Seed 101.
  const inLesson = await withArchives([], fishDrawing('x1', day(1), day(2)), 1)
  const before = await state(inLesson)
  const both = await share(await withArchives([other], fishDrawing('y1 y2', day(1), day(4)), 3))
  for (let time = 0; time < 2; time += 1) {
    assert.equal((await restore(inLesson, both))?.conflicts, 2)
    assert.equal(await state(inLesson), before)
  }
})

await test('fuzz: an archive in the backup is really added when the lesson here already shows its marks', async () => {
  // Seed 15010: it was reported as added each time and never written.
  const env = await withArchives([], finished('a1 a2', day(1), day(5)), last)
  const json = await share(await withArchives([archiveOf(finished('a1', day(1), day(2)))], fishDrawing('', day(1), day(3)), 0))
  await restoreTwice(env, json, 'shown in the lesson')
  assert.deepEqual([(await opened(env)).marks, await pictures(env)], ['a1 a2', ['a1']])
})

await test('fuzz: a drawing an older app started at the very moment the backup\'s was started never hides it', async () => {
  // Seed 42348: the time alone made it look like the backup's drawing, drawn over.
  const source = nativeEnv()
  await save(source, fishDrawing('b1', day(3), day(4)), 2)
  const env = nativeEnv()
  points['before anything landed'](env)
  await assert.rejects(restore(env, await share(source)))
  const after = await savedInOlderApp(env, fishDrawing('x1', day(3), day(5)))
  assert.deepEqual((await settleLibrary(after)).map(marks).sort(), ['b1', 'x1'])
})

await test('fuzz: a damaged lesson drawing is never read as started over, so the same backup gives the same answer twice', async () => {
  // Seed 13770 after A4: the first restore brought the archive, which then made the lesson look emptied on purpose.
  const { archive: json } = await olderBackups()
  const env = nativeEnv()
  await save(env, fishDrawing('x1', day(5), day(6)), 0)
  const file = recordRoot + drawingRecordFileName(slotId)
  env.files.set(file, '{torn')
  env.files.delete(`${file}.previous`)
  for (let time = 0; time < 3; time += 1) {
    const result = await restore(env, json)
    assert.deepEqual([result?.added, result?.conflicts, result?.restartConflicts], [time === 0 ? 1 : 0, 1, 1], `time ${time + 1}`)
    assert.equal(env.files.get(file), '{torn')
  }
  assert.deepEqual([(await settleLibrary(env)).map(marks), recordOf(env)], [['a1 a2'], undefined])
})

await test('an archive that was here before a stopped restore is never taken for a Draw again since', async () => {
  const env = await withArchives([archiveOf(finished('a1', day(1), day(2)), { updatedAt: day(9), strokes: inks('a1 color') })], fishDrawing('a1', day(1), day(3)), 1)
  const json = await share(await withArchives([], fishDrawing('a1 a2', day(1), day(6)), 2))
  points['with the old drawing out and the new one not in'](env)
  await assert.rejects(restore(env, json))
  const after = relaunch(env)
  assert.deepEqual((await settleLibrary(after)).map(marks).sort(), ['a1 a2', 'a1 color'])
  assert.equal((await opened(after)).marks, 'a1 a2')
})

await test('the released app\'s files used here are exact copies', async () => {
  assert.deepEqual(changedFixtures(), [])
})

await test('Delete all replaces an unfinished lesson restore, and nothing of it comes back', async () => {
  const [first, second] = await pair()
  await drawAgain(first)
  await save(first, fishDrawing('b1', day(10), day(11)), 1)
  const json = await share(first)
  for (const [point, stop] of Object.entries(points)) {
    for (const interrupted of [false, true]) {
      const env = copyOf(second)
      stop(env)
      await assert.rejects(restore(env, json))
      assert.equal(pendingIntents(env).length, 1, point)
      works(env)
      if (interrupted) env.faults.removeFails = (uri) => uri.startsWith(recordRoot)
      const clear = env.native.previousWorkStorage.queuePreviousWorkWrite(env.native.previousWorkStorage.clearAllSessionsInQueue)
      if (interrupted) await assert.rejects(clear)
      else await clear
      const again = relaunch(env)
      assert.deepEqual(await all(again), [], point)
      assert.deepEqual(await opened(again), { marks: null, step: 0, finished: false }, point)
      assert.equal(again.kv.has(learningProgressKey), false, point)
      assert.deepEqual([...again.files.keys()].filter((uri) => uri.startsWith(docs)), [], point)
      await restore(again, json)
      await assertFish(again, { open: 'b1', step: 1, archives: ['a1 a2'] }, `${point}, restored after`)
    }
  }
})

// --- A Delete all that was interrupted, with an older app in between (#166) -----------------------------------------------
const marker = `${replayRoot}clear.json`
/** Runs Delete all and stops it: at its `stopAt`th removal or write, or (by default) at the first drawing file. */
async function stopDeleteAll(env: Env, stopAt?: number) {
  const writes = stopAt === undefined ? undefined : stops(env, stopAt)
  if (!writes) env.faults.removeFails = (uri) => uri.startsWith(recordRoot)
  const storage = env.native.previousWorkStorage
  const stopped = await storage.queuePreviousWorkWrite(storage.clearAllSessionsInQueue).then(() => false, () => true)
  works(env)
  return { stopped, finished: writes !== undefined && writes() < stopAt! }
}
const reason = (expected: string) => (error: { reason?: string }) => error.reason === expected
const onDisk = (env: Env) => [...env.files.keys()].filter((uri) => uri.startsWith(docs)).sort()
const older = (env: Env) => olderApp({ kv: env.kv, files: env.files })
/** What the marker written before #166 looks like: it has no set of drawings. */
const markerWithoutSet = () => {
  const body = { version: 1, kind: 'clear', clearId: 'clear-old' }
  return JSON.stringify({ ...body, check: digestReplayPayload(JSON.stringify(body)) })
}
const doodle = (strokes: string, created: string, more: Partial<SavedPracticeSession> = {}) => fishDrawing(strokes, created, created, { sessionId: `work-${strokes.replaceAll(' ', '-')}`, title: 'Doodle', ...more })

await test('#166: a drawing an older app made after Delete all stopped survives when Delete all finishes, stopped at any write', async () => {
  let checked = 0
  for (let stopAt = 1; ; stopAt += 1) {
    const [env] = await pair()
    await drawAgain(env)
    await save(env, fishDrawing('b1', day(10), day(11)), 1)
    await env.native.previousWorkStorage.savePreviousWorkSession(doodle('old', day(3)), () => true)
    const { stopped, finished: ended } = await stopDeleteAll(env, stopAt)
    if (ended) break
    const interrupted = env.markers().includes(marker)
    if (!stopped || !interrupted) continue
    checked += 1
    const label = `stopped at write ${stopAt}`
    const app = older(env)
    await app.native.previousWorkStorage.savePreviousWorkSession(doodle('new', day(20)), () => true)
    const again = relaunch(env)
    assert.deepEqual((await all(again)).map(marks), ['new'], `${label}: only the new drawing is there`)
    assert.deepEqual(again.markers(), [], `${label}: Delete all is finished`)
    assert.deepEqual(onDisk(again), [recordRoot + drawingRecordFileName('work-new')], `${label}: nothing else is left`)
    assert.equal(again.kv.has(learningProgressKey), false, `${label}: progress is cleared as before`)
    assert.deepEqual((await all(relaunch(again))).map(marks), ['new'], `${label}: and it stays`)
  }
  assert.ok(checked > 3, `${checked} interrupted stops were checked`)
})

await test('#166: a lesson started again in an older app keeps its drawing and step, though the deleted one had the same ID', async () => {
  const [env] = await pair()
  await stopDeleteAll(env)
  // The deleted drawing's file is gone, but the marker isn't retired yet.
  env.files.delete(recordRoot + drawingRecordFileName(slotId))
  await put(older(env), fishDrawing('n1 n2', day(20), day(21)), 2)
  const again = relaunch(env)
  await assertFish(again, { open: 'n1 n2', step: 2, archives: [] }, 'the new lesson drawing')
  assert.deepEqual(progressOf(again).completedLessonIds, [])
  assert.equal(progressOf(again).stepByLessonId[butterfly], undefined, 'a lesson without a new drawing is cleared')
  assert.deepEqual(again.markers(), [])
})

await test('#166: what existed when Delete all started still goes, also after an older app edited it or drew it again', async () => {
  const [env] = await pair()
  await stopDeleteAll(env)
  const app = older(env)
  const edited = finished('a1 a2 more', day(1), day(20))
  await put(app, edited, last)
  await app.lessons.restartSavedLesson(fish, edited, () => true)
  await put(app, fishDrawing('n1', day(21), day(22)), 1)
  assert.equal((await app.native.previousWorkStorage.loadPreviousWorkSessions()).length, 2, 'that app moved the old picture to a new ID')
  const again = relaunch(env)
  await assertFish(again, { open: 'n1', step: 1, archives: [] }, 'only the new attempt')
  assert.deepEqual(onDisk(again), [recordRoot + drawingRecordFileName(slotId)])
})

await test('#166: a new drawing keeps its photo, and the deleted drawings\' photos go', async () => {
  const env = nativeEnv()
  const photo = (name: string) => `${docs}tracebuddy-uploads/${name}.png`
  const withPhoto = (strokes: string, created: string) => doodle(strokes, created, {
    stickers: [{ stickerId: 'shell', kind: 'image', label: 'Shell', x: 5, y: 5, width: 90, height: 90, rotation: 0, opacity: 1, uri: photo(strokes) }],
  })
  env.files.set(photo('old'), png)
  await env.native.previousWorkStorage.savePreviousWorkSession(withPhoto('old', day(1)), () => true)
  await stopDeleteAll(env)
  env.files.set(photo('new'), png)
  await older(env).native.previousWorkStorage.savePreviousWorkSession(withPhoto('new', day(20)), () => true)
  const again = relaunch(env)
  assert.deepEqual((await all(again)).map(marks), ['new'])
  assert.deepEqual(onDisk(again), [recordRoot + drawingRecordFileName('work-new'), photo('new')].sort())
})

await test('#166: a 1.x autosave row that an older app upgraded is still the same drawing, and one it wrote since stays', async () => {
  const env = nativeEnv()
  const row = (name: string, updatedAt: string) => JSON.stringify({ drawingId: 'fish', drawingName: name, updatedAt, strokes: [ink('row')] })
  env.kv.set('tracebuddy.practice.v1.fish', row('Fish', day(1)))
  env.faults.removeFails = undefined
  env.asyncStorage.removeItem = async () => { throw new Error('injected EIO') }
  await assert.rejects(env.native.previousWorkStorage.queuePreviousWorkWrite(env.native.previousWorkStorage.clearAllSessionsInQueue))
  assert.equal(env.markers().length, 1)
  const upgraded = nativeEnv({ kv: new Map(env.kv), files: copyFiles(env.files) })
  const app = older(upgraded).native.previousWorkStorage as unknown as { loadPreviousWorkSessionsWithLegacyMigration: (size: { width: number; height: number }) => Promise<SavedPracticeSession[]> }
  assert.equal((await app.loadPreviousWorkSessionsWithLegacyMigration({ width: 370, height: 564 })).length, 1)
  assert.deepEqual(await all(relaunch(upgraded)), [], 'the upgraded row goes')
  const rewritten = nativeEnv({ kv: new Map(env.kv), files: copyFiles(env.files) })
  rewritten.kv.set('tracebuddy.practice.v1.fish', row('Fish', day(20)))
  await all(rewritten)
  assert.ok(rewritten.kv.has('tracebuddy.practice.v1.fish'), 'the row written since stays')
})

await test('#166: a drawing made over one that couldn\'t be read when Delete all started survives', async () => {
  const [env] = await pair()
  env.files.set(recordRoot + drawingRecordFileName(slotId), '{torn')
  await stopDeleteAll(env)
  const torn = copyOf(env)
  assert.deepEqual([await all(torn), onDisk(torn)], [[], []], 'the torn one goes')
  await put(older(env), fishDrawing('n1', day(20), day(21)), 1)
  await assertFish(relaunch(env), { open: 'n1', step: 1, archives: [] }, 'the new one')
})

await test('#166: a new Delete all covers what was drawn since the one that stopped', async () => {
  for (const stopAgain of [false, true]) {
    const [env] = await pair()
    await stopDeleteAll(env)
    await older(env).native.previousWorkStorage.savePreviousWorkSession(doodle('new', day(20)), () => true)
    const again = relaunch(env)
    if (stopAgain) await stopDeleteAll(again)
    else await again.native.previousWorkStorage.queuePreviousWorkWrite(again.native.previousWorkStorage.clearAllSessionsInQueue)
    const after = relaunch(again)
    assert.deepEqual([await all(after), onDisk(after), after.markers()], [[], [], []], `stopped again: ${stopAgain}`)
  }
})

await test('#166: a marker without the set still finishes as before, and a damaged set removes nothing', async () => {
  const [source] = await pair()
  await stopDeleteAll(source)
  await older(source).native.previousWorkStorage.savePreviousWorkSession(doodle('new', day(20)), () => true)
  const before = copyOf(source)
  before.files.set(marker, markerWithoutSet())
  assert.deepEqual([await all(before), onDisk(before)], [[], []], 'an old marker covers everything, as when it was written')

  const raw = source.files.get(marker)!
  const body = JSON.parse(raw) as { check?: string; version: number; drawings: unknown[] }
  delete body.check
  const signed = (value: object) => JSON.stringify({ ...value, check: digestReplayPayload(JSON.stringify(value)) })
  assert.equal(signed(body), raw)
  const damaged = {
    'one entry gone': JSON.stringify({ ...JSON.parse(raw), drawings: body.drawings.slice(1) }),
    'no set': signed({ version: 2, kind: 'clear', clearId: 'clear-x' }),
    'a set of another shape': signed({ ...body, drawings: [['lesson:simple/fish', 'x']] }),
    'a version from later': signed({ ...body, version: 3 }),
    torn: raw.slice(0, -5),
  }
  for (const [label, value] of Object.entries(damaged)) {
    const env = copyOf(source)
    env.files.set(marker, value)
    const files = onDisk(env)
    await assert.rejects(all(env), (error: { reason?: string }) => error.reason === 'corrupt-clear-marker', label)
    assert.deepEqual(onDisk(env), files, `${label}: nothing is removed`)
    const storage = env.native.previousWorkStorage
    await storage.queuePreviousWorkWrite(storage.clearAllSessionsInQueue)
    assert.deepEqual(onDisk(env), [], `${label}: a new Delete all clears`)
  }
})

const deleteAll = (env: Env) => env.native.previousWorkStorage.queuePreviousWorkWrite(env.native.previousWorkStorage.clearAllSessionsInQueue)
const unreadable = (env: Env, ...files: string[]) => { env.faults.readFails = (uri) => files.includes(uri) }
const emptied = async (env: Env) => [await all(env), onDisk(env), env.kv.has(learningProgressKey)]
const nothingLeft = [[], [], false]

await test('#166: a drawing whose file can never be read doesn\'t keep Delete all from starting', async () => {
  const [env] = await pair()
  unreadable(env, slotFile)
  await deleteAll(env)
  assert.deepEqual(await emptied(env), nothingLeft, 'it is still unreadable, and everything goes')
})

await test('#166: a drawing that can\'t be read when Delete all starts is covered as that file only, stopped at any write', async () => {
  for (const later of ['nothing', 'a new one', 'a new one that can\'t be read']) {
    let checked = 0
    for (let stopAt = 1; ; stopAt += 1) {
      const [env] = await pair()
      unreadable(env, slotFile)
      const { stopped, finished: ended } = await stopDeleteAll(env, stopAt)
      if (ended) break
      if (!stopped || !env.markers().includes(marker)) continue
      checked += 1
      const label = `${later}, stopped at write ${stopAt}`
      const again = relaunch(env)
      if (later === 'nothing') {
        unreadable(again, slotFile)
        assert.deepEqual(await emptied(again), nothingLeft, `${label}: Retry removes it, still unreadable`)
        continue
      }
      // The old file is gone or not. Either way an older app then has another drawing at that ID.
      again.files.delete(slotFile)
      await put(older(again), fishDrawing('n1', day(20), day(21)), 2)
      if (later !== 'a new one') {
        unreadable(again, slotFile)
        await assert.rejects(all(again), reason('pending-operation'), label)
        assert.ok(again.files.has(slotFile), `${label}: it isn't taken for the recorded one`)
        again.faults.readFails = undefined
      }
      await assertFish(again, { open: 'n1', step: 2, archives: [] }, label)
      assert.deepEqual(again.markers(), [], label)
    }
    assert.ok(checked > 3, `${later}: ${checked} stops were checked`)
  }
})

await test('#166: when not even the file\'s size and date can be told, Delete all stops before its marker and says why', async () => {
  for (const how of ['the lookup fails', 'the device reports no date']) {
    const [env] = await pair()
    const before = [[...env.files], [...env.kv]]
    const look = env.fileSystem.getInfoAsync
    if (how === 'the lookup fails') env.faults.infoFails = (uri) => uri === slotFile
    else {
      unreadable(env, slotFile)
      env.fileSystem.getInfoAsync = async (uri) => {
        const info = await look(uri)
        return uri === slotFile && info.exists ? { ...info, size: 0, modificationTime: 0 } : info
      }
    }
    const error = await deleteAll(env).then(() => undefined, (failure: unknown) => failure)
    assert.ok(reason('clear-unreadable-drawing')(error as { reason?: string }), how)
    assert.ok(clearRemovedNothing(error), `${how}: the editor that was open can go on`)
    assert.deepEqual([[...env.files], [...env.kv], env.markers()], [...before, []], `${how}: no marker, and nothing is removed`)
    Object.assign(env.faults, { readFails: undefined, infoFails: undefined })
    env.fileSystem.getInfoAsync = look
    await deleteAll(env)
    assert.deepEqual(await emptied(env), nothingLeft, `${how}: Delete all again`)
  }
})

await test('#166: an old stored row that can never be read can be deleted, and an interrupted Delete all never takes a later one for it', async () => {
  const key = 'tracebuddy.practice.v1.fish'
  const row = (updatedAt: string) => JSON.stringify({ drawingId: 'fish', drawingName: 'Fish', updatedAt, strokes: [ink('row')] })
  const env = nativeEnv()
  env.kv.set(key, row(day(1)))
  const cannotRead = (device: Env) => { device.faults.getFails = (name) => name === key; return device }
  const whole = cannotRead(copyOf(env))
  await deleteAll(whole)
  assert.equal(whole.kv.has(key), false)

  cannotRead(env).asyncStorage.removeItem = async () => { throw new Error('injected EIO') }
  await assert.rejects(deleteAll(env))
  const held = cannotRead(copyOf(env))
  held.kv.set(key, row(day(20)))
  await assert.rejects(all(held), reason('pending-operation'), 'it may be a later one')
  assert.ok(held.kv.has(key))
  const confirmed = cannotRead(copyOf(held))
  await deleteAll(confirmed)
  assert.deepEqual([confirmed.kv.has(key), confirmed.markers()], [false, []], 'a new Delete all is the way out')
  held.faults.getFails = undefined
  await all(held)
  assert.deepEqual([held.kv.has(key), held.markers()], [true, []], 'once it reads, it stays')
})

/** Delete all stopped after one drawing was recorded, and then an older app started the lesson again (step 3) and drew a doodle. */
async function stoppedThenDrawn() {
  const env = nativeEnv()
  await env.native.previousWorkStorage.savePreviousWorkSession(doodle('old', day(1)), () => true)
  await stopDeleteAll(env)
  assert.deepEqual(env.markers(), [marker])
  const app = older(env)
  await put(app, fishDrawing('n1', day(20), day(21)), 3)
  await app.native.previousWorkStorage.savePreviousWorkSession(doodle('new', day(20)), () => true)
  return relaunch(env)
}
const oldFile = recordRoot + drawingRecordFileName('work-old')
const isMarker = (uri: string) => uri.startsWith(`${replayRoot}clear`)

await test('#166: a new Delete all that can\'t save its marker removes nothing drawn since the first one, stopped at any removal', async () => {
  const unsaved: Record<string, (env: Env) => void> = {
    'the write fails': (env) => { env.faults.writeFails = isMarker },
    'the move does nothing': (env) => { env.faults.skipMove = isMarker },
  }
  /** A staged copy that never moved isn't a marker. */
  const saved = (env: Env) => env.markers().filter((uri) => !uri.endsWith('.pending'))
  for (const [how, fail] of Object.entries(unsaved)) {
    let stops = 0
    for (let stopAt = 1; ; stopAt += 1) {
      const env = await stoppedThenDrawn()
      let removals = 0
      fail(env)
      env.faults.removeFails = (uri) => !isMarker(uri) && (removals += 1) >= stopAt
      const label = `${how}, stopped at removal ${stopAt}`
      await assert.rejects(deleteAll(env), reason('clear-unverified'), label)
      works(env)
      env.faults.skipMove = undefined
      const ended = removals < stopAt
      if (!ended) stops += 1
      assert.deepEqual(saved(env), ended ? [] : [marker], `${label}: only the first marker is there, until what it covers is gone`)
      const retried = copyOf(env)
      await assertFish(retried, { open: 'n1', step: 3, archives: ['new'] }, `${label}, then Retry`)
      assert.deepEqual([retried.files.has(oldFile), saved(retried)], [false, []], `${label}: Retry finishes the first one`)
      for (const [when, next] of Object.entries({ 'at once': env, 'after Retry': retried })) {
        await deleteAll(next)
        assert.deepEqual([await all(next), onDisk(next), next.kv.has(learningProgressKey)], [[], [], false], `${label}: a new Delete all ${when} removes everything`)
      }
      if (ended) break
    }
    assert.ok(stops > 3, `${how}: ${stops} stops were checked`)
  }
})

await test('#166: a new Delete all on a full device first removes what the earlier one covers, and then has room for its marker', async () => {
  const env = await stoppedThenDrawn()
  env.faults.writeFails = () => env.files.has(oldFile)
  env.faults.setFails = () => env.files.has(oldFile)
  await deleteAll(env)
  assert.deepEqual([await all(env), onDisk(env), env.kv.has(learningProgressKey)], [[], [], false])
})

await test('#166: a new Delete all whose marker was saved counts, also when the move reported a failure', async () => {
  const env = await stoppedThenDrawn()
  env.faults.moveLost = isMarker
  env.faults.removeFails = (uri) => uri.startsWith(recordRoot)
  await assert.rejects(deleteAll(env))
  assert.equal(env.markers().length, 2)
  const again = relaunch(env)
  assert.deepEqual([await all(again), onDisk(again)], [[], []])
})

await test('#166: a marker with an ID it can\'t be read back with is never written, also beside an earlier one', async () => {
  for (const earlier of [false, true]) {
    const files = new Map<string, string>()
    const store = createLibraryReplayStore({
      list: async (folder) => [...files.keys()].filter((path) => path.startsWith(`${folder}/`)).map((path) => path.slice(folder.length + 1)),
      exists: async (path) => files.has(path),
      read: async (path) => files.get(path) ?? null,
      write: async (path, value) => { files.set(path, value) },
      moveNoOverwrite: async (from, to) => { files.set(to, files.get(from)!); files.delete(from) },
      remove: async (path) => { files.delete(path) },
    })
    if (earlier) await store.beginClear(async () => new Map([['old', [day(1)]]]))
    const before = [...files]
    await assert.rejects(store.beginClear(async () => new Map([['new', [day(20)]]]), 'not/safe'), reason(earlier ? 'pending-operation' : 'clear-not-started'))
    assert.deepEqual([...files], before)
  }
})

await test('#166: finishing Delete all on a full device removes the covered drawings and photos before it writes the steps that stay', async () => {
  const env = await stoppedThenDrawn()
  const photo = `${docs}tracebuddy-uploads/old.png`
  env.files.set(photo, png)
  env.kv.set(learningProgressKey, JSON.stringify({ version: 1, completedLessonIds: [butterfly], stepByLessonId: { [butterfly]: 3, [fish.id]: 3 } }))
  env.faults.setFails = () => env.files.has(oldFile) || env.files.has(photo)
  assert.equal((await all(env)).length, 2, 'it finishes while the device is full')
  await assertFish(env, { open: 'n1', step: 3, archives: ['new'] }, 'what was drawn since')
  assert.deepEqual([env.files.has(oldFile), env.files.has(photo), env.markers()], [false, false, []])
  assert.deepEqual([progressOf(env).completedLessonIds, progressOf(env).stepByLessonId], [[], { [fish.id]: 3 }])
})

await test('#166: a recorded drawing that can\'t be read when Delete all resumes goes, unless its file changed since', async () => {
  const same = await stoppedThenDrawn()
  unreadable(same, oldFile)
  assert.equal((await all(same)).length, 2, 'Retry finishes, though it still can\'t be read')
  assert.deepEqual([same.files.has(oldFile), same.markers()], [false, []])
  await assertFish(same, { open: 'n1', step: 3, archives: ['new'] }, 'what was drawn since stays')

  const changed = await stoppedThenDrawn()
  await older(changed).native.previousWorkStorage.savePreviousWorkSession(doodle('old', day(1), { updatedAt: day(22) }), () => true)
  const before = [[...changed.files], [...changed.kv]]
  unreadable(changed, oldFile)
  await assert.rejects(all(changed), reason('pending-operation'))
  assert.deepEqual([[...changed.files], [...changed.kv]], before, 'nothing is removed or changed')
  const confirmed = copyOf(changed)
  unreadable(confirmed, oldFile)
  await deleteAll(confirmed)
  assert.deepEqual(await emptied(confirmed), nothingLeft, 'a new Delete all removes everything, though it still can\'t be read')
  changed.faults.readFails = undefined
  await assertFish(changed, { open: 'n1', step: 3, archives: ['new'] }, 'Retry once it can be read: an edit keeps the creation time')
  assert.deepEqual([changed.files.has(oldFile), changed.markers()], [false, []])
})

await test('#166: a new Delete all that can\'t read a lesson drawn again at the same ID covers it first, stopped at any write', async () => {
  // The lesson was recorded. An older app then started it again, so another drawing has the recorded ID.
  const device = async () => {
    const [env] = await pair()
    await stopDeleteAll(env)
    env.files.delete(slotFile)
    await put(older(env), fishDrawing('n1', day(20), day(21)), 2)
    return relaunch(env)
  }
  let kept = 0
  let covered = 0
  for (const how of ['at any write', 'without its marker'] as const) {
    for (let stopAt = 1; ; stopAt += 1) {
      const env = await device()
      unreadable(env, slotFile)
      let saved = false
      const move = env.fileSystem.moveAsync
      env.fileSystem.moveAsync = (paths) => move(paths).then(() => { saved ||= paths.to.includes('clear-confirmations/') })
      const label = `${how}, stopped at ${stopAt}`
      let ended: boolean
      if (how === 'at any write') ended = (await stopDeleteAll(env, stopAt)).finished
      else {
        let removals = 0
        env.faults.writeFails = isMarker
        env.faults.removeFails = (uri) => !isMarker(uri) && (removals += 1) >= stopAt
        await assert.rejects(deleteAll(env), reason('clear-unverified'), label)
        works(env)
        ended = removals < stopAt
      }
      env.faults.readFails = undefined
      if (saved) {
        covered += 1
        assert.deepEqual(await emptied(relaunch(env)), nothingLeft, `${label}: its marker was saved, so it all goes`)
      } else {
        kept += 1
        await assertFish(relaunch(env), { open: 'n1', step: 2, archives: [] }, `${label}: no marker covers the new drawing, so it and its step stay`)
      }
      if (ended) break
    }
  }
  assert.ok(kept > 2 && covered > 3, `${kept} stops without the marker and ${covered} with it were checked`)
})

await test('#166: a damaged marker beside a drawing that can never be read can still be replaced by a new Delete all', async () => {
  const env = await stoppedThenDrawn()
  env.files.set(marker, '{torn')
  unreadable(env, slotFile, oldFile)
  await assert.rejects(all(env), reason('corrupt-clear-marker'))
  assert.ok(env.files.has(slotFile) && env.files.has(oldFile), 'the damaged one removes nothing')
  await deleteAll(env)
  assert.deepEqual([...await emptied(env), env.markers()], [...nothingLeft, []])
})

await test('#166: a recorded lesson that an older app archived goes, though the archive can never be read', async () => {
  for (const how of ['Retry', 'a new Delete all']) {
    const [env] = await pair()
    await stopDeleteAll(env)
    const drawing = finished('a1 a2', day(1), day(2))
    await older(env).lessons.restartSavedLesson(fish, drawing, () => true)
    const archiveFile = recordRoot + drawingRecordFileName(lessonArchiveId(drawing))
    assert.ok(env.files.has(archiveFile), how)
    const again = relaunch(env)
    unreadable(again, archiveFile)
    if (how !== 'Retry') await deleteAll(again)
    assert.deepEqual([...await emptied(again), again.markers()], [...nothingLeft, []], how)
  }
})

await test('#166: markers from earlier builds, with times only or with a wildcard, cover what they did and nothing more', async () => {
  const signed = (drawings: unknown[]) => {
    const body = { version: 2, kind: 'clear', clearId: 'clear-earlier', drawings }
    return JSON.stringify({ ...body, check: digestReplayPayload(JSON.stringify(body)) })
  }
  const env = await stoppedThenDrawn()
  env.files.set(marker, signed([['work-old', [day(1)]]]))
  const wildcard = copyOf(env)
  wildcard.files.set(marker, signed([['work-old', null]]))
  unreadable(wildcard, oldFile)
  const held = copyOf(env)
  unreadable(held, oldFile)
  for (const device of [env, wildcard]) {
    await all(device)
    await assertFish(device, { open: 'n1', step: 3, archives: ['new'] }, 'what was drawn since stays')
    assert.deepEqual([device.files.has(oldFile), device.markers()], [false, []])
  }
  await assert.rejects(all(held), reason('pending-operation'), 'a time alone can\'t tell which drawing an unreadable file is')
  await deleteAll(held)
  assert.deepEqual(await emptied(held), nothingLeft)
})

await test('#166: a lesson drawn since Delete all that can\'t be read when it resumes holds Delete all, and keeps its drawing and step', async () => {
  const env = await stoppedThenDrawn()
  env.faults.readFails = (uri) => uri === recordRoot + drawingRecordFileName(slotId)
  const held = await all(env).then(() => undefined, (error: unknown) => error)
  assert.deepEqual([env.files.has(oldFile), env.markers()], [true, [marker]], 'Delete all waits, with nothing removed')
  assert.ok(reason('pending-operation')(held as { reason?: string }), 'the library is held, with Retry')
  assert.equal(progressOf(env).stepByLessonId[fish.id], 3, 'the kept lesson drawing keeps its step')
  env.faults.readFails = undefined
  await assertFish(env, { open: 'n1', step: 3, archives: ['new'] }, 'Retry once it can be read')
  assert.deepEqual([env.files.has(oldFile), env.markers()], [false, []], 'and the earlier Delete all finishes')
})

await test('#166: a drawing made since Delete all that can\'t be read when it resumes never lets the deleted drawings\' photos stay behind', async () => {
  const env = nativeEnv()
  const photo = (name: string) => `${docs}tracebuddy-uploads/${name}.png`
  const withPhoto = (strokes: string, created: string) => doodle(strokes, created, {
    stickers: [{ stickerId: 'shell', kind: 'image', label: 'Shell', x: 5, y: 5, width: 90, height: 90, rotation: 0, opacity: 1, uri: photo(strokes) }],
  })
  env.files.set(photo('old'), png)
  await env.native.previousWorkStorage.savePreviousWorkSession(withPhoto('old', day(1)), () => true)
  await stopDeleteAll(env)
  env.files.set(photo('new'), png)
  await older(env).native.previousWorkStorage.savePreviousWorkSession(withPhoto('new', day(20)), () => true)
  const newFile = recordRoot + drawingRecordFileName('work-new')
  for (const how of ['Retry', 'a new Delete all']) {
    const again = copyOf(env)
    again.faults.readFails = (uri) => uri === newFile
    const held = await all(again).then(() => undefined, (error: unknown) => error)
    // Before: the marker was retired here and the old photo was left to a cleanup that needs every drawing to read.
    assert.deepEqual(again.markers(), [marker], `${how}: Delete all stays unfinished while the photos can't be told apart`)
    assert.ok(reason('pending-operation')(held as { reason?: string }), `${how}: the library is held, with Retry`)
    assert.deepEqual([again.files.has(newFile), again.files.has(photo('new'))], [true, true], `${how}: the new drawing and its photo stay`)
    if (how === 'Retry') {
      again.faults.readFails = undefined
      assert.deepEqual((await all(again)).map(marks), ['new'])
      assert.deepEqual([onDisk(again), again.markers()], [[newFile, photo('new')].sort(), []], 'Retry removes the old photo, then finishes')
    } else {
      await deleteAll(again)
      assert.deepEqual([await all(again), onDisk(again), again.markers()], [[], [], []], 'a new Delete all removes everything, though the drawing still can\'t be read')
    }
  }
})

// --- Other app versions -----------------------------------------------------------------------------------------------------------------
await test('a new backup keeps the format older apps check, and an older app\'s save loses nothing that can\'t be worked out', async () => {
  const [first, second] = await pair()
  await drawAgain(first)
  await save(first, fishDrawing('b1', day(10), day(11)), 1)
  const backup = JSON.parse(await share(first))
  assert.deepEqual([backup.format, backup.version, backup.envelopeVersion], ['TraceBuddy drawings', 1, 2])
  assert.deepEqual(Object.keys(backup.progress).sort(), ['completedLessonIds', 'stepByLessonId', 'version'])
  assert.deepEqual(backup.drawings.map(({ sessionId }: SavedPracticeSession) => sessionId).sort(), [lessonArchiveId(finished('', day(1), day(2))), slotId])
  assert.equal(/lessonAttempt|origin/.test(JSON.stringify(backup.drawings)), false, 'nothing new on the drawings themselves')
  // An older app's progress write drops the record. The archive and the new drawing still show what replaced what.
  const { version, completedLessonIds, stepByLessonId } = progressOf(first)
  first.kv.set(learningProgressKey, JSON.stringify({ version, completedLessonIds, stepByLessonId }))
  const env = relaunch(first)
  await assertFish(env, { open: 'b1', step: 1, archives: ['a1 a2'] }, 'after rollback')
  await save(second, newerA, last)
  await restore(env, await share(second))
  await assertFish(env, { open: 'b1', step: 1, archives: ['a1 a2 a3'] }, 'newer A, after rollback')
})

await test('reading, opening and backing up existing lessons writes no attempt record', async () => {
  const env = nativeEnv()
  await save(env, fishDrawing('a1', day(1), day(2)), 1)
  const saved = () => JSON.stringify([env.kv.get(learningProgressKey), ...[...env.files].filter(([uri]) => uri.startsWith(docs))])
  const before = saved()
  await opened(env)
  await share(env)
  assert.equal(saved(), before)
  assert.equal(recordOf(env), undefined)
})

await test('restored steps of lessons nobody drew in still merge, and finished lessons add up', async () => {
  const [first, second] = [nativeEnv(), nativeEnv()]
  first.kv.set(learningProgressKey, JSON.stringify({ version: 1, completedLessonIds: ['simple/cat'], stepByLessonId: { [butterfly]: 2 } }))
  second.kv.set(learningProgressKey, JSON.stringify({ version: 1, completedLessonIds: [fish.id], stepByLessonId: { [fish.id]: 0 } }))
  await restore(second, await share(first))
  const progress = progressOf(second)
  assert.deepEqual(progress.completedLessonIds.sort(), ['simple/cat', fish.id])
  assert.deepEqual(progress.stepByLessonId, { [fish.id]: 0, [butterfly]: 2 })
})

// --- CodeRabbit review of #151 ------------------------------------------------------------------------------------------------
const fishArchiveId = (created: string, ended: string) => `keepsake-${slotId}-${created}-${ended}`

const shellFile = (name: string) => `${docs}tracebuddy-uploads/${name}.png`
const shell = (uri: string) => ({ stickerId: 'shell', kind: 'image' as const, label: 'Shell', x: 5, y: 5, width: 90, height: 90, rotation: 0, opacity: 1, uri })
/** Another whole picture: a valid decodable PNG with a different pixel color. */
const widePng = pngRed
/** What each picture on a device shows: its marks and its sticker's photo. */
const photosOn = async (env: Env) => (await all(env)).map((drawing) => {
  const bytes = drawing.stickers.map(({ uri }) => env.files.get(uri!))
  return `${marks(drawing)} ${bytes.map((photo) => photo === png ? 'small' : photo === widePng ? 'wide' : photo ? 'damaged' : 'gone').join()}`
}).sort()

await test('CodeRabbit 1: an older archive that was erased never hides a newer version whose eraser was undone', async () => {
  const A = finished('a1', day(1), day(2))
  const rubbed = archiveOf(A, { updatedAt: day(5), strokes: [...A.strokes, eraser] })
  const undone = archiveOf(A, { updatedAt: day(6) })
  const env = await withArchives([rubbed])
  const json = await share(await withArchives([undone]))
  await restoreTwice(env, json, 'undone elsewhere')
  assert.deepEqual(await pictures(env), ['a1', 'a1 rub'])
  // Erased later than the backup was made, it was erased on purpose, and one picture is enough.
  const later = await withArchives([{ ...rubbed, updatedAt: day(7) }])
  await restoreTwice(later, json, 'erased later')
  assert.deepEqual(await pictures(later), ['a1 rub'])
  // The same in the lesson, also when the newer version can't take over because it lost a photo.
  const open = nativeEnv()
  open.files.set(shellFile('mine'), png)
  await save(open, { ...A, updatedAt: day(5), strokes: rubbed.strokes, stickers: [shell(shellFile('mine'))] }, last)
  const other = nativeEnv()
  await save(other, { ...A, updatedAt: day(6), stickers: [shell(shellFile('gone'))] }, last)
  await restoreTwice(open, await share(other), 'in the lesson')
  assert.deepEqual([(await opened(open)).marks, await pictures(open)], ['a1 rub', ['a1']])
})

await test('CodeRabbit 2: two versions whose stickers show different photos both stay, in My drawings and in the lesson', async () => {
  const A = finished('a1', day(1), day(2))
  const device = async (photo: string, updatedAt: string, inLesson: boolean) => {
    const version = { updatedAt, stickers: [shell(shellFile('shell'))] }
    const env = inLesson ? nativeEnv() : await withArchives([archiveOf(A, version)])
    env.files.set(shellFile('shell'), photo)
    if (inLesson) await save(env, { ...A, ...version }, last)
    return env
  }
  for (const inLesson of [false, true]) {
    for (const [mine, theirs] of [[day(5), day(6)], [day(6), day(5)], [day(5), day(5)]]) {
      const label = `${inLesson ? 'lesson' : 'archive'}, ${mine < theirs ? 'newer' : mine > theirs ? 'older' : 'the same age'}`
      const env = await device(png, mine, inLesson)
      await restoreTwice(env, await share(await device(widePng, theirs, inLesson)), label)
      assert.deepEqual(await photosOn(env), ['a1 small', 'a1 wide'], label)
    }
  }
})

await test('CodeRabbit 2: a sticker whose photo is the same is one picture, whatever its file is called', async () => {
  const A = finished('a1', day(1), day(2))
  for (const inLesson of [false, true]) {
    const source = inLesson ? nativeEnv() : await withArchives([archiveOf(A, { stickers: [shell(shellFile('source'))] })])
    source.files.set(shellFile('source'), png)
    if (inLesson) await save(source, { ...A, stickers: [shell(shellFile('source'))] }, last)
    const env = nativeEnv()
    const json = await share(source)
    await restoreTwice(env, json, 'unchanged')
    assert.deepEqual(await photosOn(env), ['a1 small'], 'restored twice')
    const [there] = await all(env)
    assert.notEqual(there.stickers[0].uri, shellFile('source'), 'it has a file of its own here')
    // Newer ink around that same photo replaces the older version, and nothing else is left.
    const [drawing] = await all(source)
    await source.library.saveDrawing({ ...drawing, updatedAt: late(1), strokes: inks('a1 a2') }, openDrawingLease(drawing.sessionId, drawing))
    const newer = await share(source)
    for (const stopped of [false, true]) {
      const device = copyOf(env)
      if (stopped) {
        points['before anything landed'](device)
        await assert.rejects(restore(device, newer))
        works(device)
        await settleLibrary(relaunch(device))
      }
      await restoreTwice(device, newer, 'newer ink')
      assert.deepEqual(await photosOn(device), ['a1 a2 small'], stopped ? 'finished later' : 'newer ink')
    }
  }
})

await test('CodeRabbit 2: a photo that only can\'t be read for now is never taken for one that is gone', async () => {
  const A = finished('a1', day(1), day(2))
  for (const inLesson of [false, true]) {
    for (const theirs of [day(6), day(4)]) {
      const env = inLesson ? nativeEnv() : await withArchives([archiveOf(A, { updatedAt: day(5), stickers: [shell(shellFile('mine'))] })])
      env.files.set(shellFile('mine'), png)
      if (inLesson) await save(env, { ...A, updatedAt: day(5), stickers: [shell(shellFile('mine'))] }, last)
      const other = inLesson ? nativeEnv() : await withArchives([archiveOf(A, { updatedAt: theirs, stickers: [shell(shellFile('theirs'))] })])
      other.files.set(shellFile('theirs'), widePng)
      if (inLesson) await save(other, { ...A, updatedAt: theirs, stickers: [shell(shellFile('theirs'))] }, last)
      const backup = await share(other)
      env.faults.readFails = (uri) => uri === shellFile('mine')
      const deferred = await restore(env, backup)
      assert.equal(deferred?.deferred, 1, `${inLesson ? 'lesson' : 'archive'}, ${theirs}: deferred while unreadable`)
      env.faults.readFails = undefined
      assert.deepEqual(await photosOn(env), ['a1 small'], `${inLesson ? 'lesson' : 'archive'}, ${theirs}: kept untouched while unreadable`)
      await restore(env, backup)
      assert.deepEqual(await photosOn(env), ['a1 small', 'a1 wide'], `${inLesson ? 'lesson' : 'archive'}, ${theirs}`)
    }
  }
})

await test('CodeRabbit 3: a drawing without strokes isn\'t another one just because both started at the same moment', async () => {
  const star = { stickerId: 's', kind: 'shape' as const, label: 'Star', x: 1, y: 1, width: 90, height: 90, rotation: 0, opacity: 1, svg: '<svg/>' }
  for (const [label, mine, theirs] of [
    ['both without strokes', finished('', day(1), day(2)), { ...finished('', day(1), day(3)), stickers: [star] }],
    ['a stamp here, strokes there', { ...finished('', day(1), day(2)), stamp: 'sun' as const }, finished('z1', day(1), day(3))],
    ['strokes here, finished without any there', finished('a1', day(1), day(2)), finished('', day(1), day(3))],
  ] as const) {
    const [first, second] = [nativeEnv(), nativeEnv()]
    await save(first, mine, last)
    await save(second, theirs, last)
    await assertLeftAlone(first, await share(second), `${label}, newer`)
    await assertLeftAlone(second, await share(first), `${label}, older`)
  }
  // With the same Draw again, or exactly the same drawing, it is one attempt as before.
  const [first, second] = await pair()
  await drawAgain(first)
  await restore(second, await share(first))
  await save(first, { ...fishDrawing('', day(10), day(11)), stamp: 'sun' }, 1)
  await restore(second, await share(first))
  await save(second, { ...fishDrawing('', day(10), day(12)), stickers: [star] }, 2)
  assert.equal((await restore(first, await share(second)))?.conflicts, 0, 'one Draw again')
  assert.equal((await all(first)).find(({ sessionId }) => sessionId === slotId)?.stickers.length, 1)
  const one = nativeEnv()
  await save(one, finished('', day(1), day(2)), last)
  const same = await restore(one, await share(one))
  assert.deepEqual([same?.unchanged, same?.conflicts], [1, 0], 'its own backup')
  // Undoing everything leaves nothing to mix up, so the backup's drawing still comes back.
  const undone = nativeEnv()
  await save(undone, fishDrawing('a1 a2', day(1), day(2)), 2)
  const json = await share(undone)
  await save(undone, fishDrawing('', day(1), day(3)), 1)
  assert.equal((await restore(undone, json))?.conflicts, 0)
  await assertFish(undone, { open: '', step: 1, archives: ['a1 a2'] }, 'after undoing everything')
})

await test('CodeRabbit 4: a record that only has a lesson archive\'s ID never takes the place of that archive', async () => {
  const A = archiveOf(finished('a1 a2', day(1), day(2)))
  const stray = { ...A, createdAt: day(4), updatedAt: late(1), strokes: inks('z1') }
  const json = await backupJson({ drawings: [stray] })
  const env = await withArchives([A])
  await restoreTwice(env, json, 'over an archive')
  assert.deepEqual(await pictures(env), ['a1 a2', 'z1'])
  assert.equal(marks((await all(env)).find(({ sessionId }) => sessionId === A.sessionId)), 'a1 a2')
  // Nor of one that can't be read, which stays as it is for repair.
  const torn = await withArchives([A])
  const file = recordRoot + drawingRecordFileName(A.sessionId)
  torn.files.set(file, '{torn')
  torn.files.delete(`${file}.previous`)
  await restore(torn, json)
  assert.equal(torn.files.get(file), '{torn')
  // With nothing there it is still restored, once, and the archive itself can come later.
  const fresh = nativeEnv()
  await restoreTwice(fresh, json, 'on a new device')
  await restoreTwice(fresh, await share(await withArchives([A])), 'the archive after it')
  assert.deepEqual(await pictures(fresh), ['a1 a2', 'z1'])
  // A later version of that same record goes to its own copy.
  await restoreTwice(fresh, await backupJson({ drawings: [{ ...stray, updatedAt: late(2), strokes: inks('z1 z2') }] }), 'its later version')
  assert.deepEqual(await pictures(fresh), ['a1 a2', 'z1 z2'])
})

await test('CodeRabbit: a Delete left unfinished in another lesson doesn\'t stop this lesson\'s restore', async () => {
  const butterflyLesson = { ...fish, ...drawingLessonById(butterfly)! } as DrawingLesson
  const env = nativeEnv()
  await save(env, fishDrawing('w1', day(1), day(2)), 2, butterflyLesson)
  const butterflyFile = recordRoot + drawingRecordFileName(lessonSessionId(butterflyLesson))
  env.faults.removeFails = (uri) => uri.startsWith(butterflyFile)
  firstSettingOnly(env)
  await assert.rejects(env.library.deleteDrawing(lessonSessionId(butterflyLesson)))
  works(env)
  assert.ok(progressOf(env).unfinishedLessons?.[butterfly])
  const source = nativeEnv()
  await save(source, fishDrawing('a1', day(3), day(4)), 1)
  env.faults.readFails = (uri) => uri.startsWith(butterflyFile)
  assert.equal((await restore(env, await share(source)))?.added, 1)
  env.faults.readFails = undefined
  assert.equal((await opened(env)).marks, 'a1')
  assert.deepEqual(await opened(env, butterflyLesson), { marks: 'w1', step: 2, finished: false }, 'and Butterfly settles when it is next read')
})

await test('CodeRabbit: a new backup without its attempt section is damaged. An empty section and an older file aren\'t', async () => {
  const env = nativeEnv()
  await save(env, fishDrawing('a1', day(1), day(2)), 1)
  const other = nativeEnv()
  await save(other, fishDrawing('x1', day(3), day(4)), 2)
  const json = await share(other)
  assert.deepEqual(JSON.parse(json).lessonAttempts, [])
  const { lessonAttempts, ...without } = JSON.parse(json)
  assert.ok(lessonAttempts)
  await assertLeftAlone(copyOf(env), JSON.stringify(without), 'the section is missing')
  for (const file of [json, asOlderApp(json)]) {
    const device = copyOf(env)
    assert.equal((await restore(device, file))?.conflicts, 0)
    await assertFish(device, { open: 'x1', step: 2, archives: ['a1'] }, 'newer and unrelated')
  }
})

await test('CodeRabbit: an empty attempt says that it has no drawing. Leaving that out is damage', async () => {
  const [first, second] = await pair()
  await drawAgain(first)
  const json = await share(first)
  assert.equal((await restore(copyOf(second), json))?.conflicts, 0)
  for (const drawing of [undefined, {}, { createdAt: undefined }]) {
    const backup = JSON.parse(json)
    backup.lessonAttempts[0].drawing = drawing
    const env = copyOf(second)
    const before = await opened(env)
    await restore(env, JSON.stringify(backup))
    assert.deepEqual(await opened(env), before, JSON.stringify(drawing))
  }
})

await test('CodeRabbit: a time at the very end of what a date can hold can still be edited, archived and restored', async () => {
  const end = '+275760-09-13T00:00:00.000Z'
  assert.ok(Date.parse(nextEditTime(end)) > Date.parse(late(1)))
  const source = nativeEnv()
  await save(source, finished('a1', day(1), day(2)), last)
  const json = JSON.parse(await share(source))
  json.drawings[0].updatedAt = end
  for (const how of ['this app', 'stored by an earlier version']) {
    const env = nativeEnv()
    if (how === 'this app') await restore(env, JSON.stringify(json))
    else env.kv.set(previousWorkSessionKey(slotId), JSON.stringify(finished('a1', day(1), end)))
    let drawing = (await env.library.readDrawing(slotId))!
    for (const strokes of ['a1 a2', 'a1 a2 a3']) {
      const updatedAt = nextEditTime(drawing.updatedAt)
      assert.ok(Date.parse(updatedAt) > Date.parse(drawing.updatedAt), `${how}: later each time`)
      await save(env, { ...drawing, updatedAt, strokes: inks(strokes) }, last)
      drawing = (await env.library.readDrawing(slotId))!
    }
    assert.equal(await drawAgain(env), 'current', how)
    await assertFish(env, { open: null, step: 0, archives: ['a1 a2 a3'] }, how)
    assert.equal((await restore(env, await share(env)))?.conflicts, 0)
  }
})

await test('CodeRabbit: a drawing whose times have an offset is archived and restarted like any other, and older archives of one still count', async () => {
  const [created, ended] = ['2026-01-01T10:00:00.000+10:00', '2026-01-02T10:00:00.000+10:00'] // day(1) and day(2)
  const source = nativeEnv()
  await save(source, finished('a1', day(1), day(2)), last)
  const json = JSON.parse(await share(source))
  Object.assign(json.drawings[0], { createdAt: created, updatedAt: ended })
  const env = nativeEnv()
  await restore(env, JSON.stringify(json))
  // Draw again can't empty the lesson. Its archive shows that it happened.
  env.faults.removeFails = isSlot
  await assert.rejects(drawAgain(env))
  env.faults.removeFails = undefined
  await assertFish(env, { open: null, step: 0, archives: ['a1'] }, 'Draw again')
  assert.deepEqual((await all(env)).map(({ sessionId }) => sessionId), [fishArchiveId(day(1), day(2))])
  // A restore that has to archive it.
  const replaced = nativeEnv()
  await restore(replaced, JSON.stringify(json))
  const newer = nativeEnv()
  await save(newer, fishDrawing('b1', day(5), day(6)), 1)
  assert.equal((await restore(replaced, await share(newer)))?.conflicts, 0)
  await assertFish(replaced, { open: 'b1', step: 1, archives: ['a1'] }, 'replaced')
  // An older app named the archive with the times as they were spelled, and stopped before it emptied the lesson.
  const raw = { ...finished('a1', created, ended), sessionId: slotId }
  const older = nativeEnv()
  const app = olderApp(older)
  await app.native.previousWorkStorage.savePreviousWorkSession(raw, () => true)
  await app.native.previousWorkStorage.savePreviousWorkSession({ ...raw, sessionId: `keepsake-${slotId}-${created}-${ended}` }, () => true)
  older.kv.set(learningProgressKey, JSON.stringify({ version: 1, completedLessonIds: [fish.id], stepByLessonId: { [fish.id]: 0 } }))
  await assertFish(older, { open: null, step: 0, archives: ['a1'] }, 'an older archive')
})

await test('CodeRabbit: a damaged record alone is never called a lesson that was started again', async () => {
  const [first, second] = await pair()
  await drawAgain(first)
  for (const { sessionId } of await all(first)) await first.library.deleteDrawing(sessionId)
  const json = JSON.parse(await share(first))
  json.lessonAttempts[0].step = 99
  const result = (await restore(second, JSON.stringify(json)))!
  assert.deepEqual([result.conflicts, result.restartConflicts], [1, 0])
  const { message } = drawingRestoreText(result)
  assert.doesNotMatch(message, /started again|Left out/)
  assert.match(message, /Part of the backup is damaged, so we couldn’t tell how a lesson in it matches the lesson here\. The lesson drawing on this device and its step stayed as they were\./)
})

await test('CodeRabbit: Draw again never says it is done once another action took over, and its player still can\'t save over the empty lesson', async () => {
  const env = nativeEnv()
  await save(env, finished('a1', day(1), day(2)), last)
  let owns = true
  let sets = 0
  const { setItem } = env.asyncStorage
  // The second progress write only notes that the restart finished.
  env.asyncStorage.setItem = async (key, value) => {
    if (isProgress(key) && (sets += 1) === 2) owns = false
    return setItem(key, value)
  }
  const lease = openDrawingLease(slotId, await env.library.readDrawing(slotId))
  assert.equal(await env.lessons.restartSavedLesson(fish, lease, () => owns), 'revoked')
  assert.equal(sets, 2)
  assert.equal(lease.base, null, 'what the player knows is the empty lesson')
  await assertFish(env, { open: null, step: 0, archives: ['a1'] }, 'the restart itself is done')
})

// --- Gemini check of the CodeRabbit fixes (C1) ---------------------------------------------------------------------------
await test('C1-1: an erased archive with the same edit time, or none, never hides a version whose eraser was undone', async () => {
  const A = finished('a1', day(1), day(2))
  const rubbed = archiveOf(A, { updatedAt: day(5), strokes: [...A.strokes, eraser] })
  for (const [label, updatedAt] of [['the same time', day(5)], ['no time', undatedTime]] as const) {
    const env = await withArchives([rubbed])
    const json = await share(await withArchives([archiveOf(A, { updatedAt })]))
    await restoreTwice(env, json, label)
    assert.deepEqual(await pictures(env), ['a1', 'a1 rub'], label)
  }
})

await test('C1-2: a time in a year past 9999 is a valid attempt, restored and started again', async () => {
  const [created, ended] = ['+275760-09-10T00:00:00.000Z', '+275760-09-10T00:00:00.001Z']
  const source = nativeEnv()
  await save(source, finished('a1', day(1), day(2)), last)
  const json = JSON.parse(await share(source))
  Object.assign(json.drawings[0], { createdAt: created, updatedAt: ended, finishedAt: ended })
  const env = nativeEnv()
  assert.equal((await restore(env, JSON.stringify(json)))?.conflicts, 0, 'restored on a new device')
  assert.equal((await opened(env)).marks, 'a1')
  assert.equal(await drawAgain(env), 'current')
  assert.equal(recordOf(env)?.ended.length, 1, 'Draw again keeps its record')
  assert.equal((await restore(env, await share(env)))?.conflicts, 0)
})

await test('C1-3: two photos the backup doesn\'t have stay two, even when this device can\'t look them up', async () => {
  const source = nativeEnv()
  await save(source, { ...finished('a1', day(1), day(2)), stickers: [shell(shellFile('gone1')), { ...shell(shellFile('gone2')), stickerId: 'shell2' }] }, last)
  const json = await share(source)
  const env = nativeEnv()
  env.faults.infoFails = (uri) => uri.endsWith('.png')
  // Stop right after staging to inspect the staged photo comparison identities before completion removes staging.
  let stagedPhotos: Record<string, string | null> | undefined
  const origWrite = env.fileSystem.writeAsStringAsync
  env.fileSystem.writeAsStringAsync = async (uri, content, opts) => {
    if (uri.endsWith('/input.json')) stagedPhotos = JSON.parse(content).photos
    return origWrite(uri, content, opts)
  }
  await restore(env, json)
  env.faults.infoFails = undefined
  const [one, two] = (await env.library.readDrawing(slotId))?.stickers ?? []
  assert.ok(one && two)
  assert.notEqual(one.uri, two.uri)
  assert.ok(stagedPhotos && one.uri && two.uri)
  assert.equal(stagedPhotos[one.uri], null, 'missing backup photo is marked null (lost)')
  assert.equal(stagedPhotos[two.uri], null, 'second missing backup photo is marked null (lost)')
  // And two distinct non-null photos that cannot be decoded locally still get distinct comparison identities.
  const distinctSource = nativeEnv()
  distinctSource.files.set(shellFile('r'), pngRed)
  distinctSource.files.set(shellFile('b'), pngBlue)
  await save(distinctSource, { ...finished('a1', day(1), day(2)), stickers: [shell(shellFile('r')), { ...shell(shellFile('b')), stickerId: 'shell2' }] }, last)
  const distinctEnv = nativeEnv()
  let distinctPhotos: Record<string, string | null> | undefined
  const origDistinctWrite = distinctEnv.fileSystem.writeAsStringAsync
  distinctEnv.fileSystem.writeAsStringAsync = async (uri, content, opts) => {
    if (uri.endsWith('/input.json')) distinctPhotos = JSON.parse(content).photos
    return origDistinctWrite(uri, content, opts)
  }
  await restore(distinctEnv, await share(distinctSource))
  const [rSticker, bSticker] = (await distinctEnv.library.readDrawing(slotId))?.stickers ?? []
  assert.ok(distinctPhotos && rSticker?.uri && bSticker?.uri)
  assert.notEqual(distinctPhotos[rSticker.uri], distinctPhotos[bSticker.uri], 'two distinct photos get distinct comparison identities')
})

// --- #167 follow-ups ----------------------------------------------------------------------------------------------------
await test('#167-1: rolling back to the pre-#151 journal reader (1d3ed6bf) while a lesson restore is pending does not hold unrelated drawings', async () => {
  const [first, second] = await pair()
  // An unrelated drawing and an existing Fish archive on the target device.
  const cat = { ...newDrawing({ kind: 'drawing', drawingId: 'cat', drawingName: 'Cat', drawingTheme: 'Animals' }), sessionId: 'cat-1', strokes: inks('c1') }
  assert.equal(await second.library.saveNewDrawing(cat), true)
  const existingArchive = archiveOf(finished('old1', day(3), day(4)))
  assert.equal(await second.library.saveNewDrawing(existingArchive), true)

  await drawAgain(first)
  await save(first, fishDrawing('b1', day(10), day(11)), 1)
  const json = await share(first)

  // Stop after publishing the lesson restore intent, before any drawing write lands.
  second.faults.writeFails = (uri) => uri.startsWith(recordRoot)
  await assert.rejects(restore(second, json))
  second.faults.writeFails = undefined

  // Boot the exact pre-#151 journal reader (1d3ed6bf) over the device's files.
  const rolled = olderJournalApp({ kv: new Map(second.kv), files: copyFiles(second.files) })
  const reasons: (string | undefined)[] = []
  const gallery = await rolled.storage.loadPreviousWorkSessions(() => true, (reason) => reasons.push(reason))
  assert.deepEqual(gallery.map(({ sessionId }) => sessionId), ['cat-1'], 'unrelated drawing stays visible in My drawings')
  assert.deepEqual(reasons, ['unsupported-intent'], 'scoped unsupported-intent instead of corrupt-intent whole-library hold')
  const readCat = await rolled.storage.readPreviousWorkSession('cat-1')
  assert.equal(marks(readCat), 'c1', 'unrelated drawing opens cleanly')
  assert.equal(await rolled.storage.savePreviousWorkSession({ ...readCat!, strokes: inks('c1 c2'), updatedAt: late(1) }, () => true), true, 'unrelated drawing saves cleanly')
  await assert.rejects(rolled.storage.readPreviousWorkSession(slotId), /unsupported|pending/i, 'restoring lesson slot stays held')
  await assert.rejects(rolled.storage.readPreviousWorkSession(existingArchive.sessionId), /unsupported|pending/i, 'restoring lesson archive stays held')
  assert.ok(Array.isArray(await rolled.replay.collectReferencedImageUris()), 'image collector parses the pending intent without throwing')

  // Current build returns, finishes the pending lesson restore, and preserves the older build's edit to cat-1.
  const returned = nativeEnv({ kv: new Map(rolled.kv), files: copyFiles(rolled.files) })
  await assertFish(returned, { open: 'b1', step: 1, archives: ['a1 a2', 'c1 c2', 'old1'], butterfly: 3 }, 'returned build finishes lesson restore')
  assert.equal(marks(await returned.library.readDrawing('cat-1')), 'c1 c2', 'unrelated edit on rolled-back build survived')

  // Current build also still finishes a legacy `kind: "lesson-restore"` intent staged by #151..#230.
  const legacyEnv = nativeEnv({ kv: new Map(second.kv), files: copyFiles(second.files) })
  const [intentUri] = pendingIntents(legacyEnv)
  const parsedIntent = JSON.parse(legacyEnv.files.get(intentUri)!)
  assert.equal(parsedIntent.kind, 'lesson-restart', 'new build stages under pre-#151 compatible kind')
  legacyEnv.files.set(intentUri, JSON.stringify({ ...parsedIntent, kind: 'lesson-restore' }))
  await assertFish(relaunch(legacyEnv), { open: 'b1', step: 1, archives: ['a1 a2', 'c1', 'old1'], butterfly: 3 }, 'legacy lesson-restore kind still replays')
})

await test('#167-3 & #167-4: older app step saved after restore progress committed is preserved (even when equal to displaced step)', async () => {
  const [first, second] = await pair()
  await drawAgain(first)
  await save(first, fishDrawing('b1', day(10), day(11)), 1)
  const json = await share(first)

  // Case A (r4989622604): restore writes B, writes step 1, marks progress committed, and stops before retiring the intent.
  // Older app advances landed B to step 2 without rewriting B. Replay must keep step 2 (not move back to step 1).
  {
    const stopped = copyOf(second)
    stopped.faults.removeFails = (uri) => uri.includes('/intents/')
    await assert.rejects(restore(stopped, json))
    stopped.faults.removeFails = undefined
    const rolled = { kv: new Map(stopped.kv), files: copyFiles(stopped.files) }
    await olderApp(rolled).lessons.saveLessonProgress(fish, 2)
    const returned = nativeEnv({ kv: new Map(rolled.kv), files: copyFiles(rolled.files) })
    await assertFish(returned, { open: 'b1', step: 2, archives: ['a1 a2'] }, 'r4989622604: landed B keeps step 2')
    assert.deepEqual(pendingIntents(returned), [])
  }

  // Case B (r4989622601): restore writes B + step 1 + progress marker and stops before retiring the intent.
  // Older app edits B (or leaves B) and saves step `last` (equal to displaced A's step!). Replay must keep `last`.
  for (const editDrawing of [false, true]) {
    const stopped = copyOf(second)
    stopped.faults.removeFails = (uri) => uri.includes('/intents/')
    await assert.rejects(restore(stopped, json))
    stopped.faults.removeFails = undefined
    const rolled = { kv: new Map(stopped.kv), files: copyFiles(stopped.files) }
    const old = olderApp(rolled)
    if (editDrawing) {
      const current = (await old.native.previousWorkStorage.readPreviousWorkSession(slotId))!
      await old.native.previousWorkStorage.savePreviousWorkSession({ ...current, strokes: inks('b1 b2'), updatedAt: late(1) }, () => true)
    }
    await old.lessons.saveLessonProgress(fish, last)
    const returned = nativeEnv({ kv: new Map(rolled.kv), files: copyFiles(rolled.files) })
    await assertFish(returned, { open: editDrawing ? 'b1 b2' : 'b1', step: last, archives: ['a1 a2'] }, `r4989622601 (${editDrawing ? 'edited' : 'unchanged'}): keeps step ${last}`)
    assert.deepEqual(pendingIntents(returned), [])
  }

  // Contrast: if restore stopped BEFORE writing progress (no progress.done, step is still displaced A's step `last`),
  // replay still applies B's planned step 1.
  {
    const stopped = copyOf(second)
    points['with the new drawing in and the old step'](stopped)
    await assert.rejects(restore(stopped, json))
    stopped.faults.setFails = undefined
    await assertFish(relaunch(stopped), { open: 'b1', step: 1, archives: ['a1 a2'], butterfly: 3 }, 'interrupted before progress write still applies step 1')
  }
})

await test('#167-5: lessonSide deduplicates archives in one pass while preserving newest-first order and explicit ref precedence', async () => {
  const a1 = archiveOf(finished('a1', day(1), day(2)), { updatedAt: day(2) })
  const a1Newer = { ...a1, sessionId: fishArchiveId(day(1), day(3)), updatedAt: day(3) }
  const b1 = archiveOf(finished('b1', day(4), day(5)), { updatedAt: day(5) })
  const record: LessonAttemptRecord = {
    active: { id: 'act', startedAt: day(10) },
    ended: [{ id: 'explicit-a', drawing: day(1), updatedAt: day(2) }],
  }
  const side = lessonSide({ slot: null, archives: [a1, a1Newer, b1], record, step: 0 })
  assert.deepEqual(side.ended.map(({ id, drawing }) => [id, drawing]), [
    ['explicit-a', day(1)],
    [`first-${day(4)}`, day(4)],
  ])
  // Deduplicating multiple archives of the same attempt without an explicit ref keeps the newest one first.
  const noRecord = lessonSide({ slot: fishDrawing('c1', day(10), day(11)), archives: [a1, a1Newer, b1], step: 1 })
  assert.deepEqual(noRecord.ended.map(({ drawing, updatedAt }) => [drawing, updatedAt]), [
    [day(4), day(5)],
    [day(1), day(3)],
  ])
})

await test('#167-7: conflict alert does not claim the whole lesson was unchanged when an archive was added', async () => {
  const [first, second] = [nativeEnv(), nativeEnv()]
  await save(first, finished('a1', day(1), day(2)), last)
  await save(second, finished('z1', day(1), day(3)), last) // Same createdAt, different artwork -> slot conflict.
  // Add an independent archive in second that first does not have.
  const extraArchive = archiveOf(finished('extra1', day(5), day(6)))
  assert.equal(await second.library.saveNewDrawing(extraArchive), true)
  const result = (await restore(first, await share(second)))!
  assert.equal(result.added, 1)
  assert.equal(result.conflicts, 1)
  const { message } = drawingRestoreText(result)
  assert.match(message, /Added 1 drawing\./)
  assert.match(message, /The lesson drawing on this device and its step stayed as they were\./)
  assert.doesNotMatch(message, /Your lesson here hasn’t changed/)
})

await test('#167-8: restoring identical twin photos reuses the first file instead of writing another', async () => {
  const A = finished('a1', day(1), day(2))
  const source = nativeEnv()
  source.files.set(shellFile('one'), png)
  source.files.set(shellFile('two'), png)
  await save(source, { ...A, updatedAt: day(5), stickers: [shell(shellFile('one')), { ...shell(shellFile('two')), stickerId: 'shell2' }] }, last)
  const json = await share(source)
  assert.equal(JSON.parse(json).images.length, 2, 'backup holds two refs with identical bytes')

  // 1. On an empty device, identical twin photos write only ONE image file (not two).
  const empty = nativeEnv()
  let emptyWrites = 0
  const origEmptyWrite = empty.fileSystem.writeAsStringAsync
  empty.fileSystem.writeAsStringAsync = async (uri, content, opts) => {
    if (uri.startsWith(`${docs}tracebuddy-uploads/`)) emptyWrites += 1
    return origEmptyWrite(uri, content, opts)
  }
  await restore(empty, json)
  assert.equal(emptyWrites, 1, 'twin photo reuses the first restored file instead of writing a second copy')

  // 2. When local already has the photo, restore writes ZERO new image files (succeeds even when photo writes fail).
  const local = nativeEnv()
  local.files.set(shellFile('existing'), png)
  await save(local, { ...A, updatedAt: day(4), stickers: [shell(shellFile('existing'))] }, last)
  local.faults.writeFails = (uri) => uri.startsWith(`${docs}tracebuddy-uploads/`)
  const res = await restore(local, json)
  assert.equal(res?.updated, 1, 'reuses local photo for both twin refs without writing any new photo file')

  // 3. Distinct valid PNG photos still write separately.
  const distinct = nativeEnv()
  distinct.files.set(shellFile('one'), pngRed)
  distinct.files.set(shellFile('two'), pngBlue)
  await save(distinct, { ...A, updatedAt: day(5), stickers: [shell(shellFile('one')), { ...shell(shellFile('two')), stickerId: 'shell2' }] }, last)
  const fresh = nativeEnv()
  let distinctWrites = 0
  const origFreshWrite = fresh.fileSystem.writeAsStringAsync
  fresh.fileSystem.writeAsStringAsync = async (uri, content, opts) => {
    if (uri.startsWith(`${docs}tracebuddy-uploads/`)) distinctWrites += 1
    return origFreshWrite(uri, content, opts)
  }
  await restore(fresh, await share(distinct))
  assert.equal(distinctWrites, 2, 'different photos still write separately')

  // 4. PR #234 review finding 4a: a twin whose first write failed readability transiently is NOT reused; the second ref retries its own write.
  {
    const flaky = nativeEnv()
    const writtenUris: string[] = []
    const origWrite = flaky.fileSystem.writeAsStringAsync
    flaky.fileSystem.writeAsStringAsync = async (uri, content, opts) => {
      if (uri.startsWith(`${docs}tracebuddy-uploads/`)) writtenUris.push(uri)
      return origWrite(uri, content, opts)
    }
    // Fail decode on only the first written photo file so twinRestored is { readable: false, lost: false }.
    flaky.faults.decodeFails = (uri) => writtenUris.length > 0 && uri === writtenUris[0]
    await restore(flaky, json)
    assert.equal(writtenUris.length, 2, 'an unreadable twin write is not reused; the second ref retries its own write')
    const saved = (await flaky.library.readDrawing(slotId))!
    assert.equal(saved.stickers[1]?.uri, writtenUris[1], 'second sticker uses the readable retry file')
  }

  // 5. PR #234 review finding 4b: two drawings sharing a twin photo survive deleting one drawing.
  {
    const sharedSource = nativeEnv()
    sharedSource.files.set(shellFile('a'), png)
    sharedSource.files.set(shellFile('b'), png)
    await save(sharedSource, { ...A, updatedAt: day(5), stickers: [shell(shellFile('a'))] }, last)
    await drawAgain(sharedSource)
    const B = fishDrawing('b1', day(10), day(11))
    await save(sharedSource, { ...B, stickers: [shell(shellFile('b'))] }, 1)
    const sharedJson = await share(sharedSource)

    const target = nativeEnv()
    let targetWrites = 0
    const origTargetWrite = target.fileSystem.writeAsStringAsync
    target.fileSystem.writeAsStringAsync = async (uri, content, opts) => {
      if (uri.startsWith(`${docs}tracebuddy-uploads/`)) targetWrites += 1
      return origTargetWrite(uri, content, opts)
    }
    await restore(target, sharedJson)
    assert.equal(targetWrites, 1, 'slot and archive share one restored twin photo file')
    const drawings = await all(target)
    const archiveDrawing = drawings.find(({ sessionId }) => sessionId !== slotId)!
    const slotDrawing = drawings.find(({ sessionId }) => sessionId === slotId)!
    const sharedUri = slotDrawing.stickers[0].uri!
    assert.equal(archiveDrawing.stickers[0].uri, sharedUri, 'both drawings reference the shared photo')

    // Delete the archive (and permanently remove it from Recently Deleted so cleanup runs) and verify the slot's photo still reads.
    assert.equal(await target.library.deleteDrawing(archiveDrawing.sessionId), true)
    const [deletedItem] = (await target.library.readRecentlyDeleted()).items
    assert.equal(await target.library.permanentlyRemoveDeleted({ kind: 'drawing', item: deletedItem }, () => true), 'removed')
    assert.equal(target.files.get(sharedUri), png, 'shared photo stays intact for the surviving drawing after deleting the other')
    const reloaded = relaunch(target)
    assert.equal((await reloaded.library.readDrawing(slotId))?.stickers[0]?.uri, sharedUri)
    assert.equal(reloaded.files.get(sharedUri), png)
  }
})

await test('#167-11: beginClear removes clear.pending on clear-unverified and corrupt-clear-marker', async () => {
  const makeStore = (moveNoOverwrite: () => Promise<void>) => {
    const storeFiles = new Map<string, string>()
    const store = createLibraryReplayStore({
      list: async (subdir) => [...storeFiles.keys()].filter((k) => k.startsWith(`${subdir}/`)).map((k) => k.slice(subdir.length + 1)),
      exists: async (path) => storeFiles.has(path),
      read: async (path) => storeFiles.get(path) ?? null,
      write: async (path, value) => { storeFiles.set(path, value) },
      moveNoOverwrite,
      remove: async (path) => { storeFiles.delete(path) },
    })
    return { store, storeFiles }
  }
  // 1. Silent move failure leaves no visible marker -> clear-unverified, clear.pending cleaned up.
  {
    const { store, storeFiles } = makeStore(async () => undefined)
    await assert.rejects(
      store.beginClear(async () => new Map()),
      (error: unknown) => error instanceof LibraryReplayRepairError && error.reason === 'clear-unverified',
    )
    assert.equal(storeFiles.has('clear.pending'), false, 'clear.pending is cleaned up before throwing clear-unverified')
  }
  // 2. Move publishes damaged bytes while leaving clear.pending behind -> corrupt-clear-marker, clear.pending cleaned up.
  {
    const { store, storeFiles } = makeStore(async () => { storeFiles.set('clear.json', '{corrupt') })
    await assert.rejects(
      store.beginClear(async () => new Map()),
      (error: unknown) => error instanceof LibraryReplayRepairError && error.reason === 'corrupt-clear-marker',
    )
    assert.equal(storeFiles.has('clear.pending'), false, 'clear.pending is cleaned up before throwing corrupt-clear-marker')
  }
})

await test('#167-14/15/16: Delete all checks createdAt before file mark on same-second same-size replacement, and avoids clock-rollback unread-row collisions', async () => {
  const fixedSecond = 1_767_225_600
  setFileTimeSource(() => fixedSecond)
  try {
    // 1. Readable at start (createdAt day(1)), replaced after Delete all stops with a new drawing (createdAt day(2))
    //    having the EXACT same byte length and the EXACT same whole-second modificationTime.
    const env = nativeEnv()
    const oldDrawing = fishDrawing('a1', day(1), day(1))
    const newDrawingSameSize = fishDrawing('b1', day(2), day(2))
    assert.equal(Buffer.byteLength(JSON.stringify(oldDrawing)), Buffer.byteLength(JSON.stringify(newDrawingSameSize)), 'test setup: identical byte sizes')
    await save(env, oldDrawing, 1)

    // Stop Delete all after the marker is published, before the slot file is removed.
    env.faults.removeFails = (uri) => uri.startsWith(recordRoot)
    await assert.rejects(env.native.previousWorkStorage.queueLocalClear(() => env.native.previousWorkStorage.clearAllSessionsInQueue()))
    env.faults.removeFails = undefined

    // Older app replaces the slot with a brand-new drawing of identical byte size at the exact same second.
    const slotFile = recordRoot + drawingRecordFileName(slotId)
    env.files.set(slotFile, JSON.stringify(newDrawingSameSize))
    assert.equal(Buffer.byteLength(env.files.get(slotFile)!), Buffer.byteLength(JSON.stringify(oldDrawing)))

    // Resuming Delete all must check createdAt first and KEEP the new drawing!
    const reopened = relaunch(env)
    assert.equal(marks(await reopened.library.readDrawing(slotId)), 'b1', 'same-size same-second replacement with new createdAt is kept')

    // 2. Contrast: a drawing that was UNREADABLE when Delete all started (only its file mark was recorded)
    //    and later becomes readable with the same file mark IS still removed.
    const envUnread = nativeEnv()
    await save(envUnread, oldDrawing, 1)
    let readFailed = true
    envUnread.faults.readFails = (uri) => readFailed && uri === slotFile
    envUnread.faults.removeFails = (uri) => uri.startsWith(recordRoot)
    await assert.rejects(envUnread.native.previousWorkStorage.queueLocalClear(() => envUnread.native.previousWorkStorage.clearAllSessionsInQueue()))
    readFailed = false
    envUnread.faults.readFails = undefined
    envUnread.faults.removeFails = undefined
    const reopenedUnread = relaunch(envUnread)
    assert.equal(await reopenedUnread.library.readDrawing(slotId), null, 'unreadable-at-start copy matched by file mark is still removed once readable')

    // 3. Unread AsyncStorage row marks generated across a restart + clock rollback (where clearsConfirmed resets) never repeat.
    const rowKey = previousWorkSessionKey('row-only')
    const realNow = Date.now
    Date.now = () => 1_700_000_000_000
    const marksSeen: string[] = []
    try {
      const req = createRequire(import.meta.url)
      const prevPath = req.resolve('../mobile/src/data/previousWork.ts')
      for (let launch = 0; launch < 2; launch += 1) {
        delete req.cache[prevPath]
        const freshPrev = req(prevPath) as typeof import('../mobile/src/data/previousWork')
        const kv = new Map<string, string>([[rowKey, '{bad']])
        const storeFiles = new Map<string, string>()
        const replayStore = createLibraryReplayStore({
          list: async (subdir) => [...storeFiles.keys()].filter((k) => k.startsWith(`${subdir}/`)).map((k) => k.slice(subdir.length + 1)),
          exists: async (path) => storeFiles.has(path),
          read: async (path) => storeFiles.get(path) ?? null,
          write: async (path, value) => { storeFiles.set(path, value) },
          moveNoOverwrite: async (from, to) => { storeFiles.set(to, storeFiles.get(from)!); storeFiles.delete(from) },
          remove: async (path) => { storeFiles.delete(path) },
        })
        const storage = freshPrev.createPreviousWorkStorage({
          getAllKeys: async () => [...kv.keys()],
          getItem: async (key) => { if (key === rowKey) throw new Error('EIO'); return kv.get(key) ?? null },
          setItem: async (key, value) => { kv.set(key, value) },
          removeItem: async (key) => { if (key === rowKey) throw new Error('stop after marker'); kv.delete(key) },
        }, undefined, replayStore)
        await assert.rejects(storage.queueLocalClear(() => storage.clearAllSessionsInQueue()))
        const marker = JSON.parse(storeFiles.get('clear.json')!)
        const entry = (marker.drawings as [string, string[]][]).find(([id]) => id === 'row-only')
        assert.ok(entry?.[1]?.[0]?.startsWith('unread row '))
        marksSeen.push(entry[1][0])
      }
    } finally {
      Date.now = realNow
    }
    assert.notEqual(marksSeen[0], marksSeen[1], 'unread row marks never repeat after a restart and clock rollback')
  } finally {
    setFileTimeSource(undefined)
  }
})

await test('C1-4: two Draw agains that started at the same moment are never one attempt, even when the page here is blank', async () => {
  for (const [label, theirs] of [['a drawing there', 'b1'], ['a blank page there too', '']]) {
    const [first, second] = await pair()
    await drawAgain(first)
    await drawAgain(second)
    await save(second, fishDrawing(theirs, day(10), day(12)), 2)
    await save(first, fishDrawing('', day(10), day(11)), 1)
    assert.notEqual(recordOf(first)?.active?.id, recordOf(second)?.active?.id)
    const json = await share(second)
    if (theirs) {
      await assertLeftAlone(first, json, label)
      continue
    }
    // A blank page there has nothing to leave out, so nothing is reported. The step here still stays its own.
    const before = await state(first)
    assert.equal((await restore(first, json))?.conflicts, 0, label)
    assert.equal(await state(first), before, label)
    await assertFish(first, { open: '', step: 1, archives: ['a1 a2'] }, label)
  }
})

if (failed.length) {
  console.error(failed.join('\n\n'))
  console.error(`${failed.length} failed, ${passed.length} passed`)
  process.exit(1)
}
console.log(`Lesson attempts: ${passed.length} cases passed`)
for (const name of passed) console.log(`- ${name}`)
