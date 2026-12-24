import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'

import * as postcard from '../mobile/src/data/reefPostcardRecord.ts'
import * as record from '../mobile/src/data/reefSceneRecord.ts'
import { createReefScenePersistence, postcardScenePointer } from '../mobile/src/data/reefScenePersistence.ts'
import * as snapshot from '../mobile/src/data/reefSnapshot.ts'
import * as keys from '../mobile/src/data/storageKeys.ts'
import { previewParts, readImageFrame, readViewState } from '../mobile/src/features/reef/paperReviewContract.ts'
import { PaperReviewFlow, paperHoldMs } from '../mobile/src/features/reef/paperReviewModel.ts'
import type { PaperReviewPort } from '../mobile/src/features/reef/paperReviewModel.ts'
import { effectiveEnv, platforms, profileChain, readBuilds } from './eas-profiles.ts'
import { createHookRuntime, loadHookModule } from './paper-hook-harness.ts'
import * as regions from '../mobile/src/features/reef/cutoutTouchUpModel.ts'
import * as reviewContract from '../mobile/src/features/reef/paperReviewContract.ts'

const id = 'AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA'
const page = 'BBBBBBBB-BBBB-BBBB-BBBB-BBBBBBBBBBBB'
const firstCutout = 'CCCCCCCC-CCCC-CCCC-CCCC-CCCCCCCCCCCC'
const secondCutout = 'DDDDDDDD-DDDD-DDDD-DDDD-DDDDDDDDDDDD'
const hold = { kind: 'hold', heldMs: paperHoldMs } as const
const activate = { kind: 'accessibility' } as const
const tick = () => new Promise<void>((resolve) => setImmediate(resolve))
const title = (name: string) => console.log(`PASS: ${name}`)

{
  const frame = { requestId: id, x: 0, y: 0, width: 320, height: 400 }
  const result = { requestId: id, revision: 1, part: 'cutout', resultRevision: 1, state: 'showing', preview: firstCutout }
  assert.deepEqual(readImageFrame({ ...frame, target: 47 }), frame, 'Fabric view tag does not block crop handles')
  assert.deepEqual(readViewState({ ...result, target: 48 }), result, 'Fabric view tag does not block result approval')
  assert.deepEqual(readViewState({ ...result, editable: false }), { ...result, editable: false })
  assert.equal(readViewState({ ...result, editable: 'false' }), null, 'editability must be a boolean')
  assert.equal(readViewState({ requestId: id, revision: 1, part: 'page', state: 'showing', preview: page, editable: true }), null)
  assert.equal(readImageFrame({ ...frame, target: 'file:///tmp/photo.png' }), null)
  assert.equal(readViewState({ ...result, target: 48, pixels: 'untrusted' }), null)
  title('Fabric metadata is accepted without widening the native data contract')
}

async function approved(cutoutEnabled = true, options: Partial<PaperReviewPort> = {}) {
  const selections: unknown[][] = []
  const ended: string[] = []
  const port: PaperReviewPort = {
    begin: async () => id,
    capture: async () => ({ requestId: id, width: 220, height: 166 }),
    end: (request) => { ended.push(request) },
    requestAccess: async () => 'granted',
    setCrop: async () => true,
    confirmCrop: async () => true,
    selectResult: async (...args) => { selections.push(args); return true },
    ...options,
  }
  const flow = new PaperReviewFlow({ port, enabled: true, cutoutEnabled, onChange() {} })
  function answerEntry() {
    const state = flow.state
    assert.ok(state.step === 'check')
    flow.answer(state.question.id, state.question.answer)
  }
  assert.equal(flow.open(hold, 'synthetic'), true)
  answerEntry()
  await tick()
  assert.equal(flow.chooseResult('cutout'), false, 'camera cannot trigger extraction')
  flow.capture()
  await tick()
  flow.checkPage()
  assert.equal(flow.chooseResult('cutout'), false, 'unconfirmed checks cannot trigger extraction')
  for (const part of previewParts) flow.previewReport({ requestId: id, part, revision: 1, state: 'showing', preview: page })
  assert.ok(flow.state.step === 'review')
  if (options.inspectShadow && cutoutEnabled) {
    assert.equal(flow.confirmCrop(activate), false, 'inspection must finish before approval')
    await tick()
    assert.equal(flow.state.shadow?.status, 'prompt')
    assert.equal(flow.confirmCrop(activate), false, 'Use it anyway is separate from approving the page')
    flow.useShadowedPage()
  }
  assert.equal(flow.confirmCrop({ ...hold, session: flow.state.armed }), true)
  await tick()
  assert.ok(flow.state.step === 'approved')
  return { flow, selections, ended }
}

