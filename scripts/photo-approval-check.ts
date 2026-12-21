// #103: every native Save to Photos needs a deliberate hold, a grown-up answer and one explicit decision, and the
// native TraceBuddyActions gate refuses anything stale. This drives the production flow (photoSaveFlow.ts) against
// a synthetic native double that follows the Swift module's rules, then checks the sources statically.
//
//   tsx scripts/photo-approval-check.ts            all checks on this checkout
//   tsx scripts/photo-approval-check.ts --root DIR  only the static inventory, on another checkout (to show the gap)
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

const rootArg = process.argv.indexOf('--root')
const root = rootArg > 0 ? process.argv[rootArg + 1]! : new URL('..', import.meta.url).pathname

// ---------------------------------------------------------------------------------------------------------------
// Static inventory: no Photos write outside the native gate, and every entry point uses the shared hold.

function files(dir: string, out: string[] = []) {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name.startsWith('.')) continue
    const path = join(dir, name)
    if (statSync(path).isDirectory()) files(path, out)
    else if (/\.(tsx?|swift)$/.test(name)) out.push(path)
  }
  return out
}
const mobile = join(root, 'mobile')
const sources = files(mobile)
const read = (path: string) => readFileSync(join(mobile, path), 'utf8')
const bypasses = sources.flatMap((path) => {
  const rel = relative(mobile, path)
  if (rel.startsWith('modules/tracebuddy-actions/')) return []
  const text = readFileSync(path, 'utf8')
  return /saveToLibraryAsync|createAssetAsync|from 'expo-media-library|PHPhotoLibrary|UIImageWriteToSavedPhotosAlbum/.test(text) ? [rel] : []
})
const failures: string[] = []
if (bypasses.length) failures.push(`Direct Photos writes outside TraceBuddyActions: ${bypasses.join(', ')}`)

const entryPoints: [string, RegExp][] = [
  ['src/features/done/DoneSheet.tsx', /<PhotoSaveButton ref=\{returnFocus\} hold=\{photoSaveHold\}/],
  ['src/features/drawings/DrawingMenu.tsx', /<PhotoSaveButton ref=\{returnFocus\} hold=\{photoSaveHold\}/],
  ['src/features/drawings/PaperKeepsakeScreen.tsx', /<PhotoSaveButton ref=\{returnFocus\} hold=\{photoSaveHold\}/],
  ['App.tsx', /\{\.\.\.practicePhotoHold\} disabled=\{practicePhotoBusy\}[^>]*accessibilityLabel="Save drawing image to Photos"/],
  ['KeepsakeView.tsx', /\{...hold\}[^>]*accessibilityLabel="Save picture to Photos"/],
]
for (const [path, pattern] of entryPoints) {
  let text = ''
  try { text = read(path) } catch { /* reported below */ }
  if (!pattern.test(text)) failures.push(`${path}: Save to Photos does not use the shared hold and grown-up decision`)
}

if (rootArg > 0) {
  for (const failure of failures) console.log(`GAP  ${failure}`)
  console.log(failures.length ? `${failures.length} gap(s) found in ${root}` : `No gaps found in ${root}`)
  process.exit(failures.length ? 1 : 0)
}
assert.deepEqual(failures, [], failures.join('\n'))
console.log('Inventory: no Photos write outside TraceBuddyActions; Done, My drawings menu, paper keepsake, 1.x tools and 1.x keepsake all use the hold')

