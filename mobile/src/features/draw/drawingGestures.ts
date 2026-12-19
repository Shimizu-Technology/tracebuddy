import { documentPoint } from '../../../practiceModel'
import type { Point, Viewport } from '../../../practiceModel'
import { documentStrokeWidth } from '../../../practiceStorageModel'
import type { PracticeStroke } from '../../../practiceStorageModel'
import { keepStrokeSample, pointDistance, roundedPoint, strokePath, withFinalPoint } from './strokeGeometry'

// Pure gesture and viewport state machine for the drawing canvas.
// Every function runs on both the Reanimated UI worklet thread and Node checks.
// Helpers are declared before their callers so Metro's worklet transform captures them reliably.

export const emptyLivePath = 'M 0 0'
export const touchPointerType = 0
export const stylusPointerType = 1

export type TouchPoint = { id: number; x: number; y: number; pointerType?: number }

export type GestureView = {
  x: number
  y: number
  scale: number
  /** Visual clockwise turn in degrees. Ink is always stored upright in document space. */
  rotation: number
}

export const defaultGestureView: GestureView = { x: 0, y: 0, scale: 1, rotation: 0 }

export type CanvasPair = {
  ids: [number, number]
  middle: Point
  distance: number
  angle: number
  view: GestureView
  /** Held square angle (multiple of 90°), or NaN when turning freely. */
  snappedTo: number
}

export type ActiveStroke = {
  id: number
  serial: number
  pointerType: number
  points: Point[]
  startedAt: number
  lastFinger: Point
  travel: number
  stroke: PracticeStroke
  pending: Point | null
}

export type FillTap = {
  id: number
  pointerType: number
  finger: Point
}

export type CanvasGestureState = {
  view: GestureView
  active: ActiveStroke | null
  fillTap: FillTap | null
  pair: CanvasPair | null
  /** After a two-finger gesture or off-picture lift, block finger ink until every finger lifts. */
  blockedUntilLift: boolean
  /** Currently-down touch IDs ignored as resting palms while a stylus owns drawing. */
  ignoredIds: number[]
  sequence: number
}

export type StrokeBrushSpec = {
  markerWidth: number
  widthMultiplier: number
  color: string
  opacity: number
  mode: PracticeStroke['mode']
  dasharray?: number[]
  blend?: PracticeStroke['blend']
}

export type GestureContext = {
  offset: Point
  side: number
  now: number
  readOnly: boolean
  filling: boolean
  canFill: boolean
  brush: StrokeBrushSpec
}

export type GestureTouchInput = {
  allTouches: TouchPoint[]
  changedTouches?: TouchPoint[]
  pointerType?: number
}

export type GestureEffects = {
  claim?: boolean
  end?: boolean
  fail?: boolean
  snapRotation?: boolean
  livePath?: string
  liveWidth?: number
  commit?: { stroke: PracticeStroke; serial: number }
  /** An ink stroke began with this serial. Its end is a `commit` with the same serial. */
  strokeStart?: number
  /** The stroke with this serial was withdrawn (pinch, palm, cancel): it will never be committed. */
  strokeCancel?: number
  fillPoint?: Point
}

export type GestureResult = {
  state: CanvasGestureState
  effects: GestureEffects
}

const fitViewport: Viewport = { x: 0, y: 0, scale: 1 }
const minZoom = 1
const maxZoom = 5
const fillTapSlop = 12
const snapEnterDegrees = 5
const snapReleaseDegrees = 10

export function createCanvasGestureState(view?: GestureView): CanvasGestureState {
  'worklet'
  return {
    view: view ?? { x: 0, y: 0, scale: 1, rotation: 0 },
    active: null,
    fillTap: null,
    pair: null,
    blockedUntilLift: false,
    ignoredIds: [],
    sequence: 0,
  }
}

export function normalizeAngleDelta(degrees: number) {
  'worklet'
  if (!Number.isFinite(degrees)) return 0
  const wrapped = ((((degrees + 180) % 360) + 360) % 360) - 180
  return wrapped === -180 ? 180 : wrapped
}

export function nearestQuarterAngle(degrees: number) {
  'worklet'
  return Math.round(degrees / 90) * 90 || 0
}

export function nextQuarterTurn(rotation: number) {
  'worklet'
  return (Math.floor((rotation + 1e-6) / 90) + 1) * 90
}