{
  const { flow, selections, ended } = await approved()
  const shown = (resultRevision: number, preview: string) => {
    const report = readViewState({ requestId: id, revision: 1, part: 'cutout', resultRevision, state: 'showing', preview })
    assert.ok(report)
    flow.previewReport(report)
  }
  let saved: unknown
  flow.chooseDestination(async (requestId, revision, preview, current, kind) => {
    saved = { requestId, revision, preview, current: current(), kind }
    return true
  })
  assert.equal(flow.confirmResult(activate), false, 'no result is chosen automatically')
  assert.equal(flow.chooseResult('cutout'), true)
  assert.deepEqual(selections[0], [id, 1, page, 1, 1])
  assert.equal(flow.confirmResult(activate), false, 'a pending preview cannot be accepted')
  shown(1, firstCutout)
  assert.ok(flow.state.step === 'approved')
  const staleHold = { ...hold, session: flow.state.armed }
  assert.equal(flow.confirmResult({ kind: 'tap' }), false)
  assert.equal(flow.confirmResult(activate), true)
  assert.ok(flow.state.recheck)
  const staleQuestion = flow.state.recheck.question
  assert.equal(flow.chooseResult('cutout', 2), true)
  assert.deepEqual(selections[1], [id, 1, page, 2, 2])
  shown(1, firstCutout)
  flow.answerRecheck(staleQuestion.id, staleQuestion.answer)
  assert.equal(flow.confirmResult(staleHold), false)
  assert.equal(flow.confirmResult(activate), false, 'late preview did not arm the new result')
  const excessive = readViewState({ requestId: id, revision: 1, part: 'cutout', resultRevision: 2, state: 'excessive' })
  assert.ok(excessive)
  flow.previewReport(excessive)
  assert.equal(flow.state.resultIssue, 'excessive')
  assert.equal(flow.confirmResult(activate), false)
  assert.equal(readViewState({ requestId: id, revision: 1, part: 'page', state: 'excessive' }), null)
  const empty = readViewState({ requestId: id, revision: 1, part: 'cutout', resultRevision: 2, state: 'empty' })
  assert.ok(empty)
  flow.previewReport(empty)
  assert.equal(flow.state.resultIssue, 'empty')
  shown(2, secondCutout)
  assert.equal(flow.confirmResult(staleHold), false, 'an old hold cannot accept a new preview')
  assert.equal(flow.confirmResult(activate), true)
  const fresh = flow.state.recheck!.question
  flow.answerRecheck(fresh.id, fresh.answer)
  await tick()
  assert.deepEqual(saved, { requestId: id, revision: 1, preview: secondCutout, current: true, kind: 'cutout' })
  assert.deepEqual(flow.state, { step: 'ended', reason: 'done' })
  assert.deepEqual(ended, [id])
  title('approved crop, stale preview and old confirmation checks')
}

{
  const { flow, selections, ended } = await approved()
  let finalWrites = 0
  flow.chooseDestination(async () => { finalWrites += 1; return true })
  flow.chooseResult('cutout')
  flow.previewReport({ requestId: id, revision: 1, part: 'cutout', resultRevision: 1, state: 'showing', preview: firstCutout })
  assert.ok(flow.state.step === 'approved')
  const cutoutHold = { ...hold, session: flow.state.armed }
  flow.chooseResult('postcard')
  assert.deepEqual(selections.at(-1), [id, 1, page, 2, null])
  assert.equal(flow.confirmResult(cutoutHold), false)
  flow.previewReport({ requestId: id, revision: 1, part: 'postcard', state: 'showing', preview: page })
  assert.equal(flow.confirmResult(cutoutHold), false, 'still needs its own approval')
  flow.cancel()
  assert.deepEqual(ended, [id])
  flow.previewReport({ requestId: id, revision: 1, part: 'postcard', state: 'showing', preview: page })
  assert.equal(flow.confirmResult(activate), false)
  assert.equal(finalWrites, 0)

  const disabled = await approved(false)
  assert.equal(disabled.flow.chooseResult('cutout'), false)
  assert.deepEqual(disabled.selections, [])
  title('separate postcard approval, cancel, and cutout-disabled flow')
}

{
  const { flow } = await approved()
  flow.chooseDestination(async () => 'full')
  flow.chooseResult('postcard')
  flow.previewReport({ requestId: id, revision: 1, part: 'postcard', state: 'showing', preview: page })
  assert.ok(flow.state.step === 'approved')
  assert.equal(flow.confirmResult({ ...hold, session: flow.state.armed }), true)
  await tick()
  assert.equal(flow.state.failed, 'full')
  assert.equal(flow.state.selected, false)
  flow.chooseResult('cutout')
  assert.equal(flow.state.failed, 'full', 'switching formats must leave the retry available')
  flow.chooseResult('cutout', 2)
  assert.equal(flow.state.failed, 'full', 'detail changes must also leave the retry available')
  flow.chooseDestination(async () => true)
  assert.equal(flow.state.failed, false)
  flow.previewReport({ requestId: id, revision: 1, part: 'cutout', state: 'showing', resultRevision: 3, preview: secondCutout })
  assert.equal(flow.confirmResult({ ...hold, session: flow.state.armed }), true)
  await tick()
  assert.deepEqual(flow.state, { step: 'ended', reason: 'done' })
  title('storage-full retry survives a result switch and saves without confirming the corners again')
}

