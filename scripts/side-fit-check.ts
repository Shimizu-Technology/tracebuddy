import assert from 'node:assert/strict'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'

import type { PageOrientation, Point, Size } from '../mobile/src/features/paper/paperModel'
import { resolvePicture } from '../mobile/src/data/catalog'
import { problemCopy } from '../mobile/src/features/sideFit/sideFitCopy'
import {
  edgeMargin, fitProblem, frameRect, frameToView, invert, likelyOrientation, loupe, loupeCenter, loupePicture, pageSize,
  pageTransform, project, sheetShape, shownFrame, spareCorner, typicalFieldOfView, viewToFrame,
} from '../mobile/src/features/sideFit/sideFitGeometry'
import type { Corners, FitProblem, PaperSize } from '../mobile/src/features/sideFit/sideFitGeometry'
import { panelWidth, sideFitLayout } from '../mobile/src/features/sideFit/sideFitLayout'
import {
  checkAgain, draftProblem, fittedCorners, flipPicture, newDraft, parseDraft, previousStep, refit, serializeDraft, setCorner, setSize, shownStep,
  stepDraftFade, turnPage, undoCorner,
} from '../mobile/src/features/sideFit/sideFitModel'
import type { SideFitDraft, SideFitView } from '../mobile/src/features/sideFit/sideFitModel'
import { cornerMap, cornerMapPoints, recommendedPose, seePagePoint, seeSheet, standHeight } from '../mobile/src/features/sideFit/sideFitPose'
import type { Hand, Pose } from '../mobile/src/features/sideFit/sideFitPose'
import { createSideFitStore } from '../mobile/src/features/sideFit/sideFitStore'
import { outlinePaths, readOutlines } from '../mobile/src/features/sideFit/warpSvg'
import { effectiveEnv, platforms, readBuilds } from './eas-profiles'
import * as nativeCameraModule from '../mobile/src/features/paper/nativeCamera'
import * as sideFitModel from '../mobile/src/features/sideFit/sideFitModel'
import * as sideFitStoreModule from '../mobile/src/features/sideFit/sideFitStore'
import { sideFitDiscardKey, sideFitKey } from '../mobile/src/data/storageKeys'
import * as paperModelModule from '../mobile/src/features/paper/paperModel'
import { fitArt } from '../mobile/src/features/paper/paperModel'
import * as paperThemeModule from '../mobile/src/features/paper/paperTheme'
import * as themeModule from '../mobile/src/ui/theme'
import * as sideFitCopyModule from '../mobile/src/features/sideFit/sideFitCopy'
import * as sideFitGeometryModule from '../mobile/src/features/sideFit/sideFitGeometry'
import * as sideFitLayoutModule from '../mobile/src/features/sideFit/sideFitLayout'
import * as sideFitPoseModule from '../mobile/src/features/sideFit/sideFitPose'
import * as warpSvgModule from '../mobile/src/features/sideFit/warpSvg'
import * as uprightGeometryModule from '../mobile/src/features/sideFit/uprightGeometry'
import * as pageCheckModule from '../mobile/src/features/sideFit/pageCheck'
import * as pageCheckCopyModule from '../mobile/src/features/sideFit/pageCheckCopy'
import * as traceModeModule from '../mobile/src/features/sideFit/traceMode'
import * as followGuideModule from '../mobile/src/features/sideFit/followGuide'
import * as traceGuardModule from '../mobile/src/features/sideFit/traceGuard'
import * as traceGuardCopyModule from '../mobile/src/features/sideFit/traceGuardCopy'
import * as pauseCueLayoutModule from '../mobile/src/features/sideFit/pauseCueLayout'
import { angledToUpright, pageToUpright, unitToFrame, uprightMargin, uprightPage, uprightToAngled } from '../mobile/src/features/sideFit/uprightGeometry'
import { frameReportMs } from '../mobile/src/features/sideFit/useFitReport'
import { uprightStartMs } from '../mobile/src/features/sideFit/useUpright'
import { nativeEnv, recordRoot, replayRoot, withinTurns } from './native-storage-fakes'
import { createFakeTimers, createHookRuntime, loadHookModule, shared, stubbedModules, ticks } from './paper-hook-harness'

// The private side fit (#114). Synthetic geometry only: real paper, lenses and hands need the devices.

const near = (actual: number, expected: number, within: number, message: string) =>
  assert.ok(Math.abs(actual - expected) <= within, `${message}: ${actual} is not within ${within} of ${expected}`)
const nearPoint = (actual: Point, expected: Point, within: number, message: string) => {
  near(actual.x, expected.x, within, `${message} (x)`)
  near(actual.y, expected.y, within, `${message} (y)`)
}
const sizes: PaperSize[] = ['letter', 'a4']
const orientations: PageOrientation[] = ['portrait', 'landscape']
const reason = (problem: FitProblem | { reason: 'turned' } | null) => problem?.reason ?? null
const phone = { width: 390, height: 844 }

// 1. The research spike's synthetic poses (75ef23f, research/p3-side-view/homography.ts, cornersPx over its 1440 by
//    1920 frame). The projector here was written separately, so agreement checks both.
{
  const spike: [string, PaperSize, PageOrientation, Partial<Pose>, Hand, 'phone' | 'tablet', number[][], number][] = [
    ['recommended Letter, right hand', 'letter', 'portrait', {}, 'right', 'phone', [[0.1201, 0.4081], [0.5471, 0.2945], [0.9799, 0.6161], [0.4119, 0.8846]], 38.2],
    ['recommended at 21 cm', 'letter', 'portrait', { offsetMm: 210 }, 'right', 'phone', [[0.113, 0.4047], [0.548, 0.2867], [0.9874, 0.62], [0.4108, 0.8961]], 36.9],
    ['recommended Letter, left hand', 'letter', 'portrait', {}, 'left', 'phone', [[0.4529, 0.2945], [0.8799, 0.4081], [0.5881, 0.8846], [0.0201, 0.6161]], 38.2],
    ['A4 at 30 cm', 'a4', 'portrait', { heightMm: 300 }, 'right', 'phone', [[0.1338, 0.398], [0.5322, 0.2886], [0.967, 0.6301], [0.4418, 0.8822]], 36.3],
    ['wide Letter', 'letter', 'landscape', {}, 'right', 'phone', [[0.0637, 0.4652], [0.6356, 0.3051], [0.9737, 0.5377], [0.2572, 0.849]], 38.2],
    ['wide A4 at 30 cm', 'a4', 'landscape', { heightMm: 300 }, 'right', 'phone', [[0.0616, 0.4756], [0.6498, 0.3034], [0.9623, 0.5258], [0.2435, 0.8367]], 36.3],
    ['iPad, Letter', 'letter', 'portrait', {}, 'right', 'tablet', [[0.1048, 0.402], [0.5502, 0.2753], [0.9773, 0.6183], [0.4171, 0.8709]], 36.3],
  ]
  for (const [name, size, orientation, change, hand, device, expected, tilt] of spike) {
    const pose = { ...recommendedPose(hand, device), ...change }
    const corners = seeSheet(size, orientation, pose)
    corners.forEach((corner, index) => nearPoint(corner, { x: expected[index][0], y: expected[index][1] }, 0.0015, `${name}, corner ${index + 1}`))
    assert.equal(fitProblem(corners, pose, size, orientation), null, `${name} is a good fit`)
    const shape = sheetShape(corners, pose, pageSize(size, orientation))!
    near(shape.tilt, tilt, 0.1, `${name}: the tilt comes back from the corners`)
    near(shape.stretch, 1, 1e-9, `${name}: the sheet has its true shape`)
  }
  // Why the instructions say to stand the phone upright: sideways, the same spot cuts off the corner nearest the child.
  assert.equal(reason(fitProblem(seeSheet('letter', 'portrait', recommendedPose('right', 'phone', 4 / 3)), recommendedPose('right', 'phone', 4 / 3), 'letter', 'portrait')), 'clipped')
  // The same corners when the phone doesn't say how wide its lens sees.
  const corners = seeSheet('letter', 'portrait', recommendedPose('right', 'phone'))
  assert.equal(fitProblem(corners, { aspect: 3 / 4, fieldOfView: typicalFieldOfView }, 'letter', 'portrait'), null)
}

// 2. Letter and A4, tall and wide, both hands and both devices: the transform puts every page point where the camera
//    sees it, near and far, and back; the right way up is recognized and the other one refused.
for (const size of sizes) for (const orientation of orientations) for (const hand of ['right', 'left'] as const) for (const device of ['phone', 'tablet'] as const) {
  const name = `${size} ${orientation}, ${hand} hand, ${device}`
  const pose = { ...recommendedPose(hand, device), heightMm: standHeight[device].mm }
  const page = pageSize(size, orientation)
  const corners = seeSheet(size, orientation, pose)
  const transform = pageTransform(corners, page)!
  const back = invert(transform)!
  for (const u of [0, 0.2, 0.5, 0.8, 1]) for (const v of [0, 0.2, 0.5, 0.8, 1]) {
    const point = { x: u * page.width, y: v * page.height }
    nearPoint(project(transform, point), seePagePoint(point, page, pose), 1e-9, `${name}: page point ${u}, ${v}`)
    nearPoint(project(back, project(transform, point)), point, 1e-6, `${name}: and back`)
  }
  assert.equal(fitProblem(corners, pose, size, orientation), null, name)
  assert.equal(likelyOrientation(corners, pose, size), orientation, `${name} is recognized`)
  const other = orientation === 'portrait' ? 'landscape' : 'portrait'
  assert.equal(reason(fitProblem(corners, pose, size, other)), 'wrongShape', `${name} is not ${other}`)
}
assert.deepEqual(pageSize('letter', 'portrait'), { width: 215.9, height: 279.4 })
assert.deepEqual(pageSize('letter', 'landscape'), { width: 279.4, height: 215.9 })
assert.deepEqual(pageSize('a4', 'portrait'), { width: 210, height: 297 })
assert.deepEqual(pageSize('a4', 'landscape'), { width: 297, height: 210 })
{
  // Letter and A4 look too alike to tell apart by finger: either choice fits, and the caregiver confirms it.
  const pose = { ...recommendedPose('right', 'phone'), heightMm: 300 }
  assert.equal(fitProblem(seeSheet('a4', 'portrait', pose), pose, 'letter', 'portrait'), null)
}

// 3. Corners that can't be a fit, each with its own reason.
const pose = recommendedPose('right', 'phone')
const good = seeSheet('letter', 'portrait', pose)
const replace = (index: number, point: Point) => good.map((corner, at) => (at === index ? point : corner)) as unknown as Corners
const problemOf = (corners: Corners, optics = pose) => fitProblem(corners, optics, 'letter', 'portrait')
{
  assert.deepEqual(problemOf(replace(2, { x: 1.02, y: 0.6 })), { reason: 'clipped', corner: 2 })
  assert.deepEqual(problemOf(replace(0, { x: edgeMargin / 2, y: 0.4 })), { reason: 'clipped', corner: 0 }, 'on the very edge counts')
  assert.deepEqual(problemOf(replace(1, { x: 0.5, y: Number.NaN })), { reason: 'clipped', corner: 1 })
  assert.deepEqual(problemOf([good[0], good[2], good[1], good[3]]), { reason: 'crossed' })
  assert.deepEqual(problemOf([good[1], good[0], good[2], good[3]]), { reason: 'crossed' })
  const middle = { x: (good[0].x + good[2].x) / 2, y: (good[0].y + good[2].y) / 2 }
  for (const index of [0, 1, 2, 3]) {
    const inside = { x: middle.x + (middle.x - good[index].x) * 0.2, y: middle.y + (middle.y - good[index].y) * 0.2 }
    assert.deepEqual(problemOf(replace(index, inside)), { reason: 'dented', corner: index }, `corner ${index + 1} pushed into the sheet`)
  }
  assert.deepEqual(problemOf(replace(1, { x: (good[0].x + good[2].x) / 2, y: (good[0].y + good[2].y) / 2 })), { reason: 'dented', corner: 1 }, 'three in a line')
  assert.deepEqual(problemOf(replace(1, good[0])), { reason: 'dented', corner: 1 }, 'two corners on one spot')
  // The spike's validateQuad accepted this one. It would show the Fish as in a mirror.
  assert.deepEqual(problemOf([good[0], good[3], good[2], good[1]]), { reason: 'backwards' })
  const far = { ...pose, heightMm: 1120, offsetMm: 880 }
  assert.equal(reason(problemOf(seeSheet('letter', 'portrait', far), far)), 'small')
  // The spike's 60 degree stress pose: fully in the picture, and too squashed to trace.
  const low: Pose = { heightMm: 250, offsetMm: 433, azimuthDeg: 180, fieldOfView: 71.6, aspect: 4 / 3 }
  assert.equal(reason(problemOf(seeSheet('letter', 'portrait', low), low)), 'steep')
  const bent = replace(2, { x: good[2].x - 0.1, y: good[2].y - 0.1 })
  assert.equal(reason(problemOf(bent)), 'wrongShape')
  // What four points can't tell: this corner is well off, and still looks like a sheet from another spot. The
  // caregiver sees the Fish miss the paper, so confirming stays a step of its own.
  assert.equal(problemOf(replace(3, { x: good[3].x + 0.1, y: good[3].y })), null)
  // A finger is off by a few points, and that must still pass.
  for (const [index, dx, dy] of [[0, 0.012, -0.01], [1, -0.012, 0.01], [3, 0.012, 0.01]]) {
    assert.equal(problemOf(replace(index, { x: good[index].x + dx, y: good[index].y + dy })), null, `corner ${index + 1} a little off`)
  }
  for (const corners of [replace(2, { x: 1.02, y: 0.6 }), bent, [good[0], good[2], good[1], good[3]] as unknown as Corners]) {
    const copy = problemCopy(problemOf(corners)!, newDraft)
    assert.ok(copy.title.length > 0 && copy.title.length <= 48 && copy.line.length <= 110, 'short')
  }
}

// 4. One mapping for touches, loupe and overlay, whole picture ('fit') and cropped ('fill').
{
  const tall = 3 / 4
  const fit = frameRect(phone, tall, 'fit')
  assert.deepEqual(fit, { x: 0, y: 162, width: 390, height: 520 }, 'the whole picture, with bars above and below')
  const fill = frameRect(phone, tall, 'fill')
  near(fill.width, 633, 1e-9, 'On paper\'s preview is wider than the phone')
  near(fill.x, -121.5, 1e-9, 'and runs off both sides')
  near(1 - phone.width / fill.width, 0.384, 0.001, 'losing 38% of its width')
  const fifteenProMax = { width: 430, height: 932 }
  near(1 - fifteenProMax.width / frameRect(fifteenProMax, tall, 'fill').width, 0.385, 0.001, 'as the spike says')
  // The test iPads. The spike's 7% is the iPad Air 4; the iPad mini 6 loses nearly twice that.
  const crop = (screen: Size) => 1 - screen.width / frameRect(screen, tall, 'fill').width
  near(crop({ width: 820, height: 1180 }), 0.073, 0.001, 'iPad Air 4')
  near(crop({ width: 744, height: 1133 }), 0.124, 0.001, 'iPad mini 6')
  // Why the crop matters: the recommended pose has corners that a filled phone screen doesn't show.
  const visible = (corner: Point, frame: typeof fill) => {
    const { x, y } = frameToView(corner, frame)
    return x >= 0 && x <= phone.width && y >= 0 && y <= phone.height
  }
  assert.deepEqual(good.map((corner) => visible(corner, fit)), [true, true, true, true])
  assert.deepEqual(good.map((corner) => visible(corner, fill)), [false, true, false, true])

  const views: Size[] = [phone, { width: 390, height: 443 }, { width: 844, height: 390 }, { width: 880, height: 960 }, { width: 744, height: 600 }]
  for (const view of views) for (const aspect of [3 / 4, 4 / 3]) for (const framing of ['fit', 'fill'] as const) {
    const frame = frameRect(view, aspect, framing)
    near(frame.width / frame.height, aspect, 1e-9, 'never stretched')
    near(frame.x * 2 + frame.width, view.width, 1e-9, 'centred')
    near(frame.y * 2 + frame.height, view.height, 1e-9, 'centred')
    const inside = frame.width <= view.width + 1e-9 && frame.height <= view.height + 1e-9
    const covering = frame.width >= view.width - 1e-9 && frame.height >= view.height - 1e-9
    assert.ok(framing === 'fit' ? inside : covering)
    for (const touch of [{ x: 12, y: 300 }, { x: 200, y: 40 }, { x: view.width, y: view.height }]) {
      const corner = viewToFrame(touch, frame)
      nearPoint(frameToView(corner, frame), touch, 1e-9, 'a corner is drawn where it was touched')
      // Loupe: what is under the finger's corner lies under the cross, enlarged evenly.
      const picture = loupePicture(touch, frame)
      nearPoint(frameToView(corner, picture), { x: loupe.radius, y: loupe.radius }, 1e-6, 'the loupe centres on the corner')
      near(picture.width / frame.width, loupe.zoom, 1e-9, 'enlarged')
    }
    const center = loupeCenter({ x: 3, y: 5 }, view)
    assert.ok(center.x >= loupe.radius && center.y >= loupe.radius, 'the loupe stays whole near a corner of the view')
  }
  for (const finger of [{ x: 195, y: 300 }, { x: 10, y: 300 }, { x: 380, y: 20 }, { x: 20, y: 20 }, { x: 195, y: 90 }]) {
    const center = loupeCenter(finger, { width: 390, height: 443 })
    assert.ok(Math.hypot(center.x - finger.x, center.y - finger.y) >= loupe.radius, `the finger at ${finger.x}, ${finger.y} doesn't cover the cross`)
  }
  assert.ok(viewToFrame({ x: 195, y: 100 }, fit).y < 0, 'a touch on the bar is off the picture, not clamped onto it')
  // A drag carries the finger past the camera's bottom edge (#174): the loupe stays whole inside the view.
  assert.deepEqual(loupeCenter({ x: 195, y: 520 }, { width: 390, height: 443 }), { x: 195, y: 443 - loupe.radius })
  for (const finger of [{ x: 195, y: 520 }, { x: 10, y: 900 }, { x: 380, y: 444 }, { x: -40, y: -40 }, { x: 500, y: 30 }]) {
    const center = loupeCenter(finger, { width: 390, height: 443 })
    assert.ok(center.x >= loupe.radius && center.x <= 390 - loupe.radius, `the loupe for ${finger.x}, ${finger.y} is inside across`)
    assert.ok(center.y >= loupe.radius && center.y <= 443 - loupe.radius, `the loupe for ${finger.x}, ${finger.y} is inside up and down`)
  }

  // The native answer is used as it is for the size it was given for, and refitted for any other size.
  const native = { frame: { x: 0, y: 161.67, width: 390, height: 520.67 }, view: phone, fieldOfView: 71 }
  assert.equal(shownFrame(native, phone), native.frame)
  const resized = shownFrame(native, { width: 390, height: 443 })
  near(resized.height, 443, 1e-9, 'a taller panel: the same picture, smaller')
  near(resized.width / resized.height, 390 / 520.67, 1e-9, 'with the native shape')
}

// 5. Marking: order, Undo, one corner at a time, and moving one without the others.
const view: SideFitView = { aspect: pose.aspect, fieldOfView: pose.fieldOfView, turn: 'portrait' }
const marking: SideFitDraft = { ...newDraft, step: 'mark' }
const mark = (corners: readonly Point[], from = marking) => corners.reduce((draft, corner, index) => setCorner(draft, index, corner, view).draft, from)
{
  assert.equal(newDraft.size, 'letter', 'Letter first')
  assert.equal(setCorner(newDraft, 0, good[0], view).draft, newDraft, 'no corners before the camera step')
  const three = mark(good.slice(0, 3))
  assert.equal(three.step, 'mark')
  assert.equal(setCorner(marking, 2, good[2], view).draft, marking, 'corners come in order')
  const four = mark(good)
  assert.equal(four.step, 'confirm', 'the fourth good corner goes on by itself')
  assert.equal(four.orientation, 'portrait')
  assert.deepEqual(fittedCorners(four, view), good)
  assert.deepEqual(undoCorner(four), three, 'Undo takes back only the last one')
  assert.deepEqual(mark([good[3]], undoCorner(four)).corners.length, 3, 'and a wrong index changes nothing')
  assert.deepEqual(setCorner(undoCorner(four), 3, good[3], view).draft, four)
  assert.equal(undoCorner(mark([good[0]])).turn, null)

  // A new corner off the picture means the phone has to move (#174). Every corner marked so far would then be in the
  // wrong place, so they all go and the words say to mark all four again.
  const clipped = setCorner(three, 3, { x: 0.4, y: 1.1 }, view)
  assert.deepEqual(clipped.draft, refit(three))
  assert.deepEqual([clipped.draft.corners, clipped.draft.step, clipped.draft.turn], [[], 'mark', null])
  assert.deepEqual(clipped.problem, { reason: 'clipped', corner: 3 })
  assert.match(problemCopy(clipped.problem!, three).line, /Raise the phone .*mark all four corners again/)
  const first = setCorner(marking, 0, { x: -0.1, y: 0.5 }, view)
  assert.deepEqual([first.draft, first.problem], [marking, { reason: 'clipped', corner: 0 }], 'with nothing marked, nothing to clear')
  // Each problem that says to move the phone also says that all four corners are marked again, and how.
  for (const problem of [{ reason: 'small' }, { reason: 'steep' }] as const) {
    assert.match(problemCopy(problem, four).line, /tap Refit and mark all four corners again/, problem.reason)
  }

  // A misplaced corner: refused with a reason, then moved. No restart, and the others don't change.
  const wrong = setCorner(three, 3, good[0], view)
  assert.equal(wrong.draft.step, 'mark')
  assert.ok(wrong.problem)
  assert.equal(fittedCorners(wrong.draft, view), null, 'and no Fish is shown on it')
  const fixed = setCorner(wrong.draft, 3, good[3], view)
  assert.equal(fixed.problem, null)
  assert.deepEqual(fixed.draft.corners, good)
  const moved = setCorner(four, 1, { x: good[1].x + 0.01, y: good[1].y }, view).draft
  assert.equal(moved.step, 'confirm', 'fixing a corner while confirming stays there')
  assert.deepEqual([0, 2, 3].map((index) => moved.corners[index]), [0, 2, 3].map((index) => good[index]))
  const off = setCorner(four, 1, { x: 0.5, y: -0.1 }, view)
  assert.equal(off.draft, four, 'dragged off the picture: it goes back')
  assert.deepEqual(off.problem, { reason: 'dragged', corner: 1 }, 'and the phone needn\'t move')
  assert.doesNotMatch(problemCopy(off.problem!, four).line, /phone/)
  assert.equal(setCorner(three, 1, { x: 0.5, y: -0.1 }, view).draft, three, 'also before the fourth: the others stay')
  const tracing: SideFitDraft = { ...four, step: 'trace' }
  assert.equal(setCorner(tracing, 1, { x: 0.5, y: 0.5 }, view).draft, tracing, 'a child\'s touch moves nothing while tracing')

  // Wide paper is recognized, for both sizes, and size and orientation keep the same marked corners.
  const wide = seeSheet('a4', 'landscape', { ...pose, heightMm: 300 })
  const wideDraft = mark(wide)
  assert.equal(wideDraft.orientation, 'landscape')
  assert.equal(wideDraft.step, 'confirm')
  const a4 = setSize(wideDraft, 'a4', view)
  assert.deepEqual([a4.size, a4.orientation, a4.corners], ['a4', 'landscape', wideDraft.corners])
  assert.equal(draftProblem(a4, view), null)
  for (const turned of [turnPage(a4, 'portrait'), flipPicture(a4)]) {
    assert.equal(draftProblem(turned, view), null, 'the turned picture still fits the same sheet')
    assert.notDeepEqual(turned.corners, a4.corners)
    assert.deepEqual([...turned.corners].sort((a, b) => a.x - b.x), [...a4.corners].sort((a, b) => a.x - b.x))
  }
  assert.equal(turnPage(a4, 'portrait').orientation, 'portrait')
  assert.equal(flipPicture(a4).orientation, 'landscape')
  assert.equal(turnPage(a4, 'landscape'), a4)
  assert.deepEqual(turnPage(turnPage(a4, 'portrait'), 'landscape'), a4, 'there and back is the same way up')
  assert.deepEqual(flipPicture(flipPicture(a4)), a4)

  // Turning the phone moves the camera: nothing shows, and no corner goes down, until it is turned back or refit.
  const turnedView: SideFitView = { aspect: 4 / 3, fieldOfView: pose.fieldOfView, turn: 'landscapeLeft' }
  assert.equal(reason(draftProblem(four, turnedView)), 'turned')
  assert.equal(fittedCorners(four, turnedView), null)
  assert.equal(setCorner(four, 0, good[0], turnedView).draft, four)
  assert.equal(reason(draftProblem(four, { ...view, turn: 'portraitUpsideDown' })), 'turned', 'upside down has the same shape and is still a turn')
  const again = refit({ ...a4, fade: 0.3, hand: 'left' })
  assert.deepEqual(again, { ...newDraft, step: 'mark', size: 'a4', hand: 'left', fade: 0.3 })
  assert.equal(setCorner(again, 0, good[0], turnedView).draft.turn, 'landscapeLeft')
}

// 6. Steps: the camera question comes from this flow, only when it is needed, and Back goes one step at a time.
assert.equal(shownStep('sheet', false), 'sheet')
assert.equal(shownStep('stand', false), 'stand')
for (const step of ['find', 'mark', 'confirm', 'trace'] as const) {
  assert.equal(shownStep(step, false), 'camera', `${step} asks first, also after Camera was turned off in Settings`)
  assert.equal(shownStep(step, true), step)
}
assert.deepEqual((['trace', 'confirm', 'mark', 'stand', 'sheet'] as const).map((step) => previousStep(step)), ['confirm', 'mark', 'stand', 'sheet', null])
// Where the page check is qualified (#117), it sits between the stand and marking.
assert.deepEqual((['trace', 'confirm', 'mark', 'find', 'stand', 'sheet'] as const).map((step) => previousStep(step, true)), ['confirm', 'mark', 'find', 'stand', 'sheet', null])
{
  let draft = mark(good)
  for (let press = 0; press < 20; press += 1) draft = stepDraftFade(draft, -1)
  assert.equal(draft.fade, 0.15, 'the Fish never fades away completely')
  for (let press = 0; press < 20; press += 1) draft = stepDraftFade(draft, 1)
  assert.equal(draft.fade, 1)
}

