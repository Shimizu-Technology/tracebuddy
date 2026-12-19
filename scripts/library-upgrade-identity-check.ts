// Regression cases for the #139 recheck at eabe2a4: who owns a shared historical ID, three distinct versions,
// proven duplicates at two IDs or with generated dates, and a width-only edit. Synthetic drawings only.
import assert from 'node:assert/strict'
import type { PracticeStroke, SavedPracticeSession } from '../mobile/practiceStorageModel'
import { newDrawing } from '../mobile/src/data/drawingSession'
import { historicalLegacyPracticeSessionId, legacyPracticeSessionId, normalizeLegacyPracticeAutosave } from '../mobile/src/data/legacyPractice'
import { openDrawingLease, previousWorkSessionKey } from '../mobile/src/data/previousWork'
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

const june1 = '2025-06-01T12:00:00.000Z'
const june2 = '2025-06-02T12:00:00.000Z'
const june3 = '2025-06-03T12:00:00.000Z'
const original = 'M 10 10 L 20 20'
const edited = 'M 30 30 L 40 40'
const curve = 'M 10 10 L 20 40 L 35 70 L 50 20'
const size = { width: 1000, height: 1000 }
const stroke = (path: string, width = 4): PracticeStroke => ({ path, color: '#18243A', width, opacity: 1, mode: 'draw' })
// 150 uppercase letters and then b: the historical ID keeps only the first 150, so other keys can share it, and the
// canonical record filename needs the hashed form.
const longKey = `${legacyPracticeAutosavePrefix}${'X'.repeat(150)}b`
const historicalId = historicalLegacyPracticeSessionId(longKey)!
const canonicalId = legacyPracticeSessionId(longKey)
const aKey = `${legacyPracticeAutosavePrefix}a`
const a = legacyPracticeSessionId(aKey)
type H = ReturnType<typeof harness>

function row(updatedAt: string | undefined, picture = { drawingId: 'fish', drawingName: 'Fish' }, path = curve, width = 4) {
  return JSON.stringify({ ...picture, ...(updatedAt === undefined ? {} : { updatedAt }), strokes: [stroke(path, width)] })
}
const butterfly = { drawingId: 'butterfly', drawingName: 'Butterfly' }

function drawing(id: string, path: string, updatedAt: string): SavedPracticeSession {
  return {
    ...newDrawing({ kind: 'drawing', drawingId: 'butterfly', drawingName: 'Butterfly', drawingTheme: 'Animals' }),
    sessionId: id, createdAt: updatedAt, updatedAt, strokes: [stroke(path)],
  }
}

function library(canonical: SavedPracticeSession | null, historical: SavedPracticeSession | null, alias: string | null) {
  const h = harness()
  if (canonical) h.records.set(h.fileOf(canonicalId), JSON.stringify({ ...canonical, sessionId: canonicalId }))
  if (historical) h.kv.set(previousWorkSessionKey(historicalId), JSON.stringify({ ...historical, sessionId: historicalId }))
  if (alias !== null) h.kv.set(longKey, alias)
  return h
}
const historicalRecord = (h: H) => h.kv.get(previousWorkSessionKey(historicalId)) ?? null
const canonicalRecord = (h: H) => h.records.get(h.fileOf(canonicalId)) ?? null
const pathsOf = async (h: H) => {
  const store = h.boot()
  return (await store.queuePreviousWorkWrite(() => store.readSessionsInQueue())).map((item) => `${item.source.drawingName}:${item.strokes[0].path}`).sort()
}
async function twice(h: H, label: string) {
  const first = await h.gallery(h.boot())
  const second = await h.gallery(h.boot())
  assert.deepEqual(second.ids, first.ids, `${label}: relaunch is stable`)
  assert.equal(first.reports, 0, `${label}: nothing reported`)
  return first.ids
}

