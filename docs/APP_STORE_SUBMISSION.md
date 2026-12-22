# TraceBuddy App Store Submission Notes

For TraceBuddy GU 2.0, use [the 2.0 listing and App Review notes](app-store/2.0-listing.md). The sample copy and release notes below are for earlier builds.

## Important release note

Do not rely on build numbers recorded in documentation. Before every release:

1. Check `expo.version` in `mobile/app.json`; this is the public version customers see in the App Store.
2. Run `eas build:version:get --platform ios`; with `appVersionSource: "remote"`, this remote iOS build number is authoritative for production builds.
3. Confirm the newest processed build in App Store Connect matches the version page that will receive it.
4. Test that exact build on a real device before App Review submission.

EAS is configured with remote build-number management and `autoIncrement: true` for production. `eas build:version:set --platform ios` changes that remote build-number state; it does not change the public `expo.version`. Edit `expo.version` deliberately when preparing a new public App Store version.

## Public app name

The App Store listing currently shows `TraceBuddy (84e443)`, which should not be used publicly.

Recommended App Store name options, all under 30 characters:

- `TraceBuddy Kids Tracing`
- `TraceBuddy Drawing Helper`
- `TraceBuddy Trace & Color`

Recommended choice: **TraceBuddy Kids Tracing**

The in-app display name can remain **TraceBuddy**.

## Subtitle

Recommended subtitle:

```text
Camera tracing for kids
```

Length: 23 characters, max 30.

## Promotional text

Recommended promotional text:

```text
Turn a phone or iPad into a kid-friendly tracing helper with camera-over-paper tracing, on-screen coloring, custom words, colors, and brushes.
```

Length: 142 characters, max 170.

## Description

Recommended description:

```text
TraceBuddy helps kids practice drawing, tracing, coloring, and early writing with a phone or iPad.

Pick a simple line-art picture, type a custom name or phrase, or choose a local image from the device. TraceBuddy can show the guide over real paper using the camera, or open a locked on-screen coloring canvas for finger and stylus practice.

Features:

• Camera-over-paper tracing with adjustable guide opacity, scale, rotation, and position
• On-screen coloring and tracing mode for times when paper setup is not available
• Locked canvas by default so little hands can draw without accidentally moving the page
• Optional pan and zoom for tracing small details
• Built-in kid-friendly tracing templates
• Guided lessons that teach pictures one friendly step at a time
• Family drawing activities for taking turns, telling stories, and making keepsakes
• Custom word, name, and phrase tracing
• Marker colors, brush sizes, and pencil, marker, crayon, and paint styles
• Local photo selection for tracing personal references
• Previous Work saved privately on the device
• Printable and shareable tracing worksheets
• No account, no ads, no analytics, and no automatic cloud uploads

TraceBuddy is designed for parents and children to use together. A parent can pick or upload a guide, set up the camera or practice screen, and let the child trace at their own pace.

Privacy is simple: camera video, selected images, custom words, and drawings stay on the device unless you explicitly share a worksheet through the system share interface. TraceBuddy does not automatically upload photos or camera frames to a server.
```

Note: If Apple rejects bullet characters, replace each bullet with a hyphen.

## Keywords

Recommended keywords, max 100 characters:

```text
tracing,drawing,coloring,kids,practice,handwriting,letters,sketch,art,worksheet,camera
```

Length: 86 characters.

## Support URL

Recommended support URL:

```text
https://tracebuddy-gu.netlify.app/support.html
```

## Marketing URL

Optional. Recommended for now:

```text
https://tracebuddy-gu.netlify.app
```

## Copyright

Recommended copyright:

```text
© 2026 Shimizu Technology
```

If Apple requires the seller's legal name, use:

```text
© 2026 Leon Ambrosio Shimizu
```

## Category

Recommended primary category:

```text
Education
```

Recommended secondary category:

```text
Graphics & Design
```

Alternative secondary category: `Kids`, only if intentionally opting into the Kids category requirements. For the first release, prefer Education + Graphics & Design.

## Age rating

Expected rating: **4+**.

Suggested questionnaire answers:

- Cartoon or fantasy violence: None
- Realistic violence: None
- Sexual content or nudity: None
- Profanity or crude humor: None
- Alcohol, tobacco, drug references: None
- Medical or treatment information: None
- Gambling: None
- Horror/fear themes: None
- Mature/suggestive themes: None
- Unrestricted web access: No
- User-generated content: No public user-generated content
- Allows users to interact with each other: No
- Shares location: No

The app lets a user choose a local image from their own device, but it does not automatically publish or share user-generated content. A user may explicitly share a generated worksheet through the system share interface.

## App Privacy

Recommended privacy policy URL:

```text
https://tracebuddy-gu.netlify.app/privacy.html
```

Recommended App Privacy declaration:

```text
Data Not Collected
```

Rationale:

- No accounts.
- No analytics.
- No ads.
- No backend.
- No tracking.
- No uploaded photos, camera frames, practice drawings, or custom words.
- Camera and photo-library access are used locally on the device and are not collected by Shimizu Technology.

Tracking:

```text
No, this app does not track users.
```

Advertising identifier / IDFA:

```text
No, this app does not use the advertising identifier.
```

## Content rights

Recommended answer:

```text
Yes, we have the rights to use the content in the app.
```

Review note if needed:

```text
TraceBuddy includes original app artwork and built-in tracing templates from original, public-domain, or CC0-compatible sources documented in the repository. The app does not stream or download third-party media.
```

