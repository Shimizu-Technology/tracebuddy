// #103 / #141 recheck at 27a25be against 7796ce8: the Android publication boundary, private staging, surface and
// host admission, exact content, readiness, answers and focus return. Event-order cases against the production
// PhotoSaveFlow and the native double, then source checks for what a double can't run (Kotlin, Swift, React).
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { contentHash, samePhotoItem } from '../mobile/src/features/photos/photoSaveFlow.ts'
import { drawingPhotoItem, sessionExportRevision } from '../mobile/src/features/photos/exportRevision.ts'
import { deferred, setup, tick } from './photo-approval-native-double.ts'

const results: string[] = []
const failures: string[] = []
// Every case runs and reports, so a failing revision shows each gap rather than only the first.
async function scenario(name: string, run: () => Promise<void>) {
  try {
    await run()
    results.push(name)
  } catch (error) {
    failures.push(`${name}: ${(error as Error).message.split('\n')[0]}`)
  }
}
const focusModule = await import('../mobile/src/features/photos/focusReturn.ts').catch(() => null)

// ---------------------------------------------------------------------------------------------------------------
// Android publication: one decision at the real OS boundary.

await scenario('Android 7796ce8 split gate (reproduced): Cancel after consume was told "dispatched" though nothing was visible', async () => {
  const { flow, native, toDecision, flowId } = setup({ platform: 'android', splitGate: true })
  native.holdVisible = deferred()
  native.publishFails = true
  await toDecision()
  const deciding = flow.decide(flowId())
  await tick()
  flow.end('cancel')
  assert.equal(native.revokes.at(-1), 'dispatched')
  assert.equal(flow.current.step, 'maybe-saved', 'the grown-up was told a copy may be in Photos')
  native.holdVisible.resolve()
  await deciding
  assert.equal(native.saved.length, 0, 'yet nothing ever reached Photos: this is the ordering the repair removes')
})

await scenario('Android: Cancel, a pause or a shade landing just before the actual publication wins; the pending copy is removed', async () => {
  for (const loss of ['cancel', 'pause', 'shade', 'shade-unheard'] as const) {
    const { flow, native, toDecision, flowId } = setup({ platform: 'android' })
    native.holdFinal = deferred()
    await toDecision()
    const deciding = flow.decide(flowId())
    await tick()
    assert.equal(native.pending.size, 1, `${loss}: the private pending copy exists, not yet visible`)
    if (loss === 'cancel') flow.end('cancel')
    if (loss === 'pause') { native.interrupt(); flow.end('background') }
    if (loss === 'shade') { native.blurSurface(); flow.end('inactive') }
    if (loss === 'shade-unheard') native.blurSurface()
    native.holdFinal.resolve()
    await deciding
    assert.equal(native.saved.length, 0, `${loss}: nothing published`)
    assert.equal(native.pending.size, 0, `${loss}: the pending copy is deleted`)
    if (loss === 'cancel') assert.deepEqual(native.revokes, ['revoked'], 'Cancel is told it won')
    assert.ok(['idle', 'stopped'].includes(flow.current.step), `${loss}: never saved or maybe-saved`)
  }
})

await scenario('Android: a failed publication reports failure, and a Cancel afterwards is not told "dispatched"', async () => {
  const { flow, native, toDecision, flowId } = setup({ platform: 'android' })
  native.publishFails = true
  await toDecision()
  await flow.decide(flowId())
  assert.equal(flow.current.step, 'failed')
  assert.equal(native.saved.length, 0)
  assert.equal(native.pending.size, 0)
  assert.equal(native.dispatched.size, 0)
})