{
  const edits: unknown[][] = []
  let inspected = 0
  const port: Partial<PaperReviewPort> = {
    inspectShadow: async (...args) => {
      assert.deepEqual(args, [id, 1, page])
      inspected += 1
      return true
    },
    editCutout: async (...args) => { edits.push(args); return true },
  }
  const { flow, ended } = await approved(true, port)
  assert.equal(inspected, 1)
  const off = await approved(false, port)
  assert.equal(inspected, 1, 'flag off does not check the lighting')
  assert.equal(off.flow.openTouchUp(), false)
  const shown = (resultRevision: number, preview = secondCutout) => flow.previewReport({
    requestId: id, revision: 1, part: 'cutout', resultRevision, state: 'showing', preview, editable: true,
  })
  const draft = () => {
    const state = flow.state
    assert.equal(state.step, 'approved')
    return state.touchUp
  }
  const held = () => {
    const state = flow.state
    assert.equal(state.step, 'approved')
    return { ...hold, session: state.armed }
  }
  let saved: string | undefined
  flow.chooseDestination(async (_id, _revision, preview, isCurrent) => {
    assert.ok(isCurrent())
    saved = preview
    return true
  })
  assert.equal(flow.chooseResult('cutout'), true)
  shown(1, firstCutout)
  const oldHold = held()
  assert.equal(flow.confirmResult(activate), true)
  const oldQuestion = flow.state.step === 'approved' ? flow.state.recheck!.question : null
  assert.ok(oldQuestion)
  assert.equal(flow.openTouchUp(), true)
  flow.answerRecheck(oldQuestion.id, oldQuestion.answer)
  assert.equal(flow.confirmResult(oldHold), false)
  assert.equal(flow.editCutoutRegion(-1, 1), false)
  assert.equal(flow.editCutoutRegion(143, 1), true)
  assert.equal(draft().regions[143], 1)
  assert.deepEqual(edits.at(-1)?.slice(0, 4), [id, 1, 1, 2])
  assert.equal(flow.editCutoutRegion(13, 2), false, 'edits are serialized')
  shown(1, firstCutout)
  assert.equal(draft().pending, true, 'late reports cannot finish an edit')
  shown(2)
  assert.equal(flow.confirmResult(activate), false, 'editing never saves')
  assert.equal(flow.editCutoutRegion(13, 2), true)
  shown(3)
  assert.equal(draft().regions[13], 2)
  assert.equal(flow.undoTouchUp(), true)
  shown(4)
  assert.equal(draft().regions[13], 0)
  assert.equal(draft().regions[143], 1)
  assert.equal(flow.finishTouchUp(true), true)
  assert.equal(flow.confirmResult(activate), false, 'cancel waits for the rolled-back preview')
  shown(5, firstCutout)
  assert.ok(draft().regions.every((value) => value === 0))
  assert.equal(flow.openTouchUp(), true)
  assert.equal(flow.editCutoutRegion(2, 3), true)
  shown(6)
  assert.equal(flow.finishTouchUp(), true)
  assert.equal(flow.chooseResult('cutout', 2), true)
  assert.ok(draft().regions.every((value) => value === 0), 'changing detail clears manual edits')
  shown(7, firstCutout)
  assert.equal(flow.openTouchUp(), true)
  assert.equal(flow.editCutoutRegion(11, 1), true)
  shown(8)
  assert.equal(flow.finishTouchUp(), true)
  assert.equal(flow.confirmResult({ kind: 'tap' }), false)
  assert.equal(flow.confirmResult(activate), true)
  assert.equal(saved, undefined, 'VoiceOver opens the grown-up question')
  const state = flow.state
  assert.equal(state.step, 'approved')
  const check = state.recheck!.question
  flow.answerRecheck(check.id, check.answer)
  await tick()
  assert.equal(saved, secondCutout, 'save the exact touched-up view version')
  assert.deepEqual(ended, [id])
  title('shadow bypass and touch-up keep, remove, undo, cancel, re-extract and VoiceOver confirmation')

  for (const action of ['retake', 'cancel'] as const) {
    const run = await approved(true, port)
    run.flow.chooseResult('cutout')
    run.flow.previewReport({ requestId: id, revision: 1, part: 'cutout', resultRevision: 1, state: 'empty', editable: true })
    assert.equal(run.flow.openTouchUp(), true, 'stray marks can be recovered from an empty extraction')
    assert.equal(run.flow.editCutoutRegion(40, 1), true)
    run.flow[action]()
    run.flow.previewReport({ requestId: id, revision: 1, part: 'cutout', resultRevision: 2, state: 'showing', preview: secondCutout })
    assert.equal(run.flow.state.step, action === 'retake' ? 'check' : 'ended')
    assert.equal(run.flow.confirmResult(activate), false)
    assert.deepEqual(run.ended, [id])
  }
  title('retake and cancel revoke pending touch-up')
}