// 7. Keeping a fit: Back and reopening go on from it, checked again. A discarded one never comes back, also when
//    storage is slow or failing.
{
  const four = mark(good)
  assert.deepEqual(parseDraft(serializeDraft(four)), four)
  assert.equal(parseDraft(serializeDraft({ ...four, step: 'trace' }))?.step, 'confirm', 'never straight back to tracing')
  assert.equal(checkAgain({ ...four, step: 'trace' }).step, 'confirm')
  assert.equal(checkAgain(four), four)
  const two = mark(good.slice(0, 2))
  assert.deepEqual(parseDraft(serializeDraft(two)), two)
  const damaged = [null, '', '{', 'null', '[]', '{}', JSON.stringify({ ...four }),
    serializeDraft({ ...two, step: 'confirm' }), serializeDraft({ ...four, turn: null }), serializeDraft({ ...four, corners: [...good, good[0]] }),
    serializeDraft({ ...four, corners: [...good.slice(0, 3), { x: 4, y: 0 }] }), serializeDraft({ ...four, size: 'a5' as PaperSize })]
  for (const raw of damaged) assert.equal(parseDraft(raw), null, `${raw}`)

  const backing = { raw: null as string | null, mark: null as string | null, failing: false, draftFails: false, gate: null as Promise<void> | null }
  let chain: Promise<unknown> = Promise.resolve()
  const queue = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = chain.then(operation)
    chain = result.catch(() => undefined)
    return result
  }
  const io = {
    read: async () => { if (backing.failing) throw new Error('disk'); return backing.raw },
    write: async (raw: string) => {
      await backing.gate
      if (backing.failing || backing.draftFails) throw new Error('disk')
      backing.raw = raw
    },
    readDiscarded: async () => { if (backing.failing) throw new Error('disk'); return backing.mark },
    writeDiscarded: async (raw: string) => { if (backing.failing) throw new Error('disk'); backing.mark = raw },
  }
  const store = createSideFitStore(io, queue)
  assert.equal(await store.load(), null)
  await store.save(two)
  await store.save(four)
  assert.deepEqual(await createSideFitStore(io, queue).load(), four, 'after the app closed')

  // Cancel while an older save is still writing: the save lands first and the clearing after it.
  let open!: () => void
  backing.gate = new Promise((resolve) => { open = resolve })
  const late = store.save({ ...four, fade: 0.2 })
  await Promise.resolve()
  const discarded = store.discard()
  const reopened = store.load()
  open()
  backing.gate = null
  assert.equal(await late, false)
  assert.equal(await discarded, true)
  assert.equal(await reopened, null)
  assert.equal(await createSideFitStore(io, queue).load(), null, 'nor after a relaunch')

  // Storage fails: only what was really stored comes back, and a discarded fit doesn't.
  await store.save(two)
  backing.failing = true
  assert.equal(await store.save(four), false)
  backing.failing = false
  assert.deepEqual(await store.load(), two, 'a fit that was never saved is not kept on the side')
  backing.failing = true
  assert.equal(await store.discard(), false)
  assert.equal(await store.load(), null)
  assert.deepEqual(parseDraft(backing.raw), two, 'still on the disk')
  backing.failing = false
  assert.equal(await store.load(), null)
  assert.equal(backing.raw, '', 'and opening the trial again clears it')
  await store.save(two)
  assert.deepEqual(await store.load(), two, 'a new fit after that is kept')
  // A discard that failed, then a new fit that failed: neither the old fit nor the unsaved one.
  backing.failing = true
  await store.discard()
  assert.equal(await store.save(four), false)
  backing.failing = false
  assert.equal(await store.load(), null)
  assert.equal(backing.raw, '')
  await store.save(two)
  backing.failing = true
  await assert.rejects(createSideFitStore(io, queue).load(), 'an unreadable fit is said, not passed off as none')
  backing.failing = false

  // A discard whose clearing failed (#174), then the app closes: the relaunched app doesn't bring the fit back.
  await store.save(four)
  backing.draftFails = true
  assert.equal(await store.discard(), false)
  assert.deepEqual(parseDraft(backing.raw), four, 'still on the disk')
  assert.equal(await createSideFitStore(io, queue).load(), null, 'not after a relaunch')
  assert.equal(await createSideFitStore(io, queue).load(), null, 'nor after another')
  assert.equal(await store.clearAgain(), false, 'Try again while storage still fails')
  backing.draftFails = false
  assert.equal(await store.clearAgain(), true, 'Try again once it works')
  assert.deepEqual([backing.raw, backing.mark], ['', ''])
  assert.equal(await createSideFitStore(io, queue).load(), null)
  // The record that asked for the clearing doesn't clear a fit made afterwards.
  await store.save(two)
  assert.deepEqual(await createSideFitStore(io, queue).load(), two)
  // A relaunch that finds the clearing still to do does it itself, and a new fit after that is kept.
  backing.draftFails = true
  await store.discard()
  backing.draftFails = false
  const relaunched = createSideFitStore(io, queue)
  assert.equal(await relaunched.load(), null)
  assert.deepEqual([backing.raw, backing.mark], ['', ''])
  assert.equal(await relaunched.save(four), true)
  assert.deepEqual(await createSideFitStore(io, queue).load(), four)
  // A new fit saved over a failed discard replaces it, and isn't cleared at the next launch.
  backing.draftFails = true
  await store.discard()
  backing.draftFails = false
  assert.equal(await store.save(two), true)
  assert.equal(await store.clearAgain(), true, 'nothing left to clear')
  assert.deepEqual(await createSideFitStore(io, queue).load(), two)

  // Review round 1 (#175): a discard that arrives while a save is still taking the discarded record back. That save
  // doesn't count as kept: the discard's clearing comes right after it.
  {
    const disk = { raw: null as string | null, mark: '1' as string | null, gate: null as Promise<void> | null }
    const slow = createSideFitStore({
      read: async () => disk.raw,
      write: async (raw) => { disk.raw = raw },
      readDiscarded: async () => disk.mark,
      writeDiscarded: async (raw) => { await disk.gate; disk.mark = raw },
    }, queue)
    let release!: () => void
    disk.gate = new Promise((resolve) => { release = resolve })
    const saving = slow.save(four)
    await ticks(2)
    const discarding = slow.discard()
    disk.gate = null
    release()
    assert.equal(await saving, false, 'a save overtaken by a discard is not reported as kept')
    assert.equal(await discarding, true)
    assert.deepEqual([disk.raw, disk.mark], ['', ''])
  }
}

// 7b. The same store over the real settings storage. Delete all wins over anything this app still has in memory.
{
  const four = mark(good)
  const two = mark(good.slice(0, 2))
  const opened = (env: ReturnType<typeof nativeEnv>) => {
    const { native } = env
    const store = createSideFitStore({
      read: () => native.readLocalSettingInQueue(sideFitKey),
      write: async (raw) => { if (!await native.writeLocalSettingInQueue(sideFitKey, raw)) throw new Error('not saved') },
      readDiscarded: () => native.readLocalSettingInQueue(sideFitDiscardKey),
      writeDiscarded: async (raw) => { if (!await native.writeLocalSettingInQueue(sideFitDiscardKey, raw)) throw new Error('not saved') },
    }, native.queueSettingsOperation)
    return { store, deleteAll: () => native.previousWorkStorage.queuePreviousWorkWrite(() => native.previousWorkStorage.clearAllSessionsInQueue()) }
  }

  // A save that failed (a full disk), then Delete all, then the trial again without restarting the app.
  let env = nativeEnv()
  let { store, deleteAll } = opened(env)
  assert.equal(await withinTurns(store.save(two), 'save'), true)
  env.faults.setFails = (key) => key === sideFitKey
  assert.equal(await withinTurns(store.save(four), 'failing save'), false)
  await withinTurns(deleteAll(), 'Delete all')
  env.faults.setFails = undefined
  assert.equal(await withinTurns(store.load(), 'load'), null, 'the deleted fit stays deleted')
  assert.equal(env.kv.has(sideFitKey), false)

  // A save accepted before Delete all is deleted with the rest, however late its write runs.
  const pending = store.save(four)
  const deleting = deleteAll()
  const reading = store.load()
  await withinTurns(Promise.all([pending, deleting]), 'save, then Delete all')
  assert.equal(await withinTurns(reading, 'load'), null)
  assert.equal(env.kv.has(sideFitKey), false)

  // A confirmed Delete all that stopped part way holds settings: the save is refused, and is gone once the clear ends.
  env = nativeEnv()
  ;({ store, deleteAll } = opened(env))
  await withinTurns(store.save(two), 'save')
  env.files.set(`${recordRoot}left.json`, '{}')
  env.faults.removeFails = (uri) => uri.startsWith(recordRoot)
  await assert.rejects(withinTurns(deleteAll(), 'stopped Delete all'))
  assert.equal(env.markers().length, 1, 'the clear is still to be finished')
  assert.equal(await withinTurns(store.save(four), 'held save'), false)
  await assert.rejects(withinTurns(store.load(), 'held load'), 'a held fit is said, not answered from memory')
  env.faults.removeFails = undefined
  assert.equal(await withinTurns(store.load(), 'load after replay'), null)
  assert.deepEqual([env.markers().length, env.kv.has(sideFitKey)], [0, false])
  assert.equal(await withinTurns(store.save(two), 'new save'), true)
  assert.deepEqual(await withinTurns(store.load(), 'load'), two, 'a fit made afterwards is kept')

  // A marker that can't be read holds everything too, and a discard made meanwhile still counts afterwards.
  env.files.set(`${replayRoot}clear.json`, '{')
  assert.equal(await withinTurns(store.save(four), 'save behind a damaged marker'), false)
  await assert.rejects(withinTurns(store.load(), 'load behind a damaged marker'))
  assert.equal(await withinTurns(store.discard(), 'discard behind a damaged marker'), false)
  assert.equal(await withinTurns(store.load(), 'load'), null)
  env.files.delete(`${replayRoot}clear.json`)
  assert.equal(await withinTurns(store.load(), 'load'), null)
  assert.equal(env.kv.get(sideFitKey), '', 'the discarded fit is cleared now')

  // The fit's own record can't be written (#174): Cancel fails, and a relaunch over the same storage still doesn't
  // bring it back. Delete all also removes the discarded record.
  env = nativeEnv()
  ;({ store, deleteAll } = opened(env))
  await withinTurns(store.save(four), 'save')
  env.faults.setFails = (key) => key === sideFitKey
  assert.equal(await withinTurns(store.discard(), 'failing discard'), false)
  assert.equal(env.kv.get(sideFitDiscardKey), '1')
  const relaunched = opened(env).store
  assert.equal(await withinTurns(relaunched.load(), 'load after relaunch'), null)
  env.faults.setFails = undefined
  assert.equal(await withinTurns(relaunched.load(), 'load once storage works'), null)
  assert.deepEqual([env.kv.get(sideFitKey), env.kv.get(sideFitDiscardKey)], ['', ''])
  await withinTurns(deleteAll(), 'Delete all')
  assert.deepEqual([env.kv.has(sideFitKey), env.kv.has(sideFitDiscardKey)], [false, false])
}

// 8. Layout: the camera and the controls never overlap, at phone and tablet widths, both ways round.
{
  const none = { top: 0, right: 0, bottom: 0, left: 0 }
  const screens: [string, Size, typeof none][] = [
    ['phone', phone, { top: 47, right: 0, bottom: 34, left: 0 }],
    ['phone sideways', { width: 844, height: 390 }, { top: 0, right: 47, bottom: 21, left: 47 }],
    ['small phone', { width: 375, height: 667 }, { ...none, top: 20 }],
    ['1280 wide', { width: 1280, height: 800 }, none],
    ['1280 tall', { width: 800, height: 1280 }, { ...none, top: 24 }],
    ['iPad mini', { width: 744, height: 1133 }, { ...none, top: 24 }],
    ['iPad mini sideways', { width: 1133, height: 744 }, { ...none, top: 24 }],
    ['iPad beside another app', { width: 375, height: 1180 }, { ...none, top: 24 }],
  ]
  for (const [name, window, insets] of screens) for (const tracing of [false, true]) {
    const { beside, camera, panel } = sideFitLayout(window, insets, tracing)
    if (beside) near(insets.left + camera.width + panel.width, window.width, 1e-9, `${name}: side by side`)
    else near(insets.top + camera.height + panel.height, window.height, 1e-9, `${name}: one above the other`)
    assert.ok(panel.width - insets.right >= Math.min(panelWidth.min, window.width), `${name}: controls are wide enough`)
    assert.ok(panel.height - insets.bottom >= (tracing ? 190 : 240), `${name}: controls are tall enough (${panel.height})`)
    const frame = frameRect(camera, beside ? 4 / 3 : 3 / 4, 'fit')
    assert.ok(Math.min(frame.width, frame.height) >= 260, `${name}: the picture is big enough to mark (${frame.width} by ${frame.height})`)
  }
}

// 9. The Fish itself: its real line art, laid on the page as On paper lays it, lands inside the sheet with its nose
//    and tail where the camera would see them.
{
  const picture = resolvePicture({ id: 'fish', level: 'simple' })
  assert.equal(picture?.name, 'Fish')
  const paths = readOutlines(readFileSync(new URL('../shared/art/simple/fish/line.svg', import.meta.url), 'utf8'))
  const points = paths.flat(2)
  assert.ok(points.length > 1000)
  assert.ok(points.every(({ x, y }) => x >= 0 && x <= 1 && y >= 0 && y <= 1), 'the group\'s flip and scale are applied')
  for (const size of sizes) for (const orientation of orientations) {
    const spot = { ...pose, heightMm: 300 }
    const page = pageSize(size, orientation)
    const transform = pageTransform(seeSheet(size, orientation, spot), page)!
    const back = invert(transform)!
    const lines = outlinePaths(paths, ({ x, y }) => project(transform, { x: x * page.width, y: y * page.height }))
    assert.equal(lines.length, paths.length)
    assert.ok(lines.every((d) => d.startsWith('M') && d.endsWith('Z') && !d.includes('NaN')))
    for (const { x, y } of points.filter((_, index) => index % 50 === 0)) {
      const onPage = project(back, project(transform, { x: x * page.width, y: y * page.height }))
      assert.ok(onPage.x >= -1e-6 && onPage.x <= page.width + 1e-6 && onPage.y >= -1e-6 && onPage.y <= page.height + 1e-6)
    }
  }
  // The drawn outline itself, as the guide draws it: the numbers in the path are the projected points, in view points.
  {
    const page = pageSize('letter', 'portrait')
    const transform = pageTransform(good, page)!
    const frame = frameRect({ width: 390, height: 443 }, pose.aspect, 'fit')
    const art = fitArt(page)
    const onPage = ({ x, y }: Point) => ({ x: (page.width - art.width) / 2 + x * art.width, y: (page.height - art.height) / 2 + y * art.height })
    const drawn = outlinePaths(paths, (point) => frameToView(project(transform, onPage(point)), frame))
      .map((d) => d.split('Z').filter(Boolean).map((outline) => outline.slice(1).split('L').map((pair) => pair.split(' ').map(Number))))
    assert.deepEqual(drawn.map((path) => path.map((outline) => outline.length)), paths.map((path) => path.map((outline) => outline.length)))
    paths.forEach((path, at) => path.forEach((outline, line) => outline.forEach((point, index) => {
      const [x, y] = drawn[at][line][index]
      nearPoint({ x, y }, frameToView(seePagePoint(onPage(point), page, pose), frame), 0.0051, `path ${at}, outline ${line}, vertex ${index}`)
    })))
  }
  // Path commands by hand: relative and absolute, a smooth curve, and what it won't guess at.
  const wrap = (d: string) => `<svg viewBox="0 0 10 10"><g transform="translate(0,10) scale(1,-1)"><path d="${d}"/></g></svg>`
  const rounded = (paths: Point[][][]) => paths.map((path) => path.map((outline) => outline.map(({ x, y }) => ({ x: Number(x.toFixed(6)), y: Number(y.toFixed(6)) }))))
  assert.deepEqual(rounded(readOutlines(wrap('M1 1h2v3l-2 0zm5 5L8 8'))), [[
    [{ x: 0.1, y: 0.9 }, { x: 0.3, y: 0.9 }, { x: 0.3, y: 0.6 }, { x: 0.1, y: 0.6 }],
    [{ x: 0.6, y: 0.4 }, { x: 0.8, y: 0.2 }],
  ]])
  const [[smooth]] = readOutlines(wrap('M0 0c0 2 2 2 2 0s2-2 2 0'))
  nearPoint(smooth[9], { x: 0.3, y: 1.15 }, 1e-9, 'a smooth curve mirrors the one before it')
  assert.throws(() => readOutlines(wrap('M0 0A1 1 0 0 1 2 2')))
  assert.throws(() => readOutlines('<svg viewBox="0 0 10 10"></svg>'))
}

// 9b. Angled and Upright (#115): the same nine points of the page in both, near and far, for both sizes, tall and wide,
//     both hands, and the device held any of its four ways. Stated tolerance: 0.1 mm on the paper for the mapping
//     itself. What a lens and a finger add is for the devices.
{
  const tolerance = 0.1
  const nine = [0.1, 0.5, 0.9].flatMap((v) => [0.1, 0.5, 0.9].map((u) => ({ u, v })))
  // The frame is always the picture as it is shown, so the same spot gives the same corners upside down; sideways has its own shape.
  const turns = [['portrait', 3 / 4], ['portraitUpsideDown', 3 / 4], ['landscapeLeft', 4 / 3], ['landscapeRight', 4 / 3]] as const
  const regions: Record<'tall' | 'wide', Size[]> = {
    tall: [{ width: 390, height: 443 }, { width: 744, height: 780 }, { width: 800, height: 1067 }],
    wide: [{ width: 460, height: 390 }, { width: 819, height: 800 }],
  }
  const pages: unknown[] = []
  const round = (value: number) => Number(value.toFixed(9))
  for (const size of sizes) for (const orientation of orientations) for (const hand of ['right', 'left'] as const) for (const [turn, aspect] of turns) {
    const name = `${size} ${orientation}, ${hand} hand, ${turn}`
    const page = pageSize(size, orientation)
    const spot = { ...recommendedPose(hand, 'phone', aspect), heightMm: aspect > 1 ? 420 : 300 }
    const corners = seeSheet(size, orientation, spot)
    assert.equal(fitProblem(corners, spot, size, orientation), null, name)
    for (const region of regions[aspect > 1 ? 'wide' : 'tall']) {
      const frame = frameRect(region, aspect, 'fit')
      const rect = uprightPage(page, region)
      const toAngled = (point: Point) => frameToView(seePagePoint(point, page, spot), frame)
      const millimetres = page.width / rect.width
      for (const { u, v } of nine) {
        const onPaper = { x: u * page.width, y: v * page.height }
        const angled = toAngled(onPaper)
        const upright = pageToUpright(onPaper, page, rect)
        // A pencil tip on the paper, seen by the camera model alone, lands on the same millimetre of the upright page.
        const across = angledToUpright(angled, corners, frame, rect)!
        near(Math.hypot(across.x - upright.x, across.y - upright.y) * millimetres, 0, tolerance, `${name}: ${u}, ${v} to Upright, in mm`)
        nearPoint(uprightToAngled(upright, corners, frame, rect)!, angled, 1e-6, `${name}: ${u}, ${v} to Angled`)
        // What the native view samples for that pixel is where the camera saw the point.
        nearPoint(project(unitToFrame(corners)!, { x: u, y: v }), seePagePoint(onPaper, page, spot), 1e-9, `${name}: ${u}, ${v} sampled`)
      }
      // Left on the paper is left on screen and up is up, by the same distance everywhere: 1 cm near is 1 cm far.
      const [origin, right, down] = [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 0, y: 10 }].map((point) => pageToUpright(point, page, rect))
      near(right.x - origin.x, 10 / millimetres, 1e-9, `${name}: right is right`)
      near(right.y, origin.y, 1e-9, `${name}: and level`)
      near(down.y - origin.y, 10 / millimetres, 1e-9, `${name}: down is down, at the same scale`)
      near(down.x, origin.x, 1e-9, `${name}: and straight`)
      // Never mirrored: going around the page clockwise goes around the camera picture clockwise.
      const [topLeft, topRight, , bottomLeft] = corners
      assert.ok((topRight.x - topLeft.x) * (bottomLeft.y - topLeft.y) - (topRight.y - topLeft.y) * (bottomLeft.x - topLeft.x) > 0, `${name}: not a mirror image`)
      // The page is whole, in shape, and as big as the region allows.
      near(rect.width / rect.height, page.width / page.height, 1e-9, `${name}: true shape`)
      assert.ok(rect.x >= uprightMargin - 1e-9 && rect.y >= uprightMargin - 1e-9, name)
      near(Math.min(region.width - rect.width, region.height - rect.height), uprightMargin * 2, 1e-9, `${name}: fills the region`)
      if (region === regions.tall[0] || region === regions.wide[0]) {
        if (turn === (hand === 'right' ? 'portrait' : 'landscapeLeft')) {
          pages.push({
            name, aspect, millimetres: page.width, rect: [rect.x, rect.y, rect.width, rect.height].map(round), transform: unitToFrame(corners)!.map(round),
            points: nine.map(({ u, v }) => {
              const onPaper = { x: u * page.width, y: v * page.height }
              const seen = seePagePoint(onPaper, page, spot)
              const shown = pageToUpright(onPaper, page, rect)
              return { picture: [seen.x, seen.y].map(round), view: [shown.x, shown.y].map(round) }
            }),
          })
        }
      }
    }
    // Upside down is a turn even though nothing changes shape: corners marked one way up never lay out the other.
    const other = turn === 'portrait' ? 'portraitUpsideDown' : turn === 'landscapeLeft' ? 'landscapeRight' : null
    if (other) {
      const marked = mark(corners, { ...marking, size })
      const seen: SideFitView = { aspect, fieldOfView: spot.fieldOfView, turn }
      const held = { ...marked, corners, orientation, step: 'confirm' as const, turn }
      assert.ok(fittedCorners(held, seen), name)
      assert.equal(fittedCorners(held, { ...seen, turn: other }), null, `${name}: not for ${other}`)
    }
  }
  // Turning the Fish turns the upright page with it, and still shows the whole sheet.
  const corners = seeSheet('letter', 'portrait', pose)
  const draft: SideFitDraft = { ...newDraft, step: 'confirm', corners, turn: 'portrait' }
  nearPoint(project(unitToFrame(flipPicture(draft).corners as unknown as Corners)!, { x: 0, y: 0 }), corners[2], 1e-9, 'upside down: the far corner comes first')
  nearPoint(project(unitToFrame(turnPage(draft, 'landscape').corners as unknown as Corners)!, { x: 0, y: 0 }), corners[1], 1e-9, 'wide: a quarter turn')
  // What the system covers at the top and bottom stays clear.
  const inset = uprightPage(pageSize('letter', 'portrait'), { width: 700, height: 390 }, { top: 24, bottom: 21 })
  near(inset.y, 24 + uprightMargin, 1e-9, 'below the status bar')
  near(inset.y + inset.height, 390 - 21 - uprightMargin, 1e-9, 'above the home indicator')
  // The numbers the Swift check draws with on a real GPU (mobile/modules/tracebuddy-ar/tests/UprightPageCheck.swift).
  const file = new URL('../mobile/modules/tracebuddy-ar/tests/upright-pages.json', import.meta.url)
  const text = `[\n${pages.map((page) => JSON.stringify(page)).join(',\n')}\n]\n`
  if (process.argv.includes('--write')) writeFileSync(file, text)
  assert.equal(readFileSync(file, 'utf8'), text, 'upright-pages.json is out of date: run npm run check:side-fit -- --write, then the Swift check')
}

// 9c. The chosen view is kept with the fit, and Refit keeps it too. A fit from before there was a choice still opens.
{
  const four = mark(good)
  assert.equal(newDraft.view, 'upright', 'the spike leads with the upright page')
  for (const view of ['angled', 'upright'] as const) {
    assert.deepEqual(parseDraft(serializeDraft({ ...four, view })), { ...four, view })
    assert.equal(refit({ ...four, view }).view, view)
  }
  const { view: _, ...before } = four
  void _
  assert.deepEqual(parseDraft(JSON.stringify({ version: 1, ...before })), four)
  assert.equal(parseDraft(serializeDraft({ ...four, view: 'sideways' as never })), null)
}

