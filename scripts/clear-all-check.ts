import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { mock, test } from 'node:test'

import { TransferApproval, receiptWriteWaitMs, transferItem } from '../shared/transferApproval'
import * as captureUtils from '../mobile/captureUtils'
import { documentCapture } from '../mobile/nativeSafetyModel'
import { photoAccessAllowed } from '../mobile/practiceModel'
import * as legacyClear from '../mobile/src/data/legacyClearSession'
import * as admission from '../mobile/src/data/localClearAdmission'
import { newDrawing } from '../mobile/src/data/drawingSession'
import { drawingRecordFileName } from '../mobile/src/data/drawingRecords'
import * as drawingRestoreText from '../mobile/src/data/drawingRestoreText'
import { recentlyDeletedPhotoPrefix } from '../mobile/src/data/libraryReplay'
import { drawingImageFolders } from '../mobile/src/data/practiceSource'
import * as practiceSource from '../mobile/src/data/practiceSource'
import { drawingPreferencesKey, learningProgressKey, legacyPracticeAutosavePrefix, localSettingKeys, pendingRestoreReceiptKey, reefSceneKey } from '../mobile/src/data/storageKeys'
import * as localSettings from '../mobile/src/data/localSettings'
import * as storageKeys from '../mobile/src/data/storageKeys'
import * as focusReturn from '../mobile/src/features/photos/focusReturn'
import * as paperCopyIdentity from '../mobile/src/data/paperCopyIdentity'
import * as exportRevision from '../mobile/src/features/photos/exportRevision'
import * as photoSaveFlow from '../mobile/src/features/photos/photoSaveFlow'
import type { PhotoStage } from '../mobile/src/features/photos/photoSaveFlow'
import { lessonArchiveId } from '../mobile/src/features/learn/lessonPractice'
import { theme } from '../mobile/src/ui/theme'
import { png } from './image-fixtures'
import { NativeDouble } from './photo-approval-native-double'
import { backupJson, docs, nativeEnv, recordRoot, replayRoot, withinTurns } from './native-storage-fakes'
import { olderApp } from './older-app'
import { createHookRuntime, loadHookModule, stubbedModules, tick } from './paper-hook-harness'
import { callback, moduleFunctions } from './app-callback-harness'

type Env = ReturnType<typeof nativeEnv>
const size = { width: 390, height: 844 }
const oldRow = legacyPracticeAutosavePrefix + 'word'
const repair = replayRoot + 'repair/stuck.json'
const marker = replayRoot + 'clear.json'
const drawing = { ...newDrawing({ kind: 'drawing', drawingId: 'fish', drawingName: 'Fish', drawingTheme: 'Ocean' }), sessionId: 'old-drawing' }
drawing.strokes = [{ path: 'M 10 10 L 50 20', color: '#18243A', width: 4, opacity: 1, mode: 'draw' }]

async function seeded() {
  const env = nativeEnv()
  await env.native.previousWorkStorage.savePreviousWorkSession(drawing, () => true)
  const primary = recordRoot + drawingRecordFileName(drawing.sessionId)
  env.files.set(primary + '.previous', env.files.get(primary)!)
  env.files.set(primary + '.pending', 'abandoned drawing write')
  for (const key of localSettingKeys) env.kv.set(key, 'old local state')
  env.kv.set(reefSceneKey, JSON.stringify({ version: 2, slots: [{ snapshot: { document: { strokes: drawing.strokes } } }, null] }))
  env.kv.set(oldRow, 'unreadable legacy word')
  for (const folder of drawingImageFolders) env.files.set(`${docs}${folder}/photo.jpg`, 'old photo')
  env.files.set(repair, 'old repair copy')
  env.files.set(replayRoot + 'staging/abandoned/input.json', 'old staged copy')
  env.files.set(replayRoot + 'intents/abandoned.json', '{')
  env.files.set('file:///sandbox/Caches/drawing-backup-staging/abandoned/backup.json', 'old private backup')
  env.files.set('file:///sandbox/Caches/drawing-backup-interrupted/backup.json', 'old handoff')
  env.files.set('file:///sandbox/Caches/Print/worksheet.pdf', 'old PDF')
  env.files.set('file:///sandbox/Caches/ImagePicker/photo.jpg', 'old picker photo')
  env.kv.set('unrelated-app-setting', 'keep')
  return env
}

function loadClear(env: Env) {
  return loadHookModule<typeof import('../mobile/src/data/localClear')>('mobile/src/data/localClear.ts', {
    '../../modules/tracebuddy-actions/src/TraceBuddyActions': { nativeFileTransfers: env.nativeFileTransfers },
    './legacyClearSession': legacyClear,
    './localClearAdmission': admission,
    './nativeStorage': env.native,
  })
}

async function open(env: Env) {
  const app = loadClear(env)
  await app.runLocalClear('retry')
  return app
}

function mountClearLayout(env: Env) {
  const app = loadClear(env)
  const runtime = createHookRuntime()
  const alerts: { title: string; detail: string }[] = []
  let startup: ReturnType<typeof app.runLocalClear> | undefined
  const { default: RootLayout } = loadHookModule<typeof import('../mobile/app/_layout')>('mobile/app/_layout.tsx', stubbedModules({
    react: { ...runtime.React, useSyncExternalStore: (_subscribe: unknown, snapshot: typeof app.localClearState) => snapshot() },
    'react/jsx-runtime': { jsx: () => null, jsxs: () => null },
    'react-native': {
      Alert: { alert: (title: string, detail: string) => alerts.push({ title, detail }) },
      Platform: { OS: 'ios' }, StyleSheet: { create: (object: unknown) => object },
      useWindowDimensions: () => ({ height: 844, fontScale: 1 }),
    },
    'expo-font': { useFonts: () => [true, null] },
    'expo-router': { Stack: {}, SplashScreen: { preventAutoHideAsync: async () => undefined, hideAsync: async () => undefined } },
    '../src/data/localClear': { ...app, runLocalClear: () => { startup = app.runLocalClear('retry'); return startup } },
    '../src/data/legacyClearSession': legacyClear,
    '../src/ui/theme': { theme },
  }))
  const render = () => runtime.render(RootLayout)
  render()
  assert.ok(startup)
  return { app, alerts, render, startup }
}

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}

await test('publication and every subsequent mutation can be interrupted before the compatible experience opens', async () => {
  const reference = await seeded()
  const refApp = await open(reference)
  const steps: string[] = []
  reference.faults.beforeMutation = (step) => { steps.push(step) }
  reference.faults.getFails = (key) => key === oldRow
  await refApp.runLocalClear('clear')
  assert.equal(refApp.localClearState().result, 'cleared')
  const publication = steps.findIndex((step) => step.startsWith('move ') && step.endsWith(` to ${marker}`))
  const retirement = steps.indexOf(`delete ${marker}`)
  assert.ok(publication > 0 && retirement > publication)
  assert.deepEqual([...reference.kv], [['unrelated-app-setting', 'keep']])
  assert.deepEqual([...reference.files], [])

  for (const [cut, step] of steps.entries()) {
    const env = await seeded()
    const app = await open(env)
    const rowsBefore = [...env.kv]
    const filesBefore = [...env.files]
    let index = 0
    env.faults.beforeMutation = () => { if (index++ >= cut) throw new Error('interrupted write') }
    await app.runLocalClear('clear')
    assert.ok(index > cut, step)
    const fallback = nativeEnv(env)
    const fallbackApp = await open(fallback)
    assert.equal(fallbackApp.localClearState().phase, 'ready', step)
    if (cut <= publication) {
      assert.deepEqual([...fallback.kv], rowsBefore, step)
      assert.deepEqual([...fallback.files], filesBefore, step)
    } else {
      assert.deepEqual([...fallback.kv], [['unrelated-app-setting', 'keep']], step)
      assert.deepEqual([...fallback.files], [], step)
      assert.equal(await fallback.native.readLocalSetting(reefSceneKey), null, step)
      assert.deepEqual(await fallback.native.previousWorkStorage.loadPreviousWorkSessions(), [], step)
    }
  }
  console.log(`  Enumerated ${steps.length} storage mutations including marker publication and retirement`)
})

await test('a fallback holds routes, preferences, writes and backup export until a pending clear can finish', async () => {
  const env = await seeded()
  const app = await open(env)
  const fails = (uri: string) => uri.startsWith(recordRoot)
  env.faults.removeFails = fails
  await app.runLocalClear('clear')
  assert.equal(app.localClearState().phase, 'held')
  assert.ok(env.files.has(marker))
  const fallback = nativeEnv(env)
  fallback.faults.removeFails = fails
  const fallbackApp = await open(fallback)
  assert.equal(fallbackApp.localClearState().phase, 'held')
  await assert.rejects(fallback.native.readLocalSetting(reefSceneKey))
  await assert.rejects(fallback.native.previousWorkStorage.loadPreviousWorkSessions())
  await assert.rejects(fallback.native.previousWorkStorage.savePreviousWorkSession(drawing, () => true))
  await assert.rejects(fallback.backupModule('').prepareDrawingBackup(size))
  const reinstall = nativeEnv(env)
  const reinstallApp = await open(reinstall)
  assert.equal(reinstallApp.localClearState().phase, 'ready')
  assert.deepEqual(await reinstall.native.previousWorkStorage.loadPreviousWorkSessions(), [])
  assert.deepEqual([...reinstall.files], [])
})

await test('an interrupted Clear all supersedes #202 settlement of an archive in both libraries', async () => {
  const env = nativeEnv()
  const app = await open(env)
  const photo = `${docs}${practiceSource.practiceImageFolder}/archive.png`
  const archive = {
    ...drawing, sessionId: lessonArchiveId(drawing),
    stickers: [{ stickerId: 'shell', kind: 'image' as const, label: 'Shell', x: 5, y: 5, width: 90, height: 90, rotation: 0, opacity: 1, uri: photo }],
  }
  env.files.set(photo, png)
  assert.equal(await env.native.previousWorkStorage.savePreviousWorkSession(archive, () => true), true)
  assert.equal(await env.library.deleteDrawing(archive.sessionId), true)
  const [kept] = (await env.library.readRecentlyDeleted()).items
  assert.equal(kept.session.sessionId, archive.sessionId)
  const extraMark = { ...drawing.strokes[0], path: 'M 100 100 L 150 120' }
  const fuller = { ...archive, strokes: [...archive.strokes, extraMark] }
  assert.equal(await olderApp(env).native.previousWorkStorage.savePreviousWorkSession(fuller, () => true), true)
  env.files.delete(photo)
  assert.ok([...env.files.keys()].some((uri) => uri.includes(recentlyDeletedPhotoPrefix)))
  assert.ok(env.files.has(recordRoot + drawingRecordFileName(archive.sessionId)))

  const ordinary = nativeEnv({ kv: new Map(env.kv), files: new Map(env.files) })
  await open(ordinary)
  assert.equal((await ordinary.native.previousWorkStorage.loadPreviousWorkSessions()).length, 1)
  assert.equal(ordinary.files.get(photo), png, '#202 settle restores the photo in an ordinary launch')

  env.faults.removeFails = (uri) => uri === replayRoot + 'intents'
  assert.equal((await app.runLocalClear('clear')).kind, 'failed')
  assert.ok(env.files.has(marker))
  const reopened = nativeEnv(env)
  assert.equal((await open(reopened)).localClearState().phase, 'ready')
  const store = reopened.native.previousWorkStorage
  assert.deepEqual(await store.loadPreviousWorkSessions(), [])
  assert.deepEqual((await reopened.library.readRecentlyDeleted()).items, [])
  assert.equal((await store.queuePreviousWorkWrite(store.listRecentlyDeletedIdsInQueue)).size, 0)
  assert.equal(await reopened.library.restoreDeletedDrawing(kept.key), 'missing')
  assert.deepEqual([...reopened.files], [], 'the marker, live archive and all recovery files are gone')
})

