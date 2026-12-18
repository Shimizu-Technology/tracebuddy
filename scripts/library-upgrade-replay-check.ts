// Regression cases for the five #139 failures reproduced at 366ff7a: colliding legacy IDs and Delete, a durable
// alias retirement on the settled path, the previous app's custom source ID, a published conflict copy after a
// crash, and Clear all with abandoned staging. Synthetic drawings only.
import assert from 'node:assert/strict'
import type { PracticeStroke, SavedPracticeSession } from '../mobile/practiceStorageModel'
import { newDrawing } from '../mobile/src/data/drawingSession'
import { historicalLegacyPracticeSessionId, legacyPracticeSessionId, normalizeLegacyPracticeAutosave } from '../mobile/src/data/legacyPractice'
import { upgradeCopyPrefix } from '../mobile/src/data/legacyUpgradeReplay'
import { previousWorkSessionKey } from '../mobile/src/data/previousWork'
import { legacyPracticeAutosavePrefix } from '../mobile/src/data/storageKeys'

import { harness } from './library-storage-harness'

const passed: string[] = []
const failed: string[] = []

async function test(name: string, run: () => Promise<void>) {
  try {
    await run()
    passed.push(name)
  } catch (error) {
    failed.push(`${name}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

async function outcome<T>(promise: Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> {
  try { return { ok: true, value: await promise } } catch (error) { return { ok: false, error } }
}

const june1 = '2025-06-01T12:00:00.000Z'
const june2 = '2025-06-02T12:00:00.000Z'
const june3 = '2025-06-03T12:00:00.000Z'
const original = 'M 10 10 L 20 20'
const edited = 'M 30 30 L 40 40'
const curve = 'M 10 10 L 20 40 L 35 70 L 50 20'
const size = { width: 1000, height: 1000 }
const small = { width: 500, height: 800 }
const stroke = (path: string, width = 4): PracticeStroke => ({ path, color: '#18243A', width, opacity: 1, mode: 'draw' })
const butterfly = { drawingId: 'butterfly', drawingName: 'Butterfly' }
const fish = { drawingId: 'fish', drawingName: 'Fish' }
type H = ReturnType<typeof harness>

/** `updatedAt` null: an undated row. */
function legacyRow(path = original, updatedAt: string | null = june1, picture: { drawingId: string; drawingName: string } = butterfly) {
  return JSON.stringify({ ...picture, ...(updatedAt === null ? {} : { updatedAt }), strokes: [stroke(path)] })
}

function drawing(id: string, path: string, updatedAt: string): SavedPracticeSession {
  return {
    ...newDrawing({ kind: 'drawing', drawingId: 'butterfly', drawingName: 'Butterfly', drawingTheme: 'Animals' }),
    sessionId: id, createdAt: updatedAt, updatedAt, strokes: [stroke(path)],
  }
}

const pictures = async (h: H) => {
  const store = h.boot()
  return (await store.queuePreviousWorkWrite(() => store.readSessionsInQueue()))
    .map((item) => `${item.source.drawingName}:${item.strokes.map((s) => s.path).join('|')}`).sort()
}
async function twice(h: H, label: string, canvas = size) {
  const first = await h.gallery(h.boot(), canvas)
  const second = await h.gallery(h.boot(), canvas)
  assert.deepEqual(second.ids, first.ids, `${label}: relaunch is stable`)
  return first
}
const legacyKeys = (h: H) => [...h.kv.keys()].filter((key) => key.startsWith(legacyPracticeAutosavePrefix))
const deleteSession = (h: H, id: string) => {
  const store = h.boot()
  return store.queuePreviousWorkWrite(() => store.deleteSessionInQueue(id))
}

// 150 lowercase letters fit a record filename, so the canonical and historical IDs are the same truncated prefix.
const xs = 'x'.repeat(150)
const kA = `${legacyPracticeAutosavePrefix}${xs}a`
const kB = `${legacyPracticeAutosavePrefix}${xs}b`
const kShort = `${legacyPracticeAutosavePrefix}${xs}`
const shared = legacyPracticeSessionId(kA)

await test('rows whose IDs collide stay two visible drawings, in either order', async () => {
  assert.equal(shared, legacyPracticeSessionId(kB))
  assert.equal(shared, historicalLegacyPracticeSessionId(kB))
  assert.equal(shared, legacyPracticeSessionId(kShort), 'A shorter key shares the same ID')
  const collisions: Array<[string, string]> = [[kA, kB], [kB, kA], [kShort, kA], [kA, kShort]]
  for (const [first, second] of collisions) {
    const label = `${first.length}/${first.slice(-1)} then ${second.length}/${second.slice(-1)}`
    const h = harness()
    h.kv.set(first, legacyRow(original, june1))
    h.kv.set(second, legacyRow(curve, june2, fish))
    const view = await twice(h, label)
    assert.equal(view.ids.length, 2, `${label}: both drawings show`)
    assert.equal(view.reports, 0, `${label}: nothing reported`)
    assert.deepEqual(h.replayNames('repair'), [], `${label}: nothing hidden`)
    assert.deepEqual(await pictures(h), [`Butterfly:${original}`, `Fish:${curve}`], `${label}: both pictures readable`)
    assert.deepEqual(legacyKeys(h), [], `${label}: both rows retired`)
    // Deleting one leaves the other across relaunch.
    await deleteSession(h, shared)
    const after = await twice(h, `${label} after Delete`)
    assert.equal(after.ids.length, 1, `${label}: the other drawing stays`)
  }
})

await test('Delete of a drawing at a shared ID keeps another key\'s unreadable row', async () => {
  for (const order of ['a first', 'b first'] as const) {
    const h = harness()
    if (order === 'a first') h.kv.set(kA, legacyRow(original, june1))
    h.kv.set(kB, '{')
    if (order === 'b first') h.kv.set(kA, legacyRow(original, june1))
    const view = await h.gallery(h.boot())
    assert.deepEqual(view.ids, [shared], `${order}: the readable drawing shows`)
    assert.ok(view.reports > 0, `${order}: the unreadable row is reported`)
    await deleteSession(h, shared)
    assert.equal(h.kv.get(kB), '{', `${order}: the other key's bytes are kept`)
    const relaunch = await h.gallery(h.boot())
    assert.deepEqual(relaunch.ids, [], `${order}: Delete stays deleted`)
    assert.ok(relaunch.reports > 0, `${order}: still reported`)
  }
})

