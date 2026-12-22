// Keep it on a snapped paper photo (#95): the real savePaperKeepsake, keepReviewedShot and shots ledger over the
// real library queue, with in-memory AsyncStorage and Expo file APIs (native-storage-fakes.ts). Synthetic data only.
//
// A Keep is canceled by anything that retires its review (closing On paper, an interruption, camera loss, Retake) and
// the cancellation is checked where the drawing is published, inside the library queue. Every case ends with no
// unchosen photo in My drawings, no drawing without its photo file, no duplicate, no success for a drawing that
// doesn't exist, and every temporary camera file deleted exactly once.
import assert from 'node:assert/strict'

import * as practiceStorageModel from '../mobile/practiceStorageModel'
import * as catalog from '../mobile/src/data/catalog'
import * as drawingSession from '../mobile/src/data/drawingSession'
import * as localSettings from '../mobile/src/data/localSettings'
import * as paperKeepsakeModel from '../mobile/src/data/paperKeepsakeModel'
import * as practiceImageCleanup from '../mobile/src/data/practiceImageCleanup'
import * as practiceSource from '../mobile/src/data/practiceSource'
import * as previousWork from '../mobile/src/data/previousWork'
import * as storageKeys from '../mobile/src/data/storageKeys'
import { captureShot, createSnapShots, keepReviewedShot } from '../mobile/src/features/paper/snapShots'
import { createHookRuntime, loadHookModule } from './paper-hook-harness'
import { docs, nativeEnv, recordRoot, replayRoot, withinTurns } from './native-storage-fakes'

type PaperKeepsakeModule = typeof import('../mobile/src/data/paperKeepsake')

const keepsakeRoot = `${docs}${practiceSource.keepsakeImageFolder}/`
const picture = catalog.catalogPictures('simple')[0]
const guideSvg = '<svg viewBox="0 0 1000 1000"><path d="M0 0h10v10z"/></svg>'

function deferred() {
  let open!: () => void
  const promise = new Promise<void>((resolve) => { open = resolve })
  return { promise, open }
}

/** Settles queued work without timers. */
async function turns(count = 40) {
  for (let i = 0; i < count; i += 1) await new Promise<void>((resolve) => setImmediate(resolve))
}

function harness() {
  const env = nativeEnv()
  const drawingImageFiles = loadHookModule<typeof import('../mobile/src/data/drawingImageFiles')>('mobile/src/data/drawingImageFiles.ts', {
    '@react-native-async-storage/async-storage': { __esModule: true, default: env.asyncStorage },
    'expo-file-system/legacy': env.fileSystem,
    '../../practiceStorageModel': practiceStorageModel,
    './localSettings': localSettings,
    './nativeStorage': env.native,
    './practiceImageCleanup': practiceImageCleanup,
    './storageKeys': storageKeys,
  })
  const keepsakes = loadHookModule<PaperKeepsakeModule>('mobile/src/data/paperKeepsake.ts', {
    'expo-file-system/legacy': env.fileSystem,
    './catalog': catalog,
    './drawingImageFiles': drawingImageFiles,
    './drawingSession': drawingSession,
    './nativeStorage': env.native,
    './paperKeepsakeModel': paperKeepsakeModel,
    './photoSanitizer': {
      sanitizePhotoToExactFile: async (from: string, to: string) => {
        await env.fileSystem.copyAsync({ from, to })
        return {}
      },
    },
    './practiceSource': practiceSource,
    './previousWork': previousWork,
  })
  const deleted: string[] = []
  // PaperScreen's ledger: an unkept temporary photo is deleted with discardPaperShot.
  const shots = createSnapShots((uri) => {
    deleted.push(uri)
    void keepsakes.discardPaperShot({ uri })
  })
  let taken = 0
  /** Snap: a new temporary camera file reaches review. */
  async function snap() {
    taken += 1
    const uri = `file:///sandbox/Caches/Camera/shot-${taken}.jpg`
    env.files.set(uri, `jpeg bytes ${taken}`)
    const outcome = await captureShot(shots, async () => ({ uri, width: 3024, height: 4032 }), async () => ({ width: 1, height: 1 }))
    assert.equal(outcome.kind, 'review')
    assert.ok(outcome.kind === 'review')
    return outcome.shot
  }
  /** Keep it, exactly as PaperScreen runs it: on success an open screen leaves Snap (leaveSnap drops the review). */
  async function keep(shot: Awaited<ReturnType<typeof snap>>) {
    const outcome = await keepReviewedShot(shots, shot, (isCurrent, earlier) =>
      keepsakes.savePaperKeepsake(picture, guideSvg, shot, isCurrent, earlier))
    if (outcome.kind === 'kept' && outcome.reviewing) {
      shots.invalidate()
      shots.drop()
    }
    return outcome
  }
  /** The next record write lands but its acknowledgement is lost, and from then on no record can be read. */
  function loseNextRecord() {
    const isRecord = (uri: string) => uri.startsWith(recordRoot)
    env.faults.moveLost = (uri) => {
      if (!isRecord(uri)) return false
      env.faults.infoFails = isRecord
      return true
    }
  }
  function recover() {
    env.faults.moveLost = undefined
    env.faults.infoFails = undefined
    env.faults.writeFails = undefined
  }
  const drawings = () => env.native.previousWorkStorage.loadPreviousWorkSessions()
  const keepsakeFiles = () => [...env.files.keys()].filter((uri) => uri.startsWith(keepsakeRoot))
  const recordFiles = () => [...env.files.keys()].filter((uri) => uri.startsWith(recordRoot))
  /** Every kept drawing's photo exists, and every keepsake file belongs to a kept drawing. */
  async function consistent() {
    const photos = (await drawings()).map((drawing) => drawing.paperPhoto?.uri).filter((uri): uri is string => Boolean(uri))
    for (const uri of photos) assert.ok(env.files.has(uri), `the kept photo ${uri} exists`)
    assert.deepEqual(keepsakeFiles().sort(), [...photos].sort(), 'no keepsake file without its drawing')
  }
  return { env, shots, deleted, snap, keep, loseNextRecord, recover, drawings, keepsakeFiles, recordFiles, consistent }
}

