# Family and hardware pilot

Use this with the [drawing roadmap](DRAWING_PLAN.md). All targets below are proposed except the existing release minimums. No family or physical tracking results have been recorded here.

## Run the family sessions

Start with five pre-reader and caregiver pairs, five older child and caregiver pairs, and a few adults less comfortable with technology. Include left-handed and right-handed artists. Get caregiver permission and the child's agreement. Give one goal, observe without coaching, help when needed and stop if they want to stop. Use an anonymous session number. Keep notes local and omit names, audio, video and photos of participants.

Copy the [blank CSV](drawing-pilot.csv) outside the repository. Use one row per attempt, build, device and condition. Leave unmeasured values blank. Record passed, failed, blocked or not run, including the reason for incomplete cases. Do not commit completed logs or family artwork. Treat the small pilot as a way to find friction. Report counts and observations by age group without claiming population-wide results.

| ID | Task | Proposed decision rule |
| --- | --- | --- |
| K1 | Fresh install. “Can you draw a fish?” Time from Home to ink. Count hints, ignored strokes and backtracks. Try a blank page separately. | At least 4 of 5 per group make a mark within 15 seconds without help. Every invitation to draw accepts ink. |
| K2 | “Can you give it your favorite color? Change something.” Try Undo, Redo, interruptions and an accidental touch. | At least 4 of 5 per group finish unaided. Zero lost drawings, unwanted exports or destructive taps. |
| K3 | “Show me your fish.” Relaunch, then ask again the next day. Offer time to play. | At least 4 of 5 per group retrieve the right picture. Note voluntary second drawings and reasons for stopping. |
| P1 | Give a new caregiver the phone, stable support, paper and pencil. Start at Home with camera permission undecided. Ask them to set up a trace. | At least 4 of 5 caregivers in each child age group ready in 60 seconds. For additional adults report the number ready within 60 seconds out of the number tested and describe any help needed. Record permission, placement and correction time separately. |
| P2 | Trace comparable curves in rotating order across the views below. Let the child choose a second round. | At least 4 of 5 per intended group finish a side trace without someone holding the phone. Reject sustained leaning, repeated rescue or an obscured tip. Compare error against each child's overhead result. |
| P3 | Cover a corner, slide the sheet and interrupt the camera. Recover, finish, retake a photo and reopen the kept image. | No false locks, jumps or ghost guides. One clear recovery sequence. Saved photo contains the drawing without the overlay. |

## First experiment on real hardware

Use one simple Fish guide and flat Letter paper. Start at the near-left edge for a right-handed artist and reverse for a left-handed artist. A stable support should point the rear camera across the page while the child can see the screen and reach the whole sheet. Do not require balancing a phone in one hand. A phone flat on the table beside the page works for copy-along only.

