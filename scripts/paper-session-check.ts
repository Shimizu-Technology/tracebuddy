import assert from 'node:assert/strict'

import { createPracticeImageCleanup } from '../mobile/src/data/practiceImageCleanup'
import { bandInScene, clampToBand, dragFrame, frameBounds, liftedPoint, sheetLift } from '../mobile/src/features/paper/guideMotion'
import type { Pose } from '../mobile/src/features/paper/guideMotion'
import { defaultGuideSetup, fitPage, readRememberedSetup } from '../mobile/src/features/paper/paperModel'
import type { GuideSetup } from '../mobile/src/features/paper/paperModel'
import { createPhotoHandoff } from '../mobile/src/features/paper/photoHandoff'
import { createSetupStore, StaleSetupError } from '../mobile/src/features/paper/setupPersistence'
import { createSetupTracker } from '../mobile/src/features/paper/setupTracker'
import { createOperationQueue } from '../mobile/practiceOperations'

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

// 1. Dragging down with the More card open: the frame (handles included) stays in the visible band above it.
{
  const screen = { width: 834, height: 1194 }
  const rest = { x: 417, y: 560 }
  const page = fitPage(screen, 'portrait')
  const cover = 420
  const topLimit = 24 + 12 + 52
  const margin = 12
  const screenBand = { top: topLimit + margin, bottom: screen.height - cover - margin, left: margin, right: screen.width - margin }
  let pose: Pose = { x: 0, y: 0, scale: 1, rotation: 0 }
  // The lift settled before the gesture; the band is in scene coordinates under that lift.
  const lift = sheetLift({ screen, sheetHeight: cover, topLimit, center: rest, bounds: frameBounds(page, 1, 0), margin })
  const band = bandInScene(screenBand, screen, lift)
  let finger = { x: 417, y: 600 }
  for (let frame = 0; frame < 40; frame += 1) {
    const next = { x: finger.x + 3, y: finger.y + 12 }
    pose = clampToBand(dragFrame(pose, finger, next, rest, screen), page, rest, band)
    finger = next
  }
  const bounds = frameBounds(page, pose.scale, pose.rotation)
  const bottom = liftedPoint({ x: rest.x + pose.x, y: rest.y + pose.y + bounds.height / 2 }, screen, lift)
  const top = liftedPoint({ x: rest.x + pose.x, y: rest.y + pose.y - bounds.height / 2 }, screen, lift)
  assert.ok(bottom.y <= screen.height - cover - margin + 1e-6, `dragged down 480 pt, the frame stays above the card (${bottom.y})`)
  assert.ok(top.y >= topLimit + margin - 1e-6, 'and below the top buttons')
  const grown = clampToBand({ x: 0, y: 0, scale: 2.2, rotation: 30 }, page, rest, band)
  const grownBounds = frameBounds(page, grown.scale, grown.rotation)
  assert.ok(grownBounds.height <= band.bottom - band.top + 1e-6 && grownBounds.width <= band.right - band.left + 1e-6, 'a pinch can\'t grow it past the band')
  const inside: Pose = { x: 0, y: 0, scale: 0.5, rotation: 0 }
  const kept = clampToBand(inside, page, rest, band)
  assert.ok(Math.abs(kept.x - inside.x) < 1e-9 && Math.abs(kept.scale - inside.scale) < 1e-9, 'a guide already inside is left alone')
}