await scenario('Android: the shade on the decision screen revokes natively and ends the flow; only the module’s own prompt survives focus loss', async () => {
  const shade = setup({ platform: 'android' })
  await shade.toDecision()
  const flowId = shade.flowId()
  shade.native.blurSurface()
  assert.equal(shade.native.approvals.size, 0, 'revoked in the module, whether or not JavaScript hears it')
  shade.native.focusSurface()
  await shade.flow.decide(flowId)
  assert.equal(shade.flow.current.step, 'idle', 'since 9bd0aa8 JavaScript hears it too (onSurfaceInterrupted) and ends the flow')
  assert.equal(shade.native.saved.length, 0)

  const prompt = setup({ platform: 'android' })
  prompt.native.status = 'notDetermined'
  await prompt.toDecision()
  const deciding = prompt.flow.decide(prompt.flowId())
  await tick()
  prompt.native.blurSurface()
  prompt.flow.end('inactive')
  prompt.native.answerPrompt('authorized')
  await tick()
  assert.equal(prompt.native.saved.length, 0, 'a grant while the surface is unfocused waits')
  prompt.native.focusSurface()
  await deciding
  assert.equal(prompt.flow.current.step, 'saved')
  assert.equal(prompt.native.saved.length, 1)
})

await scenario('Android: a new host’s resume then the old host’s stop does not strand the new screen; the live host’s stop revokes', async () => {
  const { flow, native, toDecision, flowId } = setup({ platform: 'android' })
  native.interrupt()
  native.hostResumed('main-2')
  native.activityStopped('main-1')
  await toDecision()
  await flow.decide(flowId())
  assert.equal(flow.current.step, 'saved')

  const live = setup({ platform: 'android' })
  await live.toDecision()
  live.native.activityStopped('another-activity')
  live.native.activityStopped('main-1')
  // The live host's stop revokes and (PhotoGate) reports the watched flow, which ends it before the decision.
  assert.equal(live.flow.current.step, 'idle')
  await live.flow.decide(live.flowId())
  assert.equal(live.native.saved.length, 0)
})

await scenario('Android: a permission service that throws answers once, leaks no approval and nothing revives it', async () => {
  const { flow, native, toDecision, flowId, staged } = setup({ platform: 'android' })
  native.status = 'notDetermined'
  native.promptThrows = true
  await toDecision()
  await flow.decide(flowId())
  assert.equal(flow.current.step, 'stopped')
  assert.equal(native.approvals.size, 0)
  native.resume()
  await tick()
  assert.equal(staged.length, 0)
  assert.equal(native.saved.length, 0)
})

await scenario('a call with a mismatched binding invalidates the approval on both platforms', async () => {
  for (const platform of ['ios', 'android'] as const) {
    const { native } = setup({ platform })
    const binding = { itemId: 'drawing-a', revision: 'r1', destination: 'photos', action: 'save-picture', generation: 1, flowId: 'f' } as const
    const id = (await native.api.open(binding, null))!
    assert.equal(await native.api.decide(id, { ...binding, revision: 'r2' }), false)
    assert.equal(await native.api.decide(id, binding), false, `${platform}: the right binding no longer revives it`)
    assert.equal(native.approvals.size, 0)
    assert.equal(native.api.revoke(id), 'unknown')
  }
})

// ---------------------------------------------------------------------------------------------------------------
// Admission and exact content.

await scenario('a delayed hold or activate after blur, inactivity, on a covered surface or while disabled opens nothing', async () => {
  let gate = { focused: true, active: true, surface: 'toolbar', enabled: true }
  let prepared = 0
  const { flow, native } = setup({
    beforeStart: async () => { prepared += 1; return true },
    admit: (surface) => gate.focused && gate.active && gate.enabled && surface === gate.surface,
  })
  for (const change of [{ focused: false }, { active: false }, { surface: 'keepsake' }, { enabled: false }]) {
    gate = { focused: true, active: true, surface: 'toolbar', enabled: true, ...change }
    flow.start('toolbar')
    assert.equal(flow.current.step, 'idle', JSON.stringify(change))
  }
  assert.equal(prepared, 0)
  assert.equal(native.calls.length, 0)
  gate = { focused: true, active: true, surface: 'toolbar', enabled: true }
  flow.start('toolbar')
  await tick()
  assert.equal(flow.current.step, 'challenge')
})

