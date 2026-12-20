// #103 / #141 recheck at 9bd0aa8: Android keeps a child's picture private until the approved handoff, and a shade
// over the grown-up question ends the flow. Event-order cases drive the production PhotoSaveFlow against the native
// double (which follows TraceBuddyActionsModule.kt); source checks cover what the double can't run.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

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
const question = (flow: ReturnType<typeof setup>['flow']) => {
  const state = flow.current
  if (state.step !== 'challenge') throw new Error(`not in challenge: ${state.step}`)
  return state.question
}

// ---------------------------------------------------------------------------------------------------------------
// A shade over the grown-up question.

await scenario('Android: the shade over the question ends the flow; the old question’s late right answer opens nothing', async () => {
  const { flow, native } = setup({ platform: 'android' })
  flow.start()
  await tick()
  const asked = question(flow)
  assert.equal(native.watching?.flowId, flow.current.step === 'challenge' ? flow.current.flowId : '', 'the sheet’s window is watched')
  assert.equal(native.watching?.seen, true)
  native.blurSurface()
  assert.equal(flow.current.step, 'idle', 'the interrupted flow ends at once')
  native.focusSurface()
  await flow.answer(asked.id, asked.answer)
  assert.equal(flow.current.step, 'idle')
  assert.ok(!native.calls.includes('open'), 'no approval is issued for the old question')
})

await scenario('Android: showing the sheet is not an interruption; focus loss before its window was ever focused is ignored', async () => {
  const { flow, native, answerRight, previewLoads, flowId } = setup({ platform: 'android' })
  native.windowFocused = false
  flow.start()
  await tick()
  assert.equal(native.watching?.seen, false, 'watched before the dialog window has focus')
  native.blurSurface()
  assert.equal(flow.current.step, 'challenge', 'mounting focus changes do not end it')
  native.focusSurface()
  await answerRight()
  previewLoads()
  await flow.decide(flowId())
  assert.equal(flow.current.step, 'saved')
  assert.equal(native.saved.length, 1)
})

await scenario('Android: a shade between the right answer and open: the module refuses that flow and nothing is left approved', async () => {
  const { flow, native } = setup({ platform: 'android' })
  flow.start()
  await tick()
  const asked = question(flow)
  const answering = flow.answer(asked.id, asked.answer)
  native.blurSurface()
  native.focusSurface()
  await answering
  assert.equal(flow.current.step, 'idle')
  assert.equal(native.approvals.size, 0, 'no approval survives')
  // Even if JavaScript had missed the event, open refuses the interrupted flow.
  const id = native.interruptedFlow!
  assert.equal(await native.api.open({ itemId: 'drawing-a', revision: 'r1', destination: 'photos', action: 'save-picture', generation: 9, flowId: id }, 1), null)
})

await scenario('Android: a shade while preparing or on the decision ends it; the late settle is ignored', async () => {
  const settle = deferred<boolean>()
  const preparing = setup({ platform: 'android', beforeStart: () => settle.promise })
  preparing.flow.start()
  assert.equal(preparing.flow.current.step, 'preparing')
  await tick()
  preparing.native.blurSurface()
  assert.equal(preparing.flow.current.step, 'idle')
  settle.resolve(true)
  await tick()
  assert.equal(preparing.flow.current.step, 'idle', 'a settle after the shade opens no question')

  const deciding = setup({ platform: 'android' })
  await deciding.toDecision()
  deciding.native.blurSurface()
  assert.equal(deciding.flow.current.step, 'idle')
  assert.equal(deciding.native.approvals.size, 0)
  await deciding.flow.decide(deciding.flowId())
  assert.equal(deciding.native.saved.length, 0)
})

await scenario('Android: only this flow’s own permission prompt keeps it; a stale event never ends a newer flow', async () => {
  const prompt = setup({ platform: 'android' })
  prompt.native.status = 'notDetermined'
  await prompt.toDecision()
  const deciding = prompt.flow.decide(prompt.flowId())
  await tick()
  prompt.native.interrupt()
  prompt.flow.end('background')
  prompt.native.blurSurface()
  assert.equal(prompt.flow.current.step, 'working', 'the prompt is not an interruption')
  prompt.native.answerPrompt('authorized')
  // Back from the prompt: the host resumes and the sheet's window regains focus (PhotoGate needs both).
  prompt.native.resume()
  prompt.native.focusSurface()
  await deciding
  assert.equal(prompt.flow.current.step, 'saved')

  const stale = setup({ platform: 'android' })
  stale.flow.start()
  await tick()
  const first = stale.flowId()
  stale.flow.end('cancel')
  stale.flow.start()
  await tick()
  stale.flow.surfaceInterrupted(first)
  assert.equal(stale.flow.current.step, 'challenge', 'the newer flow continues')
})