// 2. Remembered setup, through the tracker and store the hook uses.
await (async () => {
  const makeStore = () => {
    let stored: string | null = null
    let failWrites = 0
    let failReads = 0
    let writeDelay = 1
    const writes: string[] = []
    const queue = createOperationQueue()
    const io = {
      read: async () => {
        await tick()
        if (failReads > 0) {
          failReads -= 1
          throw new Error('read failed')
        }
        return stored
      },
      write: async (raw: string) => {
        for (let i = 0; i < writeDelay; i += 1) await tick()
        if (failWrites > 0) {
          failWrites -= 1
          throw new Error('disk full')
        }
        stored = raw
        writes.push(raw)
      },
    }
    return {
      store: createSetupStore(io, queue),
      queue,
      saved: (orientation: 'portrait' | 'landscape') => readRememberedSetup(stored, orientation)?.setup,
      failNextWrites: (count: number) => { failWrites = count },
      failNextReads: (count: number) => { failReads = count },
      slowWrites: (count: number) => { writeDelay = count },
      writes,
    }
  }
  const make = (backing: ReturnType<typeof makeStore>) => {
    let onScreen: GuideSetup = { ...defaultGuideSetup }
    const tracker = createSetupTracker({
      store: backing.store,
      read: () => onScreen,
      apply: (setup) => { onScreen = setup },
      restore: (raw, orientation) => readRememberedSetup(raw, orientation)?.setup ?? defaultGuideSetup,
    })
    return { tracker, move: (setup: Partial<GuideSetup>) => { onScreen = { ...onScreen, ...setup } }, screen: () => onScreen }
  }
  const settle = async () => { for (let i = 0; i < 20; i += 1) await tick() }

  // No JS gesture callbacks yet. Flush only changed values and keep the outgoing
  // owner's last pose available even when the first write fails.
  {
    const backing = makeStore()
    const { tracker, move, screen } = make(backing)
    await tracker.load('portrait')
    await tracker.flush()
    assert.equal(backing.writes.length, 0, 'an untouched setup stays unwritten')
    move({ x: 23, y: 41, rotation: 15, scale: 1.2 })
    backing.failNextWrites(1)
    await tracker.load('landscape')
    assert.deepEqual(screen(), defaultGuideSetup)
    await tracker.load('portrait')
    assert.deepEqual(screen(), { ...defaultGuideSetup, x: 23, y: 41, rotation: 15, scale: 1.2 })
    await tracker.flush()
    assert.equal(backing.writes.length, 1, 'no extra writes for unchanged or default setups')
  }

  // `read` is meant to observe `apply` at once (syncedValue.ts). If it ever lags, an untouched setup still must not
  // take the previous orientation's values for an edit and save them over this one's record.
  {
    const backing = makeStore()
    let onScreen: GuideSetup = { ...defaultGuideSetup, opacity: 0.25 }
    let queued: GuideSetup | null = null
    const tracker = createSetupTracker({
      store: backing.store,
      read: () => onScreen,
      apply: (setup) => { queued = setup },
      restore: () => ({ ...defaultGuideSetup, opacity: 0.6 }),
    })
    await tracker.load('landscape')
    await tracker.flush()
    assert.equal(backing.writes.length, 0, 'another load\'s values are never saved as an untouched setup\'s edit')
    onScreen = queued!
    await tracker.flush()
    assert.equal(backing.writes.length, 0)
    onScreen = { ...onScreen, x: 9 }
    await tracker.flush()
    assert.deepEqual(backing.saved('landscape'), { ...defaultGuideSetup, opacity: 0.6, x: 9 }, 'a change made after its own values arrived is saved')
  }

  // A read that fails after a reset is stale, like one that succeeds late. A failure of the current load stays itself.
  {
    const unreadable = new Error('disk unreadable')
    let fail!: (error: Error) => void
    const store = createSetupStore({ read: () => new Promise((_resolve, reject) => { fail = reject }), write: async () => undefined }, createOperationQueue())
    const stale = assert.rejects(store.load('portrait'), StaleSetupError)
    await tick()
    store.invalidate()
    fail(unreadable)
    await stale
    const current = assert.rejects(store.load('portrait'), (error) => error === unreadable)
    await tick()
    fail(unreadable)
    await current
  }

  for (const edit of ['begin', 'markDirty'] as const) {
    const backing = makeStore()
    const { tracker, move } = make(backing)
    await tracker.load('portrait')
    const oldInstance = tracker.instance()
    const oldEdit = edit === 'begin' ? tracker.begin(oldInstance) : null
    if (edit === 'markDirty') tracker.markDirty(oldInstance)
    move({ x: 30, opacity: 0.8 })
    const oldGeneration = backing.store.generation()
    backing.store.invalidate()
    await tracker.flush()
    assert.equal(tracker.end(oldEdit, oldInstance), false)
    assert.equal(tracker.markDirty(oldInstance), false)
    await tracker.flush()
    backing.store.record('portrait', defaultGuideSetup, oldGeneration)
    await backing.store.saveAll()
    assert.equal(tracker.owner(), null)
    assert.equal(tracker.isDirty(), false)
    assert.equal(backing.writes.length, 0, 'no pre-reset edit survives a delayed flush or end')
    await tracker.load('portrait')
    const freshEdit = tracker.begin()
    assert.ok(freshEdit, 'a freshly loaded owner can begin an edit again')
    // A delayed end from before the reset cannot consume the new edit.
    assert.equal(tracker.end(oldEdit), false)
    move({ x: 55 })
    await tracker.flush()
    move({ x: 65 })
    await tracker.flush()
    assert.equal(backing.saved('portrait')?.x, 65, 'the new edit stays active after a stale pre-reset end')
    assert.equal(tracker.end(freshEdit), true)
    await tracker.flush()
  }

  // Repeat orientation (A -> B -> A) and concurrent edits: an old edit token or double end never consumes a newer edit.
  {
    const backing = makeStore()
    const { tracker, move } = make(backing)
    assert.equal(await tracker.load('portrait'), true)
    const firstInstance = tracker.instance()
    const oldEdit = tracker.begin(firstInstance)
    assert.ok(oldEdit)
    await tracker.load('landscape')
    await tracker.load('portrait')
    const secondInstance = tracker.instance()
    assert.notEqual(secondInstance, firstInstance, 'reloading the same orientation gets a fresh instance id')
    const newEdit = tracker.begin(secondInstance)
    const concurrentEdit = tracker.begin(secondInstance)
    assert.ok(newEdit && concurrentEdit)
    assert.equal(tracker.begin(firstInstance), null, 'stale instance cannot start an edit')
    assert.equal(tracker.markDirty(firstInstance), false, 'stale instance cannot mark dirty')
    assert.equal(tracker.end(oldEdit), false, 'old gesture end from first portrait load is rejected')
    assert.equal(tracker.end(oldEdit, firstInstance), false)
    assert.equal(tracker.end(concurrentEdit, secondInstance), true)
    assert.equal(tracker.end(concurrentEdit, secondInstance), false, 'double end cannot consume the remaining edit')
    move({ x: 22 })
    await tracker.flush()
    move({ x: 44 })
    await tracker.flush()
    assert.equal(backing.saved('portrait')?.x, 44, 'the surviving edit stays dirty across flushes')
    assert.equal(tracker.end(newEdit, secondInstance), true)
    await tracker.flush()
    assert.equal(tracker.isDirty(), false)
    // Closing on exit disarms delayed callbacks.
    tracker.close()
    assert.equal(tracker.owner(), null)
    assert.equal(tracker.begin(secondInstance), null)
    assert.equal(tracker.markDirty(secondInstance), false)
  }

  // A flush in the middle of a gesture (the app goes to the background before the fingers lift).
  {
    const backing = makeStore()
    const { tracker, move } = make(backing)
    assert.equal(await tracker.load('portrait'), true)
    const activeEdit = tracker.begin() // the gesture starts
    assert.ok(activeEdit)
    move({ x: 33, y: 44, scale: 1.4 }) // the fingers move; nothing has finalized yet
    await tracker.flush() // background
    assert.deepEqual(backing.saved('portrait'), { ...defaultGuideSetup, x: 33, y: 44, scale: 1.4 }, 'the in-progress edit is saved')
    move({ x: 50 }) // still dragging after the flush
    await tracker.flush()
    assert.equal(backing.saved('portrait')?.x, 50, 'the gesture stays dirty until it ends')
    assert.equal(tracker.end(activeEdit), true)
    await tracker.flush()
    assert.equal(tracker.isDirty(), false, 'clean once it ended and saved')
  }

  // A turn in the middle of a gesture saves the edit for the orientation that owns it.
  {
    const backing = makeStore()
    const { tracker, move } = make(backing)
    await tracker.load('portrait')
    tracker.begin()
    move({ x: -20 })
    const loading = tracker.load('landscape')
    assert.equal(tracker.owner(), null, 'controls stay gated while the new orientation loads')
    await loading
    await settle()
    assert.equal(backing.saved('portrait')?.x, -20, 'the edit went to portrait')
    assert.equal(backing.saved('landscape'), undefined, 'not to landscape')
    assert.equal(tracker.owner(), 'landscape')
  }

  // #52: a failed save, a turn there and back: the newest edit comes back, not the older stored record.
  {
    const backing = makeStore()
    const { tracker, move, screen } = make(backing)
    await tracker.load('portrait')
    move({ x: 7 })
    tracker.markDirty()
    await tracker.flush()
    move({ x: 10, opacity: 0.9 })
    tracker.markDirty()
    backing.failNextWrites(3)
    assert.equal(await tracker.flush(), false, 'the save failed')
    await tracker.load('landscape') // the retry fails too
    move({ x: -3 })
    tracker.markDirty()
    await tracker.load('portrait') // and again
    await settle()
    assert.equal(backing.saved('portrait')?.x, 7, 'storage still has the older setup')
    assert.deepEqual({ x: screen().x, opacity: screen().opacity }, { x: 10, opacity: 0.9 }, 'the turn back shows the newest edit')
    assert.equal(await tracker.flush(), true, 'the next retry works')
    assert.equal(backing.saved('portrait')?.x, 10)
    assert.equal(backing.saved('landscape')?.x, -3, 'each orientation keeps its own newest edit')
  }

  // An older write finishing late never retires a newer edit, and the newest edit is what lands.
  {
    const backing = makeStore()
    const { tracker, move } = make(backing)
    await tracker.load('portrait')
    backing.slowWrites(6)
    move({ x: 5 })
    tracker.markDirty()
    const older = tracker.flush()
    await tick()
    await tick()
    move({ x: 6 }) // while the first write is in flight
    tracker.markDirty()
    const newer = tracker.flush()
    await Promise.all([older, newer])
    assert.equal(backing.saved('portrait')?.x, 6, 'the newer setup stays saved')
    assert.equal(backing.store.unsaved('portrait'), null, 'and only its own write retired it')
    backing.slowWrites(1)
  }

  // A failed write of an older edit, retried while a newer edit exists, writes the newer one.
  {
    const backing = makeStore()
    const { tracker, move } = make(backing)
    await tracker.load('portrait')
    move({ x: 5 })
    tracker.markDirty()
    backing.failNextWrites(1)
    const failing = tracker.flush()
    move({ x: 6 })
    tracker.markDirty()
    tracker.flush()
    await failing
    await settle()
    assert.equal(backing.saved('portrait')?.x, 6)
    assert.equal(backing.writes.some((raw) => readRememberedSetup(raw, 'portrait')?.setup.x === 5 && raw === backing.writes.at(-1)), false, 'the old edit never lands last')
  }

  // A failed load is not "nothing saved": nothing is applied, the controls stay gated, and a retry loads it.
  {
    const backing = makeStore()
    const first = make(backing)
    await first.tracker.load('portrait')
    first.move({ x: 77, scale: 0.8 })
    first.tracker.markDirty()
    await first.tracker.flush()
    const { tracker, move, screen } = make(backing)
    backing.failNextReads(1)
    assert.equal(await tracker.load('portrait'), false)
    assert.equal(tracker.owner(), null, 'gated: no owner after a failed read')
    move({ x: 0, scale: 1 })
    tracker.markDirty()
    await tracker.flush()
    assert.equal(backing.saved('portrait')?.x, 77, 'an edit while gated can\'t overwrite the real saved setup')
    assert.equal(await tracker.load('portrait'), true)
    assert.equal(screen().x, 77, 'the retry restores the real setup')
  }

  // A cancelled or overtaken load applies nothing.
  {
    const backing = makeStore()
    const { tracker, screen, move } = make(backing)
    move({ x: 123 })
    const cancelled = tracker.load('portrait')
    tracker.cancelLoad() // the screen closed
    assert.equal(await cancelled, false)
    assert.equal(screen().x, 123, 'a cancelled load leaves the guide alone')
    assert.equal(tracker.owner(), null)
    const first = tracker.load('portrait')
    const second = tracker.load('landscape')
    assert.equal(await first, false, 'an overtaken load is stale')
    assert.equal(await second, true)
    assert.equal(tracker.owner(), 'landscape')
  }

  // A reset of the library drops unsaved edits; saves and loads from before it don't write or apply.
  {
    const backing = makeStore()
    const { tracker, move, screen } = make(backing)
    await tracker.load('portrait')
    move({ x: 40 })
    tracker.markDirty()
    backing.failNextWrites(1)
    await tracker.flush()
    assert.equal(backing.store.unsaved('portrait')?.x, 40, 'a failed save is kept')
    // A save admitted before the reset, still waiting in the queue behind other work.
    let release!: () => void
    const blocker = backing.queue(() => new Promise<void>((resolve) => { release = resolve }))
    move({ x: 41 })
    tracker.markDirty()
    const queued = tracker.flush()
    const loading = backing.store.load('portrait')
    backing.store.invalidate() // the reset is admitted
    const cleared = backing.queue(async () => { /* the reset's own work */ })
    await settle()
    release()
    await Promise.all([blocker, cleared])
    assert.equal(await queued, false, 'the queued save is refused')
    await assert.rejects(loading, StaleSetupError, 'a read from before the reset is stale')
    assert.equal(backing.saved('portrait'), undefined, 'nothing from before the reset was written')
    assert.equal(backing.store.unsaved('portrait'), null, 'and no unsaved edit survives it')
    await tracker.flush()
    assert.equal(backing.saved('portrait'), undefined, 'a later flush has nothing old to retry')
    const reload = make(backing)
    assert.equal(await reload.tracker.load('portrait'), true)
    assert.equal(reload.screen().x, defaultGuideSetup.x, 'the reset setup stays reset')
    void screen
  }
})()

