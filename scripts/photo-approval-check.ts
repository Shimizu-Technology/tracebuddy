// #103: every native Save to Photos needs a deliberate hold, a grown-up answer and one explicit decision, and the
// native TraceBuddyActions gate refuses anything stale. This drives the production flow (photoSaveFlow.ts) against
// a synthetic native double that follows the Swift module's rules, then checks the sources statically.
//
//   tsx scripts/photo-approval-check.ts            all checks on this checkout
//   tsx scripts/photo-approval-check.ts --root DIR  only the static inventory, on another checkout (to show the gap)
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

const rootArg = process.argv.indexOf('--root')
const root = rootArg > 0 ? process.argv[rootArg + 1]! : new URL('..', import.meta.url).pathname

// ---------------------------------------------------------------------------------------------------------------
// Static inventory: no Photos write outside the native gate, and every entry point uses the shared hold.

function files(dir: string, out: string[] = []) {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name.startsWith('.')) continue
    const path = join(dir, name)
    if (statSync(path).isDirectory()) files(path, out)
    else if (/\.(tsx?|swift)$/.test(name)) out.push(path)
  }
  return out
}
const mobile = join(root, 'mobile')
const sources = files(mobile)
const read = (path: string) => readFileSync(join(mobile, path), 'utf8')
const bypasses = sources.flatMap((path) => {
  const rel = relative(mobile, path)
  if (rel.startsWith('modules/tracebuddy-actions/')) return []
  const text = readFileSync(path, 'utf8')
  return /saveToLibraryAsync|createAssetAsync|from 'expo-media-library|PHPhotoLibrary|UIImageWriteToSavedPhotosAlbum/.test(text) ? [rel] : []
})
const failures: string[] = []
if (bypasses.length) failures.push(`Direct Photos writes outside TraceBuddyActions: ${bypasses.join(', ')}`)

const entryPoints: [string, RegExp][] = [
  ['src/features/done/DoneSheet.tsx', /<PhotoSaveButton hold=\{photoSaveHold\}/],
  ['src/features/drawings/DrawingMenu.tsx', /<PhotoSaveButton hold=\{photoSaveHold\}/],
  ['src/features/drawings/PaperKeepsakeScreen.tsx', /<PhotoSaveButton hold=\{photoSaveHold\}/],
  ['App.tsx', /\{\.\.\.practicePhotoHold\} disabled=\{practicePhotoBusy\}[^>]*accessibilityLabel="Save drawing image to Photos"/],
  ['KeepsakeView.tsx', /\{\.\.\.saveHold\}[^>]*accessibilityLabel="Save picture to Photos"/],
]
for (const [path, pattern] of entryPoints) {
  let text = ''
  try { text = read(path) } catch { /* reported below */ }
  if (!pattern.test(text)) failures.push(`${path}: Save to Photos does not use the shared hold and grown-up decision`)
}

if (rootArg > 0) {
  for (const failure of failures) console.log(`GAP  ${failure}`)
  console.log(failures.length ? `${failures.length} gap(s) found in ${root}` : `No gaps found in ${root}`)
  process.exit(failures.length ? 1 : 0)
}
assert.deepEqual(failures, [], failures.join('\n'))
console.log('Inventory: no Photos write outside TraceBuddyActions; Done, My drawings menu, paper keepsake, 1.x tools and 1.x keepsake all use the hold')