await test('closing a cached preview releases its image without starting storage work during Clear all', async () => {
  const env = nativeEnv({ files: new Map(), kv: new Map(), imageCleanup: true })
  const app = await open(env)
  const photo = `${docs}${drawingImageFolders[0]}/preview.jpg`
  env.files.set(photo, 'photo bytes')
  const release = env.drawingImageFiles.keepDrawingImages([photo])
  env.faults.removeFails = (uri) => photo.startsWith(uri)
  await app.runLocalClear('clear')
  assert.equal(app.localClearState().phase, 'held')
  await release()
  await env.drawingImageFiles.cleanupOrphanedDrawingImages()
  assert.ok(env.files.has(photo))
  env.faults.removeFails = undefined
  await app.runLocalClear('retry')
  assert.equal(app.localClearState().phase, 'ready')
  assert.equal(env.files.has(photo), false)
})

await test('Clear all removes a real staged handoff after process death with the share sheet open', async () => {
  const env = nativeEnv()
  await open(env)
  await env.native.previousWorkStorage.savePreviousWorkSession(drawing, () => true)
  const entered = deferred()
  const dismiss = deferred()
  env.faults.shareFile = async () => { entered.resolve(); await dismiss.promise; return true }
  const sharing = env.backupModule('').shareDrawingBackup(size)
  await entered.promise
  const outgoing = [...env.files.keys()].find((path) => /\/drawing-backup-[^/]+\/TraceBuddy-drawings-/.test(path))
  assert.ok(outgoing)
  const rebooted = nativeEnv(env)
  const app = await open(rebooted)
  assert.ok(rebooted.files.has(outgoing), 'ordinary startup preserves recent recipient access')
  // A lying delete cannot produce a successful clear.
  rebooted.faults.removeIgnored = (uri) => outgoing.startsWith(uri + '/')
  await app.runLocalClear('clear')
  assert.equal(app.localClearState().phase, 'held')
  assert.ok(rebooted.files.has(marker) && rebooted.files.has(outgoing))
  rebooted.faults.removeIgnored = undefined
  await app.runLocalClear('retry')
  assert.equal(app.localClearState().phase, 'ready')
  assert.equal(rebooted.files.has(outgoing), false)
  assert.equal(rebooted.files.has(marker), false)
  dismiss.resolve()
  await sharing
})

await test('startup ages out Android chooser sources but Clear all also verifies young PDFs and picker photos', async () => {
  const cache = 'file:///sandbox/Caches/'
  const env = nativeEnv()
  const expired = ['drawing-backup-old/backup.json', 'Print/old.pdf']
  const recent = ['drawing-backup-young/backup.json', 'Print/active.pdf']
  const local = ['ImagePicker/picked.jpg', 'Camera/snap.jpg', 'TraceBuddyCamera/native-snap.jpg', 'DocumentPicker/import.json', 'ReactNative-snapshot-image123.jpg']
  for (const name of [...expired, ...recent, ...local, 'unrelated/sibling']) env.files.set(cache + name, 'fixture')
  const now = Date.now() / 1000
  env.faults.cacheModifiedAt = (uri) => now - (expired.some((file) => (cache + file).startsWith(uri)) ? 3601 : 3590)
  const app = await open(env)
  assert.deepEqual([...env.files.keys()], [...recent, ...local, 'unrelated/sibling'].map((name) => cache + name))
  for (const sticky of ['Print', 'ImagePicker']) {
    env.faults.removeIgnored = (uri) => uri === cache + sticky
    await app.runLocalClear('clear')
    assert.equal(app.localClearState().phase, 'held', sticky)
    assert.ok(env.files.has(marker), sticky)
  }
  env.faults.removeIgnored = undefined
  await app.runLocalClear('retry')
  assert.deepEqual([...env.files.keys()], [cache + 'unrelated/sibling'])
})

await test('Clear all retries Expo Image once and reopens with a warning if a cache still cannot be verified', async () => {
  for (const [platform, cacheFile] of [
    ['ios', 'com.hackemist.SDImageCache/default/photo.jpg'],
    ['android', 'image_manager_disk_cache/photo.0'],
  ] as const) {
    for (const fault of ['disk API', 'memory API', 'readback', 'transient readback'] as const) {
      const label = `${platform}: ${fault}`
      const env = nativeEnv({ kv: new Map(), files: new Map(), platform })
      const photo = env.fileSystem.cacheDirectory + cacheFile
      const drawingPhoto = `${docs}${practiceSource.practiceImageFolder}/saved.jpg`
      const sibling = env.fileSystem.cacheDirectory + 'com.hackemist.SDImageCache/other-library/preview.jpg'
      const { app, alerts, render, startup } = mountClearLayout(env)
      await startup
      await env.native.previousWorkStorage.savePreviousWorkSession(drawing, () => true)
      env.files.set(drawingPhoto, 'saved photo')
      if (platform === 'ios') env.files.set(sibling, 'other library preview')
      if (fault.endsWith('readback')) env.files.set(photo, 'cached child photo')
      env.faults.imageDiskClear = fault === 'disk API' ? 'fails' : fault.endsWith('readback') ? 'leaves-files' : undefined
      env.faults.imageMemoryClearFails = fault === 'memory API'
      const diskDirectory = photo.slice(0, photo.lastIndexOf('/') + 1)
      env.faults.readGate = (uri) => {
        if (uri === diskDirectory && fault === 'transient readback') env.faults.imageDiskClear = undefined
        return undefined
      }
      const cachesLeft = fault !== 'transient readback'
      assert.deepEqual(await app.runLocalClear('clear'), { kind: 'complete', repairLeft: false, cachesLeft }, label)
      render()
      assert.deepEqual(alerts, [{ title: 'Local work cleared', detail: cachesLeft ? legacyClear.photoCacheLeftMessage : 'Pick a picture to start again.' }], label)
      assert.equal(app.localClearState().phase, 'ready', label)
      assert.deepEqual(env.cacheCalls, ['native-temporary', 'image-disk', 'image-memory', 'image-disk', 'image-memory'], label)
      assert.equal(env.files.has(marker), false, label)
      assert.equal(env.files.has(drawingPhoto), false, label)
      assert.equal(env.files.has(photo), fault === 'readback', label)
      assert.equal(env.files.has(sibling), platform === 'ios', label)
      assert.deepEqual(await env.native.previousWorkStorage.loadPreviousWorkSessions(), [], label)
    }
  }
})

await test('Android back-out during Clear all waits for an active Activity so disk cache and warning are never lost', async () => {
  const cacheFile = 'image_manager_disk_cache/photo.0'
  // 1. Back-out before Expo Image clear, then warm resume (same JS process returns to foreground).
  for (const persistentFault of [false, true]) {
    const label = `warm resume (persistentFault=${persistentFault})`
    const env = nativeEnv({ kv: new Map(), files: new Map(), platform: 'android' })
    const photo = env.fileSystem.cacheDirectory + cacheFile
    const drawingPhoto = `${docs}${practiceSource.practiceImageFolder}/saved.jpg`
    const { app, alerts, render, startup } = mountClearLayout(env)
    await startup
    await env.native.previousWorkStorage.savePreviousWorkSession(drawing, () => true)
    env.files.set(drawingPhoto, 'saved photo')
    env.files.set(photo, 'cached child photo')
    if (persistentFault) env.faults.imageDiskClear = 'fails'
    // Grown-up backs out on Android while Clear all is removing stored images.
    env.faults.beforeMutation = (step) => {
      if (step === `delete ${docs}${practiceSource.practiceImageFolder}/`) env.setAppState('background')
    }

    let settled = false
    const clearing = app.runLocalClear('clear').then((result) => { settled = true; return result })
    for (let i = 0; i < 30; i += 1) await tick()
    assert.equal(settled, false, `${label}: clear waits while Android has no active Activity`)
    assert.equal(app.localClearState().phase, 'clearing', `${label}: remains clearing while backgrounded`)
    assert.equal(env.files.has(marker), true, `${label}: durable marker stays on disk while waiting`)
    assert.equal(env.files.has(drawingPhoto), false, `${label}: user Documents photo is already deleted`)
    assert.equal(env.files.has(recordRoot + drawingRecordFileName(drawing.sessionId)), false, `${label}: drawing is already deleted`)
    assert.deepEqual(alerts, [], `${label}: no alert is dropped while backgrounded`)

    // User reopens the app: Activity is active again.
    env.setAppState('active')
    const result = await clearing
    render()
    assert.deepEqual(result, { kind: 'complete', repairLeft: false, cachesLeft: persistentFault }, label)
    assert.equal(env.files.has(marker), false, label)
    assert.equal(env.files.has(photo), persistentFault, `${label}: disk cache clears once active unless genuinely failing`)
    assert.deepEqual(alerts, [{
      title: 'Local work cleared',
      detail: persistentFault ? legacyClear.photoCacheLeftMessage : 'Pick a picture to start again.',
    }], label)
  }

  // 2. Back-out mid-attempt 1 on Android waits for active before retrying, then shows the warning while active if failing.
  {
    const env = nativeEnv({ kv: new Map(), files: new Map(), platform: 'android' })
    const photo = env.fileSystem.cacheDirectory + cacheFile
    const { app, alerts, render, startup } = mountClearLayout(env)
    await startup
    env.files.set(photo, 'cached child photo')
    let calls = 0
    env.faults.onImageDiskClear = () => {
      calls += 1
      if (calls === 1) env.setAppState('background')
    }
    let settled = false
    const clearing = app.runLocalClear('clear').then((result) => { settled = true; return result })
    for (let i = 0; i < 30; i += 1) await tick()
    assert.equal(settled, false, 'back-out during attempt 1 pauses before retiring clear')
    assert.equal(calls, 1, 'does not burn active retries while backgrounded')
    assert.equal(env.files.has(marker), true)
    assert.deepEqual(alerts, [])
    env.setAppState('active')
    const result = await clearing
    render()
    assert.deepEqual(result, { kind: 'complete', repairLeft: false, cachesLeft: false })
    assert.equal(env.files.has(photo), false, 'retry after Activity returns actually clears the disk cache')
    assert.deepEqual(alerts, [{ title: 'Local work cleared', detail: 'Pick a picture to start again.' }])
  }

  // 2b. Backing out during BOTH clearImageCache attempts does not burn the 2-active-failure limit.
  {
    const env = nativeEnv({ kv: new Map(), files: new Map(), platform: 'android' })
    const photo = env.fileSystem.cacheDirectory + cacheFile
    const { app, alerts, render, startup } = mountClearLayout(env)
    await startup
    env.files.set(photo, 'cached child photo')
    let calls = 0
    env.faults.onImageDiskClear = () => {
      calls += 1
      if (calls <= 2) env.setAppState('background')
    }
    let settled = false
    const clearing = app.runLocalClear('clear').then((result) => { settled = true; return result })
    for (let i = 0; i < 30; i += 1) await tick()
    assert.equal(settled, false, 'pauses after first backgrounded attempt')
    assert.equal(calls, 1)
    env.setAppState('active')
    for (let i = 0; i < 30; i += 1) await tick()
    assert.equal(settled, false, 'pauses again after second backgrounded attempt without hitting active failure cap')
    assert.equal(calls, 2)
    assert.equal(env.files.has(marker), true)
    assert.deepEqual(alerts, [])
    env.setAppState('active')
    const result = await clearing
    render()
    assert.equal(calls, 3, 'third attempt runs once active')
    assert.deepEqual(result, { kind: 'complete', repairLeft: false, cachesLeft: false })
    assert.equal(env.files.has(photo), false, 'cache clears cleanly with no leftover warning')
    assert.deepEqual(alerts, [{ title: 'Local work cleared', detail: 'Pick a picture to start again.' }])
  }

  // 3. Process killed while paused in background: next cold launch finishes the durable marker while active.
  for (const persistentFault of [false, true]) {
    const label = `cold restart after Android back-out (persistentFault=${persistentFault})`
    const env = nativeEnv({ kv: new Map(), files: new Map(), platform: 'android' })
    const photo = env.fileSystem.cacheDirectory + cacheFile
    const app = await open(env)
    await env.native.previousWorkStorage.savePreviousWorkSession(drawing, () => true)
    env.files.set(photo, 'cached child photo')
    env.setAppState('background')
    void app.runLocalClear('clear')
    for (let i = 0; i < 30; i += 1) await tick()
    assert.equal(env.files.has(marker), true, `${label}: marker still durable when OS kills background process`)

    // Snapshot disk state to a fresh cold-launched Android process (AppState active).
    const cold = nativeEnv({ kv: new Map(env.kv), files: new Map(env.files), platform: 'android' })
    if (persistentFault) cold.faults.imageDiskClear = 'fails'
    const { app: coldApp, alerts, render, startup } = mountClearLayout(cold)
    await startup
    render()
    assert.equal(coldApp.localClearState().phase, 'ready', label)
    assert.equal(cold.files.has(marker), false, label)
    assert.equal(cold.files.has(photo), persistentFault, label)
    assert.deepEqual(alerts, persistentFault
      ? [{ title: 'Local work cleared', detail: legacyClear.photoCacheLeftMessage }]
      : [], label)

    // Subsequent launch stays silent.
    const next = nativeEnv({ kv: new Map(cold.kv), files: new Map(cold.files), platform: 'android' })
    const { alerts: nextAlerts, render: renderNext, startup: nextStartup } = mountClearLayout(next)
    await nextStartup
    renderNext()
    assert.deepEqual(nextAlerts, [], `${label}: subsequent launch stays silent`)
  }
})

