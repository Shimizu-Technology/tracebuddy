# Real-Device Testing Checklist

For the short family TestFlight check and kids' sessions, use the [family test kit](FAMILY_TEST.md).

Automated viewport checks are useful, but TraceBuddy needs real camera testing on actual phones/tablets because camera permissions, HTTPS, development/TestFlight build behavior, stands, lighting, and browser/native camera differences are the core product risks.

## Preflight

- Deploy to an HTTPS URL, such as Netlify or Vercel.
- Open the HTTPS URL directly on the test device.
- Have blank paper, a pencil, and a stable stand ready.
- Test with enough light and without strong glare.

## Device matrix

Minimum recommended matrix:

| Device | Browser | Required? | Notes |
|---|---|---:|---|
| iPhone | Safari | Yes | Primary iOS phone path |
| iPad | Safari | Yes | Best expected tracing device |
| Android phone | Chrome | Nice to have | Confirms non-iOS behavior |
| Desktop/laptop | Chrome | Nice to have | Development sanity check |

## Automated checks before real-device testing

Run locally:

```bash
npm run check
npm audit --audit-level=high
npm --prefix mobile audit --audit-level=high
```

After `npm run build`, with the production preview running (`npm run preview`):

```bash
npm run check:viewports
npm run check:storage
npm run check:offline
npm run screenshots
```

## Web manual scenarios

### 1. First load

- Open the deployed HTTPS URL.
- Confirm the welcome screen appears quickly.
- Confirm the page has no horizontal scrolling.
- Confirm nav buttons are tappable.

Pass if the app feels usable without zooming or layout glitches.

### 2. Template picker library

- Tap Pick a picture.
- Confirm the picker shows two compact template cards per row on a phone.
- Scroll through the larger template library.
- Try category filters such as Animals, Ocean, Magic, Vehicles, Letters, Island, and Seasonal.
- Confirm Upload your own remains easy to find.
- Type a custom name/word/phrase and confirm it opens in the selected camera or screen mode.

Pass if browsing feels quick and templates are easy to scan without zooming.

### 3. Built-in drawing tracing

- Choose Island Turtle, Happy Flower, or another built-in template.
- Allow camera access.
- Confirm the live camera appears.
- Align the overlay over paper.
- Adjust opacity, size, and rotation.
- Lock the overlay.
- Try tracing for 3-5 minutes.

Pass if the overlay stays aligned when the device and paper remain still.

### 4. Uploaded image tracing

- Upload a simple local image.
- Confirm the trace header uses the uploaded file name.
- Confirm the image stays local in browser storage and remains available through Previous Work after a reload.
- Adjust and lock the overlay.

Pass if upload works and the UI no longer labels the uploaded image as a built-in drawing.

### 5. Uploaded image cleanup

- Upload a photo with a visible background.
- Open Adjust drawing.
- Try Original, Cut background, and Line art.
- Adjust Background sensitivity and Line detail.
- Confirm cleanup updates the overlay without uploading the image.
- Confirm Original restores the unprocessed upload.

Pass if at least one cleanup mode makes a real family photo easier to trace without confusing the child or parent.

### 6. On-screen practice

- In the picker, choose On-screen practice.
- Open a built-in drawing.
- Trace over the light guide with a finger, stylus, or mouse.
- Switch marker colors and brush sizes, then color inside the guide.
- Use Undo and Clear.
- Switch back to Camera trace.

Pass if practice mode feels usable without a paper/camera setup and does not ask for camera permission.

### 7. Camera fallback

- Block camera permission.
- Confirm demo mode appears.
- Confirm controls still work.
- Tap Retry camera after changing browser permission.

Pass if blocked/unsupported states are understandable and recoverable.

### 8. Paper detection and tracking

- Put bright paper on a darker table.
- Tap Find paper.
- Confirm the paper guide appears around the sheet.
- Tap Track paper.
- Move the device slightly or shift the paper a small amount.
- Confirm the overlay follows the detected sheet without excessive jitter.
- Try again on a white/light table to document failure behavior.

Pass if tracking helps with small shifts under good lighting and fails gracefully when contrast is poor.

### 9. Mobile controls

- Open trace mode on a phone.
- Tap Adjust drawing.
- Confirm controls open as a bottom sheet over the camera.
- Test quick size, rotate, opacity, lock, paper detection, and nudge controls.
- Tap Hide controls.
- Drag the overlay after changing size/rotation and confirm the adjusted size/rotation persists.

Pass if setup controls are usable without scrolling away from the camera view.

### 10. Lock and nudge controls

- Drag the overlay.
- Tap Lock.
- Try dragging again.
- Use nudge controls while locked and unlocked.
- Tap Reset overlay.

Pass if lock prevents accidental drag movement and controls remain clear.

### 11. Screen sleep behavior

- Enter trace mode.
- Leave the app open during a tracing session.
- Watch whether the screen dims or sleeps.

Pass if supported browsers keep the screen awake. Note browsers that ignore Wake Lock.

### 12. Offline shell behavior

- Load the deployed app once while online.
- Turn off network.
- Reopen the app.
- While online, visit Privacy or Support, then repeat the offline root-app load.

Pass if the complete cached app shell loads and a static page never replaces the offline root app. Camera still depends on device/browser permissions and HTTPS context.

## Native mobile app scenarios

### Paper Lock release gate

Use the [short TestFlight checklist](PAPER_LOCK_TESTFLIGHT_CHECKLIST.md) to run and record this gate. The limits and matrix below remain the source of truth.

Paper Lock must be evaluated on physical AR-capable hardware. The Simulator can prove only that the native module links and the fallback UI works.

- Print a calibration page with corner crosses and a 10 mm grid. For Marker Lock, print the in-app marker at 100% scale and verify the square is 50 mm wide.
- Test Letter and A4 in portrait and landscape, on dark and light tables, under ordinary indoor light.
- Run ten Surface Lock and ten Marker Lock attempts on the oldest supported non-LiDAR iPhone available and a supported iPad. Add a current iPhone and LiDAR device when available.
- Require at least 9/10 Surface Lock attempts to show a placeable guide within five seconds in normal conditions, and 9/10 marker attempts to recognize a fully visible marker within three seconds.
- After parent confirmation, target registration error at four measured points is no more than 8 mm for Surface Lock and 5 mm for Marker Lock.
- On a stable stand, target peak-to-peak jitter is no more than 3 mm over ten seconds.
- Move the device 10–20 cm and tilt it about 20 degrees. After settling, target residual error remains within 8 mm for Surface Lock and 5 mm for Marker Lock.
- Run a ten-minute trace with no crash, freeze over one second, or serious/critical thermal state. Record battery change.
- In Marker Lock, cover the marker with a hand or pencil for 2–3 seconds. The guide must hide, the UI must leave the safe locked state, stop/prevent child mode, then recover or offer Reset within eight seconds.
- Surface Lock is anchored to the table. It cannot detect a covered or moved page when world tracking stays normal; covering only the page may leave the guide visible and child mode available. Verify the parent guidance explains this limitation. A parent must stay with the child, stop tracing while the page is hidden, check alignment before continuing, and relock after page movement. Record page-coverage behavior separately; do not mark page-visibility detection as passed.
- Separately interrupt world tracking or frame delivery in Surface Lock. The guide must hide, the UI must leave the safe locked state, stop/prevent child mode, then recover or offer Reset within eight seconds. Run the same tracking/frame-loss safety check in Marker Lock.
- Slide the page 5–10 cm and rotate it 15 degrees. Marker Lock should follow when the marker moves with the page. Surface Lock must explain that it is table-anchored and require relocking.
- Background the app, open Control Center, rotate the device, and exercise iPad multitasking. Each interruption must recover within eight seconds or show a working Reset/Camera Trace path.
- Try dim light, glare, a white table, rapid motion, a partial marker, and a marker outside the frame. Each case must give specific guidance instead of silently showing a stale guide.

