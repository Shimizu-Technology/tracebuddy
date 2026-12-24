# Privacy Notes

TraceBuddy is designed as a local-first tracing helper. The web and native mobile apps do not include accounts, a backend, analytics, ads, or cloud uploads.

## What the app accesses

### Camera

Trace mode asks the browser for camera access using `getUserMedia`. The Expo mobile app asks the operating system for camera access for Camera Trace and iOS Paper Lock. Camera Trace shows the feed behind the guide. Paper Lock uses ARKit to understand device motion, detect a horizontal surface or the bundled printed marker, and place the guide in physical space. On-screen practice does not require camera access.

TraceBuddy does not record, upload, or transmit camera video. Custom words/phrases and practice strokes drawn on the screen may be saved in private local app/browser storage for Previous Work, but are never sent to TraceBuddy servers.

### Uploaded images

Parents can upload or select a local image from the device to trace or add as a practice sticker. The image is read by the browser or Expo app and stays on the device. Web saved-work image data is stored locally in IndexedDB; photos picked from now on in the mobile app are re-encoded on the device and stored in app-local file storage without location data or other camera metadata (EXIF, GPS, TIFF, maker notes, XMP, or IPTC), so Previous Work sessions do not depend on temporary picker URLs.

Optional cleanup modes in the web app also run locally in the browser using canvas processing. TraceBuddy can create a temporary transparent background or line-art version for the overlay, but it does not upload the image, save it to a server, or send it to an AI service. Mobile selected images remain local app files. Earlier mobile photos (including Recently Deleted photo recovery copies) are cleaned in place on the device in the background whenever they can be safely decoded, and photos restored from older backups or leaving the device in a backup or Save to Photos copy are cleaned first.

### Paper detection

Paper detection samples the live camera frame into a small hidden canvas in the browser. It estimates where the sheet of paper is so the overlay can be aligned locally.

TraceBuddy does not upload, save, or transmit these sampled frames.

## What may be stored locally

Saved-work metadata, strokes, tool settings, custom text, local image references, favorite template IDs, up to eight recent template IDs, guided-lesson step/completion IDs, whether the parent setup coach has been completed, and one saved overlay alignment may persist on the device until local work is cleared, site data is cleared, or the mobile app is removed. A saved alignment contains only the overlay position, size, rotation, and opacity; it does not contain a camera image. After a restore, the native app keeps a short summary of the result (counts and fixed status messages, no drawing names or photos) until a grown-up closes it, starts another backup or restore, or uses Clear all. The web app uses `localStorage` and IndexedDB. The native app uses AsyncStorage and app-private files.

The apps clean uploaded-image files that are no longer referenced by Previous Work. This cleanup is best-effort because browsers and operating systems can interrupt storage operations.

### Browser app shell

The service worker caches the app shell so TraceBuddy can load more reliably after the first visit. Cached files can include:

- HTML/CSS/JavaScript app assets.
- The manifest file.
- The favicon.
- Built-in drawing assets bundled with the app.

The service worker does not cache camera video or uploaded image files.

### Saved drawings

When a parent or child taps Save image, the web app creates a PNG download in the browser. In the mobile app, Save to Photos needs a deliberate hold, a grown-up question, and a final decision that shows the picture and says where it goes; only then does the app ask the operating system to add one copy to Photos. Earlier Photos permission never skips these steps. This works the same on iPhone, iPad and Android. If the photo library syncs (for example with iCloud Photos or Google Photos), that copy can leave the device, and TraceBuddy can't take back a copy once it is in Photos. Worksheet actions use the browser's print/download controls or the operating system's print/share sheet. These actions happen only after the user chooses them; TraceBuddy does not upload the drawing or worksheet. The user controls any destination selected in the system share sheet.

Which steps apply depends on the app:

- **Web app:** Delete removes the drawing's saved record in the browser straight away. There is no Recently Deleted.
- **Native 2.0 interface (iPhone, iPad and Android):** Delete and Start over move the drawing, its private photos and its lesson step to Recently Deleted on the same device. A grown-up opens it from Grown-ups.
- **Native 1.x interface:** Delete and Clear drawing move the drawing to Recently Deleted. It opens from My drawings. Clear local work also empties Recently Deleted along with other local work.

In both native interfaces:

