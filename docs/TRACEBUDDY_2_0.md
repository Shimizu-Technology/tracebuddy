# TraceBuddy 2.0

The plan and design spec for the TraceBuddy 2.0 redesign. This is the source of truth for 2.0 work. A PR that builds or changes a 2.0 screen keeps that screen and this document in agreement. Legacy screens are out of scope until their 2.0 replacement lands (see Phases).

Status: approved direction, 24 November 2026. The review behind it is at https://claude.ai/artifact/BUhKdDJVfcb6VNKEYdMqum (private to Leon).

## Decisions

| Question | Decision |
|---|---|
| Platform | The iPhone/iPad app leads. Web comes second and gets 2.0 after native ships. |
| 1.3 | Not released. The App Store goes from 1.2 to 2.0. `main` already includes the 1.3 safety work, and 2.0 keeps it. |
| Art | A new picture set made by image generation, converted to vector outlines, and reviewed one by one. After the style test (PR #47), Leon chose **two styles**: every picture comes in **Simple** (Storybook soft, for little kids) and **Detailed** (picture-book ink with heavier, traceable lines, for older kids and adults). |
| Cuts | Use the "Cut, fold, or gate" table below. |
| Read-aloud | Yes. On-device speech (`expo-speech`), on by default in Learn and off by default elsewhere. Offline and private. |
| Audience | From toddlers who can hold a phone through to adults. A child who can't read must be able to draw. An adult should get a serious tracing tool without hunting for it. |
| Store name | Keep **TraceBuddy GU**. See [the 2.0 listing](app-store/2.0-listing.md) for submission copy. |

## Who it's for

- **A young child (2–8)** who can't read. Picks a picture by how it looks, draws, finishes, and finds it again tomorrow. Must never get stuck or delete the family's work.
- **A parent or grandparent** who isn't comfortable with tech. Sets up paper tracing in under a minute without reading instructions or knowing words like opacity or overlay.
- **An older kid or adult** tracing their own photo or art onto paper. Wants direct, precise control and nothing childish in the way.

## Design rules

Every 2.0 screen follows these. A PR that breaks one needs a written reason.

1. **Pictures first.** The first screen shows things to draw. Mode choices come after a picture is picked.
2. **Touch the picture, not buttons about it.** Drag moves, pinch resizes, twist rotates. Fade is one slider that stays on screen. Arrow-button nudges and +/- steppers are only fine-tuning extras.
3. **Keep the work visible.** Adjustment panels are short (40% of the screen at most on phones), swipe down to close, and leave the subject visible. Move the subject up when an adjustment panel needs room. The brush tray and shade fan are temporary pickers next to the tools. They keep the canvas framing fixed and close on an outside tap.
4. **Works without reading.** Every child-facing control is recognizable from its icon. Text labels help adults but never carry the meaning alone. When read-aloud is on, prompts have a speaker button.
5. **One main action per screen,** visibly larger and in the brand color. Everything else stays quiet.
6. **Grown-up actions behind a gate.** Deleting, clearing, settings, printing, saving to Photos, and the handwriting setup in Grown-ups (letter style, guide lines, practice sheets) need a parent gate. Typing a quick name or word, using a photo, and tracing do not, so children and adults are never blocked from drawing.
7. **Feel native.** Native stack transitions, swipe back, native sheets with detents, spring motion, haptics on lock, unlock, undo, and done. Respect Reduce Motion and Dynamic Type.

## Visual system

- **Type:** Nunito (open source, rounded, very legible) for everything, from `@expo-google-fonts/nunito`. Display 800, titles 700, body 600, small 600. Scale: 34 / 28 / 22 / 17 / 15 / 13. Body never below 15. Supports Dynamic Type up to accessibility sizes without clipping.
- **Color:** ink `#172033`, background `#FFFDF8`, surface `#FFFFFF`, action coral `#FF7A5C` with ink text (never white text on coral), muted `#5B6475`, hairline `#ECE7DC`. Category tiles use soft pastels (peach `#FFE3D6`, sky `#DFF0FF`, lilac `#F3E5FF`, butter `#FFF2C2`, mint `#DDF5E6`, rose `#FFE0EC`). Color comes from the art and the one main action. All text pairs meet WCAG AA.
- **Shape:** tiles have a 24 radius, sheets 28, buttons are fully rounded. Resting surfaces have no borders. Use one soft shadow (`0 4 16 rgba(23,32,51,.08)`) for floating things only. No cards inside cards.
- **Targets:** child controls are at least 64 pt, adult controls at least 48 pt, and nothing interactive is under 44 pt.
- **Icons:** one rounded icon family (Phosphor, bold or fill weight; not duotone, which paints a tinted background shape) through a single `Icon` component. No emoji in the UI.
- **Motion:** Reanimated springs (damping about 18, stiffness about 180) for sheets and tiles, and 120–160 ms for press feedback (scale to 0.96). No entrance animations on frequent screens. One celebration moment on Done.
- **Tokens** live in one `theme` module. Components never use raw colors or sizes.

## Screens

### Home: "What do you want to draw?"

- Header: My drawings (icon plus the words and its count), Search and a quiet Grown-ups button stay in a bar that doesn't scroll with the pictures, so My drawings is always in reach. The bar uses the same spacing as the header on peer screens. On a phone held sideways it becomes a side rail so the pictures keep the full height. The rail takes at most 30% of the width. At large text sizes on a portrait phone, My drawings and its count get a full row under Search and Grown-ups. On the rail, the words wrap, the count moves below them, and the rail scrolls if it runs out of height. Neither layout caps the text size. Every target keeps its minimum size. The TraceBuddy wordmark sits in the bar on wide screens and above the title on phones and at the largest text sizes.
- **Just Draw:** a one-tap entry at the top of Home that opens a genuinely blank, untemplated page straight in On the screen—no camera, no setup, no Picture sheet, and no catalog art fallback.
- **Try a picture** sits under Just Draw in a fixed order (Fish, Puppy, Doodle Owl, Rocket, T. rex, Butterfly), in the household's style when that version exists, otherwise in the subject's only style (Doodle Owl is Detailed only). Saved work appears below it, so these tiles keep their place for fresh and returning households.
- **Who's drawing?** asked once on first launch with two big picture choices: **Little artist** (Home shows Simple pictures) and **Big artist** (Home shows Detailed pictures). A household that never chose draws Simple, and nothing is written until someone picks. The grid always shows one style so it stays consistent. The choice can be changed in Grown-ups. Home, picture groups and My words wait for that save to finish before reading the household style. Home only offers the first-time choice after confirming on this visit that no preference is saved.
- Pictures wait for the stored choice: while it loads, Try a picture shows quiet placeholders with nothing to tap, and no picture, group or search result can open in the wrong style. If the choice can't be read, Home says "Pictures could not load" with Try again and does not ask who is drawing again. My drawings, Grown-ups, Keep going, Learn to draw, My photo and My words keep working; search results wait for the style like the pictures do. Coming back to Home (say after a change in Grown-ups) reads the choice again. Until that read answers, the pictures keep their place in the last confirmed style but none opens, so Fish can't open in the old style. If the read fails, Home says "Pictures could not update" with Try again and the picture tiles are disabled. Picture groups follow the same rule. Home passes My words its style only once it is confirmed.
- **Keep going** card when there's recent work: a big thumbnail and one play button that reopens the last drawing exactly where it was. A **My drawings** card shows the latest four thumbnails in one row and the count. A fresh household gets no empty rows. A failed read says "My drawings could not load" (or "Some drawings could not open") with Try again. After a tap, and when coming back to Home reloads the library, the notice stays disabled until the reload answers. A Try again button stays the same size while it reads Trying again, on Home, in groups and on the Picture sheet.
- **My photo** (pick from Photos) and **My words** (type a name or phrase, then preview Bubble or Practice letters) share one row. Both are ungated. Handwriting setup options live in Grown-ups.
- My words opens before drawing begins. It uses a taller detent so the input, both style choices, live preview, and main action have room on a phone. Both Bubble and Practice can be picked straight away. Without a confirmed style from Home, the sheet reads the household's style and never submits Bubble on a guess. Until the read answers, or if it fails, nothing is selected and the sheet asks for Bubble or Practice. A failed read also offers Try again. A pick wins over a read that answers later.
- A horizontal **Favorites** shelf appears when there are favorites. Hearts follow the subject, so a favorite stays on the shelf in either style. Long-press a picture tile (or use its VoiceOver action) to add or remove a favorite. These are offered only once the saved favorites have been read; each asks for the opposite of the heart shown, and a repeat tap while it saves does nothing. Coming back to a screen reads favorites again. Until that read answers, hearts keep their place but can't be changed. If it fails, no heart or Favorites shelf is drawn from the old list, which another screen (such as the Picture sheet) may have changed. If favorites can't be read, Home says so with Try again, also while a search is open, and the query is kept.
- A grid of picture groups, two columns on phones and three to four on iPad. Each tile has a large cover picture on its category pastel with the group name below. Only groups available at the current level appear.
- Opening a group shows its pictures in the same responsive grid. Picture tiles use **color art** on a pastel background with the name below. Animals and Holidays have named sections. Letters and numbers has ABC and 123 sections, with uppercase and lowercase pairs for A–Z. Pictures without a section go at the end under **More**.
- The **Learn to draw** shelf sits above the picture groups. Each card has a quiet **Lesson** badge with a play icon under its picture; the badge grows with the text size and wraps without covering the art. **Play together** is planned below the groups.
- The search magnifier opens a field fixed above the list, so it is in view however far down Home was scrolled. A new query starts its results at the top. Back from a result returns to the same query and place. A typed query shows matching pictures (including letters and digits) in the household's style first, then subjects that only exist in the other style, in place of the groups.

### Picture

Opens as a native sheet over Home or the current picture group. On iPad it opens expanded so both drawing choices are in view.

- A large color preview, the name, and a **Simple / Detailed** switch. It starts on the household choice, or the style picked in My words, and only changes this picture. The switch appears only when both styles exist (Fish); a single-style subject shows a non-interactive "only style for this picture" label instead (Doodle Owl). The preview is sized from the subject, not the selected style, so switching (Fish has a lesson only in Simple) never moves the switch. For letters and numbers, Simple uses rounded Fredoka Bubble outlines. Detailed uses Andika Practice outlines with top, middle and baseline guides.
- A visible **Favorite** button (heart and word, with a selected state) for catalog subjects, not typed words or photos. It waits, disabled, until the saved favorites have been read, offers Try again if they can't be, and ignores a second tap while it saves. The switch and the heart share a row that wraps, so on a narrow phone or at a larger text size the heart moves to its own line instead of being clipped; at the largest sizes each part stacks at its natural height.
- Two large illustrated choices: **On paper** (camera over paper) and **On the screen** (draw with a finger).
- The last choice is remembered. A returning user sees it highlighted and can tap straight through.
- Paper Lock ("Stick to paper") is **off in 2.0** until it passes the physical accuracy test (see "Paper Lock before enabling" below). When it is turned on (`EXPO_PUBLIC_PAPER_LOCK=1`), it is a manual option inside On paper's More menu on AR-capable iPhones and iPads, not a third mode and not automatic. Choosing it automatically will be revisited after that test.
- Choosing On paper closes the sheet and opens On paper full screen (Close returns to the screen the picture was picked from).

### On paper (camera trace)

- Full-screen camera. The guide is the only thing in the middle and starts sized to a sheet of paper: a dashed, page-shaped frame (Letter proportions) with the picture inside it, so lining the frame up with the real paper's edges is the whole setup.
- Gestures on the guide: one-finger drag, pinch to resize, twist to rotate, all at once. Each frame is one transform around the fingers' midpoint, so the picture stays under the fingers. Dragging a corner handle resizes and turns for one-handed use. Snap to 0°/90°/180°/270°: it settles within about 4° and lets go past about 7°, with one light haptic. The guide's center always stays on screen. VoiceOver gets Make bigger, Make smaller, Turn left and Turn right actions.
- **Fade slider** fixed on the right edge, always visible while unlocked, with a live preview. It is an adjustable control for VoiceOver.
- Bottom bar with three buttons: **Page** (flip portrait/landscape), **Lock** (the main action), and **Done**.
- Top: Close (✕) at left, More (•••) at right.
- **More** opens a small, undimmed native sheet (40% detent) on a phone held upright, and a bottom card with the same contents on iPad and on a phone held sideways (iOS floats form sheets mid-screen on iPad). Neither covers the guide: the camera and guide move together, live, so the whole frame stays between the top buttons and the panel while nudging or resizing. Both swipe down to close, and turning the device closes More (it opens again in the form that fits). While a finger is on the guide with More open, the guide is kept inside the visible area above it. It holds:
  - fine-tune nudge
  - light lines (for dark paper)
  - mirror
  - center the picture (keeps its size, turn and page)
  - stick to paper (Paper Lock), on AR-capable devices, only when Paper Lock is turned on (off in 2.0)
  - setup tips
  - print this picture (gated) — later, with the grown-up gate
- **Lock** works once the camera shows the paper. It hides all controls except a small lock badge, keeps the screen awake, hides the status bar, and blocks every way out (swipe back, back, and any navigation) until unlock. Child mode is armed in the Lock handler before the locked screen shows: from then on in-app navigation (any `router` call or link) is refused before it reaches the navigator, system links are ignored, and swipe back is off. If the camera stops while locked, the screen stays locked and shows nothing that leads away. If the device turns while locked, the guide hides with a "Turn the device back" note and returns, unchanged, when it turns back. Unlocking takes a 1.5-second hold on the badge, with a progress ring and a haptic. A tap only shows "Hold to unlock". With VoiceOver, activating the badge asks for confirmation instead. Lock and child mode are one concept.
- **Remember the setup:** position, size, turn, fade and page are saved automatically for each screen orientation in `tracebuddy.savedAlignment.v1`, right away when the screen closes, the app goes to the background or the device turns. Each save reads, merges and writes in one queued step. The top-level fields keep the 1.x format (and hold the latest setup); 2.0 adds `page` and `byOrientation`. A 1.x saved setup is converted from the 1.x overlay's size and position and used until 2.0 saves its own.
- **First time only:** three illustrated tips (steady stand, whole page in view, even light), each one picture and one short line, with a speaker button when read-aloud is on (later, with read-aloud). Swipeable and skippable. Not a checklist gate. The "seen" flag reuses `parentSetupSeen`. The camera permission explanation is one sentence before the system prompt.
- If permission is denied, show a clear Open Settings action and a "Draw on the screen instead" option. Draw takes On paper's place (Home, then Draw, as from the Picture sheet), with the same picture and its photo kept. If On paper was opened from Draw's More ("Trace on paper instead"), it goes back to that same Draw instead of opening a second one. Permission is checked again when the app comes back to the front.
- **Stick to paper** (Paper Lock) is **off in 2.0**: with `build.production.env.EXPO_PUBLIC_PAPER_LOCK` set to `0` in `mobile/eas.json` its More row, its route and the hand-off to it are not shown or reachable, and its address leads to On paper. When turned on, it is a manual choice in More, on AR-capable devices only, never chosen automatically. It opens as `/paper/stick/[id]` after the camera screen lets go of the camera. From Lock on, the guide's pose is fixed in meters on the paper, so turning the device can't move it, and every placement request has its own attempt number so a late answer to an older one is ignored. It has the same gestures (without corner handles, because the guide lives in the AR scene and has no on-screen frame), fade slider, bar and VoiceOver actions, plus an always-visible tracking status. Lock places the guide on the paper first and turns on child mode only when tracking says the guide is held; child mode ends by itself if tracking slips. Placing, child mode and Done are separate states, so Done, a reset, leaving the screen, tracking loss, or the paper not being found ("Couldn't find the paper. Try again.") cancels a pending lock and gives Lock back. It uses Surface Lock and Letter pages; Marker Lock and A4 stay in the 1.x Paper Lock screen for now.
- **Done:** a gentle well-done moment ("Great tracing!", confetti-lite, one success haptic, a still version under Reduce Motion). The main action is **Snap your drawing**, with Keep tracing and New picture below it.
- **Snap your drawing:** the live camera full screen with the guide hidden, so the photo is just the child's drawing. A dashed box the size of the page says "Fit your paper in the box", with one big shutter and Back (to the well-done card). The photo then shows whole with **Retake** and **Keep it**. Keep it saves it in My drawings as a new drawing titled after the picture ("Puppy (on paper)") and returns to the card, which says "In My drawings" and offers no second burst. The photo is taken only when the user taps the shutter, stays on the device, and only goes to Photos if they choose. Snap is reached from Done, which isn't shown while locked, so child mode is unchanged. Android Back steps out of Snap; swipe back closes On paper as before. In the Simulator the shutter photographs the table stand-in.
- In the iOS Simulator (no camera) a table-and-paper stand-in replaces the camera so the screen and gestures can be tried.

### On the screen (draw)

- An edge-to-edge square document. The guide shows faintly under the ink, and its outlines are also drawn above the ink so coloring never hides them. This is today's "lines on top" behavior, now always on. A Just Draw blank page has no guide layer at all (on the canvas, thumbnail, copy, export, reopen, or backup/restore), hides Guide strength and Trace on paper in More, and exits cleanly without saving or creating a gallery tile if left untouched or emptied; a single non-erase mark or sticker counts and persists.
- One finger or stylus draws (with palm touches ignored while drawing with a stylus). Two fingers pan, zoom (zoom range 1–5×), and turn without leaving stray ink. Fit to screen (in More) smoothly resets zoom, position, and turn back to upright. No Draw/Move toggle.
- **Color rail:** 15 crayons, including White, Gray, and Skin (side rail on iPad and landscape, bottom strip on phone portrait). Tap a crayon to choose it. Tap the raised crayon again or hold any crayon to see five shades. The rail keeps the chosen shade and the drawing saves its exact color.
- **Tools:** four size dots (Fine, Round, Big, Huge), a button showing the current brush, Fill (where supported), a separate eraser, Undo, Redo, and **Done**. Each tool is an icon over its word, at least 64 pt, and large text never moves it. Done is wider than the tools beside it. An upright phone has two rows: Size, Brush, Fill, Eraser and Outline, then Undo, Redo and Done. Size opens the four dots over the picture. Tablets and phones held sideways keep the dots in the toolbar. A new Simple drawing starts with a broad crayon (Crayon at Big size) unless the artist has already chosen a tool. Tool, size, and shade choices persist in `tracebuddy.drawingTools.v1` through the shared settings queue and clear with Delete all; a new drawing or Start over maps a saved Eraser back to the last brush so a fresh picture never starts on Eraser. Undo and Redo apply to edits in the current session, and any new mark clears Redo. The brush button opens a tray with icons and stroke samples for Marker, Crayon, Watercolor, Pencil, and Fill. The tray and shade fan float next to the tools and keep the picture at its current size and position. Pick a tool, tap outside, or swipe down to close the tray. While erasing, tapping any crayon restores and saves the last brush, even if its color was already selected.
- **Watercolor:** new strokes multiply with the ink underneath them. Marker covers earlier ink. Saved Paint strokes keep their original appearance. A saved Paint brush selection opens as Watercolor.
- **Fill:** tap a closed region or the background of a line-art picture. The guide defines the boundaries, including the outlines of generated Bubble and Practice letters. Faint handwriting rules and drawn ink leave the regions open. A tap on a guide line leaves the drawing unchanged. Each fill is one undoable shape, and the eraser works on fills too. Where Fill cannot act (photos, older word guides that rely on SVG text, or regions that hit the fill limit), the app explains plainly and offers a visual brush alternative button instead of a dead control.
- Fill caches up to six guide masks at 500 × 500 pixels. It extends one mask pixel under the outline, simplifies and rounds the contour, and saves it in the 1,000-unit document space. Guides over 500,000 characters are ineligible. The search and contour tracing stop at 150 ms or 24,000 corners. If they hit either limit, the drawing stays intact and the app suggests using a brush.
- **Outline:** an eye button with the word Outline (Photo for an uploaded picture) hides both guide layers and shows them again at the same strength. Ink, fills, legacy stickers and Fill's boundaries stay as they are. It is a view setting like guide strength, not an edit: Undo and Redo never change it, and using it keeps Redo. Moving Guide strength in More shows a hidden guide again. A page with no line art or photo, such as a blank page, has no Outline button. The choice is saved with that drawing only (`guideHidden: true`; absent means visible) and carries through Done, thumbnails, copies, Save to Photos and backups. New drawings and Start over show the outline. A picture with no marks isn't saved, so neither is this choice.
- Grown-up extras in More (•••): guide strength, stickers and shapes (dragged and pinched directly, not moved with arrow buttons), clear all (gated), save to Photos.
- Lessons run inside this screen. The step strip shows the picture, step number, instruction, Listen, Trace and Copy. Each step shows one short demonstration stroke (or a still example under Reduce Motion or the header's still-example button) and speaks its cue once if read-aloud is on. The canvas takes ink from the first touch, even while the stroke or cue plays, and a stroke belongs to the step it started on. Below the canvas: Back, Replay, Skip (Next once the step has ink, Finish on the last step), Undo, Redo and Clear step. Undo, Redo and Clear step are scoped per step: clearing a step is one undoable edit with per-step Redo, and any new edit on a step discards that step's Redo.

### Done (keepsake)

- A short celebration: a confetti-lite burst or stamp drop, with a single success haptic. Reduce Motion gets a still version.
- The finished picture shown big, with optional stamps (star, heart, sun, flower, smile).
- Buttons: **Save to Photos**, **Keep drawing**, **New picture**. The work is already saved automatically before this opens.

### Save to Photos (grown-up decision)

- Every Save to Photos (Done, the My drawings menu, the paper keepsake photo, and the 1.x tools and keepsake) uses the same steps. On iPhone, iPad and Android a tap does nothing; the "Hold to save" line always sits under the label and keeps its space (hidden, not removed) while a save is busy. A 1.5-second hold, or the activate action in VoiceOver, TalkBack, Switch Control, Switch Access and Full Keyboard Access, opens a grown-up addition question with four answers. It counts only if, at that moment, the screen is the focused route, the app is active, the button is enabled and it is on the surface showing now (in 1.x, the tools row or the keepsake covering it); a hold or activation that lands late does nothing. While the button is disabled or busy (stamping, copying, deleting, an unreadable photo, a save in progress) it offers no hold and no activate action. A wrong answer saves nothing and asks a new question with the four answer buttons left in place, announced once; a press meant for the old question is ignored.
- The 1.x tools first settle and save the drawing inside the reserved flow ("Saving your drawing first…", with Cancel). A result that arrives after Cancel, Keep drawing, leaving, a change or a newer request is ignored.
- The right answer only shows the decision: the heading, then the actual picture, its name, "Goes to: Photos on this device", and a note that a synced library (iCloud Photos on Apple devices, Google Photos or another backup app on Android) can carry the copy off the device and that TraceBuddy can't take a copy back. **Save to Photos** there is the one explicit decision, and it stays disabled until that picture has fully loaded; if it can't load, only **Cancel** remains. The approval covers the drawing's exact saved contents, compared in full, not only a fingerprint. The picture sits inside the preview's rounded frame, so no corner of the export is hidden. The first heading focus waits until the sheet is actually presented and goes once to its latest heading (in 1.x the drawing settling and the question can both appear before that); a later step's heading gets focus once, and a pending focus is dropped when the sheet closes, changes step or goes away. On Android, if the question becomes ready after the sheet appears, TraceBuddy focuses the heading first and announces the question once on a later frame. Closing the sheet or replacing the question cancels that announcement. Closing the sheet normally returns focus to the Save button that started it once the sheet is actually gone (on iOS when the Modal reports its dismissal; on Android, which has no such callback, once the Save button's own window actually has focus again; Back, Escape and a new hold are free from the frame after the close either way). It doesn't if, before or after the close, the screen was covered or left, the app went inactive or to the background (other than for the Photos permission prompt the flow survives; on iOS going to the background during it ends the flow), the Android window watch ended the flow, a different Save button is the one showing, or the sheet opened again first. The whole preview wait (a paper photo, the guide line, then each image) is bounded at 10 seconds; after that only **Cancel** remains, with directions. A preview that is still loading stops waiting as soon as the decision closes. A surface that removes its Save button (a new drawing loading in Done or the paper keepsake, the 1.x keepsake starting to close, Parent actions closing) ends its flow and refuses a late hold in the same commit, not afterwards. In the My drawings menu, starting Copy or Delete refuses Photos at once and ends a question or decision a queued hold already opened; a successful change keeps it refused until the menu closes, a failed one allows it again. In 1.x, Done and Save image exclude each other: Done does nothing while the Photos sheet shows any step or result (including "isn't available" on a binary without the module) or is still being dismissed, and Save image does nothing while Done is saving. The 1.x export is the settled picture the decision showed, never a stroke still in progress. While the sheet is on screen, until its actual dismissal, it alone answers Back and Escape; each opening ends only with its own dismissal, so a sheet that moves into the 1.x keepsake mid-close can't leave Back and Escape stuck, and a late dismissal can't clear a newer sheet. A hold that lands while the sheet is still being dismissed starts nothing.
- Earlier Photos permission never skips a step. If access is off, the sheet says nothing was saved and offers **Back to my drawing** first and **Open Settings** second, with written directions if Settings can't be opened.
- The approval covers the exact saved contents (the whole drawing record, including image references, not just its date), and only that snapshot is exported. Leaving the screen, another screen covering it, a new drawing id, cancelling or an interruption ends the flow and releases any export in progress at once.
- Only the topmost sheet answers Escape, Back and the VoiceOver escape gesture: the first Escape cancels the grown-up sheet, the next closes the 1.x keepsake.
- The local native module `TraceBuddyActions` (iOS and Android) holds a one-use approval bound to the drawing, its revision, Photos, the action, the generation and this flow; a call with any other binding invalidates it. It checks the approval before the picture file is staged and again at its final gate. Revoking is synchronous and takes the same lock as that gate. On iOS the gate consumes the approval and submits the copy to Photos with nothing in between, so Cancel either wins (nothing is written) or the app reports that the copy may already be in Photos. Going to the background revokes everything. Only the Photos permission prompt the flow asked for may interrupt it, and only once: after the app is active again, a second interruption revokes it even if the answer is still on its way. A grant that arrives before the app is active again waits for it. No approval is issued or decided while the app is inactive. Staged copies (in the app's own temporary folder) are deleted after every outcome.
- On Android the picture stays private until the approved handoff. view-shot 5.1.0 may put a temporary file in external cache, which other apps with storage permission can read on Android 9 (API 28) and earlier, so Android captures the export in memory (a data: URI) and the module decodes it on its own thread. A paper keepsake photo is read from TraceBuddy's internal storage. App-specific external storage is never used. On Android 10 (API 29) and later the bytes go into a pending MediaStore entry no other app or gallery shows, with no permission. The final gate, under the lock, checks the approval, that the live TraceBuddy activity is resumed and that the decision sheet's own window has focus, then clears the pending flag. If that update throws or doesn't clearly report one row, the module asks MediaStore: a confirmed pending entry is deleted, a visible one is reported as saved, and one it can't confirm is reported as "may be in Photos" and never deleted. On Android 9 and earlier (which ask for the legacy storage write permission only after the decision) nothing is written to shared storage before the gate. Under the lock the gate checks and creates the DCIM file; from that moment a Cancel is told the copy may be in Photos, before the first bytes are written, still under the lock. The rest is written outside the lock. A private journal in internal storage names the file and its full length before it exists. A write that fails (an I/O or security error, at the first bytes or later) is removed if the module can and only then reported as a failure; if the removal fails too, the save reports "may be in Photos" and the journal stays for the next launch. A crash mid-write leaves a shorter file that the next launch removes, and a complete file is always kept, even when closing or syncing it fails (an unconfirmed sync reports "may be in Photos"). Saved is reported only once the media scanner confirms it indexed the file within 10 seconds. A null, failed or late scan reports "may be in Photos", never a failure that invites a second copy, and the journal stays until a scan is acknowledged: the next launch rescans the complete file (once per launch), without copying it or removing it. A Cancel, pause or focus loss either lands before the gate (nothing reaches shared storage) or after it, and then learns what actually happened. Only the live TraceBuddy activity's pause and stop count, and an observed pause wins over a window that still looks focused: it ends the flow being asked, which never comes back on return. Only a module that hasn't yet seen the activity resume or pause adopts the current activity, from that activity's own lifecycle state (resumed), at start or at the right answer, and at the answer only when the watched sheet's window belongs to that activity. Its window's focus isn't required, since a dialog (the sheet, or the 1.x keepsake after a JavaScript reload) can hold it throughout. An observed pause is never overridden; any other activity is refused. The module watches the sheet's own window from the question on, each flow with a higher number, so a late watch for an older question changes nothing. No approval is issued for a sheet that isn't being watched (not mounted yet, a failed watch, or its view gone from the window). The question shows ("One moment…" until then, answers hidden and inactive) only once that window is watched and has had focus, including focus it already had when the view attached, so a shade that arrives first can't go unnoticed; with no such watch within about 10 seconds, the flow stops. Once that window has had focus, losing it (the notification shade, another app's dialog) ends the flow, so an answer to the old question counts for nothing, and its close returns no focus. A focus loss after the flow already ended (Cancel, then the shade, or the sheet's own teardown, which looks the same) decides nothing by itself: focus goes back only once the Save button's window has focus, so never behind the shade. Replacing that button or changing drawings cancels the wait. The sheet's first appearance, and its own view leaving the window as it is dismissed, are not interruptions. If an interruption ends a flow after a copy may already be in Photos (the DCIM file exists, or the system was called), the sheet says "Save stopped … may be in Photos" without reviving the approval: at once when the screen still shows that drawing (the shade, another app, the background), or else when the screen comes back to that same drawing (after another screen covered it), including when the menu finishes loading the drawing. Another drawing never shows it, and a later result saying nothing remains withdraws a notice not yet shown. A notice the grown-up hasn't closed comes back the same way after the background, a covering screen or another drawing. Only the permission prompt the flow asked for may take focus, once, as on iOS: its pause and focus loss, in either order and even repeated, are one interruption, and any sign of return (TraceBuddy resumed, or its window focused) ends that exemption, so the next pause or focus loss revokes. TraceBuddy's own pending entries and journaled unfinished files are handled at launch and before each save; nothing else in shared storage is touched. The storage work of every module instance runs one at a time, so the start-up recovery of a module created by a JavaScript reload waits for a save the old one is still writing. A journaled file counts as gone only when its folder can be listed without it, and as unfinished only when it can be opened and is shorter than its journal says; unreadable storage (a revoked storage permission, an I/O error) or an unreadable journal skips indexing, keeps the journal and is retried at the next launch or save. A failed write whose removal can't be confirmed reports "may be in Photos". Limits: a partial file can be briefly readable by apps with storage permission while an approved write finishes on Android 9 and earlier, and window focus, MediaStore and scanner behaviour still need checks on real devices. Native build requirement: the module must be compiled into the iOS and Android binaries (`npx expo prebuild` / EAS build). Web, and any older binary without the module, explains that saving to Photos isn't available. There is no fallback.

### My drawings

- A big-thumbnail grid, newest first. Tap to keep drawing.
- Completed Learn drawings stay here when a child chooses Draw again.
- A photo of a paper drawing (a saved drawing with `paperPhoto`; its `source` is the picture traced) shows its photo as the thumbnail. Tapping it opens the photo full screen with **Trace again** (On paper, same picture and level) and **Save to Photos**, not the drawing canvas. Its long-press menu has Trace again, Save to Photos and Delete. Keep going on Home skips it. Its photo lives in `Documents/tracebuddy-keepsakes` (a folder no 1.x build sweeps), follows the same cleanup, lease and backup rules as other drawing images. The 1.x screens never list or resume a keepsake, and a save without a paper photo can't replace one. A record whose `paperPhoto` is present but unreadable counts as an unreadable record, so the image sweep stops rather than deleting its photo.
- Long-press opens a gated menu: Copy, Start fresh, Save to Photos, Delete.
- **Delete, Start over and the 1.x Clear drawing** take a hold (or the screen reader, switch or keyboard activate action), then a grown-up addition question, then one decision that names the drawing and where it goes. A tap, the hold alone, a wrong answer, Cancel, Back, leaving the app or a drawing that changed meanwhile removes nothing. The page is held still from the hold to the decision, so the stroke in progress and marks that were never saved go with it.
- **Recently Deleted** (Grown-ups, and the 1.x gallery) keeps those drawings on the device with no time limit, until they are restored, a grown-up removes them for good or all work is cleared. Restore brings back the marks, photos and lesson step, only into a free place; if a newer drawing is there, both stay. A lesson that has started again keeps its newer drawing and step, and the older one comes back as one separate picture in My drawings. Its file first moves to its other name with that picture's ID (`deleted.copy`), so an interrupted Restore that is tried again never makes a second one. That ID spells its times with `+00:00`, which Draw again and backup restores never do, so only this Restore writes there. If the picture is there but its file can't leave yet, that picture, backups and backup restores wait until it can; the lesson doesn't. The same goes while that picture can't be read. Once the picture is there it counts as restored: every photo that can still be put back is put back first, and then the file leaves Recently Deleted, also when another of its photos is lost for good. **Remove for good** then leaves the picture in My drawings, edited or not. **Restore marks without the photo** follows the same rule: if the lesson has started again, the marks come back as a separate picture. Empty pages are never kept. Backups leave these drawings out, and restoring an older backup skips them and says so. While a file in Recently Deleted can't be read, no backup can be restored, because nothing shows which drawings and lesson steps to leave out. Each is one file, `tracebuddy-library-ops-v1/repair/recently-deleted-<digest>.json`, published before the drawing is removed. Each stored photo it uses is copied beside it as `recently-deleted-photo-<digest>.json` (`{version: 1, path, base64}`), once for all the drawings that share it, because the released app's photo cleanup deletes the original. Opening this version again puts a missing photo back, and a copy goes with the last drawing that needs it. Each drawing's file lists the photos that were copied for it (`deleted.photos`). If one of those and its copy are both gone or damaged, Restore stops with a message and keeps the file and the copy, unless the picture is already in My drawings; a photo that was already gone when the drawing was deleted doesn't stop it.
- The empty state shows a friendly picture and a button to pick a picture.

### Grown-ups (gated)

- **Gate:** press and hold a button for two seconds, or answer a simple number question. It's accessible with VoiceOver.
- Contents:
  - who's drawing (Little artist / Big artist)
  - drawing backups (native app): save a single file to Files or share it, then choose that file to restore drawings, lesson progress, and favorites. Newer drawings win when the same drawing is in both places, unless the backup is missing a photo the drawing here still has. Different drawings that share an old ID are both kept.
  - Recently Deleted
  - read-aloud on/off
  - sounds and haptics
  - words and names (handwriting) setup
  - print worksheets
  - photo cleanup defaults
  - setup tips
  - help
  - privacy
  - clear all data (double confirm)
  - about/version

### Learn and Play together

- **Learn:** a row of picture cards on Home and a “Learn to draw this” choice in the picture sheet when the selected level has a lesson. Each opens On the screen. The pencil draws one short stroke and the child can start at once, tracing or copying on the same drawing canvas. The app saves progress and one drawing per lesson. Color it opens that drawing with the full guide and crayons.
- Learn reads each step aloud by default when its pencil starts drawing. The player remembers the sound setting and always offers Listen. With Reduce Motion enabled, Watch shows the full step and its start dots.
- **TODO:** Add lessons to On paper, including Stick to paper and camera trace. Decide which step controls remain available while the picture is locked.
- **Play together:** the best 4–6 activities as picture cards. Each opens its canvas with the invitation in the step strip and a "next turn" button that switches between two colors. No timers, scores, or winners.

## Cut, fold, or gate

| Today | 2.0 |
|---|---|
| Paper / Screen choice on Home and Pictures | Moved to the Picture sheet, and remembered |
| Three trace modes (Paper Lock, Camera, Screen) | Two choices. Paper Lock is off in 2.0; once it passes the accuracy test it returns as a manual "Stick to paper" option inside On paper |
| Opacity, Size, Rotate, Nudge button rows | Gestures plus the fade slider. Nudge moves into More |
| Save / Resume alignment | Automatic: remember the last setup per orientation |
| Parent setup checklist gate | Three skippable illustrated tips, first time only |
| Draw / Move toggle, zoom +/- buttons | Two-finger gestures |
| "Lines on top" toggle | Always on |
| Level dropdown and badges | Who's drawing? default plus a Simple / Detailed switch on the Picture sheet |
| Per-card Print / PDF / SVG / heart | Print in Grown-ups and More. Favorite by long-press or the Picture sheet's Favorite button. No SVG |
| Sticker arrow buttons | Direct drag, pinch, and twist |
| 12 Together activities | Best 4–6 |
| Words, photo upload, lessons, Together as separate destinations | My words and My photo tiles, plus Learn and Play rows on Home |
| Clear local work, Delete | Gated |
| Web paper detection (experimental) | Dropped from 2.0 web |

## Art

**Requirements for every picture:**
- two versions of every subject, each consistent within its style:
  - **Simple:** Storybook soft. Thick even rounded outlines, chubby shapes, few interior lines (ages 2–6).
  - **Detailed:** Picture-book ink with medium-bold lines. Interior lines at least about 60% of the outer contour and no closer than about 14 px at 1024 px, so they stay visible through paper.
- a clean line-art guide (closed outlines, safe margins, traceable detail)
- a color version for tiles and previews

Each version is stored as `shared/art/<simple|detailed>/<id>/line.svg` (the guide, normalized `viewBox="0 0 1000 1000"`, filled ink shapes) plus `color.webp` (512 px), listed in `shared/art/<level>/manifest.json`. New pictures get new IDs. Old drawing IDs keep their old art so saved drawings still line up with their guide.

Run `npm run art:optimize` after adding or replacing line art. It compresses the Potrace paths and regenerates the Metro asset index. Check new optimizer settings by rasterizing the original and optimized guides at 1024 × 1024. Home and the Picture sheet display the color WebP. Drawing and paper tracing read the SVG on demand, and saved drawings retain a snapshot of their guide.

**Pipeline:**
1. Lock a style guide with a reference sheet.
2. Generate line art and color.
3. Vectorize the line art (potrace or vtracer).
4. Normalize stroke weight and margins.
5. Run the automatic checks (closed shapes, margins, minimum gap between lines, stroke weight).
6. Render a contact sheet.
7. Review each picture one by one.
8. Leon approves.

**Starting set:** 40–60 subjects. Keep the subjects families use (animals, ocean, magic, vehicles, nature, letters and numbers, shapes). The Guam set is the signature: carabao, ko'ko' bird, latte stone, proa, coconut crab, bougainvillea, and the island outline. Check culturally specific subjects with Leon before release. Old drawing IDs stay resolvable so saved work still opens.

**Style test:** done in PR #47 (six subjects, three styles). Simple and Detailed were chosen, and the latte stone design was approved.

**Lessons:** vectorized art is filled shapes, not ordered strokes, so lesson step-by-step reveal needs its own step images (generated cumulatively) or hand-built stroke guides for the simple shape lessons. Decide in phase 4.

## Architecture

- **Navigation:** `expo-router` with a native stack (swipe back) and native sheets (`presentation: 'formSheet'` with detents) where they fit. Deep links stay on the `tracebuddy://` scheme.
- **Gestures and motion:** `react-native-gesture-handler` and `react-native-reanimated`.
- **Canvas:** evaluate `@shopify/react-native-skia` for drawing (smooth ink, textured crayon and paint) against the current `react-native-svg` renderer in the foundation spike. Either way, it must read and write the existing saved-stroke format.
- **Speech:** `expo-speech`. **Images:** `expo-image`. **Fonts:** `expo-font` with Nunito.
- **Structure:**
  - `mobile/app/` holds routes.
  - `mobile/src/features/<feature>/` holds screens and feature logic.
  - `mobile/src/ui/` holds the theme and shared components (Button, IconButton, Tile, Sheet, Icon, Text).
  - `mobile/src/data/` holds storage and models.
  - No file over about 600 lines.
- **Data compatibility (hard requirement):** every existing AsyncStorage key and format keeps working (`tracebuddy.previousWork.v1.*`, `tracebuddy.practice.v1.*`, `drawingPreferences`, `learningProgress`, `parentSetupSeen`, `resumeContext`, `familyActivity`, `savedAlignment`, the mode preference). A 1.2 user who updates to 2.0 keeps every drawing. Migrations are versioned, tested, and never destructive.
- **Keep the safety work from #37–#43:**
  - ink and guide in one document coordinate system
  - single-pointer ownership
  - save-before-leave
  - operation generations so clear can't be undone by late saves
  - Photos permission recovery
  - full-square capture
  - Paper Lock tracking honesty
- The Paper Lock native module (`mobile/modules/tracebuddy-ar`) is reused as is.

## Phases

Each phase ships as one or more reviewed PRs into `main` through the normal Shimizu PR workflow. `main` must keep building and launching after every merge. While 2.0 is in progress, the old screens stay reachable until their replacements land.

0. **Plan, prototype, art test.** This document, a clickable prototype of the core loop for Leon to try on his phone, and the art style test. Done: Leon chose Simple + Detailed.
1. **Foundation.** Router shell, gesture, animation, and sheet libraries, the theme and base components, data and logic pulled out of `mobile/App.tsx` into tested modules, and the canvas spike. No visible behavior changes yet.
2. **Core loop.** Home, Picture, On paper, On the screen, Done, and My drawings, to this spec.
3. **Art.** The full set in Simple and Detailed (51 subjects, including the Guam set), color previews, and wiring the art manifests into the app.
4. **Everything else.** Learn in the canvas, Play together, My words, My photo with cleanup, Grown-ups and the gate, and read-aloud.
5. **Prove and ship.** Real iPhone and iPad testing over real paper (including the Paper Lock accuracy gate), a family playtest with a young child and an older adult, accessibility (VoiceOver, Dynamic Type, Reduce Motion), new App Store screenshots, and release 2.0.
6. **Web.** Bring 2.0 to the web. Preferred: the same code through Expo web, replacing `src/`, with camera tracing via `getUserMedia`.

### Paper Lock before enabling

Paper Lock ("Stick to paper") stays behind `EXPO_PUBLIC_PAPER_LOCK` until all of this passes on a real iPhone and iPad over real paper:

- [ ] **Placement attempts and the anchor.** Every placement is bound to the session and an attempt number on both sides, and each request names the mounted view and native AR session of the preview it came from (`placeRequest`), so a request delayed across a restart, reset or remount is refused. Lost evidence (limited tracking, stale frames, an untracked marker) and a Lock that finds no paper void the attempt natively, and an accepted exit cancels placement before navigation runs. Timeout, Done, Reset, leaving and losing tracking send "cancelled through attempt N" to the native view (`cancelRevision`). It drops that placement, refuses older commands, acknowledges, and requires a later camera observation before the next attempt can lock. A normal-tracking miss or a gap in the delivered frames also retires the preview a tap in transit was based on, so the tap is refused. An intentional unlock alone keeps the placement for relock, and the phone must confirm that it still holds the same placement before child mode starts. The private dev kit sends the same bound request. A stalled camera or delayed frame delivery hides the guide. During Lock, announce a loss of tracking separately from a verified miss. Show current tracking advice once frames resume and retain camera failure instructions through late cancellations. The synthetic checks cover this (`scripts/paper-placement-check.ts`, `scripts/paper-placement-race-check.ts`, `scripts/paper-placement-order-check.ts`). Verify it on a device with "Cancelled placements in Stick to paper" in [REAL_DEVICE_TESTING.md](REAL_DEVICE_TESTING.md).
- [ ] Accuracy: the placed guide stays on the paper's lines within the agreed tolerance while tracing, for Letter portrait and landscape.
- [ ] The frozen pose: turning the device, and rotations across ±180°, don't move a placed guide.
- [ ] Without a preview, the dimmed Lock button repeats the current status. If the phone accepts a tap and then finds no paper, it says “Couldn’t find the paper. Try again.” If tracking breaks or the preview expires before the tap arrives, it asks you to check the guide and lock again. A fresh preview needs a new tap. Ignore late replies to older attempts.
- [ ] Camera → AR hand-off from On paper (the camera screen lets go first), and back to a working camera.
- [ ] A photo picture with Stick to paper, and the photo file cleaned up afterwards only when unused.
- [ ] Child mode in Stick to paper: tracking loss ends it, VoiceOver focus and announcements, unlock hold.
- [ ] Haptics on lock and snap.

## Acceptance for 2.0

- A pre-reader can pick a picture, draw on the screen, finish, and find the drawing again without help or reading.
- An older adult can set up paper tracing (picture, On paper, position, fade, lock) in under a minute on their first try, without reading instructions.
- Adjustment panels leave the subject visible and close with a swipe down. The brush tray and shade fan keep the canvas framing fixed while open.
- Every saved drawing from 1.2 and 1.3 opens in 2.0.
- iPhone (small and large) and iPad, portrait and landscape, at default and large text sizes.
