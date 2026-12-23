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
| Test page (camera stand-in) | Crop review, page and edge check, approval, saved postcard | Pass. The stored PNG is byte-identical to an offline crop of the same page in which every pixel outside the corners was replaced. Magenta: 0 px. Cyan: only the inside part (4,672 px against about 4,750 inside the crop; about 8,900 if the outside part had leaked). The orange marker shows in the review. This run approved that crop on purpose, so the saved postcard (`evidence/paper-privacy-130/03-reef-postcard.png`) still shows it; the retake row below shows the rejection. Chunks are IHDR, IDAT and IEND only, with no metadata and no token. |
| Photo selection (My photo) | The kept file in `Documents/tracebuddy-uploads` | **Gap at the time (not paper code):** TraceBuddy kept the file the device provided, with the GPS, EXIF, TIFF and IPTC details and the token it contained. #249 (6ec1a6f) has since changed this: photos picked from now on are re-encoded without location or camera details. |
| Existing kept photo → postcard | Make a reef postcard on that drawing | Pass. The postcard is 900×900 with no magenta, the cyan cut at the crop edge, no metadata and no token. |
| Postcard save | Files written | Only `<uuid>.png` and `scene.json` under `Documents/tracebuddy-keepsakes/.reef`, written at the final hold. Nothing reached an image cache. |
| Reef display | Screenshot, image cache | Shows the approved page only. `expo-image` uses `cachePolicy="none"`, and the SDWebImage disk cache did not change. |
| My drawings thumbnails | Screenshot | Postcards never appear there. The reef tile is an illustration. The thumbnail of the kept photo is the photo itself, which is expected. |
| Drawing backup and export | The JSON file handed to the share sheet | No postcards, no reef record and no postcard IDs. **Gap at the time:** it embedded the kept My photo file with its GPS and EXIF details (same cause as above; #249 now cleans photos before they leave the device). The staged file was removed when the share sheet closed. |
| Recovery after relaunch | Relaunch with a saved postcard | The postcard is restored. No stray files. |
| App switcher | Snapshot taken while the crop review was open | Shows the splash art. No markers. |
| Retake and cancel (rejecting a frame) | On a fresh install: test page captured, orange marker seen on the page check (`06-retake-marker-seen.png`), **Retake**. A second frame was captured, its crop approved ("Page checked", postcard preview shown), then **Retake** and **Cancel** before the final hold. The app was relaunched. | Pass. Nothing in the app container changed after the first capture (only dev-client HTTP cache, prefs and app-switcher snapshots). `Documents` stayed empty: no `.reef`, no record. The reef shows only the turtle. A copy made the way iOS backs up held no marker pixels and no token, and no image file anywhere in the container (caches included) held a marker pixel. With no saved drawing, a drawing backup has nothing to export, and check 4 of `paper-privacy-check.ts` shows it never reads reef files. |

## Backup window

With an unapproved test frame waiting in crop review, and again after the crop was approved but before the final hold, a file listing of the app container did not change. The paper review keeps the photo and its previews in memory only. `scripts/paper-privacy-check.ts` makes that a rule: the review's native files may not use any disk, cache, encoder or Photos API.

To stand in for a device backup, the container was copied the way iOS would back it up: without `Library/Caches`, `tmp` and anything marked excluded from backup. Every image in the copy was inspected. The copy taken during review held no marker pixels and no token.

The app was then killed during review. Nothing on disk changed, and the backup-eligible copy held only the earlier approved postcard.

A save interrupted after the final hold is different, because by then the grown-up has approved the pixels. The writer stages the record and the PNG in a folder of its own, `.reef/.staging-<UUID>`, which is excluded from backup before anything is written into it. It then moves the record out as `scene.<UUID>.ready` and the PNG to `<uuid>.png`, and both are eligible for backup from that moment, before `scene.json` is committed (`TraceBuddyPostcardFile.write`). An interruption in that window can leave an approved but uncommitted record and PNG that a device backup would include. Only files still inside the staging folder are excluded. Nothing removes those files on its own (#248, rounds 7 and 8), with one exception inside the save itself: a write that fails removes what it created in that write, its staging and, if it had just published a new PNG before `scene.json` was committed, that PNG (`unpublishedImage`). Each write creates its staging names fresh, fails rather than reuse one, and removes only what it created in that write, so a `.staging` or `scene.ready` (main's names) or another write's staging stays. Recently Deleted lists them, with any PNG no reef record names, as leftover files a grown-up can remove. `PostcardChecks.swift` covers this, and `paper-privacy-check.ts` now fails if anything is written into staging before the exclusion is set and read back.

### Device backup and restore: files compared with what the app shows

These are two separate questions, and the answers differ.

**Files in a device backup, and in restored storage before first launch.** Approved postcard PNGs and `.reef/scene.json` are in `Documents` and eligible for device backup, so a backup and the restored storage can include them, plus any approved files left by an interrupted save (above). Unapproved frames and previews are never on disk, so a backup can't contain them. The Simulator can't make or restore a real device backup. The storage-location argument above is evidence for that, not a restore test.

**Postcards the app shows after launch.** React Native's AsyncStorage folder (`Library/Application Support/…/RCTAsyncLocalStorage_V1`) was marked excluded from device backups on the Simulator. It holds the reef pointer (`reefSceneKey`). If that pointer is missing, the reef reads its setting alone, so restored postcards don't reappear in the reef. Main deleted the whole `.reef` folder at startup in that case. Round 7 of #248 removed that: launch only reads the reef (`sweepExpiredHandoffsInQueue` no longer touches the reef folder). The one exception is finishing a Clear all a grown-up already confirmed, which removes the whole folder. `readReefFolderInQueue` (`mobile/src/data/nativeStorage.ts`) lists the restored files. A PNG the restored `scene.json` names isn't a leftover. Round 9: every read adopts the restored scene's postcards into Recently Deleted in memory (`readSnapshot` in `reefScenePersistence.ts`), so each is listed one by one with Remove postcard for good, in production with both flags off too, and that removal writes the adopted record inside the grown-up's action ("A restore without a pointer lists each postcard in Recently Deleted, flags off, for a grown-up to remove for good"). Any other restored PNG is a leftover file with Remove leftover files, and Grown-ups' backup note shows. If a postcard is saved before that, the restored postcards whose PNGs are there go to Recently Deleted in the first write ("A save carries a restored postcard to Recently Deleted instead of dropping it"). One exception: if `scene.json` is newer than this build or damaged, or the setting itself is, the folder is kept for the TraceBuddy that wrote it, and only Clear all removes it (see Removal states). Being eligible for backup means the files can also be in the backup and in restored storage, which TraceBuddy can't reach. A rollback to main reverses this: main's startup deletes the whole `.reef` folder when the pointer is missing, so restored files still on the device go at its first launch (main's existing behaviour). Drawing records are in AsyncStorage too and don't come back either. This has to be confirmed on a real device restore, on the current build and a compatible earlier one.

## Failure paths

- **Crop or preview failure during review:** this could not be forced on the Simulator. The flow and native checks cover it (`reef-paper-check.ts`, and `PaperReviewChecks.swift` case 6: "a preview that fails to render leaves nothing held, and the views say so"). "Use this page" stays disabled, and Retake and Cancel stay available.
- **Affected stored postcard:** one byte of the first postcard was changed on disk, so its checksum no longer matched. After relaunch the reef showed "This postcard couldn't open" in place of the picture. "Remove the first postcard", "Draw a friend" and screen play stayed available. Removal moved it to the reef's Recently Deleted list without showing it.
- **Containment (added in #248):** a build with `EXPO_PUBLIC_REEF_PAPER=0` or a quarantine entry keeps each postcard in its place as an "A paper drawing" tile, without its picture, and a grown-up can still remove it. See "Quarantine" below.

## Privacy guidance

- In-app (`mobile/src/features/home/privacyNotes.ts`):
  - "The reef stays on this device" was not accurate for approved postcards. They are in `Documents` and can be included in device backups. Since #248 the note reads: *"The reef stays on this device. Approved paper pictures in the reef can be included in iCloud or computer backups. Clear all empties the reef too."*
  - My photo: #249 (6ec1a6f) changed the photo note to *"Photos you pick from now on are stored without location data or camera details…"*, which matches the new behaviour. Before #249, TraceBuddy kept the file the device provided, along with any details that file contained.
- Web (`public/privacy.html`): it says nothing about the reef or postcards, and nothing about device backups compared with drawing backups. It also says nothing about the metadata of picked photos. It was not edited here, because a merge would publish it.
- `docs/PRIVACY.md`: updated in this branch. It now covers the memory-only review, the backup-excluded staging folder, the three grown-up removals (no automatic deletion), hidden damaged postcards, flag-off behaviour, and backups. Its My photo wording is #249's: photos picked from now on, and photos in drawing backups, are cleaned of location and camera details.

## Quarantine

Added in #248. This is how to stop affected postcards from showing when a crop or encoding defect becomes known.

**What it does.** `mobile/src/data/paperQuarantine.ts` holds `quarantinedPaperArt`, a list of `{ kind, version }` entries compiled into the build. It ships empty. `usePostcardPixels`, which `PostcardArtwork` and the swimming cutouts use, is the only code that opens a postcard file (`scripts/paper-privacy-check.ts` check 6 enforces that). Before it opens anything, it checks two things: is paper on in this build, and is the postcard's version on the list. If paper is off or the version is listed, it shows an "A paper drawing" tile and never reads the file. Because the list is part of the app and not saved with the reef, it applies on the first launch after an update, offline, after a device restore, and after a rollback to a build that carries the same entry.

A blocked postcard:

- shows no pixels in the reef, its swap choices, or Recently Deleted. Postcards are never in previews, playback, thumbnails or drawing backups to begin with;
- keeps its place in the reef until a grown-up removes it. Removing it takes up to three steps, each with the hold and the grown-up question, and its PNG stays on the device until the second (round 7: nothing deletes a postcard file on its own):
  1. **In the reef**, remove the postcard (`changeReefPostcard` action `remove`). Both kinds go to Recently Deleted: a standalone postcard (made in the reef), and a postcard made from a saved drawing, which also clears that drawing's reef place (the drawing stays in My drawings). "Restore postcard" isn't offered for a blocked one. The PNG is still on the device after this step.
  2. **In Recently Deleted**, choose Remove postcard for good. The reef record stops naming it, then its PNG and any sidecar it owns are deleted.
  3. **If Recently Deleted then says "1 picture from the reef is still on this device"** (the deletion in step 2 failed or the app closed first), choose Remove leftover files;
- doesn't stop screen play. Screen drawings still swim, and a grown-up can swap a postcard place for a screen fish;
- doesn't change anything in My drawings, including a kept photo a postcard was made from.

**Versions.** Postcard records have no version field. Every postcard saved so far uses the v1 crop and encoding, so `postcardVersion` returns `{ kind: 'postcard', version: 1 }` for all of them, and quarantining v1 blocks every postcard. A future crop change has to store its version with each new postcard before the list can tell old and new apart. Old builds refuse a postcard record with an extra key, so that change needs its own rollback plan. Cutouts (#132) should add `'cutout'` to `PaperArtKind` with their own versions.

**A future version, without breaking older readers (not built).** Older readers accept only `{ id, checksum }` with an upper-case UUID id. A later crop could mark its postcards inside that format instead of adding a field. Today's ids come from `UUID().uuidString` and are random version-4 UUIDs, so the 13th hex digit (the first digit of the third group) is always `4`. A v2 crop could mint ids with an `8` there (a custom version-8 UUID), with its crop version in the bits around it, and `postcardVersion` would read the version from the id. No existing postcard can collide with that, and older builds read the record unchanged.

**How to use it.**

1. Add the affected entry, for example `{ kind: 'postcard', version: 1 }`, to `quarantinedPaperArt`.
2. Set `EXPO_PUBLIC_REEF_PAPER=0` in `family-test` and every other profile that had it on, so no new postcards are made with the defect.
3. Update the "ships with an empty quarantine list" assertion in `scripts/reef-check.ts` in the same PR.
4. Build, check one blocked postcard on a device (it should show "A paper drawing", and the three removal steps above should leave no file of it in `.reef`), and release. Tell testers that removing a blocked postcard from the reef only moves it to Recently Deleted: its file goes with Remove postcard for good there.
5. Keep the entry in every later build. Removing it would show those postcards again.
6. **Rollback.** A quarantine holds only in builds that carry it. main at ad79984, the build just before containment, reads this build's reef normally, and with paper on it shows postcards and offers Restore. Any build used to roll back after a quarantine release must carry the same entry (and paper off). Never roll back to a build without it. Rolling back to main also brings back main's startup folder delete: if postcard files restored without the reef pointer are still on the device, main's first launch deletes the whole `.reef` folder. That is main's existing behaviour.

It can't recall copies already outside TraceBuddy, such as an existing device backup, and it doesn't change builds already installed.

**Removal states (rounds 7 to 10).** Nothing in TraceBuddy deletes a reef file on its own, and nothing writes the reef record on its own either (round 8). There are two exceptions: startup finishing a Clear all a grown-up already confirmed, and a failed save removing its own uncommitted staging and the new PNG it had just published (above). Otherwise startup, visits to the reef or Recently Deleted, reconciliation and Try again only read and report: reconciliation runs in memory for display (`reconcile` in `reefRecovery.ts`, `readSceneInQueue` in `reefScene.ts`), and its result is saved only inside a save, removal, swap or Clear all. Finishing an interrupted Restore at launch restores the drawing but leaves its reef place hidden until the drawing is sent again. Notices ("a newer drawing") are held in memory until a grown-up chooses Keep the old one, so after a relaunch an unsaved notice can show once more. Exactly three grown-up actions delete, each behind the hold and the grown-up question, and each names the exact files:

Round 9 states three invariants in code and tests:

- **I1, a write never shrinks the union.** The reef writer (`write` in `createReefScenePersistence`, `reefScenePersistence.ts`) refuses any record that names fewer postcards than the readable sources: the scene file in force, or, without a pointer, the setting plus every postcard a readable scene file names, whichever of its files are there (round 10). The only exception is the one postcard a grown-up's Remove postcard for good drops (`dropping`). A migration's first record is the reef as it was, the setting's own postcards included, so an interruption at any step ("A migration interrupted at any step leaves every postcard named and listed") leaves nothing a source named unnamed. Remove postcard for good reports success only once a fresh read of the folder finds no source naming the postcard (`removePostcardFilesInQueue`).
- **I2, retry only reads.** The reef's Try again reads again and nothing else. A send or swap whose save failed is set aside, and the child gets "Your fish couldn’t join the reef" with **Send again**; a send that couldn't start because the reef couldn't be read is dropped. The drawing stays in My drawings either way.
- **I3, only offer what can succeed.** A scene file without a pointer that this build can't read marks the scene `dormant` (`postcardsLocked`). Every postcard write is refused then, so Recently Deleted lists the postcards with the Clear all guidance and no Restore or Remove postcard for good, and the reef shows no Remove control.

Round 10 closes what Codex's re-check of 8bd116d found:

- **The first record is read back before the pointer moves.** A write can report success and not persist (power loss, a file system that lies). The migration reads `scene.json` back (`landed`) and switches the pointer only if it is exactly the bytes written, reads, and names every postcard the reef names; otherwise the setting stays in force.
- **A postcard is listed and removable whichever of its files exist.** Adoption no longer requires `<id>.png`: a postcard a scene file without a pointer names is adopted with its picture, only its sidecar, both or neither. Native's writer (`TraceBuddyPostcardFile.write`, `carried`) lets a migration's first record name a postcard whose PNG is missing when the setting it moves names it, so an inline postcard with no picture can be removed too. Removal drops the name from every source and deletes whichever owned files exist; a missing file isn't an error. The JS fake now applies the same missing-picture rule to every write.
- **Every reef button acts once.** Send again keeps the drawing set aside until a send saves, and a second tap on Send again, Send to the reef, Update, a swap place or Keep the old one before the next view does nothing (`once` in `ReefScreen.tsx`). Recently Deleted runs one change at a time (`working` in `PostcardRecovery.tsx`), and the grown-up answer disarms itself on the first tap (`ReefAdultAction`).
- **I3 for every write.** `reefWritesLocked`: a scene with paper beside such a file saves through the file, so the reef offers no send, swap, update or Keep and says why up front ("This drawing can’t join the reef right now. Your drawing is safe in My drawings."). A scene without paper saves only its setting, which still works, so its sends are still offered. The paper review shows "The reef can’t take this postcard" with Done before any save is tried.
- **Clear local work in the 1.x interface** (`App.tsx`) takes the same grown-up gate as Grown-ups: a hold (`grownUpHoldMs`), the grown-up question (`askGrownUp`, shared with `HoldButton`), then its own confirmation. A tap only explains the hold.

Round 11 (Codex's re-check of 7126fea, and CodeRabbit r5025713836):

- **The migration's first record is built from the parsed setting**, never copied raw, so the strict reader accepts it. An older setting with a malformed screen-fish place opens because its reader leaves that place empty, as main does; the raw copy was refused on read-back, and the unpointed file then locked every postcard save. Settings that tolerant can't hold a postcard, so no postcard is dropped or changed.
- **Native reads the staged record back before publishing it** (`readBack` in `TraceBuddyPostcardFile.write`): under the write's own `scene.<UUID>.ready` name, before the rename to `scene.json`. If the bytes differ, nothing is published and the write removes its own staging.
- **VoiceOver's standard double-tap reaches every hold gate.** Fabric routes it to `onAccessibilityTap`, not the rotor's activate action, so `HoldButton` (Open grown-up settings and every 2.0 hold), the 1.x Clear local work buttons, `RemovalHold`, `transferHold`, `photoSaveHoldProps` and the paper `LockBadge` open their question from it. The rotor action stays.
- **Recently Deleted names the clear each build has**: "Clear all local work in Grown-ups" in 2.0, "Clear local work on the home screen" in 1.x, which has no Grown-ups.

Round 12 (Codex's re-check of 5d5a633):

- **Every record handed to a writer passes the parse that reads it back** (`readsBack` in `reefScenePersistence.ts`): the strict reader for the scene file, the setting's own reader for the setting, run on the exact string before native or the setting sees it. One that doesn't is refused (`ReefRecordRefusedError`) with nothing written: no setting, no file, no staging. The reef says "This drawing can’t join the reef right now. Your drawing is safe in My drawings.", and the paper review says the drawing can't join right now, with a single Done.
- **A snapshot read from a record is written back exactly as stored** (`storedSnapshots` in `reefSceneRecord.ts`). The reader fills defaults (a stroke's opacity, colour and mode), clamps values and replaces a sticker's id and label, so a snapshot can read larger than it was stored: Codex's legacy fish grew from 262,140 to 262,154 characters, past the 262,144 limit. Written as stored, it is the value the strict reader already accepted. Nothing is filled in, clamped or dropped, so no screen fish is lost or changed.
- **A snapshot made from a drawing is checked at the size it is written** (`newReefSnapshot`); past the limit, the reef says the drawing is too big to join.
- **The other limits can't drift.** The reader has no stroke-count or point-count limit. Source strings, recovery fields, notices, guide references, guide SVGs and postcard ids are copied unchanged, and stamps can only be dropped. The record's own length is checked by the serializer with the same constant the reader uses. Native's 2 MiB limit is above three UTF-8 bytes for each of the strict reader's 663,552 UTF-16 units, and `PostcardChecks.swift` saves a record that long.
- **VoiceOver hints say what activation does.** The 1.x Clear local work buttons, backup/share/print and Save to Photos now say "Opens a question for grown-ups." instead of asking for a hold.

1. **Remove postcard for good** saves the reef record that no longer names the postcard, then removes that postcard's `<id>.png` and every `<id>.<x>.png` sidecar it owns (`removePostcardFilesInQueue`). If that fails or the app closes first, nothing retries: the files are leftovers.
2. **Remove leftover files** in Recently Deleted. A leftover is an entry of `.reef` besides `scene.json` that no readable source names (the scene file, an inline setting, or a recovery record in either) and that the strict name rules recognise (`reefFileKind`): a postcard PNG or sidecar, or a temporary entry (`.staging`, `scene.ready`, `.staging-<UUID>`, `scene.<UUID>.ready`). That covers a PNG the record no longer names, staging an interrupted save left, what a failed or interrupted removal left, and PNGs restored without any record. Recently Deleted counts PNGs as pictures and everything else, directories included, as files: "2 pictures and 1 other file from the reef are still on this device. Remove them?" The action removes exactly the items it listed, and nothing if the list changed since (`removeReefLeftoversInQueue`). Any other name (`.png.tmp`, `notes.png`, `scene.pending`) is listed with "Only Clear all local work in Grown-ups removes them." If any source can't be read or is of a format this build doesn't know, no per-file removal is offered.
3. **Clear all**, as before.

Native (`TraceBuddyPostcardFile.remove`, module `removeReefFiles(request)`) never lists the folder. The request is JSON with exactly four keys, `scene`, `setting`, `keep` and `names`: the exact bytes of the scene file and the reef setting JS read (null for absent), the postcards JS found named, and the names. There is no way to skip a check. Native refuses the whole list if `scene.json` isn't exactly `scene` (or exists when `scene` is null), a pointer setting comes without its scene, either source names a postcard outside `keep`, or any name is `scene.json`, isn't a plain entry (`/`, NUL, `.`, `..`), isn't recognised by `kind(of:)`, or belongs to a postcard in `keep` or whose id appears anywhere in either source, keys and nested strings included. Ownership is one strict rule, `^<UUID>(\.[a-z0-9-]+)*\.png$` with the upper-case UUID the app writes (so `<id>.png` and #245's `<id>.cutout.png` belong to `<id>`), run in JS (`postcardFileOwner`) and Swift (`owner(of:)`) against one table, `mobile/modules/tracebuddy-ar/tests/postcard-file-names.json`.

JS reads every file-backed scene strictly (`parseScene(raw, true)`): an unknown or misplaced field, such as a postcard inside a v6 recovery wrapper, makes the scene damaged, never stripped down to what JS can read. Round 8 makes this structural: `reefRecordShapes(version)` in `reefSceneRecord.ts` gives every object in every record version its allowed keys (scene, friend, recovery wrapper, snapshot, document, stroke, sticker, guide reference, paper, postcard), and any other key at any depth, in an inline setting too, makes the record damaged. `scripts/reef-check.ts` injects a stray `postcard`, `paperFile` or unknown key at every nesting level of every fixture and checks that each reads as damaged and allows no deletion. The per-slot tolerance main had stays only for invalid values in v1–v3 AsyncStorage settings. A `scene.json` that is newer than this build or damaged, a damaged or newer setting, or a pointer with no `scene.json` beside other files, makes the folder `kept`: no per-file removal, and Recently Deleted says postcards this version can't open are still on the device and that Clear all local work removes them, with no Try again. The reef itself shows the same state ("The reef record can’t be read", or "The reef is from a newer TraceBuddy") with only Go back. A file native can't read behind a valid pointer (torn, too large, refused by its validator) is damaged the same way. Only a failed read (I/O) is `unknown`, with Try again. A new postcard save refuses a newer or damaged scene and says why, with only Done: a newer scene asks the grown-up to update TraceBuddy, and a damaged one says the reef's saved pictures can't be read and that Clear all removes them.

**Postcards outside the reef.** Recently Deleted lists every postcard the reef can't offer for removal, as an "A paper drawing" placeholder with its own Remove for good (`changeReefPostcard` action `detach`, which takes only the postcard): one whose drawing is in Recently Deleted (the drawing's recovery stays as it is), one whose drawing is no longer on the device, and, in a build with the reef off (production pins `EXPO_PUBLIC_REEF=0`), every postcard in a reef place. Recently Deleted shows this section whatever the reef and paper flags, and Grown-ups says postcards can be in device backups whenever the device holds any, even with the reef off. "Holds any" is read from the reef folder only: any PNG, or a `scene.json` that is newer, damaged or fails to read. That check never reads the settings pointer and never reconciles, removes or writes, so opening Grown-ups changes nothing. "Holds any" means any entry besides `scene.json`, leftovers included, so the note shows whenever a reef file is on the device. A postcard whose drawing record, or Recently Deleted copy, can't be opened is listed the same way ("Its drawing can’t be opened on this device."). One whose own Recently Deleted copy is missing while another copy can't be read could be in that copy or gone, so it says "TraceBuddy can’t tell where its drawing is." and keeps Remove postcard for good (`unknownRecovery`, not counted as damaged). A damaged Recently Deleted copy affects only its own reef slot: the rest of the reef stays readable and removable. The gallery scan behind that check reads each drawing record on its own, so one damaged drawing in My drawings marks only the reef place it could be (a hidden friend whose copy is missing), and if the scan can't run at all the reef stays readable with only its hidden places unknown. Both hold with the reef off.

**Who can remove a postcard.** Only the three grown-up actions above. Reconciliation (opening the reef or Recently Deleted) never drops a drawing's place that carries a postcard because its drawing or Recently Deleted copy is missing or damaged: the place stays, and Recently Deleted lists the postcard as a placeholder with Remove postcard for good ("Its drawing is no longer on this device."). Once its postcard is removed, the empty place is let go. Remove for good on a drawing keeps its postcard: the postcard moves to Recently Deleted, and the drawing's tombstone (`removing`) covers only the drawing record. Removing a drawing's postcard from the reef also moves it to Recently Deleted. Any other change that takes a drawing's place away keeps its postcard in Recently Deleted (`keepPostcards`). Replacing a reef place that holds any postcard, standalone or beside a drawing, shown or hidden, needs a grown-up's approval and keeps that postcard in Recently Deleted; an update of the drawing keeps its own postcard beside it, and the reef keeps showing it. A save never drops a postcard the scene file on disk names (see the restore case above).

**Tests.** `scripts/reef-check.ts` covers paper off (placeholders, per-postcard removal, removal for good, a postcard swap, screen play), a device restore where the AsyncStorage pointer and a quarantined postcard both come back (blocked before first display, removable, screen play), and main at ad79984 reading what this build wrote (fixtures in `scripts/fixtures/app-ad79984`).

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
  - every write into staging comes after the folder is excluded from backup and the exclusion is read back (fails if the record is written first);
  - native has no sweep and never lists the reef folder, removes only the names it is given after checking the exact bytes of every source and the keep set, and is reached only from Remove postcard for good and Remove leftover files; launch and the Grown-ups check only read;
  - each scene write stages under its own `.staging-<UUID>` and `scene.<UUID>.ready`, refuses to reuse either, and removes only what it created;
  - the drawing backup reader (`readDrawingBackupImage`, which the export uses) refuses every `.reef` and staging path without reading it, and still exports a kept photo (fails if its folder guard is loosened);
  - postcards are drawn without an image cache.

## Still needs a physical device

- The camera route end to end in the Release family build: still capture, edge legibility, and a crop with a real hand or object at the edge.
- A real device backup made during crop review and restored before first launch (iCloud or Finder), on the current build and an earlier compatible one.
- Edge legibility and the hold gestures with VoiceOver.

## Recommendation

Roll out in two stages.

**(a) Supervised, now.** Once this branch is merged (without the event-reader fix, paper entry can't complete), turn `EXPO_PUBLIC_REEF_PAPER` on in a Release build for the grown-up tester to check the camera route with artificial sheets like the ones here. On every route the Simulator could run, the approved crop keeps nothing from outside it, carries no camera metadata, and nothing unapproved touches disk; a rejected frame leaves no copy anywhere.

**(b) Family use with children's real drawings: not yet.** Wait for all three of these:

1. A real device backup made during crop review and a restore inspected before first launch, then after launch, on the current build and a compatible earlier one. The backup must include a known-safe control (an approved postcard and an ordinary kept drawing) that is confirmed present in the backup and in restored storage before first launch, so an empty restore can't pass. On first offline launch, on both builds, affected older postcards must stay hidden.
2. Containment that keeps per-postcard removal and screen play working when paper is turned off or a crop defect is found (#248). Built in #248; see "Quarantine".
3. Corrected in-app and web wording for postcards, device backups and picked-photo metadata (#248). The in-app reef note is corrected in #248. The web page and the picked-photo metadata note are still open.

Keep #130 open until then. Track the My photo metadata gap separately: it affects drawing backups whether or not the reef is on.