// The hold props: a touch tap does nothing on native; a long press or the accessible activate action starts.
const hook = read('src/features/photos/usePhotoSave.tsx')
assert.match(hook, /onPress: \(\) => \{ if \(Platform\.OS === 'web'\) start\(\) \}/)
assert.match(hook, /onLongPress: start/)
assert.match(hook, /actionName === 'activate'\) start\(\)/)
assert.match(hook, /delayLongPress: photoSaveHoldMs/)
assert.match(hook, /next === 'background'\) flow\.end\('background'\)/)
assert.match(hook, /next === 'inactive'\) flow\.end\('inactive'\)/)
assert.match(hook, /flow\.end\('left'\)/)
assert.match(hook, /flow\.end\('changed'\)/)
assert.match(hook, /const holdProps = useMemo\(\(\) => photoSaveHoldProps\(start\), \[start\]\)/)
assert.match(read('src/features/draw/usePhotoExport.tsx'), /hold: photos\.holdProps/)
assert.match(read('src/features/photos/PhotoSaveButton.tsx'), /onPress=\{onPress\} hold=\{hold\}/)
assert.match(read('App.tsx'), /const practicePhotoHold = practicePhotos\.holdProps/)
const wrapper = read('modules/tracebuddy-actions/src/TraceBuddyActions.ts')
assert.match(wrapper, /module\?\.isAvailable\(\) \? \{/)
assert.doesNotMatch(wrapper, /media-library|saveToLibrary/)
console.log('Hold props: tap ignored on native, hold and accessible activate open the question; app state and leaving end the flow')

// The Swift gate: main queue, consume then hand off in one block, lifecycle revocation, owned temp files.
const swift = read('modules/tracebuddy-actions/ios/TraceBuddyActionsModule.swift')
const asyncFunctions = swift.match(/AsyncFunction\("/g)?.length ?? 0
assert.equal(asyncFunctions, 6)
assert.equal(swift.match(/\}\.runOnQueue\(\.main\)/g)?.length, asyncFunctions, 'every AsyncFunction runs on the main queue')
const finalGate = swift.slice(swift.indexOf('// Final gate'), swift.indexOf('completionHandler:'))
assert.ok(finalGate.indexOf('self.approvals.removeValue(forKey: id)\n          PHPhotoLibrary.shared().performChanges') > 0,
  'the approval is consumed immediately before performChanges')
assert.doesNotMatch(finalGate.slice(finalGate.lastIndexOf('removeValue')), /async|await|DispatchQueue/, 'no suspension between consume and hand-off')
assert.match(finalGate, /current === approval, current\.stage == \.decided,\s+let binding = Binding\(raw\), binding == current\.binding/)
assert.match(swift, /approval\.stage = \.awaitingAccess\n\s+PHPhotoLibrary\.requestAuthorization\(for: \.addOnly\)/)
assert.match(swift, /willResignActiveNotification[\s\S]{0,200}stage == \.awaitingAccess/)
assert.match(swift, /didEnterBackgroundNotification[\s\S]{0,120}approvals\.removeAll\(\)/)
assert.match(swift, /self\.prepareQueue\.async \{ \[weak self\] in\n\s+let staged = Self\.stageCopy/)
assert.equal(swift.match(/Self\.remove\(staged\)/g)?.length, 4, 'the owned copy is deleted on every path after the copy')
assert.match(swift, /destination == "photos"/)
assert.match(swift, /action == "save-picture"/)
assert.match(read('modules/tracebuddy-actions/expo-module.config.json'), /"TraceBuddyActionsModule"/)
console.log('Swift gate: main-queue calls, consume-then-dispatch with no suspension, inactive/background revocation, owned copies removed')

// ---------------------------------------------------------------------------------------------------------------
// The production flow against a synthetic native double that follows TraceBuddyActionsModule.swift.

const { PhotoSaveFlow, createGrownUpQuestion, isPhotoSaveBusy } = await import('../mobile/src/features/photos/photoSaveFlow.ts')
type Flow = InstanceType<typeof PhotoSaveFlow>
type State = Flow['current']
type Binding = Parameters<NonNullable<ConstructorParameters<typeof PhotoSaveFlow>[0]['native']>['open']>[0]

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((yes) => { resolve = yes })
  return { promise, resolve }
}
const tick = async (times = 6) => { for (let i = 0; i < times; i += 1) await new Promise((resolve) => setImmediate(resolve)) }

class NativeDouble {
  approvals = new Map<string, { binding: Binding; stage: 'issued' | 'decided' | 'awaitingAccess' }>()
  status: 'authorized' | 'notDetermined' | 'denied' = 'authorized'
  saved: { file: string; binding: Binding }[] = []
  ownedCopies = new Set<string>()
  calls: string[] = []
  prompt: ReturnType<typeof deferred<'authorized' | 'denied'>> | null = null
  holdCopy: ReturnType<typeof deferred<void>> | null = null
  holdPhotos: ReturnType<typeof deferred<boolean>> | null = null
  private count = 0

  private valid(id: string, binding: Binding, stages: string[]) {
    const approval = this.approvals.get(id)
    return approval && stages.includes(approval.stage) && JSON.stringify(approval.binding) === JSON.stringify(binding) ? approval : null
  }
  resignActive() { for (const [id, approval] of this.approvals) if (approval.stage !== 'awaitingAccess') this.approvals.delete(id) }
  background() { this.approvals.clear() }

  api = {
    open: async (binding: Binding) => {
      this.calls.push('open')
      if (binding.destination !== 'photos' || binding.action !== 'save-picture') return null
      this.approvals.clear()
      const id = `approval-${++this.count}`
      this.approvals.set(id, { binding: { ...binding }, stage: 'issued' })
      return id
    },
    decide: async (id: string, binding: Binding) => {
      this.calls.push('decide')
      const approval = this.valid(id, binding, ['issued'])
      if (!approval) return false
      approval.stage = 'decided'
      return true
    },
    requestAccess: async (id: string, binding: Binding) => {
      this.calls.push('requestAccess')
      const approval = this.valid(id, binding, ['decided'])
      if (!approval) return 'revoked' as const
      if (this.status === 'authorized') return 'granted' as const
      if (this.status === 'denied') { this.approvals.delete(id); return 'denied' as const }
      approval.stage = 'awaitingAccess'
      this.prompt = deferred()
      const answer = await this.prompt.promise
      this.prompt = null
      this.status = answer === 'authorized' ? 'authorized' : 'denied'
      if (this.approvals.get(id) !== approval || approval.stage !== 'awaitingAccess') return 'revoked' as const
      if (answer === 'authorized') { approval.stage = 'decided'; return 'granted' as const }
      this.approvals.delete(id)
      return 'denied' as const
    },
    check: async (id: string, binding: Binding) => {
      this.calls.push('check')
      return !!this.valid(id, binding, ['decided'])
    },
    save: async (id: string, binding: Binding, file: string) => {
      this.calls.push('save')
      const approval = this.valid(id, binding, ['decided'])
      if (!approval) return 'revoked' as const
      const copy = `owned:${file}`
      this.ownedCopies.add(copy)
      if (this.holdCopy) await this.holdCopy.promise
      // Final gate, then consume and hand off with no await in between.
      if (this.approvals.get(id) !== approval || approval.stage !== 'decided' || JSON.stringify(approval.binding) !== JSON.stringify(binding)) {
        this.ownedCopies.delete(copy)
        return 'revoked' as const
      }
      if (this.status !== 'authorized') { this.approvals.delete(id); this.ownedCopies.delete(copy); return 'denied' as const }
      this.approvals.delete(id)
      this.saved.push({ file, binding })
      const ok = this.holdPhotos ? await this.holdPhotos.promise : true
      this.ownedCopies.delete(copy)
      if (!ok) this.saved.pop()
      return ok ? 'saved' as const : 'failed' as const
    },
    revoke: async (id: string) => {
      this.calls.push('revoke')
      this.approvals.delete(id)
    },
  }
}

function setup(options: { native?: boolean; item?: { itemId: string; revision: string } | null } = {}) {
  const native = new NativeDouble()
  const temps = new Set<string>()
  const staged: string[] = []
  let item: { itemId: string; revision: string } | null = options.item === undefined ? { itemId: 'drawing-a', revision: 'r1' } : options.item
  let holdStage: ReturnType<typeof deferred<void>> | null = null
  let tempCount = 0
  const states: State[] = []
  const flow = new PhotoSaveFlow({
    native: options.native === false ? null : native.api,
    currentItem: () => item,
    random: (() => { let seed = 7; return () => ((seed = (seed * 16807) % 2147483647) / 2147483647) })(),
    onChange: (state) => states.push(state),
    stage: async (isCurrent, handOff) => {
      const file = `tmp-${++tempCount}.png`
      temps.add(file)
      staged.push(file)
      try {
        if (holdStage) await holdStage.promise
        if (!isCurrent()) return
        await handOff(file)
      } finally {
        temps.delete(file)
      }
    },
  })
  const answerRight = async () => {
    const state = flow.current
    assert.equal(state.step, 'challenge')
    if (state.step !== 'challenge') throw new Error('not in challenge')
    await flow.answer(state.question.id, state.question.answer)
  }
  const flowId = () => ('flowId' in flow.current ? flow.current.flowId : '')
  return {
    native, flow, temps, staged, states, answerRight, flowId,
    setItem: (next: typeof item) => { item = next },
    holdStage: () => { holdStage = deferred(); return holdStage },
  }
}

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

await scenario('prior Photos permission still needs the answer and the decision', async () => {
  const { flow, native, answerRight } = setup()
  native.status = 'authorized'
  flow.start()
  await answerRight()
  assert.equal(flow.current.step, 'decide')
  assert.deepEqual(native.calls, ['open'])
  assert.equal(native.saved.length, 0, 'a correct answer alone never commits')
})

await scenario('a wrong answer saves nothing and replaces the question; an old answer is ignored', async () => {
  const { flow, native } = setup()
  flow.start()
  const first = flow.current
  if (first.step !== 'challenge') throw new Error()
  const wrong = first.question.choices.find((choice) => choice !== first.question.answer)!
  await flow.answer(first.question.id, wrong)
  const second = flow.current
  assert.equal(second.step, 'challenge')
  if (second.step !== 'challenge') throw new Error()
  assert.equal(second.wrong, true)
  assert.notEqual(second.question.id, first.question.id)
  await flow.answer(first.question.id, first.question.answer)
  assert.equal(flow.current, second, 'the old question’s right answer does nothing')
  assert.equal(native.calls.length, 0)
})

await scenario('the decision saves exactly one copy of the bound picture and removes every temporary file', async () => {
  const { flow, native, temps, answerRight, flowId } = setup()
  flow.start()
  await answerRight()
  await flow.decide(flowId())
  assert.equal(flow.current.step, 'saved')
  assert.equal(native.saved.length, 1)
  assert.equal(native.saved[0]!.binding.itemId, 'drawing-a')
  assert.equal(native.saved[0]!.binding.revision, 'r1')
  assert.equal(native.saved[0]!.binding.destination, 'photos')
  assert.equal(native.saved[0]!.binding.action, 'save-picture')
  assert.deepEqual(native.calls, ['open', 'decide', 'requestAccess', 'check', 'save'])
  assert.equal(temps.size, 0)
  assert.equal(native.ownedCopies.size, 0)
  assert.equal(native.approvals.size, 0)
})

await scenario('a double decision and a reused approval save once', async () => {
  const { flow, native, answerRight, flowId } = setup()
  flow.start()
  await answerRight()
  const id = flowId()
  const firstApproval = [...native.approvals.keys()][0]!
  const binding = native.approvals.get(firstApproval)!.binding
  await Promise.all([flow.decide(id), flow.decide(id), flow.decide(id)])
  assert.equal(native.saved.length, 1)
  await flow.decide(id)
  assert.equal(await native.api.save(firstApproval, binding, 'again.png'), 'revoked')
  assert.equal(await native.api.decide(firstApproval, binding), false)
  assert.equal(native.saved.length, 1)
})

await scenario('denied Photos access saves nothing and offers a safe return', async () => {
  const { flow, native, staged, answerRight, flowId } = setup()
  native.status = 'denied'
  flow.start()
  await answerRight()
  await flow.decide(flowId())
  assert.equal(flow.current.step, 'denied')
  assert.equal(staged.length, 0, 'nothing is staged without access')
  assert.equal(native.saved.length, 0)
  flow.dismiss()
  assert.equal(flow.current.step, 'idle')
})

await scenario('the Photos prompt this flow asked for survives inactivity, then saves', async () => {
  const { flow, native, answerRight, flowId } = setup()
  native.status = 'notDetermined'
  flow.start()
  await answerRight()
  const deciding = flow.decide(flowId())
  await tick()
  assert.ok(native.prompt, 'the system prompt is showing')
  flow.end('inactive')
  native.resignActive()
  assert.equal(flow.current.step, 'working')
  native.prompt!.resolve('authorized')
  await deciding
  assert.equal(flow.current.step, 'saved')
  assert.equal(native.saved.length, 1)
})

await scenario('going to the background while the prompt shows revokes it; a late grant saves nothing and nothing comes back', async () => {
  const { flow, native, staged, answerRight, flowId } = setup()
  native.status = 'notDetermined'
  flow.start()
  await answerRight()
  const deciding = flow.decide(flowId())
  await tick()
  flow.end('inactive')
  native.resignActive()
  flow.end('background')
  native.background()
  assert.equal(flow.current.step, 'idle')
  native.prompt!.resolve('authorized')
  await deciding
  assert.equal(flow.current.step, 'idle', 'returning to the app does not revive the save')
  assert.equal(staged.length, 0)
  assert.equal(native.saved.length, 0)
})

await scenario('an interruption on the decision screen revokes it', async () => {
  const { flow, native, answerRight, flowId } = setup()
  flow.start()
  await answerRight()
  const id = flowId()
  flow.end('inactive')
  native.resignActive()
  assert.equal(flow.current.step, 'idle')
  await flow.decide(id)
  assert.equal(native.saved.length, 0)
  assert.equal(native.approvals.size, 0)
})

await scenario('switching to another drawing, or the same drawing changing, ends the flow', async () => {
  const switched = setup()
  switched.flow.start()
  await switched.answerRight()
  const id = switched.flowId()
  switched.setItem({ itemId: 'drawing-b', revision: 'r1' })
  switched.flow.end('changed')
  await switched.flow.decide(id)
  assert.equal(switched.native.saved.length, 0)

  // Even without the screen ending it, a changed revision gives a binding the native gate refuses.
  const edited = setup()
  edited.flow.start()
  await edited.answerRight()
  edited.setItem({ itemId: 'drawing-a', revision: 'r2' })
  await edited.flow.decide(edited.flowId())
  assert.equal(edited.flow.current.step, 'stopped')
  assert.equal(edited.native.saved.length, 0)
  assert.equal(edited.native.approvals.size, 0)
})

await scenario('a changed picture during staging is refused at the native hand-off', async () => {
  const { flow, native, temps, answerRight, flowId, setItem, holdStage } = setup()
  const stage = holdStage()
  flow.start()
  await answerRight()
  const deciding = flow.decide(flowId())
  await tick()
  setItem({ itemId: 'drawing-a', revision: 'r2' })
  stage.resolve()
  await deciding
  assert.equal(native.saved.length, 0)
  assert.equal(temps.size, 0)
})

await scenario('cancel before dispatch: nothing is saved and temporary files are removed', async () => {
  const { flow, native, temps, answerRight, flowId, holdStage } = setup()
  const stage = holdStage()
  flow.start()
  await answerRight()
  const deciding = flow.decide(flowId())
  await tick()
  assert.equal(flow.current.step, 'working')
  flow.end('cancel')
  assert.equal(flow.current.step, 'idle')
  stage.resolve()
  await deciding
  assert.equal(native.saved.length, 0)
  assert.equal(temps.size, 0)
  assert.equal(native.approvals.size, 0)
})

await scenario('cancel while the native copy is being prepared: the final gate refuses and deletes its copy', async () => {
  const { flow, native, temps, answerRight, flowId } = setup()
  native.holdCopy = deferred()
  flow.start()
  await answerRight()
  const deciding = flow.decide(flowId())
  await tick()
  assert.ok(native.calls.includes('save'))
  flow.end('cancel')
  await tick()
  native.holdCopy.resolve()
  await deciding
  assert.equal(native.saved.length, 0)
  assert.equal(native.ownedCopies.size, 0)
  assert.equal(temps.size, 0)
})

await scenario('dispatch before cancel: one copy, no duplicate, and the grown-up is told it may be in Photos', async () => {
  const { flow, native, temps, answerRight, flowId } = setup()
  native.holdPhotos = deferred()
  flow.start()
  await answerRight()
  const deciding = flow.decide(flowId())
  await tick()
  assert.equal(native.saved.length, 1, 'handed to Photos')
  flow.end('cancel')
  assert.equal(flow.current.step, 'maybe-saved')
  native.holdPhotos.resolve(true)
  await deciding
  assert.equal(flow.current.step, 'maybe-saved', 'the late result does not change the message')
  assert.equal(native.saved.length, 1)
  assert.equal(native.ownedCopies.size, 0)
  assert.equal(temps.size, 0)
})

await scenario('a delayed callback from a cancelled flow cannot finish in a new flow on another drawing', async () => {
  const { flow, native, answerRight, flowId, setItem } = setup()
  native.status = 'notDetermined'
  flow.start()
  await answerRight()
  const old = flow.decide(flowId())
  await tick()
  flow.end('cancel')
  setItem({ itemId: 'drawing-b', revision: 'r9' })
  native.status = 'authorized'
  flow.start()
  await answerRight()
  assert.equal(flow.current.step, 'decide')
  native.prompt!.resolve('authorized')
  await old
  assert.equal(native.saved.length, 0, 'the old flow saved nothing')
  assert.equal(flow.current.step, 'decide', 'the new flow still waits for its own decision')
  await flow.decide(flowId())
  assert.equal(native.saved.length, 1)
  assert.equal(native.saved[0]!.binding.itemId, 'drawing-b')
})

await scenario('leaving the screen ends every step; stale results stay hidden', async () => {
  for (const at of ['challenge', 'decide', 'working'] as const) {
    const { flow, native, answerRight, flowId, holdStage, temps } = setup()
    const stage = holdStage()
    flow.start()
    let deciding: Promise<void> | undefined
    if (at !== 'challenge') await answerRight()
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

await scenario('a missing native module explains itself and never falls back', async () => {
  const { flow } = setup({ native: false })
  flow.start()
  assert.equal(flow.current.step, 'unavailable')
  assert.equal(isPhotoSaveBusy(flow.current), false)
  flow.dismiss()
  assert.equal(flow.current.step, 'idle')
})

await scenario('no picture, no flow', async () => {
  const { flow } = setup({ item: null })
  flow.start()
  assert.equal(flow.current.step, 'idle')
})

for (const name of results) console.log(`  ok  ${name}`)
console.log(`Photos approval flow: ${results.length} synthetic scenarios passed against the production PhotoSaveFlow`)
