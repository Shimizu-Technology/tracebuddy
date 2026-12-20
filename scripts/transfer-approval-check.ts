import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

const baseline = process.argv[2]
const read = (path: string) => baseline
  ? execFileSync('git', ['show', `${baseline}:${path}`], { encoding: 'utf8' })
  : readFileSync(path, 'utf8')
const grownUps = read('mobile/src/features/home/GrownUpsScreen.tsx')
const backups = read('mobile/src/data/drawingBackup.ts')
const native = read('mobile/App.tsx')
const marker = read('mobile/src/features/ar/ARTraceScreen.tsx')
const web = read('src/App.tsx')
const worksheet = read('shared/worksheets.ts')
const webAdapter = baseline ? '' : read('src/transfers/useWebTransfer.tsx')
const nativeAdapter = baseline ? '' : read('mobile/src/features/transfers/useNativeTransfer.tsx')
const worksheetAdapter = baseline ? '' : read('mobile/src/features/transfers/nativeWorksheetTransfer.ts')

const wiringChecks: [string, boolean][] = [
  ['backup starts with a hold and a per-file decision', grownUps.includes("transferHold('Back up drawings'") && /if \(!commit\(\)\) return null\s+await Sharing\.shareAsync/.test(backups)],
  ['restore picker reads the chosen file without writing the library', grownUps.includes('pickDrawingBackup(isCurrent)') && grownUps.includes('restoreTransfer(selection)') && !backups.includes('pickAndRestoreDrawingBackup')],
  ['restore checks approval when the write reaches the head of both queues', /admitLibraryInQueue\(\)\s+if \(!commit\(\)\) return null/.test(backups)],
  ['picker and Family Activities print through approval', native.includes("requestWorksheet(tag, 'print', item)") && native.includes("onWorksheet(tag, 'print', activity)") && !native.includes('Print.printAsync')],
  ['Paper Lock marker prints through approval', marker.includes('markerTransfer.start(tag, nativeWorksheetTransfer') && !marker.includes('Print.printAsync')],
  ['picker and Family Activities share through approval', native.includes("requestWorksheet(tag, 'share', item)") && native.includes("onWorksheet(tag, 'share', activity)") && !native.includes('Sharing.shareAsync')],
  ['native print and share validate before their only OS handoff', /if \(!commit\(\)\) return\s+await Print\.printAsync/.test(worksheetAdapter) && /if \(!commit\(\)\) return\s+await Sharing\.shareAsync/.test(worksheetAdapter)],
  ['web worksheet printing and downloads route through approval', web.match(/worksheetApproval\.start\(worksheetTransfer\(/g)?.length === 4 && !web.includes('window.open(\'\', \'_blank\', \'popup')],
  ['web studio and keepsake PNG downloads go through approval', web.includes('imageApproval.start({') && web.includes('onSave={savePracticeImage}') && /if \(!commit\(\)\) return\s+const safeTitle/.test(web)],
  ['native app background and web page hiding invalidate approvals', nativeAdapter.includes("if (next !== 'active') invalidate()") && webAdapter.includes("document.addEventListener('visibilitychange', visibility)")],
  ['browser owns its ordinary print command', !/beforeprint|afterprint|window\.print\s*=/.test(web + webAdapter) && worksheet.includes('onclick="window.print()"')],
]

let failures = 0
for (const [name, passed] of wiringChecks) {
  console.log(`${passed ? 'PASS' : 'FAIL'} ${name}`)
  if (!passed) failures += 1
}
assert.equal(failures, 0, 'transfer entry point and hand-off checks')

const { TransferApproval, transferItem } = await import('../shared/transferApproval')
const { nativeEnv } = await import('./native-storage-fakes')
const { createHookRuntime, loadHookModule, stubbedModules, tick } = await import('./paper-hook-harness')
const { createSheetDismissal } = await import('../mobile/src/features/photos/sheetDismissal')
const { buildDrawingBackup } = await import('../mobile/src/data/drawingBackupModel')
type Request = import('../shared/transferApproval').TransferRequest
type Commit = import('../shared/transferApproval').TransferCommit
type Action = Request['action']
type Receipt = import('../shared/transferApproval').TransferReceipt

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

function harness(action: Action, execute?: (commit: Commit) => Promise<Receipt | void>, failure?: Request['failure']) {
  let active = true
  let count = 0
  let shownItem = transferItem('same id and date', 'the approved drawing')
  const approval = new TransferApproval(() => active)
  approval.setScope('the original screen')
  const request: Request = {
    action,
    currentItem: () => shownItem,
    prepare: () => ({
      item: shownItem, title: action, detail: 'The transfer target', confirmLabel: action,
      execute: execute ?? ((commit) => {
        if (commit()) count += 1
        assert.equal(commit(), false, 'a commitment can be consumed only once')
      }),
    }),
    failure: failure ?? (() => ({ title: 'Try again', detail: 'Start a new request.' })),
  }
  const start = () => {
    assert.equal(approval.start(request, 'the original screen'), true)
    const view = approval.snapshot()
    assert.equal(view.step, 'challenge')
    return view.question
  }
  const answer = async (question: ReturnType<typeof start>) => {
    await approval.answer(question.id, question.answer)
    const view = approval.snapshot()
    assert.equal(view.step, 'decide')
    return view
  }
  return {
    approval, request, start, answer,
    completions: () => count,
    changeItem: () => { shownItem = { ...shownItem, content: 'replacement at the same id and revision' } },
    background: () => { active = false; approval.invalidate() },
    foreground: () => { active = true },
  }
}

for (const action of ['backup', 'restore', 'print', 'share', 'download'] as const) {
  {
    const test = harness(action)
    const question = test.start()
    assert.equal(test.approval.start(test.request, 'the original screen'), false)
    const decision = await test.answer(question)
    await Promise.all([
      test.approval.confirm(decision.id, decision.decision.item),
      test.approval.confirm(decision.id, decision.decision.item),
      test.approval.answer(question.id, question.answer),
    ])
    assert.equal(test.completions(), 1, `${action}: valid double taps finish once`)
  }
  {
    const test = harness(action)
    const question = test.start()
    await test.approval.answer(question.id, question.choices.find((choice) => choice !== question.answer)!)
    await test.approval.answer(question.id, question.answer)
    assert.equal(test.approval.snapshot().step, 'notice')
    assert.equal(test.completions(), 0, `${action}: wrong answer voids that question`)
  }
  {
    const test = harness(action)
    const decision = await test.answer(test.start())
    test.approval.cancel(decision.id)
    const next = await test.answer(test.start())
    await test.approval.confirm(decision.id, decision.decision.item)
    assert.equal(test.completions(), 0, `${action}: cancel stays canceled after reopening`)
    await test.approval.confirm(next.id, next.decision.item)
    assert.equal(test.completions(), 1)
  }
  for (const interruption of ['change', 'background', 'leave', 'cancel'] as const) {
    const os = deferred<boolean>()
    let completions = 0
    const test = harness(action, async (commit) => {
      if (await os.promise && commit()) completions += 1
    })
    const decision = await test.answer(test.start())
    const processing = test.approval.confirm(decision.id, decision.decision.item)
    if (interruption === 'change') test.changeItem()
    if (interruption === 'background') {
      test.background()
      test.foreground()
    }
    if (interruption === 'leave') {
      test.approval.setScope('a different screen')
      test.approval.setScope('the original screen')
    }
    if (interruption === 'cancel') test.approval.cancel(decision.id)
    os.resolve(true)
    await processing
    assert.equal(completions, 0, `${action}: ${interruption} invalidates a delayed system result`)
  }
  {
    const test = harness(action)
    const item = transferItem('same id and date', 'the approved drawing')
    await test.approval.confirm(1, item)
    test.start()
    await test.approval.confirm(1, item)
    assert.equal(test.completions(), 0, `${action}: direct activation and an unanswered question grant nothing`)
  }
  console.log(`PASS ${action}: approve once, wrong answer, cancel and reopen, exact revision, late system result, route return, double tap and direct activation`)
}

const restoreReceipt = { title: 'Drawings restored', detail: '1 conflict, 2 skipped items, 3 missing photos.' }
const restoreError = { title: 'Could not finish restoring drawings', detail: 'Keep your backup and try again.' }
const committedCases = [
  ['interrupted restore delivers its summary', 'restore', restoreReceipt, false],
  ['interrupted restore delivers its error', 'restore', restoreError, true],
  ['Android share rejection after backgrounding delivers its error', 'share', { title: 'Could not share', detail: 'Try again.' }, true],
  ['another transfer is refused with visible progress while finishing', 'restore', null, false],
] as const
const committedFailures: unknown[] = []
for (const [name, action, receipt, reject] of committedCases) {
  const interrupted = new Error('operation interrupted')
  const os = deferred<void>()
  const test = harness(action, async (commit) => {
    assert.equal(commit(), true)
    await os.promise
    if (reject) throw interrupted
    return receipt ?? undefined
  }, (error) => {
    assert.equal(error, interrupted)
    assert.ok(receipt)
    return receipt
  })
  const decision = await test.answer(test.start())
  const processing = test.approval.confirm(decision.id, decision.decision.item)
  test.background()
  try {
    if (!receipt) {
      test.foreground()
      await Promise.resolve()
      test.approval.cancel(decision.id)
      assert.equal(test.approval.start(test.request, 'the original screen'), false)
      assert.deepEqual(test.approval.snapshot(), {
        step: 'working', id: decision.id, committed: true, title: 'Restoring drawings…',
      })
    }
    os.resolve()
    await processing
    test.foreground()
    if (receipt) {
      assert.deepEqual(test.approval.snapshot(), { step: 'notice', id: decision.id, ...receipt })
      test.approval.cancel(decision.id)
    }
    test.start()
    console.log(`PASS ${name}`)
  } catch (error) {
    console.error(`FAIL ${name}`, error)
    committedFailures.push(error)
  } finally {
    os.resolve()
    await processing
  }
}
assert.equal(committedFailures.length, 0, 'committed transfers survive interruption')

type Element = { type: unknown; props: Record<string, unknown> }
const jsx = (type: unknown, props: Element['props']): Element => ({ type, props })
const jsxRuntime = { jsx, jsxs: jsx, Fragment: 'Fragment' }
const useSyncExternalStore = <T,>(_subscribe: unknown, snapshot: () => T) => snapshot()

{
  const runtime = createHookRuntime()
  let hasFocus = false
  const document = {
    visibilityState: 'visible', hasFocus: () => hasFocus, activeElement: null as FakeElement | null,
    addEventListener() {}, removeEventListener() {},
  }
  class FakeElement {
    isConnected = true
    focus() { document.activeElement = this }
  }
  const opener = new FakeElement()
  const heading = new FakeElement()
  const dialog = {
    open: false,
    showModal() { this.open = true },
    close() { this.open = false; document.activeElement = null },
  }
  const renderElement = (type: string, props: Element['props']) => {
    const ref = props.ref as { current: unknown } | undefined
    if (ref) ref.current = type === 'dialog' ? dialog : heading
    return jsx(type, props)
  }
  const { useWebTransfer } = loadHookModule<typeof import('../src/transfers/useWebTransfer')>('src/transfers/useWebTransfer.tsx', {
    react: { ...runtime.React, useId: () => 'heading-id', useSyncExternalStore },
    'react/jsx-runtime': { ...jsxRuntime, jsx: renderElement, jsxs: renderElement },
    '../../shared/transferApproval': { TransferApproval }, './transfer.css': {},
  }, { document, window: document, HTMLElement: FakeElement })
  const render = () => runtime.render(useWebTransfer, 'image')
  const request = harness('download').request
  assert.equal(render().start(request), false, 'a visible web document without focus cannot start approval')
  hasFocus = true
  opener.focus()
  assert.equal(render().start(request), true)
  const sheet = render().sheet as Element
  assert.equal(document.activeElement, heading)
  const cancel = sheet.props.onCancel as (event: { preventDefault: () => void }) => void
  cancel({ preventDefault() {} })
  render()
  assert.equal(dialog.open, false)
  assert.equal(document.activeElement, opener, 'cancel returns web focus to the connected opener')

  assert.equal(render().start(request), true)
  const reopened = render().sheet as Element
  opener.isConnected = false
  const cancelReopened = reopened.props.onCancel as typeof cancel
  cancelReopened({ preventDefault() {} })
  render()
  assert.equal(document.activeElement, null, 'cancel skips a disconnected opener')
  runtime.unmount()
  console.log('PASS web transfer requires a focused document and restores focus to a connected opener')
}

{
  const runtime = createHookRuntime()
  const frames = new Map<number, () => void>()
  let frameSequence = 0
  let windowOrder = 0
  let watchId = ''
  let interrupt: (id: string, reason: string) => void = () => undefined
  const windowFocus = deferred<boolean>()
  const focusRequests: number[] = []
  const accessibilityFocus: number[] = []
  let appStateListener: (next: string) => void = () => undefined
  const appState = {
    currentState: 'active',
    addEventListener(_event: string, listener: typeof appStateListener) {
      appStateListener = listener
      return { remove() {} }
    },
  }
  const { transferHold, useNativeTransfer } = loadHookModule<typeof import('../mobile/src/features/transfers/useNativeTransfer')>('mobile/src/features/transfers/useNativeTransfer.tsx', {
    react: { ...runtime.React, useSyncExternalStore }, 'react/jsx-runtime': jsxRuntime,
    'expo-router': { useFocusEffect: (effect: () => () => void) => runtime.React.useEffect(effect, [effect]) },
    'react-native': { Platform: { OS: 'android' }, AppState: appState, findNodeHandle: (tag: number) => tag,
      AccessibilityInfo: { setAccessibilityFocus: (tag: number) => accessibilityFocus.push(tag) } },
    '../../../../shared/transferApproval': { TransferApproval },
    '../../../modules/tracebuddy-actions/src/TraceBuddyActions': { traceBuddyPhotoActions: {
      watch: async (id: string, tag: number) => { assert.equal(tag, 42); watchId = id; return true },
      onInterrupted: (listener: typeof interrupt) => { interrupt = listener; return () => undefined },
      whenFocused: (tag: number) => { focusRequests.push(tag); return windowFocus.promise },
    } },
    '../photos/photoSession': { nextSurfaceWatchOrder: () => ++windowOrder },
    '../photos/sheetDismissal': { createSheetDismissal }, '../photos/usePhotoSave': { photoSaveHoldMs: 1500 },
    './NativeTransferSheet': { NativeTransferSheet: 'NativeTransferSheet' },
  }, {
    requestAnimationFrame: (run: () => void) => { const id = ++frameSequence; frames.set(id, run); return id },
    cancelAnimationFrame: (id: number) => frames.delete(id),
  })
  const render = () => runtime.render(useNativeTransfer, 'native worksheet')
  const sheet = () => {
    const props = (render().sheet as Element).props as unknown as Parameters<typeof import('../mobile/src/features/transfers/NativeTransferSheet').NativeTransferSheet>[0]
    if (props.surfaceRef && typeof props.surfaceRef !== 'function' && props.state.step !== 'idle') {
      Object.assign(props.surfaceRef, { current: 42 })
    }
    return props
  }
  const frame = async () => {
    const pending = [...frames.values()]
    frames.clear()
    pending.forEach((run) => run())
    await tick()
  }
  const disabled = transferHold('Back up drawings', () => assert.fail('disabled hold started a transfer'), false)
  assert.deepEqual(disabled.accessibilityActions, [])
  assert.equal(disabled.onAccessibilityAction, undefined)
  assert.equal(disabled.onLongPress, undefined)
  assert.equal(disabled.onPress, undefined)
  console.log('PASS disabled native holds expose no activation or press handlers')

  const request = harness('share').request
  assert.equal(render().start(11, request), true)
  assert.equal(sheet().ready, false)
  await frame()
  assert.equal(sheet().ready, true)
  const previousWatch = watchId
  interrupt(watchId, 'focus')
  assert.equal(sheet().state.step, 'idle', 'notification shade cancels while Android AppState is active')
  await frame()
  assert.deepEqual(focusRequests, [], 'interruption does not move accessibility focus')

  assert.equal(render().start(12, request), true)
  sheet()
  await frame()
  interrupt(previousWatch, 'focus')
  const current = sheet()
  assert.equal(current.state.step, 'challenge', 'a late event cannot cancel a newer transfer')
  current.approval.cancel(current.state.id)
  sheet()
  await frame()
  assert.deepEqual(focusRequests, [12])
  assert.deepEqual(accessibilityFocus, [], 'a frame does not prove the opener window regained focus')
  windowFocus.resolve(true)
  await tick()
  assert.deepEqual(accessibilityFocus, [12])

  const share = deferred<void>()
  const androidWorksheets = loadHookModule<typeof import('../mobile/src/features/transfers/nativeWorksheetTransfer')>('mobile/src/features/transfers/nativeWorksheetTransfer.ts', {
    'expo-file-system/legacy': { deleteAsync: async () => undefined },
    'expo-print': { printToFileAsync: async () => ({ uri: 'file:///app/cache/worksheet.pdf' }) },
    'expo-sharing': { isAvailableAsync: async () => true, shareAsync: async () => {
      appState.currentState = 'background'
      appStateListener('background')
      await share.promise
      throw new Error('Android share rejected')
    } },
    'react-native': { Platform: { OS: 'android' } },
    '../../../../shared/transferApproval': { transferItem },
    '../../../printUtils': { isDismissedPrintSheet: () => false },
  })
  assert.equal(render().start(13, androidWorksheets.nativeWorksheetTransfer('share', 'fish', 'Fish worksheet', '<svg/>')), true)
  sheet()
  await frame()
  const question = sheet()
  assert.equal(question.state.step, 'challenge')
  await question.approval.answer(question.state.id, question.state.question.answer)
  const decision = sheet()
  assert.equal(decision.state.step, 'decide')
  const sharing = decision.approval.confirm(decision.state.id, decision.state.decision.item)
  await tick()
  assert.equal(appState.currentState, 'background')
  assert.equal(sheet().state.step, 'idle', 'a backgrounded Android screen presents no sheet')
  share.resolve()
  await sharing
  assert.equal(sheet().state.step, 'idle')
  appState.currentState = 'active'
  appStateListener('active')
  const notice = sheet().state
  assert.equal(notice.step, 'notice')
  assert.match(notice.title, /could not share/i)
  runtime.unmount()
  console.log('PASS Android watches the modal, waits for the opener window, and shows native share failure on return')
}

{
  const runtime = createHookRuntime()
  const picker = deferred<void>()
  let opened = 0
  let finishing = false
  let preventsBack = false
  const { default: GrownUpsScreen } = loadHookModule<typeof import('../mobile/src/features/home/GrownUpsScreen')>('mobile/src/features/home/GrownUpsScreen.tsx', stubbedModules({
    react: runtime.React, 'react/jsx-runtime': jsxRuntime,
    'expo-router': { useFocusEffect: (effect: () => () => void) => runtime.React.useEffect(effect, [effect]) },
    'expo-router/react-navigation': { usePreventRemove: (busy: boolean) => { preventsBack = busy } },
    'react-native': { StyleSheet: { create: (styles: unknown) => styles }, Platform: { OS: 'android' },
      useWindowDimensions: () => ({ width: 390, height: 844 }) },
    '../../data/artistLevel': { readArtistLevel: async () => null },
    '../../data/drawingBackup': { pickDrawingBackup: async (isCurrent: () => boolean) => {
      opened += 1
      await picker.promise
      assert.equal(isCurrent(), false, 'cancel invalidates the in-flight file choice')
      return null
    } },
    '../transfers/useNativeTransfer': { useNativeTransfer: () => ({ finishing, sheet: null }), transferHold: () => ({}) },
    '../../ui/theme': { theme: { colors: {}, space: {}, sample: {} } },
  }))
  function elements(tree: unknown): Element[] {
    if (Array.isArray(tree)) return tree.flatMap(elements)
    if (!tree || typeof tree !== 'object' || !('props' in tree)) return []
    const element = tree as Element
    return [element, ...elements(element.props.children)]
  }
  const control = (label: string) => {
    const match = elements(runtime.render(GrownUpsScreen)).find(({ props }) => props.label === label)
    assert.ok(match, label)
    return match.props
  }
  const activate = (label: string, handler: 'onConfirm' | 'onPress') => (control(label)[handler] as () => void)()
  activate('Open grown-up settings', 'onConfirm')
  activate('Choose backup file', 'onPress')
  activate('Cancel file choice', 'onPress')
  assert.equal(control('Choose backup file').disabled, true)
  assert.ok(elements(runtime.render(GrownUpsScreen)).some(({ props }) => props.children === 'Finishing the file choice…'))
  assert.equal(opened, 1)
  picker.resolve()
  await tick()
  assert.equal(control('Choose backup file').disabled, false)
  finishing = true
  assert.equal(control('Choose backup file').disabled, true)
  assert.equal(control('Back up drawings').disabled, true)
  assert.equal(preventsBack, true, 'Grown-ups prevents route removal while a committed transfer finishes')
  runtime.unmount()
  console.log('PASS Grown-ups shows a cancelled picker settling and prevents Back while finishing')
}

const fixture = await buildDrawingBackup({
  drawings: [], progress: { version: 1, completedLessonIds: [], stepByLessonId: {} },
  artFavorites: ['fish'], legacyFavorites: [],
}, (uri) => uri, async () => { throw new Error('No photos were selected') })
const device = nativeEnv()
const data = device.backupModule(JSON.stringify(fixture))
const selected = await data.pickDrawingBackup(() => true)
assert.ok(selected)
assert.match(selected.date, /2026/)
assert.equal(selected.backup.drawings.length, 0)
assert.deepEqual([...device.kv], [], 'choosing a valid file does not import even its favorites')
assert.equal(await data.restoreDrawingBackup(selected.backup, () => false), null)
assert.deepEqual([...device.kv], [], 'a stale restore at the real write boundary imports nothing')
assert.ok(await data.restoreDrawingBackup(selected.backup, () => true))
assert.ok(device.log.some((operation) => operation.includes('fish')), 'approved restore imports the selected contents')
assert.equal([...device.files.keys()].some((key) => key.includes('/picked-')), false)

const picker = deferred<void>()
device.faults.pickerGate = picker.promise
let picking = true
const latePick = data.pickDrawingBackup(() => picking)
picking = false
picker.resolve()
assert.equal(await latePick, null, 'a late document result after cancel does not restore the selection')

const access = deferred<boolean>()
device.faults.shareAccessGate = access.promise
const prepared = await data.prepareDrawingBackup({ width: 370, height: 564 })
const backup = data.sharePreparedBackup(prepared, () => false)
access.resolve(true)
assert.equal(await backup, null, 'real backup code checks the revoked approval after sharing availability and file IO')
assert.equal(device.shared.length, 0)
assert.equal([...device.files.keys()].some((key) => key.includes('/drawing-backup-')), false, 'stale backup removes its app-cache copy')
assert.ok(await data.sharePreparedBackup(prepared, () => true))
assert.deepEqual(device.shared, [prepared.json], 'only the approved immutable backup reaches the share sheet')

const pdf = deferred<{ uri: string }>()
const effects: string[] = []
const worksheets = loadHookModule<typeof import('../mobile/src/features/transfers/nativeWorksheetTransfer')>('mobile/src/features/transfers/nativeWorksheetTransfer.ts', {
  'expo-file-system/legacy': { deleteAsync: async () => { effects.push('cleanup') } },
  'expo-print': { printAsync: async () => { effects.push('print') }, printToFileAsync: () => pdf.promise },
  'expo-sharing': { isAvailableAsync: async () => true, shareAsync: async () => { effects.push('share') } },
  'react-native': { Platform: { OS: 'ios' } },
  '../../../../shared/transferApproval': { transferItem },
  '../../../printUtils': { isDismissedPrintSheet: () => false },
})
const share = await worksheets.nativeWorksheetTransfer('share', 'fish', 'Fish worksheet', '<svg/>').prepare()
const latePDF = share.execute(() => false)
pdf.resolve({ uri: 'file:///app/cache/worksheet.pdf' })
await latePDF
assert.deepEqual(effects, ['cleanup'])
const print = await worksheets.nativeWorksheetTransfer('print', 'fish', 'Fish worksheet', '<svg/>').prepare()
await print.execute(() => false)
await print.execute(() => true)
await share.execute(() => true)
assert.deepEqual(effects, ['cleanup', 'cleanup', 'print', 'cleanup', 'share', 'cleanup'])
console.log('PASS production handoffs: document selection and cleanup, read-only summary, restore write admission, backup cache cleanup, native print and PDF sharing')
