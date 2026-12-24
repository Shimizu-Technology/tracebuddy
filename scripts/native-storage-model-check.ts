import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  parentSetupSeenValue, parseDrawingPreferences, parseFamilyActivity, parseLearningProgress,
  parseModePreference, parseParentSetupSeen, parsePendingRestoreReceipt, parseResumeContext, parseSavedAlignment,
  serializeModePreference, serializePendingRestoreReceipt, serializeResumeContext,
} from '../mobile/src/data/localSettings.ts'
import { createArtFavoritePreference } from '../mobile/src/data/favoritePreference.ts'
import { legacyFavoriteSubjects } from '../mobile/src/data/legacyFavoriteSubjects.ts'
import { createPracticeImageCleanup, drawingImageUris } from '../mobile/src/data/practiceImageCleanup.ts'
import { drawingTitle, rebasePracticeImageUri } from '../mobile/src/data/practiceSource.ts'
import { normalizeLegacyPracticeAutosave } from '../mobile/src/data/legacyPractice.ts'
import { createPreviousWorkStorage, parsePreviousWorkSession, previousWorkSessionKey } from '../mobile/src/data/previousWork.ts'
import {
  artFavoritesKey, drawingPreferencesKey, legacyArtFavoritesKey, legacyPracticeAutosavePrefix,
  localSettingKeys, previousWorkIndexKey,
} from '../mobile/src/data/storageKeys.ts'

assert.deepEqual(localSettingKeys, [
  'tracebuddy.resumeContext.v1',
  'tracebuddy.drawingPreferences.v1',
  'tracebuddy.learningProgress.v1',
  'tracebuddy.lessonMuted.v1',
  'tracebuddy.parentSetupSeen.v1',
  'tracebuddy.savedAlignment.v1',
  'tracebuddy.sideFit.v1',
  'tracebuddy.sideFitDiscard.v1',
  'tracebuddy.familyActivity.v1',
  'tracebuddy.modePreference.v1',
  'tracebuddy.whoIsDrawing.v1',
  'tracebuddy.artFavorites.v1',
  'tracebuddy.artFavorites.v2',
  'tracebuddy.drawingTools.v1',
  'tracebuddy.reefScene',
  'tracebuddy.reefCrew.v1',
  'tracebuddy.pendingRestoreReceipt.v1',
])
assert.equal(previousWorkIndexKey, 'tracebuddy.previousWork.v1.index')
assert.equal(legacyPracticeAutosavePrefix, 'tracebuddy.practice.v1.')

// Synthetic drawing with the keys and version 2 payload written by the 1.2 release (7fe7f63).
const savedIn12 = {
  version: 2,
  sessionId: 'work-mpufogzk-8p7ksd',
  title: 'Butterfly',
  source: { kind: 'drawing', drawingId: 'butterfly', drawingName: 'Butterfly', drawingTheme: 'Symmetry' },
  createdAt: '2026-06-01T09:00:00.000Z',
  updatedAt: '2026-06-01T09:01:18.000Z',
  strokes: [
    { path: 'M 122 133 L 210 245 L 430 570', color: '#18243A', width: 25, opacity: 0.9, mode: 'draw' },
    { path: 'M 210 245 L 245 234', color: '#18243A', width: 55, opacity: 1, mode: 'erase' },
  ],
  stickers: [{
    stickerId: 'work-mpufpgpe-q52vbn', kind: 'shape', label: 'Heart',
    x: 350, y: 390, width: 170, height: 170, rotation: 0, opacity: 0.88,
    svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><path d="M 50 82 L 20 42 L 50 20 L 80 42 Z"/></svg>',
  }],
  canvasWidth: 1000,
  canvasHeight: 1000,
  guideOpacity: 0.24,
  guideOnTop: false,
  markerColor: '#18243A',
  markerWidth: 9,
  brushToolId: 'marker',
}
const historicalSessionKey = 'tracebuddy.previousWork.v1.session.work-mpufogzk-8p7ksd'
const legacyKey = 'tracebuddy.practice.v1.line-paths'
const records = new Map([
  [historicalSessionKey, JSON.stringify(savedIn12)],
  [previousWorkIndexKey, JSON.stringify({ version: 1, ids: [savedIn12.sessionId] })],
  [legacyKey, JSON.stringify({
    drawingId: 'line-paths', drawingName: 'Line Paths', updatedAt: '2026-05-14T12:00:00.000Z',
    strokes: [{ path: 'M 20 40 L 60 80', color: '#18243A', width: 2, opacity: 0.9, mode: 'draw' }],
  })],
  ['tracebuddy.practice.v1.invalid', '{'],
])
function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}

