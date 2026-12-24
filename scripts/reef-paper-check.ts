import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'

import { offerPaperEntry, takePaperEntry } from '../mobile/src/features/reef/paperEntry.ts'
import * as postcardRecord from '../mobile/src/data/reefPostcardRecord.ts'
import { keptReef, postcardsLocked, slotPostcard } from '../mobile/src/data/reefSceneRecord.ts'
import * as contract from '../mobile/src/features/reef/paperReviewContract.ts'
import { PaperReviewFlow, defaultQuad, isDeliberate, paperEntryAllowed, paperHoldMs, returnsToPlay, validQuad } from '../mobile/src/features/reef/paperReviewModel.ts'
import type {
  PaperAccess, PaperCapture, PaperEnd, PaperGesture, PaperReviewPort, PaperReviewState, PaperSource, Quad,
} from '../mobile/src/features/reef/paperReviewModel.ts'
import ts from 'typescript'

import { createHookRuntime, loadHookModule } from './paper-hook-harness.ts'
import { effectiveEnv, platforms, readBuilds } from './eas-profiles.ts'

// The grown-up paper review (#128). The flow runs against an in-memory synthetic port in place of the camera and the
// native store: it keeps a synthetic "photo" per request the way TraceBuddyPaperReviewStore does, zeroes it when the
// request ends and refuses anything for a request that isn't current. Each numbered case fails without its guard.

const title = (message: string) => console.log(`✓ ${message}`)
const read = (file: string) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

/** A plain .ts module (no JSX, so `<T>` stays a type) with its imports answered from `modules`. */
function loadPlainModule<T>(file: string, modules: Record<string, unknown>) {
  const { outputText } = ts.transpileModule(read(file), { fileName: file, compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } })
  const module = { exports: {} as T }
  const require = (name: string) => {
    if (!(name in modules)) throw new Error(`${file} imports ${name}, which the check doesn't provide`)
    return modules[name]
  }
  new Function('require', 'module', 'exports', outputText)(require, module, module.exports)
  return module.exports
}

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

  /** The native views drew the current crop's page and four edges from this version. */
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

/** The five native parts each report showing the same preview version, as the screen hands their reports on. */
function show(flow: PaperReviewFlow) {
  const { requestId, revision, preview } = (flow as unknown as { deps: { port: SyntheticPort } }).deps.port.showPreview()
  for (const part of contract.previewParts) flow.previewReport({ requestId, part, revision, state: 'showing', preview })
  assert.ok(flow.state.step === 'review' && flow.state.preview === preview)
  return preview
}

/** The grown-up's hold on "Use this page", begun while the current preview was drawn (its session). */
function holdOn(flow: PaperReviewFlow): PaperGesture {
  const state = flow.state
  return { kind: 'hold', heldMs: paperHoldMs, ...((state.step === 'review' || state.step === 'approved') ? { session: state.armed } : {}) }
}

/** The question on screen (review's recheck or the check step), answered right or wrong. */
function answerRecheck(flow: PaperReviewFlow, right: boolean) {
  const state = flow.state
  if ((state.step !== 'review' && state.step !== 'approved') || !state.recheck) throw new Error('no recheck question')
  const { question } = state.recheck
  flow.answerRecheck(question.id, right ? question.answer : question.choices.find((choice) => choice !== question.answer)!)
}

async function toApproved(flow: PaperReviewFlow) {
  await toReview(flow)
  assert.ok(flow.confirmCrop(holdOn(flow)))
  await settle()
  assert.equal(flow.state.step, 'approved')
}

