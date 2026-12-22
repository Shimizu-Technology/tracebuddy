# Paper privacy check (#130)

This checks whether reef paper postcards (`EXPO_PUBLIC_REEF_PAPER=1`) keep only the pixels a grown-up approved. Each route was run with artificial test sheets before the flag goes on in the private `family-test` build. Run on 2026-12-22.

## Build and environment

- Code: `main` at 15ca9e7, plus this branch's changes.
- Debug build of `mobile/` with `EXPO_PUBLIC_TB2=1 EXPO_PUBLIC_REEF=1 EXPO_PUBLIC_REEF_PAPER=1`. It ran on a newly made iPhone 17 Pro Simulator (iOS 26.5), which was deleted afterwards. The app was driven through T3's device tools.
- The family build is a Release build. A Release build has no test page, and the Simulator has no camera, so the camera route itself was not run (see "Still needs a physical device").

## Test sheets

Each sheet has three markers in colours that appear nowhere else on it:

| Marker | Colour | Where |
|---|---|---|
| Outside | magenta | entirely on the desk, outside the page |
| Crossing | cyan | across the page's top edge |
| Covering | orange | over part of the drawing, inside the page |

- **Camera stand-in:** the development test page (`TraceBuddyPaperPixels.synthetic()`, debug builds only) now carries these markers. Its crop goes through the same native path as a camera still.
- **Photo selection:** a JPEG of the same sheet carrying GPS, EXIF, TIFF and IPTC metadata. A one-off `UNAPPROVED-…` text token sits in the camera make, model, description, lens and comment fields. It was added to the Simulator's photo library and picked with My photo.
- **Automated:** the same layout is built in memory by `PaperPrivacyChecks.swift`.

An inspector decoded every file and counted marker pixels. It also listed PNG chunks and ImageIO metadata dictionaries, and searched the bytes for the token.

## Results by route

| Route | What was checked | Result |
|---|---|---|
| Camera capture | Code review: the still is uncompressed BGRA, copied into app-owned memory, and the camera buffer is zeroed. No file, codec or metadata is involved. Static check in `scripts/paper-privacy-check.ts`. | Pass (code and tests). Not run on hardware. |
| Test page (camera stand-in) | Crop review, page and edge check, approval, saved postcard | Pass. The stored PNG is byte-identical to an offline crop of the same page in which every pixel outside the corners was replaced. Magenta: 0 px. Cyan: only the inside part (4,672 px against about 4,750 inside the crop; about 8,900 if the outside part had leaked). The orange marker shows in the review, so a grown-up sees it and retakes. Chunks are IHDR, IDAT and IEND only, with no metadata and no token. |
| Photo selection (My photo) | The kept file in `Documents/tracebuddy-uploads` | **Gap (not paper code):** the original file is kept as picked, with GPS, EXIF, TIFF and IPTC metadata and the token. |
| Existing kept photo → postcard | Make a reef postcard on that drawing | Pass. The postcard is 900×900 with no magenta, the cyan cut at the crop edge, no metadata and no token. |
| Postcard save | Files written | Only `<uuid>.png` and `scene.json` under `Documents/tracebuddy-keepsakes/.reef`, written at the final hold. Nothing reached an image cache. |
| Reef display | Screenshot, image cache | Shows the approved page only. `expo-image` uses `cachePolicy="none"`, and the SDWebImage disk cache did not change. |
| My drawings thumbnails | Screenshot | Postcards never appear there. The reef tile is an illustration. The thumbnail of the kept photo is the photo itself, which is expected. |
| Drawing backup and export | The JSON file handed to the share sheet | No postcards, no reef record and no postcard IDs. **Gap:** it embeds the My photo original with GPS and EXIF (same cause as above). The staged file was removed when the share sheet closed. |
| Recovery after relaunch | Relaunch with a saved postcard | The postcard is restored. No stray files. |
| App switcher | Snapshot taken while the crop review was open | Shows the splash art. No markers. |

## Backup window

With an unapproved test frame waiting in crop review, and again after the crop was approved but before the final hold, a file listing of the app container did not change. The paper review keeps the photo and its previews in memory only. `scripts/paper-privacy-check.ts` makes that a rule: the review's native files may not use any disk, cache, encoder or Photos API.

To stand in for a device backup, the container was copied the way iOS would back it up: without `Library/Caches`, `tmp` and anything marked excluded from backup. Every image in the copy was inspected. The copy taken during review held no marker pixels and no token.

The app was then killed during review. Nothing on disk changed, and the backup-eligible copy held only the earlier approved postcard. A save interrupted after the final hold leaves its files in `.reef/.staging` or as `scene.ready`. The staging folder is excluded from backup before anything is written into it, and the startup sweep removes both. `PostcardChecks.swift` covers this, and the new static check pins it.