let allowWrite = true
let afterRead: ((key: string) => Promise<void>) | undefined
const storage = createPreviousWorkStorage({
  getAllKeys: async () => [...records.keys()],
  getItem: async (key) => {
    const snapshot = records.get(key) ?? null
    await afterRead?.(key)
    return snapshot
  },
  setItem: async (key, value) => {
    if (!allowWrite) throw new Error('fixture storage write failed')
    records.set(key, value)
  },
  removeItem: async (key) => { records.delete(key) },
})

assert.equal(previousWorkSessionKey(savedIn12.sessionId), historicalSessionKey)
const [saved] = await storage.loadPreviousWorkSessions()
assert.deepEqual(JSON.parse(JSON.stringify(saved)), savedIn12)
assert.equal(saved.stamp, undefined)
assert.equal(saved.finishedAt, undefined)

const keepsake = { ...saved, stamp: 'heart' as const, finishedAt: '2026-06-02T09:00:00.000Z' }
await storage.savePreviousWorkSession(keepsake, () => true)
assert.deepEqual(await storage.loadPreviousWorkSessions(), [parsePreviousWorkSession(records.get(historicalSessionKey) ?? null)])
assert.deepEqual((await storage.loadPreviousWorkSessions())[0], keepsake)

allowWrite = false
await storage.loadPreviousWorkSessionsWithLegacyMigration({ width: 200, height: 400 })
assert.ok(records.has(legacyKey), 'A failed migration keeps the original autosave')
const migrateForBackup = () => storage.queuePreviousWorkWrite(() =>
  storage.migrateLegacyPracticeAutosavesInQueue({ width: 200, height: 400 }, () => true, true))
await assert.rejects(migrateForBackup(), /fixture storage write failed/, 'An actual storage failure blocks an incomplete backup')
afterRead = async (key) => { if (key === legacyKey) throw new SyntaxError('simulated native read failure') }
await assert.rejects(migrateForBackup(), /simulated native read failure/, 'Legacy parse recovery does not swallow a native read error')
afterRead = undefined
allowWrite = true
await migrateForBackup()
const sessions = await storage.loadPreviousWorkSessionsWithLegacyMigration({ width: 200, height: 400 })
assert.deepEqual(sessions.map((session) => session.sessionId), [savedIn12.sessionId, 'legacy-line-paths'])
assert.equal(sessions[1].strokes[0].path, 'M 100 100 L 300 200')
assert.equal(sessions[1].strokes[0].width, 5)
assert.ok(!records.has(legacyKey), 'A completed migration removes the original autosave')
assert.ok(records.has('tracebuddy.practice.v1.invalid'), 'Malformed autosaves remain untouched')
assert.deepEqual(await storage.loadPreviousWorkSessionsWithLegacyMigration({ width: 200, height: 400 }), sessions)

records.set(previousWorkIndexKey, '{broken')
assert.deepEqual(await storage.loadPreviousWorkSessions(() => false), sessions)
assert.equal(records.get(previousWorkIndexKey), '{broken', 'A revoked read cannot rewrite the index')
assert.deepEqual(await storage.loadPreviousWorkSessions(), sessions)
assert.deepEqual(JSON.parse(records.get(previousWorkIndexKey)!), { version: 1, ids: sessions.map((session) => session.sessionId) })
// Both app interfaces use this reader. A snapshot and its cache repair
// hold the same queue as a new save, even if the old index was dangling.
const readStarted = deferred()
const resumeRead = deferred()
afterRead = async (key) => {
  if (key !== previousWorkSessionKey('legacy-line-paths')) return
  readStarted.resolve()
  await resumeRead.promise
}
records.delete(historicalSessionKey)
const repairing = storage.loadPreviousWorkSessions()
await readStarted.promise
const simultaneousSave = storage.savePreviousWorkSession(keepsake, () => true)
afterRead = undefined
resumeRead.resolve()
assert.deepEqual(await repairing, [sessions[1]])
await simultaneousSave
assert.deepEqual(await storage.loadPreviousWorkSessions(), sessions, 'Repair cannot hide a concurrent save')
assert.deepEqual(JSON.parse(records.get(previousWorkIndexKey)!).ids, sessions.map(({ sessionId }) => sessionId))
records.set(previousWorkIndexKey, '{"version":1,"ids":[]}')
assert.deepEqual(await storage.loadPreviousWorkSessions(), sessions, 'Even a valid but empty index cannot hide records')
records.set(historicalSessionKey, '{broken drawing')
let unreadable = 0
assert.deepEqual(await storage.loadPreviousWorkSessionsWithLegacyMigration({ width: 200, height: 400 }, () => true, () => { unreadable += 1 }), [sessions[1]])
assert.equal(unreadable, 2, 'The gallery can show the healthy drawing and report the unreadable one and the malformed legacy autosave it keeps')
assert.equal(records.get(historicalSessionKey), '{broken drawing', 'Loading does not delete the original bytes')
records.set(historicalSessionKey, JSON.stringify(keepsake))