// 10. The screen's own hook over fake storage: what is saved, what a background trip does, and that nothing after
//     Cancel, Done or Refit brings the fit back.
{
  const stored = { raw: null as string | null, mark: null as string | null, fail: false, failDraft: false }
  let clears = 0
  const open = () => {
    const runtime = createHookRuntime()
    const listeners = new Set<(state: string) => void>()
    let chain: Promise<unknown> = Promise.resolve()
    const { useSideFit } = loadHookModule<typeof import('../mobile/src/features/sideFit/useSideFit')>('mobile/src/features/sideFit/useSideFit.ts', {
      react: runtime.React,
      'react-native': { AppState: { addEventListener: (_: string, listener: (state: string) => void) => {
        listeners.add(listener)
        return { remove: () => listeners.delete(listener) }
      } } },
      '../../data/nativeStorage': {
        queueSettingsOperation: (operation: () => Promise<unknown>) => {
          const result = chain.then(operation)
          chain = result.catch(() => undefined)
          return result
        },
        readLocalSettingInQueue: async (key: string) => (key === sideFitKey ? stored.raw : stored.mark),
        writeLocalSettingInQueue: async (key: string, raw: string) => {
          if (stored.fail || (stored.failDraft && key === sideFitKey)) return false
          if (key === sideFitKey) stored.raw = raw
          else stored.mark = raw
          return true
        },
      },
      '../../data/previousWork': { libraryClearCount: () => clears },
      '../../data/storageKeys': { sideFitKey, sideFitDiscardKey },
      './sideFitModel': sideFitModel,
      './sideFitStore': sideFitStoreModule,
    })
    const render = () => runtime.render(useSideFit)
    render()
    return { render, background: () => [...listeners].forEach((listener) => listener('background')), settle: async () => { await ticks(); return render() } }
  }
  let screen = open()
  assert.deepEqual((await screen.settle()).draft, newDraft)
  const four = mark(good)
  screen.render().change({ ...four, step: 'trace' })
  screen.render()
  screen.background()
  let fit = await screen.settle()
  assert.deepEqual([fit.draft?.step, fit.returning], ['confirm', true], 'away while tracing: check the fit first')

  screen = open()
  fit = await screen.settle()
  assert.deepEqual(fit.draft, four, 'Back and reopen: the same corners')
  assert.equal(fit.returning, true)
  fit.refit(fit.draft!)
  assert.equal((await screen.settle()).draft?.corners.length, 0)
  assert.equal(stored.raw, '', 'Refit throws the old corners away at once')
  screen = open()
  fit = await screen.settle()
  assert.deepEqual(fit.draft, newDraft, 'also if the app closes right after')

  fit.change({ ...four, step: 'trace' })
  fit = await screen.settle()
  fit.discard()
  // The screen is still sliding away: a late touch and a background trip.
  fit.change(four)
  fit.refit(four)
  fit.away()
  screen.background()
  await screen.settle()
  assert.equal(stored.raw, '')
  assert.deepEqual((await open().settle()).draft, newDraft, 'a canceled fit never comes back')

  // A change that can't be stored says so. The next one that is stored, or a Refit, clears it.
  const partial = mark(good.slice(0, 2))
  screen = open()
  fit = await screen.settle()
  assert.equal(fit.saveFailed, false)
  stored.fail = true
  fit.change(partial)
  fit = await screen.settle()
  assert.equal(fit.saveFailed, true, 'the family hears the fit is not saved')
  stored.fail = false
  fit.change(four)
  fit = await screen.settle()
  assert.equal(fit.saveFailed, false)
  stored.fail = true
  fit.change(partial)
  fit.refit(partial)
  fit = await screen.settle()
  assert.equal(fit.saveFailed, false, 'a Refit is not a failed save')
  stored.fail = false
  fit.discard()
  await screen.settle()

  // Refit, Cancel and Done that can't clear the old fit (#174): the screen hears it, the fit stays away after a
  // relaunch (each open() is a new app), and Try again clears it.
  stored.raw = serializeDraft(four)
  stored.mark = null
  screen = open()
  fit = await screen.settle()
  assert.equal(fit.clearFailed, false)
  stored.failDraft = true
  fit.refit(fit.draft!)
  fit = await screen.settle()
  assert.equal(fit.clearFailed, true, 'Refit says the old corners are still there')
  assert.deepEqual((await open().settle()).draft, newDraft, 'and they stay away after a relaunch')
  assert.equal(await fit.clearAgain(), false)
  assert.equal((await screen.settle()).clearFailed, true, 'Try again that fails says so again')
  stored.failDraft = false
  assert.equal(await fit.clearAgain(), true)
  assert.equal((await screen.settle()).clearFailed, false)
  assert.equal(stored.raw, '')
  // A new corner that is stored takes the old fit's place: nothing is left to warn about.
  stored.raw = serializeDraft(four)
  screen = open()
  fit = await screen.settle()
  stored.failDraft = true
  fit.refit(fit.draft!)
  fit = await screen.settle()
  stored.failDraft = false
  fit.change(mark([good[0]], fit.draft!))
  assert.equal((await screen.settle()).clearFailed, false)
  // Review round 1 (#175): a warning from an earlier Refit is gone while Cancel or Try again clears, and comes back
  // only if that clear fails too.
  stored.raw = serializeDraft(four)
  screen = open()
  fit = await screen.settle()
  stored.failDraft = true
  fit.refit(fit.draft!)
  fit = await screen.settle()
  assert.equal(fit.clearFailed, true)
  const canceling = fit.discard()
  assert.equal(screen.render().clearFailed, false, 'no stale warning while Cancel clears')
  assert.equal(await canceling, false)
  assert.equal((await screen.settle()).clearFailed, true, 'Cancel that fails says so itself')
  stored.failDraft = false
  const retrying = fit.clearAgain()
  assert.equal(screen.render().clearFailed, false, 'no stale warning while Try again clears')
  assert.equal(await retrying, true)
  assert.equal((await screen.settle()).clearFailed, false)
  for (const leaving of ['Cancel', 'Done']) {
    stored.raw = serializeDraft(four)
    screen = open()
    fit = await screen.settle()
    stored.failDraft = true
    assert.equal(await fit.discard(), false, `${leaving} that can't clear says so`)
    assert.equal((await screen.settle()).clearFailed, true)
    assert.deepEqual((await open().settle()).draft, newDraft, `${leaving}: not after a relaunch either`)
    stored.failDraft = false
    assert.equal(await fit.clearAgain(), true)
    assert.equal((await screen.settle()).clearFailed, false)
    assert.deepEqual((await open().settle()).draft, newDraft)
  }

  // Away on any step that has corners: asked to check, the same as after reopening. Without corners there is nothing to check.
  const two = mark(good.slice(0, 2))
  for (const [draft, returning] of [[four, true], [two, true], [{ ...two, step: 'stand' as const }, true], [marking, false]] as const) {
    stored.raw = null
    screen = open()
    ;(await screen.settle()).change(draft)
    assert.equal((await screen.settle()).returning, false, `${draft.step}: just marked`)
    screen.background()
    fit = await screen.settle()
    assert.deepEqual([fit.draft, fit.returning], [draft, returning], `${draft.step} with ${draft.corners.length} corners`)
    assert.equal((await open().settle()).returning, returning, 'and reopening says the same')
  }
  stored.raw = serializeDraft(mark([good[0]]))
  screen = open()
  fit = await screen.settle()
  assert.equal(fit.returning, true)
  fit.change(undoCorner(fit.draft!))
  assert.equal((await screen.settle()).returning, false, 'no corners left to say are still here')

  // Delete all happened while this screen was open underneath: its corners are not written back.
  fit.change(four)
  await screen.settle()
  clears += 1
  stored.raw = null
  screen.render().change({ ...four, fade: 0.3 })
  fit = await screen.settle()
  assert.deepEqual([fit.draft, stored.raw], [newDraft, null])
  fit.change(two)
  assert.deepEqual([(await screen.settle()).draft, parseDraft(stored.raw)], [two, two], 'and a new fit is kept')

  // Review round 1 (#175): a Delete all also takes away a warning about an old fit that wasn't cleared.
  stored.failDraft = true
  fit = await screen.settle()
  fit.refit(fit.draft!)
  assert.equal((await screen.settle()).clearFailed, true)
  stored.failDraft = false
  clears += 1
  screen.render().change(four)
  fit = await screen.settle()
  assert.deepEqual([fit.draft, fit.clearFailed], [newDraft, false], 'nothing of the old fit is left to warn about')
}

// 10b. Where the picture lies: a camera that never says gets Try again, and leaving the camera steps starts over.
{
  const runtime = createHookRuntime()
  const timers = createFakeTimers()
  const { useFitReport } = loadHookModule<typeof import('../mobile/src/features/sideFit/useFitReport')>('mobile/src/features/sideFit/useFitReport.ts', { react: runtime.React }, timers)
  type State = Parameters<typeof useFitReport>[0]['camera']
  let state: State = 'starting'
  const restart = () => { state = 'starting' }
  const onMountError = () => { state = 'error' }
  let wanted = true
  // Each pass reads the state anew, as a render of the screen would.
  const render = () => runtime.render(() => useFitReport({ camera: state, restart, onMountError }, wanted))
  const frame = { x: 0, y: 0, width: 390, height: 520, viewWidth: 390, viewHeight: 520, turn: 'portrait' as const, fieldOfView: 71 }

  render()
  timers.advance(frameReportMs * 2)
  assert.equal(state, 'starting', 'PaperCamera times the start itself')
  state = 'live'
  render()
  timers.advance(frameReportMs - 1)
  assert.equal(state, 'live')
  timers.advance(1)
  assert.equal(state, 'error', 'live, and no word of where the picture is: Try again')
  render()
  state = 'starting' // Try again
  render()
  state = 'live'
  render().onCameraFrame(frame)
  assert.equal(render().report, frame)
  timers.advance(frameReportMs * 2)
  assert.equal(state, 'live', 'a report in time')
  state = 'starting' // a phone call
  render()
  state = 'live'
  assert.equal(render().report, frame, 'the same camera view goes on: it does not repeat itself')

  wanted = false // Back from marking to standing the phone
  render()
  assert.deepEqual([render().report, state], [null, 'starting'])
  wanted = true
  state = 'live'
  assert.equal(render().report, null, 'a new view answers for itself')
  // A frame from the view that was closing lands after it closed: the next view still waits for its own.
  wanted = false
  render().onCameraFrame(frame)
  wanted = true
  assert.equal(render().report, null, 'a late frame from the closed view is not kept')
  state = 'live'
  state = 'error'
  render()
  wanted = false
  render()
  assert.equal(state, 'starting', 'a failed camera is tried again after Back')
  assert.equal(timers.pending(), 0)
}

// 10b2. The upright page's renderer: it shows, or fails, or never says anything; every way but the first leads to Angled,
//       and only the family asking again tries once more.
{
  const runtime = createHookRuntime()
  const timers = createFakeTimers()
  const { useUpright } = loadHookModule<typeof import('../mobile/src/features/sideFit/useUpright')>('mobile/src/features/sideFit/useUpright.ts', { react: runtime.React }, timers)
  let wanted = false
  let standIn = false
  const render = () => runtime.render(() => useUpright(wanted, standIn))
  assert.equal(render().status, 'off')
  timers.advance(uprightStartMs * 2)
  assert.equal(render().status, 'off', 'Angled waits for nothing')
  wanted = true
  assert.equal(render().status, 'waiting')
  render().onUprightState('showing')
  assert.equal(render().status, 'showing')
  timers.advance(uprightStartMs * 2)
  assert.equal(render().status, 'showing')
  render().onUprightState('failed')
  assert.equal(render().status, 'failed')
  render().onUprightState('showing')
  assert.equal(render().status, 'failed', 'a late event from the attempt that failed changes nothing')
  render().retry()
  assert.equal(render().status, 'waiting')
  timers.advance(uprightStartMs - 1)
  assert.equal(render().status, 'waiting')
  timers.advance(1)
  assert.equal(render().status, 'failed', 'silence is a failure too')
  wanted = false
  assert.equal(render().status, 'off')
  wanted = true
  assert.equal(render().status, 'waiting', 'chosen afresh: a new attempt')
  standIn = true
  assert.equal(render().status, 'showing', 'the stand-in has nothing to wait for')
  assert.equal(timers.pending(), 0)
}

// 10c. The spare corners for VoiceOver always make a fit, whatever the paper, the picture's shape or an earlier turn.
for (const size of sizes) for (const orientation of orientations) for (const aspect of [3 / 4, 4 / 3]) for (const fieldOfView of [61.7, 71.6]) {
  const optics: SideFitView = { aspect, fieldOfView, turn: aspect < 1 ? 'portrait' : 'landscapeRight' }
  const name = `${size} ${orientation} at ${aspect.toFixed(2)}`
  const complete = (from: SideFitDraft) => {
    let draft = from
    while (draft.corners.length < 4) draft = setCorner(draft, draft.corners.length, spareCorner(draft.corners), optics).draft
    assert.deepEqual([draft.step, draftProblem(draft, optics)], ['confirm', null], name)
    return draft
  }
  const placed = complete({ ...marking, size, orientation })
  assert.equal(draftProblem(setSize(placed, size === 'letter' ? 'a4' : 'letter', optics), optics), null, `${name}: either size`)
  for (const turned of [placed, turnPage(placed, 'portrait'), turnPage(placed, 'landscape'), flipPicture(placed)]) {
    assert.equal(draftProblem(turned, optics), null, `${name}: turned`)
    for (let undone = undoCorner(turned); ; undone = undoCorner(undone)) {
      complete(undone)
      if (undone.corners.length === 0) break
    }
  }
}

// 10d. The little corner picture shows every badge and the child whole, for either hand.
for (const hand of ['right', 'left'] as const) {
  const { corners, child } = cornerMapPoints(hand)
  for (const [{ x, y }, radius] of [...corners.map((corner) => [corner, cornerMap.badge + 1.25] as const), [child, cornerMap.child + 1.6] as const]) {
    assert.ok(Math.min(x, y) >= radius && Math.max(x, y) <= cornerMap.size - radius, `${hand} hand: ${x}, ${y}`)
  }
}

// 11. The shared camera component: On paper's camera gets no side fit props, and the trial's gets its own.
{
  const runtime = createHookRuntime()
  type Element = { props: Record<string, unknown> }
  const { PaperCamera } = loadHookModule<typeof import('../mobile/src/features/paper/PaperCamera')>('mobile/src/features/paper/PaperCamera.tsx', {
    react: runtime.React,
    'react/jsx-runtime': { jsx: (_: unknown, props: Record<string, unknown>) => ({ props }) },
    'react-native': { StyleSheet: { absoluteFill: {} } },
    'expo-camera': { CameraView: 'CameraView' },
    'expo-router': { useNavigation: () => ({ addListener: () => () => undefined }) },
    '../../../modules/tracebuddy-ar/src/TraceBuddyCameraView': { __esModule: true, default: 'native' },
    './nativeCamera': nativeCameraModule,
  }, createFakeTimers())
  const none = () => undefined
  const props = { native: true, wanted: true, releaseKey: 0, expoRef: { current: null }, nativeRef: { current: null }, onCamera: none,
    onReleased: none, onBlocked: none, onCameraLost: none, onCameraReady: none, onMountError: none }
  const ordinary = runtime.render(PaperCamera as never, props as never) as Element
  assert.deepEqual(['framing', 'holdFocus', 'loupe', 'upright', 'frozen', 'onUprightState', 'onCameraFrame', 'findPage', 'onPageSighting', 'follow', 'onFollowState'].filter((name) => name in ordinary.props), [])
  const frames: unknown[] = []
  const side = runtime.render(PaperCamera as never, { ...props, sideFit: {
    holdFocus: true, loupe: null, upright: null, frozen: true, findPage: 7, onCameraFrame: (frame: unknown) => frames.push(frame), onUprightState: (state: unknown) => frames.push(state),
    onPageSighting: (sighting: unknown) => frames.push(sighting), follow: { session: 2 }, onFollowState: (state: unknown) => frames.push(state),
  } } as never) as Element
  assert.deepEqual([side.props.framing, side.props.holdFocus, side.props.active], ['fit', true, true])
  ;(side.props.onCameraFrame as (event: unknown) => void)({ nativeEvent: 'frame' })
  ;(side.props.onUprightState as (event: unknown) => void)({ nativeEvent: { state: 'showing' } })
  ;(side.props.onPageSighting as (event: unknown) => void)({ nativeEvent: 'sighting' })
  ;(side.props.onFollowState as (event: unknown) => void)({ nativeEvent: 'held' })
  assert.deepEqual([frames, side.props.frozen, side.props.findPage, side.props.follow], [['frame', 'showing', 'sighting', 'held'], true, 7, { session: 2 }])
}