// 1. The family leaves On paper while a delayed Keep is still copying: nothing is published, no copy is left, the
//    temporary photo is deleted once and nothing is reported.
{
  const h = harness()
  const shot = await h.snap()
  const copy = deferred()
  h.env.faults.writeGate = (uri) => uri.startsWith(keepsakeRoot) ? copy.promise : undefined
  const outcome = h.keep(shot)
  await turns()
  h.shots.close()
  copy.open()
  assert.deepEqual(await withinTurns(outcome, 'Keep after leaving'), { kind: 'canceled' })
  await turns()
  assert.deepEqual(await h.drawings(), [], 'no drawing for a photo the family left behind')
  assert.deepEqual(h.keepsakeFiles(), [], 'the staged copy is removed')
  assert.deepEqual(h.deleted, [shot.uri], 'the temporary photo is deleted once')
  assert.equal(h.env.files.has(shot.uri), false)
}

// 2. The copy is staged but the drawing isn't committed yet when the family leaves: the publication point sees the
//    cancellation in the same queue turn, so no record appears and the staged copy goes.
{
  const h = harness()
  const shot = await h.snap()
  const publish = deferred()
  let reached = false
  h.env.faults.readGate = (uri) => {
    if (!uri.startsWith(recordRoot)) return undefined
    reached = true
    return publish.promise
  }
  const outcome = h.keep(shot)
  await turns()
  assert.equal(reached, true, 'the Keep is at its publication check')
  assert.equal(h.keepsakeFiles().length, 1, 'with its copy staged')
  h.shots.close()
  publish.open()
  assert.deepEqual(await withinTurns(outcome, 'Keep after staging'), { kind: 'canceled' })
  h.env.faults.readGate = undefined
  await turns()
  assert.deepEqual(await h.drawings(), [], 'nothing was published')
  assert.deepEqual(h.recordFiles(), [])
  assert.deepEqual(h.keepsakeFiles(), [], 'the staged copy is removed')
  assert.deepEqual(h.deleted, [shot.uri])
}