await storage.savePreviousWorkSession({ ...saved, sessionId: 'revoked' }, () => false)
assert.ok(!records.has(previousWorkSessionKey('revoked')), 'A revoked save cannot write a new session')

const preferences = { version: 1, favoriteIds: ['butterfly'], recentIds: ['butterfly', 'line-paths'] }
const progress = { version: 1, completedLessonIds: ['line-control'], stepByLessonId: { 'line-control': 2, 'easy-flower': 1 } }
const alignment = { version: 1, x: 12, y: -10, scale: 1.1, rotation: 15, opacity: 0.45 }
assert.deepEqual(parseDrawingPreferences(JSON.stringify(preferences)), preferences)
assert.deepEqual(parseLearningProgress(JSON.stringify(progress)), progress)
assert.deepEqual(parseLearningProgress('{"completedLessonIds":'), parseLearningProgress(null))
assert.deepEqual(parseSavedAlignment(JSON.stringify(alignment)), alignment)
assert.equal(parseParentSetupSeen(parentSetupSeenValue), true)
assert.equal(parseParentSetupSeen(null), false)
assert.equal(parseParentSetupSeen('true'), false)
assert.equal(parseFamilyActivity('mirror-my-marks'), 'mirror-my-marks')
assert.equal(parseFamilyActivity('removed-activity'), 'take-turn-doodle')

const resume = {
  mode: 'practice' as const, lessonId: 'easy-flower', sessionId: savedIn12.sessionId, source: saved.source,
  history: ['picker', 'learn'] as const,
}
const storedResume = serializeResumeContext({ ...resume, history: [...resume.history] })
assert.deepEqual(parseResumeContext(storedResume), JSON.parse(storedResume))
assert.deepEqual(parseResumeContext('{"mode":"learn","lessonId":"line-control"}'), {
  mode: 'learn', lessonId: 'line-control', sessionId: null, source: undefined, history: [],
})
assert.equal(serializeModePreference('ar'), '{"version":1,"mode":"camera","nativeSurface":"ar"}')
assert.equal(parseModePreference(serializeModePreference('ar'), true), 'ar')
assert.equal(parseModePreference(serializeModePreference('ar'), false), 'camera')
assert.equal(parseModePreference('screen', false), 'screen')
assert.equal(parseModePreference('{broken', true), 'camera')

// A 1.1 autosave of an uploaded photo keeps its strokes; the photo itself was never stored, so the guide says so.
const uploadedAutosave = normalizeLegacyPracticeAutosave({
  drawingId: 'uploaded_family-photo', drawingName: 'Family photo', updatedAt: '2026-05-20T08:00:00.000Z',
  strokes: [{ path: 'M 10 10 L 100 200', color: '#FF4FA3', width: 4, opacity: 0.9, mode: 'draw' }],
}, 'tracebuddy.practice.v1.uploaded_family-photo', { width: 200, height: 400 })
assert.ok(uploadedAutosave)
assert.equal(uploadedAutosave.sessionId, 'legacy-uploaded_family-photo')
assert.equal(uploadedAutosave.source.kind, 'custom')
assert.equal(uploadedAutosave.source.drawingTheme, 'Legacy upload · image unavailable')
assert.equal(uploadedAutosave.strokes[0].path, 'M 50 25 L 500 500')

// Resuming practice on an uploaded photo keeps the photo reference.
const uploadResume = {
  mode: 'practice' as const, lessonId: 'easy-flower', sessionId: 'work-upload-1', history: ['picker'] as const,
  source: {
    kind: 'upload' as const, drawingId: 'upload-1', drawingName: 'Beach day', drawingTheme: 'Your photo',
    uploadedImage: { uri: 'file:///var/mobile/Containers/Data/Application/X/Documents/tracebuddy-images/upload-1.jpg', name: 'Beach day', width: 1200, height: 900 },
  },
}
const storedUploadResume = serializeResumeContext({ ...uploadResume, history: [...uploadResume.history] })
assert.deepEqual(parseResumeContext(storedUploadResume), JSON.parse(storedUploadResume))