// 12. Words. A hand-placed Fish is never said to follow, track or stick, and never called locked: that word and the
//     padlock belong to the protected controls, and the pin to Stick to paper. On paper's preview stays as it was.
{
  const read = (name: string) => readFileSync(new URL(`../mobile/${name}`, import.meta.url), 'utf8')
  const code = ['SideFitScreen.tsx', 'SideFitPanel.tsx', 'sideFitCopy.ts', 'FitOverlay.tsx', 'FitCamera.tsx', 'pageCheckCopy.ts'].map((name) => read(`src/features/sideFit/${name}`)
    .replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '')).join('\n')
  for (const word of [/\block(ed|s)?\b/i, /\bfollow(s|ing)\b/i, /\btrack(s|ing|ed)?\b/i, /\bstick/i, /LockIcon|PushPinIcon/]) {
    assert.equal(word.exec(code)?.[0], undefined, `${word}`)
  }
  assert.match(code, /If the paper or the phone moves, tap Refit/)
  assert.ok(!/tap Undo/i.test(read('src/features/sideFit/sideFitCopy.ts')), 'a problem with four corners names Refit, which every step that shows it has')
  assert.deepEqual([standHeight.phone.words, standHeight.tablet.words], ['12 inches (30 cm)', '14 inches (35 cm)'])
  assert.match(read('src/devKit.ts'), /sideFitEnabled = process\.env\.EXPO_PUBLIC_SIDE_FIT === '1'/)
  // Only the private family test build turns the trial on, by inheritance or per platform. Production and the builds
  // the store sees keep it off, and the family build keeps Stick to paper off whatever production does, and turns paper photos on.
  const builds = readBuilds()
  for (const name of Object.keys(builds)) {
    for (const platform of platforms) {
      const env = effectiveEnv(builds, name, platform)
      assert.equal(env.EXPO_PUBLIC_SIDE_FIT === '1', name === 'family-test', `${name} (${platform}): side fit ${name === 'family-test' ? 'on' : 'off'}`)
    }
  }
  // Production pins it off, so a value set on the hosted EAS environment can't turn it on in the store build.
  assert.equal(builds.production.env?.EXPO_PUBLIC_SIDE_FIT, '0', 'production pins side fit off')
  for (const platform of platforms) {
    assert.equal(effectiveEnv(builds, 'production', platform).EXPO_PUBLIC_SIDE_FIT, '0', `production (${platform}) resolves side fit to 0`)
    assert.equal(effectiveEnv(builds, 'family-test', platform).EXPO_PUBLIC_SIDE_FIT, '1', `family-test (${platform}) resolves side fit to 1`)
  }
  for (const platform of platforms) {
    const family = effectiveEnv(builds, 'family-test', platform)
    assert.deepEqual([family.EXPO_PUBLIC_TB2, family.EXPO_PUBLIC_REEF, family.EXPO_PUBLIC_PAPER_LOCK, family.EXPO_PUBLIC_REEF_PAPER], ['1', '1', '0', '1'], `family-test (${platform})`)
  }
  assert.equal(builds['family-test'].env?.EXPO_PUBLIC_PAPER_LOCK, '0', 'the family build pins Stick to paper off itself, so turning it on in production does not reach it')
  // The resolver follows EAS: a parent's platform env beats a child's top-level env, so a top-level pin alone can't
  // hold against production.ios.env. Then the checks above fail, as they should.
  const inherited = {
    production: { env: { EXPO_PUBLIC_PAPER_LOCK: '0' }, ios: { env: { EXPO_PUBLIC_PAPER_LOCK: '1' } } },
    'family-test': { extends: 'production', env: { EXPO_PUBLIC_PAPER_LOCK: '0' } },
  }
  assert.equal(effectiveEnv(inherited, 'family-test', 'ios').EXPO_PUBLIC_PAPER_LOCK, '1', 'an inherited ios.env wins over a top-level pin')
  assert.equal(effectiveEnv(inherited, 'family-test', 'android').EXPO_PUBLIC_PAPER_LOCK, '0', 'and only on that platform')
  assert.equal(builds['family-test'].env?.EXPO_PUBLIC_REEF_PAPER, '1', 'and pins paper photos in the reef on for the supervised grown-up check')
  assert.doesNotMatch(read('src/features/paper/PaperScreen.tsx'), /sideFit={/, 'On paper passes no side-fit props to the camera')
  const native = read('modules/tracebuddy-ar/ios/TraceBuddyCameraView.swift')
  assert.match(native, /previewLayer\.videoGravity = \.resizeAspectFill\n/, 'a preview fills its view unless asked')
  assert.equal(native.match(/AVCaptureSession\(\)/), null)
  // One session, in the coordinator, on the one Wide lens: nothing else opens a camera, and no virtual device that
  // changes lenses by itself is ever asked for.
  const ios = readdirSync(new URL('../mobile/modules/tracebuddy-ar/ios/', import.meta.url)).filter((name) => name.endsWith('.swift'))
    .map((name) => ({ name, text: read(`modules/tracebuddy-ar/ios/${name}`) }))
  assert.deepEqual(ios.filter(({ text }) => /AVCapture(Session|DeviceInput|VideoDataOutput)\(/.test(text)).map(({ name }) => name), ['TraceBuddyCameraCoordinator.swift'])
  assert.deepEqual([...new Set(ios.flatMap(({ text }) => text.match(/\.builtIn\w+/g) ?? []))], ['.builtInWideAngleCamera'])
}

// 13. The screen itself, rendered over fakes: the warnings it shows and what its buttons do (#174).
{
  type El = { type: unknown; props: Record<string, unknown> }
  const isElement = (value: unknown): value is El => Boolean(value) && typeof value === 'object' && 'type' in (value as object) && 'props' in (value as object)
  function* walk(node: unknown): Generator<El> {
    if (Array.isArray(node)) {
      for (const child of node) yield* walk(child)
      return
    }
    if (!isElement(node)) return
    yield node
    for (const value of Object.values(node.props)) yield* walk(value)
  }
  const found = (tree: unknown, type: string, props: Record<string, unknown> = {}) =>
    [...walk(tree)].filter((element) => element.type === type && Object.entries(props).every(([name, value]) => element.props[name] === value))
  const press = (tree: unknown, label: string) => {
    const [action] = found(tree, 'Action', { label })
    assert.ok(action, `${label} is on the screen`)
    ;(action.props.onPress as () => void)()
  }

  type Insets = { top: number; right: number; bottom: number; left: number }
  const noInsets: Insets = { top: 0, right: 0, bottom: 0, left: 0 }
  const open = (draft: SideFitDraft, os: 'web' | 'ios', { live = false, fontScale = 1, insets = noInsets, window = phone, finder = false, isPad = false, follower = false } = {}) => {
    const runtime = createHookRuntime()
    const calls = { refit: [] as SideFitDraft[], change: [] as SideFitDraft[], alerts: [] as { title: string; buttons: { text: string; onPress?: () => void }[] }[], left: 0, clearAgain: 0, discard: 0, away: 0, opened: [] as unknown[], replaced: [] as unknown[], spoken: [] as (string | null)[] }
    const results = { discard: true, clearAgain: true }
    // A clear that hasn't finished yet, until its gate opens.
    const gates = { discard: null as Promise<void> | null, clearAgain: null as Promise<void> | null }
    const hardwareBack: (() => boolean)[] = []
    const fit = {
      draft, returning: false, loadFailed: false, saveFailed: false, clearFailed: false,
      change: (next: SideFitDraft) => { calls.change.push(next) },
      checked: () => undefined,
      away: () => { calls.away += 1 },
      refit: (from: SideFitDraft) => { calls.refit.push(from) },
      discard: async () => { calls.discard += 1; await gates.discard; fit.clearFailed = !results.discard; return results.discard },
      clearAgain: async () => { calls.clearAgain += 1; await gates.clearAgain; fit.clearFailed = !results.clearAgain; return results.clearAgain },
    }
    const jsx = (type: unknown, props: Record<string, unknown>) => ({ type, props })
    const blur = new Set<() => void>()
    let focused = true
    const navigation = {
      get focused() { return focused },
      set focused(value: boolean) { focused = value; if (!value) blur.forEach((listener) => listener()) },
      isFocused: () => focused,
      addListener: (_: 'blur', listener: () => void) => { blur.add(listener); return () => blur.delete(listener) },
    }
    const timers = createFakeTimers()
    const { useUpright } = loadHookModule<typeof import('../mobile/src/features/sideFit/useUpright')>('mobile/src/features/sideFit/useUpright.ts', { react: runtime.React }, timers)
    // The app going inactive or to the background, as AppState says it.
    const pageClock = { ms: 1000 }
    const appState = { listeners: new Set<(state: string) => void>(), current: 'active', set(state: string) { this.current = state; for (const listener of [...this.listeners]) listener(state) } }
    const { usePageCheck } = loadHookModule<typeof import('../mobile/src/features/sideFit/usePageCheck')>('mobile/src/features/sideFit/usePageCheck.ts', {
      react: runtime.React,
      'react-native': { AppState: {
        get currentState() { return appState.current },
        addEventListener: (_: string, listener: (state: string) => void) => {
          appState.listeners.add(listener)
          return { remove: () => appState.listeners.delete(listener) }
        },
      } },
      './pageCheck': pageCheckModule,
    }, { ...timers, performance: { now: () => pageClock.ms } })
    // Where the camera says its picture is. A check can replace it, as a turn does.
    const feed = { report: { x: 0, y: 0, width: 390, height: 520, viewWidth: 390, viewHeight: 520, turn: 'portrait' as SideFitView['turn'], fieldOfView: 71.6 } }
    const camera = { granted: true, camera: live ? 'live' : 'none', access: 'granted', cameraOn: live, retry: () => undefined, openSettings: () => undefined, onNativeCamera: () => undefined, onMountError: () => undefined }
    // The window, which a check can turn or resize.
    const size = { ...window, fontScale }
    // Stick to paper's child mode (useChildModeGuard), as the screen arms it: what it was last told, and every arming.
    const childMode = { locked: false, armed: [] as boolean[], swipes: undefined as unknown, onBlocked: null as null | (() => void) }
    const { SideFitScreen } = loadHookModule<typeof import('../mobile/src/features/sideFit/SideFitScreen')>('mobile/src/features/sideFit/SideFitScreen.tsx', stubbedModules({
      react: runtime.React,
      'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'Fragment' },
      'react-native': {
        Alert: { alert: (title: string, _: string, buttons: { text: string; onPress?: () => void }[]) => calls.alerts.push({ title, buttons }) },
        AppState: { get currentState() { return appState.current }, addEventListener: (_: string, listener: (state: string) => void) => {
          appState.listeners.add(listener)
          return { remove: () => appState.listeners.delete(listener) }
        } },
        BackHandler: { addEventListener: (_: string, listener: () => boolean) => {
          hardwareBack.push(listener)
          return { remove: () => { hardwareBack.splice(hardwareBack.indexOf(listener), 1) } }
        } },
        Platform: { OS: os, isPad },
        StyleSheet: { create: <T>(styles: T) => styles, absoluteFill: {} },
        useWindowDimensions: () => size,
        View: 'View',
      },
      'expo-keep-awake': { activateKeepAwakeAsync: async () => undefined, deactivateKeepAwake: async () => undefined },
      'expo-router': { router: { canGoBack: () => true, back: () => { calls.left += 1 }, replace: (to: unknown) => calls.replaced.push(to), push: () => undefined, navigate: (to: unknown) => { calls.opened.push(to) } }, useIsFocused: () => navigation.focused, useNavigation: () => navigation },
      'react-native-safe-area-context': { useSafeAreaInsets: () => insets },
      '../../../modules/tracebuddy-ar/src/TraceBuddyARModule': { hasTraceBuddySideFit: () => true, hasTraceBuddyPageFinder: () => finder, hasTraceBuddyPageFollower: () => follower },
      './followGuide': followGuideModule,
      '../../data/usePictureLine': { usePictureLine: () => ({ status: 'ready', xml: '' }) },
      '../../ui/Text': { Text: 'Text' },
      '../../ui/theme': themeModule,
      '../paper/paperTheme': paperThemeModule,
      '../paper/useCameraAccess': { useCameraAccess: () => camera },
      './FitCamera': { FitCamera: 'FitCamera' },
      './sideFitCopy': sideFitCopyModule,
      './sideFitGeometry': sideFitGeometryModule,
      './sideFitLayout': sideFitLayoutModule,
      './sideFitModel': sideFitModel,
      './SideFitPanel': { Panel: 'Panel', Action: 'Action', Notice: 'Notice', Choice: 'Choice', FadeRow: 'FadeRow', HoldStill: 'HoldStill', ViewChoice: 'ViewChoice', Tick: 'Tick' },
      './pageCheck': pageCheckModule,
      './pageCheckCopy': pageCheckCopyModule,
      './traceMode': traceModeModule,
      './traceGuard': traceGuardModule,
      './traceGuardCopy': traceGuardCopyModule,
      './PauseCue': { PauseCue: 'PauseCue' },
      '../paper/LockBadge': { LockBadge: 'LockBadge' },
      '../paper/useChildModeGuard': { useChildModeGuard: (_: object, locked: boolean, onBlocked: () => void, swipes: unknown) => {
        Object.assign(childMode, { locked, onBlocked, swipes })
        return (active: boolean) => { childMode.armed.push(active) }
      } },
      './usePageCheck': { usePageCheck },
      '../paper/PaperCamera': { PaperCamera: 'PaperCamera' },
      './uprightGeometry': uprightGeometryModule,
      './useUpright': { useUpright },
      './sideFitPose': sideFitPoseModule,
      './useFitReport': { useFitReport: () => ({ report: live ? feed.report : null, onCameraFrame: (frame: typeof feed.report) => { feed.report = frame } }) },
      './useSideFit': { useSideFit: () => fit },
      './useSpoken': { useScreenReader: () => false, useSpoken: (text: string | null) => { if (text !== calls.spoken.at(-1)) calls.spoken.push(text) } },
      './warpSvg': { readOutlines: () => [] },
    }), timers)
    const render = () => runtime.render(() => {
      const screen = SideFitScreen() as unknown as El
      return (screen.type as (props: unknown) => unknown)(screen.props)
    })
    return { fit, calls, results, gates, camera, navigation, timers, render, runtime, feed, appState, pageClock, childMode, size, back: () => hardwareBack.at(-1)!() }
  }
  const held = () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    return { gate, release }
  }
  // The stand-in camera's own optics, which the screen marks corners through.
  const standIn: SideFitView = { aspect: 1 / sideFitGeometryModule.cameraLongOverShort, fieldOfView: 71.6, turn: 'portrait' }
  const four = sideFitModel.setCorner(
    sideFitModel.setCorner(sideFitModel.setCorner(sideFitModel.setCorner(marking, 0, good[0], standIn).draft, 1, good[1], standIn).draft, 2, good[2], standIn).draft,
    3, good[3], standIn,
  ).draft
  const tracing: SideFitDraft = { ...four, step: 'trace' }
  const snapRoute = { pathname: '/paper/[id]', params: { id: 'fish', level: 'simple', finishSnap: 'side' } }
  const unsaved = 'This fit isn’t saved'

  const finishCamera = (tree: unknown) => {
    const [camera] = found(tree, 'PaperCamera')
    assert.ok(camera, 'the side camera stays mounted until it confirms its stop')
    return camera.props as { wanted: boolean; releaseKey: number; onReleased: (key: number) => void; onBlocked: (key: number) => void;
      sideFit: { upright: unknown; follow: unknown; findPage: unknown; frozen: boolean } }
  }
  {
    const screen = open(tracing, 'ios', { live: true })
    const before = screen.render()
    press(before, 'Done')
    await ticks()
    const release = finishCamera(screen.render())
    press(before, 'Done')
    await ticks()
    assert.equal(screen.calls.discard, 1, 'a queued Done cannot clear the fit again while the camera stops')
    assert.equal(finishCamera(screen.render()).releaseKey, release.releaseKey, 'a queued Done cannot replace the pending stop')
  }
  for (const next of ['stop', 'inactive again', 'background', 'Back'] as const) {
    const screen = open(tracing, 'ios', { live: true, fontScale: 3 })
    press(screen.render(), 'Done')
    await ticks()
    const old = finishCamera(screen.render())
    screen.appState.set('inactive')
    const waiting = screen.render()
    assert.equal(found(waiting, 'Panel', { title: 'Getting the camera ready…' }).length, 1, 'a short interruption keeps the handoff waiting')
    old.onReleased(old.releaseKey)
    assert.deepEqual(screen.calls.replaced, [], 'a stop received while inactive cannot open Snap')
    if (next === 'background') screen.appState.set('background')
    if (next === 'Back') screen.back()
    screen.appState.set('active')
    const resumed = finishCamera(screen.render())
    if (next === 'background' || next === 'Back') {
      assert.equal(resumed.releaseKey, old.releaseKey, `${next} cancels the automatic retry`)
      resumed.onReleased(resumed.releaseKey)
      assert.deepEqual(screen.calls.replaced, [], `${next} cannot reopen Snap after returning`)
    } else {
      assert.notEqual(resumed.releaseKey, old.releaseKey, 'active again checks the stopped session under a fresh key')
      assert.equal(resumed.wanted, false, 'the side camera remains released while checking again')
      old.onReleased(old.releaseKey)
      assert.deepEqual(screen.calls.replaced, [], 'the old stop cannot authorize the new attempt')
      if (next === 'stop') {
        resumed.onReleased(resumed.releaseKey)
        assert.deepEqual(screen.calls.replaced, [snapRoute], 'a fresh stop opens Snap without another tap')
      } else {
        screen.appState.set('inactive')
        screen.appState.set('active')
        assert.equal(finishCamera(screen.render()).releaseKey, resumed.releaseKey, 'only one automatic retry per tap')
        const busy = screen.render()
        assert.equal(found(busy, 'Text', { children: 'Tap Try again, or tap Back.' }).length, 1, 'a second interruption gives the manual next step')
        press(busy, 'Try again')
        const manual = finishCamera(screen.render())
        screen.appState.set('inactive')
        press(busy, 'Try again')
        assert.equal(finishCamera(screen.render()).releaseKey, manual.releaseKey, 'a queued retry cannot replace the suspended stop')
        screen.appState.set('active')
        assert.notEqual(finishCamera(screen.render()).releaseKey, manual.releaseKey, 'an explicit Try again gets its own single automatic retry')
      }
    }
  }
  {
    const screen = open(tracing, 'ios', { live: true })
    const done = screen.render()
    press(done, 'Done')
    screen.back()
    assert.equal(screen.calls.left, 1, 'Back in the same frame as Done exits before the handoff')
    await ticks()
    assert.deepEqual(screen.calls.replaced, [], 'a same-frame Back cannot open Snap later')
  }
  {
    const screen = open(tracing, 'ios', { live: true })
    screen.results.discard = false
    screen.results.clearAgain = false
    press(screen.render(), 'Done')
    await ticks()
    const failure = screen.render()
    press(failure, 'Try again')
    await ticks()
    screen.results.clearAgain = true
    press(failure, 'Try again')
    await ticks()
    const release = finishCamera(screen.render())
    press(failure, 'Try again')
    await ticks()
    assert.equal(screen.calls.clearAgain, 2, 'a queued clear retry cannot restart an active camera release')
    assert.equal(finishCamera(screen.render()).releaseKey, release.releaseKey)
  }
  {
    const screen = open(tracing, 'ios', { live: true })
    screen.gates.discard = new Promise(() => undefined)
    press(screen.render(), 'Done')
    screen.camera.camera = 'starting'
    const waiting = screen.render()
    assert.equal(found(waiting, 'Text', { children: 'Starting the camera…' }).length, 0, 'the outgoing camera has no competing loading message')
  }
  {
    const screen = open({ ...tracing, view: 'upright' }, 'ios', { live: true })
    const before = screen.render()
    assert.ok(finishCamera(before).sideFit.upright, 'upright is running before Done')
    press(before, 'Pause')
    press(screen.render(), 'Done')
    await ticks()
    const stopping = finishCamera(screen.render())
    assert.equal(stopping.wanted, false, 'Done releases the side camera')
    assert.equal(found(screen.render(), 'FitCamera')[0].props.seen, null, 'the old fit stops drawing and taking touches')
    assert.deepEqual(stopping.sideFit.upright, null, 'Done ends the upright pipeline')
    assert.deepEqual(stopping.sideFit.follow, null, 'Done ends page following')
    assert.deepEqual(stopping.sideFit.findPage, null, 'Done ends page finding')
    assert.equal(stopping.sideFit.frozen, false, 'Done releases the paused picture')
    assert.ok(stopping.releaseKey < 0, 'a Snap stop cannot certify an AR intent')
    stopping.onReleased(0)
    assert.deepEqual(screen.calls.replaced, [], 'Snap waits for the matching stop, with no competing preview')
    stopping.onReleased(stopping.releaseKey)
    stopping.onReleased(stopping.releaseKey)
    assert.deepEqual(screen.calls.replaced, [snapRoute], 'a verified stop replaces side-fit with ordinary Snap on the Fish')
  }
  for (const interrupted of ['Back', 'blur', 'background', 'blocked', 'timeout'] as const) {
    const screen = open(tracing, 'ios', { live: true, fontScale: 3 })
    press(screen.render(), 'Done')
    await ticks()
    const old = finishCamera(screen.render())
    if (interrupted === 'Back') screen.back()
    if (interrupted === 'blur') { screen.navigation.focused = false; screen.navigation.focused = true }
    if (interrupted === 'background') { screen.appState.set('background'); screen.appState.set('active') }
    if (interrupted === 'blocked') old.onBlocked(old.releaseKey)
    if (interrupted === 'timeout') screen.timers.advance(paperThemeModule.paperTheme.timing.cameraReleaseMs)
    if (interrupted !== 'Back') {
      assert.equal(found(screen.render(), 'Panel', { title: 'The camera is still busy' }).length, 1,
        `${interrupted}: recovery is available without a callback from the old camera`)
    }
    old.onReleased(old.releaseKey)
    assert.deepEqual(screen.calls.replaced, [], `${interrupted}: a late stop cannot open Snap`)
    if (interrupted === 'Back') {
      assert.equal(screen.calls.left, 1)
    } else {
      const retry = screen.render()
      assert.equal(found(retry, 'Panel', { title: 'The camera is still busy', largeText: true }).length, 1, 'release failure gives a reachable Retry and Back')
      press(retry, 'Try again')
      const next = finishCamera(screen.render())
      old.onReleased(old.releaseKey)
      assert.deepEqual(screen.calls.replaced, [], 'retry refuses the previous release key')
      next.onReleased(next.releaseKey)
      assert.deepEqual(screen.calls.replaced, [snapRoute], 'Retry can finish with a fresh stop')
    }
  }
  {
    const screen = open({ ...four, step: 'confirm' }, 'ios')
    screen.camera.granted = false
    screen.camera.access = 'ask'
    assert.equal(found(screen.render(), 'Text', { children: 'TraceBuddy uses the camera to show your paper while you trace. At the end you can take a photo. It stays on this device.' }).length, 1,
      'the permission question tells families the photo stays on the device')
  }

  // Item 2: a fit that isn't saved says so on every step that saves, tracing too.
  for (const step of ['sheet', 'stand', 'mark', 'confirm', 'trace'] as const) {
    const screen = open({ ...four, step }, 'ios')
    assert.equal(found(screen.render(), 'Notice', { title: unsaved }).length, 0, `${step}: saved, nothing to say`)
    screen.fit.saveFailed = true
    assert.equal(found(screen.render(), 'Notice', { title: unsaved }).length, 1, `${step} says the fit isn't saved`)
  }

  // Item 5: Refit while tracing asks first, in the browser with its own confirm, on the phone with an alert.
  const asked: string[] = []
  let answer = false
  const browser = globalThis as { confirm?: (message: string) => boolean }
  const confirmBefore = browser.confirm
  browser.confirm = (message) => { asked.push(message); return answer }
  try {
    let screen = open(tracing, 'web')
    press(screen.render(), 'Refit')
    assert.deepEqual([asked.length, screen.calls.refit.length, screen.calls.alerts.length], [1, 0, 0], 'the browser asks, and No keeps the fit')
    assert.match(asked[0], /^Mark the corners again\?/)
    answer = true
    press(screen.render(), 'Refit')
    assert.deepEqual(screen.calls.refit, [tracing], 'Yes refits')
    screen = open(tracing, 'ios')
    press(screen.render(), 'Refit')
    assert.deepEqual([asked.length, screen.calls.refit.length], [2, 0], 'the phone doesn\'t use the browser confirm')
    const [alert] = screen.calls.alerts
    assert.equal(alert.title, 'Mark the corners again?')
    alert.buttons.find(({ text }) => text === 'Refit')!.onPress!()
    assert.deepEqual(screen.calls.refit, [tracing])
  } finally {
    browser.confirm = confirmBefore
  }

  // Item 1: Cancel and Done that can't clear the fit stay on the screen with Try again; leaving waits for the clear.
  for (const [label, draft] of [['Cancel', four], ['Done', tracing]] as const) {
    const screen = open(draft, 'ios')
    screen.results.discard = false
    press(screen.render(), label)
    await ticks()
    let tree = screen.render()
    assert.equal(screen.calls.left, 0, `${label}: the screen stays`)
    assert.equal(found(tree, 'Panel', { title: 'This fit wasn’t cleared' }).length, 1)
    screen.results.clearAgain = false
    press(tree, 'Try again')
    await ticks()
    tree = screen.render()
    assert.deepEqual([screen.calls.clearAgain, screen.calls.left], [1, 0], 'Try again that fails: still here')
    screen.results.clearAgain = true
    press(tree, 'Try again')
    await ticks()
    assert.deepEqual([screen.calls.left, screen.calls.replaced], label === 'Done' ? [0, [snapRoute]] : [1, []], `${label}: gone once the fit is cleared`)
    const cleared = open(draft, 'ios')
    press(cleared.render(), label)
    await ticks()
    assert.deepEqual([cleared.calls.left, cleared.calls.replaced], label === 'Done' ? [0, [snapRoute]] : [1, []], `${label} that clears leaves at once`)
  }
  // Item 1: a Refit that can't clear the old corners says so on the marking step, with Try again.
  {
    const screen = open(sideFitModel.refit(four), 'ios')
    assert.equal(found(screen.render(), 'Notice', { title: 'The old corners weren’t cleared' }).length, 0)
    screen.fit.clearFailed = true
    const tree = screen.render()
    assert.equal(found(tree, 'Notice', { title: 'The old corners weren’t cleared' }).length, 1)
    press(tree, 'Try again')
    assert.equal(screen.calls.clearAgain, 1)
  }

  // Review round 1 (#175), 1a: taps while a clear is running neither clear again nor leave twice.
  for (const [label, draft] of [['Cancel', four], ['Done', tracing]] as const) {
    const screen = open(draft, 'ios')
    const { gate, release } = held()
    screen.gates.discard = gate
    const tree = screen.render()
    press(tree, label)
    press(tree, label)
    const busy = screen.render()
    if (label === 'Done') {
      assert.equal(found(busy, 'Panel', { title: 'Getting the camera ready…' }).length, 1, 'Done explains the wait')
      assert.equal(found(busy, 'Action', { label }).length, 0, 'Done cannot be tapped again while the fit clears')
    } else {
      assert.equal(found(busy, 'Action', { label })[0]?.props.disabled, true, 'Cancel waits while the fit clears')
      press(busy, label)
    }
    release()
    await ticks()
    assert.deepEqual([screen.calls.discard, screen.calls.left, screen.calls.replaced], label === 'Done' ? [1, 0, [snapRoute]] : [1, 1, []], `${label}: one clear, one way out`)
  }
  {
    const screen = open(four, 'ios')
    screen.results.discard = false
    press(screen.render(), 'Cancel')
    await ticks()
    const tree = screen.render()
    screen.results.clearAgain = true
    const { gate, release } = held()
    screen.gates.clearAgain = gate
    press(tree, 'Try again')
    press(tree, 'Try again')
    release()
    await ticks()
    assert.deepEqual([screen.calls.clearAgain, screen.calls.left], [1, 1], 'Try again tapped twice: one clear, one way out')
  }
  // 1b: Back while the clear is running leaves at once, and the clear finishing later doesn't leave again from
  // wherever the family is by then.
  for (const [label, draft, how] of [['Cancel', four, 'panel'], ['Done', tracing, 'hardware'], ['Try again', four, 'hardware']] as const) {
    const screen = open(draft, 'ios')
    const { gate, release } = held()
    if (label === 'Try again') {
      screen.results.discard = false
      press(screen.render(), 'Cancel')
      await ticks()
      screen.gates.clearAgain = gate
    } else {
      screen.gates.discard = gate
    }
    press(screen.render(), label)
    const tree = screen.render()
    if (how === 'panel') (found(tree, 'Panel')[0].props.onBack as () => void)()
    else screen.back()
    assert.equal(screen.calls.left, 1, `${label}, then Back: gone at once`)
    screen.back()
    screen.runtime.unmount()
    release()
    await ticks()
    assert.equal(screen.calls.left, 1, `${label}, then Back: the clear finishing later goes nowhere`)
    assert.deepEqual(screen.calls.replaced, [], 'a late clear cannot open Snap after Back')
  }
  // Review round 2: while Try again runs, "This fit wasn't cleared" stays with Try again waiting, and the step behind it
  // never shows; a Try again that fails again keeps the same panel.
  {
    const screen = open(tracing, 'ios')
    screen.results.discard = false
    press(screen.render(), 'Done')
    await ticks()
    screen.results.clearAgain = false
    const { gate, release } = held()
    screen.gates.clearAgain = gate
    press(screen.render(), 'Try again')
    const busy = screen.render()
    assert.deepEqual(found(busy, 'Panel').map(({ props }) => props.title), ['This fit wasn’t cleared'], 'only the failure panel while Try again runs')
    assert.equal(found(busy, 'Action', { label: 'Try again' })[0]?.props.disabled, true, 'Try again waits')
    assert.equal(found(busy, 'Action', { label: 'Refit' }).length, 0, 'the tracing step\'s Refit is not offered')
    release()
    await ticks()
    const after = screen.render()
    assert.deepEqual(found(after, 'Panel').map(({ props }) => props.title), ['This fit wasn’t cleared'])
    assert.deepEqual([screen.calls.clearAgain, screen.calls.left], [1, 0])
  }
  // 2: a warning left over from a failed Refit doesn't show as "wasn't cleared" while Cancel is still clearing.
  {
    const screen = open(four, 'ios')
    screen.fit.clearFailed = true
    const { gate, release } = held()
    screen.gates.discard = gate
    press(screen.render(), 'Cancel')
    const tree = screen.render()
    assert.equal(found(tree, 'Panel', { title: 'This fit wasn’t cleared' }).length, 0, 'no Try again while Cancel is clearing')
    release()
    await ticks()
    assert.equal(screen.calls.left, 1)
  }

  // Item 3: a new corner off the picture clears the others, and the screen says why and what to do.
  {
    const three = { ...four, step: 'mark' as const, corners: four.corners.slice(0, 3) }
    const screen = open(three, 'ios')
    const [camera] = found(screen.render(), 'FitCamera')
    ;(camera.props.onCorner as (index: number, point: Point) => void)(3, { x: 0.4, y: 1.1 })
    assert.deepEqual(screen.calls.change.map(({ corners }) => corners), [[]], 'all the corners go')
    screen.fit.draft = screen.calls.change[0]
    const tree = screen.render()
    const [notice] = found(tree, 'Notice', { title: 'Corner 4 is outside the picture' })
    assert.match(notice.props.line as string, /mark all four corners again/)
    assert.equal(found(tree, 'Panel', { title: 'Mark corner 1, top left' }).length, 1)
  }

  // Angled and Upright (#115) over a live camera. `side` is what reaches the native view.
  type Side = {
    upright: { x: number; y: number; width: number; transform: number[]; turn: string } | null
    frozen: boolean
    onUprightState: (state: 'waiting' | 'showing' | 'failed') => void
    onCameraFrame: (frame: unknown) => void
  }
  const side = (tree: unknown) => found(tree, 'PaperCamera')[0].props.sideFit as Side
  const shown = (tree: unknown) => found(tree, 'ViewChoice')[0]?.props.view
  const choose = (tree: unknown, view: 'angled' | 'upright') => (found(tree, 'ViewChoice')[0].props.onChange as (view: string) => void)(view)
  const fitCamera = (tree: unknown) => found(tree, 'FitCamera')[0].props as { upright: { showing: boolean } | null; paused: boolean; topInset: number }
  const disabled = (tree: unknown, label: string) => Boolean(found(tree, 'Action', { label })[0].props.disabled)
  const follow = (screen: ReturnType<typeof open>) => {
    // The store's own answer to a change, as useSideFit gives it.
    const [next] = screen.calls.change.splice(0).slice(-1)
    if (next) screen.fit.draft = next
    return screen.render()
  }

  // Both steps offer the choice, and both views come from the same four corners.
  for (const step of ['confirm', 'trace'] as const) {
    const screen = open({ ...four, step }, 'ios', { live: true })
    let tree = screen.render()
    assert.equal(shown(tree), 'upright', step)
    const sent = side(tree).upright!
    assert.equal(sent.turn, 'portrait')
    assert.deepEqual(sent.transform, [...unitToFrame(good)!], 'the native view samples through the marked corners')
    assert.deepEqual([fitCamera(tree).upright?.showing, disabled(tree, step === 'trace' ? 'Pause' : 'Looks right')], [false, true], 'nothing to pause or approve before the page shows')
    assert.equal(found(tree, 'Text', { children: 'Getting the upright page ready…' }).length, 1)
    side(tree).onUprightState('showing')
    tree = screen.render()
    assert.equal(side(tree).upright, sent, 'a new render asks for nothing new')
    assert.deepEqual([fitCamera(tree).upright?.showing, disabled(tree, step === 'trace' ? 'Pause' : 'Looks right')], [true, false])
    assert.equal(found(tree, 'Text', { children: 'Getting the upright page ready…' }).length, 0)
    assert.deepEqual(screen.calls.spoken, [null], 'the step speaks for itself')
    choose(tree, 'angled')
    assert.equal(screen.calls.change.at(-1)?.view, 'angled', 'kept with the fit')
    assert.deepEqual(screen.calls.change.at(-1)?.corners, four.corners)
    tree = follow(screen)
    assert.deepEqual([shown(tree), side(tree).upright, fitCamera(tree).upright], ['angled', null, null])
    assert.equal(screen.calls.spoken.at(-1), 'Showing the angled view')
    choose(tree, 'upright')
    tree = follow(screen)
    // Fix round 2 (#215): Upright while tracing unlocked is the qualified position, which goes to the grown-up's check.
    if (step === 'trace') {
      assert.equal(screen.fit.draft.step, 'confirm')
      continue
    }
    side(tree).onUprightState('showing')
    screen.render()
    assert.equal(screen.calls.spoken.at(-1), 'Showing the upright page')
  }
  // Review round 1, item 9: only a toggle is announced. Back to marking and on to the same step again says nothing new.
  {
    const screen = open({ ...four, step: 'confirm' }, 'ios', { live: true })
    let tree = screen.render()
    side(tree).onUprightState('showing')
    choose(screen.render(), 'angled')
    tree = follow(screen)
    choose(tree, 'upright')
    tree = follow(screen)
    side(tree).onUprightState('showing')
    screen.render()
    assert.equal(screen.calls.spoken.at(-1), 'Showing the upright page')
    const said = screen.calls.spoken.filter((text) => text === 'Showing the upright page').length
    screen.back()
    tree = follow(screen)
    assert.equal(screen.fit.draft.step, 'mark')
    press(tree, 'Next')
    tree = follow(screen)
    assert.equal(screen.fit.draft.step, 'confirm')
    side(tree).onUprightState('showing')
    screen.render()
    assert.equal(screen.calls.spoken.filter((text) => text === 'Showing the upright page').length, said, 'not said again after Back and Next')
    press(screen.render(), 'Looks right')
    tree = follow(screen)
    side(tree).onUprightState('showing')
    screen.render()
    assert.equal(screen.calls.spoken.filter((text) => text === 'Showing the upright page').length, said, 'nor on the next step')
  }

  // While marking, and without a good fit, there is no choice and the camera's own picture shows.
  for (const draft of [{ ...four, step: 'mark' as const }, { ...four, orientation: 'landscape' as const }, { ...four, turn: 'portraitUpsideDown' as const }]) {
    const tree = open(draft, 'ios', { live: true }).render()
    assert.deepEqual([shown(tree), side(tree).upright], [undefined, null])
  }

  // The renderer can't start, or never answers: say so, show Angled, keep the family's choice, and try again only when asked.
  for (const how of ['failed', 'silent'] as const) {
    const screen = open(tracing, 'ios', { live: true })
    let tree = screen.render()
    if (how === 'failed') side(tree).onUprightState('failed')
    else screen.timers.advance(uprightStartMs)
    tree = screen.render()
    const [notice] = found(tree, 'Notice', { title: 'The upright page didn’t open' })
    assert.match(notice.props.line as string, /angled view.*Tap Upright to try again/, how)
    assert.deepEqual([shown(tree), side(tree).upright, fitCamera(tree).upright, disabled(tree, 'Pause')], ['angled', null, null, false], `${how}: Angled works`)
    assert.deepEqual([screen.calls.change.length, screen.fit.draft.corners.length], [0, 4], `${how}: the fit is untouched`)
    choose(tree, 'upright')
    tree = screen.render()
    assert.ok(side(tree).upright, `${how}: one more try`)
    side(tree).onUprightState('showing')
    tree = screen.render()
    assert.deepEqual([shown(tree), found(tree, 'Notice').length], ['upright', 0])
  }

  // Review round 1, item 5: a page that was showing and then stops (the native watch reports it failed) falls back to
  // Angled the same way, while tracing and while paused, and the fit is kept.
  for (const pausedFirst of [false, true]) {
    const screen = open(tracing, 'ios', { live: true })
    side(screen.render()).onUprightState('showing')
    screen.render()
    if (pausedFirst) press(screen.render(), 'Pause')
    screen.timers.advance(uprightStartMs * 3)
    assert.equal(fitCamera(screen.render()).upright?.showing, true, 'a page that shows is never timed out here: the native view watches it')
    side(screen.render()).onUprightState('failed')
    const tree = screen.render()
    assert.deepEqual([side(tree).upright, fitCamera(tree).upright, screen.calls.change.length], [null, null, 0], `paused ${pausedFirst}: Angled shows, the fit is untouched`)
    if (!pausedFirst) {
      assert.equal(found(tree, 'Notice', { title: 'The upright page didn’t open' }).length, 1)
      assert.deepEqual([shown(tree), disabled(tree, 'Pause')], ['angled', false])
    }
  }

  // Pause holds the picture and says how to go on; Continue and Refit let it go. Both views, and nothing is stored.
  for (const view of ['angled', 'upright'] as const) {
    const start = () => {
      const screen = open({ ...tracing, view }, 'ios', { live: true })
      if (view === 'upright') side(screen.render()).onUprightState('showing')
      assert.deepEqual([side(screen.render()).frozen, found(screen.render(), 'Panel')[0].props.title], [false, 'Keep the paper and phone still'])
      press(screen.render(), 'Pause')
      return screen
    }
    let screen = start()
    let tree = screen.render()
    assert.deepEqual([side(tree).frozen, fitCamera(tree).paused, found(tree, 'Panel')[0].props.title], [true, true, 'Paused'])
    assert.equal(Boolean(side(tree).upright), view === 'upright', 'the same view stays')
    assert.ok([...walk(tree)].some(({ type, props }) => type === 'Text' && /Tap Continue .* tap Refit/.test(String(props.children))), 'what to do next')
    assert.equal(screen.calls.change.length, 0)
    press(tree, 'Continue')
    tree = screen.render()
    assert.deepEqual([side(tree).frozen, found(tree, 'Panel')[0].props.title], [false, 'Keep the paper and phone still'])

    screen = start()
    press(screen.render(), 'Refit')
    assert.deepEqual([screen.calls.refit.length, side(screen.render()).frozen], [0, true], 'Refit asks first')
    screen.calls.alerts[0].buttons.find(({ text }) => text === 'Refit')!.onPress!()
    assert.deepEqual([screen.calls.refit.length, side(screen.render()).frozen], [1, false])

    // Back is a look at the fit, and tracing again after that is live.
    screen = start()
    screen.back()
    tree = follow(screen)
    assert.deepEqual([screen.fit.draft.step, side(tree).frozen], ['confirm', false])
    press(tree, 'Looks right')
    tree = follow(screen)
    assert.deepEqual([screen.fit.draft.step, side(tree).frozen], ['trace', false], 'not still paused')

    // The camera stops while paused (a call, Control Center): the fit is checked, never a live picture by itself.
    screen = start()
    ;(found(screen.render(), 'PaperCamera')[0].props.onCameraLost as () => void)()
    assert.deepEqual([screen.calls.away, side(screen.render()).frozen], [1, false])
    screen = open({ ...tracing, view }, 'ios', { live: true })
    ;(found(screen.render(), 'PaperCamera')[0].props.onCameraLost as () => void)()
    assert.equal(screen.calls.away, 0, 'not paused: as before')
  }

  // Review round 1, item 4b: the device turns while paused. The paused picture is never replaced by a live one while it
  // says Paused: the pause ends, the fit is checked again, and the turned notice says what to do. Turning back is live.
  for (const view of ['angled', 'upright'] as const) {
    const screen = open({ ...tracing, view }, 'ios', { live: true })
    if (view === 'upright') side(screen.render()).onUprightState('showing')
    press(screen.render(), 'Pause')
    const sent = side(screen.render()).upright
    assert.equal(side(screen.render()).frozen, true)
    side(screen.render()).onCameraFrame({ ...screen.feed.report, turn: 'landscapeLeft' })
    let tree = screen.render()
    assert.deepEqual([side(tree).frozen, fitCamera(tree).paused, screen.calls.away], [false, false, 1], `${view}: the pause ends and the fit is checked`)
    assert.notEqual(found(tree, 'Panel')[0].props.title, 'Paused')
    assert.equal(found(tree, 'Notice', { title: 'The phone turned' }).length, 1)
    assert.equal(side(tree).upright, null, 'no page for the other turn')
    side(tree).onCameraFrame({ ...screen.feed.report, turn: 'portrait' })
    tree = screen.render()
    assert.deepEqual([side(tree).frozen, fitCamera(tree).paused, screen.calls.away], [false, false, 1], `${view}: still not paused after turning back`)
    assert.notEqual(found(tree, 'Panel')[0].props.title, 'Paused')
    if (view === 'upright') assert.deepEqual(side(tree).upright, sent, 'the same page, live')
  }

  // Review round 1, item 6: beside the panel, the page and the Paused label both start below the status bar.
  {
    const insets = { top: 24, right: 0, bottom: 20, left: 0 }
    const screen = open({ ...tracing, view: 'upright' }, 'ios', { live: true, insets, window: { width: 1180, height: 820 } })
    side(screen.render()).onUprightState('showing')
    press(screen.render(), 'Pause')
    const tree = screen.render()
    assert.equal(fitCamera(tree).topInset, insets.top)
    assert.ok(side(tree).upright!.y >= insets.top, 'the page is below the status bar')
    const upright = open({ ...tracing, view: 'upright' }, 'ios', { live: true }).render()
    assert.equal(fitCamera(upright).topInset, 0, 'under the panel, the camera starts below it already')
  }

  // From above: On paper opens with the same Fish, the fit is checked on return, and the page isn't called failed
  // because another screen had the camera meanwhile.
  for (const step of ['stand', 'confirm', 'trace'] as const) {
    const screen = open({ ...four, step }, 'ios', { live: true })
    press(screen.render(), 'Trace from above instead')
    assert.deepEqual([screen.calls.opened, screen.calls.away], [[{ pathname: '/paper/[id]', params: { id: 'fish', level: 'simple' } }], 1], step)
    if (step === 'stand') continue
    screen.navigation.focused = false
    assert.equal(side(screen.render()).upright, null)
    screen.timers.advance(uprightStartMs * 3)
    screen.navigation.focused = true
    const tree = screen.render()
    assert.deepEqual([Boolean(side(tree).upright), found(tree, 'Notice').length], [true, 0])
  }
  // Not while Done is clearing: leaving would then close On paper instead.
  {
    const screen = open(tracing, 'ios', { live: true })
    screen.gates.discard = new Promise(() => undefined)
    const oldTrace = screen.render()
    press(oldTrace, 'Done')
    assert.equal(found(screen.render(), 'Action', { label: 'Trace from above instead' }).length, 0, 'the outgoing controls are hidden')
    press(oldTrace, 'Trace from above instead')
    assert.deepEqual([screen.calls.opened.length, screen.calls.away], [0, 0])
  }

  // Where there is no camera, Upright is a drawing and says so.
  {
    const tree = open(tracing, 'web').render()
    assert.equal(fitCamera(tree).upright?.showing, true)
    assert.ok([...walk(tree)].some(({ props }) => /This page is a drawing/.test(String(props.children))))
  }
  // At the largest text, Pause and Refit come before anything that scrolls.
  {
    const [panel] = found(open(tracing, 'ios', { live: true, fontScale: 3 }).render(), 'Panel')
    assert.deepEqual([panel.props.largeText, panel.props.actionsFirst], [true, true])
  }

  // 13c. The page check (#117), on screen over a live camera that reports synthetic sightings.
  {
    type PageSide = { findPage: number | null; onPageSighting: (sighting: unknown) => void }
    const pageSide = (tree: unknown) => found(tree, 'PaperCamera')[0].props.sideFit as PageSide
    const flat = (corners: readonly Point[]) => corners.flatMap(({ x, y }) => [x, y])
    const sheet = flat(seeSheet('letter', 'portrait', recommendedPose('right', 'phone', 0.75)))
    const book = [0.08, 0.06, 0.42, 0.04, 0.44, 0.24, 0.1, 0.27]
    // A square sheet where the Letter page should be: a rectangle, but not this page.
    const squarePage = { width: 216, height: 216 }
    const square = flat([{ x: 0, y: 0 }, { x: 216, y: 0 }, { x: 216, y: 216 }, { x: 0, y: 216 }].map((point) => seePagePoint(point, squarePage, recommendedPose('right', 'phone', 0.75))))
    const say = (screen: ReturnType<typeof open>, quads: number[][], { ageMs = 20, turn = 'portrait', request }: { ageMs?: number; turn?: string; request?: number } = {}) => {
      const sideFit = pageSide(screen.render())
      sideFit.onPageSighting({ request: request ?? sideFit.findPage, quads, turn, ageMs })
      return screen.render()
    }
    const notices = (tree: unknown) => found(tree, 'Notice').map(({ props }) => props.title)
    const ticks = (tree: unknown) => found(tree, 'Tick')
    const tickAll = (screen: ReturnType<typeof open>) => {
      for (let index = 0; index < 4; index += 1) {
        const tick = ticks(screen.render())[index]
        ;(tick.props.onChange as (checked: boolean) => void)(true)
      }
      return screen.render()
    }
    const standing: SideFitDraft = { ...newDraft, step: 'stand' }
    const finding: SideFitDraft = { ...newDraft, step: 'find' }

    // Only the qualified position looks for the page: an iPhone build with the finder. Otherwise Next marks corners.
    for (const [options, next] of [[{ finder: true }, 'find'], [{ finder: false }, 'mark'], [{ finder: true, isPad: true }, 'mark']] as const) {
      const screen = open(standing, 'ios', { live: true, ...options })
      press(screen.render(), 'Next')
      assert.equal(screen.calls.change.at(-1)?.step, next, `${JSON.stringify(options)}: Next goes to ${next}`)
    }
    {
      const screen = open({ ...standing, view: 'angled' }, 'ios', { live: true, finder: true })
      press(screen.render(), 'Next')
      assert.equal(screen.calls.change.at(-1)?.step, 'mark', 'the angled view is not the qualified position')
    }
    // A deferred position on the find step itself (here, a phone on its side) says why, and offers marking by hand.
    {
      const screen = open(finding, 'ios', { live: true, finder: true })
      screen.feed.report = { ...screen.feed.report, width: 520, height: 390, viewWidth: 520, viewHeight: 390 }
      const tree = screen.render()
      assert.deepEqual(notices(tree), ['Finding the page isn’t ready here'])
      assert.equal(found(tree, 'Action', { label: 'Use this page' }).length, 0)
      assert.equal(pageSide(tree).findPage, null, 'nothing is looked for')
      press(tree, 'Mark the corners myself')
      assert.deepEqual([screen.calls.change.at(-1)?.step, screen.calls.change.at(-1)?.source], ['mark', 'manual'])
    }

    // Looking (loading), then every rejection with its next step, then the page.
    {
      const screen = open(finding, 'ios', { live: true, finder: true })
      let tree = screen.render()
      assert.equal(found(tree, 'Panel')[0].props.title, 'Check the page')
      assert.ok(typeof pageSide(tree).findPage === 'number', 'a look is asked for')
      assert.ok([...walk(tree)].some(({ props }) => props.children === 'Looking for the paper…'))
      assert.ok(disabled(tree, 'Use this page'))
      for (const [quads, title] of [
        [[], 'No paper in the picture'],
        [[sheet, book], 'More than one rectangle'],
        [[sheet.map((value, index) => (index % 2 === 0 ? value - 0.2 : value))], 'Part of the page is cut off'],
        [[square], 'Not sure this is the page'],
      ] as const) {
        tree = say(screen, quads as unknown as number[][])
        assert.deepEqual(notices(tree), [title], `${title}`)
        assert.equal(ticks(tree).length, 0, `${title}: nothing to tick`)
        assert.ok(disabled(tree, 'Use this page'))
      }
      tree = say(screen, [sheet], { ageMs: 900 })
      assert.deepEqual(notices(tree), ['Looking again'], 'a late frame')
      // One sighting isn't enough; two that agree are.
      tree = say(screen, [sheet])
      assert.deepEqual([notices(tree), ticks(tree).length], [[], 0])
      tree = say(screen, [sheet])
      assert.deepEqual(ticks(tree).map(({ props }) => props.label), ['It’s Letter paper', 'The page stands tall', 'Near is by your child’s edge', 'Far is by the far edge'])
      const shownPage = fitCamera(tree) as unknown as { found: { corners: Point[]; near: Point; far: Point } }
      assert.equal(shownPage.found.corners.length, 4, 'the found sheet is drawn with Near and Far')
      assert.ok(shownPage.found.far.y < shownPage.found.near.y, 'Far is higher in the picture than Near')
      // Use this page waits for all four ticks.
      for (let index = 0; index < 3; index += 1) (ticks(screen.render())[index].props.onChange as (checked: boolean) => void)(true)
      assert.ok(disabled(screen.render(), 'Use this page'), 'three of four ticked')
      tree = tickAll(screen)
      assert.ok(!disabled(tree, 'Use this page'))
      // Stale: the grown-up looked away and the camera stopped answering. The screen says so by itself, on time.
      screen.pageClock.ms += pageCheckModule.pageCheckLimits.freshMs - 30
      screen.timers.advance(pageCheckModule.pageCheckLimits.freshMs - 30)
      assert.ok(!screen.runtime.isDirty(), 'still fresh')
      screen.pageClock.ms += 2000
      screen.timers.advance(2000)
      assert.ok(screen.runtime.isDirty(), 'the screen looks again when the sheet goes stale')
      tree = screen.render()
      assert.deepEqual(notices(tree), ['Looking again'])
      assert.ok(disabled(tree, 'Use this page'), 'a stale placement can\'t be used')
      // A fresh look of the same sheet keeps the ticks; a moved sheet clears them.
      tree = say(screen, [sheet])
      assert.ok(!disabled(tree, 'Use this page'))
      const moved = sheet.map((value, index) => (index % 2 === 0 ? value - 0.03 : value))
      tree = say(screen, [moved])
      assert.deepEqual(notices(tree), ['Not sure this is the page'], 'the sheet moved')
      tree = say(screen, [moved])
      assert.ok(ticks(tree).every(({ props }) => props.checked === false), 'a moved sheet is checked afresh')
      tree = tickAll(screen)
      press(tree, 'Use this page')
      const used = screen.calls.change.at(-1)!
      assert.deepEqual([used.step, used.source, used.size, used.orientation, used.turn, used.corners.length], ['confirm', 'found', 'letter', 'portrait', 'portrait', 4])
    }

    // Swap near and far turns the sheet round and asks for those two ticks again.
    {
      const screen = open(finding, 'ios', { live: true, finder: true })
      say(screen, [sheet])
      let tree = say(screen, [sheet])
      const before = (fitCamera(tree) as unknown as { found: { corners: Point[]; near: Point; far: Point } }).found
      tickAll(screen)
      press(screen.render(), 'Swap near and far')
      tree = screen.render()
      const after = (fitCamera(tree) as unknown as { found: { corners: Point[]; near: Point; far: Point } }).found
      nearPoint(after.near, before.far, 1e-9, 'Near is where Far was')
      assert.deepEqual(ticks(tree).map(({ props }) => props.checked), [true, true, false, false])
      tickAll(screen)
      press(screen.render(), 'Use this page')
      assert.deepEqual(screen.calls.change.at(-1)!.corners, after.corners, 'the swapped sheet is the one used')
    }

    // Mark the corners myself starts from the found sheet, by hand: never found.
    {
      const screen = open(finding, 'ios', { live: true, finder: true })
      say(screen, [sheet])
      press(say(screen, [sheet]), 'Mark the corners myself')
      const draft = screen.calls.change.at(-1)!
      assert.deepEqual([draft.step, draft.source, draft.corners.length], ['mark', 'manual', 4])
    }

    // Resigning, the background and leaving stop the look and forget what it found; an answer to an old look is dropped.
    for (const state of ['inactive', 'background']) {
      const screen = open(finding, 'ios', { live: true, finder: true })
      const first = pageSide(screen.render()).findPage
      say(screen, [sheet])
      say(screen, [sheet])
      screen.appState.set(state)
      let tree = screen.render()
      assert.equal(pageSide(tree).findPage, null, `${state}: the look stops`)
      assert.equal(ticks(tree).length, 0, `${state}: and what it found is gone`)
      screen.appState.set('active')
      tree = screen.render()
      const second = pageSide(tree).findPage
      assert.ok(typeof second === 'number' && second !== first, `${state}: coming back is a new look`)
      say(screen, [sheet], { request: first! })
      tree = say(screen, [sheet], { request: first! })
      assert.equal(ticks(tree).length, 0, `${state}: answers to the old look are dropped`)
      assert.ok([...walk(tree)].some(({ props }) => props.children === 'Looking for the paper…'))
    }
    // Fix round 1 (#212), item 1: what was ticked, and a swap, belong to one sheet in one look. Every look's sheets are
    // counted from 1 again, so without that a cleared tick came back for the next look's first sheet.
    type Shown = { found: { corners: Point[]; near: Point; far: Point } | null }
    const shownCorners = (tree: unknown) => (fitCamera(tree) as unknown as Shown).found?.corners
    const confirmAll = (screen: ReturnType<typeof open>) => {
      say(screen, [sheet])
      const plain = shownCorners(say(screen, [sheet]))
      tickAll(screen)
      press(screen.render(), 'Swap near and far')
      tickAll(screen)
      const tree = screen.render()
      assert.ok(!disabled(tree, 'Use this page'), 'all four ticked, swapped')
      assert.notDeepEqual(shownCorners(tree), plain)
      return plain
    }
    const afresh = (screen: ReturnType<typeof open>, plain: Point[] | undefined, why: string) => {
      say(screen, [sheet])
      const tree = say(screen, [sheet])
      assert.equal(ticks(tree).length, 4, `${why}: the sheet is found again`)
      assert.deepEqual(ticks(tree).map(({ props }) => props.checked), [false, false, false, false], `${why}: nothing ticked comes back`)
      assert.deepEqual(shownCorners(tree), plain, `${why}: nor the swap`)
      assert.ok(disabled(tree, 'Use this page'), `${why}: Use this page waits for new ticks`)
    }
    for (const state of ['inactive', 'background']) {
      const screen = open(finding, 'ios', { live: true, finder: true })
      const plain = confirmAll(screen)
      screen.appState.set(state)
      screen.render()
      screen.appState.set('active')
      afresh(screen, plain, state)
    }
    // Leaving the screen's focus (another screen on top) and coming back.
    {
      const screen = open(finding, 'ios', { live: true, finder: true })
      const plain = confirmAll(screen)
      screen.navigation.focused = false
      screen.render()
      screen.navigation.focused = true
      afresh(screen, plain, 'back into focus')
    }
    // Use this page, then Back: the sheet is looked for again and confirmed again.
    {
      const screen = open(finding, 'ios', { live: true, finder: true })
      const plain = confirmAll(screen)
      press(screen.render(), 'Use this page')
      screen.fit.draft = screen.calls.change.at(-1)!
      assert.equal(pageSide(screen.render()).findPage, null, 'confirming: no look')
      screen.back()
      screen.fit.draft = screen.calls.change.at(-1)!
      assert.equal(screen.fit.draft.step, 'find')
      afresh(screen, plain, 'Use this page, then Back')
    }
    // Back to the stand and on again: a new look.
    {
      const screen = open(finding, 'ios', { live: true, finder: true })
      const plain = confirmAll(screen)
      screen.back()
      screen.fit.draft = screen.calls.change.at(-1)!
      assert.equal(screen.fit.draft.step, 'stand')
      screen.render()
      press(screen.render(), 'Next')
      screen.fit.draft = screen.calls.change.at(-1)!
      afresh(screen, plain, 'Back to the stand, then Next')
    }
    // A different sheet in the same look: the swap goes with the ticks.
    {
      const screen = open(finding, 'ios', { live: true, finder: true })
      confirmAll(screen)
      const moved = sheet.map((value, index) => (index % 2 === 0 ? value - 0.03 : value))
      say(screen, [moved])
      const tree = say(screen, [moved])
      assert.deepEqual(ticks(tree).map(({ props }) => props.checked), [false, false, false, false])
      const expected = pageCheckModule.orderForPage(pageCheckModule.readQuad(moved)!, 'right', 0.75)
      assert.deepEqual(shownCorners(tree), expected, 'a new sheet is shown as found, not swapped')
    }

    // Item 3: Back from marking to the page check with four corners marked by hand: only the page being found shows,
    // the camera's focus is free, and the fit stays the grown-up's.
    {
      const screen = open({ ...four, step: 'mark' }, 'ios', { live: true, finder: true })
      screen.render()
      screen.back()
      const back = screen.calls.change.at(-1)!
      assert.deepEqual([back.step, back.corners.length, back.source], ['find', 4, 'manual'])
      screen.fit.draft = back
      const tree = say(screen, [sheet])
      assert.equal((pageSide(tree) as PageSide & { holdFocus: boolean }).holdFocus, false, 'the page check holds no focus')
      press(say(screen, [sheet]), 'Mark the corners myself')
      assert.equal(screen.calls.change.at(-1)!.source, 'manual')
    }

    // Item 6: the page check at the largest text: the panel scrolls, and every tick and button is still there.
    {
      const screen = open(finding, 'ios', { live: true, finder: true, fontScale: 3 })
      say(screen, [sheet])
      const tree = say(screen, [sheet])
      assert.equal(found(tree, 'Panel')[0].props.largeText, true)
      assert.equal(ticks(tree).length, 4)
      for (const label of ['Use this page', 'Mark the corners myself', 'Cancel', 'Swap near and far']) assert.equal(found(tree, 'Action', { label }).length, 1, label)
    }

    {
      const screen = open(finding, 'ios', { live: true, finder: true })
      say(screen, [sheet])
      say(screen, [sheet])
      press(screen.render(), 'Cancel')
      assert.equal(screen.calls.discard, 1, 'Cancel clears the fit')
      assert.equal(pageSide(screen.render()).findPage, null, 'and stops the look')
    }

    // A found sheet goes back to looking on Back, and its tracing step stays the fixed camera.
    {
      const foundSheet = seeSheet('letter', 'portrait', recommendedPose('right', 'phone', 0.75))
      const placed = sideFitModel.takeFoundPage(finding, { id: 1, corners: foundSheet, anchor: foundSheet, turn: 'portrait', agreeing: 2, seenAt: 0 })
      let screen = open(placed, 'ios', { live: true, finder: true })
      screen.render()
      screen.back()
      assert.deepEqual([screen.calls.change.at(-1)?.step, screen.calls.change.at(-1)?.corners.length], ['find', 0])
      screen = open({ ...placed, step: 'trace' }, 'ios', { live: true, finder: true })
      assert.equal(found(screen.render(), 'Panel')[0].props.title, 'Keep the paper and phone still', 'a found sheet traced without Looks right, or by a build that can\'t, is never followed')
    }

    // In the browser the stand-in reports its own drawn sheet, and says it is a drawing.
    {
      const screen = open(finding, 'web', {})
      screen.render()
      for (let look = 0; look < pageCheckModule.pageCheckLimits.agreeing; look += 1) {
        screen.timers.advance(400)
        screen.render()
      }
      const tree = screen.render()
      assert.equal(ticks(tree).length, 4, 'the stand-in sheet is found')
      assert.ok([...walk(tree)].some(({ props }) => /This page is a drawing/.test(String(props.children))))
    }
  }

  // 13d. Tracing locks at the qualified position (#118). Pause hides the Fish behind a protected pause; nothing but a
  //      grown-up's Unlock goes on from it, through any interruption and return; and the review after Unlock can trace
  //      again, reset, fall back or go back to the pause. Stick to paper's child mode and lock are the ones used.
  {
    const copy = traceGuardCopyModule
    const panelOf = (tree: unknown) => found(tree, 'Panel')[0].props
    const labels = (tree: unknown) => found(tree, 'Action').map(({ props }) => props.label)
    const badge = (tree: unknown) => found(tree, 'LockBadge')[0]?.props as { onUnlock: () => void; unlockLine?: string } | undefined
    const cover = (tree: unknown) => (found(tree, 'FitCamera')[0].props.cover as El | undefined)?.type
    const saying = (tree: unknown, text: string) => found(tree, 'Text', { children: text }).length
    /** Looks right over a live camera, from a fit the grown-up checked. */
    const lock = (draft: SideFitDraft = four, options: { finder?: boolean; isPad?: boolean; insets?: Insets; window?: { width: number; height: number }; follower?: boolean } = {}) => {
      const screen = open({ ...draft, step: 'confirm' }, 'ios', { live: true, ...options })
      side(screen.render()).onUprightState('showing')
      press(screen.render(), 'Looks right')
      follow(screen)
      side(screen.render()).onUprightState('showing')
      return screen
    }
    /** What useSideFit's `away` does with the fit: it is checked again, and a found page looked for again. */
    const lookedAgain = (screen: ReturnType<typeof open>) => {
      screen.fit.draft = sideFitModel.checkAgain(screen.fit.draft)
      screen.fit.returning = true
      return screen.render()
    }
    {
      const screen = lock()
      badge(screen.render())!.onUnlock()
      const review = lookedAgain(screen)
      press(review, 'Done')
      const changes = screen.calls.change.length
      press(review, 'Looks right')
      assert.equal(screen.calls.change.length, changes, 'Looks right queued in the same frame as Done cannot restart tracing')
      await ticks()
      const release = finishCamera(screen.render())
      press(review, 'Cancel')
      await ticks()
      assert.deepEqual([screen.calls.discard, screen.calls.left], [1, 0], 'a queued Cancel cannot end an active camera handoff')
      release.onReleased(release.releaseKey)
      assert.deepEqual(screen.calls.replaced, [snapRoute])
    }
    {
      const screen = lock()
      badge(screen.render())!.onUnlock()
      const review = lookedAgain(screen)
      screen.results.discard = false
      press(review, 'Cancel')
      await ticks()
      press(review, copy.backToPause)
      assert.equal(screen.childMode.armed.at(-1), false, 'a queued Back to pause cannot relock after Cancel failed to clear the fit')
    }

    for (const step of ['find', 'mark', 'confirm', 'permission'] as const) {
      const screen = lock({ ...four, source: 'found' })
      assert.equal(found(screen.render(), 'Action', { label: 'Done' }).length, 0, 'the locked child cannot leave')
      badge(screen.render())!.onUnlock()
      lookedAgain(screen)
      screen.fit.draft = { ...screen.fit.draft, step: step === 'permission' ? 'confirm' : step }
      if (step === 'permission') {
        screen.camera.granted = false
        screen.camera.cameraOn = false
        screen.camera.access = 'denied'
      }
      const review = screen.render()
      press(review, 'Done')
      await ticks()
      const camera = finishCamera(screen.render())
      assert.equal(camera.wanted, false, 'Done after the grown-up unlocks releases tracking')
      camera.onReleased(camera.releaseKey)
      assert.deepEqual(screen.calls.replaced, [snapRoute], 'a grown-up can finish a tracked trace without relocking')
    }

    // From Looks right, tracing is locked: Pause and the lock, and nothing that moves, refits or leaves.
    {
      const screen = lock()
      const tree = screen.render()
      assert.deepEqual([screen.childMode.armed, screen.childMode.locked, screen.childMode.swipes], [[true], true, false], 'locked, with the swipes off after Unlock too')
      assert.deepEqual([panelOf(tree).title, panelOf(tree).onBack, panelOf(tree).actionsFirst], ['Keep the paper and phone still', undefined, true])
      assert.deepEqual(labels(tree), ['Pause'])
      assert.ok(badge(tree), 'the lock')
      for (const control of ['FadeRow', 'ViewChoice', 'Choice', 'HoldStill', 'Notice']) assert.equal(found(tree, control).length, 0, `no ${control}`)
      assert.equal(saying(tree, copy.guardTracingLine), 1)
      assert.deepEqual([cover(tree), side(tree).frozen], [undefined, false], 'the Fish shows while tracing')
      // Back on the phone, Close and the swipes are refused, and the panel says how to unlock.
      assert.equal(screen.back(), true)
      const refused = screen.render()
      assert.deepEqual([screen.calls.left, screen.calls.change.length, saying(refused, copy.guardBlocked), panelOf(refused).title], [0, 0, 1, 'Keep the paper and phone still'], 'Back')
      const swiped = lock()
      assert.equal(saying(swiped.render(), copy.guardBlocked), 0)
      swiped.childMode.onBlocked!()
      assert.deepEqual([saying(swiped.render(), copy.guardBlocked), swiped.calls.left], [1, 0], 'Close or a swipe')
    }
    // Anywhere else tracing is as before: the research hasn't qualified it (pageCheck.ts).
    for (const [name, draft, options] of [['Angled', { ...four, view: 'angled' as const }, {}], ['iPad', four, { isPad: true }]] as const) {
      const screen = lock(draft, options)
      const tree = screen.render()
      assert.deepEqual([screen.childMode.armed, screen.childMode.locked], [[], false], `${name}: not locked`)
      assert.ok(['Pause', 'Refit', 'Done'].every((label) => labels(tree).includes(label)), `${name}: the usual controls`)
    }

    // Pause: the Fish goes at once, behind one picture cue that says the same words aloud, and child mode stays on.
    {
      const screen = lock()
      press(screen.render(), 'Pause')
      const tree = screen.render()
      assert.deepEqual([panelOf(tree).title, panelOf(tree).spoken, panelOf(tree).onBack], [copy.guardPausedTitle, copy.pauseCue, undefined])
      assert.equal(cover(tree), 'PauseCue', 'the cue covers the picture: no Fish, corners or page')
      assert.deepEqual(labels(tree), [], 'no Continue, and nothing to adjust')
      assert.ok(badge(tree))
      assert.equal(saying(tree, copy.guardPausedLine), 1)
      assert.deepEqual([screen.childMode.armed, side(tree).frozen, screen.calls.change.length], [[true], true, 0], 'still locked, the picture stopped, the fit untouched')
    }

    // Neither a new camera frame, time, a return to the app, nor Back can end a protected pause.
    {
      const screen = lock()
      press(screen.render(), 'Pause')
      for (let frame = 0; frame < 5; frame += 1) side(screen.render()).onCameraFrame({ ...screen.feed.report })
      screen.timers.advance(60_000)
      screen.appState.set('active')
      assert.equal(screen.back(), true)
      const tree = screen.render()
      assert.deepEqual([panelOf(tree).title, cover(tree), labels(tree), screen.calls.left, screen.calls.change.length], [copy.guardPausedTitle, 'PauseCue', [], 0, 0])
      assert.equal(saying(tree, copy.guardBlocked), 1)
      // A turn behind the pause leaves the fit alone until a grown-up unlocks.
      side(tree).onCameraFrame({ ...screen.feed.report, turn: 'landscapeLeft' })
      assert.deepEqual([panelOf(screen.render()).title, screen.calls.away, screen.calls.change.length], [copy.guardPausedTitle, 0, 0])
    }

    // Anything that interrupts the picture while tracing pauses it the same way, and coming back leaves it paused.
    type Screen = ReturnType<typeof open>
    const lost = (screen: Screen) => (found(screen.render(), 'PaperCamera')[0].props.onCameraLost as () => void)()
    const interruptions: [string, (screen: Screen) => void, (screen: Screen) => void][] = [
      ['a call', (screen) => screen.appState.set('inactive'), (screen) => screen.appState.set('active')],
      ['the background', (screen) => screen.appState.set('background'), (screen) => screen.appState.set('active')],
      ['the camera stopping', lost, () => undefined],
      ['camera permission going', (screen) => { screen.camera.granted = false; screen.camera.cameraOn = false }, (screen) => { screen.camera.granted = true; screen.camera.cameraOn = true }],
      ['the camera failing', (screen) => { screen.camera.access = 'unavailable' }, (screen) => { screen.camera.access = 'granted' }],
      ['a turn', (screen) => side(screen.render()).onCameraFrame({ ...screen.feed.report, turn: 'landscapeLeft' }), (screen) => side(screen.render()).onCameraFrame({ ...screen.feed.report, turn: 'portrait' })],
      ['another screen', (screen) => { screen.navigation.focused = false }, (screen) => { screen.navigation.focused = true }],
      ['the fit checked again', (screen) => { lookedAgain(screen) }, () => undefined],
    ]
    for (const [name, cut, restore] of interruptions) {
      const screen = lock()
      cut(screen)
      let tree = screen.render()
      assert.deepEqual([panelOf(tree).title, cover(tree), labels(tree)], [copy.guardPausedTitle, 'PauseCue', []], `${name}: paused, the Fish hidden, nothing to tap`)
      restore(screen)
      tree = screen.render()
      assert.deepEqual([panelOf(tree).title, cover(tree), labels(tree)], [copy.guardPausedTitle, 'PauseCue', []], `${name}: still paused on return`)
      assert.deepEqual([screen.childMode.armed, screen.calls.left], [[true], 0], `${name}: still locked`)
    }

    // Unlock: a fresh look at the fit for a grown-up, who can trace again, reset, fall back or go back to the pause.
    {
      const screen = lock({ ...four, fade: 0.35 })
      press(screen.render(), 'Pause')
      const unlock = () => {
        badge(screen.render())!.onUnlock()
        return lookedAgain(screen)
      }
      let tree = unlock()
      assert.deepEqual([screen.childMode.armed, screen.calls.away], [[true, false], 1], 'Unlock lets go of child mode and checks the fit again')
      assert.deepEqual([panelOf(tree).title, cover(tree), side(tree).frozen, typeof panelOf(tree).onBack], ['Is the Fish still on the paper?', undefined, false, 'function'], 'the fresh picture, with the Fish, to check')
      for (const label of ['Looks right', 'Refit', copy.backToPause, 'Cancel', 'Trace from above instead']) assert.equal(found(tree, 'Action', { label }).length, 1, label)
      assert.deepEqual([screen.fit.draft.fade, screen.fit.draft.view, screen.fit.draft.hand], [0.35, 'upright', 'right'], 'the adjustments stay')

      // Back to the pause three ways: the button, the panel's Back and the phone's Back. Each locks again.
      press(tree, copy.backToPause)
      assert.deepEqual([panelOf(screen.render()).title, screen.childMode.armed], [copy.guardPausedTitle, [true, false, true]])
      ;(panelOf(unlock()).onBack as () => void)()
      assert.deepEqual([panelOf(screen.render()).title, screen.childMode.armed.at(-1)], [copy.guardPausedTitle, true])
      unlock()
      assert.equal(screen.back(), true)
      assert.deepEqual([panelOf(screen.render()).title, screen.childMode.armed.at(-1), screen.calls.left], [copy.guardPausedTitle, true, 0])

      // Looks right traces again, locked.
      press(unlock(), 'Looks right')
      tree = follow(screen)
      assert.deepEqual([panelOf(tree).title, cover(tree), screen.childMode.armed.at(-1), screen.fit.draft.step], ['Keep the paper and phone still', undefined, true, 'trace'])

      // Refit starts the corners again, and keeps the paper, hand, fade and view.
      press(screen.render(), 'Pause')
      press(unlock(), 'Refit')
      const [from] = screen.calls.refit
      const reset = sideFitModel.refit(from)
      assert.deepEqual([reset.step, reset.corners.length, reset.fade, reset.view, reset.hand, reset.size], ['mark', 0, 0.35, 'upright', 'right', 'letter'])

      // Trace from above is the fallback.
      press(screen.render(), copy.backToPause)
      press(unlock(), 'Trace from above instead')
      assert.deepEqual(screen.calls.opened, [{ pathname: '/paper/[id]', params: { id: 'fish', level: 'simple' } }])
    }

    // A found page is looked for again after Unlock (#117), and the look stops behind the pause.
    {
      type PageSide = { findPage: number | null }
      const sheet = seeSheet('letter', 'portrait', recommendedPose('right', 'phone', 0.75))
      const placed = sideFitModel.takeFoundPage({ ...sideFitModel.newDraft, step: 'find' }, { id: 1, corners: sheet, anchor: sheet, turn: 'portrait', agreeing: 2, seenAt: 0 })
      const screen = lock(placed, { finder: true })
      assert.equal(screen.childMode.locked, true, 'a found page locks too')
      press(screen.render(), 'Pause')
      badge(screen.render())!.onUnlock()
      let tree = lookedAgain(screen)
      assert.deepEqual([panelOf(tree).title, screen.fit.draft.corners.length, found(tree, 'Action', { label: copy.backToPause }).length], ['Check the page', 0, 1])
      assert.notEqual((found(tree, 'PaperCamera')[0].props.sideFit as PageSide).findPage, null, 'a fresh look')
      press(tree, copy.backToPause)
      tree = screen.render()
      assert.deepEqual([panelOf(tree).title, cover(tree), (found(tree, 'PaperCamera')[0].props.sideFit as PageSide).findPage], [copy.guardPausedTitle, 'PauseCue', null])
    }

    // Never revived: a Looks right, Back to pause or Unlock left over from before does nothing.
    {
      const screen = lock()
      press(screen.render(), 'Pause')
      badge(screen.render())!.onUnlock()
      const review = lookedAgain(screen)
      assert.equal(badge(review), undefined, 'no lock while reviewing')
      press(review, copy.backToPause)
      const changes = screen.calls.change.length
      press(review, 'Looks right')
      assert.deepEqual([panelOf(screen.render()).title, screen.childMode.armed, screen.calls.change.length], [copy.guardPausedTitle, [true, false, true], changes], 'an old Looks right')
      const pausedTree = screen.render()
      badge(pausedTree)!.onUnlock()
      badge(pausedTree)!.onUnlock()
      assert.deepEqual([screen.childMode.armed, screen.calls.away], [[true, false, true, false], 2], 'a second Unlock, from VoiceOver\'s question answered late')
      // Cancel while reviewing: an old Back to pause can't lock a screen that is leaving.
      const again = lookedAgain(screen)
      const { gate, release } = held()
      screen.gates.discard = gate
      press(again, 'Cancel')
      assert.equal(found(screen.render(), 'Action', { label: copy.backToPause })[0].props.disabled, true)
      press(again, copy.backToPause)
      release()
      await ticks()
      assert.deepEqual([screen.childMode.armed.at(-1), screen.calls.left], [false, 1], 'gone, not locked')
    }
    {
      const screen = lock()
      const tracingTree = screen.render()
      badge(tracingTree)!.onUnlock()
      lookedAgain(screen)
      press(tracingTree, 'Pause')
      assert.equal(panelOf(screen.render()).title, 'Is the Fish still on the paper?', 'an old Pause doesn\'t lock the review')
    }

    // Fix round 1 (#215), item 1: after Unlock with the camera still failing, the grown-up can always get out: try the
    // camera again, trace from above, or Cancel. Back still goes back to the pause, which is no trap any more.
    for (const way of ['Cancel', 'Trace from above instead'] as const) {
      const screen = lock()
      screen.camera.access = 'unavailable'
      assert.equal(panelOf(screen.render()).title, copy.guardPausedTitle)
      badge(screen.render())!.onUnlock()
      const tree = lookedAgain(screen)
      assert.equal(panelOf(tree).title, 'The camera didn’t start')
      assert.deepEqual(labels(tree), ['Try again', 'Trace from above instead', 'Done', 'Cancel'], 'every way out')
      press(tree, way)
      await ticks()
      if (way === 'Cancel') assert.deepEqual([screen.calls.discard, screen.calls.left, screen.childMode.armed], [1, 1, [true, false]], 'Cancel leaves, unlocked')
      else assert.deepEqual([screen.calls.opened.length, screen.childMode.armed], [1, [true, false]], 'On paper opens, unlocked')
    }
    {
      // Without a review, the panel is as before.
      const screen = open({ ...four, step: 'confirm' }, 'ios', { live: true })
      screen.camera.access = 'unavailable'
      assert.deepEqual(labels(screen.render()), ['Try again'])
    }

    // Fix round 1 (#215), item 2: the upright page failing while locked would show the live Angled picture: it pauses
    // and hides the Fish like any other doubt. After Unlock the check says so, and tracing in the Angled view that shows
    // instead isn't locked.
    {
      const screen = lock()
      side(screen.render()).onUprightState('failed')
      let tree = screen.render()
      assert.deepEqual([panelOf(tree).title, cover(tree), labels(tree), screen.childMode.armed], [copy.guardPausedTitle, 'PauseCue', [], [true]])
      badge(tree)!.onUnlock()
      tree = lookedAgain(screen)
      assert.equal(found(tree, 'Notice', { title: 'The upright page didn’t open' }).length, 1)
      press(tree, 'Looks right')
      tree = follow(screen)
      assert.deepEqual([screen.childMode.armed, screen.childMode.locked], [[true, false], false], 'the Angled picture: not the qualified position')
      assert.ok(labels(tree).includes('Refit'), 'the usual controls')
      // Fix round 2 (#215): Upright again from there is the qualified position, so it goes back to the grown-up's check,
      // never on to unlocked tracing. Looks right there locks it.
      ;(found(tree, 'ViewChoice')[0].props.onChange as (view: string) => void)('upright')
      tree = follow(screen)
      assert.deepEqual([screen.fit.draft.step, screen.fit.draft.view, panelOf(tree).title, screen.childMode.armed], ['confirm', 'upright', 'Is the Fish still on the paper?', [true, false]])
      side(tree).onUprightState('showing')
      press(screen.render(), 'Looks right')
      tree = follow(screen)
      assert.deepEqual([screen.fit.draft.step, screen.childMode.armed.at(-1), labels(tree)], ['trace', true, ['Pause']], 'locked by Looks right')
    }
    // The same from Angled chosen by hand while tracing unlocked; anywhere unqualified, Upright stays on the tracing step.
    for (const [name, options, checks] of [['qualified', {}, true], ['iPad', { isPad: true }, false]] as const) {
      const screen = lock({ ...four, view: 'angled' }, options)
      ;(found(screen.render(), 'ViewChoice')[0].props.onChange as (view: string) => void)('upright')
      follow(screen)
      assert.deepEqual([screen.fit.draft.step, screen.fit.draft.view, screen.childMode.armed], [checks ? 'confirm' : 'trace', 'upright', []], name)
    }

    // Fix round 1 (#215), item 4: nothing behind the cue reaches VoiceOver: not "Starting the camera…" with the camera
    // gone, nor "Getting the upright page ready…" after a return.
    {
      const screen = lock()
      press(screen.render(), 'Pause')
      screen.navigation.focused = false
      screen.render()
      screen.navigation.focused = true
      let tree = screen.render()
      assert.deepEqual([cover(tree), saying(tree, 'Getting the upright page ready…')], ['PauseCue', 0], 'the upright page starting again')
      screen.feed.report = null as never
      tree = screen.render()
      assert.deepEqual([cover(tree), saying(tree, 'Starting the camera…')], ['PauseCue', 0], 'the camera gone')
    }
    // Item 3: the cue is told the text size and what covers the top of the camera view beside the panel.
    {
      const screen = lock(four, { insets: { top: 24, right: 0, bottom: 20, left: 0 }, window: { width: 1180, height: 820 } })
      screen.size.fontScale = 3
      press(screen.render(), 'Pause')
      const coverProps = (found(screen.render(), 'FitCamera')[0].props.cover as El).props
      assert.deepEqual([coverProps.fontScale, coverProps.topInset], [3, 24])
    }

    // Fix round 1 (#215), item 5: a way out after Unlock (Trace from above, Draw on the screen) ends the review: coming
    // back is an ordinary check, whose Back steps back instead of locking.
    {
      const screen = lock()
      press(screen.render(), 'Pause')
      badge(screen.render())!.onUnlock()
      press(lookedAgain(screen), 'Trace from above instead')
      let tree = screen.render()
      assert.equal(found(tree, 'Action', { label: copy.backToPause }).length, 0, 'no review on return')
      screen.back()
      tree = follow(screen)
      assert.deepEqual([screen.fit.draft.step, panelOf(tree).title, screen.childMode.armed], ['mark', 'All four corners', [true, false]], 'Back steps back, unlocked')
    }
    {
      const screen = lock()
      press(screen.render(), 'Pause')
      screen.camera.granted = false
      screen.camera.cameraOn = false
      badge(screen.render())!.onUnlock()
      const tree = lookedAgain(screen)
      assert.equal(panelOf(tree).title, 'Use the camera')
      press(tree, 'Draw on the screen instead')
      screen.render()
      screen.back()
      assert.deepEqual([screen.calls.change.at(-1)?.step, screen.childMode.armed], ['stand', [true, false]], 'Draw on the screen: Back steps back')
    }

    // Fix round 1 (#215), items 6 and 7: the side fit's lock says what Unlock leads to here, and a refusal is said only
    // until the next move: the pause doesn't repeat it.
    {
      const screen = lock()
      assert.equal(badge(screen.render())!.unlockLine as unknown, copy.unlockLine)
      screen.back()
      assert.equal(saying(screen.render(), copy.guardBlocked), 1)
      press(screen.render(), 'Pause')
      const tree = screen.render()
      assert.deepEqual([saying(tree, copy.guardBlocked), (badge(tree) as { unlockLine?: string }).unlockLine], [0, copy.unlockLine])
    }

    // UX-02: at 390 and 1280 points, both ways round, and at the largest text, Pause and the lock come first.
    for (const window of [{ width: 390, height: 844 }, { width: 844, height: 390 }, { width: 1280, height: 800 }, { width: 800, height: 1280 }]) {
      for (const fontScale of [1, 3]) {
        const screen = lock()
        Object.assign(screen.size, window, { fontScale })
        let panel = panelOf(screen.render())
        const large = fontScale >= themeModule.theme.layout.stackedHeaderFontScale
        const where = `${window.width}×${window.height} at ${fontScale}×`
        assert.deepEqual([panel.largeText, panel.actionsFirst], [large, true], where)
        assert.deepEqual([found(panel.footer, 'Action', { label: 'Pause' }).length, found(panel.footer, 'LockBadge').length], [1, 1], `${where}: Pause and the lock`)
        press(screen.render(), 'Pause')
        panel = panelOf(screen.render())
        assert.deepEqual([panel.largeText, panel.actionsFirst, found(panel.footer, 'LockBadge').length], [large, true, 1], `${where}: paused`)
        const { panel: room } = sideFitLayout(window, noInsets, true)
        assert.ok(Math.min(room.width, room.height) >= paperThemeModule.paperTheme.size.badge + themeModule.theme.space.lg * 2, `${where}: room for the lock`)
      }
    }

    // 17. Following a moving page (#119): only a found sheet the grown-up confirmed, traced locked at the qualified
    //     position and shown upright, by a build that can follow it. The native view then draws the Fish in each frame's
    //     own pass, so this screen draws none over the moving picture. "Following paper" shows only while following is
    //     continuous, and a loss, a jump, an invalid fit or a long gap pauses for a grown-up (#215), never on its own.
    {
      const mode = traceModeModule
      type Report = { session: number; state: string; reason?: string }
      type Moving = { follow: { session: number; corners: number[]; page: number[]; guide: number[][]; fade: number; ink: number[] } | null; onFollowState: (report: Report) => void }
      const moving = (tree: unknown) => side(tree) as unknown as Moving
      const camera = (tree: unknown) => found(tree, 'FitCamera')[0].props as { nativeGuide: boolean; guideShown: boolean }
      const sheet = seeSheet('letter', 'portrait', recommendedPose('right', 'phone', 0.75))
      const foundFit = sideFitModel.takeFoundPage({ ...newDraft, step: 'find' }, { id: 1, corners: sheet, anchor: sheet, turn: 'portrait', agreeing: 2, seenAt: 0 })
      const following = (options: Parameters<typeof lock>[1] = {}) => lock(foundFit, { finder: true, follower: true, ...options })
      const report = (screen: ReturnType<typeof open>, state: string, session = moving(screen.render()).follow?.session ?? 1, reason?: string) => {
        moving(screen.render()).onFollowState({ session, state, ...(reason ? { reason } : {}) })
        return screen.render()
      }

      // Looks right starts run 1 from the fit just checked. No Fish from this screen, and none from the native view until
      // its first pair shows: the title waits.
      {
        const screen = following()
        let tree = screen.render()
        const request = moving(tree).follow!
        const fitted = sideFitModel.fittedCorners(screen.fit.draft, { aspect: 390 / 520, fieldOfView: 71.6, turn: 'portrait' })!
        assert.deepEqual([request.session, request.corners, request.page, request.fade], [1, fitted.flatMap(({ x, y }) => [x, y]), [215.9, 279.4], screen.fit.draft.fade])
        assert.deepEqual(request.ink, followGuideModule.inkNumbers(themeModule.theme.colors.ink))
        assert.deepEqual([camera(tree).nativeGuide, camera(tree).guideShown], [true, false], 'the screen draws no Fish over the moving picture')
        assert.deepEqual([panelOf(tree).title, saying(tree, mode.followTracingLine), saying(tree, copy.guardTracingLine)], [mode.followWaitTitle, 1, 0])
        assert.deepEqual([labels(tree), Boolean(badge(tree)), screen.childMode.armed], [['Pause'], true, [true]], 'locked, as any trace at the qualified position')

        // Continuous: "Following paper", and VoiceOver hears the Fish on the paper.
        const said = panelOf(tree).spoken
        assert.equal(said, mode.followWaitTitle, 'said once as tracing starts')
        tree = report(screen, 'following')
        assert.deepEqual([panelOf(tree).title, camera(tree).guideShown], [mode.sideFitModeTitle.following, true])
        // A missed update hides the Fish natively and takes the title away; a fresh pair brings both back on its own.
        tree = report(screen, 'held')
        assert.deepEqual([panelOf(tree).title, camera(tree).guideShown, cover(tree), screen.childMode.armed], [mode.followWaitTitle, false, undefined, [true]], 'held: no pause')
        tree = report(screen, 'following')
        assert.equal(panelOf(tree).title, mode.sideFitModeTitle.following, 'recovered without a grown-up')
        // Routine misses and recoveries change the title, never what VoiceOver is told: nothing queues or interrupts (#119 review).
        for (const state of ['held', 'following', 'held', 'following']) {
          tree = report(screen, state)
          assert.equal(panelOf(tree).spoken, said, `${state}: nothing announced`)
        }
        // A report about another run says nothing.
        for (const session of [0, 2]) tree = report(screen, 'lost', session, 'jump')
        assert.deepEqual([panelOf(tree).title, moving(tree).follow?.session], [mode.sideFitModeTitle.following, 1])

        // A loss: the protected pause, the Fish and the native run gone at once, the lock kept.
        tree = report(screen, 'lost', 1, 'jump')
        assert.deepEqual([panelOf(tree).title, cover(tree), labels(tree), Boolean(badge(tree)), screen.childMode.armed], [copy.guardPausedTitle, 'PauseCue', [], true, [true]])
        assert.deepEqual([moving(tree).follow, side(tree).frozen, camera(tree).nativeGuide], [null, true, false], 'nothing follows, the picture stands still')
        // Nothing revives it: not a late report, a frame, time, or coming back to the app.
        report(screen, 'following', 1)
        side(screen.render()).onCameraFrame({ ...screen.feed.report })
        screen.timers.advance(60_000)
        screen.appState.set('active')
        tree = screen.render()
        assert.deepEqual([panelOf(tree).title, cover(tree), moving(tree).follow], [copy.guardPausedTitle, 'PauseCue', null], 'never revived')

        // Only the grown-up: Unlock, look for the page again, check it, Looks right. That is run 2, from the new fit.
        badge(tree)!.onUnlock()
        tree = lookedAgain(screen)
        assert.deepEqual([screen.fit.draft.step, screen.fit.draft.corners.length, moving(tree).follow], ['find', 0, null], 'the sheet is looked for again')
        screen.fit.draft = { ...foundFit, step: 'confirm' }
        side(screen.render()).onUprightState('showing')
        press(screen.render(), 'Looks right')
        tree = follow(screen)
        assert.deepEqual([moving(tree).follow?.session, panelOf(tree).title, screen.childMode.armed.at(-1)], [2, mode.followWaitTitle, true])
        tree = report(screen, 'following', 1)
        assert.equal(panelOf(tree).title, mode.followWaitTitle, 'run 1 says nothing about run 2')
      }

      // Every way following can end needs a grown-up: a loss, an invalid fit, a jump, a long gap, no start, or a state
      // this app can't read.
      for (const [state, reason] of [['lost', 'loss'], ['lost', 'invalid'], ['lost', 'jump'], ['lost', 'gap'], ['lost', 'start'], ['frozen', undefined]] as const) {
        const screen = following()
        if (state === 'lost') report(screen, 'following')
        const tree = report(screen, state, 1, reason)
        assert.deepEqual([panelOf(tree).title, cover(tree), moving(tree).follow], [copy.guardPausedTitle, 'PauseCue', null], `${state} ${reason ?? ''}`)
      }

      // The child's Pause and every other interruption end the run too, and nothing old shows on the way back.
      for (const [name, away, back] of [
        ['Pause', (screen: ReturnType<typeof open>) => press(screen.render(), 'Pause'), () => undefined],
        ['the background', (screen: ReturnType<typeof open>) => screen.appState.set('background'), (screen: ReturnType<typeof open>) => screen.appState.set('active')],
        ['a turn', (screen: ReturnType<typeof open>) => side(screen.render()).onCameraFrame({ ...screen.feed.report, turn: 'landscapeLeft' }),
          (screen: ReturnType<typeof open>) => side(screen.render()).onCameraFrame({ ...screen.feed.report, turn: 'portrait' })],
        ['another screen', (screen: ReturnType<typeof open>) => { screen.navigation.focused = false }, (screen: ReturnType<typeof open>) => { screen.navigation.focused = true }],
      ] as const) {
        const screen = following()
        report(screen, 'following')
        away(screen)
        const gone = screen.render()
        // The native pipeline leaves a Fish reported for an earlier turn on its layer (an old turn's report never
        // raises the new turn's cover). It relies on this: a turn clears the native upright page (#218 re-check 4).
        if (name === 'a turn') assert.equal(side(gone).upright, null, 'a turn while following clears the native upright page')
        back(screen)
        let tree = screen.render()
        assert.deepEqual([panelOf(tree).title, cover(tree), moving(tree).follow, camera(tree).nativeGuide], [copy.guardPausedTitle, 'PauseCue', null, false], name)
        tree = report(screen, 'following', 1)
        assert.equal(panelOf(tree).title, copy.guardPausedTitle, `${name}: a late report changes nothing`)
      }

      // Never followed: a fit by hand, a build that can't, a position the research hasn't qualified, or Angled.
      for (const [name, draft, options] of [
        ['by hand', four, { finder: true, follower: true }],
        ['an older build', foundFit, { finder: true, follower: false }],
        ['iPad', foundFit, { finder: true, follower: true, isPad: true }],
        ['Angled', { ...foundFit, view: 'angled' as const }, { finder: true, follower: true }],
      ] as const) {
        const screen = lock(draft, options)
        const tree = screen.render()
        assert.deepEqual([moving(tree).follow, camera(tree).nativeGuide, panelOf(tree).title], [null, false, mode.sideFitModeTitle.fixed], name)
        assert.equal(saying(tree, mode.followTracingLine), 0, `${name}: still asks to keep the paper still`)
      }

      // UX-02 while following, at 390 and 1280 points, both ways round and at the largest text: Pause and the lock come
      // first in every state, with room for the lock.
      for (const window of [{ width: 390, height: 844 }, { width: 844, height: 390 }, { width: 1280, height: 800 }, { width: 800, height: 1280 }]) {
        for (const fontScale of [1, 3]) {
          const screen = following()
          Object.assign(screen.size, window, { fontScale })
          const where = `${window.width}×${window.height} at ${fontScale}×`
          const large = fontScale >= themeModule.theme.layout.stackedHeaderFontScale
          for (const state of ['starting', 'following', 'held']) {
            const tree = state === 'starting' ? screen.render() : report(screen, state)
            const panel = panelOf(tree)
            assert.deepEqual([panel.largeText, panel.actionsFirst, found(panel.footer, 'Action', { label: 'Pause' }).length, found(panel.footer, 'LockBadge').length],
              [large, true, 1, 1], `${where}, ${state}`)
            assert.equal(camera(tree).guideShown, state === 'following', `${where}, ${state}: VoiceOver hears the Fish only while it shows`)
          }
          const tree = report(screen, 'lost', 1, 'gap')
          assert.deepEqual([panelOf(tree).largeText, panelOf(tree).spoken, cover(tree), found(panelOf(tree).footer, 'LockBadge').length], [large, copy.pauseCue, 'PauseCue', 1], `${where}: lost`)
        }
      }

      // UX-05: Back, Close and the swipes stay refused while following; reopening never brings a followed fit back.
      {
        const screen = following()
        report(screen, 'following')
        assert.equal(screen.back(), true)
        const tree = screen.render()
        assert.deepEqual([screen.calls.left, saying(tree, copy.guardBlocked), panelOf(tree).title], [0, 1, mode.sideFitModeTitle.following], 'Back')
        const stored = sideFitModel.parseDraft(sideFitModel.serializeDraft({ ...screen.fit.draft, step: 'trace' }))!
        assert.deepEqual([stored.step, stored.corners.length], ['find', 0], 'reopened: looked for again')
      }
    }
  }
}

