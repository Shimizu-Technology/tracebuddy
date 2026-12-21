// #103 / #141 recheck at 9bd0aa8: lifecycle edges on both platforms. The permission prompt's one interruption, the
// surface removed in a commit, focus return and inactive decisions. Production PhotoSaveFlow and createFocusReturn
// against the native double; React and native sources the double can't run are checked statically.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { createFocusReturn } from '../mobile/src/features/photos/focusReturn.ts'
import { deferred, setup, tick } from './photo-approval-native-double.ts'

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
const platforms = ['ios', 'android'] as const
type Harness = ReturnType<typeof setup>
// The prompt takes the app away: iOS resigns active; Android pauses the host and its window loses focus.
const away = ({ native, flow }: Harness, platform: 'ios' | 'android') => {
  if (platform === 'ios') { native.interrupt(); flow.end('inactive') } else { native.interrupt(); flow.end('background'); native.blurSurface() }
}
// Back: iOS becomes active; the Android host resumes and the sheet's window regains focus.
const back = ({ native }: Harness, platform: 'ios' | 'android') => {
  native.resume()
  if (platform === 'android') native.focusSurface()
}

await scenario('the prompt’s exemption covers one interruption: after a real return, a second one revokes even before the answer', async () => {
  for (const platform of platforms) {
    const harness = setup({ platform })
    const { flow, native, toDecision, flowId } = harness
    native.status = 'notDetermined'
    await toDecision()
    const deciding = flow.decide(flowId())
    await tick()
    away(harness, platform)
    back(harness, platform)
    away(harness, platform)
    native.answerPrompt('authorized')
    await tick()
    back(harness, platform)
    await deciding
    assert.equal(native.saved.length, 0, `${platform}: the second interruption revoked it for good`)
    assert.notEqual(flow.current.step, 'saved', platform)
  }
})

await scenario('the prompt alone, with its answer before or after the return, still saves exactly once', async () => {
  for (const platform of platforms) {
    for (const answerFirst of [true, false]) {
      const harness = setup({ platform })
      const { flow, native, toDecision, flowId } = harness
      native.status = 'notDetermined'
      await toDecision()
      const deciding = flow.decide(flowId())
      await tick()
      away(harness, platform)
      if (answerFirst) native.answerPrompt('authorized')
      back(harness, platform)
      if (!answerFirst) native.answerPrompt('authorized')
      await deciding
      assert.equal(native.saved.length, 1, `${platform}, answer ${answerFirst ? 'before' : 'after'} the return`)
      assert.equal(flow.current.step, 'saved')
    }
  }
})

// Until d368ba9 this expected one save: a resume without focus didn't count as a return, so the second pause was
// still exempt. Review-141 finding 2: any return ends the exemption (PhotoGate; the JVM cases run the Kotlin itself).
await scenario('Android: a resume without focus is a return; the next pause revokes even before focus or the answer', async () => {
  const harness = setup({ platform: 'android' })
  const { flow, native, toDecision, flowId } = harness
  native.status = 'notDetermined'
  await toDecision()
  const deciding = flow.decide(flowId())
  await tick()
  away(harness, 'android')
  native.resume() // resumed, window not yet focused: already back from the prompt
  native.interrupt()
  native.answerPrompt('authorized')
  native.resume()
  native.focusSurface()
  await deciding
  assert.equal(native.saved.length, 0)
  assert.notEqual(flow.current.step, 'saved')
})

await scenario('Android: a pause and a focus loss from the same prompt, each twice, still count as one', async () => {
  const harness = setup({ platform: 'android' })
  const { flow, native, toDecision, flowId } = harness
  native.status = 'notDetermined'
  await toDecision()
  const deciding = flow.decide(flowId())
  await tick()
  away(harness, 'android')
  native.interrupt()
  native.blurSurface()
  native.answerPrompt('authorized')
  back(harness, 'android')
  await deciding
  assert.equal(native.saved.length, 1)
  assert.equal(flow.current.step, 'saved')
})

