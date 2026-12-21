import assert from 'node:assert/strict'
import { adjustUnlocked, childExitHoldMs, documentCapture, holdProgress, parentModeHelp, placeholderColor, selectedFamilyActivity } from '../mobile/nativeSafetyModel.ts'
import { parseFamilyActivity } from '../mobile/src/data/localSettings.ts'
const original = { x: 12, y: 5, scale: 1, rotation: 10, opacity: 0.7 }
for (const key of ['x', 'y', 'scale', 'rotation', 'opacity'] as const) {
  assert.equal(adjustUnlocked(true, original, (value) => ({ ...value, [key]: 99 })), original)
  assert.equal(adjustUnlocked(false, original, (value) => ({ ...value, [key]: 99 }))[key], 99)
}
assert.equal(holdProgress(-1), 0)
assert.ok(holdProgress(1499) < 1)
assert.equal(holdProgress(childExitHoldMs), 1)
assert.equal(holdProgress(2000), 1)
assert.match(parentModeHelp(true), /Paper Lock \(Beta\).*device/)
assert.match(parentModeHelp(false), /needs a device/)
assert.equal(selectedFamilyActivity('mirror', ['pass', 'mirror']), 'mirror')
assert.equal(selectedFamilyActivity('gone', ['pass', 'mirror']), 'pass')
assert.deepEqual(documentCapture, { side: 1000, width: 1000, height: 1000 })
console.log('Native round 2 safety: locked geometry/opacity, deliberate hold, support copy, activity validation, document capture contract passed')

const channels = placeholderColor.slice(1).match(/../g)!.map((hex) => parseInt(hex, 16) / 255).map((value) => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)
const contrast = 1.05 / (channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722 + 0.05)
assert.ok(contrast >= 4.5, `Placeholder on white: ${contrast}`)
console.log(`Placeholder on white: ${contrast.toFixed(2)}:1`)

// Execute the current App callbacks without loading native Expo modules in Node.
// This catches a caller that stops forwarding the lock state to its guard.
const { readFileSync } = await import('node:fs')
const { runInNewContext } = await import('node:vm')
const ts = await import('typescript')
const appSource = readFileSync(new URL('../mobile/App.tsx', import.meta.url), 'utf8')
const ast = ts.createSourceFile('App.tsx', appSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
function appCallback(name: string, bindings: Record<string, unknown>) {
  let text = ''
  function visit(node: import('typescript').Node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(ast) === name && node.initializer && ts.isCallExpression(node.initializer)) text = node.initializer.arguments[0].getText(ast)
    ts.forEachChild(node, visit)
  }
  visit(ast)
  assert.ok(text, `App callback ${name} exists`)
  const js = ts.transpileModule(`const callback = ${text}; callback`, { compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.None } }).outputText
  return runInNewContext(js, bindings) as (...args: unknown[]) => unknown
}
for (const name of ['adjustOpacity', 'adjustScale', 'adjustRotation', 'nudgeOverlay', 'restoreSavedAlignment', 'applyPagePreset', 'startOverlayDrag', 'moveOverlayDrag']) {
  const transform = { current: { ...original } }
  const dragging = { current: name === 'moveOverlayDrag' }
  const start = { current: { x: 1, y: 2, pageX: 0, pageY: 0 } }
  const before = JSON.stringify({ transform, dragging, start })
  const handler = appCallback(name, {
    overlayLockedRef: { current: true }, overlayDraggingRef: dragging, dragStartRef: start, transformRef: transform,
    savedAlignment: { ...original, scale: 2 }, adjustUnlocked,
    clamp: (value: number, min: number, max: number) => Math.max(min, Math.min(max, value)),
    setOverlayTransform: (update: typeof original | ((value: typeof original) => typeof original)) => { transform.current = typeof update === 'function' ? update(transform.current) : update },
    setOverlayLocked: () => assert.fail('Locked geometry callback must not unlock'),
  })
  if (name === 'applyPagePreset') handler('landscape')
  else if (name.endsWith('OverlayDrag')) handler({ nativeEvent: { pageX: 200, pageY: 300 } })
  else handler(0.1, 8)
  assert.equal(JSON.stringify({ transform, dragging, start }), before, `${name} stays unchanged while locked`)
}
console.log('Eight App-level locked callers passed without loading a native runtime')

