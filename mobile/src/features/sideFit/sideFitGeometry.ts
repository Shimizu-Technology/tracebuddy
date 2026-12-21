import type { PageOrientation, Point, Size } from '../paper/paperModel'

// Pure geometry for the private side fit (#114). Three spaces, and only these functions convert between them:
// - view: points in the camera region on screen. Touches, the loupe and everything drawn over the camera.
// - frame: the whole camera picture, 0 to 1 across and down as it is shown. Corners are kept here, so a resized
//   window or a taller panel can't move them.
// - page: millimetres on the sheet from its top left corner, as the child sees it.

export type Rect = { x: number; y: number; width: number; height: number }
export type PaperSize = 'letter' | 'a4'
export type Corners = readonly [Point, Point, Point, Point]
/** Row-major 3 by 3 projective transform. */
export type Homography = readonly [number, number, number, number, number, number, number, number, number]

/** What the camera showed the corners through: the picture's shape and how wide the lens sees. */
export type Optics = {
  /** Width over height of the shown picture. */
  aspect: number
  /** Degrees across the picture's long side (AVCaptureDevice.Format.videoFieldOfView). */
  fieldOfView: number
}

/** iPhone and iPad rear wide cameras take 4:3 photos; their previews have the same shape. */
export const cameraLongOverShort = 4 / 3
/** Between an iPhone 15 Pro Max (about 72 degrees) and an iPad's wide camera (about 62). */
export const typicalFieldOfView = 67

export const paperMillimetres: Record<PaperSize, Size> = {
  letter: { width: 215.9, height: 279.4 },
  a4: { width: 210, height: 297 },
}

export function pageSize(size: PaperSize, orientation: PageOrientation): Size {
  const { width, height } = paperMillimetres[size]
  return orientation === 'portrait' ? { width, height } : { width: height, height: width }
}

// Framing

/**
 * Where the whole camera picture lies in a view of this size, centred. 'fit' is AVLayerVideoGravity.resizeAspect
 * (all of it, with bars); 'fill' is resizeAspectFill (On paper's preview), whose picture runs past the view.
 */
export function frameRect(view: Size, aspect: number, framing: 'fit' | 'fill'): Rect {
  const byWidth = { width: view.width, height: view.width / aspect }
  const byHeight = { width: view.height * aspect, height: view.height }
  const fitsByWidth = byWidth.height <= view.height
  const size = (framing === 'fit') === fitsByWidth ? byWidth : byHeight
  return { x: (view.width - size.width) / 2, y: (view.height - size.height) / 2, ...size }
}

/** The native camera's own answer: where its whole picture lies, in a view of the given size. */
export type FrameReport = { frame: Rect; view: Size; fieldOfView: number }

/**
 * The picture's place in the view right now. The native answer is for the size the camera view had when it spoke;
 * until it speaks for a new size, the same centred fit with its reported shape stands in.
 */
export function shownFrame(report: FrameReport, view: Size): Rect {
  const same = Math.abs(report.view.width - view.width) < 1 && Math.abs(report.view.height - view.height) < 1
  return same ? report.frame : frameRect(view, report.frame.width / report.frame.height, 'fit')
}

/** Outside 0 to 1 when the touch is off the picture. Never clamped: the caller must know. */
export function viewToFrame(point: Point, frame: Rect): Point {
  return { x: (point.x - frame.x) / frame.width, y: (point.y - frame.y) / frame.height }
}

export function frameToView(point: Point, frame: Rect): Point {
  return { x: frame.x + point.x * frame.width, y: frame.y + point.y * frame.height }
}

/**
 * The whole corner must be in the picture, with a little paper edge to see around it: about 2 points on a phone.
 * Not more: at the recommended position the corner nearest the hand is only 1 to 2% from the side.
 */
export const edgeMargin = 0.005

export function insideFrame({ x, y }: Point) {
  return x >= edgeMargin && x <= 1 - edgeMargin && y >= edgeMargin && y <= 1 - edgeMargin
}

// Projective transform

/** The transform from the unit square (clockwise from the top left) to four points, or null if they are in line. */
function squareToQuad([p0, p1, p2, p3]: Corners): Homography | null {
  const ax = p1.x - p2.x
  const ay = p1.y - p2.y
  const bx = p3.x - p2.x
  const by = p3.y - p2.y
  const sx = p0.x - p1.x + p2.x - p3.x
  const sy = p0.y - p1.y + p2.y - p3.y
  const scale = ax * by - ay * bx
  if (Math.abs(scale) < 1e-12) return null
  const g = (sx * by - sy * bx) / scale
  const h = (ax * sy - ay * sx) / scale
  return [
    p1.x - p0.x + g * p1.x, p3.x - p0.x + h * p3.x, p0.x,
    p1.y - p0.y + g * p1.y, p3.y - p0.y + h * p3.y, p0.y,
    g, h, 1,
  ]
}