## Export compliance

Recommended answer:

```text
No, the app does not use non-exempt encryption.
```

The iOS config includes:

```json
"ITSAppUsesNonExemptEncryption": false
```

## App Review information

Sign-in required:

```text
No
```

Contact information:

- First name: Leon
- Last name: Shimizu
- Phone: use the developer account phone number
- Email: use the developer account email address

Recommended notes for reviewer:

```text
No login is required.

To test TraceBuddy:
1. Open the app.
2. Choose any built-in drawing from the picker, or open the Together card to try a family activity.
3. Choose Paper Lock, open a drawing, complete the parent safety checks, and allow camera access.
4. In Surface Lock, move the device slowly over a flat table until the guide appears. Align it with the size/rotation/nudge controls, tap Lock to paper, then move the device to confirm the guide stays in the same physical place.
5. Optional marker path: choose Marker Lock and tap Print the 50 mm Paper Lock marker. Print at 100% scale, place the marker flat beside the paper, and keep the square visible while locking the guide.
6. Use Reset to relock, or Camera in the header to reach the regular camera-overlay fallback without a marker.
7. Choose On-screen practice to test tracing, coloring, autosave, and Save image. Open Learn for a guided lesson or custom word practice.
8. Print or share a worksheet from a drawing card or family activity.
9. Camera permission is used for the live tracing camera and on-device Paper Lock tracking. Camera frames and spatial anchors are not recorded, uploaded, or saved between sessions.
10. Photo-library permissions are optional and used only to select local images or save a finished drawing to Photos.

TraceBuddy has no accounts, ads, analytics, backend, automatic cloud uploads, or remote image processing. Camera frames are not recorded. Selected images, custom words, and practice drawings may be saved in private on-device storage for Previous Work until the user deletes them or removes the app. Worksheet sharing happens only when the user chooses it and may send the selected PDF outside the device through the system share interface.
```

## Version 1.3 TestFlight notes

```text
TraceBuddy 1.3 introduces Paper Lock, a new iOS augmented-reality tracing mode:

• Lock any built-in picture, custom word, or local image to a real tabletop or printed marker
• Move the iPhone or iPad while the guide stays in the same physical place
• Choose Letter or A4 paper in portrait or landscape
• Adjust opacity, size, rotation, and position with accessible controls
• Recover from limited/lost tracking with clear status and Reset actions
• Use the parent safety checklist and low-distraction child trace mode
• Fall back at any time to regular Camera Trace or On-screen practice

Please test Paper Lock on a physical AR-capable iPhone or iPad; AR world tracking is not available in the Simulator. Start with Surface Lock on a well-lit table. Marker Lock is optional and includes an in-app 50 mm marker print action. All AR processing stays on-device, and no spatial map is saved.
```

## Version 1.2 TestFlight notes

```text
TraceBuddy 1.2 is a major family-focused update:

• 54 individually reviewed tracing pictures with search, categories, difficulty, favorites, and recent picks
• Eight gentle guided drawing lessons and custom handwriting practice
• Twelve no-score Together activities for kids and grown-ups
• Printable/shareable worksheets and finished-drawing keepsakes
• A 30-second parent setup coach, saved alignment, and low-distraction child trace mode
• More reliable on-device saving, Previous Work, and local image cleanup

Please try Pictures, Learn, Together, camera tracing over paper, on-screen practice, worksheet sharing, and Save image. TraceBuddy does not automatically upload app data; worksheet sharing happens only when you choose it and may send the selected PDF outside the device through the system share interface.
```

## Screenshot requirements

Because the app supports iPhone and iPad, App Store Connect may require screenshots for both iPhone and iPad.

Current iPhone screenshot buckets shown by App Store Connect:

- iPhone 6.9-inch Display
  - Portrait size: `1320 x 2868`
- iPhone 6.5-inch Display
  - Accepted portrait sizes include `1242 x 2688` and `1284 x 2778`

Likely iPad screenshot bucket:

- iPad Pro 12.9-inch Display
- Common portrait size: `2048 x 2732`

Recommended screenshot set:

1. Picture picker with built-in tracing templates.
2. Camera trace mode with overlay controls.
3. On-screen coloring/practice mode with colors and brushes.
4. Custom word/name tracing.
5. Local-first privacy/setup message or curated templates.

Screenshot captions can be added visually if desired, but keep them honest and readable.

## Build selection

Before review submission, select the newest eligible processed build in App Store Connect under **TestFlight → Builds** and verify its source commit, public version, build number, and real-device test result.

The newest build isn't always eligible. Private builds such as `family-test` (side position tracing and the reef turned on for Leon's family) upload to the same App Store Connect app and show up in the same list. Before you select a build, look up its build number in EAS (`eas build:list --platform ios`) and confirm it came from the `production` profile. Never submit a `family-test` or `testflight-2` build for review.

## Pre-submit checklist

- App Store name no longer includes generated suffix.
- Subtitle, promotional text, description, keywords, support URL, copyright, and categories are filled.
- iPhone screenshots uploaded.
- iPad screenshots uploaded or iPad support intentionally disabled before build.
- App Privacy set to Data Not Collected.
- Age rating completed.
- Content rights completed.
- Export compliance completed.
- Pricing and availability completed.
- Latest compatible build selected.
- App Review notes filled.
- TestFlight build tested on real device.
