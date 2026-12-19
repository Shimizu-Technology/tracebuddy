/**
 * Pure-TypeScript 3D pinhole camera + planar homography model for TraceBuddy Phase 3 side-view spike.
 *
 * World coordinates (millimeters, right-handed):
 *   - Table plane: z = 0
 *   - Sheet centered at (0, 0, 0):
 *       +x = right (child's right), -x = left (child's left)
 *       +y = away from child (top of sheet), -y = toward child (bottom of sheet)
 *       +z = up from table
 *   - Sheet page coordinates (u, v) in mm:
 *       u in [0, W] left -> right   (X = u - W/2)
 *       v in [0, H] top  -> bottom  (Y = H/2 - v)
 */

export type Vec2 = { x: number; y: number }
export type Vec3 = { x: number; y: number; z: number }
export type Mat3 = [
  number, number, number,
  number, number, number,
  number, number, number,
]

export type CameraSpec = {
  id: string
  label: string
  /** 35mm-equivalent focal length in mm (diagonal FOV basis). */
  equivFocalMm: number
  /** Native 4:3 sensor stream dimensions modeled for live video (landscape orientation). */
  sensorWidthPx: number
  sensorHeightPx: number
  /** Minimum focus distance in mm (approximate published/measured spec). */
  minFocusMm: number
  /** Device screen aspect ratio (long / short) for .resizeAspectFill crop analysis. */
  screenLongOverShort: number
  /** Note on distortion/crop caveats. */
  note: string
}

export type PaperSpec = {
  id: string
  label: string
  widthMm: number
  heightMm: number
}

/**
 * Hardware camera profiles used in the geometry model.
 * Full-frame 35mm diagonal = sqrt(36^2 + 24^2) = 43.2666 mm.
 * On a 4:3 sensor (aspect 4:3, diagonal = 5 units):
 *   long-side half-tan  = (4/5) * (43.2666 / (2 * f_35))
 *   short-side half-tan = (3/5) * (43.2666 / (2 * f_35))
 * Note: real-device AVCaptureDevice.Format.videoFieldOfView & cameraIntrinsics
 * must verify exact active-format focal lengths during hardware bench checks.
 */
export const CAMERAS: Record<string, CameraSpec> = {
  iphone15pm_wide: {
    id: 'iphone15pm_wide',
    label: 'iPhone 15 Pro Max Wide (24mm eq)',
    equivFocalMm: 24,
    sensorWidthPx: 1920,
    sensorHeightPx: 1440,
    minFocusMm: 200,
    screenLongOverShort: 2796 / 1290, // 2.167 (19.5:9)
    note: '4:3 1920x1440 video stream; 16:9 1080p keeps width=1920 and crops height to 1080; .resizeAspectFill on 19.5:9 crops 38.5% of the narrow axis.',
  },
  iphone15pm_ultrawide: {
    id: 'iphone15pm_ultrawide',
    label: 'iPhone 15 Pro Max Ultra-Wide (13mm eq / 120°)',
    equivFocalMm: 12.5, // Apple markets 120° DFOV (~12.5mm equiv; 13mm nominal is 117.5°)
    sensorWidthPx: 1920,
    sensorHeightPx: 1440,
    minFocusMm: 20, // Macro capable down to ~2 cm
    screenLongOverShort: 2796 / 1290,
    note: '120° diagonal FOV nominal; rectilinear distortion correction in AVFoundation trims effective FOV slightly (~115–118° DFOV).',
  },
  ipad_wide: {
    id: 'ipad_wide',
    label: 'Typical iPad 12MP Wide (~29mm eq)',
    equivFocalMm: 29,
    sensorWidthPx: 1920,
    sensorHeightPx: 1440,
    minFocusMm: 150,
    screenLongOverShort: 2388 / 1668, // ~1.432 (iPad Air / Pro 11")
    note: 'Representative of iPad Air, iPad 10th gen, and M4 iPad Pro single 12MP Wide rear camera (~29–30mm equiv, ~73° DFOV).',
  },
}