export function startCanvasSnap(rotation: number) {
  'worklet'
  const square = nearestQuarterAngle(rotation)
  return Math.abs(rotation - square) < snapEnterDegrees ? square : Number.NaN
}

export function snapCanvasRotation(raw: number, snappedTo: number) {
  'worklet'
  if (!Number.isNaN(snappedTo) && Math.abs(raw - snappedTo) < snapReleaseDegrees) {
    return { rotation: snappedTo, snappedTo }
  }
  const square = nearestQuarterAngle(raw)
  if (Math.abs(raw - square) < snapEnterDegrees) {
    return { rotation: square, snappedTo: square }
  }
  return { rotation: raw, snappedTo: Number.NaN }
}

export function rotateAround(point: Point, center: Point, degrees: number): Point {
  'worklet'
  const radians = (degrees * Math.PI) / 180
  const cos = Math.cos(radians)
  const sin = Math.sin(radians)
  const dx = point.x - center.x
  const dy = point.y - center.y
  return { x: center.x + dx * cos - dy * sin, y: center.y + dx * sin + dy * cos }
}

export function squarePoint(finger: Point, offset: Point): Point {
  'worklet'
  return { x: finger.x - offset.x, y: finger.y - offset.y }
}

export function boundTranslation(value: number, scale: number, side: number) {
  'worklet'
  return Math.max(side * (1 - scale), Math.min(0, value))
}

export function pairMetrics(first: Point, second: Point) {
  'worklet'
  return {
    middle: { x: (first.x + second.x) / 2, y: (first.y + second.y) / 2 },
    distance: Math.max(1, Math.hypot(second.x - first.x, second.y - first.y)),
    angle: (Math.atan2(second.y - first.y, second.x - first.x) * 180) / Math.PI,
  }
}

export function documentToSquarePoint(doc: Point, view: GestureView, side: number): Point {
  'worklet'
  const base = { x: (doc.x / 1000) * side, y: (doc.y / 1000) * side }
  const center = { x: side / 2, y: side / 2 }
  const rotated = rotateAround(base, center, view.rotation)
  return { x: rotated.x * view.scale + view.x, y: rotated.y * view.scale + view.y }
}

export function screenToDocumentPoint(finger: Point, view: GestureView, offset: Point, side: number): Point | null {
  'worklet'
  const square = squarePoint(finger, offset)
  // The margin around the picture takes pinches, but only the visible picture takes ink.
  if (square.x < 0 || square.x > side || square.y < 0 || square.y > side) return null
  const unzoomed = { x: (square.x - view.x) / view.scale, y: (square.y - view.y) / view.scale }
  const center = { x: side / 2, y: side / 2 }
  const upright = rotateAround(unzoomed, center, -view.rotation)
  return documentPoint(upright, { width: side, height: side }, fitViewport)
}

export function transformPairView(pair: CanvasPair, firstSquare: Point, secondSquare: Point, side: number) {
  'worklet'
  const next = pairMetrics(firstSquare, secondSquare)
  const scale = Math.min(maxZoom, Math.max(minZoom, (pair.view.scale * next.distance) / pair.distance))
  const rawRotation = pair.view.rotation + normalizeAngleDelta(next.angle - pair.angle)
  const snapped = snapCanvasRotation(rawRotation, pair.snappedTo)
  const center = { x: side / 2, y: side / 2 }
  const startUnzoomed = {
    x: (pair.middle.x - pair.view.x) / pair.view.scale,
    y: (pair.middle.y - pair.view.y) / pair.view.scale,
  }
  const anchorDocument = rotateAround(startUnzoomed, center, -pair.view.rotation)
  const rotatedAnchor = rotateAround(anchorDocument, center, snapped.rotation)
  const x = boundTranslation(next.middle.x - rotatedAnchor.x * scale, scale, side)
  const y = boundTranslation(next.middle.y - rotatedAnchor.y * scale, scale, side)
  return {
    view: { x, y, scale, rotation: snapped.rotation },
    snappedTo: snapped.snappedTo,
  }
}