await scenario('the decision surface goes with the approval so Android can watch that window', async () => {
  const { native, toDecision } = setup({ platform: 'android', surface: () => 42 })
  await toDecision()
  assert.deepEqual(native.surfaces, [42])
})

await scenario('a 32-bit fingerprint collision between two equal-date drawings still gives different items', async () => {
  const base = { version: 2, sessionId: 's1', title: 'Fish', createdAt: 'c', updatedAt: '2026-12-18T10:00:00.000Z', strokes: [], stickers: [],
    canvasWidth: 1, canvasHeight: 1, guideOpacity: 0.2, guideOnTop: true, markerColor: '#000', markerWidth: 4, brushToolId: 'marker',
    source: { kind: 'blank' } } as unknown as Parameters<typeof sessionExportRevision>[0]
  const seen = new Map<string, string>()
  let pair: [string, string] | null = null
  // Deterministic pseudo-random titles (FNV-1a rarely collides on sequential ones); a birthday search finds a pair.
  let seed = 7
  for (let index = 0; !pair && index < 400_000; index += 1) {
    let title = ''
    for (let letter = 0; letter < 10; letter += 1) title += String.fromCharCode(97 + ((seed = (seed * 16807) % 2147483647) % 26))
    const hash = contentHash(JSON.stringify({ ...base, title }))
    const earlier = seen.get(hash)
    if (earlier) pair = [earlier, title]
    else seen.set(hash, title)
  }
  assert.ok(pair, 'found two drawings whose 32-bit fingerprints collide')
  const a = { ...base, title: pair[0] }
  const b = { ...base, title: pair[1] }
  assert.notEqual(sessionExportRevision(a), sessionExportRevision(b), 'the revision is not the 32-bit fingerprint alone')
  assert.equal(samePhotoItem(drawingPhotoItem(a), drawingPhotoItem(b)), false, 'the approval compares exact contents')
  assert.equal(samePhotoItem(drawingPhotoItem(a), drawingPhotoItem({ ...a })), true, 'an equal copy is the same picture')
})

// ---------------------------------------------------------------------------------------------------------------
// Focus return after the sheet is actually gone.

await scenario('focus returns once, only after the actual dismissal, and never after blur, reopening or inactivity', async () => {
  type FocusReturn = ReturnType<NonNullable<typeof focusModule>['createFocusReturn']>
  const run = (events: (focus: FocusReturn) => void) => {
    assert.ok(focusModule, 'focusReturn.ts exists')
    let restored = 0
    const focus = focusModule.createFocusReturn(() => { restored += 1 })
    events(focus)
    return restored
  }
  const ok = { focused: true, active: true }
  assert.equal(run((f) => { f.opened(); f.closed(); f.dismissed(ok) }), 1)
  assert.equal(run((f) => { f.opened(); f.closed() }), 0, 'not before the sheet is dismissed')
  assert.equal(run((f) => { f.opened(); f.closed(); f.dismissed(ok); f.dismissed(ok) }), 1, 'once')
  assert.equal(run((f) => { f.opened(); f.closed(); f.blurred(); f.dismissed(ok) }), 0, 'blurred before dismissal')
  assert.equal(run((f) => { f.opened(); f.closed(); f.dismissed({ focused: false, active: true }) }), 0, 'covered route')
  assert.equal(run((f) => { f.opened(); f.closed(); f.inactive(); f.dismissed(ok) }), 0, 'inactive before dismissal')
  assert.equal(run((f) => { f.opened(); f.closed(); f.dismissed({ focused: true, active: false }) }), 0, 'inactive at dismissal')
  assert.equal(run((f) => { f.opened(); f.closed(); f.opened(); f.dismissed(ok) }), 0, 'reopened before the old dismissal')
  assert.equal(run((f) => { f.dismissed(ok) }), 0, 'a stray dismissal')
})

// ---------------------------------------------------------------------------------------------------------------
// Sources a synthetic double can't run.

