// #103: behaviour cases for photo-approval-check.ts, in real event orders, against the production PhotoSaveFlow.
import assert from 'node:assert/strict'

import { contentHash, createGrownUpQuestion, isPhotoSaveBusy } from '../mobile/src/features/photos/photoSaveFlow.ts'
import { sessionExportRevision } from '../mobile/src/features/photos/exportRevision.ts'
import { deferred, setup, tick } from './photo-approval-native-double.ts'

const results: string[] = []
async function scenario(name: string, run: () => Promise<void>) {
  await run()
  results.push(name)
}

await scenario('the grown-up question is two-digit addition with four distinct choices', async () => {
  for (let index = 0; index < 200; index += 1) {
    const question = createGrownUpQuestion(index)
    assert.equal(new Set(question.choices).size, 4)
    assert.ok(question.choices.includes(question.answer))
    assert.match(question.text, /^What is \d\d \+ \d{1,2}\?$/)
  }
})

await scenario('hold alone (or a tap on native, which never reaches start) saves nothing', async () => {
  const { flow, native } = setup()
  flow.start()
  assert.equal(flow.current.step, 'challenge')
  flow.start()
  assert.equal(native.calls.length, 0)
  assert.equal(native.saved.length, 0)
})

await scenario('prior Photos permission still needs the answer, the loaded preview and the decision', async () => {
  for (const platform of ['ios', 'android'] as const) {
    const { flow, native, answerRight, flowId } = setup({ platform })
    flow.start()
    await answerRight()
    assert.equal(flow.current.step, 'decide')
    await flow.decide(flowId())
    assert.deepEqual(native.calls, ['open'], `${platform}: Save does nothing while the preview is loading`)
    assert.equal(native.saved.length, 0)
  }
})

await scenario('a wrong answer saves nothing and replaces the question; an old answer is ignored', async () => {
  const { flow, native } = setup()
  flow.start()
  const first = flow.current
  if (first.step !== 'challenge') throw new Error()
  const wrong = first.question.choices.find((choice) => choice !== first.question.answer)!
  await flow.answer(first.question.id, wrong)
  const second = flow.current
  if (second.step !== 'challenge') throw new Error()
  assert.equal(second.wrong, true)
  assert.notEqual(second.question.id, first.question.id)
  await flow.answer(first.question.id, first.question.answer)
  assert.equal(flow.current, second, 'the old question’s right answer does nothing')
  assert.equal(native.calls.length, 0)
})

await scenario('the preview counts only for this flow and this revision; a failed preview keeps Cancel and saves nothing', async () => {
  const { flow, native, answerRight, flowId } = setup()
  flow.start()
  await answerRight()
  const id = flowId()
  flow.previewReady('another-flow', 'r1')
  flow.previewReady(id, 'r0')
  assert.equal(flow.current.step === 'decide' && flow.current.preview, 'loading')
  flow.previewFailed(id)
  assert.equal(flow.current.step === 'decide' && flow.current.preview, 'failed')
  flow.previewReady(id, 'r1')
  await flow.decide(id)
  assert.equal(native.saved.length, 0)
  flow.end('cancel')
  assert.equal(flow.current.step, 'idle')
  assert.equal(native.approvals.size, 0)
})

await scenario('the decision saves exactly one copy of the approved snapshot and removes every temporary file', async () => {
  for (const platform of ['ios', 'android'] as const) {
    const { flow, native, temps, staged, toDecision, flowId } = setup({ platform })
    await toDecision()
    await flow.decide(flowId())
    assert.equal(flow.current.step, 'saved')
    assert.equal(native.saved.length, 1)
    assert.equal(native.saved[0]!.binding.itemId, 'drawing-a')
    assert.equal(native.saved[0]!.binding.revision, 'r1')
    assert.equal(staged[0]!.item.snapshot, 'contents-a1', 'staging got the approved snapshot')
    assert.deepEqual(native.calls, ['open', 'decide', 'requestAccess', 'check', 'save'])
    assert.equal(temps.size, 0)
    assert.equal(native.ownedCopies.size + native.pending.size, 0)
    assert.equal(native.approvals.size, 0)
  }
})