await test('a Documents image delete fault still scrubs the Expo Image cache and holds Clear all for retry', async () => {
  const env = nativeEnv({ kv: new Map(), files: new Map(), platform: 'ios' })
  const drawingPhoto = `${docs}${practiceSource.practiceImageFolder}/saved.jpg`
  const cachedPreview = env.fileSystem.cacheDirectory + 'com.hackemist.SDImageCache/default/photo.jpg'
  const app = await open(env)
  await env.native.previousWorkStorage.savePreviousWorkSession(drawing, () => true)
  env.files.set(drawingPhoto, 'saved photo')
  env.files.set(cachedPreview, 'cached preview')
  env.faults.removeFails = (uri) => uri.startsWith(`${docs}${practiceSource.practiceImageFolder}`)

  assert.deepEqual(await app.runLocalClear('clear'), { kind: 'failed' })
  assert.equal(app.localClearState().phase, 'held', 'Clear all stays held when Documents photo delete throws')
  assert.equal(env.files.has(marker), true, 'durable marker remains for retry')
  assert.equal(env.files.has(drawingPhoto), true, 'Documents photo is still present due to fault')
  assert.ok(env.cacheCalls.includes('image-disk'), 'Image.clearDiskCache still ran despite Documents delete failure')
  assert.equal(env.files.has(cachedPreview), false, 'Expo Image preview cache was still scrubbed')

  env.faults.removeFails = undefined
  assert.deepEqual(await app.runLocalClear('retry'), { kind: 'complete', repairLeft: false, cachesLeft: false })
  assert.equal(app.localClearState().phase, 'ready')
  assert.equal(env.files.has(marker), false)
  assert.equal(env.files.has(drawingPhoto), false)
})

await test('combined repair and cache warnings end on Pick a picture to start again.', async () => {
  const combined = legacyClear.clearLeftoverMessage({ repairLeft: true, cachesLeft: true })
  assert.ok(combined, 'combined warning is non-empty')
  assert.ok(combined.includes('erase some repair files'), 'includes repair file warning')
  assert.ok(combined.includes(legacyClear.photoCacheLeftMessage), 'includes photo cache warning')
  assert.ok(combined.endsWith('Pick a picture to start again.'), 'ends with Pick a picture to start again.')
  assert.equal(combined.split('Pick a picture to start again.').length - 1, 1, 'next step appears once at the end')
  assert.ok(
    combined.indexOf(legacyClear.photoCacheLeftMessage) < combined.indexOf('Pick a picture to start again.'),
    'photo cache warning comes before Pick a picture to start again.',
  )

  const env = await seeded()
  const { app, alerts, render, startup } = mountClearLayout(env)
  await startup
  env.faults.removeFails = stuckRepair
  env.faults.imageDiskClear = 'fails'
  assert.deepEqual(await app.runLocalClear('clear'), { kind: 'complete', repairLeft: true, cachesLeft: true })
  render()
  assert.deepEqual(alerts, [{ title: 'Local work cleared', detail: combined }])
})

await test('Clear all calls native temporary cleanup once per attempt and holds on rejection', async () => {
  const env = nativeEnv()
  const app = await open(env)
  const calls = () => env.cacheCalls.filter((call) => call === 'native-temporary')
  assert.deepEqual(calls(), [], 'ordinary startup has no clear to complete')
  env.faults.nativeTemporaryClearFails = true
  assert.equal((await app.runLocalClear('clear')).kind, 'failed')
  assert.equal(app.localClearState().phase, 'held')
  assert.ok(env.files.has(marker))
  assert.equal(calls().length, 1)
  env.faults.nativeTemporaryClearFails = false
  assert.equal((await app.runLocalClear('retry')).kind, 'complete')
  assert.equal(calls().length, 2)
  assert.equal(env.files.has(marker), false)
})

await test('a slow committed restore keeps its receipt when Clear all cannot publish the marker', async () => {
  for (const failToStart of [true, false]) {
    const env = nativeEnv()
    const app = await open(env)
    const backup = env.backupModule(await backupJson({ drawings: [drawing] }))
    const picked = await backup.pickDrawingBackup(admission.currentLocalWork())
    assert.ok(picked)
    const { restoreTransfer } = loadHookModule<typeof import('../mobile/src/features/transfers/backupTransfer')>(
      'mobile/src/features/transfers/backupTransfer.ts', stubbedModules({
        '../../data/drawingBackup': backup,
        '../../data/drawingRestoreText': drawingRestoreText,
      }))
    let unsubscribe = () => {}
    const { drawingBackupApproval: approval } = loadHookModule<typeof import('../mobile/src/features/transfers/useNativeTransfer')>(
      'mobile/src/features/transfers/useNativeTransfer.tsx', stubbedModules({
        'react-native': { AppState: { currentState: 'active' }, Platform: { OS: 'ios' } },
        '../../../../shared/transferApproval': { TransferApproval },
        '../../data/localClearAdmission': {
          ...admission,
          onLocalClear: (...args: Parameters<typeof admission.onLocalClear>) => {
            unsubscribe = admission.onLocalClear(...args)
            return unsubscribe
          },
        },
        '../../data/localSettings': localSettings,
        '../../data/nativeStorage': env.native,
        '../../data/storageKeys': storageKeys,
      }))
    const copying = deferred()
    const resume = deferred()
    env.faults.writeGate = (uri) => {
      if (!uri.startsWith(recordRoot)) return
      copying.resolve()
      return resume.promise
    }
    approval.setScope('drawing backups')
    assert.equal(approval.start(restoreTransfer(picked), 'drawing backups'), true)
    const challenge = approval.snapshot()
    assert.equal(challenge.step, 'challenge')
    await approval.answer(challenge.id, challenge.question.answer)
    const decision = approval.snapshot()
    assert.equal(decision.step, 'decide')
    const restore = approval.confirm(decision.id, decision.decision.item)
    try {
      await withinTurns(copying.promise, 'restore started writing')
      assert.equal(approval.isRestoring(), true)
      if (failToStart) env.faults.writeFails = (uri) => uri === replayRoot + 'clear.pending'
      const clear = app.runLocalClear('clear')
      assert.equal(env.files.has(marker), false)
      resume.resolve()
      await Promise.all([restore, clear])
      assert.equal(app.localClearState().result, failToStart ? 'not-started' : 'cleared')
      const shown = approval.snapshot()
      assert.equal(shown.step, failToStart ? 'notice' : 'idle')
      if (shown.step === 'notice') assert.deepEqual({ title: shown.title, detail: shown.detail }, { title: 'Restore complete', detail: 'Added 1 drawing.' })
      for (let i = 0; i < 10; i += 1) await tick()
      assert.equal(env.kv.has(pendingRestoreReceiptKey), failToStart,
        failToStart ? 'failed Clear all preserves the persisted restore receipt' : 'Clear all erases the persisted restore receipt')
      assert.equal((await env.native.previousWorkStorage.loadPreviousWorkSessions()).length, failToStart ? 1 : 0)
    } finally {
      resume.resolve()
      await restore
      unsubscribe()
    }
  }
})

await test('storage admission refuses a new queue turn before the busy clear has even written its marker', async () => {
  const env = nativeEnv()
  const app = await open(env)
  const store = env.native.previousWorkStorage
  const endAcceptedWork = deferred()
  const beforeClear = admission.currentLocalWork()
  const accepted = store.queuePreviousWorkWrite(() => endAcceptedWork.promise)
  const running = app.runLocalClear('clear')
  assert.equal(env.files.has(marker), false)
  let ran = false
  const wasRefused = store.queuePreviousWorkWrite(async () => { ran = true }).then(() => false, () => true)
  const whileClosed = admission.currentLocalWork()
  const waitOneTurn = await Promise.race([wasRefused, tick().then(() => false)])
  assert.equal(await app.runLocalClear('legacy').then((value) => value?.kind), 'busy')
  endAcceptedWork.resolve()
  await Promise.all([accepted, running])
  assert.equal(waitOneTurn, true, 'reject immediately, instead of queueing behind the clear')
  assert.equal(ran, false)
  assert.equal(beforeClear(), false, 'an old operation stays canceled after admission reopens')
  assert.equal(whileClosed(), false, 'work attempted while closed cannot become current')
  assert.equal(await store.queuePreviousWorkWrite(async () => true), true)
})