// The hold props: a touch tap does nothing on native; a long press or the accessible activate action starts.
const hook = read('src/features/photos/usePhotoSave.tsx')
assert.match(hook, /onPress: \(\) => \{ if \(Platform\.OS === 'web'\) start\(\) \}/)
assert.match(hook, /onLongPress: start/)
assert.match(hook, /actionName === 'activate'\) start\(\)/)
assert.match(hook, /delayLongPress: photoSaveHoldMs/)
// The session (photoSession.ts) is driven in photo-approval-session-cases.ts; here, that the hook wires it.
const photoSession = read('src/features/photos/photoSession.ts')
assert.match(hook, /AppState\.addEventListener\('change', \(next\) => session\.appStateChanged\(next\)\)/)
assert.match(photoSession, /if \(reason\) flow\.end\(reason\)/, 'background and inactive end the flow')
assert.match(hook, /flow\.end\('left'\)/)
assert.match(photoSession, /if \(samePhotoItem\(previous, next\.item\)\) return\s+if \(previous\) flow\.itemChanged\(next\.item\)\s+restoreNotice\(\)/, 'retire the previous item and check for a notice even after loading')
assert.match(hook, /useFocusEffect\(useCallback\(\(\) => \{\n\s+session\.setFocused\(true\)\n\s+return \(\) => session\.blurred\(\)/, 'a route covering the screen ends the flow')
assert.match(photoSession, /blurred\(\) \{\n\s+focused = false\n\s+focusReturn\.blurred\(\)\n\s+flow\.end\('left'\)/)
assert.match(hook, /const holdFor = useCallback\(\(on\?: string\) => photoSaveHoldProps\(\(\) => flow\.start\(on\)\), \[flow\]\)/)
const exportHook = read('src/features/draw/usePhotoExport.tsx')
assert.match(exportHook, /hold: photos\.holdProps/)
assert.match(exportHook, /const approved = item\.snapshot as SavedPracticeSession/, 'staging exports the approved snapshot only')
assert.doesNotMatch(exportHook, /sessionRef/, 'never the latest session on screen')
assert.match(exportHook, /onEnd\(clear\)/)
assert.match(read('src/features/done/DoneSheet.tsx'), /const session = loaded\?\.id === sessionId \? loaded\.session : undefined/, 'Done never shows the previous drawing for a new id')
// These two key each read by id and Try again attempt. photo-approval-screen-cases.ts drives both.
for (const screen of ['src/features/drawings/DrawingMenu.tsx', 'src/features/drawings/PaperKeepsakeScreen.tsx']) {
  assert.match(read(screen), /const requestKey = `\$\{sessionId\}:\$\{reloadToken\}`/, `${screen}: a read belongs to its id and attempt`)
  assert.match(read(screen), /const current = loaded\?\.requestKey === requestKey \? loaded : undefined/, `${screen} never shows the previous drawing for a new id`)
  assert.match(read(screen), /const session = current\?\.session \?\? null/, `${screen}: the only session it uses is the current read's`)
}
assert.match(read('src/features/done/DoneSheet.tsx'), /<Keepsake key=\{session\.sessionId\} initial=\{session\}(?: [^>]+)? \/>/, 'the mounted keepsake remounts for a new drawing')
const app = read('App.tsx')
assert.match(app, /const leavePractice = useCallback\(\(action: \(\) => void\) => \{\n\s+\/\/[^\n]*\n\s+endPracticePhotosRef\.current\(\)/, 'leaving the 1.x drawing ends the flow first')
assert.match(app, /const closeKeepsake = useCallback\(\(\) => \{\n\s+endPracticePhotosRef\.current\(\)/, 'Keep drawing ends the flow')
assert.match(app, /onEnd\(release\)/, 'cancelling releases the 1.x export at once (driven in native-safety-model-check)')
assert.match(app, /const saved = await savePracticeSessionNow\(\)\n\s+if \(!isCurrent\(\)\) return false/, 'a delayed draft flush after Cancel is ignored')
assert.match(read('src/features/photos/PhotoSaveButton.tsx'), /onPress=\{onPress\} hold=\{hold\}/)
const wrapper = read('modules/tracebuddy-actions/src/TraceBuddyActions.ts')
assert.match(wrapper, /module\?\.isAvailable\(\) \? \{/)
assert.doesNotMatch(wrapper, /media-library|saveToLibrary/)
console.log('Hold props: tap ignored on native, hold and accessible activate open the question; app state and leaving end the flow')

// The Swift gate: one lock for state, synchronous revoke serialized with consume + performChanges, active-only dispatch.
const swift = read('modules/tracebuddy-actions/ios/TraceBuddyActionsModule.swift')
assert.equal(swift.match(/AsyncFunction\("(?:open|decide|requestAccess|check|save)"\)/g)?.length, 5, 'open, decide, requestAccess, check and save')
assert.match(swift, /Function\("revoke"\) \{ \(id: String\) -> String in\n\s+let \(result, access\): \(String, Promise\?\) = self\.locked \{/, 'revoke is synchronous and takes the gate lock')
assert.doesNotMatch(swift, /AsyncFunction\("revoke"\)/)
assert.match(swift, /return \(self\.dispatched\.contains\(id\) \? "dispatched" : "unknown", nil\)/, 'revoke reports whether Photos was already called')
const finalGate = swift.slice(swift.indexOf('// Final gate'), swift.indexOf('// End final gate.'))
assert.match(finalGate, /let outcome: String\? = self\.locked \{/, 'the final gate runs under the lock')
assert.match(finalGate, /current === approval, current\.stage == \.decided,\s+let binding = Binding\(raw\), binding == current\.binding, self\.appActive else \{ return "revoked" \}/)
assert.ok(finalGate.indexOf('self.approvals.removeValue(forKey: id)\n            self.dispatched.insert(id)\n            PHPhotoLibrary.shared().performChanges') > 0,
  'consume, record dispatch and call Photos with nothing in between, inside the lock')
assert.doesNotMatch(finalGate.slice(finalGate.indexOf('self.dispatched.insert(id)'), finalGate.indexOf('return nil')), /DispatchQueue|await|\.sync/, 'no queue hop between consume and dispatch')
assert.match(swift, /guard self\.locked\(\{ self\.approvals\[id\] === approval \}\) else \{\n\s+promise\.resolve\("revoked"\)/, 'a queued staging block checks revocation before copying')
assert.match(swift, /guard let approval = self\.valid\(id, raw, in: \[\.decided\]\), self\.appActive else/, 'no prompt is started while inactive')
assert.match(swift, /approval\.stage = \.returning/, 'a grant that arrives while inactive waits for didBecomeActive')
assert.match(swift, /didBecomeActiveNotification[\s\S]{0,400}where approval\.stage == \.returning/)
assert.match(swift, /willResignActiveNotification[\s\S]{0,200}self\.appActive = false \}\n\s+self\.revokeAll\(keepAwaitingAccess: true, cancelTransfers: true\)/)
assert.match(swift, /didEnterBackgroundNotification[\s\S]{0,200}self\.revokeAll\(keepAwaitingAccess: false\)/)
assert.equal(swift.match(/Self\.remove\(staged\)/g)?.length, 3, 'the owned copy is deleted on every path after the copy')
assert.match(swift, /destination == "photos"/)
assert.match(swift, /action == "save-picture"/)
assert.match(read('modules/tracebuddy-actions/expo-module.config.json'), /"TraceBuddyActionsModule"/)
console.log('Swift gate: locked state, synchronous revoke serialized with consume + Photos call, active-only dispatch, prompt return ordering')

// The Android gate (#141 review): new Android binaries keep Save to Photos through the same decision, never directly.
const moduleConfig = JSON.parse(read('modules/tracebuddy-actions/expo-module.config.json')) as { platforms: string[]; android?: { modules?: string[] } }
assert.deepEqual([...moduleConfig.platforms].sort(), ['android', 'apple'], 'TraceBuddyActions registers for Android as well as Apple')
assert.deepEqual(moduleConfig.android?.modules, ['expo.modules.tracebuddyactions.TraceBuddyActionsModule'])
assert.match(wrapper, /Platform\.OS === 'ios' \|\| Platform\.OS === 'android'/, 'the adapter offers the gate on Android')
assert.match(wrapper, /requireOptionalNativeModule/, 'an older binary without the module still declines safely')
const kotlinPath = 'modules/tracebuddy-actions/android/src/main/java/expo/modules/tracebuddyactions/TraceBuddyActionsModule.kt'
let kotlin = ''
const kotlinFile = (name: string) => read(kotlinPath.replace('TraceBuddyActionsModule.kt', name))
let moduleKt = ''
try { moduleKt = read(kotlinPath); kotlin = moduleKt + ['PhotoStorage.kt', 'PhotoGate.kt', 'LegacyPublication.kt'].map(kotlinFile).join('') } catch { /* asserted next */ }
assert.ok(kotlin, `${kotlinPath} exists`)
assert.match(kotlin, /^package expo\.modules\.tracebuddyactions$/m)
assert.equal(moduleKt.match(/AsyncFunction\("(?:watch|whenFocused|open|decide|requestAccess|check|save)"\)/g)?.length, 7, 'watch, whenFocused, open, decide, requestAccess, check and save')
assert.match(moduleKt, /onViewDetachedFromWindow\(v: View\) \{\s*if \(focusWait === this\) endFocusWait\(false\)/, 'a detached opener retires only its own wait')
assert.match(moduleKt, /wait\.observer\.removeOnWindowFocusChangeListener\(wait\)/, 'remove from the original window observer')
assert.match(wrapper, /typeof module\.whenFocused === 'function'/, 'feature-detect the focus wait on older modules')
// whenFocused only reads a window's focus for the focus return; it never touches an approval or storage.
assert.doesNotMatch(moduleKt.slice(moduleKt.indexOf('AsyncFunction("whenFocused")'), moduleKt.indexOf('AsyncFunction("open")')), /gate\.|io\./, 'whenFocused changes no approval')
for (const name of ['watch', 'open', 'decide', 'requestAccess', 'check', 'save']) assert.match(moduleKt, new RegExp(`AsyncFunction\\("${name}"\\)`))
// The decisions are PhotoGate's and LegacyPublication's, run on a JVM by scripts/android-photo-gate/check.sh. Here:
// the module calls them, and nothing else holds approval state.
assert.match(moduleKt, /Function\("revoke"\) \{ id: String -> gate\.revoke\(id\) \}/, 'revoke is synchronous, through the gate')
assert.doesNotMatch(moduleKt, /AsyncFunction\("revoke"\)/)
assert.doesNotMatch(moduleKt, /private val approvals|synchronized\(/, 'no approval state or lock outside the gate')
const gateKt = kotlinFile('PhotoGate.kt')
assert.match(gateKt, /id in dispatched -> "dispatched"\n\s+else -> "unknown"/)
assert.match(gateKt, /destination == "photos"/)
assert.match(gateKt, /action == "save-picture"/)
assert.doesNotMatch(gateKt, /^import android/m, 'the gate is plain Kotlin')
assert.doesNotMatch(kotlinFile('LegacyPublication.kt'), /^import android/m, 'so is the legacy publication')
// File work only on the module's own executor, never on the UI thread.
assert.match(moduleKt, /private val io = PhotoWorker\("TraceBuddyActions"\)/)
assert.match(kotlinFile('LegacyPublication.kt'), /Executors\.newSingleThreadExecutor/)
assert.match(moduleKt, /io\.submit \{ promise\.resolve\(publish\(/, 'save copies and publishes on the module executor')
assert.doesNotMatch(moduleKt.slice(moduleKt.indexOf('AsyncFunction("save")'), moduleKt.indexOf('Function("revoke")')), /runOnQueue\(Queues\.MAIN\)/, 'save does no file work on the main thread')
// Private until the gate: a pending entry only this app can see (Android 10+), or nothing in shared storage at all
// (below). The gates, the journal and the scanner are asserted in photo-approval-android-cases.ts.
assert.match(kotlin, /put\(MediaStore\.MediaColumns\.IS_PENDING, 1\)/)
assert.match(kotlin, /finally \{\n(\s+\/\/[^\n]*\n)+\s+unpublished\?\.let \{ runCatching \{ if \(pendingState\(resolver, it\) == true\) resolver\.delete\(it, null, null\) \} \}/, 'an entry confirmed still pending is always deleted')
assert.match(gateKt, /if \(approvals\[approval\.id\] !== approval \|\| approval\.stage != Stage\.PUBLISHING \|\| !active\(\)\) return@synchronized null/, 'no publication unless resumed and focused')
assert.match(moduleKt, /if \(!gate\.stillPublishing\(approval\)\) return "revoked"\n\s+val picture = readSource\(/, 'checked again before anything is decoded or written')
// Lifecycle wiring: the host's pause and the live host's stop go to the gate.
assert.match(moduleKt, /OnActivityEntersBackground \{\n\s+gate\.hostPaused\(\)/)
assert.match(moduleKt, /if \(activity === host\?\.get\(\)\) gate\.hostStopped\(\)/)
assert.match(gateKt, /else -> approval\.stage = Stage\.RETURNING/, 'a grant that arrives while paused or unfocused waits')
// Permissions: none from Android 10 (the app adds its own pictures); below it only legacy write, asked after the decision.
assert.match(kotlin, /Build\.VERSION\.SDK_INT >= Build\.VERSION_CODES\.Q \|\| hasLegacyWrite\(ctx\)\) return@AsyncFunction promise\.resolve\("granted"\)/)
assert.match(kotlin, /askForPermissions\(\{ result ->[\s\S]{0,600}\}, Manifest\.permission\.WRITE_EXTERNAL_STORAGE\)/)
assert.doesNotMatch(kotlin, /READ_MEDIA_IMAGES|READ_EXTERNAL_STORAGE|MANAGE_EXTERNAL_STORAGE|ACCESS_MEDIA_LOCATION/, 'no new read or broad access')
assert.match(kotlin, /fun readSource\(/, 'only an in-memory capture or a file in internal storage can be published')
assert.match(kotlin, /io\.submit \{ removeLeftovers\(ctx\) \}/, 'owned leftovers from a crash are removed at start')
const androidManifest = read('modules/tracebuddy-actions/android/src/main/AndroidManifest.xml')
assert.equal(androidManifest.match(/uses-permission/g)?.length, 1)
assert.match(androidManifest, /android\.permission\.WRITE_EXTERNAL_STORAGE" android:maxSdkVersion="32"/, 'matches expo-media-library’s existing declaration exactly, so nothing new is merged')
assert.match(read('modules/tracebuddy-actions/android/build.gradle'), /namespace "expo\.modules\.tracebuddyactions"/)
assert.match(photoSession, /accessPromptBackgrounds: env\.platform === 'android'/, 'Android pauses the app for its permission prompt')
assert.match(hook, /platform: Platform\.OS,/)
assert.match(read('src/features/photos/PhotoSaveSheet.tsx'), /Google Photos/, 'the decision names Android’s syncing library too')
console.log('Android gate: registered and offered, executor file work, pending-entry final gate, pause/stop revocation, legacy-only write permission')

// The five entry points' accessible UI: guarded activate, stacked label, sheet feedback and focus, topmost Escape.
const holdWhen = hook.slice(hook.indexOf('export function photoSaveHoldWhen'), hook.indexOf('type PhotoSaveInputs'))
assert.match(holdWhen, /if \(enabled\) return hold/)
assert.match(holdWhen, /onLongPress: undefined,[\s\S]*accessibilityActions: \[\],/, 'disabled or busy: no hold and no activate action')
const button = read('src/features/photos/PhotoSaveButton.tsx')
assert.match(button, /const unavailable = !!disabled \|\| busy\n\s+const \{ onPress, \.\.\.hold \} = photoSaveHoldWhen\(holdProps, !unavailable\)/)
assert.match(button, /subLabel="Hold to save" subLabelHidden=\{busy\}/, 'Hold to save stacks under the label and keeps its space while busy')
assert.match(read('src/ui/CanvasButton.tsx'), /<View style=\{styles\.stack\}>/)
for (const [path, disabled] of [['src/features/done/DoneSheet.tsx', 'stamping'], ['src/features/drawings/DrawingMenu.tsx', 'busy \\|\\| closing(?: \\|\\| copyingPaper)?'], ['src/features/drawings/PaperKeepsakeScreen.tsx', 'failed(?: \\|\\| copyingPaper)?']] as const) {
  assert.match(read(path), new RegExp(`<PhotoSaveButton ref=\\{returnFocus\\} hold=\\{photoSaveHold\\} busy=\\{saving\\}[^>]*disabled=\\{${disabled}\\}`), `${path}: disabled while ${disabled}, focus returns`)
}
assert.match(read('App.tsx'), /const practicePhotoHold = photoSaveHoldWhen\(toolsPhotoHold, !\(practicePhotos\.busy \|\| isSavingImage\)\)/)
assert.match(read('App.tsx'), /saveHold=\{keepsakePhotoHold\}/, 'the keepsake button starts only on the keepsake surface')
const keepsake = read('KeepsakeView.tsx')
assert.match(keepsake, /const hold = photoSaveHoldWhen\(saveHold, saveEnabled\)/)
assert.match(keepsake, /const escapeKeepsake = useCallback\(\(\) => \{ if \(!photoSheetOpen\) close\(\) \}, \[close, photoSheetOpen\]\)/, 'the first Escape belongs to the nested sheet')
assert.match(keepsake, /if \(Platform\.OS !== 'web' \|\| photoSheetOpen\) return/, 'the web Escape handler stands down while the sheet is open')
assert.match(keepsake, /onRequestClose=\{escapeKeepsake\}/)
assert.match(keepsake, /\{photoSheetOpen \? null : <KeepsakeEscape onEscape=\{escapeKeepsake\} \/>\}/, 'mounted once, after the nested sheet is actually dismissed, to reclaim keyboard focus')
assert.doesNotMatch(keepsake, /escapeTarget/, 'no extra remount before the nested dismissal')
assert.match(keepsake, /const saveEnabled = !saving && !closingNow/, 'the keepsake’s hold is disarmed once its close starts')
assert.match(read('App.tsx'), /photoSheetOpen=\{practicePhotos\.sheetPresent\}/, 'the keepsake stands down until the nested sheet is gone')
assert.match(read('App.tsx'), /if \(photoSheetPresentRef\.current\) return true\n\s+if \(keepsakeOpen\)/, 'Android Back belongs to the grown-up sheet until it is gone')
assert.match(read('App.tsx'), /const practicePhotoSurface = keepsakeOpen \? \(keepsakeClosing \? 'none' : 'keepsake'\) : parentActionsOpen \? 'tools' : 'none'/, 'tools admit only while Parent actions shows the button')
assert.match(read('App.tsx'), /useLayoutEffect\(\(\) => endPracticePhotos, \[endPracticePhotos, practicePhotoSurface\]\)/, 'the flow ends in the commit that hides its button')
// 1.x parity: the export is the settled picture the decision previewed. Only the export view ever took the live stroke.
{
  const app = read('App.tsx')
  const props = (prefix: string) => {
    const tag = app.match(new RegExp(`<PracticeDocument [^>]*idPrefix="${prefix}"[^>]*/>`))?.[0] ?? ''
    return [...tag.matchAll(/ (\w+)=/g)].map((match) => match[1]).filter((name) => !['side', 'idPrefix', 'onImageLoad', 'onImageError'].includes(name)).sort()
  }
  assert.ok(props('export').length > 0 && props('approval').length > 0, 'both documents found')
  assert.deepEqual(props('export'), props('approval'), 'the export shows exactly what the approval preview showed')
  assert.ok(!props('export').includes('activePath') && !props('export').includes('activeStrokeRender'), 'never a stroke still in progress')
}
assert.match(read('App.tsx'), /const practicePhotoCanStart = useCallback\(\(\) => !leaveInProgressRef\.current && !completingRef\.current, \[\]\)/, 'leaving or Done under way disarms at once')
assert.match(read('App.tsx'), /if \(completingRef\.current \|\| leaveInProgressRef\.current \|\| imageExportRef\.current\.readiness \|\| practicePhotosActive\(\)\) return/, 'Done refuses while a Photos flow or its sheet is present')
assert.match(read('src/features/drawings/PaperKeepsakeScreen.tsx'), /<ScrollView [^>]*style=\{wide \? styles\.side : styles\.below\}/, 'the 240 pt side column scrolls')
const sheet = read('src/features/photos/PhotoSaveSheet.tsx')
assert.match(sheet, /const focusKey = state\.step === 'working' \? state\.phase : /, 'focus moves per heading, not per question')
assert.match(sheet, /if \(!question \|\| !wrong \|\| announced\.current === question\.id\) return\n\s+announced\.current = question\.id/, 'each new question is announced once, by id')
assert.match(sheet, /style=\{\[styles\.wrong, !state\.wrong && styles\.reserved\]\}/, 'the wrong-answer line keeps its space, so the answers never move')
const decision = sheet.slice(sheet.indexOf("case 'decide': {"), sheet.indexOf("case 'working':"))
assert.ok(decision.indexOf('accessibilityRole="header"') < decision.indexOf('renderPreview('), 'the decision heading comes before the preview')
assert.match(decision, /disabled=\{state\.preview !== 'ready'\}/)
assert.match(sheet, /Linking\.openSettings\(\)\.catch\(\(\) => setSettingsHelp\(true\)\)/, 'directions when Settings can’t open')
assert.match(sheet, /if \(Platform\.OS !== 'web' \|\| !open\) return/, 'web Escape reaches the sheet first')
assert.match(sheet, /const reveal = state\.step === 'challenge' && !state\.wrong/, 'the replacement question has its own announcement')
// Heading focus and the reveal announcement are sheetFocus.ts's (photo-approval-sheet-cases.ts); here, the wiring.
assert.match(sheet, /useLayoutEffect\(\(\) => \{\n\s+sheetFocus\.committed\(\{ open, key: focusKey, reveal \}, \(\) => \{/, 'every commit reaches sheetFocus before onShow can')
assert.match(sheet, /onShow=\{\(\) => sheetFocus\.shown\(\)\}/, 'the first focus follows the actual presentation')
assert.match(sheet, /useLayoutEffect\(\(\) => \(\) => sheetFocus\.unmounted\(\), \[sheetFocus\]\)/, 'a pending focus ends with the sheet')
assert.match(photoSession, /const context = \(\) => \(\{ focused, active: env\.appState\(\) === 'active', source: live\.surface \}\)/, 'focus returns to the Save button only where still valid')
assert.match(photoSession, /focusReturn\.dismissed\(context, whenFocused && tag !== null \? \(\) => whenFocused\(tag\) : undefined\)/, 'Android: only once the button window has focus')
console.log('Accessible UI: guarded activate on all five, stacked hint, fixed answer positions, one announcement per question, heading first, topmost Escape')

// Behaviour in real event orders (native fixtures and cases live beside this entry point).
await import('./photo-approval-flow-cases.ts')
await import('./photo-approval-repair-cases.ts')
await import('./photo-approval-android-cases.ts')
await import('./photo-approval-lifecycle-cases.ts')
await import('./photo-approval-session-cases.ts')
await import('./photo-approval-notice-cases.ts')
await import('./photo-approval-close-cases.ts')
await import('./photo-approval-sheet-cases.ts')
await import('./photo-approval-screen-cases.ts')