- A drawing stays in Recently Deleted with no time limit, until a grown-up restores it or removes it for good, or until Clear all (2.0) or Clear local work (1.x) empties it.
- In the 2.0 interface, Start over on a page that only has a chosen photo, with nothing drawn on it, keeps the photo on the page and adds nothing to Recently Deleted. In 1.x, Clear drawing is turned off on such a page.
- If a drawing's photo is missing, Recently Deleted can offer to bring back only its marks. A drawing that was only a photo can't come back once that photo is gone.
- Remove for good takes the drawing out of Recently Deleted. It also removes any legacy copy of the drawing’s marks from the reef. The drawing is gone from the reef when it is gone from My drawings. It doesn't reach a copy that was already restored to My drawings, and it keeps any photo another saved drawing still uses. Removal can report success before every unused photo file is gone; TraceBuddy retries that cleanup later. A grown-up can also remove an unreadable recovery file.
- New drawing backups leave out what is in Recently Deleted. A backup file made earlier can still contain it, and nothing here changes that file. Restoring it skips the matching drawing only while that drawing is in Recently Deleted on this device. After Remove for good, restoring an older backup can bring the drawing back.

Clearing TraceBuddy's browser data or deleting the mobile app removes remaining private app data. Images already saved to the Photos library must be deleted from Photos separately.

### Lessons, Draw it again and recovery

Lesson progress stays on the device with the lesson's drawing. Draw it again keeps the finished picture in My drawings and starts the lesson again at the first step.

When a lesson drawing is restored from Recently Deleted, where it goes depends on the lesson now:

- If nothing new is drawn in the lesson and the lesson is still at that drawing's step or at the first step, the drawing goes back into the lesson at its own step.
- If the lesson has a newer drawing or is at some other step, the drawing comes back as one separate picture in My drawings. If a picture with all the same marks is already there, for example from Draw it again, that picture is the copy. The lesson keeps its newer drawing and step.

Trying the restore again after an interruption never makes a second copy.

### Drawing backups (native 2.0 interface)

Backups are in Grown-ups, which only the 2.0 interface has, on iPhone, iPad and Android. A grown-up holds Back up drawings and confirms. The app makes one backup file with saved drawings, the photos used in them that are still available (cleaned of location data and camera metadata before leaving the device), lesson progress and favorites, and opens the system share sheet. The file can hold a child's drawings and photos. Drawings in Recently Deleted are left out. The file is plain JSON and is not encrypted. Once it is handed to the share sheet, the grown-up decides where it goes; it can leave the device if it is sent to someone or saved to a synced folder such as iCloud Drive or Google Drive. TraceBuddy can't change or delete that file later, and Clear all doesn't reach it.

Restoring starts with a file the grown-up chooses, a review of what it holds, a hold and a final decision. The original file stays where it was. A restore can:

- add drawings that aren't on this device, including one removed for good if the backup still has it;
- replace a drawing here with the backup's newer version. The newer version can change which photos the drawing uses: a photo sticker that isn't in it goes, and TraceBuddy then tries to remove that photo's private file if no other drawing uses it. If that removal fails, the file can stay on the device until a later cleanup removes it. That drawing is skipped when the newer version would drop its paper photo, or when one of its photos can't be checked in the backup and the photo here isn't known to be lost. Other drawings in the backup can still restore;
- repair a drawing here whose photo is missing, when the backup has a readable copy of that photo.

A drawing that is in Recently Deleted on this device is skipped, and the app says so. Restoring the same file twice does not add a second copy.

### Clear all local work (native 2.0 interface)

In the native 1.x interface, Clear local work removes the same local work, the reef included, and takes the same grown-up check first: a hold, then the grown-up question, then its own confirmation. A tap only says to hold. With VoiceOver, activating the button asks the grown-up question directly; the question is the check. In Grown-ups, after the grown-up check and two confirmations, Clear all removes TraceBuddy's drawings, photos, words, setup, preferences, Recently Deleted and repair items, previews and the reef on this device. It can't be undone. It also cancels any backup, share, print or Save to Photos that is still waiting for approval.

Clear all can finish with two things left on the device. The app says so each time:

- **Repair files the device won't erase.** TraceBuddy moves them out of its live folders, where it can't open them, and tries to remove them again each time it opens.
- **Cached photo previews.** If the app can't clear every one, deleting the app removes that cache.

Clear all also leaves these alone:

- Copies already saved to Photos, backup files, shared files and prints stay where they went. A share sheet that is still open may lose access to TraceBuddy's copy.
- Device backups such as iCloud or Google backups follow the device's settings.
- Camera and Photos permissions stay the same.

When a clear doesn't finish:

- **"Clear all couldn't start":** nothing was removed. The work is still there. Free some space and run Clear all again.
- **The app closes right after the final confirmation, before the clear is recorded:** nothing is removed, and nothing resumes. The drawings are still there when the app opens again. A grown-up has to run Clear all again.
- **The app closes after the clear is recorded:** the app holds local work on "Local work is on hold" and tries to finish the clear when it opens again, or when a grown-up chooses Try again. If the device keeps failing, the app stays on hold and the work stays hidden until a try succeeds.

### Reef and paper review (internal builds only)

