// Regression cases for the #139 recheck on befff00: legacy rescale equivalence judged against the raw legacy row,
// and the canonical and historical IDs of one long legacy key. Synthetic drawings only.
import assert from 'node:assert/strict'
import type { PracticeStroke, SavedPracticeSession } from '../mobile/practiceStorageModel'
import { newDrawing } from '../mobile/src/data/drawingSession'
import { historicalLegacyPracticeSessionId, legacyPracticeSessionId, normalizeLegacyPracticeAutosave } from '../mobile/src/data/legacyPractice'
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

const june1 = '2025-06-01T12:00:00.000Z'
const june2 = '2025-06-02T12:00:00.000Z'
const june3 = '2025-06-03T12:00:00.000Z'
const curve = 'M 10 10 L 20 40 L 35 70 L 50 20'
const stroke = (path: string, width = 4): PracticeStroke => ({ path, color: '#18243A', width, opacity: 1, mode: 'draw' })
const aKey = `${legacyPracticeAutosavePrefix}a`
const a = legacyPracticeSessionId(aKey)
const longKey = `${legacyPracticeAutosavePrefix}${'X'.repeat(100)}`
const historicalId = historicalLegacyPracticeSessionId(longKey)!
const canonicalId = legacyPracticeSessionId(longKey)
type H = ReturnType<typeof harness>

function legacyRow(path = curve, updatedAt = june1, width = 4) {
  return JSON.stringify({ drawingId: 'butterfly', drawingName: 'Butterfly', updatedAt, strokes: [stroke(path, width)] })
}

function drawing(id: string, path: string, updatedAt: string): SavedPracticeSession {
  return {
    ...newDrawing({ kind: 'drawing', drawingId: 'butterfly', drawingName: 'Butterfly', drawingTheme: 'Animals' }),
    sessionId: id, createdAt: updatedAt, updatedAt, strokes: [stroke(path)],
  }
}

const widthsOf = (h: H) => [...h.records.values()].flatMap((raw) => (JSON.parse(raw) as SavedPracticeSession).strokes.map((item) => item.width)).sort((x, y) => x - y)
const repairs = (h: H) => h.replayNames('repair')

/** The row upgraded once at `from` (optionally with one width changed), then loaded again at `to`. */
async function rescale(from: { width: number; height: number }, to: { width: number; height: number }, width?: number) {
  const h = harness()
  const first = normalizeLegacyPracticeAutosave(JSON.parse(legacyRow()), aKey, from)!
  const existing = width === undefined ? first : { ...first, strokes: first.strokes.map((item) => ({ ...item, width })) }
  h.records.set(h.fileOf(a), JSON.stringify(existing))
  h.kv.set(aKey, legacyRow())
  const view = await h.gallery(h.boot(), to)
  return { h, view, expected: first.strokes[0].width }
}

await test('a rescale is judged against the raw row: widths follow the smaller axis scale at the source size', async () => {
  // The reviewer's fixture: 500 by 800 gives width 4 × min(2, 1.25) = 5.
  const same = await rescale({ width: 500, height: 800 }, { width: 1000, height: 1000 })
  assert.equal(same.expected, 5)
  assert.deepEqual(same.view.ids, [a], 'The true rescale is one drawing')
  assert.equal(same.h.kv.has(aKey), false)
  assert.deepEqual(repairs(same.h), [])

  // Width 8 is 4 × the x scale. The upgrade rule never produces it from this row: keep both.
  const edited = await rescale({ width: 500, height: 800 }, { width: 1000, height: 1000 }, 8)
  assert.equal(edited.view.ids.length, 2, 'Both versions are visible')
  assert.deepEqual(widthsOf(edited.h), [4, 8], 'Neither width is lost')
  assert.equal(edited.h.kv.has(aKey), false)
  assert.equal((await edited.h.gallery(edited.h.boot())).ids.length, 2, 'Relaunch keeps both, no third copy')
})