export const PAPERS: Record<string, PaperSpec> = {
  letter_portrait: { id: 'letter_portrait', label: 'US Letter Portrait', widthMm: 215.9, heightMm: 279.4 },
  letter_landscape: { id: 'letter_landscape', label: 'US Letter Landscape', widthMm: 279.4, heightMm: 215.9 },
  a4_portrait: { id: 'a4_portrait', label: 'A4 Portrait', widthMm: 210.0, heightMm: 297.0 },
  a4_landscape: { id: 'a4_landscape', label: 'A4 Landscape', widthMm: 297.0, heightMm: 210.0 },
}

export type CameraOrientationMode = 'landscape' | 'portrait'

export type PlacementInput = {
  camera: CameraSpec
  paper: PaperSpec
  /** Camera height above table (mm). */
  heightMm: number
  /** Horizontal radial distance from sheet center (mm). */
  offsetMm: number
  /**
   * Azimuth of camera position around the sheet in degrees:
   *   180° = pure left (-x, 0) — opposite right-handed child
   *   225° = near-left (-x, -y) — between child and left edge
   *   270° = near-center (0, -y) — between child and paper
   *   135° = far-left (-x, +y) — top-left behind sheet
   *     0° = pure right (+x, 0) — opposite left-handed child
   */
  azimuthDeg: number
  /**
   * If set, forces camera optical-axis tilt from straight-down vertical (degrees, 0=overhead, 90=horizontal)
   * pointing along the radial direction toward the sheet. If omitted, camera aims directly at sheet center (0,0,0).
   */
  forcedTiltDeg?: number
  /** Device physical orientation (whether the long sensor axis runs horizontally or vertically in the image). */
  deviceOrientation: CameraOrientationMode
  /** Child eye position in world mm (default: seated at front of table, 30 cm back from center, 42 cm above table). */
  eyePosMm?: Vec3
  /** Handedness of the child for occlusion ray-casting. */
  handedness?: 'right' | 'left'
}

export type CameraModel = {
  pos: Vec3
  /** Camera basis vectors in world coordinates: right (+u), down (+v), forward (+z_c optical axis). */
  right: Vec3
  down: Vec3
  forward: Vec3
  fx: number
  fy: number
  cx: number
  cy: number
  imgWidth: number
  imgHeight: number
  hfovDeg: number
  vfovDeg: number
  tiltFromVerticalDeg: number
}

// --- Vector helpers ---

export function sub3(a: Vec3, b: Vec3): Vec3 { return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z } }
export function add3(a: Vec3, b: Vec3): Vec3 { return { x: a.x + b.x, y: a.y + b.y, z: a.z + b.z } }
export function scale3(a: Vec3, s: number): Vec3 { return { x: a.x * s, y: a.y * s, z: a.z * s } }
export function dot3(a: Vec3, b: Vec3): number { return a.x * b.x + a.y * b.y + a.z * b.z }
export function cross3(a: Vec3, b: Vec3): Vec3 {
  return {
    x: a.y * b.z - a.z * b.y,
    y: a.z * b.x - a.x * b.z,
    z: a.x * b.y - a.y * b.x,
  }
}
export function norm3(a: Vec3): number { return Math.hypot(a.x, a.y, a.z) }
export function unit3(a: Vec3): Vec3 {
  const n = norm3(a)
  return n > 1e-12 ? scale3(a, 1 / n) : { x: 0, y: 0, z: 0 }
}

