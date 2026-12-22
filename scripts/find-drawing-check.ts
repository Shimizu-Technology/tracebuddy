// Issue #106: Find the right drawing tomorrow.
// Verifies destination routing (lesson, ordinary drawing, paper keepsake), distinct library and item states
// (loading, empty, unreadable-item, failed-load, blocked), Retry returning to the same collection, failed reads
// never erasing photos, next-day relaunch + favorites + sandbox rebase, never reviving a canceled action or
// discarded photo, and 390px / 1280px layout & VoiceOver metadata. Synthetic data only.
import assert from 'node:assert/strict'

import { drawingLessonById } from '../shared/lessons/drawingLessons'
import type { DrawingLesson } from '../shared/lessons/drawingLessons'
import type { SavedPracticeSession } from '../mobile/practiceStorageModel'
import { catalogPictures, sourceForPicture } from '../mobile/src/data/catalog'
import { drawingRecordFileName } from '../mobile/src/data/drawingRecords'
import { newDrawing } from '../mobile/src/data/drawingSession'
import * as drawingSession from '../mobile/src/data/drawingSession'
import { createArtFavoritePreference } from '../mobile/src/data/favoritePreference'
import { checkSpace } from '../mobile/src/data/libraryRecoveryText'
import { makePaperKeepsake } from '../mobile/src/data/paperKeepsakeModel'
import { createPracticeImageCleanup, drawingImageUris } from '../mobile/src/data/practiceImageCleanup'
import * as practiceImageCleanup from '../mobile/src/data/practiceImageCleanup'
import { keepsakeImageFolder, makePracticeSource, practiceImageFolder, rebasePracticeImageUri } from '../mobile/src/data/practiceSource'
import * as previousWork from '../mobile/src/data/previousWork'
import {
  createPreviousWorkStorage, isUnreadableDrawingRecordError, openDrawingLease, UnreadableDrawingRecordError,
  unreadableRecordCause,
} from '../mobile/src/data/previousWork'
import type { UnreadableReportCause } from '../mobile/src/data/previousWork'
import { artFavoritesKey, legacyPracticeAutosavePrefix, previousWorkIndexKey } from '../mobile/src/data/storageKeys'
import {
  drawFallbackViewState, drawingAccessibility, drawingDateLabel, drawingsGridLayout, drawingsViewState,
  recentWorkNotice, reopenDestination, resolveKeepsakeRead, singleItemReadStatus, singleItemViewState,
} from '../mobile/src/features/drawings/drawingsModel'
import * as lessonPractice from '../mobile/src/features/learn/lessonPractice'
import { lessonArchiveId, lessonResume, lessonSessionId } from '../mobile/src/features/learn/lessonPractice'
import { createSnapShots, keepReviewedShot } from '../mobile/src/features/paper/snapShots'
import { ink } from './native-draw-save-fixtures'
import { nativeEnv, recordRoot, replayRoot } from './native-storage-fakes'
import { createHookRuntime, loadHookModule } from './paper-hook-harness'

const guideSvg = '<svg viewBox="0 0 1000 1000"><path d="M 10 10 L 90 90"/></svg>'
const fishPicture = catalogPictures('simple').find((picture) => picture.id === 'fish')!
const owlPicture = catalogPictures('detailed').find((picture) => picture.id === 'owl-doodle')!
const fishLessonMeta = drawingLessonById('simple/fish')!
const fishLesson = {
  ...fishLessonMeta,
  strokeWidth: 9,
  steps: Array.from({ length: fishLessonMeta.stepCount }, () => ({ say: 'Draw', strokes: [], dots: [] })),
} as DrawingLesson

function makeOrdinary(id: string, updatedAt = '2026-12-19T10:00:00.000Z'): SavedPracticeSession {
  return {
    ...newDrawing(sourceForPicture(fishPicture, guideSvg)),
    sessionId: id,
    createdAt: '2026-12-19T09:50:00.000Z',
    updatedAt,
    strokes: [ink('ordinary')],
    stamp: 'star',
  }
}

function makeUnfinishedLesson(updatedAt = '2026-12-19T11:00:00.000Z'): SavedPracticeSession {
  return {
    ...newDrawing(sourceForPicture(fishPicture, guideSvg)),
    sessionId: lessonSessionId(fishLesson),
    title: fishLesson.title,
    createdAt: '2026-12-19T10:50:00.000Z',
    updatedAt,
    strokes: [{ ...ink('step0'), lessonStep: 0 }, { ...ink('step1'), lessonStep: 1 }],
  }
}

