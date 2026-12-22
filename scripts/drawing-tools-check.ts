// Checks for issue #99 (p2.03): draw, erase, undo/redo, gesture isolation (pinch/pan/rotate + palm/stylus),
// tool preference persistence across relaunches and clear-all, Simple broad crayon default, unavailable-tool
// alternatives, and legacy sticker preservation. Synthetic data only; physical iPad stylus/pinch checks are manual.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'

import * as practiceModel from '../mobile/practiceModel'
import * as practiceStorageModel from '../mobile/practiceStorageModel'
import type { PracticeSticker, PracticeStroke } from '../mobile/practiceStorageModel'
import * as strokeGeometry from '../mobile/src/features/draw/strokeGeometry'
import { createDrawingToolPreference } from '../mobile/src/data/drawingToolPreferences'
import { keepsEveryMark } from '../mobile/src/data/lessonArtworkInvariant'
import { isLibraryReplayRepairError } from '../mobile/src/data/libraryReplay'
import { drawingToolsKey, whoIsDrawingKey } from '../mobile/src/data/storageKeys'
import { crayons } from '../mobile/src/features/draw/crayonShades'
import {
  createCanvasGestureState,
  documentToSquarePoint,
  emptyLivePath,
  handleTouchesCancel,
  handleTouchesDown,
  handleTouchesMove,
  handleTouchesUp,
  nextQuarterTurn,
  screenToDocumentPoint,
  stylusPointerType,
  touchPointerType,
} from '../mobile/src/features/draw/drawingGestures'
import type { GestureContext, GestureView } from '../mobile/src/features/draw/drawingGestures'
import {
  applyNewStroke,
  canRedoHistory,
  clearDrawingRedo,
  emptyDrawingHistory,
  redoLastStroke,
  undoLastStroke,
} from '../mobile/src/features/draw/drawingHistory'
import {
  emptyDrawingToolPreferences,
  parseDrawingToolPreferences,
  pictureLevelFromSource,
  rememberColorChoice,
  rememberSizeChoice,
  rememberToolChoice,
  resolveInitialDrawingTools,
  simpleDefaultBrush,
  simpleDefaultWidth,
  standardDefaultBrush,
  standardDefaultWidth,
  unavailableToolAlternative,
} from '../mobile/src/features/draw/drawingToolsModel'
import { mountCanvas } from './native-canvas-harness'
import { blank, createDisk, ink, mountEditor, openLibrary, relaunchRead, settle, strokesOf } from './native-draw-save-fixtures'
import { nativeEnv, recordRoot, replayRoot, withinTurns } from './native-storage-fakes'
import { checkStrokeCommitFrames } from './stroke-commit-check'

const passed: string[] = []
const failed: string[] = []

