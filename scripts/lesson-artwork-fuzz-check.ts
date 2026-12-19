// Random sequences on two devices against the one rule for lesson artwork (lessonArtworkInvariant.ts): a mark a child made
// is never removed from every picture on a device unless the child removed it, by undo, erase or Delete, on that picture.
// The real storage, lesson, library and backup modules run over in-memory fakes. A relaunch is a fresh set of modules.
// Synthetic data only. No device render.
//
//   LESSON_FUZZ_SEEDS=5000 npx tsx scripts/lesson-artwork-fuzz-check.ts    more seeds
//   LESSON_FUZZ_FROM=1234 LESSON_FUZZ_SEEDS=1 …                            one seed
//   LESSON_FUZZ_REPLAY='[…]' …                                             the steps a failure printed
import assert from 'node:assert/strict'
import { drawingLessonById } from '../shared/lessons/drawingLessons'
import type { DrawingLesson } from '../shared/lessons/drawingLessons'
import type { PracticeStroke, SavedPracticeSession } from '../mobile/practiceStorageModel'
import { drawingRecordFileName } from '../mobile/src/data/drawingRecords'
import { newDrawing, nextEditTime } from '../mobile/src/data/drawingSession'
import { lessonArchiveParts, parseLessonAttemptRecord, parseLessonProgress } from '../mobile/src/data/lessonAttempts'
import { openDrawingLease, previousWorkSessionKey } from '../mobile/src/data/previousWork'
import { learningProgressKey } from '../mobile/src/data/storageKeys'
import { lessonArchiveId, lessonSessionId } from '../mobile/src/features/learn/lessonPractice'
import { nativeEnv, recordRoot, replayRoot, withinTurns } from './native-storage-fakes'
import { olderApp } from './older-app'

// --- Time -------------------------------------------------------------------------------------------------------------------
const RealDate = Date
let clock = 0
/** Every date the app makes comes from here, so a seed always runs the same way and a device's clock can move back. */
globalThis.Date = class extends RealDate {
  constructor(...args: [] | [number | string | Date]) { super(...(args.length ? args : [clock]) as [number]) }
  static now() { return clock }
} as DateConstructor
/** Attempt IDs are random. These never repeat within a run, and each run has the same ones. */
let ids = 0
Math.random = () => ((ids += 1) * 0.6180339887498949) % 1

function randomNumbers(seed: number) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let value = Math.imul(state ^ (state >>> 15), state | 1)
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}

// --- Pictures ---------------------------------------------------------------------------------------------------------------
const metadata = drawingLessonById('simple/fish')!
const fish = { ...metadata, strokeWidth: 9, steps: Array.from({ length: metadata.stepCount }, () => ({ say: 'Draw', strokes: [], dots: [] })) } as DrawingLesson
const last = fish.steps.length - 1
const slotId = lessonSessionId(fish)
const stroke = (mark: number, mode: 'draw' | 'erase' = 'draw'): PracticeStroke => ({
  path: `M ${mark} 0 L ${mark} 9`, color: '#18243A', width: 4, opacity: 1, mode, lessonStep: 0,
})
const sticker = (mark: number) => ({ stickerId: 'star', kind: 'shape' as const, label: `${mark}`, x: 1, y: 1, width: 90, height: 90, rotation: 0, opacity: 1, svg: '<svg/>' })
const markOf = ({ path }: PracticeStroke) => Number(path.split(' ')[1])
/** What can be seen: this eraser clears every stroke under it. Stickers lie on top. */
function seen({ strokes, stickers }: SavedPracticeSession) {
  const top = strokes.slice(strokes.findLastIndex(({ mode }) => mode === 'erase') + 1)
  return new Set([...top.map(markOf), ...stickers.map(({ label }) => Number(label))])
}
const seenIn = (drawings: readonly SavedPracticeSession[]) => new Set(drawings.flatMap((drawing) => [...seen(drawing)]))
const show = ({ sessionId, strokes, stickers, updatedAt, lessonFinished }: SavedPracticeSession) =>
  `${sessionId === slotId ? 'lesson' : sessionId.replace(`keepsake-${slotId}-`, 'archive ')} @${updatedAt}${lessonFinished ? ' finished' : ''}: ${strokes.map((item) => (item.mode === 'erase' ? 'E' : '') + markOf(item)).join(' ')}${stickers.map(({ label }) => ` s${label}`).join('')}`