function makeKeepsake(id: string, uri: string, updatedAt = '2026-12-19T12:00:00.000Z') {
  const base = {
    ...newDrawing(sourceForPicture(owlPicture, guideSvg)),
    sessionId: id,
    createdAt: updatedAt,
    updatedAt,
  }
  return makePaperKeepsake(base, { uri, width: 3024, height: 4032 })
}

// --- 1. Destination routing: lesson, ordinary drawing, paper keepsake ---
const ordinary = makeOrdinary('work-fish-1')
const unfinishedLesson = makeUnfinishedLesson()
const finishedLesson: SavedPracticeSession = { ...unfinishedLesson, lessonFinished: true }
const archivedLesson: SavedPracticeSession = { ...finishedLesson, sessionId: lessonArchiveId(finishedLesson) }
const keepsake = makeKeepsake('work-keepsake-1', `file:///sandbox/day1/Documents/${keepsakeImageFolder}/work-keepsake-1.jpg`)
const uploadDrawing: SavedPracticeSession = {
  ...newDrawing(makePracticeSource(
    { id: 'my-photo', name: 'My photo', theme: 'Local image', category: 'starters', difficulty: 'Starter', svg: '' },
    { uri: `file:///sandbox/day1/Documents/${practiceImageFolder}/upload-1.jpg`, name: 'My photo', width: 1200, height: 900 },
  )),
  sessionId: 'work-upload-1',
  strokes: [ink('photo-ink')],
}

assert.deepEqual(reopenDestination(ordinary), {
  kind: 'draw',
  href: { pathname: '/draw/[id]', params: { id: ordinary.source.drawingId, sessionId: ordinary.sessionId } },
})
assert.deepEqual(reopenDestination(uploadDrawing), {
  kind: 'draw',
  href: { pathname: '/draw/[id]', params: { id: uploadDrawing.source.drawingId, sessionId: uploadDrawing.sessionId } },
})
assert.deepEqual(reopenDestination(unfinishedLesson), {
  kind: 'lesson',
  href: { pathname: '/learn/[level]/[id]', params: { level: 'simple', id: 'fish' } },
})
assert.deepEqual(reopenDestination(finishedLesson), {
  kind: 'draw',
  href: { pathname: '/draw/[id]', params: { id: finishedLesson.source.drawingId, sessionId: finishedLesson.sessionId } },
})
assert.deepEqual(reopenDestination(archivedLesson), {
  kind: 'draw',
  href: { pathname: '/draw/[id]', params: { id: archivedLesson.source.drawingId, sessionId: archivedLesson.sessionId } },
})
assert.deepEqual(reopenDestination(keepsake), {
  kind: 'keepsake',
  href: { pathname: '/keepsake/[sessionId]', params: { sessionId: keepsake.sessionId } },
})

// Single-item read status mapping shared by DrawingMenu and PaperKeepsakeScreen.
assert.equal(singleItemReadStatus({ ok: true, session: ordinary }), 'ready')
assert.equal(singleItemReadStatus({ ok: true, session: null }), 'missing')
assert.equal(singleItemReadStatus({ ok: false, error: new UnreadableDrawingRecordError('corrupt') }), 'unreadable')
assert.equal(singleItemReadStatus({ ok: false, error: new Error('EIO: temporary failure') }), 'failed')
assert.equal(singleItemReadStatus({ ok: false, error: 'non-error failure' }), 'failed')

// PaperKeepsakeScreen resolution: keepsakes stay on the photo viewer; non-keepsake records redirect; errors map cleanly.
assert.deepEqual(resolveKeepsakeRead({ ok: true, session: keepsake }), { kind: 'ready', session: keepsake })
assert.deepEqual(resolveKeepsakeRead({ ok: true, session: ordinary }), {
  kind: 'redirect',
  href: reopenDestination(ordinary).href,
})
assert.deepEqual(resolveKeepsakeRead({ ok: true, session: unfinishedLesson }), {
  kind: 'redirect',
  href: reopenDestination(unfinishedLesson).href,
})
assert.deepEqual(resolveKeepsakeRead({ ok: true, session: finishedLesson }), {
  kind: 'redirect',
  href: reopenDestination(finishedLesson).href,
})
assert.deepEqual(resolveKeepsakeRead({ ok: true, session: null }), { kind: 'status', status: 'missing' })
assert.deepEqual(resolveKeepsakeRead({ ok: false, error: new UnreadableDrawingRecordError('corrupt') }), {
  kind: 'status',
  status: 'unreadable',
})
assert.deepEqual(resolveKeepsakeRead({ ok: false, error: new Error('EIO') }), { kind: 'status', status: 'failed' })

