import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import ts from 'typescript'
import { mock } from 'node:test'
import * as localClearAdmission from '../mobile/src/data/localClearAdmission'
import * as privacyNotes from '../mobile/src/features/home/privacyNotes'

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
  ['backup starts with a hold and a per-file decision', grownUps.includes("transferHold('Back up drawings'") && /if \(!isCurrent\(\)\) return null\s+const epoch = nativeFileTransfers.transferEpoch\(\)\s+if \(!commit\(\)\) return null\s+handedOff = await nativeFileTransfers\.shareFile/.test(backups)],
  ['restore picker reads the chosen file without writing the library', grownUps.includes('pickDrawingBackup(isCurrent)') && grownUps.includes('restoreTransfer(selection)') && !backups.includes('pickAndRestoreDrawingBackup')],
  ['restore checks approval when the write reaches the head of both queues', /admitLibraryInQueue\(\)\s+if \(!commit\(\)\) return null/.test(backups)],
  ['picker and Family Activities print through approval', native.includes("requestWorksheet(tag, 'print', item)") && native.includes("onWorksheet(tag, 'print', activity)") && !native.includes('Print.printAsync')],
  ['Paper Lock marker prints through approval', marker.includes('markerTransfer.start(tag, nativeWorksheetTransfer') && !marker.includes('Print.printAsync')],
  ['picker and Family Activities share through approval', native.includes("requestWorksheet(tag, 'share', item)") && native.includes("onWorksheet(tag, 'share', activity)") && !native.includes('Sharing.shareAsync')],
  ['native print and share submit only after approval and carry the epoch to the native gate', /if \(!isCurrent\(\) \|\| !commit\(\)\) return\s+if \(action === 'print'\) await nativeFileTransfers\.printFile\(epoch/.test(worksheetAdapter) && worksheetAdapter.includes('await nativeFileTransfers.shareFile(epoch')],
  ['web worksheet printing and downloads route through approval', web.match(/worksheetApproval\.start\(worksheetTransfer\(/g)?.length === 4 && !web.includes('window.open(\'\', \'_blank\', \'popup')],
  ['web studio and keepsake PNG downloads go through download approval', /imageApproval\.start\(\{\s*action: 'download'/.test(web) && web.includes('onSave={savePracticeImage}') && /if \(!commit\(\)\) return\s+const safeTitle/.test(web)],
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
const localSettings = await import('../mobile/src/data/localSettings')
const storageKeys = await import('../mobile/src/data/storageKeys')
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
    foreground: () => { active = true; approval.resume?.() },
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

{
  const write = deferred<void>()
  const test = harness('restore', async (commit) => {
    assert.ok(commit())
    await write.promise
    return restoreReceipt
  })
  const decision = await test.answer(test.start())
  const restoring = test.approval.confirm(decision.id, decision.decision.item)
  test.approval.clear()
  assert.equal(test.approval.snapshot().step, 'idle', 'Clear dismisses the old transfer immediately')
  write.resolve()
  await restoring
  test.approval.setScope(null)
  test.approval.setScope('the original screen')
  assert.equal(test.approval.snapshot().step, 'idle', 'a completed old restore never reopens a receipt after Clear')
}

{
  let executed = false
  const test = harness('print', async () => { executed = true })
  const decision = await test.answer(test.start())
  const stop = test.approval.subscribe(() => {
    if (test.approval.snapshot().step === 'working') test.approval.clear()
  })
  await test.approval.confirm(decision.id, decision.decision.item)
  stop()
  assert.equal(executed, false, 'revocation in a synchronous subscriber prevents staging from starting')
}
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

const round2Failures: unknown[] = []
async function round2(name: string, run: () => Promise<void> | void) {
  try {
    await run()
    console.log(`PASS ${name}`)
  } catch (error) {
    console.error(`FAIL ${name}: ${(error as Error).message}`)
    round2Failures.push(error)
  }
}

await round2('both web worksheet SVG entry points use download approval', () => {
  assert.equal(web.match(/worksheetApproval\.start\(worksheetTransfer\('download',/g)?.length, 2)
})

async function commitTransfer(action: Action, receipt: Receipt, rejects = false) {
  const os = deferred<void>()
  const test = harness(action, async (commit) => {
    assert.equal(commit(), true)
    await os.promise
    assert.equal(commit(), false, 'a retired grant stays spent')
    if (rejects) throw new Error(receipt.title)
    return receipt
  }, () => receipt)
  const decision = await test.answer(test.start())
  const processing = test.approval.confirm(decision.id, decision.decision.item)
  await Promise.resolve()
  return {
    ...test, id: decision.id,
    async finish() {
      os.resolve()
      await processing
    },
  }
}

const printError = { title: 'Could not print', detail: 'Try again.' }
const transientCases = [
  ['web popup blocked, then Back to home', 'print', null, true, { title: 'The worksheet did not open', detail: 'Allow pop-ups and try again.' }],
  ['web popup blocked, then activity or filter changes', 'print', 'another activity or filter', true, printError],
  ['late native worksheet share error after switching to another activity', 'share', 'activity:two', false, printError],
  ['late native worksheet print error after switching to the picker', 'print', 'picker', false, printError],
  ['late marker print error after switching to Surface Lock', 'print', null, false, printError],
  ['marker print error before entering Child Mode', 'print', null, true, printError],
] as const
for (const [name, action, nextScope, doneBeforeLeaving, receipt] of transientCases) {
  await round2(name, async () => {
    const test = await commitTransfer(action, receipt, !doneBeforeLeaving)
    if (doneBeforeLeaving) {
      await test.finish()
      assert.equal(test.approval.snapshot().step, 'notice')
    }
    test.approval.setScope(nextScope)
    await test.finish()
    assert.equal(test.approval.snapshot().step, 'idle', 'the handoff result never overlays the changed scope')
    test.approval.setScope('the original screen')
    assert.equal(test.approval.snapshot().step, 'idle', 'returning cannot resurrect a dropped result')
    test.start()
  })
}

for (const [receipt, rejects] of [[restoreReceipt, false], [restoreError, true]] as const) {
  await round2(`${receipt.title} waits behind the Grown-ups gate and is presented once`, async () => {
    const test = await commitTransfer('restore', receipt, rejects)
    test.background()
    await test.finish()
    test.approval.setScope(null)
    test.foreground()
    assert.equal(test.approval.snapshot().step, 'idle', 'locked Grown-ups shows no restore result')
    test.approval.setScope('another screen')
    assert.equal(test.approval.snapshot().step, 'idle')
    test.approval.setScope('the original screen')
    assert.deepEqual(test.approval.snapshot(), { step: 'notice', id: test.id, ...receipt })
    test.approval.setScope(null)
    test.approval.setScope('the original screen')
    assert.equal(test.approval.snapshot().step, 'idle', 'a shown receipt is consumed even if the route closes it')
  })
}

for (const [receipt, rejects] of [[restoreReceipt, false], [restoreError, true]] as const) {
  await round2(`${receipt.title} on screen survives a brief trip out of the app until it is closed`, async () => {
    const test = await commitTransfer('restore', receipt, rejects)
    await test.finish()
    assert.deepEqual(test.approval.snapshot(), { step: 'notice', id: test.id, ...receipt })
    test.background()
    test.foreground()
    assert.deepEqual(test.approval.snapshot(), { step: 'notice', id: test.id, ...receipt }, 'Control Center or a call banner does not dismiss it')
    test.approval.cancel(test.id)
    assert.equal(test.approval.snapshot().step, 'idle')
    test.background()
    test.foreground()
    assert.equal(test.approval.snapshot().step, 'idle', 'once closed it does not come back')
    test.start()
  })
}

await round2('a newer transfer replaces an older pending restore receipt', async () => {
  const test = await commitTransfer('restore', restoreReceipt)
  test.approval.setScope('a different screen')
  await test.finish()
  assert.equal(test.approval.start({ ...test.request, action: 'backup' }, 'a different screen'), true)
  test.approval.setScope('the original screen')
  assert.equal(test.approval.snapshot().step, 'idle')
})

await round2('a timed-out restore that finishes before leaving waits for another unlock', async () => {
  mock.timers.enable({ apis: ['setTimeout'] })
  const test = await commitTransfer('restore', restoreError, true)
  try {
    mock.timers.tick(12_000)
    test.approval.cancel(test.id)
    await test.finish()
    assert.equal(test.approval.snapshot().step, 'idle')
    test.background()
    test.foreground()
    assert.equal(test.approval.snapshot().step, 'idle', 'returning to the foreground is not a fresh unlock')
    test.approval.setScope(null)
    test.approval.setScope('the original screen')
    assert.deepEqual(test.approval.snapshot(), { step: 'notice', id: test.id, ...restoreError })
  } finally {
    await test.finish()
    mock.timers.reset()
  }
})

for (const action of ['restore', 'share', 'print'] as const) {
  await round2(`a hanging ${action} can be left after 12 seconds`, async () => {
    mock.timers.enable({ apis: ['setTimeout'] })
    const test = await commitTransfer(action, action === 'restore' ? restoreReceipt : printError, action !== 'restore')
    try {
      mock.timers.tick(11_999)
      test.approval.cancel(test.id)
      const before = test.approval.snapshot()
      assert.equal(before.step, 'working', 'the committed transfer cannot close before the timeout')
      assert.equal('exit' in before, false)
      mock.timers.tick(1)
      const after = test.approval.snapshot()
      assert.equal(after.step, 'working')
      assert.ok('exit' in after && after.exit, 'the timeout exposes status and an exit action')
      test.approval.cancel(test.id)
      assert.equal(test.approval.snapshot().step, 'idle', 'leaving retires the working sheet')
      if (action === 'restore') {
        for (const next of ['restore', 'backup'] as const) {
          assert.equal(test.approval.start({ ...test.request, action: next }, 'the original screen'), false, `a live write blocks ${next}`)
        }
        test.approval.setScope('another screen')
        await test.finish()
        assert.equal(test.approval.snapshot().step, 'idle', 'late restore does not open on another screen')
        test.approval.setScope('the original screen')
        assert.deepEqual(test.approval.snapshot(), { step: 'notice', id: test.id, ...restoreReceipt })
        test.approval.cancel(test.id)
        test.start()
      } else {
        test.approval.setScope('another screen')
        assert.equal(test.approval.start(test.request, 'another screen'), true)
        const newer = test.approval.snapshot()
        await test.finish()
        assert.deepEqual(test.approval.snapshot(), newer, 'late handoff cannot change the newer approval')
      }
    } finally {
      await test.finish()
      mock.timers.reset()
    }
  })
}

type Element = { type: unknown; props: Record<string, unknown> }
const jsx = (type: unknown, props: Element['props']): Element => ({ type, props })
const jsxRuntime = { jsx, jsxs: jsx, Fragment: 'Fragment' }
const useSyncExternalStore = <T,>(_subscribe: unknown, snapshot: () => T) => snapshot()

function elements(tree: unknown): Element[] {
  if (Array.isArray(tree)) return tree.flatMap(elements)
  if (!tree || typeof tree !== 'object' || !('props' in tree)) return []
  const element = tree as Element
  return [element, ...elements(element.props.children)]
}

// Grown-ups' "Where drawings are kept" (#112). The expected words are written out here, not read from privacyNotes.ts.
const expectedPrivacyNotes = [
  'Drawings, photos you pick, and lesson progress stay on this device. TraceBuddy has no accounts and sends nothing to us.',
  'Delete and Start over move a drawing to Recently Deleted. It stays there with no time limit until a grown-up brings it back or removes it for good, or until Clear all.',
  'Photos work a little differently. Photos you pick from now on are stored without location data or camera details. Earlier photos are cleaned on this device, and anything backed up or saved to Photos from TraceBuddy is cleaned first. Start over on a page with only a chosen photo, and nothing drawn, keeps the photo on the page, so nothing goes to Recently Deleted. If a drawing’s photo goes missing, the drawing may come back with only its marks, or not at all.',
  'Remove for good takes a drawing out of Recently Deleted. A copy already brought back stays in My drawings, and a photo another drawing uses stays with that drawing. Unused photos can take longer to clear; TraceBuddy tries again later.',
  'Draw it again keeps the finished picture in My drawings and starts the lesson at the first step. Bringing back an older lesson drawing puts it back in the lesson, at its own step, if nothing new is drawn there and the lesson is still at that step or the first step. Otherwise it comes back as a separate picture in My drawings, or as a matching picture already there.',
  'A backup can hold your child’s drawings and the photos in them, and it isn’t encrypted. Once a backup, a copy saved to Photos, or anything you share or print leaves TraceBuddy, removing a drawing or using Clear all doesn’t change it. Restoring an older backup can bring back a drawing you removed.',
  'Clear all removes TraceBuddy’s drawings, photos, settings and Recently Deleted on this device, with two limits. If the device won’t erase some repair files (the files TraceBuddy uses to bring drawings back and finish interrupted changes), TraceBuddy moves them out of reach, tells you, and tries again each time it opens. If some photo previews can’t be cleared, TraceBuddy tells you; deleting the app removes them.',
]
const expectedReefNote = 'The reef stays on this device. Approved paper pictures in the reef can be included in iCloud or computer backups. Clear all empties the reef too.'
const expectedStoredPostcardsNote = 'Paper pictures from the reef are still on this device, and they can be included in iCloud or computer backups. A grown-up can find them in Recently Deleted, and Clear all removes them.'
const expectedStoredReefFilesNote = 'Reef files, which can include paper pictures, are still on this device, and they can be included in iCloud or computer backups. A grown-up can find them in Recently Deleted, and Clear all removes them.'
const expectedPaperNote = 'The reef keeps just the page a grown-up approves. Postcards made in the reef go to Recently Deleted when removed. Drawing backups leave reef postcards out.'

/** The texts in Grown-ups' privacy section as rendered, or null when the section isn't on screen. */
function renderedPrivacyNotes(tree: unknown) {
  const all = elements(tree)
  const section = all.find(({ props }) => Array.isArray(props.children)
    && (props.children as unknown[]).some((child) => (child as Element | null)?.props?.children === 'Where drawings are kept'))
  if (!section) {
    const notes = [...expectedPrivacyNotes, expectedReefNote, expectedStoredPostcardsNote, expectedStoredReefFilesNote, expectedPaperNote]
    assert.equal(all.some(({ props }) => typeof props.children === 'string' && notes.includes(props.children)), false,
      'a privacy note renders outside its section')
    return null
  }
  return elements(section.props.children).map(({ props }) => props.children).filter((text) => text !== 'Where drawings are kept')
}

type PaperNative = 'both' | 'no review module' | 'no camera coordinator'
/** The real paperReviewNative.ts over a native side that has the review module, the camera coordinator, or both. */
function loadPaperReviewNative(native: PaperNative) {
  const review = { syntheticAllowed: () => false, addListener: () => ({ remove: () => undefined }) }
  const file = 'mobile/src/features/reef/paperReviewNative.ts'
  const { outputText } = ts.transpileModule(readFileSync(file, 'utf8'), { fileName: file, compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } })
  const modules = stubbedModules({
    '../../../modules/tracebuddy-ar/src/TraceBuddyARModule': { hasTraceBuddyCamera: () => native !== 'no camera coordinator' },
    '../../../modules/tracebuddy-ar/src/TraceBuddyPaperReview': { paperReviewModule: native === 'no review module' ? null : review },
  }) as Record<string, unknown>
  const module = { exports: {} as typeof import('../mobile/src/features/reef/paperReviewNative') }
  new Function('require', 'module', 'exports', outputText)((name: string) => modules[name], module, module.exports)
  return module.exports
}

await round2('paper review is available only with both the iOS review module and the camera coordinator, and its port agrees', () => {
  for (const [native, available] of [['both', true], ['no review module', false], ['no camera coordinator', false]] as const) {
    const real = loadPaperReviewNative(native)
    assert.equal(real.paperReviewAvailable(), available, native)
    assert.equal(real.createPaperReviewPort(async () => null) !== null, available, `${native}: the port opens exactly where the note says it can`)
  }
})

await round2('Grown-ups shows exactly the privacy notes this build can back, only after the grown-up check', async () => {
  const cases: { reef: boolean; paper: boolean; native: PaperNative; extra: string[]; postcards?: false | 'pictures' | 'files' }[] = [
    { reef: false, paper: false, native: 'both', extra: [] },
    // Production pins the reef off, but postcards from an earlier reef build can still be on the device (#248).
    { reef: false, paper: false, native: 'both', postcards: 'pictures', extra: [expectedStoredPostcardsNote] },
    // Anything besides PNGs there (a staging folder, a file it doesn't recognise, a scene it can't read): "reef files".
    { reef: false, paper: false, native: 'both', postcards: 'files', extra: [expectedStoredReefFilesNote] },
    { reef: true, paper: false, native: 'both', postcards: 'pictures', extra: [expectedReefNote] },
    { reef: true, paper: false, native: 'both', postcards: 'files', extra: [expectedReefNote] },
    { reef: false, paper: true, native: 'both', extra: [] },
    { reef: true, paper: false, native: 'both', extra: [expectedReefNote] },
    { reef: true, paper: true, native: 'both', extra: [expectedReefNote, expectedPaperNote] },
    // Android, or a build without the native pieces: paper review can't open, so its note stays out.
    { reef: true, paper: true, native: 'no review module', extra: [expectedReefNote] },
    { reef: true, paper: true, native: 'no camera coordinator', extra: [expectedReefNote] },
  ]
  for (const { reef, paper, native, extra, postcards = false } of cases) {
    const label = `reef ${reef}, paper ${paper}, ${native}, stored postcards ${postcards}`
    const runtime = createHookRuntime()
    let transfer = { finishing: false, restoring: false, sheet: null }
    let clearPhase: 'ready' | 'clearing' = 'ready'
    const { useClearConfirmation } = loadHookModule<typeof import('../mobile/src/features/home/useClearConfirmation')>('mobile/src/features/home/useClearConfirmation.ts', stubbedModules({
      react: runtime.React, 'react/jsx-runtime': jsxRuntime,
      'react-native': { AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) } },
    }))
    const { default: GrownUpsScreen } = loadHookModule<typeof import('../mobile/src/features/home/GrownUpsScreen')>('mobile/src/features/home/GrownUpsScreen.tsx', stubbedModules({
      react: { ...runtime.React, useSyncExternalStore }, 'react/jsx-runtime': jsxRuntime,
      'expo-router': { useFocusEffect: (effect: () => () => void) => runtime.React.useEffect(effect, [effect]) },
      'expo-router/react-navigation': { usePreventRemove: () => undefined },
      'react-native': { StyleSheet: { create: (styles: unknown) => styles }, Platform: { OS: 'ios' },
        useWindowDimensions: () => ({ width: 390, height: 844 }) },
      '../../data/artistLevel': { readArtistLevel: async () => null },
      '../../data/localClear': { localClearState: () => ({ phase: clearPhase }), runLocalClear: async () => undefined },
      './ClearLocalWork': { ClearLocalWork: 'ClearLocalWork', LocalClearProgress: 'LocalClearProgress' },
      './privacyNotes': privacyNotes,
      '../../devKit': { reefEnabled: reef, reefPaperEnabled: reef && paper },
      '../reef/LegacyReefRepair': { LegacyReefRepair: 'LegacyReefRepair' },
      '../reef/paperReviewNative': loadPaperReviewNative(native),
      '../../data/reefScene': { hasStoredPostcards: async () => postcards },
      './useClearConfirmation': { useClearConfirmation },
      '../transfers/useNativeTransfer': { useNativeTransfer: () => transfer, transferHold: () => ({}) },
      '../../ui/theme': { theme: { colors: {}, space: {}, sample: {} } },
    }))
    try {
      assert.equal(renderedPrivacyNotes(runtime.render(GrownUpsScreen)), null, `${label}: hidden before the grown-up check`)
      assert.ok(!elements(runtime.render(GrownUpsScreen)).some(({ type }) => type === 'LegacyReefRepair'), 'legacy reef repair stays behind the grown-up check')
      const unlock = elements(runtime.render(GrownUpsScreen)).find(({ props }) => props.label === 'Open grown-up settings')
      assert.ok(unlock, label)
      ;(unlock.props.onConfirm as () => void)()
      for (let turn = 0; turn < 20; turn += 1) await Promise.resolve()
      assert.deepEqual(renderedPrivacyNotes(runtime.render(GrownUpsScreen)), [...expectedPrivacyNotes, ...extra], label)
      assert.equal(elements(runtime.render(GrownUpsScreen)).some(({ type }) => type === 'LegacyReefRepair'), reef,
        'only an unlocked, reef-enabled grown-up can access the repair')
      if (reef) {
        const repair = () => elements(runtime.render(GrownUpsScreen)).find(({ type }) => type === 'LegacyReefRepair')
        assert.equal(repair()?.props.disabled, false)
        transfer = { ...transfer, finishing: true }
        assert.equal(repair()?.props.disabled, true, 'a finishing transfer disables reef reset')
        transfer = { ...transfer, finishing: false, restoring: true }
        assert.equal(repair()?.props.disabled, true, 'a running restore disables reef reset')
        transfer = { ...transfer, restoring: false }
        clearPhase = 'clearing'
        assert.equal(repair(), undefined, 'the reef reset cannot be used during Clear all')
        clearPhase = 'ready'
        assert.equal(repair()?.props.disabled, false, 'the reef reset is available again after Clear all settles')
      }
    } finally {
      runtime.unmount()
    }
  }
})

await round2('native working sheet renders Close and allows hardware Back and Escape after the timeout', async () => {
  const runtime = createHookRuntime()
  const { NativeTransferSheet } = loadHookModule<typeof import('../mobile/src/features/transfers/NativeTransferSheet')>('mobile/src/features/transfers/NativeTransferSheet.tsx', {
    react: runtime.React, 'react/jsx-runtime': jsxRuntime,
    'react-native': {
      AccessibilityInfo: {}, StyleSheet: { create: (styles: unknown) => styles },
      ActivityIndicator: 'ActivityIndicator', Modal: 'Modal', ScrollView: 'ScrollView', View: 'View',
    },
    'react-native-safe-area-context': { SafeAreaView: 'SafeAreaView' },
    '../../../KeepsakeEscape': { __esModule: true, default: 'Escape' },
    '../photos/sheetFocus': { createSheetFocus: () => ({ committed() {}, unmounted() {}, shown() {} }) },
    '../../ui/Button': { Button: 'Button' }, '../../ui/Text': { Text: 'Text' },
    '../../ui/theme': { theme: { colors: {}, space: {} } },
  }, { requestAnimationFrame() {}, cancelAnimationFrame() {} })
  for (const control of ['Close', 'hardware Back', 'Escape'] as const) {
    mock.timers.enable({ apis: ['setTimeout'] })
    const test = await commitTransfer('share', printError, true)
    const render = () => elements(runtime.render(NativeTransferSheet, {
      state: test.approval.snapshot(), approval: test.approval, surfaceRef: null, ready: true, onDismiss() {},
    }))
    function dismiss() {
      const tree = render()
      if (control === 'Close') {
        const close = tree.find(({ props }) => props.label === 'Close')
        assert.ok(close, 'Close button appears after the timeout')
        ;(close.props.onPress as () => void)()
      } else {
        const elt = tree.find(({ type }) => type === (control === 'hardware Back' ? 'Modal' : 'Escape'))
        assert.ok(elt)
        ;(elt.props[control === 'hardware Back' ? 'onRequestClose' : 'onEscape'] as () => void)()
      }
    }
    try {
      if (control !== 'Close') dismiss()
      assert.equal(test.approval.snapshot().step, 'working')
      mock.timers.tick(12_000)
      assert.ok(render().some(({ props }) => props.children === 'Sharing didn’t finish. You can close this.'), 'the sheet explains the timed-out share')
      dismiss()
      assert.equal(test.approval.snapshot().step, 'idle', control)
      await test.finish()
      assert.equal(test.approval.snapshot().step, 'idle', `${control} drops the late handoff error`)
    } finally {
      await test.finish()
      mock.timers.reset()
    }
  }
  runtime.unmount()
})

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
  const render = (scope: string | null = 'image') => runtime.render(useWebTransfer, scope)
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
  await round2('web hook closes an actual blocked worksheet popup on Back', async () => {
    const { worksheetTransfer } = loadHookModule<typeof import('../src/transfers/worksheetTransfer')>('src/transfers/worksheetTransfer.ts', {
      '../drawings': { buildWorksheetHtml: () => '<html/>', buildWorksheetSvg: () => '<svg/>' },
      '../../shared/transferApproval': { transferItem },
    }, { window: { open: () => null } })
    const drawing = { id: 'fish', name: 'Fish' } as Parameters<typeof worksheetTransfer>[1]
    assert.equal(render().start(worksheetTransfer('print', drawing)), true)
    const choices = elements(render().sheet).filter(({ type, props }) => type === 'button' && typeof props.children === 'number')
    const question = elements(render().sheet).find(({ props }) => props.className === 'transfer-question')
    const sum = String(question?.props.children).match(/\d+/g)?.reduce((total, term) => total + Number(term), 0)
    const correct = choices.find(({ props }) => props.children === sum)
    assert.ok(correct)
    ;(correct.props.onClick as () => void)()
    await tick()
    const confirm = elements(render().sheet).find(({ props }) => props.children === 'Open printable worksheet')
    assert.ok(confirm)
    ;(confirm.props.onClick as () => void)()
    await tick()
    assert.ok(elements(render().sheet).some(({ props }) => props.children === 'The worksheet did not open'))
    render(null)
    render(null)
    assert.equal(dialog.open, false, 'Back to Home closes the blocked-popup notice')
  })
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
    '../../data/localClearAdmission': localClearAdmission,
    '../../data/nativeStorage': { readPendingRestoreReceipt: async () => null, writePendingRestoreReceipt: async () => true, clearPendingRestoreReceipt: async () => true, revokePendingRestoreReceipt: async () => true },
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
  let scope: string | null = 'activity:fish'
  const render = () => runtime.render(useNativeTransfer, scope)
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
    '../../data/nativeStorage': { previousWorkStorage: { queuePreviousWorkWrite: async (run: () => Promise<unknown>) => run() } },
    'expo-print': { printToFileAsync: async () => ({ uri: 'file:///app/cache/worksheet.pdf' }) },
    'expo-sharing': { isAvailableAsync: async () => true },
    '../../../modules/tracebuddy-actions/src/TraceBuddyActions': { nativeFileTransfers: { transferEpoch: () => 0, shareFile: async () => {
      appState.currentState = 'background'
      appStateListener('background')
      await share.promise
      throw new Error('Android share rejected')
    } } },
    'react-native': { Platform: { OS: 'android' } },
    '../../../../shared/transferApproval': { transferItem },
    '../../data/localClearAdmission': localClearAdmission,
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
  await round2('native hook drops the Android share notice when switching from activity to picker', () => {
    scope = 'picker'
    sheet()
    assert.equal(sheet().state.step, 'idle')
  })
  await round2('Clear closes a mounted worksheet challenge and requires a fresh request', async () => {
    assert.equal(render().start(null, request), true)
    const old = sheet()
    assert.equal(old.state.step, 'challenge')
    localClearAdmission.closeLocalWork(() => undefined)
    localClearAdmission.reopenLocalWork()
    assert.equal(sheet().state.step, 'idle')
    await old.approval.answer(old.state.id, old.state.question.answer)
    assert.equal(sheet().state.step, 'idle')
    assert.equal(render().start(null, request), true)
  })
  runtime.unmount()
  console.log('PASS Android watches the modal, waits for the opener window, and shows native share failure on return')
}

await round2('the native backup hook keeps the write and receipt across a Grown-ups remount', async () => {
  const mount = () => {
    const runtime = createHookRuntime()
    const hook = loadHookModule<typeof import('../mobile/src/features/transfers/useNativeTransfer')>('mobile/src/features/transfers/useNativeTransfer.tsx', {
      react: { ...runtime.React, useSyncExternalStore }, 'react/jsx-runtime': jsxRuntime,
      'expo-router': { useFocusEffect: (effect: () => () => void) => runtime.React.useEffect(effect, [effect]) },
      'react-native': { Platform: { OS: 'android' }, AppState: {
        currentState: 'active', addEventListener: () => ({ remove() {} }),
      } },
      '../../../../shared/transferApproval': { TransferApproval },
      '../../data/localClearAdmission': localClearAdmission,
      '../../data/nativeStorage': { readPendingRestoreReceipt: async () => null, writePendingRestoreReceipt: async () => true, clearPendingRestoreReceipt: async () => true, revokePendingRestoreReceipt: async () => true },
      '../../../modules/tracebuddy-actions/src/TraceBuddyActions': {},
      '../photos/photoSession': {}, '../photos/sheetDismissal': { createSheetDismissal },
      '../photos/usePhotoSave': { photoSaveHoldMs: 1500 }, './NativeTransferSheet': { NativeTransferSheet: 'NativeTransferSheet' },
    }, { requestAnimationFrame: () => 1, cancelAnimationFrame() {} })
    const render = (scope: string | null, approval = hook.drawingBackupApproval) => {
      const result = runtime.render(hook.useNativeTransfer, scope, approval)
      const { state } = (result.sheet as Element).props as { state: ReturnType<InstanceType<typeof TransferApproval>['snapshot']> }
      return { ...result, state }
    }
    return { approval: hook.drawingBackupApproval, render, unmount: runtime.unmount }
  }
  const original = mount()
  const next = mount()
  const write = deferred<void>()
  const request = harness('restore', async (commit) => {
    assert.equal(commit(), true)
    await write.promise
    return restoreReceipt
  }).request
  const scope = 'drawing backups'
  assert.equal(original.render(scope).start(null, request), true)
  const props = (original.render(scope).sheet as Element).props as unknown as { approval: InstanceType<typeof TransferApproval> }
  const approval = props.approval
  const question = approval.snapshot()
  assert.equal(question.step, 'challenge')
  await approval.answer(question.id, question.question.answer)
  const decision = approval.snapshot()
  assert.equal(decision.step, 'decide')
  mock.timers.enable({ apis: ['setTimeout'] })
  const restoring = approval.confirm(decision.id, decision.decision.item)
  try {
    await Promise.resolve()
    assert.equal(original.render(scope).finishing, true)
    mock.timers.tick(12_000)
    assert.equal(original.render(scope).finishing, false, 'header Back becomes available after the timeout')
    original.unmount()
    const locked = next.render(null, original.approval)
    assert.equal(locked.state.step, 'idle')
    assert.equal(locked.restoring, true)
    const unlocked = next.render(scope, original.approval)
    assert.equal(unlocked.start(null, { ...request, action: 'backup' }), false)
    next.render(null, original.approval)
    write.resolve()
    await restoring
    assert.equal(next.render(null, original.approval).state.step, 'idle')
    // The fake useSyncExternalStore reads on render only. Unlock sets scope in the layout effect.
    next.render(scope, original.approval)
    assert.deepEqual(next.render(scope, original.approval).state, { step: 'notice', id: decision.id, ...restoreReceipt })
    approval.cancel(decision.id)
    assert.equal(next.render(scope, original.approval).start(null, { ...request, action: 'backup' }), true)
    const old = approval.snapshot()
    assert.equal(old.step, 'challenge')
    localClearAdmission.closeLocalWork(() => undefined)
    localClearAdmission.reopenLocalWork()
    assert.equal(approval.snapshot().step, 'idle', 'the shared backup challenge is revoked across mounts')
    await approval.answer(old.id, old.question.answer)
    assert.equal(approval.snapshot().step, 'idle')
  } finally {
    write.resolve()
    await restoring
    mock.timers.reset()
    next.unmount()
  }
})

await round2('pending restore receipt survives an app restart until seen and closed, and is dropped by a newer transfer (#185)', async () => {
  const partialReceipt = {
    title: 'Some things weren’t restored',
    detail: 'Added 2 drawings. Favorites and lesson progress couldn’t be saved. Restore the same file again to finish.',
  }
  const scope = 'drawing backups'
  const launch = (env: ReturnType<typeof nativeEnv>) => {
    const runtime = createHookRuntime()
    let unsubscribe = () => {}
    const hook = loadHookModule<typeof import('../mobile/src/features/transfers/useNativeTransfer')>('mobile/src/features/transfers/useNativeTransfer.tsx', {
      react: { ...runtime.React, useSyncExternalStore }, 'react/jsx-runtime': jsxRuntime,
      'expo-router': { useFocusEffect: (effect: () => () => void) => runtime.React.useEffect(effect, [effect]) },
      'react-native': { Platform: { OS: 'ios' }, AppState: env.appState },
      '../../../../shared/transferApproval': { TransferApproval },
      '../../data/localClearAdmission': {
        ...localClearAdmission,
        onLocalClear: (...args: Parameters<typeof localClearAdmission.onLocalClear>) => {
          unsubscribe = localClearAdmission.onLocalClear(...args)
          return unsubscribe
        },
      },
      '../../data/localSettings': localSettings,
      '../../data/nativeStorage': env.native,
      '../../data/storageKeys': storageKeys,
      '../../../modules/tracebuddy-actions/src/TraceBuddyActions': {},
      '../photos/photoSession': {}, '../photos/sheetDismissal': { createSheetDismissal },
      '../photos/usePhotoSave': { photoSaveHoldMs: 1500 }, './NativeTransferSheet': { NativeTransferSheet: 'NativeTransferSheet' },
    }, { requestAnimationFrame: () => 1, cancelAnimationFrame() {} })
    const render = (currentScope: string | null) => {
      const result = runtime.render(hook.useNativeTransfer, currentScope, hook.drawingBackupApproval)
      const { state } = (result.sheet as Element).props as { state: ReturnType<InstanceType<typeof TransferApproval>['snapshot']> }
      return { ...result, state }
    }
    return {
      approval: hook.drawingBackupApproval, render,
      kill() { unsubscribe() },
      close() { runtime.unmount(); unsubscribe() },
    }
  }
  const flush = async () => { for (let i = 0; i < 10; i += 1) await tick() }

  // 1. Restart between finishing a partial restore (while backgrounded/locked) and unlocking Grown-ups.
  const device = nativeEnv()
  const first = launch(device)
  try {
    const write = deferred<void>()
    const request = harness('restore', async (commit) => {
      assert.equal(commit(), true)
      await write.promise
      return partialReceipt
    }).request
    assert.equal(first.render(scope).start(null, request), true)
    const q = first.approval.snapshot()
    assert.equal(q.step, 'challenge')
    await first.approval.answer(q.id, q.question.answer)
    const d = first.approval.snapshot()
    assert.equal(d.step, 'decide')
    const running = first.approval.confirm(d.id, d.decision.item)
    await Promise.resolve()
    // Leave Grown-ups before the partial restore finishes.
    first.render(null)
    write.resolve()
    await running
    await flush()
    assert.ok(device.kv.has(storageKeys.pendingRestoreReceiptKey), 'pending partial restore receipt is persisted')
  } finally {
    first.close()
  }

  // Fresh app process (simulated restart over the same kv/files).
  const restarted = launch(nativeEnv({ kv: device.kv, files: device.files }))
  try {
    assert.equal(restarted.render(null).state.step, 'idle', 'locked Grown-ups shows no restore receipt after restart')
    restarted.render(scope)
    await flush()
    const shown = restarted.render(scope).state
    assert.equal(shown.step, 'notice', 'unlocking Grown-ups after restart shows the partial restore receipt')
    assert.deepEqual({ title: shown.title, detail: shown.detail }, partialReceipt)
    assert.ok(device.kv.has(storageKeys.pendingRestoreReceiptKey), 'persisted key stays until a grown-up closes the notice')
  } finally {
    // Process death before the grown-up closes or leaves (no React unmount runs).
    restarted.kill()
  }
  // Because the process died before it was closed, a second restart still shows it, and tapping Close erases the key.
  const reopen = launch(nativeEnv({ kv: device.kv, files: device.files }))
  try {
    reopen.render(scope)
    await flush()
    const shownAgain = reopen.render(scope).state
    assert.equal(shownAgain.step, 'notice', 'unclosed receipt survives process death')
    assert.deepEqual({ title: shownAgain.title, detail: shownAgain.detail }, partialReceipt)
    reopen.approval.cancel(shownAgain.id)
    await flush()
    assert.equal(reopen.render(scope).state.step, 'idle')
    assert.equal(device.kv.has(storageKeys.pendingRestoreReceiptKey), false, 'closing the notice erases the persisted key')
  } finally {
    reopen.close()
  }
  const afterClose = launch(nativeEnv({ kv: device.kv, files: device.files }))
  try {
    afterClose.render(scope)
    await flush()
    assert.equal(afterClose.render(scope).state.step, 'idle', 'once seen and closed, restarting never shows it again')
  } finally {
    afterClose.close()
  }

  // 2. A newer transfer drops a persisted restore receipt (both in memory and on disk, even if racing hydration).
  const device2 = nativeEnv()
  assert.equal(await device2.native.writePendingRestoreReceipt({ scope, receipt: partialReceipt }), true)
  const freshLaunch = launch(device2)
  try {
    const backupReq = harness('backup').request
    // Starting a newer transfer immediately upon unlock (before hydration settles) must drop the old receipt.
    assert.equal(freshLaunch.render(scope).start(null, backupReq), true)
    await flush()
    const snap = freshLaunch.render(scope).state
    assert.equal(snap.step, 'challenge', 'newer transfer stays active and is not overwritten by stale hydrated receipt')
    assert.equal(device2.kv.has(storageKeys.pendingRestoreReceiptKey), false, 'newer transfer erases the persisted restore receipt')
    freshLaunch.approval.cancel(snap.id)
  } finally {
    freshLaunch.close()
  }
  const afterNewer = launch(nativeEnv({ kv: device2.kv, files: device2.files }))
  try {
    afterNewer.render(scope)
    await flush()
    assert.equal(afterNewer.render(scope).state.step, 'idle', 'dropped receipt stays gone after another restart')
  } finally {
    afterNewer.close()
  }

  // 3. Corrupt persisted value is ignored safely and removed on read so it doesn't linger.
  const device3 = nativeEnv()
  device3.kv.set(storageKeys.pendingRestoreReceiptKey, '{broken')
  const corruptLaunch = launch(device3)
  try {
    corruptLaunch.render(scope)
    await flush()
    assert.equal(corruptLaunch.render(scope).state.step, 'idle')
    assert.equal(device3.kv.has(storageKeys.pendingRestoreReceiptKey), false, 'corrupt stored receipt is removed when read')
  } finally {
    corruptLaunch.close()
  }

  // 4. CodeRabbit #217 finding 4 (durable invalidation): closing a receipt removes epoch.txt even if AsyncStorage.removeItem fails,
  // so a restart still refuses to show the dismissed receipt and cleans up the leftover key.
  const device4 = nativeEnv()
  assert.equal(await device4.native.writePendingRestoreReceipt({ scope, receipt: partialReceipt }), true)
  const failingKv = device4.kv
  const originalDelete = failingKv.delete.bind(failingKv)
  let blockKvDelete = true
  failingKv.delete = (key: string) => {
    if (blockKvDelete && key === storageKeys.pendingRestoreReceiptKey) throw new Error('injected AsyncStorage remove failure')
    return originalDelete(key)
  }
  const durableClose = launch(device4)
  try {
    durableClose.render(scope)
    await flush()
    const shown = durableClose.render(scope).state
    assert.equal(shown.step, 'notice')
    durableClose.approval.cancel(shown.id)
    await flush()
    assert.ok(failingKv.has(storageKeys.pendingRestoreReceiptKey), 'AsyncStorage key lingered after removeItem threw')
  } finally {
    durableClose.kill()
  }
  // Restart over the same kv/files: epoch.txt is gone, so the dismissed receipt never reappears and the stale key is cleaned up.
  blockKvDelete = false
  const afterFailedKvRemove = launch(nativeEnv({ kv: device4.kv, files: device4.files }))
  try {
    afterFailedKvRemove.render(scope)
    await flush()
    assert.equal(afterFailedKvRemove.render(scope).state.step, 'idle', 'dismissed receipt never reappears after restart even when AsyncStorage.removeItem failed')
    assert.equal(device4.kv.has(storageKeys.pendingRestoreReceiptKey), false, 'stale key cleaned up on read after restart')
  } finally {
    afterFailedKvRemove.close()
  }
})

await round2('pending restore receipt guards: hydration races, entry guards, clear/write retries and token checks (#185 review)', async () => {
  type Persisted = import('../shared/transferApproval').PersistedRestoreReceipt
  type Store = import('../shared/transferApproval').RestoreReceiptStore
  const scope = 'drawing backups'
  const receiptA = { title: 'Restore A', detail: 'Restore the same file again to finish.' }
  const receiptB = { title: 'Restore B', detail: 'Added 1 drawing.' }
  const flush = async () => { for (let i = 0; i < 10; i += 1) await tick() }

  async function runRestore(approval: InstanceType<typeof TransferApproval>, receipt: Receipt) {
    const req = harness('restore', async (commit) => {
      assert.equal(commit(), true)
      return receipt
    }).request
    assert.equal(approval.start(req, scope), true)
    const q = approval.snapshot()
    assert.equal(q.step, 'challenge')
    await approval.answer(q.id, q.question.answer)
    const d = approval.snapshot()
    assert.equal(d.step, 'decide')
    await approval.confirm(d.id, d.decision.item)
  }

  // 1. Hydration race (Medium 2): a newer transfer starting OR Clear all while read() is open drops the stale result.
  for (const racer of ['start', 'clear'] as const) {
    const readGate = deferred<Persisted | null>()
    let cleared = 0
    const store: Store = {
      read: () => readGate.promise,
      write: async () => undefined,
      clear: async () => { cleared += 1 },
    }
    const approval = new TransferApproval(() => true, store)
    approval.setScope(scope)
    if (racer === 'start') {
      assert.equal(approval.start(harness('backup').request, scope), true)
      const q = approval.snapshot()
      assert.equal(q.step, 'challenge')
      readGate.resolve({ scope, receipt: receiptA })
      await flush()
      approval.cancel(q.id)
    } else {
      approval.clear()
      readGate.resolve({ scope, receipt: receiptA })
      await flush()
    }
    assert.equal(cleared, 1, `${racer}: clear() ran`)
    assert.equal(approval.snapshot().step, 'idle', `${racer}: stale hydrated receipt must not show after ${racer}`)
    approval.setScope(null)
    approval.setScope(scope)
    await flush()
    assert.equal(approval.snapshot().step, 'idle', `${racer}: stale hydrated receipt stays gone on re-entry`)
  }

  // 2. Entry guards (scope, active, in-flight hydrating, hydrated=true after read, retry after failed read).
  {
    let active = false
    let readCount = 0
    const readGate = deferred<Persisted | null>()
    const store: Store = {
      read: () => { readCount += 1; return readGate.promise },
      write: async () => undefined,
      clear: async () => undefined,
    }
    const approval = new TransferApproval(() => active, store)
    approval.resume()
    assert.equal(readCount, 0, 'resume with null scope does not hydrate')
    approval.setScope(scope)
    assert.equal(readCount, 0, 'inactive app does not hydrate')
    active = true
    approval.resume()
    approval.resume()
    assert.equal(readCount, 1, 'in-flight hydration blocks duplicate read() calls')
    readGate.resolve(null)
    await flush()
    approval.setScope(null)
    approval.setScope(scope)
    await flush()
    assert.equal(readCount, 1, 'hydrated=true prevents redundant reads after empty read')

    // Failed read leaves hydrated=false so the next resume() retries.
    let failRead = true
    let retryReads = 0
    const retryApproval = new TransferApproval(() => true, {
      read: async () => {
        retryReads += 1
        if (failRead) { failRead = false; throw new Error('transient read error') }
        return { scope, receipt: receiptA }
      },
      write: async () => undefined,
      clear: async () => undefined,
    })
    retryApproval.setScope(scope)
    await flush()
    assert.equal(retryReads, 1)
    assert.equal(retryApproval.snapshot().step, 'idle')
    retryApproval.resume()
    await flush()
    assert.equal(retryReads, 2, 'failed read retries on next resume()')
    assert.equal(retryApproval.snapshot().step, 'notice')
  }

  // 3. Failed clear retry via resume() AND via start() (Medium 2 + needsClear in start).
  for (const trigger of ['resume', 'start'] as const) {
    let stored: Persisted | null = { scope, receipt: receiptA }
    let clearAttempts = 0
    const store: Store = {
      read: async () => stored,
      write: async (entry) => { stored = entry },
      clear: async () => {
        clearAttempts += 1
        if (clearAttempts === 1) throw new Error('transient clear error')
        stored = null
      },
    }
    const approval = new TransferApproval(() => true, store)
    approval.setScope(scope)
    await flush()
    const shown = approval.snapshot()
    assert.equal(shown.step, 'notice')
    approval.cancel(shown.id)
    await flush()
    assert.equal(clearAttempts, 1)
    assert.notEqual(stored, null, 'first clear failed, leaving receipt stored')
    if (trigger === 'resume') {
      approval.resume()
    } else {
      assert.equal(approval.start(harness('backup').request, scope), true)
    }
    await flush()
    assert.equal(clearAttempts, 2, `${trigger} retries failed clear()`)
    assert.equal(stored, null, `${trigger} erases stored receipt on retry`)

    // Restarted approval sees nothing.
    const restarted = new TransferApproval(() => true, store)
    restarted.setScope(scope)
    await flush()
    assert.equal(restarted.snapshot().step, 'idle', `${trigger}: closed receipt never reappears after restart`)
  }

  // 4. persistReceipt clears needsPersist on success, and finish() bumps receiptVersion so a stale failed clear cannot drop a newer receipt.
  {
    let stored: Persisted | null = null
    let writeCount = 0
    let clearCount = 0
    let rejectPendingClear!: (error: Error) => void
    const pendingClear = new Promise<void>((_resolve, reject) => { rejectPendingClear = reject })
    let holdClears = true
    const store: Store = {
      read: async () => stored,
      write: async (entry) => { writeCount += 1; stored = entry },
      clear: () => {
        clearCount += 1
        if (holdClears) return pendingClear
        stored = null
        return Promise.resolve()
      },
    }
    const approval = new TransferApproval(() => true, store)
    approval.setScope(scope)
    await flush()
    await runRestore(approval, receiptA)
    await flush()
    assert.equal(writeCount, 1)
    approval.resume()
    await flush()
    assert.equal(writeCount, 1, 'successful write clears needsPersist so resume() does not rewrite')

    const shownA = approval.snapshot()
    assert.equal(shownA.step, 'notice')
    approval.cancel(shownA.id)
    // Start and finish Restore B while Restore A's clear() is still pending.
    await runRestore(approval, receiptB)
    await flush()
    assert.deepEqual(stored, { scope, receipt: receiptB })
    const clearsBeforeReject = clearCount
    holdClears = false
    // Now Restore A's old clear() rejects: finish() bumped receiptVersion, so needsClear must stay false.
    rejectPendingClear(new Error('stale clear error'))
    await flush()
    approval.resume()
    await flush()
    assert.equal(clearCount, clearsBeforeReject, 'late rejection from an earlier clear() never schedules a clear of the newer receipt')
    assert.deepEqual(stored, { scope, receipt: receiptB })
  }

  // 4b. CodeRabbit #217 finding 6: finish() awaits persistReceipt before publishing the notice / settling restoring.
  // #221 review Low 1: resume() never queues a second write of the same receipt while one is still running.
  {
    let stored: Persisted | null = null
    let attempt = 0
    const write1 = deferred<void>()
    const write2 = deferred<void>()
    const write3 = deferred<void>()
    const store: Store = {
      read: async () => stored,
      write: async (entry) => {
        attempt += 1
        if (attempt === 1) { await write1.promise; throw new Error('initial write failed') }
        if (attempt === 2) { await write2.promise; throw new Error('first retry failed') }
        if (attempt === 3) { await write3.promise }
        stored = entry
      },
      clear: async () => { stored = null },
    }
    const approval = new TransferApproval(() => true, store)
    approval.setScope(scope)
    await flush()

    const req = harness('restore', async (commit) => { assert.equal(commit(), true); return receiptA }).request
    assert.equal(approval.start(req, scope), true)
    const q = approval.snapshot()
    assert.equal(q.step, 'challenge')
    await approval.answer(q.id, q.question.answer)
    const d = approval.snapshot()
    assert.equal(d.step, 'decide')
    const confirming = approval.confirm(d.id, d.decision.item)
    await flush()
    assert.equal(attempt, 1)
    assert.equal(approval.isRestoring(), true, 'restoring stays true until persistReceipt settles')
    assert.equal(approval.snapshot().step, 'working', 'notice waits for persistReceipt to settle')
    write1.resolve()
    await confirming
    assert.equal(approval.isRestoring(), false)
    assert.equal(approval.snapshot().step, 'notice', 'notice still shows if write fails, with needsPersist armed')

    approval.resume() // Retries the failed write.
    approval.resume() // Coming back to the app while the retry is still running.
    await flush()
    assert.equal(attempt, 2, 'resume() starts no second write of the same receipt while one is running')
    write2.resolve() // The retry fails.
    await flush()
    assert.equal(stored, null)
    approval.resume() // Once it settles, the next resume() retries.
    approval.resume()
    await flush()
    assert.equal(attempt, 3, 'a failed write is retried once it settles, still one at a time')
    write3.resolve()
    await flush()
    assert.deepEqual(stored, { scope, receipt: receiptA })
    approval.resume()
    await flush()
    assert.equal(attempt, 3, 'a saved receipt is not written again')
  }

  // 5. Real useNativeTransfer store guards: paused write retry (Low 1), write/clear returns false retry (Finding 2), and token guards.
  {
    let writeHook: ((entry: Persisted, isCurrent: () => boolean) => Promise<boolean>) | undefined
    let removeHook: ((isCurrent: () => boolean) => Promise<boolean>) | undefined
    let readHook: ((isCurrent: () => boolean) => Promise<Persisted | null>) | undefined
    let stored: Persisted | null = null
    let unsubscribe = () => {}
    const { drawingBackupApproval: approval } = loadHookModule<typeof import('../mobile/src/features/transfers/useNativeTransfer')>('mobile/src/features/transfers/useNativeTransfer.tsx', {
      react: { useCallback: (fn: unknown) => fn, useLayoutEffect: () => undefined, useRef: (v: unknown) => ({ current: v }), useState: (v: unknown) => [typeof v === 'function' ? (v as () => unknown)() : v, () => undefined], useSyncExternalStore },
      'react/jsx-runtime': jsxRuntime,
      'expo-router': { useFocusEffect: () => undefined },
      'react-native': { Platform: { OS: 'ios' }, AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) } },
      '../../../../shared/transferApproval': { TransferApproval },
      '../../data/localClearAdmission': {
        ...localClearAdmission,
        onLocalClear: (...args: Parameters<typeof localClearAdmission.onLocalClear>) => {
          unsubscribe = localClearAdmission.onLocalClear(...args)
          return unsubscribe
        },
      },
      '../../data/nativeStorage': {
        readPendingRestoreReceipt: async (isCurrent: () => boolean) => readHook ? readHook(isCurrent) : stored,
        writePendingRestoreReceipt: async (entry: Persisted, isCurrent: () => boolean) => {
          if (writeHook) return writeHook(entry, isCurrent)
          if (!isCurrent()) return false
          stored = entry
          return true
        },
        revokePendingRestoreReceipt: async () => true,
        clearPendingRestoreReceipt: async (isCurrent: () => boolean) => {
          if (removeHook) return removeHook(isCurrent)
          if (!isCurrent()) return false
          stored = null
          return true
        },
      },
      '../../../modules/tracebuddy-actions/src/TraceBuddyActions': {},
      '../photos/photoSession': {}, '../photos/sheetDismissal': { createSheetDismissal },
      '../photos/usePhotoSave': { photoSaveHoldMs: 1500 }, './NativeTransferSheet': { NativeTransferSheet: 'NativeTransferSheet' },
    })
    try {
      approval.setScope(scope)
      await flush()

      // 5a (Low 1): Restore finishes while localWorkAllowed() is false -> write throws without touching storage, resume() on reopen persists it.
      let pausedWriteCalls = 0
      writeHook = async (entry, isCurrent) => {
        pausedWriteCalls += 1
        if (!isCurrent()) return false
        stored = entry
        return true
      }
      const pauseGate = deferred<void>()
      const pausedReq = harness('restore', async (commit) => {
        assert.equal(commit(), true)
        await pauseGate.promise
        return receiptA
      }).request
      assert.equal(approval.start(pausedReq, scope), true)
      const pq = approval.snapshot()
      assert.equal(pq.step, 'challenge')
      await approval.answer(pq.id, pq.question.answer)
      const pd = approval.snapshot()
      assert.equal(pd.step, 'decide')
      const running = approval.confirm(pd.id, pd.decision.item)
      await Promise.resolve()
      localClearAdmission.closeLocalWork(() => undefined)
      pauseGate.resolve()
      await running
      await flush()
      assert.equal(pausedWriteCalls, 0, 'localWorkAllowed() false skips writePendingRestoreReceipt and leaves needsPersist set')
      assert.equal(stored, null)
      localClearAdmission.reopenLocalWork()
      await flush()
      assert.equal(pausedWriteCalls, 1, 'reopenLocalWork -> resume() retries the write')
      assert.deepEqual(stored, { scope, receipt: receiptA })
      const pausedNotice = approval.snapshot()
      assert.equal(pausedNotice.step, 'notice')
      // 5a2 (#220): closing the result while local work is paused touches no storage, and the clear runs on reopen.
      let pausedClearCalls = 0
      removeHook = async (isCurrent) => {
        pausedClearCalls += 1
        if (!isCurrent()) return false
        stored = null
        return true
      }
      localClearAdmission.closeLocalWork(() => undefined)
      approval.cancel(pausedNotice.id)
      await flush()
      assert.equal(pausedClearCalls, 0, 'a paused clear() never calls clearPendingRestoreReceipt')
      assert.deepEqual(stored, { scope, receipt: receiptA }, 'the receipt waits for the clear')
      localClearAdmission.reopenLocalWork()
      await flush()
      assert.equal(pausedClearCalls, 1, 'reopenLocalWork -> resume() retries the clear')
      assert.equal(stored, null)
      removeHook = undefined

      // 5b: writePendingRestoreReceipt returns false while token === receiptToken -> throws so needsPersist retries on resume().
      let returnFalseOnce = true
      let writeAttempts = 0
      writeHook = async (entry, isCurrent) => {
        writeAttempts += 1
        if (returnFalseOnce) { returnFalseOnce = false; return false }
        if (!isCurrent()) return false
        stored = entry
        return true
      }
      await runRestore(approval, receiptA)
      await flush()
      assert.equal(writeAttempts, 1)
      assert.equal(stored, null)
      approval.resume()
      await flush()
      assert.equal(writeAttempts, 2, 'returning false while token matches triggers write retry on resume()')
      assert.deepEqual(stored, { scope, receipt: receiptA })

      // 5b2 (CodeRabbit #217 finding 2): clearPendingRestoreReceipt returns false while token === receiptToken -> rejects so needsClear retries on resume().
      let clearFalseOnce = true
      let clearAttempts = 0
      removeHook = async (isCurrent) => {
        clearAttempts += 1
        if (clearFalseOnce) { clearFalseOnce = false; return false }
        if (!isCurrent()) return false
        stored = null
        return true
      }
      const retryNotice = approval.snapshot()
      assert.equal(retryNotice.step, 'notice')
      approval.cancel(retryNotice.id)
      await flush()
      assert.equal(clearAttempts, 1)
      assert.deepEqual(stored, { scope, receipt: receiptA }, 'first clear returned false, leaving receipt stored')
      approval.resume()
      await flush()
      assert.equal(clearAttempts, 2, 'returning false from clearPendingRestoreReceipt while token matches keeps clear for retry on resume()')
      assert.equal(stored, null, 'retried clear erases the receipt')
      removeHook = undefined

      // 5c: token === receiptToken guard in write prevents a paused retry write from resurrecting a cleared receipt or re-arming needsPersist.
      let failInitialWrite = true
      const writeGate = deferred<void>()
      let staleWriteGuardResult: boolean | undefined
      let writesDuringTokenTest = 0
      writeHook = async (entry, isCurrent) => {
        writesDuringTokenTest += 1
        if (failInitialWrite) { failInitialWrite = false; return false }
        await writeGate.promise
        staleWriteGuardResult = isCurrent()
        if (!staleWriteGuardResult) return false
        stored = entry
        return true
      }
      await runRestore(approval, receiptA)
      const shownForWriteRace = approval.snapshot()
      assert.equal(shownForWriteRace.step, 'notice')
      approval.resume() // Starts paused retry write (attempt 2).
      await flush()
      assert.equal(writesDuringTokenTest, 2)
      approval.cancel(shownForWriteRace.id) // Advances receiptToken via clear().
      writeGate.resolve()
      await flush()
      assert.equal(staleWriteGuardResult, false, 'stale write isCurrent() returns false after clear() bumped receiptToken')
      assert.equal(stored, null, 'stale write does not resurrect cleared key')
      writeHook = undefined
      approval.resume()
      await flush()
      assert.equal(writesDuringTokenTest, 2)
      assert.equal(stored, null, 'superseded write does not re-arm needsPersist')

      // 5d: token === receiptToken guard in clear prevents a paused clear from erasing a newer restore's receipt.
      await runRestore(approval, receiptA)
      await flush()
      const removeGate = deferred<void>()
      let staleRemoveGuardResult: boolean | undefined
      removeHook = async (isCurrent) => {
        await removeGate.promise
        staleRemoveGuardResult = isCurrent()
        if (!staleRemoveGuardResult) return false
        stored = null
        return true
      }
      const shownForClearRace = approval.snapshot()
      assert.equal(shownForClearRace.step, 'notice')
      approval.cancel(shownForClearRace.id) // Starts paused clear().
      await runRestore(approval, receiptB) // Bumps receiptToken and writes receiptB.
      await flush()
      removeGate.resolve()
      await flush()
      assert.equal(staleRemoveGuardResult, false, 'stale clear isCurrent() returns false after newer write bumped receiptToken')
      assert.deepEqual(stored, { scope, receipt: receiptB }, 'stale clear does not erase newer restore receipt')
      removeHook = undefined
      const shownB = approval.snapshot()
      assert.equal(shownB.step, 'notice')
      approval.cancel(shownB.id)
      await flush()

      // 5e: token === receiptToken guard passed to readPendingRestoreReceipt prevents a stale corrupt read from clearing a newer valid receipt.
      const corruptReadGate = deferred<void>()
      let staleReadGuardResult: boolean | undefined
      readHook = async (isCurrent) => {
        await corruptReadGate.promise
        staleReadGuardResult = isCurrent()
        return null
      }
      const { drawingBackupApproval: approval2 } = loadHookModule<typeof import('../mobile/src/features/transfers/useNativeTransfer')>('mobile/src/features/transfers/useNativeTransfer.tsx', {
        react: { useCallback: (fn: unknown) => fn, useLayoutEffect: () => undefined, useRef: (v: unknown) => ({ current: v }), useState: (v: unknown) => [typeof v === 'function' ? (v as () => unknown)() : v, () => undefined], useSyncExternalStore },
        'react/jsx-runtime': jsxRuntime,
        'expo-router': { useFocusEffect: () => undefined },
        'react-native': { Platform: { OS: 'ios' }, AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) } },
        '../../../../shared/transferApproval': { TransferApproval },
        '../../data/localClearAdmission': { ...localClearAdmission, onLocalClear: () => () => undefined },
        '../../data/nativeStorage': {
          readPendingRestoreReceipt: async (isCurrent: () => boolean) => readHook ? readHook(isCurrent) : stored,
          writePendingRestoreReceipt: async (entry: Persisted, isCurrent: () => boolean) => {
            if (!isCurrent()) return false
            stored = entry
            return true
          },
          revokePendingRestoreReceipt: async () => true,
          clearPendingRestoreReceipt: async (isCurrent: () => boolean) => {
            if (!isCurrent()) return false
            stored = null
            return true
          },
        },
        '../../../modules/tracebuddy-actions/src/TraceBuddyActions': {},
        '../photos/photoSession': {}, '../photos/sheetDismissal': { createSheetDismissal },
        '../photos/usePhotoSave': { photoSaveHoldMs: 1500 }, './NativeTransferSheet': { NativeTransferSheet: 'NativeTransferSheet' },
      })
      approval2.setScope(scope) // Starts paused read().
      await runRestore(approval2, receiptB) // Bumps receiptToken and writes valid receiptB.
      await flush()
      corruptReadGate.resolve()
      await flush()
      assert.equal(staleReadGuardResult, false, 'stale read isCurrent() returns false after receiptToken advanced')
      assert.deepEqual(stored, { scope, receipt: receiptB }, 'stale read never erases a newer valid receipt')
      readHook = undefined
      removeHook = undefined
    } finally {
      unsubscribe()
    }
  }
})