// --- A run -------------------------------------------------------------------------------------------------------------------
type Env = ReturnType<typeof nativeEnv>
const kinds = ['draw', 'draw on', 'sticker', 'undo', 'erase', 'redraw', 'finish', 'again', 'delete', 'color', 'edit archive', 'back up', 'restore', 'restore twice',
  'older draw', 'older finish', 'older again', 'older color', 'older step', 'relaunch', 'clock', 'tear', 'mend'] as const
type Kind = typeof kinds[number]
const weights: Record<Kind, number> = {
  draw: 10, 'draw on': 4, sticker: 2, undo: 4, erase: 3, redraw: 2, finish: 6, again: 9, delete: 4, color: 6, 'edit archive': 5, 'back up': 12, restore: 14, 'restore twice': 4,
  'older draw': 3, 'older finish': 1, 'older again': 2, 'older color': 2, 'older step': 2, relaunch: 3, clock: 5, tear: 1, mend: 2,
}
type Fault = { kind: 'stop' | 'one' | 'lost' | 'read slot' | 'read archive' | 'look'; at: number }
/** Everything a step needs, decided up front, so a failing run can leave steps out and still mean the same. */
type Step = { kind: Kind; device: 0 | 1; pick: number; fault?: Fault }
type Backup = { json: string; erased: Set<number> }
type Device = {
  kv: Map<string, string>; files: Map<string, string>; env: Env
  /** Marks that have to be in some picture here. */
  owed: Set<number>
  /** Marks erased in some picture here, or on the device a restored backup came from. An eraser may come with its picture. */
  erased: Set<number>
  /** Files damaged here that nothing has replaced yet. */
  torn: Set<string>
}
const totals = { steps: 0, restores: 0, conflicts: 0, faults: 0, learnBlocked: 0 }

const at = <T>(list: readonly T[], pick: number) => list[Math.floor(pick * list.length)] as T | undefined
const copyOf = ({ kv, files }: { kv: Map<string, string>; files: Map<string, string> }) => nativeEnv({ kv: new Map(kv), files: new Map(files) })
const fileOf = (id: string) => recordRoot + drawingRecordFileName(id)
const progressOf = (env: Env) => parseLessonProgress(env.kv.get(learningProgressKey) ?? null)
const legacySize = { width: 370, height: 564 }

function inject(env: Env, { kind, at: when }: Fault, pick: number) {
  let writes = 0
  const fails = () => (kind === 'stop' ? (writes += 1) >= when : (writes += 1) === when)
  if (kind === 'stop' || kind === 'one') Object.assign(env.faults, { writeFails: fails, copyFails: fails, setFails: fails, removeFails: fails })
  if (kind === 'lost') env.faults.moveLost = fails
  if (kind === 'read slot') env.faults.readFails = (uri) => uri.startsWith(fileOf(slotId))
  if (kind === 'look') env.faults.infoFails = (uri) => uri.startsWith(recordRoot) && fails()
  if (kind === 'read archive') {
    const file = at([...env.files.keys()].filter((uri) => uri.startsWith(`${recordRoot}keepsake`)).sort(), pick)
    env.faults.readFails = (uri) => uri === file
  }
}

const newFish = (): SavedPracticeSession => ({ ...newDrawing({ kind: 'drawing', drawingId: 'fish', drawingName: 'Fish', drawingTheme: 'Ocean' }), sessionId: slotId, title: 'Fish' })