// 3. An interruption (Control Center, camera loss) retires the review mid-Keep on a screen that stays open. The Keep is
//    canceled and never revived: the next photo is kept once, and only it is in My drawings.
{
  const h = harness()
  const first = await h.snap()
  const copy = deferred()
  h.env.faults.writeGate = (uri) => uri.startsWith(keepsakeRoot) ? copy.promise : undefined
  const outcome = h.keep(first)
  await turns()
  // PaperScreen's retireSnap.
  h.shots.invalidate()
  h.shots.drop()
  copy.open()
  assert.deepEqual(await withinTurns(outcome, 'Keep after interruption'), { kind: 'canceled' })
  h.env.faults.writeGate = undefined
  assert.equal(h.shots.isReviewing(first.uri), false)
  const second = await h.snap()
  assert.deepEqual(await withinTurns(h.keep(second), 'Keep the new photo'), { kind: 'kept', reviewing: true })
  await turns()
  const kept = await h.drawings()
  assert.equal(kept.length, 1, 'exactly one drawing')
  assert.equal(h.env.files.get(kept[0].paperPhoto!.uri), 'jpeg bytes 2', 'and it is the photo kept after the interruption')
  await h.consistent()
  assert.deepEqual(h.deleted.sort(), [first.uri, second.uri].sort(), 'each temporary photo deleted once')
}

// 4. The record write has started (the gate holds it mid-write) when the review is retired. The write lands, so the
//    Keep is kept and its photo stays with it; it says the review is gone, so the screen stays quiet (case 12).
{
  const h = harness()
  const shot = await h.snap()
  const write = deferred()
  h.env.faults.writeGate = (uri) => uri.startsWith(recordRoot) ? write.promise : undefined
  const outcome = h.keep(shot)
  await turns()
  h.shots.invalidate()
  h.shots.drop()
  write.open()
  assert.deepEqual(await withinTurns(outcome, 'Keep retired while writing'), { kind: 'kept', reviewing: false }, 'success only for a written drawing')
  await turns()
  assert.equal((await h.drawings()).length, 1)
  await h.consistent()
  assert.deepEqual(h.deleted, [shot.uri])
}

// 5. A failed Keep leaves the same review for Try again: nothing in My drawings, no stray copy, the temporary photo
//    still there. Try again keeps it once. Retake afterwards deletes nothing twice.
{
  const h = harness()
  const shot = await h.snap()
  h.env.faults.writeFails = (uri) => uri.startsWith(recordRoot)
  assert.deepEqual(await withinTurns(h.keep(shot), 'failed Keep'), { kind: 'failed' })
  await turns()
  assert.equal(h.shots.isReviewing(shot.uri), true, 'the review is still available')
  assert.equal(h.env.files.has(shot.uri), true, 'with its photo')
  assert.deepEqual(h.deleted, [])
  assert.deepEqual(await h.drawings(), [], 'no phantom drawing')
  assert.deepEqual(h.keepsakeFiles(), [], 'the failed copy is removed')
  h.env.faults.writeFails = undefined
  assert.deepEqual(await withinTurns(h.keep(shot), 'Try again'), { kind: 'kept', reviewing: true })
  await turns()
  assert.equal((await h.drawings()).length, 1, 'kept once, no duplicate')
  await h.consistent()
  assert.deepEqual(h.deleted, [shot.uri])

  // A copy that fails (a full disk) is a failure too, with nothing left behind.
  const next = await h.snap()
  h.env.faults.copyFails = () => true
  assert.deepEqual(await withinTurns(h.keep(next), 'copy fails'), { kind: 'failed' })
  h.env.faults.copyFails = undefined
  assert.equal((await h.drawings()).length, 1)
  await h.consistent()
  // Retake deletes the reviewed photo once.
  h.shots.drop()
  assert.deepEqual(h.deleted, [shot.uri, next.uri])
  assert.equal(h.env.files.has(next.uri), false)
}

// 6. The record lands but its acknowledgement is lost: the readback finds it, so the Keep reports success and the
//    photo file stays with its drawing. A Keep that fails after the family left reports nothing.
{
  const h = harness()
  const shot = await h.snap()
  h.env.faults.moveLost = (uri) => uri.startsWith(recordRoot) && !uri.endsWith('.previous')
  assert.deepEqual(await withinTurns(h.keep(shot), 'lost acknowledgement'), { kind: 'kept', reviewing: true })
  h.env.faults.moveLost = undefined
  await turns()
  assert.equal((await h.drawings()).length, 1)
  await h.consistent()

  const late = await h.snap()
  const copy = deferred()
  h.env.faults.writeGate = (uri) => uri.startsWith(keepsakeRoot) ? copy.promise : undefined
  h.env.faults.copyFails = () => true
  const outcome = h.keep(late)
  await turns()
  h.shots.close()
  copy.open()
  assert.deepEqual(await withinTurns(outcome, 'failure after leaving'), { kind: 'canceled' }, 'no error for a review that is gone')
  await turns()
  assert.equal((await h.drawings()).length, 1)
  await h.consistent()
}