await round2('a stalled restore receipt write shows the result after the wait, and a late result never brings back a closed or pre-clear receipt (#220)', async () => {
  type Persisted = import('../shared/transferApproval').PersistedRestoreReceipt
  const { receiptWriteWaitMs } = await import('../shared/transferApproval')
  const scope = 'drawing backups'
  const receipt = { title: 'Drawings restored', detail: 'Added 1 drawing.' }
  // tick() uses setTimeout, which is mocked here, so settle microtasks only.
  const settle = async () => { for (let i = 0; i < 50; i += 1) await Promise.resolve() }
  assert.ok(receiptWriteWaitMs >= 2_000 && receiptWriteWaitMs < 12_000, 'the wait is a few seconds, shorter than the 12-second handoff wait')

  /** Like the settings queue, every receipt operation runs after the one before it settles. */
  function device(stored: Persisted | null = null) {
    let chain: Promise<unknown> = Promise.resolve()
    const gates: { promise: Promise<void>; resolve: (value: void) => void; fail: boolean }[] = []
    let writes = 0
    let clears = 0
    const run = <T,>(operation: () => Promise<T>) => {
      const result = chain.then(operation)
      chain = result.then(() => undefined, () => undefined)
      return result
    }
    return {
      get stored() { return stored },
      get writes() { return writes },
      get clears() { return clears },
      /** The next write waits until released, then lands or fails. */
      stall(fail = false) {
        const gate = { ...deferred<void>(), fail }
        gates.push(gate)
        return gate
      },
      store: {
        read: () => run(async () => stored),
        write: (entry: Persisted) => {
          writes += 1
          const gate = gates.shift()
          return run(async () => {
            if (gate) {
              await gate.promise
              if (gate.fail) throw new Error('storage failed')
            }
            stored = entry
          })
        },
        clear: () => {
          clears += 1
          return run(async () => { stored = null })
        },
      },
    }
  }

  async function startRestore(approval: InstanceType<typeof TransferApproval>) {
    const request = harness('restore', async (commit) => { assert.equal(commit(), true); return receipt }).request
    assert.equal(approval.start(request, scope), true)
    const question = approval.snapshot()
    assert.equal(question.step, 'challenge')
    await approval.answer(question.id, question.question.answer)
    const decision = approval.snapshot()
    assert.equal(decision.step, 'decide')
    const confirming = approval.confirm(decision.id, decision.decision.item)
    await settle()
    return { id: decision.id, confirming }
  }

  async function restarted(stored: Persisted | null) {
    const approval = new TransferApproval(() => true, device(stored).store)
    approval.setScope(scope)
    await settle()
    return approval.snapshot().step
  }

  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    for (const late of ['lands', 'fails'] as const) {
      // A stalled write holds the screen only for the wait. Then the result shows and the controls come back.
      const disk = device()
      const approval = new TransferApproval(() => true, disk.store)
      approval.setScope(scope)
      await settle()
      const gate = disk.stall(late === 'fails')
      const { id, confirming } = await startRestore(approval)
      assert.equal(approval.snapshot().step, 'working', `${late}: the screen waits for the write at first`)
      assert.equal(approval.isRestoring(), true)
      mock.timers.tick(receiptWriteWaitMs - 1)
      await settle()
      assert.equal(approval.snapshot().step, 'working', `${late}: still waiting just before the limit`)
      mock.timers.tick(1)
      await settle()
      assert.deepEqual(approval.snapshot(), { step: 'notice', id, ...receipt }, `${late}: the result shows once the wait ends`)
      assert.equal(approval.isRestoring(), false, `${late}: Clear all, backup and restore come back with the result`)
      assert.equal(disk.stored, null, `${late}: the write is still going`)

      // The write settles while the result is on screen.
      gate.resolve()
      await settle()
      assert.deepEqual(approval.snapshot(), { step: 'notice', id, ...receipt })
      approval.resume()
      await settle()
      if (late === 'lands') {
        assert.equal(disk.writes, 1, 'a late success settles the write, so nothing writes it again')
      } else {
        assert.equal(disk.writes, 2, 'a late failure keeps the write armed for the next resume()')
      }
      assert.deepEqual(disk.stored, { scope, receipt }, `${late}: the result is saved for a restart`)
      assert.equal(await restarted(disk.stored), 'notice', `${late}: a restart before closing shows it`)
      approval.cancel(id)
      await settle()
      assert.equal(disk.stored, null, `${late}: closing erases it`)
      await confirming
    }

    for (const late of ['lands', 'fails'] as const) {
      // The grown-up closes the result while the write is still stalled.
      const disk = device()
      const approval = new TransferApproval(() => true, disk.store)
      approval.setScope(scope)
      await settle()
      const gate = disk.stall(late === 'fails')
      const { id, confirming } = await startRestore(approval)
      mock.timers.tick(receiptWriteWaitMs)
      await settle()
      assert.equal(approval.snapshot().step, 'notice', `${late}: the result shows once the wait ends`)
      approval.cancel(id)
      gate.resolve()
      await confirming
      await settle()
      assert.equal(approval.snapshot().step, 'idle', `${late}: a late write does not reopen a closed result`)
      approval.resume()
      approval.setScope(null)
      approval.setScope(scope)
      await settle()
      assert.equal(approval.snapshot().step, 'idle', `${late}: nor on the next visit`)
      assert.equal(disk.writes, 1, `${late}: a closed result is never written again`)
      assert.equal(disk.stored, null, `${late}: the close erases whatever the late write left`)
      assert.equal(await restarted(disk.stored), 'idle', `${late}: a restart after closing stays idle`)
    }

    for (const when of ['during the wait', 'after the result shows'] as const) {
      // Clear all lands while the write is stalled.
      const disk = device()
      const approval = new TransferApproval(() => true, disk.store)
      approval.setScope(scope)
      await settle()
      const gate = disk.stall()
      const { confirming } = await startRestore(approval)
      if (when === 'after the result shows') {
        mock.timers.tick(receiptWriteWaitMs)
        await settle()
        assert.equal(approval.snapshot().step, 'notice', 'the result shows once the wait ends')
      }
      approval.clear()
      assert.equal(approval.snapshot().step, 'idle')
      gate.resolve()
      await settle()
      mock.timers.tick(receiptWriteWaitMs)
      await confirming
      await settle()
      assert.equal(approval.snapshot().step, 'idle', `${when}: a result from before Clear all never shows`)
      assert.equal(approval.isRestoring(), false, `${when}: the controls come back`)
      approval.resume()
      approval.setScope(null)
      approval.setScope(scope)
      await settle()
      assert.equal(approval.snapshot().step, 'idle', `${when}: nor on the next visit`)
      assert.equal(disk.writes, 1, `${when}: nothing writes the old result again`)
      assert.equal(disk.stored, null, `${when}: Clear all erases what the late write left`)
      assert.equal(await restarted(disk.stored), 'idle', `${when}: a restart after Clear all stays idle`)
    }

    {
      // #220 nit: an older clear that succeeds after a newer one failed leaves the newer retry armed.
      let failNext = false
      const first = deferred<void>()
      let calls = 0
      let stored: Persisted | null = { scope, receipt }
      const approval = new TransferApproval(() => true, {
        read: async () => stored,
        write: async (entry) => { stored = entry },
        clear: async () => {
          calls += 1
          if (calls === 1) { await first.promise; stored = null; return }
          if (failNext) { failNext = false; throw new Error('storage failed') }
          stored = null
        },
      })
      approval.setScope(scope)
      await settle()
      const shown = approval.snapshot()
      assert.equal(shown.step, 'notice')
      approval.cancel(shown.id) // First clear, held open.
      failNext = true
      approval.clear() // Second clear fails.
      await settle()
      first.resolve()
      await settle()
      stored = { scope, receipt } // Model a key the failed clear left behind.
      approval.resume()
      await settle()
      assert.equal(calls, 3, 'the failed newer clear is retried even though the older one succeeded')
      assert.equal(stored, null)
    }
  } finally {
    mock.timers.reset()
  }
})

