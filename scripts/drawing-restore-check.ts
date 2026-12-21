// Restoring a backup over work already on this device (#91), through the real drawingBackup.ts and nativeStorage.ts over
// in-memory fakes. Colliding legacy IDs keep both drawings, a missing or damaged photo never replaces a readable drawing,
// and repeated or interrupted restores never duplicate or erase anything. Synthetic data only.
import assert from 'node:assert/strict'
import type { PracticeStroke, SavedPracticeSession } from '../mobile/practiceStorageModel'
import { undatedDrawingTime } from '../mobile/practiceStorageModel'
import { DrawingBackupError, DrawingRestoreWriteError, parseDrawingBackup } from '../mobile/src/data/drawingBackupModel'
import { lessonArchiveId } from '../mobile/src/features/learn/lessonPractice'
import { drawingRecordFileName } from '../mobile/src/data/drawingRecords'
import { newDrawing } from '../mobile/src/data/drawingSession'
import { historicalLegacyPracticeSessionId } from '../mobile/src/data/legacyPractice'
import { drawingRestoreDetails, drawingRestoreText } from '../mobile/src/data/drawingRestoreText'
import { isCompleteImage, isCompleteImageFile } from '../mobile/src/data/imageCompleteness'
import { normalizePreviousWorkSession } from '../mobile/src/data/previousWork'
import { artFavoritesKey, learningProgressKey, legacyPracticeAutosavePrefix, whoIsDrawingKey } from '../mobile/src/data/storageKeys'
import { gif, heic, jpeg, jpegWithPreview, png, pngRed, webp } from './image-fixtures'
import { backupJson, docs, nativeEnv, recordRoot, withinTurns } from './native-storage-fakes'
import { loadHookModule } from './paper-hook-harness'
import * as drawingBackupModelModule from '../mobile/src/data/drawingBackupModel'
import * as drawingRestoreTextModule from '../mobile/src/data/drawingRestoreText'
import * as libraryReplayModule from '../mobile/src/data/libraryReplay'
import * as libraryRecoveryTextModule from '../mobile/src/data/libraryRecoveryText'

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
const ink = (path: string): PracticeStroke => ({ path, color: '#18243A', width: 4, opacity: 1, mode: 'draw' })
const june = (day: number) => `2026-06-0${day}T00:00:00.000Z`
function drawing(sessionId: string, name: string, path: string, day: number): SavedPracticeSession {
  return {
    ...newDrawing({ kind: 'drawing', drawingId: name.toLowerCase(), drawingName: name, drawingTheme: 'Animals' }),
    sessionId, createdAt: june(day), updatedAt: june(day), strokes: [ink(path)],
  }
}
const historicalId = (suffix: string) => historicalLegacyPracticeSessionId(legacyPracticeAutosavePrefix + suffix)!
const put = async (env: Env, session: SavedPracticeSession) =>
  assert.equal(await env.native.previousWorkStorage.savePreviousWorkSession(session, () => true), true)
const list = (env: Env) => env.native.previousWorkStorage.loadPreviousWorkSessions()
const read = (env: Env, id: string) => env.native.previousWorkStorage.readPreviousWorkSession(id)
const restore = (env: Env, json: string) => withinTurns(env.backupModule(json).pickAndRestoreDrawingBackup(), 'restore')
const names = async (env: Env) => (await list(env)).map(({ source }) => source.drawingName).sort()
const inkOf = async (env: Env, name: string) =>
  (await list(env)).filter(({ source }) => source.drawingName === name).map(({ strokes }) => strokes.map(({ path }) => path))

const collisions: [string, string, string][] = [
  ['truncated', historicalId('x'.repeat(150) + 'Butterfly'), historicalId('x'.repeat(150) + 'Fish')],
  // Uppercase IDs are too long for a record file, so these rows stay in AsyncStorage.
  ['truncated uppercase', historicalId('X'.repeat(150) + 'Butterfly'), historicalId('X'.repeat(150) + 'Fish')],
  ['sanitized', historicalId('my drawing/1'), historicalId('my_drawing_1')],
]
for (const [kind, butterflyId, fishId] of collisions) {
  assert.equal(butterflyId, fishId, 'The two rows share one historical ID')
  const butterfly = drawing(butterflyId, 'Butterfly', 'M 1 1 L 2 2', 1)
  const fish = drawing(fishId, 'Fish', 'M 5 5 L 9 9', 2)

  for (const [order, local, incoming] of [['newer', butterfly, fish], ['older', fish, butterfly]] as const) {
    await test(`${kind} ID: restoring ${order} work keeps both drawings through repeated imports`, async () => {
      const env = nativeEnv()
      await put(env, local)
      const json = await backupJson({ drawings: [incoming] })
      assert.equal((await restore(env, json))?.added, 1)
      assert.deepEqual(await names(env), ['Butterfly', 'Fish'])
      assert.equal(JSON.stringify((await read(env, local.sessionId))?.strokes), JSON.stringify(normalizePreviousWorkSession(local)?.strokes), 'The local drawing is untouched')
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const again = await restore(env, json)
        assert.deepEqual([again?.added, again?.updated, again?.unchanged], [0, 0, 1])
        assert.deepEqual(await names(env), ['Butterfly', 'Fish'])
      }
      assert.deepEqual(await inkOf(env, 'Fish'), [['M 5 5 L 9 9']])
      assert.deepEqual(await inkOf(env, 'Butterfly'), [['M 1 1 L 2 2']])
    })
  }

  await test(`${kind} ID: a newer version of the second drawing updates its own copy, and deleting the first adds none`, async () => {
    const env = nativeEnv()
    await put(env, butterfly)
    await restore(env, await backupJson({ drawings: [fish] }))
    const edited = { ...fish, updatedAt: june(4), strokes: [...fish.strokes, ink('M 7 7 L 8 8')] }
    const updated = await restore(env, await backupJson({ drawings: [edited] }))
    assert.deepEqual([updated?.added, updated?.updated], [0, 1])
    assert.deepEqual(await inkOf(env, 'Fish'), [['M 5 5 L 9 9', 'M 7 7 L 8 8']])
    const store = env.native.previousWorkStorage
    await store.queuePreviousWorkWrite(() => store.deleteSessionInQueue(butterflyId))
    assert.equal((await restore(env, await backupJson({ drawings: [edited] })))?.unchanged, 1)
    assert.deepEqual(await names(env), ['Fish'], 'The free ID is not a second home for the same drawing')
  })

  await test(`${kind} ID: an interrupted restore finishes on retry with every drawing once`, async () => {
    const env = nativeEnv()
    await put(env, butterfly)
    const others = [drawing('work-a', 'Owl', 'M 3 3 L 4 4', 1), drawing('work-b', 'Crab', 'M 6 6 L 7 7', 1)]
    const json = await backupJson({ drawings: [others[0], fish, others[1]] })
    // A full disk stops every record after the first one, whichever storage the second drawing uses.
    let records = 0
    const full = (target: string) => target.includes('tracebuddy-drawings-v1') && target.endsWith('.pending') && ++records > 1
    env.faults.writeFails = full
    const error = await restore(env, json).then(() => null, (cause: unknown) => cause)
    assert.ok(error instanceof DrawingRestoreWriteError)
    assert.equal(error.result.added + error.result.unfinished, 3, 'The report accounts for every drawing')
    assert.deepEqual(await inkOf(env, 'Butterfly'), [['M 1 1 L 2 2']])
    env.faults.writeFails = undefined
    await restore(env, json)
    await restore(env, json)
    assert.deepEqual(await names(env), ['Butterfly', 'Crab', 'Fish', 'Owl'])
  })

  await test(`${kind} ID: two devices that swap backups each keep one of each drawing`, async () => {
    const [first, second] = [nativeEnv(), nativeEnv()]
    await put(first, butterfly)
    await put(second, fish)
    await restore(first, await backupJson({ drawings: [fish] }))
    await restore(second, await backupJson({ drawings: await list(first) }))
    assert.deepEqual(await names(second), ['Butterfly', 'Fish'])
    await restore(first, await backupJson({ drawings: await list(second) }))
    assert.deepEqual(await names(first), ['Butterfly', 'Fish'])
  })
}

await test('the same picture drawn separately on two devices keeps both', async () => {
  const env = nativeEnv()
  const id = historicalId('butterfly')
  await put(env, drawing(id, 'Butterfly', 'M 1 1 L 2 2', 1))
  await restore(env, await backupJson({ drawings: [drawing(id, 'Butterfly', 'M 5 5 L 9 9', 2)] }))
  assert.deepEqual((await inkOf(env, 'Butterfly')).map(([path]) => path).sort(), ['M 1 1 L 2 2', 'M 5 5 L 9 9'])
})

await test('an undated legacy drawing continued after a backup is still the same drawing', async () => {
  const env = nativeEnv()
  const older = { ...drawing(historicalId('uploaded_1'), 'My photo', 'M 1 1 L 2 2', 1), createdAt: undatedDrawingTime, updatedAt: undatedDrawingTime }
  await put(env, { ...older, updatedAt: june(3), strokes: [...older.strokes, ink('M 3 3 L 4 4')] })
  const json = await backupJson({ drawings: [older] })
  for (let attempt = 0; attempt < 2; attempt += 1) assert.equal((await restore(env, json))?.unchanged, 1)
  assert.deepEqual(await inkOf(env, 'My photo'), [['M 1 1 L 2 2', 'M 3 3 L 4 4']])
})

const undated = (name: string, path?: string): SavedPracticeSession => ({
  ...drawing(historicalId('my drawing/1'), name, path ?? '', 1), createdAt: undatedDrawingTime, updatedAt: undatedDrawingTime, strokes: path ? [ink(path)] : [],
})

await test('an undated drawing without ink is restored once however often, and one with other stickers is kept too', async () => {
  const sticker = { kind: 'shape' as const, stickerId: 'star', label: 'Star', svg: '<svg></svg>', x: 1, y: 1, width: 80, height: 80, rotation: 0, opacity: 1 }
  const photo = { kind: 'image' as const, stickerId: 'photo', label: 'Photo', uri: `${docs}tracebuddy-uploads/sticker.png`, x: 1, y: 1, width: 80, height: 80, rotation: 0, opacity: 1 }
  for (const stickers of [[], [sticker], [photo]]) {
    const env = nativeEnv()
    const json = await backupJson({ drawings: [{ ...undated('Owl'), stickers }] }, async () => ({ extension: 'png', base64: png }))
    assert.equal((await restore(env, json))?.added, 1)
    for (let attempt = 0; attempt < 4; attempt += 1) assert.equal((await restore(env, json))?.unchanged, 1)
    assert.deepEqual(await names(env), ['Owl'])
  }
  const env = nativeEnv()
  await put(env, { ...undated('Owl'), stickers: [sticker] })
  const json = await backupJson({ drawings: [{ ...undated('Owl'), stickers: [{ ...sticker, x: 500 }] }] })
  for (let attempt = 0; attempt < 3; attempt += 1) await restore(env, json)
  assert.deepEqual((await list(env)).map(({ stickers }) => stickers[0].x).sort(), [1, 500])
})

await test('three devices that swap backups keep one of each drawing', async () => {
  // Undated drawings of one picture at one ID share a copy name, so only the number after it tells them apart.
  const paths = ['M 1 1 L 2 2', 'M 5 5 L 9 9', 'M 3 3 L 4 4']
  const devices = paths.map(() => nativeEnv())
  for (const [i, path] of paths.entries()) await put(devices[i], undated('Owl', path))
  for (let round = 0; round < 2; round += 1) {
    for (const from of [0, 1, 2]) for (const to of [0, 1, 2]) {
      if (from !== to) await restore(devices[to], await backupJson({ drawings: await list(devices[from]) }))
    }
  }
  for (const device of devices) assert.deepEqual((await inkOf(device, 'Owl')).map(([path]) => path).sort(), [...paths].sort())
})

await test('a copy numbered on one device is the same drawing without the number on another', async () => {
  const [origin, later] = [nativeEnv(), nativeEnv()]
  for (const path of ['M 1 1 L 2 2', 'M 5 5 L 9 9', 'M 3 3 L 4 4']) await restore(origin, await backupJson({ drawings: [undated('Owl', path)] }))
  const copies = (await list(origin)).filter(({ sessionId }) => sessionId.startsWith('restore-copy-'))
  // A copy ID is `restore-copy-` and 16 hex characters, then `-` and a suffix when that place was taken.
  const familyLength = 'restore-copy-'.length + 16
  const numbered = copies.find(({ sessionId }) => sessionId.length > familyLength)!
  const plain = { ...numbered, sessionId: numbered.sessionId.slice(0, familyLength) }
  for (const copy of [numbered, plain, numbered]) await restore(later, await backupJson({ drawings: [copy] }))
  assert.equal((await list(later)).length, 1)
})

await test('a copy listed after its own drawing in one backup adds nothing', async () => {
  const other = nativeEnv()
  const owl = undated('Owl', 'M 3 3 L 4 4')
  await put(other, undated('Fish', 'M 1 1 L 2 2'))
  await restore(other, await backupJson({ drawings: [owl, drawing(historicalId('crab_1'), 'Crab', 'M 6 6 L 7 7', 1)] }))
  await restore(other, await backupJson({ drawings: [drawing(historicalId('crab_1'), 'Crab', 'M 8 8 L 9 9', 2)] }))
  const copy = (name: string) => list(other).then((all) => all.find(({ sessionId, source }) => source.drawingName === name && sessionId.startsWith('restore-copy-'))!)
  const env = nativeEnv()
  // The first copy makes the restore look up which drawings are here, before the Owl is.
  const result = await restore(env, await backupJson({ drawings: [await copy('Crab'), owl, await copy('Owl')] }))
  assert.deepEqual([result?.added, result?.unchanged], [2, 1])
  assert.deepEqual(await names(env), ['Crab', 'Owl'])
})

