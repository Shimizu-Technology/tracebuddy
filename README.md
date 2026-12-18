# TraceBuddy

TraceBuddy helps families draw on a screen or trace on paper using a phone or tablet. The iPhone and iPad app uses Expo. The mobile web app uses React and Vite.

## Where to start

- [Drawing and paper tracing roadmap](docs/DRAWING_PLAN.md) covers the next build, open decisions and release criteria.
- [Family and hardware test plan](docs/DRAWING_PILOT.md) explains how to evaluate side placement and record results.
- [Native 2.0 design](docs/TRACEBUDDY_2_0.md) describes the current screen flows.

## Why we built it

We wanted a child to be able to trace any picture with an ordinary pencil, a sheet of paper and a phone the family already owns.

## What ships in 2.0

Pick a picture, word or photo. Draw and color on screen, or choose On paper to line up a guide over the live camera. Lock protects the controls. Keep the device and page still. The child sees the guide on the display. After tracing, unlock and use Done → Snap your drawing → Keep it to save a local photo. On-screen drawings save in My drawings.

The [production profile](mobile/eas.json) disables Paper Lock. The experimental 2.0 TestFlight profile can anchor to a table. The earlier 1.3 marker workflow was never released. The [paper experiment](docs/DRAWING_PILOT.md) explains what remains before we can offer tracking from the side.

## Web and earlier native features

This inventory spans different versions. Use the links above for the current native app.

- Mobile-first responsive interface
- Clean, modern, kid-friendly visual design
- 54 individually reviewed SVG tracing templates with category, difficulty, and text search filters
- Local favorites and recent picks for quickly returning to family favorites
- Eight gentle guided lessons with highlighted new strokes, resumable local progress, and no scores or failure states
- A handwriting studio for turning a name, word, number, or short family message into an on-screen practice guide
- Twelve no-score Together activities for family drawing, storytelling, turn-taking, and keepsakes
- Printable/shareable PDF worksheets in the native app and printable/downloadable SVG worksheets on the web
- Save finished web practice drawings as PNG keepsakes; save native practice drawings to Photos
- Local image upload with optional cleanup modes
- Camera access with `getUserMedia`
- On-screen coloring/practice mode for finger, stylus, or mouse tracing
- Custom word/name/phrase tracing
- Expanded color palette including pinks, brush sizes, pencil/marker/crayon/paint brush styles, and an eraser
- Locked-by-default digital canvas with optional pan/zoom for detailed coloring
- Lines-on-top coloring option so template outlines remain visible
- Mobile practice add-ons for built-in shapes and local photo/image stickers
- Save finished mobile practice drawings to the device Photos library
- Local autosave for on-screen coloring sessions
- Previous Work gallery for resuming, duplicating, deleting, or starting fresh from saved coloring
- Clear-all confirmation to protect kids' work
- Demo camera surface when camera is unavailable/blocked
- iOS Paper Lock with RealityKit world tracking, horizontal-surface placement, and optional printed-marker tracking
- Letter/A4 portrait and landscape sizing, opacity, scale, rotation, precise nudges, lock/relock, and child mode
- Drag-to-position overlay
- Mobile-friendly floating trace controls
- A 30-second parent setup coach with stand, framing, and lighting checks
- Portrait/landscape presets plus locally saved alignment settings
- A locked, low-distraction child trace view with optional browser fullscreen
- Opacity, scale, rotation, nudge, lock, reset controls
- Experimental paper rectangle detection and tracking
- Uploaded image background cleanup and line-art conversion
- Outline/high-contrast display mode
- Screen Wake Lock request where supported
- PWA manifest metadata
- Service worker app-shell caching
- No account or drawing upload required

## Important boundaries

TraceBuddy remains deliberately local-first.