await test('sanitization collisions keep both drawings and Delete only its own row', async () => {
  const spaced = `${legacyPracticeAutosavePrefix}a b`
  const underscored = `${legacyPracticeAutosavePrefix}a_b`
  assert.equal(legacyPracticeSessionId(spaced), legacyPracticeSessionId(underscored))
  for (const [first, second] of [[spaced, underscored], [underscored, spaced]]) {
    const h = harness()
    h.kv.set(first, legacyRow(original, june1))
    h.kv.set(second, legacyRow(curve, june2, fish))
    const view = await twice(h, `${first} first`)
    assert.equal(view.ids.length, 2, `${first} first: both show`)
    assert.deepEqual(h.replayNames('repair'), [])
    assert.deepEqual(await pictures(h), [`Butterfly:${original}`, `Fish:${curve}`])
  }
  // A torn row at the other spelling survives Delete of the readable one.
  const h = harness()
  h.kv.set(underscored, legacyRow(original, june1))
  h.kv.set(spaced, '{')
  await h.gallery(h.boot())
  await deleteSession(h, legacyPracticeSessionId(underscored))
  assert.equal(h.kv.get(spaced), '{')
})

await test('an ID only one key can produce keeps the newer-wins rule and Delete retires its row', async () => {
  const aKey = `${legacyPracticeAutosavePrefix}a`
  const a = legacyPracticeSessionId(aKey)
  const h = harness()
  h.records.set(h.fileOf(a), JSON.stringify(drawing(a, original, june1)))
  h.kv.set(aKey, legacyRow(edited, june2))
  assert.deepEqual((await twice(h, 'short key')).ids, [a])
  assert.equal(JSON.parse(h.records.get(h.fileOf(a))!).strokes[0].path, edited)
  assert.equal(h.replayNames('repair').length, 1, 'The older one is kept for repair as before')
  // Delete of an owned ID still removes its own row even when it is unreadable.
  const torn = harness()
  torn.records.set(torn.fileOf(a), JSON.stringify(drawing(a, original, june1)))
  torn.kv.set(aKey, '{')
  await torn.gallery(torn.boot())
  await deleteSession(torn, a)
  assert.equal(torn.kv.has(aKey), false)
})

// 150 uppercase letters then b: the record filename needs the hashed canonical form, and the historical ID keeps
// only the first 150 characters.
const longKey = `${legacyPracticeAutosavePrefix}${'X'.repeat(150)}b`
const hist = historicalLegacyPracticeSessionId(longKey)!
const canonicalId = legacyPracticeSessionId(longKey)