// 3. A photo survives the move from the Picture sheet to On paper to Draw or Stick to paper, and the cleanup
//    sweep removes it only after the last screen lets go (and only if no saved drawing uses it).
await (async () => {
  const documents = 'file:///Documents/'
  const photo = `${documents}tracebuddy-uploads/photo-1.jpg`
  const files = new Set([photo])
  const cleanup = createPracticeImageCleanup(documents, {
    list: async () => [...files].map((uri) => uri.split('/').pop() ?? ''),
    readReferences: async () => [],
    remove: async (uri) => { files.delete(uri) },
  })
  const timers: (() => void)[] = []
  const keep = (uris: readonly string[]) => {
    const release = cleanup.acquire(uris)
    return () => {
      release()
      return cleanup.sweep(uris)
    }
  }
  const handoff = createPhotoHandoff(keep, (run) => {
    timers.push(run)
    return () => { timers.splice(timers.indexOf(run), 1) }
  }, 10000)

  // Picture sheet → On paper: the sheet hands off, unmounts (its own lease ends), a sweep runs mid-transition.
  const sheet = keep([photo])
  handoff.handOff(photo)
  await sheet()
  await cleanup.sweep()
  assert.ok(files.has(photo), 'kept during the sheet → On paper switch')
  const paper = handoff.hold(photo)
  assert.equal(handoff.pending(photo), false, 'On paper took over the hand-off')
  // On paper → Stick to paper (AR): hand off, On paper stays mounted underneath.
  handoff.handOff(photo)
  const stick = handoff.hold(photo)
  await cleanup.sweep()
  assert.ok(files.has(photo), 'kept while Stick to paper is open')
  await stick()
  // On paper → Draw instead: hand off, On paper unmounts before Draw's lease, a sweep runs in between.
  handoff.handOff(photo)
  await paper()
  await cleanup.sweep()
  assert.ok(files.has(photo), 'kept during the On paper → Draw switch')
  // Draw never claims it through this hand-off (it takes its own lease); the hand-off lapses on its own.
  const draw = keep([photo])
  timers.splice(0).forEach((run) => run())
  await tick()
  await cleanup.sweep()
  assert.ok(files.has(photo), 'Draw still holds it')
  await draw()
  await cleanup.sweep()
  assert.equal(files.has(photo), false, 'after the last screen lets go, an unsaved photo is cleaned up')
})()

console.log('Paper session checks passed.')
