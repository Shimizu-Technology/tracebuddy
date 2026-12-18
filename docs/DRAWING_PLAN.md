# TraceBuddy after 2.0

Product direction agreed December 18, 2026. This is the roadmap for planning the next build. The release number, detailed interaction design and supported camera angles are open. Existing behavior is described in the [2.0 design](TRACEBUDDY_2_0.md). Use the [pilot protocol](DRAWING_PILOT.md) to decide what works.

A child should be able to draw whatever they imagine, show someone the result and find it again tomorrow. On paper, a grown-up should be able to put a phone on the side opposite the drawing hand, get the page in view and let the child use both hands. A phone displays the guide on its screen. The pencil still makes the only marks on the sheet.

## Starting point

Reviewed against [main at 2d64a3f](https://github.com/Shimizu-Technology/tracebuddy/tree/2d64a3fd868a264c4ddf754dbb97457c05b949cc) and the [App Store listing](https://apps.apple.com/us/app/tracebuddy-gu/id6779658138). Apple listed 2.0 on November 28. The exact store binary was not matched to a commit.

- **Native first.** Keep the [illustrated catalog](../mobile/src/data/art.generated.ts) of 218 subjects, 207 with both styles, 26 letter pairs, ten digits, 27 lessons, custom words, photos, local speech, five drawing tools and saved work. Preserve precise controls for older artists.
- **Web second.** The browser has 54 templates, family activities and printable worksheets. At 390 × 844 the first pictures began about 600 pixels down the picker, below a repeated surface choice and filters. Move pictures up when the native experience has proved itself.
- **Paper today.** [Camera Lock](../mobile/src/features/paper/PaperScreen.tsx) prevents accidental edits. It cannot follow a sliding page. The [web detector](PAPER_TRACKING.md) estimates a rotated rectangle. The [test build](../mobile/eas.json) uses a horizontal AR plane. The earlier marker mode lives in a separate flow.
- **Evidence.** The December review passed `npm run check`, 12 Chromium suites and all 20 finish-and-reopen cases in both Chromium and WebKit. Browser fixtures used synthetic camera frames. Earlier iOS simulator work used a table stand-in. Physical alignment, child comfort, audible prompts and assistive interaction still need a real device.

## Delivery order

| Phase | What a family can try | Decision before moving on |
| --- | --- | --- |
| 1. Trust | Change the paper setup, interrupt it and retry. Reopen an older drawing. | No stale lock, overwritten work or surprise data collection. |
| 2. First drawing | Scribble from Home, color a fish, follow a lesson and find the saved result. | Pass K1–K3. Keep this improvement releasable independently of AR. |
| 3. Side-view experiment | Compare the same drawing overhead, at an angle and in a corrected view. Try it without the camera. | Use P1–P2 to choose a comfortable setup or revise the approach. |
| 4. Follow the sheet | Place ordinary paper, move it, lose tracking, recover and save a photo. | Pass P3, the physical matrix and existing release checks for each supported configuration. |
| 5. Creative play | Turn the child's fish into a reef scene and return to add a friend. | Expand only if children voluntarily return. Keep quiet free drawing equally easy. |

Phase 3 can use the current Fish art without waiting for a new catalog. Phase 4 depends on a usable view in phase 3. Creative play can proceed even if tracking remains experimental.

## 1. Protect work and make setup trustworthy

- [ ] Reproduce [issue #52](https://github.com/Shimizu-Technology/tracebuddy/issues/52). Save an interrupted fade drag, constrain the guide when More opens during a gesture, and retain the latest setup across a failed write and rotation. Add regressions for each.
- [ ] Cancel abandoned placements in [Swift](../mobile/modules/tracebuddy-ar/ios/TraceBuddyARView.swift) as well as in the [screen state](../mobile/src/features/paper/paperLockModel.ts). Associate each pose with its attempt. After timeout, Done, reset or leaving, a late response must never make the next request succeed. Require a fresh measurement. Preserve intentional unlock and relock.
- [ ] Keep existing drawings, filled regions, photos, favorites, stamps, lesson progress and backups readable. Exercise upgrade, backgrounding, interrupted writes, duplicate, delete, restore and retry. Test with synthetic copies. A failed save must leave the canvas available.
- [ ] Keep camera frames, art, words and speech local. The [web analytics entry](../src/lib/analytics.ts) can enable autocapture and permit session replay with a configured key. The public bundle matched the disabled build after removing its build stamp in December. Remove or prevent activation in family builds and add a release check against the [published policy](https://tracebuddy-gu.netlify.app/privacy.html). Use anonymous in-person observations for the pilot.

## 2. Put the first mark within reach

**Start.** Default new users to Simple. Preserve the returning artist's choice. Put Just Draw, familiar pictures and recent work within easy reach. Show Simple and Detailed with the same subject. Give favorites a visible heart. Distinguish lessons from picture tiles with a demonstration badge. Keep On paper available from the selected picture. Photos, words, search and the full collection stay accessible.

**Draw.** Just Draw opens a genuinely blank document with no camera, setup or template. It stays blank behind the child's ink on reload, export, copy and restore. For younger artists try a broad crayon, visible Fill, colors, Undo, Redo and Done. Keep the other brushes, eraser, sizes and shades in easy reach. Give unsupported tools a clear alternative. Let a child temporarily hide every guide line without changing the ink or fill boundaries. Preserve pinch and turn without stray marks. Test finger, stylus and incidental palm contact.

**Learn.** Today the [first shelf](../mobile/src/features/learn/LessonShelf.tsx) opens a [read-only demonstration](../mobile/src/features/learn/LessonScreen.tsx). A child can hear “Draw” before ink is accepted. Show one short stroke, invite a turn automatically and keep the entire first stroke if they start early. Leave Replay, Trace, Copy and Skip available. Offer a spoken cue and a still example. No score or failure screen.

**Finish.** After a confirmed local save, show the drawing entering My drawings, with a still thumbnail under Reduce Motion. Offer a stamp, Keep drawing and Draw another. The [current finish sheet](../mobile/src/features/done/DoneSheet.tsx) makes Photos the primary action. Move export to an optional grown-up action. Show Retry on failure. Add a visible gallery preview, recoverable deletion and Draw on a copy for paper photos. Preserve the original when decorating a copy.

Keep child targets at least 64 points. Test recognizable illustrations with pre-readers, stable button positions, VoiceOver, large type and both orientations. [Research on physical development](https://www.nngroup.com/articles/children-ux-physical-development/) and [preschool interface symbols](https://www.sciencedirect.com/science/article/pii/S1071581916000380) informs the design. Observe real children before calling it intuitive.

## 3–4. Trace at an angle

First answer whether a child can follow the tip comfortably. Use the [four-corner experiment](DRAWING_PILOT.md) before investing in automatic detection. Keep the production flag off. Never advertise arbitrary angles or a phone lying flat beside the paper.

If the experiment passes, give the grown-up one illustrated setup instruction at a time. Find and confirm the sheet, fit the art, adjust the fade and start. Distinguish “Controls locked” from “Following paper”. If the tip disappears or the sheet is uncertain, pause, hide the guide and highlight the missing corner. Retain art and adjustments. Require confirmation after a jump. Provide manual setup, draw on screen and a spoken copy-along lesson without camera permission. Today only the [regular camera](../mobile/src/features/paper/PaperScreen.tsx) offers Snap. Add it to the [experimental AR flow](../mobile/src/features/paper/PaperLockScreen.tsx) by handing the camera back after tracing. Save only the guide-free still the user chooses to keep.

## 5. Let their art become the reward

Start with one optional reef. A child colors a fish, adds a silly tail and sees that exact drawing swim. Let them add bubbles, a sea turtle or a sea star. Keep the scene local and reopen it tomorrow. Replay their strokes or offer a still postcard. Frame paper keepsakes as they are. A family can invent a story without recording voices.

Test whether they choose another drawing without prompting. If they do, explore dinosaurs, a garden, space and a Guam scene with a proa sail, coconut crab or ko'ko' bird. Keep the child's marks intact. Defer more worlds, large art batches and Android tracking until the first experiences earn them. Leave out accounts, ads, streaks, public galleries, competitive scores and remote image processing.

## What informed the plan

These are published product descriptions. No competitor accuracy benchmarks were run.

| Reference | Idea to test in TraceBuddy |
| --- | --- |
| [Da Vinci Eye](https://davincieyeapp.com/anchor-examples/) | A visible detailed anchor can tolerate tilt. Explain when it is too small or hidden. |
| [Sketchar](https://sketchar.io/try) | Distinguish a fixed overlay from tracking and try a hands-free setup. |
| [PaperTrace](https://play.google.com/store/apps/details?id=com.gokhanaltinkilit.papertrace) | Use manual corner placement as a baseline and correction tool. |
| [Bini Drawing for Kids](https://apps.apple.com/us/app/drawing-for-kids-learning-apps/id908695341) | Make finishing playful using the artist's own marks. |
| [Draw and Tell](https://www.duckduckmoose.com/educational-iphone-itouch-apps-for-kids/draw-and-tell/) | Invite family storytelling with a simple question. |

## Ready to plan the build

Carry the agreed direction into a reviewed implementation spec. Start with phase 1 and a single Fish journey in phase 2. Include data compatibility, rollback and phase-by-phase acceptance in that review. Confirm the spec before opening implementation tickets. No new art, paid services or equipment decisions are needed to scope the first work. Decide camera angles, marker needs and the preferred view from hardware evidence. Record each tested build, supported combinations and any remaining limits before enabling AR.