{
  let refuse = false
  const requests: (readonly number[])[] = []
  const { flow } = await approved(true, {
    editCutout: async (_id, _crop, _prev, _next, edits) => { requests.push(edits); return !refuse },
  })
  const report = (resultRevision: number, state: 'showing' | 'failed' = 'showing') => flow.previewReport({
    requestId: id, revision: 1, part: 'cutout', resultRevision, state, editable: true,
    ...(state === 'showing' && { preview: firstCutout }),
  })
  const draft = () => {
    const state = flow.state
    assert.equal(state.step, 'approved')
    return state.touchUp
  }
  flow.chooseResult('cutout')
  report(1)
  flow.openTouchUp()
  flow.editCutoutRegion(34, 4)
  report(2)
  flow.finishTouchUp()
  flow.openTouchUp()
  flow.editCutoutRegion(80, 1)
  report(3)
  refuse = true
  assert.equal(flow.finishTouchUp(true), true)
  await tick()
  assert.ok(draft().checkpoint, 'a declined restore keeps the earlier draft')
  assert.equal(draft().pending, false)
  refuse = false
  assert.equal(flow.finishTouchUp(true), true)
  report(4, 'failed')
  assert.ok(draft().checkpoint, 'a failed native replacement keeps the checkpoint')
  assert.equal(draft().regions[80], 1)
  assert.equal(flow.finishTouchUp(), false, 'an undrawn draft cannot be accepted')
  assert.equal(flow.confirmResult(activate), false)
  assert.equal(flow.finishTouchUp(true), true)
  assert.equal(requests.at(-1)?.[34], 4)
  assert.equal(requests.at(-1)?.[80], 0)
  report(4)
  assert.equal(draft().pending, true, 'an old acknowledgement cannot finish this restore')
  report(5)
  assert.equal(draft().checkpoint, null, 'the editor closes once the rollback is drawn')
  assert.equal(draft().regions[34], 4)
  assert.equal(draft().regions[80], 0)
  title('cancel retries a declined or failed restore and closes on its native acknowledgement')
}

{
  for (const editable of [false, true]) {
    let edits = 0
    let saved: string | undefined
    const { flow } = await approved(true, { editCutout: async () => { edits += 1; return false } })
    flow.chooseDestination(async (_id, _revision, preview) => { saved = preview; return true })
    flow.chooseResult('cutout')
    flow.previewReport({ requestId: id, revision: 1, part: 'cutout', resultRevision: 1, state: 'showing', preview: firstCutout, editable })
    assert.equal(flow.openTouchUp(), editable, 'a cutout is editable only when native says it has the matte')
    if (editable) {
      assert.equal(flow.editCutoutRegion(0, 1), true)
      await tick()
      assert.equal(flow.state.step === 'approved' && flow.state.resultPreview, firstCutout, 'a refusal preserves the drawn version')
      assert.equal(flow.finishTouchUp(true), true, 'Cancel closes over the unchanged preview')
    } else {
      assert.equal(flow.editCutoutRegion(0, 1), false)
    }
    assert.equal(edits, Number(editable), 'Cancel sends no replacement for an unchanged draft')
    assert.equal(flow.confirmResult(activate), true)
    const state = flow.state
    assert.equal(state.step, 'approved')
    const question = state.recheck!.question
    flow.answerRecheck(question.id, question.answer)
    await tick()
    assert.equal(saved, firstCutout, 'the original cutout remains available for exact-preview approval')
  }
  title('a no-matte cutout and a refused edit keep the original preview usable')
}

