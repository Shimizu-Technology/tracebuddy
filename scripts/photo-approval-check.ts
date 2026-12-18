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
assert.match(hook, /next === 'background'\) flow\.end\('background'\)/)
assert.match(hook, /next === 'inactive'\) flow\.end\('inactive'\)/)
assert.match(hook, /flow\.end\('left'\)/)
assert.match(hook, /if \(previous && !samePhotoItem\(previous, next\.item\)\) flow\.itemChanged\(next\.item\)/)
assert.match(hook, /useFocusEffect\(useCallback\(\(\) => \{[\s\S]{0,80}return \(\) => \{\n\s+focused\.current = false\n\s+flow\.end\('left'\)/, 'a route covering the screen ends the flow')
assert.match(hook, /const holdProps = useMemo\(\(\) => photoSaveHoldProps\(start\), \[start\]\)/)
const exportHook = read('src/features/draw/usePhotoExport.tsx')
assert.match(exportHook, /hold: photos\.holdProps/)
assert.match(exportHook, /const approved = item\.snapshot as SavedPracticeSession/, 'staging exports the approved snapshot only')
assert.doesNotMatch(exportHook, /sessionRef/, 'never the latest session on screen')
assert.match(exportHook, /onEnd\(clear\)/)
for (const screen of ['src/features/drawings/DrawingMenu.tsx', 'src/features/drawings/PaperKeepsakeScreen.tsx', 'src/features/done/DoneSheet.tsx']) {
  assert.match(read(screen), /const session = loaded\?\.id === sessionId \? loaded\.session : undefined/, `${screen} never shows the previous drawing for a new id`)
}
assert.match(read('src/features/done/DoneSheet.tsx'), /<Keepsake key=\{session\.sessionId\} initial=\{session\} \/>/, 'the mounted keepsake remounts for a new drawing')
const app = read('App.tsx')
assert.match(app, /const leavePractice = useCallback\(\(action: \(\) => void\) => \{\n\s+\/\/[^\n]*\n\s+endPracticePhotosRef\.current\(\)/, 'leaving the 1.x drawing ends the flow first')
assert.match(app, /const closeKeepsake = useCallback\(\(\) => \{\n\s+endPracticePhotosRef\.current\(\)/, 'Keep drawing ends the flow')
assert.match(app, /onEnd\(release\)/, 'cancelling releases the 1.x export at once')
assert.match(app, /const saved = await savePracticeSessionNow\(\)\n\s+if \(!isCurrent\(\)\) return false/, 'a delayed draft flush after Cancel is ignored')
assert.match(read('src/features/photos/PhotoSaveButton.tsx'), /onPress=\{onPress\} hold=\{hold\}/)
const wrapper = read('modules/tracebuddy-actions/src/TraceBuddyActions.ts')
assert.match(wrapper, /module\?\.isAvailable\(\) \? \{/)
assert.doesNotMatch(wrapper, /media-library|saveToLibrary/)
console.log('Hold props: tap ignored on native, hold and accessible activate open the question; app state and leaving end the flow')

// The Swift gate: one lock for state, synchronous revoke serialized with consume + performChanges, active-only dispatch.
const swift = read('modules/tracebuddy-actions/ios/TraceBuddyActionsModule.swift')
assert.equal(swift.match(/AsyncFunction\("/g)?.length, 5, 'open, decide, requestAccess, check and save')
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
assert.match(swift, /willResignActiveNotification[\s\S]{0,200}self\.appActive = false \}\n\s+self\.revokeAll\(keepAwaitingAccess: true\)/)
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
try { kotlin = read(kotlinPath) } catch { /* asserted next */ }
assert.ok(kotlin, `${kotlinPath} exists`)
assert.match(kotlin, /^package expo\.modules\.tracebuddyactions$/m)
assert.equal(kotlin.match(/AsyncFunction\("/g)?.length, 5, 'open, decide, requestAccess, check and save')
for (const name of ['open', 'decide', 'requestAccess', 'check', 'save']) assert.match(kotlin, new RegExp(`AsyncFunction\\("${name}"\\)`))
assert.match(kotlin, /Function\("revoke"\) \{ id: String ->\n\s+var access: Promise\? = null\n\s+val result = synchronized\(lock\) \{/, 'revoke is synchronous under the gate lock')
assert.match(kotlin, /else if \(dispatched\.contains\(id\)\) "dispatched" else "unknown"/)
assert.match(kotlin, /destination == "photos"/)
assert.match(kotlin, /action == "save-picture"/)
// State only under one lock; file work only on the module's own executor, never on the UI thread.
assert.match(kotlin, /private val lock = Any\(\)/)
assert.match(kotlin, /Executors\.newSingleThreadExecutor/)
assert.match(kotlin, /io\.execute \{ promise\.resolve\(publish\(/, 'save copies and publishes on the module executor')
assert.doesNotMatch(kotlin.slice(kotlin.indexOf('AsyncFunction("save")'), kotlin.indexOf('AsyncFunction("revoke")')), /runOnQueue\(Queues\.MAIN\)/, 'save does no file work on the main thread')
// The last app-controlled boundary: bytes go into a pending entry only Photos' owner can see; the approval is
// consumed under the lock and the entry is made visible right after, or deleted.
assert.match(kotlin, /put\(MediaStore\.MediaColumns\.IS_PENDING, 1\)/)
const androidGate = kotlin.slice(kotlin.indexOf('// Final gate (MediaStore)'), kotlin.indexOf('// End final gate (MediaStore)'))
assert.ok(androidGate.length > 0, 'the MediaStore final gate is marked')
assert.match(androidGate, /if \(!consume\(approval\)\) return "revoked"\n\s+if \(resolver\.update\(row, ContentValues\(\)\.apply \{ put\(MediaStore\.MediaColumns\.IS_PENDING, 0\) \}, null, null\) != 1\) return "failed"/,
  'consume, then publish, with nothing in between')
assert.match(kotlin, /finally \{\n\s+row\?\.let \{ runCatching \{ resolver\.delete\(it, null, null\) \} \}/, 'an unpublished pending entry is always deleted')
const legacyGate = kotlin.slice(kotlin.indexOf('// Final gate (legacy)'), kotlin.indexOf('// End final gate (legacy)'))
assert.match(legacyGate, /if \(!consume\(approval\)\) return "revoked"\n\s+if \(!pending\.renameTo\(target\)\) return "failed"/)
assert.match(kotlin, /finally \{\n\s+staged\?\.delete\(\)/, 'a hidden legacy staging file is always deleted')
assert.match(kotlin, /private fun consume\(approval: Approval\): Boolean = synchronized\(lock\) \{\n\s+if \(approvals\[approval\.id\] === approval && approval\.stage == Stage\.PUBLISHING && resumed\)/)
assert.match(kotlin, /if \(!stillPublishing\(approval\)\) return "revoked"/, 'checked again before any staged entry is created')
// Lifecycle: pausing keeps only the approval waiting on the permission prompt this module showed; stopping ends all.
assert.match(kotlin, /override fun onActivityPaused\(activity: Activity\) = paused\(keepAwaitingAccess = true\)/)
assert.match(kotlin, /override fun onActivityStopped\(activity: Activity\) = paused\(keepAwaitingAccess = false\)/)
assert.match(kotlin, /override fun onActivityResumed\(activity: Activity\) = becameResumed\(\)/)
assert.match(kotlin, /else -> approval\.stage = Stage\.RETURNING/, 'a grant that arrives while paused waits for the resume')
assert.match(kotlin, /approval\.stage == Stage\.PUBLISHING && resumed\)/, 'no publication while paused')
assert.match(kotlin, /accessPromise\?\.resolve\("revoked"\)|it\.resolve\("revoked"\)/, 'a revoked prompt resolves as revoked')
// Permissions: none from Android 10 (the app adds its own pictures); below it only legacy write, asked after the decision.
assert.match(kotlin, /Build\.VERSION\.SDK_INT >= Build\.VERSION_CODES\.Q \|\| hasLegacyWrite\(ctx\)\) return@AsyncFunction promise\.resolve\("granted"\)/)
assert.match(kotlin, /askForPermissions\(\{ result ->[\s\S]{0,600}\}, Manifest\.permission\.WRITE_EXTERNAL_STORAGE\)/)
assert.doesNotMatch(kotlin, /READ_MEDIA_IMAGES|READ_EXTERNAL_STORAGE|MANAGE_EXTERNAL_STORAGE|ACCESS_MEDIA_LOCATION/, 'no new read or broad access')
assert.match(kotlin, /private fun ownedSource\(/, 'only files in the app’s own storage can be published')
assert.match(kotlin, /removeLeftovers\(/, 'leftover pending entries from a crash are removed at start')
const androidManifest = read('modules/tracebuddy-actions/android/src/main/AndroidManifest.xml')
assert.equal(androidManifest.match(/uses-permission/g)?.length, 1)
assert.match(androidManifest, /android\.permission\.WRITE_EXTERNAL_STORAGE" android:maxSdkVersion="32"/, 'matches expo-media-library’s existing declaration exactly, so nothing new is merged')
assert.match(read('modules/tracebuddy-actions/android/build.gradle'), /namespace "expo\.modules\.tracebuddyactions"/)
assert.match(hook, /accessPromptBackgrounds: Platform\.OS === 'android'/, 'Android pauses the app for its permission prompt')
assert.match(read('src/features/photos/PhotoSaveSheet.tsx'), /Google Photos/, 'the decision names Android’s syncing library too')
console.log('Android gate: registered and offered, executor file work, pending-entry final gate, pause/stop revocation, legacy-only write permission')

// The five entry points' accessible UI: guarded activate, stacked label, sheet feedback and focus, topmost Escape.
const holdWhen = hook.slice(hook.indexOf('export function photoSaveHoldWhen'), hook.indexOf('type PhotoSaveInputs'))
assert.match(holdWhen, /if \(enabled\) return hold/)
assert.match(holdWhen, /onLongPress: undefined,[\s\S]*accessibilityActions: \[\],/, 'disabled or busy: no hold and no activate action')
const button = read('src/features/photos/PhotoSaveButton.tsx')
assert.match(button, /const unavailable = !!disabled \|\| busy\n\s+const \{ onPress, \.\.\.hold \} = photoSaveHoldWhen\(holdProps, !unavailable\)/)
assert.match(button, /subLabel=\{busy \? undefined : 'Hold to save'\}/, 'Hold to save stacks under the label and hides while busy')
assert.match(read('src/ui/CanvasButton.tsx'), /<View style=\{styles\.stack\}>/)
for (const [path, disabled] of [['src/features/done/DoneSheet.tsx', 'stamping'], ['src/features/drawings/DrawingMenu.tsx', 'busy'], ['src/features/drawings/PaperKeepsakeScreen.tsx', 'failed']] as const) {
  assert.match(read(path), new RegExp(`<PhotoSaveButton ref=\\{returnFocus\\} hold=\\{photoSaveHold\\} busy=\\{saving\\}[^>]*disabled=\\{${disabled}\\}`), `${path}: disabled while ${disabled}, focus returns`)
}
assert.match(read('App.tsx'), /const practicePhotoHold = photoSaveHoldWhen\(practicePhotos\.holdProps, !\(practicePhotos\.busy \|\| isSavingImage\)\)/)
const keepsake = read('KeepsakeView.tsx')
assert.match(keepsake, /const hold = photoSaveHoldWhen\(saveHold, saveEnabled\)/)
assert.match(keepsake, /const escapeKeepsake = useCallback\(\(\) => \{ if \(!photoSheetOpen\) close\(\) \}, \[close, photoSheetOpen\]\)/, 'the first Escape belongs to the nested sheet')
assert.match(keepsake, /if \(Platform\.OS !== 'web' \|\| photoSheetOpen\) return/, 'the web Escape handler stands down while the sheet is open')
assert.match(keepsake, /onRequestClose=\{escapeKeepsake\}/)
assert.match(keepsake, /\{photoSheetOpen \? null : <KeepsakeEscape key=\{escapeTarget\} onEscape=\{escapeKeepsake\} \/>\}/, 'remounted to reclaim keyboard focus')
assert.match(read('App.tsx'), /photoSheetOpen=\{practicePhotos\.sheetOpen\}/)
assert.match(read('src/features/drawings/PaperKeepsakeScreen.tsx'), /<ScrollView style=\{wide \? styles\.side : styles\.actionsScroll\}/, 'the 240 pt side column scrolls')
const sheet = read('src/features/photos/PhotoSaveSheet.tsx')
assert.match(sheet, /const focusKey = state\.step === 'working' \? state\.phase : /, 'focus moves per heading, not per question')
assert.match(sheet, /if \(!question \|\| !wrong \|\| announced\.current === question\.id\) return\n\s+announced\.current = question\.id/, 'each new question is announced once, by id')
assert.match(sheet, /style=\{\[styles\.wrong, !state\.wrong && styles\.reserved\]\}/, 'the wrong-answer line keeps its space, so the answers never move')
const decision = sheet.slice(sheet.indexOf("case 'decide': {"), sheet.indexOf("case 'working':"))
assert.ok(decision.indexOf('accessibilityRole="header"') < decision.indexOf('renderPreview('), 'the decision heading comes before the preview')
assert.match(decision, /disabled=\{state\.preview !== 'ready'\}/)
assert.match(sheet, /Linking\.openSettings\(\)\.catch\(\(\) => setSettingsHelp\(true\)\)/, 'directions when Settings can’t open')
assert.match(sheet, /if \(Platform\.OS !== 'web' \|\| !open\) return/, 'web Escape reaches the sheet first')
assert.match(hook, /if \(!closed \|\| !focused\.current \|\| AppState\.currentState !== 'active'\) return/, 'focus returns to the Save button only where still valid')
console.log('Accessible UI: guarded activate on all five, stacked hint, fixed answer positions, one announcement per question, heading first, topmost Escape')

// Behaviour in real event orders (native fixtures and cases live beside this entry point).
await import('./photo-approval-flow-cases.ts')