The reef and paper review are trials. Production builds turn both off, and only internal builds that opt in show them. For screen drawings, TraceBuddy stores a list of drawing IDs and creation times on this device. It reads the drawings from My drawings when opening the reef, so changes appear the next time it opens. The reef shows the child’s marks on paper cut around them. A few loose marks, or Fill used on the guide itself, are held together by the guide’s shape instead. A drawing without an eye can get the guide’s eye when it falls on the paper. The guide’s lines are never shown. A drawing that is in Recently Deleted stays offscreen. Restoring it brings it back if it is still on the list. Older builds saved copies of up to two screen drawings in the reef record. The reef now has two places for approved paper drawings. A legacy copy can stay in its place, even while its drawing is in Recently Deleted. Remove for good, Clear all, or using that place for paper removes the legacy copy. The screen drawing swims from My drawings while it is on the list. Clear all and Delete all erase the reef list, the old reef record, the postcards and their Recently Deleted copies, even when both reef flags are off.

Paper review opens only where the iOS review module and the native camera coordinator are both in the build. It isn't available on Android, even in a build that turns it on, and Grown-ups only mentions it where it can open. Camera permission and missing camera hardware are handled inside the review once it opens. A grown-up can photograph a paper drawing or start with a photo or decorated copy from My drawings. Starting needs a deliberate hold or the accessible action, then the grown-up question. The grown-up checks the crop and separately confirms the exact postcard shown. The camera frame and unapproved previews stay in native memory. Retake, cancel, leaving or an interruption clears them.

TraceBuddy encodes only the confirmed page. The saved postcard has no camera metadata, GPS, embedded thumbnail or pixels from outside the crop. Each postcard is stored in its own PNG file. The reef record holds its ID and checksum. Standalone postcards stay in the reef or its Recently Deleted section. Replacing or removing one moves it to Recently Deleted. Restoring into an occupied place requires a grown-up to choose that place and keeps any displaced standalone postcard in Recently Deleted. A place that holds a drawing’s postcard, even one hidden with its drawing, is also replaced only when a grown-up approves it, and that postcard goes to Recently Deleted too. A postcard made from a saved drawing follows that drawing’s deletion and recovery. If the drawing is removed for good, its postcard stays in Recently Deleted until a grown-up removes it. Removing such a postcard from the reef clears that drawing’s reef place and moves the postcard to Recently Deleted; the drawing stays in My drawings. Making or removing a postcard leaves the original in My drawings alone.