await test('failed staging holds the older tile and stale Delete cannot erase unseen ink', async () => {
  const key = `${legacyPracticeAutosavePrefix}a`
  const id = legacyPracticeSessionId(key)
  for (const date of [june1, june2]) {
    const h = harness()
    const raw = legacyRow(edited, date)
    h.records.set(h.fileOf(id), JSON.stringify(drawing(id, original, june1)))
    h.kv.set(key, raw)
    h.faults.replayWriteFails = (path) => path.startsWith('staging/')
    const first = await h.gallery(h.boot())
    assert.ok(first.reports > 0)
    assert.deepEqual(first.ids, [])
    assert.equal(h.replayNames('intents').length, 0)
    await assert.rejects(deleteSession(h, id), 'a stale menu also waits for reconciliation')
    assert.equal(h.kv.get(key), raw)
    assert.ok(h.records.has(h.fileOf(id)))
    h.faults.replayWriteFails = undefined
    assert.equal((await twice(h, 'after failed staging')).ids.length, date === june1 ? 2 : 1)
    assert.ok((await pictures(h)).includes(`Butterfly:${edited}`))
  }
})

for (const fault of ['alias', 'target', 'earlier intent'] as const) {
  await test(`a blocked ${fault} before publication keeps Delete from reviving a two-point drawing`, async () => {
    const h = harness()
    const raw = legacyRow(original, june2)
    const converted = normalizeLegacyPracticeAutosave(JSON.parse(raw), longKey, small)!
    h.kv.set(previousWorkSessionKey(hist), JSON.stringify({ ...converted, sessionId: hist }))
    h.records.set(h.fileOf('independent'), JSON.stringify(drawing('independent', edited, june3)))
    const aKey = `${legacyPracticeAutosavePrefix}a`
    const earlier = fault === 'earlier intent'
    if (earlier) {
      // Queue another row first. Its failed retirement prevents inspection of the two-point drawing.
      h.kv.set(aKey, legacyRow(edited, june1, fish))
      h.faults.aliasRemoveFails = (key) => key === aKey
    }
    h.kv.set(longKey, raw)
    const failedKey = fault === 'alias' ? longKey : previousWorkSessionKey(hist)
    let failed = false
    h.faults.aliasReadFails = (key) => {
      if (earlier || failed || key !== failedKey) return false
      failed = true
      return true
    }
    const first = await h.gallery(h.boot(), small)
    assert.ok(first.reports > 0)
    assert.equal(h.replayNames('intents').length, earlier ? 1 : 0)
    if (earlier) {
      assert.deepEqual((await h.gallery(h.boot(), small)).ids, ['independent'])
      h.faults.aliasRemoveFails = undefined
    } else assert.ok(failed)
    assert.deepEqual(first.ids, ['independent'], 'only the possible alias waits for Retry')
    assert.ok((await h.gallery(h.boot(), small)).ids.includes(hist))
    assert.equal(h.kv.has(longKey), false)
    await deleteSession(h, hist)
    assert.deepEqual((await twice(h, 'after Retry and Delete', small)).ids, earlier ? ['independent', legacyPracticeSessionId(aKey)].sort() : ['independent'])
  })
}

await test('a settled row whose alias removal fails holds its drawing until retirement verifies', async () => {
  assert.notEqual(hist, canonicalId)
  for (const fault of ['throws', 'ignored'] as const) {
    const h = harness()
    const raw = legacyRow(original, june2)
    const converted = normalizeLegacyPracticeAutosave(JSON.parse(raw), longKey, small)!
    h.kv.set(previousWorkSessionKey(hist), JSON.stringify({ ...converted, sessionId: hist }))
    h.kv.set(longKey, raw)
    if (fault === 'throws') h.faults.aliasRemoveFails = (key) => key === longKey
    else h.faults.aliasRemoveIgnored = (key) => key === longKey
    const view = await h.gallery(h.boot(), small)
    assert.ok(view.reports > 0, `${fault}: reported`)
    assert.deepEqual(view.ids, [], `${fault}: no deletable tile while its row can return`)
    assert.equal(h.replayNames('intents').length, 1, `${fault}: the retirement is durable`)
    // Lift the fault, delete in the same store, relaunch at the same size.
    h.faults.aliasRemoveFails = undefined
    h.faults.aliasRemoveIgnored = undefined
    await deleteSession(h, hist)
    assert.equal(h.kv.has(longKey), false, `${fault}: the alias is gone`)
    const relaunch = await twice(h, `${fault} relaunch`, small)
    assert.deepEqual(relaunch.ids, [], `${fault}: Delete stays deleted`)
    assert.deepEqual(h.replayNames('intents'), [])
  }
  // Without Delete, lifting the fault shows the one drawing and retires the row.
  const kept = harness()
  const raw = legacyRow(original, june2)
  kept.kv.set(previousWorkSessionKey(hist), JSON.stringify({ ...normalizeLegacyPracticeAutosave(JSON.parse(raw), longKey, small)!, sessionId: hist }))
  kept.kv.set(longKey, raw)
  kept.faults.aliasRemoveFails = (key) => key === longKey
  await kept.gallery(kept.boot(), small)
  kept.faults.aliasRemoveFails = undefined
  assert.deepEqual((await twice(kept, 'lifted', small)).ids, [hist])
  assert.equal(kept.kv.has(longKey), false)
  // A distinct edit at the historical ID is still a separate drawing.
  const variant = harness()
  const upgraded = normalizeLegacyPracticeAutosave(JSON.parse(raw), longKey, small)!
  variant.kv.set(previousWorkSessionKey(hist), JSON.stringify({ ...upgraded, sessionId: hist, strokes: [stroke(edited)] }))
  variant.kv.set(longKey, raw)
  assert.equal((await twice(variant, 'variant', small)).ids.length, 2)
})

