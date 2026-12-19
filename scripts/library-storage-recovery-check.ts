// Regression cases for the #139 recheck at 1f77037: damaged clear markers, the 1.x cached editor during Clear all,
// conflict copies, width-only variants, clear precedence and truthful recovery. Synthetic drawings only.
import assert from 'node:assert/strict'
import type { PracticeStroke, SavedPracticeSession } from '../mobile/practiceStorageModel'
import { newDrawing } from '../mobile/src/data/drawingSession'
import { historicalLegacyPracticeSessionId, legacyPracticeSessionId, normalizeLegacyPracticeAutosave } from '../mobile/src/data/legacyPractice'
import { practiceImageFolder } from '../mobile/src/data/practiceSource'
import { previousWorkSessionKey } from '../mobile/src/data/previousWork'
import { drawingPreferencesKey, legacyPracticeAutosavePrefix } from '../mobile/src/data/storageKeys'

import { documents, harness } from './library-storage-harness'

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
const original = 'M 10 10 L 20 20'
const edited = 'M 30 30 L 40 40'
const curve = 'M 10 10 L 20 40 L 35 70 L 50 20'
const stroke = (path: string, width = 4): PracticeStroke => ({ path, color: '#18243A', width, opacity: 1, mode: 'draw' })
const aKey = `${legacyPracticeAutosavePrefix}a`
const a = legacyPracticeSessionId(aKey)
const healthy = 'healthy-drawing'
const size = { width: 1000, height: 1000 }

function legacyRow(path = original, updatedAt: string | undefined = june1) {
  return JSON.stringify({ drawingId: 'butterfly', drawingName: 'Butterfly', updatedAt, strokes: [stroke(path)] })
}

function drawing(id: string, overrides: Partial<SavedPracticeSession> = {}): SavedPracticeSession {
  return {
    ...newDrawing({ kind: 'drawing', drawingId: 'butterfly', drawingName: 'Butterfly', drawingTheme: 'Animals' }),
    sessionId: id,
    createdAt: june1,
    updatedAt: june1,
    strokes: [stroke(original)],
    ...overrides,
  }
}

