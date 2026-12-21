import type { PageOrientation, Point, Size } from '../paper/paperModel'
import { fitProblem, insideFrame, invert, pageSize, pageTransform, project } from './sideFitGeometry'
import type { Corners, PaperSize } from './sideFitGeometry'
import { recommendedPose, seeSheet } from './sideFitPose'
import type { Hand } from './sideFitPose'
import type { PageView, SideFitView, ViewTurn } from './sideFitModel'

// The page check before private tracing (#117). The camera looks for the sheet (TraceBuddyPageFinder.swift, or the
// stand-in in the browser) and reports rectangles as numbers; these rules decide whether one of them is this sheet,
// and the grown-up confirms it. Nothing here sees a picture.

/**
 * The one position the side-view research qualifies (research-p3-side-view.md, section 5, C1), Leon's call of
 * 2026-12-21 until the family study (#116) says more: an iPhone by the near corner opposite the drawing hand, standing
 * upright so its Wide lens gives the whole 4:3 picture, Letter paper standing tall, shown as the upright page. Either
 * hand: C1 is the corner opposite it. Every other position is deferred to marking the corners by hand.
 */
export const qualifiedPosition = { device: 'phone', size: 'letter', orientation: 'portrait', view: 'upright', aspect: 3 / 4 } as const

export type Position = {
  device: 'phone' | 'tablet'
  size: PaperSize
  orientation: PageOrientation
  view: PageView
  /** Width over height of the whole camera picture, or null before the camera says. */
  aspect: number | null
  /** This build can look for the sheet. */
  finder: boolean
}

/** Why this position can't use the page check, or null when it can. */
export type Deferral = 'finder' | 'device' | 'size' | 'orientation' | 'view' | 'picture'

export function deferral(position: Position): Deferral | null {
  if (!position.finder) return 'finder'
  if (position.device !== qualifiedPosition.device) return 'device'
  if (position.size !== qualifiedPosition.size) return 'size'
  if (position.orientation !== qualifiedPosition.orientation) return 'orientation'
  if (position.view !== qualifiedPosition.view) return 'view'
  if (position.aspect !== null && Math.abs(position.aspect - qualifiedPosition.aspect) > 0.02) return 'picture'
  return null
}

export const pageCheckLimits = {
  /** A sighting whose frame is older than this when it arrives says nothing about the sheet now. */
  maxAgeMs: 500,
  /** Use this page needs a sighting this recent: the grown-up may have looked away while ticking. */
  freshMs: 1500,
  /** Two sightings are the same sheet only if none of nine points on it moved further, in millimetres on the paper. */
  agreeMm: 3,
  /** Sightings in a row that agree before the page is offered. */
  agreeing: 2,
  /** Two rectangles whose corners are all this close, as part of the picture, are the same one seen twice. */
  sameRectangle: 0.03,
} as const

/** What one look found, read from the native event: each rectangle's corners clockwise down the picture. */
export type PageSighting = { request: number; quads: readonly Corners[]; turn: ViewTurn; ageMs: number }

/**
 * The sheet the checks agree on so far. `id` changes when it is a different sheet, or the same one moved. `anchor` is
 * where it was first seen: every later look is measured against it, so a slow slide in small steps still counts as a
 * move once it adds up past the limit.
 */
export type Placement = { id: number; corners: Corners; anchor: Corners; turn: ViewTurn; agreeing: number; seenAt: number }

/**
 * - blank: no rectangle at all, a blank desk.
 * - competing: more than one rectangle; any of them could be the sheet.
 * - clipped: the sheet runs off the picture.
 * - stale: the sighting is too old, or the phone turned since.
 * - uncertain: one rectangle, but not a Letter page standing tall, or not the same one as just before.
 */
export type PageProblem = 'blank' | 'competing' | 'clipped' | 'stale' | 'uncertain'

export type PageCheck = { request: number; placement: Placement | null; problem: PageProblem | null; placements: number }

export function startCheck(request: number): PageCheck {
  return { request, placement: null, problem: null, placements: 0 }
}

/** Eight numbers as four corners in the picture, or null for anything else. */
export function readQuad(numbers: readonly number[]): Corners | null {
  if (numbers.length !== 8 || !numbers.every(Number.isFinite)) return null
  return [0, 2, 4, 6].map((at) => ({ x: numbers[at], y: numbers[at + 1] })) as unknown as Corners
}

const signedArea = (corners: readonly Point[]) =>
  corners.reduce((sum, corner, index) => {
    const next = corners[(index + 1) % 4]
    return sum + corner.x * next.y - next.x * corner.y
  }, 0) / 2

const rotate = (corners: Corners, start: number) => [0, 1, 2, 3].map((index) => corners[(start + index) % 4]) as unknown as Corners
const furthest = (a: Corners, b: Corners) => Math.max(...a.map((corner, index) => Math.hypot(corner.x - b[index].x, corner.y - b[index].y)))

/**
 * The rectangle's corners in the page's order, clockwise from the top left as the child sees it: the turn that best
 * matches the sheet seen from the research position for this hand. The grown-up confirms near and far.
 */
export function orderForPage(quad: Corners, hand: Hand, aspect: number): Corners {
  const clockwise = signedArea(quad) >= 0 ? quad : [quad[0], quad[3], quad[2], quad[1]] as unknown as Corners
  const expected = seeSheet(qualifiedPosition.size, qualifiedPosition.orientation, recommendedPose(hand, qualifiedPosition.device, aspect))
  return [0, 1, 2, 3].map((start) => rotate(clockwise, start))
    .reduce((best, turn) => (furthest(turn, expected) < furthest(best, expected) ? turn : best))
}