1. Establish an overhead baseline with the current guide. Measure setup time and actual pencil line error separately from software registration error.
2. Hold the sheet and phone still at an angle. Have a grown-up select four corners in order with magnification. Map the page rectangle to those corners using a planar perspective transform. Repeat placement after either object moves. Manual calibration alone cannot track motion.
3. Compare an angled live view with the guide fitted to the paper against an upright, [perspective-corrected view](https://developer.apple.com/documentation/coreimage/ciperspectivecorrection) of the same live page. Preserve the child's orientation. Watch for a stretched hand, delay, unwelcome head movement and a hidden pencil tip.
4. Try the same lesson as step cards beside the page, with optional speech and no camera. Score comfort and independence separately from precise tracing.
5. Record a decision per device, hand, angle and age group. Advance the usable view if P1–P2 pass. If neither view works, revise placement or prioritize copy-along. Keep the camera experiment private. No amount of tracking can restore a tip hidden by fingers.

## Candidate implementation after the experiment

- Use [Vision](https://developer.apple.com/documentation/vision/detectrectanglesrequest) to suggest four stable corners. Check their order and page fit across frames. Reject empty tables, competing rectangles, clipped edges and severe foreshortening. Offer a contrasting backing, manual correction or an optional marker. Try ordinary paper first.
- Use [ARKit](https://developer.apple.com/documentation/arkit/understanding-world-tracking) for camera movement. Recheck physical edges, corners or a [tracked image](https://developer.apple.com/documentation/arkit/arimageanchor) for sheet movement. The current [surface raycast](../mobile/modules/tracebuddy-ar/ios/TraceBuddyARView.swift) can succeed on an empty table. Never use world tracking alone to declare the page found.
- Benchmark the [legacy marker geometry](AR_TRACE_PLAN.md#marker-geometry-and-sizing). Measure the printed square at 50 mm, top aligned, its right edge 15 mm left of the sheet. Attach it so it moves with the paper. Carry over the page offset and actual dimensions. The [older checklist](PAPER_LOCK_TESTFLIGHT_CHECKLIST.md) describes a different UI. Record unsupported variants explicitly.
- Map drag start and end through the inverse page transform. A [single screen-to-meter ratio](../mobile/src/features/paper/PaperLockScreen.tsx) cannot cover near and far edges at an angle. Compare coplanar rendering with the [1.5 mm guide lift](../mobile/modules/tracebuddy-ar/ios/TraceBuddyARGeometry.swift). For a ray at angle θ from the sheet normal, the lift alone can cause roughly 1.5 × tan(θ) mm of apparent displacement, about 2.6 mm at 60°. This estimate assumes the underlying plane matches the sheet.
- Use the same timestamp, orientation, lens correction and crop for camera pixels and guide. Process on device, drop stale work and send state changes to the UI. When evidence disappears, hide the guide, pause tracing, protect controls and provide one recovery cue. A covered middle with reliable edges may still be trackable. A silently drifting guide is a failure.
- Test cancellation, permission denial and return from Settings. Release the previous camera before switching. Verify Snap, Retake, Keep it, discarded-photo cleanup, and returning to the same art on screen. Leave production Paper Lock off until the [2.0 checklist](TRACEBUDDY_2_0.md#paper-lock-before-enabling) and applicable physical checks pass.

## Measure the software independently

**Bench setup.** Use a rigid sheet with a 100 mm ruler reference and an independent grid. Register to the outer page. Match artwork scale and inset. Measure nine points in millimeters, including corners inset from the calibration points, edge midpoints and center, before and after movement. Do not grade the algorithm solely on the four points used to fit it. Keep all errors, worst point and failed starts. Measure delay with a high-speed recording of a moving test target and display, away from participants.

**Matrix.** Start with the oldest available supported non-LiDAR iPhone, a current phone and an iPad. Try both sides at 0°, 20°, 35° and 45° from overhead plus 60° as a stress case. Test Letter and A4, portrait and landscape, light and dark tables, shadows, glare, white-on-white, a second rectangle, a bent page, partial coverage, a 5–10 cm page slide and 15° turn. Include camera movement, app interruptions, dropped frames and ten minutes of battery and thermal observation. Check VoiceOver, Reduce Motion, large text, spoken cues, haptics and lock isolation.

**Existing minimums.** Follow the full [physical release gate](REAL_DEVICE_TESTING.md#paper-lock-release-gate) for applicable modes. In normal conditions, Surface must show a placeable guide within five seconds on at least 9 of 10 attempts. With the entire marker visible, Marker must recognize it within three seconds on at least 9 of 10 attempts. Report stress cases separately. Maximum point error before and after a 10–20 cm camera move and roughly 20° tilt is 8 mm for Surface or 5 mm for Marker. Jitter must stay within 3 mm peak-to-peak over ten seconds. Recover or offer a working reset within eight seconds. Surface passing these checks does not qualify it as sheet tracking.

**Proposed side-view targets.** Per supported configuration, aim for at least nine of ten acquisitions within five seconds, 95th-percentile point error at most 2 mm across all measured points and attempts, worst point at most 3 mm and stationary jitter at most 1 mm peak-to-peak over ten seconds. Require zero false ready states. Start with at least 30 fps and camera-to-display delay at or below 100 ms at the 95th percentile. At 50 mm/s that delay still represents 5 mm of pencil travel. Check overshoot with families. Narrow supported placements or keep the feature experimental if precision, comfort or recovery falls short.