function previousAppRecord(key: string, raw: string, dates?: string) {
  const id = historicalLegacyPracticeSessionId(key)!
  const upgraded = normalizeLegacyPracticeAutosave(JSON.parse(raw), key, size)!
  assert.equal(upgraded.source.kind, 'custom')
  return {
    ...upgraded,
    sessionId: id,
    ...(dates ? { createdAt: dates, updatedAt: dates } : {}),
    source: { ...upgraded.source, drawingId: `${id}-source` },
  }
}

await test('the previous app\'s custom and upload source IDs are recognized as the same row', async () => {
  const custom = { drawingId: 'my-custom', drawingName: 'Alex' }
  const uploadKey = `${legacyPracticeAutosavePrefix}uploaded_${'X'.repeat(150)}b`
  const cases: Array<[string, string, string, string | undefined]> = [
    ['custom', longKey, legacyRow(curve, june2, custom), undefined],
    ['upload', uploadKey, legacyRow(curve, june2, { drawingId: 'photo-1', drawingName: 'Photo' }), undefined],
    ['generated dates', longKey, legacyRow(curve, null, custom), june2],
  ]
  for (const [label, key, raw, dates] of cases) {
    const id = historicalLegacyPracticeSessionId(key)!
    assert.notEqual(id, legacyPracticeSessionId(key), `${label}: the IDs differ`)
    const h = harness()
    const record = previousAppRecord(key, raw, dates)
    h.kv.set(previousWorkSessionKey(id), JSON.stringify(record))
    h.kv.set(key, raw)
    const view = await twice(h, label)
    assert.deepEqual(view.ids, [id], `${label}: one tile`)
    assert.equal(view.reports, 0)
    assert.equal(h.kv.get(previousWorkSessionKey(id)), JSON.stringify(record), `${label}: saved record kept`)
    assert.equal(h.kv.has(key), false, `${label}: alias retired`)
    assert.deepEqual(h.replayNames('repair'), [])
  }
  // Any other source difference is a different drawing.
  const raw = legacyRow(curve, june2, custom)
  const record = previousAppRecord(longKey, raw)
  for (const [label, source] of [
    ['other name', { ...record.source, drawingName: 'Sam' }],
    ['other ID', { ...record.source, drawingId: 'legacy-other-source' }],
    ['other theme', { ...record.source, drawingTheme: 'Elsewhere' }],
  ] as const) {
    const h = harness()
    h.kv.set(previousWorkSessionKey(hist), JSON.stringify({ ...record, source }))
    h.kv.set(longKey, raw)
    assert.equal((await twice(h, label)).ids.length, 2, `${label}: both kept`)
  }
  // The fallback is only the historical ID's own: the canonical ID with that source is not this row's.
  const h = harness()
  h.records.set(h.fileOf(canonicalId), JSON.stringify({ ...record, sessionId: canonicalId }))
  h.kv.set(longKey, raw)
  assert.equal((await twice(h, 'canonical')).ids.length, 2, 'An unproven source at the canonical ID is kept beside it')
})

function threeVersions() {
  const h = harness()
  h.records.set(h.fileOf(canonicalId), JSON.stringify(drawing(canonicalId, original, june1)))
  h.kv.set(previousWorkSessionKey(hist), JSON.stringify(drawing(hist, edited, june3)))
  h.kv.set(longKey, legacyRow(curve, june2))
  h.faults.aliasRemoveFails = (key) => key === longKey
  return h
}
const copyFiles = (h: H) => [...h.records.keys()].filter((name) => name.startsWith(h.fileOf(upgradeCopyPrefix).slice(0, -'.json'.length)))