If those tolerances are not repeatable, change the product claim or default placement path before App Store release. Do not treat a visually convincing screenshot as measurement evidence.

### 1. Development or TestFlight launch

- Install an Expo SDK 56 development build or the latest TraceBuddy TestFlight build. The public App Store version of Expo Go is not compatible with this pinned runtime.
- For a development build, run Metro from `mobile/` with `npm run start` and open the project from the installed TraceBuddy build.
- Confirm the picker loads without redbox errors.
- Confirm category filters and template counts render.

Pass if the app opens quickly and the picker is usable in the installed build.

### 2. Native built-in tracing

- Choose a built-in template.
- Grant camera permission.
- Confirm the native camera preview appears.
- Drag the overlay while unlocked.
- Adjust opacity, size, rotation, and nudge controls.
- Lock the overlay and try dragging again.
- Tap Reset.

Pass if the native overlay controls feel at least as usable as the PWA controls.

### 3. Native local image tracing

- Tap Upload your own.
- Grant photo library permission.
- Choose a local image.
- Confirm trace mode opens with the selected image overlay.
- Adjust and lock the overlay.

Pass if local images stay on device and tracing still works without browser file input behavior.

### 4. Native on-screen practice

- Choose On-screen practice in the picker.
- Pick a built-in template.
- Trace with a finger or stylus.
- Switch marker colors and brush sizes, then color inside the guide.
- Use Undo and Clear.
- Switch to camera tracing for the same picture.

Pass if on-screen practice works smoothly and remains separate from the camera permission flow.

### 5. Native Previous Work and background saves

- Draw a stroke and background the app while the finger or Pencil is still down.
- Return to TraceBuddy, open Previous Work, and confirm the visible partial stroke was saved once.
- Resume it, add strokes and image stickers, background through both iOS `inactive` and `background` transitions, and confirm there is still one session card.
- Remove a sticker while autosave is active, leave Practice immediately, and confirm reopening never shows a missing-image placeholder.
- Hold Clear in Practice with a stroke under another finger, answer and decide; relaunch, open Recently Deleted and restore it. Then use Clear local work in the picker; relaunch and confirm sessions, Recently Deleted and app-owned images are gone.
- In 2.0, draw in a lesson, go to a later step and delete it from My drawings. Start the same lesson again and draw. In Grown-ups, open Recently Deleted and restore the older one with VoiceOver and the largest text, in both orientations. The lesson keeps its newer drawing and step, and one separate picture of the older work opens for coloring from My drawings. Close the app during Restore and try again: there is still only one.
- Simulate low storage if practical and confirm the visible status changes to Not saved with a working Retry action.

Pass if saves never duplicate, resurrect cleared work, silently fail, or lose the stroke under the finger.

### 6. Native export and permissions

- Add a local image sticker and save the finished canvas to Photos.
- Verify both photo selection and Add to Photos permission explanations are accurate.
- Deny each permission once and confirm the app remains usable with built-in templates.

Pass if export succeeds when allowed and denial has a clear recovery path.

### 7. Rotation and native session behavior

- Leave trace mode open for 5-10 minutes.
- Confirm the screen stays awake when supported.
- Watch battery/heat and camera stability.
- Compare against the PWA on the same stand and lighting.
- On iPhone and iPad, test portrait and landscape in Picker, Camera, and Practice.
- Rotate while a stroke is active, while autosave is showing Saving, and while the camera overlay is locked.
- On iPad, resize the app if multitasking is supported by the build and confirm controls remain reachable.

Pass if the app remains stable, saves correctly, and keeps essential controls reachable through every supported orientation.

### 8. One camera owner on iOS (#93)

On paper's ordinary preview and guide-free Snap now run on the native camera coordinator in `mobile/modules/tracebuddy-ar`, which also grants the camera to Stick to paper. These cases need a development build on hardware; the synthetic checks (`npm run check:paper-model`) cover the ordering rules only. Run the native ledger harness once with the command at the top of `mobile/modules/tracebuddy-ar/tests/CameraGrantLedgerCheck.swift`.