await test('the legacy clear keeps its preview cache on busy and forwards the repair warning on completion', async () => {
  const env = nativeEnv()
  const app = await open(env)
  const cleared: string[] = []
  const { deleteAllPreviousWorkSessions } = moduleFunctions(['deleteAllPreviousWorkSessions'], {
    runLocalClear: (action: 'legacy') => app.runLocalClear(action),
    practicePreviewCache: { clear: () => cleared.push('preview') },
    activeStoredImageUris: { clear: () => cleared.push('images') },
    clearRemovedNothing: legacyClear.clearRemovedNothing,
  }) as { deleteAllPreviousWorkSessions: () => Promise<{ kind: string; repairLeft?: boolean }> }
  env.files.set(repair, 'stuck file')
  env.faults.removeFails = stuckRepair
  const pending = deleteAllPreviousWorkSessions()
  assert.equal((await deleteAllPreviousWorkSessions()).kind, 'busy')
  assert.deepEqual(cleared, [])
  const result = await pending
  assert.equal(result.kind, 'complete')
  assert.equal(result.repairLeft, true)
  assert.deepEqual(cleared, ['preview', 'images'])
  assert.equal(app.localClearState().result, undefined, 'legacy shows the warning itself once')
})

await test('background cancellation returns focus once after the app becomes active', () => {
  const runtime = createHookRuntime()
  const frames = new Map<number, () => void>()
  const listeners = new Set<(state: string) => void>()
  const focused: number[] = []
  let frame = 0
  const appState = {
    currentState: 'active',
    addEventListener: (_: string, run: (state: string) => void) => {
      listeners.add(run)
      return { remove: () => listeners.delete(run) }
    },
  }
  const { useClearConfirmation } = loadHookModule<typeof import('../mobile/src/features/home/useClearConfirmation')>('mobile/src/features/home/useClearConfirmation.ts', {
    react: runtime.React,
    'react-native': { AppState: appState, findNodeHandle: (tag: number) => tag, AccessibilityInfo: { setAccessibilityFocus: (tag: number) => focused.push(tag) } },
  }, {
    requestAnimationFrame: (run: () => void) => { const id = ++frame; frames.set(id, run); return id },
    cancelAnimationFrame: (id: number) => frames.delete(id),
  })
  const render = () => runtime.render(useClearConfirmation, () => assert.fail('Background cannot confirm'))
  const change = (state: string) => {
    appState.currentState = state
    for (const run of [...listeners]) run(state)
  }
  const flush = () => { for (const [id, run] of frames) { frames.delete(id); run() } }
  const initial = render()
  initial.open()
  const dialog = render().dialog!
  dialog.advance()
  assert.ok(render().dialog)
  change('background')
  const cancelled = render()
  assert.equal(cancelled.dialog, null)
  Object.assign(cancelled.opener, { current: 21 })
  flush()
  assert.deepEqual(focused, [])
  change('active')
  flush()
  change('active')
  flush()
  assert.deepEqual(focused, [21])
  runtime.unmount()
})

function legacyPicker(env: Env) {
  const source = env.fileSystem.cacheDirectory + 'ImagePicker/picked.jpg'
  const directory = `${docs}${practiceSource.practiceImageFolder}/`
  const destination = directory + 'legacy-pick.jpg'
  const activeStoredImageUris = new Set<string>()
  const { discardPickedPhoto } = loadHookModule<typeof import('../mobile/src/data/drawingPhotos')>('mobile/src/data/drawingPhotos.ts', {
    'expo-file-system/legacy': env.fileSystem,
    'expo-image-picker': {},
    'react-native': {},
    '../../practiceModel': { photoAccessAllowed },
    './drawingImageFiles': env.drawingImageFiles,
    './localClearAdmission': admission,
    './nativeStorage': env.native,
    './photoSanitizer': {},
    './practiceSource': practiceSource,
  })
  const { persistUploadedImage } = moduleFunctions(['persistUploadedImage'], {
    FileSystem: env.fileSystem,
    queuePreviousWorkWrite: env.native.previousWorkStorage.queuePreviousWorkWrite,
    uploadedWorkDirectory: directory,
    activeStoredImageUris,
    createPracticeSessionId: () => 'legacy-pick',
    discardPickedPhoto,
    sanitizeImportedPhotoToFile: async (from: string, dir: string, base: string) => {
      const to = `${dir}${base}.jpg`
      await env.fileSystem.copyAsync({ from, to })
      return { uri: to, ext: 'jpg' as const }
    },
  }) as { persistUploadedImage: (uri: string, name: string, isCurrent: () => boolean) => Promise<string | null> }
  env.files.set(source, 'picker photo')
  return { source, directory, destination, persistUploadedImage, activeStoredImageUris }
}

await test('1.x persistUploadedImage discards the picker copy after both success and copy failure', async () => {
  for (const fail of [false, true]) {
    const env = nativeEnv()
    await open(env)
    const { source, destination, persistUploadedImage, activeStoredImageUris } = legacyPicker(env)
    env.faults.copyFails = (uri) => fail && uri === destination
    assert.equal(await persistUploadedImage(source, 'picked.jpg', admission.currentLocalWork()), fail ? null : destination)
    assert.equal(env.files.has(source), false, 'the original picker cache file was discarded')
    assert.equal(env.files.has(destination), !fail)
    assert.equal(activeStoredImageUris.has(destination), !fail)
  }
})

await test('1.x persistUploadedImage checks the clear again inside its queue turn before copying', async () => {
  const env = nativeEnv()
  const app = await open(env)
  const { source, directory, destination, persistUploadedImage } = legacyPicker(env)
  const makingDirectory = deferred()
  const finishMkdir = deferred()
  let copies = 0
  env.faults.makeDirectoryGate = (uri) => {
    if (uri !== directory) return
    makingDirectory.resolve()
    return finishMkdir.promise
  }
  env.faults.writeGate = (uri) => { if (uri === destination) copies += 1; return undefined }
  const pick = persistUploadedImage(source, 'picked.jpg', admission.currentLocalWork())
  await withinTurns(makingDirectory.promise, 'legacy upload mkdir')
  const clear = app.runLocalClear('clear')
  finishMkdir.resolve()
  const [uri, result] = await Promise.all([pick, clear])
  assert.equal(result.kind, 'complete')
  assert.equal(uri, null)
  assert.equal(copies, 0)
  assert.equal(env.files.has(source), false)
  assert.equal(env.files.has(destination), false)
})

await test('1.x Clear all mid-copy removes picker and stored copies without publishing a photo or sticker', async () => {
  for (const name of ['pickLocalImage', 'addImageSticker'] as const) {
    const env = nativeEnv()
    const app = await open(env)
    const { source, destination, persistUploadedImage } = legacyPicker(env)
    const copying = deferred()
    const finishCopy = deferred()
    env.faults.writeGate = (uri) => {
      if (uri !== destination) return
      copying.resolve()
      return finishCopy.promise
    }
    const published: unknown[] = []
    const released: string[] = []
    const alerts: string[] = []
    const pick = callback(name, {
      currentLocalWork: admission.currentLocalWork,
      photoAccessAllowed,
      ImagePicker: {
        requestMediaLibraryPermissionsAsync: async () => ({ granted: true }),
        launchImageLibraryAsync: async () => ({
          canceled: false, assets: [{ uri: source, width: 100, height: 100, fileName: 'picked.jpg' }],
        }),
      },
      persistUploadedImage,
      cleanupStoredImageUrisIfUnusedBestEffort: (uris: string[]) => { released.push(...uris) },
      setUploadedImage: (photo: unknown) => published.push(photo),
      addSticker: (sticker: unknown) => published.push(sticker),
      createPracticeSessionId: () => 'sticker',
      clamp: (value: number) => value,
      uploadedImage: null,
      latestPracticeSessionRef: { current: null },
      traceSurface: 'screen',
      setActivePracticeSession: () => undefined,
      setMode: () => undefined,
      setControlsOpen: () => undefined,
      resetOverlay: () => undefined,
      setIsPickingImage: () => undefined,
      Alert: { alert: (title: string) => alerts.push(title) },
    }) as () => Promise<void>
    const picking = pick()
    await withinTurns(copying.promise, `${name} entered copy`)
    const clear = app.runLocalClear('clear')
    finishCopy.resolve()
    const [, result] = await Promise.all([picking, clear])
    assert.equal(result.kind, 'complete', name)
    assert.deepEqual(published, [], name)
    assert.deepEqual(alerts, [], name)
    assert.deepEqual(released, [destination], name)
    assert.equal(env.files.has(source), false, name)
    assert.equal(env.files.has(destination), false, name)
  }
})

await test('Clear all revokes waiting 1.x and 2.0 view-shot captures before captureRef runs', async () => {
  for (const experience of ['1.x', '2.0']) {
    const env = nativeEnv()
    const app = await open(env)
    const store = env.native.previousWorkStorage
    const releaseQueue = deferred()
    const queued = deferred()
    const captured = deferred()
    const requestAnimationFrame = (run: () => void) => setImmediate(run)
    let captures = 0
    let handoffs = 0
    const captureRef = async () => {
      captures += 1
      captured.resolve()
      return 'file:///sandbox/Caches/ReactNative-snapshot-image.png'
    }
    const queuePreviousWorkWrite: typeof store.queuePreviousWorkWrite = (run) => {
      const pending = store.queuePreviousWorkWrite(run)
      queued.resolve()
      return pending
    }
    const releaseCapture = () => undefined
    const runtime = createHookRuntime()
    const item = exportRevision.drawingPhotoItem(drawing)!
    let stage!: PhotoStage
    if (experience === '1.x') {
      const setState = () => undefined
      stage = callback('stagePracticeImage', {
        ...captureUtils, documentCapture, requestAnimationFrame, captureRef, releaseCapture, queuePreviousWorkWrite,
        imageExportRef: { current: { token: 0, readiness: null } },
        leaveInProgressRef: { current: false },
        selectedStickerIdRef: { current: null }, exportDocumentRef: { current: {} },
        uploadedImage: null, guideOnTop: false, stickers: [],
        setExportReadiness: setState, setIsSavingImage: setState, setSelectedStickerId: setState,
        Platform: { OS: 'ios' },
      }) as PhotoStage
    } else {
      const refs: { current: unknown }[] = []
      const { usePhotoExport } = loadHookModule<typeof import('../mobile/src/features/draw/usePhotoExport')>('mobile/src/features/draw/usePhotoExport.tsx', {
        react: { ...runtime.React, useRef: (value: unknown) => { const ref = runtime.React.useRef(value); refs.push(ref); return ref } },
        'react/jsx-runtime': { jsx: () => null, jsxs: () => null },
        'react-native': { StyleSheet: { create: (value: unknown) => value }, PixelRatio: { get: () => 2 }, Platform: { OS: 'ios' } },
        'react-native-view-shot': { captureRef, releaseCapture },
        '../../../captureUtils': captureUtils,
        '../../../nativeSafetyModel': { documentCapture },
        '../../data/catalog': { lineForSource: () => ({}) },
        '../../data/drawingPhotos': {},
        '../../data/nativeStorage': { previousWorkStorage: { queuePreviousWorkWrite } },
        '../../data/paperCopyIdentity': paperCopyIdentity,
        '../../data/photoSanitizer': { stageCleanPhotoForExport: async (uri: string) => ({ uri, release: async () => undefined }) },
        '../../data/practiceSource': practiceSource,
        '../../data/usePictureLine': { readPictureLine: async () => ({ status: 'ready', xml: '<svg/>' }) },
        '../photos/exportRevision': exportRevision,
        '../photos/usePhotoSave': { usePhotoSave: (input: { stage: PhotoStage }) => { stage = input.stage; return { sheet: null } } },
        './ApprovalPreview': {},
        './DrawingDocument': {},
        './createInkExport': { createInkExport: () => undefined },
      }, { requestAnimationFrame })
      runtime.render(usePhotoExport, drawing)
      refs[0].current = {} // The capture node is mounted by the renderer.
    }

    const blocked = store.queuePreviousWorkWrite(() => releaseQueue.promise)
    const staging = stage({
      item, isCurrent: admission.currentLocalWork(), onEnd: () => undefined,
      handOff: async () => { handoffs += 1 },
    }).then(() => 'returned', (error: Error) => error.message)
    try {
      const first = await withinTurns(Promise.race([
        queued.promise.then(() => 'queued'), captured.promise.then(() => 'captured'), staging,
      ]), `${experience} reached capture`)
      assert.equal(first, 'queued', experience)
      assert.equal(captures, 0, experience)
      const clear = app.runLocalClear('clear')
      releaseQueue.resolve()
      const [outcome, result] = await Promise.all([staging, clear])
      assert.equal(captures, 0, experience)
      assert.equal(handoffs, 0, experience)
      assert.equal(outcome, 'Capture cancelled', experience)
      assert.equal(result.kind, 'complete', experience)
    } finally {
      releaseQueue.resolve()
      await blocked
      await staging
      runtime.unmount()
    }
  }
})

