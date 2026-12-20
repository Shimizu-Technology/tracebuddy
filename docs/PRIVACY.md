# Privacy Notes

TraceBuddy is designed as a local-first tracing helper. The web and native mobile apps do not include accounts, a backend, analytics, ads, or cloud uploads.

## What the app accesses

### Camera

Trace mode asks the browser for camera access using `getUserMedia`. The Expo mobile app asks the operating system for camera access for Camera Trace and iOS Paper Lock. Camera Trace shows the feed behind the guide. Paper Lock uses ARKit to understand device motion, detect a horizontal surface or the bundled printed marker, and place the guide in physical space. On-screen practice does not require camera access.

TraceBuddy does not record, upload, or transmit camera video. Custom words/phrases and practice strokes drawn on the screen may be saved in private local app/browser storage for Previous Work, but are never sent to TraceBuddy servers.

### Uploaded images

Parents can upload or select a local image from the device to trace or add as a practice sticker. The image is read by the browser or Expo app and stays on the device. Web saved-work image data is stored locally in IndexedDB; mobile saved-work images are copied into app-local file storage so Previous Work sessions do not depend on temporary picker URLs.

Optional cleanup modes in the web app also run locally in the browser using canvas processing. TraceBuddy can create a temporary transparent background or line-art version for the overlay, but it does not upload the image, save it to a server, or send it to an AI service. Mobile selected images remain local app files.

### Paper detection

Paper detection samples the live camera frame into a small hidden canvas in the browser. It estimates where the sheet of paper is so the overlay can be aligned locally.

TraceBuddy does not upload, save, or transmit these sampled frames.

## What may be stored locally

Saved-work metadata, strokes, tool settings, custom text, local image references, favorite template IDs, up to eight recent template IDs, guided-lesson step/completion IDs, whether the parent setup coach has been completed, and one saved overlay alignment may persist on the device until local work is cleared, site data is cleared, or the mobile app is removed. A saved alignment contains only the overlay position, size, rotation, and opacity; it does not contain a camera image. The web app uses `localStorage` and IndexedDB. The native app uses AsyncStorage and app-private files.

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

In the web app, deleting work removes its saved session. In the iPhone, iPad and Android app, Delete, Start over and Clear drawing move the drawing, its private photos and its lesson step to Recently Deleted on the same device. It stays there with no time limit. New drawing backups leave it out. A backup file made before it was deleted can still contain it, and deleting it here doesn't change that file. Restoring that file skips the matching drawing only while it is in Recently Deleted on that device. When saved work is removed, TraceBuddy attempts to remove any private uploaded-image file that no other saved work uses. If the browser or operating system interrupts image cleanup, the app reports the incomplete cleanup and Clear local work can be used again to retry. Clearing TraceBuddy's browser data or deleting the mobile app removes remaining private app data. Images already saved to the Photos library must be deleted from Photos separately.

What takes a drawing out of Recently Deleted depends on the app's interface:

- **2.0 interface:** a grown-up can restore or permanently remove one drawing. They can also remove an unreadable recovery file. An older backup may contain a copy that can come back if a grown-up confirms restoring that backup after removal.
- **1.x interface:** a grown-up has the same Recently Deleted choices. Clear local work also removes everything in Recently Deleted along with other local work.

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