await test('an unreadable record at a shared ID is left for recovery, and one at its own ID is repaired', async () => {
  const env = nativeEnv()
  const shared = historicalId('x'.repeat(150) + 'Fish')
  const own = historicalId('owl')
  for (const id of [shared, own]) env.files.set(recordRoot + drawingRecordFileName(id), '{torn')
  const json = await backupJson({ drawings: [drawing(shared, 'Fish', 'M 5 5 L 9 9', 2), drawing(own, 'Owl', 'M 3 3 L 4 4', 1)] })
  assert.equal((await restore(env, json))?.added, 2)
  assert.equal((await restore(env, json))?.unchanged, 2)
  assert.equal(env.files.get(recordRoot + drawingRecordFileName(shared)), '{torn', 'It may be another drawing')
  assert.equal((await read(env, own))?.source.drawingName, 'Owl')
})

// Copies whose numbers have gaps, unreadable records and deleted owners.
const owls = ['M 1 1 L 2 2', 'M 5 5 L 9 9', 'M 3 3 L 4 4', 'M 6 6 L 7 7']
const owlBackups = Promise.all(owls.map((path) => backupJson({ drawings: [undated('Owl', path)] })))
const inkPaths = async (env: Env) => (await inkOf(env, 'Owl')).map(([path]) => path).sort()
const idOf = async (env: Env, path: string) => (await list(env)).find(({ strokes }) => strokes[0]?.path === path)!.sessionId
const remove = async (env: Env, id: string) => {
  const store = env.native.previousWorkStorage
  await store.queuePreviousWorkWrite(() => store.deleteSessionInQueue(id))
  // A deleted copy's suffix is never handed out again (time plus randomness), so no wait is needed.
}

await test('a deleted copy leaves a gap that hides no other copy', async () => {
  const env = nativeEnv()
  for (const json of await owlBackups) await restore(env, json)
  assert.equal((await list(env)).length, 4)
  await remove(env, await idOf(env, owls[1]))
  for (const i of [2, 3, 2, 3]) assert.deepEqual([(await restore(env, (await owlBackups)[i]))?.unchanged, (await list(env)).length], [1, 3])
  assert.deepEqual(await inkPaths(env), [owls[0], owls[2], owls[3]].sort())
})

await test('an unreadable copy is never written over, and hides no other copy', async () => {
  const env = nativeEnv()
  const backups = await owlBackups
  for (const json of backups.slice(0, 3)) await restore(env, json)
  const tornFile = recordRoot + drawingRecordFileName(await idOf(env, owls[1]))
  const original = env.files.get(tornFile)!
  env.files.set(tornFile, '{torn')
  assert.equal((await restore(env, backups[2]))?.unchanged, 1, 'The copy after the unreadable one is found')
  assert.equal((await restore(env, backups[1]))?.added, 1)
  assert.equal((await restore(env, backups[3]))?.added, 1)
  for (const json of backups) assert.equal((await restore(env, json))?.unchanged, 1)
  assert.equal(env.files.get(tornFile), '{torn')
  // The gallery can't list while a record is torn, so put the original back. Both versions of that drawing are there.
  env.files.set(tornFile, original)
  assert.deepEqual(await inkPaths(env), [...owls, owls[1]].sort())
})

await test('a backup’s own copy ID is not written over when the record there is unreadable', async () => {
  const [other, env] = [nativeEnv(), nativeEnv()]
  for (const json of (await owlBackups).slice(0, 2)) await restore(other, json)
  const copy = (await list(other)).find(({ sessionId }) => sessionId.startsWith('restore-copy-'))!
  const tornFile = recordRoot + drawingRecordFileName(copy.sessionId)
  env.files.set(tornFile, '{torn')
  const json = await backupJson({ drawings: [copy] })
  assert.deepEqual([(await restore(env, json))?.added, (await restore(env, json))?.unchanged], [1, 1])
  assert.equal(env.files.get(tornFile), '{torn')
})

await test('a stopped or backward clock never hands a deleted copy’s ID to a different drawing', async () => {
  // Two devices can restore in the same millisecond, and a clock can move back to the moment a copy was made.
  const realNow = Date.now
  Date.now = () => 1_800_000_000_000
  try {
    const env = nativeEnv()
    const backups = await owlBackups
    for (const json of backups.slice(0, 3)) await restore(env, json)
    const deletedId = await idOf(env, owls[2])
    assert.ok(deletedId.startsWith('restore-copy-'))
    const store = env.native.previousWorkStorage
    await store.queuePreviousWorkWrite(() => store.deleteSessionInQueue(deletedId))
    assert.equal((await restore(env, backups[3]))?.added, 1)
    assert.notEqual(await idOf(env, owls[3]), deletedId, 'the new copy has an ID no drawing had before')
  } finally {
    Date.now = realNow
  }
})

await test('a deleted copy’s ID never goes to a different drawing, whichever copy it was', async () => {
  // An older app restores by ID alone, so a backup of the deleted one could replace whatever has its ID.
  for (const deleted of [1, 2]) {
    const env = nativeEnv()
    const backups = await owlBackups
    for (const json of backups.slice(0, 3)) await restore(env, json)
    const id = await idOf(env, owls[deleted])
    await remove(env, id)
    assert.equal((await restore(env, backups[3]))?.added, 1)
    assert.notEqual(await idOf(env, owls[3]), id)
    assert.equal(await read(env, id), null)
  }
})

// Photos.
const damaged = Buffer.from('not a picture at all').toString('base64')
const uploads = `${docs}tracebuddy-uploads/`
function photoDrawing(day: number, path: string, uri = `${uploads}local.png`): SavedPracticeSession {
  return {
    ...drawing('work-photo', 'My photo', path, 1), updatedAt: june(day),
    source: { kind: 'upload', drawingId: 'my-photo', drawingName: 'My photo', drawingTheme: 'Local image', uploadedImage: { uri, name: 'My photo', width: 80, height: 80 } },
  }
}
const photoBackup = (session: SavedPracticeSession, base64: string | null) =>
  backupJson({ drawings: [session] }, async () => ({ extension: 'png', base64 }))
const photoOf = async (env: Env) => {
  const saved = await read(env, 'work-photo')
  return { ink: saved?.strokes.map(({ path }) => path), bytes: env.files.get(saved?.source.uploadedImage?.uri ?? '') }
}

// Cut on a 4-character boundary after the header, so the text is valid base64 and the size can still be read.
const cutOff = png.slice(0, 64)
for (const [label, base64] of [['missing', null], ['damaged', damaged], ['cut-off', cutOff], ['cut-off JPEG', jpegWithPreview.slice(0, -40)]] as const) {
  await test(`a newer backup with a ${label} photo keeps the readable drawing, reports the skip, and a corrected one replaces it`, async () => {
    const env = nativeEnv()
    env.files.set(`${uploads}local.png`, png)
    await put(env, photoDrawing(1, 'M 1 1 L 2 2'))
    const newer = photoDrawing(3, 'M 5 5 L 9 9')
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const result = await restore(env, await photoBackup(newer, base64))
      assert.deepEqual([result?.updated, result?.skipped, result?.missingPhotos, result?.incomplete], [0, 1, 1, 0])
      assert.deepEqual(await photoOf(env), { ink: ['M 1 1 L 2 2'], bytes: png })
    }
    assert.equal((await restore(env, await photoBackup(newer, png)))?.updated, 1)
    assert.deepEqual(await photoOf(env), { ink: ['M 5 5 L 9 9'], bytes: png })
  })

  await test(`with nothing here, a ${label} photo still brings the marks back, and a same-time retry repairs it`, async () => {
    const env = nativeEnv()
    const saved = photoDrawing(3, 'M 5 5 L 9 9')
    const first = await restore(env, await photoBackup(saved, base64))
    assert.deepEqual([first?.added, first?.incomplete, first?.missingPhotos], [1, 1, 1])
    assert.deepEqual((await photoOf(env)).ink, ['M 5 5 L 9 9'])
    const again = await restore(env, await photoBackup(saved, base64))
    assert.deepEqual([again?.added, again?.unchanged, again?.incomplete, again?.missingPhotos], [0, 1, 1, 1])
    const repaired = await restore(env, await photoBackup(saved, png))
    assert.deepEqual([repaired?.updated, repaired?.incomplete, repaired?.missingPhotos], [1, 0, 0])
    assert.deepEqual(await photoOf(env), { ink: ['M 5 5 L 9 9'], bytes: png })
    assert.equal((await restore(env, await photoBackup(saved, png)))?.unchanged, 1)
  })
}

await test('an older complete backup fills in a missing photo and keeps newer marks', async () => {
  const env = nativeEnv()
  await put(env, photoDrawing(5, 'M 5 5 L 9 9', `${uploads}gone.png`))
  const result = await restore(env, await photoBackup(photoDrawing(2, 'M 1 1 L 2 2'), png))
  assert.equal(result?.updated, 1)
  assert.deepEqual(await photoOf(env), { ink: ['M 5 5 L 9 9'], bytes: png })
  assert.equal((await read(env, 'work-photo'))?.updatedAt, june(5))
})

await test('when neither copy has the photo, newer marks win and stay reported as incomplete', async () => {
  const env = nativeEnv()
  await put(env, photoDrawing(1, 'M 1 1 L 2 2', `${uploads}gone.png`))
  const result = await restore(env, await photoBackup(photoDrawing(3, 'M 5 5 L 9 9'), null))
  assert.deepEqual([result?.updated, result?.skipped, result?.incomplete], [1, 0, 1])
  assert.deepEqual((await photoOf(env)).ink, ['M 5 5 L 9 9'])
})

await test('a newer ink-only record never replaces a kept paper photo', async () => {
  const env = nativeEnv()
  const uri = `${docs}tracebuddy-keepsakes/paper.png`
  env.files.set(uri, png)
  const local = { ...drawing('work-paper', 'Owl', 'M 1 1 L 2 2', 1), strokes: [], paperPhoto: { uri } }
  await put(env, local)
  assert.equal((await restore(env, await backupJson({ drawings: [drawing('work-paper', 'Owl', 'M 5 5 L 9 9', 3)] })))?.skipped, 1)
  assert.equal((await read(env, 'work-paper'))?.paperPhoto?.uri, uri)
})

await test('a photo cut off anywhere is never whole, in every format the photo picker gives', async () => {
  for (const [format, whole] of Object.entries({ png, jpeg, jpegWithPreview, gif, heic, webp })) {
    assert.equal(isCompleteImage(whole), true, format)
    const bytes = Buffer.from(whole, 'base64')
    for (let size = 0; size < bytes.length; size += 1) {
      assert.equal(isCompleteImage(bytes.subarray(0, size).toString('base64')), false, `${format} cut to ${size} of ${bytes.length} bytes`)
    }
    // Phones add their own data after the picture.
    if (/^(png|jpeg)/.test(format)) assert.equal(isCompleteImage(Buffer.concat([bytes, Buffer.from('phone data')]).toString('base64')), true, format)
  }
})

const undatedPhoto = (uri: string): SavedPracticeSession => ({
  ...undated('My photo'),
  source: { kind: 'upload', drawingId: 'my-photo', drawingName: 'My photo', drawingTheme: 'Local image', uploadedImage: { uri, name: 'My photo', width: 80, height: 80 } },
})

await test('undated drawings without ink that look different in any way are both kept, once each', async () => {
  const sticker = { kind: 'shape' as const, stickerId: 'star', label: 'Star', svg: '<svg></svg>', x: 1, y: 1, width: 80, height: 80, rotation: 0, opacity: 1 }
  const owl = undated('Owl')
  const svg = (path: string) => `<svg viewBox="0 0 9 9"><path d="${path}"/></svg>`
  const base = { ...owl, stickers: [sticker], source: { ...owl.source, drawingSvg: svg('M 0 0 L 1 1') } }
  const variants: Record<string, SavedPracticeSession> = {
    stamp: { ...base, stamp: 'star' as const },
    finishedAt: { ...base, finishedAt: june(2) },
    lessonFinished: { ...base, lessonFinished: true },
    title: { ...base, title: 'My owl' },
    drawingSvg: { ...base, source: { ...base.source, drawingSvg: svg('M 5 5 L 8 8') } },
    stickers: { ...base, stickers: [sticker, { ...sticker, x: 300 }] },
    guideOpacity: { ...base, guideOpacity: 0.5 },
    paperPhoto: { ...base, paperPhoto: { uri: `${docs}tracebuddy-keepsakes/paper.png` } },
  }
  for (const [field, variant] of Object.entries(variants)) {
    assert.notDeepEqual(normalizePreviousWorkSession(variant), normalizePreviousWorkSession(base), `${field} survives saving`)
    for (const [local, incoming] of [[base, variant], [variant, base]]) {
      const env = nativeEnv()
      await put(env, local)
      const json = await backupJson({ drawings: [incoming] }, async () => ({ extension: 'png', base64: png }))
      assert.equal((await restore(env, json))?.added, 1, field)
      for (let attempt = 0; attempt < 2; attempt += 1) assert.equal((await restore(env, json))?.unchanged, 1, field)
      assert.equal((await list(env)).length, 2, field)
    }
  }
})