// DrawScreen fallback state: deleted/missing drawing matches singleItemViewState('missing', 'drawing') with no Try again.
assert.deepEqual(drawFallbackViewState({ sessionId: ordinary.sessionId, loaded: undefined, readFailed: false, lineStatus: 'ready' }), { kind: 'loading' })
assert.deepEqual(drawFallbackViewState({ loaded: undefined, readFailed: false, lineStatus: 'loading' }), { kind: 'loading' })
const drawMissing = drawFallbackViewState({ sessionId: 'deleted-id', loaded: null, readFailed: false, lineStatus: 'ready' })
assert.deepEqual(drawMissing, singleItemViewState('missing', 'drawing'))
assert.equal(drawMissing.kind, 'missing')
assert.equal(drawMissing.canRetry, false, 'deleted drawing on DrawScreen offers no Try again')
assert.match(drawMissing.title, /isn’t here anymore/)
const drawReadFailed = drawFallbackViewState({ sessionId: 'failed-id', loaded: null, readFailed: true, lineStatus: 'ready' })
assert.equal(drawReadFailed.kind, 'error')
assert.equal(drawReadFailed.canRetry, true)
assert.ok(drawReadFailed.detail.includes(checkSpace))
const drawGuideError = drawFallbackViewState({ sessionId: ordinary.sessionId, loaded: ordinary, readFailed: false, lineStatus: 'error' })
assert.equal(drawGuideError.kind, 'error')
assert.equal(drawGuideError.canRetry, true)
const drawNewGuideError = drawFallbackViewState({ loaded: undefined, readFailed: false, lineStatus: 'error' })
assert.equal(drawNewGuideError.kind, 'error')
assert.equal(drawNewGuideError.canRetry, true)
const drawMissingPicture = drawFallbackViewState({ loaded: undefined, readFailed: false, lineStatus: 'ready' })
assert.equal(drawMissingPicture.kind, 'error')
assert.equal(drawMissingPicture.canRetry, false)
assert.deepEqual([drawNewGuideError.title, drawNewGuideError.detail], ['This picture couldn’t open.', 'Try again, or go back to pick another picture.'], 'a picture says picture, not drawing')
assert.deepEqual([drawMissingPicture.title, drawMissingPicture.detail], ['This picture couldn’t open.', 'Go back to pick another picture.'], 'no Try again is offered or promised')
assert.equal(drawGuideError.title, 'This drawing couldn’t open.')

// --- 2. Distinct states: loading, empty, unreadable-item, failed-load, blocked ---
assert.deepEqual(drawingsViewState({ drawings: undefined, failed: false }), { kind: 'loading' })
assert.deepEqual(drawingsViewState({ drawings: [], failed: false }), { kind: 'empty' })

const unreadableOnly = drawingsViewState({ drawings: [], failed: true, loadFailed: false, unreadableCount: 1 })
assert.equal(unreadableOnly.kind, 'unreadable')
assert.equal(unreadableOnly.offerRestore, true)
assert.match(unreadableOnly.detail, /photos weren’t removed/)

const failedLoadOnly = drawingsViewState({ drawings: undefined, failed: true, loadFailed: true, unreadableCount: 0 })
assert.equal(failedLoadOnly.kind, 'failed')
assert.notEqual(unreadableOnly.kind, failedLoadOnly.kind, 'unreadable-item and failed-load are distinct')
assert.notEqual(unreadableOnly.title, failedLoadOnly.title)

const blockedClear = drawingsViewState({ drawings: [], failed: true, blockedBy: 'corrupt-clear-marker' })
assert.equal(blockedClear.kind, 'failed')
assert.equal(blockedClear.offerRestore, false, 'a blocked library never offers Restore')

const readyClean = drawingsViewState({ drawings: [ordinary], failed: false })
assert.equal(readyClean.kind, 'ready')
assert.equal(readyClean.notice, null)

const readyUnreadable = drawingsViewState({ drawings: [ordinary], failed: true, loadFailed: false, unreadableCount: 2 })
assert.equal(readyUnreadable.kind, 'ready')
assert.equal(readyUnreadable.notice?.kind, 'unreadable')
assert.equal(readyUnreadable.notice?.offerRestore, true)

