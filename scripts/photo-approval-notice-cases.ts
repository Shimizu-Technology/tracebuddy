// #141 rework at 2dfe316, finding 1: a "may be in Photos" notice outlives the background, a covering route and a
// change of drawing, and comes back on return to that same drawing. Only an explicit dismissal, a result saying
// nothing remains, or a new flow takes it back. Production session (photoSession.ts) and flow against the native double.
import assert from 'node:assert/strict'

import { deferred, tick } from './photo-approval-native-double.ts'
import { mount } from './photo-approval-session-harness.ts'

const results: string[] = []
const failures: string[] = []
async function scenario(name: string, run: () => Promise<void>) {
  try {
    await run()
    results.push(name)
  } catch (error) {
    failures.push(`${name}: ${(error as Error).message.split('\n')[0]}`)
  }
}

/** Old Android: the DCIM file exists and the rest of the write is held; `cleanupFails` leaves it undeletable. */
async function legacyWriting(cleanupFails = true) {
  const m = mount('android')
  m.native.legacy = true
  m.native.restFails = true
  m.native.cleanupFails = cleanupFails
  m.native.holdRest = deferred<void>()
  m.flow.start()
  m.commitOpen()
  await m.runFrames()
  await m.answer()
  m.flow.previewReady(m.flowId(), 'r1')
  const deciding = m.flow.decide(m.flowId())
  await tick()
  assert.equal(m.native.shared.size, 1, 'the DCIM file exists')
  return { m, deciding, outcome: async () => { m.native.holdRest!.resolve(); await deciding } }
}

type Mounted = Awaited<ReturnType<typeof legacyWriting>>['m']
/** Android: the host pauses and goes to the background, then comes back and its sheet window has focus again. */
function backgroundAndBack(m: Mounted) {
  m.native.interrupt()
  m.setAppState('background')
  m.native.leave()
  return () => {
    m.native.resume()
    m.native.focusSurface()
    m.setAppState('active')
  }
}

/** Nothing was approved again: no approval held, one write attempt only. */
function noRevival(m: Mounted, label: string) {
  assert.equal(m.native.approvals.size, 0, `${label}: no approval revived`)
  assert.equal(m.native.shared.size <= 1, true, `${label}: no second copy`)
}

await scenario('the reproduced order: shade, failed cleanup, then background, focus and active: still maybe-saved on this drawing', async () => {
  const { m, outcome } = await legacyWriting()
  m.native.blurSurface()
  assert.equal(m.flow.current.step, 'maybe-saved', 'at the shade')
  await outcome()
  const back = backgroundAndBack(m)
  back()
  assert.equal(m.flow.current.step, 'maybe-saved', 'on return')
  noRevival(m, 'shade')
})

await scenario('the shade, then the background before the outcome: maybe-saved on return; a removed file withdraws it', async () => {
  for (const cleanupFails of [true, false]) {
    const { m, outcome } = await legacyWriting(cleanupFails)
    m.native.blurSurface()
    const back = backgroundAndBack(m)
    assert.equal(m.flow.current.step, 'idle', 'hidden while in the background')
    await outcome()
    back()
    assert.equal(m.flow.current.step, cleanupFails ? 'maybe-saved' : 'idle', cleanupFails ? 'may remain' : 'nothing remains')
    noRevival(m, `cleanupFails ${cleanupFails}`)
  }
})

await scenario('iOS: Cancel after Photos was called, then inactive and background, then active: maybe-saved on return', async () => {
  const m = mount('ios')
  m.native.holdPhotos = deferred<boolean>()
  m.flow.start()
  await tick()
  await m.answer()
  m.flow.previewReady(m.flowId(), 'r1')
  const deciding = m.flow.decide(m.flowId())
  await tick()
  m.flow.end('cancel')
  assert.equal(m.flow.current.step, 'maybe-saved', 'Photos was already called')
  m.setAppState('inactive')
  m.native.interrupt()
  assert.equal(m.flow.current.step, 'maybe-saved', 'inactive keeps it')
  m.setAppState('background')
  m.native.leave()
  m.native.holdPhotos.resolve(true)
  await deciding
  m.native.resume()
  m.setAppState('active')
  assert.equal(m.flow.current.step, 'maybe-saved', 'on return')
  assert.equal(m.native.approvals.size, 0, 'no approval revived')
})