await test('undated drawings without ink whose photos differ only in their bytes are both kept, once each', async () => {
  // The same size and length, so only the bytes tell them apart.
  const other = Buffer.from(png, 'base64')
  other[45] ^= 1
  const otherPng = other.toString('base64')
  assert.equal(isCompleteImage(otherPng), true)
  const env = nativeEnv()
  const backups = await Promise.all([png, otherPng].map((base64) => photoBackup(undatedPhoto(`${uploads}a.png`), base64)))
  for (const json of backups) assert.equal((await restore(env, json))?.added, 1)
  for (const json of [...backups, ...backups]) assert.equal((await restore(env, json))?.unchanged, 1)
  assert.deepEqual((await list(env)).map(({ source }) => env.files.get(source.uploadedImage!.uri)).sort(), [png, otherPng].sort())
})

await test('an undated drawing without ink is restored once when its photo is missing, damaged or cut off in the backup', async () => {
  for (const base64 of [null, damaged, cutOff]) {
    const env = nativeEnv()
    const json = await photoBackup(undatedPhoto(`${uploads}a.png`), base64)
    assert.equal((await restore(env, json))?.added, 1)
    for (let attempt = 0; attempt < 3; attempt += 1) assert.equal((await restore(env, json))?.unchanged, 1)
    assert.equal((await list(env)).length, 1)
    // A whole photo can't be shown to be the one that is missing, so it isn't merged. It is added once.
    const whole = await photoBackup(undatedPhoto(`${uploads}a.png`), png)
    assert.deepEqual([(await restore(env, whole))?.added, (await restore(env, whole))?.unchanged, (await restore(env, json))?.unchanged], [1, 1, 1])
    assert.equal((await list(env)).length, 2)
  }
})

/** The same answer from the text in memory and from a file read in parts. */
async function isWhole(bytes: Buffer, label: string) {
  const whole = isCompleteImage(bytes.toString('base64'))
  const fromFile = await isCompleteImageFile(bytes.length, async (position, length) => {
    assert.ok(position >= 0 && length > 0 && position + length <= bytes.length, `${label}: only reads inside the file`)
    return bytes.subarray(position, position + length).toString('base64')
  })
  assert.equal(fromFile, whole, `${label}: file and memory agree`)
  return whole
}

await test('a file read in parts gives the same answer as its whole text, at every length', async () => {
  for (const [format, whole] of Object.entries({ png, jpeg, jpegWithPreview, gif, heic, webp })) {
    const bytes = Buffer.from(whole, 'base64')
    for (let size = 0; size <= bytes.length; size += 1) assert.equal(await isWhole(bytes.subarray(0, size), `${format} at ${size}`), size === bytes.length)
  }
})

const box = (type: string, content: Buffer, size = content.length + 8) => {
  const header = Buffer.alloc(8)
  header.writeUInt32BE(size)
  header.write(type, 4, 'latin1')
  return Buffer.concat([header, content])
}
const largeBox = (type: string, content: Buffer, size = content.length + 16) => {
  const long = Buffer.alloc(8)
  long.writeBigUInt64BE(BigInt(size))
  return box(type, Buffer.concat([long, content]), 1)
}

await test('a HEIC photo is whole only when its boxes end exactly where the file does', async () => {
  const start = Buffer.concat([box('ftyp', Buffer.from('heic0000')), box('meta', Buffer.alloc(20))])
  const data = Buffer.alloc(40, 7)
  const whole = { boxes: Buffer.concat([start, box('mdat', data)]), 'large box': Buffer.concat([start, largeBox('mdat', data)]) }
  for (const [label, bytes] of Object.entries(whole)) {
    assert.equal(await isWhole(bytes, label), true, label)
    for (let size = 0; size < bytes.length; size += 1) assert.equal(await isWhole(bytes.subarray(0, size), label), false, `${label} cut to ${size}`)
    // The start of a box that was cut off.
    const next = box('free', Buffer.alloc(8))
    for (let extra = 1; extra < next.length; extra += 1) {
      assert.equal(await isWhole(Buffer.concat([bytes, next.subarray(0, extra)]), label), false, `${label} and ${extra} bytes of the next box`)
    }
    assert.equal(await isWhole(Buffer.concat([bytes, next]), label), true)
  }
  const open = Buffer.concat([start, box('mdat', data, 0)])
  for (const size of [open.length, open.length - 10]) assert.equal(await isWhole(open.subarray(0, size), 'to the end'), false, 'a box that runs to the end can’t show it is whole')
  for (const size of [0, 1, 8, 15]) {
    assert.equal(await isWhole(Buffer.concat([start, box('mdat', data), largeBox('free', Buffer.alloc(0), size)]), 'small'), false, `a large box of ${size} bytes`)
  }
  assert.equal(await isWhole(Buffer.concat([start, largeBox('mdat', data, 2 ** 40)]), 'past the end'), false)
  // The length itself is cut off, so nothing says how long the box is.
  for (const cut of [8, 9, 15]) assert.equal(await isWhole(Buffer.concat([start, box('mdat', data), largeBox('free', data).subarray(0, cut)]), 'cut length'), false)
})

await test('a JPEG with markers that have no length is whole, and a BMP or WebP that doesn’t say its length is not', async () => {
  const bytes = Buffer.from(jpeg, 'base64')
  for (const marker of [0x01, 0xd0, 0xd7]) {
    const marked = Buffer.concat([bytes.subarray(0, 2), Buffer.from([0xff, 0xff, marker]), bytes.subarray(2)])
    assert.equal(await isWhole(marked, 'marker'), true, marker.toString(16))
    assert.equal(await isWhole(marked.subarray(0, -2), 'marker'), false, marker.toString(16))
  }
  // An end marker here means there is no picture.
  assert.equal(await isWhole(Buffer.concat([bytes.subarray(0, 2), Buffer.from([0xff, 0xd9]), bytes.subarray(2)]), 'no picture'), false)
  const bmp = Buffer.alloc(58)
  bmp.write('BM', 'latin1')
  for (const [size, expected] of [[58, true], [54, true], [53, false], [0, false], [59, false]] as const) {
    bmp.writeUInt32LE(size, 2)
    assert.equal(await isWhole(bmp, 'BMP'), expected, `BMP of ${size}`)
  }
  const empty = Buffer.from(webp, 'base64')
  empty.writeUInt32LE(0, 4)
  assert.equal(await isWhole(empty, 'WebP'), false)
})

// Larger than one read. 0x11 can't be mistaken for a marker.
const jpegStart = Buffer.from(jpeg, 'base64').subarray(0, -2)
const bigJpeg = (size: number, after = 0) => Buffer.concat([jpegStart, Buffer.alloc(size, 0x11), Buffer.from([0xff, 0xd9]), Buffer.alloc(after)])

await test('the end of a large photo is found across reads, and the search for it stops', async () => {
  const chunk = Buffer.alloc(200_012, 0x11)
  chunk.writeUInt32BE(200_000)
  chunk.write('teXt', 4, 'latin1')
  const bigPng = (after: number) => Buffer.concat([Buffer.from(png, 'base64').subarray(0, -12), chunk, Buffer.from(png, 'base64').subarray(-12), Buffer.alloc(after)])
  // Around the 48 KiB reads, so that the end marker lies across two of them.
  for (const after of [0, ...Array.from({ length: 16 }, (_, i) => 49152 - 14 + i), 500_000]) {
    assert.equal(await isWhole(bigJpeg(200_000, after), 'JPEG'), true, `JPEG and ${after} bytes`)
    assert.equal(await isWhole(bigPng(after), 'PNG'), true, `PNG and ${after} bytes`)
  }
  let read = 0
  const cut = bigJpeg(6_000_000).subarray(0, -2)
  assert.equal(await isCompleteImageFile(cut.length, async (position, length) => {
    read += length
    return cut.subarray(position, position + length).toString('base64')
  }), false)
  assert.ok(read < 1024 * 1024, `Read ${read} bytes of a cut-off photo`)
})

await test('a restore doesn’t read back what it wrote, and checks each photo here once without reading all of it', async () => {
  const env = nativeEnv()
  const big = bigJpeg(3_000_000).toString('base64')
  const shared = [1, 2, 3].map((i) => ({ ...photoDrawing(1, `M ${i} 1 L 2 2`), sessionId: `work-${i}` }))
  const json = await backupJson({ drawings: shared }, async () => ({ extension: 'jpg', base64: big }))
  assert.equal((await restore(env, json))?.added, 3)
  assert.deepEqual(env.photoReads, [], 'The bytes were already in memory')
  assert.equal(new Set((await list(env)).map(({ source }) => source.uploadedImage!.uri)).size, 1)
  assert.equal((await restore(env, json))?.unchanged, 3)
  const read = env.photoReads.reduce((sum, { bytes }) => sum + bytes, 0)
  assert.ok(read > 0 && read < 200_000, `Read ${read} bytes for three drawings with one 3 MB photo`)
})

await test('a photo too large for a backup is still checked to its end', async () => {
  const env = nativeEnv()
  env.files.set(`${uploads}local.png`, bigJpeg(25 * 1024 * 1024).subarray(0, -2).toString('base64'))
  await put(env, photoDrawing(3, 'M 5 5 L 9 9'))
  assert.equal((await restore(env, await photoBackup(photoDrawing(3, 'M 5 5 L 9 9'), png)))?.updated, 1)
  assert.equal((await photoOf(env)).bytes, png)
})

await test('a photo that can’t be looked up is treated as unknown and doesn’t stop the restore', async () => {
  const env = nativeEnv()
  env.files.set(`${uploads}local.png`, png)
  env.faults.infoFails = (uri) => uri === `${uploads}local.png`
  await put(env, photoDrawing(5, 'M 5 5 L 9 9'))
  assert.equal((await restore(env, await photoBackup(photoDrawing(2, 'M 1 1 L 2 2'), null)))?.incomplete, 1)
  const retryable = await restore(env, await photoBackup(photoDrawing(2, 'M 1 1 L 2 2'), png))
  assert.deepEqual([retryable?.updated, retryable?.incomplete, retryable?.retryablePhotos], [0, 1, 1])
  env.faults.infoFails = undefined
  assert.deepEqual(await photoOf(env), { ink: ['M 5 5 L 9 9'], bytes: png })
})

await test('a restored photo that can’t be opened afterwards is reported', async () => {
  const env = nativeEnv()
  env.faults.readFails = (uri) => uri.startsWith(uploads)
  const result = await restore(env, await photoBackup(photoDrawing(1, 'M 1 1 L 2 2'), png))
  assert.deepEqual([result?.added, result?.incomplete, result?.missingPhotos], [1, 1, 1])
})

await test('a photo cut off here is repaired by a whole one with the same time', async () => {
  const env = nativeEnv()
  env.files.set(`${uploads}local.png`, cutOff)
  await put(env, photoDrawing(3, 'M 5 5 L 9 9'))
  const result = await restore(env, await photoBackup(photoDrawing(3, 'M 5 5 L 9 9'), png))
  assert.deepEqual([result?.updated, result?.incomplete], [1, 0])
  assert.equal((await photoOf(env)).bytes, png)
})

await test('a photo address this app can’t read counts as missing and doesn’t stop the restore', async () => {
  for (const uri of ['content://media/external/images/7', 'ph://7/L0/001', `${docs}tracebuddy-uploads/../other.png`]) {
    const env = nativeEnv()
    await put(env, photoDrawing(5, 'M 5 5 L 9 9', uri))
    assert.equal((await restore(env, await photoBackup(photoDrawing(2, 'M 1 1 L 2 2'), png)))?.updated, 1, uri)
    assert.deepEqual(await photoOf(env), { ink: ['M 5 5 L 9 9'], bytes: png })
  }
})

await test('a photo file that can’t be read is treated as unknown and doesn’t stop the restore', async () => {
  const widePng = pngRed
  const env = nativeEnv()
  env.files.set(`${uploads}local.png`, widePng)
  env.faults.readFails = (uri) => uri === `${uploads}local.png`
  await put(env, photoDrawing(5, 'M 5 5 L 9 9'))
  const res = await restore(env, await photoBackup(photoDrawing(2, 'M 1 1 L 2 2'), png))
  assert.deepEqual([res?.updated, res?.incomplete, res?.retryablePhotos], [0, 1, 1])
  env.faults.readFails = undefined
  assert.deepEqual(await photoOf(env), { ink: ['M 5 5 L 9 9'], bytes: widePng })
})