// iOS moves the Documents directory when a build is installed over the app.
const oldUpload = 'file:///sandbox/old/Documents/tracebuddy-uploads/work-photo.png'
const currentDocuments = 'file:///sandbox/current/Documents/'
assert.equal(rebasePracticeImageUri(oldUpload, currentDocuments), currentDocuments + 'tracebuddy-uploads/work-photo.png')
assert.equal(rebasePracticeImageUri(oldUpload, null), oldUpload)
const otherImage = 'file:///sandbox/old/Documents/other-folder/work-photo.png'
assert.equal(rebasePracticeImageUri(otherImage, currentDocuments), otherImage)

const uploadedSession = {
  ...saved,
  source: { ...uploadResume.source, uploadedImage: { ...uploadResume.source.uploadedImage, uri: oldUpload } },
  title: 'IMG_4821.HEIC',
}
assert.equal(drawingTitle(uploadedSession), 'My photo')
assert.equal(drawingTitle({ ...uploadedSession, title: uploadedSession.title + ' copy' }), 'My photo copy')
assert.equal(drawingTitle(saved), saved.title)
assert.deepEqual(drawingImageUris(uploadedSession), [oldUpload])
const currentUpload = rebasePracticeImageUri(oldUpload, currentDocuments)
const photoFiles = new Set([currentUpload])
let photoReferences: string[] | null = []
const imageCleanup = createPracticeImageCleanup(currentDocuments, {
  list: async (directory) => [...photoFiles].map((uri) => uri.slice(directory.length)),
  readReferences: async () => {
    if (!photoReferences) throw new Error('Malformed session')
    return photoReferences
  },
  remove: async (uri) => { photoFiles.delete(uri) },
})
const releasePicker = imageCleanup.acquire([oldUpload])
const releaseCanvas = imageCleanup.acquire([currentUpload])
await imageCleanup.sweep()
assert.ok(photoFiles.has(currentUpload), 'A pending pick survives a sweep')
releasePicker()
releasePicker()
await imageCleanup.sweep()
assert.ok(photoFiles.has(currentUpload), 'Two consumers hold independent references')
releaseCanvas()
photoReferences = [oldUpload, oldUpload]
await imageCleanup.sweep([currentUpload])
photoReferences = [oldUpload]
await imageCleanup.sweep([currentUpload])
assert.ok(photoFiles.has(currentUpload), 'Deleting one shared record keeps the remaining copy or resume reference')
photoReferences = null
await assert.rejects(imageCleanup.sweep())
assert.ok(photoFiles.has(currentUpload), 'An incomplete scan cannot delete a photo')
photoReferences = []
await imageCleanup.sweep([otherImage])
assert.ok(photoFiles.has(currentUpload), 'Only managed candidates can be removed')
await imageCleanup.sweep()
assert.equal(photoFiles.size, 0, 'Releasing the final reference allows cleanup')

// The original 1.2 record from the in-place upgrade QA.
const favoritesSavedIn12 = '{"version":1,"favoriteIds":["curated-flower-head-008","curated-cute-crab-056","latte-stone","bunny"],"recentIds":["hibiscus","bunny","latte-stone","curated-cute-crab-056"]}'
const favoriteRecords = new Map<string, string>([[drawingPreferencesKey, favoritesSavedIn12]])
let favoriteWrites = 0
let failFavoriteWrite = false
const openFavorites = () => createArtFavoritePreference(async (key) => favoriteRecords.get(key) ?? null, async (key, value) => {
  assert.equal(key, artFavoritesKey, 'The 2.0 preference only writes its own key')
  if (failFavoriteWrite) throw new Error('Could not write art favorites')
  favoriteWrites += 1
  favoriteRecords.set(key, value)
})
const art = openFavorites()
failFavoriteWrite = true
await assert.rejects(art.read(), /Could not write art favorites/)
assert.equal(favoriteRecords.has(artFavoritesKey), false, 'A failed import can be retried')
failFavoriteWrite = false
const imported = ['flower', 'crab', 'latte-stone', 'bunny']
assert.deepEqual((await art.read()).value, imported)
assert.deepEqual((await openFavorites().read()).value, imported, 'Import is idempotent across launches')
assert.equal(favoriteWrites, 1)
await art.toggle('flower')
await art.toggle('latte-stone')
assert.deepEqual((await openFavorites().read()).value, ['crab', 'bunny'], 'Removed aliases and same-ID favorites stay removed')
for (const id of ['crab', 'bunny']) await art.toggle(id)
assert.deepEqual((await openFavorites().read()).value, [], 'An empty 2.0 list still marks the import complete')
assert.equal(favoriteRecords.get(drawingPreferencesKey), favoritesSavedIn12)