await round2('Clear all ends the receipt write wait at once and clears its timer, and a landed write clears it too (#221 review)', async () => {
  const { receiptWriteWaitMs } = await import('../shared/transferApproval')
  const scope = 'drawing backups'
  const receipt = { title: 'Drawings restored', detail: 'Added 1 drawing.' }
  const flush = async () => { for (let i = 0; i < 10; i += 1) await tick() }
  const realSet = globalThis.setTimeout
  const realClear = globalThis.clearTimeout
  const waits: unknown[] = []
  const cleared = new Set<unknown>()
  globalThis.setTimeout = ((run: () => void, ms?: number) => {
    const handle = realSet(run, ms)
    if (ms === receiptWriteWaitMs) waits.push(handle)
    return handle
  }) as typeof setTimeout
  globalThis.clearTimeout = ((handle: Parameters<typeof clearTimeout>[0]) => {
    cleared.add(handle)
    realClear(handle)
  }) as typeof clearTimeout
  try {
    for (const ending of ['the write lands', 'Clear all'] as const) {
      const write = deferred<void>()
      const approval = new TransferApproval(() => true, {
        read: async () => null,
        write: () => write.promise,
        clear: async () => undefined,
      })
      approval.setScope(scope)
      await flush()
      const request = harness('restore', async (commit) => { assert.equal(commit(), true); return receipt }).request
      assert.equal(approval.start(request, scope), true)
      const question = approval.snapshot()
      assert.equal(question.step, 'challenge')
      await approval.answer(question.id, question.question.answer)
      const decision = approval.snapshot()
      assert.equal(decision.step, 'decide')
      const before = waits.length
      const confirming = approval.confirm(decision.id, decision.decision.item)
      await flush()
      assert.equal(waits.length, before + 1, `${ending}: the wait has a timer`)
      const timer = waits[waits.length - 1]
      assert.equal(approval.isRestoring(), true)
      if (ending === 'Clear all') approval.clear()
      else write.resolve()
      await flush()
      assert.equal(cleared.has(timer), true, `${ending}: the wait timer is cleared`)
      assert.equal(approval.isRestoring(), false, `${ending}: the controls come back without waiting out the timer`)
      assert.equal(approval.snapshot().step, ending === 'Clear all' ? 'idle' : 'notice')
      write.resolve()
      await confirming
    }
  } finally {
    globalThis.setTimeout = realSet
    globalThis.clearTimeout = realClear
    waits.forEach((handle) => realClear(handle as ReturnType<typeof setTimeout>))
  }
})