await scenario('a double decision and a reused approval save once', async () => {
  const { flow, native, toDecision, flowId } = setup()
  await toDecision()
  const id = flowId()
  const approvalId = [...native.approvals.keys()][0]!
  const binding = native.approvals.get(approvalId)!.binding
  await Promise.all([flow.decide(id), flow.decide(id), flow.decide(id)])
  assert.equal(native.saved.length, 1)
  await flow.decide(id)
  assert.equal(await native.api.save(approvalId, binding, 'again.png'), 'revoked')
  assert.equal(await native.api.decide(approvalId, binding), false)
  assert.equal(native.saved.length, 1)
})

await scenario('Cancel after the final block is queued but before it runs: Cancel wins, nothing is written, and it says so', async () => {
  for (const platform of ['ios', 'android'] as const) {
    const { flow, native, temps, toDecision, flowId } = setup({ platform })
    native.holdFinal = deferred()
    await toDecision()
    const deciding = flow.decide(flowId())
    await tick()
    assert.equal(native.copies, 1, 'the copy exists and the final block is queued')
    flow.end('cancel')
    assert.deepEqual(native.revokes, ['revoked'], `${platform}: revoke recorded synchronously, before the queued block`)
    assert.equal(flow.current.step, 'idle', 'nothing was saved, so no “may be in Photos”')
    native.holdFinal.resolve()
    await deciding
    assert.equal(native.saved.length, 0)
    assert.equal(native.ownedCopies.size + native.pending.size, 0, 'the staged copy or pending entry is removed')
    assert.equal(temps.size, 0)
  }
})

await scenario('the earlier queued revoke loses that race (this is the bug the synchronous revoke fixes)', async () => {
  const { flow, native, toDecision, flowId } = setup({ queuedRevoke: true })
  native.holdFinal = deferred()
  await toDecision()
  const deciding = flow.decide(flowId())
  await tick()
  flow.end('cancel')
  native.holdFinal.resolve()
  await deciding
  await tick()
  assert.equal(native.saved.length, 1, 'with a queued revoke, the already-queued final block saved after Cancel')
})

// iOS hands the copy to Photos and learns the result later. Android's publication is one step under the lock, so a
// Cancel either wins before it or waits for its real outcome (photo-approval-repair-cases.ts).
await scenario('iOS: Cancel after Photos was called: one copy, no duplicate, and the grown-up is told it may be in Photos', async () => {
  for (const platform of ['ios'] as const) {
    const { flow, native, temps, toDecision, flowId } = setup({ platform })
    native.holdPhotos = deferred()
    await toDecision()
    const deciding = flow.decide(flowId())
    await tick()
    assert.equal(native.saved.length, 1, 'handed to Photos')
    flow.end('cancel')
    assert.deepEqual(native.revokes, ['dispatched'])
    assert.equal(flow.current.step, 'maybe-saved')
    native.holdPhotos.resolve(true)
    await deciding
    assert.equal(flow.current.step, 'maybe-saved', 'the late result does not change the message')
    assert.equal(native.saved.length, 1)
    assert.equal(native.ownedCopies.size + native.pending.size, 0)
    assert.equal(temps.size, 0)
  }
})

await scenario('Cancel while the staging block waits in its queue: no copy is ever made', async () => {
  for (const platform of ['ios', 'android'] as const) {
    const { flow, native, toDecision, flowId } = setup({ platform })
    native.holdQueue = deferred()
    await toDecision()
    const deciding = flow.decide(flowId())
    await tick()
    assert.ok(native.calls.includes('save'))
    flow.end('cancel')
    native.holdQueue.resolve()
    await deciding
    assert.equal(native.copies, 0)
    assert.equal(native.saved.length, 0)
    assert.equal(flow.current.step, 'idle')
  }
})