// 7. The guard itself: false once the review moves on, and never true again for that Keep. Releasing it deletes
//    nothing while the same file name is back in review, and Retake then deletes it once.
{
  const deleted: string[] = []
  const shots = createSnapShots((uri) => { deleted.push(uri) })
  const capture = shots.begin()
  capture.own('tmp/a.jpg')
  assert.equal(capture.settle(true), true)
  const keep = shots.keep('tmp/a.jpg')
  assert.equal(keep.isCurrent(), true)
  shots.invalidate()
  shots.drop()
  assert.equal(keep.isCurrent(), false)
  // Even if the same file name came back into review, the canceled Keep stays canceled.
  const again = shots.begin()
  again.own('tmp/a.jpg')
  again.settle(true)
  assert.equal(keep.isCurrent(), false, 'a canceled Keep is never revived')
  keep.release()
  assert.deepEqual(deleted, [], 'the file is in review again, so the release keeps it')
  keep.release()
  shots.drop()
  assert.deepEqual(deleted, ['tmp/a.jpg'], 'Retake deletes it once')
  const other = shots.keep('tmp/other.jpg')
  assert.equal(other.isCurrent(), false, 'a Keep of a photo not in review is never current')
  other.release()
  assert.deepEqual(deleted, ['tmp/a.jpg'], 'and its release deletes nothing it never owned')
}

// 7b. The same file name back in review before anyone asked the canceled Keep's guard: still canceled. The guard
//     remembers which review it came from, not just the file name.
{
  const deleted: string[] = []
  const shots = createSnapShots((uri) => { deleted.push(uri) })
  const capture = shots.begin()
  capture.own('tmp/a.jpg')
  assert.equal(capture.settle(true), true)
  const keep = shots.keep('tmp/a.jpg')
  shots.invalidate()
  shots.drop()
  const again = shots.begin()
  again.own('tmp/a.jpg')
  assert.equal(again.settle(true), true)
  assert.equal(keep.isCurrent(), false, 'not revived by a new review of the same file name')
  keep.release()
  assert.deepEqual(deleted, [], 'the file is in review again, so the release keeps it')
  shots.drop()
  assert.deepEqual(deleted, ['tmp/a.jpg'], 'Retake then deletes it once')
}