await test('a drawing at the shared historical ID is never taken for this row by date', async () => {
  assert.equal(historicalId.length, 'legacy-'.length + 150)
  assert.notEqual(canonicalId, historicalId)
  for (const [historicalDate, fishDate] of [[june1, june2], [june2, june1], [june2, june2]]) {
    const label = `historical ${historicalDate.slice(5, 10)}, Fish ${fishDate.slice(5, 10)}`
    const h = library(null, drawing(historicalId, original, historicalDate), row(fishDate))
    const before = historicalRecord(h)
    const ids = await twice(h, label)
    assert.deepEqual(ids, [canonicalId, historicalId].sort(), `${label}: both pictures are visible`)
    assert.equal(historicalRecord(h), before, `${label}: the Butterfly at the historical ID is untouched`)
    assert.deepEqual(await pathsOf(h), [`Butterfly:${original}`, `Fish:${curve}`], `${label}: Fish published under its own ID`)
    assert.deepEqual(h.replayNames('repair'), [], `${label}: nothing hidden`)
    assert.equal(h.kv.has(longKey), false, `${label}: the alias retired`)
  }
})

await test('deleting the drawing at a shared historical ID leaves another key\'s unread row alone', async () => {
  const h = library(null, drawing(historicalId, original, june1), '{ not json')
  const store = h.boot()
  const first = await h.gallery(store)
  assert.deepEqual(first.ids, [historicalId])
  await store.queuePreviousWorkWrite(() => store.deleteSessionInQueue(historicalId))
  assert.equal(h.kv.get(longKey), '{ not json', 'The other key\'s bytes are kept for repair')
  assert.equal(historicalRecord(h), null)
})

await test('three distinct versions at canonical, historical and alias all stay visible', async () => {
  const cases = [[june1, june3, june2], [june3, june1, june2], [june1, june2, june3], [june2, june2, june2]] as const
  for (const [canonicalDate, historicalDate, aliasDate] of cases) {
    const label = `canonical ${canonicalDate.slice(5, 10)}, historical ${historicalDate.slice(5, 10)}, alias ${aliasDate.slice(5, 10)}`
    const h = library(drawing(canonicalId, original, canonicalDate), drawing(historicalId, edited, historicalDate), row(aliasDate, butterfly))
    const canonicalBefore = canonicalRecord(h)
    const historicalBefore = historicalRecord(h)
    const ids = await twice(h, label)
    assert.equal(ids.length, 3, `${label}: three tiles`)
    assert.equal(canonicalRecord(h), canonicalBefore, `${label}: canonical not displaced`)
    assert.equal(historicalRecord(h), historicalBefore, `${label}: historical not displaced`)
    assert.deepEqual(h.replayNames('repair'), [], `${label}: no hidden copy`)
    assert.equal(h.kv.has(longKey), false)
  }
})

await test('a single proven identity still lets a newer alias win', async () => {
  const h = harness()
  h.records.set(h.fileOf(a), JSON.stringify(drawing(a, original, june1)))
  h.kv.set(aKey, row(june2, butterfly, edited))
  assert.deepEqual(await twice(h, 'short key'), [a])
  assert.equal(JSON.parse(h.records.get(h.fileOf(a))!).strokes[0].path, edited)
  assert.equal(h.replayNames('repair').length, 1, 'The older one is kept for repair as before')
})