await test('a newer backup photo restored during a photo read fault keeps its own photo and settles to the clean result (#188)', async () => {
  const widePng = pngRed
  assert.equal(isCompleteImage(widePng), true)

  // Ordinary drawing: newer backup with another valid photo, then retried cleanly.
  const setupOrdinary = async () => {
    const env = nativeEnv()
    env.files.set(`${uploads}local.png`, widePng)
    await put(env, photoDrawing(1, 'M 1 1 L 2 2'))
    return env
  }
  const newerJson = await photoBackup(photoDrawing(3, 'M 5 5 L 9 9'), png)
  const clean = await setupOrdinary()
  await restore(clean, newerJson)
  const faulted = await setupOrdinary()
  faulted.faults.readFails = (uri) => uri.startsWith(uploads)
  const first = await restore(faulted, newerJson)
  assert.deepEqual([first?.updated, first?.skipped, first?.missingPhotos], [0, 1, 1])
  faulted.faults.readFails = undefined
  assert.deepEqual(await photoOf(faulted), { ink: ['M 1 1 L 2 2'], bytes: widePng }, 'Unverified backup photo leaves local photo untouched')
  const retry = await restore(faulted, newerJson)
  assert.deepEqual([retry?.added, retry?.updated, retry?.unchanged, retry?.skipped, retry?.incomplete], [0, 1, 0, 0, 0])
  assert.deepEqual(await photoOf(faulted), await photoOf(clean))
  const settled = await restore(faulted, newerJson)
  assert.deepEqual([settled?.added, settled?.updated, settled?.unchanged], [0, 0, 1])

  // A newer backup missing or damaging its photo must not replace a local photo that only failed to read.
  for (const broken of [null, cutOff] as const) {
    const env = await setupOrdinary()
    env.faults.readFails = (uri) => uri.startsWith(uploads)
    const skipped = await restore(env, await photoBackup(photoDrawing(3, 'M 5 5 L 9 9'), broken))
    assert.deepEqual([skipped?.updated, skipped?.skipped], [0, 1])
    env.faults.readFails = undefined
    assert.deepEqual(await photoOf(env), { ink: ['M 1 1 L 2 2'], bytes: widePng })
  }

  // Same lesson attempt with different sticker photos: faulted restore + retry matches one clean restore.
  const lessonSlot = 'lesson:simple/fish'
  const sticker = (uri: string) => ({ kind: 'image' as const, stickerId: 'shell', label: 'Shell', uri, x: 5, y: 5, width: 90, height: 90, rotation: 0, opacity: 1 })
  const baseLesson = { ...newDrawing({ kind: 'drawing', drawingId: 'fish', drawingName: 'Fish', drawingTheme: 'Ocean' }), sessionId: lessonSlot, title: 'Fish', createdAt: june(1), strokes: [ink('M 1 1 L 2 2')] }
  const setupLesson = async () => {
    const env = nativeEnv()
    env.files.set(`${uploads}local-shell.png`, widePng)
    await put(env, { ...baseLesson, updatedAt: june(2), stickers: [sticker(`${uploads}local-shell.png`)] })
    return env
  }
  const lessonBackup = await backupJson({
    drawings: [{ ...baseLesson, updatedAt: june(3), stickers: [sticker(`${uploads}backup-shell.png`)] }],
  }, async () => ({ extension: 'png', base64: png }))
  const describe = async (env: Env) => (await list(env))
    .map((item) => [item.sessionId, item.updatedAt, item.stickers.map((s) => env.files.get(s.uri ?? '') === png ? 'png' : env.files.get(s.uri ?? '') === widePng ? 'wide' : 'missing')])
    .sort((a, b) => String(a[0]).localeCompare(String(b[0])))

  const cleanLesson = await setupLesson()
  await restore(cleanLesson, lessonBackup)
  const faultedLesson = await setupLesson()
  faultedLesson.faults.readFails = (uri) => uri.startsWith(uploads)
  const deferredLesson = (await restore(faultedLesson, lessonBackup))!
  assert.deepEqual([deferredLesson.deferred, deferredLesson.unfinished], [1, 0])
  assert.match(drawingRestoreText(deferredLesson).message, /1 drawing is still waiting/)
  faultedLesson.faults.readFails = undefined
  const retryLesson = await restore(faultedLesson, lessonBackup)
  assert.deepEqual([retryLesson?.added, retryLesson?.updated, retryLesson?.unchanged, retryLesson?.deferred], [0, 1, 0, undefined])
  assert.deepEqual(await describe(faultedLesson), await describe(cleanLesson), 'Settles to the same library as one clean restore')
  const settledLesson = await restore(faultedLesson, lessonBackup)
  assert.deepEqual([settledLesson?.added, settledLesson?.updated, settledLesson?.unchanged], [0, 0, 1])
  assert.deepEqual(await describe(faultedLesson), await describe(cleanLesson), 'Retry is idempotent')

  // Unrelated newer lesson attempt with a valid photo stays retryable during a photo read fault and settles to the clean result.
  const unrelatedBackup = await backupJson({
    drawings: [{ ...baseLesson, createdAt: june(4), updatedAt: june(5), stickers: [sticker(`${uploads}backup-shell.png`)] }],
  }, async () => ({ extension: 'png', base64: png }))
  const cleanUnrelated = await setupLesson()
  await restore(cleanUnrelated, unrelatedBackup)
  const faultedUnrelated = await setupLesson()
  faultedUnrelated.faults.readFails = (uri) => uri.startsWith(uploads)
  const deferredUnrelated = (await restore(faultedUnrelated, unrelatedBackup))!
  assert.deepEqual([deferredUnrelated.deferred, deferredUnrelated.unfinished], [1, 0])
  assert.match(drawingRestoreText(deferredUnrelated).message, /1 drawing is still waiting/)
  assert.equal((await list(faultedUnrelated)).length, 1, 'Nothing staged or archived during the read fault')
  faultedUnrelated.faults.readFails = undefined
  await restore(faultedUnrelated, unrelatedBackup)
  assert.deepEqual(await describe(faultedUnrelated), await describe(cleanUnrelated), 'Unrelated newer lesson settles to the same library as one clean restore')

  // An older or same-time backup photo stays retryable during a photo read fault and repairs a genuinely lost photo on retry.
  const setupLost = async () => {
    const env = nativeEnv()
    await put(env, photoDrawing(5, 'M 5 5 L 9 9', `${uploads}gone.png`))
    return env
  }
  const repairBackup = await photoBackup(photoDrawing(2, 'M 1 1 L 2 2'), png)
  const cleanLost = await setupLost()
  await restore(cleanLost, repairBackup)
  const faultedLost = await setupLost()
  faultedLost.faults.readFails = (uri) => uri.startsWith(uploads)
  const repaired = await restore(faultedLost, repairBackup)
  assert.deepEqual([repaired?.updated, repaired?.incomplete, repaired?.missingPhotos, repaired?.retryablePhotos], [0, 1, 1, 1])
  faultedLost.faults.readFails = undefined
  const repairRetry = await restore(faultedLost, repairBackup)
  assert.deepEqual([repairRetry?.added, repairRetry?.updated, repairRetry?.unchanged, repairRetry?.incomplete], [0, 1, 0, 0])
  assert.deepEqual(await photoOf(faultedLost), await photoOf(cleanLost))
})

await test('PR #192 finding 1: older repair applies only approved slots, never overwriting an intact base photo or newer sticker', async () => {
  const widePng = pngRed
  const tallBytes = Buffer.from(png, 'base64')
  tallBytes[23] = 2
  const tallPng = tallBytes.toString('base64')
  const sticker = (stickerId: string, uri: string) =>
    ({ kind: 'image' as const, stickerId, label: stickerId, uri, x: 5, y: 5, width: 90, height: 90, rotation: 0, opacity: 1 })

  // Codex scenario: newer drawing with intact base photo + missing sticker; older backup has different base photo + complete sticker.
  const setupBaseAndSticker = async () => {
    const env = nativeEnv()
    env.files.set(`${uploads}local-base.png`, widePng)
    await put(env, { ...photoDrawing(5, 'M 5 5 L 9 9', `${uploads}local-base.png`), stickers: [sticker('shell', `${uploads}gone-sticker.png`)] })
    return env
  }
  const olderBaseBackup = await backupJson({
    drawings: [{ ...photoDrawing(2, 'M 1 1 L 2 2', `${uploads}old-base.png`), stickers: [sticker('shell', `${uploads}old-sticker.png`)] }],
  }, async (uri) => ({ extension: 'png', base64: uri.endsWith('old-base.png') ? png : tallPng }))
  const readBaseAndSticker = async (env: Env) => {
    const saved = await read(env, 'work-photo')
    return {
      ink: saved?.strokes.map(({ path }) => path),
      base: env.files.get(saved?.source.uploadedImage?.uri ?? ''),
      sticker: env.files.get(saved?.stickers[0]?.uri ?? ''),
    }
  }
  const cleanBase = await setupBaseAndSticker()
  await restore(cleanBase, olderBaseBackup)
  const faultedBase = await setupBaseAndSticker()
  faultedBase.faults.readFails = (uri) => uri.startsWith(uploads)
  await restore(faultedBase, olderBaseBackup)
  faultedBase.faults.readFails = undefined
  await restore(faultedBase, olderBaseBackup)
  assert.deepEqual(await readBaseAndSticker(faultedBase), await readBaseAndSticker(cleanBase))
  assert.equal((await readBaseAndSticker(faultedBase)).base, widePng, 'Intact base photo must not be replaced by older backup photo')
  assert.equal((await readBaseAndSticker(faultedBase)).sticker, tallPng, 'Missing sticker photo is repaired')

  // CodeRabbit two-sticker scenario: local A has a newer photo (temporarily unreadable), local B is genuinely missing,
  // and both older backup photos are temporarily unreadable.
  const setupTwoStickers = async () => {
    const env = nativeEnv()
    env.files.set(`${uploads}local-a.png`, widePng)
    await put(env, {
      ...drawing('work-two', 'Owl', 'M 5 5 L 9 9', 1), updatedAt: june(5),
      stickers: [sticker('a', `${uploads}local-a.png`), sticker('b', `${uploads}gone-b.png`)],
    })
    return env
  }
  const olderTwoBackup = await backupJson({
    drawings: [{
      ...drawing('work-two', 'Owl', 'M 1 1 L 2 2', 1), updatedAt: june(2),
      stickers: [sticker('a', `${uploads}old-a.png`), sticker('b', `${uploads}old-b.png`)],
    }],
  }, async (uri) => ({ extension: 'png', base64: uri.endsWith('old-a.png') ? png : tallPng }))
  const readTwoStickers = async (env: Env) => {
    const saved = await read(env, 'work-two')
    return {
      ink: saved?.strokes.map(({ path }) => path),
      a: env.files.get(saved?.stickers[0]?.uri ?? ''),
      b: env.files.get(saved?.stickers[1]?.uri ?? ''),
    }
  }
  const cleanTwo = await setupTwoStickers()
  await restore(cleanTwo, olderTwoBackup)
  const faultedTwo = await setupTwoStickers()
  faultedTwo.faults.readFails = (uri) => uri.startsWith(uploads)
  await restore(faultedTwo, olderTwoBackup)
  faultedTwo.faults.readFails = undefined
  await restore(faultedTwo, olderTwoBackup)
  assert.deepEqual(await readTwoStickers(faultedTwo), await readTwoStickers(cleanTwo))
  assert.equal((await readTwoStickers(faultedTwo)).a, widePng, 'Newer local sticker A stays intact')
  assert.equal((await readTwoStickers(faultedTwo)).b, tallPng, 'Missing local sticker B is repaired')
})

await test('PR #192 finding 2: byte-identical lesson sticker restored during a read fault leaves no extra archive after retry', async () => {
  const lessonSlot = 'lesson:simple/fish'
  const sticker = (uri: string) => ({ kind: 'image' as const, stickerId: 'shell', label: 'Shell', uri, x: 5, y: 5, width: 90, height: 90, rotation: 0, opacity: 1 })
  const baseLesson = { ...newDrawing({ kind: 'drawing', drawingId: 'fish', drawingName: 'Fish', drawingTheme: 'Ocean' }), sessionId: lessonSlot, title: 'Fish', createdAt: june(1), strokes: [ink('M 1 1 L 2 2')] }
  const setupSamePhoto = async () => {
    const env = nativeEnv()
    env.files.set(`${uploads}local-shell.png`, png)
    await put(env, { ...baseLesson, updatedAt: june(2), stickers: [sticker(`${uploads}local-shell.png`)] })
    return env
  }
  const newerSamePhoto = await backupJson({
    drawings: [{ ...baseLesson, updatedAt: june(3), strokes: [ink('M 1 1 L 2 2'), ink('M 3 3 L 4 4')], stickers: [sticker(`${uploads}backup-shell.png`)] }],
  }, async () => ({ extension: 'png', base64: png }))
  const summarize = async (env: Env) => (await list(env))
    .map((item) => [item.sessionId, item.strokes.map(({ path }) => path), item.stickers.map((s) => env.files.get(s.uri ?? '') === png ? 'png' : 'other')])
    .sort((a, b) => String(a[0]).localeCompare(String(b[0])))

  const clean = await setupSamePhoto()
  await restore(clean, newerSamePhoto)
  assert.equal((await list(clean)).length, 1, 'Clean restore updates in place without archiving')

  const faulted = await setupSamePhoto()
  faulted.faults.readFails = (uri) => uri.startsWith(uploads)
  const deferred = (await restore(faulted, newerSamePhoto))!
  assert.deepEqual([deferred.deferred, deferred.unfinished], [1, 0])
  assert.equal((await list(faulted)).length, 1, 'Faulted restore does not create a premature archive')
  faulted.faults.readFails = undefined
  await restore(faulted, newerSamePhoto)
  assert.deepEqual(await summarize(faulted), await summarize(clean), 'Clean retry settles to only the active drawing')
})