const { captureImageKeys, createCaptureReadiness, photoCaptureResult, releaseFileCapture, saveTemporaryCapture } = await import('../mobile/captureUtils.ts')
const keys = captureImageKeys('file://guide.jpg', true, [{ kind: 'shape', stickerId: 'star' }, { kind: 'image', stickerId: 'photo', uri: 'file://piece.jpg' }])
assert.deepEqual(keys, ['guide-base', 'guide-top', 'sticker-photo'])
const images = createCaptureReadiness(keys, 100)
let ready = false
void images.ready.then(() => { ready = true })
images.loaded('guide-base'); images.loaded('guide-base'); images.loaded('unknown')
await Promise.resolve()
assert.equal(ready, false)
images.loaded('guide-top'); images.loaded('sticker-photo')
await images.ready
assert.equal(ready, true)
images.dispose()
const failedImage = createCaptureReadiness(['guide-base'], 100)
failedImage.failed('guide-base')
await assert.rejects(failedImage.ready, /could not load/)
const timedImage = createCaptureReadiness(['guide-base'], 5)
await assert.rejects(timedImage.ready, /did not finish loading/)
await createCaptureReadiness([]).ready

// The 1.x export runs as the staging step of the shared grown-up flow (#103): App's actual stagePracticeImage and
// leavePractice, driven by the production PhotoSaveFlow against the synthetic native double, with every await held
// in turn. Each run checks the hand-off, the temporary capture, navigation, and that nothing changes state late.
const { PhotoSaveFlow } = await import('../mobile/src/features/photos/photoSaveFlow.ts')
const { NativeDouble } = await import('./photo-approval-native-double.ts')
const settle = () => new Promise<void>((resolve) => setImmediate(resolve))
const teardownEffect = (() => {
  let effect = ''
  function find(node: import('typescript').Node) {
    if (ts.isCallExpression(node) && node.expression.getText(ast) === 'useEffect' && node.arguments[0]?.getText(ast).includes('imageExportRef.current.token += 1')) effect = node.arguments[0].getText(ast)
    ts.forEachChild(node, find)
  }
  find(ast)
  assert.ok(effect, 'Export teardown is registered')
  return ts.transpileModule(`const effect = ${effect}; effect`, { compilerOptions: { target: ts.ScriptTarget.ES2023 } }).outputText
})()