const readyFailedRefresh = drawingsViewState({ drawings: [ordinary], failed: true, loadFailed: true, unreadableCount: 0 })
assert.equal(readyFailedRefresh.kind, 'ready')
assert.equal(readyFailedRefresh.notice?.kind, 'failed')
assert.equal(readyFailedRefresh.notice?.offerRestore, false)
assert.notEqual(readyUnreadable.notice?.title, readyFailedRefresh.notice?.title)

const readyBlocked = drawingsViewState({ drawings: [ordinary], failed: true, blockedBy: 'lesson-conflict' })
assert.equal(readyBlocked.kind, 'ready')
assert.equal(readyBlocked.notice?.kind, 'blocked')
assert.equal(readyBlocked.notice?.offerRestore, false)

// Home RecentWork notices stay distinct too.
const homeFailed = recentWorkNotice({ hasDrawings: false, loadFailed: true })
const homeUnreadable = recentWorkNotice({ hasDrawings: false, unreadableCount: 1 })
const homeRefreshFailed = recentWorkNotice({ hasDrawings: true, loadFailed: true })
const homePartialUnreadable = recentWorkNotice({ hasDrawings: true, unreadableCount: 2 })
const homeBlocked = recentWorkNotice({ hasDrawings: false, blockedBy: 'insufficient-space' })
assert.equal(new Set([homeFailed, homeUnreadable, homeRefreshFailed, homePartialUnreadable, homeBlocked]).size, 5)

// Single-item reopen states (PaperKeepsakeScreen and DrawingMenu): missing never revives via Retry.
for (const item of ['photo', 'drawing'] as const) {
  assert.equal(singleItemViewState('loading', item).kind, 'loading')
  const missing = singleItemViewState('missing', item)
  assert.equal(missing.kind, 'missing')
  assert.equal(missing.canRetry, false, `missing ${item} cannot be revived by Retry`)
  const unreadable = singleItemViewState('unreadable', item)
  assert.equal(unreadable.kind, 'unreadable')
  assert.equal(unreadable.canRetry, true)
  const failed = singleItemViewState('failed', item)
  assert.equal(failed.kind, 'failed')
  assert.equal(failed.canRetry, true)
  assert.notEqual(unreadable.title, failed.title)
  assert.notEqual(unreadable.title, missing.title)
}

