// Two devices that each have a lesson, and backups going both ways (#92). Draw again stays active, every other picture is
// kept once, the step always belongs to the drawing that is open, and what can't be told apart leaves this device alone.
// The real lessonStorage.ts, drawingBackup.ts, drawingLibrary.ts and nativeStorage.ts run over in-memory fakes; a
// relaunch is a fresh set of modules on the same device. Synthetic data only. No device render.
import assert from 'node:assert/strict'
import { drawingLessonById } from '../shared/lessons/drawingLessons'
import type { DrawingLesson } from '../shared/lessons/drawingLessons'
import type { PracticeStroke, SavedPracticeSession } from '../mobile/practiceStorageModel'
import { DrawingRestoreWriteError } from '../mobile/src/data/drawingBackupModel'
import { drawingRestoreText } from '../mobile/src/data/drawingRestoreText'
import { libraryRecoveryText } from '../mobile/src/data/libraryRecoveryText'
import { drawingRecordFileName } from '../mobile/src/data/drawingRecords'
import { newDrawing } from '../mobile/src/data/drawingSession'
import { parseLessonProgress } from '../mobile/src/data/lessonAttempts'
import type { BackupLessonAttempt } from '../mobile/src/data/lessonAttempts'
import { openDrawingLease, previousWorkSessionKey } from '../mobile/src/data/previousWork'
import { learningProgressKey } from '../mobile/src/data/storageKeys'
import { isEmptyLessonAttempt, lessonArchiveId, lessonResume, lessonSessionId } from '../mobile/src/features/learn/lessonPractice'
import { png } from './image-fixtures'
import { docs, nativeEnv, recordRoot, replayRoot, withinTurns } from './native-storage-fakes'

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
const copyOf = (env: Env) => nativeEnv({ kv: new Map(env.kv), files: new Map(env.files) })
const all = (env: Env) => env.native.previousWorkStorage.loadPreviousWorkSessions()
const progressOf = (env: Env) => parseLessonProgress(env.kv.get(learningProgressKey) ?? null)
const recordOf = (env: Env) => progressOf(env).lessonAttempts?.byLessonId[fish.id]
/** As the lesson player saves: the drawing through its lease, then the step that goes with it. */
async function save(env: Env, drawing: SavedPracticeSession, step: number) {
  const lease = openDrawingLease(slotId, await env.library.readDrawing(slotId))
  assert.equal(await env.library.saveDrawing(drawing, lease), 'saved')
  assert.equal(await env.lessons.saveLessonProgress(fish, step, drawing.lessonFinished === true, lease, () => true), 'current')
}
const finished = (strokes: string, created: string, updated: string) => fishDrawing(strokes, created, updated, { lessonFinished: true, finishedAt: updated })
async function drawAgain(env: Env) {
  const lease = openDrawingLease(slotId, await env.library.readDrawing(slotId))
  return env.lessons.restartSavedLesson(fish, lease, () => true)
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
async function opened(env: Env) {
  const { drawing, progress } = await withinTurns(relaunch(env).lessons.readLessonAttempt(fish), 'open the lesson')
  return { marks: marks(drawing), ...lessonResume(progress, fish, drawing) }
}
/** My drawings without the active lesson drawing. */
const archived = async (env: Env) => (await all(env)).filter(({ sessionId }) => sessionId !== slotId).map(marks).sort()
async function assertFish(env: Env, expected: { open: string | null; step: number; finished?: boolean; archives: string[] }, label: string) {
  assert.deepEqual(await opened(env), { marks: expected.open, step: expected.step, finished: expected.finished ?? false }, `${label}: the lesson`)
  assert.deepEqual(await archived(env), expected.archives, `${label}: every other picture, once`)
  assert.equal((await relaunch(env).galleryDrawings()).some(isEmptyLessonAttempt), false, `${label}: no empty tile`)
  assert.equal(progressOf(env).stepByLessonId[butterfly] ?? 3, 3, `${label}: another lesson keeps its step`)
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
  await assertFish(second, { open: 'a1 a2', step: last, finished: true, archives: [] }, 'the copy')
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
  await assertFish(one, { open: 'a1 a2', step: 1, archives: [] }, 'the older version does not move the step')
  await restore(older, await share(one))
  await assertFish(older, { open: 'a1 a2', step: 1, archives: [] }, 'the newer version brings its own step')
})