async function outcome<T>(promise: Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> {
  try { return { ok: true, value: await promise } } catch (error) { return { ok: false, error } }
}

const markers = (h: ReturnType<typeof harness>) =>
  [...h.replayFiles.keys()].filter((key) => key === 'clear.json' || key.startsWith('clear-confirmations/'))
const isMarkerPath = (path: string) => path === 'clear.json' || path.startsWith('clear-confirmations/')

await test('a damaged clear marker holds until a replacement confirmation is durable, at every replacement step', async () => {
  const seeded = () => {
    const h = harness()
    h.records.set(h.fileOf(healthy), JSON.stringify(drawing(healthy)))
    h.kv.set(drawingPreferencesKey, '{"guideOpacity":0.3}')
    h.replayFiles.set('clear.json', '{')
    return h
  }
  const held = async (h: ReturnType<typeof harness>, label: string) => {
    const view = await h.gallery(h.boot())
    assert.deepEqual(view.ids, [], `${label}: nothing shows`)
    assert.ok(view.reports > 0, `${label}: the gallery reports the hold`)
    assert.ok(h.records.has(h.fileOf(healthy)), `${label}: the drawing is kept`)
    assert.ok(h.kv.has(drawingPreferencesKey), `${label}: settings are kept`)
    assert.ok(markers(h).length > 0, `${label}: a marker still holds the barrier`)
  }

  // Promotion fails: the replacement never lands and the damaged marker must not have been removed for it.
  const promotion = seeded()
  promotion.faults.replayMoveFails = isMarkerPath
  assert.equal((await outcome(promotion.appDeleteAll(promotion.boot()))).ok, false)
  assert.equal(promotion.replayFiles.get('clear.json'), '{', 'The damaged marker stays in place')
  await held(promotion, 'promotion failure')

  // The first marker read fails: nothing changes.
  const initialRead = seeded()
  initialRead.faults.markerReadFails = true
  assert.equal((await outcome(initialRead.appDeleteAll(initialRead.boot()))).ok, false)
  initialRead.faults.markerReadFails = false
  assert.equal(initialRead.replayFiles.get('clear.json'), '{')
  await held(initialRead, 'initial read error')

  // The replacement lands but its acknowledgement and the final read fail: relaunch finishes the confirmed clear.
  const finalRead = seeded()
  finalRead.faults.loseMarkerAck = true
  assert.equal((await outcome(finalRead.appDeleteAll(finalRead.boot()))).ok, false)
  finalRead.faults.loseMarkerAck = false
  finalRead.faults.markerReadFails = false
  assert.ok(markers(finalRead).some((path) => path.startsWith('clear-confirmations/')), 'The replacement is durable')
  assert.deepEqual((await finalRead.gallery(finalRead.boot())).ids, [], 'Relaunch finishes the confirmed clear')
  assert.equal(finalRead.records.size, 0)
  assert.equal(finalRead.kv.has(drawingPreferencesKey), false)
  assert.deepEqual(markers(finalRead), [], 'Every marker retires after verified removal')

  // Record removal fails after the replacement: the confirmation outlives the damaged copy until removal verifies.
  const removal = seeded()
  removal.faults.recordRemoveFails = true
  assert.equal((await outcome(removal.appDeleteAll(removal.boot()))).ok, false)
  assert.ok(markers(removal).length > 0)
  removal.faults.recordRemoveFails = false
  assert.deepEqual((await removal.gallery(removal.boot())).ids, [])
  assert.equal(removal.records.size, 0)
  assert.deepEqual(markers(removal), [])

  // A torn replacement beside the damaged marker still holds; a later confirmed retry finishes.
  const torn = seeded()
  torn.faults.replayWriteDamage = (path) => path === 'clear.pending'
  assert.equal((await outcome(torn.appDeleteAll(torn.boot()))).ok, false)
  torn.faults.replayWriteDamage = undefined
  await held(torn, 'torn replacement')
  await torn.appDeleteAll(torn.boot())
  assert.equal(torn.records.size, 0)
  assert.deepEqual(markers(torn), [])
})

await test('the 1.x cached editor stays unreachable through Clear all and comes back only after a proven precommit failure', async () => {
  const guard = await import('../mobile/src/data/legacyClearSession').catch(() => null)
  assert.ok(guard, 'mobile/src/data/legacyClearSession.ts guards the cached editor')
  const { beginLegacyClear, cachedWorkReachable } = guard

  // Committed clear that fails part way: Back can't reach the stale drawing during or after it, and replay removes it.
  const h = harness()
  const stale = drawing(healthy)
  h.records.set(h.fileOf(healthy), JSON.stringify(stale))
  const cached = { current: stale as SavedPracticeSession | null }
  h.faults.recordRemoveFails = true
  const clearing = beginLegacyClear(cached) // Confirmation tap, before the queued clear runs.
  assert.equal(cachedWorkReachable(true), false, 'Back waits while the clear runs')
  assert.equal(cached.current, null, 'The cached drawing is invalidated at confirmation')
  const result = await outcome(h.appDeleteAll(h.boot()))
  assert.equal(result.ok, false)
  assert.equal(clearing.settle(result.ok ? undefined : result.error), null, 'A committed failure never hands the stale drawing back')
  h.faults.recordRemoveFails = false
  assert.deepEqual((await h.gallery(h.boot())).ids, [], 'Automatic replay finishes the clear')
  assert.equal(h.records.size, 0)

  // Precommit failure: nothing was removed, so the family library and the open drawing stay usable.
  const p = harness()
  const open = drawing(healthy)
  p.records.set(p.fileOf(healthy), JSON.stringify(open))
  const kept = { current: open as SavedPracticeSession | null }
  p.faults.replayWriteFails = (path) => path === 'clear.pending'
  const attempt = beginLegacyClear(kept)
  const failure = await outcome(p.appDeleteAll(p.boot()))
  assert.equal(failure.ok, false)
  assert.equal(attempt.settle(failure.ok ? undefined : failure.error), open, 'The editor gets its drawing back')
  p.faults.replayWriteFails = undefined
  assert.deepEqual((await p.gallery(p.boot())).ids, [healthy])
  assert.equal(await p.boot().savePreviousWorkSession(drawing(healthy, { strokes: [stroke(edited)] }), () => true), true)
})

await test('a conflict copy is reserved while its upgrade is pending, so delete can’t be undone by Retry', async () => {
  const h = harness()
  h.records.set(h.fileOf(healthy), JSON.stringify(drawing(healthy)))
  h.records.set(h.fileOf(a), JSON.stringify(drawing(a, { strokes: [stroke(edited)] })))
  h.kv.set(aKey, legacyRow())
  h.faults.aliasRemoveFails = (key) => key === aKey
  const pending = await h.gallery(h.boot())
  assert.deepEqual(pending.ids, [healthy], 'Independent work stays usable; the pending upgrade and its copy wait')
  assert.ok(pending.reports > 0)
  const copyFile = [...h.records.keys()].find((name) => name.startsWith('upgrade-copy-'))
  assert.ok(copyFile, 'The fixture published a conflict copy before the alias removal failed')
  const copyId = copyFile.replace(/\.json$/, '')
  const store = h.boot()
  assert.equal((await outcome(store.queuePreviousWorkWrite(() => store.deleteSessionInQueue(copyId)))).ok, false, 'Delete waits')
  assert.equal((await outcome(store.readPreviousWorkSession(copyId))).ok, false, 'A scoped read waits')
  assert.ok(h.records.has(copyFile))
  h.faults.aliasRemoveFails = undefined
  const settled = await h.gallery(h.boot())
  assert.deepEqual(settled.ids, [a, copyId, healthy].sort())
  const after = h.boot()
  await after.queuePreviousWorkWrite(() => after.deleteSessionInQueue(copyId))
  assert.deepEqual((await h.gallery(h.boot())).ids, [a, healthy].sort(), 'A deleted copy never comes back')
})

await test('a width-only edit is a different version at any ID; a true rescale is still recognized', async () => {
  const upgraded = normalizeLegacyPracticeAutosave(JSON.parse(legacyRow(curve)), aKey, size)!
  const widths = (h: ReturnType<typeof harness>) => [...h.records.values()].flatMap((raw) => (JSON.parse(raw) as SavedPracticeSession).strokes.map((item) => item.width)).sort()
  const w = upgraded.strokes[0].width

  const h = harness()
  h.records.set(h.fileOf(a), JSON.stringify({ ...upgraded, strokes: upgraded.strokes.map((item) => ({ ...item, width: item.width + 5 })) }))
  h.kv.set(aKey, legacyRow(curve))
  const view = await h.gallery(h.boot())
  assert.equal(view.ids.length, 2, 'Both widths are visible')
  assert.deepEqual(widths(h), [w, w + 5].sort(), 'Neither width is lost')
  assert.equal(h.kv.has(aKey), false)

  // A proportional width at the same coordinates is not a rescale either.
  const scaled = harness()
  scaled.records.set(scaled.fileOf(a), JSON.stringify({ ...upgraded, strokes: upgraded.strokes.map((item) => ({ ...item, width: item.width * 2 })) }))
  scaled.kv.set(aKey, legacyRow(curve))
  assert.equal((await scaled.gallery(scaled.boot())).ids.length, 2)

  // Same row at another screen size, widths scaled with it: one drawing.
  const resized = harness()
  resized.records.set(resized.fileOf(a), JSON.stringify(normalizeLegacyPracticeAutosave(JSON.parse(legacyRow(curve)), aKey, { width: 500, height: 800 })))
  resized.kv.set(aKey, legacyRow(curve))
  assert.deepEqual((await resized.gallery(resized.boot())).ids, [a])

  // Canonical and historical IDs both hold versions: the one that already has the row settles it, the other keeps its edit.
  const longKey = `${legacyPracticeAutosavePrefix}${'X'.repeat(100)}`
  const historicalId = historicalLegacyPracticeSessionId(longKey)!
  const canonicalId = legacyPracticeSessionId(longKey)
  const both = harness()
  const fromRow = normalizeLegacyPracticeAutosave(JSON.parse(legacyRow(curve)), longKey, size)!
  both.kv.set(previousWorkSessionKey(historicalId), JSON.stringify({ ...fromRow, sessionId: historicalId }))
  both.records.set(both.fileOf(canonicalId), JSON.stringify({ ...fromRow, strokes: [stroke(edited)] }))
  both.kv.set(longKey, legacyRow(curve))
  assert.deepEqual((await both.gallery(both.boot())).ids, [canonicalId, historicalId].sort(), 'No duplicate copy')
  assert.equal(both.kv.has(longKey), false)
  assert.equal(JSON.parse(both.records.get(both.fileOf(canonicalId))!).strokes[0].path, edited, 'The canonical edit stays')
})

await test('a confirmed clear runs before unreadable intents; staging read errors stay in scope; damaged rows are reported', async () => {
  // Confirmed clear first, even when an unrelated intent can't be read.
  const h = harness()
  h.records.set(h.fileOf(healthy), JSON.stringify(drawing(healthy)))
  h.kv.set(aKey, legacyRow())
  h.faults.aliasRemoveFails = (key) => key === aKey
  await h.gallery(h.boot())
  h.faults.aliasRemoveFails = undefined
  assert.equal(h.replayNames('intents').length, 1)
  h.faults.recordRemoveFails = true
  assert.equal((await outcome(h.appDeleteAll(h.boot()))).ok, false)
  h.faults.recordRemoveFails = false
  h.replayFiles.set('intents/zz-unreadable.json', '{}')
  h.faults.replayReadThrows = (path) => path.startsWith('intents/') || path.startsWith('staging/')
  assert.deepEqual((await h.gallery(h.boot())).ids, [])
  h.faults.replayReadThrows = undefined
  assert.equal(h.records.size, 0, 'The confirmed clear finished')
  assert.equal(h.replayFiles.size, 0)

  // A known-scope staging read error holds only that upgrade.
  const s = harness()
  s.records.set(s.fileOf(healthy), JSON.stringify(drawing(healthy)))
  s.kv.set(aKey, legacyRow())
  s.faults.aliasRemoveFails = (key) => key === aKey
  await s.gallery(s.boot())
  s.faults.aliasRemoveFails = undefined
  s.faults.replayReadThrows = (path) => path.startsWith('staging/')
  const scoped = await s.gallery(s.boot())
  assert.deepEqual(scoped.ids, [healthy], 'Unrelated work loads')
  assert.ok(scoped.reports > 0)
  s.faults.replayReadThrows = undefined
  assert.deepEqual((await s.gallery(s.boot())).ids, [a, healthy].sort(), 'Retry upgrades it')

  // A damaged legacy row is kept and reported.
  const d = harness()
  d.records.set(d.fileOf(healthy), JSON.stringify(drawing(healthy)))
  d.kv.set(aKey, '{"drawingId":')
  const damaged = await d.gallery(d.boot())
  assert.deepEqual(damaged.ids, [healthy])
  assert.ok(damaged.reports > 0, 'The damaged row is reported')
  assert.equal(d.kv.get(aKey), '{"drawingId":', 'Its bytes are kept')
})

await test('stored images are part of the durable clear, verified before the marker retires, across failure and relaunch', async () => {
  const h = harness()
  const photo = `${documents}${practiceImageFolder}/legacy-upload.jpg`
  h.photos.add(photo)
  h.records.set(h.fileOf(healthy), JSON.stringify(drawing(healthy)))
  h.faults.imageRemoveFails = true
  assert.equal((await outcome(h.appDeleteAll(h.boot()))).ok, false, 'A clear that left images is not success')
  assert.ok(markers(h).length > 0, 'The marker stays')
  assert.ok(h.photos.has(photo))
  assert.deepEqual((await h.gallery(h.boot())).ids, [], 'Relaunch keeps everything hidden while images remain')
  assert.ok(markers(h).length > 0)
  h.faults.imageRemoveFails = false
  assert.deepEqual((await h.gallery(h.boot())).ids, [])
  assert.equal(h.photos.has(photo), false, 'Relaunch removes the images')
  assert.deepEqual(markers(h), [], 'Then the marker retires')
})

await test('recovery text never points to Restore while library work is blocked, and never advises clearing', async () => {
  const module = await import('../mobile/src/data/libraryRecoveryText').catch(() => null)
  assert.ok(module, 'mobile/src/data/libraryRecoveryText.ts provides the gallery guidance')
  for (const reason of ['corrupt-clear-marker', 'pending-operation', 'corrupt-intent', 'changed-input'] as const) {
    for (const someShown of [true, false]) {
      const text = module.libraryRecoveryText(reason, someShown)
      assert.equal(text.offerRestore, false, `${reason}: no restore while writes are blocked`)
      assert.doesNotMatch(`${text.title} ${text.detail}`, /restore|backup|nothing was removed|kept safe/i)
      assert.match(text.detail, /try again/i, `${reason}: Try again stays available`)
    }
  }
  for (const someShown of [true, false]) {
    for (const reason of [undefined, 'corrupt-clear-marker'] as const) {
      const { title, detail } = module.libraryRecoveryText(reason, someShown)
      assert.doesNotMatch(`${title} ${detail}`, /clear (all|local)[^.]* (again|to fix)|delete/i, 'No destructive advice')
    }
  }
  assert.equal(module.libraryRecoveryText(undefined, true).offerRestore, true, 'Unreadable single drawings can still use a backup')
})

if (failed.length) {
  console.error(`Library storage recovery: ${failed.length} failed, ${passed.length} passed\n- ${failed.join('\n- ')}`)
  process.exit(1)
}
console.log(`Library storage recovery: ${passed.length} cases passed\n- ${passed.join('\n- ')}`)
