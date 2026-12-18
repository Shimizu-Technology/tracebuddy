// #141 recheck at d368ba9: the session usePhotoSave runs (photoSession.ts) and the My drawings menu's change guard
// (drawingMenuChange.ts), both production code, against the native double. React commits are simulated: a render's
// inputs arrive only when the test commits them, so a queued hold can land before the busy commit.
import assert from 'node:assert/strict'

import { createDrawingMenuChange } from '../mobile/src/features/drawings/drawingMenuChange.ts'
import type { PhotoSaveInputs } from '../mobile/src/features/photos/photoSession.ts'
import { createPhotoSession, createSheetPresence } from '../mobile/src/features/photos/photoSession.ts'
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
function mount(platform: 'ios' | 'android', inputs: Partial<PhotoSaveInputs> = {}) {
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
    native: native.api,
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
  native.api.onInterrupted?.((id) => session.interrupted(id))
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
  assert.equal(never.flow.current.step, 'failed', 'open refused: no watch')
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

for (const name of results) console.log(`  ok  ${name}`)
for (const failure of failures) console.log(`  FAIL  ${failure}`)
assert.deepEqual(failures, [], `${failures.length} Photos session check(s) failed`)
console.log(`Photos approval session: ${results.length} checks passed`)