- On an iPhone or iPad without ARKit world tracking, open On paper: the preview shows, Lock works, and Snap takes, retakes, keeps and skips a guide-free photo. In the Simulator the table stand-in still appears and Snap still works.
- In a private build with `EXPO_PUBLIC_PAPER_LOCK=1`, switch between On paper and Stick to paper ten times quickly, including taps during the switch. Confirm the preview never freezes, no black screen remains, the subject and setup stay the same, and AR opens only after the preview stops. Close More mid-switch and confirm AR still waits for it.
- Start Stick to paper and immediately go back, background the app, or open Control Center. Confirm the ordinary preview returns and AR doesn't open later by itself. If "The camera is still busy" appears, confirm Try again and Back to the camera both work.
- Take a photo and, before review appears, background the app, pull down Notification Center, or receive a call. Confirm no review appears for that photo and that `Library/Caches/TraceBuddyCamera` holds no leftover file after returning.
- Turn Camera off for TraceBuddy in Settings, return, and confirm On paper and Stick to paper show the camera card with Draw on the screen and Open Settings, and no system camera prompt appears without tapping Turn on camera. Turn it back on and confirm the preview resumes.
- With "The camera is still busy" showing, turn Camera off in Settings and return. Confirm the camera card (Draw on the screen, Open Settings) and Close show straight away with no busy card over them, and that Stick to paper doesn't open later by itself. Do the same with the well-done card or a photo in review on screen.
- Tap Keep it and immediately open Control Center. Confirm review closes back to aiming, no success or failure message appears for that photo when you return, and Snap takes a new photo normally.
- Keep only the confirmed photo (#95). Tap Keep it and immediately swipe On paper away (or tap Keep it and open Control Center). Open My drawings. Two results are correct, depending on when the interruption lands: no drawing for that photo if it lands before publication starts, or the drawing, with its photo, if the record write was already underway and succeeds. You can't choose the order by hand; the gated cases in `scripts/paper-keep-check.ts` (`npm run check:paper-model`) control both: case 2 interrupts before publication, case 4 during the write. Either way there is never more than one drawing of that photo, and no drawing is missing its photo. Back on On paper, Snap takes and keeps a new photo once. With storage nearly full (or a failed save), Keep it shows "Couldn’t keep the photo" with Try again and Retake on the same photo; Try again keeps it once. Keep it and Back from aiming both return to the well-done card on the same picture, and Keep tracing returns to the ordinary preview. Check the review in both orientations at 390 and 1280 points wide with the largest accessibility text and VoiceOver: Retake and Keep it (or Try again) are reachable (the actions scroll in both orientations, and upright the photo stays visible), and the failure is announced once.
- Start the app for the first time held in landscape and open On paper. Confirm the first frames are already the right way up, also when you turn the device while the camera is still starting.
- Start Stick to paper and, while "Getting Stick to paper ready" shows, pull down Control Center and dismiss it straight away (or lock and unlock quickly). Confirm Stick to paper does not open by itself afterwards, the ordinary preview or the busy card returns, and Try again then opens it normally.
- Open the ordinary camera and pull down Control Center while the preview is still starting. Confirm no frames show behind it and the preview starts once you return.
- Take a photo or leave one in review, then get a phone call or open Siri and dismiss it at once. Confirm review closes back to aiming and no late photo appears.
- Hold the device in landscape on first launch and watch the first frames: no black preview stays up, and if the camera never shows frames the card offers Try again.
- When "The camera didn’t start" shows, confirm Stick to paper doesn't start from a More sheet that was already open, and that Try again brings back only the ordinary preview.
- In Stick to paper without camera permission, confirm Close returns to On paper with the same picture.
- Tap Stick to paper and, the moment the screen changes, lock and unlock the device (or pull Control Center down and up). Confirm Stick to paper never starts its camera, returns to On paper with the same picture and the preview running, and doesn't start AR when you come back later. A new tap on Stick to paper then works.
- Interrupt the ordinary camera repeatedly while it is starting (Control Center, a call, Siri), including on a cold start in landscape. Confirm the preview always ends showing frames or offering Try again, never a stuck black preview, and that switching to Stick to paper and back right afterwards also ends with a live preview.
- Open the private dev kit's "Open Stick to paper" entry and confirm AR still starts there without going through On paper.

### 8a. Drawing without the camera (#113)

`npm run check:camera-free` covers the routes and the permission rules with fakes. Start Metro with `EXPO_PUBLIC_TB2=1` (or use a build that enables it) — without that flag, the camera-free choices below are hidden. Check these on an iPhone and an iPad, in both orientations.

- On a fresh install, open the simple Fish On paper, tap Turn on camera and choose Don't Allow. Confirm "The camera is off" offers Draw on the screen, Follow step cards and Open Settings. Each of the first two opens the Fish in one tap, and no second camera question appears, also after leaving and choosing On paper again.
- Draw a few lines on the Fish, then More, Trace on paper instead. With the camera off, confirm Back to your drawing returns to the same lines. Then open More, Trace on paper instead again, choose Follow step cards, then Close, and confirm it returns to the same lines too.
- Finish the Fish lesson, tap Color it, add color, then trace on paper with the camera off. Confirm Back to your drawing is the only drawing choice (Open Settings is still offered), and the color is intact. Also confirm that opening the finished Fish from the Picture sheet On paper with the camera off offers Follow step cards and opens Step 1 without resetting the finished Fish lesson.
- If a lesson drawing is changed elsewhere and saved as a copy (Save a copy), then Trace on paper instead is opened with the camera off, confirm Follow step cards is offered (because the live drawing underneath is the copy, not the lesson's saved slot).
- Open a picture without step cards (the detailed Fish, a word, a photo). Confirm the card says so and Draw on the screen still works.
- Tap Open Settings and come back without changing anything: the same card, no system question. Then turn Camera on and come back. iOS may close an app when its camera setting changes: if TraceBuddy is still on the card, the preview must start; if it reopened at Home, choosing On paper must go straight to the preview, and the drawing must still be in My drawings.
- With VoiceOver and the largest accessibility text, confirm the card's title is announced once, every button can be reached by scrolling, and Close stays visible above the card. In the step cards, turn read-aloud off and confirm the steps still work with Next and Close.
- Repeat the switch and photo cases in landscape, with Larger Text at the largest accessibility size and with VoiceOver: the waiting, busy and camera cards scroll to their buttons, each card's title is announced once, and no locked control is reachable.

Pass if only one camera runs at a time, no stale frame or photo appears, every failure has Try again or a way back, and no cancelled photo or switch comes back.

### 8b. On paper setup (#52, #156)

`npm run check` covers these with fakes: the fade drag counts as an edit from its first touch, as On paper wires it (`scripts/paper-lift-check.ts`, `scripts/paper-sync-check.ts`), More opening during a two-finger gesture keeps the guide above the card (`scripts/paper-lift-check.ts`), a failed save then a turn there and back shows the newest edit (`scripts/paper-session-check.ts`), and the VoiceOver box stays on the dashed frame through drags, pinches, turns, More's lift and a new layout (`scripts/paper-sync-check.ts`). Check these on an iPhone and an iPad, in both orientations, in a TestFlight build from the `production` EAS profile, where Stick to paper is off. Don't use `testflight-2` for these steps: it turns on Stick to paper (`EXPO_PUBLIC_PAPER_LOCK=1`), so On paper shows it on supported hardware. The Paper Lock line at the end is the exception: it runs in a private build with Paper Lock turned on.

- [ ] Over real paper, line the guide up with the page edges and trace for a minute. It stays where you put it.
- [ ] Deny the camera, allow it in Settings and come back. The preview starts without a second system question (see 8a for an app that iOS reopened at Home).
- [ ] With VoiceOver on an iPad, drag the guide off to one side, make it smaller and turn it. Explore by touch: the focus box sits on the guide, not where the page started. Open More so the scene lifts or shrinks, and explore again: the box is still on the guide.
- [ ] Child mode with VoiceOver: before Lock, and again after unlocking, the guide's adjustable actions (size and turn) and the fade work, and each change is announced. After Lock, nothing on Home or behind On paper can be reached. The fade slider is gone, the guide is read as locked, and swiping up or down or using the actions rotor on it changes nothing. To unlock with VoiceOver on, double-tap **Locked** and confirm **Unlock**; holding is turned off while VoiceOver runs. Then turn VoiceOver off: holding the badge unlocks, and a short tap shows "Hold to unlock". An edge swipe as Lock starts doesn't leave the screen.
- [ ] In landscape, the Lock and nudge haptics play, the screen stays awake while tracing, and two-finger pinch and twist work. On an iPad, start a two-finger gesture and open More with the other hand: the guide stays above the card.
- [ ] Start a fade drag and send the app to the background before lifting your finger. Reopen On paper: the fade is the one you left.
- [ ] Paper Lock stays off (`EXPO_PUBLIC_PAPER_LOCK`). Before it is turned on, in a private build with it on, run the whole [Paper Lock release gate](#paper-lock-release-gate) and the cancelled placement cases below, including a cancelled placement that must not be reused by the next Lock.

#### Cancelled placements in Stick to paper

A cancelled placement must lose all authority on the phone and on the screen. The synthetic checks (`npm run check:paper-model`, `scripts/paper-placement-check.ts`, `scripts/paper-placement-race-check.ts`, `scripts/paper-placement-order-check.ts`) cover the orderings, including events recorded on ARKit's delegate queue before the main thread sees them, with the real JavaScript and the Swift placement ledger. These cases need a private development build with `EXPO_PUBLIC_PAPER_LOCK=1` on an AR-capable iPhone or iPad over real paper. For each case, start with the guide previewing on the paper, then:

- **Placing gives up.** Lock, then at once point the phone away from the table or cover the camera so placing stops (the six-second timeout itself is covered by the synthetic check). Point back and confirm the guide is not shown locked where it was. Move the phone to a new position, wait for the guide to preview there, and Lock once: it locks at the new position.
- **Done.** Lock, then press Done straight away (before "Locked. Time to trace!"). Choose Keep tracing. No locked guide remains, Lock waits for a fresh preview, and the next Lock places from where the phone is now.
- **Reset.** Lock, then Start over. Repeat after unlocking from child mode. The old placement never returns.
- **Leaving.** Lock and go back to On paper before it finishes, then open Stick to paper again. Nothing is locked on arrival.
- **Losing the session.** In child mode and again after unlocking, open Control Center or background the app for a few seconds and come back. Child mode ends, the guide is no longer locked, and Lock places afresh.
- **Late answer.** Lock with a slow, shaky hand so placing takes a moment, press Done, Keep tracing, move the phone and Lock again. Only the new position locks. The first attempt never takes over.
- **Intentional unlock.** Lock, hold to unlock and Lock again without moving anything. Child mode returns with the guide exactly where it was. Then unlock, cover the camera briefly, uncover it and Lock while the old guide is still on screen (no fresh preview yet): that stale relock never starts child mode, the status asks you to check the guide and lock again, and it never reuses the old placement. If the guide has already reappeared as a fresh preview before your tap, that tap is a fresh Lock: it places from the new preview and enters child mode, which also passes.
- **Tap during a miss.** With the guide previewing, press Lock while sweeping the phone off the paper and straight back. Nothing locks on the returning surface: Lock needs a new tap on the new preview.
- **Frozen frames.** In child mode, cause a brief camera stall (for example, pull down Notification Center partway and release it at once). If the status says tracking frames stopped, the old guide does not come back on its own and Lock places afresh.
- **Dev kit.** In the private Paper Lock (Beta) dev kit, try Marker Lock: press Lock to paper as the marker leaves view, then show it again. Nothing locks until you press Lock again. Then press Lock to paper twice quickly while the marker slips out of view for a moment: neither tap locks when it returns, the status asks for the marker, and one more Lock after it returns places.
- **Relock straight after a stall.** Unlock, cover the camera for about a second, uncover it and Lock at once, before a fresh preview appears. That relock never starts child mode, not even for a moment: the status asks you to check the guide and lock again. A tap made after a fresh preview has appeared is a fresh Lock and may place and enter child mode from that preview.
- **Interruption that ends at once.** In child mode, open and close Control Center as fast as you can, several times. Each time the guide is no longer locked, the camera comes back on its own without Start over, and Lock places afresh. The status never stays stuck on tracking needs a moment once the camera is steady.
- **Tracking breaks while locked.** In child mode and again after unlocking, cover the camera or shake the phone until the status says tracking needs a moment, then hold still. The old guide never comes back on its own: the status asks you to check the guide and lock again, and Lock places afresh.
- **Without a preview.** Aim at a blank wall or the ceiling. Tap the dimmed Lock button and check that it repeats the current status without starting child mode.
- **Losing the preview during Lock.** Start with the guide visible over a table. Press Lock as you move away. If the phone accepts the tap and the next observation misses the table, expect “Couldn’t find the paper. Try again.” If the preview expires before the tap reaches the phone, expect the reminder to check the guide and lock again. Neither case should lock automatically when you return to the table. Confirm the next tap works. The placement tests distinguish the two event orders when device timing makes them hard to separate.
- **Camera permission returns.** Turn camera access off in Settings while Stick to paper is open, come back, allow access again from the card and Lock. It places without Start over.
- **Close while placing.** Lock and press Close at once. The screen goes back to On paper, even if the guide finishes placing at the same moment. Child mode never starts.
- **Lock right after a stall.** With the guide previewing, cover the camera for about a second and press Lock the instant you uncover it. The guide never locks for a moment and then drops: the status says tracking frames stopped, and that message stays while frames are stopped. Once frames resume with limited tracking, follow the current advice about movement or lighting. The next Lock on a fresh preview places.
- **VoiceOver during Lock.** Interrupt tracking as you press Lock. Listen for the instruction to check the guide and lock again. Repeat with steady tracking and a genuine miss to hear the separate message about finding the paper. If the camera fails, check that its recovery instructions stay visible.
- **Marker child controls.** In the private dev kit, hide the marker as you press Start child trace. Find it again and lock. The controls stay available until you explicitly start child tracing again.
- **Steady relock.** Unlock and Lock again several times without moving anything, at a normal pace and quickly. Each relock is confirmed within a moment, the guide stays exactly where it was, and the status never sits on placing.
- **Loss just after a confirmation.** Unlock, press Lock and cover the camera at the same moment, ten times. Each try goes one of two ways, and both pass. If the phone lost the hold before the screen admitted the relock, child mode never starts: no "Locked. Time to trace!" message, no haptic tap, and the status asks you to check the guide and lock again. If the phone still held it when the screen admitted it, the lock message and haptic are valid; the loss that follows must then end child mode at once, with the guide no longer locked and a request to lock again. Fail only if child mode stays on, or the guide stays locked, after the camera is covered.
- **Marker guidance.** In the dev kit's Marker Lock, lock, then hide the marker. The status asks for the marker and keeps asking until it is back. Lock to paper stays dimmed meanwhile (it is disabled while locked and after the marker is missed, so pressing it tests nothing). Show the marker again: once a fresh marker preview appears, Lock to paper works. To check the guidance after a refused Lock, press Lock to paper on a marker preview, while it is still enabled, just as the marker leaves view: nothing locks, and the status asks for the marker until it is back.
- **Tracking failure.** If ARKit reports that tracking stopped (Paper Lock could not start or a tracking-stopped message), nothing locks and child mode doesn't start, even if the camera picture looks normal. Start over restarts it and the next Lock places.

Pass if no cancelled placement ever reappears or enters child mode, every waiting state says what to do next, and an intentional unlock and relock still works.

### 9. Find the right drawing tomorrow (#106)

Verify on a real iPhone (~390 pt width) and iPad (~1280 pt landscape) in both portrait and landscape, at default text size and iOS Larger Accessibility Sizes (200%+), and with VoiceOver enabled:

- **Reopen all three destinations after relaunch (and the next day):**
  - Save an ordinary drawing (with strokes and a Done stamp), draw partway through a lesson (for example Fish step 2), and keep a snapped paper keepsake photo.
  - Force-quit and relaunch TraceBuddy (and repeat on a later calendar day).
  - From Home (`Keep going` and the `My drawings` preview) and from `My drawings`, reopen each item:
    - The unfinished lesson opens directly in the lesson player at its saved step with prior strokes intact (no flash of the ordinary Draw screen).
    - The ordinary drawing opens in Draw with its saved strokes, guide opacity, and stamp intact.
    - The paper keepsake opens in the photo viewer with the saved photo, `Save to Photos`, `Trace again`, and `Close`.
  - Confirm yesterday's drawings show their saved date rather than `Just now`.
- **Favorites, search, and return paths:**
  - Heart a subject on Home, enter a search query, open `My drawings` or a drawing, and press `Back`.
  - Confirm favorites survive relaunch and reopen, `Back` returns to the exact collection that opened the item (`Home` or `My drawings`), and Home's search query stays intact on return.
- **Distinct states and Retry:**
  - Open `My drawings` on a fresh install: verify the empty state explains how to start (`Pick a picture`).
  - Confirm loading shows `Loading your drawings…` with `Back` reachable.
  - Exercise an unreadable-item fixture and a failed-load / low-storage condition if available in a test build: confirm unreadable-item and failed-load messages are distinct, saved photos are never deleted, and `Try again` stays in `My drawings` without jumping to Home or flashing empty.
- **Canceled actions and discarded photos:**
  - In `On paper`, snap a photo and tap `Retake`, or leave review before keeping it; in `Drawing options`, release `Delete` early or cancel the confirmation.
  - Relaunch and confirm no discarded photo or canceled action ever appears in Home or `My drawings`.
- **390 pt / 1280 pt layout, large text, and VoiceOver:**
  - Switch to Larger Accessibility Sizes (200%+) in portrait and landscape on iPhone and iPad.
  - Confirm `My drawings` stacks its header and adjusts columns (1 column on 390 pt phones) so captions never clip, `Keep going` and `My drawings` cards on Home wrap cleanly, and `PaperKeepsakeScreen` scrolls its buttons beside/below the photo so `Close`, `Save to Photos`, and `Trace again` remain reachable.
  - With VoiceOver on, swipe through Home `RecentWork`, `My drawings` tiles, `DrawingMenu`, and `PaperKeepsakeScreen`: confirm each tile announces its title, lesson/photo type, date, and the custom `Drawing options` rotor action, and that error/recovery notices announce politely with reachable `Try again` and `Go back` controls.

Pass if every saved picture reopens at the right screen after relaunch and the next day, favorites and return paths survive, discarded photos never return, and every control stays reachable under large text and VoiceOver.

### 10. Fish from the side, private trial (#114)

Build with `EXPO_PUBLIC_TB2=1 EXPO_PUBLIC_SIDE_FIT=1`. The flag is off by default; without it there is no card on Home and `/side-fit` goes Home. With it, the card sits right under Just Draw. Use an iPhone 15 Pro Max, an iPad mini 6 and an iPad Air 4.

- [ ] Open "Fish from the side" on a fresh install: no camera question before the camera step. Deny it, use Open Settings, allow it, and return.
- [ ] Tape down Letter paper, stand the phone as shown, and confirm all four corners are in the picture. Repeat with A4, Wide pages and both hands. Note the height that worked.
- [ ] Mark the corners with the magnifier: it shows the live paper under the finger, and the mark lands where the cross was. Time the setup; the goal is under 60 seconds.
- [ ] Check the guide against a printed page with nine marked points. Note the largest error in millimetres near and far.
- [ ] Drag one wrong corner; the other three stay. Try crossed and cut-off corners and read the reason.
- [ ] Move the paper, then the phone: the Fish stays put on the screen and Refit starts over.
- [ ] Put the first corner down: the picture doesn't refocus under the finger, and the corner marks land sharp. Watch for the picture shifting as a hand moves over the page (focus should hold). Afterwards, open On paper and Snap: both focus normally.
- [ ] The picture and "Mark corner 1" are ready together: the screen never stays on "Starting the camera…". Go Back to the stand step and Next again, five times.
- [ ] Turn the device, including straight from one side to the other and upside down: the picture stays upright and the screen says the phone turned. Use iPad split view. Take a call, lock and reopen: one camera, and the fit is kept but asks to be checked.
- [ ] Cancel, close the app, and reopen: no old fit returns. Put the app away with two corners marked: they are kept, with a Refit button.
- [ ] Repeat with VoiceOver (place and nudge each corner) and with the largest text size.

#### Angled and Upright (#115)

Use the same fit for both views, on an iPhone 15 Pro Max, an iPad mini 6 and an iPad Air 4. Record each device, paper size and page direction separately. Swap which view goes first.

- [ ] After the fourth corner the page opens in Upright: flat, whole, the right way up and live. Its left edge is the paper's left edge, and writing on the paper reads normally. Switch to Angled and back ten times; the Fish stays on the same spot of the paper.
- [ ] Nine points: put the pencil's tip on each cross of the printed nine-point page, in Angled and then Upright. Write down the gap in millimetres between the tip and the drawn cross or line, for the near, middle and far rows. Goal: 2 mm or less near and middle, 3 mm or less far, in both views. Repeat for Letter and A4, tall and wide.
- [ ] Repeat a near and a far point with the device upright, on each side, and upside down where the device allows it, refitting each time. Left stays left every time.
- [ ] Raised hand: hold the pencil with the hand 3 to 6 cm above the page. In Upright the hand and the pencil's shaft look stretched away from the camera, which is expected. The tip on the paper must still sit on its cross. Note whether the stretched hand hides the line or distracts the child, and compare with Angled.
- [ ] Far edge: draw a 1 mm pencil line and a crayon line along the far edge. Note whether each is still clear in Upright, and the phone's height and tilt.
- [ ] Focus holds: with Upright on, wave a hand over the page for 30 seconds, then rest it near the lens. The picture doesn't refocus, zoom, or change lens, and the nine points haven't moved.
- [ ] Smoothness: draw quickly for a minute in each view. Note any delay or dropped frames. Trace for ten minutes and note heat.
- [ ] Turning the device (#182): with Upright live, turn the device to each side and back ten times, quickly, and a few times while drawing. Not even for a moment is a frame drawn turned the wrong way, mirrored or stretched. The page leaves Upright or waits, then comes back the right way up.
- [ ] Pause in each view: the picture stops at once and says Paused. Move the pencil: nothing changes on screen. Continue shows the live page. Refit asks first. Paused, open Control Center or take a call: you come back to "Is the Fish still on the paper?", live and not paused.
- [ ] Nothing notices a hidden tip or a moved page by itself. Slide the paper 1 cm: the Fish doesn't move and no message appears. Refit fixes it.
- [ ] Choose "Trace from above instead", trace on On paper, take a Snap, and come back: one camera at a time, On paper's preview fills the screen and focuses as usual, and the side fit asks to be checked in the view you left.
- [ ] Choose Angled, leave with Back, close the app and reopen: the same corners and Angled. Done or Cancel, then reopen: no fit.
- [ ] VoiceOver reads "View, Angled" and "View, Upright" with which one is selected, and says which page shows after a switch. With the largest text, Pause and Refit are right under the title in both orientations.

#### Check the page before tracing (#117)

Only one position finds the page by itself: an iPhone by the near corner opposite the drawing hand, standing upright (the whole 4:3 Wide picture), Letter paper standing tall, Upright view. Every other position goes straight to marking corners. These checks wait for the family study (#116) and the pre-release device pass. Record lighting, desk colour and paper for each run.

- [ ] From the stand step, Next opens "Check the page". On an iPad, with A4, a wide page or Angled chosen, it opens corner marking instead.
- [ ] Plain desk, one sheet: the outline lands on the paper's edges within 2 mm all round, and Near and Far sit just inside the near and far edges. Time it from Next to the four ticks; the goal is under 60 seconds including Use this page.
- [ ] Empty desk: "No paper in the picture", and Use this page never becomes available. A wood-grain desk, a patterned cloth and a white desk each get a run.
- [ ] A book, a tablet or a second sheet beside the paper: "More than one rectangle". A sticky note on the page does the same.
- [ ] Phone too low, so a corner is cut off: "Part of the page is cut off". Raise it and the page is found.
- [ ] A square sheet, or a page turned wide: "Not sure this is the page".
- [ ] Slide the paper 1 cm after ticking: the ticks clear and the page is checked again. Hold a hand still over the page for 3 seconds: the check says "Looking again" and Use this page waits.
- [ ] Lighting: daylight, a desk lamp from the drawing side, a dim room, and a strong shadow across the page. Note any wrong outline.
- [ ] Pencil occlusion: with a hand and pencil resting on the page, note whether the page is still found, and whether the outline moves.
- [ ] Swap near and far puts Near by the child's edge again when it was wrong. Mark the corners myself starts from the found corners, and dragging one keeps the Fish where it was put. The tracing step says "Keep the paper and phone still", never "Following paper".
- [ ] Open Control Center, take a call and put the app away while on "Check the page": coming back looks again from nothing. Go Back from "Is the Fish on the paper?": the page is looked for again. Close and reopen after Use this page: the page is looked for again, with the hand, fade and view kept.
- [ ] VoiceOver reads each tick as a switch, on or off, and "The page the app found, with a Near dot and a Far dot". With the largest text, Use this page and Mark the corners myself stay reachable in both orientations.

#### Pause safely and let a grown-up check again (#118)

Tracing locks only at the same qualified position as the page check (iPhone, Letter standing tall, Upright, the phone standing upright), whether the corners were found or marked by hand. Anywhere else tracing works as before. The lock is Stick to paper's: hold it for 1.5 seconds, or with VoiceOver double-tap it and answer Unlock. These checks wait for the pre-release device pass and the family study (#116).

- [ ] Tap Looks right: the panel shows only Pause and the lock. There is no Back, Done, Refit, fade, view or "Trace from above". Swipe from the left edge and open a TraceBuddy link from Notes: nothing leaves the screen. A swipe makes the panel say "Hold the lock to unlock first".
- [ ] A child taps Pause: the Fish disappears at once and the picture shows the pause sign and the grown-up, with "Paused. Ask a grown-up to check the picture." Tap the picture, tap the lock, wait a minute, and move the paper: nothing brings the Fish back.
- [ ] While tracing (not paused), open Control Center, take a call, lock the phone, go to the Home screen and come back, each on its own run. Each time the Fish is gone and the screen is paused and locked on return. Repeat while already paused.
- [ ] In Settings, turn Camera off for TraceBuddy while tracing, then turn it back on. The screen stays paused and locked, never the "Use the camera" page with its way out. Start another camera app to make the camera fail: the same. Then hold the lock while that app still has the camera: "The camera didn’t start" offers Try again, "Trace from above instead" and Cancel, and each one works.
- [ ] While tracing in Upright, make the upright page fail (a test build that stalls the renderer, or a thermal or memory warning): the screen pauses and hides the Fish instead of showing the Angled picture. After Unlock the check says "The upright page didn’t open". Looks right then traces in Angled, unlocked. Tap Upright there: it goes back to "Is the Fish still on the paper?", and Looks right locks tracing again. Choosing Upright while tracing unlocked in Angled does the same.
- [ ] Turn the phone on its side while tracing: paused and locked. Turn it back: still paused.
- [ ] Hold the lock: a fresh live picture with the Fish, titled "Is the Fish still on the paper?". Check that Looks right locks tracing again; Refit marks the corners again with the paper, hand, fade and view kept; "Trace from above instead" opens On paper; "Back to pause", Back and the phone's Back each return to the locked pause.
- [ ] A found page: after Unlock the page is looked for again ("Check the page") rather than kept, and "Back to pause" stops the look.
- [ ] VoiceOver: the paused picture reads as one image with the words above, and nothing behind it ("Starting the camera…", "Getting the upright page ready…") can be reached. A double-tap on the lock asks "Unlock the controls?" with "The buttons come back so a grown-up can check the picture.". "Stay locked" keeps the pause, and Unlock opens the check. A hold does nothing while VoiceOver is on. Only Pause and the lock can be reached while locked.
- [ ] At the largest text, on iPhone upright and on its side, Pause and the lock sit at the top of the panel, above anything that scrolls. The paused picture and its words fit the camera view below the status bar, also after coming back from the background; any words that don't fit scroll rather than being cut off.
- [ ] After Unlock, choose "Trace from above instead" (or "Draw on the screen instead" when the camera is off) and come back: the screen is an ordinary check, with no "Back to pause", and Back steps back. On an iPad, tracing doesn't lock: check the usual controls.
- [ ] Cancel from the check after Unlock: the screen leaves and does not lock again. Force-quit while locked and reopen the trial: it starts unlocked at "Is the Fish still on the paper?" (or "Check the page" for a found page), for a grown-up to check, as before #118.

#### Follow a moving page (#119)

Following happens only for a page the app found and a grown-up confirmed, traced locked at the qualified position (iPhone standing upright by the near corner opposite the drawing hand, Letter standing tall, Upright view), on a build with `EXPO_PUBLIC_SIDE_FIT=1`. Corners marked by hand, an iPad, A4, a wide page and Angled stay fixed: "Keep the paper and phone still". While following, the native view tracks the sheet in every camera frame (Vision's rectangle tracker) and draws the Fish in that frame's own GPU pass, so the Fish and the picture under it are always the same frame. The limits are the spec's and live in `TraceBuddyPageFollow.swift`. Once a frame has shown, its pixels can't be taken back: Metal reports a presentation only after the drawable is on the screen. So this is the guarantee. 100 ms is the limit for whether a pair may be drawn with the Fish. It is estimated when the pair is judged, with any wait for a drawable counted in its age, and estimated again on the clock once the pass is encoded, just before it is committed; a pair that would by then be over 100 ms old, or reach the screen at or past 75 ms, is not committed. If the screen reports that a pair it is showing was over 100 ms old, that pair gets no tracking credit, and the page is covered at once, even if the redraw without the Fish is stalled: the cover is a picture laid over the Metal layer, which needs no drawable. The cover shows the latest usable, screen-confirmed page without the Fish for the current showing and turn. It uses black only while that image is unavailable. If a usable image becomes available while the cover is up, it replaces black on the next native view update. The 50 ms hide and the 75 ms pause run on the screen's actual presentation clock, from when it reported showing the last trusted pair, never on estimates. An update is missed at 50 ms (1.5 periods at 30 Hz) and the Fish hides. Only a fresh pair shown strictly before 75 ms (`selfRecoveryMs`) brings it back on its own. A pair that could only reach the screen at or past 75 ms is skipped, and the deadline itself pauses on time. A loss, an invalid fit, a correction over 3 mm at any of nine points (a jump), a gap of 75 ms or more, or no first pair within a second pauses for a grown-up (#118's protected pause). Screen reports are applied in one step with a check that the showing, turn, session and run that drew the pair are all still current, and a report about an older presentation than one already applied is ignored. Only a report for the current showing and turn raises, replaces or lifts the cover. The cover is one state per showing and turn (Visible, Hiding while a page without the Fish is on its way, Covered), and every step that can change it carries the showing and turn it was asked for: the page kept, the screen's report, a redraw asked for again and the view's picture. The view reads the cover and its page when an update arrives, so an update for an earlier showing or turn never puts up an old cover or an old page. Turning away and back counts as a new turn. A showing opened while a Fish drawn for an earlier showing may still reach the screen starts covered, black, until a page of its own shows. A Fish already drawn when Pause, Unlock or a new run is asked for is never committed: the commit checks the run asked for at that moment, not the run the follow queue still holds. A report for an earlier turn never raises the new turn's cover, so a Fish shown late for that turn can stay on the native layer until a current pass replaces it. That relies on the screen around it: a turn makes the fit not match, which takes the native upright page away and pauses tracing (#218 re-check 4). `npm run check:page-follow` drives every timing case through fakes and measures the per-frame work on a Mac: the target is one 60 Hz refresh (16.7 ms) for tracking, judging and the pass; an M1 Max measures about 9 ms (8 ms of it tracking 1080 × 1440 frames). On a shared runner (CI's macOS `native` job and a busy Mac) the check fails only when the best of three rounds has a 75th percentile over the 100 ms age limit (room for about ten stalled frames a round; a slowdown in a quarter of the frames or more fails it), and it reports the median, 75th and 95th percentiles; the one-period gate (33.3 ms) runs with `TRACEBUDDY_FOLLOW_BUDGET=stable` on an idle Mac. With `TRACEBUDDY_NATIVE_STRICT=1` the timed path must include the renderer and the Fish. The deadlines run on a queue of their own, so a dropped frame or a stalled drawable still hides the Fish at 50 ms and pauses at 75 ms. The page is covered the same way when the Fish is still on the screen two refreshes after it was told to go, or when a pair is already on its way at the miss, so no older page can be drawn over it. A pair drawn after the hide and still due on time is waited for instead of covered. The cover lifts on the next native view update after the screen reports a guide-free redraw or a fresh, trusted pair for the current showing and turn. If a redraw drops, the app retries it or keeps the guide-free page visible through the cover. It retries at most twice; after that the page stays covered with that page until a page without the Fish or a fresh, trusted pair shows. Capture times come from the camera session's clock, converted to the host clock; a frame without a usable time is skipped. Each pass also draws the same page without the Fish into a copy of its own, and only a copy the screen confirmed is kept, for Pause, redraws and the cover. A later page the screen didn't confirm, such as a dropped fixed frame, never replaces the confirmed one the cover shows. Camera buffers are let go once their pass has run. As following starts, the camera frames kept from the fixed page are let go, each kept instead as a copy without the camera's frame, so the screen can still confirm it. The copy is readable by the app only while a cover may need it: during a run, while a Fish is on its way or on the screen, and while a hide or a cover is under way. Once Pause or Unlock (the protected pause after a loss included) settles with no cover up, and once a cover lifts with no run, it moves to the GPU's own memory for drawing again while paused, and every page in the pool is let go. Going to the background without keeping the page lets go of the kept page and the pool. The cover's picture stays in the native view only while the cover is up, and never reaches JavaScript, disk or logs. Pause and the end of a run draw that copy, so the Fish leaves the screen at once. With the first Fish still on its way at Pause or Unlock, the page it showed is kept when the screen answers for it and drawn again without the Fish, never left under the cover. None of this has run on a phone yet. These checks wait for the pre-release device pass and the family study (#116, #121, #122). Use synthetic targets for latency recordings, never children or their drawings. Record the device, iOS version, lighting, desk and paper for each run.

- [ ] Looks right on a found page: the title says "Checking the paper…" and no Fish shows, then within a second "Following paper" and the Fish appears on the page. The line says "If you can’t see the pencil’s tip, tap Pause." Only Pause and the lock show, as in #118.
- [ ] Alignment while moving, on a printed nine-point grid sheet, measured against a calibrated reference that doesn't use the tracker: slide the page 5 cm and 10 cm, turn it 15°, and move the phone 10 to 20 cm with about 20° of tilt, each smoothly over one to two seconds. Measure the guide against the near and far grid points (20 mm in from the near and far edges, in the middle) and the other seven, before, during and after each move. Goal from the spec's stricter side-view gate: 95th percentile at most 2 mm, worst at most 3 mm, in each part separately. Any pause, missed update or refit makes the run unqualified, never a pass.
- [ ] Turn the page all the way round slowly (about 10 seconds), through 45°, 90°, 180° and back past 360°: the Fish stays on the same corners of the page throughout, never jumping to another corner as the page's angle wraps.
- [ ] Camera-to-display delay: film a changing physical target and the screen together at 240 fps or more and count frames, including the display's own scan-out. Keep every sample, including the slowest 5%. Goal: 95th percentile at most 100 ms. Log the app's own capture-to-presentation ages (from the presented-time reports) alongside, and check the screen and the log agree about which frames carried the Fish.
- [ ] Before the side-fit flag is turned on: on an idle Mac, run `TRACEBUDDY_NATIVE_STRICT=1 TRACEBUDDY_FOLLOW_BUDGET=stable npm run check:page-follow` (the strict stable mode: it fails above one 30 Hz period, 33.3 ms) and record the Mac, the source revision and its p95, next to the on-device camera-to-display measurement above. CI's shared runner checks only the 100 ms age limit, at the 75th percentile.
- [ ] The cover, filmed at 240 fps or more: cover the lens for a moment with a pair on its way, tap Pause and Unlock as the first Fish appears, and start following straight from a fixed page that was on the screen. When the Fish has to go and can't be drawn away in time, the cover shows the latest page the screen showed without the Fish, black only until one exists, and black gives way to that page as soon as it does. The cover lifts on the next pass without the Fish or the next fresh pair, and never stays up over fresh pairs. Turning the phone while a pair is on its way never raises a cover for the new turn, and turning back never shows a page from before the turn. Hold a finger over the lens through a Pause so redraws keep dropping: after two retries the cover shows the page, never black. On a 120 Hz iPhone, a short miss that recovers never flashes black. Tap Pause just as a pair is drawn, several times: no Fish appears after the Paused picture. Turn the phone while following: the upright page goes at once, with no Fish from before the turn left showing. Turn the phone and turn it back, and start a new showing, while the cover is up: the cover is black until the new turn's page shows, never the earlier one (the view's handler for the cover update runs only on a phone).
- [ ] Missed updates: cover the lens for a moment (well under a tenth of a second) and for longer. A short cover hides the Fish and brings it back by itself with "Following paper" again; a longer one pauses with the pause sign. Never a Fish over a picture that moved on without it.
- [ ] A jump: lift the paper and put it down 2 cm away in one quick move. The screen pauses for a grown-up. Then hold the lock, look for the page again, confirm it, and Looks right: following starts again from the new place and stays within the same limits.
- [ ] Hand and pencil: a child's hand resting on the near edge, the drawing hand crossing the page, and the pencil tip on a corner, each for ten seconds. Note whether following stays continuous, how often the Fish hides, and any pause. The pause is the safe answer; a Fish in the wrong place is a failure. Count natural pauses and adult rescues per trace.
- [ ] Lighting: daylight, a desk lamp from the drawing side, a dim room, and a strong shadow moving across the page. Note missed updates, pauses and any wrong placement.
- [ ] Competing edges: a book beside the page, a patterned cloth, a sheet partly over the edge of a placemat. Note any following of the wrong rectangle: that is a failure.
- [ ] Ten minutes of continuous following on the oldest supported non-LiDAR iPhone and a current one: note the thermal state, battery drop, missed updates per minute and any freeze over a second. Then the same in Low Power Mode. A serious thermal event or a freeze fails.
- [ ] Interruptions while following: Control Center, a call, locking the phone, the Home screen, turning the phone on its side. Each pauses and locks; coming back shows the pause sign, never an old Fish.
- [ ] VoiceOver while following: "Fish lines on the paper" can be found only while the Fish shows; the title changes between "Following paper" and "Checking the paper…" without moving focus, and VoiceOver says "Checking the paper…" once as following starts, not at every change. At the largest text, upright and on its side, Pause and the lock stay at the top.
- [ ] Privacy: with a proxy on the network, follow for five minutes. Nothing leaves the phone. Nothing new appears in Files or Photos.

#### Finish with an optional photo (#120)

Use a private build with `EXPO_PUBLIC_TB2=1 EXPO_PUBLIC_SIDE_FIT=1` on an iPhone and an iPad. Use a synthetic target for recording and timing. Record the build, device, iOS version and orientation, and test at widths near 390 and 1280 where the device or window supports them.

- [ ] Finish an Angled and an Upright trace. On the qualified iPhone position, unlock first and tap Done from the grown-up's check. Record the time from the side view's last frame to the first ordinary Snap frame. Use the native camera session timeline to confirm the side session stops before the next preview starts. Check that the upright view and page following end and the AR session stays stopped.
- [ ] Take a photo, tap Retake, and take a different photo. Tap Keep it and confirm ordinary live preview returns on the Fish. Open My drawings and verify that exactly one photo is there, with the pencil marks and no guide. Confirm nothing was added to Photos. Skip a photo on a second run and verify the same live preview returns and the library still has one photo.
- [ ] Tap Skip photo and Retake while Keeping… is visible. Confirm both are disabled and the photo appears once in My drawings after the Keep settles. If a save outcome cannot be confirmed, check that Try again is the only review action. If the flow is interrupted at that point, look for “Your photo may already be in My drawings.”
- [ ] Open Control Center during Getting the camera ready… and close it. Confirm the camera stays off while the stop is checked and Snap can open on return without another tap. Interrupt the automatic attempt again and confirm Try again and Back are available.
- [ ] Revoke Camera in Settings during the flow. Return and check that the permission choices and Draw on the screen are available. Restore permission during another run and confirm the preview returns with no old capture or review.
- [ ] Open Control Center during capture. Back or Skip while a shot is being taken, and force-quit while reviewing an unkept photo on another run. Check after relaunch that the discarded photos are missing from My drawings and the camera's temporary folder. Confirm Back before Done still preserves a safe fit for review.
- [ ] In portrait and landscape, repeat with the largest text and VoiceOver. Reach Done, Skip photo, the shutter, Retake and Keep it. Induce a storage failure to hear the error and reach Try again. Confirm a busy camera has a way back and permission recovery controls remain reachable.
- [ ] Repeat an ordinary On paper capture in a build with `EXPO_PUBLIC_SIDE_FIT` off. The usual Done and Snap flow is unchanged.

### 11. Clear all local work and rehearse rollback (#110)

Use test data and two signed builds with the same app ID and data container. Record both build numbers, source revisions, feature flags and the install method. The release candidate uses `EXPO_PUBLIC_TB2=1`. Build the fallback from a revision with the same startup clear barrier, cleanup routines and native action gate, with `EXPO_PUBLIC_TB2=0` for the earlier experience. The Phase 1 fallback at `cb41c2a` ignored the marker and rebuilt the old index. It and any shipped binary without the full barrier are ineligible. A build from `b3eee40` recognizes the marker but still lacks the startup route guard and full image cleanup.

1. Seed an active drawing, a previous revision, a legacy autosave, a word, imported and paper keepsake photos, Recently Deleted, setup, favorites, progress, alignment, an opened preview and a reef scene. Save one reference copy outside TraceBuddy in Photos or Files. Record the app's permissions.
2. Open Grown-ups at about 390 pt and 1280 pt, in both orientations, at the largest accessibility text size, and with VoiceOver. Check that holding the locked control asks the grown-up question and that a wrong answer leaves it locked. Check the scope, Continue to clear, the final Clear all and Cancel. Swipe through both steps, including Back and Cancel. Cancel once from each step, then reopen the app. Check that drawings, drafts, selection, filters and return paths still work. Retake or discard a photo before repeating and confirm it stays discarded.
3. With a test pause during backup preparation, before the cache file write, and just before the native share, confirm Clear all on separate runs. Repeat the last pause for Photos, worksheet Share and Print. Release the pause and verify no native handoff starts. Repeat with marker publication forced to fail. Work remains available, a fresh request works, and the earlier request never resumes. Check Photos and Files copies and verify OS permissions are unchanged. For a transfer already handed off, check that Clear all leaves the external copy available.
4. Pause cleanup **after** the clear marker publishes and before the last removal, then force-quit. Install the fallback in place without deleting the app or its data. Keep the cleanup fault active through the fallback launch so the pending marker is exercised. Check that older drawings, photos, words, setup, preferences, recovery, reef and previews stay hidden. Try a direct drawing route, export and a write. Nothing old can open or leave, and no write or import is accepted while the marker is pending.
5. Reinstall the release candidate in place, remove the fault and reopen or choose Try again. Confirm cleanup completes, My drawings and Recently Deleted are empty, preferences and setup are fresh, and a new backup contains only fresh work. Reinstall the compatible fallback once more after completion and repeat the empty checks.
6. With a fixture whose repair file cannot be unlinked but whose parent directory can be renamed, confirm Clear all finishes and reports the inaccessible file. Relaunch and verify it remains outside Recently Deleted, previews and backups, and that a fresh drawing and backup work. If the rename is also blocked, verify work stays hidden and Try again can finish when the fault lifts.
7. On iPhone, print a worksheet and a Paper Lock marker from their transfer sheets. Print options must appear above the TraceBuddy sheet. Cancel and repeat to confirm the transfer sheet closes and a new print can start. Check the iPad popover from the same entry points.
8. With VoiceOver, put the app in the background from either Clear all confirmation. On return, the dialog is closed and focus lands on Clear all local work once. Repeat with Control Center.
9. On Android, create a fresh chooser handoff for an ordinary relaunch run without Clear all. Force-quit TraceBuddy and relaunch within one hour. Confirm the recipient can still read the same file. Relaunch again after the file is over one hour old and verify the startup sweep removed it. Check that a copy already saved by the recipient is still available.
10. On iOS and Android, run Clear all with populated caches. View a picked photo on Home in an older build that disk-caches photos, then update in place. Use a paused transfer or test fixtures to seed a recent backup JSON in `drawing-backup-*/`, a worksheet PDF in `Print/`, and a picker copy in `ImagePicker/`. Seed a camera shot in the app's camera cache. Before clearing, inspect the container to confirm every fixture is present, including the photo preview in `com.hackemist.SDImageCache/default/` on iOS or `image_manager_disk_cache/` on Android. Run Clear all and verify each seeded cache is empty or absent when the app reopens. Copies already saved outside TraceBuddy remain available.

Record whether each build passed, including whether loading tells the reader to keep the app open, the empty library offers a way to start, and a held clear offers Try again. Use the synthetic coverage in `npm run check:clear-all` alongside this rehearsal.

## Browser-specific notes

### iOS Safari

- Camera requires HTTPS.
- Wake Lock support may be limited or unavailable depending on iOS version.
- Add-to-home-screen behavior may differ from Android.

### Android Chrome

- Camera and Wake Lock support are generally stronger.
- Add-to-home-screen should use the manifest metadata.

## Bug report template

When logging real-device issues, capture:

- Device model.
- OS version.
- Browser and version.
- Deployed URL.
- Whether the page is installed or opened in browser.
- Camera permission state.
- Screenshot or screen recording if possible.
- Stand/setup description.
- Steps to reproduce.
- Expected result.
- Actual result.

## Reef fish updates (#211)

- With VoiceOver and large text in portrait and landscape, send a drawing to the reef, edit it in My drawings, then open the reef. Verify that VoiceOver announces the Update question once after loading and reaches Update, Keep the old one, and Cancel in that order. Choose Cancel and reopen the reef. Check that the approved fish is still there and the question stays closed.

## Reef screen drawings (#189, #191)

**Status: pre-release device and family checks pending.** Use a private build with the reef enabled.

- On a low-end Android device, finish a drawing with about 300 visible strokes. Record the time from the sheet's first frame to the reef action appearing and check for dropped frames during and after entry. Repeat with an eraser stroke that leaves some ink, so both eligibility paths are measured. Record the device model and OS.
- With VoiceOver on iOS and TalkBack on Android, verify that the save confirmation and primary finish actions come before the reef offer. Enter the reef and check that focus reaches the drawing action and the quiet exit in an empty and a full reef. Repeat the edit and Cancel flow from [Reef fish updates](#reef-fish-updates-211).
- Capture the same on-screen finish and full reef at 390 px and 1280 px class widths. Check portrait, landscape and large text for clipped labels or actions.
- Save and send a drawing with a bundled guide. Go offline, edit the gallery drawing, quit and reopen the app, then open the reef from My drawings. Cancel the update and verify that the original ink and guide remain and the reef still animates. Check that accepting a later update changes the same reef place and that the drawing can still replay from My drawings while offline.
- With Reduce Motion on, repeat finish, send and reopen. Check that the reef offer appears without the entry wait, the fish stay still, and the drawing and exit actions stay available. Turn Reduce Motion off and check that the two fish visibly swim toward each other to greet without crowding or overlapping their artwork.
- Before public reef release, run the family studies tracked in [#112](https://github.com/Shimizu-Technology/tracebuddy/issues/112) and [#116](https://github.com/Shimizu-Technology/tracebuddy/issues/116). Record whether children recognize their saved fish, can return to it, and can leave the reef to draw again.

## Reef removal during rollback (#216, #227)

- Make a drawing backup, delete the drawing, then pause Remove for good after its recovery file is unlinked and before the reef is updated. Roll back in place and import the backup. Try #190, #209 and #214 for a vector reef, and #224 and #226 for a reef with a linked postcard. The older build should refuse the reef calmly. Delete, Start over, Restore and Remove for good should still work on other drawings where the build offers them. #190 predates Remove for good. Upgrade in place and check that the removed fish stays gone and the companion and its art stay.
- Repeat with the pause before unlinking. Restore the held drawing on the older build. It should stay in My drawings when you upgrade again. The current reef finishes the pending removal because the older build removed the recovery file without recording the Restore in the reef.
- An interrupted removal written by #226 can still be revived if a build that ignores its marker opens the reef after a drawing backup import. Retrying the removal on the current build writes the version guard before unlinking. Opening the reef on the current build after unlinking finishes the removal.
- Make a recovery item temporarily unreadable and fail its unlink. When read access returns, Restore should bring back the drawing and its fish if storage verified the file stayed or the reef kept its deletion time. For a legacy item with neither, Restore brings back the drawing and the family can send it to the reef again.

## Reef paper postcards (#129)

**Status: device acceptance pending.** The private iOS path needs both reef flags. Keep both flags off for release.

The pre-release #219 head `d5d5ff32` wrote an inline v4 reef record. Current builds refuse that record on dev devices and leave its bytes in place. Use a clean synthetic install for the tests below.

- On iPhone and iPad, cover 390 px and 1280 px class layouts in portrait and landscape with large text and VoiceOver. Verify UX-02 and UX-05 through the photo, corner and edge review, final preview, reef, and Recently Deleted. Check focus and announcements for loading, empty, changed and failed states. Capture the same final review at both widths using a synthetic page.
- Take a photo with a colored marker outside the paper and faint lines inside it. Verify that the final postcard, reopened reef, and recovery all show the same crop without that marker. Repeat from an existing keepsake and a decorated copy. Verify both originals still open unchanged.
- Try an ordinary tap, a wrong VoiceOver answer, a held confirmation across a changed crop or destination, and a background interruption. Return through Back and reopen. Only a fresh grown-up confirmation should keep a postcard.
- Replace and remove a standalone postcard. Restore to an empty place and then swap into each occupied place in a full reef. Reopen offline and verify that displaced standalone postcards are in Recently Deleted and a displaced gallery drawing is still in My drawings.
- Start a synthetic device backup during review and inspect it before first app launch after restoring it. The unapproved frame and its derivatives should be absent. Compare an approved control and a TraceBuddy drawing backup. With both flags off, run Clear all and Delete all on synthetic installs with live and recovered postcards. Roll back to the version before postcards and verify it cannot open or change the scene, then upgrade in place to check the same saved crop. Repeat rollback with an explicit clear and verify the postcards stay erased.