/** Build pinhole camera intrinsics & extrinsics for a placement. */
export function buildCamera(input: PlacementInput): CameraModel {
  const { camera, heightMm, offsetMm, azimuthDeg, forcedTiltDeg, deviceOrientation } = input
  const azRad = (azimuthDeg * Math.PI) / 180
  const pos: Vec3 = {
    x: offsetMm * Math.cos(azRad),
    y: offsetMm * Math.sin(azRad),
    z: heightMm,
  }

  let forward: Vec3
  if (forcedTiltDeg !== undefined) {
    const tiltRad = (forcedTiltDeg * Math.PI) / 180
    // Horizontal aim points inward from camera toward origin (-cos az, -sin az)
    forward = unit3({
      x: -Math.cos(azRad) * Math.sin(tiltRad),
      y: -Math.sin(azRad) * Math.sin(tiltRad),
      z: -Math.cos(tiltRad),
    })
  } else {
    forward = unit3(sub3({ x: 0, y: 0, z: 0 }, pos))
  }

  // Natural stand orientation: camera "up" is as close as possible to world +z
  // (or +y when looking straight down overhead).
  const worldUp: Vec3 = Math.abs(forward.z) > 0.999 ? { x: 0, y: 1, z: 0 } : { x: 0, y: 0, z: 1 }
  const right = unit3(cross3(forward, worldUp))
  const down = unit3(cross3(forward, right))

  // Compute focal length in pixels from 35mm-equivalent focal length on 4:3 sensor
  const diag35 = Math.hypot(36, 24) // 43.266615 mm
  const imgWidth = deviceOrientation === 'landscape' ? camera.sensorWidthPx : camera.sensorHeightPx
  const imgHeight = deviceOrientation === 'landscape' ? camera.sensorHeightPx : camera.sensorWidthPx
  const diagPx = Math.hypot(imgWidth, imgHeight)
  const fPx = (diagPx * camera.equivFocalMm) / diag35

  const hfovDeg = (2 * Math.atan(imgWidth / (2 * fPx)) * 180) / Math.PI
  const vfovDeg = (2 * Math.atan(imgHeight / (2 * fPx)) * 180) / Math.PI
  const tiltFromVerticalDeg = (Math.acos(Math.min(1, Math.max(-1, -forward.z))) * 180) / Math.PI

  return {
    pos,
    right,
    down,
    forward,
    fx: fPx,
    fy: fPx,
    cx: imgWidth / 2,
    cy: imgHeight / 2,
    imgWidth,
    imgHeight,
    hfovDeg,
    vfovDeg,
    tiltFromVerticalDeg,
  }
}

export function projectPoint(cam: CameraModel, worldPt: Vec3): { px: Vec2; depthMm: number; behind: boolean } {
  const rel = sub3(worldPt, cam.pos)
  const xCam = dot3(rel, cam.right)
  const yCam = dot3(rel, cam.down)
  const zCam = dot3(rel, cam.forward)
  if (zCam <= 1e-3) {
    return { px: { x: Number.NaN, y: Number.NaN }, depthMm: zCam, behind: true }
  }
  return {
    px: { x: cam.cx + (cam.fx * xCam) / zCam, y: cam.cy + (cam.fy * yCam) / zCam },
    depthMm: zCam,
    behind: false,
  }
}

export function pageToWorld(paper: PaperSpec, uMm: number, vMm: number): Vec3 {
  return { x: uMm - paper.widthMm / 2, y: paper.heightMm / 2 - vMm, z: 0 }
}

/** 4 ordered sheet corners in page mm: TL, TR, BR, BL. */
export function pageCornersMm(paper: PaperSpec): [Vec2, Vec2, Vec2, Vec2] {
  return [
    { x: 0, y: 0 },
    { x: paper.widthMm, y: 0 },
    { x: paper.widthMm, y: paper.heightMm },
    { x: 0, y: paper.heightMm },
  ]
}

// --- Planar 3x3 Homography (DLT via Gaussian elimination with partial pivoting) ---

function solveLinear8(A: number[][], b: number[]): number[] | null {
  const n = 8
  const M = A.map((row, i) => [...row, b[i]])
  for (let col = 0; col < n; col++) {
    let pivotRow = col
    let maxVal = Math.abs(M[col][col])
    for (let r = col + 1; r < n; r++) {
      const v = Math.abs(M[r][col])
      if (v > maxVal) {
        maxVal = v
        pivotRow = r
      }
    }
    if (maxVal < 1e-12) return null
    if (pivotRow !== col) {
      const tmp = M[col]
      M[col] = M[pivotRow]
      M[pivotRow] = tmp
    }
    const pivot = M[col][col]
    for (let j = col; j <= n; j++) M[col][j] /= pivot
    for (let r = 0; r < n; r++) {
      if (r === col) continue
      const factor = M[r][col]
      for (let j = col; j <= n; j++) M[r][j] -= factor * M[col][j]
    }
  }
  return M.map((row) => row[n])
}