/** Page millimetres to wherever the corners are. */
export function pageTransform(corners: Corners, page: Size): Homography | null {
  const m = squareToQuad(corners)
  if (!m) return null
  const { width: w, height: h } = page
  return [m[0] / w, m[1] / h, m[2], m[3] / w, m[4] / h, m[5], m[6] / w, m[7] / h, m[8]]
}

export function project(m: Homography, { x, y }: Point): Point {
  const w = m[6] * x + m[7] * y + m[8]
  return { x: (m[0] * x + m[1] * y + m[2]) / w, y: (m[3] * x + m[4] * y + m[5]) / w }
}

export function invert(m: Homography): Homography | null {
  const [a, b, c, d, e, f, g, h, i] = m
  const determinant = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g)
  if (Math.abs(determinant) < 1e-18) return null
  return [
    (e * i - f * h) / determinant, (c * h - b * i) / determinant, (b * f - c * e) / determinant,
    (f * g - d * i) / determinant, (a * i - c * g) / determinant, (c * d - a * f) / determinant,
    (d * h - e * g) / determinant, (b * g - a * h) / determinant, (a * e - b * d) / determinant,
  ]
}

// What the corners say about the sheet

type Vector = readonly [number, number, number]
const length = (v: Vector) => Math.hypot(...v)

/** Frame coordinates with square units: the picture's long side is 1 and its centre is 0, 0. */
function centred({ x, y }: Point, aspect: number): Point {
  const width = aspect >= 1 ? 1 : aspect
  const height = aspect >= 1 ? 1 / aspect : 1
  return { x: (x - 0.5) * width, y: (y - 0.5) * height }
}

/**
 * Undoes the lens: a flat sheet of exactly this size, seen from anywhere, gives a stretch of 1 and a lean of 0.
 * `tilt` is how far the camera leans away from straight above the sheet, in degrees.
 */
export function sheetShape(corners: Corners, optics: Optics, page: Size) {
  const m = pageTransform(corners.map((corner) => centred(corner, optics.aspect)) as unknown as Corners, page)
  if (!m) return null
  const focal = 0.5 / Math.tan((optics.fieldOfView * Math.PI) / 360)
  const across: Vector = [m[0] / focal, m[3] / focal, m[6]]
  const down: Vector = [m[1] / focal, m[4] / focal, m[7]]
  const normal: Vector = [
    across[1] * down[2] - across[2] * down[1],
    across[2] * down[0] - across[0] * down[2],
    across[0] * down[1] - across[1] * down[0],
  ]
  const degrees = (cosine: number) => (Math.acos(Math.min(1, Math.max(-1, cosine))) * 180) / Math.PI
  const square = (across[0] * down[0] + across[1] * down[1] + across[2] * down[2]) / (length(across) * length(down))
  return {
    /** How much longer the sheet looks than this page, relative to its width. */
    stretch: length(down) / length(across),
    /** How far the page's two edges are from a right angle, in degrees. */
    lean: Math.abs(90 - degrees(square)),
    tilt: degrees(Math.abs(normal[2]) / length(normal)),
  }
}

/** Tall or wide, whichever the corners look more like for this paper. */
export function likelyOrientation(corners: Corners, optics: Optics, size: PaperSize): PageOrientation {
  const off = (orientation: PageOrientation) => {
    const shape = sheetShape(corners, optics, pageSize(size, orientation))
    return shape ? Math.abs(Math.log(shape.stretch)) : Infinity
  }
  return off('landscape') < off('portrait') ? 'landscape' : 'portrait'
}

export type FitProblem =
  /** This corner (0 to 3) is outside the camera picture. */
  | { reason: 'clipped'; corner: number }
  | { reason: 'crossed' }
  /** This corner points into the sheet, lies on the line between its neighbours, or sits on another corner. */
  | { reason: 'dented'; corner: number }
  /** The corners go round the other way: the guide would be a mirror image. */
  | { reason: 'backwards' }
  | { reason: 'small' }
  | { reason: 'steep' }
  /** No flat sheet of the chosen size and orientation looks like this from anywhere. */
  | { reason: 'wrongShape' }

// These refuse what can't be the sheet. One corner that is merely off can still look like a sheet seen from another
// spot, so the caregiver's look at the Fish on the paper is the check that decides.
export const fitLimits = {
  /** Part of the camera picture the sheet must cover. */
  minArea: 0.05,
  /** Closest two corners may be, as part of the picture's long side. */
  minGap: 0.03,
  /** Flattest turn allowed at a corner, as its sine (about 10 degrees). */
  minTurn: 0.17,
  /** Past this the far edge is too squashed to see a pencil tip. */
  maxTilt: 55,
  maxLean: 10,
  /**
   * A tall sheet taken for a wide one is off by 1.67 (Letter) or 2 (A4), so both are refused. Letter and A4 differ
   * by only 9%, less than careful finger placement can promise: the caregiver confirms the size.
   */
  maxStretch: 1.2,
} as const

