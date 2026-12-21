// Issue #105: Show where a finished drawing went (program slice p2.09).
// Verifies the finish save lifecycle, saving feedback, thumbnail-to-My-drawings confirmation
// (animated + Reduce Motion still equivalent), repeated Done deduplication & supersession,
// save failure keeping the canvas with Retry, stamp failure keeping the saved drawing with Retry,
// Keep drawing & Draw another, export staying secondary and never auto-opening, single VoiceOver
// announcement & sensible focus order, responsive 390px/1280px layout with large text, and
// loading/missing/error states. Synthetic data only; no device render.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'

import * as finishFind from '../shared/finishFind.ts'
import type { SavedPracticeSession } from '../mobile/practiceStorageModel.ts'
import { drawingRecordFileName } from '../mobile/src/data/drawingRecords.ts'
import * as drawingsModel from '../mobile/src/features/drawings/drawingsModel.ts'
import { UnreadableDrawingRecordError } from '../mobile/src/data/previousWork.ts'
import * as finishDestinationModel from '../mobile/src/features/done/finishDestinationModel.ts'
import {
  createFinishConfirmation,
  createFinishSaveFlow,
  doneSheetLayout,
  finishDestinationPresentation,
  savedDrawingOnlyAnnouncement,
  savedDrawingOnlyDetail,
  savedDrawingOnlyText,
  savedToMyDrawingsAnnouncement,
  savedToMyDrawingsText,
  stampFailureFeedback,
} from '../mobile/src/features/done/finishDestinationModel.ts'
import { editorSurface } from '../mobile/src/features/draw/canvasFeedback.ts'
import * as drawingToolsModel from '../mobile/src/features/draw/drawingToolsModel.ts'
import * as crayonShades from '../mobile/src/features/draw/crayonShades.ts'
import { drawingPhotoItem } from '../mobile/src/features/photos/exportRevision.ts'
import { createPhotoSession } from '../mobile/src/features/photos/photoSession.ts'
import { theme } from '../mobile/src/ui/theme.ts'
import {
  asyncStorage,
  blank,
  createDisk,
  deferred,
  mountEditor,
  openLibrary,
  relaunchRead,
  replacement,
  savedDrawing,
  settle,
  strokesOf,
} from './native-draw-save-fixtures.ts'
import { legacyPracticeAutosavePrefix } from '../mobile/src/data/storageKeys.ts'
import { lessonRestoreOperationPrefix } from '../mobile/src/data/lessonRestoreReplay.ts'
import { safeReplayOperationId } from '../mobile/src/data/libraryReplay.ts'
import { createHookRuntime, loadHookModule } from './paper-hook-harness.ts'
import { nativeEnv, replayRoot } from './native-storage-fakes.ts'

const passed: string[] = []
const failed: string[] = []