/** Compute 3x3 homography H mapping src[i] -> dst[i] (normalized so H[8] = 1). */
export function solveHomography(src: [Vec2, Vec2, Vec2, Vec2], dst: [Vec2, Vec2, Vec2, Vec2]): Mat3 | null {
  const A: number[][] = []
  const b: number[] = []
  for (let i = 0; i < 4; i++) {
    const { x, y } = src[i]
    const { x: u, y: v } = dst[i]
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y])
    b.push(u)
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y])
    b.push(v)
  }
  const h = solveLinear8(A, b)
  if (!h) return null
  return [h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7], 1]
}

export function applyHomography(H: Mat3, p: Vec2): Vec2 {
  const w = H[6] * p.x + H[7] * p.y + H[8]
  return {
    x: (H[0] * p.x + H[1] * p.y + H[2]) / w,
    y: (H[3] * p.x + H[4] * p.y + H[5]) / w,
  }
}

export function invertMat3(m: Mat3): Mat3 | null {
  const [a, b, c, d, e, f, g, h, i] = m
  const c00 = e * i - f * h
  const c01 = -(d * i - f * g)
  const c02 = d * h - e * g
  const c10 = -(b * i - c * h)
  const c11 = a * i - c * g
  const c12 = -(a * h - b * g)
  const c20 = b * f - c * e
  const c21 = -(a * f - c * d)
  const c22 = a * e - b * d
  const det = a * c00 + b * c01 + c * c02
  if (Math.abs(det) < 1e-15) return null
  const inv: Mat3 = [
    c00 / det, c10 / det, c20 / det,
    c01 / det, c11 / det, c21 / det,
    c02 / det, c12 / det, c22 / det,
  ]
  const s = Math.abs(inv[8]) > 1e-12 ? inv[8] : 1
  return inv.map((v) => v / s) as Mat3
}

/** Local Jacobian of H (page mm -> image px) at page point (u, v): returns singular values (max, min px/mm). */
export function localPixelDensity(H: Mat3, p: Vec2): { maxPxPerMm: number; minPxPerMm: number; areaPxPerMm2: number } {
  const eps = 0.05 // 0.05 mm finite difference
  const p0 = applyHomography(H, p)
  const pu = applyHomography(H, { x: p.x + eps, y: p.y })
  const pv = applyHomography(H, { x: p.x, y: p.y + eps })
  const j00 = (pu.x - p0.x) / eps
  const j10 = (pu.y - p0.y) / eps
  const j01 = (pv.x - p0.x) / eps
  const j11 = (pv.y - p0.y) / eps

  // Singular values of 2x2 matrix J = [[j00, j01], [j10, j11]]
  // Eigenvalues of J^T J
  const a = j00 * j00 + j10 * j10
  const b = j00 * j01 + j10 * j11
  const d = j01 * j01 + j11 * j11
  const trace = a + d
  const disc = Math.sqrt(Math.max(0, (a - d) * (a - d) + 4 * b * b))
  const sMax = Math.sqrt(Math.max(0, (trace + disc) / 2))
  const sMin = Math.sqrt(Math.max(0, (trace - disc) / 2))
  const area = Math.abs(j00 * j11 - j01 * j10)
  return { maxPxPerMm: sMax, minPxPerMm: sMin, areaPxPerMm2: area }
}