// 8. The review screen: a failed Keep shows why and offers Try again on the same photo, announced once. Upright at
//    390×844 and sideways the actions scroll, so they stay reachable at the largest text sizes. Turning the device
//    keeps the failure message mounted (same element path), so VoiceOver doesn't hear it again.
{
  type Node = { type: unknown; props: Record<string, unknown> }
  const announced: string[] = []
  const runtime = createHookRuntime()
  // The module's React points at whichever runtime renders now: the screen, then its failure message alone.
  let current = runtime
  const React = new Proxy({}, { get: (_target, name) => current.React[name as keyof typeof runtime.React] })
  const jsx = (type: unknown, props: Record<string, unknown>) => ({ type, props })
  let window = { width: 390, height: 844 }
  const snapPhoto = loadHookModule<typeof import('../mobile/src/features/paper/SnapPhoto')>('mobile/src/features/paper/SnapPhoto.tsx', {
    react: React,
    'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'Fragment' },
    'react-native': {
      AccessibilityInfo: { announceForAccessibility: (text: string) => { announced.push(text) } },
      Image: 'Image',
      ScrollView: 'ScrollView',
      StyleSheet: { create: (styles: unknown) => styles, absoluteFill: {} },
      View: 'View',
      useWindowDimensions: () => window,
    },
    'react-native-safe-area-context': { useSafeAreaInsets: () => ({ top: 47, bottom: 34, left: 0, right: 0 }) },
    '../../ui/Button': { Button: 'Button' },
    '../../ui/icons': { CaretLeftIcon: 'CaretLeftIcon' },
    '../../ui/PressTarget': { PressTarget: 'PressTarget' },
    '../../ui/Text': { Text: 'Text' },
    '../../ui/theme': await import('../mobile/src/ui/theme'),
    './PaperControls': { GlassButton: 'GlassButton', Pill: 'Pill' },
    './paperTheme': await import('../mobile/src/features/paper/paperTheme'),
  })
  const all = (node: unknown, found: Node[] = []): Node[] => {
    if (Array.isArray(node)) node.forEach((child) => all(child, found))
    else if (node && typeof node === 'object' && 'props' in node) {
      found.push(node as Node)
      all((node as Node).props.children, found)
    }
    return found
  }
  // Function components (the failure message) render through the runtime's React.
  const render = (props: Record<string, unknown>) => {
    const tree = runtime.render(snapPhoto.SnapReview as never, { shot: { uri: 'tmp/a.jpg', width: 4, height: 3 }, saving: false, onRetake() {}, onKeep() {}, ...props } as never)
    return all(tree)
  }
  const labels = (nodes: Node[]) => nodes.filter((node) => node.type === 'Button').map((node) => node.props.label)
  // Where React reconciles a node: each ancestor's type and its slot among its parent's children. The same path in
  // two renders means the same mounted component.
  const pathTo = (node: unknown, match: (node: Node) => boolean, trail: string[] = []): string[] | null => {
    if (!node || typeof node !== 'object' || !('props' in node)) return null
    const here = node as Node
    const name = typeof here.type === 'string' ? here.type : typeof here.type === 'function' ? here.type.name : String(here.type)
    if (match(here)) return [...trail, name]
    const children = here.props.children
    const list = Array.isArray(children) ? children : [children]
    for (const [index, child] of list.entries()) {
      const found = pathTo(child, match, [...trail, `${name}[${index}]`])
      if (found) return found
    }
    return null
  }
  const isMessage = (node: Node) => node.type !== 'Button' && typeof node.type === 'function'
  const renderTree = (props: Record<string, unknown>) =>
    runtime.render(snapPhoto.SnapReview as never, { shot: { uri: 'tmp/a.jpg', width: 4, height: 3 }, saving: false, onRetake() {}, onKeep() {}, ...props } as never) as unknown
  assert.deepEqual(labels(render({})), ['Retake', 'Keep it'])
  assert.deepEqual(labels(render({ saving: true })), ['Retake', 'Keeping…'])
  const failed = render({ keepFailed: true })
  assert.deepEqual(labels(failed), ['Retake', 'Try again'], 'Try again keeps the same photo')
  const message = failed.find((node) => node.type !== 'Button' && typeof node.type === 'function')
  assert.ok(message, 'the failure is explained beside the actions')
  const upright = failed.find((node) => node.type === 'ScrollView')
  assert.ok(upright, 'upright at 390×844: the actions under the photo scroll')
  assert.deepEqual(labels(all(upright.props.children)), ['Retake', 'Try again'], 'with both buttons inside')
  assert.ok(all(upright.props.children).some(isMessage), 'and the reason')
  // The scrolling actions can't squeeze the photo away: upright it keeps a minimum height (flex 1 alone collapses to 0).
  const flat = (style: unknown): Record<string, unknown> => Array.isArray(style)
    ? Object.assign({}, ...style.map(flat))
    : style && typeof style === 'object' ? style as Record<string, unknown> : {}
  // The innermost View around the photo (the screen's own View contains it too).
  const photoArea = failed.findLast((node) => node.type === 'View' && all(node.props.children).some((child) => child.type === 'Image'))
  assert.ok(photoArea, 'the photo has its own area')
  assert.ok(Number(flat(photoArea.props.style).minHeight) >= 120, 'upright, the photo keeps room at the largest text sizes')
  const uprightPath = pathTo(renderTree({ keepFailed: true }), isMessage)
  window = { width: 844, height: 390 }
  assert.deepEqual(pathTo(renderTree({ keepFailed: true }), isMessage), uprightPath, 'rotation keeps the failure message mounted')
  window = { width: 390, height: 844 }
  assert.deepEqual(pathTo(renderTree({ keepFailed: true }), isMessage), uprightPath, 'and so does turning back')
  window = { width: 844, height: 390 }
  const wide = render({ keepFailed: true })
  const column = wide.find((node) => node.type === 'ScrollView')
  assert.ok(column, 'sideways: the action column scrolls')
  assert.deepEqual(labels(all(column.props.children)), ['Retake', 'Try again'])
  window = { width: 1280, height: 800 }
  assert.ok(render({ keepFailed: true }).some((node) => node.type === 'ScrollView'), 'iPad sideways too')
  runtime.unmount()
  // The failure message announces itself once when it appears (it is rendered with the same React stand-in).
  const speech = createHookRuntime()
  current = speech
  const reason = message.type as (props: Record<string, unknown>) => Node
  const text = speech.render(reason, message.props)
  speech.render(reason, message.props)
  // Rotation re-renders the still-mounted message with the other orientation's props: no second announcement.
  speech.render(reason, { ...message.props, wide: !message.props.wide })
  assert.deepEqual(announced, [text.props.children], 'announced once, with the same words shown, across rotation')
  assert.match(String(text.props.children), /try again/i)
  speech.unmount()
}