function finalizeStroke(
  active: ActiveStroke | null,
  reason: 'finish' | 'pinch' | 'cancel' | 'discard',
): Pick<GestureEffects, 'commit' | 'livePath' | 'strokeCancel'> {
  'worklet'
  if (!active) return {}
  const points = withFinalPoint(active.points, active.pending)
  const moved = points.length > 1
  let keep = false
  if (reason === 'finish') keep = true
  // A stroke ended by a second touch (pinch/pan/turn or second palm contact) is always withdrawn.
  else if (reason === 'cancel') keep = active.pointerType === stylusPointerType && moved
  if (keep) {
    return {
      commit: {
        stroke: { ...active.stroke, path: strokePath(points, active.stroke.width) },
        serial: active.serial,
      },
    }
  }
  return { livePath: emptyLivePath, strokeCancel: active.serial }
}

function addUniqueIds(existing: number[], incoming: number[]) {
  'worklet'
  const result = existing.slice()
  for (let i = 0; i < incoming.length; i += 1) {
    const id = incoming[i]
    if (!result.includes(id)) result.push(id)
  }
  return result
}

function isTrackedTouch(state: CanvasGestureState, id: number) {
  'worklet'
  return state.ignoredIds.includes(id)
    || id === state.active?.id
    || id === state.fillTap?.id
    || (state.pair !== null && (state.pair.ids[0] === id || state.pair.ids[1] === id))
}

function findStylusTouch(state: CanvasGestureState, all: TouchPoint[], changed: TouchPoint[]): TouchPoint {
  'worklet'
  for (let i = 0; i < changed.length; i += 1) {
    if (changed[i].pointerType === stylusPointerType) return changed[i]
  }
  for (let i = 0; i < all.length; i += 1) {
    if (all[i].pointerType === stylusPointerType) return all[i]
  }
  for (let i = changed.length - 1; i >= 0; i -= 1) {
    if (!isTrackedTouch(state, changed[i].id)) return changed[i]
  }
  for (let i = all.length - 1; i >= 0; i -= 1) {
    if (!isTrackedTouch(state, all[i].id)) return all[i]
  }
  return changed.length > 0 ? changed[changed.length - 1] : all[all.length - 1]
}

function beginInkTouch(
  state: CanvasGestureState,
  touch: TouchPoint,
  pointerType: number,
  ctx: GestureContext,
  baseEffects: GestureEffects,
): GestureResult {
  'worklet'
  const effects: GestureEffects = { ...baseEffects, claim: true, snapRotation: true }
  const point = screenToDocumentPoint(touch, state.view, ctx.offset, ctx.side)
  if (!point) return { state, effects }
  if (ctx.filling) {
    return {
      state: {
        ...state,
        fillTap: { id: touch.id, pointerType, finger: { x: touch.x, y: touch.y } },
      },
      effects,
    }
  }
  const width = documentStrokeWidth(ctx.brush.markerWidth, ctx.brush.widthMultiplier, ctx.side, state.view.scale)
  const points = [roundedPoint(point)]
  const path = strokePath(points, width)
  const serial = state.sequence + 1
  const stroke: PracticeStroke = {
    color: ctx.brush.color,
    opacity: ctx.brush.opacity,
    mode: ctx.brush.mode,
    ...(ctx.brush.dasharray ? { dasharray: ctx.brush.dasharray } : {}),
    ...(ctx.brush.blend ? { blend: ctx.brush.blend } : {}),
    path,
    width,
  }
  return {
    state: {
      ...state,
      sequence: serial,
      active: {
        id: touch.id,
        serial,
        pointerType,
        points,
        startedAt: ctx.now,
        lastFinger: { x: touch.x, y: touch.y },
        travel: 0,
        stroke,
        pending: null,
      },
    },
    effects: { ...effects, liveWidth: width, livePath: path, strokeStart: serial },
  }
}