/** The first thing wrong with these corners for this sheet, or null for a fit to show. */
export function fitProblem(corners: Corners, optics: Optics, size: PaperSize, orientation: PageOrientation): FitProblem | null {
  const clipped = corners.findIndex((corner) => !insideFrame(corner))
  if (clipped >= 0) return { reason: 'clipped', corner: clipped }

  const points = corners.map((corner) => centred(corner, optics.aspect))
  const turns = points.map((corner, index) => {
    const before = points[(index + 3) % 4]
    const after = points[(index + 1) % 4]
    const inward = { x: corner.x - before.x, y: corner.y - before.y }
    const outward = { x: after.x - corner.x, y: after.y - corner.y }
    const size = Math.hypot(inward.x, inward.y) * Math.hypot(outward.x, outward.y)
    return size > 1e-9 ? (inward.x * outward.y - inward.y * outward.x) / size : 0
  })
  // Two corners on one spot have no turn of their own: the later one was put in the wrong place.
  const doubled = points.findIndex((point, index) => points.slice(0, index).some(({ x, y }) => Math.hypot(point.x - x, point.y - y) < fitLimits.minGap))
  if (doubled >= 0) return { reason: 'dented', corner: doubled }
  // Two turns each way is a bow tie; one odd turn is a corner pushed into the sheet.
  const clockwise = turns.filter((turn) => turn > 0).length
  if (clockwise === 2) return { reason: 'crossed' }
  const direction = clockwise > 2 ? 1 : -1
  const flattest = turns.reduce((worst, turn, index) => (turn * direction < turns[worst] * direction ? index : worst), 0)
  if (turns[flattest] * direction < fitLimits.minTurn) return { reason: 'dented', corner: flattest }
  if (direction < 0) return { reason: 'backwards' }

  const area = Math.abs(corners.reduce((sum, corner, index) => {
    const next = corners[(index + 1) % 4]
    return sum + corner.x * next.y - next.x * corner.y
  }, 0)) / 2
  if (area < fitLimits.minArea) return { reason: 'small' }

  const shape = sheetShape(corners, optics, pageSize(size, orientation))
  if (!shape) return { reason: 'wrongShape' }
  const { maxStretch, maxLean, maxTilt } = fitLimits
  if (shape.stretch > maxStretch || shape.stretch < 1 / maxStretch || shape.lean > maxLean) return { reason: 'wrongShape' }
  if (shape.tilt > maxTilt) return { reason: 'steep' }
  return null
}

/** A sheet that passes as Letter or A4, in a tall picture and a wide one. Not derived from the draft's size, which can change halfway. */
const spareSheet: Corners = [{ x: 0.25, y: 0.25 }, { x: 0.75, y: 0.25 }, { x: 0.75, y: 0.75 }, { x: 0.25, y: 0.75 }]

/**
 * Where "Put corner N in the picture" puts the next corner for someone who can't point at it. The numbers may start
 * at any corner of the spare sheet: the page can have been turned before Undo.
 */
export function spareCorner(placed: readonly Point[]): Point {
  const away = ({ x, y }: Point) => (placed[0] ? Math.hypot(x - placed[0].x, y - placed[0].y) : 0)
  const start = spareSheet.reduce((best, corner, index) => (away(corner) < away(spareSheet[best]) ? index : best), 0)
  return spareSheet[(start + placed.length) % 4]
}

// The loupe

export const loupe = { radius: 60, zoom: 3, gap: 44 } as const

/** The loupe's centre: above the finger, or beside it near the top, and always whole inside the view. */
export function loupeCenter(finger: Point, view: Size): Point {
  const { radius, gap } = loupe
  const keep = (value: number, extent: number) => Math.min(Math.max(value, radius), Math.max(radius, extent - radius))
  const above = finger.y - radius - gap
  // A drag can carry the finger past the view's bottom edge: the loupe stays inside it.
  if (above >= radius) return { x: keep(finger.x, view.width), y: keep(above, view.height) }
  const side = finger.x < view.width / 2 ? 1 : -1
  return { x: keep(finger.x + side * (radius + gap), view.width), y: keep(finger.y, view.height) }
}

/** Where a camera picture enlarged by the loupe lies, so `target` is under the loupe's centre. In loupe points. */
export function loupePicture(target: Point, frame: Rect): Rect {
  const { radius, zoom } = loupe
  return {
    x: radius - (target.x - frame.x) * zoom,
    y: radius - (target.y - frame.y) * zoom,
    width: frame.width * zoom,
    height: frame.height * zoom,
  }
}

/** The page check's Near and Far labels (#117): a pill this big, this far from its dot. */
export const foundPill = { width: 46, height: 26, gap: 12 } as const

/**
 * Where a Near or Far pill goes beside its dot: to the right, or to the left when the right would run off the view. It
 * never runs past any edge of the view.
 */
export function foundPillAt(at: Point, view: Size): Point {
  const { width, height, gap } = foundPill
  const right = at.x + gap
  const x = right + width <= view.width ? right : at.x - gap - width
  return { x: Math.min(Math.max(0, x), Math.max(0, view.width - width)), y: Math.min(Math.max(0, at.y - height / 2), Math.max(0, view.height - height)) }
}