// --- 3. Real useDrawingLibrary hook: distinct states, Retry on same collection, no photo sweep on failure ---
{
  type Report = (reason?: string) => void
  type Read = { resolve: (items: SavedPracticeSession[], opts?: { unreadable?: number; reason?: string }) => void; reject: () => void }
  const reads: Read[] = []
  let sweeps = 0
  const runtime = createHookRuntime()
  let focusEffect: (() => void | (() => void)) | undefined
  const library = loadHookModule<typeof import('../mobile/src/data/drawingLibrary')>('mobile/src/data/drawingLibrary.ts', {
    'expo-router': { useFocusEffect: (effect: () => void | (() => void)) => { focusEffect = effect } },
    react: runtime.React,
    'react-native': { useWindowDimensions: () => ({ width: 390, height: 844 }) },
    './drawingImageFiles': { cleanupDrawingImagesInQueue: async () => undefined, cleanupOrphanedDrawingImages: async () => { sweeps += 1 } },
    './photoSanitizer': { migrateStoredPhotoMetadata: async () => ({ migrated: 0, skipped: 0, failed: 0, aborted: false }) },
    './nativeStorage': { previousWorkStorage: {
      loadPreviousWorkSessionsWithLegacyMigration: (_size: unknown, _current: unknown, onUnreadable: Report) => new Promise((resolve, reject) => {
        reads.push({
          resolve: (items, opts = {}) => {
            for (let i = 0; i < (opts.unreadable ?? 0); i += 1) onUnreadable(unreadableRecordCause)
            if (opts.reason) onUnreadable(opts.reason)
            resolve(items)
          },
          reject: () => reject(new Error('storage offline')),
        })
      }),
      noteLessonConflictShown: () => undefined,
    } },
    './drawingSession': drawingSession,
    './previousWork': previousWork,
    './practiceImageCleanup': practiceImageCleanup,
    '../features/learn/lessonPractice': lessonPractice,
    '../features/learn/lessonStorage': { settleInterruptedRestarts: async (sessions: unknown[]) => sessions },
  })
  const hook = () => library.useDrawingLibrary({ showsNotices: true })
  let view = runtime.render(hook)
  const rerender = () => { view = runtime.render(hook) }
  const settle = async () => { for (let i = 0; i < 6; i += 1) await new Promise<void>((resolve) => setImmediate(resolve)); rerender() }
  const currentState = () => drawingsViewState(view)

  const blur = focusEffect!()
  rerender()
  assert.equal(currentState().kind, 'loading', 'initial state is loading')

  // Unreadable item with 0 readable items.
  reads[0].resolve([], { unreadable: 1 })
  await settle()
  assert.equal(currentState().kind, 'unreadable')
  assert.equal(view.unreadableCount, 1)
  assert.equal(view.loadFailed, false)
  assert.equal(sweeps, 0, 'unreadable item never triggers image cleanup')

  // Retry fails to load: distinct from unreadable, still no cleanup.
  view.reload()
  rerender()
  assert.equal(view.refreshing, true)
  assert.equal(currentState().kind, 'unreadable', 'previous state stays visible while Retry runs')
  reads[1].reject()
  await settle()
  assert.equal(currentState().kind, 'failed')
  assert.equal(view.loadFailed, true)
  assert.equal(view.unreadableCount, 0)
  assert.equal(sweeps, 0, 'failed load never triggers image cleanup')

  // Retry succeeds with 3 items + 1 unreadable item: returns to the same collection with partial unreadable notice.
  view.reload()
  rerender()
  reads[2].resolve([keepsake, unfinishedLesson, ordinary], { unreadable: 1 })
  await settle()
  const partial = currentState()
  assert.equal(partial.kind, 'ready')
  assert.deepEqual(partial.drawings.map((item) => item.sessionId), [keepsake.sessionId, unfinishedLesson.sessionId, ordinary.sessionId])
  assert.equal(partial.notice?.kind, 'unreadable')
  assert.equal(sweeps, 0, 'partial unreadable read never triggers image cleanup')

  // Retry fails on refresh: keeps existing collection visible and shows distinct failed-refresh notice.
  view.reload()
  rerender()
  reads[3].reject()
  await settle()
  const refreshFailed = currentState()
  assert.equal(refreshFailed.kind, 'ready')
  assert.deepEqual(refreshFailed.drawings.map((item) => item.sessionId), [keepsake.sessionId, unfinishedLesson.sessionId, ordinary.sessionId])
  assert.equal(refreshFailed.notice?.kind, 'failed')
  assert.equal(sweeps, 0, 'failed refresh never triggers image cleanup')

  // Retry succeeds cleanly: notice clears and orphan sweep runs once.
  view.reload()
  rerender()
  reads[4].resolve([keepsake, unfinishedLesson, ordinary])
  await settle()
  const clean = currentState()
  assert.equal(clean.kind, 'ready')
  assert.equal(clean.notice, null)
  assert.equal(sweeps, 1, 'orphan sweep runs only after a complete clean read')

  if (typeof blur === 'function') blur()
  runtime.unmount()
}