async function run(steps: readonly Step[], trace?: (line: string) => void) {
  clock = RealDate.parse('2026-03-01T00:00:00.000Z')
  const clocks = [clock, clock]
  ids = 0
  let mark = 100
  const devices = [0, 1].map((): Device => {
    const env = nativeEnv()
    return { kv: env.kv, files: env.files, env, owed: new Set(), erased: new Set(), torn: new Set() }
  })
  const backups: Backup[] = []

  /** What a family finds on this device after a relaunch, without changing what is on it. */
  async function look(device: Device) {
    const env = copyOf(device)
    const gallery = await withinTurns(env.galleryDrawings(), 'My drawings')
    const learn = await withinTurns(nativeEnv(env).lessons.readLessonAttempt(fish), 'Learn').then(({ drawing }) => ({ drawing }), (error: Error) => ({ error }))
    const drawing = 'drawing' in learn ? learn.drawing : null
    return { env: nativeEnv(env), gallery, learn, pictures: [...gallery.filter(({ sessionId }) => sessionId !== drawing?.sessionId), ...(drawing ? [drawing] : [])] }
  }

  async function check(device: Device, optional: ReadonlySet<number>, label: string) {
    const { env, gallery, learn, pictures } = await look(device)
    const now = seenIn(pictures)
    const lost = [...device.owed].filter((item) => !now.has(item) && !optional.has(item))
    assert.deepEqual(lost, [], `${label}: marks ${lost.join(', ')} are in no picture. There are:\n  ${pictures.map(show).join('\n  ')}`)
    if ('error' in learn) {
      totals.learnBlocked += 1
      assert.ok(device.torn.has(slotId), `${label}: Learn doesn't open: ${learn.error.stack}`)
      // Damaged for good. What shows can still be deleted, and then the lesson opens.
      if (gallery.some(({ sessionId }) => sessionId === slotId)) {
        assert.equal(await withinTurns(env.library.deleteDrawing(slotId), 'Delete'), true, `${label}: the damaged lesson drawing can be deleted`)
        await withinTurns(nativeEnv(env).lessons.readLessonAttempt(fish), 'Learn')
      }
      for (const { sessionId } of gallery) if (sessionId !== slotId) await withinTurns(env.lessons.readDrawingToOpen(sessionId), 'open an archive')
    } else if (!learn.drawing) assert.equal(progressOf(env).unfinishedLessons, undefined, `${label}: nothing is left unfinished`)
    assert.deepEqual([...env.files.keys()].filter((uri) => uri.startsWith(`${replayRoot}intents`)), [], `${label}: no restore is left unfinished`)
    const raw = JSON.parse(env.kv.get(learningProgressKey) ?? '{}').lessonAttempts?.byLessonId?.[fish.id]
    if (raw) assert.ok(parseLessonAttemptRecord(raw), `${label}: the attempt record can be read: ${JSON.stringify(raw)}`)
    device.owed = now
    return pictures
  }

  /** Adds the marks the child takes away in this step to `optional`, even if it then fails. Nothing else may go. */
  async function act(device: Device, step: Step, optional: Set<number>): Promise<string | undefined> {
    const { env } = device
    const { kind, pick } = step
    const { library, lessons } = env
    const takes = (drawing: SavedPracticeSession | null, left?: SavedPracticeSession) => {
      const stays = left ? seen(left) : new Set<number>()
      if (drawing) for (const item of seen(drawing)) if (!stays.has(item)) optional.add(item)
    }
    const edited = (drawing: SavedPracticeSession, change: Partial<SavedPracticeSession>) => ({ ...drawing, ...change, updatedAt: nextEditTime(drawing.updatedAt) })
    /** Back, undone, erased or drawn over: one edit of a picture that is open. */
    function edit(drawing: SavedPracticeSession, how: Kind) {
      const { strokes, stickers } = drawing
      let next: SavedPracticeSession
      if (how === 'undo') next = stickers.length ? edited(drawing, { stickers: stickers.slice(0, -1) }) : edited(drawing, { strokes: strokes.slice(0, -1) })
      else if (how === 'erase') next = edited(drawing, { strokes: [...strokes, stroke(mark += 1, 'erase')] })
      else if (how === 'redraw') next = edited(drawing, { strokes: [stroke(mark += 1)], stickers: [] })
      else if (how === 'sticker') next = edited(drawing, { stickers: [...stickers, sticker(mark += 1)] })
      else next = edited(drawing, { strokes: [...strokes, stroke(mark += 1)] })
      takes(drawing, next)
      if (how === 'erase') for (const item of seen(drawing)) if (!seen(next).has(item)) device.erased.add(item)
      return next
    }
    const published = (drawing: SavedPracticeSession) => { for (const item of seen(drawing)) if (!optional.has(item)) device.owed.add(item) }

    if (kind === 'draw' || kind === 'draw on' || kind === 'sticker' || kind === 'undo' || kind === 'erase' || kind === 'redraw' || kind === 'finish') {
      // `draw on`: the player was open all along, so nothing settled the lesson first.
      const drawing = kind === 'draw on' ? await library.readDrawing(slotId) : (await lessons.readLessonAttempt(fish)).drawing
      if (!drawing && kind !== 'draw' && kind !== 'draw on') return 'nothing to edit'
      const next = kind === 'finish' ? edited(drawing!, { lessonFinished: true, finishedAt: new Date().toISOString() }) : edit(drawing ?? newFish(), kind)
      const lease = openDrawingLease(slotId, drawing)
      if (await library.saveDrawing(next, lease) !== 'saved') return 'not saved'
      published(next)
      // A step is only written on Next or Finish.
      if (pick > 0.3 || kind === 'finish') await lessons.saveLessonProgress(fish, kind === 'finish' ? last : 1 + Math.floor(pick * (last - 1)), kind === 'finish', lease, () => true)
      return show(next)
    }
    if (kind === 'again') {
      const drawing = await library.readDrawing(slotId)
      return drawing ? await lessons.restartSavedLesson(fish, openDrawingLease(slotId, drawing), () => true) : 'nothing to start over'
    }
    if (kind === 'delete' || kind === 'color' || kind === 'edit archive') {
      const gallery = (await env.galleryDrawings()).sort((a, b) => a.sessionId < b.sessionId ? -1 : 1)
      const picture = at(kind === 'delete' ? gallery : gallery.filter(({ sessionId }) => sessionId !== slotId), pick)
      if (!picture) return 'no picture'
      if (kind === 'delete') {
        takes(picture)
        // The lesson's copy of this very picture goes with the one tile that stands for both.
        await library.deleteDrawing(picture.sessionId)
        return show(picture)
      }
      const open = await lessons.readDrawingToOpen(picture.sessionId)
      if (!open) return 'gone'
      const next = edit(open, kind === 'color' ? 'draw' : at(['undo', 'erase', 'redraw', 'sticker'] as const, (pick * 977) % 1)!)
      if (await library.saveDrawing(next, openDrawingLease(open.sessionId, open)) === 'saved') published(next)
      return show(next)
    }
    if (kind === 'back up') {
      const before = (await look(device)).pictures
      await withinTurns(env.backupModule('').shareDrawingBackup(legacySize), 'backup')
      const json = env.shared.at(-1)!
      const inFile = seenIn(JSON.parse(json).drawings)
      const missing = [...seenIn(before)].filter((item) => !inFile.has(item))
      assert.deepEqual(missing, [], `marks ${missing.join(', ')} are not in the backup:\n  ${JSON.parse(json).drawings.map(show).join('\n  ')}`)
      backups.push({ json, erased: new Set(device.erased) })
      return `backup ${backups.length - 1}: ${JSON.parse(json).drawings.map(show).join(' | ')}`
    }
    if (kind === 'restore' || kind === 'restore twice') {
      // Mostly a recent one.
      const index = backups.length - 1 - Math.floor(pick * pick * backups.length)
      const backup = backups[index]
      if (!backup) return 'no backup'
      const erasedHere = new Set(device.erased)
      for (const item of backup.erased) { device.erased.add(item); optional.add(item) }
      const result = (await withinTurns(env.backupModule(backup.json).pickAndRestoreDrawingBackup(), 'restore'))!
      totals.restores += 1
      if (result.conflicts) totals.conflicts += 1
      else for (const item of seenIn(JSON.parse(backup.json).drawings)) if (!erasedHere.has(item)) { device.owed.add(item); optional.delete(item) }
      if (result.settingsFailed) return `backup ${index}, without its settings`
      // The same file again changes nothing.
      const [one, two] = [copyOf(device), copyOf(device)]
      const again = await withinTurns(two.backupModule(backup.json).pickAndRestoreDrawingBackup(), 'the same backup again')
      const pictures = async (each: Env) => (await each.native.previousWorkStorage.loadPreviousWorkSessions(() => true, () => undefined)).map(show).sort()
      const places = (each: Env) => {
        const { stepByLessonId, completedLessonIds, unfinishedLessons } = progressOf(each)
        return { stepByLessonId, completedLessonIds, unfinishedLessons }
      }
      const before = [await pictures(one), places(one)]
      assert.deepEqual([await pictures(two), places(two)], before, `backup ${index} restored again changes something`)
      assert.deepEqual([again?.added, again?.updated, again?.conflicts], [0, 0, result.conflicts], `backup ${index} restored again reports something new`)
      // What the first restore brought can show what replaced what, so the second may still note that. After that, nothing.
      const progress = progressOf(two)
      await withinTurns(two.backupModule(backup.json).pickAndRestoreDrawingBackup(), 'the same backup a third time')
      assert.deepEqual([await pictures(two), progressOf(two)], [before[0], progress], `backup ${index} restored a third time changes something`)
      return `backup ${index}, ${JSON.stringify(result)}`
    }
    if (kind.startsWith('older')) {
      const app = olderApp(device)
      const storage = app.native.previousWorkStorage
      const put = async (drawing: SavedPracticeSession) => { if (await storage.savePreviousWorkSession(drawing, () => true)) published(drawing) }
      // That app dates an edit by its clock alone.
      const dated = (drawing: SavedPracticeSession) => ({ ...drawing, updatedAt: new Date().toISOString() })
      const drawing = await storage.readPreviousWorkSession(slotId).catch(() => null)
      if (kind === 'older step') await app.lessons.saveLessonProgress(fish, Math.floor(pick * last))
      if (kind === 'older draw') {
        const how = at(['draw', 'draw', 'undo', 'erase', 'redraw'] as const, (pick * 977) % 1)!
        await put(dated(edit(drawing ?? newFish(), drawing ? how : 'draw')))
        await app.lessons.saveLessonProgress(fish, 1 + Math.floor(pick * (last - 1)))
      }
      if (kind === 'older finish' && drawing) {
        await put(dated({ ...drawing, lessonFinished: true, finishedAt: new Date().toISOString() }))
        await app.lessons.saveLessonProgress(fish, last, true)
      }
      if (kind === 'older again' && drawing) {
        // That app takes any archive with this ID for this drawing. What it loses there is not this app's to keep.
        const archive = await storage.readPreviousWorkSession(lessonArchiveId(drawing)).catch(() => null)
        if (archive) takes(drawing, archive)
        await app.lessons.restartSavedLesson(fish, drawing, () => true)
      }
      if (kind === 'older color') {
        const archives = (await storage.loadPreviousWorkSessions().catch(() => []))
          .filter(({ sessionId }) => lessonArchiveParts(sessionId)).sort((a, b) => a.sessionId < b.sessionId ? -1 : 1)
        const archive = at(archives, pick)
        if (archive) await put(dated(edit(archive, at(['draw', 'draw', 'undo', 'erase'] as const, (pick * 977) % 1)!)))
      }
      return undefined
    }
    if (kind === 'tear') {
      const records = (await env.native.previousWorkStorage.loadPreviousWorkSessions(() => true, () => undefined)).sort((a, b) => a.sessionId < b.sessionId ? -1 : 1)
      const torn = at(records, pick)
      if (!torn) return 'nothing to damage'
      takes(torn)
      device.files.set(fileOf(torn.sessionId), '{torn')
      device.files.delete(`${fileOf(torn.sessionId)}.previous`)
      device.torn.add(torn.sessionId)
      // An older app's copy of an earlier attempt can be underneath.
      const ended = records.find(({ sessionId, createdAt }) => sessionId !== slotId && createdAt !== torn.createdAt)
      if (torn.sessionId === slotId && ended && (pick * 977) % 1 > 0.4) {
        const stale = { ...ended, sessionId: slotId, updatedAt: lessonArchiveParts(ended.sessionId)!.endedAt }
        device.kv.set(previousWorkSessionKey(slotId), JSON.stringify(stale))
      }
      return `${show(torn)} is damaged`
    }
    if (kind === 'mend') {
      for (const id of device.torn) device.files.delete(fileOf(id))
      if (device.torn.has(slotId)) { takes(await library.readDrawing(slotId)); device.kv.delete(previousWorkSessionKey(slotId)) }
    }
    if (kind === 'relaunch') await lessons.readLessonAttempt(fish)
    return undefined
  }

  for (const [index, step] of steps.entries()) {
    totals.steps += 1
    const device = devices[step.device]
    if (step.kind === 'clock') {
      clocks[step.device] += at([0, 1, 1000, 86_400_000, -1, -1000, -3_600_000, -5 * 86_400_000], step.pick)!
      trace?.(`${index}. ${step.device ? 'iPad' : 'iPhone'} clock ${new RealDate(clocks[step.device]).toISOString()}`)
      continue
    }
    // Time only passes between steps on this device, and sometimes not at all.
    clocks[step.device] += step.pick < 0.15 ? 0 : 60_000
    clock = clocks[step.device]
    device.env = nativeEnv(device)
    if (step.fault) { totals.faults += 1; inject(device.env, step.fault, step.pick) }
    const label = `step ${index}, ${step.kind} on ${step.device ? 'the iPad' : 'the iPhone'}${step.fault ? ` with ${step.fault.kind} at ${step.fault.at}` : ''}`
    const optional = new Set<number>()
    let detail: string | undefined
    try {
      detail = await act(device, step, optional)
    } catch (error) {
      if (error instanceof assert.AssertionError) { error.message = `${label}: ${error.message}`; throw error }
      // Only a fault or a damaged file may make a step fail. What the child meant to take away may be gone, or not.
      if (/queue deadlock/.test(String(error)) || (!step.fault && !device.torn.size)) {
        throw new Error(`${label} failed: ${error instanceof Error ? error.stack : error}`, { cause: error })
      }
      detail = `failed: ${error instanceof Error ? error.message : error}`
    }
    trace?.(`${label}: ${detail ?? 'done'}`)
    for (const id of device.torn) if (device.files.get(fileOf(id)) !== '{torn') device.torn.delete(id)
    const pictures = await check(device, optional, label)
    trace?.(pictures.map((drawing) => `     ${show(drawing)}`).join('\n'))
  }
}