type Phase = 'decode' | 'frame' | 'capture' | 'photos'
type Ending = 'success' | 'decode-failure' | 'cancel' | 'leave' | 'unmount'
async function exportRun(phase: Phase, ending: Ending) {
  const events: string[] = []
  const imageExportRef: { current: { token: number; readiness: ReturnType<typeof createCaptureReadiness> | null } } = { current: { token: 0, readiness: null } }
  const leaveInProgressRef = { current: false }
  let resume!: () => void
  const held = new Promise<void>((resolve) => { resume = resolve })
  let updates = 0
  const update = () => { updates += 1 }
  const native = new NativeDouble('ios')
  let photosHeld: ReturnType<typeof deferredBoolean> | null = null
  function deferredBoolean() {
    let resolve!: (value: boolean) => void
    const promise = new Promise<boolean>((yes) => { resolve = yes })
    return { promise, resolve }
  }
  if (phase === 'photos') native.holdPhotos = photosHeld = deferredBoolean()
  const stage = appCallback('stagePracticeImage', {
    imageExportRef, leaveInProgressRef, selectedStickerIdRef: { current: 'piece' },
    uploadedImage: { uri: 'guide.jpg' }, guideOnTop: false, stickers: [], captureImageKeys, createCaptureReadiness,
    setExportReadiness: update, setIsSavingImage: update, setSelectedStickerId: update,
    requestAnimationFrame: (callback: () => void) => { if (phase === 'frame') void held.then(callback); else queueMicrotask(callback) },
    documentCapture, exportDocumentRef: { current: {} }, saveTemporaryCapture, photoCaptureResult, releaseFileCapture, Platform: { OS: 'ios' },
    queuePreviousWorkWrite: async (run: () => Promise<unknown>) => run(),
    captureRef: async () => { events.push('capture'); if (phase === 'capture') await held; return 'tmp.png' },
    releaseCapture: () => { events.push('release') },
  }) as import('../mobile/src/features/photos/photoSaveFlow.ts').PhotoStage
  const flow = new PhotoSaveFlow({
    native: native.api,
    currentItem: () => ({ itemId: 'practice-1', revision: '1' }),
    stage: (context) => stage(context),
    onChange: () => undefined,
    // Seeded, so the grown-up question can find three distinct wrong answers.
    random: (() => { let seed = 7; return () => ((seed = (seed * 16807) % 2147483647) / 2147483647) })(),
  })
  const endPracticePhotosRef = { current: () => flow.end('left') }
  const leave = appCallback('leavePractice', {
    endPracticePhotosRef, imageExportRef, leaveInProgressRef, finishLifetimeRef: { current: { mounted: true, token: 0 } },
    savePracticeSessionNow: async () => { events.push('flush'); return true },
    Alert: { alert: () => assert.fail('A saved flush never asks to leave unsaved') },
  }) as (action: () => void) => void

  flow.start()
  const question = flow.current
  assert.equal(question.step, 'challenge')
  if (question.step !== 'challenge') return
  await flow.answer(question.question.id, question.question.answer)
  const flowId = 'flowId' in flow.current ? flow.current.flowId : ''
  flow.previewReady(flowId, '1')
  const deciding = flow.decide(flowId)
  await settle()
  const readiness = imageExportRef.current.readiness
  assert.ok(readiness, `${phase}/${ending}: staging waits on image decode`)
  assert.deepEqual(events, [], `${phase}/${ending}: two frames alone never reach capture`)
  if (ending === 'decode-failure') readiness.failed('guide-base')
  else if (phase !== 'decode') readiness.loaded('guide-base')
  await settle()
  const label = `${phase}/${ending}`
  const capturedBefore = events.includes('capture')

  if (ending === 'cancel') flow.end('cancel')
  if (ending === 'leave') leave(() => { events.push('navigate') })
  if (ending === 'unmount') {
    // React runs this component's cleanups in order: the export teardown, then the Photos hook ending its flow.
    runInNewContext(teardownEffect, { imageExportRef })()()
    flow.end('left')
  }
  const terminated = ['cancel', 'leave', 'unmount'].includes(ending)
  if (terminated) {
    assert.equal(imageExportRef.current.readiness, null, `${label}: the export is released at once, not when the held step settles`)
    if (phase !== 'photos') assert.equal(native.calls.includes('save'), false, `${label}: nothing was handed to Photos`)
  }
  if (ending === 'leave') {
    await settle()
    assert.deepEqual(events.slice(events.indexOf('flush')), ['flush', 'navigate'], `${label}: Back is not blocked; it flushes, then navigates`)
  }
  const updatesAfterEnd = updates
  readiness.loaded('guide-base')
  resume()
  photosHeld?.resolve(true)
  await deciding
  await settle()

  const handedOff = native.calls.includes('save')
  if (terminated) {
    assert.equal(updates, updatesAfterEnd, `${label}: no state changes after the flow ended`)
    if (phase !== 'photos') {
      assert.equal(handedOff, false, `${label}: no stale hand-off after the held step settles`)
      assert.equal(native.saved.length, 0)
    }
    if (!capturedBefore && phase !== 'capture') assert.ok(!events.includes('capture'), `${label}: no dead capture`)
    if (phase === 'photos') assert.equal(flow.current.step, ending === 'cancel' ? 'maybe-saved' : 'idle', `${label}: told the copy may be in Photos`)
    else assert.equal(flow.current.step, 'idle')
  } else if (ending === 'decode-failure') {
    assert.equal(flow.current.step, 'failed', `${label}: an image error reports failure`)
    assert.deepEqual(events, [], `${label}: no capture and no hand-off`)
    assert.equal(handedOff, false)
    assert.equal(imageExportRef.current.readiness, null)
  } else {
    assert.equal(flow.current.step, 'saved', `${label}: saved once`)
    assert.deepEqual(events, ['capture', 'release'])
    assert.equal(native.saved.length, 1)
  }
  // Every capture's temporary file is released exactly once.
  assert.equal(events.filter((event) => event === 'release').length, events.includes('capture') ? 1 : 0, `${label}: temporary capture released`)
  if (ending !== 'leave' && ending !== 'unmount') {
    leave(() => { events.push('navigate') })
    await settle()
    assert.equal(events.at(-1), 'navigate', `${label}: navigation proceeds after the save flush`)
  }
}
for (const phase of ['decode', 'frame', 'capture', 'photos'] as const) {
  for (const ending of ['cancel', 'leave', 'unmount'] as const) await exportRun(phase, ending)
}
await exportRun('frame', 'success')
await exportRun('decode', 'decode-failure')
console.log('Actual 1.x staging and leave under the grown-up flow: Cancel, Back and unmount end it at decode, frame, capture and Photos with no stale hand-off, late state or leaked capture; success and decode failure hold')