await scenario('a surface removed in a commit: ending at layout cleanup beats the held gate; the old passive timing saved', async () => {
  for (const platform of platforms) {
    for (const ending of ['layout', 'passive'] as const) {
      const { flow, native, toDecision, flowId } = setup({ platform })
      native.holdFinal = deferred()
      await toDecision()
      const deciding = flow.decide(flowId())
      await tick()
      if (ending === 'layout') flow.end('left')
      native.holdFinal.resolve()
      await tick()
      if (ending === 'passive') flow.end('left')
      await deciding
      assert.equal(native.saved.length, ending === 'layout' ? 0 : 1, `${platform} ${ending}`)
    }
  }
})

await scenario('a delayed hold after the surface is disarmed opens nothing', async () => {
  let mounted = true
  const { flow, native } = setup({ admit: () => mounted })
  mounted = false
  flow.start()
  assert.equal(flow.current.step, 'idle')
  assert.equal(native.calls.length, 0)
  mounted = true
  flow.start()
  assert.equal(flow.current.step, 'challenge', 'effect replay re-arms')
})

await scenario('focus return: interrupted, left or switched before the close commits never restores; a normal close does once', async () => {
  const ok = { focused: true, active: true, source: 'tools' }
  const run = (events: (focus: ReturnType<typeof createFocusReturn>) => void) => {
    let restored = 0
    events(createFocusReturn(() => { restored += 1 }))
    return restored
  }
  assert.equal(run((f) => { f.opened('tools'); f.closed(); f.dismissed(ok) }), 1)
  assert.equal(run((f) => { f.opened('tools'); f.blurred(); f.closed(); f.dismissed(ok) }), 0, 'blurred before close')
  assert.equal(run((f) => { f.opened('tools'); f.inactive(); f.closed(); f.dismissed(ok) }), 0, 'inactive before close')
  assert.equal(run((f) => { f.opened('tools'); f.closed(); f.inactive(); f.dismissed(ok) }), 0, 'inactive after close')
  assert.equal(run((f) => { f.opened('keepsake'); f.sourceChanged('tools'); f.closed(); f.dismissed(ok) }), 0, 'switched before close')
  assert.equal(run((f) => { f.opened('keepsake'); f.closed(); f.dismissed(ok) }), 0, 'another button is showing now')
  assert.equal(run((f) => { f.opened('tools'); f.inactive(); f.closed(); f.opened('tools'); f.closed(); f.dismissed(ok) }), 1, 'a later normal flow restores again')
})

await scenario('iOS and Android: no approval is issued or decided while inactive', async () => {
  for (const platform of platforms) {
    const opening = setup({ platform })
    opening.flow.start()
    await tick()
    const asked = opening.flow.current
    opening.native.interrupt()
    // Android (PhotoGate): the observed pause also ends the watched question at once. Its queued answer opens nothing.
    if (platform === 'android') assert.equal(opening.flow.current.step, 'idle', 'android: the pause ended the question')
    if (asked.step === 'challenge') await opening.flow.answer(asked.question.id, asked.question.answer)
    assert.notEqual(opening.flow.current.step, 'decide', `${platform}: open refused while inactive`)
    assert.equal(opening.native.approvals.size, 0, `${platform}: nothing approved`)

    const deciding = setup({ platform })
    await deciding.toDecision()
    deciding.native.active = false
    await deciding.flow.decide(deciding.flowId())
    assert.equal(deciding.native.approvals.size, 0, `${platform}: a decision while inactive spends the approval`)
    deciding.native.active = true
    await deciding.flow.decide(deciding.flowId())
    assert.equal(deciding.native.saved.length, 0)
  }
})

