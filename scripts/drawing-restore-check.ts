// Restoring a backup over work already on this device (#91), through the real drawingBackup.ts and nativeStorage.ts over
// in-memory fakes. Colliding legacy IDs keep both drawings, a missing or damaged photo never replaces a readable drawing,
// and repeated or interrupted restores never duplicate or erase anything. Synthetic data only.
import assert from 'node:assert/strict'
import type { PracticeStroke, SavedPracticeSession } from '../mobile/practiceStorageModel'
import { undatedDrawingTime } from '../mobile/practiceStorageModel'
import { DrawingRestoreWriteError, parseDrawingBackup } from '../mobile/src/data/drawingBackupModel'
import { drawingRecordFileName } from '../mobile/src/data/drawingRecords'
import { newDrawing } from '../mobile/src/data/drawingSession'
import { historicalLegacyPracticeSessionId } from '../mobile/src/data/legacyPractice'
import { drawingRestoreDetails, drawingRestoreText } from '../mobile/src/data/drawingRestoreText'
import { isCompleteImage } from '../mobile/src/data/imageCompleteness'
import { normalizePreviousWorkSession } from '../mobile/src/data/previousWork'
import { artFavoritesKey, learningProgressKey, legacyPracticeAutosavePrefix, whoIsDrawingKey } from '../mobile/src/data/storageKeys'
import { gif, heic, jpeg, jpegWithPreview, png, webp } from './image-fixtures'
import { backupJson, docs, nativeEnv, recordRoot, withinTurns } from './native-storage-fakes'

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
  const numbered = copies.find(({ sessionId }) => sessionId.endsWith('-2'))!
  const plain = { ...numbered, sessionId: numbered.sessionId.slice(0, -2) }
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

await test('a photo file that can’t be read counts as missing and doesn’t stop the restore', async () => {
  const env = nativeEnv()
  env.files.set(`${uploads}local.png`, png)
  env.faults.readFails = (uri) => uri === `${uploads}local.png`
  await put(env, photoDrawing(5, 'M 5 5 L 9 9'))
  assert.equal((await restore(env, await photoBackup(photoDrawing(2, 'M 1 1 L 2 2'), png)))?.updated, 1)
  assert.deepEqual(await photoOf(env), { ink: ['M 5 5 L 9 9'], bytes: png })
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
      added: 0, updated: 0, unchanged: 2, skipped: 0, incomplete: 0, missingPhotos: 0, unfinished: 0, settingsFailed: false,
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
  const none = { added: 0, updated: 0, unchanged: 0, skipped: 0, incomplete: 0, missingPhotos: 0, unfinished: 0, settingsFailed: false }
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