// --- 3b. Real previousWork + useDrawingLibrary: transient I/O failure vs truly unreadable record ---
{
  const device = { kv: new Map<string, string>(), files: new Map<string, string>() }
  const env = nativeEnv(device)
  assert.equal(await env.library.saveNewDrawing(ordinary), true)
  const ordinaryFile = recordRoot + drawingRecordFileName(ordinary.sessionId)

  let sweeps = 0
  const runtime = createHookRuntime()
  let focusEffect: (() => void | (() => void)) | undefined
  const hookModule = loadHookModule<typeof import('../mobile/src/data/drawingLibrary')>('mobile/src/data/drawingLibrary.ts', {
    'expo-router': { useFocusEffect: (effect: () => void | (() => void)) => { focusEffect = effect } },
    react: runtime.React,
    'react-native': { useWindowDimensions: () => ({ width: 390, height: 844 }) },
    './drawingImageFiles': { cleanupDrawingImagesInQueue: async () => undefined, cleanupOrphanedDrawingImages: async () => { sweeps += 1 } },
    './nativeStorage': env.native,
    './photoSanitizer': { migrateStoredPhotoMetadata: async () => ({ migrated: 0, skipped: 0, failed: 0, aborted: false }) },
    './drawingSession': drawingSession,
    './previousWork': previousWork,
    './practiceImageCleanup': practiceImageCleanup,
    '../features/learn/lessonPractice': lessonPractice,
    '../features/learn/lessonStorage': env.lessons,
  })
  const hook = () => hookModule.useDrawingLibrary({ showsNotices: true })
  let view = runtime.render(hook)
  const rerender = () => { view = runtime.render(hook) }
  const settle = async () => { for (let i = 0; i < 20; i += 1) await new Promise<void>((resolve) => setImmediate(resolve)); rerender() }

  // Inject a transient I/O read failure on the one saved record.
  env.faults.readFails = (uri) => uri === ordinaryFile
  const blur = focusEffect!()
  await settle()
  assert.equal(view.loadFailed, true, 'transient I/O failure reading one record sets loadFailed')
  assert.equal(view.unreadableCount, 0, 'transient I/O failure does not count as an unreadable record')
  assert.equal(drawingsViewState(view).kind, 'failed', 'transient I/O failure gives the failed state, not unreadable')
  assert.equal(sweeps, 0, 'transient I/O failure never runs orphan sweep')

  // Retry after the transient I/O fault clears: reads cleanly without mutating drawing files, and runs orphan sweep once.
  env.faults.readFails = undefined
  const filesBeforeRetry = new Map(device.files)
  const kvWritesBeforeRetry = env.log.length
  view.reload()
  await settle()
  assert.deepEqual(device.files, filesBeforeRetry, 'Retry only reads and does not modify or delete drawing files')
  assert.ok(
    env.log.slice(kvWritesBeforeRetry).every((entry) => entry.startsWith(`set ${previousWorkIndexKey} `)),
    'Retry only reads and never writes settings or removes records',
  )
  assert.equal(drawingsViewState(view).kind, 'ready')
  assert.equal(view.loadFailed, false)
  assert.equal(view.unreadableCount, 0)
  assert.equal(sweeps, 1, 'clean Retry runs orphan sweep once')

  // Replace the record with truly corrupt JSON: gives unreadable, not loadFailed.
  device.files.set(ordinaryFile, '{corrupt-json')
  view.reload()
  await settle()
  assert.equal(view.loadFailed, false, 'corrupt record does not set loadFailed')
  assert.equal(view.unreadableCount, 1, 'corrupt record counts in unreadableCount')
  assert.equal(drawingsViewState(view).kind, 'unreadable', 'corrupt record still gives unreadable state')
  assert.equal(sweeps, 1, 'corrupt record never triggers another orphan sweep')

  // A corrupt clear marker still wins blockedBy over unreadable/failed records and never offers restore.
  device.files.set(`${replayRoot}clear.json`, '{torn-clear-marker')
  view.reload()
  await settle()
  assert.equal(view.blockedBy, 'corrupt-clear-marker', 'corrupt clear marker still wins blockedBy')
  const blockedView = drawingsViewState(view)
  assert.equal(blockedView.kind, 'failed')
  assert.equal(blockedView.offerRestore, false)

  if (typeof blur === 'function') blur()
  runtime.unmount()

  // Legacy migration: transient I/O read failure on a legacy key reports undefined (failed), while corrupt legacy JSON reports unreadable.
  const legacyKey = `${legacyPracticeAutosavePrefix}fish`
  const legacyReports: (UnreadableReportCause | undefined)[] = []
  const failingLegacyStore = createPreviousWorkStorage({
    getAllKeys: async () => [legacyKey],
    getItem: async (key) => {
      if (key === legacyKey) throw new Error('EIO reading legacy autosave')
      return null
    },
    setItem: async () => undefined,
    removeItem: async () => undefined,
  })
  await failingLegacyStore.loadPreviousWorkSessionsWithLegacyMigration({ width: 390, height: 844 }, () => true, (cause) => {
    legacyReports.push(cause)
  })
  assert.deepEqual(legacyReports, [undefined], 'transient I/O error in legacy migration reports failed read, not unreadable')

  const corruptLegacyReports: (UnreadableReportCause | undefined)[] = []
  const corruptLegacyStore = createPreviousWorkStorage({
    getAllKeys: async () => [legacyKey],
    getItem: async (key) => (key === legacyKey ? '{broken-legacy' : null),
    setItem: async () => undefined,
    removeItem: async () => undefined,
  })
  await corruptLegacyStore.loadPreviousWorkSessionsWithLegacyMigration({ width: 390, height: 844 }, () => true, (cause) => {
    corruptLegacyReports.push(cause)
  })
  assert.deepEqual(corruptLegacyReports, [unreadableRecordCause], 'corrupt legacy row reports unreadableRecordCause')
}

