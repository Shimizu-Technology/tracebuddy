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
assert.match(hook, /if \(live\.setItem\(item\)\) flow\.itemChanged\(item\)/)
assert.match(hook, /useFocusEffect\(useCallback\(\(\) => \(\) => flow\.end\('left'\), \[flow\]\)\)/, 'a route covering the screen ends the flow')
assert.match(hook, /const holdProps = useMemo\(\(\) => photoSaveHoldProps\(start\), \[start\]\)/)
const exportHook = read('src/features/draw/usePhotoExport.tsx')
assert.match(exportHook, /hold: photos\.holdProps/)
assert.match(exportHook, /const approved = item\.snapshot as SavedPracticeSession/, 'staging exports the approved snapshot only')
assert.doesNotMatch(exportHook, /sessionRef/, 'never the latest session on screen')
assert.match(exportHook, /onEnd\(clear\)/)
for (const screen of ['src/features/drawings/DrawingMenu.tsx', 'src/features/drawings/PaperKeepsakeScreen.tsx', 'src/features/done/DoneSheet.tsx']) {
  assert.match(read(screen), /const session = loaded\?\.id === sessionId \? loaded\.session : undefined/, `${screen} never shows the previous drawing for a new id`)
}
assert.match(read('src/features/done/DoneSheet.tsx'), /<Keepsake key=\{session\.sessionId\} initial=\{session\} \/>/, 'the mounted keepsake remounts for a new drawing')
const app = read('App.tsx')
assert.match(app, /const leavePractice = useCallback\(\(action: \(\) => void\) => \{\n\s+\/\/[^\n]*\n\s+endPracticePhotosRef\.current\(\)/, 'leaving the 1.x drawing ends the flow first')
assert.match(app, /const closeKeepsake = useCallback\(\(\) => \{\n\s+endPracticePhotosRef\.current\(\)/, 'Keep drawing ends the flow')
assert.match(app, /onEnd\(release\)/, 'cancelling releases the 1.x export at once')
assert.match(app, /const saved = await savePracticeSessionNow\(\)\n\s+if \(!isCurrent\(\)\) return false/, 'a delayed draft flush after Cancel is ignored')
assert.match(read('src/features/photos/PhotoSaveButton.tsx'), /onPress=\{onPress\} hold=\{hold\}/)
assert.match(read('App.tsx'), /const practicePhotoHold = practicePhotos\.holdProps/)
const wrapper = read('modules/tracebuddy-actions/src/TraceBuddyActions.ts')
assert.match(wrapper, /module\?\.isAvailable\(\) \? \{/)
assert.doesNotMatch(wrapper, /media-library|saveToLibrary/)
console.log('Hold props: tap ignored on native, hold and accessible activate open the question; app state and leaving end the flow')

// The Swift gate: one lock for state, synchronous revoke serialized with consume + performChanges, active-only dispatch.
const swift = read('modules/tracebuddy-actions/ios/TraceBuddyActionsModule.swift')
assert.equal(swift.match(/AsyncFunction\("/g)?.length, 5, 'open, decide, requestAccess, check and save')
assert.match(swift, /Function\("revoke"\) \{ \(id: String\) -> String in\n\s+let \(result, access\): \(String, Promise\?\) = self\.locked \{/, 'revoke is synchronous and takes the gate lock')
assert.doesNotMatch(swift, /AsyncFunction\("revoke"\)/)
assert.match(swift, /return \(self\.dispatched\.contains\(id\) \? "dispatched" : "unknown", nil\)/, 'revoke reports whether Photos was already called')
const finalGate = swift.slice(swift.indexOf('// Final gate'), swift.indexOf('// End final gate.'))
assert.match(finalGate, /let outcome: String\? = self\.locked \{/, 'the final gate runs under the lock')
assert.match(finalGate, /current === approval, current\.stage == \.decided,\s+let binding = Binding\(raw\), binding == current\.binding, self\.appActive else \{ return "revoked" \}/)
assert.ok(finalGate.indexOf('self.approvals.removeValue(forKey: id)\n            self.dispatched.insert(id)\n            PHPhotoLibrary.shared().performChanges') > 0,
  'consume, record dispatch and call Photos with nothing in between, inside the lock')
assert.doesNotMatch(finalGate.slice(finalGate.indexOf('self.dispatched.insert(id)'), finalGate.indexOf('return nil')), /DispatchQueue|await|\.sync/, 'no queue hop between consume and dispatch')
assert.match(swift, /guard self\.locked\(\{ self\.approvals\[id\] === approval \}\) else \{\n\s+promise\.resolve\("revoked"\)/, 'a queued staging block checks revocation before copying')
assert.match(swift, /guard let approval = self\.valid\(id, raw, in: \[\.decided\]\), self\.appActive else/, 'no prompt is started while inactive')
assert.match(swift, /approval\.stage = \.returning/, 'a grant that arrives while inactive waits for didBecomeActive')
assert.match(swift, /didBecomeActiveNotification[\s\S]{0,400}where approval\.stage == \.returning/)
assert.match(swift, /willResignActiveNotification[\s\S]{0,200}self\.appActive = false \}\n\s+self\.revokeAll\(keepAwaitingAccess: true\)/)
assert.match(swift, /didEnterBackgroundNotification[\s\S]{0,200}self\.revokeAll\(keepAwaitingAccess: false\)/)
assert.equal(swift.match(/Self\.remove\(staged\)/g)?.length, 3, 'the owned copy is deleted on every path after the copy')
assert.match(swift, /destination == "photos"/)
assert.match(swift, /action == "save-picture"/)
assert.match(read('modules/tracebuddy-actions/expo-module.config.json'), /"TraceBuddyActionsModule"/)
console.log('Swift gate: locked state, synchronous revoke serialized with consume + Photos call, active-only dispatch, prompt return ordering')

// The Android gate (#141 review): new Android binaries keep Save to Photos through the same decision, never directly.
const moduleConfig = JSON.parse(read('modules/tracebuddy-actions/expo-module.config.json')) as { platforms: string[]; android?: { modules?: string[] } }
assert.deepEqual([...moduleConfig.platforms].sort(), ['android', 'apple'], 'TraceBuddyActions registers for Android as well as Apple')
assert.deepEqual(moduleConfig.android?.modules, ['expo.modules.tracebuddyactions.TraceBuddyActionsModule'])
assert.match(wrapper, /Platform\.OS === 'ios' \|\| Platform\.OS === 'android'/, 'the adapter offers the gate on Android')
assert.match(wrapper, /requireOptionalNativeModule/, 'an older binary without the module still declines safely')
const kotlinPath = 'modules/tracebuddy-actions/android/src/main/java/expo/modules/tracebuddyactions/TraceBuddyActionsModule.kt'
let kotlin = ''
try { kotlin = read(kotlinPath) } catch { /* asserted next */ }
assert.ok(kotlin, `${kotlinPath} exists`)
assert.match(kotlin, /^package expo\.modules\.tracebuddyactions$/m)
assert.equal(kotlin.match(/AsyncFunction\("/g)?.length, 5, 'open, decide, requestAccess, check and save')
for (const name of ['open', 'decide', 'requestAccess', 'check', 'save']) assert.match(kotlin, new RegExp(`AsyncFunction\\("${name}"\\)`))
assert.match(kotlin, /Function\("revoke"\) \{ id: String ->\n\s+var access: Promise\? = null\n\s+val result = synchronized\(lock\) \{/, 'revoke is synchronous under the gate lock')
assert.match(kotlin, /else if \(dispatched\.contains\(id\)\) "dispatched" else "unknown"/)
assert.match(kotlin, /destination == "photos"/)
assert.match(kotlin, /action == "save-picture"/)
// State only under one lock; file work only on the module's own executor, never on the UI thread.
assert.match(kotlin, /private val lock = Any\(\)/)
assert.match(kotlin, /Executors\.newSingleThreadExecutor/)
assert.match(kotlin, /io\.execute \{ promise\.resolve\(publish\(/, 'save copies and publishes on the module executor')
assert.doesNotMatch(kotlin.slice(kotlin.indexOf('AsyncFunction("save")'), kotlin.indexOf('AsyncFunction("revoke")')), /runOnQueue\(Queues\.MAIN\)/, 'save does no file work on the main thread')
// The last app-controlled boundary: bytes go into a pending entry only Photos' owner can see; the approval is
// consumed under the lock and the entry is made visible right after, or deleted.
assert.match(kotlin, /put\(MediaStore\.MediaColumns\.IS_PENDING, 1\)/)
const androidGate = kotlin.slice(kotlin.indexOf('// Final gate (MediaStore)'), kotlin.indexOf('// End final gate (MediaStore)'))
assert.ok(androidGate.length > 0, 'the MediaStore final gate is marked')
assert.match(androidGate, /if \(!consume\(approval\)\) return "revoked"\n\s+if \(resolver\.update\(row, ContentValues\(\)\.apply \{ put\(MediaStore\.MediaColumns\.IS_PENDING, 0\) \}, null, null\) != 1\) return "failed"/,
  'consume, then publish, with nothing in between')
assert.match(kotlin, /finally \{\n\s+row\?\.let \{ runCatching \{ resolver\.delete\(it, null, null\) \} \}/, 'an unpublished pending entry is always deleted')
const legacyGate = kotlin.slice(kotlin.indexOf('// Final gate (legacy)'), kotlin.indexOf('// End final gate (legacy)'))
assert.match(legacyGate, /if \(!consume\(approval\)\) return "revoked"\n\s+if \(!pending\.renameTo\(target\)\) return "failed"/)
assert.match(kotlin, /finally \{\n\s+staged\?\.delete\(\)/, 'a hidden legacy staging file is always deleted')
assert.match(kotlin, /private fun consume\(approval: Approval\): Boolean = synchronized\(lock\) \{\n\s+if \(approvals\[approval\.id\] === approval && approval\.stage == Stage\.PUBLISHING && resumed\)/)
assert.match(kotlin, /if \(!stillPublishing\(approval\)\) return "revoked"/, 'checked again before any staged entry is created')
// Lifecycle: pausing keeps only the approval waiting on the permission prompt this module showed; stopping ends all.
assert.match(kotlin, /override fun onActivityPaused\(activity: Activity\) = paused\(keepAwaitingAccess = true\)/)
assert.match(kotlin, /override fun onActivityStopped\(activity: Activity\) = paused\(keepAwaitingAccess = false\)/)
assert.match(kotlin, /override fun onActivityResumed\(activity: Activity\) = becameResumed\(\)/)
assert.match(kotlin, /else -> approval\.stage = Stage\.RETURNING/, 'a grant that arrives while paused waits for the resume')
assert.match(kotlin, /approval\.stage == Stage\.PUBLISHING && resumed\)/, 'no publication while paused')
assert.match(kotlin, /accessPromise\?\.resolve\("revoked"\)|it\.resolve\("revoked"\)/, 'a revoked prompt resolves as revoked')
// Permissions: none from Android 10 (the app adds its own pictures); below it only legacy write, asked after the decision.
assert.match(kotlin, /Build\.VERSION\.SDK_INT >= Build\.VERSION_CODES\.Q \|\| hasLegacyWrite\(ctx\)\) return@AsyncFunction promise\.resolve\("granted"\)/)
assert.match(kotlin, /askForPermissions\(\{ result ->[\s\S]{0,600}\}, Manifest\.permission\.WRITE_EXTERNAL_STORAGE\)/)
assert.doesNotMatch(kotlin, /READ_MEDIA_IMAGES|READ_EXTERNAL_STORAGE|MANAGE_EXTERNAL_STORAGE|ACCESS_MEDIA_LOCATION/, 'no new read or broad access')
assert.match(kotlin, /private fun ownedSource\(/, 'only files in the app’s own storage can be published')
assert.match(kotlin, /removeLeftovers\(/, 'leftover pending entries from a crash are removed at start')
const androidManifest = read('modules/tracebuddy-actions/android/src/main/AndroidManifest.xml')
assert.equal(androidManifest.match(/uses-permission/g)?.length, 1)
assert.match(androidManifest, /android\.permission\.WRITE_EXTERNAL_STORAGE" android:maxSdkVersion="32"/, 'matches expo-media-library’s existing declaration exactly, so nothing new is merged')
assert.match(read('modules/tracebuddy-actions/android/build.gradle'), /namespace "expo\.modules\.tracebuddyactions"/)
assert.match(hook, /accessPromptBackgrounds: Platform\.OS === 'android'/, 'Android pauses the app for its permission prompt')
assert.match(read('src/features/photos/PhotoSaveSheet.tsx'), /Google Photos/, 'the decision names Android’s syncing library too')
console.log('Android gate: registered and offered, executor file work, pending-entry final gate, pause/stop revocation, legacy-only write permission')

// ---------------------------------------------------------------------------------------------------------------
// The production flow against a synthetic native double that follows TraceBuddyActionsModule.swift.

// Its native calls resolve only when the test delivers them, so each test fixes the real event order: a final block
// queued but not yet run, a Cancel in between, a prompt answer before or after the app is active again.

const { PhotoSaveFlow, createGrownUpQuestion, isPhotoSaveBusy, contentHash } = await import('../mobile/src/features/photos/photoSaveFlow.ts')
const { sessionExportRevision } = await import('../mobile/src/features/photos/exportRevision.ts')
type Flow = InstanceType<typeof PhotoSaveFlow>
type State = Flow['current']
type Native = NonNullable<ConstructorParameters<typeof PhotoSaveFlow>[0]['native']>
type Binding = Parameters<Native['open']>[0]
type Item = { itemId: string; revision: string; snapshot?: unknown }

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((yes) => { resolve = yes })
  return { promise, resolve }
}
const tick = async (times = 8) => { for (let i = 0; i < times; i += 1) await new Promise((resolve) => setImmediate(resolve)) }

type Stage = 'issued' | 'decided' | 'awaitingAccess' | 'returning' | 'publishing'
type Approval = { binding: Binding; stage: Stage; access?: (result: 'granted' | 'denied' | 'revoked') => void }

/**
 * Follows TraceBuddyActionsModule.swift (platform 'ios') and TraceBuddyActionsModule.kt (platform 'android'): state
 * under one lock (here: synchronous JS), synchronous revoke, final gate = consume + dispatch with nothing between.
 * `queuedRevoke` reproduces the earlier draft, where revoke was an AsyncFunction that ran later on the main queue.
 */
class NativeDouble {
  approvals = new Map<string, Approval>()
  dispatched = new Set<string>()
  status: 'authorized' | 'notDetermined' | 'denied' = 'authorized'
  active = true
  saved: { file: string; binding: Binding }[] = []
  copies = 0
  ownedCopies = new Set<string>()
  pending = new Set<string>()
  calls: string[] = []
  revokes: string[] = []
  prompt: ReturnType<typeof deferred<'authorized' | 'denied'>> | null = null
  /** The staging block, queued on the prepare queue / executor, not yet run. */
  holdQueue: ReturnType<typeof deferred<void>> | null = null
  /** The final block, queued on the main queue after the copy, not yet delivered. */
  holdFinal: ReturnType<typeof deferred<void>> | null = null
  holdPhotos: ReturnType<typeof deferred<boolean>> | null = null
  private count = 0
  constructor(readonly platform: 'ios' | 'android' = 'ios', readonly queuedRevoke = false) {}

  private valid(id: string, binding: Binding, stage: Stage) {
    const approval = this.approvals.get(id)
    return approval && approval.stage === stage && JSON.stringify(approval.binding) === JSON.stringify(binding) ? approval : null
  }
  private revokeAll(keepAwaiting: boolean) {
    for (const [id, approval] of this.approvals) {
      if (keepAwaiting && approval.stage === 'awaitingAccess') continue
      this.approvals.delete(id)
      approval.access?.('revoked')
    }
  }
  /** iOS willResignActive / Android onPause. */
  interrupt() { this.active = false; this.revokeAll(true) }
  /** iOS didEnterBackground / Android onStop. */
  leave() { this.active = false; this.revokeAll(false) }
  /** iOS didBecomeActive / Android onResume. */
  resume() {
    this.active = true
    for (const approval of this.approvals.values()) {
      if (approval.stage !== 'returning') continue
      approval.stage = 'decided'
      const access = approval.access
      approval.access = undefined
      access?.('granted')
    }
  }
  answerPrompt(answer: 'authorized' | 'denied') {
    const prompt = this.prompt!
    this.prompt = null
    this.status = answer
    prompt.resolve(answer)
  }

  api: Native = {
    open: async (binding) => {
      this.calls.push('open')
      if (binding.destination !== 'photos' || binding.action !== 'save-picture') return null
      this.revokeAll(false)
      this.dispatched.clear()
      const id = `approval-${++this.count}`
      this.approvals.set(id, { binding: { ...binding }, stage: 'issued' })
      return id
    },
    decide: async (id, binding) => {
      this.calls.push('decide')
      const approval = this.valid(id, binding, 'issued')
      if (!approval) return false
      approval.stage = 'decided'
      return true
    },
    requestAccess: (id, binding) => {
      this.calls.push('requestAccess')
      const approval = this.active ? this.valid(id, binding, 'decided') : null
      if (!approval) { this.approvals.delete(id); return Promise.resolve('revoked' as const) }
      if (this.status === 'authorized') return Promise.resolve('granted' as const)
      if (this.status === 'denied') { this.approvals.delete(id); return Promise.resolve('denied' as const) }
      approval.stage = 'awaitingAccess'
      const result = new Promise<'granted' | 'denied' | 'revoked'>((resolve) => { approval.access = resolve })
      this.prompt = deferred()
      void this.prompt.promise.then((answer) => {
        if (this.approvals.get(id) !== approval || approval.stage !== 'awaitingAccess') return
        if (answer !== 'authorized') { this.approvals.delete(id); approval.access?.('denied'); approval.access = undefined; return }
        if (this.active) { approval.stage = 'decided'; approval.access?.('granted'); approval.access = undefined; return }
        approval.stage = 'returning'
      })
      return result
    },
    check: async (id, binding) => {
      this.calls.push('check')
      return this.active && !!this.valid(id, binding, 'decided')
    },
    save: async (id, binding, file) => {
      this.calls.push('save')
      const approval = this.valid(id, binding, 'decided')
      if (!approval) return 'revoked'
      if (this.platform === 'android') approval.stage = 'publishing'
      const live = () => this.approvals.get(id) === approval
      if (this.holdQueue) await this.holdQueue.promise
      // The queued staging block checks revocation before any copy exists.
      if (!live()) return 'revoked'
      const copy = this.platform === 'android' ? `pending:${file}` : `owned:${file}`
      this.copies += 1
      ;(this.platform === 'android' ? this.pending : this.ownedCopies).add(copy)
      try {
        if (this.holdFinal) await this.holdFinal.promise
        // Final gate: under the lock revoke also takes. Consume and dispatch with nothing in between.
        if (!live() || !this.active) return 'revoked'
        if (this.status !== 'authorized') { this.approvals.delete(id); return 'denied' }
        this.approvals.delete(id)
        this.dispatched.add(id)
        this.saved.push({ file, binding })
        const ok = this.holdPhotos ? await this.holdPhotos.promise : true
        if (!ok) this.saved.pop()
        return ok ? 'saved' : 'failed'
      } finally {
        this.ownedCopies.delete(copy)
        this.pending.delete(copy)
      }
    },
    revoke: (id) => {
      this.calls.push('revoke')
      if (this.queuedRevoke) {
        // The earlier draft: the removal waited its turn on the main queue, after an already-queued final block.
        void (this.holdFinal?.promise ?? Promise.resolve()).then(() => setImmediate(() => this.approvals.delete(id)))
        this.revokes.push('unknown')
        return 'unknown'
      }
      const approval = this.approvals.get(id)
      let result: 'revoked' | 'dispatched' | 'unknown'
      if (approval) {
        this.approvals.delete(id)
        approval.access?.('revoked')
        result = 'revoked'
      } else result = this.dispatched.has(id) ? 'dispatched' : 'unknown'
      this.revokes.push(result)
      return result
    },
  }
}

function setup(options: { native?: boolean; item?: Item | null; platform?: 'ios' | 'android'; queuedRevoke?: boolean; beforeStart?: (isCurrent: () => boolean) => Promise<boolean> } = {}) {
  const native = new NativeDouble(options.platform ?? 'ios', options.queuedRevoke)
  const temps = new Set<string>()
  const staged: { file: string; item: Item }[] = []
  const cleaned: string[] = []
  let item: Item | null = options.item === undefined ? { itemId: 'drawing-a', revision: 'r1', snapshot: 'contents-a1' } : options.item
  let holdStage: ReturnType<typeof deferred<void>> | null = null
  let tempCount = 0
  const states: State[] = []
  const flow = new PhotoSaveFlow({
    native: options.native === false ? null : native.api,
    currentItem: () => item,
    beforeStart: options.beforeStart,
    accessPromptBackgrounds: options.platform === 'android',
    random: (() => { let seed = 7; return () => ((seed = (seed * 16807) % 2147483647) / 2147483647) })(),
    onChange: (state) => states.push(state),
    stage: async ({ item: approved, isCurrent, onEnd, handOff }) => {
      const file = `tmp-${++tempCount}.png`
      temps.add(file)
      staged.push({ file, item: approved })
      onEnd(() => cleaned.push(file))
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
  /** The decision preview of the picture on screen finished loading. */
  const previewLoads = () => flow.previewReady(flowId(), item!.revision)
  /** Hold, right answer, preview loaded: the decision is ready to tap. */
  const toDecision = async () => {
    flow.start()
    await tick()
    await answerRight()
    previewLoads()
    assert.equal(flow.current.step, 'decide')
  }
  return {
    native, flow, temps, staged, cleaned, states, answerRight, flowId, previewLoads, toDecision,
    setItem: (next: Item | null) => { item = next; flow.itemChanged(next) },
    /** Changes the picture without telling the flow, as if a screen missed it. */
    setItemSilently: (next: Item | null) => { item = next },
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

await scenario('Cancel after Photos was called: one copy, no duplicate, and the grown-up is told it may be in Photos', async () => {
  for (const platform of ['ios', 'android'] as const) {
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
  assert.equal(flow.current.step, 'stopped')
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
