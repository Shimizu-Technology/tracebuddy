import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'

import { TransferApproval } from '../shared/transferApproval'
import { photoAccessAllowed } from '../mobile/practiceModel'
import * as legacyClear from '../mobile/src/data/legacyClearSession'
import * as admission from '../mobile/src/data/localClearAdmission'
import { newDrawing } from '../mobile/src/data/drawingSession'
import { drawingRecordFileName } from '../mobile/src/data/drawingRecords'
import { drawingImageFolders } from '../mobile/src/data/practiceSource'
import * as practiceSource from '../mobile/src/data/practiceSource'
import { drawingPreferencesKey, learningProgressKey, legacyPracticeAutosavePrefix, localSettingKeys, reefSceneKey } from '../mobile/src/data/storageKeys'
import * as focusReturn from '../mobile/src/features/photos/focusReturn'
import * as photoSaveFlow from '../mobile/src/features/photos/photoSaveFlow'
import { NativeDouble } from './photo-approval-native-double'
import { docs, nativeEnv, recordRoot, replayRoot } from './native-storage-fakes'
import { createHookRuntime, loadHookModule, tick } from './paper-hook-harness'
import { moduleFunctions } from './app-callback-harness'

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
  const armed = render().dialog!
  change('background')
  armed.cancel()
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

function stuckRepair(uri: string) {
  return uri === `${replayRoot}repair` || uri === repair || uri.startsWith(`${replayRoot}discarded-repair`)
}

await test('stuck repair exits the live namespace and can never settle into a fresh library', async () => {
  for (const lostAcknowledgement of [false, true]) {
    const env = await seeded()
    const app = await open(env)
    env.faults.removeFails = stuckRepair
    if (lostAcknowledgement) env.faults.moveLost = (to) => to.includes('/discarded-repair/')
    await app.runLocalClear('clear')
    assert.equal(app.localClearState().result, 'repair-left')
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
})
