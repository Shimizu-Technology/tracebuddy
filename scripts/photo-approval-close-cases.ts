// #141 standards recheck at 2dfe316: Android has no Modal onDismiss, and a frame after the close proves only that the
// sheet's content is gone. Back, Escape and new holds are free from that frame; focus goes back to the Save button
// only once that button's own window actually has focus (the module's whenFocused), tied to that close. A focus loss
// after the flow already ended may be the ordinary teardown or a shade, so it decides nothing on its own. Production
// session (photoSession.ts) and focusReturn against the native double; the real Android order needs hardware.
import assert from 'node:assert/strict'

import { tick } from './photo-approval-native-double.ts'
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

/** Android: the question is showing in the sheet's window, which holds focus (not the Save button's window). */
async function asking() {
  const m = mount('android')
  m.flow.start()
  m.commitOpen()
  await m.runFrames()
  assert.equal(m.flow.current.step, 'challenge')
  m.native.buttonWindowFocused = false
  /** The close committed and, a frame later, its content is gone (PhotoSaveSheet's Android dismissal report). */
  const closeAndFrame = () => {
    m.commitOpen()
    m.session.dismissed(m.session.presence.token)
  }
  return { m, closeAndFrame }
}

await scenario('ordinary Cancel, focus loss before the view detaches: focus returns once the button window has it', async () => {
  const { m, closeAndFrame } = await asking()
  m.flow.end('cancel')
  m.commitOpen()
  m.native.teardownBlur()
  m.native.expireWatch()
  m.session.dismissed(m.session.presence.token)
  await tick()
  assert.deepEqual(m.restored, [3], 'the teardown’s own focus loss is not an interruption')
  void closeAndFrame
})

await scenario('ordinary Cancel, the frame before the window has focus: waits for it, then returns focus once', async () => {
  const { m, closeAndFrame } = await asking()
  m.flow.end('cancel')
  closeAndFrame()
  await tick()
  assert.deepEqual(m.restored, [], 'no focus into a window that doesn’t have it yet')
  assert.equal(m.session.active(), false, 'Back, Escape and a new hold are free already')
  m.native.expireWatch()
  m.native.teardownBlur()
  await tick()
  assert.deepEqual(m.restored, [3], 'once the button window has focus')
  m.native.focusButtonWindow()
  await tick()
  assert.deepEqual(m.restored, [3], 'once only')
})

await scenario('shade during the close, before the frame: nothing behind the shade; focus only once the window has it', async () => {
  const { m, closeAndFrame } = await asking()
  m.flow.end('cancel')
  m.commitOpen()
  m.native.blurSurface()
  m.native.expireWatch()
  m.session.dismissed(m.session.presence.token)
  await tick()
  assert.deepEqual(m.restored, [], 'the shade holds focus')
  assert.equal(m.session.active(), false, 'not stranded')
  m.native.focusButtonWindow()
  await tick()
  assert.deepEqual(m.restored, [3], 'the shade lifted and the button window has focus')
  void closeAndFrame
})

await scenario('shade during the close, after the frame and before the window had focus: nothing behind it', async () => {
  const { m, closeAndFrame } = await asking()
  m.flow.end('cancel')
  closeAndFrame()
  m.native.blurSurface()
  m.native.expireWatch()
  await tick()
  assert.deepEqual(m.restored, [], 'still waiting on the window')
  m.setAppState('background')
  m.native.focusButtonWindow()
  await tick()
  assert.deepEqual(m.restored, [], 'the app left meanwhile: never')
})

await scenario('stale: a new hold before the old close’s window focus; that late focus restores nothing for the old close', async () => {
  const { m, closeAndFrame } = await asking()
  m.flow.end('cancel')
  closeAndFrame()
  await tick()
  m.flow.start()
  m.commitOpen()
  await m.runFrames()
  assert.equal(m.flow.current.step, 'challenge', 'a new hold is admitted')
  m.native.focusButtonWindow()
  await tick()
  assert.deepEqual(m.restored, [], 'the old close’s wait is stale')
  m.flow.end('cancel')
  closeAndFrame()
  await tick()
  assert.deepEqual(m.restored, [3], 'the new close returns focus (its window is focused)')
})

await scenario('an interruption of the live flow still returns no focus, even once the window has it', async () => {
  const { m, closeAndFrame } = await asking()
  m.native.blurSurface()
  assert.equal(m.flow.current.step, 'idle', 'ended by the shade')
  closeAndFrame()
  m.native.focusButtonWindow()
  await tick()
  assert.deepEqual(m.restored, [], 'interrupted')
})

await scenario('old binary without the module: unavailable closes on its frame and returns focus; nothing waits on native', async () => {
  const m = mount('android', {}, false)
  m.flow.start()
  assert.equal(m.flow.current.step, 'unavailable')
  m.commitOpen()
  m.flow.dismiss()
  m.commitOpen()
  m.session.dismissed(m.session.presence.token)
  await tick()
  assert.deepEqual(m.restored, [3])
  assert.equal(m.session.active(), false)
})

for (const change of ['button', 'drawing'] as const) {
  await scenario(`the shade lifts after the opening ${change} was replaced: no focus jump`, async () => {
    const { m, closeAndFrame } = await asking()
    m.flow.end('cancel')
    closeAndFrame()
    if (change === 'button') {
      m.session.buttonRef(null)
      m.session.buttonRef({ tag: 4 })
    } else {
      m.session.updateInputs({ item: { itemId: 'drawing-b', revision: 'r2' }, stage: async () => undefined })
    }
    m.native.focusButtonWindow()
    await tick()
    assert.deepEqual(m.restored, [], 'the replacement did not open the sheet')
  })
}

for (const name of results) console.log(`  ok  ${name}`)
for (const failure of failures) console.log(`  FAIL  ${failure}`)
assert.deepEqual(failures, [], `${failures.length} Photos close check(s) failed`)
console.log(`Photos approval close: ${results.length} checks passed`)