await test('a published conflict copy finishes after a stop past alias removal without another repair write', async () => {
  const h = threeVersions()
  assert.ok((await h.gallery(h.boot())).reports > 0)
  assert.equal(copyFiles(h).length, 1, 'The visible copy is published')
  assert.equal(h.replayNames('intents').length, 1, 'The intent is pending')
  h.kv.delete(longKey)
  h.faults.aliasRemoveFails = undefined
  h.faults.replayWriteFails = (path) => path.startsWith('repair/')
  const view = await twice(h, 'after stop')
  assert.equal(view.ids.length, 3, 'All three committed versions show')
  assert.equal(view.reports, 0)
  assert.deepEqual(h.replayNames('intents'), [])
  assert.deepEqual(h.replayNames('repair'), [])
  assert.deepEqual(await pictures(h), [`Butterfly:${curve}`, `Butterfly:${edited}`, `Butterfly:${original}`].sort())

  // A copy that doesn't match is not taken as published: the input still goes to repair, and nothing is replaced.
  const changed = threeVersions()
  await changed.gallery(changed.boot())
  const [file] = copyFiles(changed)
  const tampered = JSON.stringify({ ...JSON.parse(changed.records.get(file)!), strokes: [stroke('M 1 1 L 2 2')] })
  changed.records.set(file, tampered)
  changed.kv.delete(longKey)
  changed.faults.aliasRemoveFails = undefined
  changed.faults.replayWriteFails = (path) => path.startsWith('repair/')
  assert.ok((await changed.gallery(changed.boot())).reports > 0, 'A mismatching copy still needs its repair write')
  assert.equal(changed.records.get(file), tampered, 'The mismatching copy is not replaced')
  assert.equal(changed.replayNames('intents').length, 1)
  changed.faults.replayWriteFails = undefined
  await changed.gallery(changed.boot())
  assert.equal(changed.replayNames('repair').length, 1, 'Once writable, the input is kept for repair')
  assert.deepEqual(changed.replayNames('intents'), [])

  // Without the copy (as if an earlier build ran and removed the row), the earlier rule applies: repair keeps it.
  const gone = threeVersions()
  await gone.gallery(gone.boot())
  for (const name of copyFiles(gone)) gone.records.delete(name)
  gone.kv.delete(longKey)
  gone.faults.aliasRemoveFails = undefined
  assert.equal((await twice(gone, 'copy gone')).ids.length, 2)
  assert.equal(gone.replayNames('repair').length, 1)
})

await test('Clear all verifies abandoned staging is gone and keeps Retry on a failed or silent removal', async () => {
  for (const fault of ['recordRemoveFails', 'recordRemoveIgnored'] as const) {
    const h = harness()
    h.records.set(`${h.fileOf('orphan')}.pending`, JSON.stringify(drawing('orphan', edited, june1)))
    h.faults[fault] = true
    assert.equal((await outcome(h.appDeleteAll(h.boot()))).ok, false, `${fault}: Clear all reports failure`)
    assert.ok(h.replayFiles.has('clear.json'), `${fault}: the marker stays for Retry`)
    assert.ok(h.records.has(`${h.fileOf('orphan')}.pending`), `${fault}: the staged file is still there`)
    const held = await h.gallery(h.boot())
    assert.deepEqual(held.ids, [])
    assert.ok(held.reports > 0, `${fault}: the gallery reports the unfinished clear`)
    h.faults[fault] = false
    assert.deepEqual((await h.gallery(h.boot())).ids, [])
    assert.equal(h.records.size, 0, `${fault}: staging removed once the fault lifts`)
    assert.equal(h.replayFiles.has('clear.json'), false, `${fault}: the marker retires`)
  }
  // Ordinary reads stay tolerant of a staging file they can't remove.
  const h = harness()
  h.records.set(h.fileOf('healthy'), JSON.stringify(drawing('healthy', original, june1)))
  h.records.set(`${h.fileOf('orphan')}.pending`, JSON.stringify(drawing('orphan', edited, june1)))
  h.faults.recordRemoveFails = true
  const view = await h.gallery(h.boot())
  assert.deepEqual(view.ids, ['healthy'])
  assert.equal(view.reports, 0)
})

if (failed.length) {
  console.error(`Library upgrade replay: ${failed.length} failed, ${passed.length} passed\n- ${failed.join('\n- ')}`)
  process.exit(1)
}
console.log(`Library upgrade replay: ${passed.length} cases passed\n- ${passed.join('\n- ')}`)