// Each source check reports on its own.
const soft = {
  match: (text: string, pattern: RegExp, message: string = String(pattern)) => {
    if (!pattern.test(text)) failures.push(`source: ${message}`)
  },
  doesNotMatch: (text: string, pattern: RegExp, message: string = String(pattern)) => {
    if (pattern.test(text)) failures.push(`source: ${message}`)
  },
}
const mobile = join(new URL('..', import.meta.url).pathname, 'mobile')
const read = (path: string) => readFileSync(join(mobile, path), 'utf8')
const kotlin = ['TraceBuddyActionsModule.kt', 'PhotoStorage.kt', 'PhotoGate.kt', 'LegacyPublication.kt']
  .map((name) => read(`modules/tracebuddy-actions/android/src/main/java/expo/modules/tracebuddyactions/${name}`)).join('')
const between = (text: string, from: string, to: string) => {
  const start = text.indexOf(from)
  const end = text.indexOf(to, start + 1)
  if (!(start >= 0 && end > start)) failures.push(`source: ${from} … ${to} is marked`)
  return start >= 0 && end > start ? text.slice(start, end) : ''
}

const mediaGate = between(kotlin, '// Final gate (MediaStore)', '// End final gate (MediaStore)')
soft.match(mediaGate, /gate\.atGate\(approval\) \{ exposed ->[\s\S]*resolver\.update\(row[\s\S]*exposed\(\)/,
  'Android 10+: check, make the entry visible and record the outcome under the one lock revoke takes')
const legacyGate = between(kotlin, '// Final gate (legacy)', '// End final gate (legacy)')
soft.match(legacyGate, /gate\.atGate\(approval\) \{ exposed ->[\s\S]*target\.create\(\)[\s\S]*exposed\(\)[\s\S]*opened\.write\(pixels, 0, first\)/,
  'Android 9 and earlier: check, create the DCIM file, record possible exposure, then write its first bytes under the lock (no rename across volumes)')
soft.doesNotMatch(kotlin, /fun consume\(/, 'no consume that releases the lock before publication')
soft.doesNotMatch(kotlin, /File\(folder, "\./, 'no hidden staging file in shared DCIM')
soft.doesNotMatch(kotlin, /getExternalFilesDir|\.nomedia/, 'Android 9 and earlier stage nothing in app-specific external storage (readable by other apps there)')
soft.match(between(kotlin, 'private fun publish(', 'private fun publishToMediaStore'), /removeLeftovers\(context\)/, 'each publish first retries cleanup of owned leftovers')
soft.match(between(kotlin, 'fun removeLeftovers', '\n  }\n'), /finishJournal\(context, it\)/, 'unfinished journaled files are handled at start and before each publish')
soft.doesNotMatch(between(kotlin, 'fun removeLeftovers', '\n  }\n'), /DIRECTORY_DCIM/, 'cleanup touches DCIM only through a journal proving the file is this app’s own')
soft.match(kotlin, /try \{\n\s+permissions\.askForPermissions\(/, 'a synchronous throw from the permission service is caught')
soft.match(between(kotlin, '} catch (error: Exception) {\n        // The prompt never showed', 'AsyncFunction("check")'), /gate\.accessFailed\(approval, promise\)/, 'the throw takes the promise back once')
soft.doesNotMatch(kotlin, /private var resumed = true/, 'the module does not assume the activity is resumed')
soft.match(kotlin, /OnActivityEntersForeground \{/)
soft.match(kotlin, /OnActivityEntersBackground \{/)
soft.match(kotlin, /override fun onActivityStopped\(activity: Activity\) \{\n\s+if \(activity === host\?\.get\(\)\)/, 'only the live host’s stop counts')
soft.doesNotMatch(kotlin, /onActivityPaused\(activity: Activity\) = paused|onActivityResumed\(activity: Activity\) = becameResumed/, 'old hosts’ callbacks are not trusted')
soft.match(kotlin, /OnWindowFocusChangeListener/, 'the decision surface’s window focus is watched (notification shade)')
soft.match(kotlin, /AsyncFunction\("open"\) \{ raw: Map<String, Any\?>, surfaceTag: Int\? ->/)
soft.match(between(kotlin, 'private fun Effects.valid(', 'fun decide('), /PhotoBinding\.from\(raw\) != approval\.binding\) \{\n\s+remove\(approval\)/, 'a mismatched binding invalidates the approval')
const swift = read('modules/tracebuddy-actions/ios/TraceBuddyActionsModule.swift')
soft.match(between(swift, 'private func valid(', '/** Removes approvals'), /approvals\.removeValue\(forKey: id\)/, 'iOS: a mismatched binding invalidates the approval')
soft.match(swift, /AsyncFunction\("open"\) \{ \(raw: \[String: Any\], _: Int\?\) -> String\? in/)

soft.match(read('modules/tracebuddy-actions/src/TraceBuddyActions.ts'), /open: \(binding, surface\) => module\.open\(binding, surface\)/, 'the adapter passes the surface tag on')
const hook = read('src/features/photos/usePhotoSave.tsx')
const photoSession = read('src/features/photos/photoSession.ts')
soft.match(photoSession, /admit: \(surface\) =>/, 'start checks the route, app, surface and enabled state at entry')
soft.match(photoSession, /createFocusReturn\(/)
soft.match(hook, /onDismissed/, 'iOS returns focus from the Modal’s actual dismissal')
const readiness = read('src/features/photos/usePreviewReadiness.ts')
soft.match(readiness, /return \(\) => \{\n\s+active = false\n\s+readiness\.dispose\(\)/, 'the decision preview’s readiness is disposed on exit')
const sheet = read('src/features/photos/PhotoSaveSheet.tsx')
soft.match(sheet, /key=\{`answer-\$\{slot\}`\}/, 'answer slots stay mounted across questions')
soft.match(sheet, /onDismiss=\{Platform\.OS === 'ios' \? nativeDismissed : undefined\}/)
soft.match(sheet, /const nativeDismissed = useCallback\(\(\) => dismissal\.nativeDismissed\(report\)/, 'iOS onDismiss goes to sheetDismissal')
soft.match(sheet, /useEffect\(\(\) => \(\) => dismissal\.unmounted\(report\), \[dismissal, report\]\)/, 'an unmounted sheet reports its presentation gone (its onDismiss never comes)')
soft.match(sheet, /dismissal\.committed\(open, presentation, Platform\.OS === 'ios', report\)/, 'the sheet commits through sheetDismissal')
soft.match(sheet, /onShow=\{/, 'first heading focus follows the actual presentation')
soft.doesNotMatch(sheet, /setTimeout/, 'no timer guessing')
soft.match(read('src/features/photos/PhotoSaveButton.tsx'), /subLabel="Hold to save" subLabelHidden=\{busy\}/, 'the hint keeps its space while busy')
soft.match(read('src/ui/CanvasButton.tsx'), /subLabelHidden/)
soft.match(read('KeepsakeView.tsx'), /<Text style=\{\[styles\.hint, saving && styles\.hidden\]\}/, '1.x keepsake hint keeps its space')
soft.match(read('App.tsx'), /<Text style=\{\[styles\.practiceToolButtonHint, practicePhotoBusy && styles\.practiceToolButtonHintHidden\]\}/, '1.x tools hint keeps its space')
const docs = readFileSync(join(mobile, '..', 'docs/TRACEBUDDY_2_0.md'), 'utf8')
soft.doesNotMatch(docs, /hidden file renamed into DCIM|tap opens/i, 'docs match the current behavior')
if (!failures.some((f) => f.startsWith('source:'))) results.push('sources: Android boundary, private staging, owned cleanup, host and surface lifecycle, bindings, readiness, answers, hints, focus, docs')

for (const name of results) console.log(`  ok  ${name}`)
for (const failure of failures) console.log(`  FAIL  ${failure}`)
assert.deepEqual(failures, [], `${failures.length} photo approval repair check(s) failed`)
console.log(`Photos approval repair: ${results.length} checks passed`)