/** Validate a 4-corner quad in normalized or pixel image coordinates (reject crossing, clipped, nonconvex, degenerate). */
export function validateQuad(corners: [Vec2, Vec2, Vec2, Vec2], imgWidth: number, imgHeight: number, marginPx = 8) {
  const clipped = corners.some(
    (c) => !Number.isFinite(c.x) || !Number.isFinite(c.y) ||
      c.x < marginPx || c.x > imgWidth - marginPx ||
      c.y < marginPx || c.y > imgHeight - marginPx,
  )
  // Check convexity via consistent cross-product sign around the loop
  const crosses: number[] = []
  for (let i = 0; i < 4; i++) {
    const a = corners[i]
    const b = corners[(i + 1) % 4]
    const c = corners[(i + 2) % 4]
    crosses.push((b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x))
  }
  const allPos = crosses.every((v) => v > 1)
  const allNeg = crosses.every((v) => v < -1)
  const convex = allPos || allNeg

  // Signed shoelace area
  let area2 = 0
  for (let i = 0; i < 4; i++) {
    const a = corners[i]
    const b = corners[(i + 1) % 4]
    area2 += a.x * b.y - b.x * a.y
  }
  const areaPx2 = Math.abs(area2) / 2
  const frameArea = imgWidth * imgHeight
  const areaFraction = areaPx2 / frameArea

  const edgeLengths = [0, 1, 2, 3].map((i) => {
    const a = corners[i]
    const b = corners[(i + 1) % 4]
    return Math.hypot(b.x - a.x, b.y - a.y)
  })
  const minEdgePx = Math.min(...edgeLengths)
  const maxEdgePx = Math.max(...edgeLengths)
  const edgeRatio = maxEdgePx / Math.max(1e-6, minEdgePx)

  return {
    valid: !clipped && convex && areaFraction >= 0.05 && minEdgePx >= 60 && edgeRatio <= 4.5,
    clipped,
    convex,
    areaFraction,
    minEdgePx,
    maxEdgePx,
    edgeRatio,
  }
}

/**
 * Simple 3D geometric hand + forearm occlusion check for a child holding a pencil at a sheet point.
 *
 * Models a child's drawing hand (ages ~5–8) gripping a pencil at tip T = (tx, ty, 0):
 *  - Pencil shaft rises from T toward the dominant-side wrist at ~50° pitch (length ~130 mm).
 *  - Hand/knuckles sphere: radius 32 mm centered ~42 mm back-and-side from tip, 36 mm above paper.
 *  - Forearm cylinder/capsules: radius 26 mm extending from wrist (95 mm from tip, 40 mm high)
 *    back toward the child's dominant shoulder (s * 140 mm lateral, -260 mm toward child, 70 mm high).
 * Tests if the camera-to-tip line of sight intersects the hand sphere or forearm capsules
 * (ignoring the last 12 mm right at the pencil tip where fingers sit behind the tip).
 */
function raySegmentMinDist(rayOrigin: Vec3, rayDir: Vec3, segA: Vec3, segB: Vec3, maxT: number): number {
  // Sample along segment (20 steps) — fast and exact enough for geometric occlusion check
  let best = Number.POSITIVE_INFINITY
  for (let i = 0; i <= 20; i++) {
    const alpha = i / 20
    const p: Vec3 = {
      x: segA.x + (segB.x - segA.x) * alpha,
      y: segA.y + (segB.y - segA.y) * alpha,
      z: segA.z + (segB.z - segA.z) * alpha,
    }
    const ap = sub3(p, rayOrigin)
    const t = Math.max(0, Math.min(maxT, dot3(ap, rayDir)))
    const closest = add3(rayOrigin, scale3(rayDir, t))
    const d = norm3(sub3(p, closest))
    if (d < best) best = d
  }
  return best
}

export function isTipOccludedByHand(camPos: Vec3, tipWorld: Vec3, handedness: 'right' | 'left'): boolean {
  const s = handedness === 'right' ? 1 : -1
  // Direction from pencil tip toward wrist/hand bulk (side + slightly toward child + up)
  const handCenter: Vec3 = {
    x: tipWorld.x + s * 42,
    y: tipWorld.y - 26,
    z: 36,
  }
  const wrist: Vec3 = {
    x: tipWorld.x + s * 88,
    y: tipWorld.y - 62,
    z: 42,
  }
  const elbow: Vec3 = {
    x: tipWorld.x + s * 175,
    y: tipWorld.y - 230,
    z: 75,
  }
  const rayVec = sub3(tipWorld, camPos)
  const rayLen = norm3(rayVec)
  if (rayLen < 1) return false
  const rayDir = scale3(rayVec, 1 / rayLen)
  const maxT = Math.max(0, rayLen - 10) // allow 10 mm clearance right at the graphite tip

  // Check hand sphere (radius 30 mm)
  const handDist = raySegmentMinDist(camPos, rayDir, handCenter, handCenter, maxT)
  if (handDist < 30) return true

  // Check wrist-to-elbow forearm capsule (radius 26 mm)
  const armDist = raySegmentMinDist(camPos, rayDir, wrist, elbow, maxT)
  if (armDist < 26) return true

  return false
}