// 13b. The controls themselves: the toggle is named and says which view is on, and large text puts Pause at the top.
{
  type El = { type: unknown; props: Record<string, unknown> }
  const jsx = (type: unknown, props: Record<string, unknown>) => ({ type, props })
  const panels = loadHookModule<typeof import('../mobile/src/features/sideFit/SideFitPanel')>('mobile/src/features/sideFit/SideFitPanel.tsx', stubbedModules({
    'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'Fragment' },
    'react-native': { ScrollView: 'ScrollView', StyleSheet: { create: <T>(styles: T) => styles }, View: 'View' },
    '../../ui/PressTarget': { PressTarget: 'PressTarget' },
    '../../ui/Text': { Text: 'Text' },
    '../../ui/theme': themeModule,
    '../paper/paperModel': paperModelModule,
  }))
  const picked: string[] = []
  for (const view of ['angled', 'upright'] as const) {
    const { children } = (panels.ViewChoice({ view, onChange: (next) => picked.push(next) }) as unknown as El).props
    const [choice] = children as El[]
    const row = panels.Choice(choice.props as never) as unknown as El
    const options = ((row.props.children as El[])[1].props.children as El[]).map(({ props }) => props)
    assert.deepEqual(options.map(({ accessibilityLabel, selected }) => [accessibilityLabel, selected]), [['View, Angled', view === 'angled'], ['View, Upright', view === 'upright']])
    options.forEach(({ onPress }) => (onPress as () => void)())
  }
  assert.deepEqual(picked, ['upright', 'angled'], 'the one that is on does nothing')
  // Fix round 1 (#212), item 6: a tick is an adult-size switch that says whether it is on, and turns it over.
  {
    const changed: boolean[] = []
    for (const checked of [false, true]) {
      const tick = panels.Tick({ label: 'It’s Letter paper', checked, onChange: (value) => changed.push(value) }) as unknown as El
      assert.equal(tick.type, 'PressTarget')
      assert.deepEqual([tick.props.accessibilityLabel, tick.props.checked], ['It’s Letter paper', checked])
      const style = Object.assign({}, ...([tick.props.style].flat(Infinity) as object[]).filter(Boolean)) as { minHeight: number }
      assert.equal(style.minHeight, themeModule.theme.target.adult)
      ;(tick.props.onPress as () => void)()
    }
    assert.deepEqual(changed, [true, false])
  }
  // #118: a protected panel has no Back, and can say something other than its title when it appears.
  {
    const spoken: string[] = []
    const protectedPanels = loadHookModule<typeof import('../mobile/src/features/sideFit/SideFitPanel')>('mobile/src/features/sideFit/SideFitPanel.tsx', stubbedModules({
      'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'Fragment' },
      'react-native': { ScrollView: 'ScrollView', StyleSheet: { create: <T>(styles: T) => styles }, View: 'View' },
      '../../ui/CanvasButton': { CanvasButton: 'CanvasButton' },
      '../../ui/Text': { Text: 'Text' },
      '../../ui/theme': themeModule,
      '../paper/paperModel': paperModelModule,
      './useSpoken': { useSpoken: (text: string) => spoken.push(text) },
    }))
    const backs = (onBack?: () => void) => {
      const panel = protectedPanels.Panel({ title: 'Paused', onBack, spoken: onBack ? undefined : 'Paused. Ask a grown-up.', children: 'body', largeText: false, padding: { top: 0, right: 0, bottom: 0, left: 0 } }) as unknown as El
      const [scroll] = panel.props.children as [El]
      const [heading] = scroll.props.children as [El]
      return (heading.props.children as unknown[]).filter((node) => (node as El | null)?.type === 'CanvasButton').length
    }
    assert.deepEqual([backs(() => undefined), backs()], [1, 0])
    assert.deepEqual(spoken, ['Paused', 'Paused. Ask a grown-up.'])
  }
  const order = (largeText: boolean, actionsFirst: boolean) => {
    const panel = panels.Panel({ title: 'T', onBack: () => undefined, children: 'body', footer: 'actions', largeText, actionsFirst, padding: { top: 0, right: 0, bottom: 0, left: 0 } }) as unknown as El
    const [scroll, under] = panel.props.children as [El, El | null]
    const name = (node: unknown) => (node === 'body' ? 'body' : node ? 'actions' : null)
    return [(scroll.props.children as unknown[]).slice(1).map(name).filter(Boolean), name(under)]
  }
  assert.deepEqual(order(false, true), [['body'], 'actions'], 'in reach under the scrolling part')
  assert.deepEqual(order(true, true), [['actions', 'body'], null])
  assert.deepEqual(order(true, false), [['body', 'actions'], null], 'the other steps as before')
  // Review round 1, item 8: in the scrolling part the footer adds no side padding of its own to the content's.
  const sides = (largeText: boolean, actionsFirst: boolean) => {
    const panel = panels.Panel({ title: 'T', onBack: () => undefined, children: 'body', footer: 'actions', largeText, actionsFirst, padding: { top: 0, right: 0, bottom: 0, left: 0 } }) as unknown as El
    const [scroll, under] = panel.props.children as [El, El | null]
    const actions = under ?? (scroll.props.children as unknown[]).find((node): node is El => typeof node === 'object' && node !== null && (node as El).props?.children === 'actions')!
    const style = Object.assign({}, ...([actions.props.style].flat(Infinity) as object[]).filter(Boolean)) as { paddingHorizontal?: number }
    return [style.paddingHorizontal ?? 0, (scroll.props.contentContainerStyle as { padding: number }).padding]
  }
  assert.deepEqual(sides(false, true), [themeModule.theme.space.lg, themeModule.theme.space.lg], 'under the scrolling part: its own padding')
  for (const actionsFirst of [true, false]) {
    assert.deepEqual(sides(true, actionsFirst), [0, themeModule.theme.space.lg], `large text, actionsFirst ${actionsFirst}: the content's padding only`)
  }
}