- Experimental Paper Lock uses native ARKit and RealityKit on supported iPhones and iPads. Regular camera tracing is available separately.
- AR sessions, camera frames, anchors, and guide textures are processed on-device and are not persisted or uploaded.
- The web app has no drawing backend, analytics or session replay. `npm run check:privacy` checks the local web build against [the privacy policy](public/privacy.html) and monitors requests during a drawing session in Chromium. Native builds and the live site need separate checks.
- No image/video upload
- No remote or server-side image processing
- Live preview frames stay local. Snap saves a still when requested. Previous Work, practice strokes, custom words, selected images, favorites, recents, guided-lesson progress, parent-setup completion, and a saved alignment may persist in private browser/app storage until deleted.

For real tracing, use a phone/iPad stand or prop the device above the paper. Experimental paper tracking can follow small camera shifts when the page is clearly visible, but manual realignment may still be needed.

## Documentation

- [Product brief](docs/PRODUCT_BRIEF.md)
- [Physical setup guide](docs/PHYSICAL_SETUP.md)
- [Paper tracking notes](docs/PAPER_TRACKING.md)
- [Uploaded image cleanup](docs/UPLOAD_CLEANUP.md)
- [Expo mobile app plan](docs/MOBILE_APP_PLAN.md)
- [Real-device testing checklist](docs/REAL_DEVICE_TESTING.md)
- [TraceBuddy 2.0 plan and design spec](docs/TRACEBUDDY_2_0.md)
- [Roadmap](docs/ROADMAP.md)
- [Privacy notes](docs/PRIVACY.md)

## Run the web app locally

```bash
npm install
npm run dev -- --host 127.0.0.1
```

Open:

```text
http://127.0.0.1:5173
```

Camera access on mobile requires HTTPS. Localhost works on desktop for development, but real phone/iPad testing should use an HTTPS deployment such as Netlify or Vercel.

## Run the Expo mobile app

```bash
npm install
npm --prefix mobile install
cd mobile
eas build --platform ios --profile development
```

Install the resulting development build on a registered device, then run `npm run start` in `mobile/` and open the project from that build. The public App Store version of Expo Go does not support this app's pinned Expo SDK 56 runtime. For release-candidate testing, use the latest TraceBuddy TestFlight build instead.

The mobile app uses native camera, a local RealityKit Expo module, local image picker, keep-awake, shared built-in templates, and both spatial and manual overlay controls. Paper Lock requires a development or TestFlight build and a physical AR-capable iPhone or iPad; it does not run in Expo Go or the iOS Simulator.

## Verify

```bash
npm run check
```

The full web privacy check runs separately. It builds a temporary bundle with a dummy analytics key and starts its own local preview. It needs Chrome or Chromium. Set `CHECK_CHROME` to the browser executable if needed.

```bash
npm run check:privacy
```

For the other browser checks, build and start a production preview in one terminal.

```bash
npm run build
npm run preview
```

Run these checks against that preview in another terminal.

```bash
CHECK_URL=http://127.0.0.1:4173 npm run check:viewports
CHECK_URL=http://127.0.0.1:4173 npm run check:storage
CHECK_URL=http://127.0.0.1:4173 npm run check:offline
CHECK_URL=http://127.0.0.1:4173 npm run check:discovery
CHECK_URL=http://127.0.0.1:4173 npm run check:learning
CHECK_URL=http://127.0.0.1:4173 npm run check:setup
CHECK_URL=http://127.0.0.1:4173 npm run check:family
CHECK_URL=http://127.0.0.1:4173 npm run check:navigation
```

Or against another local port:

```bash
CHECK_URL=http://127.0.0.1:5174 npm run check:viewports
```

## Capture screenshots

With the dev server running:

```bash
npm run screenshots
```

Generated files:

- `/tmp/tracebuddy-01-home-desktop.png`
- `/tmp/tracebuddy-02-picker-desktop.png`
- `/tmp/tracebuddy-03-trace-desktop.png`
- `/tmp/tracebuddy-04-practice-desktop.png`
- `/tmp/tracebuddy-05-home-mobile.png`
- `/tmp/tracebuddy-06-trace-mobile.png`
- `/tmp/tracebuddy-07-practice-mobile.png`

## Next steps

Start with the [drawing plan](docs/DRAWING_PLAN.md) and [paper setup issue #52](https://github.com/Shimizu-Technology/tracebuddy/issues/52).