TraceBuddy drawing backups omit the reef list, postcards and their recovery copies. Approved postcards can be included in iCloud or computer backups of the device, and Grown-ups says so where it describes the reef. TraceBuddy builds from before reef postcards refuse the postcard reef record and leave it alone. Builds that already had postcards, including the build just before paper containment (#248), read it normally: with paper on, they show postcards and can offer Restore for one in Recently Deleted. A quarantine (below) therefore holds only in builds that carry the same entry, so any build used to roll back must carry it too. Rolling back to that build also brings back its cleanup at launch: if postcard files restored without the reef pointer are still on the device, its first launch deletes them.

No new camera capture or preview made by a paper review is written to the device before the grown-up's final hold on the postcard: no file, image cache or Photos copy. A device backup taken during a review therefore can't contain a new capture or an unapproved preview. A review that starts from a photo already kept in My drawings leaves that original where it is, and it stays eligible for device backup like any kept photo. A review cut short by closing the app leaves nothing new behind . Saving stages the approved record and PNG in a folder excluded from device backups. Only files still in that folder are excluded: the save moves them out before it commits the reef record, so a save interrupted at that point can leave the approved postcard and an uncommitted record where a device backup includes them. They stay until a grown-up removes them as leftover files (below). Each save stages under names of its own and never removes or replaces what another save left. A save that fails removes only what it created itself: its staging, and a new postcard picture it had just moved into place before the reef record that would name it was committed. Approved postcard files can be in a device backup and in restored storage, but TraceBuddy's settings, which hold the pointer to the reef, were excluded from device backups in Simulator testing (a real restore test is still pending). If a restore brings back the postcard files without that pointer, they don't reappear in the reef, and TraceBuddy doesn't delete them on its own. Recently Deleted lists each postcard the restored reef file names, in every build, including builds with the reef and paper drawings turned off, and a grown-up can remove each one for good. Recently Deleted lists any other restored pictures as leftover files a grown-up can remove. If a postcard is saved first, the restored postcards go to Recently Deleted instead of being dropped. If the restored reef record is from a newer TraceBuddy or can't be read, the files are kept instead, Recently Deleted says so, and Clear all removes them. The files can also be in the device backup itself, which TraceBuddy can't reach. A postcard file that no longer matches its checksum isn't shown, and a grown-up can still remove it. A build with paper review turned off shows each postcard, in the reef and in its Recently Deleted section, as a plain "A paper drawing" tile without its picture. A grown-up can still remove each one with a hold and the grown-up question, and Clear all still erases them. A build can also quarantine postcard versions it knows to be defective. The list is part of the app itself, not saved with the reef, so it applies from the first launch, including offline and after a device restore. A quarantined postcard is shown the same way: no picture in the reef, Recently Deleted, previews or exports, and only Remove for good is offered for it. Screen drawings in the reef keep working, and photos kept in My drawings aren't changed. A postcard made from a drawing that is in Recently Deleted is hidden in the reef with that drawing. A grown-up can still remove that postcard for good from Recently Deleted, shown the same way, and the drawing stays there. A postcard whose drawing is no longer on the device, or can't be opened, is listed there the same way. Apart from a failed save removing its own uncommitted files, TraceBuddy never deletes a reef file on its own: a launch, a visit to the reef or Recently Deleted, or a retry deletes nothing. The one exception is a Clear all a grown-up already confirmed: if the app closed before it finished, the next launch finishes it (see above). Only three grown-up actions delete reef files, each behind a hold and the grown-up question: Remove postcard for good (that postcard's picture and any file that belongs to it), Remove leftover files (exactly the items it lists) and Clear all. Opening the reef or Recently Deleted, and launch, don't write the reef record either: it changes only when something is saved, removed, swapped or cleared. No save names fewer postcards than the reef records already name, so a save, even one interrupted part way, never turns a postcard into a leftover; only Remove postcard for good takes one out. When a save first moves the reef record into its file, the record is read back before it replaces the reef file, and again before TraceBuddy relies on it. Every reef record is checked as it will be read back before anything is written: a legacy screen drawing still in the record is saved exactly as it was stored, and a record that wouldn't read back is refused with nothing written, so no save can lock the next one. A postcard is listed and can be removed whichever of its files are still there, even none. Trying again after an error only reads the reef again: a drawing that couldn't join the reef is never sent again unless the child chooses Send again. A control to remove or restore a postcard is shown only when that change can be saved; when a reef record can't be read, Recently Deleted lists the postcards with Clear all as the way to remove them. Paper review says when a paper save is blocked. A failed screen drawing send leaves the drawing in My drawings. A quick second tap on a reef button does nothing. Builds with the reef turned off, as production builds are, still list every stored postcard in Recently Deleted the same way so a grown-up can remove it, and Grown-ups still says stored postcards can be included in iCloud or computer backups. That note follows the files on the device: it shows whenever any reef file other than a readable reef record is there, leftover files included, and says "reef files" when anything besides pictures is there. Remove postcard for good saves the reef record first and then deletes the postcard's files. It reports success only once no reef record names the postcard. If the deletion fails or the app is closed first, nothing retries on its own: the file stays, and Recently Deleted lists it as a leftover picture. Recently Deleted lists as leftover files every item in the reef folder that no reef record names (the reef file, the reef setting, or a Recently Deleted copy in either): a picture, staging folder or temporary record left by an interrupted save or a failed removal, and pictures restored without a reef record. It counts PNGs as pictures and everything else as files. Remove leftover files deletes exactly the items it listed, folders included, and nothing if the folder changed since. It is offered only when every reef record can be read, and only for names TraceBuddy recognises as its own. Anything else, such as a file whose name isn't a postcard's, is listed with Clear all as the way to remove it. A paper photo still waiting for reef review, and its previews, are never in a drawing backup. An ordinary kept photo or paper keepsake in My drawings is, as described under Drawing backups. Reef postcards are never in a drawing backup either (scripts/paper-privacy-check.ts and docs/PAPER_PRIVACY_CHECK.md).

This is separate from Snap your drawing in the ordinary paper flow, which saves a still photo in My drawings only when Keep it is chosen.

## Permissions

Camera and photo-library permissions are controlled by the browser and operating system. A parent can revoke access in browser, app, or system settings.

## Network behavior

The web app needs network access to load the deployed site the first time. After the service worker caches the shell, the interface may load offline, but real camera behavior still depends on the browser and permission state.

An installed development build needs network access during local development to load the JavaScript bundle from the local Expo server. Production and TestFlight builds bundle the app code. None of these builds send camera video or selected images to TraceBuddy servers.

## Paper Lock on iOS

Paper Lock uses on-device ARKit processing to find a horizontal surface or recognize the optional printed TraceBuddy marker and anchor the tracing guide to real paper:

- AR camera frames are processed on the device.
- Camera video is not recorded or uploaded.
- Selected images and tracing guides stay on the device.
- No accounts, analytics, ads, or tracking are required.
- Spatial anchors and world maps are not saved between sessions.

## Future changes

If future versions add accounts, uploads, analytics, remote AI processing, cloud storage, or any off-device AR/image processing, this privacy document must be updated before release.

Until then, the intended boundary is simple: camera and selected images stay on the device.
