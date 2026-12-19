/**
 * Synthetic frame renderer for TraceBuddy Phase 3 geometry spike.
 *
 * Generates side-by-side PNG visuals comparing:
 *   Left  (Option A): Angled live camera view with 4-corner homography-warped Fish guide
 *   Right (Option B): Rectified upright-page view (camera image warped by H^-1) with flat Fish guide
 *
 * Synthetic frames are evidence for geometry and pixel-density visualization only;
 * real-device testing decides comfort, hand occlusion, and usability.
 */
import {
  applyHomography,
  buildCamera,
  evaluatePlacement,
  invertMat3,
  type Mat3,
  type PaperSpec,
  type PlacementInput,
  type Vec2,
} from './homography.ts'

export type Canvas = {
  width: number
  height: number
  data: Uint8Array
}

export function createCanvas(width: number, height: number, r = 30, g = 34, b = 42): Canvas {
  const data = new Uint8Array(width * height * 4)
  for (let i = 0; i < width * height; i++) {
    data[i * 4] = r
    data[i * 4 + 1] = g
    data[i * 4 + 2] = b
    data[i * 4 + 3] = 255
  }
  return { width, height, data }
}

function blendPixel(c: Canvas, x: number, y: number, r: number, g: number, b: number, a: number) {
  if (x < 0 || y < 0 || x >= c.width || y >= c.height || a <= 0) return
  const idx = (y * c.width + x) * 4
  const inv = 1 - a
  c.data[idx] = Math.round(c.data[idx] * inv + r * a)
  c.data[idx + 1] = Math.round(c.data[idx + 1] * inv + g * a)
  c.data[idx + 2] = Math.round(c.data[idx + 2] * inv + b * a)
}

function drawDisk(c: Canvas, cx: number, cy: number, radius: number, r: number, g: number, b: number, a = 1) {
  const x0 = Math.max(0, Math.floor(cx - radius - 1))
  const x1 = Math.min(c.width - 1, Math.ceil(cx + radius + 1))
  const y0 = Math.max(0, Math.floor(cy - radius - 1))
  const y1 = Math.min(c.height - 1, Math.ceil(cy + radius + 1))
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const d = Math.hypot(x - cx, y - cy)
      if (d <= radius + 0.5) {
        const edge = Math.min(1, Math.max(0, radius + 0.5 - d))
        blendPixel(c, x, y, r, g, b, a * edge)
      }
    }
  }
}

function drawSegment(c: Canvas, p0: Vec2, p1: Vec2, widthPx: number, r: number, g: number, b: number, a = 1) {
  const dist = Math.hypot(p1.x - p0.x, p1.y - p0.y)
  const steps = Math.max(1, Math.ceil(dist * 1.5))
  const rad = Math.max(0.6, widthPx / 2)
  for (let i = 0; i <= steps; i++) {
    const t = i / steps
    drawDisk(c, p0.x + (p1.x - p0.x) * t, p0.y + (p1.y - p0.y) * t, rad, r, g, b, a)
  }
}

function sampleBilinear(c: Canvas, x: number, y: number): [number, number, number] {
  const x0 = Math.floor(x)
  const y0 = Math.floor(y)
  const fx = x - x0
  const fy = y - y0
  const get = (px: number, py: number, ch: number) => {
    const cx = Math.max(0, Math.min(c.width - 1, px))
    const cy = Math.max(0, Math.min(c.height - 1, py))
    return c.data[(cy * c.width + cx) * 4 + ch]
  }
  const out: [number, number, number] = [0, 0, 0]
  for (let ch = 0; ch < 3; ch++) {
    const top = get(x0, y0, ch) * (1 - fx) + get(x0 + 1, y0, ch) * fx
    const bot = get(x0, y0 + 1, ch) * (1 - fx) + get(x0 + 1, y0 + 1, ch) * fx
    out[ch] = Math.round(top * (1 - fy) + bot * fy)
  }
  return out
}