await scenario('cancel during app-side staging runs the stage cleanup at once, before staging returns', async () => {
  const { flow, native, cleaned, temps, toDecision, flowId, holdStage } = setup()
  const stage = holdStage()
  await toDecision()
  const deciding = flow.decide(flowId())
  await tick()
  assert.equal(flow.current.step, 'working')
  flow.end('cancel')
  assert.deepEqual(cleaned, ['tmp-1.png'], 'owner readiness is released immediately, so Back and Camera work')
  stage.resolve()
  await deciding
  assert.equal(native.saved.length, 0)
  assert.equal(temps.size, 0)
  assert.equal(native.approvals.size, 0)
})

await scenario('denied Photos access saves nothing and offers a safe return; re-entry needs a fresh question', async () => {
  const { flow, native, staged, toDecision, flowId } = setup()
  native.status = 'denied'
  await toDecision()
  await flow.decide(flowId())
  assert.equal(flow.current.step, 'denied')
  assert.equal(staged.length, 0, 'nothing is staged without access')
  flow.dismiss()
  assert.equal(flow.current.step, 'idle')
  native.status = 'authorized'
  flow.start()
  assert.equal(flow.current.step, 'challenge')
  assert.equal(native.saved.length, 0)
})

await scenario('iOS: the Photos prompt survives the inactivity it causes; a grant before becoming active waits, then saves once', async () => {
  const { flow, native, toDecision, flowId } = setup()
  native.status = 'notDetermined'
  await toDecision()
  const deciding = flow.decide(flowId())
  await tick()
  assert.ok(native.prompt, 'the system prompt is showing')
  native.interrupt()
  flow.end('inactive')
  assert.equal(flow.current.step, 'working')
  native.answerPrompt('authorized')
  await tick()
  assert.equal(flow.current.step === 'working' && flow.current.phase, 'access', 'the grant waits while the app is inactive')
  assert.equal(native.calls.includes('check'), false)
  native.resume()
  await deciding
  assert.equal(flow.current.step, 'saved')
  assert.equal(native.saved.length, 1)
})

await scenario('iOS: background during the prompt revokes; a late grant and returning to the app revive nothing', async () => {
  const { flow, native, staged, toDecision, flowId } = setup()
  native.status = 'notDetermined'
  await toDecision()
  const deciding = flow.decide(flowId())
  await tick()
  native.interrupt()
  flow.end('inactive')
  native.leave()
  flow.end('background')
  assert.equal(flow.current.step, 'idle')
  native.answerPrompt('authorized')
  native.resume()
  await deciding
  assert.equal(flow.current.step, 'idle')
  assert.equal(staged.length, 0)
  assert.equal(native.saved.length, 0)
})

await scenario('an unrelated interruption on the decision screen or while saving revokes; no dispatch while inactive', async () => {
  const onDecision = setup()
  await onDecision.toDecision()
  const id = onDecision.flowId()
  onDecision.native.interrupt()
  onDecision.flow.end('inactive')
  assert.equal(onDecision.flow.current.step, 'idle')
  await onDecision.flow.decide(id)
  assert.equal(onDecision.native.saved.length, 0)

  // Even if JavaScript never heard about it, the final gate refuses while the app is inactive.
  const whileSaving = setup()
  whileSaving.native.holdFinal = deferred()
  await whileSaving.toDecision()
  const deciding = whileSaving.flow.decide(whileSaving.flowId())
  await tick()
  whileSaving.native.active = false
  whileSaving.native.holdFinal.resolve()
  await deciding
  assert.equal(whileSaving.native.saved.length, 0)
  assert.equal(whileSaving.flow.current.step, 'stopped')
})

await scenario('Android: the permission prompt pauses the app without ending the flow, then saves once', async () => {
  const { flow, native, toDecision, flowId } = setup({ platform: 'android' })
  native.status = 'notDetermined'
  await toDecision()
  const deciding = flow.decide(flowId())
  await tick()
  assert.ok(native.prompt, 'the legacy write prompt is showing')
  native.interrupt()
  flow.end('background')
  assert.equal(flow.current.step, 'working')
  native.answerPrompt('authorized')
  native.resume()
  await deciding
  assert.equal(flow.current.step, 'saved')
  assert.equal(native.saved.length, 1)
  assert.equal(native.pending.size, 0)
})