let familyEffectText = ''
let setupEffectText = ''
function findFamilyEffect(node: import('typescript').Node) {
  if (ts.isCallExpression(node) && node.expression.getText(ast) === 'useEffect') {
    const effect = node.arguments[0]?.getText(ast)
    if (effect?.includes('readLocalSetting(familyActivityKey)')) familyEffectText = effect
    if (effect?.includes('readLocalSetting(savedAlignmentKey)')) setupEffectText = effect
  }
  ts.forEachChild(node, findFamilyEffect)
}
findFamilyEffect(ast)
assert.ok(familyEffectText)
assert.ok(setupEffectText)
let restored = ''
const familyBindings = {
  familyActivityKey: 'family', savedAlignmentKey: 'alignment', parentSetupSeenKey: 'setup',
  parseFamilyActivity,
  captureWorkOperation: () => () => true, activityInteractionRef: { current: false },
  readLocalSetting: (key: string) => key === 'alignment' ? Promise.reject(Error('alignment read failed')) : Promise.resolve(key === 'family' ? 'mirror-my-marks' : '1'),
  setSelectedActivityId: (id: string) => { restored = id }, setActivityStorageMessage: () => undefined,
  setParentSetupHydrated: () => undefined,
}
const familyJs = ts.transpileModule(`const callback = ${familyEffectText}; callback`, { compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.None } }).outputText
const setupJs = ts.transpileModule(`const callback = ${setupEffectText}; callback`, { compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.None } }).outputText
const cleanupSetup = runInNewContext(setupJs, { ...familyBindings })() as () => void
const cleanupFamily = runInNewContext(familyJs, { ...familyBindings })() as () => void
await new Promise<void>((resolve) => setImmediate(resolve))
assert.equal(restored, 'mirror-my-marks', 'An unrelated alignment-read rejection must not skip activity restore')
cleanupSetup()
cleanupFamily()
let warning = ''
const chooseActivity = appCallback('chooseFamilyActivity', {
  ...familyBindings, drawingPreferencesClearInProgressRef: { current: false },
  writeLocalSetting: async () => { throw Error('disk full') },
  setActivityStorageMessage: (message: string) => { warning = message },
})
chooseActivity('take-turn-doodle')
assert.equal(restored, 'take-turn-doodle', 'Selection responds before storage finishes')
await new Promise<void>((resolve) => setImmediate(resolve))
assert.match(warning, /visit only/)
console.log('Activity caller restores independently of alignment errors and reports write failure')