/**
 * Evaluate the synthetic physical paper texture at (uMm, vMm) in page coordinates:
 *  - Warm white paper with subtle 20 mm calibration grid
 *  - Corner target crosshairs (10 mm inset)
 *  - Three 1.0 mm dark graphite strokes + tip dots at near/left, center, and far/right
 *    so pencil legibility is visible in both angled and rectified views.
 */
function samplePaperPhysical(paper: PaperSpec, uMm: number, vMm: number): [number, number, number] {
  const W = paper.widthMm
  const H = paper.heightMm

  // Paper border shading
  if (uMm < 1.2 || uMm > W - 1.2 || vMm < 1.2 || vMm > H - 1.2) {
    return [195, 190, 182]
  }

  let r = 247
  let g = 244
  let b = 237

  // Subtle 20 mm calibration grid
  const gx = Math.min(uMm % 20, 20 - (uMm % 20))
  const gy = Math.min(vMm % 20, 20 - (vMm % 20))
  if (gx < 0.35 || gy < 0.35) {
    r = 216
    g = 222
    b = 230
  }

  // 9-point bench calibration crosses at 20%, 50%, 80%
  for (const fx of [0.2, 0.5, 0.8]) {
    for (const fy of [0.2, 0.5, 0.8]) {
      const dx = Math.abs(uMm - W * fx)
      const dy = Math.abs(vMm - H * fy)
      if ((dx < 0.45 && dy < 4.0) || (dy < 0.45 && dx < 4.0)) {
        r = 140
        g = 150
        b = 165
      }
    }
  }

  // Synthetic 1.0 mm graphite pencil strokes & tips near left (15%), center (50%), right (85%)
  const marks: Array<{ cx: number; cy: number }> = [
    { cx: W * 0.16, cy: H * 0.5 },
    { cx: W * 0.5, cy: H * 0.5 },
    { cx: W * 0.84, cy: H * 0.5 },
  ]
  for (const m of marks) {
    // 1.0 mm wide curved-ish graphite test mark (radius 0.5 mm)
    const dx = uMm - m.cx
    const dy = vMm - m.cy
    // Small 12 mm graphite check-stroke + 1.0 mm tip dot
    if (Math.abs(dy - Math.sin(dx * 0.35) * 2.5) < 0.5 && Math.abs(dx) < 8) {
      return [48, 52, 60]
    }
    if (Math.hypot(dx - 8, dy - Math.sin(8 * 0.35) * 2.5) < 0.7) {
      // Red pencil tip highlight (1.4 mm cone tip)
      return [210, 48, 48]
    }
  }

  return [r, g, b]
}

/** Generate polyline curves for a simple Fish tracing guide in page mm coordinates. */
function fishGuidePolylines(paper: PaperSpec): Vec2[][] {
  const cx = paper.widthMm * 0.5
  const cy = paper.heightMm * 0.5
  const s = Math.min(paper.widthMm, paper.heightMm) * 0.34 // ~73 mm radius scale

  const lines: Vec2[][] = []

  // Body ellipse (facing right)
  const body: Vec2[] = []
  for (let i = 0; i <= 64; i++) {
    const t = (i / 64) * Math.PI * 2
    body.push({ x: cx + Math.cos(t) * s * 0.92 + s * 0.12, y: cy + Math.sin(t) * s * 0.56 })
  }
  lines.push(body)

  // Tail fin (left side)
  lines.push([
    { x: cx - s * 0.72, y: cy - s * 0.12 },
    { x: cx - s * 1.18, y: cy - s * 0.48 },
    { x: cx - s * 1.02, y: cy },
    { x: cx - s * 1.18, y: cy + s * 0.48 },
    { x: cx - s * 0.72, y: cy + s * 0.12 },
  ])

  // Top dorsal fin
  lines.push([
    { x: cx - s * 0.25, y: cy - s * 0.5 },
    { x: cx + s * 0.05, y: cy - s * 0.86 },
    { x: cx + s * 0.4, y: cy - s * 0.52 },
  ])

  // Bottom fin
  lines.push([
    { x: cx - s * 0.1, y: cy + s * 0.54 },
    { x: cx + s * 0.08, y: cy + s * 0.82 },
    { x: cx + s * 0.28, y: cy + s * 0.52 },
  ])

  // Stripes (2 curved bands)
  for (const offset of [-0.18, 0.18]) {
    const stripe: Vec2[] = []
    for (let i = 0; i <= 20; i++) {
      const a = -0.82 + (i / 20) * 1.64
      stripe.push({
        x: cx + offset * s + Math.cos(a * 1.4) * s * 0.08,
        y: cy + a * s * 0.58,
      })
    }
    lines.push(stripe)
  }

  // Eye circle
  const eye: Vec2[] = []
  for (let i = 0; i <= 24; i++) {
    const t = (i / 24) * Math.PI * 2
    eye.push({ x: cx + s * 0.62 + Math.cos(t) * s * 0.1, y: cy - s * 0.12 + Math.sin(t) * s * 0.1 })
  }
  lines.push(eye)

  // Smile arc
  const smile: Vec2[] = []
  for (let i = 0; i <= 14; i++) {
    const t = (i / 14) * Math.PI * 0.7 + 0.15
    smile.push({ x: cx + s * 0.72 + Math.cos(t) * s * 0.16, y: cy + s * 0.12 + Math.sin(t) * s * 0.12 })
  }
  lines.push(smile)

  return lines
}