await scenario('Android: leaving the app during the prompt revokes it; a late grant saves nothing', async () => {
  const { flow, native, staged, toDecision, flowId } = setup({ platform: 'android' })
  native.status = 'notDetermined'
  await toDecision()
  const deciding = flow.decide(flowId())
  await tick()
  native.interrupt()
  flow.end('background')
  native.leave()
  await deciding
  // The stop revokes the prompt and (PhotoGate) reports the watched flow, which ends it at once: closed, not stopped.
  assert.equal(flow.current.step, 'idle')
  native.answerPrompt('authorized')
  native.resume()
  await tick()
  assert.equal(staged.length, 0)
  assert.equal(native.saved.length, 0)
  assert.equal(native.approvals.size, 0)
})

await scenario('Android: background outside the prompt ends the flow', async () => {
  const { flow, native, toDecision, flowId } = setup({ platform: 'android' })
  await toDecision()
  const id = flowId()
  native.leave()
  flow.end('background')
  assert.equal(flow.current.step, 'idle')
  await flow.decide(id)
  assert.equal(native.saved.length, 0)
})

await scenario('switching to another drawing, or the same drawing changing, ends the flow', async () => {
  const switched = setup()
  await switched.toDecision()
  const id = switched.flowId()
  switched.setItem({ itemId: 'drawing-b', revision: 'r1' })
  await switched.flow.decide(id)
  assert.equal(switched.native.saved.length, 0)
  assert.equal(switched.native.approvals.size, 0)

  // Even if the screen missed it, a changed revision gives no binding and the flow stops.
  const edited = setup()
  await edited.toDecision()
  edited.setItemSilently({ itemId: 'drawing-a', revision: 'r2' })
  await edited.flow.decide(edited.flowId())
  assert.equal(edited.flow.current.step, 'stopped')
  assert.equal(edited.native.saved.length, 0)
  assert.equal(edited.native.approvals.size, 0)
})

await scenario('a changed picture during staging is refused at the hand-off', async () => {
  const { flow, native, temps, toDecision, flowId, setItemSilently, holdStage } = setup()
  const stage = holdStage()
  await toDecision()
  const deciding = flow.decide(flowId())
  await tick()
  setItemSilently({ itemId: 'drawing-a', revision: 'r2' })
  stage.resolve()
  await deciding
  assert.equal(native.saved.length, 0)
  assert.equal(temps.size, 0)
})

await scenario('an equal-date replacement with different contents or image references gets a new revision', async () => {
  const base = { version: 2, sessionId: 's1', title: 'Fish', createdAt: 'c', updatedAt: '2026-12-18T10:00:00.000Z', strokes: [], stickers: [],
    canvasWidth: 1, canvasHeight: 1, guideOpacity: 0.2, guideOnTop: true, markerColor: '#000', markerWidth: 4, brushToolId: 'marker',
    source: { kind: 'upload', uploadedImage: { uri: 'file:///a.jpg', name: 'a' } } } as unknown as Parameters<typeof sessionExportRevision>[0]
  const sameDate = { ...base, source: { kind: 'upload', uploadedImage: { uri: 'file:///b.jpg', name: 'a' } } } as typeof base
  const inked = { ...base, strokes: [{ id: 'x' }] } as unknown as typeof base
  assert.notEqual(sessionExportRevision(base), sessionExportRevision(sameDate))
  assert.notEqual(sessionExportRevision(base), sessionExportRevision(inked))
  assert.equal(sessionExportRevision(base), sessionExportRevision({ ...base }), 'equal contents give an equal revision')
  assert.ok(sessionExportRevision(base).startsWith(base.updatedAt))
  assert.notEqual(contentHash('a'), contentHash('b'))
})