await test('PR #192 finding 3: an unrelated lesson with an undecodable signature+IEND PNG cannot displace a readable active lesson or stage a takeover', async () => {
  const lessonSlot = 'lesson:simple/fish'
  const sticker = (uri: string) => ({ kind: 'image' as const, stickerId: 'shell', label: 'Shell', uri, x: 5, y: 5, width: 90, height: 90, rotation: 0, opacity: 1 })
  const baseLesson = { ...newDrawing({ kind: 'drawing', drawingId: 'fish', drawingName: 'Fish', drawingTheme: 'Ocean' }), sessionId: lessonSlot, title: 'Fish', createdAt: june(1), strokes: [ink('M 1 1 L 2 2')] }
  // PNG signature + IEND only (20 bytes, no IHDR or image data): structurally invalid.
  const noIhdrPng = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
  ]).toString('base64')
  assert.equal(isCompleteImage(noIhdrPng), false)

  const env = nativeEnv()
  env.files.set(`${uploads}local-shell.png`, png)
  await put(env, { ...baseLesson, updatedAt: june(2), stickers: [sticker(`${uploads}local-shell.png`)] })
  const badAttempt = await backupJson({
    drawings: [{ ...baseLesson, createdAt: june(4), updatedAt: june(5), strokes: [ink('M 8 8 L 9 9')], stickers: [sticker(`${uploads}bad-shell.png`)] }],
  }, async () => ({ extension: 'png', base64: noIhdrPng }))

  // Even without any read fault, the undecodable PNG must not displace the readable active lesson.
  await restore(env, badAttempt)
  assert.equal((await read(env, lessonSlot))?.createdAt, june(1), 'Readable active lesson stays in the slot')
  assert.equal(env.files.get((await read(env, lessonSlot))?.stickers[0]?.uri ?? ''), png)
  // Relaunch and retry to confirm no journal takeover was staged.
  const relaunched = nativeEnv(env)
  await restore(relaunched, badAttempt)
  assert.equal((await read(relaunched, lessonSlot))?.createdAt, june(1), 'Active lesson stays in the slot across relaunch and retry')
})

await test('PR #192 finding 4: a photo read fault never revives a Recently Deleted undated legacy upload', async () => {
  const env = nativeEnv()
  const uploadUri = `${uploads}deleted-legacy.png`
  env.files.set(uploadUri, png)
  const legacyUpload = undatedPhoto(uploadUri)
  await put(env, legacyUpload)
  const backup = await photoBackup(legacyUpload, png)
  assert.equal(await env.library.deleteDrawing(legacyUpload.sessionId), true)
  assert.equal((await list(env)).length, 0)

  env.faults.readFails = (uri) => uri.startsWith(uploads)
  await assert.rejects(restore(env, backup), (error) => error instanceof DrawingBackupError && error.reason === 'unreadable-deleted' && error.unreadableRecoveryRecords === 0)
  assert.equal((await list(env)).length, 0, 'Recently Deleted upload is never revived during a read fault')

  env.faults.readFails = undefined
  const clean = await restore(env, backup)
  assert.deepEqual([clean?.added, clean?.recentlyDeleted], [0, 1])
  assert.equal((await list(env)).length, 0)
})

await test('PR #192 hunk coverage: lesson photo loss cache (:445) and cut-off backup photo under read fault (:461)', async () => {
  const lessonSlot = 'lesson:simple/fish'
  const sticker = (uri: string) => ({ kind: 'image' as const, stickerId: 'shell', label: 'Shell', uri, x: 5, y: 5, width: 90, height: 90, rotation: 0, opacity: 1 })
  const baseLesson = { ...newDrawing({ kind: 'drawing', drawingId: 'fish', drawingName: 'Fish', drawingTheme: 'Ocean' }), sessionId: lessonSlot, title: 'Fish', createdAt: june(1), strokes: [ink('M 1 1 L 2 2')] }

  // :445 — caching isLost(uri) avoids re-reading a cut-off local lesson sticker across identifyPhotos and reconcile.
  const cachedEnv = nativeEnv()
  const cutUri = `${uploads}cut-local.png`
  cachedEnv.files.set(cutUri, cutOff)
  await put(cachedEnv, { ...baseLesson, updatedAt: june(2), stickers: [sticker(cutUri)] })
  const repairLesson = await backupJson({
    drawings: [{ ...baseLesson, updatedAt: june(3), stickers: [sticker(`${uploads}whole.png`)] }],
  }, async () => ({ extension: 'png', base64: png }))
  await restore(cachedEnv, repairLesson)
  const localReads = cachedEnv.photoReads.filter(({ uri }) => uri === cutUri).length
  assert.equal(localReads, 2, 'Cut-off local sticker is read once for isReadable and once for cached isLost')

  // :461 — a cut-off backup sticker under a photo read fault is still known lost (null in photos),
  // so restoring it over a readable local lesson with the same marks leaves no bogus archive.
  const setupReadable = async () => {
    const env = nativeEnv()
    env.files.set(`${uploads}local-shell.png`, png)
    await put(env, { ...baseLesson, updatedAt: june(2), stickers: [sticker(`${uploads}local-shell.png`)] })
    return env
  }
  const cutBackup = await backupJson({
    drawings: [{ ...baseLesson, updatedAt: june(3), stickers: [sticker(`${uploads}cut-backup.png`)] }],
  }, async () => ({ extension: 'png', base64: cutOff }))
  const cleanCut = await setupReadable()
  await restore(cleanCut, cutBackup)
  assert.equal((await list(cleanCut)).length, 1)

  const faultedCut = await setupReadable()
  faultedCut.faults.readFails = (uri) => uri.startsWith(uploads)
  await restore(faultedCut, cutBackup)
  faultedCut.faults.readFails = undefined
  assert.equal((await list(faultedCut)).length, 1, 'Cut-off backup photo does not spawn an extra archive under a read fault')
  await restore(faultedCut, cutBackup)
  assert.equal((await list(faultedCut)).length, 1)
})

await test('PR #192 round 3 finding 1: decoder-only rejection is unknown (never lost) across older, newer, lesson and unrelated probes', async () => {
  const widePng = pngRed
  const lessonSlot = 'lesson:simple/fish'
  const sticker = (uri: string) => ({ kind: 'image' as const, stickerId: 'shell', label: 'Shell', uri, x: 5, y: 5, width: 90, height: 90, rotation: 0, opacity: 1 })
  const baseLesson = { ...newDrawing({ kind: 'drawing', drawingId: 'fish', drawingName: 'Fish', drawingTheme: 'Ocean' }), sessionId: lessonSlot, title: 'Fish', createdAt: june(1), strokes: [ink('M 1 1 L 2 2')] }

  // Structural PNG check: signature + IEND without IHDR is structurally incomplete (real evidence of loss).
  const noIhdrPng = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
  ]).toString('base64')
  assert.equal(isCompleteImage(noIhdrPng), false, 'PNG without IHDR is structurally incomplete')

  // Probe 1A (older backup): intact local photo A has decoder rejection; older backup photo B hits a transient read error.
  // Local photo A must stay intact (not overwritten by B).
  const olderEnv = nativeEnv()
  const localA = `${uploads}local-a.png`
  olderEnv.files.set(localA, widePng)
  await put(olderEnv, photoDrawing(5, 'M 5 5 L 9 9', localA))
  const olderBackup = await photoBackup(photoDrawing(2, 'M 1 1 L 2 2'), png)
  olderEnv.faults.decodeFails = (uri) => uri === localA
  olderEnv.faults.readFails = (uri) => uri !== localA && uri.startsWith(uploads)
  const olderRes = await restore(olderEnv, olderBackup)
  assert.equal(olderRes?.updated, 0, 'Decoder-rejected local photo A is unknown, not lost, so older B must not replace it')
  olderEnv.faults.decodeFails = undefined
  olderEnv.faults.readFails = undefined
  assert.deepEqual(await photoOf(olderEnv), { ink: ['M 5 5 L 9 9'], bytes: widePng })
  assert.equal((await restore(olderEnv, olderBackup))?.unchanged, 1)
  assert.deepEqual(await photoOf(olderEnv), { ink: ['M 5 5 L 9 9'], bytes: widePng })

  // Probe 1B (newer backup — ordinary drawing): both file reads succeed and both decoders reject.
  // Must not commit newer ink with old photo A; clean retry updates to newer ink with B.
  const newerEnv = nativeEnv()
  newerEnv.files.set(localA, widePng)
  await put(newerEnv, photoDrawing(1, 'M 1 1 L 2 2', localA))
  const newerBackup = await photoBackup(photoDrawing(3, 'M 5 5 L 9 9'), png)
  newerEnv.faults.decodeFails = (uri) => uri.startsWith(uploads)
  const newerRes = await restore(newerEnv, newerBackup)
  assert.deepEqual([newerRes?.updated, newerRes?.skipped], [0, 1])
  newerEnv.faults.decodeFails = undefined
  assert.deepEqual(await photoOf(newerEnv), { ink: ['M 1 1 L 2 2'], bytes: widePng }, 'Old photo A stays with old ink until decoder recovers')
  const newerRetry = await restore(newerEnv, newerBackup)
  assert.equal(newerRetry?.updated, 1)
  assert.deepEqual(await photoOf(newerEnv), { ink: ['M 5 5 L 9 9'], bytes: png })

  // Probe 1B (newer backup — Fish lesson variant): both file reads succeed and both decoders reject.
  const setupLessonA = async () => {
    const env = nativeEnv()
    env.files.set(`${uploads}lesson-a.png`, widePng)
    await put(env, { ...baseLesson, updatedAt: june(2), stickers: [sticker(`${uploads}lesson-a.png`)] })
    return env
  }
  const newerLessonBackup = await backupJson({
    drawings: [{ ...baseLesson, updatedAt: june(3), strokes: [ink('M 1 1 L 2 2'), ink('M 3 3 L 4 4')], stickers: [sticker(`${uploads}lesson-b.png`)] }],
  }, async () => ({ extension: 'png', base64: png }))
  const describeLesson = async (env: Env) => (await list(env))
    .map((item) => [item.sessionId, item.updatedAt, item.strokes.map(({ path }) => path), item.stickers.map((s) => env.files.get(s.uri ?? '') === png ? 'png' : 'wide')])
    .sort((a, b) => String(a[0]).localeCompare(String(b[0])))
  const cleanLesson = await setupLessonA()
  await restore(cleanLesson, newerLessonBackup)
  const decoderLesson = await setupLessonA()
  decoderLesson.faults.decodeFails = (uri) => uri.startsWith(uploads)
  const deferredDecoderLesson = (await restore(decoderLesson, newerLessonBackup))!
  assert.deepEqual([deferredDecoderLesson.deferred, deferredDecoderLesson.unfinished], [1, 0])
  decoderLesson.faults.decodeFails = undefined
  await restore(decoderLesson, newerLessonBackup)
  assert.deepEqual(await describeLesson(decoderLesson), await describeLesson(cleanLesson))

  // Probe 1C (unrelated newer Fish attempt): only B's decoder rejects while file reads succeed.
  // Must defer (never lock A active), and clean retry makes B active with its step.
  const unrelatedBackup = await backupJson({
    drawings: [{ ...baseLesson, createdAt: june(4), updatedAt: june(5), strokes: [ink('M 8 8 L 9 9')], stickers: [sticker(`${uploads}lesson-b.png`)] }],
  }, async () => ({ extension: 'png', base64: png }))
  const cleanUnrelated = await setupLessonA()
  await restore(cleanUnrelated, unrelatedBackup)
  const decoderUnrelated = await setupLessonA()
  decoderUnrelated.faults.decodeFails = (uri) => uri !== `${uploads}lesson-a.png` && uri.startsWith(uploads)
  const deferredDecoderUnrelated = (await restore(decoderUnrelated, unrelatedBackup))!
  assert.deepEqual([deferredDecoderUnrelated.deferred, deferredDecoderUnrelated.unfinished], [1, 0])
  assert.equal((await list(decoderUnrelated)).length, 1, 'Nothing committed when B decoder rejects')
  decoderUnrelated.faults.decodeFails = undefined
  await restore(decoderUnrelated, unrelatedBackup)
  assert.deepEqual(await describeLesson(decoderUnrelated), await describeLesson(cleanUnrelated))
})