/**
 * Render a side-by-side comparison PNG (Option A angled live view vs Option B rectified upright view)
 * at camera resolution scaled by `renderScale` (e.g., 1/3 -> 640x480 camera frame, fast and crisp).
 * Note: To faithfully show the REAL camera pixel density in Option B, Option B samples from the
 * full-resolution synthetic camera sensor (simulated at `simScale`, default 0.5 -> 960x720 or 1.0 -> 1920x1440)!
 */
export function renderComparison(input: PlacementInput, simScale = 0.5): Canvas {
  const evalRes = evaluatePlacement(input)
  const cam = buildCamera(input)
  const H = evalRes.H
  if (!H) throw new Error('Invalid camera configuration: sheet behind camera')
  const Hinv = invertMat3(H)
  if (!Hinv) throw new Error('Singular homography')

  // 1. Render synthetic camera buffer (at simScale of full 1920x1440 sensor)
  const camW = Math.round(cam.imgWidth * simScale)
  const camH = Math.round(cam.imgHeight * simScale)
  const rawCam = createCanvas(camW, camH, 126, 98, 72) // warm wood table backdrop

  // Scale H and Hinv into rawCam pixel coordinates
  const scaleH: Mat3 = [
    H[0] * simScale, H[1] * simScale, H[2] * simScale,
    H[3] * simScale, H[4] * simScale, H[5] * simScale,
    H[6], H[7], H[8],
  ]
  const scaleHinv = invertMat3(scaleH)!

  const W = input.paper.widthMm
  const Ht = input.paper.heightMm

  // Fill table + paper by inverse mapping each camera pixel back to table plane (z=0)
  for (let py = 0; py < camH; py++) {
    for (let px = 0; px < camW; px++) {
      const pagePt = applyHomography(scaleHinv, { x: px + 0.5, y: py + 0.5 })
      if (pagePt.x >= 0 && pagePt.x <= W && pagePt.y >= 0 && pagePt.y <= Ht) {
        const [r, g, b] = samplePaperPhysical(input.paper, pagePt.x, pagePt.y)
        const idx = (py * camW + px) * 4
        rawCam.data[idx] = r
        rawCam.data[idx + 1] = g
        rawCam.data[idx + 2] = b
      } else {
        // Subtle wood-grain stripes on desk
        const grain = Math.round(Math.sin(pagePt.y * 0.14) * 5 + Math.cos(pagePt.x * 0.05) * 3)
        const idx = (py * camW + px) * 4
        rawCam.data[idx] = Math.max(0, Math.min(255, 132 + grain))
        rawCam.data[idx + 1] = Math.max(0, Math.min(255, 102 + grain))
        rawCam.data[idx + 2] = Math.max(0, Math.min(255, 76 + grain))
      }
    }
  }

  // 2. Option A: copy rawCam and draw homography-warped Fish guide + corner handles
  const optA: Canvas = { width: camW, height: camH, data: new Uint8Array(rawCam.data) }
  const fish = fishGuidePolylines(input.paper)

  // Draw sheet outline (green if valid, red if clipped)
  const scCorners = evalRes.cornersPx.map((c) => ({ x: c.x * simScale, y: c.y * simScale }))
  for (let i = 0; i < 4; i++) {
    drawSegment(
      optA,
      scCorners[i],
      scCorners[(i + 1) % 4],
      2.0,
      evalRes.fits4x3 ? 28 : 220,
      evalRes.fits4x3 ? 165 : 50,
      evalRes.fits4x3 ? 95 : 50,
      0.85,
    )
    drawDisk(optA, scCorners[i].x, scCorners[i].y, 5, 255, 180, 0, 0.95)
  }

  // Draw warped Fish guide onto Option A
  for (const poly of fish) {
    for (let i = 0; i < poly.length - 1; i++) {
      const a = applyHomography(scaleH, poly[i])
      const b = applyHomography(scaleH, poly[i + 1])
      drawSegment(optA, a, b, 2.4, 24, 92, 210, 0.78)
    }
  }

  // 3. Option B: Rectified upright page (sampled from rawCam via scaleH) + flat crisp Fish guide
  const pad = 20
  const optBH = camH
  const pageScale = (optBH - pad * 2) / Ht
  const rectW = Math.round(W * pageScale)
  const rectH = Math.round(Ht * pageScale)
  const optBW = rectW + pad * 2
  const optB = createCanvas(optBW, optBH, 26, 30, 38)

  for (let ry = 0; ry < rectH; ry++) {
    const vMm = (ry + 0.5) / pageScale
    for (let rx = 0; rx < rectW; rx++) {
      const uMm = (rx + 0.5) / pageScale
      const camPt = applyHomography(scaleH, { x: uMm, y: vMm })
      const ox = rx + pad
      const oy = ry + pad
      const idx = (oy * optBW + ox) * 4
      if (camPt.x >= 0 && camPt.x < camW - 1 && camPt.y >= 0 && camPt.y < camH - 1) {
        const [r, g, b] = sampleBilinear(rawCam, camPt.x, camPt.y)
        optB.data[idx] = r
        optB.data[idx + 1] = g
        optB.data[idx + 2] = b
      } else {
        // Out of camera frame (clipped) -> dark red stripe
        optB.data[idx] = 110
        optB.data[idx + 1] = 35
        optB.data[idx + 2] = 35
      }
    }
  }

  // Draw flat crisp Fish guide onto Option B
  for (const poly of fish) {
    for (let i = 0; i < poly.length - 1; i++) {
      const a = { x: pad + poly[i].x * pageScale, y: pad + poly[i].y * pageScale }
      const b = { x: pad + poly[i + 1].x * pageScale, y: pad + poly[i + 1].y * pageScale }
      drawSegment(optB, a, b, 2.4, 24, 92, 210, 0.78)
    }
  }

  // 4. Composite Option A (left) and Option B (right) side-by-side with a divider
  const gap = 12
  const outW = optA.width + gap + optB.width
  const outH = Math.max(optA.height, optB.height)
  const combined = createCanvas(outW, outH, 18, 22, 28)

  for (let y = 0; y < optA.height; y++) {
    combined.data.set(optA.data.subarray(y * optA.width * 4, (y + 1) * optA.width * 4), y * outW * 4)
  }
  for (let y = 0; y < optB.height; y++) {
    const dstOff = (y * outW + optA.width + gap) * 4
    combined.data.set(optB.data.subarray(y * optB.width * 4, (y + 1) * optB.width * 4), dstOff)
  }

  return combined
}