await scenario('a covering route, then focus again: maybe-saved comes back; explicit dismissal ends it for good', async () => {
  const { m, outcome } = await legacyWriting()
  m.native.blurSurface()
  await outcome()
  m.session.blurred()
  assert.equal(m.flow.current.step, 'idle', 'covered')
  m.session.setFocused(true)
  assert.equal(m.flow.current.step, 'maybe-saved', 'back on the same drawing')
  m.flow.dismiss()
  assert.equal(m.flow.current.step, 'idle', 'dismissed')
  backgroundAndBack(m)()
  m.session.blurred()
  m.session.setFocused(true)
  assert.equal(m.flow.current.step, 'idle', 'a dismissed notice never comes back')
  noRevival(m, 'dismissed')
})

await scenario('another drawing never shows it; that drawing coming back does', async () => {
  const { m, outcome } = await legacyWriting()
  m.native.blurSurface()
  await outcome()
  m.session.updateInputs({ item: { itemId: 'drawing-b', revision: 'r9' }, stage: async () => undefined })
  assert.equal(m.flow.current.step, 'idle', 'drawing-b')
  backgroundAndBack(m)()
  assert.equal(m.flow.current.step, 'idle', 'drawing-b after the background')
  m.session.updateInputs({ item: { itemId: 'drawing-a', revision: 'r1', snapshot: 'old snapshot' }, stage: async () => undefined })
  assert.equal(m.flow.current.step, 'maybe-saved', 'drawing-a again')
  noRevival(m, 'other drawing')
})

await scenario('controls: Cancel on a result closes it; a saved result does not come back after the background', async () => {
  const { m, outcome } = await legacyWriting()
  m.native.blurSurface()
  await outcome()
  m.flow.end('cancel')
  backgroundAndBack(m)()
  assert.equal(m.flow.current.step, 'idle', 'Cancel closed the notice')
  const ok = mount('android')
  ok.flow.start()
  ok.commitOpen()
  await ok.runFrames()
  await ok.approve()
  assert.equal(ok.flow.current.step, 'saved')
  backgroundAndBack(ok)()
  assert.equal(ok.flow.current.step, 'idle', 'saved is not a pending notice')
})

await scenario('DrawingMenu: the same drawing returns through loading, with no focus event', async () => {
  for (const when of ['active', 'blurred', 'background'] as const) {
    const { m, outcome } = await legacyWriting()
    m.native.blurSurface()
    await outcome()
    const load = (id: string | null) => m.session.updateInputs({
      item: id ? { itemId: id, revision: 'r1' } : null, stage: async () => undefined,
    })
    for (const id of [null, 'drawing-b', null]) {
      load(id)
      assert.equal(m.flow.current.step, 'idle', 'no warning while loading or on B')
    }
    if (when === 'blurred') m.session.blurred()
    if (when === 'background') m.setAppState('background')
    load('drawing-a')
    if (when !== 'active') assert.equal(m.flow.current.step, 'idle', 'wait until visible')
    if (when === 'blurred') m.session.setFocused(true)
    if (when === 'background') m.setAppState('active')
    assert.equal(m.flow.current.step, 'maybe-saved', 'A is loaded and visible')
    m.flow.dismiss()
    load(null)
    load('drawing-a')
    assert.equal(m.flow.current.step, 'idle', 'dismissed warning stays dismissed')
    noRevival(m, when)
  }
})

for (const name of results) console.log(`  ok  ${name}`)
for (const failure of failures) console.log(`  FAIL  ${failure}`)
assert.deepEqual(failures, [], `${failures.length} Photos notice check(s) failed`)
console.log(`Photos approval notice: ${results.length} checks passed`)