{
  const { flow } = await approved(true, { editCutout: async () => true })
  flow.chooseResult('cutout')
  const drawable = { requestId: id, revision: 1, part: 'cutout', resultRevision: 1, state: 'showing', preview: firstCutout } as const
  flow.previewReport({ ...drawable, editable: false })
  const runtime = createHookRuntime()
  const jsx = (type: string, props: Record<string, unknown>) => ({ type, props })
  const { CutoutTouchUpPreview } = loadHookModule<typeof import('../mobile/src/features/reef/CutoutTouchUpPreview.tsx')>(
    'mobile/src/features/reef/CutoutTouchUpPreview.tsx', {
      'react': runtime.React, 'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'Fragment' },
      'react-native': { Pressable: 'Pressable', View: 'View', StyleSheet: { create: (styles: unknown) => styles, absoluteFill: {} } },
      '../../../modules/tracebuddy-ar/src/TraceBuddyPaperReview': { TraceBuddyPaperReviewView: 'PaperReviewView' },
      '../../ui/Button': { Button: 'Button' }, '../../ui/Text': { Text: 'Text' },
      './cutoutTouchUpModel': regions, './paperReviewContract': reviewContract,
    },
  )
  type Element = ReturnType<typeof jsx>
  function render() {
    const state = flow.state
    assert.equal(state.step, 'approved')
    return runtime.render(CutoutTouchUpPreview, { state, flow, width: 330, height: 350, onReviewState() {} })
  }
  function find(node: unknown, predicate: (node: Element) => boolean): Element | undefined {
    if (Array.isArray(node)) {
      for (const child of node) {
        const item = find(child, predicate)
        if (item) return item
      }
    } else if (typeof node === 'object' && node !== null && 'props' in node) {
      const item = node as Element
      return predicate(item) ? item : find(item.props.children, predicate)
    }
  }
  const control = (label: string) => find(render(), ({ props }) => props.label === label || props.accessibilityLabel === label)
  const press = (label: string) => (control(label)!.props.onPress as () => void)()
  const adjust = (label: string) => {
    const field = control(label)!
    assert.equal(field.props.accessibilityRole, 'adjustable')
    ;(field.props.onAccessibilityAction as (event: unknown) => void)({ nativeEvent: { actionName: 'increment' } })
  }
  assert.equal(control('Touch up cutout'), undefined, 'a drawable cutout without a matte has no touch-up button')
  flow.previewReport({ ...drawable, editable: true })
  press('Touch up cutout')
  adjust('Region row, top to bottom')
  assert.deepEqual(control('Region row, top to bottom')?.props.accessibilityValue, { text: 'Row 2 of 12' })
  adjust('Region column, left to right')
  press('Keep region')
  assert.equal(flow.state.step === 'approved' && flow.state.touchUp.regions[13], 1)
  flow.previewReport({ requestId: id, revision: 1, part: 'cutout', resultRevision: 2, state: 'showing', preview: secondCutout, editable: true })
  const view = find(render(), ({ type }) => type === 'PaperReviewView')!
  ;(view.props.onImageFrame as (event: unknown) => void)({ nativeEvent: { requestId: id, x: 45, y: 0, width: 240, height: 350, target: 1 } })
  const tap = find(render(), ({ type }) => type === 'Pressable')!
  ;(tap.props.onPress as (event: unknown) => void)({ nativeEvent: { locationX: 239, locationY: 349 } })
  press('Remove region')
  assert.equal(flow.state.step === 'approved' && flow.state.touchUp.regions[143], 2)
  flow.previewReport({ requestId: id, revision: 1, part: 'cutout', resultRevision: 3, state: 'showing', preview: secondCutout, editable: true })
  press('Smaller area')
  assert.match(String((control('Region row, top to bottom')?.props.accessibilityValue as { text: string }).text), /of 36$/)
  const zoomedTap = find(render(), ({ type }) => type === 'Pressable')!
  assert.ok(Number((zoomedTap.props.style as { width: number }).width) / 36 >= 44, 'zoomed squares meet the adult target')
  press('Remove region')
  assert.equal(flow.state.step === 'approved' && flow.state.touchUp.regions.slice(144).filter((edit) => edit === 2).length, 1,
    'a finer edit only addresses the selected smaller square')
  assert.equal(regions.cutoutRegionAt(-0.01, 0.20), null)
  assert.equal(regions.cutoutRegionAt(1, 1), 143)
  title('labelled VoiceOver adjusters and actual preview taps select the same page regions')
}