await test('the same raw row upgraded at two sizes under the two IDs reconciles to the saved record', async () => {
  const raw = row(june1, butterfly)
  const at500x800 = normalizeLegacyPracticeAutosave(JSON.parse(raw), longKey, { width: 500, height: 800 })!
  const at1000 = normalizeLegacyPracticeAutosave(JSON.parse(raw), longKey, size)!
  const h = library(at500x800, at1000, raw)
  const saved = canonicalRecord(h)
  assert.deepEqual(await twice(h, 'two sizes'), [canonicalId])
  assert.equal(canonicalRecord(h), saved, 'The saved canonical record is kept as it was')
  assert.equal(historicalRecord(h), null)
  assert.equal(h.kv.has(longKey), false)
  assert.deepEqual(h.replayNames('intents'), [])
  assert.equal((await pathsOf(h)).length, 1, 'Backup reads one')
  // An editor lease on the kept record still saves, and a lease on the retired historical copy can't revive it.
  const leased = h.boot()
  const kept = await leased.readPreviousWorkSession(canonicalId)
  const lease = openDrawingLease(canonicalId, kept)
  const next = { ...kept!, updatedAt: june3, strokes: [...kept!.strokes, stroke(edited)] }
  assert.equal(await leased.queuePreviousWorkWrite(() => leased.writeLeasedInQueue(lease, next, () => true)), 'current')
  const staleLease = openDrawingLease(historicalId, { ...at1000, sessionId: historicalId })
  assert.notEqual(await leased.queuePreviousWorkWrite(() => leased.writeLeasedInQueue(staleLease, { ...at1000, sessionId: historicalId, updatedAt: june3 }, () => true)), 'current')
  assert.equal(historicalRecord(h), null, 'The retired copy stays retired')
  const store = h.boot()
  await store.queuePreviousWorkWrite(() => store.deleteSessionInQueue(canonicalId))
  assert.deepEqual((await h.gallery(h.boot())).ids, [], 'Delete stays deleted')
  assert.deepEqual((await h.gallery(h.boot())).ids, [], 'Nothing comes back on relaunch')

  // Interrupted at each removal, then finished on relaunch.
  for (const failing of [previousWorkSessionKey(historicalId), longKey]) {
    const again = library(at500x800, at1000, raw)
    again.faults.aliasRemoveFails = (key) => key === failing
    assert.ok((await again.gallery(again.boot())).reports > 0, `${failing}: reported`)
    again.faults.aliasRemoveFails = undefined
    assert.deepEqual(await twice(again, `after ${failing}`), [canonicalId])
    assert.equal(canonicalRecord(again), saved)
  }

  // A real edit at either size is a different version: nothing merges.
  const editedCopy = { ...at1000, strokes: [{ ...at1000.strokes[0], width: 6 }] }
  const both = library(at500x800, editedCopy, raw)
  assert.deepEqual(await twice(both, 'edited'), [canonicalId, historicalId].sort())
})

await test('an undated row and its sole copy with generated dates are one drawing', async () => {
  const raw = row(undefined, butterfly)
  const upgraded = normalizeLegacyPracticeAutosave(JSON.parse(raw), longKey, size)!
  const generated = { ...upgraded, createdAt: june2, updatedAt: june2 }
  for (const where of ['canonical', 'historical'] as const) {
    const h = where === 'canonical' ? library(generated, null, raw) : library(null, generated, raw)
    const before = where === 'canonical' ? canonicalRecord(h) : historicalRecord(h)
    assert.deepEqual(await twice(h, where), [where === 'canonical' ? canonicalId : historicalId], `${where}: one tile`)
    assert.equal(where === 'canonical' ? canonicalRecord(h) : historicalRecord(h), before, `${where}: saved record kept`)
    assert.equal(h.kv.has(longKey), false)
  }
  // Dates are only set aside for an undated row, and only when both were generated together.
  const later = library({ ...upgraded, createdAt: june1, updatedAt: june2 }, null, raw)
  assert.equal((await twice(later, 'saved again later')).length, 2)
  // A dated row keeps the ordinary rule: the newer saved record wins and the older row is kept for repair.
  const dated = library(generated, null, row(june1, butterfly))
  assert.equal((await twice(dated, 'dated row')).length, 1)
  assert.equal(dated.replayNames('repair').length, 1, 'The dated row is not merged away')
})

await test('a width-only edit at the same size is kept beside the upgrade', async () => {
  for (const width of [4, 4.0002, 3.9998]) {
    const h = harness()
    const upgraded = normalizeLegacyPracticeAutosave(JSON.parse(row(june1, butterfly)), aKey, size)!
    h.records.set(h.fileOf(a), JSON.stringify({ ...upgraded, strokes: [{ ...upgraded.strokes[0], width }] }))
    h.kv.set(aKey, row(june1, butterfly))
    const ids = await twice(h, `width ${width}`)
    assert.equal(ids.length, width === 4 ? 1 : 2, `width ${width}`)
    assert.deepEqual(h.replayNames('repair'), [], `width ${width}: no hidden copy`)
  }
})

if (failed.length) {
  console.error(`Library upgrade identity: ${failed.length} failed, ${passed.length} passed\n- ${failed.join('\n- ')}`)
  process.exit(1)
}
console.log(`Library upgrade identity: ${passed.length} cases passed\n- ${passed.join('\n- ')}`)