function stuckRepair(uri: string) {
  return uri === `${replayRoot}repair` || uri === repair || uri.startsWith(`${replayRoot}discarded-repair`)
}

await test('startup warns once after finishing a pending clear, and stays silent on subsequent launches', async () => {
  const env = await seeded()
  const interrupted = await open(env)
  env.faults.removeFails = (uri) => stuckRepair(uri) || uri.startsWith(recordRoot)
  assert.equal((await interrupted.runLocalClear('clear')).kind, 'failed')
  assert.ok(env.files.has(marker))

  for (const recovering of [true, false]) {
    const restarted = nativeEnv(env)
    restarted.faults.removeFails = stuckRepair
    const { app, alerts, render, startup } = mountClearLayout(restarted)
    await startup
    render()
    render()
    assert.equal(app.localClearState().phase, 'ready')
    assert.equal(app.localClearState().revision, 0)
    assert.equal(restarted.files.has(marker), false)
    assert.ok(restarted.files.has(`${replayRoot}discarded-repair/0/stuck.json`))
    assert.deepEqual(alerts, recovering ? [{ title: 'Local work cleared', detail: legacyClear.repairFilesLeftMessage }] : [])
  }
})

await test('stuck repair exits the live namespace and can never settle into a fresh library', async () => {
  for (const lostAcknowledgement of [false, true]) {
    const env = await seeded()
    const app = await open(env)
    env.faults.removeFails = stuckRepair
    if (lostAcknowledgement) env.faults.moveLost = (to) => to.includes('/discarded-repair/')
    await app.runLocalClear('clear')
    assert.deepEqual(app.localClearState().leftovers, { repairLeft: true, cachesLeft: false })
    assert.deepEqual([...env.files.keys()], [`${replayRoot}discarded-repair/0/stuck.json`])
    const restarted = nativeEnv(env)
    restarted.faults.removeFails = stuckRepair
    await open(restarted)
    const { previousWorkStorage: library } = restarted.native
    const deleted = await library.queuePreviousWorkWrite(library.listRecentlyDeletedInQueue)
    assert.deepEqual(deleted.items, [])
    assert.equal(await library.savePreviousWorkSession(drawing, () => true), true)
    assert.equal((await library.loadPreviousWorkSessions()).length, 1)
    assert.ok(await restarted.backupModule('').shareDrawingBackup(size))
    const repaired = nativeEnv(restarted)
    await open(repaired)
    assert.equal(repaired.files.has(`${replayRoot}discarded-repair/0/stuck.json`), false, 'normal startup retries physical cleanup')
    assert.equal((await repaired.native.previousWorkStorage.loadPreviousWorkSessions()).length, 1)
  }
})

await test('if quarantine itself fails, the verified marker stays and Retry finishes', async () => {
  const env = await seeded()
  const app = await open(env)
  env.faults.removeFails = stuckRepair
  env.faults.skipMove = (to) => to.includes('/discarded-repair/')
  await app.runLocalClear('clear')
  assert.equal(app.localClearState().phase, 'held')
  assert.ok(env.files.has(marker) && env.files.has(repair))
  env.faults.skipMove = undefined
  await app.runLocalClear('retry')
  assert.equal(app.localClearState().phase, 'ready')
  assert.deepEqual([...env.files.keys()], [`${replayRoot}discarded-repair/0/stuck.json`])
})

await test('an interruption on either side of the repair rename never republishes the repair file', async () => {
  const move = `move ${replayRoot}repair to ${replayRoot}discarded-repair/0`
  for (const afterRename of [false, true]) {
    const env = await seeded()
    const app = await open(env)
    env.faults.removeFails = stuckRepair
    let stopped = false
    let moved = false
    env.faults.beforeMutation = (step) => {
      if (moved || (!afterRename && step === move)) stopped = true
      if (stopped) throw new Error('Interrupted around repair rename')
      moved = step === move
    }
    await app.runLocalClear('clear')
    assert.equal(app.localClearState().phase, 'held')
    assert.ok(env.files.has(marker))
    assert.equal(env.files.has(repair), !afterRename)
    const fallback = nativeEnv(env)
    fallback.faults.removeFails = stuckRepair
    assert.equal((await open(fallback)).localClearState().phase, 'ready')
    assert.deepEqual([...fallback.files.keys()], [`${replayRoot}discarded-repair/0/stuck.json`])
  }
})

for (const stage of ['preparation', 'before file creation', 'native share pending'] as const) {
  await test(`Clear all cancels a backup during ${stage}, also when clearing cannot start`, async () => {
    for (const failToStart of [true, false]) {
      const env = nativeEnv()
      const app = await open(env)
      await env.native.previousWorkStorage.savePreviousWorkSession(drawing, () => true)
      const api = env.backupModule('')
      const entered = deferred()
      const resume = deferred()
      let fileWrites = 0
      let markerWriteAttempted = false
      const settingsReads: string[] = []
      let once = false
      env.faults.beforeMutation = (step) => {
        if (step.startsWith('write ') && step.includes('/drawing-backup-')) fileWrites += 1
        if (step === `write ${replayRoot}clear.pending`) markerWriteAttempted = true
      }
      env.faults.getObserved = (key) => {
        if (key === learningProgressKey || key === drawingPreferencesKey) settingsReads.push(key)
      }
      if (stage === 'preparation') env.faults.readGate = (path) => {
        if (once || !path.startsWith(recordRoot)) return
        once = true
        entered.resolve()
        return resume.promise
      }
      if (stage === 'before file creation') env.faults.makeDirectoryGate = (dir) => {
        if (!dir.includes('/drawing-backup-')) return
        entered.resolve()
        return resume.promise
      }
      if (stage === 'native share pending') env.faults.shareFile = async () => {
        entered.resolve()
        await resume.promise
        return true
      }
      if (failToStart) env.faults.writeFails = (path) => path === replayRoot + 'clear.pending'
      const pending = api.shareDrawingBackup(size).catch(() => null)
      await entered.promise
      const clearing = app.runLocalClear('clear')
      assert.equal(admission.localWorkAllowed(), false)
      if (stage === 'before file creation') {
        await tick()
        assert.equal(markerWriteAttempted, false, 'file creation must hold its library queue turn')
      }
      resume.resolve()
      assert.equal(await pending, null)
      await clearing
      assert.equal(app.localClearState().result, failToStart ? 'not-started' : 'cleared')
      assert.equal(fileWrites, stage === 'native share pending' ? 1 : 0)
      if (stage === 'preparation') assert.deepEqual(settingsReads, [], 'revoked preparation stops before reading backup settings')
      assert.deepEqual(env.shared, [])
      assert.equal([...env.files.keys()].some((path) => path.includes('/drawing-backup-')), false)
      assert.equal((await env.native.previousWorkStorage.loadPreviousWorkSessions()).length, failToStart ? 1 : 0)
      env.faults.shareFile = undefined
      assert.ok(await api.shareDrawingBackup(size), 'a fresh backup can start')
      assert.equal(env.shared.length, 1)
    }
  })
}

await test('a mounted Photos approval cannot hand off a late private capture after a failed clear', async () => {
  const env = nativeEnv()
  const app = await open(env)
  const entered = deferred()
  const resume = deferred()
  const native = new NativeDouble('ios')
  const { createPhotoSession } = loadHookModule<typeof import('../mobile/src/features/photos/photoSession')>('mobile/src/features/photos/photoSession.ts', {
    './focusReturn': focusReturn, './photoSaveFlow': photoSaveFlow, '../../data/localClearAdmission': admission,
  }, { queueMicrotask })
  const session = createPhotoSession({
    item: { itemId: 'drawing', revision: '1' },
    stage: async ({ handOff }) => { entered.resolve(); await resume.promise; await handOff('file') },
  }, () => undefined, {
    native: native.api,
    platform: 'ios',
    appState: () => 'active',
    tagOf: () => 1,
    setAccessibilityFocus: () => undefined,
    frame: (callback) => callback(),
  })
  session.setMounted(true)
  session.setFocused(true)
  const { flow } = session
  flow.start()
  await tick()
  const challenge = flow.current
  assert.equal(challenge.step, 'challenge')
  await flow.answer(challenge.question.id, challenge.question.answer)
  const decision = flow.current
  assert.equal(decision.step, 'decide')
  flow.previewReady(decision.flowId, '1')
  const pending = flow.decide(decision.flowId)
  await entered.promise
  env.faults.writeFails = () => true
  await app.runLocalClear('clear')
  assert.equal(app.localClearState().result, 'not-started')
  resume.resolve()
  await pending
  assert.equal(flow.current.step, 'idle')
  assert.deepEqual(native.saved, [])
  flow.start()
  await tick()
  assert.equal(flow.current.step, 'challenge', 'fresh Photos requests are admitted')
  session.setMounted(false)
})

await test('a delayed worksheet print or share checks again after rendering and before the OS call', async () => {
  for (const action of ['print', 'share'] as const) {
    const env = nativeEnv()
    const app = await open(env)
    const entered = deferred()
    const resume = deferred()
    const pdf = env.fileSystem.cacheDirectory + 'Print/worksheet.pdf'
    let handoffs = 0
    let cleaned = 0
    const transfer = loadHookModule<typeof import('../mobile/src/features/transfers/nativeWorksheetTransfer')>('mobile/src/features/transfers/nativeWorksheetTransfer.ts', {
      'expo-file-system/legacy': { deleteAsync: async (uri: string) => { cleaned += 1; await env.fileSystem.deleteAsync(uri) } },
      'expo-print': { printToFileAsync: async () => {
        entered.resolve()
        await resume.promise
        env.files.set(pdf, 'private worksheet')
        return { uri: pdf }
      } },
      'expo-sharing': { isAvailableAsync: async () => true },
      'react-native': { Platform: { OS: 'ios' } },
      '../../../../shared/transferApproval': { transferItem: () => ({ itemId: 'test', revision: '1' }) },
      '../../data/localClearAdmission': admission,
      '../../data/nativeStorage': env.native,
      '../../../modules/tracebuddy-actions/src/TraceBuddyActions': { nativeFileTransfers: {
        transferEpoch: () => 0,
        printFile: async () => { handoffs += 1; return true },
        shareFile: async () => { handoffs += 1; return true },
      } },
    })
    const approval = new TransferApproval(admission.localWorkAllowed)
    const stop = admission.onLocalClear(approval.clear)
    approval.setScope('fish')
    approval.start(transfer.nativeWorksheetTransfer(action, 'fish', 'Fish', '<html/>'), 'fish')
    const challenge = approval.snapshot()
    assert.equal(challenge.step, 'challenge')
    await approval.answer(challenge.id, challenge.question.answer)
    const decide = approval.snapshot()
    assert.equal(decide.step, 'decide')
    const pending = approval.confirm(decide.id, decide.decision.item)
    await entered.promise
    const clearing = app.runLocalClear('clear')
    await tick()
    assert.equal(app.localClearState().phase, 'clearing', 'clear waits for the already-started PDF render')
    assert.equal(env.files.has(marker), false, 'the late PDF is drained before publishing the marker')
    resume.resolve()
    await Promise.all([pending, clearing])
    stop()
    assert.equal(handoffs, 0)
    assert.equal(cleaned, 1)
    assert.equal(env.files.has(pdf), false)
    assert.equal(approval.snapshot().step, 'idle')
  }
})