{
  const runtime = createHookRuntime()
  const picker = deferred<void>()
  let opened = 0
  let finishing = false
  let restoring = false
  let preventsBack = false
  let clears = 0
  const { useClearConfirmation } = loadHookModule<typeof import('../mobile/src/features/home/useClearConfirmation')>('mobile/src/features/home/useClearConfirmation.ts', stubbedModules({
    react: runtime.React, 'react/jsx-runtime': jsxRuntime,
    'react-native': { AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) } },
  }))
  const { default: GrownUpsScreen } = loadHookModule<typeof import('../mobile/src/features/home/GrownUpsScreen')>('mobile/src/features/home/GrownUpsScreen.tsx', stubbedModules({
    react: { ...runtime.React, useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot() }, 'react/jsx-runtime': jsxRuntime,
    'expo-router': { useFocusEffect: (effect: () => () => void) => runtime.React.useEffect(effect, [effect]) },
    'expo-router/react-navigation': { usePreventRemove: (busy: boolean) => { preventsBack = busy } },
    'react-native': { StyleSheet: { create: (styles: unknown) => styles }, Platform: { OS: 'android' },
      useWindowDimensions: () => ({ width: 390, height: 844 }) },
    '../../data/artistLevel': { readArtistLevel: async () => null },
    '../../data/localClear': { localClearState: () => ({ phase: 'ready' }), runLocalClear: async () => { clears += 1 } },
    './ClearLocalWork': { ClearLocalWork: 'ClearLocalWork' },
    './privacyNotes': privacyNotes,
    '../../devKit': { reefEnabled: false, reefPaperEnabled: false },
    '../reef/LegacyReefRepair': { LegacyReefRepair: 'LegacyReefRepair' },
    '../reef/paperReviewNative': { paperReviewAvailable: () => false },
    '../../data/reefScene': { hasStoredPostcards: async () => false },
    './useClearConfirmation': { useClearConfirmation },
    '../../data/drawingBackup': { pickDrawingBackup: async (isCurrent: () => boolean) => {
      opened += 1
      await picker.promise
      assert.equal(isCurrent(), false, 'cancel invalidates the in-flight file choice')
      return null
    } },
    '../transfers/useNativeTransfer': { useNativeTransfer: () => ({ finishing, restoring, sheet: null }), transferHold: () => ({}) },
    '../../ui/theme': { theme: { colors: {}, space: {}, sample: {} } },
  }))
  const control = (label: string) => {
    const match = elements(runtime.render(GrownUpsScreen)).find(({ props }) => props.label === label)
    assert.ok(match, label)
    return match.props
  }
  const activate = (label: string, handler: 'onConfirm' | 'onPress') => (control(label)[handler] as () => void)()
  assert.equal(elements(runtime.render(GrownUpsScreen)).some(({ props }) => props.label === 'Clear all local work'), false)
  activate('Open grown-up settings', 'onConfirm')
  assert.ok(elements(runtime.render(GrownUpsScreen)).some(({ props }) =>
    props.children === 'Bring back a drawing that was deleted or started over, or remove it for good.'))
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
  await round2('Grown-ups gives a visible reason for disabling backup and restore after Back is enabled', () => {
    finishing = false
    restoring = true
    assert.equal(control('Choose backup file').disabled, true)
    assert.equal(control('Back up drawings').disabled, true)
    assert.equal(preventsBack, false)
    assert.ok(elements(runtime.render(GrownUpsScreen)).some(({ props }) => String(props.children).startsWith('A restore is still running.')))
  })
  await round2('Clear all is gated, needs both confirmations, and stale taps after Cancel cannot clear', () => {
    const prompt = () => {
      const view = elements(runtime.render(GrownUpsScreen)).find(({ props }) => typeof props.advance === 'function')
      assert.ok(view)
      return view.props as unknown as Parameters<typeof import('../mobile/src/features/home/ClearLocalWork').ClearLocalWork>[0]
    }
    activate('Clear all local work', 'onPress')
    assert.equal(prompt().step, 'scope')
    prompt().clear()
    assert.equal(clears, 0, 'the scope cannot clear')
    const oldScope = prompt()
    prompt().cancel()
    activate('Clear all local work', 'onPress')
    oldScope.advance()
    assert.equal(prompt().step, 'scope', 'a stale Continue cannot advance a new prompt')
    prompt().advance()
    const stale = prompt()
    assert.equal(stale.step, 'confirm')
    stale.cancel()
    activate('Clear all local work', 'onPress')
    prompt().advance()
    stale.clear()
    assert.equal(clears, 0, 'a canceled confirmation never returns')
    const approved = prompt()
    approved.clear()
    approved.clear()
    assert.equal(clears, 1)
  })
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
  '../../data/nativeStorage': { previousWorkStorage: { queuePreviousWorkWrite: async (run: () => Promise<unknown>) => run() } },
    'expo-print': { printToFileAsync: () => pdf.promise },
  'expo-sharing': { isAvailableAsync: async () => true },
  '../../../modules/tracebuddy-actions/src/TraceBuddyActions': { nativeFileTransfers: {
    transferEpoch: () => 0,
    printFile: async () => { effects.push('print'); return true },
    shareFile: async () => { effects.push('share'); return true },
  } },
  'react-native': { Platform: { OS: 'ios' } },
  '../../../../shared/transferApproval': { transferItem },
  '../../data/localClearAdmission': localClearAdmission,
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
assert.equal(round2Failures.length, 0, 'round 2 transfer scope and timeout regressions')