// 9. The library is held by unfinished work (here a damaged Delete all marker). The Keep fails before copying, so
//    no keepsake file is staged, and Try again leaks nothing either. The same review stays with its photo; once the
//    library is repaired, Try again keeps it once.
{
  const h = harness()
  const shot = await h.snap()
  const marker = `${replayRoot}clear.json`
  h.env.files.set(marker, '{')
  const copies: string[] = []
  h.env.faults.writeGate = (uri) => {
    if (uri.startsWith(keepsakeRoot)) copies.push(uri)
    return undefined
  }
  assert.deepEqual(await withinTurns(h.keep(shot), 'Keep while the library is held'), { kind: 'failed' })
  assert.deepEqual(await withinTurns(h.keep(shot), 'Try again while the library is held'), { kind: 'failed' })
  await turns()
  assert.deepEqual(copies, [], 'a refused Keep copies nothing')
  assert.deepEqual(h.keepsakeFiles(), [], 'no staged copy leaks')
  assert.equal(h.shots.isReviewing(shot.uri), true, 'the review stays for Try again or Retake')
  assert.equal(h.env.files.has(shot.uri), true, 'with its photo')
  assert.deepEqual(h.deleted, [])
  h.env.files.delete(marker)
  assert.deepEqual(await withinTurns(h.keep(shot), 'Try again after repair'), { kind: 'kept', reviewing: true })
  await turns()
  assert.equal((await h.drawings()).length, 1)
  await h.consistent()
  assert.deepEqual(h.deleted, [shot.uri])
}

// 10. The library becomes held after the copy is staged but before the record write starts: admission at the
//     publication point throws, the record write never started, and the copy is removed even though a readback
//     would fail the same way.
{
  const h = harness()
  const shot = await h.snap()
  const marker = `${replayRoot}clear.json`
  h.env.faults.writeGate = (uri) => {
    if (uri.startsWith(keepsakeRoot)) h.env.files.set(marker, '{')
    return undefined
  }
  assert.deepEqual(await withinTurns(h.keep(shot), 'Keep held after staging'), { kind: 'failed' })
  h.env.faults.writeGate = undefined
  await turns()
  assert.deepEqual(h.keepsakeFiles(), [], 'the staged copy is removed')
  assert.deepEqual(h.recordFiles(), [])
  assert.equal(h.shots.isReviewing(shot.uri), true)
  assert.deepEqual(h.deleted, [])
}