export function handleTouchesDown(state: CanvasGestureState, input: GestureTouchInput, ctx: GestureContext): GestureResult {
  'worklet'
  const all = input.allTouches
  if (all.length === 0) return { state, effects: {} }
  const changed = input.changedTouches ?? []
  const pointerType = input.pointerType ?? touchPointerType
  let hasStylusTouch = false
  for (let i = 0; i < changed.length; i += 1) {
    if (changed[i].pointerType === stylusPointerType) {
      hasStylusTouch = true
      break
    }
  }
  if (!hasStylusTouch) {
    for (let i = 0; i < all.length; i += 1) {
      if (all[i].pointerType === stylusPointerType) {
        hasStylusTouch = true
        break
      }
    }
  }
  const isStylus = pointerType === stylusPointerType || hasStylusTouch

  // Stylus already owns the stroke or fill tap: any additional touch is a resting palm and is ignored completely.
  if ((state.active && state.active.pointerType === stylusPointerType)
    || (state.fillTap && state.fillTap.pointerType === stylusPointerType)) {
    const ownedId = state.active ? state.active.id : state.fillTap!.id
    const palmIds: number[] = []
    for (let i = 0; i < all.length; i += 1) {
      if (all[i].id !== ownedId) palmIds.push(all[i].id)
    }
    return {
      state: {
        ...state,
        ignoredIds: addUniqueIds(state.ignoredIds, palmIds),
        blockedUntilLift: palmIds.length > 0 ? true : state.blockedUntilLift,
      },
      effects: {},
    }
  }

  // Stylus landing takes priority over any resting palm (even if the palm landed first).
  if (isStylus) {
    const stylusTouch = findStylusTouch(state, all, changed)
    const discardEffects = finalizeStroke(state.active, 'discard')
    const palmIds: number[] = []
    for (let i = 0; i < all.length; i += 1) {
      if (all[i].id !== stylusTouch.id) palmIds.push(all[i].id)
    }
    const nextState: CanvasGestureState = {
      ...state,
      active: null,
      fillTap: null,
      pair: null,
      blockedUntilLift: palmIds.length > 0 ? true : state.blockedUntilLift,
      ignoredIds: addUniqueIds(state.ignoredIds, palmIds),
    }
    if (ctx.readOnly) return { state: nextState, effects: discardEffects }
    return beginInkTouch(nextState, stylusTouch, stylusPointerType, ctx, discardEffects)
  }

  // Leave out resting palms in ignoredIds when deciding between pinch and single-finger input.
  const nonIgnored: TouchPoint[] = []
  for (let i = 0; i < all.length; i += 1) {
    if (!state.ignoredIds.includes(all[i].id)) nonIgnored.push(all[i])
  }
  if (nonIgnored.length === 0) return { state, effects: {} }

  // Two or more non-ignored finger touches: pan, zoom, and rotate with zero extra ink.
  if (nonIgnored.length >= 2) {
    const [first, second] = nonIgnored
    const pinchEffects = finalizeStroke(state.active, 'pinch')
    const pair = state.pair ?? {
      ids: [first.id, second.id] as [number, number],
      ...pairMetrics(squarePoint(first, ctx.offset), squarePoint(second, ctx.offset)),
      view: state.view,
      snappedTo: startCanvasSnap(state.view.rotation),
    }
    return {
      state: {
        ...state,
        active: null,
        fillTap: null,
        blockedUntilLift: true,
        pair,
      },
      effects: { ...pinchEffects, claim: true },
    }
  }

  // Single non-ignored finger touch.
  const [first] = nonIgnored
  if (ctx.readOnly || state.blockedUntilLift || state.active || state.ignoredIds.length > 0) {
    return { state, effects: {} }
  }
  return beginInkTouch(state, first, pointerType, ctx, {})
}