{
  for (const [os, reef, paper, cutout, allowed] of [
    ['ios', '1', '1', '1', true],
    ['ios', '1', '0', '1', false],
    ['ios', '0', '1', '1', false],
    ['ios', '1', '1', '0', false],
    ['web', '1', '1', '1', false],
  ] as const) {
    const kit = loadHookModule<typeof import('../mobile/src/devKit')>('mobile/src/devKit.ts',
      { 'react-native': { Platform: { OS: os } } }, {
        __DEV__: false,
        process: { env: { EXPO_PUBLIC_REEF: reef, EXPO_PUBLIC_REEF_PAPER: paper, EXPO_PUBLIC_REEF_CUTOUT: cutout } },
      })
    assert.equal(kit.reefCutoutEnabled, allowed, `flag combination ${[os, reef, paper, cutout]}`)
  }
  const builds = readBuilds()
  assert.equal(builds.production.env?.EXPO_PUBLIC_REEF_CUTOUT, '0')
  assert.ok(builds['family-test'])
  // Only the private family-test build turns cutouts on (with paper photos and the reef, which it needs). Every other
  // profile, made from production or standing alone, keeps them off.
  for (const name of Object.keys(builds)) {
    if (name === 'family-test') continue
    for (const platform of platforms) assert.notEqual(effectiveEnv(builds, name, platform).EXPO_PUBLIC_REEF_CUTOUT, '1', `${name} (${platform})`)
    if (profileChain(builds, name).includes('production')) {
      for (const platform of platforms) assert.equal(effectiveEnv(builds, name, platform).EXPO_PUBLIC_REEF_CUTOUT, '0', `${name} (${platform}) pins cutouts off`)
    }
  }
  for (const platform of platforms) {
    const env = effectiveEnv(builds, 'family-test', platform)
    assert.deepEqual([env.EXPO_PUBLIC_REEF, env.EXPO_PUBLIC_REEF_PAPER, env.EXPO_PUBLIC_REEF_CUTOUT], ['1', '1', '1'], `family-test (${platform}) turns cutouts on`)
  }
  // The EAS build hook repeats this on the build worker, where hosted EAS variables and secrets can override eas.json.
  const mobilePackage = JSON.parse(readFileSync('mobile/package.json', 'utf8'))
  assert.equal(mobilePackage.scripts['eas-build-post-install'], 'node scripts/eas-flag-guard.mjs', 'the build hook runs on every EAS build')
  const { blockedFlags, familyOnlyFlags } = await import('../mobile/scripts/eas-flag-guard.mjs')
  assert.deepEqual(familyOnlyFlags, ['EXPO_PUBLIC_REEF_PAPER', 'EXPO_PUBLIC_REEF_CUTOUT', 'EXPO_PUBLIC_SIDE_FIT'])
  const on = { EXPO_PUBLIC_REEF_PAPER: '1', EXPO_PUBLIC_REEF_CUTOUT: '1', EXPO_PUBLIC_SIDE_FIT: '1' }
  const off = { EXPO_PUBLIC_REEF_PAPER: '0', EXPO_PUBLIC_REEF_CUTOUT: '0', EXPO_PUBLIC_SIDE_FIT: '0' }
  assert.deepEqual(blockedFlags({ EAS_BUILD: 'true', EAS_BUILD_PROFILE: 'production', ...on }), familyOnlyFlags, 'a hosted override on production stops the build')
  assert.deepEqual(blockedFlags({ EAS_BUILD: 'true', EAS_BUILD_PROFILE: 'testflight-2', ...off, EXPO_PUBLIC_REEF_PAPER: '1' }), ['EXPO_PUBLIC_REEF_PAPER'])
  assert.deepEqual(blockedFlags({ EAS_BUILD: 'true', EAS_BUILD_PROFILE: 'store-standalone', ...off, EXPO_PUBLIC_REEF_CUTOUT: '1' }), ['EXPO_PUBLIC_REEF_CUTOUT'])
  assert.deepEqual(blockedFlags({ EAS_BUILD: 'true', ...on }), familyOnlyFlags, 'a build with no profile name is not the family build')
  assert.deepEqual(blockedFlags({ EAS_BUILD: 'true', EAS_BUILD_PROFILE: 'preview' }), familyOnlyFlags, 'an unpinned flag stops the build: an uploaded .env could turn it on')
  assert.deepEqual(blockedFlags({ EAS_BUILD: '1', EAS_BUILD_PROFILE: 'development', ...off, EXPO_PUBLIC_SIDE_FIT: '' }), ['EXPO_PUBLIC_SIDE_FIT'], 'a local EAS build is checked too')
  assert.deepEqual(blockedFlags({ EAS_BUILD: 'true', EAS_BUILD_PROFILE: 'preview', ...off }), [], 'a pinned build passes')
  assert.deepEqual(blockedFlags({ EAS_BUILD: 'true', EAS_BUILD_PROFILE: 'family-test', ...on }), [], 'the family build may turn them on')
  assert.deepEqual(blockedFlags({ EAS_BUILD: 'true', EAS_BUILD_PROFILE: 'production', ...off }), [])
  assert.deepEqual(blockedFlags({ ...on }), [], 'local development is not an EAS build')
  // Metro keys its cache on the inlined EXPO_PUBLIC_ values, so a warm cache from the family build can't carry its flags
  // into another profile's bundle (#258).
  {
    const require = createRequire(import.meta.url)
    const metroPath = path.resolve('mobile/metro.config.js')
    const saved = Object.fromEntries(familyOnlyFlags.map((flag) => [flag, process.env[flag]]))
    const probes = ['EXPO_PUBLIC_ZZ_A', 'EXPO_PUBLIC_ZZ_B']
    const savedProbes = Object.fromEntries(probes.map((name) => [name, process.env[name]]))
    const versionWith = (env: Record<string, string>) => {
      for (const [name, value] of Object.entries(env)) process.env[name] = value
      delete require.cache[metroPath]
      return (require(metroPath) as { cacheVersion: string }).cacheVersion
    }
    const flagsAt = (value: string) => Object.fromEntries(familyOnlyFlags.map((flag) => [flag, value]))
    try {
      const familyVersion = versionWith({ ...flagsAt('1'), [probes[0]]: 'x', [probes[1]]: 'y' })
      const storeVersion = versionWith({ ...flagsAt('0'), [probes[0]]: 'x', [probes[1]]: 'y' })
      assert.notEqual(familyVersion, storeVersion, 'a change of trial flags changes the Metro cache key')
      const entries = (version: string) => new Map(JSON.parse(JSON.parse(version)[1]) as [string, string][])
      for (const flag of familyOnlyFlags) assert.deepEqual([entries(familyVersion).get(flag), entries(storeVersion).get(flag)], ['1', '0'], flag)
      // Values that contain the separators of a naive join can't make two environments share a key (#258 round 4).
      const withJoin = { ...flagsAt('0'), [probes[0]]: 'x&EXPO_PUBLIC_ZZ_B=y' }
      delete process.env[probes[1]]
      const joined = versionWith(withJoin)
      const split = versionWith({ ...flagsAt('0'), [probes[0]]: 'x', [probes[1]]: 'y' })
      assert.notEqual(joined, split, 'two different environments never share a cache key')
    } finally {
      for (const [name, value] of Object.entries({ ...saved, ...savedProbes })) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
      delete require.cache[metroPath]
    }
  }
  // The app has no Babel config of its own (babel-preset-expo's default), so nothing can rewrite or reload the trial flags
  // after the build hook has checked them. Adding one means revisiting this check and the hook (#258).
  for (const name of ['babel.config.js', 'babel.config.cjs', 'babel.config.mjs', 'babel.config.ts', 'babel.config.cts', 'babel.config.mts',
    'babel.config.json', '.babelrc', '.babelrc.js', '.babelrc.cjs', '.babelrc.mjs', '.babelrc.ts', '.babelrc.cts', '.babelrc.mts',
    '.babelrc.json']) {
    assert.ok(!existsSync(path.join('mobile', name)), `mobile/${name}: no Babel config, so the trial flags stay as the hook checked them`)
  }
  assert.equal(JSON.parse(readFileSync('mobile/package.json', 'utf8')).babel, undefined, 'and none in mobile/package.json')
  // Every profile other than the family build pins all three to "0" in eas.json, so it passes the hook as written, and an
  // uploaded .env can't turn them on (a set variable wins over .env).
  for (const name of Object.keys(builds)) {
    for (const platform of platforms) {
      const env = effectiveEnv(builds, name, platform)
      if (name !== 'family-test') assert.deepEqual(familyOnlyFlags.map((flag) => env[flag]), ['0', '0', '0'], `${name} (${platform}) pins the trial flags off`)
      assert.deepEqual(blockedFlags({ EAS_BUILD: 'true', EAS_BUILD_PROFILE: name, ...env }), [], `${name} (${platform}) passes the build hook as written`)
    }
  }
  const review = readFileSync('mobile/src/features/reef/PaperReviewScreen.tsx', 'utf8')
  const art = readFileSync('mobile/src/features/reef/usePostcardPixels.ts', 'utf8')
  assert.match(review, /cutoutAvailable = Boolean\(reefCutoutEnabled && paperReviewModule\?\.selectPaperResult/)
  assert.match(art, /kind === 'cutout' && !reefCutoutEnabled/, 'the cutout flag controls lookup')
  assert.match(art, /if \(blocked [^\n]*\) return[\s\S]+?api\?\.readCutoutURL/, 'blocked artwork never reaches native')
  title('flag dependencies and effective release profiles')
}

const cutout = { id, checksum: 'c'.repeat(64), kind: 'cutout' } as const
const plain = { id: page, checksum: 'a'.repeat(64) }
const broken = { ...cutout, kind: 'rawCameraPhoto' }
const sceneWith = (card: postcard.ReefPostcard) => record.serializeReefScene(record.emptySlots, { postcards: [card, null], recovery: [] })

{
  assert.deepEqual(postcard.readPostcard(cutout), cutout)
  assert.throws(() => postcard.readPostcard(broken))
  assert.throws(() => postcard.readPostcard({ ...cutout, uri: 'file:///private/photo.jpg' }))
  assert.equal(JSON.parse(sceneWith(cutout)).version, 8)
  assert.equal(JSON.parse(sceneWith(plain)).version, 5)
  assert.deepEqual(record.parseScene(sceneWith(cutout)).paper?.postcards, [cutout, null])
  assert.equal(record.parseScene(sceneWith(cutout).replace('"version":8', '"version":5')).unreadable, true)
  assert.equal(record.parseScene(sceneWith(cutout).replace('cutout', broken.kind)).unreadable, true)
  assert.equal(record.parseScene(sceneWith(cutout).replace('"version":8', '"version":99')).newer, true)
  assert.equal(record.isDamagedLegacyReef(sceneWith(cutout)), false)
  title('versioned cutout references and unknown records fail closed')
}

{
  let setting: string | null = null
  let stored: string | null = null
  const publications: (string | null)[] = []
  const settings = {
    getItem: async () => setting,
    setItem: async (_key: string, value: string) => { setting = value },
  }
  const file = {
    existing: async () => stored,
    read: async () => {
      const scene = record.parseScene(stored, true)
      const attach = (ref: postcard.ReefPostcard | null) => ref?.id === id ? cutout : ref
      if (!scene.paper) return stored ?? ''
      const [first, second] = scene.paper.postcards
      return record.serializeReefScene(scene.slots, { postcards: [attach(first), attach(second)],
        recovery: scene.paper.recovery.map((ref) => attach(ref) ?? ref) })
    },
    write: async (value: string, request: string | null) => {
      assert.equal(record.parseScene(value, true).unreadable, undefined)
      assert.equal(JSON.parse(value).version, 5, 'native receives rollback-readable v5 bytes')
      stored = value
      publications.push(request)
      return true
    },
  }
  const storage = createReefScenePersistence(settings, keys.reefSceneKey, file)
  const reef = loadHookModule<typeof import('../mobile/src/data/reefScene')>('mobile/src/data/reefScene.ts', {
    './nativeStorage': {
      previousWorkStorage: { queuePreviousWorkWrite: <T>(fn: () => Promise<T>) => fn() },
      readStoredReef: storage.readSnapshot,
      readStoredReefInQueue: storage.readSnapshot,
      writeLocalSettingInQueue: (_key: string, value: string, current: () => boolean, request: string, dropping: string) =>
        storage.write(value, current, request, undefined, dropping),
      removePostcardFilesInQueue: async () => true,
    },
    './previousWork': {},
    './reefCrew': { carryReefCrewInQueue: async () => true },
    './reefSceneRecord': record,
    './reefPostcardRecord': postcard,
    './reefSnapshot': snapshot,
    './storageKeys': keys,
  })
  const current = () => true
  const read = reef.readReefScene
  assert.equal(await reef.changeReefPostcard(await read(), 0, { kind: 'keep', postcard: cutout }, current), true)
  assert.equal(setting, postcardScenePointer)
  assert.deepEqual(publications, [null, id])
  assert.deepEqual((await read()).paper?.postcards, [cutout, null])

  assert.equal(await reef.changeReefPostcard(await read(), 0, { kind: 'remove', id }, current), true)
  assert.deepEqual((await read()).paper?.recovery, [cutout])
  assert.deepEqual((await read()).paper?.postcards, [null, null])
  assert.equal(await reef.changeReefPostcard(await read(), 1, { kind: 'restore', id }, current), true)
  assert.deepEqual((await read()).paper?.recovery, [])
  assert.deepEqual((await read()).paper?.postcards, [null, cutout])
  assert.equal(await reef.changeReefPostcard(await read(), 1, { kind: 'remove', id }, current), true)
  const beforeErase = await read()
  assert.equal(await reef.changeReefPostcard(beforeErase, 0, { kind: 'erase', id }, () => false), false)
  assert.deepEqual((await read()).paper?.recovery, [cutout])
  assert.equal(await reef.changeReefPostcard(beforeErase, 0, { kind: 'erase', id }, current), true)
  assert.deepEqual((await read()).paper?.recovery, [])
  assert.equal(JSON.parse(stored ?? "").version, 5)
  title('cutout removal, restore, permanent removal, and bridge version after erasure')
}

{
  let setting = postcardScenePointer
  const prior = record.serializeReefScene(record.emptySlots, { postcards: [cutout, null], recovery: [] }, true)
  const writes: string[] = []
  const storage = createReefScenePersistence({
    getItem: async () => setting,
    setItem: async (_key, value) => { setting = value; writes.push(value) },
  }, keys.reefSceneKey, {
    existing: async () => prior,
    read: async () => sceneWith(cutout),
    write: async (value) => { writes.push(value); return true },
  })
  const invalid = sceneWith(cutout).replace('"kind":"cutout"', '"kind":"cutout","uri":"file:///original.jpg"')
  await assert.rejects(storage.write(invalid), { name: 'ReefRecordRefusedError' })
  const invalidRaw = sceneWith(cutout).replace('"version":8', '"version":5')
  const unsafe = createReefScenePersistence({ getItem: async () => postcardScenePointer, setItem: async () => {} }, keys.reefSceneKey, {
    existing: async () => invalidRaw,
    read: async () => sceneWith(cutout),
    write: async () => true,
  })
  assert.ok(record.parseScene(await unsafe.read()).damaged, 'a valid enriched read cannot hide a malformed disk record')
  await assert.rejects(storage.write(sceneWith(cutout).padEnd(record.maxPostcardSceneLength + 1)), { name: 'ReefRecordRefusedError' })
  assert.equal(await storage.write(sceneWith(plain)), false, 'no write can drop a named cutout')
  assert.deepEqual(writes, [], 'the exact-readback and containment refusals happen before any write')
  title('invalid and oversized kind-bearing records and lost cutout references fail before publication')
}