await scenario('iOS: no window watch; the inactive app state still ends the question', async () => {
  const { flow, native } = setup({ platform: 'ios' })
  flow.start()
  await tick()
  assert.equal(native.watches, 0)
  flow.end('inactive')
  assert.equal(flow.current.step, 'idle')
})

// ---------------------------------------------------------------------------------------------------------------
// Android 9 and earlier: nothing readable outside the app until the approved handoff.

await scenario('Android ≤9: Cancel before the handoff writes nothing to shared storage; Cancel after it is told "dispatched"', async () => {
  const before = setup({ platform: 'android' })
  before.native.legacy = true
  before.native.holdFinal = deferred()
  await before.toDecision()
  const running = before.flow.decide(before.flowId())
  await tick()
  before.flow.end('cancel')
  before.native.holdFinal.resolve()
  await running
  assert.equal(before.native.shared.size, 0, 'no file in DCIM')
  assert.deepEqual(before.native.revokes, ['revoked'])
  assert.equal(before.flow.current.step, 'idle')

  const after = setup({ platform: 'android' })
  after.native.legacy = true
  after.native.holdRest = deferred()
  await after.toDecision()
  const writing = after.flow.decide(after.flowId())
  await tick()
  assert.deepEqual([...after.native.shared.values()], ['partial'], 'the first bytes reached DCIM at the gate')
  after.flow.end('cancel')
  assert.deepEqual(after.native.revokes, ['dispatched'])
  assert.equal(after.flow.current.step, 'maybe-saved')
  after.native.holdRest.resolve()
  await writing
  assert.deepEqual([...after.native.shared.values()], ['complete'], 'an approved handoff finishes; it cannot be recalled')
})

await scenario('Android ≤9: a failed write removes its own partial file and reports failure; an undeletable one is uncertain', async () => {
  for (const cleanupFails of [false, true]) {
    const { flow, native, toDecision, flowId } = setup({ platform: 'android' })
    native.legacy = true
    native.restFails = true
    native.cleanupFails = cleanupFails
    await toDecision()
    await flow.decide(flowId())
    assert.equal(flow.current.step, cleanupFails ? 'maybe-saved' : 'failed')
    assert.equal(native.saved.length, 0)
    assert.equal(native.shared.size, cleanupFails ? 1 : 0)
  }
})

await scenario('Android ≤9: saved only once the scanner indexed it; a null, throwing or late scan is uncertain and the photo stays', async () => {
  for (const scan of ['indexed', 'null', 'throw', 'late'] as const) {
    const { flow, native, toDecision, flowId } = setup({ platform: 'android' })
    native.legacy = true
    native.scan = scan
    await toDecision()
    await flow.decide(flowId())
    assert.equal(flow.current.step, scan === 'indexed' ? 'saved' : 'maybe-saved', `${scan}: never a failure that invites a duplicate`)
    assert.deepEqual([...native.shared.values()], ['complete'], `${scan}: the released photo is never deleted`)
  }
})

await scenario('Android 10+: an ambiguous IS_PENDING update never deletes a published photo', async () => {
  for (const [update, step, row] of [['ok', 'saved', 'visible'], ['throw-published', 'saved', 'visible'], ['throw-unknown', 'maybe-saved', 'visible'], ['zero', 'failed', undefined]] as const) {
    const { flow, native, toDecision, flowId } = setup({ platform: 'android' })
    native.update = update
    await toDecision()
    await flow.decide(flowId())
    assert.equal(flow.current.step, step, update)
    assert.equal([...native.rows.values()][0], row, `${update}: the row is ${row ?? 'removed (confirmed pending)'}`)
  }
})

// ---------------------------------------------------------------------------------------------------------------
// The capture source, and the Kotlin and React sources the double stands in for.

const captureUtils = await import('../mobile/captureUtils.ts') as Record<string, unknown>
await scenario('capture source: Android keeps the export in memory; iOS uses its private temporary file; only files are released', async () => {
  const result = captureUtils.photoCaptureResult as ((os: string) => string) | undefined
  const releaseFile = captureUtils.releaseFileCapture as ((release: (uri: string) => void) => (uri: string) => void) | undefined
  assert.ok(result && releaseFile, 'captureUtils exports photoCaptureResult and releaseFileCapture')
  assert.equal(result('android'), 'data-uri')
  assert.equal(result('ios'), 'tmpfile')
  const released: string[] = []
  const release = releaseFile((uri) => released.push(uri))
  release('data:image/png;base64,AAAA')
  release('file:///data/user/0/app/cache/ReactNative-snapshot-image1.png')
  assert.deepEqual(released, ['file:///data/user/0/app/cache/ReactNative-snapshot-image1.png'])
})