const mobile = join(new URL('..', import.meta.url).pathname, 'mobile')
const read = (path: string) => readFileSync(join(mobile, path), 'utf8')
await scenario('sources: layout-commit teardown, admission, focus source, interruption wiring', async () => {
  const hook = read('src/features/photos/usePhotoSave.tsx')
  const photoSession = read('src/features/photos/photoSession.ts')
  assert.match(hook, /useLayoutEffect\(\(\) => \{\n\s+session\.setMounted\(true\)\n\s+return \(\) => session\.setMounted\(false\)/, 'armed and disarmed with the commit')
  assert.match(photoSession, /if \(!next\) \{\n\s+focusReturn\.blurred\(\)\n\s+flow\.end\('left'\)/, 'disarming ends the flow at once')
  assert.match(photoSession, /admit: \(surface\) => localWorkAllowed\(\) && mounted && focused/)
  assert.match(hook, /return \(\) => \{\n\s+subscription\.remove\(\)\n\s+flow\.end\('left'\)/, 'the passive cleanup still runs')
  assert.match(hook, /focusReturn\.sourceChanged\(surface\)/)
})

const previewModule = await import('../mobile/src/features/photos/usePreviewReadiness.ts').catch(() => null) as Record<string, unknown> | null
await scenario('the whole decision preview is bounded: no answer in time is an error, once; ready first wins; exit is silent', async () => {
  const create = previewModule?.createPreviewDeadline as ((events: () => { onReady: () => void; onError: () => void }, ms: number) => {
    events: { onReady: () => void; onError: () => void }; dispose: () => void
  }) | undefined
  assert.ok(create, 'usePreviewReadiness exports createPreviewDeadline')
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
  const calls: string[] = []
  const events = () => ({ onReady: () => calls.push('ready'), onError: () => calls.push('error') })
  create(events, 5) // a paper Image or guide fetch that never answers
  await wait(20)
  assert.deepEqual(calls, ['error'])
  calls.length = 0
  const loaded = create(events, 5)
  loaded.events.onReady()
  loaded.events.onError()
  await wait(20)
  assert.deepEqual(calls, ['ready'], 'first answer counts; no late timeout')
  calls.length = 0
  const left = create(events, 5)
  left.dispose()
  left.events.onReady()
  await wait(20)
  assert.deepEqual(calls, [], 'disposed on exit: nothing reported')
})

await scenario('sources: preview shows the whole picture inside its frame, bounded loading, stable answer slots, permission copy', async () => {
  const sheet = read('src/features/photos/PhotoSaveSheet.tsx')
  const previewStyle = sheet.slice(sheet.indexOf('  preview: {'), sheet.indexOf('  details: {'))
  assert.doesNotMatch(previewStyle, /overflow/, 'the rounded frame never clips the picture’s corners')
  assert.match(sheet, /const picture = preview - 2 \* previewInset/)
  assert.match(sheet, /renderPreview\(picture, events\)/)
  assert.match(sheet, /const previewInset = theme\.border\.emphasis \+ Math\.ceil\(theme\.radius\.tile \* 0\.3\)/, 'inset past the corner curve')
  assert.match(sheet, /<View key=\{`answer-\$\{slot\}`\} style=\{\[styles\.choiceSlot, !ready && styles\.reserved\]\}/, 'each answer has its own slot, laid out before it is ready')
  assert.match(sheet, /disabled=\{!ready\}/, 'no answer before the watch is ready')
  assert.match(sheet, /choiceSlot: \{ flexBasis: 96, minWidth: 96, flexGrow: 1 \}/)
  assert.match(read('src/features/draw/ApprovalPreview.tsx'), /const events = usePreviewDeadline\(shown\)\n\s+if \(session\.paperPhoto\)/, 'paper and ink previews are both bounded')
  const app = readFileSync(join(mobile, 'app.json'), 'utf8')
  assert.doesNotMatch(app, /when you tap Save to Photos/, 'iOS copy no longer says a tap saves')
  assert.match(app, /only after a grown-up chooses Save to Photos and confirms/)
})

for (const name of results) console.log(`  ok  ${name}`)
for (const failure of failures) console.log(`  FAIL  ${failure}`)
assert.deepEqual(failures, [], `${failures.length} Photos lifecycle check(s) failed`)
console.log(`Photos approval lifecycle: ${results.length} checks passed`)
