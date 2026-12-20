// #141 standards recheck at 2dfe316: the sheet's first focus waits for the Modal's actual presentation (onShow) and
// goes once to its latest heading; stale frames end with the close, a new step or unmount; an Android question that
// becomes answerable after onShow is announced once, without moving focus. Production sheetFocus.ts with a fake frame
// clock; PhotoSaveSheet wires it to Modal onShow, its commits and AccessibilityInfo.
import assert from 'node:assert/strict'

import { createSheetFocus } from '../mobile/src/features/photos/sheetFocus.ts'
import type { SheetFocusView } from '../mobile/src/features/photos/sheetFocus.ts'

const results: string[] = []
const failures: string[] = []
function scenario(name: string, run: () => void) {
  try {
    run()
    results.push(name)
  } catch (error) {
    failures.push(`${name}: ${(error as Error).message.split('\n')[0]}`)
  }
}

function sheet() {
  const frames = new Map<number, () => void>()
  let handles = 0
  const focused: string[] = []
  const announced: string[] = []
  let heading = ''
  const focus = createSheetFocus({
    frame: (callback) => { frames.set(++handles, callback); return handles },
    cancel: (handle) => { frames.delete(handle) },
    focusHeading: () => focused.push(heading),
    announce: (text) => announced.push(text),
  })
  const commit = (view: Partial<SheetFocusView> & { key: string }) => {
    heading = view.key
    focus.committed({ open: true, reveal: null, ...view })
  }
  const close = () => focus.committed({ open: false, key: 'idle', reveal: null })
  const runFrames = () => { const due = [...frames.values()]; frames.clear(); for (const callback of due) callback() }
  return { focus, commit, close, runFrames, focused, announced }
}
const question = (ready: boolean, flowId = 'f1') => ({ flowId, ready, text: 'What is 12 plus 7?' })

scenario('1.x: preparing then the question both commit before onShow: one focus, after onShow, on the latest heading', () => {
  const s = sheet()
  s.commit({ key: 'preparing' })
  s.commit({ key: 'challenge', reveal: question(true) })
  s.runFrames()
  assert.deepEqual(s.focused, [], 'nothing before the Modal is presented')
  s.focus.shown()
  s.runFrames()
  assert.deepEqual(s.focused, ['challenge'])
})

scenario('stale frames: a close, a new step or unmount before the frame cancels the pending focus', () => {
  const closed = sheet()
  closed.commit({ key: 'challenge' })
  closed.focus.shown()
  closed.close()
  closed.runFrames()
  assert.deepEqual(closed.focused, [], 'closed before the onShow frame')
  const stepped = sheet()
  stepped.commit({ key: 'challenge' })
  stepped.focus.shown()
  stepped.commit({ key: 'opening' })
  stepped.runFrames()
  assert.deepEqual(stepped.focused, ['opening'], 'only the latest heading')
  const gone = sheet()
  gone.commit({ key: 'decide' })
  gone.focus.shown()
  gone.focus.unmounted()
  gone.runFrames()
  assert.deepEqual(gone.focused, [], 'unmounted')
})

scenario('after onShow each new heading is focused once; the same heading is not re-read', () => {
  const s = sheet()
  s.commit({ key: 'challenge', reveal: question(true) })
  s.focus.shown()
  s.runFrames()
  s.commit({ key: 'challenge', reveal: { ...question(true), text: 'What is 20 plus 9?' } })
  s.runFrames()
  s.commit({ key: 'decide' })
  s.runFrames()
  assert.deepEqual(s.focused, ['challenge', 'decide'])
})

scenario('Android: the question revealed after onShow is announced once, without moving focus', () => {
  const s = sheet()
  s.commit({ key: 'challenge', reveal: question(false) })
  s.focus.shown()
  s.runFrames()
  s.commit({ key: 'challenge', reveal: question(true) })
  s.commit({ key: 'challenge', reveal: question(true) })
  s.runFrames()
  assert.deepEqual(s.announced, ['The question is ready. What is 12 plus 7?'], 'once')
  assert.deepEqual(s.focused, ['challenge'], 'focus stays')
  s.commit({ key: 'challenge', reveal: { ...question(true), text: 'What is 20 plus 9?' } })
  assert.equal(s.announced.length, 1, 'a replacement question after a wrong answer is announced by the sheet’s own message, not again here')
})

scenario('a question already answerable at onShow, or another flow’s, is not announced as a reveal', () => {
  const s = sheet()
  s.commit({ key: 'challenge', reveal: question(false) })
  s.commit({ key: 'challenge', reveal: question(true) })
  s.focus.shown()
  s.runFrames()
  assert.deepEqual(s.announced, [], 'revealed before the presentation: onShow focus reads the sheet')
  s.close()
  s.commit({ key: 'challenge', reveal: question(false, 'f2') })
  s.focus.shown()
  s.commit({ key: 'challenge', reveal: question(true, 'f3') })
  assert.deepEqual(s.announced, [], 'not the hidden flow’s question')
})

scenario('Android: the question becomes ready between onShow and the heading frame', () => {
  const s = sheet()
  s.commit({ key: 'challenge', reveal: question(false) })
  s.focus.shown()
  s.commit({ key: 'challenge', reveal: question(true) })
  assert.deepEqual(s.announced, [], 'do not speak before heading focus')
  s.runFrames()
  assert.deepEqual(s.focused, ['challenge'])
  assert.deepEqual(s.announced, [], 'heading gets its own frame')
  s.runFrames()
  s.runFrames()
  assert.deepEqual(s.announced, ['The question is ready. What is 12 plus 7?'])
})

scenario('Android: a reveal in flight cannot speak after the question goes away', () => {
  for (const change of ['close', 'unmount', 'step', 'flow', 'wrong'] as const) {
    const s = sheet()
    s.commit({ key: 'challenge', reveal: question(false) })
    s.focus.shown()
    s.commit({ key: 'challenge', reveal: question(true) })
    s.runFrames()
    if (change === 'close') s.close()
    if (change === 'unmount') s.focus.unmounted()
    if (change === 'step') s.commit({ key: 'decide' })
    if (change === 'flow') s.commit({ key: 'challenge', reveal: question(true, 'f2') })
    if (change === 'wrong') s.commit({ key: 'challenge', reveal: null })
    s.runFrames()
    assert.deepEqual(s.announced, [], change)
  }
})

for (const name of results) console.log(`  ok  ${name}`)
for (const failure of failures) console.log(`  FAIL  ${failure}`)
assert.deepEqual(failures, [], `${failures.length} Photos sheet focus check(s) failed`)
console.log(`Photos approval sheet focus: ${results.length} checks passed`)