export type EvaluationResult = {
  cameraId: string
  paperId: string
  deviceOrientation: CameraOrientationMode
  heightCm: number
  offsetCm: number
  azimuthDeg: number
  tiltFromVerticalDeg: number
  /** Whether all 4 corners fit in full 4:3 frame, 16:9 crop, and device aspect-fill crop. */
  fits4x3: boolean
  fits16x9: boolean
  fitsAspectFill: boolean
  quadValid4x3: boolean
  /** Near and far sheet edge lengths (in camera pixels) — specifically the two edges running roughly perpendicular to the camera-to-sheet radial axis. */
  nearEdgePx: number
  farEdgePx: number
  /** Near / Far foreshortening ratio (> 1). */
  foreshorteningRatio: number
  /** Minimum & maximum pixel density (px/mm) at near edge, center, and far edge. */
  nearDensity: { maxPxPerMm: number; minPxPerMm: number }
  centerDensity: { maxPxPerMm: number; minPxPerMm: number }
  farDensity: { maxPxPerMm: number; minPxPerMm: number }
  /** Apparent minimum pixel width of a 1.0 mm pencil tip at the far edge (along the compressed depth axis). */
  pencilTip1mmFarPx: number
  /** Apparent minimum pixel width of a 0.5 mm fine tip at the far edge. */
  pencilTip05mmFarPx: number
  /** Closest camera-to-sheet distance in mm (true point-to-rectangle distance, not just corners), and whether it violates lens minimum focus distance. */
  minSheetDistMm: number
  belowMinFocus: boolean
  /** Angle (deg) between the rear-camera screen normal (-forward) and the vector to the child's eyes. > 70° is very grazing; > 90° means looking at the back of the phone! */
  screenViewingAngleDeg: number
  /** Fraction of 9-point sheet grid where the pencil tip is occluded by the child's drawing hand. */
  occludedPointsRightHand: number
  occludedPointsLeftHand: number
  /** Worst-case sheet registration error (mm) across 9 grid points when each corner has a 2-pixel tap error. */
  cornerTap2pxErrorMm: number
  /** Projected 4 corners in full 4:3 image pixels [TL, TR, BR, BL]. */
  cornersPx: [Vec2, Vec2, Vec2, Vec2]
  /** Homography from page mm -> image px. */
  H: Mat3 | null
}