/** Nine points on the page: corners, edge middles and centre, in millimetres. */
export function ninePoints(page: Size): Point[] {
  return [0, 0.5, 1].flatMap((v) => [0, 0.5, 1].map((u) => ({ x: u * page.width, y: v * page.height })))
}

/** How far the sheet moved from `before` to `after`, at the worst of nine points, in millimetres on the paper. */
export function shiftMm(before: Corners, after: Corners, page: Size): number {
  const from = pageTransform(before, page)
  const to = pageTransform(after, page)
  const back = from && invert(from)
  if (!to || !back) return Infinity
  return Math.max(...ninePoints(page).map((point) => {
    const moved = project(back, project(to, point))
    return Math.hypot(moved.x - point.x, moved.y - point.y)
  }))
}

/** Two looks at one rectangle, whichever corner each started at. */
function sameRectangle(a: Corners, b: Corners) {
  return [0, 1, 2, 3].some((start) => furthest(rotate(a, start), b) < pageCheckLimits.sameRectangle)
}

type Context = { view: SideFitView; hand: Hand; now: number }

/** The check after one more sighting. An answer to any other look changes nothing. */
export function readSighting(check: PageCheck, sighting: PageSighting, { view, hand, now }: Context): PageCheck {
  if (sighting.request !== check.request) return check
  const lost = (problem: PageProblem): PageCheck => ({ ...check, placement: null, problem })
  if (sighting.turn !== view.turn) return lost('stale')
  // A late frame: the sheet as it was, not as it is. The placement isn't renewed by it.
  // A negative age is a clock that can't be trusted: never a frame from the future.
  if (!(sighting.ageMs >= 0 && sighting.ageMs <= pageCheckLimits.maxAgeMs)) return { ...check, problem: 'stale' }
  const distinct = sighting.quads.filter((quad, index) => sighting.quads.slice(0, index).every((other) => !sameRectangle(quad, other)))
  if (distinct.length === 0) return lost('blank')
  if (distinct.length > 1) return lost('competing')
  const corners = orderForPage(distinct[0], hand, view.aspect)
  if (!corners.every(insideFrame)) return lost('clipped')
  if (fitProblem(corners, view, qualifiedPosition.size, qualifiedPosition.orientation)) return lost('uncertain')
  const seenAt = now - sighting.ageMs
  const before = check.placement
  if (before && before.turn === sighting.turn && shiftMm(before.anchor, corners, pageSize(qualifiedPosition.size, qualifiedPosition.orientation)) <= pageCheckLimits.agreeMm) {
    return { ...check, problem: null, placement: { ...before, corners, agreeing: before.agreeing + 1, seenAt } }
  }
  // A first sighting, or one that doesn't match the last: start counting again. A move is said, not hidden.
  const placements = check.placements + 1
  return {
    ...check,
    placements,
    problem: before ? 'uncertain' : null,
    placement: { id: placements, corners, anchor: corners, turn: sighting.turn, agreeing: 1, seenAt },
  }
}

/** What the grown-up can check now: the agreed sheet, a problem to fix, or nothing yet. */
export type PageFinding = { kind: 'found'; placement: Placement } | { kind: 'problem'; problem: PageProblem } | { kind: 'looking' }

export function pageFinding(check: PageCheck | null, { now, turn }: { now: number; turn: ViewTurn | undefined }): PageFinding {
  if (!check) return { kind: 'looking' }
  if (check.problem) return { kind: 'problem', problem: check.problem }
  const { placement } = check
  if (!placement) return { kind: 'looking' }
  if (placement.turn !== turn || now - placement.seenAt > pageCheckLimits.freshMs) return { kind: 'problem', problem: 'stale' }
  return placement.agreeing >= pageCheckLimits.agreeing ? { kind: 'found', placement } : { kind: 'looking' }
}

/** Where the Near and Far dots go: in the middle of the page, a little in from its near and far edges. */
export const nearFarInsetMm = 20

export function nearFarPoints(corners: Corners): { near: Point; far: Point } | null {
  const page = pageSize(qualifiedPosition.size, qualifiedPosition.orientation)
  const toFrame = pageTransform(corners, page)
  if (!toFrame) return null
  return {
    far: project(toFrame, { x: page.width / 2, y: nearFarInsetMm }),
    near: project(toFrame, { x: page.width / 2, y: page.height - nearFarInsetMm }),
  }
}

/** What the grown-up ticks before Use this page. All four, for this placement. */
export type PageTicks = { size: boolean; tall: boolean; near: boolean; far: boolean }
export const noTicks: PageTicks = { size: false, tall: false, near: false, far: false }
export const allTicked = (ticks: PageTicks) => ticks.size && ticks.tall && ticks.near && ticks.far

/** The stand-in's own sheet, as the camera would report it: what the browser and the Simulator look at. */
export function standInSighting(request: number, hand: Hand, aspect: number, turn: ViewTurn): PageSighting {
  return { request, quads: [seeSheet(qualifiedPosition.size, qualifiedPosition.orientation, recommendedPose(hand, qualifiedPosition.device, aspect))], turn, ageMs: 0 }
}