await test('PR #192 round 3 finding 2 & lesson hunks: local-only read fault defers archiving on slot and archives in both directions', async () => {
  const lessonSlot = 'lesson:simple/fish'
  const sticker = (uri: string) => ({ kind: 'image' as const, stickerId: 'shell', label: 'Shell', uri, x: 5, y: 5, width: 90, height: 90, rotation: 0, opacity: 1 })
  const baseLesson = { ...newDrawing({ kind: 'drawing', drawingId: 'fish', drawingName: 'Fish', drawingTheme: 'Ocean' }), sessionId: lessonSlot, title: 'Fish', createdAt: june(1), strokes: [ink('M 1 1 L 2 2')] }
  const localUri = `${uploads}local-only-shell.png`

  // Newer backup onto local slot with byte-identical sticker; ONLY local sticker fails reads (backup opens fine).
  const envNewer = nativeEnv()
  envNewer.files.set(localUri, png)
  await put(envNewer, { ...baseLesson, updatedAt: june(2), stickers: [sticker(localUri)] })
  const newerSame = await backupJson({
    drawings: [{ ...baseLesson, updatedAt: june(3), strokes: [ink('M 1 1 L 2 2'), ink('M 3 3 L 4 4')], stickers: [sticker(`${uploads}b.png`)] }],
  }, async () => ({ extension: 'png', base64: png }))
  envNewer.faults.readFails = (uri) => uri === localUri
  const defNewer = (await restore(envNewer, newerSame))!
  assert.deepEqual([defNewer.deferred, defNewer.unfinished], [1, 0])
  assert.equal((await list(envNewer)).length, 1, 'Local-only fault must not archive the active lesson prematurely')
  envNewer.faults.readFails = undefined
  await restore(envNewer, newerSame)
  assert.equal((await list(envNewer)).length, 1, 'Clean retry leaves only the single updated active lesson')
  assert.equal((await read(envNewer, lessonSlot))?.strokes.length, 2)

  // Older backup onto newer local slot with byte-identical sticker (covers lessonRestore.ts:240).
  const envOlder = nativeEnv()
  envOlder.files.set(localUri, png)
  await put(envOlder, { ...baseLesson, updatedAt: june(3), strokes: [ink('M 1 1 L 2 2'), ink('M 3 3 L 4 4')], stickers: [sticker(localUri)] })
  const olderSame = await backupJson({
    drawings: [{ ...baseLesson, updatedAt: june(2), strokes: [ink('M 1 1 L 2 2')], stickers: [sticker(`${uploads}b.png`)] }],
  }, async () => ({ extension: 'png', base64: png }))
  envOlder.faults.readFails = (uri) => uri === localUri
  const defOlder = (await restore(envOlder, olderSame))!
  assert.deepEqual([defOlder.deferred, defOlder.unfinished], [1, 0])
  assert.match(drawingRestoreText(defOlder).message, /1 drawing is still waiting/)
  assert.equal((await list(envOlder)).length, 1)
  envOlder.faults.readFails = undefined
  assert.equal((await restore(envOlder, olderSame))?.unchanged, 1)
  assert.equal((await list(envOlder)).length, 1)

  // Archive-to-archive (place.kind === 'own' guard in keepArchived): local archive vs newer backup archive with same photo under local-only read fault.
  const archiveId = lessonArchiveId({ ...baseLesson, updatedAt: june(2) })
  const envArch = nativeEnv()
  envArch.files.set(localUri, png)
  await put(envArch, { ...baseLesson, sessionId: archiveId, updatedAt: june(2), stickers: [sticker(localUri)] })
  const newerArchBackup = await backupJson({
    drawings: [{ ...baseLesson, sessionId: archiveId, updatedAt: june(3), strokes: [ink('M 1 1 L 2 2'), ink('M 3 3 L 4 4')], stickers: [sticker(`${uploads}b.png`)] }],
  }, async () => ({ extension: 'png', base64: png }))
  envArch.faults.readFails = (uri) => uri === localUri
  const defArch = (await restore(envArch, newerArchBackup))!
  assert.deepEqual([defArch.deferred, defArch.unfinished], [1, 0])
  assert.equal((await list(envArch)).length, 1, 'Uncertain archive identity must not create a second archive')
  envArch.faults.readFails = undefined
  await restore(envArch, newerArchBackup)
  assert.equal((await list(envArch)).length, 1)
  assert.equal((await read(envArch, archiveId))?.strokes.length, 2)

  // Lost local archive + same-age backup photo under backup read fault (place.kind === 'held' in keepArchived).
  const envLostArch = nativeEnv()
  await put(envLostArch, { ...baseLesson, sessionId: archiveId, updatedAt: june(2), stickers: [sticker(`${uploads}gone.png`)] })
  const repairArchBackup = await backupJson({
    drawings: [{ ...baseLesson, sessionId: archiveId, updatedAt: june(2), stickers: [sticker(`${uploads}b.png`)] }],
  }, async () => ({ extension: 'png', base64: png }))
  envLostArch.faults.readFails = (uri) => uri.startsWith(uploads)
  const defLostArch = (await restore(envLostArch, repairArchBackup))!
  assert.deepEqual([defLostArch.deferred, defLostArch.unfinished], [1, 0])
  assert.equal((await list(envLostArch)).length, 1)
  envLostArch.faults.readFails = undefined
  await restore(envLostArch, repairArchBackup)
  assert.equal((await list(envLostArch)).length, 1)
  assert.equal(envLostArch.files.get((await read(envLostArch, archiveId))?.stickers[0]?.uri ?? ''), png)

  // Mid-flight read error on hasImage (after isReadable succeeded in identifyPhotos) also defers cleanly.
  const envMid = nativeEnv()
  envMid.files.set(localUri, png)
  await put(envMid, { ...baseLesson, updatedAt: june(2), stickers: [sticker(localUri)] })
  let localReadCount = 0
  envMid.faults.readFails = (uri) => uri === localUri && ++localReadCount > 1
  const defMid = (await restore(envMid, newerSame))!
  assert.deepEqual([defMid.deferred, defMid.unfinished], [1, 0])
  assert.equal((await list(envMid)).length, 1)
  envMid.faults.readFails = undefined
  await restore(envMid, newerSame)
  assert.equal((await list(envMid)).length, 1)
})

await test('PR #192 round 3 finding 3 & identity hunks: search past unknown in copy family and stop only if no definite match exists', async () => {
  const widePng = pngRed
  const env = nativeEnv()
  const uriA = `${uploads}legacy-a.png`
  env.files.set(uriA, png)
  await put(env, undatedPhoto(uriA))
  const backupA = await photoBackup(undatedPhoto(uriA), png)
  const backupB = await photoBackup(undatedPhoto(`${uploads}legacy-b.png`), widePng)
  assert.equal((await restore(env, backupB))?.added, 1)
  const copyB = (await list(env)).find(({ sessionId }) => sessionId.startsWith('restore-copy-'))!
  const uriB = copyB.source.uploadedImage!.uri

  // Finding 3: original legacy ID (photo A) is unreadable, but copy family has readable exact match for B.
  env.faults.readFails = (uri) => uri === uriA
  const matchedB = await restore(env, backupB)
  assert.deepEqual([matchedB?.added, matchedB?.unchanged], [0, 1], 'Keeps searching copy family past an unknown local match')
  assert.equal((await list(env)).length, 2)

  // Hunk drawingRestoreIdentity.ts:117-121: original legacy ID (photo A) is unreadable and no copy matches A -> must defer, not duplicate.
  const defA = (await restore(env, backupA))!
  assert.deepEqual([defA.added, defA.deferred], [0, 1], 'Defers photo A while original legacy ID is unreadable')
  assert.equal((await list(env)).length, 2, 'Does not duplicate photo A while original legacy ID is unreadable')

  // Hunk drawingRestoreIdentity.ts:131-135: original legacy ID (photo A) is readable (doesn't match B), copy family has unreadable B -> must defer, not duplicate.
  env.faults.readFails = (uri) => uri === uriB
  const defB = (await restore(env, backupB))!
  assert.deepEqual([defB.added, defB.deferred], [0, 1], 'Defers photo B while its copy in the family is unreadable')
  assert.equal((await list(env)).length, 2, 'Does not duplicate photo B while its copy in the family is unreadable')

  env.faults.readFails = undefined
  assert.equal((await restore(env, backupA))?.unchanged, 1)
  assert.equal((await restore(env, backupB))?.unchanged, 1)
  assert.equal((await list(env)).length, 2)
})

await test('PR #192 round 3 finding 4: temporary photo-read recovery guidance tells the user to try the same backup again', async () => {
  const transfer = loadHookModule<typeof import('../mobile/src/features/transfers/backupTransfer')>('mobile/src/features/transfers/backupTransfer.ts', {
    '../../data/drawingBackup': { DrawingRestoreNeedsConfirmation: class DrawingRestoreNeedsConfirmation extends Error {} },
    '../../data/drawingBackupModel': drawingBackupModelModule,
    '../../data/drawingRestoreText': drawingRestoreTextModule,
    '../../data/libraryReplay': libraryReplayModule,
    '../../data/libraryRecoveryText': libraryRecoveryTextModule,
  })
  const widePng = pngRed

  // 1. Skipped ordinary update from a temporary photo-read fault: must tell user to retry the same file, NOT make a new backup.
  const envSkip = nativeEnv()
  envSkip.files.set(`${uploads}local.png`, widePng)
  await put(envSkip, photoDrawing(1, 'M 1 1 L 2 2'))
  envSkip.faults.readFails = (uri) => uri.startsWith(uploads)
  const skipResult = (await restore(envSkip, await photoBackup(photoDrawing(3, 'M 5 5 L 9 9'), png)))!
  const skipText = drawingRestoreText(skipResult)
  assert.match(skipText.message, /same (file|backup) again/i)
  assert.doesNotMatch(skipText.message, /make a new backup/i)
  assert.doesNotMatch(skipText.message, /remove/i)

  // 2. Live legacy photo-read deferral returns a result with deferred=1 and non-promising retry copy.
  const envLive = nativeEnv()
  const liveUri = `${uploads}live-legacy.png`
  envLive.files.set(liveUri, png)
  await put(envLive, undatedPhoto(liveUri))
  envLive.faults.readFails = (uri) => uri === liveUri
  const liveRes = (await restore(envLive, await photoBackup(undatedPhoto(liveUri), png)))!
  assert.equal(liveRes.deferred, 1)
  const liveText = drawingRestoreText(liveRes)
  assert.equal(liveText.title, 'Some things weren’t restored')
  assert.match(liveText.message, /1 drawing is still waiting/)
  assert.match(liveText.message, /Try the same backup again\. If it still doesn’t come back, the photo may not open on this device\./)
  assert.doesNotMatch(liveText.message, /space on this device|make a new backup|remove|to finish/i)

  // 3. Recently Deleted photo-read stop routes to the count-0 'unreadable-deleted' message (no removal advice).
  const envDel = nativeEnv()
  const delUri = `${uploads}del-legacy.png`
  envDel.files.set(delUri, png)
  const delLegacy = undatedPhoto(delUri)
  await put(envDel, delLegacy)
  const delBackup = await photoBackup(delLegacy, png)
  assert.equal(await envDel.library.deleteDrawing(delLegacy.sessionId), true)
  envDel.faults.readFails = (uri) => uri.startsWith(uploads)
  const delErr = await restore(envDel, delBackup).then(() => null, (cause: unknown) => cause)
  assert.ok(delErr instanceof DrawingBackupError && delErr.reason === 'unreadable-deleted' && delErr.unreadableRecoveryRecords === 0)
  const delProblem = transfer.backupProblem('restore', delErr)
  assert.deepEqual(delProblem, {
    title: 'Could not restore drawings',
    detail: 'Nothing was restored. A photo couldn’t be read. Try the same backup again.',
  })

  // 4. Unreadable recovery record still keeps its dedicated Recently Deleted message.
  const recordProblem = transfer.backupProblem('restore', new DrawingBackupError('unreadable-deleted', 1))
  assert.match(recordProblem.detail, /Recently Deleted/)

  // 5. #167-2: a restore that stops partway with a LibraryReplayRepairError (e.g. out of space or pending lesson)
  //    must tell the family to restore the same file again to finish the rest of the backup.
  const partialResult = {
    added: 1, updated: 0, unchanged: 0, skipped: 0, conflicts: 0, restartConflicts: 0,
    incomplete: 0, missingPhotos: 0, unfinished: 2, settingsFailed: false,
  }
  const fullStop = transfer.backupProblem('restore', new drawingBackupModelModule.DrawingRestoreWriteError(
    partialResult,
    { cause: new libraryReplayModule.LibraryReplayRepairError('insufficient-space', 'Not enough space') },
  ))
  assert.equal(fullStop.title, 'Restore stopped')
  assert.equal(fullStop.detail, 'Added 1 drawing. 2 drawings not restored yet. This device is full. Free up some space, then restore the same file again to finish.')

  const pendingStop = transfer.backupProblem('restore', new drawingBackupModelModule.DrawingRestoreWriteError(
    partialResult,
    { cause: new libraryReplayModule.LibraryReplayRepairError('pending-operation', 'Still finishing') },
  ))
  assert.equal(pendingStop.title, 'Restore stopped')
  assert.equal(pendingStop.detail, 'Added 1 drawing. 2 drawings not restored yet. We couldn’t finish checking your drawings. Wait a moment, then restore the same file again to finish.')
})