// --- 4 & 5. Regression coverage for unchanged storage behaviour ---
// --- 4. Next-day reopen (lesson, ordinary drawing, paper keepsake), favorites, and failed read never erases photos ---
{
  const device = { kv: new Map<string, string>(), files: new Map<string, string>() }
  const day1 = nativeEnv(device)
  const store1 = day1.native.previousWorkStorage

  // Day 1: save an ordinary drawing, an unfinished lesson at step 2, a paper keepsake, and favorites.
  assert.equal(await day1.library.saveNewDrawing(ordinary), true)
  const lessonLease = openDrawingLease(unfinishedLesson.sessionId, null)
  assert.equal(await day1.library.saveDrawing(unfinishedLesson, lessonLease), 'saved')
  assert.equal(await day1.lessons.saveLessonProgress(fishLesson, 2, false, lessonLease, () => true), 'current')
  assert.equal(await day1.library.saveNewDrawing(keepsake), true)
  const favDay1 = createArtFavoritePreference(
    async (key) => device.kv.get(key) ?? null,
    async (key, value) => { device.kv.set(key, value) },
  )
  await favDay1.set('fish', true)
  await favDay1.set('owl-doodle', true)

  // Day 2: fresh modules on the same device storage (relaunch) + relocated Documents sandbox.
  const day2 = nativeEnv(device)
  const day2Docs = 'file:///sandbox/day2/Documents/'
  const gallery = await day2.galleryDrawings()
  assert.deepEqual(gallery.map((item) => item.sessionId), [keepsake.sessionId, unfinishedLesson.sessionId, ordinary.sessionId])

  // Each item routes to its correct destination and loads its real content the next day.
  assert.equal(reopenDestination(gallery[0]).kind, 'keepsake')
  const reopenedKeepsake = await day2.library.readDrawing(keepsake.sessionId)
  assert.ok(reopenedKeepsake?.paperPhoto)
  assert.equal(
    rebasePracticeImageUri(reopenedKeepsake.paperPhoto.uri, day2Docs),
    `${day2Docs}${keepsakeImageFolder}/work-keepsake-1.jpg`,
    'paper keepsake photo survives a next-day sandbox move',
  )

  assert.equal(reopenDestination(gallery[1]).kind, 'lesson')
  const reopenedLesson = await day2.lessons.readLessonAttempt(fishLesson)
  assert.equal(reopenedLesson.drawing?.strokes.length, 2)
  assert.deepEqual(lessonResume(reopenedLesson.progress, fishLesson, reopenedLesson.drawing), { step: 2, finished: false })

  assert.equal(reopenDestination(gallery[2]).kind, 'draw')
  const reopenedOrdinary = await day2.lessons.readDrawingToOpen(ordinary.sessionId)
  assert.equal(reopenedOrdinary?.stamp, 'star')
  assert.equal(reopenedOrdinary?.strokes.length, 1)

  // Favorites survive next-day relaunch and reopen.
  const favDay2 = createArtFavoritePreference(
    async (key) => device.kv.get(key) ?? null,
    async (key, value) => { device.kv.set(key, value) },
  )
  assert.deepEqual((await favDay2.read()).value, ['fish', 'owl-doodle'])
  assert.equal(device.kv.get(artFavoritesKey), JSON.stringify(['fish', 'owl-doodle']))

  // Corrupt one record on disk: failed read / unreadable record must NEVER erase photos on disk.
  const corruptId = 'work-corrupt-item'
  device.files.set(recordRoot + drawingRecordFileName(corruptId), '{corrupt-json')
  const keepsakeFile = `${day2Docs}${keepsakeImageFolder}/work-keepsake-1.jpg`
  const onDiskPhotos = new Set([keepsakeFile])
  const cleanup = createPracticeImageCleanup(day2Docs, {
    list: async (dir) => [...onDiskPhotos].filter((uri) => uri.startsWith(dir)).map((uri) => uri.slice(dir.length)),
    readReferences: async () => (await day2.native.previousWorkStorage.readSessionsForImageCleanupInQueue()).flatMap(drawingImageUris),
    remove: async (uri) => { onDiskPhotos.delete(uri) },
  })
  await assert.rejects(cleanup.sweep(), isUnreadableDrawingRecordError)
  assert.ok(onDiskPhotos.has(keepsakeFile), 'failed read / unreadable record cannot erase photos')

  // The library still loads healthy drawings while reporting the unreadable item.
  let unreadableReports = 0
  const partialLoad = await store1.loadPreviousWorkSessionsWithLegacyMigration({ width: 390, height: 844 }, () => true, () => {
    unreadableReports += 1
  })
  assert.equal(unreadableReports, 1)
  assert.equal(partialLoad.length, 3)

  // --- 5. Regression coverage for unchanged storage behaviour: never revive a canceled action or discarded photo ---
  // 5a. Discarded / retaken paper photo and canceled Keep never publish or revive.
  const deletedTemps: string[] = []
  const shots = createSnapShots((uri) => { deletedTemps.push(uri) })
  const capture1 = shots.begin()
  capture1.own('tmp/discarded.jpg')
  assert.equal(capture1.settle(true), true)
  shots.drop() // Retake discards the photo.
  assert.deepEqual(deletedTemps, ['tmp/discarded.jpg'])
  let keepWrites = 0
  const staleKeep = await keepReviewedShot(shots, { uri: 'tmp/discarded.jpg', width: 100, height: 100 }, async () => {
    keepWrites += 1
    return { kind: 'kept' }
  })
  assert.deepEqual(staleKeep, { kind: 'canceled' })
  assert.equal(keepWrites, 0, 'a discarded photo can never be revived by a stale Keep')

  // 5b. A Keep canceled mid-flight before publication never writes.
  const capture2 = shots.begin()
  capture2.own('tmp/canceled.jpg')
  assert.equal(capture2.settle(true), true)
  const canceledKeep = await keepReviewedShot(shots, { uri: 'tmp/canceled.jpg', width: 100, height: 100 }, async (isCurrent) => {
    shots.drop() // Canceled while saving.
    if (!isCurrent()) return { kind: 'canceled' }
    keepWrites += 1
    return { kind: 'kept' }
  })
  assert.deepEqual(canceledKeep, { kind: 'canceled' })
  assert.equal(keepWrites, 0, 'a canceled Keep never publishes')
  assert.deepEqual(deletedTemps, ['tmp/discarded.jpg', 'tmp/canceled.jpg'])

  // 5c. A deleted drawing can never be revived by a late autosave from an older lease.
  const openLease = openDrawingLease(ordinary.sessionId, reopenedOrdinary!)
  assert.equal(await day2.library.deleteDrawing(ordinary.sessionId), true)
  assert.equal(
    await day2.library.saveDrawing({ ...reopenedOrdinary!, strokes: [...reopenedOrdinary!.strokes, ink('late')] }, openLease, () => true, 'edit'),
    'deleted',
    'late autosave after Delete cannot revive the drawing',
  )
  assert.equal(await day2.library.readDrawing(ordinary.sessionId), null, 'deleted drawing stays gone')
}