async function check(name: string, fn: () => void | Promise<void>) {
  try {
    await fn()
    passed.push(name)
  } catch (error) {
    failed.push(`${name}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

type ElementNode = { type: unknown; props: Record<string, unknown> }
const jsx = (type: unknown, props: Record<string, unknown>): ElementNode => ({ type, props: props ?? {} })
const jsxRuntime = { jsx, jsxs: jsx, Fragment: 'Fragment' }

function walkTree(node: unknown, out: ElementNode[] = []): ElementNode[] {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const item of node) walkTree(item, out)
    return out
  }
  const el = node as Partial<ElementNode>
  if (el.type !== undefined) {
    const props = el.props ?? {}
    out.push({ type: el.type, props })
    if (props.children !== undefined) walkTree(props.children, out)
  }
  return out
}

function loadDrawScreenFinish() {
  const source = readFileSync(new URL('../mobile/src/features/draw/DrawScreen.tsx', import.meta.url), 'utf8')
  const ast = ts.createSourceFile('DrawScreen.tsx', source, ts.ScriptTarget.ES2023, true, ts.ScriptKind.TSX)
  const fns = new Map<string, string>()
  function collect(node: ts.Node) {
    if (ts.isFunctionDeclaration(node) && node.name && ['transact', 'afterDelete', 'finish'].includes(node.name.text)) {
      fns.set(node.name.text, node.getText())
    }
    ts.forEachChild(node, collect)
  }
  collect(ast)
  assert.equal(fns.size, 3, 'DrawScreen must define transact, afterDelete, finish')
  return ts.transpileModule(`${[...fns.values()].join('\n')}\nmodule.exports = { finish }`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
  }).outputText
}

// ---------------------------------------------------------------------------------------------------------------
// 1. Save then confirm: Done shows saving state, writes finished drawing, confirms once, opens /done with token.
await check('save then confirm shows saving state, persists finishedAt, and opens /done once', async () => {
  const { disk, io } = createDisk()
  const { library } = openLibrary(io)
  const initial = blank()
  const editor = mountEditor(library, initial, false)
  editor.stroke('a')
  editor.render()

  const gate = deferred()
  disk.before = async (op) => {
    if (op === 'write') await gate.promise
  }

  const states: string[] = []
  const events: string[] = []
  const finishFlow = createFinishSaveFlow((s) => states.push(`${s.phase}:${s.savingLabel}`))
  const mod = { exports: {} as { finish?: () => void } }
  runInNewContext(loadDrawScreenFinish(), {
    module: mod,
    exports: mod.exports,
    Date,
    ...editor.view,
    running: { current: false },
    returningFromDone: editor.done,
    finishFlow,
    setBusy: (b: boolean) => events.push(`busy:${b}`),
    alertSaveFailure: (retry: () => void) => events.push(`alert:${typeof retry}`),
    alertChangedElsewhere: () => events.push('changed'),
    copyHere: () => undefined,
    goBack: () => events.push('goBack'),
    navigation: { goBack: () => events.push('goBack') },
    router: { push: (target: unknown) => events.push(`push:${JSON.stringify(target)}`) },
  })

  mod.exports.finish!()
  await settle(4)
  assert.equal(finishFlow.snapshot().phase, 'saving', 'Done immediately shows saving while write is pending')
  assert.equal(finishFlow.snapshot().savingLabel, 'Saving…')
  assert.equal(events.filter((e) => e.startsWith('push:')).length, 0, '/done does not open before save completes')

  gate.resolve()
  disk.before = async () => undefined
  await settle(24)

  assert.equal(finishFlow.snapshot().phase, 'confirmed')
  assert.equal(finishFlow.snapshot().savingLabel, 'Done')
  assert.deepEqual(states, ['saving:Saving…', 'confirmed:Done'])
  const pushes = events.filter((e) => e.startsWith('push:'))
  assert.equal(pushes.length, 1, 'opens /done exactly once')
  assert.ok(pushes[0].includes('"/done"') && pushes[0].includes(`"sessionId":"${initial.sessionId}"`), 'passes sessionId to /done')
  assert.equal(pushes[0].includes('"confirm"'), false, 'does not pass leftover confirm route parameter')
  const doneSheetSource = readFileSync(new URL('../mobile/src/features/done/DoneSheet.tsx', import.meta.url), 'utf8')
  assert.doesNotMatch(doneSheetSource, /confirm\?:\s*string/, 'DoneSheet does not declare leftover confirm route parameter')
  const saved = await relaunchRead(io, initial.sessionId)
  assert.ok(saved?.finishedAt, 'finishedAt is persisted on disk')
  assert.deepEqual(strokesOf(saved), [1], 'strokes are persisted on disk')
  editor.unmount()
})

// ---------------------------------------------------------------------------------------------------------------
// 2. DrawTools saving state & DrawScreen saving banner.
await check('DrawTools renders Saving… indicator while finishing, and DrawScreen renders saving banner', () => {
  const { DrawTools } = loadHookModule<typeof import('../mobile/src/features/draw/DrawTools')>('mobile/src/features/draw/DrawTools.tsx', {
    react: { useRef: (v: unknown) => ({ current: v }) },
    'react/jsx-runtime': jsxRuntime,
    'react-native': {
      ActivityIndicator: 'ActivityIndicator',
      ScrollView: 'ScrollView',
      StyleSheet: { create: <T,>(v: T) => v, hairlineWidth: 1 },
      View: 'View',
    },
    '../../../practiceStorageModel': { brushSizes: [{ label: 'Small', value: 8 }, { label: 'Medium', value: 16 }] },
    '../../ui/Icon': { Icon: 'Icon' },
    '../../ui/icons': {
      ArrowUUpLeftIcon: 'Undo', ArrowUUpRightIcon: 'Redo', CheckIcon: 'Check',
      DotsThreeIcon: 'Dots', EraserIcon: 'Eraser', PaintBucketIcon: 'Fill',
    },
    '../../ui/PressTarget': { PressTarget: 'PressTarget' },
    '../../ui/theme': { theme },
    './BrushSizes': { BrushSizes: 'BrushSizes', SizeDot: 'SizeDot' },
    './brushPresentation': {
      brushGlyphs: { marker: 'Marker', crayon: 'Crayon', pencil: 'Pencil', paint: 'Paint' },
      drawingBrushes: [{ id: 'marker', label: 'Marker' }],
    },
    './crayonShades': crayonShades,
    './drawingToolsModel': drawingToolsModel,
    './GuideSwitch': { GuideSwitch: 'GuideSwitch' },
    './ToolButton': { ToolButton: 'ToolButton' },
  })

  const baseProps = {
    session: blank(),
    lastBrush: 'marker' as const,
    lastStrokeBrush: 'marker' as const,
    fillAvailable: false,
    canRedo: false,
    busy: false,
    compact: true,
    onBrushTray: () => undefined,
    onSizeTray: () => undefined,
    onSize: () => undefined,
    onTool: () => undefined,
    onUndo: () => undefined,
    onRedo: () => undefined,
    onDone: () => undefined,
  }

  const idleNodes = walkTree(DrawTools({ ...baseProps, finishing: false }))
  const idleDone = idleNodes.find((n) => n.type === 'ToolButton' && n.props.primary)
  assert.equal(idleDone?.props.label, 'Done')
  assert.equal(idleDone?.props.glyph, 'Check')
  assert.equal(idleDone?.props.disabled, false)

  const savingNodes = walkTree(DrawTools({ ...baseProps, busy: true, finishing: true }))
  const savingDone = savingNodes.find((n) => n.type === 'ToolButton' && n.props.primary)
  assert.equal(savingDone?.props.label, 'Saving…')
  assert.equal(savingDone?.props.accessibilityLabel, 'Saving drawing')
  assert.equal(savingDone?.props.glyph, undefined, 'replaces checkmark with spinner while saving')
  assert.equal(savingDone?.props.disabled, true)
  assert.ok(walkTree(savingDone?.props.children).some((n) => n.type === 'ActivityIndicator'), 'shows ActivityIndicator inside Done button')

  const drawScreenSource = readFileSync(new URL('../mobile/src/features/draw/DrawScreen.tsx', import.meta.url), 'utf8')
  assert.match(drawScreenSource, /Saving to My drawings…/, 'DrawScreen renders saving banner')
  assert.match(drawScreenSource, /finishing=\{finishing\}/, 'DrawScreen passes finishing state to DrawTools')
})

// ---------------------------------------------------------------------------------------------------------------
// 3. Save failure keeps the canvas intact and offers Retry; Retry then confirms once.
await check('save failure keeps canvas strokes and offers Retry; Retry commits and confirms once', async () => {
  const { disk, io } = createDisk()
  const { library } = openLibrary(io)
  const initial = blank()
  const editor = mountEditor(library, initial, false)
  editor.stroke('a')
  editor.stroke('bb')
  editor.render()

  let failWrite = true
  disk.before = async (op) => {
    if (failWrite && op === 'write') throw new Error('Disk full')
  }

  const finishFlow = createFinishSaveFlow()
  const events: string[] = []
  let retryFn: (() => void) | undefined
  const mod = { exports: {} as { finish?: () => void } }
  runInNewContext(loadDrawScreenFinish(), {
    module: mod,
    exports: mod.exports,
    Date,
    ...editor.view,
    running: { current: false },
    returningFromDone: editor.done,
    finishFlow,
    setBusy: () => undefined,
    alertSaveFailure: (retry: () => void) => {
      events.push('alertSaveFailure')
      retryFn = retry
    },
    alertChangedElsewhere: () => events.push('changed'),
    copyHere: () => undefined,
    goBack: () => events.push('goBack'),
    navigation: { goBack: () => events.push('goBack') },
    router: { push: (target: unknown) => events.push(`push:${JSON.stringify(target)}`) },
  })

  mod.exports.finish!()
  await settle(24)

  const afterFail = editor.render()
  assert.equal(finishFlow.snapshot().phase, 'failed')
  assert.equal(afterFail.saveFailed, true, 'editor marks saveFailed so floating Retry button shows')
  assert.equal(editorSurface({ busy: false, deleted: false, changedElsewhere: false, saveFailed: afterFail.saveFailed }).action?.kind, 'retry')
  assert.deepEqual(strokesOf(afterFail.session), [1, 2], 'failed save keeps all canvas strokes')
  assert.deepEqual(events, ['alertSaveFailure'], 'offers Retry and never pushes /done on failed save')
  assert.ok(retryFn, 'Retry callback is provided')

  // Disk recovers; Retry commits the same strokes and confirms once.
  failWrite = false
  retryFn!()
  await settle(24)

  assert.equal(finishFlow.snapshot().phase, 'confirmed')
  assert.equal(finishFlow.snapshot().confirmedAttemptId, 2)
  assert.equal(events.filter((e) => e.startsWith('push:')).length, 1, 'Retry opens /done once')
  const saved = await relaunchRead(io, initial.sessionId)
  assert.deepEqual(strokesOf(saved), [1, 2], 'saved drawing keeps all marks')
  editor.unmount()
})

// ---------------------------------------------------------------------------------------------------------------
// 4. Repeated Done confirms only the latest successful save: no stale "saved", no double animation.
await check('repeated Done deduplicates in-flight taps, ignores stale attempts, and never double-animates', async () => {
  // 4a. Rapid double-tap while save is in flight: 2nd tap is refused synchronously, only 1 write & 1 /done push.
  const { disk, io } = createDisk()
  const { library } = openLibrary(io)
  const initial = blank()
  const editor = mountEditor(library, initial, false)
  editor.stroke('a')
  editor.render()

  const gate = deferred()
  disk.before = async (op) => {
    if (op === 'write') await gate.promise
  }

  const finishFlow = createFinishSaveFlow()
  const pushes: unknown[] = []
  const mod = { exports: {} as { finish?: () => void } }
  runInNewContext(loadDrawScreenFinish(), {
    module: mod,
    exports: mod.exports,
    Date,
    ...editor.view,
    running: { current: false },
    returningFromDone: editor.done,
    finishFlow,
    setBusy: () => undefined,
    alertSaveFailure: () => undefined,
    alertChangedElsewhere: () => undefined,
    copyHere: () => undefined,
    goBack: () => undefined,
    navigation: { goBack: () => undefined },
    router: { push: (target: unknown) => pushes.push(target) },
  })

  mod.exports.finish!()
  mod.exports.finish!()
  mod.exports.finish!()
  await settle(6)
  gate.resolve()
  disk.before = async () => undefined
  await settle(24)

  assert.equal(pushes.length, 1, 'rapid repeated Done opens /done once')
  assert.equal(disk.log.filter((entry) => entry.startsWith('write ') && entry.endsWith('.pending')).length, 1, 'writes once')
  editor.unmount()

  // 4b. Out-of-order / superseded attempts: stale attempt 1 resolving later never confirms or triggers animation.
  const flow = createFinishSaveFlow()
  const a1 = flow.begin('draw-1')!
  assert.equal(a1.attemptId, 1)
  assert.equal(flow.begin('draw-1'), null, 'in-flight Done ignores duplicate tap')
  const a2 = flow.begin('draw-1', { supersede: true })!
  assert.equal(a2.attemptId, 2)
  assert.deepEqual(flow.settle(a1.attemptId, 'saved'), { kind: 'stale' }, 'earlier attempt never emits stale saved')
  assert.equal(flow.snapshot().phase, 'saving', 'latest attempt is still saving')
  assert.equal(flow.snapshot().confirmedAttemptId, null)
  const confirmed = flow.settle(a2.attemptId, 'saved')
  assert.deepEqual(confirmed, { kind: 'confirmed', attemptId: 2, token: 'draw-1:2' })
  assert.equal(flow.snapshot().confirmedAttemptId, 2)

  // 4c. Canceled attempt (unmount / Clear / Back) resolving later never revives a canceled Done.
  flow.reset()
  const a3 = flow.begin('draw-1')!
  flow.cancel()
  assert.deepEqual(flow.settle(a3.attemptId, 'saved'), { kind: 'stale' }, 'canceled Done never confirms late')
  assert.equal(flow.snapshot().phase, 'idle')

  // 4d. Confirmation guard: one animation and one VoiceOver announcement per confirmed save token;
  // a subsequent fresh Done after Keep drawing gets a new token and confirms cleanly once.
  const confirmGuard = createFinishConfirmation()
  const first = confirmGuard.confirm('draw-1:2', false)
  assert.equal(first.animate, true)
  assert.equal(first.announce, savedToMyDrawingsAnnouncement)
  const repeat = confirmGuard.confirm('draw-1:2', false)
  assert.equal(repeat.animate, false, 'same save never double-animates')
  assert.equal(repeat.announce, null, 'same save never double-announces')
  // 4e. DrawScreen finish() stale and cancel guards: a canceled or superseded save never confirms, alerts, or pushes /done.
  {
    const { disk: cancelDisk, io: cancelIo } = createDisk()
    const { library: cancelLib } = openLibrary(cancelIo)
    const cancelInitial = blank()
    const cancelEditor = mountEditor(cancelLib, cancelInitial, false)
    cancelEditor.stroke('a')
    cancelEditor.render()

    const cancelGate = deferred()
    cancelDisk.before = async (op) => {
      if (op === 'write') await cancelGate.promise
    }

    const cancelFlow = createFinishSaveFlow()
    const cancelEvents: string[] = []
    const cancelMod = { exports: {} as { finish?: () => void } }
    runInNewContext(loadDrawScreenFinish(), {
      module: cancelMod,
      exports: cancelMod.exports,
      Date,
      ...cancelEditor.view,
      running: { current: false },
      returningFromDone: cancelEditor.done,
      finishFlow: cancelFlow,
      setBusy: () => undefined,
      alertSaveFailure: () => cancelEvents.push('alertSaveFailure'),
      alertChangedElsewhere: () => cancelEvents.push('changed'),
      copyHere: () => undefined,
      goBack: () => cancelEvents.push('goBack'),
      navigation: { goBack: () => cancelEvents.push('goBack') },
      router: { push: (target: unknown) => cancelEvents.push(`push:${JSON.stringify(target)}`) },
    })

    cancelMod.exports.finish!()
    await settle(4)
    assert.equal(cancelFlow.snapshot().phase, 'saving')
    // Unmount or Start over cancels the in-flight finish before disk write settles.
    cancelFlow.cancel()
    cancelGate.resolve()
    cancelDisk.before = async () => undefined
    await settle(24)

    assert.equal(cancelEvents.filter((e) => e.startsWith('push:')).length, 0, 'canceled finish() never pushes /done')
    assert.equal(cancelEditor.done.current, null, 'canceled finish() never sets returningFromDone')
    assert.equal(cancelFlow.snapshot().phase, 'idle', 'canceled finish() stays idle')
    assert.equal(cancelFlow.snapshot().confirmedAttemptId, null, 'canceled finish() never confirms')
    cancelEditor.unmount()
  }

  {
    const { disk: failCancelDisk, io: failCancelIo } = createDisk()
    const { library: failCancelLib } = openLibrary(failCancelIo)
    const failCancelInitial = blank()
    const failCancelEditor = mountEditor(failCancelLib, failCancelInitial, false)
    failCancelEditor.stroke('a')
    failCancelEditor.render()

    const failCancelGate = deferred()
    failCancelDisk.before = async (op) => {
      if (op === 'write') {
        await failCancelGate.promise
        throw new Error('Disk full')
      }
    }

    const failCancelFlow = createFinishSaveFlow()
    const failCancelEvents: string[] = []
    const failCancelMod = { exports: {} as { finish?: () => void } }
    runInNewContext(loadDrawScreenFinish(), {
      module: failCancelMod,
      exports: failCancelMod.exports,
      Date,
      ...failCancelEditor.view,
      running: { current: false },
      returningFromDone: failCancelEditor.done,
      finishFlow: failCancelFlow,
      setBusy: () => undefined,
      alertSaveFailure: () => failCancelEvents.push('alertSaveFailure'),
      alertChangedElsewhere: () => failCancelEvents.push('changed'),
      copyHere: () => undefined,
      goBack: () => failCancelEvents.push('goBack'),
      navigation: { goBack: () => failCancelEvents.push('goBack') },
      router: { push: (target: unknown) => failCancelEvents.push(`push:${JSON.stringify(target)}`) },
    })

    failCancelMod.exports.finish!()
    await settle(4)
    failCancelFlow.cancel()
    failCancelGate.resolve()
    failCancelDisk.before = async () => undefined
    await settle(24)

    assert.equal(failCancelEvents.length, 0, 'canceled failing finish() never alerts or pushes /done')
    assert.equal(failCancelFlow.snapshot().phase, 'idle')
    failCancelEditor.unmount()
  }

  {
    const { disk: staleDisk, io: staleIo } = createDisk()
    const { library: staleLib } = openLibrary(staleIo)
    const staleInitial = blank()
    const staleEditor = mountEditor(staleLib, staleInitial, false)
    staleEditor.stroke('a')
    staleEditor.render()

    const staleGate = deferred()
    staleDisk.before = async (op) => {
      if (op === 'write') await staleGate.promise
    }

    const staleFlow = createFinishSaveFlow()
    const staleEvents: string[] = []
    const staleMod = { exports: {} as { finish?: () => void } }
    runInNewContext(loadDrawScreenFinish(), {
      module: staleMod,
      exports: staleMod.exports,
      Date,
      ...staleEditor.view,
      running: { current: false },
      returningFromDone: staleEditor.done,
      finishFlow: staleFlow,
      setBusy: () => undefined,
      alertSaveFailure: () => staleEvents.push('alertSaveFailure'),
      alertChangedElsewhere: () => staleEvents.push('changed'),
      copyHere: () => undefined,
      goBack: () => staleEvents.push('goBack'),
      navigation: { goBack: () => staleEvents.push('goBack') },
      router: { push: (target: unknown) => staleEvents.push(`push:${JSON.stringify(target)}`) },
    })

    staleMod.exports.finish!()
    await settle(4)
    // Supersede attempt 1 with a newer attempt before attempt 1's write resolves.
    const newer = staleFlow.begin(staleInitial.sessionId, { supersede: true })!
    assert.equal(newer.attemptId, 2)
    staleGate.resolve()
    staleDisk.before = async () => undefined
    await settle(24)

    assert.equal(staleEvents.filter((e) => e.startsWith('push:')).length, 0, 'superseded finish() never pushes /done')
    assert.equal(staleEditor.done.current, null, 'superseded finish() never sets returningFromDone')
    assert.equal(staleFlow.snapshot().phase, 'saving', 'newer attempt remains in flight')
    assert.equal(staleFlow.snapshot().confirmedAttemptId, null, 'stale attempt never confirms')
    staleEditor.unmount()
  }

  // 4f. Stale finish attempt coming back 'deleted' after unmount skips afterDelete and never calls goBack.
  {
    const { disk: delDisk, io: delIo } = createDisk()
    const { library: delLib } = openLibrary(delIo)
    const seeded = await savedDrawing(delLib)
    const delEditor = mountEditor(delLib, seeded, true)
    delEditor.stroke('bb')
    delEditor.render()

    const delGate = deferred()
    let pausedOnce = false
    delDisk.before = async (op) => {
      if (!pausedOnce && op === 'read') {
        pausedOnce = true
        await delGate.promise
      }
    }

    const delFlow = createFinishSaveFlow()
    const delEvents: string[] = []
    const delMod = { exports: {} as { finish?: () => void } }
    runInNewContext(loadDrawScreenFinish(), {
      module: delMod,
      exports: delMod.exports,
      Date,
      ...delEditor.view,
      running: { current: false },
      returningFromDone: delEditor.done,
      finishFlow: delFlow,
      setBusy: () => undefined,
      alertSaveFailure: () => delEvents.push('alertSaveFailure'),
      alertChangedElsewhere: () => delEvents.push('changed'),
      copyHere: () => undefined,
      goBack: () => delEvents.push('goBack'),
      navigation: { goBack: () => delEvents.push('goBack') },
      router: { push: (target: unknown) => delEvents.push(`push:${JSON.stringify(target)}`) },
    })

    delMod.exports.finish!()
    await settle(4)
    assert.equal(delFlow.snapshot().phase, 'saving')
    // Editor unmounts while the finish save is in flight, and the drawing is deleted on disk.
    delFlow.cancel()
    delDisk.files.clear()
    delGate.resolve()
    delDisk.before = async () => undefined
    await settle(24)

    assert.deepEqual(delEvents, [], 'stale finish returning deleted after unmount must not call goBack or alert')
    assert.equal(delFlow.snapshot().phase, 'idle')
    delEditor.unmount()
  }
})

// ---------------------------------------------------------------------------------------------------------------
// 5-9. Real DoneSheet component harness: thumbnail entering My drawings, Reduce Motion still equivalent,
// VoiceOver once + focus order, stamp failure keeping drawing + Retry, Keep drawing & Draw another,
// secondary Save to Photos never auto-opening, and loading/missing/failed states.
function mountDoneSheet(options: {
  reefEnabled?: boolean
  sessionId?: string
  reduceMotion?: boolean
  launchReduceMotion?: boolean
  liveReduceMotion?: boolean
  width?: number
  height?: number
  fontScale?: number
  readDrawing: (id: string) => Promise<SavedPracticeSession | null>
  isDrawingListedInGallery?: (id: string) => Promise<boolean>
  saveDrawing?: (session: SavedPracticeSession, lease: unknown) => Promise<'saved' | 'deleted' | 'changed'>
  openDrawingLease?: (id: string, base: SavedPracticeSession | null) => unknown
}) {
  let active = createHookRuntime()
  const React = new Proxy({}, { get: (_target, name) => (active.React as unknown as Record<string | symbol, unknown>)[name] })
  const announced: string[] = []
  const announcedWithOptions: Array<{ text: string; options: unknown }> = []
  const navigated: string[] = []
  const timings: number[] = []
  const springs: number[] = []
  let photoFlowStarted = 0
  let liveReduceMotion = options.liveReduceMotion ?? options.reduceMotion ?? false
  const launchReduceMotion = options.launchReduceMotion ?? options.reduceMotion ?? false
  const rmListeners = new Set<(enabled: boolean) => void>()

  const AccessibilityInfo = {
    announceForAccessibility: (text: string) => announced.push(text),
    announceForAccessibilityWithOptions: (text: string, opts: unknown) => {
      announcedWithOptions.push({ text, options: opts })
      announced.push(text)
    },
    isReduceMotionEnabled: async () => liveReduceMotion,
    addEventListener: (_event: string, listener: (enabled: boolean) => void) => {
      rmListeners.add(listener)
      return { remove: () => rmListeners.delete(listener) }
    },
  }

  const useReduceMotionMod = loadHookModule<typeof import('../mobile/src/ui/useReduceMotion')>('mobile/src/ui/useReduceMotion.ts', {
    react: React,
    'react-native': { AccessibilityInfo },
  })

  const AnimatedView = 'AnimatedView'
  const reanimated = {
    __esModule: true,
    default: { View: AnimatedView },
    Easing: { out: (fn: unknown) => fn, cubic: 'cubic' },
    FadeInDown: { duration: () => ({ reduceMotion: () => ({ kind: 'FadeInDown' }) }) },
    ReduceMotion: { System: 'system' },
    useReducedMotion: () => launchReduceMotion,
    useSharedValue: (initial: number) => {
      let current = initial
      return { get: () => current, set: (v: number) => { current = v } }
    },
    useAnimatedStyle: (fn: () => unknown) => fn(),
    withTiming: (to: number) => { timings.push(to); return to },
    withSpring: (to: number) => { springs.push(to); return to },
    withDelay: (_ms: number, value: number) => value,
  }

  const { default: DoneSheet } = loadHookModule<typeof import('../mobile/src/features/done/DoneSheet')>('mobile/src/features/done/DoneSheet.tsx', {
    react: React,
    'react/jsx-runtime': jsxRuntime,
    'expo-haptics': { notificationAsync: async () => undefined, NotificationFeedbackType: { Success: 'success' } },
    'expo-router': {
      router: {
        canGoBack: () => true,
        back: () => navigated.push('back'),
        replace: (to: unknown) => navigated.push(`replace:${JSON.stringify(to)}`),
        dismissTo: (to: unknown) => navigated.push(`dismissTo:${JSON.stringify(to)}`),
        push: (to: unknown) => navigated.push(`push:${JSON.stringify(to)}`),
      },
      useLocalSearchParams: () => ({ sessionId: options.sessionId ?? 's1' }),
      useNavigation: () => ({ dispatch: (a: unknown) => navigated.push(`dispatch:${JSON.stringify(a)}`) }),
    },
    'expo-router/react-navigation': { usePreventRemove: () => undefined },
    'react-native': {
      AccessibilityInfo,
      ActivityIndicator: 'ActivityIndicator',
      ScrollView: 'ScrollView',
      StyleSheet: { create: <T,>(v: T) => v },
      View: 'View',
      useWindowDimensions: () => ({
        width: options.width ?? 390,
        height: options.height ?? 844,
        fontScale: options.fontScale ?? 1,
      }),
    },
    'react-native-reanimated': reanimated,
    '../../../../shared/finishFind': finishFind,
    '../../../KeepsakeStamp': { KeepsakeStampIcon: 'KeepsakeStampIcon' },
    '../../data/drawingLibrary': {
      isDrawingListedInGallery: options.isDrawingListedInGallery ?? (async () => true),
      nextEditTime: (prev: string) => new Date(Date.parse(prev) + 1000).toISOString(),
      openDrawingLease: options.openDrawingLease ?? ((_id: string, base: SavedPracticeSession | null) => ({ base })),
      readDrawing: options.readDrawing,
      saveDrawing: options.saveDrawing ?? (async () => 'saved'),
    },
    '../../ui/Button': { Button: 'Button' },
    '../../ui/Icon': { Icon: 'Icon' },
    '../../ui/icons': { CheckIcon: 'CheckIcon', ImagesSquareIcon: 'ImagesSquareIcon', SparkleIcon: 'SparkleIcon' },
    '../../ui/PressTarget': { PressTarget: 'PressTarget' },
    '../../ui/Text': { Text: 'Text' },
    '../../ui/theme': { theme },
    '../../ui/useReduceMotion': useReduceMotionMod,
    '../draw/usePhotoExport': {
      usePhotoExport: () => ({
        hold: { onLongPress: () => { photoFlowStarted += 1 } },
        saving: false,
        returnFocus: () => undefined,
        captureView: null,
      }),
    },
    '../drawings/DrawingThumbnail': { DrawingThumbnail: 'DrawingThumbnail' },
    '../drawings/drawingsModel': drawingsModel,
    '../photos/PhotoSaveButton': { PhotoSaveButton: 'PhotoSaveButton' },
    '../reef/SendToReefButton': { SendToReefButton: options.reefEnabled ? 'SendToReefButton' : () => null },
    './finishDestinationModel': finishDestinationModel,
  })

  let shellRuntime = active
  const renderShell = () => {
    active = shellRuntime
    return shellRuntime.render(DoneSheet) as ElementNode
  }

  let keepsakeRuntime: ReturnType<typeof createHookRuntime> | null = null
  let keepsakeComponent: ((props: Record<string, unknown>) => unknown) | null = null
  let keepsakeProps: Record<string, unknown> = {}

  const renderKeepsake = () => {
    if (!keepsakeComponent) {
      const shell = renderShell()
      if (typeof shell.type !== 'function') return shell
      keepsakeComponent = shell.type as (props: Record<string, unknown>) => unknown
      keepsakeProps = shell.props
      keepsakeRuntime = createHookRuntime()
    }
    active = keepsakeRuntime!
    return keepsakeRuntime!.render(keepsakeComponent, keepsakeProps)
  }

  return {
    renderShell,
    renderKeepsake,
    announced,
    announcedWithOptions,
    navigated,
    timings,
    springs,
    photoFlowStarted: () => photoFlowStarted,
    setLiveReduceMotion: (enabled: boolean) => {
      liveReduceMotion = enabled
      for (const listener of rmListeners) listener(enabled)
    },
    remount: () => {
      keepsakeRuntime?.unmount()
      shellRuntime.unmount()
      keepsakeRuntime = null
      keepsakeComponent = null
      keepsakeProps = {}
      shellRuntime = createHookRuntime()
      active = shellRuntime
    },
    unmount: () => {
      keepsakeRuntime?.unmount()
      shellRuntime.unmount()
    },
  }
}

await check('DoneSheet places the optional reef action below the confirmed save and drawing choices', async () => {
  const saved = { ...blank(), sessionId: 'reef-done' }
  const read = deferred<SavedPracticeSession>()
  const sheet = mountDoneSheet({ sessionId: saved.sessionId, reefEnabled: true, reduceMotion: true, readDrawing: () => read.promise })
  assert.ok(!walkTree(sheet.renderShell()).some((node) => node.type === 'SendToReefButton'), 'loading shell hides SendToReefButton')
  read.resolve(saved)
  await settle(10)
  const nodes = walkTree(sheet.renderKeepsake())
  const confirmation = nodes.findIndex((node) => node.props.children === savedToMyDrawingsText)
  const keep = nodes.findIndex((node) => node.props.label === 'Keep drawing')
  const another = nodes.findIndex((node) => node.props.label === 'Draw another')
  const reef = nodes.findIndex((node) => node.type === 'SendToReefButton')
  assert.ok(confirmation >= 0 && confirmation < keep && keep < another && another < reef, 'reef follows the save and both drawing choices')
  assert.equal(nodes[reef].props.reduceMotion, true, 'the reef action uses the drawing sheet’s motion setting')
  assert.deepEqual(sheet.navigated, [], 'save never opens the reef')
  sheet.unmount()
})

await check('DoneSheet on iPad lays out from the sheet width, not the window width', async () => {
  const saved: SavedPracticeSession = { ...blank(), sessionId: 'ipad-sheet-1', finishedAt: '2026-12-20T10:00:00.000Z' }
  const sheet = mountDoneSheet({ sessionId: saved.sessionId, reduceMotion: true, width: 1280, height: 800, readDrawing: async () => saved })
  sheet.renderShell()
  await settle(10)
  const previewSide = (tree: unknown) => walkTree(tree).find((n) => n.type === 'DrawingThumbnail')?.props.side
  const before = sheet.renderKeepsake()
  assert.equal(previewSide(before), doneSheetLayout({ width: 1280, height: 800, fontScale: 1 }).previewSide, 'before measuring, the window size is used')
  const scroll = walkTree(before).find((n) => n.type === 'ScrollView' && typeof n.props.onLayout === 'function')
  assert.ok(scroll, 'the sheet content measures itself')
  ;(scroll!.props.onLayout as (e: unknown) => void)({ nativeEvent: { layout: { width: 560, height: 700 } } })
  const sheetLayout = doneSheetLayout({ width: 560, height: 700, fontScale: 1 })
  assert.equal(sheetLayout.twoColumn, false, 'a 560 pt form sheet is one column')
  assert.equal(previewSide(sheet.renderKeepsake()), sheetLayout.previewSide, 'the preview fits the 560 pt sheet')
  sheet.unmount()
})

await check('DoneSheet shows Saved to My drawings, animates entry once, announces VoiceOver once, and keeps focus order sensible', async () => {
  const saved: SavedPracticeSession = {
    ...blank(),
    sessionId: 'done-1',
    finishedAt: '2026-12-20T10:00:00.000Z',
  }
  const sheet = mountDoneSheet({
    sessionId: saved.sessionId,
    reduceMotion: false,
    readDrawing: async () => saved,
  })

  sheet.renderShell()
  await settle(10)
  const tree = sheet.renderKeepsake()
  const nodes = walkTree(tree)

  // Thumbnail entering My drawings & clear Saved to My drawings state.
  assert.ok(sheet.timings.length === 1 && sheet.springs.length === 1, 'entry animation runs once when Reduce Motion is off')
  assert.ok(nodes.some((n) => n.type === 'Icon' && n.props.glyph === 'ImagesSquareIcon'), 'shows My drawings icon')
  assert.ok(nodes.some((n) => n.type === 'Text' && n.props.children === savedToMyDrawingsText), 'shows Saved to My drawings text')

  // VoiceOver announces once via queued announcement on iOS so screen change does not cut it off; re-render does not repeat.
  assert.deepEqual(sheet.announced, [savedToMyDrawingsAnnouncement], 'announces save result once')
  assert.deepEqual(
    sheet.announcedWithOptions,
    [{ text: savedToMyDrawingsAnnouncement, options: { queue: true } }],
    'queues the confirmation announcement so screen change does not cut it off on iOS',
  )
  sheet.renderKeepsake()
  assert.deepEqual(sheet.announced, [savedToMyDrawingsAnnouncement], 're-render does not announce a second time')
  assert.equal(sheet.timings.length, 1, 're-render does not double-animate')

  // Keep drawing, Draw another, and secondary Save to Photos (never primary, never auto-opened).
  const buttons = nodes.filter((n) => n.type === 'Button').map((n) => n.props.label)
  assert.deepEqual(buttons, ['Keep drawing', 'Draw another'])
  const photoBtn = nodes.find((n) => n.type === 'PhotoSaveButton')
  assert.ok(photoBtn, 'Save to Photos button is present')
  assert.equal(photoBtn.props.primary, undefined, 'Save to Photos stays secondary (not primary)')
  assert.equal(sheet.photoFlowStarted(), 0, 'Save to Photos never opens automatically')

  // Focus order: Header -> Saved to My drawings -> Stamps -> Keep drawing -> Draw another -> Save to Photos.
  const headerIdx = nodes.findIndex((n) => n.type === 'Text' && n.props.accessibilityRole === 'header')
  const destIdx = nodes.findIndex((n) => n.type === 'View' && typeof n.props.accessibilityLabel === 'string' && n.props.accessibilityLabel.startsWith(savedToMyDrawingsText))
  const firstStampIdx = nodes.findIndex((n) => n.type === 'PressTarget' && n.props.accessibilityLabel === 'Star stamp')
  const keepIdx = nodes.findIndex((n) => n.type === 'Button' && n.props.label === 'Keep drawing')
  const anotherIdx = nodes.findIndex((n) => n.type === 'Button' && n.props.label === 'Draw another')
  const photoIdx = nodes.findIndex((n) => n.type === 'PhotoSaveButton')
  assert.ok(headerIdx >= 0 && destIdx > headerIdx, 'heading precedes Saved to My drawings')
  assert.ok(firstStampIdx > destIdx, 'Saved to My drawings precedes stamps')
  assert.ok(keepIdx > firstStampIdx && anotherIdx > keepIdx, 'stamps precede Keep drawing and Draw another')
  assert.ok(photoIdx > anotherIdx, 'secondary Save to Photos comes after Keep drawing and Draw another')

  // Decorative thumbnails stay hidden from VoiceOver so it does not read duplicates.
  const thumbs = nodes.filter((n) => n.type === 'DrawingThumbnail')
  assert.equal(thumbs.length, 2, 'renders main preview and landed My drawings thumbnail')
  const hiddenWrappers = nodes.filter((n) => n.props.accessibilityElementsHidden === true)
  assert.ok(hiddenWrappers.length >= 2, 'preview and flying thumbnail are hidden from VoiceOver')

  // Keep drawing and Draw another navigate to expected return paths.
  ;(nodes[keepIdx].props.onPress as () => void)()
  ;(nodes[anotherIdx].props.onPress as () => void)()
  assert.deepEqual(sheet.navigated, ['back', 'dismissTo:"/"'])

  // Remounting DoneSheet for the same saved revision does not re-animate or re-announce,
  // even after >200 subsequent confirmations or stamp updates (e.g. a deep-link remount of an old revision).
  for (let i = 0; i < 250; i += 1) {
    finishDestinationModel.doneSheetConfirmation.markPresented(`other-${i}:2026-12-20T10:00:00.000Z:2026-12-20T10:00:00.000Z`)
  }
  sheet.remount()
  sheet.renderShell()
  await settle(10)
  sheet.renderKeepsake()
  assert.equal(sheet.timings.length, 1, 'remount for same saved revision does not animate again even after 250 other confirmations')
  assert.equal(sheet.springs.length, 1, 'remount for same saved revision does not replay badge pop')
  assert.deepEqual(sheet.announced, [savedToMyDrawingsAnnouncement], 'remount for same saved revision does not announce again even after 250 other confirmations')
  sheet.unmount()

  // A later Done save (new updatedAt / finishedAt) for the same sessionId confirms once again.
  const newerSaved: SavedPracticeSession = {
    ...saved,
    finishedAt: '2026-12-20T10:05:00.000Z',
    updatedAt: '2026-12-20T10:05:00.000Z',
  }
  const sheetAfterNewDone = mountDoneSheet({
    sessionId: newerSaved.sessionId,
    reduceMotion: false,
    readDrawing: async () => newerSaved,
  })
  sheetAfterNewDone.renderShell()
  await settle(10)
  sheetAfterNewDone.renderKeepsake()
  assert.equal(sheetAfterNewDone.timings.length, 1, 'new saved revision animates once even if route counter restarted')
  assert.deepEqual(sheetAfterNewDone.announced, [savedToMyDrawingsAnnouncement], 'new saved revision announces once')
  sheetAfterNewDone.unmount()
})

// ---------------------------------------------------------------------------------------------------------------
// 6. Reduce Motion still equivalent: zero entry animation, clear Saved to My drawings, VoiceOver still announces once.
await check('Reduce Motion shows still Saved to My drawings state with no fly-in animation and single VoiceOver announcement', async () => {
  assert.deepEqual(finishDestinationPresentation(true), {
    availability: 'in-my-drawings',
    mode: 'still',
    animateEntry: false,
    statusLabel: savedToMyDrawingsText,
    detailLabel: 'Find it anytime in My drawings.',
    destinationLabel: 'My drawings',
    announcement: savedToMyDrawingsAnnouncement,
  })
  assert.deepEqual(finishDestinationPresentation(false, 'saved-only'), {
    availability: 'saved-only',
    mode: 'still',
    animateEntry: false,
    statusLabel: savedDrawingOnlyText,
    detailLabel: savedDrawingOnlyDetail,
    destinationLabel: null,
    announcement: savedDrawingOnlyAnnouncement,
  })
  assert.equal(finishDestinationPresentation(false).mode, 'animated')

  const saved: SavedPracticeSession = {
    ...blank(),
    sessionId: 'done-rm',
    finishedAt: '2026-12-20T10:00:00.000Z',
  }
  const sheet = mountDoneSheet({
    sessionId: saved.sessionId,
    reduceMotion: true,
    readDrawing: async () => saved,
  })

  sheet.renderShell()
  await settle(10)
  const nodes = walkTree(sheet.renderKeepsake())
  assert.equal(sheet.timings.length, 0, 'no withTiming animation when Reduce Motion is enabled')
  assert.equal(sheet.springs.length, 0, 'no withSpring animation when Reduce Motion is enabled')
  const celebration = nodes.find((n) => n.type === 'AnimatedView' && 'entering' in n.props)
  assert.equal(celebration?.props.entering, undefined, 'celebration header skips FadeInDown when Reduce Motion is enabled')
  assert.ok(nodes.some((n) => n.type === 'Text' && n.props.children === savedToMyDrawingsText), 'still state clearly shows Saved to My drawings')
  assert.deepEqual(sheet.announced, [savedToMyDrawingsAnnouncement], 'VoiceOver still announces save result once under Reduce Motion')
  sheet.unmount()

  // Reduce Motion turned on after launch (Reanimated launch hook still says false, live AccessibilityInfo says true):
  // zero frames of glide play at presentation time.
  const lateSaved: SavedPracticeSession = {
    ...blank(),
    sessionId: 'done-rm-late',
    finishedAt: '2026-12-20T10:00:00.000Z',
  }
  const lateSheet = mountDoneSheet({
    sessionId: lateSaved.sessionId,
    launchReduceMotion: false,
    liveReduceMotion: true,
    readDrawing: async () => lateSaved,
  })
  lateSheet.renderShell()
  await settle(10)
  const lateNodes = walkTree(lateSheet.renderKeepsake())
  assert.equal(lateSheet.timings.length, 0, 'no glide animation when Reduce Motion was enabled after launch')
  assert.equal(lateSheet.springs.length, 0, 'no badge spring when Reduce Motion was enabled after launch')
  const lateCelebration = lateNodes.find((n) => n.type === 'AnimatedView' && 'entering' in n.props)
  assert.equal(lateCelebration?.props.entering, undefined, 'celebration skips FadeInDown when Reduce Motion was enabled after launch')
  assert.deepEqual(lateSheet.announced, [savedToMyDrawingsAnnouncement])
  lateSheet.unmount()
})

// ---------------------------------------------------------------------------------------------------------------
// 7. Stamp failure keeps the saved drawing intact and allows Retry; deleted/changed never offer Retry.
await check('stamp failure keeps the saved drawing intact and offers inline Retry; Retry succeeds cleanly', async () => {
  const { disk, io } = createDisk()
  const { library } = openLibrary(io)
  const initial: SavedPracticeSession = { ...blank(), sessionId: 'done-stamp' }
  const editor = mountEditor(library, initial, false)
  editor.stroke('a')
  editor.stroke('bb')
  assert.equal(await editor.view.saveLatest((v) => ({ ...v, finishedAt: '2026-12-20T10:00:00.000Z' })), 'saved')
  editor.view.release()

  let failStampWrite = true
  disk.before = async (op) => {
    if (failStampWrite && op === 'write') throw new Error('Storage busy')
  }

  const realRead = (id: string) => library.readDrawing(id)
  const realSave = (next: SavedPracticeSession, lease: unknown) =>
    library.saveDrawing(next, lease as ReturnType<typeof library.openDrawingLease>)

  const sheet = mountDoneSheet({
    sessionId: initial.sessionId,
    reduceMotion: true,
    readDrawing: realRead,
    saveDrawing: realSave,
    openDrawingLease: library.openDrawingLease,
  })

  sheet.renderShell()
  await settle(10)
  let nodes = walkTree(sheet.renderKeepsake())
  const starBtn = nodes.find((n) => n.type === 'PressTarget' && n.props.accessibilityLabel === 'Star stamp')!
  ;(starBtn.props.onPress as () => void)()
  await settle(16)

  nodes = walkTree(sheet.renderKeepsake())
  const retryBtn = nodes.find((n) => n.type === 'Button' && n.props.label === 'Try again')
  assert.ok(retryBtn, 'failed stamp shows inline Try again button')
  assert.ok(
    nodes.some((n) => n.type === 'Text' && String(n.props.children).includes('Your drawing is still saved in My drawings')),
    'failed stamp detail confirms drawing is still saved in My drawings',
  )
  const expectedAddFail = stampFailureFeedback('failed', 'star')
  assert.ok(
    sheet.announced.includes(`${expectedAddFail.title} ${expectedAddFail.detail}`),
    'VoiceOver announces stamp add failure',
  )

  // Saved drawing on disk is completely intact (same strokes, no half-written stamp).
  disk.before = async () => undefined
  const onDiskAfterFail = await relaunchRead(io, initial.sessionId)
  assert.deepEqual(strokesOf(onDiskAfterFail), [1, 2], 'failed stamp never loses saved drawing')
  assert.equal(onDiskAfterFail?.stamp, undefined)

  // Retry saves the exact failed stamp and clears the error.
  failStampWrite = false
  ;(retryBtn.props.onPress as () => void)()
  await settle(16)
  nodes = walkTree(sheet.renderKeepsake())
  assert.equal(nodes.find((n) => n.type === 'Button' && n.props.label === 'Try again'), undefined, 'error clears after successful retry')
  const onDiskAfterRetry = await relaunchRead(io, initial.sessionId)
  assert.equal(onDiskAfterRetry?.stamp, 'star', 'retried stamp persists to disk')
  assert.deepEqual(strokesOf(onDiskAfterRetry), [1, 2], 'strokes remain intact')

  // Save result announcement happened once; stamp retry did not re-announce "Saved to My drawings."
  assert.equal(sheet.announced.filter((msg) => msg === savedToMyDrawingsAnnouncement).length, 1)
  assert.ok(sheet.announced.includes('Star stamp added.'), 'announces added stamp')

  // Failed stamp removal uses removal wording and announces via VoiceOver.
  failStampWrite = true
  disk.before = async (op) => {
    if (failStampWrite && op === 'write') throw new Error('Storage busy')
  }
  const starRemoveBtn = nodes.find((n) => n.type === 'PressTarget' && n.props.accessibilityLabel === 'Star stamp')!
  ;(starRemoveBtn.props.onPress as () => void)()
  await settle(16)
  nodes = walkTree(sheet.renderKeepsake())
  assert.ok(
    nodes.some((n) => n.type === 'Text' && String(n.props.children).includes('Try removing the stamp again.')),
    'failed stamp removal uses removal wording',
  )
  assert.equal(
    nodes.some((n) => n.type === 'Text' && String(n.props.children).includes('Try adding the stamp again.')),
    false,
    'failed stamp removal does not say Try adding the stamp again',
  )
  assert.ok(
    sheet.announced.some((msg) => msg.includes('Couldn’t remove the stamp.') && msg.includes('Try removing the stamp again.')),
    'VoiceOver announces stamp removal failure',
  )
  disk.before = async () => undefined
  failStampWrite = false

  // Returning via Keep drawing picks up the stamp without conflict.
  await editor.view.refreshStamp(initial.sessionId)
  assert.equal(editor.render().session.stamp, 'star')
  assert.equal(editor.render().changedElsewhere, false)

  // Deleted or changed drawing never offers Retry on stamp failure, and wording matches missing-drawing state.
  const missingDrawingView = drawingsModel.singleItemViewState('missing', 'drawing')
  assert.equal(missingDrawingView.kind, 'missing')
  assert.equal(stampFailureFeedback('deleted', 'star').title, missingDrawingView.title, 'deleted stamp title matches missing-drawing title')
  assert.equal(stampFailureFeedback('deleted', 'star').canRetry, false)
  assert.equal(stampFailureFeedback('changed', 'star').canRetry, false)
  assert.equal(stampFailureFeedback('failed', 'star').canRetry, true)
  assert.ok(stampFailureFeedback('deleted', 'star', 'remove').detail.includes('The stamp was not removed.'), 'deleted stamp removal names remove')
  assert.ok(stampFailureFeedback('deleted', 'star', 'remove').detail.includes('Go back to My drawings to pick another picture.'), 'deleted stamp removal names My drawings')
  assert.ok(stampFailureFeedback('changed', 'star', 'remove').detail.includes('The stamp was not removed.'), 'changed stamp removal names remove')

  // Remounting after a successful stamp does not re-animate or re-announce "Saved to My drawings."
  const announcementsBeforeRemount = sheet.announced.length
  sheet.remount()
  sheet.renderShell()
  await settle(10)
  sheet.renderKeepsake()
  assert.equal(sheet.announced.length, announcementsBeforeRemount, 'remount after stamping does not re-announce Saved to My drawings')

  sheet.unmount()
  editor.unmount()
})

await check('stamp refusal on deleted or changed drawing replaces Saved to My drawings, disables stamps, and announces via VoiceOver', async () => {
  const { io } = createDisk()
  const { library, storage } = openLibrary(io)
  const initial: SavedPracticeSession = { ...blank(), sessionId: 'done-stamp-gone' }
  const editor = mountEditor(library, initial, false)
  editor.stroke('a')
  assert.equal(await editor.view.saveLatest((v) => ({ ...v, finishedAt: '2026-12-20T10:00:00.000Z' })), 'saved')
  editor.view.release()

  const realSave = (next: SavedPracticeSession, lease: unknown) =>
    library.saveDrawing(next, lease as ReturnType<typeof library.openDrawingLease>)

  // Changed drawing: replaces Saved to My drawings card, disables stamps, offers no Retry, announces via VoiceOver.
  const base = (await library.readDrawing(initial.sessionId))!
  await storage.queuePreviousWorkWrite(() => storage.writeSessionInQueue(replacement(base)))
  const sheet2 = mountDoneSheet({
    sessionId: initial.sessionId,
    reduceMotion: true,
    readDrawing: async () => base,
    saveDrawing: realSave,
    openDrawingLease: library.openDrawingLease,
  })
  sheet2.renderShell()
  await settle(10)
  const heartBtn = walkTree(sheet2.renderKeepsake()).find((n) => n.type === 'PressTarget' && n.props.accessibilityLabel === 'Heart stamp')!
  ;(heartBtn.props.onPress as () => void)()
  await settle(16)
  const changedNodes = walkTree(sheet2.renderKeepsake())
  assert.equal(changedNodes.find((n) => n.type === 'Button' && n.props.label === 'Try again'), undefined, 'changed drawing offers no stamp Retry')
  assert.equal(
    changedNodes.some((n) => n.type === 'Text' && n.props.children === savedToMyDrawingsText),
    false,
    'changed drawing no longer displays Saved to My drawings',
  )
  const changedTitleMatches = changedNodes.filter((n) => n.type === 'Text' && n.props.children === 'This drawing changed somewhere else.')
  assert.equal(changedTitleMatches.length, 1, 'changed drawing message is shown in one place only')
  const changedStamps = changedNodes.filter((n) => n.type === 'PressTarget' && String(n.props.accessibilityLabel).endsWith('stamp'))
  assert.ok(changedStamps.length > 0 && changedStamps.every((n) => n.props.disabled === true), 'changed drawing disables all stamp buttons')
  const expectedChangedFail = stampFailureFeedback('changed', 'heart')
  assert.ok(
    sheet2.announced.includes(`${expectedChangedFail.title} ${expectedChangedFail.detail}`),
    'VoiceOver announces changed-drawing stamp refusal',
  )

  // Deleted drawing: replaces destination card with missing-drawing state in one place, disables stamps, offers no Retry, announces via VoiceOver.
  let deletedSaveCalls = 0
  const deletedBase: SavedPracticeSession = { ...blank(), sessionId: 'done-stamp-deleted', finishedAt: '2026-12-20T10:00:00.000Z' }
  const sheet3 = mountDoneSheet({
    sessionId: deletedBase.sessionId,
    reduceMotion: true,
    readDrawing: async () => deletedBase,
    saveDrawing: async () => { deletedSaveCalls += 1; return 'deleted' },
  })
  sheet3.renderShell()
  await settle(10)
  const deletedStarBtn = walkTree(sheet3.renderKeepsake()).find((n) => n.type === 'PressTarget' && n.props.accessibilityLabel === 'Star stamp')!
  ;(deletedStarBtn.props.onPress as () => void)()
  await settle(16)
  const deletedNodes = walkTree(sheet3.renderKeepsake())
  assert.equal(deletedNodes.find((n) => n.type === 'Button' && n.props.label === 'Try again'), undefined, 'deleted drawing offers no stamp Retry')
  assert.equal(
    deletedNodes.some((n) => n.type === 'Text' && n.props.children === savedToMyDrawingsText),
    false,
    'deleted drawing no longer displays Saved to My drawings',
  )
  const deletedTitleMatches = deletedNodes.filter((n) => n.type === 'Text' && n.props.children === 'This drawing isn’t here anymore.')
  assert.equal(deletedTitleMatches.length, 1, 'deleted drawing message is shown in one place only with matching wording')
  assert.equal(
    deletedNodes.some((n) => n.type === 'Text' && String(n.props.children).includes('was deleted')),
    false,
    'deleted drawing never uses mismatched "was deleted" copy',
  )
  const deletedStamps = deletedNodes.filter((n) => n.type === 'PressTarget' && String(n.props.accessibilityLabel).endsWith('stamp'))
  assert.ok(deletedStamps.length > 0 && deletedStamps.every((n) => n.props.disabled === true), 'deleted drawing disables all stamp buttons')
  // Guard also blocks re-invoking saveDrawing once stamps are disabled.
  ;(deletedStamps[0].props.onPress as () => void)()
  await settle(8)
  assert.equal(deletedSaveCalls, 1, 'disabled stamp does not re-trigger saveDrawing on a deleted drawing')
  const expectedDeletedFail = stampFailureFeedback('deleted', 'star')
  assert.ok(
    sheet3.announced.includes(`${expectedDeletedFail.title} ${expectedDeletedFail.detail}`),
    'VoiceOver announces deleted-drawing stamp refusal',
  )

  sheet2.unmount()
  sheet3.unmount()
  editor.unmount()
})

// ---------------------------------------------------------------------------------------------------------------
// 7b. Separate "saved" vs "you can find it in My drawings" states for the legacy-migration hold case.
await check('DoneSheet distinguishes saved from listed in My drawings when an unreadable legacy autosave row holds the drawing', async () => {
  const { io } = createDisk()
  const baseRows = asyncStorage()
  const legacyKey = `${legacyPracticeAutosavePrefix}cat`
  const legacyId = 'legacy-cat'
  let legacyReadFails = true
  const rows = {
    getAllKeys: () => baseRows.getAllKeys(),
    getItem: async (key: string) => {
      if (legacyReadFails && key === legacyKey) throw new Error('EIO legacy row unreadable')
      return baseRows.getItem(key)
    },
    setItem: (key: string, value: string) => baseRows.setItem(key, value),
    removeItem: (key: string) => baseRows.removeItem(key),
  }
  await baseRows.setItem(legacyKey, JSON.stringify({ drawingId: 'cat', drawingName: 'Cat', strokes: [{ path: 'M 1 1 L 2 2', width: 9, color: '#18243A', opacity: 1, mode: 'draw' }] }))

  const { library, storage } = openLibrary(io, rows)
  const published: SavedPracticeSession = {
    ...blank(),
    sessionId: legacyId,
    finishedAt: '2026-12-20T12:00:00.000Z',
    updatedAt: '2026-12-20T12:00:00.000Z',
  }
  assert.equal(await library.saveNewDrawing(published), true)

  // Gallery legacy migration holds legacy-cat because the older autosave row cannot be read.
  const listedBefore = await storage.loadPreviousWorkSessionsWithLegacyMigration({ width: 390, height: 844 })
  assert.deepEqual(listedBefore, [], 'gallery holds legacy-cat while its legacy autosave row is unreadable')
  assert.ok(await library.readDrawing(legacyId), 'per-ID read still succeeds for legacy-cat')
  assert.equal(await library.isDrawingListedInGallery(legacyId), false, 'isDrawingListedInGallery reports false while legacy row remains')

  // DoneSheet shows the calm "Drawing saved" state (not "Saved to My drawings"), skips the fly-in, and announces "Drawing saved."
  const heldSheet = mountDoneSheet({
    sessionId: legacyId,
    reduceMotion: false,
    readDrawing: (id) => library.readDrawing(id),
    isDrawingListedInGallery: (id) => library.isDrawingListedInGallery(id),
    saveDrawing: async () => { throw new Error('Storage busy') },
  })
  try {
    heldSheet.renderShell()
    await settle(10)
    const heldNodes = walkTree(heldSheet.renderKeepsake())
    assert.ok(heldNodes.some((n) => n.type === 'Text' && n.props.children === savedDrawingOnlyText), 'shows Drawing saved state')
    assert.ok(heldNodes.some((n) => n.type === 'Text' && n.props.children === savedDrawingOnlyDetail), 'points to Try again in My drawings')
    assert.match(savedDrawingOnlyDetail, /Try again/, 'saved-only detail names the real Try again control in My drawings')
    assert.equal(heldNodes.some((n) => n.type === 'Text' && n.props.children === savedToMyDrawingsText), false, 'does not promise Saved to My drawings while held')
    assert.equal(heldSheet.timings.length, 0, 'does not run My drawings fly-in animation while held')
    assert.deepEqual(heldSheet.announcedWithOptions, [{ text: savedDrawingOnlyAnnouncement, options: { queue: true } }])

    // Stamp failure in saved-only state also avoids claiming the drawing is in My drawings.
    const starBtn = heldNodes.find((n) => n.type === 'PressTarget' && n.props.accessibilityLabel === 'Star stamp')!
    ;(starBtn.props.onPress as () => void)()
    await settle(16)
    const heldAfterFail = walkTree(heldSheet.renderKeepsake())
    assert.ok(
      heldAfterFail.some((n) => n.type === 'Text' && String(n.props.children).includes('Your drawing is still saved. Try adding the stamp again.')),
      'saved-only stamp retry copy omits in My drawings',
    )
    assert.equal(
      heldAfterFail.some((n) => n.type === 'Text' && String(n.props.children).includes('still saved in My drawings')),
      false,
      'saved-only stamp retry copy never claims in My drawings',
    )
  } finally {
    heldSheet.unmount()
  }

  // Case B (Low A): a readable legacy row that the next gallery load will migrate cleanly is NOT held.
  legacyReadFails = false
  assert.equal(await library.isDrawingListedInGallery(legacyId), true, 'readable legacy row ready for migration is reported as listed')
  const migratableLegacy: SavedPracticeSession = {
    ...published,
    finishedAt: '2026-12-20T12:03:00.000Z',
    updatedAt: '2026-12-20T12:03:00.000Z',
  }
  const migratableSheet = mountDoneSheet({
    sessionId: legacyId,
    reduceMotion: false,
    readDrawing: async () => migratableLegacy,
    isDrawingListedInGallery: (id) => library.isDrawingListedInGallery(id),
  })
  try {
    migratableSheet.renderShell()
    await settle(10)
    const migratableNodes = walkTree(migratableSheet.renderKeepsake())
    assert.ok(migratableNodes.some((n) => n.type === 'Text' && n.props.children === savedToMyDrawingsText), 'readable migratable legacy row shows Saved to My drawings')
    assert.equal(migratableSheet.timings.length, 1, 'readable migratable legacy row runs fly-in animation')
  } finally {
    migratableSheet.unmount()
  }

  // Verify the next gallery load indeed migrates and lists legacy-cat.
  const listedAfter = await storage.loadPreviousWorkSessionsWithLegacyMigration({ width: 390, height: 844 })
  assert.deepEqual(listedAfter.map((s) => s.sessionId), [legacyId], 'gallery lists legacy-cat once legacy row is migrated')
  assert.equal(await library.isDrawingListedInGallery(legacyId), true)

  // Case C (Low A): a legacy row that reads cleanly but fails to parse is kept without holding healthy drawings,
  // so My drawings lists legacy-cat and DoneSheet shows "Saved to My drawings".
  await baseRows.setItem(legacyKey, '{not-valid-json')
  const listedWithCorruptRow = await storage.loadPreviousWorkSessionsWithLegacyMigration({ width: 390, height: 844 })
  assert.deepEqual(listedWithCorruptRow.map((s) => s.sessionId), [legacyId], 'gallery lists legacy-cat alongside an unparseable legacy row')
  assert.equal(await library.isDrawingListedInGallery(legacyId), true, 'unparseable legacy row does not mark legacy-cat saved-only')
  const newerLegacy: SavedPracticeSession = {
    ...published,
    finishedAt: '2026-12-20T12:05:00.000Z',
    updatedAt: '2026-12-20T12:05:00.000Z',
  }
  const listedSheet = mountDoneSheet({
    sessionId: legacyId,
    reduceMotion: false,
    readDrawing: async () => newerLegacy,
    isDrawingListedInGallery: (id) => library.isDrawingListedInGallery(id),
  })
  try {
    listedSheet.renderShell()
    await settle(10)
    const listedNodes = walkTree(listedSheet.renderKeepsake())
    assert.ok(listedNodes.some((n) => n.type === 'Text' && n.props.children === savedToMyDrawingsText), 'shows Saved to My drawings alongside unparseable legacy row')
    assert.equal(listedSheet.timings.length, 1, 'runs My drawings fly-in animation when listed')
    assert.deepEqual(listedSheet.announcedWithOptions, [{ text: savedToMyDrawingsAnnouncement, options: { queue: true } }])
  } finally {
    listedSheet.unmount()
  }

  // Case D (Low A): a pending replay barrier holds legacy-cat even when its own legacy row is readable (or unparseable),
  // and a global replay barrier (barrier.all) holds it even with no legacy row at all.
  {
    const env = nativeEnv()
    const envLegacy: SavedPracticeSession = {
      ...blank(),
      sessionId: legacyId,
      finishedAt: '2026-12-20T12:10:00.000Z',
      updatedAt: '2026-12-20T12:10:00.000Z',
    }
    assert.equal(await env.library.saveNewDrawing(envLegacy), true)
    // Add a readable legacy row for legacy-cat AND an unrelated damaged lesson-restore intent (sets barrier.pending without blocking legacy-cat reads).
    env.kv.set(legacyKey, JSON.stringify({ drawingId: 'cat', drawingName: 'Cat', strokes: [{ path: 'M 1 1 L 2 2', width: 9, color: '#18243A', opacity: 1, mode: 'draw' }] }))
    const otherOpId = safeReplayOperationId(lessonRestoreOperationPrefix, 'bird')
    env.files.set(`${replayRoot}intents/${otherOpId}.json`, '{damaged-intent')
    env.files.set(`${replayRoot}staging/${otherOpId}/input.json`, JSON.stringify({ kind: 'lesson-restore', lessonId: 'bird' }))

    assert.ok(await env.library.readDrawing(legacyId), 'per-ID read still succeeds while unrelated lesson-restore barrier is pending')
    assert.deepEqual(await env.galleryDrawings(), [], 'gallery holds legacy-cat because barrier.pending blocks legacy migration')
    assert.equal(await env.library.isDrawingListedInGallery(legacyId), false, 'isDrawingListedInGallery reports false under pending replay barrier')

    const barrierSheet = mountDoneSheet({
      sessionId: legacyId,
      reduceMotion: false,
      readDrawing: (id) => env.library.readDrawing(id),
      isDrawingListedInGallery: (id) => env.library.isDrawingListedInGallery(id),
    })
    try {
      barrierSheet.renderShell()
      await settle(10)
      const barrierNodes = walkTree(barrierSheet.renderKeepsake())
      assert.ok(barrierNodes.some((n) => n.type === 'Text' && n.props.children === savedDrawingOnlyText), 'shows Drawing saved when pending replay barrier holds legacy-cat')
      assert.equal(barrierNodes.some((n) => n.type === 'Text' && n.props.children === savedToMyDrawingsText), false, 'does not show Saved to My drawings under pending replay barrier')
    } finally {
      barrierSheet.unmount()
    }

    // Remove legacy row so only a global barrier.all (damaged unknown intent) remains: still held.
    env.kv.delete(legacyKey)
    env.files.delete(`${replayRoot}intents/${otherOpId}.json`)
    env.files.delete(`${replayRoot}staging/${otherOpId}/input.json`)
    env.files.set(`${replayRoot}intents/unknown-damaged-op.json`, '{damaged-global-barrier')
    assert.equal(await env.library.isDrawingListedInGallery(legacyId), false, 'isDrawingListedInGallery reports false under global barrier.all')
  }

  // Case E (Nit D): non-legacy IDs short-circuit before queueing, so DoneSheet never waits behind an unrelated long write.
  {
    const { io: fastIo } = createDisk()
    const { library: fastLib, storage: fastStorage } = openLibrary(fastIo)
    const blockWrite = deferred()
    const startedWrite = deferred()
    const longWrite = fastStorage.queuePreviousWorkWrite(async () => {
      startedWrite.resolve()
      await blockWrite.promise
    })
    await startedWrite.promise

    let settled = false
    const listedPromise = fastLib.isDrawingListedInGallery('work-non-legacy-1').then((value) => {
      settled = true
      return value
    })
    await settle(4)
    assert.equal(settled, true, 'non-legacy isDrawingListedInGallery resolves immediately without waiting for an unrelated queued write')
    assert.equal(await listedPromise, true)

    blockWrite.resolve()
    await longWrite
  }
})

// ---------------------------------------------------------------------------------------------------------------
// 8. Export (Save to Photos) stays idle and never opens automatically through finish -> DoneSheet -> stamp.
await check('export stays idle through finish and DoneSheet and requires deliberate start', async () => {
  const states: string[] = []
  const initialSession = { ...blank(), sessionId: 'done-1', finishedAt: '2026-12-20T10:00:00.000Z' }
  const session = createPhotoSession(
    {
      item: drawingPhotoItem(initialSession),
      stage: async () => undefined,
      enabled: true,
    },
    (s) => states.push(s.step),
    {
      native: null,
      platform: 'ios',
      appState: () => 'active',
      tagOf: () => 1,
      setAccessibilityFocus: () => undefined,
      frame: (cb) => cb(),
    },
  )
  session.setMounted(true)
  session.setFocused(true)
  assert.deepEqual(states, [], 'mounting DoneSheet with a saved drawing never auto-opens Photos flow')
  assert.equal(session.active(), false)

  const stampedSession = { ...initialSession, stamp: 'star' as const, updatedAt: '2026-12-20T10:00:01.000Z' }
  session.updateInputs({
    item: drawingPhotoItem(stampedSession),
    stage: async () => undefined,
    enabled: true,
  })
  assert.deepEqual(states, [], 'applying a stamp never auto-opens Photos flow')
  assert.equal(session.active(), false)
  session.setMounted(false)
})

// ---------------------------------------------------------------------------------------------------------------
// 9. Loading, missing (deleted), unreadable, and failed read states on DoneSheet.
await check('DoneSheet loading, missing (deleted), unreadable and failed read states have clear next steps', async () => {
  // Loading state
  const pendingRead = deferred()
  const loadingSheet = mountDoneSheet({
    sessionId: 'loading-1',
    readDrawing: async () => { await pendingRead.promise; return null },
  })
  const loadingNodes = walkTree(loadingSheet.renderShell())
  assert.ok(loadingNodes.some((n) => n.type === 'View' && n.props.accessibilityRole === 'progressbar'), 'loading renders progressbar')
  assert.ok(loadingNodes.some((n) => n.type === 'Text' && n.props.children === 'Loading drawing…'), 'loading renders Loading drawing…')
  assert.deepEqual(loadingSheet.announced, [], 'loading does not announce Saved to My drawings')
  pendingRead.resolve()
  loadingSheet.unmount()

  // Missing (deleted) drawing: no Try again, never revives
  const missingSheet = mountDoneSheet({
    sessionId: 'deleted-1',
    readDrawing: async () => null,
  })
  missingSheet.renderShell()
  await settle(10)
  const missingNodes = walkTree(missingSheet.renderShell())
  assert.ok(missingNodes.some((n) => n.type === 'Text' && String(n.props.children).includes('isn’t here anymore')), 'missing renders missing title')
  assert.equal(missingNodes.find((n) => n.type === 'Button' && n.props.label === 'Try again'), undefined, 'deleted drawing offers no Try again')
  assert.ok(missingNodes.find((n) => n.type === 'Button' && n.props.label === 'Go back'), 'missing offers Go back')
  assert.deepEqual(missingSheet.announced, [], 'missing drawing never announces Saved to My drawings')
  missingSheet.unmount()

  // Failed read: offers Try again, and retrying loads the drawing cleanly
  let shouldFail = true
  const saved = { ...blank(), sessionId: 'retry-read-1', finishedAt: '2026-12-20T10:00:00.000Z' }
  const failedSheet = mountDoneSheet({
    sessionId: saved.sessionId,
    reduceMotion: true,
    readDrawing: async () => {
      if (shouldFail) throw new Error('EIO')
      return saved
    },
  })
  failedSheet.renderShell()
  await settle(10)
  let failedNodes = walkTree(failedSheet.renderShell())
  const retryReadBtn = failedNodes.find((n) => n.type === 'Button' && n.props.label === 'Try again')
  assert.ok(retryReadBtn, 'failed read offers Try again')
  assert.ok(failedNodes.find((n) => n.type === 'Button' && n.props.label === 'Keep drawing'), 'failed read offers Keep drawing')
  assert.deepEqual(failedSheet.announced, [], 'failed read never announces Saved to My drawings')

  shouldFail = false
  ;(retryReadBtn.props.onPress as () => void)()
  failedSheet.renderShell()
  await settle(10)
  failedNodes = walkTree(failedSheet.renderKeepsake())
  assert.ok(failedNodes.some((n) => n.type === 'Text' && n.props.children === savedToMyDrawingsText), 'retrying failed read loads Saved to My drawings')
  assert.deepEqual(failedSheet.announced, [savedToMyDrawingsAnnouncement])
  failedSheet.unmount()

  // Unreadable record offers distinct copy + Try again
  const unreadableSheet = mountDoneSheet({
    sessionId: 'corrupt-1',
    readDrawing: async () => { throw new UnreadableDrawingRecordError('corrupt') },
  })
  unreadableSheet.renderShell()
  await settle(10)
  const unreadableNodes = walkTree(unreadableSheet.renderShell())
  assert.ok(unreadableNodes.some((n) => n.type === 'Text' && n.props.children === 'This drawing couldn’t open.'), 'unreadable renders distinct title')
  assert.ok(unreadableNodes.find((n) => n.type === 'Button' && n.props.label === 'Try again'), 'unreadable offers Try again')
  unreadableSheet.unmount()
})

// ---------------------------------------------------------------------------------------------------------------
// 10. Responsive layout at 390px and 1280px in both orientations + large text.
await check('DoneSheet layout fits 390px and 1280px in both orientations and large text', () => {
  const viewports = [
    { name: '390x844 portrait phone', width: 390, height: 844 },
    { name: '844x390 landscape phone', width: 844, height: 390 },
    { name: '800x1280 portrait tablet', width: 800, height: 1280 },
    { name: '1280x800 landscape tablet', width: 1280, height: 800 },
  ]
  for (const vp of viewports) {
    for (const fontScale of [1, 2, 2.5]) {
      const layout = doneSheetLayout({ width: vp.width, height: vp.height, fontScale })
      assert.ok(layout.previewSide >= 96 && layout.previewSide <= theme.layout.keepsakePreviewMax, `${vp.name}@${fontScale}x previewSide in bounds`)
      assert.ok(layout.destinationThumbSide >= 44 && layout.destinationThumbSide <= 56, `${vp.name}@${fontScale}x destination thumb in bounds`)
      assert.ok(layout.flightDistance >= 48 && layout.flightDistance <= 120, `${vp.name}@${fontScale}x flight distance in bounds`)
      if (fontScale >= theme.layout.stackedHeaderFontScale) {
        assert.equal(layout.stackedActions, true, `${vp.name}@${fontScale}x stacks actions for large text`)
        assert.equal(layout.twoColumn, false, `${vp.name}@${fontScale}x keeps full width for large text`)
      }
    }
  }
  assert.equal(doneSheetLayout({ width: 844, height: 390, fontScale: 1 }).twoColumn, true, 'landscape phone uses two columns')
  assert.equal(doneSheetLayout({ width: 1280, height: 800, fontScale: 1 }).twoColumn, true, 'landscape tablet uses two columns')
  assert.equal(doneSheetLayout({ width: 390, height: 844, fontScale: 1 }).twoColumn, false, 'portrait phone uses single column')

  // Verify _layout.tsx expands Done sheet on landscape phone and large text too.
  const layoutSource = readFileSync(new URL('../mobile/app/_layout.tsx', import.meta.url), 'utf8')
  assert.match(layoutSource, /height < theme\.layout\.compactLandscapeHeight/, 'Done sheet expands on compact landscape phones')
  // Confirm record file helper stays aligned with drawing library checks.
  assert.equal(drawingRecordFileName('abc'), 'abc.json')
})

if (failed.length) {
  console.error(`Finish destination (#105): ${failed.length} failed\n- ${failed.join('\n- ')}`)
  process.exit(1)
}
console.log(`Finish destination (#105): ${passed.length} cases passed\n- ${passed.join('\n- ')}`)