await test('PR #192 round 4 finding 1: persistent undecodable lesson photo defers only that lesson and restores the rest', async () => {
  const lessonSlot = 'lesson:simple/fish'
  const sticker = (uri: string) => ({ kind: 'image' as const, stickerId: 'shell', label: 'Shell', uri, x: 5, y: 5, width: 90, height: 90, rotation: 0, opacity: 1 })
  const baseLesson = { ...newDrawing({ kind: 'drawing', drawingId: 'fish', drawingName: 'Fish', drawingTheme: 'Ocean' }), sessionId: lessonSlot, title: 'Fish', createdAt: june(1), strokes: [ink('M 1 1 L 2 2')] }
  const env = nativeEnv()
  env.files.set(`${uploads}fish-a.png`, png)
  await put(env, { ...baseLesson, updatedAt: june(2), stickers: [sticker(`${uploads}fish-a.png`)] })
  env.kv.set(learningProgressKey, JSON.stringify({ version: 1, completedLessonIds: [], stepByLessonId: { 'simple/fish': 1 } }))

  // Backup has: (1) newer unrelated Fish attempt with a HEIC sticker (complete boxes, decoder rejects with no injected fault),
  // (2) ordinary drawing work-owl, (3) art favorite 'duck', and (4) lesson steps for both fish (4) and cat (2).
  const owl = drawing('work-owl', 'Owl', 'M 7 7 L 8 8', 3)
  const mixedBackup = await backupJson({
    drawings: [
      { ...baseLesson, createdAt: june(4), updatedAt: june(5), strokes: [ink('M 8 8 L 9 9')], stickers: [sticker(`${uploads}fish-b.heic`)] },
      owl,
    ],
    artFavorites: ['duck'],
    progress: { version: 1, completedLessonIds: [], stepByLessonId: { 'simple/fish': 4, 'simple/cat': 2 } },
  }, async () => ({ extension: 'heic', base64: heic }))

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const res = (await restore(env, mixedBackup))!
    assert.deepEqual([res.added, res.unchanged, res.deferred, res.unfinished], [attempt === 0 ? 1 : 0, attempt === 0 ? 0 : 1, 1, 0])
    const text = drawingRestoreText(res)
    assert.equal(text.title, 'Some things weren’t restored')
    assert.match(text.message, /1 drawing is still waiting because a photo couldn’t be opened\./)
    assert.match(text.message, /Try the same backup again\. If it still doesn’t come back, the photo may not open on this device\./)
    assert.doesNotMatch(text.message, /to finish|make a new backup/i)
  }
  // Ordinary drawing and favorite restored; deferred Fish lesson and its step stayed untouched; Cat step merged.
  assert.ok(await read(env, 'work-owl'), 'Ordinary drawing after deferred lesson still restores')
  assert.deepEqual(JSON.parse(env.kv.get(artFavoritesKey)!), ['duck'], 'Favorite after deferred lesson still restores')
  assert.equal((await read(env, lessonSlot))?.createdAt, june(1), 'Local Fish attempt stays untouched')
  assert.equal((await list(env)).length, 2, 'Only local Fish + restored Owl; no Fish B archive')
  assert.deepEqual(JSON.parse(env.kv.get(learningProgressKey)!).stepByLessonId, { 'simple/fish': 1, 'simple/cat': 2 }, 'Deferred lesson step is not overwritten by settings merge')

  // Live legacy copy-family deferral also isolates the drawing and finishes the rest of the backup.
  const legacyEnv = nativeEnv()
  const legacyUri = `${uploads}legacy-defer.png`
  legacyEnv.files.set(legacyUri, png)
  await put(legacyEnv, undatedPhoto(legacyUri))
  const legacyMixed = await backupJson({
    drawings: [undatedPhoto(legacyUri), owl],
    artFavorites: ['duck'],
  }, async () => ({ extension: 'png', base64: png }))
  legacyEnv.faults.readFails = (uri) => uri === legacyUri
  const legacyRes = (await restore(legacyEnv, legacyMixed))!
  assert.deepEqual([legacyRes.added, legacyRes.deferred, legacyRes.unfinished], [1, 1, 0])
  assert.ok(await read(legacyEnv, 'work-owl'))
  assert.deepEqual(JSON.parse(legacyEnv.kv.get(artFavoritesKey)!), ['duck'])
  legacyEnv.faults.readFails = undefined
  const legacyRetry = (await restore(legacyEnv, legacyMixed))!
  assert.deepEqual([legacyRetry.added, legacyRetry.unchanged, legacyRetry.deferred], [0, 2, undefined])
  assert.equal((await list(legacyEnv)).length, 2)
})

await test('PR #192 round 4 finding 2: unrelated takeover defers when archiving local slot depends on unknown photo identity', async () => {
  const lessonSlot = 'lesson:simple/fish'
  const sticker = (uri: string) => ({ kind: 'image' as const, stickerId: 'shell', label: 'Shell', uri, x: 5, y: 5, width: 90, height: 90, rotation: 0, opacity: 1 })
  const baseLesson = { ...newDrawing({ kind: 'drawing', drawingId: 'fish', drawingName: 'Fish', drawingTheme: 'Ocean' }), sessionId: lessonSlot, title: 'Fish', createdAt: june(1) }
  const slotUri = `${uploads}slot.png`
  const archUri = `${uploads}arch.png`
  const setupTakeover = async () => {
    const env = nativeEnv()
    env.files.set(slotUri, png)
    env.files.set(archUri, png)
    const fuller = { ...baseLesson, updatedAt: june(2), strokes: [ink('M 1 1 L 2 2'), ink('M 3 3 L 4 4')], stickers: [sticker(archUri)] }
    await put(env, { ...fuller, sessionId: lessonArchiveId(fuller) })
    await put(env, { ...baseLesson, updatedAt: june(3), strokes: [ink('M 1 1 L 2 2')], stickers: [sticker(slotUri)] })
    return env
  }
  const unrelatedWithOwl = await backupJson({
    drawings: [
      { ...baseLesson, createdAt: june(6), updatedAt: june(7), strokes: [ink('M 8 8 L 9 9')], stickers: [sticker(`${uploads}incoming.png`)] },
      drawing('work-owl', 'Owl', 'M 5 5 L 6 6', 4),
    ],
  }, async () => ({ extension: 'png', base64: png }))

  const clean = await setupTakeover()
  await restore(clean, unrelatedWithOwl)
  assert.equal((await list(clean)).length, 3, 'Clean restore: fuller archive + new slot + Owl (leaving slot covered)')

  const faulted = await setupTakeover()
  faulted.faults.readFails = (uri) => uri === slotUri
  const first = (await restore(faulted, unrelatedWithOwl))!
  assert.deepEqual([first.added, first.deferred], [1, 1], 'Defers Fish takeover while still restoring Owl')
  assert.equal((await list(faulted)).length, 3, 'No duplicate archive created during local slot read fault')
  faulted.faults.readFails = undefined
  const retry = (await restore(faulted, unrelatedWithOwl))!
  assert.deepEqual([retry.added, retry.unchanged, retry.deferred], [1, 1, undefined])
  assert.equal((await list(faulted)).length, 3, 'Clean retry matches one clean restore with no extra archive')
})

await test('PR #192 round 4 finding 3: PNG chunk walk rejects damaged boundaries and accepts valid PNG variants', async () => {
  const pngChunk = (type: string, data: Buffer) => {
    const head = Buffer.alloc(8)
    head.writeUInt32BE(data.length, 0)
    head.write(type, 4, 'latin1')
    return Buffer.concat([head, data, Buffer.alloc(4)])
  }
  const base = Buffer.from(png, 'base64')
  const sig = base.subarray(0, 8)
  const ihdr = Buffer.from(base.subarray(8, 33))
  const idat = base.subarray(33, -12)
  const iend = base.subarray(-12)

  // Damaged IDAT length (0x7fffffff) with intact IEND tail must be structurally incomplete.
  const badLen = Buffer.from(base)
  badLen.writeUInt32BE(0x7fffffff, 33)
  assert.equal(await isWhole(badLen, 'bad IDAT length'), false)

  // Damaged chunk type (non-ASCII-letter byte) must be structurally incomplete.
  const badType = Buffer.from(base)
  badType[37] = 0x00
  assert.equal(await isWhole(badType, 'bad chunk type'), false)

  // Non-zero IEND length must be structurally incomplete.
  const badIend = Buffer.concat([sig, ihdr, idat, pngChunk('IEND', Buffer.from([1]))])
  assert.equal(await isWhole(badIend, 'non-zero IEND'), false)

  // Valid PNG variants must remain structurally complete (memory + range reads).
  const interlacedIhdr = Buffer.from(ihdr)
  interlacedIhdr[20] = 1 // Adam7 interlace byte (IHDR data offset 12 -> byte 20 in chunk)
  const interlaced = Buffer.concat([sig, interlacedIhdr, idat, iend])
  const ancillary = Buffer.concat([
    sig, ihdr,
    pngChunk('sRGB', Buffer.from([0])),
    pngChunk('iCCP', Buffer.alloc(16, 1)),
    pngChunk('pHYs', Buffer.alloc(9, 1)),
    pngChunk('eXIf', Buffer.alloc(12, 2)),
    pngChunk('tEXt', Buffer.from('Title\0Fish')),
    pngChunk('iTXt', Buffer.from('Note\0\0\0\0\0Hi')),
    idat, iend,
  ])
  const splitIdat = Buffer.concat([sig, ihdr, ...Array.from({ length: 16 }, () => pngChunk('IDAT', Buffer.alloc(8192, 0x22))), iend])
  const apng = Buffer.concat([
    sig, ihdr,
    pngChunk('acTL', Buffer.alloc(8, 1)),
    pngChunk('fcTL', Buffer.alloc(26, 1)),
    idat,
    pngChunk('fcTL', Buffer.alloc(26, 2)),
    pngChunk('fdAT', Buffer.alloc(32, 3)),
    iend,
  ])
  const largeIdat = Buffer.concat([sig, ihdr, pngChunk('IDAT', Buffer.alloc(2 * 1024 * 1024, 0x33)), iend])
  const withPhoneTail = Buffer.concat([base, Buffer.alloc(10 * 1024, 0x44)])

  for (const [label, bytes] of Object.entries({ interlaced, ancillary, splitIdat, apng, largeIdat, withPhoneTail })) {
    assert.equal(await isWhole(bytes, label), true, label)
  }

  // #200: a 10 MB PNG written in small (8 KiB) chunks (common on Android) takes far fewer reads than 48 KiB windows (~214).
  const smallChunk = pngChunk('IDAT', Buffer.alloc(8192, 0x22))
  const tenMbSmallChunks = Buffer.concat([sig, ihdr, ...Array.from({ length: 1280 }, () => smallChunk), iend])
  assert.ok(tenMbSmallChunks.length > 10 * 1024 * 1024)
  let reads = 0
  const ok = await isCompleteImageFile(tenMbSmallChunks.length, async (position, length) => {
    reads += 1
    assert.ok(position >= 0 && length > 0 && position + length <= tenMbSmallChunks.length)
    return tenMbSmallChunks.subarray(position, position + length).toString('base64')
  })
  assert.equal(ok, true, '10 MB small-chunk PNG is complete')
  assert.ok(reads <= 20, `10 MB small-chunk PNG should take <= 20 reads (took ${reads})`)
  // Truncating inside the last IDAT still reports incomplete identically to in-memory validation.
  const truncatedTenMb = tenMbSmallChunks.subarray(0, tenMbSmallChunks.length - 20)
  assert.equal(await isWhole(truncatedTenMb, 'truncated 10 MB small-chunk PNG'), false)
})

await test('#200: omitted paperPhoto or permanently blocked skip does not advise retrying the same backup', async () => {
  const env = nativeEnv()
  const paperUri = `${docs}tracebuddy-keepsakes/paper.png`
  const stickerUri = `${uploads}sticker.png`
  env.files.set(paperUri, png)
  env.files.set(stickerUri, png)
  const sticker = { kind: 'image' as const, stickerId: 'shell', label: 'Shell', uri: stickerUri, x: 5, y: 5, width: 90, height: 90, rotation: 0, opacity: 1 }
  await put(env, { ...drawing('work-paper', 'Owl', 'M 1 1 L 2 2', 1), paperPhoto: { uri: paperUri }, stickers: [sticker] })
  const newerWithoutPaper = await backupJson({
    drawings: [{ ...drawing('work-paper', 'Owl', 'M 5 5 L 9 9', 3), stickers: [{ ...sticker, uri: `${uploads}incoming-sticker.png` }] }],
  }, async () => ({ extension: 'png', base64: png }))

  env.faults.readFails = (uri) => uri.startsWith(uploads)
  const res = (await restore(env, newerWithoutPaper))!
  assert.deepEqual([res.skipped, res.retryablePhotos, res.photoReadFailed], [1, undefined, undefined])
  const text = drawingRestoreText(res)
  assert.match(text.message, /make a new backup/i, 'New-backup advice must not be suppressed when paperPhoto was omitted')
  assert.doesNotMatch(text.message, /Try the same backup again/i, 'Retry advice must not appear when retrying cannot change the drawing')

  // Same when a backup permanently omits a known-readable local base photo (base64: null) and a sticker read also fails.
  const envMissingBase = nativeEnv()
  const localBase = `${uploads}local.png`
  envMissingBase.files.set(localBase, png)
  envMissingBase.files.set(stickerUri, png)
  await put(envMissingBase, { ...photoDrawing(1, 'M 1 1 L 2 2', localBase), stickers: [sticker] })
  const missingBaseBackup = await backupJson({
    drawings: [{ ...photoDrawing(3, 'M 5 5 L 9 9'), stickers: [{ ...sticker, uri: `${uploads}incoming-sticker.png` }] }],
  }, async (uri) => ({ extension: 'png', base64: uri.endsWith('incoming-sticker.png') ? png : null }))
  // Local base photo is readable; only the incoming sticker fails to read -> permanently blocked skip.
  envMissingBase.faults.readFails = (uri) => uri !== localBase && uri.startsWith(uploads)
  const missingRes = (await restore(envMissingBase, missingBaseBackup))!
  assert.deepEqual([missingRes.skipped, missingRes.retryablePhotos, missingRes.photoReadFailed], [1, undefined, undefined])
  assert.doesNotMatch(drawingRestoreText(missingRes).message, /Try the same backup again/i)
  assert.match(drawingRestoreText(missingRes).message, /make a new backup/i)

  // CodeRabbit #217 finding 1: when the local base photo itself hits a transient read failure (unknownHere),
  // it may turn out truncated/lost on retry, so retry advice MUST stay shown alongside new-backup advice.
  const envUnknownLocal = nativeEnv()
  envUnknownLocal.files.set(localBase, cutOff)
  await put(envUnknownLocal, photoDrawing(1, 'M 1 1 L 2 2', localBase))
  const omittedBaseOnly = await photoBackup(photoDrawing(3, 'M 5 5 L 9 9'), null)
  envUnknownLocal.faults.readFails = (uri) => uri === localBase
  const unknownLocalRes = (await restore(envUnknownLocal, omittedBaseOnly))!
  assert.deepEqual([unknownLocalRes.skipped, unknownLocalRes.retryablePhotos, unknownLocalRes.photoReadFailed], [1, undefined, true])
  const unknownLocalText = drawingRestoreText(unknownLocalRes)
  assert.match(unknownLocalText.message, /Try the same backup again/i, 'Keep retry advice when blocking local photo read failed transiently')
  assert.match(unknownLocalText.message, /make a new backup/i, 'Keep new-backup advice when backup omitted the base photo')
  // Once the read fault clears, retrying discovers local base is truncated (lost) and updates to the newer marks!
  envUnknownLocal.faults.readFails = undefined
  const unblockedRes = (await restore(envUnknownLocal, omittedBaseOnly))!
  assert.deepEqual([unblockedRes.updated, unblockedRes.skipped, unblockedRes.incomplete], [1, 0, 1])
  assert.deepEqual((await photoOf(envUnknownLocal)).ink, ['M 5 5 L 9 9'])

  // When a backup has BOTH the omitted-paperPhoto drawing AND a separate retryable drawing,
  // retry copy refers only to the 1 waiting drawing ("it"), alongside new-backup advice.
  const envMixed = nativeEnv()
  envMixed.files.set(paperUri, png)
  envMixed.files.set(stickerUri, png)
  envMixed.files.set(`${uploads}local.png`, png)
  await put(envMixed, { ...drawing('work-paper', 'Owl', 'M 1 1 L 2 2', 1), paperPhoto: { uri: paperUri }, stickers: [sticker] })
  await put(envMixed, photoDrawing(1, 'M 1 1 L 2 2'))
  const mixedBackup = await backupJson({
    drawings: [
      { ...drawing('work-paper', 'Owl', 'M 5 5 L 9 9', 3), stickers: [{ ...sticker, uri: `${uploads}incoming-sticker.png` }] },
      photoDrawing(3, 'M 5 5 L 9 9', `${uploads}incoming-photo.png`),
    ],
  }, async () => ({ extension: 'png', base64: png }))
  envMixed.faults.readFails = (uri) => uri.startsWith(uploads)
  const mixedRes = (await restore(envMixed, mixedBackup))!
  assert.deepEqual([mixedRes.skipped, mixedRes.retryablePhotos, mixedRes.photoReadFailed], [2, 1, true])
  const mixedText = drawingRestoreText(mixedRes)
  assert.match(mixedText.message, /Try the same backup again\. If it still doesn’t come back, the photo may not open on this device\./)
  assert.match(mixedText.message, /make a new backup/i)
})