What a Simulator can't show: a real iCloud or Finder backup and restore. Because nothing exists on disk during review, there is nothing a backup could capture. That is an argument from storage location, not a restore test.

Side observation: React Native's AsyncStorage folder (`Library/Application Support/…/RCTAsyncLocalStorage_V1`) is marked excluded from device backups. Drawing records therefore don't come back from a device backup, while approved postcards and their `scene.json` in `Documents` do.

## Failure paths

- **Crop or preview failure during review:** this could not be forced on the Simulator. The flow and native checks cover it (`reef-paper-check.ts`, and `PaperReviewChecks.swift` case 6: "a preview that fails to render leaves nothing held, and the views say so"). "Use this page" stays disabled, and Retake and Cancel stay available.
- **Affected stored postcard:** one byte of the first postcard was changed on disk, so its checksum no longer matched. After relaunch the reef showed "This postcard couldn't open" in place of the picture. "Remove the first postcard", "Draw a friend" and screen play stayed available. Removal moved it to the reef's Recently Deleted list without showing it.
- **Not built:** quarantining postcards when a crop defect becomes known. There is no in-app kill switch or quarantine list. The lever is a new build with `EXPO_PUBLIC_REEF_PAPER=0`. That build hides postcards and their Recently Deleted copies, but it also hides the per-postcard removal, so the only way to remove them is Clear all. The spec's "block affected versions before the first offline display, including after restore" therefore needs a new build, and its "keep adult removal available" is not met.

## Privacy guidance

- In-app (`mobile/src/features/home/privacyNotes.ts`):
  - "The reef stays on this device" is not accurate for approved postcards. They are in `Documents` and go into device backups.
  - Nothing says a My photo pick keeps its location data, or that drawing backups carry it.
  - Suggested wording, left unchanged because the lines are pinned word for word in `transfer-approval-check.ts`: *"The reef stays in TraceBuddy on this device. Approved postcards can be part of a device backup such as iCloud."* and *"A photo you pick is kept as it is, including any location it holds, and backups include it."*
- Web (`public/privacy.html`): it says nothing about the reef or postcards, and nothing about device backups compared with drawing backups. It also says nothing about the metadata of picked photos. It was not edited here, because a merge would publish it.
- `docs/PRIVACY.md`: updated in this branch. It now covers the memory-only review, the backup-excluded staging folder and sweep, hidden damaged postcards, flag-off behaviour, and the My photo metadata in backups.

## Defect fixed

React Native's new architecture adds the view's tag to every native view event as `target`. The paper review's strict event readers rejected any extra key, so they dropped every image-frame and preview report. On the Simulator the corner handles never appeared, the page check stayed on "Getting the page ready…" and "Use this page" never enabled. Paper entry could not complete at all, and the same code runs on devices.

`paperReviewContract.ts` now removes a `target` key only when it is a non-negative integer. Every other key is still refused. The new cases are in `reef-paper-check.ts`.

## New automated checks

- `npm run check:paper-privacy-native` (`PaperPrivacyChecks.swift`, which also runs in CI's native job) runs marker sheets with three different crops through the production crop, encoder and file writer. It checks that:
  - changing everything outside the crop changes nothing;
  - the stored file is exactly the reviewed preview;
  - there are no metadata chunks or dictionaries.

  It also checks that a kept JPEG with GPS, EXIF and TIFF comes out upright and loses all of it, and that a kept-photo path outside the app's folders, inside the reef folder or through a symlink is refused. A mutation run confirmed it fails when the crop's inside test is removed.
- `npm run check:paper-privacy` (`scripts/paper-privacy-check.ts`) checks that:
  - the review's native code has no disk, cache, encoder or Photos APIs, and the paper still is taken uncompressed;
  - JavaScript only ever receives an ID and a checksum;
  - staging is excluded from backup before the PNG is written, and the sweep removes leftovers;
  - postcards can never be a drawing's image in a backup;
  - postcards are drawn without an image cache.

## Still needs a physical device

- The camera route end to end in the Release family build: still capture, edge legibility, and a crop with a real hand or object at the edge.
- A real device backup made during crop review and restored before first launch (iCloud or Finder), on the current build and an earlier compatible one.
- Edge legibility and the hold gestures with VoiceOver.

## Recommendation

Turn `EXPO_PUBLIC_REEF_PAPER` on for the private family build once this branch is merged. Without the event-reader fix, paper entry cannot complete. First do one short device session of the camera route. On every route that could be run, the approved crop keeps nothing from outside it and carries no camera metadata, and nothing unapproved touches disk.

Keep #130 open for the device backup and restore test and for quarantine or kill-switch removal. Track the My photo metadata gap separately: it affects drawing backups whether or not the reef is on.