// 11. A stale, buffered Keep tap after Retake (the review already dropped the photo): nothing is saved and the
//     temporary file isn't deleted a second time. Overlapping holds on one file are counted, and a release runs
//     once: the file is deleted after the last holder lets go, never while one still reads it.
{
  const deleted: string[] = []
  const shots = createSnapShots((uri) => { deleted.push(uri) })
  const capture = shots.begin()
  capture.own('tmp/a.jpg')
  assert.equal(capture.settle(true), true)
  shots.drop()
  assert.deepEqual(deleted, ['tmp/a.jpg'])
  let saves = 0
  const outcome = await keepReviewedShot(shots, { uri: 'tmp/a.jpg', width: 4, height: 3 }, async (isCurrent) => {
    saves += 1
    return { kind: isCurrent() ? 'kept' : 'canceled' }
  })
  assert.deepEqual(outcome, { kind: 'canceled' })
  assert.equal(saves, 0, 'a Keep of a photo no longer in review saves nothing')
  assert.deepEqual(deleted, ['tmp/a.jpg'], 'and deletes nothing twice')

  const next = shots.begin()
  next.own('tmp/b.jpg')
  assert.equal(next.settle(true), true)
  const first = shots.hold('tmp/b.jpg')
  const second = shots.hold('tmp/b.jpg')
  first()
  first()
  shots.drop()
  assert.deepEqual(deleted, ['tmp/a.jpg'], 'still held by the second save')
  second()
  assert.deepEqual(deleted, ['tmp/a.jpg', 'tmp/b.jpg'], 'deleted once, after the last release')
  second()
  first()
  assert.deepEqual(deleted, ['tmp/a.jpg', 'tmp/b.jpg'], 'releases are idempotent')
}

// 12. A Keep whose review was retired, after which the family went Back and chose Keep tracing: its late `kept` says
//     the review is gone, so the screen leaves the Celebration state alone. The drawing stays in My drawings.
{
  const h = harness()
  const shot = await h.snap()
  const write = deferred()
  h.env.faults.writeGate = (uri) => uri.startsWith(recordRoot) ? write.promise : undefined
  const outcome = h.keep(shot)
  await turns()
  h.shots.invalidate()
  h.shots.drop()
  // Back from aiming, then Keep tracing: no new review opens.
  h.shots.invalidate()
  write.open()
  const result = await withinTurns(outcome, 'late Keep')
  assert.equal(h.shots.isOpen(), true, 'the screen is still open')
  assert.deepEqual(result, { kind: 'kept', reviewing: false }, 'the screen must not react to it')
  h.env.faults.writeGate = undefined
  await turns()
  assert.equal((await h.drawings()).length, 1)
  await h.consistent()
}

// 13. The record lands, its acknowledgement is lost and the readback fails too. Once storage recovers, Try again finds
//     that drawing and reports it kept: no second record, no second copy.
{
  const h = harness()
  const shot = await h.snap()
  h.loseNextRecord()
  const first = await withinTurns(h.keep(shot), 'unconfirmed Keep')
  await turns()
  assert.equal(h.shots.isReviewing(shot.uri), true, 'the same review stays')
  assert.deepEqual(h.deleted, [])
  const [photo] = h.keepsakeFiles()
  assert.ok(photo, 'the copy stays while a drawing may use it')
  h.recover()
  const copies: string[] = []
  h.env.faults.writeGate = (uri) => { copies.push(uri); return undefined }
  assert.deepEqual(await withinTurns(h.keep(shot), 'Try again after recovery'), { kind: 'kept', reviewing: true })
  await turns()
  const kept = await h.drawings()
  assert.equal(kept.length, 1, 'one drawing of the photo, no duplicate')
  assert.equal(kept[0].paperPhoto!.uri, photo, 'the drawing the first Keep published')
  assert.deepEqual(copies, [], 'Try again wrote and copied nothing')
  await h.consistent()
  assert.deepEqual(h.deleted, [shot.uri], 'the temporary photo is deleted once')
  assert.deepEqual(first, { kind: 'unconfirmed', reviewing: true }, 'the first Keep said it may have been kept')
}

// 13b. The same doubt, but the record never landed: Try again saves it under the same file name, with no orphan copy.
{
  const h = harness()
  const shot = await h.snap()
  h.env.faults.writeFails = (uri) => {
    if (!uri.startsWith(recordRoot)) return false
    h.env.faults.infoFails = (other) => other.startsWith(recordRoot)
    return true
  }
  const first = await withinTurns(h.keep(shot), 'unconfirmed Keep that never landed')
  await turns()
  const [photo] = h.keepsakeFiles()
  assert.ok(photo, 'the copy stays while the result is unknown')
  h.recover()
  assert.deepEqual(await withinTurns(h.keep(shot), 'Try again'), { kind: 'kept', reviewing: true })
  await turns()
  const kept = await h.drawings()
  assert.equal(kept.length, 1)
  assert.equal(kept[0].paperPhoto!.uri, photo, 'the same identity is reused')
  await h.consistent()
  assert.deepEqual(h.deleted, [shot.uri])
  assert.deepEqual(first, { kind: 'unconfirmed', reviewing: true })
}