// --- Seeds --------------------------------------------------------------------------------------------------------------------
const bag = kinds.flatMap((kind) => Array.from({ length: weights[kind] }, () => kind))
function makeSteps(seed: number): Step[] {
  const random = randomNumbers(seed)
  const step = (kind: Kind, device: 0 | 1, fault?: Fault): Step => ({ kind, device, pick: random(), ...(fault ? { fault } : {}) })
  // Most runs start as a family would: one lesson, on both devices.
  const steps = random() < 0.75 ? [step('draw', 0), step('draw', 0), ...(random() < 0.7 ? [step('finish', 0)] : []), step('back up', 0), step('restore', 1)] : []
  const length = 8 + Math.floor(random() * 22)
  while (steps.length < length) {
    const kind = at(bag, random())!
    const faulty = random() < 0.22 && kind !== 'tear' && kind !== 'mend' && kind !== 'clock' && !kind.startsWith('older')
    const fault = faulty ? { kind: at(['stop', 'stop', 'one', 'lost', 'read slot', 'read archive', 'look'] as const, random())!, at: 1 + Math.floor(random() * random() * 24) } : undefined
    const device = random() < 0.5 ? 0 : 1
    steps.push(step(kind, device, fault))
    // An older app that finds a restore unfinished is rare, and the hardest to get right.
    if (fault && kind.startsWith('restore') && random() < 0.5) steps.push(step(at(['older draw', 'older draw', 'older again', 'older color', 'older step'] as const, random())!, device))
  }
  return steps
}
const failureOf = (steps: readonly Step[]) => run(steps).then(() => undefined, (error: Error) => error)