await test('native file delivery checks the epoch at the system boundary and both experiences run startup recovery', () => {
  const ios = readFileSync('mobile/modules/tracebuddy-actions/ios/TraceBuddyActionsModule.swift', 'utf8')
  const android = readFileSync('mobile/modules/tracebuddy-actions/android/src/main/java/expo/modules/tracebuddyactions/TraceBuddyActionsModule.kt', 'utf8')
  const root = readFileSync('mobile/app/_layout.tsx', 'utf8')
  const hold = readFileSync('mobile/src/ui/HoldButton.tsx', 'utf8')
  assert.match(ios, /locked \{\s+guard self.appActive, epoch == self.transferGeneration else \{ return false \}\s+presenter.present/)
  assert.match(ios, /locked \{ \(\) -> Bool\? in\s+guard self.appActive, epoch == self.transferGeneration[^]+return controller.present/)
  assert.match(ios, /controller.delegate = self.printPresenter/)
  assert.match(ios, /private lazy var printPresenter = PrintPresenter \{[^]+?currentViewController\(\)/)
  assert.match(android, /gate.dispatchTransfer\(epoch\) \{\s+activity.startActivityForResult/)
  assert.match(android, /gate.dispatchTransfer\(epoch\) \{ manager.print/)
  assert.match(root, /runLocalClear\('retry'\)/)
  assert.match(root, /clear.phase === 'checking' \|\| clear.phase === 'held' \? <LocalClearRecovery/)
  assert.match(hold, /onLongPress=\{\(\) => \{[^]+?if \(parentGate\) askToConfirm\(\)/)
})

await test('the Swift cancel bridge advances the real epoch and the print delegate resolves the current presenter', { skip: process.platform !== 'darwin' }, () => {
  const swift = readFileSync('mobile/modules/tracebuddy-actions/ios/TraceBuddyActionsModule.swift', 'utf8')
  const cancel = swift.match(/ {4}Function\("cancelTransfers"\) \{\n([^]+?)\n {4}\}/)?.[1]
  const revoke = swift.match(/ {2}private func revokeAll\([^]+?\n {2}\}/)?.[0]
  const temporary = swift.match(/ {2}private static func clearTemporaryFiles\([^]+?\n {2}\}/)?.[0]
  const delegate = swift.match(/private final class PrintPresenter:[^]+?\n\}/)?.[0]
  assert.ok(cancel && revoke && temporary && delegate)
  const script = `
import Foundation
class UIViewController {}
class UIPrintInteractionController {}
protocol UIPrintInteractionControllerDelegate {}
${delegate}
final class Actions {
  struct Promise { func resolve(_ value: String) {} }
  enum Stage { case issued, awaitingAccess }
  final class Approval {
    var stage = Stage.issued
    var promptAway = false
    var promptReturned = false
    var access: Promise?
  }
  var approvals: [String: Approval] = [:]
  var transferGeneration = 0
  let lock = NSRecursiveLock()
  func locked<T>(_ body: () -> T) -> T { lock.lock(); defer { lock.unlock() }; return body() }
  func cancelTransfers() {
${cancel}
  }
${revoke}
${temporary}
  static func testCleanup() throws {
    let fm = FileManager.default
    let temp = fm.temporaryDirectory.appendingPathComponent("tracebuddy-clear-test-" + UUID().uuidString)
    try fm.createDirectory(at: temp, withIntermediateDirectories: false)
    defer { try? fm.removeItem(at: temp) }
    for name in ["TraceBuddyActions", "ReactNative", "unrelated"] {
      try fm.createDirectory(at: temp.appendingPathComponent(name), withIntermediateDirectories: false)
      try Data([42]).write(to: temp.appendingPathComponent(name).appendingPathComponent("fixture"))
    }
    try clearTemporaryFiles(in: temp)
    try clearTemporaryFiles(in: temp)
    let remaining = try fm.contentsOfDirectory(atPath: temp.path)
    precondition(remaining == ["unrelated"])
  }
}
let actions = Actions()
let queued = actions.transferGeneration
actions.approvals["photos"] = Actions.Approval()
actions.cancelTransfers()
precondition(actions.transferGeneration == queued + 1, "the JS cancel bridge must revoke a queued share or print")
precondition(actions.approvals.isEmpty)
actions.cancelTransfers()
precondition(actions.transferGeneration == queued + 2)
do {
  let first = UIViewController()
  let second = UIViewController()
  var top = first
  let delegate = PrintPresenter { top }
  top = second
  precondition(delegate.printInteractionControllerParentViewController(UIPrintInteractionController()) === second)
}
try Actions.testCleanup()
`
  const run = spawnSync('swift', ['-'], { input: script, encoding: 'utf8' })
  assert.equal(run.status, 0, run.error?.message ?? run.stderr)
})

await test('the picker discards a copy returned after Clear all and drops its source after a fresh import', async () => {
  const env = nativeEnv({ files: new Map(), kv: new Map(), imageCleanup: true })
  const app = await open(env)
  const entered = deferred()
  const resume = deferred()
  const path = env.fileSystem.cacheDirectory + 'ImagePicker/picked.jpg'
  let hold = true
  const { pickDrawingPhoto } = loadHookModule<typeof import('../mobile/src/data/drawingPhotos')>('mobile/src/data/drawingPhotos.ts', {
    'expo-file-system/legacy': env.fileSystem,
    'expo-image-picker': {
      requestMediaLibraryPermissionsAsync: async () => ({ granted: true, status: 'granted' }),
      launchImageLibraryAsync: async () => {
        entered.resolve()
        if (hold) await resume.promise
        env.files.set(path, 'the picker copy')
        return { canceled: false, assets: [{ uri: path, width: 30, height: 30 }] }
      },
    },
    'react-native': {},
    '../../practiceModel': { photoAccessAllowed },
    './drawingImageFiles': env.drawingImageFiles,
    './localClearAdmission': admission,
    './nativeStorage': env.native,
    './photoSanitizer': {
      sanitizeImportedPhotoToFile: async (from: string, dir: string, base: string, size?: { width?: number; height?: number }) => {
        const to = `${dir}${base}.jpg`
        await env.fileSystem.copyAsync({ from, to })
        return { uri: to, width: size?.width, height: size?.height, ext: 'jpg' as const }
      },
    },
    './practiceSource': practiceSource,
  })
  const old = pickDrawingPhoto()
  await entered.promise
  await app.runLocalClear('clear')
  resume.resolve()
  assert.equal(await old, null)
  assert.deepEqual([...env.files], [])
  hold = false
  const fresh = await pickDrawingPhoto()
  assert.ok(fresh && env.files.has(fresh.photo.uri))
  assert.equal(env.files.has(path), false)
  await fresh.release()

  const discarding = deferred()
  const finishDiscard = deferred()
  env.faults.removeGate = (uri) => {
    if (uri !== path) return
    discarding.resolve()
    return finishDiscard.promise
  }
  const duringDiscard = pickDrawingPhoto()
  await withinTurns(discarding.promise, 'picker reached cache cleanup')
  assert.ok([...env.files.keys()].some((uri) => uri.startsWith(`${docs}${practiceSource.practiceImageFolder}/`)))
  assert.equal((await app.runLocalClear('clear')).kind, 'complete')
  finishDiscard.resolve()
  assert.equal(await duringDiscard, null)
  assert.deepEqual([...env.files], [])
})

await test('all three Expo Image photo views opt out of disk caching', () => {
  assert.match(readFileSync('mobile/src/features/picture/PictureArt.tsx', 'utf8'),
    /<Image source=\{image\}[^>]*cachePolicy=\{picture\.uploadedImage \? 'memory' : 'disk'\}/)
  for (const file of ['GuideLayer.tsx', 'PaperLockScreen.tsx']) {
    assert.match(readFileSync(`mobile/src/features/paper/${file}`, 'utf8'),
      /<Image source=\{\{ uri: picture\.uri \}\}[^>]*cachePolicy="memory"/, file)
  }
})

await test('the device rehearsal gives retention and explicit cache removal separate seeded runs', () => {
  const guide = readFileSync('docs/REAL_DEVICE_TESTING.md', 'utf8')
  const retention = guide.split('\n').find((line) => line.includes('fresh chooser handoff'))
  assert.match(retention ?? '', /without Clear all.*within one hour.*after the file is over one hour old/)
  const clearing = guide.split('\n').find((line) => line.includes('Clear all with populated caches'))
  for (const fixture of ['drawing-backup-*/', 'Print/', 'ImagePicker/', 'com.hackemist.SDImageCache/default/', 'image_manager_disk_cache/']) {
    assert.ok(clearing?.includes(fixture), fixture)
  }
  assert.match(clearing ?? '', /Before clearing.*every fixture is present.*Run Clear all.*empty or absent/)
})

await test('Clear all erases a persisted pending restore receipt so a restart stays idle (#185)', async () => {
  const env = nativeEnv()
  const app = await open(env)
  assert.equal(await env.native.writePendingRestoreReceipt({
    scope: 'drawing backups',
    receipt: { title: 'Some things weren’t restored', detail: 'Restore the same file again to finish.' },
  }), true)
  assert.equal((await app.runLocalClear('clear')).kind, 'complete')
  assert.equal(env.kv.has(pendingRestoreReceiptKey), false, 'Clear all removes pendingRestoreReceiptKey')
  assert.equal(env.files.has(`${replayRoot}staging/restore-receipt/epoch.txt`), false, 'Clear all removes restore receipt epoch token')

  // Restarted app unlocking Grown-ups sees no stale receipt.
  const rebooted = nativeEnv({ kv: env.kv, files: env.files })
  let unsubscribe = () => {}
  const { drawingBackupApproval: approval } = loadHookModule<typeof import('../mobile/src/features/transfers/useNativeTransfer')>(
    'mobile/src/features/transfers/useNativeTransfer.tsx', stubbedModules({
      'react-native': { AppState: { currentState: 'active' }, Platform: { OS: 'ios' } },
      '../../../../shared/transferApproval': { TransferApproval },
      '../../data/localClearAdmission': {
        ...admission,
        onLocalClear: (...args: Parameters<typeof admission.onLocalClear>) => {
          unsubscribe = admission.onLocalClear(...args)
          return unsubscribe
        },
      },
      '../../data/localSettings': localSettings,
      '../../data/nativeStorage': rebooted.native,
      '../../data/storageKeys': storageKeys,
    }))
  try {
    approval.setScope('drawing backups')
    for (let i = 0; i < 10; i += 1) await tick()
    assert.equal(approval.snapshot().step, 'idle', 'restarted Grown-ups stays idle after Clear all')
  } finally {
    unsubscribe()
  }
})

await test('Clear all that fails partway holds the persisted restore receipt and erases it on retry (#185)', async () => {
  const env = nativeEnv()
  const app = await open(env)
  await env.native.previousWorkStorage.savePreviousWorkSession(drawing, () => true)
  assert.equal(await env.native.writePendingRestoreReceipt({
    scope: 'drawing backups',
    receipt: { title: 'Some things weren’t restored', detail: 'Restore the same file again to finish.' },
  }), true)
  // Fail partway after the durable clear marker is published.
  env.faults.removeFails = (uri) => uri.startsWith(recordRoot)
  assert.equal((await app.runLocalClear('clear')).kind, 'failed')
  assert.equal(app.localClearState().phase, 'held')
  assert.ok(env.files.has(marker), 'durable clear marker stays on disk after partway failure')

  // Restart while the fault still holds: startup retry stays held and refuses settings reads.
  const stillFailing = nativeEnv({ kv: env.kv, files: env.files })
  stillFailing.faults.removeFails = (uri) => uri.startsWith(recordRoot)
  // #220: a relaunched process starts with local work open, so until startup recovery runs only the marker on
  // disk holds settings. A receipt write is refused before it makes an epoch, not just before the key write.
  const epochFile = `${replayRoot}staging/restore-receipt/epoch.txt`
  stillFailing.files.delete(epochFile)
  admission.reopenLocalWork()
  await assert.rejects(stillFailing.native.writePendingRestoreReceipt({
    scope: 'drawing backups',
    receipt: { title: 'Drawings restored', detail: 'Added 1 drawing.' },
  }))
  assert.equal(stillFailing.files.has(epochFile), false, 'a held Clear all keeps the receipt write from creating an epoch')
  assert.equal(stillFailing.kv.has(pendingRestoreReceiptKey), false, 'and writes no key')
  const stillFailingApp = await open(stillFailing)
  assert.equal(stillFailingApp.localClearState().phase, 'held')
  await assert.rejects(stillFailing.native.readLocalSetting(pendingRestoreReceiptKey))

  // Once the fault lifts, retry completes Clear all, erases the receipt key, and Grown-ups stays idle.
  stillFailing.faults.removeFails = undefined
  assert.equal((await stillFailingApp.runLocalClear('retry')).kind, 'complete')
  assert.equal(stillFailingApp.localClearState().phase, 'ready')
  assert.equal(env.kv.has(pendingRestoreReceiptKey), false, 'retry erases pendingRestoreReceiptKey')

  const rebooted = nativeEnv({ kv: env.kv, files: env.files })
  let unsubscribe = () => {}
  const { drawingBackupApproval: approval } = loadHookModule<typeof import('../mobile/src/features/transfers/useNativeTransfer')>(
    'mobile/src/features/transfers/useNativeTransfer.tsx', stubbedModules({
      'react-native': { AppState: { currentState: 'active' }, Platform: { OS: 'ios' } },
      '../../../../shared/transferApproval': { TransferApproval },
      '../../data/localClearAdmission': {
        ...admission,
        onLocalClear: (...args: Parameters<typeof admission.onLocalClear>) => {
          unsubscribe = admission.onLocalClear(...args)
          return unsubscribe
        },
      },
      '../../data/localSettings': localSettings,
      '../../data/nativeStorage': rebooted.native,
      '../../data/storageKeys': storageKeys,
    }))
  try {
    approval.setScope('drawing backups')
    for (let i = 0; i < 10; i += 1) await tick()
    assert.equal(approval.snapshot().step, 'idle', 'restarted Grown-ups stays idle after retried Clear all')
  } finally {
    unsubscribe()
  }
})

await test('closing a restore result while its write is stalled stays closed after a kill before the queued clear (#221)', async () => {
  const env = nativeEnv()
  await open(env)
  const scope = 'drawing backups'
  const receipt = { title: 'Drawings restored', detail: 'Added 1 drawing.' }
  let release!: () => void
  const stalled = new Promise<void>((resolve) => { release = resolve })
  env.faults.setGate = (key) => key === pendingRestoreReceiptKey ? stalled : undefined
  let killed: { kv: Map<string, string>; files: Map<string, string> } | undefined
  env.faults.afterSet = (key) => {
    if (key === pendingRestoreReceiptKey && !killed) killed = { kv: new Map(env.kv), files: new Map(env.files) }
  }
  // setTimeout is mocked for the receipt wait, so settle with setImmediate.
  const settle = async () => { for (let i = 0; i < 40; i += 1) await new Promise<void>((resolve) => setImmediate(resolve)) }
  let unsubscribe = () => {}
  const { drawingBackupApproval: approval } = loadHookModule<typeof import('../mobile/src/features/transfers/useNativeTransfer')>(
    'mobile/src/features/transfers/useNativeTransfer.tsx', stubbedModules({
      'react-native': { AppState: { currentState: 'active' }, Platform: { OS: 'ios' } },
      '../../../../shared/transferApproval': { TransferApproval },
      '../../data/localClearAdmission': {
        ...admission,
        onLocalClear: (...args: Parameters<typeof admission.onLocalClear>) => {
          unsubscribe = admission.onLocalClear(...args)
          return unsubscribe
        },
      },
      '../../data/localSettings': localSettings,
      '../../data/nativeStorage': env.native,
      '../../data/storageKeys': storageKeys,
    }))
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    approval.setScope(scope)
    await settle()
    const item = transferItem('backup file', 'one drawing')
    assert.equal(approval.start({
      action: 'restore',
      prepare: () => ({ item, title: 'Restore drawings?', detail: 'From the backup.', confirmLabel: 'Restore', execute: (commit) => {
        assert.equal(commit(), true)
        return receipt
      } }),
      failure: () => ({ title: 'Could not finish restoring drawings', detail: 'Keep your backup and try again.' }),
    }, scope), true)
    const question = approval.snapshot()
    assert.equal(question.step, 'challenge')
    await approval.answer(question.id, question.question.answer)
    const decision = approval.snapshot()
    assert.equal(decision.step, 'decide')
    const confirming = approval.confirm(decision.id, decision.decision.item)
    await settle()
    assert.ok(env.files.has(`${replayRoot}staging/restore-receipt/epoch.txt`), 'the write made its epoch and is stalled on the key')
    mock.timers.tick(receiptWriteWaitMs)
    await settle()
    assert.deepEqual(approval.snapshot(), { step: 'notice', id: decision.id, ...receipt })
    approval.cancel(decision.id)
    await settle()
    release()
    await confirming
    await settle()
    assert.ok(killed, 'the stalled write landed after Close')
    const relaunched = nativeEnv(killed)
    assert.equal(await relaunched.native.readPendingRestoreReceipt(), null, 'a kill before the queued clear runs shows nothing on relaunch')
    assert.equal(env.kv.has(pendingRestoreReceiptKey), false, 'the queued clear still erases the key')
  } finally {
    release()
    mock.timers.reset()
    unsubscribe()
  }
})

await test('a receipt write after a Close waits for the revoke, so it never writes against the epoch being deleted (#221)', async () => {
  const env = nativeEnv()
  await open(env)
  const epochFile = `${replayRoot}staging/restore-receipt/epoch.txt`
  const older = { scope: 'drawing backups', receipt: { title: 'Drawings restored', detail: 'Added 1 drawing.' } }
  const newer = { scope: 'drawing backups', receipt: { title: 'Drawings restored', detail: 'Added 2 drawings.' } }
  assert.equal(await env.native.writePendingRestoreReceipt(older), true)
  assert.ok(env.files.has(epochFile))
  let release!: () => void
  const deleting = new Promise<void>((resolve) => { release = resolve })
  let held = false
  env.faults.removeGate = (uri) => {
    if (uri !== epochFile || held) return undefined
    held = true
    return deleting
  }
  const revoking = env.native.revokePendingRestoreReceipt()
  const writing = env.native.writePendingRestoreReceipt(newer)
  for (let i = 0; i < 20; i += 1) await tick()
  release()
  assert.equal(await revoking, true)
  assert.equal(await writing, true)
  const relaunched = nativeEnv({ kv: env.kv, files: env.files })
  assert.deepEqual(await relaunched.native.readPendingRestoreReceipt(), newer, 'the newer receipt survives the earlier revoke')
})

await test('a Close that lands while a receipt write is making a new epoch leaves no receipt (#221)', async () => {
  const env = nativeEnv()
  await open(env)
  const epochFile = `${replayRoot}staging/restore-receipt/epoch.txt`
  assert.equal(env.files.has(epochFile), false)
  let release!: () => void
  const making = new Promise<void>((resolve) => { release = resolve })
  let reached = false
  env.faults.writeGate = (uri) => {
    if (uri !== epochFile) return undefined
    reached = true
    return making
  }
  // As in the app's store, a Close moves the token first and then revokes.
  let current = true
  const writing = env.native.writePendingRestoreReceipt({
    scope: 'drawing backups',
    receipt: { title: 'Drawings restored', detail: 'Added 1 drawing.' },
  }, () => current)
  for (let i = 0; i < 20; i += 1) await tick()
  assert.ok(reached, 'the write is making its epoch')
  current = false
  assert.equal(await env.native.revokePendingRestoreReceipt(), true)
  release()
  assert.equal(await writing, false, 'the closed write stops after its epoch')
  assert.equal(env.kv.has(pendingRestoreReceiptKey), false, 'and writes no key')
  const relaunched = nativeEnv({ kv: env.kv, files: env.files })
  assert.equal(await relaunched.native.readPendingRestoreReceipt(), null)
})

await test('an older build’s Clear all invalidates a pre-clear pending restore receipt on return to the new build (#185 rollback)', async () => {
  const env = nativeEnv()
  await open(env)
  assert.equal(await env.native.writePendingRestoreReceipt({
    scope: 'drawing backups',
    receipt: { title: 'Some things weren’t restored', detail: 'Restore the same file again to finish.' },
  }), true)
  assert.ok(env.kv.has(pendingRestoreReceiptKey))
  assert.ok(env.files.has(`${replayRoot}staging/restore-receipt/epoch.txt`))

  // Simulate rollback to a pre-#185 build running Clear all: it clears every pre-#185 setting key and
  // tracebuddy-replay/{intents,staging,repair}, leaving the unknown pendingRestoreReceiptKey in AsyncStorage,
  // and then saves a new drawing on the older build.
  const prePrSettings = localSettingKeys.filter((key) => key !== pendingRestoreReceiptKey)
  await env.asyncStorage.multiRemove(prePrSettings)
  await env.fileSystem.deleteAsync(`${replayRoot}staging`, { idempotent: true })
  await env.native.previousWorkStorage.savePreviousWorkSession(drawing, () => true)
  assert.ok(env.kv.has(pendingRestoreReceiptKey), 'older build left unknown pendingRestoreReceiptKey behind')
  assert.equal(env.files.has(`${replayRoot}staging/restore-receipt/epoch.txt`), false, 'older build Clear all erased tracebuddy-replay/staging')

  // Returning to the new build must reject the pre-clear receipt and clean up the stale key.
  const upgraded = nativeEnv({ kv: env.kv, files: env.files })
  let unsubscribe = () => {}
  const { drawingBackupApproval: approval } = loadHookModule<typeof import('../mobile/src/features/transfers/useNativeTransfer')>(
    'mobile/src/features/transfers/useNativeTransfer.tsx', stubbedModules({
      'react-native': { AppState: { currentState: 'active' }, Platform: { OS: 'ios' } },
      '../../../../shared/transferApproval': { TransferApproval },
      '../../data/localClearAdmission': {
        ...admission,
        onLocalClear: (...args: Parameters<typeof admission.onLocalClear>) => {
          unsubscribe = admission.onLocalClear(...args)
          return unsubscribe
        },
      },
      '../../data/nativeStorage': upgraded.native,
    }))
  try {
    approval.setScope('drawing backups')
    for (let i = 0; i < 10; i += 1) await tick()
    assert.equal(approval.snapshot().step, 'idle', 'pre-clear restore receipt must not appear after older build Clear all')
    assert.equal(env.kv.has(pendingRestoreReceiptKey), false, 'stale pre-clear key is cleaned up on read')
  } finally {
    unsubscribe()
  }
})

// #248, round 10: the 1.x screen's Clear local work erases everything, the reef included. It takes the same grown-up gate as
// Clear all in Grown-ups: a hold, then the grown-up question, then its own confirmation. A tap only explains the hold.
await test('legacy Clear local work asks the grown-up question after a hold, before its confirmation', () => {
  type Button = { text: string; onPress?: () => void }
  const alerts: Array<{ title: string; detail?: string; buttons?: Button[] }> = []
  const Alert = { alert: (title: string, detail?: string, buttons?: Button[]) => { alerts.push({ title, detail, buttons }) } }
  const { askGrownUp, explainGrownUpHold, grownUpHoldMs } = loadHookModule<typeof import('../mobile/src/ui/grownUpQuestion')>(
    'mobile/src/ui/grownUpQuestion.ts', { 'react-native': { Alert, Platform: { OS: 'ios' } } })
  let clears = 0
  const clearInProgress = { current: false }
  const clear = callback('clearWithGrownUp', {
    askGrownUp, deleteAllPreviousWork: () => { clears += 1 },
    drawingPreferencesClearInProgressRef: clearInProgress, grownUpClearOpenRef: { current: false },
  }) as () => void
  const answer = (text: string) => alerts.at(-1)!.buttons!.find((button) => button.text === text)!.onPress!()
  clear()
  assert.deepEqual(alerts.map(({ title, detail }) => [title, detail]), [['Grown-ups only', 'What is 4 + 5?']], 'the hold asks the grown-up question first')
  clear()
  assert.equal(alerts.length, 1, 'a second hold or activation while it is open asks nothing more')
  answer('7')
  assert.equal(clears, 0, 'a wrong answer clears nothing')
  clear()
  answer('11')
  assert.equal(clears, 0)
  clear()
  answer('9')
  assert.equal(clears, 1, 'only the right answer goes on, to Clear all’s own confirmation')
  clearInProgress.current = true
  clear()
  assert.equal(alerts.length, 3, 'nothing is asked while a clear runs')
  explainGrownUpHold('Clear local work')
  assert.deepEqual(alerts.at(-1), { title: 'Grown-ups only', detail: 'Touch and hold Clear local work to continue.', buttons: undefined })
  assert.equal(grownUpHoldMs, 2000, 'the same hold as Open grown-up settings')
  // Both buttons on the 1.x screen: a hold reaches the gate, a tap only explains, and nothing calls the clear directly.
  const app = readFileSync('mobile/App.tsx', 'utf8')
  const pressables = app.split('\n').filter((line) => line.includes('<Pressable')
    && /accessibilityLabel="Clear all local (?:TraceBuddy work and preferences|Previous Work)"/.test(line))
  assert.equal(pressables.length, 2)
  for (const pressable of pressables) {
    assert.match(pressable, /delayLongPress=\{grownUpHoldMs\}/)
    assert.match(pressable, /onLongPress=\{(?:clearWithGrownUp|onDeleteAll)\}/)
    assert.match(pressable, /onPress=\{\(\) => explainGrownUpHold\('Clear local work'\)\}/)
    assert.match(pressable, /actionName === 'activate'\) (?:clearWithGrownUp|onDeleteAll)\(\)/)
  }
  assert.match(app, /onDeleteAll=\{clearWithGrownUp\}/)
  assert.doesNotMatch(app, /onPress=\{(?:deleteAllPreviousWork|onDeleteAll)\}/, 'no tap reaches the clear')
  assert.match(readFileSync('mobile/src/ui/HoldButton.tsx', 'utf8'), /if \(parentGate\) \{\s+askGrownUp\(onConfirm/, 'Grown-ups asks the same question')
})

// #248, round 11: VoiceOver's standard double-tap reaches a Pressable's onAccessibilityTap (Fabric), not the rotor's activate
// action. Every hold gate opens its question from it; the question is the gate, the hold only slows small fingers.
await test('VoiceOver’s standard double-tap opens every hold gate’s question, and a disabled gate stays shut', async () => {
  const jsx = { jsx: (type: unknown, props: Record<string, unknown>) => ({ type, props }), jsxs: (type: unknown, props: Record<string, unknown>) => ({ type, props }), Fragment: 'Fragment' }
  type Element = { type: unknown; props: Record<string, unknown> }
  const tapOf = (props: Record<string, unknown>) => props.onAccessibilityTap as (() => void) | undefined

  const { RemovalHold } = loadHookModule<typeof import('../mobile/src/features/drawings/RemovalHold')>('mobile/src/features/drawings/RemovalHold.tsx',
    { 'react-native': { Platform: { OS: 'ios' }, Pressable: 'Pressable' }, 'react/jsx-runtime': jsx })
  let opened = 0
  tapOf((RemovalHold({ onOpen: () => { opened += 1 } }) as unknown as Element).props)!()
  assert.equal(opened, 1, 'Delete and Clear drawing on the 1.x screen open the grown-up check')
  tapOf((RemovalHold({ onOpen: () => { opened += 1 }, disabled: true }) as unknown as Element).props)?.()
  assert.equal(opened, 1, 'a disabled one does nothing')

  const native = { 'react-native': { Platform: { OS: 'ios' }, AccessibilityInfo: {}, AppState: { currentState: 'active' }, findNodeHandle: () => 7 } }
  const { transferHold } = loadHookModule<typeof import('../mobile/src/features/transfers/useNativeTransfer')>(
    'mobile/src/features/transfers/useNativeTransfer.tsx', stubbedModules({ ...native, '../../../../shared/transferApproval': { TransferApproval } }))
  const started: Array<number | null> = []
  tapOf(transferHold('Back up drawings', (tag) => started.push(tag)))!()
  assert.deepEqual(started, [null], 'backup, restore, print and share start their grown-up question')
  assert.equal(transferHold('Back up drawings', (tag) => started.push(tag), false).onAccessibilityTap, undefined, 'not while disabled')

  const { photoSaveHoldProps, photoSaveHoldWhen } = loadHookModule<typeof import('../mobile/src/features/photos/usePhotoSave')>(
    'mobile/src/features/photos/usePhotoSave.tsx', stubbedModules(native))
  let saves = 0
  const hold = photoSaveHoldProps(() => { saves += 1 })
  tapOf(hold)!()
  assert.equal(saves, 1, 'Save to Photos starts its grown-up question')
  assert.equal(photoSaveHoldWhen(hold, false).onAccessibilityTap, undefined, 'not while busy or disabled')

  // Round 12 (Codex P3): a hint says what VoiceOver's activation does. None asks for a hold that activation doesn't need.
  const spoken = (hint: unknown, label: string) => {
    assert.equal(typeof hint, 'string', `${label}: has a hint`)
    assert.doesNotMatch(hint as string, /hold/i, `${label}: the hint asks for no hold`)
  }
  spoken((RemovalHold({ onOpen: () => undefined }) as unknown as Element).props.accessibilityHint, 'Delete and Clear drawing')
  spoken(transferHold('Back up drawings', () => undefined).accessibilityHint, 'backup, restore, print and share')
  spoken(hold.accessibilityHint, 'Save to Photos')

  const alerts: string[] = []
  const runtime = createHookRuntime()
  const { LockBadge } = loadHookModule<typeof import('../mobile/src/features/paper/LockBadge')>('mobile/src/features/paper/LockBadge.tsx', stubbedModules({
    react: runtime.React, 'react/jsx-runtime': jsx,
    'react-native-reanimated': { __esModule: true, default: { createAnimatedComponent: () => 'AnimatedCircle' }, useSharedValue: () => ({ set: () => undefined, get: () => 0 }),
      useAnimatedProps: () => ({}), withTiming: () => 0, Easing: { linear: 0, out: () => 0, cubic: 0 } },
    'react-native-svg': { __esModule: true, default: 'Svg', Circle: 'Circle' },
    '../../ui/theme': { theme }, './paperTheme': await import('../mobile/src/features/paper/paperTheme.ts'),
    'react-native': { Alert: { alert: (title: string) => { alerts.push(title) } }, Pressable: 'Pressable', View: 'View',
      StyleSheet: { create: (styles: unknown) => styles }, AccessibilityInfo: { isScreenReaderEnabled: async () => false,
        addEventListener: () => ({ remove: () => undefined }), announceForAccessibility: () => undefined } },
  }))
  const find = (node: unknown): Element | undefined => {
    if (!node || typeof node !== 'object') return undefined
    const element = node as Element
    if (element.type === 'Pressable') return element
    const children = element.props?.children
    for (const child of Array.isArray(children) ? children : [children]) { const found = find(child); if (found) return found }
    return undefined
  }
  const badge = find(runtime.render(LockBadge as (props: unknown) => unknown, { onUnlock: () => undefined }))
  assert.ok(badge)
  tapOf(badge.props)!()
  assert.equal(alerts.length, 1, 'the paper Lock badge asks its unlock question')
  runtime.unmount()

  // The 1.x clear buttons, and HoldButton (Open grown-up settings and every 2.0 hold): pinned by source here, and HoldButton's
  // handler is run in native-practice-operations-check.
  const app = readFileSync('mobile/App.tsx', 'utf8')
  assert.match(app, /onAccessibilityTap=\{clearWithGrownUp\}/, 'the footer Clear local work')
  assert.match(app, /accessibilityLabel="Clear all local TraceBuddy work and preferences" accessibilityHint="Opens a question for grown-ups\."/, 'the footer’s hint says what activation does')
  assert.match(app, /accessibilityLabel="Clear all local Previous Work" accessibilityHint="Opens a question for grown-ups\."/, 'and My drawings’')
  assert.doesNotMatch(app, /accessibilityHint="Grown-ups: touch and hold"/, 'no hint asks VoiceOver users to touch and hold')
  assert.match(app, /onAccessibilityTap=\{\(\) => \{ if \(!disabled\) onDeleteAll\(\) \}\}/, 'My drawings’ Clear local work')
  assert.match(readFileSync('mobile/src/ui/HoldButton.tsx', 'utf8'), /onAccessibilityTap=\{askToConfirm\}/)
})