// 14. Try again while the record still can't be read, or while the whole library is held: still unconfirmed, and
//     nothing new is created. The attempt is remembered through both, so a later Try again keeps the photo once.
{
  const h = harness()
  const shot = await h.snap()
  h.loseNextRecord()
  const outcomes = [await withinTurns(h.keep(shot), 'unconfirmed Keep')]
  await turns()
  const before = [...h.env.files.keys()].sort()
  // Writes would work again; only reading the record still fails.
  h.env.faults.moveLost = undefined
  outcomes.push(await withinTurns(h.keep(shot), 'Try again while unreadable'))
  await turns()
  assert.deepEqual([...h.env.files.keys()].sort(), before, 'no second record or copy while unreadable')
  h.recover()
  const marker = `${replayRoot}clear.json`
  h.env.files.set(marker, '{')
  outcomes.push(await withinTurns(h.keep(shot), 'Try again while the library is held'))
  await turns()
  h.env.files.delete(marker)
  assert.deepEqual([...h.env.files.keys()].sort(), before, 'nor while the library is held')
  assert.equal(h.shots.isReviewing(shot.uri), true, 'the review stays with its photo')
  assert.deepEqual(h.deleted, [])
  assert.deepEqual(await withinTurns(h.keep(shot), 'Try again after recovery'), { kind: 'kept', reviewing: true })
  await turns()
  assert.equal((await h.drawings()).length, 1, 'kept once')
  await h.consistent()
  assert.deepEqual(h.deleted, [shot.uri])
  assert.deepEqual(outcomes, Array(3).fill({ kind: 'unconfirmed', reviewing: true }))
}

// 15. Retake after an unconfirmed Keep: the attempt is forgotten, never undone. A drawing that landed stays with its
//     photo, and the new photo is its own drawing, not mistaken for the first one.
{
  const h = harness()
  const shot = await h.snap()
  h.loseNextRecord()
  assert.deepEqual(await withinTurns(h.keep(shot), 'unconfirmed Keep'), { kind: 'unconfirmed', reviewing: true })
  h.shots.drop()
  assert.deepEqual(h.deleted, [shot.uri], 'Retake deletes the temporary photo once')
  h.recover()
  const next = await h.snap()
  const probe = h.shots.keep(next.uri)
  assert.equal(probe.earlier, undefined, 'the new review starts with no earlier attempt')
  probe.release()
  assert.deepEqual(await withinTurns(h.keep(next), 'Keep the retaken photo'), { kind: 'kept', reviewing: true })
  await turns()
  assert.deepEqual(h.deleted, [shot.uri, next.uri], 'each temporary photo is deleted once')
  const photos = (await h.drawings()).map((drawing) => h.env.files.get(drawing.paperPhoto!.uri)).sort()
  assert.deepEqual(photos, ['jpeg bytes 1', 'jpeg bytes 2'], 'one drawing per photo')
  await h.consistent()
}

// 16. Leaving review after an unconfirmed Keep, or while its write is still running: the drawing that landed stays
//     with its photo, and a late result says the review is gone, so the screen stays quiet.
for (const leave of ['after', 'during'] as const) {
  const h = harness()
  const shot = await h.snap()
  h.loseNextRecord()
  const write = deferred()
  if (leave === 'during') h.env.faults.writeGate = (uri) => uri.startsWith(recordRoot) ? write.promise : undefined
  const outcome = h.keep(shot)
  await turns()
  if (leave === 'after') await outcome
  h.shots.close()
  write.open()
  assert.deepEqual(await withinTurns(outcome, `unconfirmed Keep, left ${leave}`), { kind: 'unconfirmed', reviewing: leave === 'after' })
  await turns()
  assert.deepEqual(h.deleted, [shot.uri], 'the temporary photo is deleted once')
  h.recover()
  assert.deepEqual(await withinTurns(h.keep(shot), 'a stale Try again'), { kind: 'canceled' })
  await turns()
  assert.equal((await h.drawings()).length, 1, 'the published drawing is not deleted')
  await h.consistent()
}

console.log('Paper Keep checks passed')