favoriteRecords.delete(artFavoritesKey)
favoriteRecords.set(legacyArtFavoritesKey, '["crab","cat"]')
const reopening = openFavorites()
const initialArt = reopening.read()
const earlyToggle = reopening.toggle('crab')
assert.deepEqual(await initialArt, { value: ['crab', 'cat', 'flower', 'latte-stone', 'bunny'], revision: 1 })
const confirmedFavorites = { value: ['cat', 'flower', 'latte-stone', 'bunny'], revision: 2 }
assert.deepEqual(await earlyToggle, confirmedFavorites, 'A toggle queued during hydration starts from the imported list')
assert.equal(favoriteRecords.get(legacyArtFavoritesKey), '["crab","cat"]')
failFavoriteWrite = true
await assert.rejects(reopening.toggle('flower'), /Could not write art favorites/)
assert.deepEqual((await reopening.read()).value, confirmedFavorites.value, 'A failed toggle leaves the last confirmed favorites')

failFavoriteWrite = false
favoriteRecords.delete(artFavoritesKey)
favoriteRecords.set(legacyArtFavoritesKey, '{')
assert.deepEqual((await openFavorites().read()).value, imported, 'Malformed old art favorites do not block the 1.2 import')
assert.equal(favoriteRecords.get(legacyArtFavoritesKey), '{')

for (const id of ['puppy', 'bunny', 'panda', 'seahorse', 'hibiscus']) {
  assert.equal(legacyFavoriteSubjects.get(id), id, 'Reintroduced guides keep their IDs as art subjects')
}
for (const level of ['simple', 'detailed']) {
  const manifest: Array<{ id: string }> = JSON.parse(readFileSync(new URL(`../shared/art/${level}/manifest.json`, import.meta.url), 'utf8'))
  const subjects = new Set(manifest.map(({ id }) => id))
  for (const [legacy, subject] of legacyFavoriteSubjects) {
    assert(subjects.has(subject), `${legacy} maps to missing ${level} subject ${subject}`)
  }
}

// Pending restore receipt serialization and strict validation (#185).
const validReceipt = { scope: 'drawing backups', receipt: { title: 'Restore complete', detail: 'Added 1 drawing.' } }
assert.deepEqual(parsePendingRestoreReceipt(serializePendingRestoreReceipt(validReceipt)), validReceipt)
const generatedReceipt = { ...validReceipt, generation: 'work-gen-1' }
assert.deepEqual(parsePendingRestoreReceipt(serializePendingRestoreReceipt(generatedReceipt)), generatedReceipt)
const maxReceipt = { scope: 's'.repeat(128), receipt: { title: 't'.repeat(256), detail: 'd'.repeat(4096) }, generation: 'g'.repeat(128) }
assert.deepEqual(parsePendingRestoreReceipt(serializePendingRestoreReceipt(maxReceipt)), maxReceipt)
for (const malformed of [
  null,
  '',
  '{',
  'null',
  '[]',
  '123',
  JSON.stringify({ version: 2, scope: 'drawing backups', title: 'ok', detail: 'ok' }),
  JSON.stringify({ version: 1, scope: '', title: 'ok', detail: 'ok' }),
  JSON.stringify({ version: 1, scope: 's'.repeat(129), title: 'ok', detail: 'ok' }),
  JSON.stringify({ version: 1, scope: 'drawing backups', title: '', detail: 'ok' }),
  JSON.stringify({ version: 1, scope: 'drawing backups', title: 't'.repeat(257), detail: 'ok' }),
  JSON.stringify({ version: 1, scope: 'drawing backups', title: 'ok', detail: '' }),
  JSON.stringify({ version: 1, scope: 'drawing backups', title: 'ok', detail: 'd'.repeat(4097) }),
  JSON.stringify({ version: 1, scope: 'drawing backups', title: 'ok', detail: 'ok', generation: '' }),
  JSON.stringify({ version: 1, scope: 'drawing backups', title: 'ok', detail: 'ok', generation: 'g'.repeat(129) }),
  JSON.stringify({ version: 1, scope: 'drawing backups', title: 'ok', detail: 'ok', generation: 42 }),
]) {
  assert.equal(parsePendingRestoreReceipt(malformed), null, `rejects malformed receipt ${String(malformed).slice(0, 60)}`)
}

console.log('Native storage: legacy/current formats, serialized index repair, photo references and one-time favorites import')
