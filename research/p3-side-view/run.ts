/**
 * CLI runner for the TraceBuddy Phase 3 side-view geometry spike.
 *
 * Usage:
 *   npx tsx research/p3-side-view/run.ts
 *
 * Outputs:
 *   - Console tables for the camera/height/offset/tilt sweep
 *   - research/p3-side-view/out/summary.json
 *   - research/p3-side-view/out/*.png (synthetic Option A vs Option B renders)
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  applyHomography,
  CAMERAS,
  evaluatePlacement,
  invertMat3,
  pageCornersMm,
  PAPERS,
  type CameraOrientationMode,
  type EvaluationResult,
} from './homography.ts'
import { encodePngRgba } from './png.ts'
import { renderComparison } from './render.ts'

const here = dirname(fileURLToPath(import.meta.url))
const outDir = join(here, 'out')
mkdirSync(outDir, { recursive: true })

// 1. Verify homography solver round-trip accuracy (< 1e-6 mm)
{
  const res = evaluatePlacement({
    camera: CAMERAS.iphone15pm_wide,
    paper: PAPERS.letter_portrait,
    heightMm: 250,
    offsetMm: 200,
    azimuthDeg: 180,
    deviceOrientation: 'landscape',
  })
  const H = res.H!
  const Hinv = invertMat3(H)!
  const corners = pageCornersMm(PAPERS.letter_portrait)
  let maxErr = 0
  for (const c of corners) {
    const img = applyHomography(H, c)
    const back = applyHomography(Hinv, img)
    maxErr = Math.max(maxErr, Math.hypot(back.x - c.x, back.y - c.y))
  }
  // Check interior midpoint too
  const mid = { x: 107.95, y: 139.7 }
  const backMid = applyHomography(Hinv, applyHomography(H, mid))
  maxErr = Math.max(maxErr, Math.hypot(backMid.x - mid.x, backMid.y - mid.y))
  console.log(`Homography round-trip check max error: ${maxErr.toExponential(3)} mm`)
  if (maxErr > 1e-6) throw new Error(`Homography round-trip error too large: ${maxErr}`)
}

// 2. Sweep 1: Aimed at sheet center from pure side-left (azimuth 180°) across heights 15-35 cm & offsets 10-40 cm
const heightsCm = [15, 20, 25, 30, 35]
const offsetsCm = [10, 15, 20, 25, 30, 35, 40]

function fmt(n: number, d = 1) {
  return Number.isFinite(n) ? n.toFixed(d) : 'n/a'
}

console.log('\n=== SWEEP A: Pure Side-Left (azimuth 180°, aimed at sheet center), US Letter Portrait, Device Landscape ===')
const sweepA: EvaluationResult[] = []
for (const camKey of ['iphone15pm_wide', 'iphone15pm_ultrawide', 'ipad_wide'] as const) {
  const cam = CAMERAS[camKey]
  console.log(`\n--- ${cam.label} (4:3 ${cam.sensorWidthPx}x${cam.sensorHeightPx}) ---`)
  console.log('h(cm) | d(cm) | tilt° | 4:3 | 16:9 | Fill | nearPx | farPx | N/F  | farPx/mm(min) | 1mmTipPx | minFocus | eyeBeta° | occR/9 | occL/9 | 2pxErr(mm)')
  for (const h of heightsCm) {
    for (const d of offsetsCm) {
      const r = evaluatePlacement({
        camera: cam,
        paper: PAPERS.letter_portrait,
        heightMm: h * 10,
        offsetMm: d * 10,
        azimuthDeg: 180,
        deviceOrientation: 'landscape',
      })
      sweepA.push(r)
      if ([15, 25, 35].includes(h) && [10, 20, 30, 40].includes(d)) {
        console.log(
          `${String(h).padStart(5)} | ${String(d).padStart(5)} | ${fmt(r.tiltFromVerticalDeg, 0).padStart(5)} | ` +
          `${(r.fits4x3 ? 'Y' : 'N').padStart(3)} | ${(r.fits16x9 ? 'Y' : 'N').padStart(4)} | ${(r.fitsAspectFill ? 'Y' : 'N').padStart(4)} | ` +
          `${fmt(r.nearEdgePx, 0).padStart(6)} | ${fmt(r.farEdgePx, 0).padStart(5)} | ${fmt(r.foreshorteningRatio, 2).padStart(4)} | ` +
          `${fmt(r.farDensity.minPxPerMm, 2).padStart(13)} | ${fmt(r.pencilTip1mmFarPx, 2).padStart(8)} | ` +
          `${(r.belowMinFocus ? 'BLUR' : 'OK').padStart(8)} | ${fmt(r.screenViewingAngleDeg, 0).padStart(8)} | ` +
          `${String(r.occludedPointsRightHand).padStart(6)} | ${String(r.occludedPointsLeftHand).padStart(6)} | ${fmt(r.cornerTap2pxErrorMm, 2).padStart(10)}`,
        )
      }
    }
  }
}

// 3. Sweep 2: Fixed tilts 30°, 40°, 45°, 50°, 60°, 70° at h = 25 cm (and h = 20, 30 cm)
console.log('\n=== SWEEP B: Explicit Tilts 30°–70° (d = h * tan(tilt), aimed at center), h = 25 cm, Letter Portrait & A4 Portrait ===')
const tilts = [30, 40, 45, 50, 60, 70]
const sweepB: EvaluationResult[] = []
for (const paperKey of ['letter_portrait', 'a4_portrait'] as const) {
  console.log(`\nPaper: ${PAPERS[paperKey].label}`)
  for (const camKey of ['iphone15pm_wide', 'iphone15pm_ultrawide', 'ipad_wide'] as const) {
    console.log(`  Camera: ${CAMERAS[camKey].label}`)
    console.log('  tilt° | h(cm) | d(cm) | 4:3 | 16:9 | Fill | nearPx | farPx | N/F  | nearMin | farMin | 1mmTip | 0.5mm | minD(cm) | 2pxErr(mm)')
    for (const tilt of tilts) {
      const h = 25
      const d = h * Math.tan((tilt * Math.PI) / 180)
      const r = evaluatePlacement({
        camera: CAMERAS[camKey],
        paper: PAPERS[paperKey],
        heightMm: h * 10,
        offsetMm: d * 10,
        azimuthDeg: 180,
        deviceOrientation: 'landscape',
      })
      sweepB.push(r)
      console.log(
        `  ${String(tilt).padStart(5)} | ${fmt(h, 0).padStart(5)} | ${fmt(d, 1).padStart(5)} | ` +
        `${(r.fits4x3 ? 'Y' : 'N').padStart(3)} | ${(r.fits16x9 ? 'Y' : 'N').padStart(4)} | ${(r.fitsAspectFill ? 'Y' : 'N').padStart(4)} | ` +
        `${fmt(r.nearEdgePx, 0).padStart(6)} | ${fmt(r.farEdgePx, 0).padStart(5)} | ${fmt(r.foreshorteningRatio, 2).padStart(4)} | ` +
        `${fmt(r.nearDensity.minPxPerMm, 2).padStart(7)} | ${fmt(r.farDensity.minPxPerMm, 2).padStart(6)} | ` +
        `${fmt(r.pencilTip1mmFarPx, 2).padStart(6)} | ${fmt(r.pencilTip05mmFarPx, 2).padStart(5)} | ` +
        `${fmt(r.minSheetDistMm / 10, 1).padStart(8)} | ${fmt(r.cornerTap2pxErrorMm, 2).padStart(10)}`,
      )
    }
  }
}

// 4. Sweep 3: Azimuth & Screen-Visibility comparison (Pure Left 180°, Near-Left 225°, Near-Center 270°, Far-Left 135°, Level-Offset Ultra-Wide)
console.log('\n=== SWEEP C: Azimuth & Ergonomics (Screen Viewing Angle + Hand Occlusion, Right- vs Left-Handed) ===')
const ergonomicsCases: Array<{
  label: string
  cameraKey: keyof typeof CAMERAS
  paperKey: keyof typeof PAPERS
  heightCm: number
  offsetCm: number
  azimuthDeg: number
  forcedTiltDeg?: number
  deviceOrientation: CameraOrientationMode
}> = [
  { label: 'Overhead baseline (0°)', cameraKey: 'iphone15pm_wide', paperKey: 'letter_portrait', heightCm: 30, offsetCm: 0.1, azimuthDeg: 270, deviceOrientation: 'portrait' },
  { label: 'Pure Left 180° (h=25, d=20, 39°)', cameraKey: 'iphone15pm_wide', paperKey: 'letter_portrait', heightCm: 25, offsetCm: 20, azimuthDeg: 180, deviceOrientation: 'landscape' },
  { label: 'Pure Left 180° (h=25, d=25, 45°)', cameraKey: 'iphone15pm_wide', paperKey: 'letter_portrait', heightCm: 25, offsetCm: 25, azimuthDeg: 180, deviceOrientation: 'landscape' },
  { label: 'Near-Left 225° (h=25, d=20, 39°)', cameraKey: 'iphone15pm_wide', paperKey: 'letter_portrait', heightCm: 25, offsetCm: 20, azimuthDeg: 225, deviceOrientation: 'portrait' },
  { label: 'Near-Left 225° (h=28, d=20, 36°)', cameraKey: 'iphone15pm_wide', paperKey: 'letter_portrait', heightCm: 28, offsetCm: 20, azimuthDeg: 225, deviceOrientation: 'portrait' },
  { label: 'Near-Left 225° (h=30, d=22, 36°)', cameraKey: 'iphone15pm_wide', paperKey: 'letter_portrait', heightCm: 30, offsetCm: 22, azimuthDeg: 225, deviceOrientation: 'portrait' },
  { label: 'Near-Left 240° Port (h=28, d=22, 38°)', cameraKey: 'iphone15pm_wide', paperKey: 'letter_portrait', heightCm: 28, offsetCm: 22, azimuthDeg: 240, deviceOrientation: 'portrait' },
  { label: 'Near-Left 240° Port (h=30, d=22, 36°) A4', cameraKey: 'iphone15pm_wide', paperKey: 'a4_portrait', heightCm: 30, offsetCm: 22, azimuthDeg: 240, deviceOrientation: 'portrait' },
  { label: 'Near-Left 240° Port (h=34, d=25, 36°) iPad', cameraKey: 'ipad_wide', paperKey: 'letter_portrait', heightCm: 34, offsetCm: 25, azimuthDeg: 240, deviceOrientation: 'portrait' },
  { label: 'Near-Left 240° Port (h=35, d=25, 36°) iPad A4', cameraKey: 'ipad_wide', paperKey: 'a4_portrait', heightCm: 35, offsetCm: 25, azimuthDeg: 240, deviceOrientation: 'portrait' },
  { label: 'Near-Left 225° (h=25, d=22, 41°) UW', cameraKey: 'iphone15pm_ultrawide', paperKey: 'letter_portrait', heightCm: 25, offsetCm: 22, azimuthDeg: 225, deviceOrientation: 'portrait' },
  { label: 'Near-Left 225° (h=35, d=22, 32°) iPad', cameraKey: 'ipad_wide', paperKey: 'letter_portrait', heightCm: 35, offsetCm: 22, azimuthDeg: 225, deviceOrientation: 'portrait' },
  { label: 'Near-Center 270° (h=25, d=20, 39°)', cameraKey: 'iphone15pm_wide', paperKey: 'letter_portrait', heightCm: 25, offsetCm: 20, azimuthDeg: 270, deviceOrientation: 'portrait' },
  { label: 'Near-Center 270° (h=30, d=22, 36°) iPad', cameraKey: 'ipad_wide', paperKey: 'letter_portrait', heightCm: 30, offsetCm: 22, azimuthDeg: 270, deviceOrientation: 'portrait' },
  { label: 'Far-Left 135° (h=25, d=20, 39°)', cameraKey: 'iphone15pm_wide', paperKey: 'letter_portrait', heightCm: 25, offsetCm: 20, azimuthDeg: 135, deviceOrientation: 'landscape' },
  { label: 'Left Level-Offset UW (h=25, d=15, tilt=0°)', cameraKey: 'iphone15pm_ultrawide', paperKey: 'letter_portrait', heightCm: 25, offsetCm: 15, azimuthDeg: 180, forcedTiltDeg: 0.1, deviceOrientation: 'landscape' },
  { label: 'Left Gentle-Tilt UW (h=25, d=18, tilt=15°)', cameraKey: 'iphone15pm_ultrawide', paperKey: 'letter_portrait', heightCm: 25, offsetCm: 18, azimuthDeg: 180, forcedTiltDeg: 15, deviceOrientation: 'landscape' },
  { label: 'Near-Left Gentle-Tilt UW (h=22, d=20, tilt=20°)', cameraKey: 'iphone15pm_ultrawide', paperKey: 'letter_portrait', heightCm: 22, offsetCm: 20, azimuthDeg: 225, forcedTiltDeg: 20, deviceOrientation: 'portrait' },
  { label: 'Pure Right 0° for Left-Hander (h=25, d=20)', cameraKey: 'iphone15pm_wide', paperKey: 'letter_portrait', heightCm: 25, offsetCm: 20, azimuthDeg: 0, deviceOrientation: 'landscape' },
  { label: 'Near-Right 315° for Left-Hander (h=28, d=20)', cameraKey: 'iphone15pm_wide', paperKey: 'letter_portrait', heightCm: 28, offsetCm: 20, azimuthDeg: 315, deviceOrientation: 'portrait' },
  { label: 'Near-Left 225° Letter Landscape (h=28, d=22)', cameraKey: 'iphone15pm_wide', paperKey: 'letter_landscape', heightCm: 28, offsetCm: 22, azimuthDeg: 225, deviceOrientation: 'landscape' },
  { label: 'Near-Left 225° A4 Portrait (h=30, d=20)', cameraKey: 'iphone15pm_wide', paperKey: 'a4_portrait', heightCm: 30, offsetCm: 20, azimuthDeg: 225, deviceOrientation: 'portrait' },
]

console.log('Case                                            | tilt° | 4:3 | Fill | N/F  | farMin | 1mmTip | eyeBeta° | occR/9 | occL/9 | focus')
const sweepC: Array<{ label: string; result: EvaluationResult }> = []
for (const c of ergonomicsCases) {
  const r = evaluatePlacement({
    camera: CAMERAS[c.cameraKey],
    paper: PAPERS[c.paperKey],
    heightMm: c.heightCm * 10,
    offsetMm: c.offsetCm * 10,
    azimuthDeg: c.azimuthDeg,
    forcedTiltDeg: c.forcedTiltDeg,
    deviceOrientation: c.deviceOrientation,
  })
  sweepC.push({ label: c.label, result: r })
  console.log(
    `${c.label.padEnd(47)} | ${fmt(r.tiltFromVerticalDeg, 0).padStart(5)} | ${(r.fits4x3 ? 'Y' : 'N').padStart(3)} | ` +
    `${(r.fitsAspectFill ? 'Y' : 'N').padStart(4)} | ${fmt(r.foreshorteningRatio, 2).padStart(4)} | ` +
    `${fmt(r.farDensity.minPxPerMm, 2).padStart(6)} | ${fmt(r.pencilTip1mmFarPx, 2).padStart(6)} | ` +
    `${fmt(r.screenViewingAngleDeg, 0).padStart(8)} | ${String(r.occludedPointsRightHand).padStart(6)} | ` +
    `${String(r.occludedPointsLeftHand).padStart(6)} | ${r.belowMinFocus ? 'BLUR' : 'OK'}`,
  )
}

// 5. Render representative synthetic Option A vs Option B comparison PNGs
const renderJobs = [
  {
    file: 'iphone-wide-near-left-36deg.png',
    input: {
      camera: CAMERAS.iphone15pm_wide,
      paper: PAPERS.letter_portrait,
      heightMm: 280,
      offsetMm: 200,
      azimuthDeg: 225,
      deviceOrientation: 'portrait' as const,
    },
  },
  {
    file: 'iphone-wide-side-45deg.png',
    input: {
      camera: CAMERAS.iphone15pm_wide,
      paper: PAPERS.letter_portrait,
      heightMm: 250,
      offsetMm: 250,
      azimuthDeg: 180,
      deviceOrientation: 'landscape' as const,
    },
  },
  {
    file: 'iphone-wide-side-60deg-stress.png',
    input: {
      camera: CAMERAS.iphone15pm_wide,
      paper: PAPERS.letter_portrait,
      heightMm: 250,
      offsetMm: 433,
      azimuthDeg: 180,
      deviceOrientation: 'landscape' as const,
    },
  },
  {
    file: 'iphone-ultrawide-near-left-41deg.png',
    input: {
      camera: CAMERAS.iphone15pm_ultrawide,
      paper: PAPERS.letter_portrait,
      heightMm: 250,
      offsetMm: 220,
      azimuthDeg: 225,
      deviceOrientation: 'portrait' as const,
    },
  },
  {
    file: 'iphone-wide-near-left-240deg-38tilt.png',
    input: {
      camera: CAMERAS.iphone15pm_wide,
      paper: PAPERS.letter_portrait,
      heightMm: 280,
      offsetMm: 220,
      azimuthDeg: 240,
      deviceOrientation: 'portrait' as const,
    },
  },
  {
    file: 'ipad-wide-near-left-240deg-36tilt.png',
    input: {
      camera: CAMERAS.ipad_wide,
      paper: PAPERS.letter_portrait,
      heightMm: 340,
      offsetMm: 250,
      azimuthDeg: 240,
      deviceOrientation: 'portrait' as const,
    },
  },
  {
    file: 'iphone-wide-near-center-39deg.png',
    input: {
      camera: CAMERAS.iphone15pm_wide,
      paper: PAPERS.letter_portrait,
      heightMm: 250,
      offsetMm: 200,
      azimuthDeg: 270,
      deviceOrientation: 'portrait' as const,
    },
  },
]

console.log('\nRendering synthetic Option A vs Option B comparison frames...')
for (const job of renderJobs) {
  const canvas = renderComparison(job.input, 0.25)
  const png = encodePngRgba(canvas.width, canvas.height, canvas.data)
  const outPath = join(outDir, job.file)
  writeFileSync(outPath, png)
  console.log(`  wrote ${job.file} (${canvas.width}x${canvas.height}, ${Math.round(png.length / 1024)} KB)`)
}

function stripMatrix(r: EvaluationResult): Omit<EvaluationResult, 'H'> {
  const copy: Partial<EvaluationResult> = { ...r }
  delete copy.H
  return copy as Omit<EvaluationResult, 'H'>
}

// Save machine-readable JSON summary
writeFileSync(
  join(outDir, 'summary.json'),
  JSON.stringify(
    {
      generatedAt: new Date().toISOString(),
      cameras: CAMERAS,
      papers: PAPERS,
      sweepA: sweepA.map(stripMatrix),
      sweepB: sweepB.map(stripMatrix),
      sweepC: sweepC.map(({ label, result }) => ({ label, ...stripMatrix(result) })),
    },
    null,
    2,
  ),
)

console.log('\nDone.')