await test('both directions and non-square sizes: a rescale is one drawing, any other width is kept', async () => {
  const sizes = [
    [{ width: 1000, height: 1000 }, { width: 500, height: 800 }],
    [{ width: 390, height: 844 }, { width: 820, height: 1180 }],
    [{ width: 820, height: 1180 }, { width: 390, height: 844 }],
    [{ width: 800, height: 430 }, { width: 373, height: 1194 }],
  ] as const
  for (const [from, to] of sizes) {
    const label = `${from.width}x${from.height} → ${to.width}x${to.height}`
    const same = await rescale(from, to)
    assert.deepEqual(same.view.ids, [a], `${label}: one drawing`)
    // The width the other axis would give, and a small hand edit.
    const otherAxis = 4 * Math.max(1000 / from.width, 1000 / from.height)
    for (const width of [otherAxis, same.expected * 1.2].filter((value) => value !== same.expected)) {
      const edited = await rescale(from, to, width)
      assert.equal(edited.view.ids.length, 2, `${label}: width ${width} is kept beside the upgrade`)
      assert.ok(widthsOf(edited.h).includes(width), `${label}: width ${width} survives`)
    }
  }
})

await test('one canvas must explain every stroke width and the position of each pen lift', async () => {
  const from = { width: 500, height: 800 }
  const to = { width: 1000, height: 1000 }
  const raw = JSON.stringify({
    ...JSON.parse(legacyRow()),
    strokes: [stroke(curve), stroke('M 10 10 L 20 40 35 70 M 50 20 L 80 60')],
  })
  for (const change of ['none', 'pen lift', 'width']) {
    const h = harness()
    const existing = normalizeLegacyPracticeAutosave(JSON.parse(raw), aKey, from)!
    // Both source strokes have width 4. Rounding the coordinates cannot give them different widths.
    if (change === 'width') existing.strokes[1].width += 0.0002
    // Same command letters and coordinates, different line segments.
    if (change === 'pen lift') existing.strokes[1].path = 'M 20 12.5 L 40 50 M 70 87.5 100 25 L 160 75'
    h.records.set(h.fileOf(a), JSON.stringify(existing))
    h.kv.set(aKey, raw)
    const count = change === 'none' ? 1 : 2
    assert.equal((await h.gallery(h.boot(), to)).ids.length, count, change)
    assert.equal((await h.gallery(h.boot(), to)).ids.length, count, change + ' after relaunch')
  }
})

/** The long key's two IDs: `canonical` in the record file, `historical` in the old AsyncStorage row. */
function longKeyLibrary(canonical: SavedPracticeSession | null, historical: SavedPracticeSession | null, alias: string | null) {
  const h = harness()
  if (canonical) h.records.set(h.fileOf(canonicalId), JSON.stringify({ ...canonical, sessionId: canonicalId }))
  if (historical) h.kv.set(previousWorkSessionKey(historicalId), JSON.stringify({ ...historical, sessionId: historicalId }))
  if (alias !== null) h.kv.set(longKey, alias)
  return h
}

await test('the same row at both the canonical and historical IDs reconciles to one, durably', async () => {
  assert.notEqual(canonicalId, historicalId)
  const fromRow = normalizeLegacyPracticeAutosave(JSON.parse(legacyRow()), longKey, { width: 1000, height: 1000 })!
  const h = longKeyLibrary(fromRow, fromRow, legacyRow())
  assert.deepEqual((await h.gallery(h.boot())).ids, [canonicalId], 'First launch shows one')
  assert.deepEqual((await h.gallery(h.boot())).ids, [canonicalId], 'Second launch shows one')
  assert.equal(h.kv.has(previousWorkSessionKey(historicalId)), false)
  assert.equal(h.kv.has(longKey), false)
  assert.deepEqual(h.replayNames('intents'), [])

  // Backup reads the reconciled library.
  const store = h.boot()
  await h.strictUpgrade(store)
  assert.deepEqual((await store.queuePreviousWorkWrite(() => store.readSessionsInQueue())).map((item) => item.sessionId), [canonicalId])

  // An explicit delete stays deleted.
  await store.queuePreviousWorkWrite(() => store.deleteSessionInQueue(canonicalId))
  assert.deepEqual((await h.gallery(h.boot())).ids, [])
  assert.deepEqual((await h.gallery(h.boot())).ids, [], 'Nothing comes back on relaunch')
})