await scenario('a reserved preparation: Cancel, Keep drawing, leaving or a newer request ignore its delayed result', async () => {
  for (const reason of ['cancel', 'left', 'background', 'changed'] as const) {
    const flush = deferred<boolean>()
    let calls = 0
    const { flow, native, setItem } = setup({ beforeStart: () => { calls += 1; return flush.promise } })
    flow.start()
    assert.equal(flow.current.step, 'preparing', 'the flow is reserved before the flush is awaited')
    if (reason === 'changed') setItem({ itemId: 'drawing-b', revision: 'r1' })
    else flow.end(reason)
    assert.equal(flow.current.step, 'idle')
    flush.resolve(true)
    await tick()
    assert.equal(flow.current.step, 'idle', `${reason}: the delayed flush does not open the question`)
    assert.equal(calls, 1)
    assert.equal(native.calls.length, 0)
  }
  // A later request: the first flush's late result belongs to an ended flow.
  const first = deferred<boolean>()
  const second = deferred<boolean>()
  const flushes = [first, second]
  const later = setup({ beforeStart: () => flushes.shift()!.promise })
  later.flow.start()
  later.flow.end('cancel')
  later.flow.start()
  const secondId = later.flowId()
  first.resolve(true)
  await tick()
  assert.equal(later.flow.current.step, 'preparing')
  second.resolve(true)
  await tick()
  assert.equal(later.flow.current.step, 'challenge')
  assert.equal(later.flowId(), secondId)
})

await scenario('settling the last stroke may change the revision while reserved; the question binds the settled picture', async () => {
  const flush = deferred<boolean>()
  const { flow, native, setItem, answerRight, previewLoads, flowId } = setup({ beforeStart: () => flush.promise })
  flow.start()
  setItem({ itemId: 'drawing-a', revision: 'r2', snapshot: 'contents-a2' })
  assert.equal(flow.current.step, 'preparing')
  flush.resolve(true)
  await tick()
  await answerRight()
  previewLoads()
  await flow.decide(flowId())
  assert.equal(native.saved[0]!.binding.revision, 'r2')
})

await scenario('a missing native module explains itself before any preparation and never falls back', async () => {
  let prepared = 0
  const { flow } = setup({ native: false, beforeStart: async () => { prepared += 1; return true } })
  flow.start()
  assert.equal(flow.current.step, 'unavailable')
  assert.equal(prepared, 0)
  assert.equal(isPhotoSaveBusy(flow.current), false)
  flow.dismiss()
  assert.equal(flow.current.step, 'idle')
})

await scenario('a delayed callback from a cancelled flow cannot finish in a new flow on another drawing', async () => {
  const { flow, native, toDecision, flowId, setItem } = setup()
  native.status = 'notDetermined'
  await toDecision()
  const old = flow.decide(flowId())
  await tick()
  flow.end('cancel')
  setItem({ itemId: 'drawing-b', revision: 'r9' })
  native.status = 'authorized'
  await toDecision()
  assert.equal(flow.current.step, 'decide')
  native.prompt?.resolve('authorized')
  await old
  assert.equal(native.saved.length, 0, 'the old flow saved nothing')
  assert.equal(flow.current.step, 'decide', 'the new flow still waits for its own decision')
  await flow.decide(flowId())
  assert.equal(native.saved.length, 1)
  assert.equal(native.saved[0]!.binding.itemId, 'drawing-b')
})

await scenario('leaving the screen (or a route covering it) ends every step; stale results stay hidden', async () => {
  for (const at of ['challenge', 'decide', 'working'] as const) {
    const { flow, native, answerRight, previewLoads, flowId, holdStage, temps } = setup()
    const stage = holdStage()
    flow.start()
    let deciding: Promise<void> | undefined
    if (at !== 'challenge') { await answerRight(); previewLoads() }
    if (at === 'working') { deciding = flow.decide(flowId()); await tick() }
    flow.end('left')
    assert.equal(flow.current.step, 'idle', `left during ${at}`)
    stage.resolve()
    await deciding
    assert.equal(flow.current.step, 'idle')
    assert.equal(native.saved.length, 0)
    assert.equal(temps.size, 0)
  }
})

await scenario('no picture, no flow', async () => {
  const { flow } = setup({ item: null })
  flow.start()
  assert.equal(flow.current.step, 'idle')
})

for (const name of results) console.log(`  ok  ${name}`)
console.log(`Photos approval flow: ${results.length} synthetic scenarios passed against the production PhotoSaveFlow`)