// Review round 1, item 6: the Paused label sits below whatever covers the top of the camera view.
{
  type El = { type: unknown; props: Record<string, unknown> }
  const jsx = (type: unknown, props: Record<string, unknown>) => ({ type, props })
  const runtime = createHookRuntime()
  const { FitCamera } = loadHookModule<typeof import('../mobile/src/features/sideFit/FitCamera')>('mobile/src/features/sideFit/FitCamera.tsx', stubbedModules({
    react: runtime.React,
    'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'Fragment' },
    'react-native': { StyleSheet: { create: <T>(styles: T) => styles, absoluteFill: {} }, View: 'View' },
    '../../ui/Text': { Text: 'Text' },
    '../../ui/theme': themeModule,
    '../paper/paperTheme': paperThemeModule,
    './sideFitGeometry': sideFitGeometryModule,
    './sideFitModel': sideFitModel,
  }))
  const label = (topInset: number) => {
    const tree = runtime.render(() => FitCamera({
      view: { width: 760, height: 820 }, origin: { x: 0, y: 0 }, seen: null, standIn: false, draft: { ...newDraft, step: 'trace' }, outlines: null,
      flagged: null, drag: null, upright: null, paused: true, topInset, onDrag: () => undefined, onCorner: () => undefined, children: null,
    })) as unknown as El
    const pill = (tree.props.children as unknown[]).flat().find((node) => typeof node === 'object' && node !== null && (node as El).props?.pointerEvents === 'none') as El
    return (Object.assign({}, ...([pill.props.style].flat(Infinity) as object[]).filter(Boolean)) as { top: number }).top
  }
  assert.equal(label(0), themeModule.theme.space.md)
  assert.equal(label(24), themeModule.theme.space.md + 24, 'below the status bar')
}