export function handleTouchesMove(state: CanvasGestureState, input: GestureTouchInput, ctx: GestureContext): GestureResult {
  'worklet'
  const all = input.allTouches
  if (state.pair) {
    const first = all.find(({ id }) => id === state.pair!.ids[0])
    const second = all.find(({ id }) => id === state.pair!.ids[1])
    if (!first || !second) return { state, effects: {} }
    const transformed = transformPairView(state.pair, squarePoint(first, ctx.offset), squarePoint(second, ctx.offset), ctx.side)
    return {
      state: {
        ...state,
        view: transformed.view,
        pair: { ...state.pair, snappedTo: transformed.snappedTo },
      },
      effects: {},
    }
  }

  if (state.fillTap) {
    const finger = all.find(({ id }) => id === state.fillTap!.id)
    if (finger && pointDistance(state.fillTap.finger, finger) > fillTapSlop) {
      return { state: { ...state, fillTap: null }, effects: {} }
    }
    return { state, effects: {} }
  }

  const current = state.active
  if (!current) return { state, effects: {} }
  if (state.blockedUntilLift && current.pointerType !== stylusPointerType) return { state, effects: {} }
  const finger = all.find(({ id }) => id === current.id)
  if (!finger) return { state, effects: {} }
  const point = screenToDocumentPoint(finger, state.view, ctx.offset, ctx.side)
  if (!point) {
    const finishEffects = finalizeStroke(current, 'finish')
    return {
      state: {
        ...state,
        active: null,
        blockedUntilLift: current.pointerType !== stylusPointerType ? true : state.blockedUntilLift,
      },
      effects: finishEffects,
    }
  }
  const travel = current.travel + pointDistance(current.lastFinger, finger)
  const lastFinger = { x: finger.x, y: finger.y }
  const last = current.points[current.points.length - 1]
  if (!keepStrokeSample(last, point, current.stroke.width)) {
    return {
      state: {
        ...state,
        active: { ...current, travel, lastFinger, pending: roundedPoint(point) },
      },
      effects: {},
    }
  }
  const next = roundedPoint(point)
  const path = current.points.length === 1
    ? `M ${last.x} ${last.y} L ${next.x} ${next.y}`
    : `${current.stroke.path} L ${next.x} ${next.y}`
  return {
    state: {
      ...state,
      active: {
        ...current,
        points: [...current.points, next],
        travel,
        lastFinger,
        pending: null,
        stroke: { ...current.stroke, path },
      },
    },
    effects: { livePath: path },
  }
}

export function handleTouchesUp(state: CanvasGestureState, input: GestureTouchInput, ctx: GestureContext): GestureResult {
  'worklet'
  const changed = input.changedTouches ?? []
  const left = (id: number) => changed.some((finger) => finger.id === id)
  const remaining = input.allTouches.filter(({ id }) => !left(id))
  let nextState: CanvasGestureState = {
    ...state,
    ignoredIds: state.ignoredIds.filter((id) => !left(id)),
  }
  let effects: GestureEffects = {}

  if (nextState.active && left(nextState.active.id)) {
    const strokeEffects = finalizeStroke(nextState.active, 'finish')
    effects = { ...effects, ...strokeEffects }
    const remainingIds = remaining.map(({ id }) => id)
    nextState = {
      ...nextState,
      active: null,
      // Any touch still resting (such as a palm left behind when the stylus lifts) cannot start drawing or pinching.
      blockedUntilLift: remainingIds.length > 0 ? true : nextState.blockedUntilLift,
      ignoredIds: remainingIds.length > 0 ? addUniqueIds(nextState.ignoredIds, remainingIds) : nextState.ignoredIds,
    }
  }

  if (nextState.fillTap && left(nextState.fillTap.id)) {
    const tap = nextState.fillTap
    nextState = { ...nextState, fillTap: null }
    const finger = changed.find(({ id }) => id === tap.id)
    if (ctx.filling && !ctx.readOnly && finger && pointDistance(tap.finger, finger) <= fillTapSlop) {
      const point = screenToDocumentPoint(finger, nextState.view, ctx.offset, ctx.side)
      if (point) effects = { ...effects, fillPoint: point }
    }
  }

  if (nextState.pair && nextState.pair.ids.some(left)) {
    nextState = { ...nextState, pair: null }
  }

  if (remaining.length === 0) {
    nextState = {
      ...nextState,
      active: null,
      fillTap: null,
      pair: null,
      blockedUntilLift: false,
      ignoredIds: [],
    }
    effects = { ...effects, end: true }
  }

  return { state: nextState, effects }
}

export function handleTouchesCancel(state: CanvasGestureState, fail: boolean): GestureResult {
  'worklet'
  const cancelEffects = finalizeStroke(state.active, 'cancel')
  return {
    state: {
      ...state,
      active: null,
      fillTap: null,
      pair: null,
      blockedUntilLift: false,
      ignoredIds: [],
    },
    effects: fail ? { ...cancelEffects, fail: true } : cancelEffects,
  }
}

export function settleCanvasTouches(state: CanvasGestureState): GestureResult {
  'worklet'
  if (!state.active && !state.pair && !state.fillTap && state.ignoredIds.length === 0) {
    return { state, effects: {} }
  }
  const finishEffects = finalizeStroke(state.active, 'finish')
  return {
    state: {
      ...state,
      active: null,
      fillTap: null,
      pair: null,
      blockedUntilLift: true,
      ignoredIds: [],
    },
    effects: finishEffects,
  }
}