await test('an interrupted reconciliation finishes on relaunch without losing or reviving work', async () => {
  const fromRow = normalizeLegacyPracticeAutosave(JSON.parse(legacyRow()), longKey, { width: 1000, height: 1000 })!
  for (const failing of [previousWorkSessionKey(historicalId), longKey]) {
    const h = longKeyLibrary(fromRow, fromRow, legacyRow())
    h.faults.aliasRemoveFails = (key) => key === failing
    const first = await h.gallery(h.boot())
    assert.ok(first.reports > 0, 'The unfinished step is reported')
    assert.equal(h.replayNames('intents').length, 1, 'The intent stays for replay')
    h.faults.aliasRemoveFails = undefined
    assert.deepEqual((await h.gallery(h.boot())).ids, [canonicalId], `Replay settles to one after ${failing}`)
    assert.deepEqual(h.replayNames('intents'), [])
    assert.equal(JSON.parse(h.records.get(h.fileOf(canonicalId))!).strokes[0].path, fromRow.strokes[0].path)
  }
})

await test('two different edits at the two IDs both stay visible; the alias is kept by date', async () => {
  const edits = { canonical: 'M 30 30 L 40 40', historical: 'M 60 60 L 70 75' }
  const cases = [
    // [canonical date, historical date, what happens to the June 2 alias]
    [june1, june3, 'repair'],
    [june3, june1, 'repair'],
    [june1, june2, 'copy'],
    [june2, june1, 'copy'],
  ] as const
  for (const [canonicalDate, historicalDate, expect] of cases) {
    const label = `canonical ${canonicalDate.slice(5, 10)}, historical ${historicalDate.slice(5, 10)}`
    const h = longKeyLibrary(
      drawing(canonicalId, edits.canonical, canonicalDate),
      drawing(historicalId, edits.historical, historicalDate),
      legacyRow(curve, june2),
    )
    const view = await h.gallery(h.boot())
    assert.ok(view.ids.includes(canonicalId) && view.ids.includes(historicalId), `${label}: both edits visible`)
    assert.equal(JSON.parse(h.records.get(h.fileOf(canonicalId))!).strokes[0].path, edits.canonical, `${label}: canonical edit in place`)
    assert.equal(JSON.parse(h.kv.get(previousWorkSessionKey(historicalId))!).strokes[0].path, edits.historical, `${label}: historical edit in place`)
    assert.equal(h.kv.has(longKey), false, `${label}: alias retired`)
    if (expect === 'repair') {
      assert.equal(view.ids.length, 2, `${label}: the older alias is not shown`)
      assert.equal(repairs(h).length, 1, `${label}: the alias is kept for repair`)
    } else {
      assert.equal(view.ids.length, 3, `${label}: the tied alias is its own drawing`)
    }
    assert.deepEqual((await h.gallery(h.boot())).ids, view.ids, `${label}: relaunch is stable`)
  }
})

await test('an unrelated drawing at the historical ID is never removed as a duplicate', async () => {
  const fromRow = normalizeLegacyPracticeAutosave(JSON.parse(legacyRow()), longKey, { width: 1000, height: 1000 })!
  const other = drawing(historicalId, 'M 5 5 L 9 9', june1)
  const h = longKeyLibrary(fromRow, other, legacyRow())
  assert.deepEqual((await h.gallery(h.boot())).ids, [canonicalId, historicalId].sort())
  assert.equal(JSON.parse(h.kv.get(previousWorkSessionKey(historicalId))!).strokes[0].path, 'M 5 5 L 9 9')
})

if (failed.length) {
  console.error(`Library upgrade equivalence: ${failed.length} failed, ${passed.length} passed\n- ${failed.join('\n- ')}`)
  process.exit(1)
}
console.log(`Library upgrade equivalence: ${passed.length} cases passed\n- ${passed.join('\n- ')}`)
