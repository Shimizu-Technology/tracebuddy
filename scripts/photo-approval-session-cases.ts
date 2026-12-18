// #141 recheck at d368ba9: the session usePhotoSave runs (photoSession.ts) and the My drawings menu's change guard
// (drawingMenuChange.ts), both production code, against the native double. React commits are simulated: a render's
// inputs arrive only when the test commits them, so a queued hold can land before the busy commit.
import assert from 'node:assert/strict'

import { createDrawingMenuChange } from '../mobile/src/features/drawings/drawingMenuChange.ts'
import type { PhotoSaveInputs } from '../mobile/src/features/photos/photoSession.ts'
import { createPhotoSession, createSheetPresence } from '../mobile/src/features/photos/photoSession.ts'
import { createSheetDismissal } from '../mobile/src/features/photos/sheetDismissal.ts'
import { NativeDouble, deferred, tick } from './photo-approval-native-double.ts'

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

type View = { tag: number }

/** A mounted, focused surface with one Save button and its sheet, on `platform`. */
function mount(platform: 'ios' | 'android', inputs: Partial<PhotoSaveInputs> = {}, withNative = true) {
  const native = new NativeDouble(platform)
  let appState = 'active'
  const restored: number[] = []
  const frames: (() => void)[] = []
  const saved: unknown[] = []
  const item = { itemId: 'drawing-a', revision: 'r1', snapshot: 'old snapshot' }
  const session = createPhotoSession<View>({
    item,
    stage: async ({ item: approved, handOff }) => { saved.push(approved.snapshot); await handOff('file') },
    ...inputs,
  }, () => undefined, {
    native: withNative ? native.api : null,
    platform,
    appState: () => appState,
    tagOf: (view) => view.tag,
    setAccessibilityFocus: (tag) => restored.push(tag),
    frame: (callback) => { frames.push(callback) },
  })
  session.sheetRef({ tag: 7 })
  session.buttonRef({ tag: 3 })
  session.setMounted(true)
  session.setFocused(true)
  native.api.onInterrupted?.((id, reason) => session.interrupted(id, reason))
  const { flow } = session
  /** One animation frame: the callbacks queued so far run, then their native answers arrive. */
  const runFrames = async () => {
    for (const callback of frames.splice(0)) callback()
    await tick()
  }
  const answer = async () => {
    const state = flow.current
    if (state.step !== 'challenge') return
    await flow.answer(state.question.id, state.question.answer)
  }
  const flowId = () => ('flowId' in flow.current ? flow.current.flowId : '')
  /** The sheet commits open or closed (layout effect), and later its Modal is gone. */
  const commitOpen = () => session.openChanged(flow.current.step !== 'idle')
  return {
    native, session, flow, restored, saved, runFrames, answer, flowId, commitOpen,
    setAppState: (next: string) => { appState = next; session.appStateChanged(next) },
    /** Answer, load the preview and confirm: the full grown-up path for the question on screen. */
    async approve() {
      await answer()
      if (flow.current.step !== 'decide') return
      flow.previewReady(flowId(), 'r1')
      await flow.decide(flowId())
    },
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Review-141 finding 4: DrawingMenu.change against a queued hold.

function menu(platform: 'ios' | 'android', guarded: boolean) {
  let busyCommitted = false
  let closingCommitted = false
  const action = deferred<boolean>()
  const change = createDrawingMenuChange({ setBusy: () => undefined, setClosing: () => undefined, failed: () => undefined })
  // `guarded: false` is d368ba9's menu: no entry check, and the change never ends the flow.
  const harness = mount(platform, { enabled: true, canStart: guarded ? change.canStartPhotos : undefined })
  const { session } = harness
  change.attachPhotos(() => session.flow.end('left'))
  const commit = (busy: boolean, closing: boolean) => {
    busyCommitted = busy
    closingCommitted = closing
    session.updateInputs({ item: { itemId: 'drawing-a', revision: 'r1', snapshot: 'old snapshot' }, stage: async ({ item, handOff }) => { harness.saved.push(item.snapshot); await handOff('file') }, enabled: !busy && !closing, canStart: guarded ? change.canStartPhotos : undefined })
  }
  const start = guarded
    ? (run: () => Promise<boolean>) => change.change(run)
    : async (run: () => Promise<boolean>) => { await run() }
  return { ...harness, action, change, commit, start, committed: () => ({ busyCommitted, closingCommitted }) }
}

await scenario('Delete pending, then a hold queued before the busy commit: d368ba9 saved the old snapshot; now nothing starts', async () => {
  for (const platform of ['ios', 'android'] as const) {
    for (const guarded of [false, true]) {
      const m = menu(platform, guarded)
      const deleting = m.start(() => m.action.promise)
      // The queued hold lands before React commits busy.
      m.flow.start()
      await m.runFrames()
      m.commit(true, false)
      m.action.resolve(true)
      await deleting
      m.commit(false, true)
      await m.runFrames()
      await m.approve()
      const label = `${platform}, ${guarded ? 'now' : 'd368ba9'}`
      assert.equal(m.native.saved.length, guarded ? 0 : 1, label)
      if (guarded) assert.equal(m.flow.current.step, 'idle', `${label}: never opened`)
    }
  }
})

await scenario('a hold already in the question when Copy or Delete starts: the change ends it and revokes; a late answer opens nothing', async () => {
  for (const platform of ['ios', 'android'] as const) {
    for (const what of ['copy', 'delete'] as const) {
      const m = menu(platform, true)
      m.flow.start()
      await m.runFrames()
      assert.equal(m.flow.current.step, 'challenge')
      const asked = m.flow.current
      const changing = m.start(() => m.action.promise)
      assert.equal(m.flow.current.step, 'idle', `${platform} ${what}: ended synchronously`)
      m.action.resolve(true)
      await changing
      m.commit(false, true)
      if (asked.step === 'challenge') await m.flow.answer(asked.question.id, asked.question.answer)
      assert.ok(!m.native.calls.includes('open'), `${platform} ${what}: no approval`)
      assert.equal(m.native.saved.length, 0)
    }
  }
})

await scenario('an approval already issued is revoked by the change, even with a synchronous result before any rerender', async () => {
  for (const platform of ['ios', 'android'] as const) {
    const m = menu(platform, true)
    m.flow.start()
    await m.runFrames()
    await m.answer()
    assert.equal(m.flow.current.step, 'decide')
    const id = m.flowId()
    await m.start(async () => true) // resolves before any commit
    assert.equal(m.native.revokes.at(-1), 'revoked', `${platform}: Cancel won`)
    m.flow.previewReady(id, 'r1')
    await m.flow.decide(id)
    assert.equal(m.native.saved.length, 0)
    // Closed for good: neither Photos nor another change can start through the successful close.
    m.flow.start()
    assert.equal(m.flow.current.step, 'idle', `${platform}: closing refuses Photos`)
    let ran = false
    await m.start(async () => { ran = true; return true })
    assert.equal(ran, false, `${platform}: no second change`)
  }
})

await scenario('a failed change recovers: Photos and the menu work again', async () => {
  for (const result of ['false', 'throw'] as const) {
    const m = menu('android', true)
    await m.start(async () => { if (result === 'throw') throw new Error('disk'); return false })
    m.commit(false, false)
    m.flow.start()
    await m.runFrames()
    await m.approve()
    assert.equal(m.native.saved.length, 1, `after ${result}`)
  }
})

// ---------------------------------------------------------------------------------------------------------------
// Sheet presence: each presentation ends only by its own dismissal (the 1.x sheet moving into the keepsake).

await scenario('presence: a lost or late dismissal neither strands the sheet nor clears a newer one', async () => {
  const presence = createSheetPresence()
  const first = presence.opened()
  // The old Modal unmounts while still open (keepsake opening): its report is ignored, not lost for good.
  assert.equal(presence.dismissed(first), false)
  presence.closed()
  // The new, never-shown instance reports the current presentation on close: the sheet is gone.
  assert.equal(presence.dismissed(first), true)
  assert.equal(presence.present, false, 'not stranded')
  const second = presence.opened()
  presence.closed()
  const third = presence.opened()
  assert.equal(presence.dismissed(second), false, 'an older presentation’s late onDismiss')
  assert.equal(presence.present, true, 'the newer sheet stays')
  presence.closed()
  assert.equal(presence.dismissed(third), true)
  assert.equal(presence.dismissed(third), false, 'once')
})

await scenario('session: focus returns once after the actual dismissal of its own presentation only', async () => {
  const m = mount('ios')
  m.flow.start()
  m.commitOpen()
  const token = m.session.presence.token
  m.flow.end('cancel')
  m.commitOpen()
  assert.equal(m.session.dismissed(token! - 1), false, 'stale token')
  assert.deepEqual(m.restored, [])
  assert.equal(m.session.dismissed(token), true)
  assert.deepEqual(m.restored, [3], 'focus back to the Save button')
})

// ---------------------------------------------------------------------------------------------------------------
// Added standards finding 2: interrupted closes restore no focus behind what took it.

await scenario('Android shade with the app still active: the interrupted close restores nothing; a stale event is ignored', async () => {
  const m = mount('android')
  m.flow.start()
  m.commitOpen()
  await m.runFrames()
  m.native.blurSurface()
  assert.equal(m.flow.current.step, 'idle', 'ended by the watch')
  m.commitOpen()
  m.session.dismissed(m.session.presence.token)
  assert.deepEqual(m.restored, [], 'nothing restored behind the shade')

  const next = mount('android')
  next.flow.start()
  next.commitOpen()
  await next.runFrames()
  next.session.interrupted('an-older-flow')
  assert.equal(next.flow.current.step, 'challenge', 'stale event: the flow goes on')
  next.flow.end('cancel')
  next.commitOpen()
  next.session.dismissed(next.session.presence.token)
  assert.deepEqual(next.restored, [3], 'an ordinary close still restores')
})

await scenario('iOS background during the Photos prompt ends the flow and restores nothing; Android’s prompt survives and restores', async () => {
  const ios = mount('ios')
  ios.native.status = 'notDetermined'
  ios.flow.start()
  ios.commitOpen()
  await tick()
  await ios.answer()
  ios.flow.previewReady(ios.flowId(), 'r1')
  const deciding = ios.flow.decide(ios.flowId())
  await tick()
  ios.setAppState('inactive')
  assert.equal(ios.flow.current.step, 'working', 'the prompt itself is survived')
  ios.setAppState('background')
  ios.native.leave()
  await deciding
  assert.equal(ios.flow.current.step, 'idle')
  ios.commitOpen()
  ios.setAppState('active')
  ios.session.dismissed(ios.session.presence.token)
  assert.deepEqual(ios.restored, [], 'no focus after the later foreground dismissal')

  const android = mount('android')
  android.native.status = 'notDetermined'
  android.flow.start()
  android.commitOpen()
  await android.runFrames()
  await android.answer()
  android.flow.previewReady(android.flowId(), 'r1')
  const saving = android.flow.decide(android.flowId())
  await tick()
  android.native.interrupt()
  android.setAppState('background')
  android.native.blurSurface()
  android.native.answerPrompt('authorized')
  android.native.resume()
  android.setAppState('active')
  android.native.focusSurface()
  await saving
  assert.equal(android.flow.current.step, 'saved')
  android.flow.dismiss()
  android.commitOpen()
  android.session.dismissed(android.session.presence.token)
  assert.deepEqual(android.restored, [3], 'the successful prompt keeps the focus return')
})

// ---------------------------------------------------------------------------------------------------------------
// Watch attachment through the session: ordered, retried while the sheet mounts, and required.

await scenario('watch: a delayed mount is retried until watched; a sheet never watched is never approved', async () => {
  const late = mount('android')
  late.session.sheetRef(null)
  late.flow.start()
  await late.runFrames()
  await late.runFrames()
  late.session.sheetRef({ tag: 7 })
  await late.runFrames()
  assert.equal(late.native.watching?.flowId, late.flowId(), 'watched once mounted')
  await late.approve()
  assert.equal(late.native.saved.length, 1)

  const never = mount('android')
  never.session.sheetRef(null)
  never.flow.start()
  for (let frame = 0; frame < 40; frame += 1) await never.runFrames()
  await never.answer()
  assert.equal(never.flow.current.step, 'challenge', 'the answer counts for nothing while unwatched')
  assert.ok(!never.native.calls.includes('open'), 'never asked to open')
  for (let frame = 0; frame < 600; frame += 1) await never.runFrames()
  assert.equal(never.flow.current.step, 'stopped', 'no ready watch in time: the flow stops')
  assert.equal(never.native.approvals.size, 0)

  const cancelled = mount('android')
  cancelled.session.sheetRef(null)
  cancelled.flow.start()
  cancelled.flow.end('cancel')
  const watches = cancelled.native.watches
  await cancelled.runFrames()
  assert.equal(cancelled.native.watches, watches, 'no watch for a cancelled flow')
})

await scenario('watch: a late watch for an older flow can’t take the module from a newer question', async () => {
  const m = mount('android')
  m.flow.start()
  const older = m.flowId()
  m.flow.end('cancel')
  m.flow.start()
  await m.runFrames()
  const newer = m.flowId()
  assert.equal(await m.native.api.watch!(older, 7, 0), false, 'an older order is refused')
  assert.equal(m.native.watching?.flowId, newer)
  await m.approve()
  assert.equal(m.native.saved.length, 1)
})

// ---------------------------------------------------------------------------------------------------------------
// Review-141 "Five review cases at 9803a39" and the added standards evidence, through the production session, flow
// and sheetDismissal (the exact callbacks PhotoSaveSheet wires). React commits and the Modal are simulated.

/**
 * React Native's Modal (Libraries/Modal/Modal.js): onDismiss is delivered later, from a setState callback, and calls
 * whatever onDismiss prop is current then. PhotoSaveSheet passes sheetDismissal.nativeDismissed on iOS.
 */
function sheetHarness(m: ReturnType<typeof mount>, platform: 'ios' | 'android') {
  const dismissal = createSheetDismissal()
  const report = (token: number) => { m.session.dismissed(token) }
  const frames: (() => void)[] = []
  /** The sheet's layout and passive effects for the current state. */
  const commit = () => {
    m.commitOpen()
    if (dismissal.committed(m.flow.current.step !== 'idle', m.session.presence.token, platform === 'ios', report)) frames.push(() => dismissal.frame(report))
  }
  return {
    commit,
    /** iOS: the UIKit dismissal finally lands (the Modal's current onDismiss prop). Android: the frame after the close. */
    dismissedNatively: () => { if (platform === 'ios') dismissal.nativeDismissed(report); else for (const frame of frames.splice(0)) frame() },
    dismissal,
  }
}

await scenario('case 3: A closes, a queued hold for B before A’s onDismiss starts nothing; A’s dismissal is bound to A', async () => {
  const m = mount('ios')
  const sheet = sheetHarness(m, 'ios')
  m.flow.start()
  sheet.commit()
  const a = m.session.presence.token
  m.flow.end('cancel')
  sheet.commit()
  assert.equal(m.session.active(), true, 'Done and outer Escape stand down until A is actually gone')
  // The queued hold (or accessible activation) for B lands before UIKit's dismissal of A.
  m.flow.start()
  assert.equal(m.flow.current.step, 'idle', 'no reentry while A is closing')
  assert.deepEqual(sheet.dismissal.pending, [a], 'A is bound at close')
  sheet.dismissedNatively()
  assert.equal(m.session.presence.present, false, 'A gone')
  assert.deepEqual(m.restored, [3], 'focus back once, after A’s actual dismissal')
  m.flow.start()
  sheet.commit()
  await tick()
  assert.equal(m.flow.current.step, 'challenge', 'B starts after A is gone')
  const b = m.session.presence.token
  assert.notEqual(b, a)
  sheet.dismissedNatively() // a stray, late dismissal while B shows
  assert.equal(m.session.presence.token, b, 'B is untouched by a dismissal while it shows')
  m.flow.end('cancel')
  sheet.commit()
  assert.equal(m.session.presence.present, true, 'B present until its own dismissal')
  sheet.dismissedNatively()
  assert.equal(m.session.presence.present, false)
  assert.deepEqual(m.restored, [3, 3])
})

await scenario('case 3: even if B were presented before A’s dismissal, the late onDismiss reports A, never B', async () => {
  const reported: number[] = []
  const toA = (token: number) => { reported.push(token) }
  const dismissal = createSheetDismissal()
  dismissal.committed(true, 1, true, toA)
  dismissal.committed(false, 1, true, toA)
  dismissal.committed(true, 2, true, toA)
  dismissal.nativeDismissed(toA)
  assert.deepEqual(reported, [1], 'A’s callback reports A')
  assert.equal(dismissal.showing, 2, 'B keeps its token')
  dismissal.committed(false, 2, true, toA)
  dismissal.nativeDismissed(toA)
  assert.deepEqual(reported, [1, 2])
  // Android: a cancelled frame is re-asked on the next commit, never lost.
  const android: number[] = []
  const toAndroid = (token: number) => { android.push(token) }
  const d = createSheetDismissal()
  d.committed(true, 5, false, toAndroid)
  assert.equal(d.committed(false, 5, false, toAndroid), true, 'frame requested')
  assert.equal(d.committed(false, 5, false, toAndroid), true, 'requested again after a re-render cancelled it')
  d.frame(toAndroid)
  assert.deepEqual(android, [5])
  d.committed(true, 6, false, toAndroid)
  d.unmounted(toAndroid)
  assert.deepEqual(android, [5, 6], 'unmount reports what it showed')
})

await scenario('case 2: the Android question is not answerable until its window is watched with focus (shade before attach)', async () => {
  const m = mount('android')
  m.native.windowFocused = false // the shade came down after the question appeared, before the watch attached
  m.flow.start()
  m.commitOpen()
  await m.runFrames()
  assert.equal(m.flow.current.step, 'challenge')
  assert.equal(m.flow.current.step === 'challenge' && m.flow.current.watched, false, 'not actionable')
  await m.answer()
  assert.equal(m.flow.current.step, 'challenge', 'an answer before the watch is ready counts for nothing')
  assert.ok(!m.native.calls.includes('open'))
  m.native.focusSurface() // the shade goes back up
  await m.runFrames()
  assert.equal(m.flow.current.step === 'challenge' && m.flow.current.watched, true, 'ready')
  m.native.blurSurface() // a shade now
  assert.equal(m.flow.current.step, 'idle', 'ends the flow')
  await m.approve()
  assert.equal(m.native.saved.length, 0)
})

await scenario('case 2 at close: Cancel, then the shade before the Modal is gone: no focus return; the normal dismissal still returns it', async () => {
  for (const event of ['shade', 'dismissal'] as const) {
    const m = mount('android')
    const sheet = sheetHarness(m, 'android')
    m.flow.start()
    sheet.commit()
    await m.runFrames()
    m.flow.end('cancel')
    assert.equal(m.flow.current.step, 'idle')
    sheet.commit()
    if (event === 'shade') m.native.blurSurface()
    else m.native.expireWatch() // the sheet's own view leaving its window as the Modal goes
    sheet.dismissedNatively()
    assert.deepEqual(m.restored, event === 'shade' ? [] : [3], event)
    assert.deepEqual(m.native.reasons, [event === 'shade' ? 'focus' : 'expired'])
  }
})

await scenario('case 4: old Android, DCIM file created, then interrupted during a failed write and cleanup: possible publication is reported, on this drawing only', async () => {
  for (const how of ['shade', 'covered-same', 'covered-other', 'covered-removed'] as const) {
    const m = mount('android')
    m.native.legacy = true
    m.native.restFails = true
    m.native.cleanupFails = how !== 'covered-removed'
    m.native.holdRest = deferred<void>()
    m.flow.start()
    m.commitOpen()
    await m.runFrames()
    await m.answer()
    m.flow.previewReady(m.flowId(), 'r1')
    const deciding = m.flow.decide(m.flowId())
    await tick()
    assert.equal(m.native.shared.size, 1, `${how}: the DCIM file exists`)
    if (how === 'shade') m.native.blurSurface() // AppState stays active, the route stays focused
    else m.session.blurred() // another route covers this screen
    assert.equal(m.flow.current.step, how === 'shade' ? 'maybe-saved' : 'idle', `${how}: at the interruption`)
    m.native.holdRest.resolve()
    await deciding
    assert.equal(m.native.approvals.size, 0, `${how}: no approval revived`)
    if (how === 'shade') {
      m.native.focusSurface()
      assert.equal(m.flow.current.step, 'maybe-saved', 'still shown when the shade goes')
      continue
    }
    if (how === 'covered-other') m.session.updateInputs({ item: { itemId: 'drawing-b', revision: 'r9' }, stage: async () => undefined })
    m.session.setFocused(true)
    const expected = how === 'covered-same' ? 'maybe-saved' : 'idle'
    assert.equal(m.flow.current.step, expected, `${how}: on return`)
    if (how === 'covered-other') {
      m.session.updateInputs({ item: { itemId: 'drawing-a', revision: 'r1', snapshot: 'old snapshot' }, stage: async () => undefined })
      assert.equal(m.flow.current.step, 'maybe-saved', 'shown once that drawing is back')
    }
  }
})

await scenario('old binary without the module: start sets unavailable synchronously and Done is refused before any commit, until dismissed', async () => {
  const m = mount('android', {}, false)
  const sheet = sheetHarness(m, 'android')
  assert.equal(m.session.active(), false)
  m.flow.start('tools' as never)
  assert.equal(m.flow.current.step, 'unavailable')
  assert.equal(m.session.active(), true, 'a queued Done before the sheet commits stands down')
  sheet.commit()
  m.flow.dismiss()
  sheet.commit()
  assert.equal(m.session.active(), true, 'still on screen until dismissed')
  sheet.dismissedNatively()
  assert.equal(m.session.active(), false)
})

await scenario('every non-idle step blocks Done: results included', async () => {
  for (const step of ['saved', 'denied', 'failed', 'stopped', 'maybe-saved'] as const) {
    const m = mount('ios')
    if (step === 'denied') m.native.status = 'denied'
    if (step === 'failed') m.native.holdPhotos = (() => { const d = deferred<boolean>(); d.resolve(false); return d })()
    m.flow.start()
    await tick()
    if (step === 'stopped') {
      await m.answer()
      m.flow.previewReady(m.flowId(), 'r1')
      m.native.active = false // the native decision refuses: the flow stops by itself
      await m.flow.decide(m.flowId())
    } else if (step === 'maybe-saved') {
      m.native.holdPhotos = deferred<boolean>()
      await m.answer()
      m.flow.previewReady(m.flowId(), 'r1')
      const deciding = m.flow.decide(m.flowId())
      await tick()
      m.flow.end('cancel')
      m.native.holdPhotos.resolve(true)
      await deciding
    } else await m.approve()
    assert.equal(m.flow.current.step, step, step)
    assert.equal(m.session.active(), true, `${step} blocks Done`)
  }
})

for (const name of results) console.log(`  ok  ${name}`)
for (const failure of failures) console.log(`  FAIL  ${failure}`)
assert.deepEqual(failures, [], `${failures.length} Photos session check(s) failed`)
console.log(`Photos approval session: ${results.length} checks passed`)
