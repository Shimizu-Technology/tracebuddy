import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'

import { offerPaperEntry, takePaperEntry } from '../mobile/src/features/reef/paperEntry.ts'
import * as contract from '../mobile/src/features/reef/paperReviewContract.ts'
import { PaperReviewFlow, defaultQuad, isDeliberate, paperEntryAllowed, paperHoldMs, returnsToPlay, validQuad } from '../mobile/src/features/reef/paperReviewModel.ts'
import type {
  PaperAccess, PaperCapture, PaperEnd, PaperGesture, PaperReviewPort, PaperReviewState, PaperSource, Quad,
} from '../mobile/src/features/reef/paperReviewModel.ts'
import { createHookRuntime, loadHookModule } from './paper-hook-harness.ts'

// The grown-up paper review (#128). The flow runs against an in-memory synthetic port in place of the camera and the
// native store: it keeps a synthetic "photo" per request the way TraceBuddyPaperReviewStore does, zeroes it when the
// request ends and refuses anything for a request that isn't current. Each numbered case fails without its guard.

const title = (message: string) => console.log(`✓ ${message}`)
const read = (file: string) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void }
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

const hold: PaperGesture = { kind: 'hold', heldMs: paperHoldMs }
const tap: PaperGesture = { kind: 'tap' }
const voiceOver: PaperGesture = { kind: 'accessibility' }

/** The native store, in memory. Photos are synthetic pixel buffers that `end` zeroes. */
class SyntheticPort implements PaperReviewPort {
  calls: string[] = []
  current: { id: string; source: PaperSource; photo?: Uint8Array; revision: number; quad?: string; confirmed?: number; preview?: string } | null = null
  /** Every photo ever made, to prove each was zeroed. */
  photos: Uint8Array[] = []
  ended: { id: string; reason: PaperEnd }[] = []
  private next = 0
  access: PaperAccess | Deferred<PaperAccess>[] = 'granted'
  captures: Deferred<void>[] | null = null
  confirms: Deferred<void>[] | null = null
  begins: Deferred<void>[] | null = null

  private uuid() {
    this.next += 1
    return `00000000-0000-4000-8000-${String(this.next).padStart(12, '0')}`
  }

  async begin(source: PaperSource) {
    this.calls.push('begin')
    if (this.begins) {
      const gate = deferred<void>()
      this.begins.push(gate)
      await gate.promise
    }
    if (this.current) this.end(this.current.id, 'canceled')
    this.current = { id: this.uuid(), source, revision: 0 }
    return this.current.id
  }

  end(requestId: string, reason: PaperEnd) {
    this.calls.push(`end:${reason}`)
    if (this.current?.id !== requestId) return
    this.current.photo?.fill(0)
    this.current = null
    this.ended.push({ id: requestId, reason })
  }

  async requestAccess(requestId: string) {
    this.calls.push('access')
    if (typeof this.access === 'string') return this.current?.id === requestId ? this.access : 'revoked'
    const gate = deferred<PaperAccess>()
    this.access.push(gate)
    return gate.promise
  }

  async capture(requestId: string, source: PaperSource): Promise<PaperCapture | null> {
    this.calls.push('capture')
    if (this.captures) {
      const gate = deferred<void>()
      this.captures.push(gate)
      await gate.promise
    }
    // A synthetic photo: 64 by 48 pixels of "paper" with one mark.
    const photo = new Uint8Array(64 * 48 * 4).fill(240)
    photo[1000] = 20
    this.photos.push(photo)
    const request = this.current
    if (!request || request.id !== requestId || request.source !== source || request.photo) {
      photo.fill(0)
      return null
    }
    request.photo = photo
    return { requestId, width: 64, height: 48 }
  }

  async setCrop(requestId: string, revision: number, quad: Quad) {
    this.calls.push(`crop:${revision}`)
    const request = this.current
    if (!request || request.id !== requestId || !request.photo || revision <= request.revision) return false
    request.revision = revision
    request.quad = JSON.stringify(quad)
    request.confirmed = undefined
    request.preview = undefined
    return true
  }

  /** The native views drew the current crop's page and four edges: this version is on screen. */
  showPreview() {
    const request = this.current!
    request.preview = `00000000-0000-4000-9000-${String(++this.next).padStart(12, '0')}`
    return { requestId: request.id, revision: request.revision, preview: request.preview }
  }

  async confirmCrop(requestId: string, revision: number, quad: Quad, preview: string) {
    this.calls.push(`confirm:${revision}`)
    if (this.confirms) {
      const gate = deferred<void>()
      this.confirms.push(gate)
      await gate.promise
    }
    const request = this.current
    if (!request || request.id !== requestId || request.revision !== revision || request.quad !== JSON.stringify(quad)
      || !request.preview || request.preview !== preview) return false
    request.confirmed = revision
    return true
  }

  /** No photo survives in memory except the current request's own. */
  allErasedExcept(keep: Uint8Array | undefined) {
    return this.photos.every((photo) => photo === keep || photo.every((byte) => byte === 0))
  }
}

function setup(options: { enabled?: boolean; port?: SyntheticPort | null } = {}) {
  const port = options.port === undefined ? new SyntheticPort() : options.port
  const states: PaperReviewState[] = []
  let draw = 0
  const flow = new PaperReviewFlow({
    port, enabled: options.enabled ?? true, onChange: (state) => states.push(state),
    // A fixed question so the scripts can answer it.
    random: () => { draw = (draw + 0.37) % 1; return draw },
  })
  return { flow, port: port as SyntheticPort, states }
}