/** The fewest steps that still fail, without faults that don't matter. */
async function shrink(steps: Step[]) {
  let best = steps
  for (let size = Math.ceil(best.length / 2); size >= 1; size = size === 1 ? 0 : Math.ceil(size / 2)) {
    for (let from = 0; from < best.length;) {
      const fewer = [...best.slice(0, from), ...best.slice(from + size)]
      if (await failureOf(fewer)) best = fewer
      else from += size
    }
  }
  for (const [index, { fault }] of best.entries()) {
    const without = best.map((step, i) => i === index ? { kind: step.kind, device: step.device, pick: step.pick } : step)
    if (fault && await failureOf(without)) best = without
  }
  return best
}

async function report(steps: Step[], title: string) {
  const fewest = await shrink(steps)
  const lines: string[] = []
  const error = await run(fewest, (line) => lines.push(line)).then(() => undefined, (cause: Error) => cause)
  console.error(`${title} (${fewest.length} steps)\n${lines.join('\n')}\n${error?.stack}\nReplay: LESSON_FUZZ_REPLAY='${JSON.stringify(fewest)}' npx tsx scripts/lesson-artwork-fuzz-check.ts\n`)
}

const started = RealDate.now()
const { LESSON_FUZZ_REPLAY: replay, LESSON_FUZZ_FROM: first = '1', LESSON_FUZZ_SEEDS: count = '250' } = process.env
let failures = 0
if (replay) {
  const steps = JSON.parse(replay) as Step[]
  await run(steps, console.log)
} else {
  for (let seed = Number(first); seed < Number(first) + Number(count) && failures < 3; seed += 1) {
    const steps = makeSteps(seed)
    if (!await failureOf(steps)) continue
    failures += 1
    await report(steps, `Seed ${seed} loses a mark or gets stuck`)
  }
}
if (failures) process.exit(1)
console.log(`Lesson artwork: ${replay ? 'the replay' : `seeds ${first} to ${Number(first) + Number(count) - 1}`} passed in ${((RealDate.now() - started) / 1000).toFixed(1)} s: ${JSON.stringify(totals)}`)