await test('#200: deferred older-app unfinished Draw again on an empty device excludes its lesson step from settings merge (drawingBackupModel.ts:633)', async () => {
  const lessonSlot = 'lesson:simple/fish'
  const sticker = (uri: string) => ({ kind: 'image' as const, stickerId: 'shell', label: 'Shell', uri, x: 5, y: 5, width: 90, height: 90, rotation: 0, opacity: 1 })
  const finishedLesson: SavedPracticeSession = {
    ...newDrawing({ kind: 'drawing', drawingId: 'fish', drawingName: 'Fish', drawingTheme: 'Ocean' }),
    sessionId: lessonSlot, title: 'Fish', createdAt: june(1), updatedAt: june(2),
    strokes: [ink('M 1 1 L 2 2')], stickers: [sticker(`${uploads}shell.png`)],
    lessonFinished: true, finishedAt: june(2),
  }
  // Archive saved from the unfinished Draw again (ID carries endedAt = june(2)), with an earlier updatedAt
  // (e.g. device clock moved back) so the leftover slot is newer and triggers reconcile's unknown-photo skip.
  const archive: SavedPracticeSession = { ...finishedLesson, sessionId: lessonArchiveId(finishedLesson), updatedAt: june(1) }
  // Older app backup (no envelopeVersion, no lessonAttempts) containing the unfinished Draw again (step 0)
  // plus an unrelated lesson step (simple/cat: 2).
  const built = JSON.parse(await backupJson({
    drawings: [finishedLesson, archive],
    progress: { version: 1, completedLessonIds: ['simple/fish'], stepByLessonId: { 'simple/fish': 0, 'simple/cat': 2 } },
  }, async () => ({ extension: 'png', base64: png })))
  delete built.envelopeVersion
  delete built.lessonAttempts
  const olderUnfinishedBackup = JSON.stringify(built)

  // Empty local device (no Fish drawing, no Fish attempt record, no damagedLessons).
  const env = nativeEnv()
  env.faults.decodeFails = (uri) => uri.startsWith(uploads)
  const deferredRes = (await restore(env, olderUnfinishedBackup))!
  assert.deepEqual([deferredRes.deferred, deferredRes.unfinished], [2, 0], 'Unfinished Draw again defers when photo decodability is unknown')
  assert.deepEqual(await list(env), [], 'No Fish drawings written while deferred')
  const progressAfterDefer = JSON.parse(env.kv.get(learningProgressKey)!)
  assert.deepEqual(progressAfterDefer.stepByLessonId, { 'simple/cat': 2 },
    'Deferred lesson step must stay out of stepByLessonId even when local device has no drawings for that lesson')

  // Clean retry settles identically to a single clean restore on an empty device.
  env.faults.decodeFails = undefined
  const clean = nativeEnv()
  await restore(clean, olderUnfinishedBackup)
  const retryRes = (await restore(env, olderUnfinishedBackup))!
  assert.equal(retryRes.deferred, undefined)
  assert.deepEqual((await list(env)).map(({ sessionId }) => sessionId).sort(), (await list(clean)).map(({ sessionId }) => sessionId).sort())
  assert.deepEqual(JSON.parse(env.kv.get(learningProgressKey)!).stepByLessonId, JSON.parse(clean.kv.get(learningProgressKey)!).stepByLessonId)
})

await test('PR #192 round 4 finding 5: persistent decoder rejection on ordinary drawings does not promise retry will finish', async () => {
  // New HEIC drawing, newer HEIC over local, and decoder-rejected local with older backup.
  const heicBackup = await backupJson({
    drawings: [photoDrawing(3, 'M 5 5 L 9 9', `${uploads}photo.heic`)],
  }, async () => ({ extension: 'heic', base64: heic }))

  const emptyEnv = nativeEnv()
  const added = (await restore(emptyEnv, heicBackup))!
  const addedText = drawingRestoreText(added)
  assert.match(addedText.message, /Try the same backup again\. If it still doesn’t come back, the photo may not open on this device\./)
  assert.doesNotMatch(addedText.message, /to finish|make a new backup/i)

  const localEnv = nativeEnv()
  localEnv.files.set(`${uploads}local.png`, png)
  await put(localEnv, photoDrawing(1, 'M 1 1 L 2 2'))
  const skipped = (await restore(localEnv, heicBackup))!
  const skippedText = drawingRestoreText(skipped)
  assert.match(skippedText.message, /Try the same backup again\. If it still doesn’t come back, the photo may not open on this device\./)
  assert.doesNotMatch(skippedText.message, /to finish|make a new backup/i)
})

await test('a newer backup repairs a missing photo even when a sticker it adds has none', async () => {
  const env = nativeEnv()
  await put(env, photoDrawing(1, 'M 1 1 L 2 2', `${uploads}gone.png`))
  const newer = photoDrawing(3, 'M 5 5 L 9 9')
  newer.stickers = [{ kind: 'image', stickerId: 'new', label: 'Photo', uri: `${uploads}sticker.png`, x: 1, y: 1, width: 80, height: 80, rotation: 0, opacity: 1 }]
  const json = await backupJson({ drawings: [newer] }, async (uri) => ({ extension: 'png', base64: uri.endsWith('sticker.png') ? null : png }))
  const result = await restore(env, json)
  assert.deepEqual([result?.updated, result?.skipped, result?.incomplete, result?.missingPhotos], [1, 0, 1, 1])
  assert.deepEqual(await photoOf(env), { ink: ['M 5 5 L 9 9'], bytes: png })
  // The same sticker, once it is here with its photo, is still protected.
  const local = await read(env, 'work-photo')
  env.files.set(local!.stickers[0].uri!, png)
  const later = await backupJson({ drawings: [{ ...newer, updatedAt: june(4) }] }, async (uri) => ({ extension: 'png', base64: uri.endsWith('sticker.png') ? null : png }))
  assert.equal((await restore(env, later))?.skipped, 1)
})

await test('photo text that isn’t valid base64 counts as damaged instead of refusing the whole backup', async () => {
  const backup = JSON.parse(await photoBackup(photoDrawing(1, 'M 1 1 L 2 2'), png))
  backup.images = [{ extension: 'png', base64: png.slice(0, 41) }]
  assert.deepEqual(parseDrawingBackup(JSON.stringify(backup)).images, [{ extension: 'png', base64: null }])
})

await test('restoring an older backup twice keeps latest edits, favorites, progress and the local style', async () => {
  const env = nativeEnv()
  const older = [drawing('work-a', 'Owl', 'M 3 3 L 4 4', 1), drawing('work-b', 'Crab', 'M 6 6 L 7 7', 1)]
  await put(env, { ...older[0], updatedAt: june(5), strokes: [...older[0].strokes, ink('M 8 8 L 9 9')] })
  await put(env, older[1])
  await put(env, drawing('work-c', 'Bunny', 'M 2 2 L 3 3', 1))
  env.kv.set(artFavoritesKey, JSON.stringify(['owl']))
  env.kv.set(whoIsDrawingKey, 'detailed')
  env.kv.set(learningProgressKey, JSON.stringify({ version: 1, completedLessonIds: ['easy-flower'], stepByLessonId: {} }))
  const json = await backupJson({ drawings: older, artFavorites: ['duck'] })
  for (let attempt = 0; attempt < 2; attempt += 1) {
    assert.deepEqual(await restore(env, json), {
      added: 0, updated: 0, unchanged: 2, skipped: 0, conflicts: 0, restartConflicts: 0, incomplete: 0, missingPhotos: 0, unfinished: 0, settingsFailed: false,
    })
  }
  assert.deepEqual(await names(env), ['Bunny', 'Crab', 'Owl'])
  assert.deepEqual(await inkOf(env, 'Owl'), [['M 3 3 L 4 4', 'M 8 8 L 9 9']])
  assert.deepEqual(JSON.parse(env.kv.get(artFavoritesKey)!), ['owl', 'duck'])
  assert.equal(env.kv.get(whoIsDrawingKey), 'detailed')
  assert.deepEqual(JSON.parse(env.kv.get(learningProgressKey)!).completedLessonIds, ['easy-flower'])
})

await test('a favorites failure is reported apart from the drawings, and a retry finishes it', async () => {
  const env = nativeEnv()
  const json = await backupJson({ drawings: [drawing('work-a', 'Owl', 'M 3 3 L 4 4', 1)], artFavorites: ['duck'] })
  const set = env.kv.set.bind(env.kv)
  env.kv.set = (key, value) => {
    if (key === artFavoritesKey) throw new Error('injected quota')
    return set(key, value)
  }
  const result = await restore(env, json)
  assert.deepEqual([result?.added, result?.settingsFailed], [1, true])
  env.kv.set = set
  const retried = await restore(env, json)
  assert.deepEqual([retried?.added, retried?.unchanged, retried?.settingsFailed], [0, 1, false])
  assert.deepEqual(JSON.parse(env.kv.get(artFavoritesKey)!), ['duck'])
})

await test('Grown-ups names each outcome and the next step', async () => {
  const none = { added: 0, updated: 0, unchanged: 0, skipped: 0, conflicts: 0, restartConflicts: 0, incomplete: 0, missingPhotos: 0, unfinished: 0, settingsFailed: false }
  assert.deepEqual(drawingRestoreText(none), { title: 'Restore complete', message: 'There were no drawings to add.' })
  assert.deepEqual(drawingRestoreText({ ...none, added: 1, updated: 2, unchanged: 3 }),
    { title: 'Restore complete', message: 'Added 1 drawing. Updated 2 drawings. Kept 3 drawings already on this device.' })
  const gaps = drawingRestoreText({ ...none, skipped: 1, incomplete: 2, missingPhotos: 3, settingsFailed: true })
  assert.equal(gaps.title, 'Some things weren’t restored')
  for (const part of [/Skipped 1 drawing/, /on this device is safe/, /a photo in the backup is missing or unreadable/, /2 drawings here have a missing or unreadable photo/, /3 photos/, /Favorites and lesson progress/, /same file again/, /make a new backup/]) {
    assert.match(gaps.message, part)
  }
  assert.match(drawingRestoreDetails({ ...none, added: 1, unfinished: 2 }), /Added 1 drawing\. 2 drawings not restored yet\./)
})

if (failed.length) {
  console.error(`${failed.length} of ${passed.length + failed.length} restore cases failed:\n\n${failed.join('\n\n')}`)
  process.exit(1)
}
console.log(`Drawing restore: ${passed.length} cases passed`)