async function test(name: string, run: () => void | Promise<void>) {
  try {
    await run()
    passed.push(name)
  } catch (error) {
    failed.push(`${name}: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
  }
}

const baseBrush: GestureContext['brush'] = {
  markerWidth: 16,
  widthMultiplier: 1.35,
  color: '#18243A',
  opacity: 0.62,
  mode: 'draw',
  dasharray: [1, 5],
}

function makeCtx(now: number, overrides: Partial<GestureContext> = {}): GestureContext {
  return {
    offset: { x: 20, y: 20 },
    side: 300,
    now,
    readOnly: false,
    filling: false,
    canFill: true,
    brush: baseBrush,
    ...overrides,
  }
}

function firstPathPoint(path: string) {
  const match = /^M\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)/.exec(path)
  assert.ok(match, `Expected SVG move command in "${path}"`)
  return { x: Number(match[1]), y: Number(match[2]) }
}

// ── 1. Gesture sequences ─────────────────────────────────────────────────────────────────────────────────────

await test('pinch starting after a one-finger move (70 ms, 200 ms, or 400 ms) withdraws the tentative stroke and allows drawing afterwards', () => {
  let state = createCanvasGestureState()
  const committed: PracticeStroke[] = []

  // Quick moving first finger, then second finger lands 70 ms later for pinch/zoom.
  let res = handleTouchesDown(state, { allTouches: [{ id: 1, x: 100, y: 120 }], pointerType: touchPointerType }, makeCtx(1000))
  state = res.state
  assert.ok(state.active, 'first finger starts a tentative stroke')

  res = handleTouchesMove(state, { allTouches: [{ id: 1, x: 112, y: 126 }], pointerType: touchPointerType }, makeCtx(1040))
  state = res.state
  assert.equal(res.effects.commit, undefined)

  // Second finger lands 70 ms after first -> tentative stroke must be withdrawn.
  res = handleTouchesDown(state, {
    allTouches: [{ id: 1, x: 112, y: 126 }, { id: 2, x: 210, y: 126 }],
    changedTouches: [{ id: 2, x: 210, y: 126 }],
    pointerType: touchPointerType,
  }, makeCtx(1070))
  state = res.state
  if (res.effects.commit) committed.push(res.effects.commit.stroke)
  assert.equal(committed.length, 0, 'tentative stroke is dropped when pinch begins at 70 ms')
  assert.equal(res.effects.livePath, emptyLivePath, 'live stroke preview is cleared')
  assert.ok(state.pair, 'two-finger gesture owns the canvas')

  // Pinch outward to zoom in.
  res = handleTouchesMove(state, {
    allTouches: [{ id: 1, x: 70, y: 126 }, { id: 2, x: 260, y: 126 }],
    pointerType: touchPointerType,
  }, makeCtx(1120))
  state = res.state
  assert.ok(state.view.scale > 1.5, 'canvas zoomed in')

  // Lift both fingers -> still zero ink.
  res = handleTouchesUp(state, {
    allTouches: [{ id: 1, x: 70, y: 126 }, { id: 2, x: 260, y: 126 }],
    changedTouches: [{ id: 1, x: 70, y: 126 }, { id: 2, x: 260, y: 126 }],
    pointerType: touchPointerType,
  }, makeCtx(1160))
  state = res.state
  if (res.effects.commit) committed.push(res.effects.commit.stroke)
  assert.equal(committed.length, 0, 'pinch leaves zero ink')
  assert.equal(state.blockedUntilLift, false, 'canvas unlocks after both fingers lift')

  // Pinches at 200 ms and 400 ms after 20 pt of one-finger movement must ALSO withdraw the stroke (zero stray ink).
  for (const elapsedMs of [200, 400]) {
    let pinchState = createCanvasGestureState()
    const base = 1000 + elapsedMs * 10
    pinchState = handleTouchesDown(pinchState, { allTouches: [{ id: 10, x: 100, y: 120 }], pointerType: touchPointerType }, makeCtx(base)).state
    pinchState = handleTouchesMove(pinchState, { allTouches: [{ id: 10, x: 120, y: 120 }], pointerType: touchPointerType }, makeCtx(base + elapsedMs - 20)).state
    const pinchDown = handleTouchesDown(pinchState, {
      allTouches: [{ id: 10, x: 120, y: 120 }, { id: 11, x: 220, y: 120 }],
      changedTouches: [{ id: 11, x: 220, y: 120 }],
      pointerType: touchPointerType,
    }, makeCtx(base + elapsedMs))
    assert.equal(pinchDown.effects.commit, undefined, `pinch at ${elapsedMs} ms after 20 pt move commits zero stray strokes`)
    assert.equal(pinchDown.effects.livePath, emptyLivePath, `pinch at ${elapsedMs} ms clears live stroke preview`)
    const moved = handleTouchesMove(pinchDown.state, {
      allTouches: [{ id: 10, x: 90, y: 120 }, { id: 11, x: 250, y: 120 }],
      pointerType: touchPointerType,
    }, makeCtx(base + elapsedMs + 40))
    assert.ok(moved.state.view.scale > 1.3, `pinch at ${elapsedMs} ms still zooms cleanly`)
    const lifted = handleTouchesUp(moved.state, {
      allTouches: [{ id: 10, x: 90, y: 120 }, { id: 11, x: 250, y: 120 }],
      changedTouches: [{ id: 10, x: 90, y: 120 }, { id: 11, x: 250, y: 120 }],
      pointerType: touchPointerType,
    }, makeCtx(base + elapsedMs + 80))
    assert.equal(lifted.effects.commit, undefined, `lifting after ${elapsedMs} ms pinch commits zero strokes`)
  }

  // Now draw with a stylus -> draws cleanly.
  res = handleTouchesDown(state, { allTouches: [{ id: 3, x: 150, y: 150 }], changedTouches: [{ id: 3, x: 150, y: 150 }], pointerType: stylusPointerType }, makeCtx(1300))
  state = res.state
  res = handleTouchesMove(state, { allTouches: [{ id: 3, x: 200, y: 180 }], pointerType: stylusPointerType }, makeCtx(1350))
  state = res.state
  res = handleTouchesUp(state, { allTouches: [{ id: 3, x: 200, y: 180 }], changedTouches: [{ id: 3, x: 200, y: 180 }], pointerType: stylusPointerType }, makeCtx(1400))
  state = res.state
  if (res.effects.commit) committed.push(res.effects.commit.stroke)
  assert.equal(committed.length, 1, 'stylus draws cleanly after pinch')

  // Slow resting finger (< 9 pt travel) followed by second finger is also discarded.
  res = handleTouchesDown(state, { allTouches: [{ id: 4, x: 140, y: 140 }], pointerType: touchPointerType }, makeCtx(2000))
  state = res.state
  res = handleTouchesMove(state, { allTouches: [{ id: 4, x: 144, y: 142 }], pointerType: touchPointerType }, makeCtx(2250))
  state = res.state
  res = handleTouchesDown(state, {
    allTouches: [{ id: 4, x: 144, y: 142 }, { id: 5, x: 220, y: 142 }],
    changedTouches: [{ id: 5, x: 220, y: 142 }],
    pointerType: touchPointerType,
  }, makeCtx(2280))
  if (res.effects.commit) committed.push(res.effects.commit.stroke)
  assert.equal(committed.length, 1, 'slow resting finger before pinch leaves no extra ink')
  assert.equal(res.state.active, null)
})

await test('the second finger lifting first leaves no stray ink while the first finger drags, then drawing resumes', () => {
  let state = createCanvasGestureState()
  const committed: PracticeStroke[] = []

  // Two fingers land and zoom + pan.
  let res = handleTouchesDown(state, {
    allTouches: [{ id: 1, x: 100, y: 140 }, { id: 2, x: 200, y: 140 }],
    pointerType: touchPointerType,
  }, makeCtx(100))
  state = res.state
  res = handleTouchesMove(state, {
    allTouches: [{ id: 1, x: 80, y: 140 }, { id: 2, x: 240, y: 140 }],
    pointerType: touchPointerType,
  }, makeCtx(150))
  state = res.state
  assert.ok(state.view.scale > 1.4)

  // Second finger lifts first (allTouches still includes both as RNGH iOS reports).
  res = handleTouchesUp(state, {
    allTouches: [{ id: 1, x: 80, y: 140 }, { id: 2, x: 240, y: 140 }],
    changedTouches: [{ id: 2, x: 240, y: 140 }],
    pointerType: touchPointerType,
  }, makeCtx(190))
  state = res.state
  if (res.effects.commit) committed.push(res.effects.commit.stroke)
  assert.equal(state.pair, null, 'pair ends when second finger lifts')
  assert.equal(state.blockedUntilLift, true, 'first finger remains blocked from drawing')

  // First finger drags across the canvas while still down -> zero ink!
  res = handleTouchesMove(state, { allTouches: [{ id: 1, x: 190, y: 210 }], pointerType: touchPointerType }, makeCtx(250))
  state = res.state
  assert.equal(state.active, null, 'dragging remaining first finger starts no stroke')

  // First finger finally lifts -> still zero ink, now unblocked.
  res = handleTouchesUp(state, {
    allTouches: [{ id: 1, x: 190, y: 210 }],
    changedTouches: [{ id: 1, x: 190, y: 210 }],
    pointerType: touchPointerType,
  }, makeCtx(300))
  state = res.state
  if (res.effects.commit) committed.push(res.effects.commit.stroke)
  assert.equal(committed.length, 0, 'no stray ink when second finger lifts first')
  assert.equal(state.blockedUntilLift, false, 'unblocked once all fingers lift')

  // Returning to single finger draws cleanly.
  res = handleTouchesDown(state, { allTouches: [{ id: 6, x: 120, y: 120 }], pointerType: touchPointerType }, makeCtx(400))
  state = res.state
  res = handleTouchesMove(state, { allTouches: [{ id: 6, x: 180, y: 160 }], pointerType: touchPointerType }, makeCtx(450))
  state = res.state
  res = handleTouchesUp(state, { allTouches: [{ id: 6, x: 180, y: 160 }], changedTouches: [{ id: 6, x: 180, y: 160 }], pointerType: touchPointerType }, makeCtx(500))
  if (res.effects.commit) committed.push(res.effects.commit.stroke)
  assert.equal(committed.length, 1, 'single finger draws cleanly afterwards')
  assert.equal(res.state.active, null)

  // Fill mode + pinch + second finger lifts first -> zero accidental fills.
  let fillState = createCanvasGestureState()
  const fillCtx = (now: number) => makeCtx(now, { filling: true, canFill: true })
  fillState = handleTouchesDown(fillState, { allTouches: [{ id: 10, x: 120, y: 120 }], pointerType: touchPointerType }, fillCtx(600)).state
  fillState = handleTouchesDown(fillState, { allTouches: [{ id: 10, x: 120, y: 120 }, { id: 11, x: 200, y: 120 }], pointerType: touchPointerType }, fillCtx(630)).state
  const lift2 = handleTouchesUp(fillState, { allTouches: [{ id: 10, x: 120, y: 120 }, { id: 11, x: 200, y: 120 }], changedTouches: [{ id: 11, x: 200, y: 120 }], pointerType: touchPointerType }, fillCtx(670))
  assert.equal(lift2.effects.fillPoint, undefined, 'lifting second finger does not trigger Fill')
  const lift1 = handleTouchesUp(lift2.state, { allTouches: [{ id: 10, x: 120, y: 120 }], changedTouches: [{ id: 10, x: 120, y: 120 }], pointerType: touchPointerType }, fillCtx(700))
  assert.equal(lift1.effects.fillPoint, undefined, 'lifting remaining first finger does not trigger Fill')
})

await test('palm plus stylus: stylus-first, palm-first, resting palm between strokes, and palm cancel leave zero palm ink', () => {
  // Case A: Stylus starts drawing, then palm lands and moves while stylus draws.
  let state = createCanvasGestureState()
  const committed: PracticeStroke[] = []
  let res = handleTouchesDown(state, { allTouches: [{ id: 1, x: 80, y: 80 }], changedTouches: [{ id: 1, x: 80, y: 80 }], pointerType: stylusPointerType }, makeCtx(100))
  state = res.state
  res = handleTouchesMove(state, { allTouches: [{ id: 1, x: 120, y: 100 }], pointerType: stylusPointerType }, makeCtx(130))
  state = res.state

  // Palm lands -> ignored; no pinch, stylus continues uninterrupted.
  res = handleTouchesDown(state, {
    allTouches: [{ id: 1, x: 120, y: 100 }, { id: 2, x: 250, y: 260 }],
    changedTouches: [{ id: 2, x: 250, y: 260 }],
    pointerType: touchPointerType,
  }, makeCtx(150))
  state = res.state
  assert.equal(state.pair, null, 'palm landing during stylus stroke never starts a pinch')
  assert.equal(state.active?.id, 1, 'stylus keeps owning the stroke')
  assert.deepEqual(state.ignoredIds, [2], 'palm is recorded as ignored')

  // Both stylus and palm move -> canvas stays unzoomed/unrotated, stylus continues drawing.
  res = handleTouchesMove(state, {
    allTouches: [{ id: 1, x: 180, y: 130 }, { id: 2, x: 260, y: 265 }],
    pointerType: stylusPointerType,
  }, makeCtx(180))
  state = res.state
  assert.equal(state.view.scale, 1, 'palm movement does not zoom canvas')
  assert.equal(state.view.rotation, 0, 'palm movement does not rotate canvas')

  // Stylus lifts while palm is STILL resting on the glass -> stylus stroke commits, palm stays ignored.
  res = handleTouchesUp(state, {
    allTouches: [{ id: 1, x: 180, y: 130 }, { id: 2, x: 260, y: 265 }],
    changedTouches: [{ id: 1, x: 180, y: 130 }],
    pointerType: stylusPointerType,
  }, makeCtx(210))
  state = res.state
  if (res.effects.commit) committed.push(res.effects.commit.stroke)
  assert.equal(committed.length, 1, 'stylus stroke committed cleanly')
  assert.ok(state.ignoredIds.includes(2), 'resting palm stays ignored after stylus lifts')

  // Resting palm shifts while stylus is in the air -> zero palm ink.
  res = handleTouchesMove(state, { allTouches: [{ id: 2, x: 270, y: 270 }], pointerType: touchPointerType }, makeCtx(240))
  state = res.state
  assert.equal(state.active, null, 'resting palm never starts a stroke')

  // Stylus touches down AGAIN while palm is still resting -> second stylus stroke works!
  res = handleTouchesDown(state, {
    allTouches: [{ id: 2, x: 270, y: 270 }, { id: 3, x: 90, y: 180 }],
    changedTouches: [{ id: 3, x: 90, y: 180 }],
    pointerType: stylusPointerType,
  }, makeCtx(280))
  state = res.state
  assert.equal(state.active?.id, 3, 'second stylus stroke starts even with palm resting')
  res = handleTouchesMove(state, { allTouches: [{ id: 2, x: 272, y: 271 }, { id: 3, x: 150, y: 200 }], pointerType: stylusPointerType }, makeCtx(310))
  state = res.state
  res = handleTouchesUp(state, {
    allTouches: [{ id: 2, x: 272, y: 271 }, { id: 3, x: 150, y: 200 }],
    changedTouches: [{ id: 3, x: 150, y: 200 }],
    pointerType: stylusPointerType,
  }, makeCtx(340))
  state = res.state
  if (res.effects.commit) committed.push(res.effects.commit.stroke)
  assert.equal(committed.length, 2, 'second stylus stroke committed')

  // Palm lifts -> zero extra ink.
  res = handleTouchesUp(state, { allTouches: [{ id: 2, x: 272, y: 271 }], changedTouches: [{ id: 2, x: 272, y: 271 }], pointerType: touchPointerType }, makeCtx(380))
  state = res.state
  if (res.effects.commit) committed.push(res.effects.commit.stroke)
  assert.equal(committed.length, 2, 'palm lift leaves no ink')

  // Case B: Palm rests FIRST, moves slightly, then stylus touches down.
  res = handleTouchesDown(state, { allTouches: [{ id: 10, x: 250, y: 250 }], changedTouches: [{ id: 10, x: 250, y: 250 }], pointerType: touchPointerType }, makeCtx(500))
  state = res.state
  res = handleTouchesMove(state, { allTouches: [{ id: 10, x: 256, y: 254 }], pointerType: touchPointerType }, makeCtx(540))
  state = res.state
  // Stylus lands while palm is down -> palm stroke is discarded, stylus draws!
  res = handleTouchesDown(state, {
    allTouches: [{ id: 10, x: 256, y: 254 }, { id: 11, x: 100, y: 100 }],
    changedTouches: [{ id: 11, x: 100, y: 100 }],
    pointerType: stylusPointerType,
  }, makeCtx(560))
  state = res.state
  assert.equal(res.effects.commit, undefined, 'palm tentative mark is discarded when stylus lands')
  assert.equal(state.active?.id, 11, 'stylus immediately owns drawing')
  res = handleTouchesMove(state, { allTouches: [{ id: 10, x: 258, y: 255 }, { id: 11, x: 160, y: 140 }], pointerType: stylusPointerType }, makeCtx(600))
  state = res.state
  res = handleTouchesUp(state, { allTouches: [{ id: 10, x: 258, y: 255 }, { id: 11, x: 160, y: 140 }], changedTouches: [{ id: 11, x: 160, y: 140 }], pointerType: stylusPointerType }, makeCtx(640))
  if (res.effects.commit) committed.push(res.effects.commit.stroke)
  assert.equal(committed.length, 3, 'only the stylus stroke was saved, zero palm ink')
  assert.ok(res.state.ignoredIds.includes(10), 'palm stays ignored after stylus lifts')

  // Case C: Standalone palm touch moves slightly and iPadOS cancels it -> zero ink!
  let palmOnly = createCanvasGestureState()
  palmOnly = handleTouchesDown(palmOnly, { allTouches: [{ id: 20, x: 220, y: 220 }], pointerType: touchPointerType }, makeCtx(800)).state
  palmOnly = handleTouchesMove(palmOnly, { allTouches: [{ id: 20, x: 230, y: 226 }], pointerType: touchPointerType }, makeCtx(830)).state
  const cancelled = handleTouchesCancel(palmOnly, true)
  assert.equal(cancelled.effects.commit, undefined, 'cancelled palm touch commits zero ink')
  assert.equal(cancelled.effects.livePath, emptyLivePath, 'cancelled palm preview is cleared')

  // Case D: Palm first contact drifts ~12 pt over 250 ms, second palm contact arrives, then Pencil lands -> zero stray palm ink.
  let driftState = createCanvasGestureState()
  const driftCommitted: PracticeStroke[] = []
  res = handleTouchesDown(driftState, { allTouches: [{ id: 30, x: 240, y: 240 }], changedTouches: [{ id: 30, x: 240, y: 240 }], pointerType: touchPointerType }, makeCtx(1000))
  driftState = res.state
  res = handleTouchesMove(driftState, { allTouches: [{ id: 30, x: 252, y: 242 }], pointerType: touchPointerType }, makeCtx(1250))
  driftState = res.state
  res = handleTouchesDown(driftState, {
    allTouches: [{ id: 30, x: 252, y: 242 }, { id: 31, x: 265, y: 255 }],
    changedTouches: [{ id: 31, x: 265, y: 255 }],
    pointerType: touchPointerType,
  }, makeCtx(1260))
  driftState = res.state
  if (res.effects.commit) driftCommitted.push(res.effects.commit.stroke)
  assert.equal(driftCommitted.length, 0, 'second palm contact withdraws drifting first palm contact instead of committing it')
  res = handleTouchesDown(driftState, {
    allTouches: [{ id: 30, x: 252, y: 242 }, { id: 31, x: 265, y: 255 }, { id: 32, x: 100, y: 110 }],
    changedTouches: [{ id: 32, x: 100, y: 110 }],
    pointerType: stylusPointerType,
  }, makeCtx(1290))
  driftState = res.state
  if (res.effects.commit) driftCommitted.push(res.effects.commit.stroke)
  assert.equal(driftState.active?.id, 32, 'Pencil takes over drawing')
  driftState = handleTouchesMove(driftState, {
    allTouches: [{ id: 30, x: 253, y: 242 }, { id: 31, x: 266, y: 256 }, { id: 32, x: 160, y: 140 }],
    pointerType: stylusPointerType,
  }, makeCtx(1330)).state
  res = handleTouchesUp(driftState, {
    allTouches: [{ id: 30, x: 253, y: 242 }, { id: 31, x: 266, y: 256 }, { id: 32, x: 160, y: 140 }],
    changedTouches: [{ id: 32, x: 160, y: 140 }],
    pointerType: stylusPointerType,
  }, makeCtx(1370))
  if (res.effects.commit) driftCommitted.push(res.effects.commit.stroke)
  assert.equal(driftCommitted.length, 1, 'only the Pencil stroke is saved, zero stray palm marks')

  // Case E: Resting palm stays down after Pencil lifts, then a finger lands -> no zoom/pan and no ink.
  let palmFinger = createCanvasGestureState()
  const pfCommitted: PracticeStroke[] = []
  palmFinger = handleTouchesDown(palmFinger, { allTouches: [{ id: 40, x: 90, y: 90 }], changedTouches: [{ id: 40, x: 90, y: 90 }], pointerType: stylusPointerType }, makeCtx(2000)).state
  palmFinger = handleTouchesDown(palmFinger, {
    allTouches: [{ id: 40, x: 90, y: 90 }, { id: 41, x: 250, y: 250 }],
    changedTouches: [{ id: 41, x: 250, y: 250 }],
    pointerType: touchPointerType,
  }, makeCtx(2020)).state
  palmFinger = handleTouchesMove(palmFinger, { allTouches: [{ id: 40, x: 140, y: 120 }, { id: 41, x: 250, y: 250 }], pointerType: stylusPointerType }, makeCtx(2060)).state
  res = handleTouchesUp(palmFinger, {
    allTouches: [{ id: 40, x: 140, y: 120 }, { id: 41, x: 250, y: 250 }],
    changedTouches: [{ id: 40, x: 140, y: 120 }],
    pointerType: stylusPointerType,
  }, makeCtx(2100))
  palmFinger = res.state
  if (res.effects.commit) pfCommitted.push(res.effects.commit.stroke)
  assert.equal(pfCommitted.length, 1, 'Pencil stroke committed')
  const viewBeforeFinger = { ...palmFinger.view }
  // Palm (41) stays down, new finger (42) lands and drags.
  res = handleTouchesDown(palmFinger, {
    allTouches: [{ id: 41, x: 250, y: 250 }, { id: 42, x: 110, y: 130 }],
    changedTouches: [{ id: 42, x: 110, y: 130 }],
    pointerType: touchPointerType,
  }, makeCtx(2150))
  palmFinger = res.state
  assert.equal(palmFinger.pair, null, 'resting palm plus new finger never starts a pinch pair')
  assert.equal(palmFinger.active, null, 'new finger stays blocked while resting palm is down')
  res = handleTouchesMove(palmFinger, {
    allTouches: [{ id: 41, x: 260, y: 260 }, { id: 42, x: 180, y: 200 }],
    pointerType: touchPointerType,
  }, makeCtx(2200))
  palmFinger = res.state
  assert.deepEqual(palmFinger.view, viewBeforeFinger, 'view does not zoom, pan, or rotate')
  res = handleTouchesUp(palmFinger, {
    allTouches: [{ id: 41, x: 260, y: 260 }, { id: 42, x: 180, y: 200 }],
    changedTouches: [{ id: 42, x: 180, y: 200 }],
    pointerType: touchPointerType,
  }, makeCtx(2240))
  palmFinger = res.state
  if (res.effects.commit) pfCommitted.push(res.effects.commit.stroke)
  assert.equal(pfCommitted.length, 1, 'no stray ink from finger while palm rests')
  res = handleTouchesUp(palmFinger, {
    allTouches: [{ id: 41, x: 260, y: 260 }],
    changedTouches: [{ id: 41, x: 260, y: 260 }],
    pointerType: touchPointerType,
  }, makeCtx(2280))
  assert.equal(res.state.blockedUntilLift, false, 'lifting remaining palm unlocks the canvas')

  // Case F: Palm and Pencil land in the same event -> prefer per-touch stylus pointerType, or untracked touch over tracked palm.
  const sameEvent = createCanvasGestureState()
  res = handleTouchesDown(sameEvent, {
    allTouches: [
      { id: 50, x: 110, y: 110, pointerType: stylusPointerType },
      { id: 51, x: 260, y: 260, pointerType: touchPointerType },
    ],
    changedTouches: [
      { id: 50, x: 110, y: 110, pointerType: stylusPointerType },
      { id: 51, x: 260, y: 260, pointerType: touchPointerType },
    ],
    pointerType: stylusPointerType,
  }, makeCtx(3000))
  assert.equal(res.state.active?.id, 50, 'per-touch stylus pointerType wins even when listed before palm in changedTouches')
  assert.deepEqual(res.state.ignoredIds, [51], 'simultaneous palm touch is ignored')

  // Without per-touch pointerType, an untracked touch wins over a palm already tracked in ignoredIds or pair.
  let trackedPalm = createCanvasGestureState()
  trackedPalm = { ...trackedPalm, ignoredIds: [61] }
  res = handleTouchesDown(trackedPalm, {
    allTouches: [{ id: 60, x: 120, y: 120 }, { id: 61, x: 260, y: 260 }],
    changedTouches: [{ id: 60, x: 120, y: 120 }, { id: 61, x: 260, y: 260 }],
    pointerType: stylusPointerType,
  }, makeCtx(3100))
  assert.equal(res.state.active?.id, 60, 'untracked touch wins over already-tracked palm even when listed first in changedTouches')
  assert.deepEqual(res.state.ignoredIds, [61])
})

await test('rotate then draw: two-finger twist and Turn button map strokes accurately with zero stray ink', () => {
  let state = createCanvasGestureState()
  const committed: PracticeStroke[] = []
  const ctx = (now: number) => makeCtx(now)

  // Start with two fingers horizontal around center (offset 20, side 300 -> center is 170, 170).
  const startA = { id: 1, x: 110, y: 170 }
  const startB = { id: 2, x: 230, y: 170 }
  state = handleTouchesDown(state, { allTouches: [startA, startB], pointerType: touchPointerType }, ctx(100)).state

  // A small 4° accidental wiggle during a pinch stays snapped at 0° (no jittery tilt).
  const slightRad = (4 * Math.PI) / 180
  const slightA = { id: 1, x: 170 - 80 * Math.cos(slightRad), y: 170 - 80 * Math.sin(slightRad) }
  const slightB = { id: 2, x: 170 + 80 * Math.cos(slightRad), y: 170 + 80 * Math.sin(slightRad) }
  state = handleTouchesMove(state, { allTouches: [slightA, slightB], pointerType: touchPointerType }, ctx(130)).state
  assert.equal(state.view.rotation, 0, 'small wiggle stays snapped to 0°')
  assert.ok(state.view.scale > 1.2, 'zoom still works while snapped')

  // Now twist deliberately by 45° clockwise and pan slightly.
  const twistRad = (45 * Math.PI) / 180
  const twistA = { id: 1, x: 175 - 75 * Math.cos(twistRad), y: 165 - 75 * Math.sin(twistRad) }
  const twistB = { id: 2, x: 175 + 75 * Math.cos(twistRad), y: 165 + 75 * Math.sin(twistRad) }
  state = handleTouchesMove(state, { allTouches: [twistA, twistB], pointerType: touchPointerType }, ctx(170)).state
  assert.ok(Math.abs(state.view.rotation - 45) < 0.01, `expected ~45° rotation, got ${state.view.rotation}`)

  // Lift both fingers -> zero ink from rotating.
  let res = handleTouchesUp(state, { allTouches: [twistA, twistB], changedTouches: [twistA, twistB], pointerType: touchPointerType }, ctx(200))
  state = res.state
  if (res.effects.commit) committed.push(res.effects.commit.stroke)
  assert.equal(committed.length, 0, 'two-finger rotate leaves zero ink')

  // Draw with a stylus at screen point (220, 140) -> document point must round-trip back to the exact square point!
  const touchStart = { id: 3, x: 220, y: 140 }
  const touchEnd = { id: 3, x: 250, y: 185 }
  res = handleTouchesDown(state, { allTouches: [touchStart], changedTouches: [touchStart], pointerType: stylusPointerType }, ctx(260))
  state = res.state
  res = handleTouchesMove(state, { allTouches: [touchEnd], pointerType: stylusPointerType }, ctx(300))
  state = res.state
  res = handleTouchesUp(state, { allTouches: [touchEnd], changedTouches: [touchEnd], pointerType: stylusPointerType }, ctx(340))
  state = res.state
  if (res.effects.commit) committed.push(res.effects.commit.stroke)
  assert.equal(committed.length, 1, 'stylus draws cleanly after rotating')

  const docStart = firstPathPoint(committed[0].path)
  const expectedDoc = screenToDocumentPoint(touchStart, state.view, { x: 20, y: 20 }, 300)!
  assert.ok(Math.hypot(docStart.x - expectedDoc.x, docStart.y - expectedDoc.y) < 0.05, 'stroke start matches inverse-rotated document coordinates')
  const roundTripped = documentToSquarePoint(docStart, state.view, 300)
  assert.ok(Math.hypot(roundTripped.x - (touchStart.x - 20), roundTripped.y - (touchStart.y - 20)) < 0.1, 'forward transform lands back under the stylus tip')

  // Quarter-turn helper advances clockwise from arbitrary angles too.
  assert.equal(nextQuarterTurn(0), 90)
  assert.equal(nextQuarterTurn(45), 90)
  assert.equal(nextQuarterTurn(90), 180)
  assert.equal(nextQuarterTurn(-30), 0)

  // Verify the anchor point under the fingers' midpoint stays locked during simultaneous zoom + pan + rotate.
  const view: GestureView = { x: -120, y: -120, scale: 2, rotation: 20 }
  const beforeDoc = screenToDocumentPoint({ x: 170, y: 170 }, view, { x: 20, y: 20 }, 300)!
  let panState = createCanvasGestureState(view)
  panState = handleTouchesDown(panState, { allTouches: [{ id: 1, x: 120, y: 170 }, { id: 2, x: 220, y: 170 }] }, ctx(400)).state
  const rad = (35 * Math.PI) / 180
  const movedA = { id: 1, x: 190 - 65 * Math.cos(rad), y: 185 - 65 * Math.sin(rad) }
  const movedB = { id: 2, x: 190 + 65 * Math.cos(rad), y: 185 + 65 * Math.sin(rad) }
  panState = handleTouchesMove(panState, { allTouches: [movedA, movedB] }, ctx(440)).state
  const afterDoc = screenToDocumentPoint({ x: 190, y: 185 }, panState.view, { x: 20, y: 20 }, 300)!
  assert.ok(Math.hypot(beforeDoc.x - afterDoc.x, beforeDoc.y - afterDoc.y) < 0.5, 'document spot under fingers stays pinned while panning, zooming, and twisting')
})

await test('drawingGestures compiles cleanly under Metro Babel Worklets without hoisting issues', () => {
  const mobileRequire = createRequire(new URL('../mobile/package.json', import.meta.url))
  const babel = mobileRequire('@babel/core')
  const filename = fileURLToPath(new URL('../mobile/src/features/draw/drawingGestures.ts', import.meta.url))
  const compiled = babel.transformFileSync(filename, {
    caller: { name: 'metro', bundler: 'metro', platform: 'ios', engine: 'hermes', isDev: false },
    presets: [mobileRequire.resolve('babel-preset-expo')],
  }).code
  const worklets: Record<string, unknown> = {}
  const resolvedRequire = (id: string) => {
    if (id === '../../../practiceModel') return practiceModel
    if (id === '../../../practiceStorageModel') return practiceStorageModel
    if (id === './strokeGeometry') return strokeGeometry
    throw new Error(`Unexpected worklet import: ${id}`)
  }
  runInNewContext(compiled, { exports: worklets, require: resolvedRequire, global: { Error } })
  assert.equal(typeof worklets.handleTouchesDown, 'function')
  assert.equal(typeof worklets.handleTouchesMove, 'function')
  assert.equal(typeof worklets.handleTouchesUp, 'function')
  const start = (worklets.createCanvasGestureState as typeof createCanvasGestureState)()
  const down = (worklets.handleTouchesDown as typeof handleTouchesDown)(start, { allTouches: [{ id: 1, x: 100, y: 100 }] }, makeCtx(100))
  assert.ok(down.state.active, 'compiled worklet starts a stroke')
})

await test('mounted DrawingCanvas wires pinch, animated Fit, and stylus+palm through applyResult and manager without stray strokes', async () => {
  let clock = 1000
  const pen = mountCanvas(blank(), { now: () => clock })

  // 1. One-finger drag (20 pt over 250 ms) that turns into a two-finger pinch -> zero stray strokes, canvas zooms, manager claims and ends.
  pen.touchesDown({ allTouches: [{ id: 1, x: 100, y: 120 }], changedTouches: [{ id: 1, x: 100, y: 120 }], pointerType: touchPointerType })
  clock += 230
  pen.touchesMove({ allTouches: [{ id: 1, x: 120, y: 120 }], pointerType: touchPointerType })
  clock += 20
  pen.touchesDown({
    allTouches: [{ id: 1, x: 120, y: 120 }, { id: 2, x: 220, y: 120 }],
    changedTouches: [{ id: 2, x: 220, y: 120 }],
    pointerType: touchPointerType,
  })
  clock += 40
  pen.touchesMove({ allTouches: [{ id: 1, x: 70, y: 120 }, { id: 2, x: 270, y: 120 }], pointerType: touchPointerType })
  assert.equal(pen.zoomed, true, 'mounted canvas zoomed during two-finger pinch')
  clock += 40
  pen.touchesUp({
    allTouches: [{ id: 1, x: 70, y: 120 }, { id: 2, x: 270, y: 120 }],
    changedTouches: [{ id: 1, x: 70, y: 120 }, { id: 2, x: 270, y: 120 }],
    pointerType: touchPointerType,
  })
  await settle()
  assert.equal(pen.strokes.length, 0, 'mounted canvas commits zero stray strokes on 250 ms pinch')
  assert.ok(pen.managerEvents.includes('begin') && pen.managerEvents.includes('activate') && pen.managerEvents.includes('end'), 'manager begin/activate/end ran for pinch')

  // 2. Turn then Fit animates translation, scale, and rotation with springs.
  pen.springs.length = 0
  pen.handle.turn()
  assert.deepEqual(pen.springs, [90], 'Turn springs rotation to 90°')
  pen.springs.length = 0
  pen.handle.fit()
  assert.equal(pen.zoomed, false, 'Fit resets zoom state')
  assert.deepEqual(pen.springs, [0, 0, 1, 0], 'Fit animates x, y, scale, and rotation back to default with springs')

  // 3. Stylus + resting palm sequence through real DrawingCanvas wiring:
  //    palm drifts 12 pt over 250 ms -> second palm contact -> Pencil draws & lifts -> finger lands while palm rests -> all lift.
  pen.managerEvents.length = 0
  clock += 100
  pen.touchesDown({ allTouches: [{ id: 10, x: 240, y: 240 }], changedTouches: [{ id: 10, x: 240, y: 240 }], pointerType: touchPointerType })
  clock += 250
  pen.touchesMove({ allTouches: [{ id: 10, x: 252, y: 242 }], pointerType: touchPointerType })
  clock += 10
  pen.touchesDown({
    allTouches: [{ id: 10, x: 252, y: 242 }, { id: 11, x: 264, y: 254 }],
    changedTouches: [{ id: 11, x: 264, y: 254 }],
    pointerType: touchPointerType,
  })
  clock += 20
  pen.touchesDown({
    allTouches: [
      { id: 10, x: 252, y: 242, pointerType: touchPointerType },
      { id: 11, x: 264, y: 254, pointerType: touchPointerType },
      { id: 12, x: 90, y: 100, pointerType: stylusPointerType },
    ],
    changedTouches: [{ id: 12, x: 90, y: 100, pointerType: stylusPointerType }],
    pointerType: stylusPointerType,
  })
  clock += 40
  pen.touchesMove({
    allTouches: [
      { id: 10, x: 252, y: 242 },
      { id: 11, x: 264, y: 254 },
      { id: 12, x: 160, y: 140 },
    ],
    pointerType: stylusPointerType,
  })
  clock += 40
  pen.touchesUp({
    allTouches: [
      { id: 10, x: 252, y: 242 },
      { id: 11, x: 264, y: 254 },
      { id: 12, x: 160, y: 140 },
    ],
    changedTouches: [{ id: 12, x: 160, y: 140 }],
    pointerType: stylusPointerType,
  })
  // One palm lifts, one stays resting, then a stray finger lands and moves -> no zoom, no ink.
  clock += 20
  pen.touchesUp({
    allTouches: [{ id: 10, x: 252, y: 242 }, { id: 11, x: 264, y: 254 }],
    changedTouches: [{ id: 11, x: 264, y: 254 }],
    pointerType: touchPointerType,
  })
  clock += 20
  pen.touchesDown({
    allTouches: [{ id: 10, x: 252, y: 242 }, { id: 13, x: 110, y: 140 }],
    changedTouches: [{ id: 13, x: 110, y: 140 }],
    pointerType: touchPointerType,
  })
  clock += 30
  pen.touchesMove({
    allTouches: [{ id: 10, x: 260, y: 250 }, { id: 13, x: 190, y: 200 }],
    pointerType: touchPointerType,
  })
  clock += 30
  pen.touchesUp({
    allTouches: [{ id: 10, x: 260, y: 250 }, { id: 13, x: 190, y: 200 }],
    changedTouches: [{ id: 10, x: 260, y: 250 }, { id: 13, x: 190, y: 200 }],
    pointerType: touchPointerType,
  })
  await settle()
  assert.equal(pen.strokes.length, 1, 'mounted canvas saves only the Pencil stroke, zero stray palm or finger marks')
  assert.equal(pen.zoomed, false, 'resting palm plus finger never zoomed the mounted canvas')
  assert.ok(pen.managerEvents.includes('begin') && pen.managerEvents.includes('activate') && pen.managerEvents.includes('end'))

  // 4. Cancelled palm touch triggers manager.fail() and commits zero ink.
  pen.managerEvents.length = 0
  pen.touchesDown({ allTouches: [{ id: 20, x: 200, y: 200 }], changedTouches: [{ id: 20, x: 200, y: 200 }], pointerType: touchPointerType })
  pen.touchesMove({ allTouches: [{ id: 20, x: 215, y: 205 }], pointerType: touchPointerType })
  pen.cancel()
  await settle()
  assert.equal(pen.strokes.length, 1, 'cancelled palm touch adds zero strokes')
  assert.ok(pen.managerEvents.includes('fail'), 'cancelled touch drives manager.fail()')
})

// ── 2. Undo, Redo, and Redo clearing ─────────────────────────────────────────────────────────────────────────

await test('pure undo/redo history and useDrawSession undo/redo, redo clearing, and Start over behavior', async () => {
  const stroke = (n: number): PracticeStroke => ({
    path: `M ${n * 10} 10 L ${n * 10 + 20} 30`,
    color: '#D53540',
    width: 16,
    opacity: 1,
    mode: 'draw',
    dasharray: [n],
  })

  // Pure history transitions.
  let strokes: PracticeStroke[] = []
  let history = emptyDrawingHistory
  assert.equal(undoLastStroke(strokes, history).changed, false, 'undo on empty is a no-op')
  assert.equal(redoLastStroke(strokes, history).changed, false, 'redo on empty is a no-op')

  strokes = applyNewStroke(strokes, stroke(1)).strokes
  strokes = applyNewStroke(strokes, stroke(2)).strokes
  ;({ strokes, history } = applyNewStroke(strokes, stroke(3)))
  assert.equal(canRedoHistory(history), false)

  let u = undoLastStroke(strokes, history)
  strokes = u.strokes
  history = u.history
  assert.equal(u.changed, true)
  assert.equal(strokes.length, 2)
  assert.equal(canRedoHistory(history), true)

  u = undoLastStroke(strokes, history)
  strokes = u.strokes
  history = u.history
  assert.equal(strokes.length, 1)

  const r = redoLastStroke(strokes, history)
  strokes = r.strokes
  history = r.history
  assert.equal(r.changed, true)
  assert.equal(strokes.length, 2)
  assert.equal(strokes[1].dasharray?.[0], 2)
  assert.equal(canRedoHistory(history), true)

  // New edit clears Redo.
  ;({ strokes, history } = applyNewStroke(strokes, stroke(4)))
  assert.equal(canRedoHistory(history), false, 'new stroke clears redo')
  assert.equal(redoLastStroke(strokes, history).changed, false)
  assert.deepEqual(strokes.map((s) => s.dasharray?.[0]), [1, 2, 4])
  assert.equal(canRedoHistory(clearDrawingRedo()), false)

  // Real useDrawSession hook: Undo, Redo, tool changes keep Redo, new stroke clears Redo, Start over preserves tool & clears Redo.
  const { io } = createDisk()
  const { library } = openLibrary(io)
  const initial = { ...blank(), brushToolId: 'crayon' as const, markerWidth: 16, markerColor: '#D53540' }
  const editor = mountEditor(library, initial, false)
  editor.stroke('a')
  editor.stroke('bb')
  editor.stroke('ccc')
  assert.deepEqual(strokesOf(editor.render().session), [1, 2, 3])
  assert.equal(editor.render().canRedo, false)

  editor.view.undoStroke()
  assert.deepEqual(strokesOf(editor.render().session), [1, 2])
  assert.equal(editor.render().canRedo, true)

  // Changing brush size or color does NOT clear Redo.
  editor.view.change((value) => ({ ...value, markerWidth: 32, markerColor: '#2959C4' }))
  assert.equal(editor.render().canRedo, true, 'tool/color change does not wipe Redo')

  editor.view.redoStroke()
  assert.deepEqual(strokesOf(editor.render().session), [1, 2, 3])
  assert.equal(editor.render().canRedo, false)

  editor.view.undoStroke()
  editor.view.undoStroke()
  assert.deepEqual(strokesOf(editor.render().session), [1])
  assert.equal(editor.render().canRedo, true)

  // Adding a new stroke clears Redo permanently.
  editor.stroke('dddd')
  assert.deepEqual(strokesOf(editor.render().session), [1, 4])
  assert.equal(editor.render().canRedo, false, 'new edit clears Redo in session')
  editor.view.redoStroke()
  assert.deepEqual(strokesOf(editor.render().session), [1, 4], 'cleared Redo cannot bring back old stroke')

  // Save, reopen -> session starts with canRedo === false, saved strokes remain undoable.
  assert.equal(await editor.view.saveLatest(), 'saved')
  editor.view.release()
  const saved = await relaunchRead(io, initial.sessionId)
  assert.ok(saved)
  editor.unmount()

  const reopened = mountEditor(library, saved, true)
  assert.equal(reopened.render().canRedo, false, 'reopened session starts with empty Redo')
  reopened.view.undoStroke()
  assert.deepEqual(strokesOf(reopened.render().session), [1])
  assert.equal(reopened.render().canRedo, true)

  // Start over clears strokes and Redo, preserves size and color, and maps Eraser back to the last brush so a fresh canvas never opens on Eraser.
  reopened.view.change((value) => ({ ...value, brushToolId: 'eraser', markerWidth: 32, markerColor: '#2959C4' }))
  assert.equal(await reopened.view.clear(), 'cleared')
  const afterClear = reopened.render()
  assert.equal(afterClear.session.strokes.length, 0)
  assert.equal(afterClear.canRedo, false, 'Start over clears Redo')
  assert.equal(afterClear.session.brushToolId, 'crayon', 'Start over maps Eraser back to last drawing brush')
  assert.equal(afterClear.session.markerWidth, 32, 'Start over preserves brush size')
  assert.equal(afterClear.session.markerColor, '#2959C4', 'Start over preserves color')
  reopened.unmount()

  // Opening a drawing already saved on Eraser and calling Start over with an explicit lastBrush maps Eraser to that brush.
  const savedOnEraser = { ...blank(), sessionId: 'eraser-session', brushToolId: 'eraser' as const, markerWidth: 16, markerColor: '#23854F' }
  const eraserEditor = mountEditor(library, savedOnEraser, false)
  assert.equal(await eraserEditor.view.clear(undefined, 'paint'), 'cleared')
  assert.equal(eraserEditor.render().session.brushToolId, 'paint', 'Start over uses provided lastBrush when drawing opened on Eraser')
  eraserEditor.unmount()
})

await test('Undo and Redo always move the edit time forward, even when the drawing was last saved in the future', () => {
  const t0 = '2099-01-01T00:00:00.000Z'
  const draw = ink('a')
  const erase: PracticeStroke = { ...ink('bb'), mode: 'erase' }
  const { library } = openLibrary(createDisk().io)
  const erasedSnapshot = { ...blank(), updatedAt: t0, strokes: [draw, erase] }
  const editor = mountEditor(library, erasedSnapshot, true)

  // Nothing to redo yet: not an edit.
  editor.view.redoStroke()
  assert.equal(editor.render().session.updatedAt, t0, 'a no-op Redo leaves the edit time alone')

  editor.view.undoStroke()
  const afterUndo = editor.render().session
  assert.deepEqual(afterUndo.strokes, [draw])
  assert.ok(Date.parse(afterUndo.updatedAt) > Date.parse(t0), 'Undo is a later edit than the drawing it changed')
  assert.equal(keepsEveryMark(erasedSnapshot, afterUndo, true), false, 'the erased drawing cannot replace the one Undo brought back')

  editor.view.redoStroke()
  const afterRedo = editor.render().session
  assert.deepEqual(afterRedo.strokes, [draw, erase])
  assert.ok(Date.parse(afterRedo.updatedAt) > Date.parse(afterUndo.updatedAt), 'Redo is a later edit than the Undo before it')
  editor.unmount()

  const empty = mountEditor(library, { ...blank(), updatedAt: t0 }, false)
  empty.view.undoStroke()
  assert.equal(empty.render().session.updatedAt, t0, 'a no-op Undo leaves the edit time alone')
  empty.unmount()
})

// ── 3. Broad crayon default for new Simple drawings (never inferring age) ────────────────────────────────────

await test('new Simple drawing defaults to broad crayon only when no tool was chosen and never infers age', () => {
  const freshSession = blank()

  // New Simple drawing with no saved preferences -> broad crayon (crayon + Big 16).
  const simpleNew = resolveInitialDrawingTools({
    isNewDrawing: true,
    level: 'simple',
    fillAvailable: true,
    savedSession: freshSession,
    preferences: emptyDrawingToolPreferences,
  })
  assert.equal(simpleNew.brushToolId, simpleDefaultBrush)
  assert.equal(simpleNew.markerWidth, simpleDefaultWidth)
  assert.equal(simpleNew.lastBrush, 'crayon')
  assert.equal(simpleNew.lastStrokeBrush, 'crayon')

  // New Detailed drawing with no saved preferences -> standard marker (marker + Round 9).
  const detailedNew = resolveInitialDrawingTools({
    isNewDrawing: true,
    level: 'detailed',
    fillAvailable: true,
    savedSession: freshSession,
    preferences: emptyDrawingToolPreferences,
  })
  assert.equal(detailedNew.brushToolId, standardDefaultBrush)
  assert.equal(detailedNew.markerWidth, standardDefaultWidth)

  // Choosing only a color/shade still offers broad crayon on a new Simple drawing.
  const lightBlue = crayons[8].shades[1].value
  const colorOnlyPrefs = rememberColorChoice(emptyDrawingToolPreferences, lightBlue, 8)
  const simpleWithColor = resolveInitialDrawingTools({
    isNewDrawing: true,
    level: 'simple',
    fillAvailable: true,
    savedSession: freshSession,
    preferences: colorOnlyPrefs,
  })
  assert.equal(simpleWithColor.brushToolId, 'crayon')
  assert.equal(simpleWithColor.markerWidth, 16)
  assert.equal(simpleWithColor.markerColor, lightBlue)
  assert.equal(simpleWithColor.colorChoices[8], lightBlue)

  // Once the artist chose a tool (e.g. Pencil or Marker or Watercolor), a new Simple drawing respects it.
  const chosePencil = rememberSizeChoice(rememberToolChoice(colorOnlyPrefs, 'pencil'), 5)
  const simpleWithPencil = resolveInitialDrawingTools({
    isNewDrawing: true,
    level: 'simple',
    fillAvailable: true,
    savedSession: freshSession,
    preferences: chosePencil,
  })
  assert.equal(simpleWithPencil.brushToolId, 'pencil')
  assert.equal(simpleWithPencil.markerWidth, 5)
  assert.equal(simpleWithPencil.markerColor, lightBlue)

  // Saved Eraser never opens a new drawing on Eraser: it maps back to lastBrush (or broad crayon on Simple when no brush was chosen).
  const choseEraser = rememberToolChoice(chosePencil, 'eraser')
  const simpleWithEraser = resolveInitialDrawingTools({
    isNewDrawing: true,
    level: 'simple',
    fillAvailable: true,
    savedSession: freshSession,
    preferences: choseEraser,
  })
  assert.equal(simpleWithEraser.brushToolId, 'pencil', 'new drawing maps saved eraser to lastBrush')
  assert.equal(simpleWithEraser.lastBrush, 'pencil')
  assert.equal(simpleWithEraser.lastStrokeBrush, 'pencil')

  // Saved Eraser with no prior drawing brush chosen -> broad crayon on a new Simple drawing, standard marker on Detailed.
  const onlyEraser = rememberToolChoice(emptyDrawingToolPreferences, 'eraser')
  const simpleOnlyEraser = resolveInitialDrawingTools({
    isNewDrawing: true,
    level: 'simple',
    fillAvailable: true,
    savedSession: freshSession,
    preferences: onlyEraser,
  })
  assert.equal(simpleOnlyEraser.brushToolId, simpleDefaultBrush, 'new Simple drawing with only eraser saved uses broad crayon')
  assert.equal(simpleOnlyEraser.markerWidth, simpleDefaultWidth)
  const detailedOnlyEraser = resolveInitialDrawingTools({
    isNewDrawing: true,
    level: 'detailed',
    fillAvailable: true,
    savedSession: freshSession,
    preferences: onlyEraser,
  })
  assert.equal(detailedOnlyEraser.brushToolId, standardDefaultBrush)
  assert.equal(detailedOnlyEraser.markerWidth, standardDefaultWidth)

  // Saved Eraser whose lastBrush was Fill on a photo -> maps to fallbackStrokeBrush instead of Fill or Eraser.
  const choseFillThenEraser = rememberToolChoice(
    rememberToolChoice(rememberToolChoice(emptyDrawingToolPreferences, 'paint'), 'fill'),
    'eraser',
  )
  const photoWithFillThenEraser = resolveInitialDrawingTools({
    isNewDrawing: true,
    level: undefined,
    fillAvailable: false,
    savedSession: freshSession,
    preferences: choseFillThenEraser,
  })
  assert.equal(photoWithFillThenEraser.brushToolId, 'paint')
  assert.equal(photoWithFillThenEraser.lastBrush, 'paint')

  // Picking a color while erasing switches back to lastBrush AND saves that brush alongside the color.
  const switchedByColor = rememberColorChoice(choseEraser, crayons[3].shades[2].value, 3, 'pencil')
  assert.equal(switchedByColor.brushToolId, 'pencil', 'pickColor while erasing persists the restored brush')
  assert.equal(switchedByColor.lastBrush, 'pencil')
  assert.equal(switchedByColor.markerColor, crayons[3].shades[2].value)
  assert.equal(switchedByColor.colorChoices?.[3], crayons[3].shades[2].value)

  // Fill chosen previously -> on an unsupported picture (photo), starts on the artist's last stroke brush instead of a dead tool.
  const choseFill = rememberToolChoice(rememberToolChoice(emptyDrawingToolPreferences, 'paint'), 'fill')
  const photoWithFillPref = resolveInitialDrawingTools({
    isNewDrawing: true,
    level: undefined,
    fillAvailable: false,
    savedSession: freshSession,
    preferences: choseFill,
  })
  assert.equal(photoWithFillPref.brushToolId, 'paint')
  assert.equal(photoWithFillPref.lastBrush, 'paint')

  // On a picture that DOES support Fill, Fill preference is preserved.
  const outlineWithFillPref = resolveInitialDrawingTools({
    isNewDrawing: true,
    level: 'simple',
    fillAvailable: true,
    savedSession: freshSession,
    preferences: choseFill,
  })
  assert.equal(outlineWithFillPref.brushToolId, 'fill')
  assert.equal(outlineWithFillPref.lastBrush, 'fill')
  assert.equal(outlineWithFillPref.lastStrokeBrush, 'paint')

  // Reopening an existing saved drawing preserves its own saved tool/size/color while restoring saved shades.
  const existing = { brushToolId: 'paint' as const, markerWidth: 32, markerColor: '#23854F' }
  const reopened = resolveInitialDrawingTools({
    isNewDrawing: false,
    level: 'simple',
    fillAvailable: true,
    savedSession: existing,
    preferences: chosePencil,
  })
  assert.equal(reopened.brushToolId, 'paint')
  assert.equal(reopened.markerWidth, 32)
  assert.equal(reopened.markerColor, '#23854F')
  assert.equal(reopened.colorChoices[8], lightBlue, 'other crayon shades stay preserved')

  // Source level detection checks only the picture itself, never household/age settings.
  assert.equal(pictureLevelFromSource({ drawingId: 'tb2-simple-cat' }), 'simple')
  assert.equal(pictureLevelFromSource({ drawingId: 'tb2-detailed-cat' }), 'detailed')
  assert.equal(pictureLevelFromSource({ drawingId: 'custom-text-tb2:simple:ANA' }), 'simple')
  assert.equal(pictureLevelFromSource({ drawingId: 'upload-123' }), undefined)
})

// ── 4. Tool preference persistence, queue order, and Delete all safety ───────────────────────────────────────

await test('tool preferences persist through the shared settings queue and follow Delete all', async () => {
  // Pure unit store with malformed JSON recovery.
  const rows = new Map<string, string>([[drawingToolsKey, '{broken']])
  const pref = createDrawingToolPreference(
    async (key) => rows.get(key) ?? null,
    async (key, value) => { rows.set(key, value) },
  )
  assert.deepEqual((await pref.read()).value, emptyDrawingToolPreferences, 'corrupt JSON reads safely as empty')
  assert.deepEqual(parseDrawingToolPreferences(null), emptyDrawingToolPreferences)

  // Real nativeStorage.ts + shared queue + relaunch + Delete all!
  const env = nativeEnv()
  // Set Little artist in whoIsDrawingKey to confirm preferences never confuse age with chosen tool.
  env.kv.set(whoIsDrawingKey, 'simple')
  const { drawingToolPreference } = env.native

  // Rapid concurrent updates merge in call order without clobbering one another, including color pick switching out of Eraser.
  const warmShade = crayons[2].shades[3].value
  const skinShade = crayons[14].shades[1].value
  const redShade = crayons[1].shades[2].value
  await withinTurns(Promise.all([
    drawingToolPreference.update((current) => rememberToolChoice(current, 'paint')),
    drawingToolPreference.update((current) => rememberSizeChoice(current, 32)),
    drawingToolPreference.update((current) => rememberColorChoice(current, warmShade, 2)),
    drawingToolPreference.update((current) => rememberColorChoice(current, skinShade, 14)),
    drawingToolPreference.update((current) => rememberToolChoice(current, 'eraser')),
    drawingToolPreference.update((current) => rememberColorChoice(current, redShade, 1, 'paint')),
  ]), 'concurrent tool updates')

  // Relaunch on the same device: all preferences restore cleanly (including the brush saved when picking a color out of Eraser)!
  const relaunched = nativeEnv({ kv: env.kv, files: env.files })
  const restored = (await withinTurns(relaunched.native.drawingToolPreference.read(), 'read after relaunch')).value
  assert.equal(restored.brushToolId, 'paint')
  assert.equal(restored.lastBrush, 'paint')
  assert.equal(restored.lastStrokeBrush, 'paint')
  assert.equal(restored.markerWidth, 32)
  assert.equal(restored.markerColor, redShade)
  assert.equal(restored.colorChoices?.[2], warmShade)
  assert.equal(restored.colorChoices?.[14], skinShade)
  assert.equal(restored.colorChoices?.[1], redShade)

  // During an unfinished Delete all, writes are held and cleared once the fault lifts.
  const drawing = { ...blank(), sessionId: 'clear-check' }
  drawing.strokes = [{ path: 'M 10 10 L 50 50', color: '#18243A', width: 9, opacity: 1, mode: 'draw' }]
  await relaunched.native.previousWorkStorage.savePreviousWorkSession(drawing, () => true)
  relaunched.faults.removeFails = (uri) => uri.startsWith(recordRoot)
  await assert.rejects(
    relaunched.native.previousWorkStorage.queuePreviousWorkWrite(() => relaunched.native.previousWorkStorage.clearAllSessionsInQueue()),
  )
  await assert.rejects(
    withinTurns(relaunched.native.drawingToolPreference.update((c) => rememberToolChoice(c, 'marker')), 'held write'),
    (error) => isLibraryReplayRepairError(error),
  )
  relaunched.faults.removeFails = undefined
  const afterClear = (await withinTurns(relaunched.native.drawingToolPreference.read(), 'read finishes clear')).value
  assert.deepEqual(afterClear, emptyDrawingToolPreferences, 'Delete all clears tool preferences')
  assert.equal(relaunched.kv.has(drawingToolsKey), false)

  // Damaged clear marker holds reads and writes without removing saved tools.
  const damaged = nativeEnv()
  damaged.kv.set(drawingToolsKey, JSON.stringify({ version: 1, brushToolId: 'pencil' }))
  damaged.files.set(`${replayRoot}clear.json`, '{')
  await assert.rejects(
    withinTurns(damaged.native.drawingToolPreference.read(), 'damaged read'),
    (error) => isLibraryReplayRepairError(error),
  )
  assert.ok(damaged.kv.has(drawingToolsKey), 'damaged marker removes nothing')
})

// ── 5. Unavailable-tool alternative ──────────────────────────────────────────────────────────────────────────

await test('unavailable Fill explains kindly and offers a visual brush alternative instead of a dead button', async () => {
  const onSimplePhoto = unavailableToolAlternative('unsupported-picture', undefined, 'simple')
  assert.equal(onSimplePhoto.tool, 'fill')
  assert.equal(onSimplePhoto.alternativeBrush, 'crayon')
  assert.equal(onSimplePhoto.alternativeLabel, 'Use Crayon')
  assert.match(onSimplePhoto.message, /outline pictures/i)

  const withWatercolor = unavailableToolAlternative('region-limit', 'paint', 'detailed')
  assert.equal(withWatercolor.alternativeBrush, 'paint')
  assert.equal(withWatercolor.alternativeLabel, 'Use Watercolor')
  assert.match(withWatercolor.message, /Try Watercolor instead/i)

  const guideFailed = unavailableToolAlternative('guide-failed', 'marker', 'detailed')
  assert.equal(guideFailed.alternativeBrush, 'marker')
  assert.equal(guideFailed.alternativeLabel, 'Use Marker')

  // Real DrawingCanvas on an unsupported picture with Fill selected notifies on tap, not on pinch.
  const unavailableReasons: (string | null)[] = []
  const session = { ...blank(), brushToolId: 'fill' as const }
  const pen = mountCanvas(session, { fill: false, onFillUnavailable: (reason) => unavailableReasons.push(reason) })
  pen.down({ id: 1, x: 120, y: 120 })
  pen.up({ id: 1, x: 120, y: 120 })
  await settle()
  assert.deepEqual(unavailableReasons, ['unsupported-picture'], 'tapping canvas on unsupported Fill reports unavailable reason')
  assert.equal(pen.strokes.length, 0, 'no stroke committed on unsupported Fill tap')

  // Pinching while on unsupported Fill does NOT trigger the fill tap or unavailable callback.
  pen.down({ id: 2, x: 100, y: 120 })
  pen.pinch({ id: 2, x: 100, y: 120 }, { id: 3, x: 200, y: 120 })
  pen.up({ id: 3, x: 200, y: 120 })
  pen.up({ id: 2, x: 100, y: 120 })
  await settle()
  assert.deepEqual(unavailableReasons, ['unsupported-picture'], 'pinching on unsupported Fill never fires an accidental fill tap')
})

// ── 6. Legacy stickers preserved across edits, undo, redo, and tool changes ─────────────────────────────────

await test('legacy stickers stay intact across strokes, Undo, Redo, and tool changes', async () => {
  const legacyStickers: PracticeSticker[] = [
    {
      stickerId: 'legacy-heart',
      kind: 'shape',
      label: 'Heart',
      x: 200,
      y: 250,
      width: 150,
      height: 150,
      rotation: 12,
      opacity: 0.9,
      svg: '<svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="40"/></svg>',
    },
    {
      stickerId: 'legacy-photo-sticker',
      kind: 'image',
      label: 'Star',
      x: 500,
      y: 400,
      width: 180,
      height: 180,
      rotation: 0,
      opacity: 1,
      uri: 'file:///sandbox/Documents/tracebuddy-uploads/sticker-star.png',
    },
  ]

  const { io } = createDisk()
  const { library } = openLibrary(io)
  const initial = { ...blank(), stickers: legacyStickers }
  assert.equal(await library.saveNewDrawing(initial), true)
  const editor = mountEditor(library, initial, true)
  editor.stroke('a')
  editor.stroke('bb')
  editor.view.undoStroke()
  editor.view.redoStroke()
  editor.view.change((value) => ({ ...value, brushToolId: 'crayon', markerWidth: 16 }))
  assert.equal(await editor.view.saveLatest(), 'saved')
  editor.view.release()
  await settle()

  const saved = await relaunchRead(io, initial.sessionId)
  assert.deepEqual(JSON.parse(JSON.stringify(saved?.stickers)), legacyStickers, 'legacy shape and image stickers survive drawing, undo, redo, and save')
  editor.unmount()
})

for (const [brush, blend] of [
  ['marker', 'srcOver'], ['crayon', 'srcOver'], ['paint', 'multiply'], ['pencil', 'srcOver'], ['eraser', 'dstOut'],
] as const) {
  await test(`${brush} stays visible across the committed picture handoff`, () => checkStrokeCommitFrames(brush, blend))
}

if (failed.length) {
  console.error(`Drawing tools checks: ${failed.length} failed, ${passed.length} passed\n- ${failed.join('\n- ')}`)
  process.exit(1)
}
console.log(`Drawing tools checks: ${passed.length} cases passed\n- ${passed.join('\n- ')}`)