const mobile = join(new URL('..', import.meta.url).pathname, 'mobile')
const read = (path: string) => readFileSync(join(mobile, path), 'utf8')
const between = (text: string, from: string, to: string) => {
  const start = text.indexOf(from)
  return start < 0 ? '' : text.slice(start, text.indexOf(to, start + from.length))
}
await scenario('sources: both Photos captures, the Kotlin source rules, the ≤9 handoff and the window watch', async () => {
  for (const path of ['App.tsx', 'src/features/draw/usePhotoExport.tsx']) {
    const text = read(path)
    assert.match(text, /result: photoCaptureResult\(Platform\.OS\)/, `${path}: Android captures to memory`)
    assert.match(text, /releaseFileCapture\(releaseCapture\)/, `${path}: releases only a real temporary file`)
    assert.doesNotMatch(text, /result: 'tmpfile'/, `${path}: no fixed tmpfile`)
  }
  const kotlinDir = 'modules/tracebuddy-actions/android/src/main/java/expo/modules/tracebuddyactions'
  const moduleKt = read(`${kotlinDir}/TraceBuddyActionsModule.kt`)
  const gateKt = read(`${kotlinDir}/PhotoGate.kt`)
  const legacyKt = read(`${kotlinDir}/LegacyPublication.kt`)
  const kotlin = moduleKt + read(`${kotlinDir}/PhotoStorage.kt`) + gateKt + legacyKt
  assert.doesNotMatch(kotlin, /getExternalFilesDir|externalCacheDir|getExternalCacheDir/, 'no app-specific external storage at all')
  assert.doesNotMatch(kotlin, /renameTo\(/, 'no cross-volume rename')
  const source = between(kotlin, 'fun readSource(', '\n  }\n')
  assert.match(source, /startsWith\("data:image\/"\)/, 'reads an in-memory capture')
  assert.match(source, /context\.filesDir, context\.cacheDir/, 'or a file in internal storage only')
  assert.match(source, /size !in 1L\.\.MAX_BYTES/, 'reject an empty or oversized paper photo before allocation')
  assert.match(source, /input\.readFully\(bytes\)\s+if \(input\.read\(\) != -1\) return null/, 'reject a file that shrank or grew during the read')
  const publish = between(moduleKt, 'private fun publish(', 'private fun publishToMediaStore(')
  assert.match(publish, /return try \{[\s\S]*readSource\(context, source\)[\s\S]*catch \(error: Exception\)[\s\S]*gate\.drop\(approval, "failed"\)/,
    'a read error must retire the approval and return a result to the waiting Save')
  assert.match(moduleKt, /if \(!io\.submit \{ promise\.resolve\(publish\(ctx, approval, source\)\) \}\) promise\.resolve\(gate\.drop\(approval, "revoked"\)\)/,
    'shutdown before the read must also resolve Save')
  // Every storage task of every module instance holds one process-wide lock (scripts/android-photo-gate RecoveryCases).
  assert.match(between(legacyKt, 'internal class PhotoWorker(', '\n}\n'), /executor\.execute \{ storage\.withLock\(task\) \}/, 'storage work serialized across module instances')
  assert.doesNotMatch(moduleKt, /Executors\.|io\.execute/, 'the module schedules storage work only through PhotoWorker')
  assert.match(moduleKt, /context\?\.let \{ ctx -> io\.submit \{ removeLeftovers\(ctx\) \} \}/, 'start-up recovery and pending-row cleanup also run on it')
  // The legacy decisions themselves run on a JVM (scripts/android-photo-gate): first write, SecurityException, cleanup.
  const legacy = between(moduleKt, 'private fun publishLegacyPicture(', '\n  }\n')
  assert.match(legacy, /writeJournal\(/, 'a private journal names the file before it exists')
  assert.match(legacy, /return publishLegacy\(gate, approval, picture\.bytes, FileLegacyTarget\(target\), FIRST_CHUNK, \{ journal\.delete\(\) \}, \{ scanned\(context, target, mime\) \}\)/,
    'the module publishes through the JVM-tested LegacyPublication')
  const gate = between(legacyKt, '// Final gate (legacy)', '// End final gate (legacy)')
  assert.ok(gate.indexOf('target.create()') > 0 && gate.indexOf('target.create()') < gate.indexOf('exposed()'), 'possible exposure is recorded once the file exists')
  assert.ok(gate.indexOf('exposed()') < gate.indexOf('opened.write(pixels, 0, first)'), 'before the first bytes, under the lock')
  assert.doesNotMatch(gate, /pixels\.size - first/, 'the rest is written outside the lock')
  assert.match(kotlin, /private fun finishJournal\(/, 'leftovers are judged by the journal, never by name alone')
  assert.match(between(kotlin, 'private fun finishJournal(', '\n  }\n'), /recoverJournal\(journal, dcim\)/, 'recovery decisions are the JVM-tested recoverJournal')
  assert.match(legacyKt, /expected != null && found\.length < expected ->/, 'only a file proven shorter is removed; a complete one is kept and rescanned')
  // exists(), isFile() and length() read false or 0 on EACCES: never proof of absence or of a short file.
  for (const name of ['internal class FileLegacyTarget(', 'internal class FileRecoveredFile(']) {
    assert.doesNotMatch(between(legacyKt, name, '\n}\n'), /\.exists\(\)|\.isFile\b|\.length\(\)/, `${name} proves nothing from exists, isFile or length`)
  }
  assert.match(between(kotlin, 'fun scanned(', '\n  }\n'), /return answered && indexed != null/, 'a null, throwing or late scan is not saved')
  const media = between(moduleKt, 'private fun publishToMediaStore(', '\n  // Android 9 and earlier')
  assert.match(media, /pendingState\(resolver, row\)/, 'an ambiguous update is checked with MediaStore')
  assert.match(media, /"uncertain"/)
  assert.match(media, /if \(pendingState\(resolver, it\) == true\) resolver\.delete\(it, null, null\)/, 'only a confirmed pending row is deleted')
  assert.match(moduleKt, /AsyncFunction\("watch"\) \{ flowId: String, surfaceTag: Int\?, order: Double ->/)
  assert.match(moduleKt, /Events\("onSurfaceInterrupted"\)/)
  assert.match(moduleKt, /OnWindowFocusChangeListener \{ hasFocus -> gate\.focusChanged\(order, hasFocus\) \}/, 'focus events carry their watch order')
  assert.match(moduleKt, /onViewDetachedFromWindow\(v: View\) = gate\.watchExpired\(order\)/, 'a view leaving its window ends the watch')
  const open = between(moduleKt, 'AsyncFunction("open")', 'AsyncFunction("decide")')
  assert.match(open, /onWatchedView = tagged != null && tagged === surface && tagged\.isAttachedToWindow/, 'open needs the watched, attached view')
  assert.match(open, /if \(opened\.second\) host = WeakReference\(activity\)/, 'only an adopted host is recorded')
  assert.match(moduleKt, /if \(resumed\(activity\) && gate\.hostResumed\(adopt = true\)\) host = WeakReference\(activity\)/, 'the delayed start adopts only an unknown host, from the activity lifecycle')
  assert.match(moduleKt, /activityResumed = resumed\(activity\),\n\s+viewInActivity = tagged != null && activity != null && belongsTo\(tagged, activity\)/, 'open adopts from the lifecycle and the exact owned view')
  assert.match(moduleKt, /isAtLeast\(Lifecycle\.State\.RESUMED\)/, 'lifecycle proof, not window focus')
  assert.match(moduleKt, /return root\.token === token/, 'the view window carries the activity token')
  assert.match(moduleKt, /override fun onViewAttachedToWindow\(v: View\) = gate\.viewAttached\(order, v\.hasWindowFocus\(\)\)/, 'attach reads the focus Android won’t send')
  assert.match(moduleKt, /mapOf\("flowId" to flowId, "reason" to reason\)/, 'interruptions carry their reason')
  assert.doesNotMatch(kotlin, /WindowInspector/, 'no unrelated focused window stands in for a lost sheet tag')
  const swift = read('modules/tracebuddy-actions/ios/TraceBuddyActionsModule.swift')
  assert.match(between(swift, 'AsyncFunction("open")', 'AsyncFunction("decide")'), /guard self\.appActive else \{ return false \}/, 'iOS open refuses while inactive')
  assert.match(between(swift, 'AsyncFunction("decide")', 'AsyncFunction("requestAccess")'), /guard self\.appActive else \{\n\s+self\.approvals\.removeValue\(forKey: id\)/, 'iOS decide refuses while inactive')
  assert.match(swift, /approval\.stage == \.awaitingAccess && !approval\.promptReturned \{\n\s+approval\.promptAway = true/, 'iOS: the prompt exemption is used once')
  assert.match(read('src/features/photos/usePhotoSave.tsx'), /onInterrupted\?\.\(\(id, reason\) => session\.interrupted\(id, reason\)\)/)
  assert.match(read('src/features/photos/photoSession.ts'), /watchSurface: /)
})

for (const name of results) console.log(`  ok  ${name}`)
for (const failure of failures) console.log(`  FAIL  ${failure}`)
assert.deepEqual(failures, [], `${failures.length} Android Photos check(s) failed`)
console.log(`Photos approval Android: ${results.length} checks passed`)