// Fix round 1 (#212), item 3: the Fish shows only for a fit being checked or traced. On the page check, corners kept
// from an earlier fit by hand never draw over the sheet being found.
{
  type El = { type: unknown; props: Record<string, unknown> }
  const jsx = (type: unknown, props: Record<string, unknown>) => ({ type, props })
  const runtime = createHookRuntime()
  const { FitCamera } = loadHookModule<typeof import('../mobile/src/features/sideFit/FitCamera')>('mobile/src/features/sideFit/FitCamera.tsx', stubbedModules({
    react: runtime.React,
    'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'Fragment' },
    'react-native': { StyleSheet: { create: <T>(styles: T) => styles, absoluteFill: {} }, View: 'View' },
    '../../ui/Text': { Text: 'Text' },
    '../../ui/theme': themeModule,
    '../paper/paperTheme': paperThemeModule,
    './FitOverlay': { CornerHandles: 'CornerHandles', CornerMarks: 'CornerMarks', FoundPage: 'FoundPage', LoupeRim: 'LoupeRim', PageGuide: 'PageGuide' },
    './SideFitArt': { SideStandIn: 'SideStandIn', UprightStandIn: 'UprightStandIn' },
    './sideFitGeometry': sideFitGeometryModule,
    './sideFitModel': sideFitModel,
  }))
  const shown = (step: SideFitDraft['step'], cover?: unknown, native: { nativeGuide?: boolean; guideShown?: boolean } = {}) => {
    const view = { width: 390, height: 520 }
    const seen = { frame: sideFitGeometryModule.frameRect(view, 0.75, 'fit'), optics: { aspect: 0.75, fieldOfView: 71.6, turn: 'portrait' as const } }
    const corners = seeSheet('letter', 'portrait', recommendedPose('right', 'phone', 0.75))
    const tree = runtime.render(() => FitCamera({
      view, origin: { x: 0, y: 0 }, seen, standIn: false, draft: { ...mark(good), step }, outlines: [], flagged: null, drag: null, upright: null,
      paused: false, topInset: 0, found: { corners, near: corners[3], far: corners[0] }, onDrag: () => undefined, onCorner: () => undefined,
      children: { type: 'PaperCamera', props: {} }, cover: cover as never, ...native,
    })) as unknown as El
    const types: unknown[] = []
    const walk = (node: unknown) => {
      if (Array.isArray(node)) return node.forEach(walk)
      if (!node || typeof node !== 'object' || !('props' in node)) return
      const { type, props } = node as El
      types.push(props.accessibilityLabel ? `${String(type)}: ${String(props.accessibilityLabel)}` : type)
      Object.values(props).forEach(walk)
    }
    walk(tree)
    return types
  }
  const find = shown('find')
  assert.ok(find.includes('FoundPage') && !find.includes('PageGuide'), 'the page check: the found sheet, and no Fish')
  for (const step of ['confirm', 'trace'] as const) assert.ok(shown(step).includes('PageGuide'), `${step}: the Fish`)
  assert.ok(!shown('mark').includes('PageGuide'), 'marking: no Fish')
  // #119: while the native view follows the page it draws the Fish in each frame's own pass, so nothing here draws one
  // over the moving picture. VoiceOver still hears it, only while it is on the page.
  for (const guideShown of [false, true]) {
    const types = shown('trace', undefined, { nativeGuide: true, guideShown })
    assert.ok(!types.includes('PageGuide'), 'no Fish from the screen')
    assert.equal(types.filter((type) => type === 'View: Fish lines on the paper').length, guideShown ? 1 : 0, `VoiceOver, ${guideShown ? 'shown' : 'hidden'}`)
  }
  assert.ok(!shown('trace', undefined, { guideShown: true }).includes('View: Fish lines on the paper'), 'a fixed page: PageGuide speaks for itself')
  // #118: behind the protected pause's cover, only the camera itself and the cover, on every step.
  for (const step of ['find', 'mark', 'confirm', 'trace'] as const) {
    assert.deepEqual(shown(step, { type: 'PauseCue', props: {} }), ['View', 'PaperCamera', 'PauseCue'], `${step} behind the pause`)
  }
}

// Fix round 1 (#212), item 6: the Near and Far pills stay inside the camera view, wherever the dots are.
{
  const { foundPill, foundPillAt } = sideFitGeometryModule
  const view = { width: 390, height: 520 }
  const inside = ({ x, y }: Point) => x >= 0 && y >= 0 && x + foundPill.width <= view.width && y + foundPill.height <= view.height
  assert.deepEqual(foundPillAt({ x: 100, y: 200 }, view), { x: 100 + foundPill.gap, y: 200 - foundPill.height / 2 }, 'to the right of the dot')
  const right = foundPillAt({ x: 370, y: 200 }, view)
  assert.ok(inside(right) && right.x + foundPill.width < 370, 'by the right edge: to the left of the dot')
  for (const at of [{ x: 0, y: 0 }, { x: 390, y: 520 }, { x: 5, y: 515 }, { x: 389, y: 3 }, { x: 200, y: 260 }]) {
    assert.ok(inside(foundPillAt(at, view)), `inside for a dot at ${JSON.stringify(at)}`)
  }
}

// 14. The corners from a keyboard (#174): in the browser each corner is a tab stop that the arrow keys move. The
//     native rotor actions stay.
for (const os of ['web', 'ios'] as const) {
  const { CornerHandles } = loadHookModule<typeof import('../mobile/src/features/sideFit/FitOverlay')>('mobile/src/features/sideFit/FitOverlay.tsx', stubbedModules({
    react: createHookRuntime().React,
    'react/jsx-runtime': { jsx: (type: unknown, props: Record<string, unknown>) => ({ type, props }), jsxs: (type: unknown, props: Record<string, unknown>) => ({ type, props }) },
    'react-native': { Platform: { OS: os }, StyleSheet: { create: <T>(styles: T) => styles, absoluteFill: {} }, View: 'View' },
    '../../ui/theme': themeModule,
    '../paper/paperModel': paperModelModule,
    '../paper/paperTheme': paperThemeModule,
    './sideFitCopy': sideFitCopyModule,
    './sideFitGeometry': sideFitGeometryModule,
    './warpSvg': warpSvgModule,
  }))
  const frame = { x: 0, y: 0, width: 400, height: 500 }
  const moves: [number, Point][] = []
  const handles = CornerHandles({ frame, corners: good, onMove: (index, point) => moves.push([index, point]) }) as unknown as { props: Record<string, unknown> }[]
  assert.equal(handles.length, 4)
  const [, second] = handles
  assert.equal(second.props.accessibilityLabel, 'Corner 2, top right')
  assert.deepEqual((second.props.accessibilityActions as { name: string }[]).map(({ name }) => name), ['left', 'right', 'up', 'down'], `${os}: the rotor actions stay`)
  ;(second.props.onAccessibilityAction as (event: unknown) => void)({ nativeEvent: { actionName: 'down' } })
  nearPoint(moves[0][1], { x: good[1].x, y: good[1].y + 4 / frame.height }, 1e-12, `${os}: the rotor moves it`)
  if (os === 'ios') {
    assert.deepEqual(['focusable', 'onKeyDown'].filter((name) => name in second.props), [], 'the native view gets no browser props')
    continue
  }
  assert.equal(second.props.focusable, true, 'a tab stop in the browser')
  let prevented = 0
  const key = (name: string, modifiers: Record<string, boolean> = {}) =>
    (second.props.onKeyDown as (event: unknown) => void)({ nativeEvent: { key: name, ...modifiers }, preventDefault: () => { prevented += 1 } })
  key('ArrowLeft')
  key('ArrowUp')
  key('Tab')
  assert.equal(prevented, 2, 'arrows don\'t scroll the page, and Tab still moves on')
  // Review round 1 (#175): Cmd, Ctrl or Alt with an arrow stays the browser's (Back, Forward).
  for (const modifier of ['metaKey', 'altKey', 'ctrlKey']) key('ArrowLeft', { [modifier]: true })
  assert.equal(prevented, 2, 'modified arrows are left to the browser')
  assert.equal(moves.length, 3, 'and move nothing')
  assert.deepEqual(moves.slice(1).map(([index]) => index), [1, 1])
  nearPoint(moves[1][1], { x: good[1].x - 4 / frame.width, y: good[1].y }, 1e-12, 'left')
  nearPoint(moves[2][1], { x: good[1].x, y: good[1].y - 4 / frame.height }, 1e-12, 'up')
}