function rightAnswer(flow: PaperReviewFlow) {
  const state = flow.state
  assert.equal(state.step, 'check')
  if (state.step !== 'check') throw new Error('no question')
  flow.answer(state.question.id, state.question.answer)
}

function wrongAnswer(flow: PaperReviewFlow) {
  const state = flow.state
  if (state.step !== 'check') throw new Error('no question')
  flow.answer(state.question.id, state.question.choices.find((choice) => choice !== state.question.answer)!)
}

async function toCamera(flow: PaperReviewFlow) {
  assert.ok(flow.open(hold))
  rightAnswer(flow)
  await settle()
  assert.equal(flow.state.step, 'camera')
  if (flow.state.step === 'camera') flow.cameraEvent(flow.state.requestId, 'live')
}

async function toReview(flow: PaperReviewFlow) {
  await toCamera(flow)
  flow.capture()
  await settle()
  assert.equal(flow.state.step, 'crop')
  flow.checkPage()
  assert.equal(flow.state.step, 'review')
  show(flow)
}

/** What the screen does once all five native parts report the same preview version. */
function show(flow: PaperReviewFlow) {
  const { requestId, revision, preview } = (flow as unknown as { deps: { port: SyntheticPort } }).deps.port.showPreview()
  flow.previewShown(requestId, revision, preview)
  assert.ok(flow.state.step === 'review' && flow.state.preview === preview)
}

async function toApproved(flow: PaperReviewFlow) {
  await toReview(flow)
  assert.ok(flow.confirmCrop(hold))
  await settle()
  assert.equal(flow.state.step, 'approved')
}