// --- 6. Layout at 390px and 1280px in both orientations + large text, dates, VoiceOver labels ---
for (const width of [390, 844, 800, 1280]) {
  for (const fontScale of [1, 2, 2.5]) {
    const layout = drawingsGridLayout(width, fontScale)
    assert.ok(layout.columns >= 1, `columns >= 1 at ${width}@${fontScale}x`)
    assert.ok(layout.tileWidth >= 64, `tileWidth >= 64 at ${width}@${fontScale}x`)
    assert.ok(layout.thumbnailSide > 0 && layout.thumbnailSide <= layout.tileWidth - 16)
    const rowWidth = layout.columns * layout.tileWidth + (layout.columns - 1) * 12 + 32
    assert.ok(rowWidth <= width, `grid fits width ${width} at ${fontScale}x (${rowWidth})`)
  }
}
assert.equal(drawingsGridLayout(390, 2.5).columns, 1, '390px with large text stacks to 1 column so captions stay readable')
assert.equal(drawingsGridLayout(390, 2.5).stackedHeader, true)
assert.equal(drawingsGridLayout(1280, 1).columns, 4)
assert.equal(drawingsGridLayout(1280, 2.5).columns, 3)

const now = Date.parse('2026-12-20T10:00:00.000Z')
assert.equal(drawingDateLabel('2026-12-20T09:59:30.000Z', now), 'Just now')
assert.notEqual(drawingDateLabel('2026-12-19T10:00:00.000Z', now), 'Just now', 'yesterday shows a real date')
assert.notEqual(drawingDateLabel('2026-12-21T10:00:00.000Z', now), 'Just now', 'future clock skew never claims Just now')
assert.equal(drawingDateLabel('1970-01-01T00:00:00.000Z', now), 'Saved drawing')
assert.equal(drawingDateLabel('invalid', now), 'Saved drawing')

const lessonA11y = drawingAccessibility(unfinishedLesson, now)
const keepsakeA11y = drawingAccessibility(keepsake, now)
const ordinaryA11y = drawingAccessibility(ordinary, now)
assert.match(lessonA11y.label, /lesson/)
assert.match(lessonA11y.hint, /Continue lesson/)
assert.match(keepsakeA11y.label, /on paper/)
assert.match(keepsakeA11y.hint, /Open photo/)
assert.match(ordinaryA11y.hint, /Open drawing/)

console.log('Find the right drawing tomorrow (#106) checks passed')