await test('the same drawing and step survive Delete here and a restore', async () => {
  const [first] = await pair()
  await drawAgain(first)
  await save(first, fishDrawing('b1 b2', day(10), day(11)), 1)
  const json = await share(first)
  assert.equal(await first.library.deleteDrawing(slotId), true)
  await assertFish(first, { open: null, step: 0, archives: ['a1 a2'] }, 'deleted')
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
  assert.equal((await restore(second, fromFirst))?.unchanged, 1)
  assert.equal((await restore(first, fromSecond))?.updated, 1)
  for (const device of [first, second]) await assertFish(device, { open: 'right only', step: last, finished: true, archives: [] }, 'one lesson')
  // A real second attempt after that is still a second attempt.
  await drawAgain(second)
  await save(second, fishDrawing('b1', day(22), day(23)), 1)
  await restore(first, await share(second))
  await assertFish(first, { open: 'b1', step: 1, archives: ['right only'] }, 'B')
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
    assert.match(message, /Left out \d lesson drawings? because we couldn’t tell how (it matches|they match) the lesson here\. Your lesson here hasn’t changed\./)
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
  await env.native.previousWorkStorage.loadPreviousWorkSessions()
  assert.equal((await opened(env)).marks, 'a1 a2 rolled-back')
  assert.equal((await opened(env)).step, last)
  assert.ok([...env.files.keys()].some((uri) => uri.includes('/repair/lesson-restore-')), 'the backup\'s drawing is set aside, not dropped')
  await restore(env, await share(first))
  assert.equal((await opened(env)).marks, 'b1', 'restoring again still works')
  assert.deepEqual((await archived(env)).filter((value) => value?.includes('rolled-back')), ['a1 a2 rolled-back'])
})

// --- This device ------------------------------------------------------------------------------------------------------------------
await test('Draw again stopped at any write, then backed up: the other device gets one attempt', async () => {
  for (let stopAt = 1; ; stopAt += 1) {
    const [first, second] = await pair()
    const writes = stops(first, stopAt)
    await drawAgain(first).catch(() => undefined)
    if (writes() < stopAt) { assert.ok(stopAt > 4); break }
    const env = relaunch(first)
    const json = await share(env)
    await restore(second, json)
    const here = await opened(env)
    assert.ok(here.marks === null ? here.step === 0 : here.finished, `stop ${stopAt}`)
    await assertFish(second, { open: here.marks, step: here.step, finished: here.finished, archives: here.marks === null ? ['a1 a2'] : [] }, `stop ${stopAt}`)
    const started = here.marks === null ? undefined : recordOf(env)?.active.id
    if (here.marks !== null) await drawAgain(env)
    if (started) assert.equal(recordOf(env)?.active.id, started, `stop ${stopAt}: trying again goes on with the same new attempt`)
    assert.equal(recordOf(env)?.ended.length, 1, `stop ${stopAt}: one restart, however many tries`)
    await assertFish(env, { open: null, step: 0, archives: ['a1 a2'] }, `stop ${stopAt}, tried again`)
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
  await restore(second, await share(first))
  assert.equal(second.files.get(file), '{torn')
  await restore(second, backup)
  assert.deepEqual((await opened(second)).marks, 'a1 a2')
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

if (failed.length) {
  console.error(failed.join('\n\n'))
  console.error(`${failed.length} failed, ${passed.length} passed`)
  process.exit(1)
}
console.log(`Lesson attempts: ${passed.length} cases passed`)
for (const name of passed) console.log(`- ${name}`)