// 1. Flag off: nothing new can be reached, not by the model, a route, a link, a deep link or a production build.
{
  assert.equal(paperEntryAllowed({ reef: true, paper: false }), false)
  assert.equal(paperEntryAllowed({ reef: false, paper: true }), false)
  assert.equal(paperEntryAllowed({ reef: true, paper: true }), true)
  const { flow, port, states } = setup({ enabled: false })
  assert.equal(flow.open(hold), false)
  assert.equal(flow.open(voiceOver), false)
  assert.deepEqual(states, [])
  assert.deepEqual(port.calls, [], 'the native review is never asked')

  const devKit = read('mobile/src/devKit.ts')
  assert.match(devKit, /export const reefPaperEnabled = reefEnabled && process\.env\.EXPO_PUBLIC_REEF_PAPER === '1'/)
  const route = read('mobile/app/reef-paper.tsx')
  assert.match(route, /reefPaperEnabled \? <PaperReviewScreen \/> : <Redirect href="\/" \/>/, 'the address leads Home without the flag')
  const layout = read('mobile/app/_layout.tsx')
  assert.match(layout, /<Stack\.Protected guard=\{traceBuddy2Enabled && reefPaperEnabled\}>\s*<Stack\.Screen name="reef-paper"/)
  const reef = read('mobile/src/features/reef/ReefScreen.tsx')
  assert.match(reef, /\{reefPaperEnabled && !proposal && <PaperHold /, 'the reef shows the entry only with the flag')
  assert.equal((reef.match(/reef-paper/g) ?? []).length, 1, 'one way in')
  const screen = read('mobile/src/features/reef/PaperReviewScreen.tsx')
  assert.match(screen, /enabled: reefPaperEnabled/, 'the screen\'s flow is off with the flag')
  // Links never reach it: every system path goes Home.
  const { redirectSystemPath } = loadHookModule<typeof import('../mobile/app/+native-intent')>('mobile/app/+native-intent.tsx', {
    '../src/devKit': { devKitEnabled: false },
    '../src/features/paper/childModeState': { childModeState: { isActive: () => false } },
  })
  for (const path of ['/reef-paper', 'tracebuddy://reef-paper?entry=1-abc', '/reef-paper?entry=1']) assert.equal(redirectSystemPath({ path, initial: true }), '/')
  // Production and the builds made from it keep it off.
  const eas = JSON.parse(read('mobile/eas.json'))
  assert.equal(eas.build.production.env.EXPO_PUBLIC_REEF_PAPER, '0')
  for (const [name, profile] of Object.entries<{ extends?: string; env?: Record<string, string> }>(eas.build)) {
    if (name === 'production' || profile.extends === 'production') assert.notEqual(profile.env?.EXPO_PUBLIC_REEF_PAPER, '1', name)
  }
  title('flag off: the model, route, stack, reef entry, links and production builds can’t reach paper import')
}

// 2. A child tap can't approve anything: not the entry, not the question, not the crop.
{
  assert.equal(isDeliberate(tap), false)
  assert.equal(isDeliberate({ kind: 'hold', heldMs: paperHoldMs - 1 }), false)
  assert.equal(isDeliberate({ kind: 'hold', heldMs: Number.NaN }), false)
  assert.equal(isDeliberate(hold), true)
  assert.equal(isDeliberate(voiceOver), true)
  assert.equal(offerPaperEntry(tap), undefined, 'a tap on the reef hands no entry over')

  const { flow, port } = setup()
  assert.equal(flow.open(tap), false)
  assert.equal(flow.open({ kind: 'hold', heldMs: 300 }), false)
  assert.equal(flow.state.step, 'closed')
  assert.ok(flow.open(hold))
  wrongAnswer(flow)
  assert.equal(flow.state.step, 'check')
  assert.ok(flow.state.step === 'check' && flow.state.wrong, 'a wrong answer asks a new question')
  assert.ok(!port.calls.includes('begin'), 'a wrong answer opens nothing')
  // An answer to an earlier question counts for nothing, even if it was that question's right answer.
  const stale = flow.state.step === 'check' ? flow.state.question.id - 1 : 0
  flow.answer(stale, 0)
  assert.equal(flow.state.step, 'check')
  rightAnswer(flow)
  await settle()
  if (flow.state.step === 'camera') flow.cameraEvent(flow.state.requestId, 'live')
  flow.capture()
  await settle()
  flow.checkPage()
  show(flow)
  assert.equal(flow.confirmCrop(tap), false)
  assert.equal(flow.confirmCrop({ kind: 'hold', heldMs: paperHoldMs - 1 }), false)
  assert.equal(flow.state.step, 'review')
  assert.ok(!port.calls.some((call) => call.startsWith('confirm')), 'native code is never asked to confirm a tap')
  assert.equal(port.current?.confirmed, undefined)
  assert.ok(flow.confirmCrop(voiceOver), 'VoiceOver’s activate action is the accessible hold')
  await settle()
  assert.equal(flow.state.step, 'approved')
  assert.equal(flow.confirmResult(tap, 'postcard-1'), false, 'nor the final confirmation (#129)')
  title('a child tap can’t open the review, answer for a grown-up or confirm a crop')
}

// 3. Editing the crop clears both approvals; a confirmation for an earlier crop never lands.
{
  const { flow, port } = setup()
  await toApproved(flow)
  assert.ok(flow.confirmResult(hold, 'postcard-1'))
  assert.ok(flow.state.step === 'approved' && flow.state.approvals.crop === 1 && flow.state.approvals.result === 'postcard-1')
  assert.ok(flow.moveCorner(0, { x: 0.15, y: 0.12 }))
  assert.equal(flow.state.step, 'crop')
  assert.ok(flow.state.step === 'crop' && flow.state.approvals.crop === null && flow.state.approvals.result === null, 'both approvals cleared')
  await settle()
  assert.equal(port.current?.confirmed, undefined, 'native code dropped its confirmation too')
  assert.equal(port.current?.revision, 2)
  assert.equal(flow.confirmResult(hold, 'postcard-1'), false)

  // A corner move while a confirmation is on its way: the late answer is for the old crop and is dropped.
  flow.checkPage()
  show(flow)
  port.confirms = []
  assert.ok(flow.confirmCrop(hold))
  assert.equal(flow.moveCorner(1, { x: 0.85, y: 0.1 }), false, 'corners hold still while confirming')
  const pending = port.confirms[0]!
  // Back to adjusting is refused meanwhile too; the answer arrives for the crop that was shown.
  flow.adjust()
  assert.equal(flow.state.step, 'review')
  pending.resolve()
  await settle()
  assert.equal(flow.state.step, 'approved')
  // Adjusting from a fresh review and editing: a stale confirmation for revision 2 can't come back.
  assert.ok(flow.moveCorner(1, { x: 0.85, y: 0.1 }))
  flow.checkPage()
  show(flow)
  assert.ok(flow.confirmCrop(hold))
  const late = port.confirms[1]!
  assert.ok(flow.state.step === 'review' && flow.state.confirming)
  flow.cancel()
  late.resolve()
  await settle()
  assert.deepEqual(flow.state, { step: 'ended', reason: 'canceled' })

  // Corners must make a page.
  assert.ok(validQuad(defaultQuad))
  assert.equal(validQuad([defaultQuad[0], defaultQuad[3], defaultQuad[2], defaultQuad[1]]), false, 'anticlockwise')
  assert.equal(validQuad([defaultQuad[0], defaultQuad[1], { x: 0.2, y: 0.2 }, defaultQuad[3]]), false, 'dented')
  assert.equal(validQuad([{ x: 0.1, y: 0.1 }, { x: 0.2, y: 0.1 }, { x: 0.2, y: 0.2 }, { x: 0.1, y: 0.2 }]), false, 'too small to check')
  assert.equal(validQuad([defaultQuad[0], { x: 1.2, y: 0.1 }, defaultQuad[2], defaultQuad[3]]), false, 'off the photo')
  title('editing the crop clears both approvals, and a confirmation for an earlier crop is dropped')
}

// 3b. Nothing is confirmed that hasn't been seen: the hold needs the preview version native code drew in full for
//     this exact crop, and native code checks that same version.
{
  const { flow, port } = setup()
  await toCamera(flow)
  flow.capture()
  await settle()
  flow.checkPage()
  assert.ok(flow.state.step === 'review' && flow.state.preview === null)
  assert.equal(flow.confirmCrop(hold), false, 'no preview on screen yet')
  assert.ok(!port.calls.some((call) => call.startsWith('confirm')), 'native code is never asked')
  const shown = port.showPreview()
  flow.previewShown('00000000-0000-4000-8000-000000000999', shown.revision, shown.preview)
  flow.previewShown(shown.requestId, shown.revision + 1, shown.preview)
  flow.previewShown(shown.requestId, shown.revision, '')
  assert.ok(flow.state.step === 'review' && flow.state.preview === null, 'another request’s or revision’s preview doesn’t count')
  flow.previewShown(shown.requestId, shown.revision, shown.preview)
  assert.ok(flow.confirmCrop(hold))
  await settle()
  assert.equal(flow.state.step, 'approved')

  // Back to the corners: the next review starts unseen again, even with no corner moved.
  const again = setup()
  await toReview(again.flow)
  again.flow.adjust()
  again.flow.checkPage()
  assert.ok(again.flow.state.step === 'review' && again.flow.state.preview === null)
  assert.equal(again.flow.confirmCrop(hold), false)

  // Native code holds to the version: one the views didn't draw is refused.
  const stale = setup()
  await toReview(stale.flow)
  stale.port.current!.preview = '00000000-0000-4000-9000-000000000999'
  assert.ok(stale.flow.confirmCrop(hold))
  await settle()
  assert.deepEqual(stale.flow.state, { step: 'ended', reason: 'failed' }, 'a mismatched preview never approves')

  // The screen: all five parts must report one version of this request and revision; a failure that recovers counts.
  const id = '8F14E45F-CEEA-467A-9575-1A1B2C3D4E5F'
  const v1 = '11111111-1111-4111-8111-111111111111'
  const v2 = '22222222-2222-4222-8222-222222222222'
  const reportOf = (part: contract.PaperViewPart, state: contract.PaperViewState, revision = 3, preview?: string): contract.PaperViewReport =>
    ({ requestId: id, part, revision, state, ...(preview ? { preview } : {}) })
  const allShowing = contract.previewParts.map((part) => reportOf(part, 'showing', 3, v1))
  assert.equal(contract.shownPreview(allShowing, id, 3), v1)
  assert.equal(contract.shownPreview(allShowing.slice(1), id, 3), null, 'the page isn’t reported')
  assert.equal(contract.shownPreview(allShowing, id, 2), null, 'another revision')
  assert.equal(contract.shownPreview([...allShowing, reportOf('left', 'showing', 3, v2)], id, 3), null, 'mixed versions')
  assert.equal(contract.shownPreview([...allShowing, reportOf('top', 'concealed')], id, 3), null, 'a part that went away')
  const recovered = [reportOf('page', 'waiting', 0), reportOf('page', 'failed'), ...allShowing]
  assert.equal(contract.previewFailed(recovered, id, 3), false, 'failed, then showing: not failed any more')
  assert.equal(contract.shownPreview(recovered, id, 3), v1, 'and the hold wakes')
  assert.equal(contract.previewFailed([...allShowing, reportOf('page', 'failed')], id, 3), true)
  // The screen keeps the hold asleep until then and feeds the model only what shownPreview found.
  const screen = read('mobile/src/features/reef/PaperReviewScreen.tsx')
  assert.match(screen, /disabled=\{state\.confirming \|\| failed \|\| !state\.preview\}/)
  assert.match(screen, /const shown = review \? shownPreview\(reports, review\.requestId, review\.crop\.revision\) : null/)
  assert.equal((screen.match(/onReviewState=\{report\}/g) ?? []).length, 1, 'every page and edge view reports')
  title('a crop can be confirmed only for the preview version drawn in full for it')
}

// 3c. Retake while a confirmation is on its way ends the request at once; the late answer approves nothing.
{
  const { flow, port } = setup()
  await toReview(flow)
  const first = flow.requestId!
  port.confirms = []
  assert.ok(flow.confirmCrop(hold))
  const pending = port.confirms[0]!
  port.confirms = null
  flow.retake()
  assert.ok(flow.state.step === 'check' && flow.state.after === 'retake', 'Retake works while confirming')
  assert.deepEqual(port.ended.at(-1), { id: first, reason: 'canceled' })
  assert.ok(port.allErasedExcept(undefined))
  pending.resolve()
  await settle()
  assert.equal(flow.state.step, 'check', 'the late confirmation changes nothing')
  title('Retake while confirming ends the request, and the late confirmation is dropped')
}

// 3d. Finish ends the request and erases the photo, like every other way out.
{
  const { flow, port } = setup()
  await toApproved(flow)
  const id = flow.requestId!
  flow.finish()
  assert.deepEqual(flow.state, { step: 'ended', reason: 'done' })
  assert.ok(returnsToPlay(flow.state))
  assert.deepEqual(port.ended.at(-1), { id, reason: 'done' }, 'native code was told')
  assert.equal(port.current, null, 'no request left')
  assert.ok(port.allErasedExcept(undefined), 'the photo is zeroed')
  title('Finish ends the request and erases the photo')
}

// 3e. Development builds: the test page is chosen during the question, before any camera permission, and still
//     needs the grown-up's answer for that source.
{
  const { flow, port } = setup()
  port.access = 'denied'
  flow.open(hold)
  const before = flow.state
  flow.changeSource('synthetic')
  assert.ok(flow.state.step === 'check' && flow.state.source === 'synthetic' && flow.state.after === 'source')
  assert.notEqual(flow.state, before, 'a new question')
  flow.changeSource('synthetic')
  assert.ok(flow.state.step === 'check' && flow.state.source === 'synthetic')
  assert.ok(!port.calls.includes('begin'), 'nothing opens before the answer')
  wrongAnswer(flow)
  assert.ok(!port.calls.includes('begin'))
  rightAnswer(flow)
  await settle()
  assert.ok(flow.state.step === 'camera' && flow.state.source === 'synthetic', 'the test page is ready')
  assert.ok(!port.calls.includes('access'), 'with camera access denied, no permission is asked')
  flow.capture()
  await settle()
  assert.equal(flow.state.step, 'crop')
  const screen = read('mobile/src/features/reef/PaperReviewScreen.tsx')
  const check = screen.slice(screen.indexOf("case 'check': return"), screen.indexOf("case 'opening':"))
  assert.match(check, /paperSyntheticAllowed && \(/, 'the question offers the test page in development builds')
  title('the development test page is chosen before any camera permission and still needs the answer')
}

// 3f. VoiceOver: the ordinary double-tap reaches the hold as the accessible activation, as does the actions rotor.
{
  const runtime = createHookRuntime()
  const jsx = (type: unknown, props: Record<string, unknown>) => ({ type, props })
  const { PaperHold } = loadHookModule<typeof import('../mobile/src/features/reef/PaperHold')>('mobile/src/features/reef/PaperHold.tsx', {
    react: runtime.React, 'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'Fragment' },
    'react-native': { Pressable: 'Pressable', View: 'View', StyleSheet: { create: <T>(value: T) => value } },
    'react-native-reanimated': {
      __esModule: true, default: { View: 'AnimatedView' }, cancelAnimation: () => undefined, withTiming: (value: number) => value,
      useSharedValue: () => ({ get: () => 0, set: () => undefined }), useAnimatedStyle: () => ({}),
      Easing: { linear: 'linear' }, ReduceMotion: { Never: 'never' },
    },
    '../../ui/Icon': { Icon: 'Icon' }, '../../ui/Text': { Text: 'Text' },
    '../../ui/theme': { theme: { target: {}, space: {}, radius: {}, colors: {}, pastels: {}, fontFamily: {}, opacity: {} } },
    '../../ui/useReduceMotion': { useReduceMotion: () => false },
    './paperReviewModel': { paperHoldMs },
  })
  const gestures: PaperGesture[] = []
  const button = runtime.render(PaperHold, { label: 'Use this page', glyph: 'Check' as never, onGesture: (gesture: PaperGesture) => gestures.push(gesture) }) as unknown as
    { props: Record<string, (event?: unknown) => void> & { accessibilityHint: string } }
  button.props.onAccessibilityTap()
  button.props.onAccessibilityAction({ nativeEvent: { actionName: 'activate' } })
  button.props.onPress()
  assert.deepEqual(gestures, [voiceOver, voiceOver, tap], 'double-tap and the rotor are accessible activations; a plain tap is a tap')
  assert.match(button.props.accessibilityHint, /VoiceOver, double-tap/)
  const disabled = runtime.render(PaperHold, { label: 'Use this page', glyph: 'Check' as never, disabled: true, onGesture: (gesture: PaperGesture) => gestures.push(gesture) }) as unknown as
    { props: Record<string, () => void> }
  disabled.props.onAccessibilityTap()
  assert.equal(gestures.length, 3, 'nothing while disabled')
  title('VoiceOver’s double-tap and actions rotor reach the hold as the accessible activation')
}

// 4. Retake, an interruption, backgrounding or a source change ends the request, erases the photo and needs a fresh check.
{
  const { flow, port } = setup()
  await toReview(flow)
  const first = flow.requestId!
  const question = flow.state
  flow.retake()
  assert.equal(flow.state.step, 'check')
  assert.ok(flow.state.step === 'check' && flow.state.after === 'retake')
  assert.equal(flow.requestId, null)
  assert.deepEqual(port.ended.at(-1), { id: first, reason: 'canceled' })
  assert.ok(port.allErasedExcept(undefined), 'the discarded photo is zeroed')
  flow.capture()
  assert.ok(!port.calls.slice(-1)[0]!.startsWith('capture'), 'no photo without a new answer')
  assert.notEqual(question, flow.state)
  rightAnswer(flow)
  await settle()
  assert.notEqual(flow.requestId, first, 'a new request')

  // A real interruption (Control Center, a call) and backgrounding end it; only the question survives inactivity.
  for (const [event, reason] of [['inactive', 'interrupted'], ['background', 'background']] as const) {
    for (const reach of [toCamera, toReview, toApproved]) {
      const run = setup()
      await reach(run.flow)
      run.flow.appState(event)
      assert.deepEqual(run.flow.state, { step: 'ended', reason }, `${event} during ${reach.name}`)
      assert.equal(run.port.current, null)
      assert.ok(run.port.allErasedExcept(undefined))
      assert.equal(returnsToPlay(run.flow.state), false, 'it says the photo was cleared')
      assert.equal(run.flow.open(tap), false, 'and starting again needs a hold')
      assert.ok(run.flow.open(hold))
      assert.equal(run.flow.state.step, 'check', 'and a fresh question')
    }
  }
  {
    const run = setup()
    run.flow.open(hold)
    run.flow.appState('inactive')
    assert.equal(run.flow.state.step, 'check', 'nothing is approved yet, so a moment away keeps the question')
    run.flow.appState('background')
    assert.deepEqual(run.flow.state, { step: 'ended', reason: 'background' })
  }
  // Native code ending the request by itself (it heard the resign first).
  {
    const run = setup()
    await toReview(run.flow)
    run.flow.nativeEnded('00000000-0000-4000-8000-000000000999', 'interrupted')
    assert.equal(run.flow.state.step, 'review', 'another request’s end changes nothing')
    run.flow.nativeEnded(run.flow.requestId!, 'interrupted')
    assert.deepEqual(run.flow.state, { step: 'ended', reason: 'interrupted' })
  }
  // A source change (the development test page) is a new request with a new question.
  {
    const run = setup()
    await toCamera(run.flow)
    const camera = run.flow.requestId
    run.flow.changeSource('synthetic')
    assert.ok(run.flow.state.step === 'check' && run.flow.state.source === 'synthetic' && run.flow.state.after === 'source')
    assert.deepEqual(run.port.ended.at(-1), { id: camera, reason: 'source' })
    rightAnswer(run.flow)
    await settle()
    run.flow.capture()
    await settle()
    assert.equal(run.flow.state.step, 'crop', 'the synthetic page goes through the same review')
    run.flow.changeSource('camera')
    assert.equal(run.flow.state.step, 'check')
    assert.ok(run.port.allErasedExcept(undefined))
  }
  title('retake, interruption, backgrounding and a source change end the request, erase the photo and ask again')
}

// 5. No late result commits: a photo, a request or a confirmation that arrives after the flow moved on does nothing.
{
  // A photo that finishes after Cancel is refused natively and ignored here.
  const run = setup()
  await toCamera(run.flow)
  run.port.captures = []
  run.flow.capture()
  run.flow.cancel()
  run.port.captures[0]!.resolve()
  await settle()
  assert.deepEqual(run.flow.state, { step: 'ended', reason: 'canceled' })
  assert.ok(run.port.allErasedExcept(undefined), 'the late photo was zeroed, never kept')

  // A photo after a retake belongs to the old request: the new one stays without a photo.
  const retake = setup()
  await toCamera(retake.flow)
  retake.port.captures = []
  retake.flow.capture()
  retake.flow.retake()
  rightAnswer(retake.flow)
  await settle()
  retake.flow.cameraEvent(retake.flow.requestId!, 'live')
  retake.port.captures[0]!.resolve()
  await settle()
  assert.ok(retake.flow.state.step === 'camera' && !retake.flow.state.capturing, 'the new request is still at the camera')
  assert.equal(retake.port.current?.photo, undefined)

  // A request that opens after Cancel is ended at once.
  const opening = setup()
  opening.port.begins = []
  opening.flow.open(hold)
  rightAnswer(opening.flow)
  opening.flow.cancel()
  opening.port.begins[0]!.resolve()
  await settle()
  assert.equal(opening.port.current, null, 'the orphan request was ended')
  assert.deepEqual(opening.flow.state, { step: 'ended', reason: 'canceled' })

  // A still from a preview that stopped and started again is late, even for the same request.
  const restarted = setup()
  await toCamera(restarted.flow)
  restarted.port.captures = []
  restarted.flow.capture()
  restarted.flow.cameraEvent(restarted.flow.requestId!, 'failed')
  restarted.flow.retryCamera()
  restarted.flow.cameraEvent(restarted.flow.requestId!, 'live')
  restarted.port.captures[0]!.resolve()
  await settle()
  assert.ok(restarted.flow.state.step === 'camera' && !restarted.flow.state.capturing, 'the late still never reaches the corners')

  // A confirmation from an earlier request can't decide the next one's review.
  const again = setup()
  await toReview(again.flow)
  again.port.confirms = []
  assert.ok(again.flow.confirmCrop(hold))
  const stale = again.port.confirms[0]!
  again.flow.cancel()
  again.port.confirms = null
  await toReview(again.flow)
  const before = again.flow.state
  stale.resolve()
  await settle()
  assert.equal(again.flow.state, before, 'the new review is untouched')

  // Camera events for another request change nothing.
  const events = setup()
  await toCamera(events.flow)
  events.flow.cameraEvent('00000000-0000-4000-8000-000000000999', 'denied')
  assert.equal(events.flow.state.step, 'camera')
  title('a late photo, request or confirmation never commits')
}

// 6. A permission prompt can finish only its own request, and only its own one interruption.
{
  const { flow, port } = setup()
  port.access = []
  flow.open(hold)
  rightAnswer(flow)
  await settle()
  assert.equal(flow.state.step, 'permission')
  const first = flow.requestId!
  // The prompt makes the app inactive once: kept.
  flow.appState('inactive')
  assert.ok(flow.state.step === 'permission' && flow.state.away === 'away')
  flow.appState('active')
  // A retake meanwhile starts a second request with its own prompt.
  flow.retake()
  rightAnswer(flow)
  await settle()
  const second = flow.requestId!
  assert.notEqual(first, second)
  port.access[0]!.resolve('granted')
  await settle()
  assert.equal(flow.state.step, 'permission', 'the first prompt’s answer doesn’t finish the second request')
  assert.equal(flow.requestId, second)
  port.access[1]!.resolve('granted')
  await settle()
  assert.equal(flow.state.step, 'camera')

  // After coming back from the prompt, another interruption ends it.
  const twice = setup()
  twice.port.access = []
  twice.flow.open(hold)
  rightAnswer(twice.flow)
  await settle()
  twice.flow.appState('inactive')
  twice.flow.appState('active')
  twice.flow.appState('inactive')
  assert.deepEqual(twice.flow.state, { step: 'ended', reason: 'interrupted' })
  twice.port.access[0]!.resolve('granted')
  await settle()
  assert.deepEqual(twice.flow.state, { step: 'ended', reason: 'interrupted' }, 'its late answer opens nothing')

  // Backgrounding during the prompt ends it.
  const away = setup()
  away.port.access = []
  away.flow.open(hold)
  rightAnswer(away.flow)
  await settle()
  away.flow.appState('background')
  assert.deepEqual(away.flow.state, { step: 'ended', reason: 'background' })
  title('a permission prompt finishes only its own request, through one interruption')
}

// 7. Cancel or deny permission: back to screen play unchanged.
{
  for (const end of ['cancel at the question', 'cancel at the camera', 'cancel at review', 'deny', 'deny in Settings']) {
    const { flow, port } = setup()
    if (end === 'cancel at the question') {
      flow.open(hold)
      flow.cancel()
    } else if (end === 'cancel at the camera') {
      await toCamera(flow)
      flow.cancel()
    } else if (end === 'cancel at review') {
      await toReview(flow)
      flow.cancel()
    } else if (end === 'deny') {
      port.access = 'denied'
      flow.open(hold)
      rightAnswer(flow)
      await settle()
    } else {
      await toCamera(flow)
      flow.cameraEvent(flow.requestId!, 'denied')
    }
    assert.ok(returnsToPlay(flow.state), end)
    assert.equal(port.current, null, `${end}: no request left`)
    assert.ok(port.allErasedExcept(undefined), `${end}: no photo left`)
  }
  // The review writes nothing: the flow, its port and its screen don't reach the library, the reef or Photos.
  const writers = /data\/(reefScene|nativeStorage|drawingLibrary|previousWork|drawingImageFiles|paperKeepsake|drawingPhotos)|expo-file-system|expo-media-library|tracebuddy-actions/
  for (const file of ['paperReviewModel.ts', 'paperReviewNative.ts', 'paperReviewContract.ts', 'paperEntry.ts', 'PaperReviewScreen.tsx', 'PaperHold.tsx']) {
    assert.doesNotMatch(read(`mobile/src/features/reef/${file}`), writers, file)
  }
  // Disposing (the screen went away) ends quietly.
  const { flow, port, states } = setup()
  await toReview(flow)
  const seen = states.length
  flow.dispose()
  assert.equal(port.current, null)
  assert.equal(states.length, seen)
  assert.equal(flow.open(hold), false, 'a disposed flow never revives')
  // The entry from the reef is used once: back and reopen show the screen's own hold, never the old entry.
  const entry = offerPaperEntry(hold)!
  assert.deepEqual(takePaperEntry(entry), hold)
  assert.equal(takePaperEntry(entry), undefined)
  assert.equal(takePaperEntry(undefined), undefined)
  title('cancel or deny returns to screen play with nothing kept, and nothing revives')
}

// 8. The bridge: only IDs, geometry, states and answers. Never bytes, a path or URL, or a data URI.
{
  const id = '8F14E45F-CEEA-467A-9575-1A1B2C3D4E5F'
  assert.equal(contract.readRequestId(id), id)
  for (const bad of ['file:///var/mobile/a.jpg', 'data:image/jpeg;base64,/9j/4AAQ', 'ph://ABC', '8f14e45f-ceea-467a-9575-1a1b2c3d4e5f', '', 42, null]) {
    assert.equal(contract.readRequestId(bad), null, String(bad))
  }
  assert.deepEqual(contract.readCapture({ requestId: id, width: 3024, height: 4032 }), { requestId: id, width: 3024, height: 4032 })
  assert.equal(contract.readCapture({ requestId: id, width: 3024, height: 4032, uri: 'file:///tmp/a.jpg' }), null, 'a URI beside the size')
  assert.equal(contract.readCapture({ requestId: id, width: 3024, height: 4032, base64: 'AAAA' }), null, 'bytes beside the size')
  assert.equal(contract.readCapture({ requestId: 'data:image/png;base64,AAAA', width: 1, height: 1 }), null)
  assert.equal(contract.readCapture({ requestId: id, width: 1.5, height: 1 }), null)
  assert.equal(contract.readCapture('file:///tmp/a.jpg'), null)
  assert.equal(contract.readAccess('granted'), 'granted')
  assert.equal(contract.readAccess({ status: 'granted' }), 'revoked')
  assert.equal(contract.readAnswer('true'), false)
  assert.deepEqual(contract.readEnded({ requestId: id, reason: 'background' }), { requestId: id, reason: 'background' })
  assert.equal(contract.readEnded({ requestId: id, reason: 'replaced' }), null, 'a replaced request is JavaScript’s own doing')
  assert.equal(contract.readImageFrame({ requestId: id, x: 0, y: 1, width: 2, height: 3, image: 'data:,' }), null)
  const preview = '11111111-1111-4111-8111-111111111111'
  assert.deepEqual(contract.readViewState({ requestId: id, part: 'top', revision: 2, state: 'showing', preview }),
    { requestId: id, part: 'top', revision: 2, state: 'showing', preview })
  assert.deepEqual(contract.readViewState({ requestId: id, part: 'frame', revision: 0, state: 'showing' }), { requestId: id, part: 'frame', revision: 0, state: 'showing' })
  assert.equal(contract.readViewState({ requestId: id, part: 'page', revision: 2, state: 'showing' }), null, 'a shown page names its preview')
  assert.equal(contract.readViewState({ requestId: id, part: 'page', revision: 2, state: 'failed', preview }), null, 'only a shown part has one')
  assert.equal(contract.readViewState({ requestId: id, part: 'page', revision: 2, state: 'showing', preview: 'file:///a.png' }), null)
  assert.equal(contract.readViewState({ requestId: id, part: 'page', revision: 2, state: 'file:///a' }), null)
  assert.equal(contract.readViewState({ requestId: id, part: 'page', revision: 1.5, state: 'waiting' }), null)

  // Every port answer passes a reader; the native types say `unknown` so nothing can skip one.
  const port = read('mobile/src/features/reef/paperReviewNative.ts')
  for (const call of ['native.begin', 'native.requestAccess', 'native.loadSynthetic', 'native.setCrop', 'native.confirmCrop']) {
    assert.match(port, new RegExp(`settle\\([^\\n]*${call.replace('.', '\\.')}\\(`), call)
  }
  assert.match(port, /cameraShot\(requestId\), readCapture/)
  const types = read('mobile/modules/tracebuddy-ar/src/TraceBuddyPaperReview.ts')
  assert.doesNotMatch(types, /Promise<(string|boolean|\{)/, 'native answers are typed unknown')
  assert.match(read('mobile/modules/tracebuddy-ar/src/TraceBuddyCamera.types.ts'), /capturePaper\?\(requestId: string\): Promise<unknown>/)
  // No image component, URI or cache anywhere on the JavaScript side of the review.
  for (const file of ['PaperReviewScreen.tsx', 'paperReviewNative.ts', 'paperReviewModel.ts']) {
    assert.doesNotMatch(read(`mobile/src/features/reef/${file}`), /\bImage\b|expo-image|\buri\b|base64|data:/, file)
  }

  // The Swift side: the paper files never write a file, use a cache, the photo library or an image view, and every
  // payload is built by TraceBuddyPaperBridge (tests/PaperReviewChecks.swift checks those payloads natively).
  const ios = 'mobile/modules/tracebuddy-ar/ios/'
  const paperFiles = readdirSync(new URL(`../${ios}`, import.meta.url)).filter((name) => /^TraceBuddyPaper.*\.swift$/.test(name))
  assert.deepEqual(paperFiles.sort(), ['TraceBuddyPaperPixels.swift', 'TraceBuddyPaperRequestLedger.swift', 'TraceBuddyPaperReviewModule.swift',
    'TraceBuddyPaperReviewStore.swift', 'TraceBuddyPaperReviewView.swift'])
  const forbidden = /FileManager|\.write\(to|writeToFile|absoluteString|base64EncodedString|URLCache|NSCache|UIImageView|UIImageWriteToSavedPhotosAlbum|PHPhotoLibrary|PHAsset|UIPasteboard|temporaryDirectory|cachesDirectory|CGImageDestination|jpegData|pngData|NSURL|URL\(/
  for (const name of paperFiles) assert.doesNotMatch(read(ios + name), forbidden, name)
  const module = read(`${ios}TraceBuddyPaperReviewModule.swift`)
  assert.equal((module.match(/sendEvent\(/g) ?? []).length, 1)
  assert.match(module, /sendEvent\("onPaperReviewEnded", TraceBuddyPaperBridge\.ended\(/)
  assert.match(module, /TraceBuddyPaperBridge\.capture\(id: id/)
  const view = read(`${ios}TraceBuddyPaperReviewView.swift`)
  assert.match(view, /onReviewState\(TraceBuddyPaperBridge\.viewState\(/)
  assert.match(view, /onImageFrame\(TraceBuddyPaperBridge\.imageFrame\(/)
  assert.equal((view.match(/on(ReviewState|ImageFrame)\(/g) ?? []).length, 2)
  // The still: uncompressed, copied into an owned bitmap and zeroed, never encoded or handed to Snap's file writer.
  const coordinator = read(`${ios}TraceBuddyCameraCoordinator.swift`)
  const captureFrame = coordinator.slice(coordinator.indexOf('func captureFrame('), coordinator.indexOf('static func discard('))
  assert.match(captureFrame, /AVCapturePhotoSettings\(format: \[kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA\]\)/)
  assert.match(captureFrame, /availablePhotoPixelFormatTypes\.contains\(kCVPixelFormatType_32BGRA\) else \{\s*return completion\(\.failure\(\.failed\)\)/,
    'no uncompressed format: refuse rather than use a codec')
  assert.match(captureFrame, /TraceBuddyPaperPhotoCapture \{/)
  assert.match(captureFrame, /guard revision == self\.runs\.stillRevision, self\.liveGeneration == generation else \{\s*pixels\.wipe\(\)/, 'a stale still is zeroed')
  assert.doesNotMatch(captureFrame, /Self\.write|shotDirectory|\buri\b|fileDataRepresentation|AVVideoCodecKey|decode/)
  const delegate = coordinator.slice(coordinator.indexOf('private final class TraceBuddyPaperPhotoCapture'))
  assert.match(delegate, /TraceBuddyPaperPixels\.take\(buffer/, 'the camera buffer goes through take, which zeroes it')
  assert.match(delegate, /if error == nil, pixels == nil \{\s*pixels = taken\s*\} else \{\s*taken\?\.wipe\(\)/, 'a failed or extra still is zeroed')
  assert.match(delegate, /if error != nil \{\s*result\?\.wipe\(\)/, 'a failed capture zeroes what it took')
  assert.doesNotMatch(delegate, /fileDataRepresentation|cgImageRepresentation|previewPixelBuffer/)
  // The crop is our own interior-only resampler: Core Image would sample across the crop edge (Codex review 1).
  const ownPixels = read(`${ios}TraceBuddyPaperPixels.swift`)
  assert.doesNotMatch(ownPixels, /CoreImage|CIFilter|CIImage|CIContext|CGImageSource|kCGImageSource/)
  assert.match(ownPixels, /CVPixelBufferGetBaseAddress\(buffer\) \{ memset\(base, 0, CVPixelBufferGetDataSize\(buffer\)\) \}/, 'take zeroes the camera buffer on every path')
  // Every exit wipes through the vault (tests/PaperReviewChecks.swift exercises each one with real bitmaps).
  const vaultStore = read(`${ios}TraceBuddyPaperReviewStore.swift`)
  assert.match(vaultStore, /private var vault = TraceBuddyPaperVault<TraceBuddyPaperPixels>/)
  assert.doesNotMatch(vaultStore, /ledger\./, 'the store never goes around the vault')
  assert.match(read('package.json'), /npm run check:paper-native/)
  const cameraView = read(`${ios}TraceBuddyCameraView.swift`)
  const capturePaper = cameraView.slice(cameraView.indexOf('func capturePaper('), cameraView.indexOf('// MARK: State'))
  assert.match(capturePaper, /promise\.resolve\(TraceBuddyPaperBridge\.capture\(id: requestId/)
  assert.doesNotMatch(capturePaper, /\buri\b/)
  // The synthetic page exists only in development builds.
  const pixels = read(`${ios}TraceBuddyPaperPixels.swift`)
  assert.match(pixels, /#if DEBUG\s+\/\/\/[^\n]*\n[^\n]*\n\s*static func synthetic\(\)/)
  const store = read(`${ios}TraceBuddyPaperReviewStore.swift`)
  assert.match(store, /nonisolated static var syntheticAllowed: Bool \{\s*#if DEBUG\s*return true\s*#else\s*return false/)
  title('the bridge carries only request IDs, geometry, states and answers')
}

console.log('✓ reef paper review checks passed')