// 15. The page check (#117) on synthetic corner sets: the one qualified position, the page accepted from two agreeing
//     looks, every rejection, a manual fit never turning into a found one, and the three ways the guide stays put.
{
  const { deferral, nearFarPoints, ninePoints, orderForPage, pageCheckLimits, pageFinding, readQuad, readSighting, shiftMm, standInSighting, startCheck } = pageCheckModule
  const qualified = { device: 'phone', size: 'letter', orientation: 'portrait', view: 'upright', aspect: 0.75, finder: true } as const
  assert.equal(deferral(qualified), null, 'C1: iPhone, Letter tall, 4:3, upright')
  assert.equal(deferral({ ...qualified, aspect: null }), null, 'before the camera says, the stand step may go on to look')
  for (const [change, why] of [
    [{ finder: false }, 'finder'], [{ device: 'tablet' }, 'device'], [{ size: 'a4' }, 'size'], [{ orientation: 'landscape' }, 'orientation'],
    [{ view: 'angled' }, 'view'], [{ aspect: 4 / 3 }, 'picture'], [{ aspect: 9 / 16 }, 'picture'],
  ] as const) assert.equal(deferral({ ...qualified, ...change }), why, `${why} is deferred`)

  const optics = (aspect = 0.75): SideFitView => ({ aspect, fieldOfView: 71.6, turn: 'portrait' })
  const look = (check: ReturnType<typeof startCheck>, quads: readonly Corners[], { hand = 'right' as Hand, ageMs = 20, turn = 'portrait' as SideFitView['turn'], now = 10_000, request = check.request } = {}) =>
    readSighting(check, { request, quads, turn, ageMs }, { view: optics(), hand, now })
  const turned = (corners: Corners, start: number) => [0, 1, 2, 3].map((index) => corners[(start + index) % 4]) as unknown as Corners
  const finding = (check: ReturnType<typeof startCheck>, now = 10_000) => pageFinding(check, { now, turn: 'portrait' })

  for (const hand of ['right', 'left'] as const) {
    const sheet = seeSheet('letter', 'portrait', recommendedPose(hand, 'phone', 0.75))
    // Vision may start at any corner and go either way: the page's own order comes out each time.
    for (let start = 0; start < 4; start += 1) {
      for (const quad of [turned(sheet, start), [...turned(sheet, start)].reverse() as unknown as Corners]) {
        orderForPage(quad, hand, 0.75).forEach((corner, index) => nearPoint(corner, sheet[index], 1e-12, `${hand}: corner ${index + 1} from ${start}`))
      }
    }
    // Accepted only after two agreeing looks.
    let check = look(startCheck(1), [sheet], { hand })
    assert.deepEqual([finding(check).kind, check.placement?.agreeing], ['looking', 1])
    check = look(check, [sheet], { hand })
    const result = finding(check)
    assert.equal(result.kind, 'found', `${hand}: found`)
    // Near and Far sit 20 mm in from the near and far edges, in the middle.
    const page = pageSize('letter', 'portrait')
    const back = sideFitGeometryModule.invert(sideFitGeometryModule.pageTransform(sheet, page)!)!
    const points = nearFarPoints(sheet)!
    nearPoint(sideFitGeometryModule.project(back, points.far), { x: page.width / 2, y: 20 }, 1e-6, 'Far, in mm')
    nearPoint(sideFitGeometryModule.project(back, points.near), { x: page.width / 2, y: page.height - 20 }, 1e-6, 'Near, in mm')
  }
  // The stand-in reports exactly the sheet it draws.
  assert.deepEqual(standInSighting(4, 'left', 0.75, 'portrait'), { request: 4, quads: [seeSheet('letter', 'portrait', recommendedPose('left', 'phone', 0.75))], turn: 'portrait', ageMs: 0 })

  const sheet = seeSheet('letter', 'portrait', recommendedPose('right', 'phone', 0.75))
  const shifted = (corners: Corners, dx: number, dy = 0) => corners.map(({ x, y }) => ({ x: x + dx, y: y + dy })) as unknown as Corners
  const book: Corners = [{ x: 0.08, y: 0.06 }, { x: 0.42, y: 0.04 }, { x: 0.44, y: 0.24 }, { x: 0.1, y: 0.27 }]
  const squarePage = { width: 216, height: 216 }
  const square = [{ x: 0, y: 0 }, { x: 216, y: 0 }, { x: 216, y: 216 }, { x: 0, y: 216 }].map((point) => seePagePoint(point, squarePage, recommendedPose('right', 'phone', 0.75))) as unknown as Corners
  const found = look(look(startCheck(1), [sheet]), [sheet])
  const problem = (check: ReturnType<typeof startCheck>) => [check.problem, check.placement === null]
  // A blank desk.
  assert.deepEqual(problem(look(found, [])), ['blank', true])
  // A competing rectangle: a book, a second sheet, or a sticky note on the page. The same sheet seen twice is one.
  assert.deepEqual(problem(look(found, [sheet, book])), ['competing', true])
  assert.deepEqual(problem(look(found, [book, sheet])), ['competing', true])
  assert.deepEqual(problem(look(found, [sheet, shifted(square, 0.02, 0.02)])), ['competing', true])
  assert.equal(look(found, [sheet, turned(shifted(sheet, 0.005), 2)]).problem, null, 'one sheet reported twice is one sheet')
  // Clipped edges: the sheet runs off the picture, as Vision reports it (PageFinderCheck.swift).
  assert.deepEqual(problem(look(found, [shifted(sheet, -0.2)])), ['clipped', true])
  assert.deepEqual(problem(look(found, [shifted(sheet, 0.03)])), ['clipped', true])
  // Stale: a late frame, a turned phone, a placement nobody has seen lately, or seen in another turn.
  assert.deepEqual([look(found, [sheet], { ageMs: pageCheckLimits.maxAgeMs + 1 }).problem, look(found, [sheet], { ageMs: pageCheckLimits.maxAgeMs + 1 }).placement?.agreeing], ['stale', 2], 'a late frame renews nothing')
  assert.equal(look(found, [sheet], { ageMs: pageCheckLimits.maxAgeMs }).problem, null, 'exactly the limit is still fresh')
  assert.deepEqual(problem(look(found, [sheet], { turn: 'landscapeLeft' })), ['stale', true])
  assert.equal(finding(found, 10_000 - 20 + pageCheckLimits.freshMs).kind, 'found')
  assert.deepEqual(finding(found, 10_000 - 20 + pageCheckLimits.freshMs + 1), { kind: 'problem', problem: 'stale' })
  assert.deepEqual(pageFinding(found, { now: 10_000, turn: 'landscapeRight' }), { kind: 'problem', problem: 'stale' })
  // Uncertain identity: not a Letter page standing tall, or not the same sheet as just before.
  assert.deepEqual(problem(look(found, [square])), ['uncertain', true])
  const moved = look(found, [shifted(sheet, -0.03)])
  assert.deepEqual([moved.problem, moved.placement?.agreeing, moved.placement?.id === found.placement?.id], ['uncertain', 1, false], 'moved: counted afresh, as a new sheet')
  const settled = look(moved, [shifted(sheet, -0.03)])
  assert.deepEqual([finding(settled).kind, settled.placement?.id], ['found', moved.placement?.id])
  // Agreement is measured at nine points on the paper in millimetres, at the 3 mm limit.
  const pageMm = pageSize('letter', 'portrait')
  assert.equal(ninePoints(pageMm).length, 9)
  const toFrame = sideFitGeometryModule.pageTransform(sheet, pageMm)!
  const nudged = (mm: number) => [{ x: mm, y: 0 }, { x: pageMm.width + mm, y: 0 }, { x: pageMm.width + mm, y: pageMm.height }, { x: mm, y: pageMm.height }]
    .map((point) => sideFitGeometryModule.project(toFrame, point)) as unknown as Corners
  near(shiftMm(sheet, nudged(2.5), pageMm), 2.5, 1e-6, 'a 2.5 mm slide')
  assert.equal(look(found, [nudged(2.9)]).placement?.agreeing, 3, 'under 3 mm is the same sheet')
  assert.equal(look(found, [nudged(3.1)]).problem, 'uncertain', 'over 3 mm is not')
  // Fix round 1 (#212), item 2: a slow slide, 2.5 mm a look, never more than 3 mm from the look before. It is measured
  // from where the sheet was first seen, so once it adds up past 3 mm it is a new placement, and the ticks go with it.
  {
    let sliding = found
    const steps: { mm: number; id: number | undefined; problem: string | null }[] = []
    for (let step = 1; step <= 4; step += 1) {
      // 1 cm toward the side the picture has room for, in four looks.
      sliding = look(sliding, [nudged(-2.5 * step)])
      steps.push({ mm: 2.5 * step, id: sliding.placement?.id, problem: sliding.problem })
    }
    assert.deepEqual(steps.map(({ id }) => id === found.placement?.id), [true, false, false, false], `the slide is caught once past 3 mm: ${JSON.stringify(steps)}`)
    assert.equal(steps[1].problem, 'uncertain', 'and said, not hidden')
    assert.deepEqual([steps[2].id === steps[1].id, steps[3].id === steps[1].id], [true, false], 'and again once it is past 3 mm from the new place')
    // Jitter around where it was first seen never adds up.
    let still = found
    for (let step = 0; step < 20; step += 1) still = look(still, [nudged(step % 2 === 0 ? 2 : -2)])
    assert.deepEqual([still.placement?.id, still.problem], [found.placement?.id, null], 'jitter about the first place is the same sheet')
  }
  // Item 4: a negative age is a clock not to be trusted, never a frame from the future.
  assert.deepEqual([look(found, [sheet], { ageMs: -1 }).problem, look(found, [sheet], { ageMs: -1 }).placement?.seenAt], ['stale', found.placement?.seenAt])
  // An answer to an earlier look changes nothing, whatever it says.
  assert.equal(look(found, [], { request: 0 }), found)
  // Unreadable numbers are never a rectangle.
  assert.equal(readQuad([0, 0, 1, 0, 1, 1, 0]), null)
  assert.equal(readQuad([0, 0, 1, 0, 1, 1, 0, Number.NaN]), null)
  // Each rejection has a short reason and a next step.
  const copy = pageCheckCopyModule.pageProblemCopy
  assert.deepEqual(Object.keys(copy).sort(), ['blank', 'clipped', 'competing', 'stale', 'uncertain'])
  assert.equal(new Set(Object.values(copy).map(({ title }) => title)).size, 5)
  for (const { title, line } of Object.values(copy)) assert.ok(title.length > 0 && title.length <= 30 && /\.$/.test(line) && line.length <= 80, title)

  // A manual fit never becomes a found one: only taking the found sheet on the find step makes one, and every change
  // by hand after that makes it manual for good.
  const four = mark(good)
  const placement = { id: 1, corners: sheet, anchor: sheet, turn: 'portrait' as const, agreeing: 2, seenAt: 0 }
  const findStep: SideFitDraft = { ...newDraft, step: 'find' }
  const taken = sideFitModel.takeFoundPage(findStep, placement)
  assert.deepEqual([taken.step, taken.source, taken.size, taken.orientation], ['confirm', 'found', 'letter', 'portrait'])
  for (const step of ['sheet', 'stand', 'mark', 'confirm', 'trace'] as const) {
    assert.equal(sideFitModel.takeFoundPage({ ...four, step }, placement).source, 'manual', `${step}: never found`)
  }
  assert.equal(sideFitModel.markByHand(findStep, placement).source, 'manual')
  // Item 5: the page is found only for the upright page. Choosing Angled for a found fit makes it manual for good, so
  // Back marks its corners instead of looking from a view the check can't use. Upright again doesn't make it found.
  {
    const angled = sideFitModel.setView(taken, 'angled')
    assert.deepEqual([angled.view, angled.source, angled.corners], ['angled', 'manual', taken.corners])
    assert.equal(sideFitModel.setView(angled, 'upright').source, 'manual')
    assert.equal(sideFitModel.setView(taken, 'upright'), taken, 'the view already on changes nothing')
    assert.equal(sideFitModel.checkAgain(angled).step, 'confirm', 'reopened: checked as a manual fit, not looked for again')
    assert.equal(sideFitModel.setView({ ...four, view: 'upright' }, 'angled').source, 'manual')
  }
  const view = optics()
  const byHand: [string, SideFitDraft][] = [
    ['drag a corner', sideFitModel.setCorner(taken, 1, { x: sheet[1].x + 0.004, y: sheet[1].y }, view).draft],
    ['change the paper', sideFitModel.setSize(taken, 'a4', view)],
    ['turn the page', sideFitModel.turnPage(taken, 'landscape')],
    ['turn the Fish upside down', sideFitModel.flipPicture(taken)],
    ['undo a corner', sideFitModel.undoCorner(taken)],
    ['refit', sideFitModel.refit(taken)],
  ]
  for (const [what, draft] of byHand) assert.equal(draft.source, 'manual', `${what}: manual from then on`)
  assert.equal(sideFitModel.setSize(taken, 'letter', view).source, 'found', 'choosing the same paper changes nothing')
  // Random hand changes from a manual fit, for a while: never found.
  {
    let draft: SideFitDraft = { ...four, step: 'confirm' }
    let seed = 11
    const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648
    const moves = [
      (d: SideFitDraft) => sideFitModel.setCorner(d, Math.floor(random() * 4), { x: 0.2 + random() * 0.6, y: 0.2 + random() * 0.6 }, view).draft,
      (d: SideFitDraft) => sideFitModel.setSize(d, random() < 0.5 ? 'a4' : 'letter', view),
      (d: SideFitDraft) => sideFitModel.turnPage(d, random() < 0.5 ? 'landscape' : 'portrait'),
      (d: SideFitDraft) => sideFitModel.flipPicture(d),
      (d: SideFitDraft) => sideFitModel.undoCorner(d),
      (d: SideFitDraft) => sideFitModel.checkAgain(d),
      (d: SideFitDraft) => sideFitModel.markByHand({ ...d, step: 'find' }, random() < 0.5 ? placement : null),
      (d: SideFitDraft) => ({ ...d, step: (['mark', 'confirm', 'trace'] as const)[Math.floor(random() * 3)] }),
    ]
    for (let move = 0; move < 2000; move += 1) {
      draft = moves[Math.floor(random() * moves.length)](draft)
      assert.equal(draft.source, 'manual', `move ${move}`)
      assert.equal(traceModeModule.sideFitMode(draft, { current: true }, true), 'fixed', `move ${move}: never following`)
    }
  }
  // Coming back: a found sheet is looked for again, never brought back; a manual fit is checked again as before.
  for (const step of ['confirm', 'trace'] as const) {
    const stored = sideFitModel.parseDraft(sideFitModel.serializeDraft({ ...taken, step }))!
    assert.deepEqual([stored.step, stored.corners.length, stored.source, stored.fade, stored.hand], ['find', 0, 'manual', taken.fade, taken.hand], `${step}: a found sheet is never revived`)
    assert.deepEqual([sideFitModel.checkAgain({ ...taken, step }).step, sideFitModel.checkAgain({ ...taken, step }).corners.length], ['find', 0])
  }
  assert.deepEqual([sideFitModel.parseDraft(sideFitModel.serializeDraft({ ...four, step: 'trace' }))!.step, sideFitModel.parseDraft(sideFitModel.serializeDraft({ ...four, step: 'trace' }))!.corners.length], ['confirm', 4])
  assert.equal(sideFitModel.parseDraft(sideFitModel.serializeDraft({ ...findStep, source: 'found' })), null, 'a found fit has four corners')
  assert.equal(sideFitModel.parseDraft(sideFitModel.serializeDraft({ ...four, source: 'guessed' as never })), null)
  assert.equal(sideFitModel.parseDraft(JSON.stringify({ version: 1, ...four, source: undefined }))!.source, 'manual', 'fits from before #117 were by hand')
  assert.equal(sideFitModel.parseDraft(sideFitModel.serializeDraft({ ...findStep, hand: 'left' }))!.step, 'find')

  // Three ways the guide stays put, kept apart. Following (#119) needs everything at once.
  const { sideFitMode, sideFitModeTitle, followsPaper } = traceModeModule
  assert.equal(followsPaper, true, 'following the paper is built (p4.03), where the build, position and fit allow it')
  for (const source of ['manual', 'found'] as const) {
    for (const step of ['find', 'mark', 'confirm', 'trace'] as const) {
      for (const current of [false, true]) {
        for (const follows of [false, true]) {
          const expected = follows && current && source === 'found' && step === 'trace' ? 'following' : 'fixed'
          assert.equal(sideFitMode({ step, source }, { current }, follows), expected, `${source} ${step} ${current} ${follows}`)
        }
      }
      assert.equal(sideFitMode({ step, source }, { current: true }), source === 'found' && step === 'trace' ? 'following' : 'fixed', 'only a found sheet being traced')
    }
  }
  assert.deepEqual(sideFitModeTitle, { fixed: 'Keep the paper and phone still', following: 'Following paper' })
  // The table comparison (Stick to paper's surface mode) keeps its own words: never the side fit's, never "paper"
  // following, and the side fit never says "table".
  const { arDisplayCopy } = await import('../mobile/src/features/ar/arTraceState')
  const tableWords = Object.values(arDisplayCopy).flatMap(({ title, detail }) => [title, detail]).join('\n')
  for (const title of Object.values(sideFitModeTitle)) assert.ok(!tableWords.includes(title), `the table comparison never says ${title}`)
  assert.ok(/table/i.test(tableWords), 'the table comparison says it is the table')
  const sideWords = [...Object.values(pageCheckCopyModule.pageProblemCopy).flatMap(({ title, line }) => [title, line]), ...Object.values(pageCheckCopyModule.deferralCopy),
    ...Object.values(pageCheckCopyModule.tickLabels), pageCheckCopyModule.pageFoundLine, pageCheckCopyModule.pageCheckTitle, ...Object.values(sideFitModeTitle)].join('\n')
  assert.ok(!/table/i.test(sideWords), 'the page check never talks about the table')

  // The flag: off, the route goes Home and nothing of the trial shows; on, the screen opens.
  const read = (name: string) => readFileSync(new URL(`../mobile/${name}`, import.meta.url), 'utf8')
  for (const enabled of [false, true]) {
    const jsx = (type: unknown, props: Record<string, unknown>) => ({ type, props })
    const route = loadHookModule<{ default: () => { type: unknown; props: Record<string, unknown> } }>('mobile/app/side-fit.tsx', {
      react: createHookRuntime().React,
      'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'Fragment' },
      'expo-router': { Redirect: 'Redirect' },
      '../src/devKit': { sideFitEnabled: enabled },
      '../src/features/sideFit/SideFitScreen': { SideFitScreen: 'SideFitScreen' },
    })
    const shown = route.default()
    assert.deepEqual([shown.type, shown.props.href], enabled ? ['SideFitScreen', undefined] : ['Redirect', '/'], `flag ${enabled ? 'on' : 'off'}`)
  }
  // Placement under Just Draw, and the flag-off Home, are checked on a mounted Home in just-draw-check.
  assert.match(read('src/features/home/HomeScreen.tsx'), /\{sideFitEnabled && !normalizedQuery && \(/, 'Home shows the trial only with the flag, and not in search results')
  assert.ok(!read('src/features/paper/PaperScreen.tsx').includes('findPage'), 'On paper never looks for the page')
}

// 16. Pausing safely (#118): who may change the trace, where tracing locks, what interrupts it, and the reused Stick to
//     paper parts (#94, #140, #164) the protected pause stands on: the lock that only a deliberate hold or VoiceOver's
//     confirmed Unlock opens, and child mode that keeps this screen's swipe off after Unlock.
{
  const { childMode, guardAfter, hidesGuide, interrupted, protects } = traceGuardModule
  type Guard = traceGuardModule.TraceGuard
  type Event = traceGuardModule.GuardEvent
  const guards: Guard[] = ['open', 'tracing', 'paused', 'review']
  const events: Event[] = [{ type: 'trace', protects: true }, { type: 'trace', protects: false }, { type: 'pause' }, { type: 'interrupt' }, { type: 'unlock' }, { type: 'backToPause' }, { type: 'leave' }]
  const table = Object.fromEntries(guards.map((guard) => [guard, events.map((event) => guardAfter(guard, event))]))
  assert.deepEqual(table, {
    //        trace+     trace-    pause      interrupt  unlock     backToPause leave
    open: ['tracing', 'open', 'open', 'open', 'open', 'open', 'open'],
    tracing: ['tracing', 'tracing', 'paused', 'paused', 'review', 'tracing', 'tracing'],
    paused: ['paused', 'paused', 'paused', 'paused', 'review', 'paused', 'paused'],
    review: ['tracing', 'open', 'review', 'review', 'review', 'paused', 'open'],
  })
  assert.deepEqual(guards.map(childMode), [false, true, true, false])
  assert.deepEqual(guards.map(hidesGuide), [false, false, true, false])
  // A random walk: from a protected pause, tracing comes back only through Unlock and then Looks right.
  let seed = 118
  const random = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31)
  for (let walk = 0; walk < 500; walk += 1) {
    let guard: Guard = 'paused'
    let unlocked = false
    for (let step = 0; step < 20; step += 1) {
      const event = events[Math.floor(random() * events.length)]
      const next = guardAfter(guard, event)
      if (guard === 'paused' && next !== 'paused') assert.deepEqual([event.type, next], ['unlock', 'review'], 'only Unlock leaves a protected pause')
      if (event.type === 'unlock' && childMode(guard)) unlocked = true
      if (next === 'tracing' && guard !== 'tracing') assert.ok(unlocked && event.type === 'trace', 'tracing again only after Unlock and Looks right')
      if (next === 'paused') unlocked = false
      guard = next
    }
  }

  // Only the qualified position locks, whether or not this build can find the page.
  const qualified = { device: 'phone', size: 'letter', orientation: 'portrait', view: 'upright', aspect: 0.75 } as const
  assert.equal(protects(qualified), true)
  assert.equal(protects({ ...qualified, aspect: null }), true, 'before the camera says')
  for (const [name, change] of [['iPad', { device: 'tablet' }], ['A4', { size: 'a4' }], ['wide', { orientation: 'landscape' }], ['Angled', { view: 'angled' }], ['on its side', { aspect: 4 / 3 }]] as const) {
    assert.equal(protects({ ...qualified, ...change }), false, name)
  }

  // What interrupts tracing.
  const live = { step: 'trace', focused: true, cameraOn: true, turn: 'portrait', fitTurn: 'portrait', uprightFailed: false } as const
  assert.equal(interrupted(live), false)
  for (const [name, change] of [
    ['checked again', { step: 'confirm' }], ['looked for again', { step: 'find' }], ['covered', { focused: false }], ['no camera', { cameraOn: false }],
    ['no picture', { turn: null }], ['turned', { turn: 'landscapeLeft' }], ['upright page failed', { uprightFailed: true }],
  ] as const) assert.equal(interrupted({ ...live, ...change }), true, name)

  // The words: the lock is only ever the controls'. The Fish is never locked, followed or stuck.
  const words = Object.values(traceGuardCopyModule).join('\n')
  assert.equal(/\b(follow|track|stick)/i.exec(words)?.[0], undefined)
  for (const sentence of words.split(/[.\n]/)) {
    if (/lock/i.test(sentence)) assert.match(sentence, /\b(the lock|unlock)\b/i, `"${sentence}" is about the controls`)
  }
  assert.equal(traceGuardCopyModule.guardBlocked, 'Hold the lock to unlock first', 'Stick to paper\'s own words')
  assert.match(readFileSync(new URL('../mobile/src/features/paper/PaperLockScreen.tsx', import.meta.url), 'utf8'), /'Hold the lock to unlock first'/)

  const jsx = (type: unknown, props: Record<string, unknown>) => ({ type, props })
  type El = { type: unknown; props: Record<string, unknown> }

  // The picture cue reads as one image, in the words said aloud.
  {
    const runtime = createHookRuntime()
    const { PauseCue } = loadHookModule<typeof import('../mobile/src/features/sideFit/PauseCue')>('mobile/src/features/sideFit/PauseCue.tsx', stubbedModules({
      react: runtime.React,
      'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'Fragment' },
      'react-native': { ScrollView: 'ScrollView', StyleSheet: { create: <T>(styles: T) => styles, absoluteFill: {} }, View: 'View' },
      '../../ui/theme': themeModule,
      '../paper/paperTheme': paperThemeModule,
      './pauseCueLayout': pauseCueLayoutModule,
      './traceGuardCopy': traceGuardCopyModule,
    }))
    const cue = runtime.render(() => PauseCue({ view: { width: 390, height: 520 }, fontScale: 1, topInset: 0 })) as unknown as El
    assert.deepEqual([cue.props.accessible, cue.props.accessibilityRole, cue.props.accessibilityLabel], [true, 'image', traceGuardCopyModule.pauseCue])

    // Fix round 1 (#215), item 3: on 390 and 1280 point screens, both ways round, before and after a return from the
    // background (which brings the fit back to be checked) and at the largest text, the picture and the words fit the
    // camera view below the status bar. If the words need more anyway, the cue scrolls.
    const { pad, gap } = pauseCueLayoutModule.pauseCueSpace
    const screens: [string, { width: number; height: number }, { top: number; right: number; bottom: number; left: number }][] = [
      ['iPhone upright', { width: 390, height: 844 }, { top: 59, right: 0, bottom: 34, left: 0 }],
      ['iPhone on its side', { width: 844, height: 390 }, { top: 0, right: 59, bottom: 21, left: 59 }],
      ['1280 wide', { width: 1280, height: 800 }, { top: 24, right: 0, bottom: 20, left: 0 }],
      ['1280 tall', { width: 800, height: 1280 }, { top: 24, right: 0, bottom: 20, left: 0 }],
    ]
    for (const [name, window, insets] of screens) for (const tracing of [true, false]) for (const fontScale of [1, 2, 3]) {
      const { beside, camera } = sideFitLayout(window, insets, tracing)
      const topInset = beside ? insets.top : 0
      const { picture, words, fits } = pauseCueLayoutModule.pauseCueLayout(camera, fontScale, topInset)
      const where = `${name}, ${tracing ? 'tracing' : 'after a return'}, ${fontScale}× text`
      assert.ok(fits && picture.height + (picture.width ? gap : 0) + words <= camera.height - topInset - pad * 2, `${where}: the cue fits (${picture.height} + ${words} in ${camera.height - topInset})`)
      assert.ok(picture.width <= camera.width - pad * 2, `${where}: the picture fits across`)
      const tree = runtime.render(() => PauseCue({ view: camera, fontScale, topInset })) as unknown as El
      const [scroll] = [tree.props.children].flat() as El[]
      assert.equal(scroll.type, 'ScrollView', `${where}: the cue can scroll`)
      const padding = Object.assign({}, ...[scroll.props.contentContainerStyle].flat() as object[]) as { paddingTop: number }
      assert.equal(padding.paddingTop, pad + topInset, `${where}: below the status bar`)
    }
    assert.deepEqual(pauseCueLayoutModule.pauseCueLayout({ width: 600, height: 800 }, 1).picture, { width: 220, height: 154 }, 'room enough: the whole picture')
    // Fix round 2 (#215): what covers the top is room the cue doesn't have.
    {
      const view = { width: 600, height: 420 }
      const open = pauseCueLayoutModule.pauseCueLayout(view, 2, 0)
      const covered = pauseCueLayoutModule.pauseCueLayout(view, 2, 200)
      assert.ok(covered.picture.height < open.picture.height, 'a smaller picture below a covered top')
      assert.ok(covered.fits && covered.picture.height + gap + covered.words <= view.height - 200 - pad * 2, 'and it fits below it')
    }
    // Too little room for a picture that says anything: the words show alone, never a speck of a picture.
    {
      let alone = 0
      for (let height = 120; height <= 600; height += 1) {
        const view = { width: 400, height }
        const { picture, words } = pauseCueLayoutModule.pauseCueLayout(view, 3)
        assert.ok(picture.width === 0 || picture.width >= 48, `${height} pt: ${picture.width}`)
        if (picture.width === 0 && height - pad * 2 - words - gap > 0) alone += 1
      }
      assert.ok(alone > 0, 'some heights have a little room, and still show the words alone')
      const view = { width: 400, height: 260 }
      assert.equal(pauseCueLayoutModule.pauseCueLayout(view, 3).picture.width, 0)
      const tree = runtime.render(() => PauseCue({ view, fontScale: 3, topInset: 0 })) as unknown as El
      const [scroll] = [tree.props.children].flat() as El[]
      const [picture, words] = scroll.props.children as [El | null, El]
      assert.deepEqual([picture, words.props.children], [null, traceGuardCopyModule.pauseCue], 'no picture drawn, the words alone')
    }
  }

  // The lock itself (LockBadge, Stick to paper's): a tap only says how, a hold opens it, and with VoiceOver the hold does
  // nothing and Unlock is a question answered on purpose.
  for (const reader of [false, true]) {
    const runtime = createHookRuntime()
    const timers = createFakeTimers()
    const alerts: { title: string; line: string; buttons: { text: string; onPress?: () => void }[] }[] = []
    const { childExitHoldMs } = await import('../mobile/nativeSafetyModel')
    const { LockBadge } = loadHookModule<typeof import('../mobile/src/features/paper/LockBadge')>('mobile/src/features/paper/LockBadge.tsx', stubbedModules({
      react: runtime.React,
      'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'Fragment' },
      'react-native': {
        AccessibilityInfo: { isScreenReaderEnabled: async () => reader, addEventListener: () => ({ remove: () => undefined }), announceForAccessibility: () => undefined },
        Alert: { alert: (title: string, line: string, buttons: { text: string; onPress?: () => void }[]) => alerts.push({ title, line, buttons }) },
        Pressable: 'Pressable', StyleSheet: { create: <T>(styles: T) => styles }, View: 'View',
      },
      'react-native-reanimated': {
        __esModule: true, default: { createAnimatedComponent: (component: unknown) => component },
        Easing: { linear: 'linear', out: () => 'out', cubic: 'cubic' }, useAnimatedProps: () => ({}), useSharedValue: (value: number) => shared(value), withTiming: (value: number) => value,
      },
      'expo-haptics': { impactAsync: async () => undefined, notificationAsync: async () => undefined, ImpactFeedbackStyle: {}, NotificationFeedbackType: {} },
      '../../../nativeSafetyModel': { childExitHoldMs },
      '../../ui/theme': themeModule,
      './paperTheme': paperThemeModule,
    }), timers)
    let unlocked = 0
    const render = () => runtime.render(() => LockBadge({ onUnlock: () => { unlocked += 1 } })) as unknown as El
    render()
    await ticks()
    const button = () => [...(function* all(node: unknown): Generator<El> {
      if (Array.isArray(node)) { for (const child of node) yield* all(child); return }
      if (!node || typeof node !== 'object' || !('props' in node)) return
      yield node as El
      for (const value of Object.values((node as El).props)) yield* all(value)
    })(render())].find(({ type }) => type === 'Pressable')!.props as Record<string, (event?: unknown) => void>
    button().onPress()
    assert.deepEqual([unlocked, alerts.length], [0, reader ? 1 : 0], `reader ${reader}: a tap never unlocks`)
    button().onPressIn()
    timers.advance(childExitHoldMs - 1)
    button().onPressOut()
    timers.advance(childExitHoldMs)
    assert.equal(unlocked, 0, `reader ${reader}: letting go early`)
    button().onPressIn()
    timers.advance(childExitHoldMs)
    button().onPressOut()
    assert.equal(unlocked, reader ? 0 : 1, `reader ${reader}: a whole hold ${reader ? 'does nothing with VoiceOver' : 'unlocks'}`)
    if (!reader) continue
    button().onAccessibilityAction({ nativeEvent: { actionName: 'unlock' } })
    assert.deepEqual(alerts.map(({ title }) => title), ['Unlock the controls?', 'Unlock the controls?'])
    alerts[1].buttons.find(({ text }) => text === 'Stay locked')!.onPress?.()
    assert.equal(unlocked, 0, 'Stay locked')
    alerts[1].buttons.find(({ text }) => text === 'Unlock')!.onPress!()
    assert.equal(unlocked, 1, 'Unlock, answered on purpose')
    // Fix round 1 (#215), item 6: Stick to paper's line by default; the side fit says its own.
    assert.deepEqual(alerts.map(({ line }) => line), ['The picture can move again and the buttons come back.', 'The picture can move again and the buttons come back.'])
    const side = () => [...(function* all(node: unknown): Generator<El> {
      if (Array.isArray(node)) { for (const child of node) yield* all(child); return }
      if (!node || typeof node !== 'object' || !('props' in node)) return
      yield node as El
      for (const value of Object.values((node as El).props)) yield* all(value)
    })(runtime.render(() => LockBadge({ onUnlock: () => undefined, unlockLine: traceGuardCopyModule.unlockLine })))].find(({ type }) => type === 'Pressable')!.props as Record<string, (event?: unknown) => void>
    side().onPress()
    assert.equal(alerts.at(-1)!.line, 'The buttons come back so a grown-up can check the picture.')
    side().onAccessibilityAction({ nativeEvent: { actionName: 'unlock' } })
    assert.equal(alerts.at(-1)!.line, 'The buttons come back so a grown-up can check the picture.', 'the VoiceOver action too')
  }

  // Child mode (useChildModeGuard) arms and disarms; the side fit's own swipe stays off after Unlock, as its route has it.
  for (const swipes of [undefined, false]) {
    const runtime = createHookRuntime()
    const options: { gestureEnabled?: boolean }[] = []
    const navigation = { setOptions: (next: { gestureEnabled?: boolean }) => options.push(next), getParent: () => undefined, addListener: () => () => undefined }
    const { childModeState } = await import('../mobile/src/features/paper/childModeState')
    const { useChildModeGuard } = loadHookModule<typeof import('../mobile/src/features/paper/useChildModeGuard')>('mobile/src/features/paper/useChildModeGuard.ts', {
      react: runtime.React,
      'react-native': { BackHandler: { addEventListener: () => ({ remove: () => undefined }) } },
      'expo-router': { useNavigation: () => navigation },
      'expo-router/build/global-state/routing': { routingQueue: {} },
      'expo-router/build/react-navigation/core': { usePreventRemove: () => undefined },
      './childModeNavigation': { guardRoutingQueue: () => undefined },
      './childModeState': { childModeState },
    })
    const owner = {}
    const setChildMode = runtime.render(() => useChildModeGuard(owner, false, () => undefined, swipes))
    setChildMode(true)
    assert.deepEqual([options.at(-1)?.gestureEnabled, childModeState.has(owner)], [false, true])
    setChildMode(false)
    assert.deepEqual([options.at(-1)?.gestureEnabled, childModeState.has(owner)], [swipes ?? true, false], `swipes after Unlock: ${swipes ?? 'default'}`)
  }
  assert.match(readFileSync(new URL('../mobile/app/_layout.tsx', import.meta.url), 'utf8'), /name="side-fit" options=\{\{ gestureEnabled: false \}\}/)
}

// 18. Following a moving page (#119), as rules: who follows, what a native report changes, and the numbers that cross
//     the bridge. The timing rules themselves live in the native view and are checked there (PageFollowCheck.swift).
{
  const { followsFit, readFollow, startRun, followLost, endsRun, continuous, tracingTitle, tracingSpoken, sideFitModeTitle, followWaitTitle } = traceModeModule
  const found = { step: 'trace' as const, source: 'found' as const }
  const all = { draft: found, tracing: true, upright: true, build: true }
  assert.equal(followsFit(all), true, 'everything at once')
  for (const [name, change] of [
    ['by hand', { draft: { ...found, source: 'manual' as const } }], ['before tracing', { draft: { ...found, step: 'confirm' as const } }],
    ['unlocked', { tracing: false }], ['Angled or no live page', { upright: false }], ['an older build or the stand-in', { build: false }],
  ] as const) {
    assert.equal(followsFit({ ...all, ...change }), false, name)
  }
  // A run moves only on reports about itself; nothing comes back from a loss; a state it can't read ends it.
  const run = startRun(4)
  assert.deepEqual(run, { session: 4, state: 'starting' })
  assert.equal(readFollow(null, { session: 4, state: 'following' }), null)
  assert.equal(readFollow(run, { session: 3, state: 'lost' }), run, 'another run')
  assert.equal(readFollow(run, { session: 4, state: 'starting' }), run, 'no change')
  const on = readFollow(run, { session: 4, state: 'following' })!
  assert.deepEqual([on.state, continuous(on), continuous(readFollow(on, { session: 4, state: 'held' }))], ['following', true, false])
  const over = readFollow(on, { session: 4, state: 'lost', reason: 'jump' })
  assert.deepEqual([followLost(over), readFollow(over, { session: 4, state: 'following' })], [true, over], 'lost is final')
  assert.equal(readFollow(on, { session: 4, state: 'sideways' as never })!.state, 'lost', 'a state this app can\'t read')
  assert.deepEqual([endsRun({ session: 1, state: 'lost' }), endsRun({ session: 1, state: 'held' }), endsRun({ session: 1, state: 'x' as never })], [true, false, true])
  assert.deepEqual([tracingTitle(null, false), tracingTitle(on, false), tracingTitle(run, true), tracingTitle(on, true), tracingTitle(null, true)],
    [sideFitModeTitle.fixed, sideFitModeTitle.fixed, followWaitTitle, sideFitModeTitle.following, followWaitTitle])
  assert.deepEqual([tracingSpoken(true), tracingSpoken(false)], [followWaitTitle, undefined], 'following says one steady thing; fixed says its title')

  // The Fish the native view draws is the one PageGuide lays on the upright page: the same centred square of line art,
  // as outlines 0 to 1 across and down the page, for the real Fish.
  const { followRequest, guideNumbers, inkNumbers } = followGuideModule
  const outlines = readOutlines(readFileSync(new URL('../shared/art/simple/fish/line.svg', import.meta.url), 'utf8'))
  const page = pageSize('letter', 'portrait')
  const rect = uprightPage(page, { width: 390, height: 443 })
  const art = fitArt(page)
  const numbers = guideNumbers(outlines, page)
  assert.equal(numbers.length, outlines.length, 'one list per path')
  let points = 0
  numbers.forEach((path, index) => {
    const kept = outlines[index].filter((outline) => outline.length >= 3)
    let at = 0
    for (const outline of kept) {
      assert.equal(path[at], outline.length)
      outline.forEach((point, which) => {
        const onPage = { x: (page.width - art.width) / 2 + point.x * art.width, y: (page.height - art.height) / 2 + point.y * art.height }
        const drawn = pageToUpright(onPage, page, rect)
        const native = frameToView({ x: path[at + 1 + which * 2], y: path[at + 2 + which * 2] }, rect)
        nearPoint(native, drawn, 1e-9, `path ${index + 1}, point ${which + 1}: where PageGuide draws it`)
        assert.ok(path[at + 1 + which * 2] > 0 && path[at + 1 + which * 2] < 1 && path[at + 2 + which * 2] > 0 && path[at + 2 + which * 2] < 1, 'on the page')
        points += 1
      })
      at += 1 + outline.length * 2
    }
    assert.equal(at, path.length)
  })
  assert.ok(points > 100, `the whole Fish: ${points} points`)
  assert.deepEqual(inkNumbers('#ff8000'), [1, 128 / 255, 0])
  assert.throws(() => inkNumbers('red'))
  const request = followRequest({ session: 3, corners: good, size: 'a4', orientation: 'landscape', outlines, fade: 0.6, ink: '#000000' })
  assert.deepEqual([request.session, request.corners, request.page, request.fade, request.ink], [3, good.flatMap(({ x, y }) => [x, y]), [297, 210], 0.6, [0, 0, 0]])
  // Only numbers cross: no picture, no file, no text beyond the run's own word.
  assert.ok(JSON.stringify(request).match(/^[[\]{}",:.\-\deE a-z]*$/), 'numbers only')

  // The native side's limits, named once (TraceBuddyPageFollow.swift), are the spec's.
  const swift = readFileSync(new URL('../mobile/modules/tracebuddy-ar/ios/TraceBuddyPageFollow.swift', import.meta.url), 'utf8')
  for (const [name, value] of [['targetHz', '30.0'], ['maxAgeMs', '100.0'], ['missMs', '1.5 * 1000 / targetHz'], ['selfRecoveryMs', '75.0'], ['jumpMm', '3.0']]) {
    assert.match(swift, new RegExp(`static let ${name} = ${value.replace(/[.*/]/g, '\\$&')}\n`), name)
  }
  assert.equal(swift.match(/75/g)?.length, 1, 'the recovery limit is written once, in its one constant')
}

console.log('Side fit checks passed')