/** Evaluate a single camera/paper/stand configuration. */
export function evaluatePlacement(input: PlacementInput): EvaluationResult {
  const cam = buildCamera(input)
  const pageCorners = pageCornersMm(input.paper)
  const projected = pageCorners.map((p) => projectPoint(cam, pageToWorld(input.paper, p.x, p.y)))
  const cornersPx = projected.map((r) => r.px) as [Vec2, Vec2, Vec2, Vec2]
  const anyBehind = projected.some((r) => r.behind)

  // Check framing in 4:3, 16:9, and device .resizeAspectFill
  const margin = 4
  const inBox = (x0: number, x1: number, y0: number, y1: number) =>
    !anyBehind && cornersPx.every((c) => c.x >= x0 + margin && c.x <= x1 - margin && c.y >= y0 + margin && c.y <= y1 - margin)

  const fits4x3 = inBox(0, cam.imgWidth, 0, cam.imgHeight)

  // 16:9 crop centered inside 4:3
  let crop16x9: [number, number, number, number]
  if (cam.imgWidth >= cam.imgHeight) {
    const h16 = (cam.imgWidth * 9) / 16
    const dy = (cam.imgHeight - h16) / 2
    crop16x9 = [0, cam.imgWidth, dy, cam.imgHeight - dy]
  } else {
    const w16 = (cam.imgHeight * 9) / 16
    const dx = (cam.imgWidth - w16) / 2
    crop16x9 = [dx, cam.imgWidth - dx, 0, cam.imgHeight]
  }
  const fits16x9 = inBox(...crop16x9)

  // Device .resizeAspectFill crop centered inside 4:3
  const sRatio = input.camera.screenLongOverShort
  let cropFill: [number, number, number, number]
  if (cam.imgWidth >= cam.imgHeight) {
    const hFill = cam.imgWidth / sRatio
    const dy = Math.max(0, (cam.imgHeight - hFill) / 2)
    cropFill = [0, cam.imgWidth, dy, cam.imgHeight - dy]
  } else {
    const wFill = cam.imgHeight / sRatio
    const dx = Math.max(0, (cam.imgWidth - wFill) / 2)
    cropFill = [dx, cam.imgWidth - dx, 0, cam.imgHeight]
  }
  const fitsAspectFill = inBox(...cropFill)

  const qVal = anyBehind
    ? { valid: false }
    : validateQuad(cornersPx, cam.imgWidth, cam.imgHeight, 8)

  const H = anyBehind ? null : solveHomography(pageCorners, cornersPx)

  // Compute near vs far edge lengths: compare the pair of opposite edges that differ most in depth
  // (left vs right edges for side placement; top vs bottom edges for top/front placement).
  const dist2 = (a: Vec2, b: Vec2) => Math.hypot(a.x - b.x, a.y - b.y)
  const topLen = dist2(cornersPx[0], cornersPx[1])
  const rightLen = dist2(cornersPx[1], cornersPx[2])
  const bottomLen = dist2(cornersPx[2], cornersPx[3])
  const leftLen = dist2(cornersPx[3], cornersPx[0])

  const depthLR = Math.abs(
    (projected[3].depthMm + projected[0].depthMm) / 2 - (projected[1].depthMm + projected[2].depthMm) / 2,
  )
  const depthTB = Math.abs(
    (projected[0].depthMm + projected[1].depthMm) / 2 - (projected[2].depthMm + projected[3].depthMm) / 2,
  )

  let nearEdgePx: number
  let farEdgePx: number
  let nearMidPage: Vec2
  let farMidPage: Vec2
  const W = input.paper.widthMm
  const Ht = input.paper.heightMm

  if (depthLR >= depthTB) {
    const leftDepth = (projected[0].depthMm + projected[3].depthMm) / 2
    const rightDepth = (projected[1].depthMm + projected[2].depthMm) / 2
    if (leftDepth <= rightDepth) {
      nearEdgePx = leftLen
      farEdgePx = rightLen
      nearMidPage = { x: 0, y: Ht / 2 }
      farMidPage = { x: W, y: Ht / 2 }
    } else {
      nearEdgePx = rightLen
      farEdgePx = leftLen
      nearMidPage = { x: W, y: Ht / 2 }
      farMidPage = { x: 0, y: Ht / 2 }
    }
  } else {
    const topDepth = (projected[0].depthMm + projected[1].depthMm) / 2
    const botDepth = (projected[2].depthMm + projected[3].depthMm) / 2
    if (topDepth <= botDepth) {
      nearEdgePx = topLen
      farEdgePx = bottomLen
      nearMidPage = { x: W / 2, y: 0 }
      farMidPage = { x: W / 2, y: Ht }
    } else {
      nearEdgePx = bottomLen
      farEdgePx = topLen
      nearMidPage = { x: W / 2, y: Ht }
      farMidPage = { x: W / 2, y: 0 }
    }
  }

  const zeroDens = { maxPxPerMm: 0, minPxPerMm: 0 }
  const nearDensity = H ? localPixelDensity(H, nearMidPage) : zeroDens
  const centerDensity = H ? localPixelDensity(H, { x: W / 2, y: Ht / 2 }) : zeroDens
  const farDensity = H ? localPixelDensity(H, farMidPage) : zeroDens

  // True minimum distance from camera to the sheet rectangle [-W/2, W/2] x [-Ht/2, Ht/2] at z=0
  const clampedX = Math.max(-W / 2, Math.min(W / 2, cam.pos.x))
  const clampedY = Math.max(-Ht / 2, Math.min(Ht / 2, cam.pos.y))
  const minSheetDistMm = norm3(sub3({ x: clampedX, y: clampedY, z: 0 }, cam.pos))

  // Screen viewing angle from child's eyes
  const eye = input.eyePosMm ?? { x: 0, y: -300, z: 420 }
  const screenNormal = scale3(cam.forward, -1) // rear camera faces opposite the display
  const toEye = unit3(sub3(eye, cam.pos))
  const screenViewingAngleDeg = (Math.acos(Math.min(1, Math.max(-1, dot3(screenNormal, toEye)))) * 180) / Math.PI

  // 9-point grid occlusion check (20%, 50%, 80% of page width & height)
  const gridPts: Vec2[] = []
  for (const fx of [0.2, 0.5, 0.8]) {
    for (const fy of [0.2, 0.5, 0.8]) {
      gridPts.push({ x: W * fx, y: Ht * fy })
    }
  }
  let occR = 0
  let occL = 0
  for (const gp of gridPts) {
    const wpt = pageToWorld(input.paper, gp.x, gp.y)
    if (isTipOccludedByHand(cam.pos, wpt, 'right')) occR++
    if (isTipOccludedByHand(cam.pos, wpt, 'left')) occL++
  }

  // Sensitivity: perturb each corner by 2 px in worst direction and measure max error on 9 grid points (in mm)
  let cornerTap2pxErrorMm = Number.NaN
  if (H) {
    const Hinv = invertMat3(H)
    if (Hinv) {
      let worstMm = 0
      const dirs: Vec2[] = [
        { x: 2, y: 0 }, { x: -2, y: 0 }, { x: 0, y: 2 }, { x: 0, y: -2 },
      ]
      for (let ci = 0; ci < 4; ci++) {
        for (const d of dirs) {
          const perturbed = cornersPx.map((c, idx) => (idx === ci ? { x: c.x + d.x, y: c.y + d.y } : c)) as [Vec2, Vec2, Vec2, Vec2]
          const Hp = solveHomography(pageCorners, perturbed)
          if (!Hp) continue
          for (const gp of gridPts) {
            const imgP = applyHomography(Hp, gp)
            const mappedBack = applyHomography(Hinv, imgP)
            const err = Math.hypot(mappedBack.x - gp.x, mappedBack.y - gp.y)
            if (err > worstMm) worstMm = err
          }
        }
      }
      cornerTap2pxErrorMm = worstMm
    }
  }

  return {
    cameraId: input.camera.id,
    paperId: input.paper.id,
    deviceOrientation: input.deviceOrientation,
    heightCm: input.heightMm / 10,
    offsetCm: input.offsetMm / 10,
    azimuthDeg: input.azimuthDeg,
    tiltFromVerticalDeg: cam.tiltFromVerticalDeg,
    fits4x3,
    fits16x9,
    fitsAspectFill,
    quadValid4x3: qVal.valid,
    nearEdgePx,
    farEdgePx,
    foreshorteningRatio: farEdgePx > 0 ? nearEdgePx / farEdgePx : Number.NaN,
    nearDensity: { maxPxPerMm: nearDensity.maxPxPerMm, minPxPerMm: nearDensity.minPxPerMm },
    centerDensity: { maxPxPerMm: centerDensity.maxPxPerMm, minPxPerMm: centerDensity.minPxPerMm },
    farDensity: { maxPxPerMm: farDensity.maxPxPerMm, minPxPerMm: farDensity.minPxPerMm },
    pencilTip1mmFarPx: farDensity.minPxPerMm * 1.0,
    pencilTip05mmFarPx: farDensity.minPxPerMm * 0.5,
    minSheetDistMm,
    belowMinFocus: minSheetDistMm < input.camera.minFocusMm,
    screenViewingAngleDeg,
    occludedPointsRightHand: occR,
    occludedPointsLeftHand: occL,
    cornerTap2pxErrorMm,
    cornersPx,
    H,
  }
}