function showPostcard(flow: PaperReviewFlow, preview?: string) {
  const state = flow.state
  assert.equal(state.step, 'approved')
  if (state.step !== 'approved') return
  flow.previewReport({ requestId: state.requestId, revision: state.crop.revision,
    part: 'postcard', state: 'showing', preview: preview ?? state.cropPreview })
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
  assert.match(route, /reefPaperEnabled \? <SafeAreaProvider><PaperReviewScreen \/><\/SafeAreaProvider> : <Redirect href="\/" \/>/, 'the address leads Home without the flag')
  const layout = read('mobile/app/_layout.tsx')
  assert.match(layout, /<Stack\.Protected guard=\{traceBuddy2Enabled && reefPaperEnabled\}>\s*<Stack\.Screen name="reef-paper"/)
  const reef = read('mobile/src/features/reef/ReefScreen.tsx')
  assert.match(reef, /\{reefPaperEnabled && <PaperHold /, 'the reef shows the entry only with the flag')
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
  const builds = readBuilds()
  assert.equal(builds.production.env?.EXPO_PUBLIC_REEF_PAPER, '0')
  // Every build profile, made from production or standing alone, however deep or per platform, keeps it off. The one
  // exception is the private family-test build (TestFlight internal testers only, never submitted for review), which
  // turns it on for a supervised grown-up check with test sheets. The EAS build hook (mobile/scripts/eas-flag-guard.mjs)
  // repeats this on the build worker, after hosted EAS variables are applied (#258).
  for (const name of Object.keys(builds)) {
    if (name === 'family-test') continue
    for (const platform of platforms) assert.notEqual(effectiveEnv(builds, name, platform).EXPO_PUBLIC_REEF_PAPER, '1', `${name} (${platform})`)
  }
  for (const platform of platforms) assert.equal(effectiveEnv(builds, 'family-test', platform).EXPO_PUBLIC_REEF_PAPER, '1', `family-test (${platform}) turns paper photos on`)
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
  assert.equal(flow.confirmCrop({ ...holdOn(flow), heldMs: paperHoldMs - 1 }), false)
  assert.equal(flow.state.step, 'review')
  assert.ok(!port.calls.some((call) => call.startsWith('confirm')), 'native code is never asked to confirm a tap')
  assert.equal(port.current?.confirmed, undefined)
  // One accessible activation (VoiceOver's double-tap) never approves: it only asks the grown-up question again.
  assert.ok(flow.confirmCrop(voiceOver))
  await settle()
  assert.ok(flow.state.step === 'review' && flow.state.recheck !== null, 'the grown-up question, not an approval')
  assert.equal(flow.confirmCrop(voiceOver), false, 'nor does a second one')
  assert.ok(!port.calls.some((call) => call.startsWith('confirm')), 'native code is never asked')
  assert.equal(port.current?.confirmed, undefined)
  answerRecheck(flow, true)
  await settle()
  assert.equal(flow.state.step, 'approved', 'the right answer confirms')
  assert.equal(flow.confirmResult(tap), false, 'nor the final confirmation (#129)')
  assert.equal(flow.confirmResult(voiceOver), false, 'crop confirmation alone cannot approve a postcard')
  title('a child tap can’t open the review, answer for a grown-up or confirm a crop')
}

// 3. Editing the crop clears both approvals; a confirmation for an earlier crop never lands.
{
  const { flow, port } = setup()
  await toApproved(flow)
  flow.chooseDestination(async () => true)
  showPostcard(flow)
  const beforeMove = holdOn(flow)
  assert.ok(flow.confirmResult(voiceOver))
  assert.equal(flow.state.step === 'approved' && flow.state.approvals.result, null)
  assert.ok(flow.moveCorner(0, { x: 0.15, y: 0.12 }))
  assert.equal(flow.state.step, 'crop')
  assert.ok(flow.state.step === 'crop' && flow.state.approvals.crop === null && flow.state.approvals.result === null, 'both approvals cleared')
  await settle()
  assert.equal(port.current?.confirmed, undefined, 'native code dropped its confirmation too')
  assert.equal(port.current?.revision, 2)
  assert.equal(flow.confirmResult(beforeMove), false)

  // A corner move while a confirmation is on its way: the late answer is for the old crop and is dropped.
  flow.checkPage()
  show(flow)
  port.confirms = []
  assert.ok(flow.confirmCrop(holdOn(flow)))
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
  assert.ok(flow.confirmCrop(holdOn(flow)))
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

// 3b. Nothing is confirmed that hasn't been drawn: the hold needs the preview version that native code drew in the
//     page and all four edges for this exact crop, and native code checks that same version.
{
  const { flow, port } = setup()
  await toCamera(flow)
  flow.capture()
  await settle()
  flow.checkPage()
  assert.ok(flow.state.step === 'review' && flow.state.preview === null)
  assert.equal(flow.confirmCrop(holdOn(flow)), false, 'no preview drawn yet')
  assert.ok(!port.calls.some((call) => call.startsWith('confirm')), 'native code is never asked')
  const shown = port.showPreview()
  const send = (part: contract.PaperViewPart, state: contract.PaperViewState, extra: Partial<contract.PaperViewReport> = {}) =>
    flow.previewReport({ requestId: shown.requestId, part, revision: shown.revision, state, ...(state === 'showing' ? { preview: shown.preview } : {}), ...extra })
  for (const part of contract.previewParts) send(part, 'showing', { requestId: '00000000-0000-4000-8000-000000000999' })
  for (const part of contract.previewParts) send(part, 'showing', { revision: shown.revision + 1 })
  assert.ok(flow.state.step === 'review' && flow.state.preview === null, 'another request’s or revision’s preview doesn’t count')
  for (const part of ['page', 'top', 'right', 'bottom'] as const) send(part, 'showing')
  assert.ok(flow.state.step === 'review' && flow.state.preview === null, 'four of five parts')
  send('left', 'showing', { preview: '22222222-2222-4222-8222-222222222222' })
  assert.ok(flow.state.step === 'review' && flow.state.preview === null, 'mixed versions')
  send('left', 'showing')
  assert.ok(flow.state.step === 'review' && flow.state.preview === shown.preview, 'all five agree: the hold wakes')
  send('left', 'concealed', { revision: shown.revision + 1 })
  send('top', 'missing', { requestId: '00000000-0000-4000-8000-000000000999' })
  assert.ok(flow.state.step === 'review' && flow.state.preview === shown.preview, 'a report for another revision or request changes nothing')
  // An edge that stops showing puts the hold back to sleep until all five agree again (Codex review 2, P2 4).
  for (const lost of ['concealed', 'missing', 'waiting', 'failed'] as const) {
    send('left', lost)
    assert.ok(flow.state.step === 'review' && flow.state.preview === null, `left edge ${lost}: asleep`)
    assert.equal(flow.confirmCrop(holdOn(flow)), false, `left edge ${lost}: nothing to confirm`)
    send('left', 'showing')
    assert.ok(flow.state.step === 'review' && flow.state.preview === shown.preview, `left edge back after ${lost}: awake`)
  }
  send('page', 'failed')
  assert.ok(flow.state.step === 'review' && flow.state.failed && flow.state.preview === null, 'a page that failed says so')
  send('page', 'showing')
  assert.ok(flow.state.step === 'review' && !flow.state.failed && flow.state.preview === shown.preview, 'failed, then showing: awake')
  assert.ok(flow.confirmCrop(holdOn(flow)))
  await settle()
  assert.equal(flow.state.step, 'approved')

  // Back to the corners: the next review starts unseen again, even with no corner moved and the same native preview.
  const again = setup()
  await toReview(again.flow)
  again.flow.adjust()
  again.flow.checkPage()
  assert.ok(again.flow.state.step === 'review' && again.flow.state.preview === null && again.flow.state.reports.length === 0)
  assert.equal(again.flow.confirmCrop(holdOn(again.flow)), false, 'reopened: asleep until the new views report')
  show(again.flow)
  assert.ok(again.flow.confirmCrop(holdOn(again.flow)), 'awake once they have')

  // Native code holds to the version: one the views didn't draw is refused.
  const stale = setup()
  await toReview(stale.flow)
  stale.port.current!.preview = '00000000-0000-4000-9000-000000000999'
  assert.ok(stale.flow.confirmCrop(holdOn(stale.flow)))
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
  title('a crop can be confirmed only while the page and all four edges draw one preview version of it')
}

// 3c. Retake while a confirmation is on its way ends the request at once; the late answer approves nothing.
{
  const { flow, port } = setup()
  await toReview(flow)
  const first = flow.requestId!
  port.confirms = []
  assert.ok(flow.confirmCrop(holdOn(flow)))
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

// 3d. Keeping the approved postcard ends the request and erases the original, like every other way out.
{
  const { flow, port } = setup()
  await toApproved(flow)
  const id = flow.requestId!
  let keeps = 0
  flow.chooseDestination(async (request, revision, preview, isCurrent) => {
    assert.equal(request, id)
    assert.equal(revision, 1)
    assert.ok(preview)
    assert.ok(isCurrent())
    keeps += 1
    return true
  })
  assert.equal(flow.confirmResult(holdOn(flow)), false, 'the final still must be presented')
  showPostcard(flow, 'changed')
  assert.equal(flow.confirmResult(holdOn(flow)), false, 'a changed still cannot be kept')
  showPostcard(flow)
  const beforeSwap = holdOn(flow)
  flow.chooseDestination(async () => { keeps += 1; return true })
  assert.equal(flow.confirmResult(beforeSwap), false, 'a hold cannot survive a destination change')
  assert.equal(flow.confirmResult(tap), false)
  assert.ok(flow.confirmResult(voiceOver))
  answerRecheck(flow, false)
  assert.equal(keeps, 0, 'a wrong answer cannot encode or keep a photo')
  answerRecheck(flow, true)
  await settle()
  assert.equal(keeps, 1)
  assert.deepEqual(flow.state, { step: 'ended', reason: 'done' })
  assert.ok(returnsToPlay(flow.state))
  assert.deepEqual(port.ended.at(-1), { id, reason: 'done' }, 'native code was told')
  assert.equal(port.current, null, 'no request left')
  assert.ok(port.allErasedExcept(undefined), 'the photo is zeroed')
  title('The final still, destination and accessible approval must agree before keeping and clearing the photo')
}

// A saved photo goes into the same crop flow without a camera permission prompt.
{
  const { flow, port } = setup()
  assert.ok(flow.open(hold, 'existing'))
  rightAnswer(flow)
  await settle()
  assert.equal(flow.state.step, 'crop')
  assert.ok(port.calls.every((call) => !call.startsWith('access')))
  flow.checkPage()
  show(flow)
  assert.ok(flow.confirmCrop(holdOn(flow)))
  await settle()
  const write = deferred()
  let kept = false
  flow.chooseDestination(async (_id, _revision, _preview, current) => {
    await write.promise
    kept = current()
    return kept
  })
  showPostcard(flow)
  assert.ok(flow.confirmResult(holdOn(flow)))
  assert.equal(flow.moveCorner(0, { x: 0.2, y: 0.2 }), false, 'corner edits cannot replace a final save in flight')
  flow.adjust()
  assert.equal(flow.state.step, 'approved', 'the adjustment screen cannot open during a final save')
  flow.appState('background')
  write.resolve()
  await settle()
  assert.equal(kept, false)
  assert.equal(port.current, null)
  assert.deepEqual(flow.state, { step: 'ended', reason: 'background' })
  title('A saved photo uses the same crop and an interrupted final save loses its authority')
}

// The saved-source adapter either reads the original locally or waits for the decorated document to be drawn.
{
  const runtime = createHookRuntime()
  const captureUtils = await import('../mobile/captureUtils.ts')
  const jsx = (type: string, props: Record<string, unknown>) => ({ type, props })
  const root = 'file:///sandbox/Documents/'
  const localPhoto = root + 'tracebuddy-keepsakes/source.jpg'
  const ref = { sessionId: 'paper-source', createdAt: 'first', updatedAt: 'last', revision: 'revision' }
  const strokes = [{ path: 'M 0 0 L 1 1' }]
  const copy = { ...ref, source: { kind: 'upload', uploadedImage: { uri: localPhoto } }, strokes, stickers: [] }
  const photo = { ...copy, paperPhoto: { uri: localPhoto }, strokes: [] }
  type ExistingSource = typeof copy & { paperPhoto?: { uri: string } }
  let chosen: ExistingSource = photo
  const loaded: unknown[][] = []
  const { usePostcardSource } = loadHookModule<typeof import('../mobile/src/features/reef/usePostcardSource')>(
    'mobile/src/features/reef/usePostcardSource.tsx', {
      'expo-file-system/legacy': { documentDirectory: root },
      react: runtime.React, 'react/jsx-runtime': { jsx, jsxs: jsx },
      'react-native': { View: 'View', StyleSheet: { create: (x: unknown) => x }, findNodeHandle: () => 91 },
      '../../../captureUtils': captureUtils,
      '../../../modules/tracebuddy-ar/src/TraceBuddyPaperReview': {
        paperReviewModule: { loadExisting: async (...args: unknown[]) => { loaded.push(args); return true } },
      },
      '../../data/drawingLibrary': { readDrawing: async () => chosen },
      '../../data/practiceImageCleanup': { drawingImageUris: () => [chosen.source.uploadedImage.uri] },
      '../../data/practiceSource': { drawingImagePath: (uri: string) => uri.startsWith(root) ? uri.slice(root.length) : null },
      '../../data/paperCopyIdentity': { isPaperCopy: (source: ExistingSource) => !source.paperPhoto },
      '../../data/drawingPhotos': { currentDrawingImageUri: (uri: string) => uri },
      '../../data/reefScene': {
        reefSource: (source: typeof photo) => source,
        matchesReefSource: (before: typeof ref, after: typeof ref) => before.revision === after.revision,
      },
      '../draw/DrawingDocument': { DrawingDocument: 'DrawingDocument' },
      '../draw/recordInk': { inkPngDataUri: (value: unknown) => { assert.equal(value, strokes); return 'memory-ink' } },
    }, { requestAnimationFrame: (run: () => void) => setImmediate(run) },
  )
  const render = () => runtime.render(usePostcardSource)
  assert.equal(await render().load('photo', ref), true)
  assert.deepEqual(loaded, [['photo', localPhoto, null]])

  chosen = { ...photo, paperPhoto: undefined, strokes }
  const rendering = render().load('copy', ref)
  await settle()
  assert.equal(loaded.length, 1, 'the copy waits until both the base and marks are ready')
  const art = render().art as unknown as { props: { children: { props: { children: { props: {
    session: unknown; inkUri: string; onImageLoad: (key: string) => void
  } } } } } }
  const document = art.props.children.props.children.props
  assert.equal(document.session, chosen, 'the decorated revision supplies its own layers')
  assert.equal(document.inkUri, 'memory-ink')
  document.onImageLoad('guide-base')
  document.onImageLoad('ink')
  assert.equal(await rendering, true)
  assert.deepEqual(loaded.at(-1), ['copy', null, 91], 'native reads the composed view instead of the whole original')

  const canceled = render().load('canceled', ref)
  await settle()
  render().cancel()
  await assert.rejects(canceled, /Capture cancelled/)
  assert.equal(loaded.length, 2, 'leaving before render hands nothing to native review')
  chosen = photo
  assert.equal(await render().load('stale', { ...ref, revision: 'another' }), null)
  assert.equal(loaded.length, 2, 'a changed saved drawing cannot reach the crop')
  runtime.unmount()
  title('Existing photos and decorated copies hand only their selected revision to native review')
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
  assert.match(check, /paperSyntheticAllowed && state.source !== 'existing' && \(/, 'the question offers the test page in development builds')
  title('the development test page is chosen before any camera permission and still needs the answer')
}

// 3f. VoiceOver: the ordinary double-tap reaches the hold as the accessible activation, as does the actions rotor.
{
  const runtime = createHookRuntime()
  const jsx = (type: unknown, props: Record<string, unknown>) => ({ type, props })
  const loadHold = (React: unknown) => loadHookModule<typeof import('../mobile/src/features/reef/PaperHold')>('mobile/src/features/reef/PaperHold.tsx', {
    react: React, 'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'Fragment' },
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
  }).PaperHold
  const PaperHold = loadHold(runtime.React)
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

  // A press that spans a moment when the button was disabled, or a new session, is over (Codex review 3, P3).
  const held = createHookRuntime()
  const Hold = loadHold(held.React)
  const holds: PaperGesture[] = []
  type HoldProps = { disabled?: boolean; session?: number }
  const renderHold = ({ disabled: off, session }: HoldProps) => held.render(Hold, { label: 'Use this page', glyph: 'Check' as never, disabled: off, session,
    onGesture: (gesture: PaperGesture) => holds.push(gesture) }) as unknown as { props: Record<string, () => void> }
  const first = renderHold({ session: 1 })
  first.props.onPressIn()
  renderHold({ disabled: true, session: 1 })
  const back = renderHold({ session: 2 })
  first.props.onLongPress()
  back.props.onLongPress()
  assert.deepEqual(holds, [], 'the press begun before the edge went counts for nothing, from either render’s callback')
  const again = renderHold({ session: 2 })
  again.props.onPressIn()
  renderHold({ session: 3 })
  again.props.onLongPress()
  assert.deepEqual(holds, [], 'nor one that spans a new session without being disabled')
  const same = renderHold({ session: 3 })
  same.props.onPressIn()
  renderHold({ disabled: true, session: 3 })
  renderHold({ session: 3 })
  same.props.onLongPress()
  assert.deepEqual(holds, [], 'nor one that spans a moment disabled, even in the same session')
  const fresh = renderHold({ session: 3 })
  fresh.props.onPressIn()
  fresh.props.onLongPress()
  assert.equal(holds.length, 1)
  assert.ok(holds[0]!.kind === 'hold' && holds[0]!.session === 3, 'a fresh press reports the session it began under')

  // React runs passive effects some time after the commit, and a touch can land in between; layout effects run in
  // the commit. A hold that starts on the render where "Use this page" wakes is for the new session and counts (#203).
  const woke = createHookRuntime()
  const passive: (() => void)[] = []
  const Woke = loadHold({ ...woke.React, useLayoutEffect: woke.React.useEffect,
    useEffect: (effect: () => void, deps?: readonly unknown[]) => woke.React.useEffect(() => { passive.push(effect) }, deps) })
  const flush = () => passive.splice(0).forEach((run) => run())
  const wokeHolds: PaperGesture[] = []
  const renderWoke = ({ disabled: off, session }: HoldProps) => woke.render(Woke, { label: 'Use this page', glyph: 'Check' as never, disabled: off, session,
    onGesture: (gesture: PaperGesture) => wokeHolds.push(gesture) }) as unknown as { props: Record<string, () => void> }
  renderWoke({ disabled: true, session: 0 })
  flush()
  const awake = renderWoke({ session: 1 })
  awake.props.onPressIn()
  flush()
  awake.props.onLongPress()
  assert.equal(wokeHolds.length, 1, 'the hold begun on the waking render counts')
  assert.ok(wokeHolds[0]!.kind === 'hold' && wokeHolds[0]!.session === 1, 'for the session the button woke into')
  title('VoiceOver’s double-tap and actions rotor reach the hold as the accessible activation')
}

// 3g. VoiceOver's ordinary activation of "Use this page" asks the grown-up question again, bound to the crop revision
//     and preview version it was asked for. Only the right answer confirms (Codex review 2, P2 3).
{
  const { flow, port } = setup()
  await toReview(flow)
  assert.ok(flow.confirmCrop(voiceOver))
  const asked = flow.state
  assert.ok(asked.step === 'review' && asked.recheck && asked.recheck.revision === asked.crop.revision && asked.recheck.preview === asked.preview)
  answerRecheck(flow, false)
  await settle()
  assert.ok(flow.state.step === 'review' && flow.state.recheck?.wrong, 'a wrong answer asks a new question')
  assert.ok(flow.state.step === 'review' && asked.step === 'review' && flow.state.recheck!.question.id !== asked.recheck!.question.id)
  flow.answerRecheck(asked.step === 'review' ? asked.recheck!.question.id : 0, asked.step === 'review' ? asked.recheck!.question.answer : 0)
  await settle()
  assert.equal(flow.state.step, 'review', 'the earlier question’s right answer counts for nothing')
  assert.equal(flow.confirmCrop(holdOn(flow)), false, 'the hold waits while the question is up')
  flow.cancelRecheck()
  assert.ok(flow.state.step === 'review' && flow.state.recheck === null, 'Not now')
  assert.ok(!port.calls.some((call) => call.startsWith('confirm')), 'nothing was confirmed')
  // An edge that stops drawing takes the question away: it was asked for a preview no longer drawn in full.
  flow.confirmCrop(voiceOver)
  const requestId = flow.requestId!, revision = port.current!.revision
  flow.previewReport({ requestId, part: 'left', revision, state: 'concealed' })
  assert.ok(flow.state.step === 'review' && flow.state.recheck === null, 'the question goes with the preview')
  // A new preview version (the views drew again): the question asked for the old one can't approve the new one.
  const first = show(flow)
  flow.confirmCrop(voiceOver)
  const second = show(flow)
  assert.notEqual(first, second)
  assert.ok(flow.state.step === 'review' && flow.state.recheck === null, 'asked for another version: gone')
  // The right answer for this crop and version confirms that version, through native code.
  flow.confirmCrop(voiceOver)
  answerRecheck(flow, true)
  assert.ok(flow.state.step === 'review' && flow.state.confirming)
  await settle()
  assert.ok(flow.state.step === 'approved' && port.current?.confirmed === revision)
  // Adjusting the corners drops a question that is up.
  const adjust = setup()
  await toReview(adjust.flow)
  adjust.flow.confirmCrop(voiceOver)
  adjust.flow.adjust()
  adjust.flow.checkPage()
  show(adjust.flow)
  assert.ok(adjust.flow.state.step === 'review' && adjust.flow.state.recheck === null, 'a fresh review asks nothing yet')
  title('VoiceOver’s activation asks the grown-up question again; only the right answer, for that crop and preview, confirms')
}

// 3j. A hold that spans a moment when the preview stopped qualifying confirms nothing: it began under an earlier
//     session, so the grown-up holds again once everything is back (Codex review 3, P3).
{
  const { flow, port } = setup()
  await toReview(flow)
  const started = holdOn(flow)
  const requestId = flow.requestId!, revision = port.current!.revision, preview = port.current!.preview!
  flow.previewReport({ requestId, part: 'left', revision, state: 'concealed' })
  flow.previewReport({ requestId, part: 'left', revision, state: 'showing', preview })
  assert.ok(flow.state.step === 'review' && flow.state.preview === preview, 'the same version is back')
  assert.equal(flow.confirmCrop(started), false, 'the hold begun before the edge went confirms nothing')
  assert.equal(flow.confirmCrop({ kind: 'hold', heldMs: paperHoldMs }), false, 'nor a hold that names no session')
  assert.ok(!port.calls.some((call) => call.startsWith('confirm')), 'native code is never asked')
  assert.ok(flow.confirmCrop(holdOn(flow)), 'a fresh hold does')
  await settle()
  assert.equal(flow.state.step, 'approved')
  title('a hold that spans a moment without the full preview confirms nothing; a fresh hold does')
}

// 3h. The screen itself, in the hook harness with fake native views: copy, the reports reaching the flow, the hold
//     waking and sleeping with them, and the VoiceOver question in place of the hold.
const reviewSizes = [[390, 844], [844, 390], [1280, 1600], [1280, 800], [1600, 1280],
  [1366, 1024], [1024, 1366], [1180, 820]] as const
const reviewCases = reviewSizes.flatMap(([width, height]) => [false, true].map((moving) => ({ width, height, moving })))
for (const { width, height, moving } of reviewCases) {
  type Element = { type: unknown; props: Record<string, unknown> & { children?: unknown } }
  const runtime = createHookRuntime()
  const jsx = (type: unknown, props: Record<string, unknown>) => ({ type, props })
  const shadowProbe = width === 390 && moving
  const port = Object.assign(new SyntheticPort(), {
    selectResult: async () => true,
    ...(shadowProbe && { inspectShadow: async () => true }),
  })
  const model = await import('../mobile/src/features/reef/paperReviewModel.ts')
  let kept = 0
  const announced: string[] = []
  const keptIds: string[] = []
  const noop = () => undefined
  const geometry = {
    frameToView: (point: { x: number; y: number }) => point, viewToFrame: (point: { x: number; y: number }) => point,
    insideFrame: () => true, loupe: { radius: 40, zoom: 2 }, loupeCenter: () => null,
  }
  const style = new Proxy({}, { get: () => ({}) })
  const { default: PaperReviewScreen } = loadHookModule<typeof import('../mobile/src/features/reef/PaperReviewScreen')>('mobile/src/features/reef/PaperReviewScreen.tsx', {
    react: runtime.React, 'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'Fragment' },
    'expo-router': {
      router: { canGoBack: () => true, back: () => undefined, replace: () => undefined },
      useFocusEffect: (effect: () => void | (() => void)) => runtime.React.useEffect(effect, [effect]),
      useLocalSearchParams: () => ({ entry: 'from-the-reef' }),
    },
    'react-native': {
      AccessibilityInfo: { announceForAccessibility: () => undefined }, ActivityIndicator: 'ActivityIndicator',
      AppState: { addEventListener: () => ({ remove: () => undefined }) }, ScrollView: 'ScrollView', View: 'View',
      StyleSheet: { create: () => style, absoluteFill: {} }, useWindowDimensions: () => ({ width, height, fontScale: 2.5 }),
    },
    'react-native-safe-area-context': { SafeAreaView: 'SafeAreaView', useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) },
    '../../../modules/tracebuddy-ar/src/TraceBuddyCameraView': { __esModule: true, default: 'CameraView' },
    '../../../modules/tracebuddy-ar/src/TraceBuddyPaperReview': { TraceBuddyPaperReviewView: 'PaperReviewView',
      paperReviewModule: {
        encodePostcard: async (id: string) => ({ id, checksum: 'a'.repeat(64) }),
        encodeCutout: async (id: string) => ({ id, checksum: 'a'.repeat(64), kind: 'cutout' }),
        selectPaperResult: noop, readCutoutURL: noop, inspectPaperShadow: noop, editPaperCutout: noop,
      } },
    '../../data/reefPostcardRecord': postcardRecord,
    '../../data/localClearAdmission': { currentLocalWork: () => () => true, onLocalClear: () => () => undefined },
    // #248 round 6: at 1600 the reef reads back damaged through its pointer. Round 10 (I3): at 1366 and 1024 the setting reads,
    // but a scene file without a pointer is there that this build can't read (damaged, then newer), so no postcard can be kept.
    '../../data/reefScene': { readReefScene: async () => width === 1600 ? { slots: [null, null], unreadable: true, damaged: true }
      : width === 1366 || width === 1024 ? { slots: [null, null], paper: { postcards: [null, null], recovery: [] }, dormant: width === 1366 ? 'damaged' : 'newer' }
        : { slots: [null, null] },
      keptReef, postcardsLocked, slotPostcard, openPostcardSlot: () => 0, postcardSlotForSource: () => undefined,
      changeReefPostcard: async (_expected, _slot, action, current) => {
        if (width === 390) throw new postcardRecord.PostcardSpaceError()
        if (width === 844 && moving) throw new Error('could not publish staged cutout')
        // #248 round 5: the reef holds a scene from a newer TraceBuddy, which no retry can change.
        if (width === 1280) throw new postcardRecord.ReefSceneKeptError(true)
        // #248 round 12: a record the gate refuses before anything is written. Trying again would build the same record.
        if (width === 1180) throw new postcardRecord.ReefRecordRefusedError()
        await settle()
        assert.equal(announced.length, 0, 'nothing is announced while the save is under way')
        if (current() && action.kind === 'keep') keptIds.push(action.postcard.id)
        return Boolean(current() && ++kept)
      } },
    './PostcardArtwork': { PostcardArtwork: 'PostcardArtwork' },
    './usePostcardSource': { usePostcardSource: () => ({ load: noop, cancel: noop }) },
    '../../devKit': { reefPaperEnabled: true, reefCutoutEnabled: moving },
    '../../ui/Button': { Button: 'Button' }, '../../ui/icons': { CheckIcon: 'CheckIcon', LockIcon: 'LockIcon' },
    '../../ui/FullScreenPage': { FullScreenPage: 'FullScreenPage' }, '../../ui/PageHeader': { PageHeader: 'PageHeader' }, '../../ui/Text': { Text: 'Text' },
    '../../ui/theme': { theme: { space: { sm: 8, md: 12, lg: 16, xl: 24 }, target: { child: 64 }, colors: {}, layout: { stackedHeaderFontScale: 2 } } },
    '../paper/paperTheme': { paperTheme: { colors: {} } },
    '../sideFit/FitOverlay': { CornerHandles: 'CornerHandles', CornerMarks: 'CornerMarks', LoupeRim: 'LoupeRim' },
    '../sideFit/sideFitGeometry': geometry,
    './paperEntry': { takePaperEntry: (entry: string | undefined) => (entry === 'from-the-reef' ? { gesture: hold } : undefined) },
    './newCard': { announceNewCard: (id: string) => announced.push(id) },
    './paperReviewContract': contract,
    './paperReviewModel': model,
    './paperReviewNative': { createPaperReviewPort: () => port, onPaperReviewEnded: () => () => undefined, paperSyntheticAllowed: true },
    './PaperHold': { PaperHold: 'PaperHold' },
    './CutoutTouchUpPreview': { CutoutTouchUpPreview: 'CutoutTouchUpPreview' },
  })
  const render = () => runtime.render(PaperReviewScreen) as unknown as Element
  function all(node: unknown, found: Element[] = []): Element[] {
    if (Array.isArray(node)) node.forEach((child) => all(child, found))
    else if (node && typeof node === 'object' && 'props' in node) {
      found.push(node as Element)
      all((node as Element).props.children, found)
    }
    return found
  }
  const text = (tree: Element) => {
    const words: string[] = []
    const walk = (node: unknown) => {
      if (typeof node === 'string') words.push(node)
      else if (Array.isArray(node)) node.forEach(walk)
      else if (node && typeof node === 'object' && 'props' in node) walk((node as Element).props.children)
    }
    walk(tree)
    return words.join(' ')
  }
  const find = (tree: Element, type: string, label?: string) => all(tree).filter((node) => node.type === type && (label === undefined || node.props.label === label))
  const press = (tree: Element, label: string) => (find(tree, 'Button', label)[0]!.props.onPress as () => void)()
  async function answer(tree: Element, right = true) {
    const asked = text(tree).match(/What is (\d+) \+ (\d+)\?/)!
    const sum = Number(asked[1]) + Number(asked[2])
    const choices = find(tree, 'Button').filter((button) => /^\d+$/.test(String(button.props.label)))
    const pick = choices.find((button) => (Number(button.props.label) === sum) === right)!
    ;(pick.props.onPress as () => void)()
    await settle()
  }
  const holdOf = (tree: Element) => find(tree, 'PaperHold', 'Use this page')[0]
  const views = (tree: Element) => [
    ...find(tree, 'PaperReviewView').filter((view) => view.props.part !== 'frame'),
    ...find(tree, 'CutoutTouchUpPreview').map(({ props }) => {
      const state = props.state as { requestId: string; crop: { revision: number }; resultRevision: number }
      return { type: 'PaperReviewView', props: { part: 'cutout', requestId: state.requestId, revision: state.crop.revision,
        resultRevision: state.resultRevision, onReviewState: props.onReviewState } }
    }),
  ]
  function report(tree: Element, state: contract.PaperViewState, parts?: readonly string[], preview?: string) {
    for (const view of views(tree)) {
      if (parts && !parts.includes(String(view.props.part))) continue
      const event = {
        target: 47, requestId: view.props.requestId, part: view.props.part, revision: view.props.revision, state,
        ...(view.props.part === 'cutout' ? { resultRevision: view.props.resultRevision } : {}),
        ...(state === 'showing' ? { preview } : {}),
      }
      ;(view.props.onReviewState as (event: { nativeEvent: unknown }) => void)({ nativeEvent: event })
    }
  }

  let tree = render()
  assert.match(text(tree), /Grown-ups only/, 'the reef’s hold opened the question')
  press(tree, 'Use a test page')
  tree = render()
  await answer(tree)
  tree = render()
  press(tree, 'Take photo')
  await settle()
  tree = render()
  // The corners: the copy says what the preview shows, and nothing about keeping.
  assert.match(text(tree), /The preview shows what is inside the corners\./)
  assert.doesNotMatch(text(tree), /Only what is inside is kept|is kept/)
  press(tree, 'Check the page')
  tree = render()
  assert.equal(views(tree).length, 5, 'the page and four edges')
  assert.ok(views(tree).every((view) => view.props.onReviewState && view.props.revision === 1 && view.props.requestId === port.current!.id),
    'each reports, for this request and revision')
  assert.equal(holdOf(tree)!.props.disabled, true, 'asleep before any report')
  const { preview } = port.showPreview()
  report(tree, 'showing', ['page', 'top', 'right', 'bottom'], preview)
  tree = render()
  assert.equal(holdOf(tree)!.props.disabled, true, 'asleep with four of five')
  report(tree, 'showing', ['left'], preview)
  if (shadowProbe) {
    await settle()
    tree = render()
    assert.match(text(tree), /There’s a shadow on the paper\. Move your hand or the light and take it again\./)
    assert.match(text(tree), /If that’s part of the drawing, tap Use it anyway\./)
    assert.equal(find(tree, 'Button', 'Retake').length, 1)
    assert.equal(holdOf(tree)!.props.disabled, true)
    press(tree, 'Use it anyway')
  }
  tree = render()
  assert.equal(holdOf(tree)!.props.disabled, false, 'awake once all five report one version')
  const awake = holdOf(tree)!.props.session
  report(tree, 'concealed', ['left'])
  tree = render()
  assert.equal(holdOf(tree)!.props.disabled, true, 'an edge that stops showing puts it back to sleep')
  report(tree, 'showing', ['left'], preview)
  tree = render()
  assert.equal(holdOf(tree)!.props.disabled, false, 'and it wakes when the edge is back')
  assert.notEqual(holdOf(tree)!.props.session, awake, 'as a new session')
  ;(holdOf(tree)!.props.onGesture as (gesture: PaperGesture) => void)({ kind: 'hold', heldMs: paperHoldMs, session: awake as number })
  await settle()
  tree = render()
  assert.doesNotMatch(text(tree), /Page checked/, 'a hold from before the edge went confirms nothing')
  assert.ok(!port.calls.some((call) => call.startsWith('confirm')))
  // Back to the corners and in again: asleep until the new views report, even for the same crop.
  press(tree, 'Move the corners')
  tree = render()
  press(tree, 'Check the page')
  tree = render()
  assert.equal(holdOf(tree)!.props.disabled, true, 'reopened: asleep')
  report(tree, 'showing', undefined, preview)
  if (shadowProbe) {
    await settle()
    press(render(), 'Use it anyway')
  }
  tree = render()
  assert.equal(holdOf(tree)!.props.disabled, false)
  // VoiceOver's double-tap: the question in place of the hold, never an approval by itself.
  ;(holdOf(tree)!.props.onGesture as (gesture: PaperGesture) => void)(voiceOver)
  await settle()
  tree = render()
  assert.equal(holdOf(tree), undefined, 'the question replaces the hold')
  assert.match(text(tree), /Answer to use this page\./)
  assert.doesNotMatch(text(tree), /Page checked/)
  assert.ok(!port.calls.some((call) => call.startsWith('confirm')))
  await answer(tree, false)
  tree = render()
  assert.match(text(tree), /Answer to use this page\./, 'a wrong answer asks again')
  await answer(tree)
  await settle()
  tree = render()
  if (width === 1600 || width === 1366 || width === 1024) {
    // A damaged reef gets its own honest copy, not the newer-version one, with a single Done and no hold to keep it. Round 10:
    // so does a dormant scene file, up front, before any save is tried.
    await settle()
    tree = render()
    if (width === 1024) {
      assert.match(text(tree), /This device has reef pictures from a newer version of TraceBuddy\. Update TraceBuddy to add this one to the reef\./,
        'a newer dormant scene file says so')
    } else {
      assert.match(text(tree), /The reef’s saved pictures can’t be read on this device\. A grown-up can remove them with Clear all local work in Grown-ups\./,
        'a damaged reef says so')
      assert.doesNotMatch(text(tree), /newer version|Update TraceBuddy/, 'and doesn’t send the grown-up to update')
    }
    assert.deepEqual(find(tree, 'Button').map((button) => button.props.label), ['Done'], 'one way out, no Try again')
    assert.equal(find(tree, 'PaperHold').length, 0)
    assert.equal(kept, 0)
    press(tree, 'Done')
    await settle()
    assert.equal(port.current, null, 'Done ends the request')
    runtime.unmount()
    title(width === 1600 ? 'a damaged reef refuses a postcard honestly, with Done'
      : `a scene file this build can’t read (${width === 1366 ? 'damaged' : 'newer'}) shows its guidance up front, with Done and no hold (I3)`)
    continue
  }
  assert.match(text(tree), /Page checked/, 'the right answer confirms')
  assert.equal(port.current?.confirmed, 1)
  assert.ok(find(tree, 'ScrollView').length === 1)
  const finalPart = moving ? 'cutout' : 'postcard'
  if (moving) {
    press(tree, 'Bring it to life')
    tree = render()
    report(tree, 'excessive', ['cutout'])
    tree = render()
    assert.match(text(tree), /The drawing couldn’t be separated from this page.*still postcard or retake/)
    report(tree, 'empty', ['cutout'])
    tree = render()
    assert.match(text(tree), /No clear drawing appeared/)
    assert.equal(find(tree, 'Button', 'Use a still postcard').length, 1)
    assert.equal(find(tree, 'Button', 'Retake').length, 1)
    press(tree, 'More detail')
    tree = render()
    const frame = find(tree, 'CutoutTouchUpPreview')[0]!
    assert.ok(Number(frame.props.width) > 0 && Number(frame.props.width) <= width)
    assert.equal(find(tree, 'PageHeader')[0]?.props.stacked, true)
  }
  assert.equal(views(tree).some((view) => view.props.part === finalPart), true)
  await settle()
  tree = render()
  const finish = () => find(tree, 'PaperHold', moving ? 'Let it swim' : 'Keep this postcard')[0]!
  assert.equal(finish().props.disabled, true)
  report(tree, 'showing', [finalPart], preview)
  await settle()
  tree = render()
  assert.equal(finish().props.disabled, false)
  ;(finish().props.onGesture as (gesture: PaperGesture) => void)(voiceOver)
  tree = render()
  assert.match(text(tree), moving ? /Answer to keep this cutout/ : /Answer to keep this postcard/)
  await answer(tree, false)
  assert.equal(kept, 0)
  await answer(render())
  await settle()
  if (width === 390) {
    assert.equal(kept, 0, 'a full store did not publish the postcard')
    assert.match(text(render()), moving ? /Cutout space is full.*Recently Deleted/ : /Postcard space is full.*Recently Deleted/, 'the grown-up gets a way to make room')
    assert.ok(port.current, 'full storage keeps the current review available')
    if (moving) {
      press(render(), 'Use a still postcard')
      assert.equal(find(render(), 'Button', 'Try again').length, 1, 'switching formats leaves the storage retry visible')
    }
  } else if (width === 844 && moving) {
    assert.equal(kept, 0, 'the rename failure kept nothing')
    assert.ok(port.current, 'a current capture survives a non-quota cutout save failure')
    assert.equal(find(render(), 'Button', 'Try again').length, 1)
    press(render(), 'Use a still postcard')
    assert.ok(port.current, 'a still can use the same approved capture')
    assert.equal(find(render(), 'Button', 'Try again').length, 1)
  } else if (width === 1180) {
    const refused = render()
    assert.equal(kept, 0, 'a refused record kept nothing')
    assert.match(text(refused), /This drawing can’t join the reef right now\./, 'it says the drawing can’t join right now')
    assert.match(text(refused), /This photo won’t be kept\./, 'and what happens to the photo from the camera')
    assert.doesNotMatch(text(refused), /newer version|can’t be read|couldn’t be kept/, 'not another reason')
    assert.deepEqual(find(refused, 'Button').map((button) => button.props.label), ['Done'], 'a single Done: no Try again, which would build the same record')
    assert.equal(find(refused, 'PaperHold').length, 0, 'and no hold to keep it again')
  } else if (width === 1280) {
    const blocked = render()
    assert.equal(kept, 0, 'a newer reef did not take the postcard')
    assert.match(text(blocked), /reef pictures from a newer version of TraceBuddy\. Update TraceBuddy to add this one to the reef\./, 'it says why, honestly')
    assert.match(text(blocked), /This photo won’t be kept\./, 'and what happens to the photo from the camera')
    assert.deepEqual(find(blocked, 'Button').map((button) => button.props.label), ['Done'], 'a single Done: no Try again, no loop')
    assert.equal(find(blocked, 'PaperHold').length, 0, 'and no hold to keep it again')
    press(blocked, 'Done')
    await settle()
    assert.equal(port.current, null, 'Done ends the request')
  } else {
    assert.equal(kept, 1)
    assert.equal(port.current, null, 'keeping ends the request')
  }
  assert.deepEqual(announced, keptIds, 'the reef hears about exactly the new card')
  runtime.unmount()
  title(`${finalPart} screen at ${width} × ${height}, large text, and VoiceOver confirmation`)
}

// 3i. The port hands native code the preview version and revision, not the request ID in their place.
{
  const calls: unknown[][] = []
  const id = '8F14E45F-CEEA-467A-9575-1A1B2C3D4E5F'
  const native = {
    syntheticAllowed: () => true,
    begin: async () => id, end: async () => undefined, requestAccess: async () => 'granted', loadSynthetic: async () => null,
    setCrop: async (...args: unknown[]) => { calls.push(['setCrop', ...args]); return true },
    confirmCrop: async (...args: unknown[]) => { calls.push(['confirmCrop', ...args]); return true },
    addListener: () => ({ remove: () => undefined }),
  }
  const { createPaperReviewPort } = loadPlainModule<typeof import('../mobile/src/features/reef/paperReviewNative')>('mobile/src/features/reef/paperReviewNative.ts', {
    '../../../modules/tracebuddy-ar/src/TraceBuddyARModule': { hasTraceBuddyCamera: () => true },
    '../../../modules/tracebuddy-ar/src/TraceBuddyPaperReview': { paperReviewModule: native },
    './paperReviewContract': contract,
  })
  const port = createPaperReviewPort(async () => null)!
  const preview = '11111111-1111-4111-8111-111111111111'
  assert.equal(await port.setCrop(id, 3, defaultQuad), true)
  assert.equal(await port.confirmCrop(id, 3, defaultQuad, preview), true)
  const flat = defaultQuad.flatMap(({ x, y }) => [x, y])
  assert.deepEqual(calls, [['setCrop', id, 3, flat], ['confirmCrop', id, 3, flat, preview]], 'request, revision, corners and preview, each in its place')
  // The Swift module passes them on the same way (it can't run here, so its one line is checked as written).
  const module = read('mobile/modules/tracebuddy-ar/ios/TraceBuddyPaperReviewModule.swift')
  assert.match(module, /AsyncFunction\("confirmCrop"\) \{ \(id: String, revision: Int, values: \[Double\], preview: String\) -> Bool in/)
  assert.match(module, /TraceBuddyPaperReviewStore\.shared\.confirm\(id, revision: revision, quad: quad, preview: preview\)/)
  assert.match(module, /TraceBuddyPaperReviewStore\.shared\.setCrop\(id, revision: revision, quad: quad\)/)
  assert.match(module, /Prop\("revision"\) \{ \(view, revision: Int\?\) in view\.setRevision\(revision \?\? 0\) \}/)
  assert.match(module, /Prop\("requestId"\) \{ \(view, id: String\?\) in view\.setRequestId\(id \?\? ""\) \}/)
  title('the port and the module forward the request, revision, corners and preview version unchanged')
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
  assert.ok(again.flow.confirmCrop(holdOn(again.flow)))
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
  for (const file of ['paperReviewModel.ts', 'paperReviewNative.ts', 'paperReviewContract.ts', 'PaperHold.tsx']) {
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
  assert.deepEqual(takePaperEntry(entry), { gesture: hold, source: undefined })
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
  // React Native's new architecture adds the view's tag as `target` to every view event (#130). Only that is let through.
  assert.deepEqual(contract.readImageFrame({ requestId: id, x: 0, y: 1, width: 2, height: 3, target: 1756 }), { requestId: id, x: 0, y: 1, width: 2, height: 3 })
  assert.deepEqual(contract.readViewState({ requestId: id, part: 'top', revision: 2, state: 'showing', preview, target: 12 }),
    { requestId: id, part: 'top', revision: 2, state: 'showing', preview }, 'a shown edge reads with its view tag')
  assert.equal(contract.readImageFrame({ requestId: id, x: 0, y: 1, width: 2, height: 3, target: 'file:///a.png' }), null, 'a target that is not a tag is refused')
  assert.equal(contract.readViewState({ requestId: id, part: 'page', revision: 2, state: 'waiting', target: 1.5 }), null)
  assert.equal(contract.readImageFrame({ requestId: id, x: 0, y: 1, width: 2, height: 3, target: 4, image: 'data:,' }), null, 'a tag never lets another key through')

  // Every port answer passes a reader; the native types say `unknown` so nothing can skip one.
  const port = read('mobile/src/features/reef/paperReviewNative.ts')
  for (const call of ['native.begin', 'native.requestAccess', 'native.loadSynthetic', 'native.setCrop', 'native.confirmCrop']) {
    assert.match(port, new RegExp(`settle\\([^\\n]*${call.replace('.', '\\.')}\\(`), call)
  }
  assert.match(port, /cameraShot\(requestId\), readCapture/)
  const types = read('mobile/modules/tracebuddy-ar/src/TraceBuddyPaperReview.ts')
  assert.doesNotMatch(types.slice(0, types.indexOf('  readPostcardScene')), /Promise<(string|boolean|\{)/, 'review answers are typed unknown')
  assert.match(read('mobile/modules/tracebuddy-ar/src/TraceBuddyCamera.types.ts'), /capturePaper\?\(requestId: string\): Promise<unknown>/)
  // No image component, URI or cache anywhere on the JavaScript side of the review.
  for (const file of ['PaperReviewScreen.tsx', 'paperReviewNative.ts', 'paperReviewModel.ts', 'CutoutTouchUpPreview.tsx', 'cutoutTouchUpModel.ts']) {
    assert.doesNotMatch(read(`mobile/src/features/reef/${file}`), /\bImage\b|expo-image|\buri\b|base64|data:/, file)
  }

  // The Swift side: the paper files never write a file, use a cache, the photo library or an image view, and every
  // payload is built by TraceBuddyPaperBridge (tests/PaperReviewChecks.swift checks those payloads natively).
  const ios = 'mobile/modules/tracebuddy-ar/ios/'
  const paperFiles = readdirSync(new URL(`../${ios}`, import.meta.url)).filter((name) => /^TraceBuddy(Paper.*|Cutout.*)\.swift$/.test(name))
  assert.deepEqual(paperFiles.sort(), ['TraceBuddyCutoutPixels.swift', 'TraceBuddyCutoutTouchUp.swift', 'TraceBuddyPaperLayout.swift', 'TraceBuddyPaperPixels.swift', 'TraceBuddyPaperRequestLedger.swift', 'TraceBuddyPaperReviewCore.swift',
    'TraceBuddyPaperReviewModule.swift', 'TraceBuddyPaperReviewStore.swift', 'TraceBuddyPaperReviewView.swift', 'TraceBuddyPaperShadow.swift'])
  // Memory about to be freed or handed back is zeroed with memset_s, which the optimiser keeps (Codex review 2, 6).
  for (const name of paperFiles) assert.doesNotMatch(read(ios + name), /\bmemset\(|\bbzero\(/, `${name}: no plain memset`)
  const forbidden = /FileManager|\.write\(to|writeToFile|absoluteString|base64EncodedString|URLCache|NSCache|UIImageView|UIImageWriteToSavedPhotosAlbum|PHPhotoLibrary|PHAsset|UIPasteboard|temporaryDirectory|cachesDirectory|CGImageDestination|jpegData|pngData|NSURL|URL\(/
  for (const name of paperFiles) {
    const implementation = read(ios + name)
    // One existing local photo can be read, and only a drawn, crop-confirmed postcard can be encoded.
    const reviewOnly = implementation.replace('URL(string: uri)', '')
      .replaceAll('try TraceBuddyPostcardFile.artworkURL(reference, in: TraceBuddyPostcardFile.directory()).absoluteString', '')
    assert.doesNotMatch(reviewOnly, forbidden, name)
  }
  const module = read(`${ios}TraceBuddyPaperReviewModule.swift`)
  for (const name of ['encodePostcard', 'encodeCutout', 'readPostcardScene', 'readPostcardURL', 'readCutoutURL', 'writePostcardScene', 'removeReefFiles']) {
    const block = module.slice(module.indexOf(`AsyncFunction("${name}")`)).split('    AsyncFunction(')[0]
    assert.match(block, /\.runOnQueue\(postcardQueue\)/, `${name} must run off the main thread`)
  }
  assert.equal((module.match(/sendEvent\(/g) ?? []).length, 1)
  assert.match(module, /sendEvent\("onPaperReviewEnded", TraceBuddyPaperBridge\.ended\(/)
  assert.match(module, /TraceBuddyPaperBridge\.capture\(id: id/)
  const view = read(`${ios}TraceBuddyPaperReviewView.swift`)
  // The view draws and reports what the vault decides (tests/PaperReviewChecks.swift drives TraceBuddyPaperVault.present
  // and TraceBuddyPaperReviewCore with the same arguments): its own props, its identity and whether it is mounted
  // in a window at a non-zero size (not whether it is scrolled into view).
  assert.match(view, /let visible = window != nil && bounds\.width > 0 && bounds\.height > 0\s*let shown = store\.present\(self, id: requestId, part: part\.rawValue, revision: revision, result: resultRevision, visible: visible\)/)
  assert.match(view, /if let report = shown\.report, shown\.key != lastState \{\s*lastState = shown\.key\s*onReviewState\(report\)/)
  assert.match(view, /onImageFrame\(TraceBuddyPaperBridge\.imageFrame\(/)
  // Where the page and edges go is TraceBuddyPaperLayout's, which tests/PaperReviewChecks.swift checks (#203).
  assert.match(view, /TraceBuddyPaperLayout\.place\(\$0, page: size, in: bounds\)[^\n]*\s*picture\.contentsRect = place\?\.contents [^\n]*\s*picture\.frame = place\?\.frame \?\? \.zero/)
  assert.doesNotMatch(view, /picture\.frame = bounds|static func (band|fit)\(/, 'no strip is stretched across the view')
  assert.equal((view.match(/on(ReviewState|ImageFrame)\(/g) ?? []).length, 2)
  assert.match(view, /override func didMoveToWindow\(\) \{\s*super\.didMoveToWindow\(\)\s*refresh\(\)/, 'leaving the window reports and hides its part')
  assert.match(view, /func setRevision\(_ value: Int\) \{ guard revision != value else \{ return \}; revision = value; refresh\(\) \}/)
  assert.match(read(`${ios}TraceBuddyPaperRequestLedger.swift`), /TraceBuddyPaperBridge\.viewState\(id: id, part: name, revision: revision, state: state, preview: preview,\s*result: name == "cutout" \? result : nil, editable: editable\)/)
  assert.match(read(`${ios}TraceBuddyPaperReviewStore.swift`), /core\.present\(ObjectIdentifier\(view\), id: id, part: part, revision: revision, result: result, visible: visible\)/)
  // The still: uncompressed, copied into an owned bitmap and zeroed, never encoded or handed to Snap's file writer.
  const coordinator = read(`${ios}TraceBuddyCameraCoordinator.swift`)
  const captureFrame = coordinator.slice(coordinator.indexOf('func captureFrame('), coordinator.indexOf('static func discard('))
  assert.match(captureFrame, /AVCapturePhotoSettings\(format: \[kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA\]\)/)
  assert.match(captureFrame, /availablePhotoPixelFormatTypes\.contains\(kCVPixelFormatType_32BGRA\) else \{\s*return completion\(\.failure\(\.failed\)\)/,
    'no uncompressed format: refuse rather than use a codec')
  assert.match(captureFrame, /pending: TraceBuddyPaperPendingStill<TraceBuddyPaperPixels>,/)
  assert.match(captureFrame, /TraceBuddyPaperPhotoCapture\(pending: pending\) \{/)
  assert.match(coordinator, /func revokeStills\(\) \{\s*runs\.revokeStills\(\)\s*queue\.async \{\s*for capture in self\.paperCaptures\.values \{ capture\.pending\.revoke\(\) \}/,
    'the camera’s own revocation wipes a waiting paper still too')
  assert.match(captureFrame, /guard revision == self\.runs\.stillRevision, self\.liveGeneration == generation else \{\s*pending\.revoke\(\)/, 'a stale still is zeroed')
  // The photo stays in its pending holder, revocable, all the way to the vault (Codex review 3, P1).
  assert.match(captureFrame, /completion\(\.success\(pending\)\)/)
  for (const [name, source] of [['the coordinator', coordinator], ['the camera view', read(`${ios}TraceBuddyCameraView.swift`)]]) {
    assert.doesNotMatch(source, /\.take\(\)/, `${name} never takes the photo out of its holder: only the vault does`)
  }
  assert.match(captureFrame, /completion: @escaping @Sendable \(Result<TraceBuddyPaperPendingStill<TraceBuddyPaperPixels>, TraceBuddyCaptureError>\) -> Void/)
  assert.doesNotMatch(captureFrame, /Self\.write|shotDirectory|\buri\b|fileDataRepresentation|AVVideoCodecKey|decode/)
  const delegate = coordinator.slice(coordinator.indexOf('private final class TraceBuddyPaperPhotoCapture'))
  assert.match(delegate, /TraceBuddyPaperPixels\.take\(buffer/, 'the camera buffer goes through take, which zeroes it')
  // Between the two callbacks the copy waits in the vault's pending still, never in the delegate (Codex review 2, P1 1).
  assert.match(delegate, /if error == nil \{\s*pending\.hold\(taken\)\s*\} else \{\s*taken\.wipe\(\)/, 'a failed still is zeroed; an extra one is zeroed by hold')
  assert.match(delegate, /didFinishCaptureFor[^\n]*\{\s*finished\(pending\.finish\(failed: error != nil\)\)\s*\}/, 'a failed or revoked capture hands nothing on')
  assert.doesNotMatch(delegate, /var pixels|var result|var frame/, 'the delegate keeps no copy of its own')
  assert.doesNotMatch(delegate, /fileDataRepresentation|cgImageRepresentation|previewPixelBuffer/)
  // The crop is our own interior-only resampler: Core Image would sample across the crop edge (Codex review 1).
  const ownPixels = read(`${ios}TraceBuddyPaperPixels.swift`)
  assert.doesNotMatch(ownPixels, /CoreImage|CIFilter|CIImage|CIContext|CGImageSource|kCGImageSource/)
  assert.match(ownPixels, /guard CVPixelBufferLockBaseAddress\(buffer, \[\]\) == kCVReturnSuccess else \{ return nil \}\s*defer \{\s*zeroPlanes\(buffer\)/, 'take zeroes every plane of the camera buffer on every path')
  assert.match(ownPixels, /func traceBuddyZero\([^)]*\) \{\s*guard count > 0 else \{ return \}\s*_ = memset_s\(bytes, count, 0, count\)/)
  assert.match(ownPixels, /releaseData: \{ _, data, size in\s*let bytes = UnsafeMutableRawPointer\(mutating: data\)\s*traceBuddyZero\(bytes, size\)\s*bytes\.deallocate\(\)/, 'zeroed again as it is freed')
  // Every exit wipes through the vault (tests/PaperReviewChecks.swift exercises each one with real bitmaps).
  // The store connects UIKit to TraceBuddyPaperReviewCore, which tests/PaperReviewChecks.swift drives: each
  // notification reaches its core call, and the page is made on the crop queue, never on the main thread.
  const vaultStore = read(`${ios}TraceBuddyPaperReviewStore.swift`)
  assert.match(vaultStore, /private let core: TraceBuddyPaperReviewCore<TraceBuddyPaperPixels>/)
  assert.doesNotMatch(vaultStore, /vault|ledger\./, 'the store never goes around the core')
  for (const [notification, call] of [['willResignActiveNotification', 'resignedActive'], ['didBecomeActiveNotification', 'becameActive'], ['didEnterBackgroundNotification', 'enteredBackground']]) {
    assert.match(vaultStore, new RegExp(`forName: UIApplication\\.${notification}, object: nil, queue: \\.main\\) \\{ _ in\\s*MainActor\\.assumeIsolated \\{ TraceBuddyPaperReviewStore\\.shared\\.core\\.${call}\\(\\) \\}`), notification)
  }
  assert.match(vaultStore, /func end\(_ id: String\) \{[\s\S]*?core\.end\(id\)/)
  // The finished page goes into the ticket, which a cancel wipes, never into the main-thread closure (Codex review 3, P2).
  assert.match(vaultStore, /Self\.cropQueue\.async \{\s*\/\/[^\n]*\n\s*job\.ticket\.deliver\(job\.frame\.page\(job\.quad, maxSide: 900, ticket: job\.ticket, opaque: true\)\)\s*DispatchQueue\.main\.async \{\s*MainActor\.assumeIsolated \{ done\(\) \}/)
  assert.equal((vaultStore.match(/\.page\(/g) ?? []).length, 1, 'the only crop is the queued one')
  assert.match(vaultStore, /core\.refresh = \{\s*for view in views\.allObjects \{ view\.refresh\(\) \}/)
  assert.match(vaultStore, /core\.expectStill\(id, from: source\)/)
  assert.match((JSON.parse(read('package.json')) as { scripts: { check: string } }).scripts.check, /\bcheck:paper-native\b/)
  const cameraView = read(`${ios}TraceBuddyCameraView.swift`)
  const capturePaper = cameraView.slice(cameraView.indexOf('func capturePaper('), cameraView.indexOf('// MARK: State'))
  assert.match(capturePaper, /promise\.resolve\(TraceBuddyPaperBridge\.capture\(id: requestId/)
  assert.match(capturePaper, /let pending = store\.expectStill\(requestId, from: \.camera\)/)
  assert.match(capturePaper, /captureFrame\(generation: generation, revision: revision, orientation: videoOrientation, pending: pending\)/)
  assert.match(capturePaper, /let pixels = store\.deposit\(requestId, from: \.camera, still: pending\) else \{\s*pending\.revoke\(\)/, 'the main thread takes it out of its holder only in the vault')
  assert.doesNotMatch(capturePaper, /\buri\b/)
  // The synthetic page exists only in development builds.
  const pixels = read(`${ios}TraceBuddyPaperPixels.swift`)
  assert.match(pixels, /#if DEBUG\s+\/\/\/[^\n]*\n[^\n]*\n\s*static func synthetic\(\)/)
  const store = read(`${ios}TraceBuddyPaperReviewStore.swift`)
  assert.match(store, /nonisolated static var syntheticAllowed: Bool \{\s*#if DEBUG\s*return true\s*#else\s*return false/)
  assert.match(read('mobile/src/features/reef/PostcardArtwork.tsx'), /cachePolicy="none"/, 'the approved image has no disk cache')
  assert.match(read(ios + 'TraceBuddyPostcardFile.swift'), /folder = "tracebuddy-keepsakes\/\.reef"/, 'the old clear covers the v4 file')
  title('raw review bridge stays in memory, and approved artwork opts out of the image cache')
}

console.log('✓ reef paper review checks passed')
