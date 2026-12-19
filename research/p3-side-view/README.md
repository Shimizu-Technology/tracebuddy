# TraceBuddy Phase 3 · Side-View Geometry Spike Prototype

Throwaway research script supporting `/Users/leonshimizu/Desktop/ShimizuTechnology/Brain-Dump/work/shimizu-tech/tracebuddy-2026-12-18/research-p3-side-view.md` (issues #114, #115, #116).

> Synthetic frames are evidence for camera geometry and pixel-density modeling only. Real-device testing decides comfort, hand occlusion, focus behavior, and usability.

## Files

- `homography.ts` — 3D pinhole camera projection (iPhone 15 Pro Max Wide & Ultra-Wide, typical iPad 12MP Wide; US Letter & A4 portrait/landscape), 4-point DLT homography solver and inverse, quadrilateral validator, Jacobian pixel-density & pen-tip size calculator, minimum focus distance check, rear-camera screen viewing-angle check, 3D hand-occlusion ray-cast (left vs right handed), and 2-pixel corner tap error sensitivity.
- `render.ts` — Renders side-by-side synthetic frames comparing Option (a) angled live view with a homography-warped Fish guide vs Option (b) rectified upright page (`H^-1` sampled camera frame) with a flat Fish guide.
- `png.ts` — Minimal zero-dependency RGBA PNG encoder using Node's built-in `zlib`.
- `run.ts` — Runs the geometry sweeps (`Sweep A` height/offset grid, `Sweep B` 30°–70° explicit tilts for Letter & A4, `Sweep C` azimuth/ergonomics comparison) and writes `out/summary.json` and `out/*.png`.

## Run

```bash
npx tsx research/p3-side-view/run.ts
```

No extra dependencies required beyond the repo's existing Node 22 + `tsx` setup.
